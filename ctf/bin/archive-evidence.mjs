#!/usr/bin/env node
/**
 * archive-evidence.mjs —— 证据归档器（防工作区被清空）
 *
 * 由来（2026-10-17 真实事故）：
 *   赛后工作区被清空，`exp/seusus-ctf/` 整个消失 ⇒ 5 篇 WP 的「原始证据」只能标
 *   「源记录未保留」，flag 与死路的可复算性直接归零。赛中最容易忽略的一件事：
 *   证据只落在**工作区里**，而工作区不归我们保管。
 *
 *   所以本工具只干一件事：把题目证据目录打成 zip，放进一个**工作区外面**的归档根，
 *   并在 zip 内放一份 `ARCHIVE.json` 把「哪个文件、多大、sha256 多少」写死 ——
 *   将来只要拿到 zip，就能逐字节证明 WP 引用的证据就是当初那份。
 *
 * 用法：
 *   node bin/archive-evidence.mjs --qid 389 --src exp\seusus-ctf\389\raw [--src <更多>...] \
 *        [--out <归档根，**建议放在工作区外**>] [--root <工作区，默认 cwd>] [--force] [--json]
 *   node bin/archive-evidence.mjs --verify <zip>          # 就地校验 zip 与 ARCHIVE.json
 *   node bin/archive-evidence.mjs --selftest [--md-out docs\archive-evidence-自测.md] [--keep]
 *
 * 行为：
 *   - 产物：`<out>/<qid>/<qid>_evidence_<yyyymmdd-HHMM>.zip`
 *   - zip 里：`ARCHIVE.json` + 每个源文件（路径 = 相对 `--root` 的相对路径，保持目录结构）
 *   - **幂等**：内容（每个文件的相对路径 + size + sha256 的集合）没变时不会重复造包，
 *     而是提示已有的那一份并打印它的 sha256；`--force` 才重新打包
 *   - 打印 zip 的 sha256（写进 flag-ledger / WP 时抄这个）
 *   - **多 agent 并发安全**：`<out>/<qid>/index.json` 的「读 → 追加 → 写」整段在一把本地小锁里
 *     （同目录 `index.json.lock`，`wx` 抢占、stale 10s 且持有者已死才回收、用完删），
 *     等锁上限 30s（可用 env `ARCHIVE_LOCK_WAIT_MS` 覆盖）；抢不到锁就报错退出，绝不无锁裸写。
 *     zip 用 `'wx'` 独占创建 + 撞名重试（`-2 / -3 …`），不再「先 existsSync 再写」。
 *     多进程归档**同一题**不会丢索引记录、不会互相覆盖 zip；不同题各用各的锁，互不阻塞。
 *
 * 实现说明：零第三方依赖，zip 容器是手写的（deflate 用 node:zlib，CRC32 自带表），
 * 因为「归档工具本身依赖一堆 npm 包」在断网/清空环境里正是最不该有的脆弱点。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

export const ARCHIVE_VERSION = 1;
const MANIFEST_NAME = 'ARCHIVE.json';
const FILES_PREFIX = 'files/';

const DEFAULT_PYTHON = 'C:\\Users\\幺零零\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------- CRC32 + zip 容器

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  return { date, time };
}

/**
 * 手写 zip（store / deflate 择优，UTF-8 文件名 flag 0x0800）
 * @param {{name: string, data: Buffer, mtime?: Date}[]} entries
 */
export function buildZip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = crc32(e.data);
    const deflated = zlib.deflateRawSync(e.data, { level: 9 });
    const useDeflate = deflated.length < e.data.length;
    const body = useDeflate ? deflated : e.data;
    const method = useDeflate ? 8 : 0;
    const { date, time } = dosDateTime(e.mtime || new Date());

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // version needed
    lh.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(e.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    local.push(lh, nameBuf, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(e.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);

    offset += lh.length + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...local, cd, eocd]);
}

/** 读回 zip（用于 --verify：逐条 CRC 校验 + 解压内容对 sha256） */
export function readZip(buf) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是 zip 文件（找不到 EOCD 记录）');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16);
  const out = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`中央目录损坏 @${p}`);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (buf.readUInt32LE(lho) !== 0x04034b50) throw new Error(`本地头损坏: ${name}`);
    const lNameLen = buf.readUInt16LE(lho + 26);
    const lExtraLen = buf.readUInt16LE(lho + 28);
    const dataStart = lho + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    out.push({
      name,
      method,
      compSize,
      uncompSize,
      size: data.length,
      crc,
      crcOk: crc32(data) === crc,
      sizeOk: data.length === uncompSize,
      dataStart,
      data,
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// ---------------------------------------------------------------- 收集源文件

function walk(abs, root, acc, seenDirs) {
  const st = fs.statSync(abs); // 跟随符号链接（证据目录里常有指向大文件的 link）
  if (st.isDirectory()) {
    const real = fs.realpathSync(abs);
    if (seenDirs.has(real)) return acc; // 防符号链接成环
    seenDirs.add(real);
    const names = fs.readdirSync(abs).sort();
    for (const n of names) walk(path.join(abs, n), root, acc, seenDirs);
    return acc;
  }
  if (!st.isFile()) return acc; // 跳过 socket / fifo / 设备
  const data = fs.readFileSync(abs);
  acc.push({
    abs,
    rel: relFor(abs, root),
    size: data.length,
    sha256: sha256(data),
    mtime: st.mtime,
    data,
  });
  return acc;
}

function relFor(abs, root) {
  const r = path.relative(root, abs);
  if (r && !r.startsWith('..') && !path.isAbsolute(r)) return r.split(path.sep).join('/');
  // 不在 --root 下（例如归档根/临时目录里的东西）：放进 _external/ 保持可追溯
  return path.posix.join('_external', path.basename(abs).replace(/:/g, '_'));
}

function uniqueRel(rel, used) {
  if (!used.has(rel)) {
    used.add(rel);
    return rel;
  }
  for (let n = 2; ; n++) {
    const c = `_dup${n}/${rel}`;
    if (!used.has(c)) {
      used.add(c);
      return c;
    }
  }
}

/** `--src` 先按 cwd 解析，解析不到再按 `--root` 解析（两种写法都能用：绝对路径 / 相对工作区） */
function resolveSrc(s, root) {
  const a = path.resolve(s);
  if (fs.existsSync(a)) return a;
  const b = path.resolve(root, s);
  if (fs.existsSync(b)) return b;
  throw new Error(`--src 不存在: ${s}（按 cwd 试过 ${a}，按 --root 试过 ${b}）`);
}

function collect(srcArgs, root) {
  const used = new Set();
  const files = [];
  const sources = [];
  for (const s of srcArgs) {
    const abs = resolveSrc(s, root);
    sources.push({ arg: s, abs, kind: fs.statSync(abs).isDirectory() ? 'dir' : 'file' });
    const acc = walk(abs, root, [], new Set());
    for (const f of acc) files.push({ ...f, rel: uniqueRel(f.rel, used) });
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, sources };
}

function contentIdOf(files) {
  const lines = files.map((f) => `${f.rel}\t${f.size}\t${f.sha256}`).join('\n');
  return sha256(Buffer.from(lines, 'utf8'));
}

const stamp = (d = new Date()) =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;

function readIndex(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return { version: ARCHIVE_VERSION, qid: null, archives: [] };
  }
}

function writeIndex(p, idx) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(idx, null, 1) + '\n', 'utf8');
  fs.renameSync(tmp, p); // 原子替换：读者要么看到旧索引、要么看到新索引，不会是半个文件
}

