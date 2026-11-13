#!/usr/bin/env node
// case.mjs —— 单题 casefile：聚合 STATE/RESULT/FINDINGS/TRIED/STATUS，给断点续跑用
//
// 用法：
//   node bin\case.mjs show <qid>
//   node bin\case.mjs resume <qid>        # 紧凑恢复包，直接贴给新会话
//   node bin\case.mjs list
//   node bin\case.mjs add <qid> --type fact|try|dead|next --text "..."
//   node bin\case.mjs export <qid>
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const rootIdx = argv.indexOf('--root');
const ROOT = path.resolve((rootIdx >= 0 && argv[rootIdx + 1]) ? argv[rootIdx + 1] : (process.env.CTF_ROOT || process.cwd()));
const cmd = argv[0] || 'help';
const qid = String(argv[1] || '').replace(/[^\w.-]/g, '');
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const STALE = Math.max(30, Number(process.env.CASE_STALE || 180) || 180);

function readJson(file, def) { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return def; } }
function readLines(file, cap = 500) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-cap).map((l) => {
      try { return JSON.parse(l.replace(/^\uFEFF/, '')); } catch { return { raw: l }; }
    });
  } catch { return []; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
  fs.renameSync(tmp, file);
}
function dirOf(q) { return path.join(ROOT, 'exp', q); }
function mtime(file) { try { return fs.statSync(file).mtimeMs; } catch { return 0; } }
function fmtAge(ms) {
  if (!ms) return '-';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return Math.round(s) + 's';
  if (s < 3600) return (s / 60).toFixed(1) + 'min';
  return (s / 3600).toFixed(1) + 'h';
}
function short(s, n = 120) { return String(s == null ? '' : s).replace(/\s+/g, ' ').slice(0, n); }

function load(q) {
  const dir = dirOf(q);
  const state = readLines(path.join(dir, 'STATE.jsonl'), 300);
  const findings = readLines(path.join(dir, 'FINDINGS.jsonl'), 100);
  const tried = readLines(path.join(dir, 'TRIED.jsonl'), 200);
  const status = readJson(path.join(dir, 'STATUS.json'), null);
  const result = readJson(path.join(dir, 'RESULT.json'), null);
  const meta = readJson(path.join(dir, 'CASE.json'), { dead: [], next: '' });
  const last = state.length ? state[state.length - 1] : null;
  let lastMs = 0;
  if (last && last.ts) { const p = Date.parse(String(last.ts).replace(' ', 'T')); if (Number.isFinite(p)) lastMs = p; }
  if (!lastMs) {
    for (const f of ['STATE.jsonl', 'STATUS.json', 'RESULT.json', 'STATUS.md', '.']) lastMs = Math.max(lastMs, mtime(path.join(dir, f)));
  }
  let phase = 'unknown';
  if (result && result.status) phase = String(result.status);
  else if (last) {
    if (last.event === 'done') phase = String(last.verdict || 'done');
    else if (last.event === 'flag') phase = 'flag';
    else if (last.event === 'ask') phase = 'ask';
    else if (last.event === 'error') phase = 'error';
    else phase = (lastMs && (Date.now() - lastMs) / 1000 > STALE) ? 'stale' : 'run';
  } else if (status && status.phase) phase = String(status.phase);
  const files = (() => {
    try { return fs.readdirSync(path.join(dir, 'files'), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name); } catch { return []; }
  })();
  return { qid: q, dir, state, findings, tried, status, result, meta, last, lastMs, phase, files };
}

function show(q) {
  const c = load(q);
  console.log('# ' + c.qid + '  status=' + c.phase + '  last=' + fmtAge(c.lastMs) + ' ago');
  if (c.last) console.log('last: step ' + (c.last.step || '?') + ' ' + (c.last.event || '') + (c.last.msg ? '  ' + short(c.last.msg, 160) : '') + (c.last.flag ? '  ' + c.last.flag : ''));
  console.log('\n## facts (' + c.findings.length + ')');
  for (const f of c.findings.slice(-10)) console.log('- ' + short(f.text || f.raw, 180));
  console.log('\n## tried (' + c.tried.length + ')');
  for (const t of c.tried.slice(-10)) console.log('- ' + short(t.text || t.raw, 180));
  if (c.meta.dead && c.meta.dead.length) {
    console.log('\n## dead (' + c.meta.dead.length + ')');
    for (const d of c.meta.dead.slice(-10)) console.log('- ' + short(d, 180));
  }
  if (c.meta.next) console.log('\n## next\n' + short(c.meta.next, 400));
  if (c.result) console.log('\n## result\n' + JSON.stringify(c.result, null, 1));
  if (c.files.length) console.log('\n## files\n' + c.files.join(', '));
}

