#!/usr/bin/env node
// lab.mjs —— 持久会话管理器（零依赖，127.0.0.1 本地守护）
//
// 解决的问题：gdb / nc / python REPL / sage 每步重开进程，状态全丢、每步一次往返。
// 用法：
//   node bin\lab.mjs start <name> -- <argv...>       开一个常驻会话
//   node bin\lab.mjs send <name> <text...>           发一行（默认回车）
//   node bin\lab.mjs tail <name> [--lines 40]        看输出尾部
//   node bin\lab.mjs list                            会话列表
//   node bin\lab.mjs stop <name>                     结束会话
//   node bin\lab.mjs ping                            守护状态
//   node bin\lab.mjs serve [--port 9455]             前台跑守护
//
// 环境：LAB_ROOT（默认 cwd）、LAB_PORT（默认 9455）
// 说明：管道会话，不是完整 TTY；gdb 用 --interpreter=mi 或 WSL 里加 script 包一层。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const rootIdx = argv.indexOf('--root');
const ROOT = path.resolve((rootIdx >= 0 && argv[rootIdx + 1]) ? argv[rootIdx + 1] : (process.env.LAB_ROOT || process.cwd()));
const STATE_DIR = path.join(ROOT, '.lab');
const SERVER_FILE = path.join(STATE_DIR, 'server.json');
const LOG_DIR = path.join(STATE_DIR, 'logs');
const DEFAULT_PORT = Number(process.env.LAB_PORT || 9455);

function readJson(file, def) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return def; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(obj, null, 1), 'utf8');
  fs.renameSync(file + '.tmp', file);
}
function ensureDirs() { fs.mkdirSync(LOG_DIR, { recursive: true }); }