// ---------------------------------------------------------------- 本地小锁（零依赖）
//
// 为什么需要：`index.json` 的「读 → push → 写」是裸读改写，两个进程同时归档同一题时，
// 后写的那个会把先写的那条记录抹掉（实测 6 进程并发 ⇒ 只剩 3 条）。锁放在被保护的
// 文件旁边（`<index>.lock`），用 `wx` 原子创建来抢锁，用完删掉。
//
// stale：锁文件超过 10s 且**里面的 pid 已经不在**才算残留锁（进程崩了/被 kill 才会留下）。
// 只按时间不看 pid 会把「打包慢但还活着」的进程的锁抢走 ⇒ 两个进程同时改索引，等于没锁。
// 等锁上限 30s（可用 ARCHIVE_LOCK_WAIT_MS 覆盖，自测里用得到）；超时直接报错，绝不无锁写。

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = Number(process.env.ARCHIVE_LOCK_WAIT_MS) > 0 ? Number(process.env.ARCHIVE_LOCK_WAIT_MS) : 30_000;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, ms); // 同步睡（本工具全程同步，别用 setTimeout 死转）

export function lockPathFor(p) { return `${p}.lock`; }

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } // EPERM = 进程在但没权限
}

export function acquireLock(lockPath, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx'); // 原子创建：只有一个进程能成功
      try { fs.writeSync(fd, `${process.pid}\n${new Date().toISOString()}\n`); } finally { fs.closeSync(fd); }
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const st = fs.statSync(lockPath);
        const owner = Number(String(fs.readFileSync(lockPath, 'utf8')).split('\n')[0]) || 0;
        if (Date.now() - st.mtimeMs > staleMs && !pidAlive(owner)) {
          fs.unlinkSync(lockPath); // 残留锁（持有者已死）⇒ 清掉重抢
          continue;
        }
      } catch {
        sleepSync(10); // 锁刚被持有者删掉/正在写 ⇒ 稍等再试
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`等锁超时（${waitMs}ms）：${lockPath}\n  若确认没有别的进程在归档同一题，删掉这个锁文件再重试。`);
      }
      sleepSync(15 + Math.floor(Math.random() * 25)); // 抖动，避免两进程同频互抢
    }
  }
}

export function releaseLock(lockPath) {
  try { fs.unlinkSync(lockPath); } catch { /* 已被清掉就算了 */ }
}

export function withLock(lockPath, fn) {
  acquireLock(lockPath);
  try { return fn(); } finally { releaseLock(lockPath); }
}


// ---------------------------------------------------------------- 主流程