function resume(q) {
  const c = load(q);
  const lines = [];
  lines.push('[' + c.qid + '] status=' + c.phase + ' last=' + fmtAge(c.lastMs) + ' ago');
  if (c.last) lines.push('last: step ' + (c.last.step || '?') + ' ' + (c.last.event || '') + (c.last.msg ? '  ' + short(c.last.msg, 100) : ''));
  if (c.findings.length) lines.push('facts: ' + c.findings.slice(-6).map((f) => short(f.text || f.raw, 80)).join(' | '));
  if (c.tried.length) lines.push('tried: ' + c.tried.slice(-6).map((t) => short(t.text || t.raw, 70)).join(' | '));
  if (c.meta.dead && c.meta.dead.length) lines.push('dead: ' + c.meta.dead.slice(-5).map((d) => short(d, 70)).join(' | '));
  if (c.meta.next) lines.push('next: ' + short(c.meta.next, 200));
  if (c.result) lines.push('result: ' + JSON.stringify(c.result).slice(0, 300));
  if (c.files.length) lines.push('files: ' + c.files.slice(0, 8).join(', '));
  console.log(lines.join('\n'));
}

function list() {
  let ents = [];
  try { ents = fs.readdirSync(path.join(ROOT, 'exp'), { withFileTypes: true }); } catch { /* none */ }
  const rows = [];
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('_')) continue;
    const c = load(e.name);
    if (!c.last && !c.findings.length && !c.tried.length && !c.result && !c.status) continue;
    rows.push(c);
  }
  rows.sort((a, b) => (b.lastMs || 0) - (a.lastMs || 0));
  if (!rows.length) { console.log('(无 case)'); return; }
  console.log('qid'.padEnd(18) + 'status'.padEnd(10) + 'age'.padEnd(9) + 'step'.padEnd(6) + 'flag');
  for (const c of rows) {
    console.log(String(c.qid).padEnd(18) + String(c.phase).padEnd(10) + fmtAge(c.lastMs).padEnd(9) + String((c.last && c.last.step) || '-').padEnd(6) + (c.result && c.result.flag ? c.result.flag : ''));
  }
}

function add(q) {
  const type = String(arg('type', 'fact'));
  const text = String(arg('text', ''));
  if (!q || !text) { console.error('用法: case add <qid> --type fact|try|dead|next --text "..."'); process.exit(2); }
  const dir = dirOf(q); fs.mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString();
  if (type === 'fact' || type === 'try') {
    const file = path.join(dir, type === 'try' ? 'TRIED.jsonl' : 'FINDINGS.jsonl');
    fs.appendFileSync(file, JSON.stringify({ at, kind: type, text, from: 'case' }) + '\n', 'utf8');
  } else if (type === 'dead' || type === 'next') {
    const file = path.join(dir, 'CASE.json');
    const meta = readJson(file, { dead: [], next: '' });
    if (!Array.isArray(meta.dead)) meta.dead = [];
    if (type === 'dead') meta.dead = meta.dead.concat(text).slice(-50);
    else meta.next = text;
    meta.updatedAt = at;
    writeJson(file, meta);
  } else { console.error('type 必须是 fact|try|dead|next'); process.exit(2); }
  console.log('[case] ' + q + ' ' + type + ' ok');
}

if (cmd === 'help' || has('help') || argv.includes('-h')) {
  console.log('用法: node bin\\case.mjs show|resume|list|export <qid> | add <qid> --type fact|try|dead|next --text "..."');
  process.exit(0);
}
if (cmd === 'list') { list(); process.exit(0); }
if (!qid) { console.error('缺 qid'); process.exit(2); }
if (cmd === 'show') { show(qid); process.exit(0); }
if (cmd === 'resume') { resume(qid); process.exit(0); }
if (cmd === 'export') { console.log(JSON.stringify(load(qid), null, 1)); process.exit(0); }
if (cmd === 'add') { add(qid); process.exit(0); }
console.log('未知命令: ' + cmd); process.exit(2);
