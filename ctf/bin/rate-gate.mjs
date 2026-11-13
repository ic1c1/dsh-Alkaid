#!/usr/bin/env node
/**
 * rate-gate.mjs —— 提交 / 下载 限速闸（跨进程持久化）
 *
 * 由来（2026-10-17 真实事故）：
 *   ① 对工业互联网平台连续提交约 700 次后，`GET /v1/competition/get_questions` 开始返回 HTTP 500
 *      （平台的风控上限，不是我的代码错）；
 *   ② 反复整包下载附件后被回 `Download limit exceeded` —— 赛事公告写明「单一选手 ID 反复下载赛题
 *      ≥5 次判攻击行为」；
 *   ③ 当时**多个脚本各自 sleep**，没有任何一方知道别的进程已经打了多少次 ⇒ 谁都没踩刹车。
 *   本工具的定位：把「最小间隔 / 本轮上限 / 熔断」这三件事做成**跨进程共享的磁盘状态**，
 *   所有脚本（node / python / 手工 curl）只要经过同一个 stateFile，就只有一套计数。
 *
 * 库用法：
 *   import { makeGate } from './rate-gate.mjs';
 *   const gate = makeGate({ kind: 'submit', minIntervalMs: 1500, maxPerRun: 40 });
 *   await gate.wait();                       // 距上次同类操作不足 minIntervalMs 就补齐等待
 *   const r = await postFlag(qid, flag);     // 真实请求
 *   gate.note(r.status, r.bodyText);         // 记账 + 熔断判定（命中即刻 throw）
 *
 * CLI 用法：
 *   node bin/rate-gate.mjs status  [--kind submit] [--json]
 *   node bin/rate-gate.mjs reset   [--kind submit]          # 不带 --kind 清全部
 *   node bin/rate-gate.mjs check   --kind submit [--no-sleep] [--json]
 *   node bin/rate-gate.mjs touch   --kind submit [--json]   # 只占槽+记账，模拟一次「成功」，供脚本联动
 *   node bin/rate-gate.mjs selftest [--md-out docs/rate-gate-自测.md]
 *
 * 退出码：0 正常 / 2 已熔断 / 3 被上限拦 / 1 参数或内部错误
 *
 * 设计要点（为什么不是 sleep）：
 *   `wait()` 把「读状态 → 判定 → sleep → 写回真实发车时刻」整段放进**同一把文件锁**。
 *   并发/多进程同时进来时，后来者只能排到「前者真实发车时间 + minIntervalMs」，
 *   于是拿到的是互不重叠的槽（1.5s、3.0s、4.5s…），而不是「大家各自 sleep 1.5s 后同时发车」。
 *   这是限速闸与 sleep 的实质区别 —— 也是今天多个脚本各自为战时没人踩刹车的原因。
 *
 * 无第三方依赖；Node 20+ / ESM。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';

export const RATE_GATE_VERSION = 1;
export const DEFAULT_MIN_INTERVAL_MS = 1500; // 1.5s：700 次 ≈ 17 分钟，远低于打爆风控的量级
export const DEFAULT_MAX_PER_RUN = 40; // 单轮硬上限：一轮 40 条就够验证一批候选了

/** 立刻熔断的状态码（429 限流；500/502/503 是本平台实测的风控/网关信号） */
const TRIP_STATUS = new Set([429, 500, 502, 503]);

/** 正文里的限流字样（大小写不敏感） */
const TRIP_BODY = [
  [/download limit exceeded/i, 'Download limit exceeded'],
  [/too many requests/i, 'Too Many Requests'],
  [/rate[ _-]?limit/i, 'rate limit'],
  [/throttl/i, 'throttle'],
  [/频繁/, '频繁'],
  [/限流/, '限流'],
  [/受限/, '受限'],
  [/限制访问/, '限制访问'],
  [/次数过多/, '次数过多'],
  [/操作过于频繁/, '操作过于频繁'],
  [/稍后再试/, '稍后再试'],
  [/service unavailable/i, 'Service Unavailable'],
];

/**
 * 明确**不是**风控信号的正文 —— 先整段剔除，再扫上面的限流字样。
 * `回答错误，请重新作答！` 是普通判错（394 那题 379 条全是它，一条限流都没触发）；
 * `已答对题目不能重复提交` 是状态错误（答对后重复提交的正常回显）。
 * 不剔除就会把「答错」误判成「被限流」，白等一轮还挡掉后续合法提交。
 */
const NON_TRIP_BODY = [
  [/回答错误[，,]?\s*请重新作答[！!]?/g, ' '],
  [/回答错误/g, ' '],
  [/已答对题目不能重复提交/g, ' '],
  [/回答正确/g, ' '],
];

const MAX_SCAN_CHARS = 4000; // 只扫正文前 4000 字符，防止误把巨页/二进制当旗帜

export class RateGateTrippedError extends Error {
  constructor(kind, detail) {
    super(`[rate-gate:${kind}] 已熔断：${detail?.reason || 'unknown'} —— 立刻停手，先查平台状态（公告/题目还在不在/账号是否受限）`);
    this.name = 'RateGateTrippedError';
    this.code = 'RATEGATE_TRIPPED';
    this.kind = kind;
    this.detail = detail || null;
  }
}

export class RateGateLimitError extends Error {
  constructor(kind, detail) {
    super(`[rate-gate:${kind}] 触发本轮硬上限：${detail?.reason || 'maxPerRun'} —— 换 stateFile 或 reset 之前不许再发`);
    this.name = 'RateGateLimitError';
    this.code = 'RATEGATE_LIMIT';
    this.kind = kind;
    this.detail = detail || null;
  }
}

// ---------------------------------------------------------------- 基础小工具

const nowIso = () => new Date().toISOString();

function sleepSync(ms) {
  if (!(ms > 0)) return;
  // Node 允许在主线程 Atomics.wait；用它做真同步 sleep，免得 note() 变成异步
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.ceil(ms));
}

const sleepAsync = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export function defaultStateFile() {
  return process.env.RATEGATE_STATE || path.join(os.tmpdir(), 'dsh-ctf-rategate.json');
}

function emptyState() {
  return { version: RATE_GATE_VERSION, updatedAt: nowIso(), kinds: {} };
}

function ensureKind(state, kind) {
  if (!state.kinds || typeof state.kinds !== 'object') state.kinds = {};
  const k = state.kinds[kind];
  if (!k || typeof k !== 'object') {
    state.kinds[kind] = {
      count: 0,
      lastAt: 0,
      consecutive5xx: 0,
      tripped: null,
      updatedAt: null,
    };
  } else {
    k.count = Number.isFinite(k.count) ? k.count : 0;
    k.lastAt = Number.isFinite(k.lastAt) ? k.lastAt : 0;
    k.consecutive5xx = Number.isFinite(k.consecutive5xx) ? k.consecutive5xx : 0;
  }
  return state.kinds[kind];
}

function readStateFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return emptyState();
    throw e;
  }
  try {
    const st = JSON.parse(raw);
    if (!st || typeof st !== 'object') throw new Error('not an object');
    if (!st.kinds) st.kinds = {};
    return st;
  } catch {
    // 状态文件被写坏（进程在写一半时被 kill）——留证据后重建，绝不因为坏文件卡死整条题线
    const bak = `${file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(file, bak);
      console.error(`[rate-gate] 状态文件损坏，已备份到 ${bak}，按空状态重建`);
    } catch {
      /* 备份失败也不阻塞 */
    }
    return emptyState();
  }
}

function writeStateFile(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  state.updatedAt = nowIso();
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 跨进程互斥：`<stateFile>.lock` 用 O_EXCL 创建。锁文件内容是一行 JSON：
 *   {"pid":1234,"token":"<随机>","at":<epoch ms>,"holdUntil":<epoch ms|0>}
 *
 * 为什么 `wait()` 要**持锁睡觉**：限速闸要保证的命题是「相邻两次真实发车的间隔 ≥ minIntervalMs」。
 * 只有把「读状态 → 判定 → sleep → 写回 lastAt」放进同一把锁，这个命题在并发下才成立；
 * 先放锁再睡会遇到「B 在 A 睡醒之前就占好槽」的窗口，实测会把 800ms 的间隔放出 794ms
 * （见 docs/rate-gate-自测.md 第 2 节）。代价是锁会持有一段 sleep 时间 ⇒
 * 残留锁的判定阈值 `staleMs` 必须随 minIntervalMs 放大，**并且同一条闸的所有入口
 * （wait / waitSync / note / reset）必须用同一个 staleMs** —— 否则 note() 按默认 10s 判过期，
 * 会把正在锁里睡 12s 的 wait() 当死锁删掉，两个进程一起进临界区。
 *
 * 三条铁律（2026-10-18 修，回归用例见自测第 9 节）：
 *   ① staleMs 由 minIntervalMs 推导（`staleMsFor`），全入口一致；清理前先看 pid 活没活 ——
 *      持锁进程活着就不许清，锁多老都不许。
 *   ② 锁文件里写随机 token，释放前读回比对：A 的 finally 不许删掉 B 刚抢到的锁（ABA）。
 *   ③ 拿不到锁时**绝不无条件 unlink**：只有「pid 已不存在」或「内容坏且超过 staleMs」才算残留；
 *      持锁者还活着就一直等，超过「一个持锁者最长可能的持锁时间」再明确报错，而不是删活锁。
 */

/** 由 minIntervalMs 推导残留锁阈值：wait() 持锁睡 ≤minIntervalMs，阈值必须远大于它 */
function staleMsFor(minIntervalMs) {
  const m = Number.isFinite(minIntervalMs) ? Math.max(0, minIntervalMs) : DEFAULT_MIN_INTERVAL_MS;
  return Math.max(10000, Math.round(m * 3) + 5000);
}

/** 没拿到 makeGate 配置的入口（reset / readGateState）按环境变量推导同一个量 */
function envMinIntervalMs() {
  const v = process.env.RATEGATE_MIN_INTERVAL_MS;
  return v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : DEFAULT_MIN_INTERVAL_MS;
}

const LOCK_TIMEOUT_MS = 8000; // 软超时：过了它只允许「继续等一个最长可能持锁时间」，不再强删

let lockTokenSeq = 0;
function newLockToken() {
  lockTokenSeq += 1;
  return `${process.pid.toString(36)}.${Date.now().toString(36)}.${lockTokenSeq.toString(36)}.${Math.random().toString(36).slice(2, 8)}`;
}

function lockBody(owner, holdUntilMs) {
  const at = Date.now();
  return JSON.stringify({ pid: process.pid, token: owner.token, at, holdUntil: Number.isFinite(holdUntilMs) ? holdUntilMs : 0 });
}

/** 解析锁文件；兼容老格式 `pid iso`（升级前残留的锁也要能判死） */
function parseLockInfo(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    const j = JSON.parse(text);
    if (j && Number.isFinite(j.pid)) {
      return {
        pid: j.pid,
        token: typeof j.token === 'string' ? j.token : null,
        at: Number.isFinite(j.at) ? j.at : 0,
        holdUntil: Number.isFinite(j.holdUntil) && j.holdUntil > 0 ? j.holdUntil : 0,
      };
    }
    return null;
  } catch {
    const m = /^(\d+)\s+(\S.*)$/.exec(text);
    if (m) return { pid: Number(m[1]), token: null, at: Date.parse(m[2]) || 0, holdUntil: 0 };
    return null;
  }
}

/** pid 还活着吗？EPERM = 活着（别人家的进程）；其余错误（ESRCH 等）= 死了 */
function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === 'EPERM';
  }
}

/** 自测用：找一个当前不存在的 pid（Windows 的 pid 是 4 的倍数，远小于 2^22） */
function findDeadPid() {
  const start = 4194304;
  for (let p = start; p > start - 4000; p--) {
    if (!isPidAlive(p)) return p;
  }
  return 0; // 0 在 isPidAlive 里恒判「不存在」，兜底用
}

/** 残留判定：'stale' 才允许清，'live' 只能等 */
function judgeLock(info, mtimeMs, staleMs) {
  if (info) return isPidAlive(info.pid) ? 'live' : 'stale';
  // 内容坏了（进程在 open 和 write 之间被 kill）：没有 pid 可问，只能按时间判
  return Date.now() - mtimeMs > staleMs ? 'stale' : 'live';
}

function lockBusyError(lockFile, info, waitedMs, staleMs) {
  const err = new Error(
    `[rate-gate] 拿不到锁 ${lockFile}：持锁者 pid=${info?.pid ?? '未知'} 仍存活（已等 ${waitedMs}ms，staleMs=${staleMs}ms）。` +
      `按规矩不清理活锁 —— 等它跑完，或先确认那个 pid 真的死了（任务管理器/Stop-Process）。`,
  );
  err.code = 'RATEGATE_LOCK_BUSY';
  return err;
}

/**
 * 清残留锁：先 rename 成唯一名字再核对内容（ABA 防线）。
 * 只有「搬走的正是我刚判死的那一份」才删；搬错了（这期间别人刚抢到新锁）就原样放回，
 * 绝不在「读内容」和「删文件」之间把陌生人的锁删掉。
 */
function breakStaleLockSync(lockFile, expectedRaw) {
  const park = `${lockFile}.stale-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    fs.renameSync(lockFile, park);
  } catch {
    return false; // 别人先清了 / 已经换成新锁
  }
  let raw = '';
  try {
    raw = fs.readFileSync(park, 'utf8');
  } catch {
    /* 搬走后被谁删了？不管 */
  }
  if (raw === expectedRaw) {
    try {
      fs.unlinkSync(park);
    } catch {
      /* ignore */
    }
    return true;
  }
  // 搬错了：这是别人刚抢到的新锁，放回去（只在锁文件仍空时放，绝不放成两份）
  try {
    fs.linkSync(park, lockFile);
  } catch {
    /* 已经有人又建了锁：那就丢掉这次搬运 */
  }
  try {
    fs.unlinkSync(park);
  } catch {
    /* ignore */
  }
  return false;
}