export function archiveEvidence(opts) {
  const { qid, srcArgs } = opts;
  const root = path.resolve(opts.root || process.cwd());
  const out = path.resolve(opts.out || path.join(root, 'archive'));
  const force = !!opts.force;
  const log = opts.log || ((s) => console.log(s));

  if (!qid) throw new Error('缺 --qid');
  if (!srcArgs || !srcArgs.length) throw new Error('缺 --src（可给多个：--src a --src b）');

  const { files, sources } = collect(srcArgs, root);
  if (!files.length) throw new Error('--src 里没有任何文件（空目录？）');
  const contentId = contentIdOf(files);
  const totalBytes = files.reduce((s, f) => s + f.size, 0);

  const dir = path.join(out, qid);
  fs.mkdirSync(dir, { recursive: true });
  const indexPath = path.join(dir, 'index.json');
  const lockPath = lockPathFor(indexPath);
  // 幂等预检（锁内读，避免读到别的进程正在改的那一版）
  const prev = withLock(lockPath, () => {
    const idx0 = readIndex(indexPath);
    return (Array.isArray(idx0.archives) ? idx0.archives : [])
      .find((a) => a.contentId === contentId && fs.existsSync(path.join(dir, a.zip))) || null;
  });
  if (prev && !force) {
    const zipPath = path.join(dir, prev.zip);
    const zipSha = sha256(fs.readFileSync(zipPath));
    log(`[=] 内容未变（contentId ${contentId.slice(0, 16)}…），不重复打包。`);
    log(`    已有归档：${zipPath}`);
    log(`    zip sha256：${zipSha}`);
    log(`    需要重打时加 --force。`);
    return { status: 'duplicate', zipPath, zipSha256: zipSha, contentId, manifest: null, fileCount: files.length, totalBytes };
  }
  if (prev && force) log(`[!] --force：忽略已有归档 ${prev.zip}，按当前内容重新打包。`);

  const packedAt = new Date();
  const manifest = {
    tool: 'archive-evidence.mjs',
    version: ARCHIVE_VERSION,
    qid,
    packedAt: packedAt.toISOString(),
    packedAtLocal: `${packedAt.getFullYear()}-${String(packedAt.getMonth() + 1).padStart(2, '0')}-${String(packedAt.getDate()).padStart(2, '0')} ${String(packedAt.getHours()).padStart(2, '0')}:${String(packedAt.getMinutes()).padStart(2, '0')}:${String(packedAt.getSeconds()).padStart(2, '0')}`,
    root,
    archiveRoot: out,
    contentId,
    sources,
    fileCount: files.length,
    totalBytes,
    files: files.map((f) => ({
      path: f.rel,
      size: f.size,
      sha256: f.sha256,
      mtime: f.mtime.toISOString(),
    })),
  };

  const entries = [
    { name: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest, null, 1) + '\n', 'utf8'), mtime: packedAt },
    ...files.map((f) => ({ name: FILES_PREFIX + f.rel, data: f.data, mtime: f.mtime })),
  ];
  // 造包（慢活）放在锁外：锁里只留「读索引 → 定名 → 写包 → 写索引」这一小段
  const zipBuf = buildZip(entries);
  const zipSha256 = sha256(zipBuf);

  const packed = withLock(lockPath, () => {
    const idx = readIndex(indexPath);
    idx.qid = qid;
    if (!Array.isArray(idx.archives)) idx.archives = [];
    // 锁内复查：等锁期间可能有别的进程刚按同一内容打完包 ⇒ 复用它的，不再造第二个
    const dup = idx.archives.find((a) => a.contentId === contentId && fs.existsSync(path.join(dir, a.zip)));
    if (dup && !force) {
      const zipPath = path.join(dir, dup.zip);
      return { status: 'duplicate', zipPath, zipSha256: sha256(fs.readFileSync(zipPath)), reused: true };
    }
    // 文件名冲突（同一分钟打两次 + --force / 多进程）时加 -2 / -3：
    // 用 'wx' 独占创建，撞名由内核来判（先 existsSync 再 writeFileSync 是 TOCTOU，两进程会互相覆盖）
    const baseName = `${qid}_evidence_${stamp(packedAt)}`;
    let zipName = `${baseName}.zip`;
    let zipPath = path.join(dir, zipName);
    for (let n = 2; ; n++) {
      try {
        fs.writeFileSync(zipPath, zipBuf, { flag: 'wx' }); // 'wx' = 不存在才创建，已存在抛 EEXIST
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (n > 999) throw new Error(`同一分钟内 ${baseName}*.zip 已有 999 个，先清理 ${dir}`);
        zipName = `${baseName}-${n}.zip`;
        zipPath = path.join(dir, zipName);
      }
    }
    idx.archives.push({
      contentId,
      zip: zipName,
      zipSha256,
      at: manifest.packedAt,
      fileCount: files.length,
      totalBytes,
      forced: !!dup,
    });
    idx.updatedAt = manifest.packedAt;
    writeIndex(indexPath, idx); // tmp + rename，且整段在锁内 ⇒ 并发归档不丢记录
    return { status: dup ? 'forced' : 'created', zipPath, zipSha256 };
  });

  if (packed.reused) {
    log(`[=] 内容未变（contentId ${contentId.slice(0, 16)}…），并发归档里已有同样的包，复用它。`);
    log(`    已有归档：${packed.zipPath}`);
    log(`    zip sha256：${packed.zipSha256}`);
    return { status: 'duplicate', zipPath: packed.zipPath, zipSha256: packed.zipSha256, contentId, manifest: null, fileCount: files.length, totalBytes };
  }

  log(`[✓] 已归档 ${files.length} 个文件（${totalBytes} B）→ ${packed.zipPath}`);
  log(`    zip sha256：${packed.zipSha256}`);
  log(`    核对索引：${indexPath}`);
  if (!out.startsWith(root)) {
    log(`    （归档根在工作区之外 ✅ —— 工作区被清也不影响这份证据）`);
  } else {
    log(`    [!] 归档根仍在工作区内（${out}）：今天的事故正是「工作区被清」⇒ 建议 --out 指到工作区外面。`);
  }
  return { status: packed.status, zipPath: packed.zipPath, zipSha256: packed.zipSha256, contentId, manifest, fileCount: files.length, totalBytes };
}

export function verifyArchive(zipPath) {
  const buf = fs.readFileSync(zipPath);
  const entries = readZip(buf);
  const problems = [];
  for (const e of entries) if (!e.crcOk || !e.sizeOk) problems.push(`${e.name}: CRC/长度不符`);
  const mEntry = entries.find((e) => e.name === MANIFEST_NAME);
  if (!mEntry) problems.push(`zip 里缺 ${MANIFEST_NAME}`);
  const manifest = mEntry ? JSON.parse(mEntry.data.toString('utf8')) : null;
  const rows = [];
  if (manifest) {
    const byName = new Map(entries.map((e) => [e.name, e]));
    for (const f of manifest.files || []) {
      const e = byName.get(FILES_PREFIX + f.path);
      if (!e) {
        problems.push(`清单里的文件在 zip 里找不到: ${f.path}`);
        rows.push({ path: f.path, ok: false, note: '缺失' });
        continue;
      }
      const actual = sha256(e.data);
      const ok = actual === f.sha256 && e.size === f.size;
      if (!ok) problems.push(`${f.path}: sha256/size 与 ARCHIVE.json 不符`);
      rows.push({ path: f.path, size: e.size, sha256: actual, expect: f.sha256, ok });
    }
  }
  return {
    zipPath,
    zipSha256: sha256(buf),
    entryCount: entries.length,
    manifest,
    rows,
    problems,
    ok: problems.length === 0,
  };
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
function srcArgs() {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--src' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]);
  }
  return out;
}

