#!/usr/bin/env node
// exp.mjs —— 批量实验跑器（零依赖）
//
// 解决的问题：一次只跑一个假设，来回几十轮。这里一次开 N 个任务，只回表格 + 命中。
// 用法：
//   node bin\exp.mjs --spec jobs.json [--parallel 8] [--timeout 30] [--stop-on-flag] [--json]
//   node bin\exp.mjs --each offsets.txt --argv '["python","solve.py","--off","{}"]'
//
// spec 格式：
//   { "parallel": 8, "timeout": 30, "stopOnFlag": true, "flagRegex": "...",
//     "jobs": [ { "id": "off-0", "argv": ["python","solve.py","0"], "stdin": "", "cwd": "", "env": {} } ] }
//
// 输出：表格（id/exit/time/flag/last）；完整 stdout+stderr 落 <out>/<id>.log，汇总 <out>/result.json。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const ROOT = path.resolve(process.cwd());
const OUT = path.resolve(String(arg('out', path.join(ROOT, '.lab', 'exp-' + new Date().toISOString().replace(/[:.]/g, '-')))));
const PARALLEL = Math.max(1, Number(arg('parallel', '8')) || 8);
const TIMEOUT = Math.max(1, Number(arg('timeout', '30')) || 30);
const STOP = has('stop-on-flag');
const JSON_OUT = has('json');
const DEFAULT_FLAG = /(?:flag|ctf|NSSCTF|HTB|picoCTF|DASCTF|SUCTF|SUSCTF)\{[^}\r\n]{2,200}\}/i;

function usage() {
  console.log('用法:');
  console.log('  node bin\\exp.mjs --spec <jobs.json> [--parallel 8] [--timeout 30] [--stop-on-flag] [--json]');
  console.log('  node bin\\exp.mjs --each <list.txt> --argv-file <tpl.json> [--parallel 8]');
  console.log('spec: { parallel, timeout, stopOnFlag, flagRegex, jobs:[{id,argv,stdin,cwd,env}] }');
}
if (has('help') || argv.includes('-h')) { usage(); process.exit(0); }

function loadJobs() {
  const specFile = arg('spec', '');
  if (specFile) {
    const raw = specFile === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(specFile), 'utf8');
    const spec = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return { jobs: spec.jobs || [], parallel: spec.parallel, timeout: spec.timeout, stopOnFlag: spec.stopOnFlag, flagRegex: spec.flagRegex };
  }
  const eachFile = arg('each', '');
  const tplFile = arg('argv-file', '');
  const tplRaw = tplFile ? fs.readFileSync(path.resolve(tplFile), 'utf8') : arg('argv', '');
  if (eachFile && tplRaw) {
    const tpl = JSON.parse(String(tplRaw).replace(/^\uFEFF/, ''));
    if (!Array.isArray(tpl)) throw new Error('--argv 必须是 JSON 数组');
    const lines = fs.readFileSync(path.resolve(eachFile), 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
    const jobs = lines.map((line, i) => ({
      id: line.trim().slice(0, 40) || String(i),
      argv: tpl.map((x) => String(x).split('{}').join(line.trim())),
    }));
    return { jobs, parallel: PARALLEL, timeout: TIMEOUT, stopOnFlag: STOP };
  }
  throw new Error('需要 --spec 或 --each/--argv');
}

const RUNNING = new Set();
let ABORT = false;
function killTree(child) {
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGTERM');
  } catch { /* ignore */ }
}