// ── client ────────────────────────────────────────────────────────────────
async function api(method, p, body) {
  const srv = readJson(SERVER_FILE, null);
  if (!srv || !srv.port) throw new Error('lab 守护未启动');
  const r = await fetch('http://127.0.0.1:' + srv.port + p, {
    method,
    headers: { 'content-type': 'application/json', 'x-lab-token': srv.token },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch { /* text */ }
  if (!r.ok) throw new Error((j && j.error) || t || ('HTTP ' + r.status));
  return j;
}
async function ping() {
  try { const j = await api('GET', '/ping'); return !!j.ok; } catch { return false; }
}
async function ensureServer() {
  if (await ping()) return;
  ensureDirs();
  const child = spawn(process.execPath, [process.argv[1], 'serve', '--root', ROOT], {
    cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
    env: Object.assign({}, process.env, { LAB_ROOT: ROOT }),
  });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const srv = readJson(SERVER_FILE, null);
    if (srv && srv.port && await ping()) return;
  }
  throw new Error('lab 守护启动超时（看 .lab/server.json / 端口占用）');
}
function splitAtDash(args) {
  const i = args.indexOf('--');
  if (i >= 0) return { name: args[0], rest: args.slice(i + 1) };
  return { name: args[0], rest: args.slice(1) };
}

async function client() {
  if (cmd === 'serve') { serve(); return; }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') { help(); return; }
  await ensureServer();
  if (cmd === 'start') {
    const { name, rest } = splitAtDash(argv.slice(1));
    if (!name || !rest.length) throw new Error('用法: lab start <name> -- <argv...>');
    const j = await api('POST', '/start', { name, argv: rest, cwd: ROOT });
    console.log('[lab] ' + name + ' started pid=' + j.pid);
    return;
  }
  if (cmd === 'send') {
    const name = argv[1];
    if (!name) throw new Error('用法: lab send <name> <text...> [--no-enter]');
    let text = argv.slice(2).filter((x) => x !== '--no-enter').join(' ');
    const enter = !argv.includes('--no-enter');
    const j = await api('POST', '/send', { name, text, enter });
    console.log('[lab] sent ' + j.bytes + ' bytes to ' + name);
    return;
  }
  if (cmd === 'tail') {
    const name = argv[1];
    if (!name) throw new Error('用法: lab tail <name> [--lines N]');
    const li = argv.indexOf('--lines');
    const lines = li >= 0 ? Number(argv[li + 1]) || 40 : 40;
    const j = await api('GET', '/tail?name=' + encodeURIComponent(name));
    const arr = String(j.text || '').split(/\r?\n/);
    process.stdout.write(arr.slice(-lines).join('\n') + '\n');
    return;
  }
  if (cmd === 'list') {
    const j = await api('GET', '/list');
    const rows = j.sessions || [];
    if (!rows.length) { console.log('(无会话)'); return; }
    console.log('name'.padEnd(18) + 'pid'.padEnd(8) + 'state'.padEnd(8) + 'bytes'.padEnd(9) + 'last');
    for (const s of rows) {
      console.log(String(s.name).padEnd(18) + String(s.pid || '-').padEnd(8) + (s.alive ? 'alive' : 'exit').padEnd(8) + String(s.bytes || 0).padEnd(9) + String(s.last || '').slice(0, 60));
    }
    return;
  }
  if (cmd === 'stop') {
    const name = argv[1];
    if (!name) throw new Error('用法: lab stop <name>');
    await api('POST', '/stop', { name });
    console.log('[lab] ' + name + ' stopped');
    return;
  }
  if (cmd === 'ping') { console.log('[lab] ok'); return; }
  help();
}

function help() {
  console.log('用法:');
  console.log('  node bin\\lab.mjs start <name> -- <argv...>');
  console.log('  node bin\\lab.mjs send <name> <text...> [--no-enter]');
  console.log('  node bin\\lab.mjs tail <name> [--lines 40]');
  console.log('  node bin\\lab.mjs list');
  console.log('  node bin\\lab.mjs stop <name>');
  console.log('  node bin\\lab.mjs ping');
  console.log('  node bin\\lab.mjs serve [--port 9455]');
  console.log('环境: LAB_ROOT=' + ROOT + '  LAB_PORT=' + DEFAULT_PORT);
}

// ── server ────────────────────────────────────────────────────────────────
function serve() {
  ensureDirs();
  const pi = argv.indexOf('--port');
  const port = pi >= 0 ? Number(argv[pi + 1]) || DEFAULT_PORT : DEFAULT_PORT;
  const token = crypto.randomBytes(12).toString('hex');
  const sessions = new Map();

  function logPath(name) { return path.join(LOG_DIR, name.replace(/[^\w.-]/g, '_') + '.log'); }
  function startSession(body) {
    const name = String(body.name || '').replace(/[^\w.-]/g, '');
    if (!name) throw new Error('bad name');
    if (sessions.has(name)) {
      const old = sessions.get(name);
      if (old.alive) throw new Error('session exists: ' + name);
      sessions.delete(name);
    }
    if (!Array.isArray(body.argv) || !body.argv.length) throw new Error('bad argv');
    const cwd = body.cwd || ROOT;
    const child = spawn(body.argv[0], body.argv.slice(1), {
      cwd,
      env: Object.assign({}, process.env, body.env || {}),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const s = { name, child, pid: child.pid, alive: true, bytes: 0, chunks: [], last: '', started: new Date().toISOString(), log: logPath(name) };
    const onData = (buf) => {
      const text = buf.toString('utf8');
      s.bytes += buf.length;
      s.chunks.push(text);
      if (s.chunks.length > 4000) s.chunks.splice(0, 1000);
      const joined = s.chunks.join('');
      if (joined.length > 400000) s.chunks = [joined.slice(-300000)];
      const lines = text.split(/\r?\n/).filter(Boolean);
      if (lines.length) s.last = lines[lines.length - 1].slice(0, 120);
      try { fs.appendFileSync(s.log, text); } catch { /* ignore */ }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => { onData(Buffer.from('[spawn error] ' + e.message + '\n')); s.alive = false; });
    child.on('exit', (code, sig) => { s.alive = false; s.exit = { code, sig }; onData(Buffer.from('\n[exit ' + (code == null ? (sig || '?') : code) + ']\n')); });
    sessions.set(name, s);
    return { pid: s.pid };
  }
  function stopSession(name) {
    const s = sessions.get(name);
    if (!s) throw new Error('no session: ' + name);
    if (s.alive) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(s.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          s.child.kill('SIGTERM');
        }
      } catch { /* ignore */ }
    }
    return { ok: true };
  }
  function tailSession(name) {
    const s = sessions.get(name);
    if (!s) throw new Error('no session: ' + name);
    return { name, alive: s.alive, pid: s.pid, bytes: s.bytes, text: s.chunks.join('') };
  }
  function listSessions() {
    return { sessions: [...sessions.values()].map((s) => ({ name: s.name, pid: s.pid, alive: s.alive, bytes: s.bytes, last: s.last, started: s.started })) };
  }

  const server = http.createServer((req, res) => {
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (req.headers['x-lab-token'] !== token) { send(403, { error: 'bad token' }); return; }
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/ping') { send(200, { ok: true, pid: process.pid }); return; }
    if (req.method === 'GET' && u.pathname === '/list') { send(200, listSessions()); return; }
    if (req.method === 'GET' && u.pathname === '/tail') { try { send(200, tailSession(u.searchParams.get('name') || '')); } catch (e) { send(404, { error: e.message }); } return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 2e6) req.destroy(); });
    req.on('end', () => {
      let j = {}; try { j = body ? JSON.parse(body) : {}; } catch { send(400, { error: 'bad json' }); return; }
      try {
        if (u.pathname === '/start') { send(200, startSession(j)); return; }
        if (u.pathname === '/send') {
          const s = sessions.get(j.name);
          if (!s) throw new Error('no session: ' + j.name);
          if (!s.alive) throw new Error('session exited: ' + j.name);
          const text = String(j.text == null ? '' : j.text) + (j.enter === false ? '' : os.EOL);
          s.child.stdin.write(text);
          send(200, { ok: true, bytes: Buffer.byteLength(text) });
          return;
        }
        if (u.pathname === '/stop') { send(200, stopSession(j.name)); return; }
        send(404, { error: 'not found' });
      } catch (e) { send(400, { error: e.message }); }
    });
  });

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') { console.error('[lab] 端口被占用: ' + port); process.exit(2); }
    console.error('[lab] ' + e.message); process.exit(1);
  });
  server.listen(port, '127.0.0.1', () => {
    writeJson(SERVER_FILE, { port, token, pid: process.pid, root: ROOT });
    console.log('[lab] serve http://127.0.0.1:' + port + ' root=' + ROOT);
  });
  const shutdown = () => {
    for (const s of sessions.values()) { try { if (s.alive) s.child.kill(); } catch { /* ignore */ } }
    try { fs.rmSync(SERVER_FILE, { force: true }); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

client().catch((e) => { console.error('[lab] ' + (e && e.message ? e.message : e)); process.exit(1); });