function usage() {
  console.log(`archive-evidence.mjs —— 证据归档（防工作区被清空）

  node bin/archive-evidence.mjs --qid <题号> --src <证据目录或文件> [--src <更多>...]
       [--out <归档根，建议工作区外>] [--root <工作区，默认 cwd>] [--force] [--json]
  node bin/archive-evidence.mjs --verify <zip>
  node bin/archive-evidence.mjs --selftest [--md-out <md路径>] [--keep]

  产物: <out>/<qid>/<qid>_evidence_<yyyymmdd-HHMM>.zip（内含 ARCHIVE.json + files/**）
  幂等: 内容没变就不重打（提示已有包 + 它的 sha256）；--force 才重打`);
}

function main() {
  if (!argv.length || hasFlag('help') || argv[0] === 'help') {
    usage();
    return 0;
  }

  if (hasFlag('verify')) {
    const zipPath = path.resolve(argVal('verify', ''));
    if (!fs.existsSync(zipPath)) {
      console.error(`[✗] 找不到 ${zipPath}`);
      return 1;
    }
    const r = verifyArchive(zipPath);
    if (hasFlag('json')) {
      console.log(JSON.stringify({ ...r, rows: r.rows, manifest: r.manifest?.files?.length }, null, 1));
    } else {
      console.log(`zip: ${r.zipPath}`);
      console.log(`zip sha256: ${r.zipSha256}`);
      console.log(`条目数: ${r.entryCount}`);
      if (r.manifest) {
        console.log(`qid=${r.manifest.qid}  打包时间=${r.manifest.packedAtLocal}  源根=${r.manifest.root}`);
        console.log('文件（逐条对 sha256）：');
        for (const row of r.rows) {
          console.log(`  ${row.ok ? '✓' : '✗'} ${row.path}  ${row.size} B  ${String(row.sha256).slice(0, 16)}…  ${row.ok ? '' : '≠ ' + String(row.expect || '').slice(0, 16) + '…'}`);
        }
      }
      console.log(r.problems.length ? `[✗] 校验不通过：\n  - ${r.problems.join('\n  - ')}` : '[✓] 校验通过：每个文件都与 ARCHIVE.json 逐字节一致');
    }
    return r.ok ? 0 : 1;
  }

  if (hasFlag('selftest')) {
    runSelftest(argVal('md-out', null));
    return 0; // 自测的真实退出码由 runSelftest 写进 process.exitCode
  }

  const qid = argVal('qid', null);
  const src = srcArgs();
  if (!qid || !src.length) {
    console.error('[✗] 缺 --qid 或 --src\n');
    usage();
    return 1;
  }
  let r;
  try {
    r = archiveEvidence({
      qid,
      srcArgs: src,
      root: argVal('root', process.cwd()),
      out: argVal('out', undefined),
      force: hasFlag('force'),
    });
  } catch (e) {
    // 等锁超时之类：明确报错、非零退出。**绝不**为了「先把活干完」而绕开锁裸写索引。
    console.error(`[✗] ${e.message}`);
    return 1;
  }
  if (hasFlag('json')) {
    console.log(JSON.stringify({ status: r.status, zip: r.zipPath, zipSha256: r.zipSha256, contentId: r.contentId, fileCount: r.fileCount, totalBytes: r.totalBytes }, null, 1));
  }
  return 0;
}

// ---------------------------------------------------------------- 自测