function runJob(job) {
  return new Promise((resolve) => {
    const started = Date.now();
    let out = '', err = '', timedOut = false, done = false;
    let child;
    try {
      child = spawn(job.argv[0], job.argv.slice(1), {
        cwd: job.cwd ? path.resolve(job.cwd) : ROOT,
        env: Object.assign({}, process.env, job.env || {}),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      resolve({ id: job.id, exit: 'spawn-error', ms: 0, flag: '', last: String(e.message).slice(0, 100), out: '', err: String(e.message) });
      return;
    }
    RUNNING.add(child);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, TIMEOUT * 1000);
    child.stdout.on('data', (b) => { out += b.toString('utf8'); if (out.length > 2e6) out = out.slice(-1e6); });
    child.stderr.on('data', (b) => { err += b.toString('utf8'); if (err.length > 2e6) err = err.slice(-1e6); });
    child.on('error', (e) => { err += '[spawn error] ' + e.message; });
    child.on('close', (code, sig) => {
      if (done) return; done = true;
      clearTimeout(timer);
      RUNNING.delete(child);
      const text = out + '\n' + err;
      let flag = '';
      try { const re = new RegExp(job.__flagSrc || DEFAULT_FLAG.source, 'i'); const m = text.match(re); if (m) flag = m[0]; } catch { /* ignore */ }
      const lastLine = out.split(/\r?\n/).filter(Boolean).slice(-1)[0] || err.split(/\r?\n/).filter(Boolean).slice(-1)[0] || '';
      resolve({ id: job.id, exit: timedOut ? 'timeout' : (code == null ? (sig || '?') : code), ms: Date.now() - started, flag, last: lastLine.slice(0, 100), out, err });
    });
    if (job.stdin) child.stdin.end(String(job.stdin));
    else child.stdin.end();
  });
}

async function main() {
  const spec = loadJobs();
  const jobs = spec.jobs || [];
  if (!jobs.length) throw new Error('没有任务');
  const parallel = Math.max(1, Number(spec.parallel) || PARALLEL);
  const timeout = Math.max(1, Number(spec.timeout) || TIMEOUT);
  const stopOnFlag = spec.stopOnFlag != null ? !!spec.stopOnFlag : STOP;
  const flagSrc = spec.flagRegex || DEFAULT_FLAG.source;
  for (const j of jobs) {
    if (!Array.isArray(j.argv) || !j.argv.length) throw new Error('job 缺 argv: ' + (j.id || '?'));
    j.__flagSrc = flagSrc;
    if (!j.id) j.id = String(jobs.indexOf(j));
  }
  fs.mkdirSync(OUT, { recursive: true });
  const startedAt = new Date().toISOString();
  const results = [];
  let next = 0;

  async function worker() {
    while (!ABORT) {
      const i = next++;
      if (i >= jobs.length) return;
      const r = await runJob(jobs[i]);
      results[i] = r;
      if (r.flag && stopOnFlag) {
        ABORT = true;
        for (const c of RUNNING) killTree(c);
        return;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, () => worker()));

  // 写日志 + 汇总
  for (let i = 0; i < jobs.length; i++) {
    const r = results[i] || { id: jobs[i].id, exit: 'skipped', ms: 0, flag: '', last: '', out: '', err: '' };
    const safe = String(r.id).replace(/[^\w.-]/g, '_').slice(0, 60) || String(i);
    try { fs.writeFileSync(path.join(OUT, safe + '.log'), (r.out || '') + (r.err ? '\n[stderr]\n' + r.err : ''), 'utf8'); } catch { /* ignore */ }
  }
  const summary = { startedAt, durationMs: Date.now() - Date.parse(startedAt), parallel, timeout, stopOnFlag, jobs: results.map((r, i) => ({ id: jobs[i].id, exit: r.exit, ms: r.ms, flag: r.flag, last: r.last })) };
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(summary, null, 1), 'utf8');

  const flagHits = results.filter((r) => r && r.flag);
  if (JSON_OUT) {
    console.log(JSON.stringify(summary, null, 1));
  } else {
    console.log('exp  ' + jobs.length + ' jobs  parallel=' + parallel + '  timeout=' + timeout + 's  out=' + OUT);
    console.log('id'.padEnd(22) + 'exit'.padEnd(10) + 'time'.padEnd(9) + 'flag');
    for (let i = 0; i < jobs.length; i++) {
      const r = results[i] || { id: jobs[i].id, exit: 'skipped', ms: 0, flag: '' };
      console.log(String(r.id).padEnd(22) + String(r.exit).padEnd(10) + ((r.ms / 1000).toFixed(1) + 's').padEnd(9) + (r.flag || ''));
    }
    if (flagHits.length) console.log('\n命中 ' + flagHits.length + ' 个：' + flagHits.map((r) => r.id + ' -> ' + r.flag).join(' | '));
  }
  if (has('fail-if-no-flag') && !flagHits.length) process.exit(3);
}

main().catch((e) => { console.error('[exp] ' + (e && e.message ? e.message : e)); process.exit(1); });