async function breakStaleLockAsync(lockFile, expectedRaw) {
  const park = `${lockFile}.stale-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  try {
    await fs.promises.rename(lockFile, park);
  } catch {
    return false;
  }
  let raw = '';
  try {
    raw = await fs.promises.readFile(park, 'utf8');
  } catch {
    /* ignore */
  }
  if (raw === expectedRaw) {
    try {
      await fs.promises.unlink(park);
    } catch {
      /* ignore */
    }
    return true;
  }
  try {
    await fs.promises.link(park, lockFile);
  } catch {
    /* ignore */
  }
  try {
    await fs.promises.unlink(park);
  } catch {
    /* ignore */
  }
  return false;
}

/** 同步抢锁。opts: {staleMs, timeoutMs, maxWaitMs}（后两个只给自测注入，CLI 不暴露） */
function acquireLockSync(lockFile, owner, opts = {}) {
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : staleMsFor(envMinIntervalMs());
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : LOCK_TIMEOUT_MS;
  const maxWaitMs = Number.isFinite(opts.maxWaitMs) ? opts.maxWaitMs : Math.max(timeoutMs, staleMs + 2000);
  const startedAt = Date.now();
  const hardDeadline = startedAt + maxWaitMs;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      try {
        fs.writeSync(fd, lockBody(owner));
      } finally {
        fs.closeSync(fd);
      }
      return lockFile;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let raw = '';
    let mtimeMs = 0;
    try {
      raw = fs.readFileSync(lockFile, 'utf8');
      mtimeMs = fs.statSync(lockFile).mtimeMs;
    } catch {
      continue; // 锁刚被释放
    }
    if (judgeLock(parseLockInfo(raw), mtimeMs, staleMs) === 'stale') {
      breakStaleLockSync(lockFile, raw);
      continue;
    }
    if (Date.now() > hardDeadline) {
      throw lockBusyError(lockFile, parseLockInfo(raw), Date.now() - startedAt, staleMs);
    }
    sleepSync(5);
  }
}

/** 异步版（`wait()` 用）：持锁期间用 setTimeout 等，不堵事件循环 */
async function acquireLockAsync(lockFile, owner, opts = {}) {
  const staleMs = Number.isFinite(opts.staleMs) ? opts.staleMs : staleMsFor(envMinIntervalMs());
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : LOCK_TIMEOUT_MS;
  const maxWaitMs = Number.isFinite(opts.maxWaitMs) ? opts.maxWaitMs : Math.max(timeoutMs, staleMs + 2000);
  const startedAt = Date.now();
  const hardDeadline = startedAt + maxWaitMs;
  await fs.promises.mkdir(path.dirname(lockFile), { recursive: true });
  for (;;) {
    try {
      const fh = await fs.promises.open(lockFile, 'wx');
      try {
        await fh.writeFile(lockBody(owner), 'utf8');
      } finally {
        await fh.close();
      }
      return lockFile;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let raw = '';
    let mtimeMs = 0;
    try {
      raw = await fs.promises.readFile(lockFile, 'utf8');
      mtimeMs = (await fs.promises.stat(lockFile)).mtimeMs;
    } catch {
      continue;
    }
    if (judgeLock(parseLockInfo(raw), mtimeMs, staleMs) === 'stale') {
      await breakStaleLockAsync(lockFile, raw);
      continue;
    }
    if (Date.now() > hardDeadline) {
      throw lockBusyError(lockFile, parseLockInfo(raw), Date.now() - startedAt, staleMs);
    }
    await sleepAsync(15);
  }
}

/** 只删自己的锁：读回比对 token（ABA：A 的 finally 不许删 B 刚抢到的锁） */
function releaseLockSync(lockFile, owner) {
  let raw = '';
  try {
    raw = fs.readFileSync(lockFile, 'utf8');
  } catch {
    return false; // 已被别人清掉（说明它判我死了，但那不是我删的）
  }
  const info = parseLockInfo(raw);
  if (!info || !info.token || info.token !== owner.token) return false;
  try {
    fs.unlinkSync(lockFile);
    return true;
  } catch {
    return false;
  }
}

async function releaseLockAsync(lockFile, owner) {
  let raw = '';
  try {
    raw = await fs.promises.readFile(lockFile, 'utf8');
  } catch {
    return false;
  }
  const info = parseLockInfo(raw);
  if (!info || !info.token || info.token !== owner.token) return false;
  try {
    await fs.promises.unlink(lockFile);
    return true;
  } catch {
    return false;
  }
}

/**
 * 持锁睡觉期间把「预计持锁到何时」写回锁文件：让后来者即使 pid 检测失灵
 * （跨机器 / pid 被复用）也看得出这不是死锁。尽力而为，失败不影响正确性。
 */
function updateLockHoldSync(lockFile, owner, holdUntilMs) {
  try {
    const info = parseLockInfo(fs.readFileSync(lockFile, 'utf8'));
    if (!info || !info.token || info.token !== owner.token) return; // 锁已经不归我了，别动别人的
    fs.writeFileSync(lockFile, lockBody(owner, holdUntilMs));
  } catch {
    /* ignore */
  }
}

async function updateLockHoldAsync(lockFile, owner, holdUntilMs) {
  try {
    const info = parseLockInfo(await fs.promises.readFile(lockFile, 'utf8'));
    if (!info || !info.token || info.token !== owner.token) return;
    await fs.promises.writeFile(lockFile, lockBody(owner, holdUntilMs), 'utf8');
  } catch {
    /* ignore */
  }
}

/** staleMs 由调用方按自己的 minIntervalMs 传入；不传则按环境变量/默认值推导（全入口一致） */
function withLockSync(stateFile, fn, staleMs = staleMsFor(envMinIntervalMs()), lockOpts = {}) {
  const lockFile = stateFile + '.lock';
  const owner = { token: newLockToken() };
  acquireLockSync(lockFile, owner, { ...lockOpts, staleMs });
  try {
    return fn(owner);
  } finally {
    releaseLockSync(lockFile, owner);
  }
}

/** 异步版（`wait()` 用）：持锁期间用 setTimeout 等，不堵事件循环 */
async function withLockAsync(stateFile, staleMs, fn, lockOpts = {}) {
  const lockFile = stateFile + '.lock';
  const owner = { token: newLockToken() };
  await acquireLockAsync(lockFile, owner, { ...lockOpts, staleMs });
  try {
    return await fn(owner);
  } finally {
    await releaseLockAsync(lockFile, owner);
  }
}

/**
 * 自测专用：把锁的内部实现露出来，让第 9 节的回归用例能直接验证
 * 「死锁可清 / 活锁不删 / 别人的锁不删」。不是公开 API，生产脚本别用。
 */
export const __lockInternals = {
  staleMsFor,
  newLockToken,
  parseLockInfo,
  isPidAlive,
  findDeadPid,
  judgeLock,
  acquireLockSync,
  releaseLockSync,
  updateLockHoldSync,
  breakStaleLockSync,
};

// ---------------------------------------------------------------- 库入口

/**
 * 建一个闸。同一个 kind 的多个闸（哪怕跨进程）共用同一个 stateFile 里的计数。
 * `lockTimeoutMs` / `lockMaxWaitMs` 只给自测注入短超时用，CLI 不暴露、默认值不变。
 * @param {{kind?: string, minIntervalMs?: number, maxPerRun?: number, stateFile?: string, label?: string, lockTimeoutMs?: number, lockMaxWaitMs?: number}} opts
 */
export function makeGate(opts = {}) {
  const kind = String(opts.kind || 'submit');
  const envMin = process.env.RATEGATE_MIN_INTERVAL_MS;
  const minIntervalMs = Number.isFinite(opts.minIntervalMs)
    ? Math.max(0, opts.minIntervalMs)
    : envMin !== undefined && envMin !== '' && Number.isFinite(Number(envMin))
      ? Math.max(0, Number(envMin))
      : DEFAULT_MIN_INTERVAL_MS;
  const maxPerRun = Number.isFinite(opts.maxPerRun) ? opts.maxPerRun : DEFAULT_MAX_PER_RUN;
  const stateFile = path.resolve(opts.stateFile || defaultStateFile());
  const label = opts.label || kind;

  // 残锁阈值与「等多久才报错」都由 minIntervalMs 推导：本闸所有入口共用同一个 staleMs
  const staleMs = staleMsFor(minIntervalMs);
  const lockOpts = {};
  if (Number.isFinite(opts.lockTimeoutMs)) lockOpts.timeoutMs = opts.lockTimeoutMs;
  if (Number.isFinite(opts.lockMaxWaitMs)) lockOpts.maxWaitMs = opts.lockMaxWaitMs;

  /** 持锁算「该等到何时」，顺手把熔断/上限检查做掉（这些判定也必须在锁内，否则并发时各算各的） */
  function planLocked() {
    const st = readStateFile(stateFile);
    const k = ensureKind(st, kind);

    if (k.tripped) {
      throw new RateGateTrippedError(kind, k.tripped);
    }
    if (k.count >= maxPerRun) {
      const detail = {
        reason: `maxPerRun:${k.count}>=${maxPerRun}`,
        at: nowIso(),
        status: null,
        bodySample: null,
      };
      k.tripped = detail;
      k.updatedAt = nowIso();
      writeStateFile(stateFile, st);
      throw new RateGateLimitError(kind, detail);
    }

    const t = Date.now();
    const slotAt = Math.max(t, k.lastAt + minIntervalMs);
    return { st, k, waited: slotAt - t, slotAt };
  }

  /**
   * 醒来后把 lastAt 记成**真实发车时刻**。
   * 因为「判定 → 睡 → 记账」整段都在同一把锁里，期间没有任何进程能读写状态，
   * 所以「下一个人的槽 = 本次真实发车 + minInterval」成立，迟到不会从下一次的间隔里被吃掉。
   */
  function commitLocked(p) {
    const actualAt = Math.max(Date.now(), p.slotAt);
    const k = ensureKind(p.st, kind);
    k.lastAt = actualAt;
    k.updatedAt = nowIso();
    writeStateFile(stateFile, p.st);
    return {
      waited: p.waited,
      slotAt: p.slotAt,
      actualAt,
      lateMs: Math.max(0, actualAt - p.slotAt),
      count: p.k.count,
    };
  }

  const gate = {
    kind,
    label,
    stateFile,
    minIntervalMs,
    maxPerRun,

    /** 等到「属于我」的时间槽为止；已熔断/超上限就地抛错。返回 {waited, slotAt, actualAt, count} */
    async wait() {
      return withLockAsync(
        stateFile,
        staleMs,
        async (owner) => {
          const p = planLocked();
          if (p.waited > 0) {
            // 告诉后来者「我预计持锁到什么时候」：pid 检测失灵时（跨机器/pid 复用）也不至于被当死锁
            await updateLockHoldAsync(stateFile + '.lock', owner, p.slotAt + 1000);
            await sleepAsync(p.waited);
          }
          return commitLocked(p);
        },
        lockOpts,
      );
    },

    /** 同步版 wait（脚本里不方便 await 时用；会阻塞事件循环，别在高并发服务里用） */
    waitSync() {
      return withLockSync(
        stateFile,
        (owner) => {
          const p = planLocked();
          if (p.waited > 0) {
            updateLockHoldSync(stateFile + '.lock', owner, p.slotAt + 1000);
            sleepSync(p.waited);
          }
          return commitLocked(p);
        },
        staleMs,
        lockOpts,
      );
    },

    /**
     * 记账 + 熔断判定。命中即刻 throw —— 调用方**不要** catch 后继续发。
     * @param {number|string} status HTTP 状态码（网络错误传 0）
     * @param {string|Buffer} bodyText 响应正文（只扫前 4000 字符）
     */
    note(status, bodyText) {
      const s = Number(status) || 0;
      const body = String(bodyText ?? '').slice(0, MAX_SCAN_CHARS);
      return withLockSync(stateFile, () => {
        const st = readStateFile(stateFile);
        const k = ensureKind(st, kind);
        k.count += 1;
        k.updatedAt = nowIso();

        if (s >= 500 && s <= 599) k.consecutive5xx += 1;
        else k.consecutive5xx = 0;

        let reason = null;
        if (k.tripped) {
          reason = k.tripped.reason; // 已经熔断：继续保持拒绝
        } else if (TRIP_STATUS.has(s)) {
          reason = `status:${s}`;
        } else if (s >= 500 && s <= 599 && k.consecutive5xx >= 3) {
          reason = `status:${s} x${k.consecutive5xx}(连续 5xx)`;
        } else {
          let scan = body;
          for (const [re] of NON_TRIP_BODY) scan = scan.replace(re, ' ');
          for (const [re, tag] of TRIP_BODY) {
            if (re.test(scan)) {
              reason = `body:${tag}`;
              break;
            }
          }
        }
        if (!reason && k.count > maxPerRun) reason = `maxPerRun:${k.count}>${maxPerRun}`;

        const snapshot = { count: k.count, consecutive5xx: k.consecutive5xx, tripped: null };
        if (reason) {
          const detail = k.tripped || {
            reason,
            at: nowIso(),
            status: s || null,
            bodySample: body ? body.slice(0, 200) : null,
          };
          k.tripped = detail;
          writeStateFile(stateFile, st);
          if (/^maxPerRun/.test(detail.reason)) throw new RateGateLimitError(kind, detail);
          throw new RateGateTrippedError(kind, detail);
        }
        writeStateFile(stateFile, st);
        return snapshot;
      }, staleMs, lockOpts);
    },

    /** 当前熔断详情（每次读盘：跨进程的真状态），无则 null */
    get tripped() {
      const st = readStateFile(stateFile);
      const k = st.kinds?.[kind];
      return k?.tripped || null;
    },

    /** 当前状态快照 */
    stats() {
      const st = readStateFile(stateFile);
      const k = st.kinds?.[kind] || { count: 0, lastAt: 0, consecutive5xx: 0, tripped: null };
      return {
        kind,
        stateFile,
        count: k.count || 0,
        remaining: Math.max(0, maxPerRun - (k.count || 0)),
        maxPerRun,
        minIntervalMs,
        lastAt: k.lastAt ? new Date(k.lastAt).toISOString() : null,
        idleMs: k.lastAt ? Math.max(0, Date.now() - k.lastAt) : null,
        consecutive5xx: k.consecutive5xx || 0,
        tripped: k.tripped || null,
      };
    },

    /** 清掉本 kind 的计数与熔断（换平台/换一轮/确认风控解除后用） */
    reset() {
      return resetGate({ kind, stateFile });
    },
  };
  return gate;
}

export function resetGate({ kind, stateFile } = {}) {
  const file = path.resolve(stateFile || defaultStateFile());
  return withLockSync(file, () => {
    const st = readStateFile(file);
    if (kind) {
      if (st.kinds) delete st.kinds[kind];
    } else {
      st.kinds = {};
    }
    writeStateFile(file, st);
    return { reset: kind || 'ALL', stateFile: file, at: nowIso() };
  });
}

export function readGateState({ stateFile } = {}) {
  const file = path.resolve(stateFile || defaultStateFile());
  try {
    // 只读入口（CLI status / check --no-sleep）只肯为锁等 250ms：它不该被别人的长睡拖住
    return withLockSync(file, () => readStateFile(file), staleMsFor(envMinIntervalMs()), { timeoutMs: 250, maxWaitMs: 250 });
  } catch (e) {
    // 锁被活锁占着也没关系：状态文件是 tmp+rename 原子写的，裸读也是一致的快照
    if (e.code === 'RATEGATE_LOCK_BUSY') return readStateFile(file);
    throw e;
  }
}

// ---------------------------------------------------------------- CLI

const argv = process.argv.slice(2);
const hasFlag = (n) => argv.includes('--' + n);
function argVal(name, dflt) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return dflt;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? dflt : v;
}

function usage() {
  console.log(`rate-gate.mjs —— 提交/下载限速闸（跨进程持久化）

  node bin/rate-gate.mjs status   [--kind submit] [--state <file>] [--json]
  node bin/rate-gate.mjs reset    [--kind submit] [--state <file>]
  node bin/rate-gate.mjs check    --kind submit [--min 1500] [--max 40] [--no-sleep] [--json]
  node bin/rate-gate.mjs touch    --kind submit [--min 1500] [--max 40] [--json]
  node bin/rate-gate.mjs selftest [--md-out <md路径>] [--keep]

  kind: submit（提交） | download（附件下载） | 自定义
  默认状态文件: %TEMP%\\dsh-ctf-rategate.json（可用 --state 或 RATEGATE_STATE 改）
  库用法见文件头注释: makeGate({kind, minIntervalMs, maxPerRun, stateFile}) → { wait, note, tripped }`);
}

function main() {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    usage();
    return 0;
  }
  const stateFile = path.resolve(argVal('state', defaultStateFile()));
  const kind = argVal('kind', null);

  if (cmd === 'status') {
    const st = readGateState({ stateFile });
    const kinds = Object.keys(st.kinds || {});
    if (hasFlag('json')) {
      console.log(JSON.stringify({ stateFile, updatedAt: st.updatedAt, kinds: st.kinds || {} }, null, 1));
      return kinds.some((k) => st.kinds[k]?.tripped) ? 2 : 0;
    }
    console.log(`状态文件: ${stateFile}`);
    console.log(`最后更新: ${st.updatedAt || '-'}`);
    if (!kinds.length) {
      console.log('（还没有任何计数：这个闸从未被用过，或刚 reset 过）');
      return 0;
    }
    const w = Math.max(...kinds.map((k) => k.length), 6);
    console.log(`${'kind'.padEnd(w)}  count  last            tripped`);
    let tripped = false;
    for (const k of kinds) {
      const v = st.kinds[k];
      if (v?.tripped) tripped = true;
      console.log(
        `${k.padEnd(w)}  ${String(v.count ?? 0).padStart(5)}  ${v.lastAt ? new Date(v.lastAt).toISOString() : '-'.padEnd(20)}  ${v.tripped ? '★ ' + v.tripped.reason : 'no'}`,
      );
    }
    return tripped ? 2 : 0;
  }

  if (cmd === 'reset') {
    const r = resetGate({ kind, stateFile });
    console.log(`[✓] 已清空 ${r.reset} @ ${r.stateFile}`);
    return 0;
  }

  if (cmd === 'check' || cmd === 'touch') {
    const useKind = kind || 'submit';
    const min = Number(argVal('min', NaN));
    const max = Number(argVal('max', NaN));
    const gate = makeGate({
      kind: useKind,
      stateFile,
      minIntervalMs: Number.isFinite(min) ? min : undefined,
      maxPerRun: Number.isFinite(max) ? max : undefined,
    });
    const pre = gate.stats();
    if (cmd === 'check' && !hasFlag('json') && !hasFlag('quiet')) {
      console.log(
        `[${useKind}] 已计 ${pre.count}/${pre.maxPerRun}，间隔 ${pre.minIntervalMs}ms，上次 ${pre.idleMs === null ? '从未' : pre.idleMs + 'ms 前'}`,
      );
    }
    let r;
    try {
      if (hasFlag('no-sleep')) {
        // 只体检不占槽：读盘算「还要等多久」，不动 stateFile
        const st = readGateState({ stateFile });
        const k = st.kinds?.[useKind];
        const idle = k?.lastAt ? Math.max(0, Date.now() - k.lastAt) : Infinity;
        const waited = Number.isFinite(idle) ? Math.max(0, gate.minIntervalMs - idle) : 0;
        r = { waited, slotAt: Date.now() + waited, count: k?.count || 0, dry: true };
      } else {
        // CLI 场景允许同步阻塞（waitSync 内部 reserve→sleep）
        r = gate.waitSync();
      }
    } catch (e) {
      if (e.code === 'RATEGATE_TRIPPED') {
        const isLimit = /^maxPerRun/.test(String(e.detail?.reason || ''));
        console.error(JSON.stringify({ kind: useKind, [isLimit ? 'limit' : 'tripped']: e.detail }, null, 1));
        console.error(isLimit ? '[✗] 本轮已达硬上限（maxPerRun），换 stateFile 或 reset 之后才能继续。' : '[✗] 已熔断，拒绝放行。先 status/reset，并确认平台侧状态。');
        return isLimit ? 3 : 2;
      }
      if (e.code === 'RATEGATE_LIMIT') {
        console.error(JSON.stringify({ kind: useKind, limit: e.detail }, null, 1));
        console.error('[✗] 本轮已达硬上限（maxPerRun）。');
        return 3;
      }
      throw e;
    }
    if (cmd === 'touch') {
      // 模拟一次「成功的提交/下载」：真记账，让别的进程也看见
      gate.note(200, 'ok');
    }
    const post = gate.stats();
    if (hasFlag('json')) {
      console.log(JSON.stringify({ kind: useKind, ...r, count: post.count, remaining: post.remaining }, null, 1));
    } else {
      console.log(
        `[✓] 放行：等待 ${r.waited}ms（槽位 ${new Date(r.slotAt).toISOString()}），本轮 ${post.count}/${post.maxPerRun}`,
      );
    }
    return 0;
  }

  console.error(`未知命令: ${cmd}\n`);
  usage();
  return 1;
}

// 顶层 await 不能在普通函数里；CLI 的 check/touch 走 waitSync（同步阻塞，脚本场景可接受）

export { main as cliMain };

// ---------------------------------------------------------------- 自测（假响应闭环，不发任何网络请求）

function fmtMs(n) {
  return `${Math.round(n)}ms`;
}

/** 等子进程退出（不用 while+exitCode 忙等：忙等会堵住事件循环，exitCode 永远不会被赋值） */
function waitExit(p, timeoutMs = 30000) {
  return new Promise((resolve) => {
    if (p.exitCode !== null) return resolve({ code: p.exitCode, signal: p.signalCode });
    const t = setTimeout(() => resolve({ code: null, signal: 'timeout' }), timeoutMs);
    p.on('exit', (code, signal) => {
      clearTimeout(t);
      resolve({ code, signal });
    });
  });
}

async function runSelftest(mdOut) {
  const lines = [];
  const results = [];
  const say = (s = '') => {
    lines.push(s);
    console.log(s);
  };
  const record = (name, pass, detail) => {
    results.push({ name, pass, detail });
    say(`→ ${pass ? 'PASS' : 'FAIL'} · ${name} · ${detail}`);
    say('');
  };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rategate-selftest-'));
  const sf = (n) => path.join(tmpRoot, `${n}.json`);
  const self = fileURLToPath(import.meta.url);

  say(`# rate-gate.mjs 自测报告（假响应闭环，**不发任何网络请求**）`);
  say('');
  say(`- 生成时间：${nowIso()}`);
  say(`- node：${process.version}（${process.platform}/${process.arch}）`);
  say(`- 工具版本：rate-gate v${RATE_GATE_VERSION}`);
  say(`- 临时目录：\`${tmpRoot}\``);
  say(`- 全部状态文件都在临时目录里，测试结束删掉；**不会碰**真实的 \`%TEMP%\\dsh-ctf-rategate.json\``);
  say('');

  // ---------- 1. 间隔被强制（同进程）
  say('## 1 间隔被强制（同进程）');
  say('');
  say('设置 `minIntervalMs=200`，连续 5 次 `wait()` + `note(200,"ok")`，量每次 `wait()` 实际睡了多少：');
  say('');
  say('```js');
  say(`const gate = makeGate({ kind:'submit', minIntervalMs:200, maxPerRun:40, stateFile:'${sf('t1')}' });`);
  say('for (let i = 0; i < 5; i++) { const r = await gate.wait(); /* 这里才是真发请求 */ gate.note(200, "ok"); }');
  say('```');
  say('');
  const gate1 = makeGate({ kind: 'submit', minIntervalMs: 200, maxPerRun: 40, stateFile: sf('t1') });
  const g1 = [];
  for (let i = 0; i < 5; i++) {
    const a = Date.now();
    const r = gate1.waitSync();
    const callToSend = Date.now() - a; // 含取锁/读写状态文件的 IO 开销
    gate1.note(200, 'ok');
    g1.push({ i, rWaited: r.waited, callToSend, sendAt: r.actualAt, late: r.lateMs });
  }
  say('| 第 n 次 | wait() 返回的 waited | 调用→可发请求 | 醒晚补偿 | 距上次真正可发 |');
  say('|---|---|---|---|---|');
  for (let i = 0; i < g1.length; i++) {
    const gap = i === 0 ? null : g1[i].sendAt - g1[i - 1].sendAt;
    say(`| ${g1[i].i + 1} | ${Math.round(g1[i].rWaited)}ms | ${Math.round(g1[i].callToSend)}ms | ${Math.round(g1[i].late)}ms | ${gap === null ? '—（首次）' : Math.round(gap) + 'ms'} |`);
  }
  say('');
  const gaps = g1.slice(1).map((x, i) => x.sendAt - g1[i].sendAt);
  const gapsOk = gaps.every((g) => g >= 195);
  const firstOk = g1[0].rWaited === 0;
  const totalSpan = g1[g1.length - 1].sendAt - g1[0].sendAt;
  say(`- 第 1 次 \`waited\` = ${Math.round(g1[0].rWaited)}ms（空闲时不该等）⇒ ${firstOk ? '✅' : '❌'}`);
  say(`- 相邻两次「真正可发」的间隔 = ${gaps.map((g) => Math.round(g)).join(' / ')}ms（下限 200ms，判据 ≥195ms）⇒ ${gapsOk ? '✅' : '❌'}`);
  say(`- 首尾跨度 ${Math.round(totalSpan)}ms ≈ 4 个间隔 = 800ms ⇒ ${totalSpan >= 780 ? '✅' : '❌'}`);
  say('');
  say('> `调用→可发请求` 比 `waited` 大是 Windows 上取锁/读写状态文件的 IO 开销。');
  say('> `醒晚补偿` 是定时器/GC 抖动导致睡过头时，把 `lastAt` 推到**真实放行时刻**的量 ——');
  say('> 没有这一步，10ms 的迟到会从下一次的间隔里被扣掉（那就是真的放出了 189ms 的间隔）。');
  say('> 判据看的是「距上次真正可发」，那才是平台实际看到的请求间隔。');
  say('');
  record('间隔被强制', firstOk && gapsOk, `5 次请求全部按 ≥195ms 排开（实测 ${gaps.map((g) => Math.round(g)).join('/')}ms）`);

  // ---------- 2. 跨进程（并发起 3 个进程抢同一个 stateFile）
  say('## 2 跨进程生效（今天真正的坑：多个脚本各自 sleep）');
  say('');
  say('**同时**起 3 个独立 node 进程去抢同一个 stateFile，每个都是 `touch`（内部 = `wait()` + `note(200)`），`minIntervalMs=800`。');
  say('三者几乎同一时刻启动，如果没有共享状态就会在 100ms 内打满 3 次：');
  say('');
  say('```powershell');
  say('node bin/rate-gate.mjs touch --kind submit --min 800 --state <同一个stateFile> --json   # 三个进程同时');
  say('```');
  say('');
  const sf2 = sf('t2');
  const kids = [];
  for (let i = 0; i < 3; i++) {
    const outFile = path.join(tmpRoot, `child${i}.json`);
    const fd = fs.openSync(outFile, 'w');
    // stdio 直接接文件描述符（不走管道），子进程被强杀也不丢已写出的证据
    const p = spawn(process.execPath, [self, 'touch', '--kind', 'submit', '--min', '800', '--state', sf2, '--json'], {
      stdio: ['ignore', fd, fd],
    });
    kids.push({ i, p, fd, outFile });
  }
  const exits = await Promise.all(kids.map((k) => waitExit(k.p, 30000)));
  const childOut = kids.map((k, idx) => {
    try {
      fs.closeSync(k.fd);
    } catch {
      /* ignore */
    }
    const raw = fs.readFileSync(k.outFile, 'utf8');
    const j = raw.trim() ? JSON.parse(raw.trim()) : {};
    return {
      i: k.i,
      code: exits[idx].code,
      slotAt: j.slotAt,
      actualAt: j.actualAt,
      waited: j.waited,
      late: j.lateMs,
      count: j.count,
    };
  });
  say('| 进程 # | 退出码 | wait() 等的 | 醒晚补偿 | 真正可发时刻（epoch ms） | 该进程看到的计数 |');
  say('|---|---|---|---|---|---|');
  for (const c of childOut) {
    say(`| ${c.i + 1} | ${c.code} | ${c.waited === undefined ? '-' : Math.round(c.waited) + 'ms'} | ${c.late === undefined ? '-' : Math.round(c.late) + 'ms'} | ${c.actualAt ?? '-'} | ${c.count ?? '-'} |`);
  }
  say('');
  const okKids = childOut.every((c) => c.code === 0 && Number.isFinite(c.actualAt));
  const sorted = okKids ? [...childOut].sort((a, b) => a.actualAt - b.actualAt) : [];
  const cpGaps = okKids ? [sorted[1].actualAt - sorted[0].actualAt, sorted[2].actualAt - sorted[1].actualAt] : [0, 0];
  const cpGapOk = cpGaps.every((g) => g >= 795);
  const order = sorted.map((c) => c.count);
  const cpCountOk = okKids && order.join(',') === '1,2,3';
  say(`- 三个进程都正常退出 ⇒ ${okKids ? '✅' : '❌'}`);
  say(`- 三个「真正可发」时刻两两相邻差（排序后）= ${cpGaps.map((g) => Math.round(g)).join(' / ')}ms（要求 ≥800ms）⇒ ${cpGapOk ? '✅' : '❌'}`);
  say(`- 按发车顺序看到的计数 = ${order.join(' → ')}（要求 1 → 2 → 3：每个进程读到的都是别人写下的数）⇒ ${cpCountOk ? '✅' : '❌'}`);
  say('');
  say('这一步是**关键回归**：老做法是每个脚本自己 `await sleep(1500)`，三个脚本同时开跑 = 1.5s 内 3 次请求，');
  say('谁也不知道别人打了多少。现在第二个进程会读到第一个进程写下的 `lastAt` 预支槽，只能排到 800ms 之后。');
  say('');
  record('跨进程间隔共享', cpGapOk && cpCountOk, '子进程读得到别人的 lastAt，计数累加；并发起 3 个也不重叠');

  // ---------- 3. maxPerRun
  say('## 3 第 41 次被 maxPerRun 硬上限拦');
  say('');
  say('`minIntervalMs=0, maxPerRun=40`，先跑满 40 条成功记账，再试第 41 次：');
  say('');
  say('```js');
  say('for (let i = 0; i < 40; i++) { await gate.wait(); gate.note(200, "ok"); }');
  say('await gate.wait();   // ← 必须 throw');
  say('```');
  say('');
  const sf3 = sf('t3');
  const gate3 = makeGate({ kind: 'submit', minIntervalMs: 0, maxPerRun: 40, stateFile: sf3 });
  for (let i = 0; i < 40; i++) {
    gate3.waitSync();
    gate3.note(200, 'ok');
  }
  const st3 = gate3.stats();
  let e41 = null;
  try {
    gate3.waitSync();
  } catch (e) {
    e41 = e;
  }
  say(`- 40 条跑完后计数 = ${st3.count}/${st3.maxPerRun}，remaining = ${st3.remaining}`);
  say(`- 第 41 次 \`wait()\` ⇒ ${e41 ? `✅ 抛 ${e41.name}（code=${e41.code}）reason=${e41.detail?.reason}` : '❌ 没有抛错（上限失效）'}`);
  // 跨进程也要看见这个上限
  let child41 = null;
  try {
    execFileSync(process.execPath, [self, 'check', '--kind', 'submit', '--state', sf3, '--json'], { encoding: 'utf8' });
  } catch (e) {
    child41 = { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
  const child41Blocked = child41 && (child41.code === 2 || child41.code === 3);
  say(`- 另一个进程 \`check\` 同一 stateFile ⇒ ${child41Blocked ? `✅ 退出码 ${child41.code}（被拦）` : '❌ 放行了'}`);
  say('');
  record('maxPerRun 硬上限', !!e41 && child41Blocked, '第 41 次抛错，且跨进程同样被拦');

  // ---------- 4. 500 立刻熔断
  say('## 4 HTTP 500 立刻熔断（并且跨进程持久）');
  say('');
  say('```js');
  say('gate.note(500, "<html>Internal Server Error</html>");   // ← 必须立刻 throw');
  say('await gate.wait();                                        // ← 之后一次都不许发');
  say('```');
  say('');
  const sf4 = sf('t4');
  const gate4 = makeGate({ kind: 'submit', minIntervalMs: 0, maxPerRun: 40, stateFile: sf4 });
  gate4.waitSync();
  gate4.note(200, 'ok');
  let e500 = null;
  try {
    gate4.note(500, '<html>Internal Server Error</html>');
  } catch (e) {
    e500 = e;
  }
  say(`- 第一次 500 ⇒ ${e500 ? `✅ 抛 ${e500.name} reason=${e500.detail?.reason}` : '❌ 没抛（熔断失效）'}`);
  let eAfter = null;
  try {
    gate4.waitSync();
  } catch (e) {
    eAfter = e;
  }
  say(`- 之后的 \`wait()\` ⇒ ${eAfter ? `✅ 抛 ${eAfter.name}（一次都不放行）` : '❌ 还在放行'}`);
  let child4 = null;
  try {
    execFileSync(process.execPath, [self, 'check', '--kind', 'submit', '--state', sf4, '--json'], { encoding: 'utf8' });
  } catch (e) {
    child4 = e.status;
  }
  say(`- 新起的进程读同一 stateFile ⇒ ${child4 === 2 ? '✅ 退出码 2（跨进程熔断）' : `❌ 退出码 ${child4}`}`);
  say(`- 熔断详情落盘：${JSON.stringify(gate4.tripped)}`);
  say('');
  record('500 立刻熔断', !!e500 && !!eAfter && child4 === 2, '首次 500 即熔断，且熔断状态跨进程可见');

  // ---------- 5. 正文限流字样 / 不误伤判错
  say('## 5 正文字样：限流要熔断，普通判错不许熔断');
  say('');
  const bodyCases = [
    ['Download limit exceeded', true, '附件下载被限'],
    ['{"error":"Too Many Requests! Wait for 60s"}', true, 'SUSCTF 平台的纯文本 429 回显'],
    ['操作过于频繁，请稍后再试', true, '中文风控'],
    ['提交失败：该账号提交受限', true, '中文风控'],
    ['{"detail":"回答错误，请重新作答！"}', false, '工业互联网平台的普通判错（394 那 379 条就是它）'],
    ['{"detail":"已答对题目不能重复提交"}', false, '答对后重复提交的状态回显'],
    ['{"detail":"提交成功!"}', false, '成功回显（**≠ 判对**，要回查 is_correct）'],
  ];
  say('| 正文（截断） | 期望 | 实测 | 说明 |');
  say('|---|---|---|---|');
  let bodyPass = true;
  for (const [body, shouldTrip, note] of bodyCases) {
    const sg = makeGate({ kind: 'submit', minIntervalMs: 0, maxPerRun: 40, stateFile: sf(`b-${Math.random().toString(16).slice(2)}`) });
    sg.waitSync();
    let tripped = false;
    let reason = '';
    try {
      sg.note(400, body);
    } catch (e) {
      tripped = true;
      reason = e.detail?.reason || e.code;
    }
    const ok = tripped === shouldTrip;
    if (!ok) bodyPass = false;
    say(`| \`${body.slice(0, 44)}\` | ${shouldTrip ? '熔断' : '放行'} | ${tripped ? '熔断' : '放行'}${tripped ? ` (${reason})` : ''} | ${note} ${ok ? '✅' : '❌'} |`);
  }
  say('');
  record('正文限流字样', bodyPass, '限流字样熔断；「回答错误」等普通回绝不误伤');

  // ---------- 6. 连续 5xx
  say('## 6 非白名单 5xx：连续 3 次才熔断');
  say('');
  say('`504` 不在「立刻熔断」名单里（名单 = 429/500/502/503），靠「连续 3 次 5xx」兜底：');
  say('');
  const sf6 = sf('t6');
  const gate6 = makeGate({ kind: 'submit', minIntervalMs: 0, maxPerRun: 40, stateFile: sf6 });
  const seq = [];
  for (let i = 1; i <= 3; i++) {
    gate6.waitSync();
    try {
      gate6.note(504, 'Gateway Timeout');
      seq.push(`${i}:放行`);
    } catch (e) {
      seq.push(`${i}:熔断(${e.detail?.reason})`);
    }
  }
  say(`- 三次 504 的结果：${seq.join(' → ')}`);
  const seqOk = seq[0] === '1:放行' && seq[1] === '2:放行' && seq[2].startsWith('3:熔断');
  say(`- 判据：前两次不熔断（可能只是网关抖动），第三次熔断 ⇒ ${seqOk ? '✅' : '❌'}`);
  say('');
  record('连续 5xx 三次熔断', seqOk, '504×3 触发，前两次容忍');

  // ---------- 7. reset
  say('## 7 `reset` 把熔断清掉（确认平台已恢复后才有资格用）');
  say('');
  const before = gate4.stats();
  const rr = gate4.reset();
  const after = gate4.stats();
  let canPass = false;
  try {
    gate4.waitSync();
    canPass = true;
  } catch {
    canPass = false;
  }
  say(`- reset 前：tripped=${!!before.tripped}，count=${before.count}`);
  say(`- reset 后：tripped=${!!after.tripped}，count=${after.count}，stateFile=${rr.stateFile}`);
  say(`- reset 后 \`wait()\` ⇒ ${canPass ? '✅ 重新放行' : '❌ 仍然拦住'}`);
  say('');
  record('reset 生效', !after.tripped && canPass, '熔断与计数一起清零');

  // ---------- 8 CLI 子命令
  say('## 8 CLI 子命令实测（`status` / `check` / `touch` / `reset`，真起子进程跑命令行）');
  say('');
  say('上面 7 节走的是库接口。这里真起 node 子进程跑 CLI，确认参数解析与退出码：');
  say('');
  say('```powershell');
  say('node bin\\rate-gate.mjs status|check|touch|reset --state <临时状态文件>');
  say('```');
  say('');
  const sfCli = sf('cli');
  const runCli = (args) => {
    try {
      const out = execFileSync(process.execPath, [self, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, out };
    } catch (e) {
      return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') };
    }
  };
  const cliSteps = [
    ['status（空状态）', ['status', '--state', sfCli]],
    ['check --kind submit（未熔断 ⇒ 放行）', ['check', '--kind', 'submit', '--state', sfCli]],
    ['check --kind submit --no-sleep（只体检不占槽）', ['check', '--kind', 'submit', '--no-sleep', '--state', sfCli]],
    ['touch --kind download（占一次下载额度）', ['touch', '--kind', 'download', '--min', '200', '--state', sfCli]],
    ['status（submit / download 各记各的）', ['status', '--state', sfCli]],
    ['reset --kind download', ['reset', '--kind', 'download', '--state', sfCli]],
    ['status --json', ['status', '--json', '--state', sfCli]],
  ];
  // 造一个 500 熔断态，验证 check 的退出码 2。
  // 注意顺序：必须在跑完上面 7 步**之后**再造熔断 —— 原先这段放在循环前面，
  // 结果第 1 步 `status（空状态）` 就撞上熔断态，退出码序列全错（2026-10-18 修）。
  const tripNow = () => {
    const gTrip = makeGate({ kind: 'submit', minIntervalMs: 0, stateFile: sfCli });
    try {
      gTrip.waitSync();
      gTrip.note(500, 'Internal Server Error');
    } catch {
      /* 熔断即预期 */
    }
  };
  cliSteps.push(['check --kind submit（熔断态 ⇒ 必须 exit 2）', ['check', '--kind', 'submit', '--state', sfCli], tripNow]);
  cliSteps.push(['reset（收尾）', ['reset', '--state', sfCli]]);

  const cliCodes = [];
  for (const [label, args, before] of cliSteps) {
    if (before) before();
    const r = runCli(args);
    cliCodes.push({ label, code: r.code });
    say(`\`${label}\` → **exit=${r.code}**`);
    say('');
    say('```text');
    for (const l of r.out.trim().split(/\r?\n/)) say(l);
    say('```');
    say('');
  }
  const expectCodes = [0, 0, 0, 0, 0, 0, 0, 2, 0];
  const cliOk = cliCodes.every((c, i) => c.code === expectCodes[i]);
  say(`- 退出码序列 = ${cliCodes.map((c) => c.code).join(', ')}（期望 ${expectCodes.join(', ')}：0 正常 / 2 熔断）⇒ ${cliOk ? '✅' : '❌'}`);
  say('- `check` 的退出码可以直接进 shell 判断：`node bin\\rate-gate.mjs check --kind submit || echo "别交了"`');
  say('');
  record('CLI 子命令', cliOk, 'status/check/touch/reset 退出码符合约定（含熔断时 exit 2）');

  // ---------- 9 锁不会被偷（staleMs 漂移 / 无主释放 / 强删 ABA 的回归）
  say('## 9 锁不会被偷：死锁才清、活锁只等、释放验 token');
  say('');
  say('2026-10-18 在这台机器上实测确认的三个缺陷（都不在旧的自测覆盖里）：');
  say('');
  say('1. `note()` 用默认 `staleMs=10000`，而 `wait()` 持锁可睡 `max(10000, 3*min+5000)`；');
  say('   min≥3.3s 时持锁进程在锁里睡过 10s，就被别的进程判过期删锁，两个进程一起进临界区（间隔失守）；');
  say('2. 释放不校验持有者：A 的 `finally` 可能删掉 B 刚抢到的锁（ABA）；');
  say('3. 8 秒拿不到锁就**无条件 unlink** 重试，最多 5 次：活锁也能删，而 `wait()` 睡 8s 以上是正常现象。');
  say('');
  say('现在：staleMs 由 minIntervalMs 推导且**全入口一致**；清锁前先问 `pid` 活没活；清锁先 rename 再核对内容；释放前读回比对 token。');
  say('');
  const li = __lockInternals;

  // 9.1 死锁（pid 已不存在）→ 当残留清掉，不卡死；老格式 `pid iso` 也认
  say('### 9.1 持锁进程已死 ⇒ 锁被当残留清掉（不卡死）');
  say('');
  const sf9a = sf('t9a');
  const deadPid = li.findDeadPid();
  // 注意 mtime 是「刚刚」：这里专测 pid 判死，不靠时间兜底
  fs.writeFileSync(sf9a + '.lock', JSON.stringify({ pid: deadPid, token: 'crashed', at: Date.now(), holdUntil: 0 }), 'utf8');
  let ok91 = false;
  let ms91 = 0;
  try {
    const t0 = Date.now();
    const g = makeGate({ kind: 'submit', minIntervalMs: 0, stateFile: sf9a, lockTimeoutMs: 200, lockMaxWaitMs: 1500 });
    g.waitSync();
    g.note(200, 'ok');
    ms91 = Date.now() - t0;
    ok91 = true;
  } catch (e) {
    ok91 = false;
    say(`- ❌ 抛错：${e.message}`);
  }
  const left91 = fs.existsSync(sf9a + '.lock');
  const legacy = li.parseLockInfo('424242 2026-10-18T00:00:00.000Z');
  const legacyOk = !!legacy && legacy.pid === 424242;
  say(`- 伪造残留锁（pid=${deadPid} 已不存在，mtime=刚刚）⇒ ${ok91 ? '✅ 立刻抢占成功' : '❌ 没抢到'}，耗时 ${ms91}ms`);
  say(`- 跑完后锁文件 ${left91 ? '❌ 还留着（泄漏）' : '✅ 已正常释放'}`);
  say(`- 老格式 \`pid iso\` 也能解析（升级前残留的锁）⇒ ${legacyOk ? '✅' : '❌'} pid=${legacy?.pid}`);
  say('');
  record('残留锁（死 pid）可清', ok91 && !left91 && legacyOk && ms91 < 1500, `死 pid 锁 ${ms91}ms 内清掉并跑完`);

  // 9.2 活锁（持锁者还活着 + 锁很老）→ 绝不清，明确报错（staleMs 漂移 + 强删两条缺陷的回归）
  say('### 9.2 持锁进程还活着 ⇒ 锁多老都不许清，只许等 + 明确报错');
  say('');
  const sf9b = sf('t9b');
  const liveBody = JSON.stringify({ pid: process.pid, token: 'holder-alive', at: Date.now() - 120000, holdUntil: Date.now() - 120000 });
  fs.writeFileSync(sf9b + '.lock', liveBody, 'utf8');
  const ancient = new Date(Date.now() - 120000);
  fs.utimesSync(sf9b + '.lock', ancient, ancient); // 锁「看起来」已经 120s 没动
  say('伪造一把「持锁者 = 本进程（活着）、mtime = 120s 前」的锁，再用 `minIntervalMs=12000` 的闸去 `note()`（>8s 强删阈值）：');
  say('');
  let e92 = null;
  const t92 = Date.now();
  try {
    const g = makeGate({ kind: 'submit', minIntervalMs: 12000, stateFile: sf9b, lockTimeoutMs: 150, lockMaxWaitMs: 900 });
    g.note(200, 'ok');
  } catch (e) {
    e92 = e;
  }
  const ms92 = Date.now() - t92;
  const body92 = fs.existsSync(sf9b + '.lock') ? fs.readFileSync(sf9b + '.lock', 'utf8') : null;
  const untouched92 = body92 === liveBody;
  const said92 = !!e92 && /仍存活/.test(e92.message) && /pid=/.test(e92.message);
  say(`- \`note()\` 结果 ⇒ ${e92 ? `✅ 抛错（不再盲删）` : '❌ 竟然放行了（活锁被删）'}`);
  say(`- 报错内容 ⇒ ${said92 ? '✅ 明确指名 pid 仍存活' : '❌ 没有说清'}`);
  say(`   \`${e92 ? e92.message : '-'}\``);
  say(`- 锁文件内容 ⇒ ${untouched92 ? '✅ 原封不动（token 还是 holder-alive）' : `❌ 被改了：${String(body92).slice(0, 120)}`}`);
  say(`- 状态文件 ⇒ ${!fs.existsSync(sf9b) ? '✅ 没被写（确认没进临界区）' : '❌ 被写了（进了临界区）'}`);
  say(`- 等待 ${ms92}ms 后放弃（硬上限 900ms）`);
  // 只读入口（CLI status / check --no-sleep）不许因为别人在锁里长睡就失败或被拖住
  let readOk92 = false;
  let readMs92 = 0;
  try {
    const tRead = Date.now();
    readOk92 = !!readGateState({ stateFile: sf9b });
    readMs92 = Date.now() - tRead;
  } catch {
    readOk92 = false;
  }
  say(`- 同一时刻 \`readGateState()\`（＝CLI \`status\`）⇒ ${readOk92 ? '✅ 仍读到快照' : '❌ 也失败了'}，耗时 ${readMs92}ms（不该被活锁拖住）`);
  say('');
  record(
    '活锁不被清',
    !!e92 && said92 && untouched92 && !fs.existsSync(sf9b) && readOk92 && readMs92 < 1000,
    '持锁者活着就只等不删，超时报错；status 仍可读',
  );

  // 9.3 无主释放（ABA）→ 别人的 token 不许删
  say('### 9.3 释放要验 token：A 的 finally 不许删掉 B 的锁（ABA）');
  say('');
  const sf9c = sf('t9c');
  const lock9c = sf9c + '.lock';
  const ownerA = { token: 'token-A' };
  li.acquireLockSync(lock9c, ownerA, { staleMs: 10000 });
  const releasedByB = li.releaseLockSync(lock9c, { token: 'token-B' }); // B 不是持有者
  const stillLocked = fs.existsSync(lock9c);
  const info9c = stillLocked ? li.parseLockInfo(fs.readFileSync(lock9c, 'utf8')) : null;
  const releasedByA = li.releaseLockSync(lock9c, ownerA);
  const gone9c = !fs.existsSync(lock9c);
  say(`- A 持锁（token-A）后，B 用 token-B 释放 ⇒ ${releasedByB ? '❌ 删了' : '✅ 拒绝删除'}`);
  say(`- 锁还在且仍是 A 的 ⇒ ${stillLocked && info9c?.token === 'token-A' ? '✅' : '❌'}`);
  say(`- A 用 token-A 释放 ⇒ ${releasedByA && gone9c ? '✅ 删除成功' : '❌ 释放失败'}`);
  say('');
  record('释放验 token（ABA）', !releasedByB && stillLocked && info9c?.token === 'token-A' && releasedByA && gone9c, '非持有者删不掉锁，持有者能删');

  // 9.4 真并发：3 个进程同时 wait，min=8500（>8s 强删阈值）——间隔仍 ≥ minIntervalMs
  say('### 9.4 三进程同时 `wait()`：真实间隔仍 ≥ minIntervalMs');
  say('');
  say('`minIntervalMs=8500`（故意设在旧的「8 秒强删」阈值之上）：三个进程几乎同时启动，');
  say('如果后来者把前者正在 `sleep` 的锁当死锁删掉，第三个就会和前两个挤在同一时刻发车。');
  say('');
  const sf9d = sf('t9d');
  const kids9 = [];
  for (let i = 0; i < 3; i++) {
    const outFile = path.join(tmpRoot, `child9-${i}.json`);
    const fd = fs.openSync(outFile, 'w');
    const p = spawn(process.execPath, [self, 'touch', '--kind', 'submit', '--min', '8500', '--state', sf9d, '--json'], {
      stdio: ['ignore', fd, fd],
    });
    kids9.push({ i, p, fd, outFile });
  }
  const exits9 = await Promise.all(kids9.map((k) => waitExit(k.p, 60000)));
  const out9 = kids9.map((k, idx) => {
    try {
      fs.closeSync(k.fd);
    } catch {
      /* ignore */
    }
    const raw = fs.readFileSync(k.outFile, 'utf8');
    const j = raw.trim() ? JSON.parse(raw.trim()) : {};
    return { i: k.i, code: exits9[idx].code, actualAt: j.actualAt, waited: j.waited, count: j.count };
  });
  const ok9 = out9.every((c) => c.code === 0 && Number.isFinite(c.actualAt));
  const sorted9 = ok9 ? [...out9].sort((a, b) => a.actualAt - b.actualAt) : [];
  const gaps9 = ok9 ? [sorted9[1].actualAt - sorted9[0].actualAt, sorted9[2].actualAt - sorted9[1].actualAt] : [0, 0];
  const gapOk9 = gaps9.every((g) => g >= 8495);
  say('| 进程 # | 退出码 | wait() 等的 | 真正可发时刻 |');
  say('|---|---|---|---|');
  for (const c of out9) {
    say(`| ${c.i + 1} | ${c.code} | ${c.waited === undefined ? '-' : Math.round(c.waited) + 'ms'} | ${c.actualAt ?? '-'} |`);
  }
  say('');
  say(`- 三个进程都正常退出 ⇒ ${ok9 ? '✅' : '❌'}`);
  say(`- 排序后相邻间隔 = ${gaps9.map((g) => Math.round(g)).join(' / ')}ms（下限 8500ms，判据 ≥8495ms）⇒ ${gapOk9 ? '✅' : '❌'}`);
  say(`- 锁文件残留 ⇒ ${fs.existsSync(sf9d + '.lock') ? '❌ 有泄漏' : '✅ 无'}`);
  say('');
  record('并发 wait 间隔仍 ≥ minIntervalMs', ok9 && gapOk9 && !fs.existsSync(sf9d + '.lock'), `min=8500 三进程实测 ${gaps9.map((g) => Math.round(g)).join('/')}ms`);

  // ---------- 结论
  say('## 结论');
  say('');
  say('| # | 验收项 | 结果 |');
  say('|---|---|---|');
  results.forEach((r, i) => say(`| ${i + 1} | ${r.name} | ${r.pass ? '✅ PASS' : '❌ FAIL'} |`));
  say('');
  const allPass = results.every((r) => r.pass);
  say(allPass
    ? '**全部通过**：间隔被强制、跨进程共享一套计数、maxPerRun 第 41 次必拦、500 立刻熔断且跨进程持久、限流字样识别不误伤「回答错误」、连续 5xx 兜底、reset 可恢复、锁不会被偷（死锁才清 / 活锁只等 / 释放验 token）。'
    : '**存在失败项**，见上表，别拿这个闸去跑真平台。');
  say('');
  say('### 复跑方式');
  say('');
  say('```powershell');
  say('node bin\\rate-gate.mjs selftest                        # 控制台看结果');
  say('node bin\\rate-gate.mjs selftest --md-out docs\\rate-gate-自测.md   # 重新生成本文件');
  say('```');
  say('');
  say(`（本报告由 \`node bin/rate-gate.mjs selftest --md-out\` 自动生成，表格里的数字是本次实跑值。）`);

  const md = lines.join('\n') + '\n';
  if (mdOut) {
    const p = path.resolve(mdOut);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, md, 'utf8');
    console.log(`\n[✓] 报告已写入 ${p}（UTF-8 无 BOM，${Buffer.byteLength(md, 'utf8')} 字节）`);
  }
  if (!hasFlag('keep')) {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  } else {
    console.log(`[i] --keep：临时目录保留在 ${tmpRoot}`);
  }
  return allPass ? 0 : 1;
}

// ---------------------------------------------------------------- 入口

const isMain = (() => {
  try {
    return process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const cmd = argv[0];
  if (cmd === 'selftest') {
    runSelftest(argVal('md-out', null))
      .then((code) => {
        process.exitCode = code;
      })
      .catch((e) => {
        console.error('[rate-gate] 自测异常：', e);
        process.exitCode = 1;
      });
  } else {
    process.exitCode = main();
  }
}