function runSelftest(mdOut) {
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

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-selftest-'));
  const ws = path.join(tmp, 'ws');
  const outRoot = path.join(tmp, 'archive-out');
  const evid = path.join(ws, 'exp', 'seusus-ctf', '389', 'raw');
  fs.mkdirSync(path.join(evid, 'sub'), { recursive: true });
  const py = fs.existsSync(process.env.SELFTEST_PYTHON || DEFAULT_PYTHON) ? process.env.SELFTEST_PYTHON || DEFAULT_PYTHON : null;

  const write = (p, s) => fs.writeFileSync(p, s, 'utf8');
  write(path.join(evid, 'answer.txt'), 'flag{selftest_not_a_real_flag}\n');
  write(path.join(evid, 'notes.md'), '# 389 卦名→明文\n\n- 读法：自上而下阳1阴0\n- 判据：3 卦 = 1 字节 base-8\n');
  fs.writeFileSync(path.join(evid, 'sub', 'blob.bin'), crypto.randomBytes(4096));
  // 可压缩证据（真实的 pcap/日志/回显都长这样）：用来验证 zip 里 deflate 那条路径也通
  write(path.join(evid, 'sub', 'trace.log'), ('solver: try base8 mapping=topDown ok=1\n').repeat(400));
  write(path.join(ws, 'exp', 'seusus-ctf', '389', 'STATUS.md'), '状态：已解\n证据：raw/\n');

  say('# archive-evidence.mjs 自测报告');
  say('');
  say(`- 生成时间：${new Date().toISOString()}`);
  say(`- node：${process.version}（${process.platform}/${process.arch}）`);
  say(`- 工具版本：archive-evidence v${ARCHIVE_VERSION}`);
  say(`- 临时工作区：\`${ws}\`（模拟真实工作区 \`D:\\AI\\deepseek harness\\dsh666\`）`);
  say(`- 归档根：\`${outRoot}\`（**在工作区之外** —— 这正是本工具存在的理由）`);
  say(`- 独立交叉验证：${py ? `python zipfile（\`${py}\`）` : '未找到 python，跳过'}`);
  say('');

  // 1 造证据
  say('## 1 造一份「题目证据」');
  say('');
  say('```text');
  say('exp/seusus-ctf/389/raw/answer.txt');
  say('exp/seusus-ctf/389/raw/notes.md');
  say('exp/seusus-ctf/389/raw/sub/blob.bin     (4096 B 随机字节，模拟二进制证据 ⇒ store)');
  say('exp/seusus-ctf/389/raw/sub/trace.log    (14 KB 重复文本，模拟日志/回显 ⇒ deflate)');
  say('exp/seusus-ctf/389/STATUS.md             (第二份 --src)');
  say('```');
  say('');
  say('| 文件 | size | sha256（前 16） |');
  say('|---|---|---|');
  const srcFiles = [
    path.join(evid, 'answer.txt'),
    path.join(evid, 'notes.md'),
    path.join(evid, 'sub', 'blob.bin'),
    path.join(evid, 'sub', 'trace.log'),
    path.join(ws, 'exp', 'seusus-ctf', '389', 'STATUS.md'),
  ];
  for (const f of srcFiles) {
    const b = fs.readFileSync(f);
    say(`| ${path.relative(ws, f).split(path.sep).join('/')} | ${b.length} | ${sha256(b).slice(0, 16)}… |`);
  }
  say('');

  // 2 首次归档
  say('## 2 首次归档');
  say('');
  say('```powershell');
  say(`node bin/archive-evidence.mjs --qid 389 --src exp\\seusus-ctf\\389\\raw --src exp\\seusus-ctf\\389\\STATUS.md --root "${ws}" --out "${outRoot}"`);
  say('```');
  say('');
  const logs1 = [];
  const r1 = archiveEvidence({
    qid: '389',
    srcArgs: [path.join('exp', 'seusus-ctf', '389', 'raw'), path.join('exp', 'seusus-ctf', '389', 'STATUS.md')],
    root: ws,
    out: outRoot,
    log: (s) => logs1.push(s),
  });
  say('```text');
  for (const l of logs1) say(l);
  say('```');
  say('');
  const zip1 = r1.zipPath;
  const zipNameOk = path.basename(zip1).match(/^389_evidence_\d{8}-\d{4}\.zip$/) !== null;
  const zipLocOk = path.dirname(zip1) === path.join(outRoot, '389');
  say(`- 文件名符合 \`<qid>_evidence_<yyyymmdd-HHMM>.zip\` ⇒ ${zipNameOk ? '✅' : '❌'}（${path.basename(zip1)}）`);
  say(`- 落在 \`<out>/<qid>/\` 下 ⇒ ${zipLocOk ? '✅' : '❌'}`);
  say(`- 打印了 zip sha256 ⇒ ${/^[0-9a-f]{64}$/.test(r1.zipSha256) ? '✅' : '❌'}（${r1.zipSha256.slice(0, 32)}…）`);
  say('');
  record('首次归档 + 命名 + sha256', zipNameOk && zipLocOk && /^[0-9a-f]{64}$/.test(r1.zipSha256), `→ ${path.basename(zip1)}`);

  // 3 内容
  say('## 3 zip 里有什么（包含 ARCHIVE.json 与全部源文件）');
  say('');
  const zi = readZip(fs.readFileSync(zip1));
  say('| zip 内路径 | 方法 | 压缩后 | 原始 | CRC |');
  say('|---|---|---|---|---|');
  for (const e of zi) {
    say(`| ${e.name} | ${e.method === 8 ? 'deflate' : 'store'} | ${e.compSize} | ${e.size} | ${e.crcOk ? '✓' : '✗'} |`);
  }
  say('');
  const manifest = JSON.parse(zi.find((e) => e.name === MANIFEST_NAME).data.toString('utf8'));
  say('`ARCHIVE.json` 的字段（逐字）：');
  say('');
  say('```json');
  say(JSON.stringify({ ...manifest, files: manifest.files.slice(0, 2).concat(manifest.files.length > 2 ? ['…（其余同类条目省略）'] : []) }, null, 1));
  say('```');
  say('');
  const manifestOk =
    manifest.qid === '389' &&
    manifest.root === ws &&
    manifest.files.length === 5 &&
    manifest.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256) && typeof f.size === 'number' && typeof f.path === 'string') &&
    typeof manifest.packedAt === 'string';
  say(`- qid / 源根 / 打包时间 / 每个文件的「相对路径 + size + sha256」齐备 ⇒ ${manifestOk ? '✅' : '❌'}`);
  say(`- zip 内条目数 = ${zi.length}（1 份 ARCHIVE.json + ${manifest.files.length} 个源文件）⇒ ${zi.length === manifest.files.length + 1 ? '✅' : '❌'}`);
  const deflated = zi.filter((e) => e.name !== MANIFEST_NAME && e.method === 8).length;
  const stored = zi.filter((e) => e.name !== MANIFEST_NAME && e.method === 0).length;
  say(`- 压缩方式两条路径都走到：deflate ${deflated} 个（可压缩的 trace.log/清单）、store ${stored} 个（随机 blob.bin）⇒ ${deflated >= 1 && stored >= 1 ? '✅' : '❌'}`);
  say('');
  record('ARCHIVE.json 内容完整', manifestOk && zi.length === manifest.files.length + 1 && deflated >= 1 && stored >= 1, `${manifest.files.length} 个源文件 + 1 份清单，deflate/store 各有用到`);

  // 4 幂等
  say('## 4 幂等：同样内容再归档一次不重复造包');
  say('');
  say('```powershell');
  say(`node bin/archive-evidence.mjs --qid 389 --src exp\\seusus-ctf\\389\\raw --src exp\\seusus-ctf\\389\\STATUS.md --root "${ws}" --out "${outRoot}"`);
  say('```');
  say('');
  const logs2 = [];
  const r2 = archiveEvidence({
    qid: '389',
    srcArgs: [path.join('exp', 'seusus-ctf', '389', 'raw'), path.join('exp', 'seusus-ctf', '389', 'STATUS.md')],
    root: ws,
    out: outRoot,
    log: (s) => logs2.push(s),
  });
  say('```text');
  for (const l of logs2) say(l);
  say('```');
  say('');
  const zipCount2 = fs.readdirSync(path.join(outRoot, '389')).filter((f) => f.endsWith('.zip')).length;
  say(`- 返回状态 = \`${r2.status}\`（要求 duplicate）⇒ ${r2.status === 'duplicate' ? '✅' : '❌'}`);
  say(`- 目录里 zip 个数 = ${zipCount2}（要求仍是 1）⇒ ${zipCount2 === 1 ? '✅' : '❌'}`);
  say(`- 打印的 sha256 与首次一致 ⇒ ${r2.zipSha256 === r1.zipSha256 ? '✅' : '❌'}`);
  say('');
  record('幂等（同内容不重打）', r2.status === 'duplicate' && zipCount2 === 1 && r2.zipSha256 === r1.zipSha256, '内容指纹相同即复用已有 zip');

  // 5 --force（内容没变也要重打一份）
  say('## 5 `--force`：内容没变也重打一份（旧包保留）');
  say('');
  say('```powershell');
  say(`node bin/archive-evidence.mjs --qid 389 --src ... --root "${ws}" --out "${outRoot}" --force`);
  say('```');
  say('');
  const logs3 = [];
  const r3 = archiveEvidence({
    qid: '389',
    srcArgs: [path.join('exp', 'seusus-ctf', '389', 'raw'), path.join('exp', 'seusus-ctf', '389', 'STATUS.md')],
    root: ws,
    out: outRoot,
    force: true,
    log: (s) => logs3.push(s),
  });
  say('```text');
  for (const l of logs3) say(l);
  say('```');
  say('');
  const zipCount3 = fs.readdirSync(path.join(outRoot, '389')).filter((f) => f.endsWith('.zip')).length;
  say(`- 状态 = \`${r3.status}\`（要求 forced）⇒ ${r3.status === 'forced' ? '✅' : '❌'}`);
  say(`- contentId 与首次相同（内容确实没变）⇒ ${r3.contentId === r1.contentId ? '✅' : '❌'}`);
  say(`- 目录里 zip 个数 = ${zipCount3}（要求 2：新包另存，旧包不删）⇒ ${zipCount3 === 2 ? '✅' : '❌'}`);
  say('');
  record('--force 重打', r3.status === 'forced' && r3.contentId === r1.contentId && zipCount3 === 2, '同内容强制重打，旧包保留');

  // 6 内容变了 → 新指纹 → 新包
  say('## 6 内容变了：指纹变、新包另存（旧包仍是旧证据的凭证）');
  say('');
  say('给 `answer.txt` 追加一行（模拟「赛后补充了一条证据」），再归档一次（**不用** --force）：');
  say('');
  fs.appendFileSync(path.join(evid, 'answer.txt'), 'appended: 补充证据行\n', 'utf8');
  const logs4 = [];
  const r4 = archiveEvidence({
    qid: '389',
    srcArgs: [path.join('exp', 'seusus-ctf', '389', 'raw'), path.join('exp', 'seusus-ctf', '389', 'STATUS.md')],
    root: ws,
    out: outRoot,
    log: (s) => logs4.push(s),
  });
  say('```text');
  for (const l of logs4) say(l);
  say('```');
  say('');
  const zipCount4 = fs.readdirSync(path.join(outRoot, '389')).filter((f) => f.endsWith('.zip')).length;
  say(`- contentId 变了 ⇒ ${r4.contentId !== r1.contentId ? '✅' : '❌'}（${r1.contentId.slice(0, 12)}… → ${r4.contentId.slice(0, 12)}…）`);
  say(`- 状态 = \`${r4.status}\`（要求 created）⇒ ${r4.status === 'created' ? '✅' : '❌'}`);
  say(`- 目录里 zip 个数 = ${zipCount4}（要求 3）⇒ ${zipCount4 === 3 ? '✅' : '❌'}`);
  say(`- 新包 sha256 与前两个都不同 ⇒ ${r4.zipSha256 !== r1.zipSha256 && r4.zipSha256 !== r3.zipSha256 ? '✅' : '❌'}`);
  say('');
  record('内容变更产生新包', r4.status === 'created' && zipCount4 === 3, '旧包不动，新指纹 → 新 zip');

  // 7 --verify
  say('## 7 `--verify`：拿 zip 就能独立复算（逐条 CRC + 与 ARCHIVE.json 对 sha256）');
  say('');
  say('```powershell');
  say(`node bin/archive-evidence.mjs --verify "${path.basename(zip1)}"`);
  say('```');
  say('');
  say('```text');
  const vr = verifyArchive(zip1);
  const verifyOut = [];
  verifyOut.push(`zip: ${vr.zipPath}`);
  verifyOut.push(`zip sha256: ${vr.zipSha256}`);
  verifyOut.push(`条目数: ${vr.entryCount}`);
  verifyOut.push(`qid=${vr.manifest.qid}  打包时间=${vr.manifest.packedAtLocal}  源根=${vr.manifest.root}`);
  verifyOut.push('文件（逐条对 sha256）：');
  for (const row of vr.rows) verifyOut.push(`  ${row.ok ? '✓' : '✗'} ${row.path}  ${row.size} B  ${String(row.sha256).slice(0, 16)}…`);
  verifyOut.push(vr.problems.length ? `[✗] 校验不通过：${vr.problems.join(' / ')}` : '[✓] 校验通过：每个文件都与 ARCHIVE.json 逐字节一致');
  for (const l of verifyOut) say(l);
  say('```');
  say('');
  say(`- 校验结论 = ${vr.ok ? '通过' : '不通过'} ⇒ ${vr.ok ? '✅' : '❌'}（对的是**第一份** zip：5 个文件、当时的内容）`);
  say('');
  record('--verify 自校验', vr.ok && vr.rows.length === 5, `${vr.entryCount} 个条目全部 CRC 通过`);

  // 8 篡改检测（负控）
  say('## 8 负控：把 zip 里的字节改掉，`--verify` 必须报错（否则这工具等于没校验）');
  say('');
  const tampered = path.join(tmp, 'tampered.zip');
  const tbuf = Buffer.from(fs.readFileSync(zip1));
  const blobEntry = readZip(tbuf).find((e) => e.name.endsWith('blob.bin'));
  let tamperHow = '未找到可改的字节';
  if (blobEntry) {
    const at = blobEntry.dataStart + 100;
    tbuf[at] = tbuf[at] ^ 0xff; // 破坏 1 个字节（blob.bin 是随机数据 ⇒ 以 store 方式存 ⇒ 字节就在包体里）
    tamperHow = `blob.bin 包体第 100 字节取反（offset ${at}，method=${blobEntry.method === 8 ? 'deflate' : 'store'}）`;
  }
  fs.writeFileSync(tampered, tbuf);
  let vr2;
  let threw = null;
  try {
    vr2 = verifyArchive(tampered);
  } catch (e) {
    threw = e;
  }
  const detected = threw ? true : !vr2.ok;
  say(`- 篡改方式：${tamperHow}`);
  say(`- \`--verify\` 结论 = ${threw ? `抛出异常（也算检出）: ${threw.message}` : vr2.ok ? '⚠ 竟然通过' : '[✗] 报错'} ⇒ ${detected ? '✅' : '❌'}`);
  if (!threw && !vr2.ok) say(`- 报错内容：\`${vr2.problems.slice(0, 2).join(' / ')}\``);
  say('');
  record('负控：篡改必被检出', detected, 'CRC + sha256 双层，改一个字节即报错');

  // 9 python zipfile 交叉验证
  say('## 9 独立交叉验证（python 的 zipfile + hashlib，换一套实现读同一个包）');
  say('');
  if (py) {
    const script = [
      'import zipfile, hashlib, json, sys',
      'p = sys.argv[1]',
      'z = zipfile.ZipFile(p)',
      'bad = z.testzip()',
      'man = json.loads(z.read("ARCHIVE.json").decode("utf-8"))',
      'print("zipfile.testzip() =", "OK（全部条目 CRC 正确）" if bad is None else bad)',
      'print("names =", len(z.namelist()), "entries")',
      'print("qid =", man["qid"], "| packedAt =", man["packedAt"], "| fileCount =", man["fileCount"])',
      'for f in man["files"]:',
      '    d = z.read("files/" + f["path"])',
      '    print("%-46s %6d B  sha256=%s  %s" % (f["path"], len(d), hashlib.sha256(d).hexdigest()[:16], "OK" if hashlib.sha256(d).hexdigest() == f["sha256"] else "MISMATCH"))',
    ].join('\n');
    const pyFile = path.join(tmp, 'crosscheck.py');
    fs.writeFileSync(pyFile, script, 'utf8');
    let pyOut = '';
    let pyOk = true;
    try {
      // 编码坑：python 子进程 stdout 默认按控制台代码页（cp936）写出，Node 按 utf8 读会得到 U+FFFD。
      // 必须显式让子进程说 UTF-8（同一类坑见 ctf-run / ctf-preflight）。
      pyOut = execFileSync(py, [pyFile, zip1], {
        encoding: 'utf8',
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      });
    } catch (e) {
      pyOk = false;
      pyOut = `python 交叉验证失败：${e.message}\n${e.stdout || ''}${e.stderr || ''}`;
    }
    say('```text');
    for (const l of pyOut.trim().split(/\r?\n/)) say(l);
    say('```');
    say('');
    const allOk = pyOk && !/MISMATCH/.test(pyOut) && /OK/.test(pyOut);
    say(`- python 的 zipfile 读同一个包：条目数、qid、逐文件 sha256 全部吻合 ⇒ ${allOk ? '✅' : '❌'}`);
    say('- 意义：不依赖我手写的 zip 读代码 —— **两套独立实现**给出同一结论，才算证据。');
    say('');
    record('python zipfile 交叉验证', allOk, 'zipfile.testzip() 全过 + 每个文件 sha256 吻合');
  } else {
    say('- 本机没找到 python，跳过（可用 `SELFTEST_PYTHON=<python路径>` 指定）。');
    say('');
    record('python zipfile 交叉验证', false, '跳过：没有可用的 python');
  }

  // 10 索引
  say('## 10 归档索引 `index.json`（谁在什么时候存了什么）');
  say('');
  const idx = readIndex(path.join(outRoot, '389', 'index.json'));
  say('```json');
  say(JSON.stringify(idx, null, 1));
  say('```');
  say('');
  say(`- 索引里三条记录（首次 / --force 重打 / 内容变更后的新包），各带 contentId 与 zipSha256 ⇒ ${idx.archives.length === 3 ? '✅' : '❌'}`);
  say('');
  record('索引可审计', idx.archives.length === 3, 'contentId → zip 名 → zip sha256 一一对应');

  // 11 并发：两个进程同时归档同一题（index.json 读写必须串行化）
  say('## 11 并发加固：两个进程同时归档同一题（索引不能丢记录、zip 不能撞名覆盖）');
  say('');
  const selfPath = fileURLToPath(import.meta.url);
  const raceSrc = (side) => {
    const d = path.join(ws, 'exp', 'race', '900', side);
    fs.mkdirSync(d, { recursive: true });
    // 半可压缩文本（~2 MB）：把「读 index → 写 index」的窗口拉开，真有竞态才容易暴露
    const line = `side ${side} solver line ${crypto.randomBytes(8).toString('hex')}\n`;
    fs.writeFileSync(path.join(d, `${side}.log`), line.repeat(Math.ceil((2 * 1024 * 1024) / line.length)), 'utf8');
    return path.join('exp', 'race', '900', side);
  };
  const raceA = raceSrc('A');
  const raceB = raceSrc('B');
  say('```powershell');
  say('# A / B 内容不同，同时归档进同一个 <out>/900/index.json');
  say(`node bin/archive-evidence.mjs --qid 900 --src ${raceA} --root "${ws}" --out "${outRoot}"`);
  say(`node bin/archive-evidence.mjs --qid 900 --src ${raceB} --root "${ws}" --out "${outRoot}"`);
  say('```');
  say('');
  const driver = path.join(tmp, 'race-driver.cjs');
  fs.writeFileSync(driver, [
    'const { spawn } = require("node:child_process");',
    'const [nodeExe, script, ws, out, ...srcs] = process.argv.slice(2);',
    'const run = (src) => new Promise((res) => {',
    '  const c = spawn(nodeExe, [script, "--qid", "900", "--src", src, "--root", ws, "--out", out, "--json"], { cwd: ws, stdio: "ignore" });',
    '  c.on("close", (code) => res(code));',
    '});',
    'Promise.all(srcs.map(run)).then((codes) => process.exit(codes.some((c) => c !== 0) ? 1 : 0));',
  ].join('\n'), 'utf8');
  let raceExit;
  try {
    execFileSync(process.execPath, [driver, process.execPath, selfPath, ws, outRoot, raceA, raceB], { encoding: 'utf8', timeout: 180000 });
    raceExit = 0;
  } catch (e) {
    raceExit = e.status ?? -1;
  }
  const raceDir = path.join(outRoot, '900');
  const raceIdx = readIndex(path.join(raceDir, 'index.json'));
  const raceZips = fs.readdirSync(raceDir).filter((f) => f.endsWith('.zip'));
  const raceIds = new Set(raceIdx.archives.map((a) => a.contentId));
  const raceOk = raceExit === 0 && raceIdx.archives.length === 2 && raceZips.length === 2 && raceIds.size === 2;
  say(`- 两个子进程 exit=${raceExit}；index.json 记录数 = ${raceIdx.archives.length}（要求 2）；zip 个数 = ${raceZips.length}（要求 2）；不同 contentId = ${raceIds.size}（要求 2）⇒ ${raceOk ? '✅' : '❌'}`);
  say(`- 每个 zip 都能独立校验 ⇒ ${raceIdx.archives.every((a) => verifyArchive(path.join(raceDir, a.zip)).ok) ? '✅' : '❌'}`);
  say('');
  record('并发归档不丢索引记录', raceOk && raceIdx.archives.every((a) => verifyArchive(path.join(raceDir, a.zip)).ok), '两进程同时归档 ⇒ 2 条索引 + 2 个 zip，各自可校验');

  // 12 锁：被占时宁可报错也不无锁裸写；残留锁（持有者已死）能自动回收
  say('## 12 锁：被占时拒绝写索引，残留锁能自动回收');
  say('');
  const lockDir = path.join(outRoot, '901');
  fs.mkdirSync(lockDir, { recursive: true });
  const lockIdxPath = path.join(lockDir, 'index.json');
  const heldLock = lockPathFor(lockIdxPath);
  const runChild = (env) => {
    try {
      execFileSync(process.execPath, [selfPath, '--qid', '901', '--src', raceA, '--root', ws, '--out', outRoot],
        { encoding: 'utf8', timeout: 60000, env: { ...process.env, ...env } });
      return { code: 0, out: '' };
    } catch (e) {
      return { code: e.status ?? -1, out: `${e.stderr || ''}${e.stdout || ''}` };
    }
  };
  // 12a 模拟「别的进程正持锁」：本进程 pid 活着 ⇒ 子进程只能等，等到超时就报错
  fs.writeFileSync(heldLock, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
  const held = runChild({ ARCHIVE_LOCK_WAIT_MS: '400' });
  const refused = held.code !== 0 && /等锁超时/.test(held.out) && !fs.existsSync(lockIdxPath);
  say(`- 锁被活进程占着：子进程 exit=${held.code}，报「等锁超时」，且**没有**产生 index.json ⇒ ${refused ? '✅' : '❌'}`);
  say(`  报错原文：\`${held.out.trim().split(/\r?\n/).find((l) => l.includes('等锁超时')) || '（无）'}\``);
  // 12b 残留锁：持有者 pid 已不存在 + 锁文件已老 ⇒ 必须自动回收，否则一次崩溃就永久卡死
  fs.writeFileSync(heldLock, '999999\n2000-01-01T00:00:00.000Z\n', 'utf8');
  const old = Date.now() / 1000 - 60;
  fs.utimesSync(heldLock, old, old);
  const stale = runChild({ ARCHIVE_LOCK_WAIT_MS: '5000' });
  const reclaimed = stale.code === 0 && fs.existsSync(lockIdxPath) && !fs.existsSync(heldLock);
  say(`- 残留锁（pid 999999 已死、锁龄 60s）：子进程 exit=${stale.code}，自动清锁并写入索引 ⇒ ${reclaimed ? '✅' : '❌'}`);
  say('');
  record('锁生效 + 残留锁回收', refused && reclaimed, '抢不到锁就不写；持有者死掉的锁 10s 后自动回收');

  // 结论
  say('## 结论');
  say('');
  say('| # | 验收项 | 结果 |');
  say('|---|---|---|');
  results.forEach((r, i) => say(`| ${i + 1} | ${r.name} | ${r.pass ? '✅ PASS' : '❌ FAIL'} |`));
  say('');
  const allPass = results.every((r) => r.pass);
  say(allPass
    ? '**全部通过**：打包命名正确、ARCHIVE.json 字段齐备、同内容幂等不重打、`--force` 另存新包、`--verify` 可独立复算、篡改必被检出、python 的 zipfile 交叉验证吻合、索引可审计、多进程并发归档不丢索引/不撞名、抢不到锁时拒绝裸写且残留锁可自动回收。'
    : '**存在失败项**，见上表。');
  say('');
  say('### 复跑方式');
  say('');
  say('```powershell');
  say('node bin\\archive-evidence.mjs --selftest                          # 控制台看结果');
  say('node bin\\archive-evidence.mjs --selftest --md-out docs\\archive-evidence-自测.md   # 重新生成本文件');
  say('```');
  say('');
  say('（本报告由 `node bin/archive-evidence.mjs --selftest --md-out` 自动生成，表格里的 sha256 是本次实跑值。）');

  const md = lines.join('\n') + '\n';
  if (mdOut) {
    const p = path.resolve(mdOut);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, md, 'utf8');
    console.log(`\n[✓] 报告已写入 ${p}（UTF-8 无 BOM，${Buffer.byteLength(md, 'utf8')} 字节）`);
  }
  if (!hasFlag('keep')) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  } else {
    console.log(`[i] --keep：临时目录保留在 ${tmp}`);
  }
  process.exitCode = allPass ? 0 : 1;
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
  if (hasFlag('selftest')) {
    runSelftest(argVal('md-out', null));
  } else {
    process.exitCode = main();
  }
}
