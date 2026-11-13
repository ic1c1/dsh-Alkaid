#!/usr/bin/env node
// decode.mjs —— 一键多层解码（零依赖，参考随波逐流的自动解码思路）
//
// 用法：
//   node bin\decode.mjs "<文本>"
//   node bin\decode.mjs --file input.txt [--depth 3] [--json]
//   Get-Content input.txt -Raw | node bin\decode.mjs --stdin
//
// 做法：BFS 逐层尝试常见编码/古典密码，按可读性 + flag 命中打分，只回 top 候选和链路。
// 支持：base16/32/58/64/85/91、uuencode、url、html、unicode、hex、binary、decimal、
//       octal、morse、bacon、a1z26、caesar、rot13/47、atbash、rail fence、keyboard shift、
//       qwe、reverse、jwt、brainfuck、gzip/zlib（base64/hex 之后）。
import fs from 'node:fs';
import zlib from 'node:zlib';

const argv = process.argv.slice(2);
const has = (k) => argv.includes('--' + k);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
if (has('help') || argv.includes('-h')) { console.log('用法: node bin\\decode.mjs "<文本>" | --file <路径> | --stdin [--depth 3] [--json] [--flag-regex <re>]'); process.exit(0); }

let input = '';
if (has('stdin')) input = fs.readFileSync(0, 'utf8');
else if (arg('file', '')) input = fs.readFileSync(String(arg('file', '')), 'utf8');
else {
  const VALUE_FLAGS = new Set(['--depth', '--beam', '--flag-regex', '--file']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUE_FLAGS.has(a)) { i++; continue; }
    if (a.startsWith('--')) continue;
    input = a; break;
  }
}
input = input.replace(/\r\n/g, '\n');
if (!input.trim()) { console.error('[decode] 没有输入'); process.exit(2); }
if (input.length > 200000) { console.error('[decode] 输入超过 200k，先截断'); input = input.slice(0, 200000); }

const DEPTH = Math.max(1, Math.min(6, Number(arg('depth', '3')) || 3));
const BEAM = Math.max(10, Math.min(200, Number(arg('beam', '60')) || 60));
const FLAG_RE = new RegExp(arg('flag-regex', '(?:flag|ctf|NSSCTF|HTB|picoCTF|DASCTF|SUCTF|SUSCTF|LitCTF|SWPUCTF)\\{[^}\\r\\n]{2,200}\\}'), 'i');

function printableRatio(s) {
  if (!s) return 0;
  let ok = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if ((c >= 32 && c <= 126) || c === 9 || c === 10 || c === 13 || (c >= 0x4e00 && c <= 0x9fff)) ok++;
  }
  return ok / s.length;
}
function isText(s) { return s && printableRatio(s) >= 0.85; }
function score(s) {
  if (!s) return -1e9;
  const pr = printableRatio(s);
  let sc = pr * 120 - (1 - pr) * 300;
  const letters = (s.match(/[A-Za-z]/g) || []).length;
  sc += Math.min(30, (letters / Math.max(1, s.length)) * 30);
  if (/\s/.test(s)) sc += 4;
  if (s.length < 2) sc -= 15;
  if (/^[A-Za-z0-9+/=]{16,}$/.test(s)) sc -= 12;
  if (FLAG_RE.test(s)) sc += 1000;
  return sc;
}
function push(arr, text, tag) {
  if (typeof text === 'string' && text && text.length <= 200000) arr.push([text, tag]);
}
function tryGunzip(buf) {
  for (const fn of [zlib.gunzipSync, zlib.inflateSync, zlib.inflateRawSync]) {
    try { const out = fn(buf).toString('utf8'); if (isText(out)) return out; } catch { /* next */ }
  }
  return '';
}

// ── decoders ──────────────────────────────────────────────────────────────
const D = [];
const def = (name, fn) => D.push({ name, fn });

def('base64', (s) => {
  const t = s.replace(/\s+/g, '');
  if (t.length < 4 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) return [];
  if (t.length % 4 === 1) return [];
  const out = [];
  try {
    const buf = Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const text = buf.toString('utf8');
    if (isText(text)) push(out, text, 'base64');
    const gz = tryGunzip(buf); if (gz) push(out, gz, 'base64+gzip');
  } catch { /* ignore */ }
  return out;
});

def('base32', (s) => {
  const t = s.replace(/\s+/g, '').replace(/=+$/, '');
  if (t.length < 4 || !/^[A-Z2-7]+$/i.test(t)) return [];
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, val = 0; const bytes = [];
  for (const ch of t.toUpperCase()) {
    const i = A.indexOf(ch); if (i < 0) return [];
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((val >> bits) & 255); }
  }
  const text = Buffer.from(bytes).toString('utf8');
  return isText(text) ? [[text, 'base32']] : [];
});

def('hex', (s) => {
  const t = s.replace(/[\s:]/g, '');
  if (t.length < 4 || t.length % 2 || !/^[0-9a-f]+$/i.test(t)) return [];
  const buf = Buffer.from(t, 'hex');
  const text = buf.toString('utf8');
  const out = [];
  if (isText(text)) push(out, text, 'hex');
  const gz = tryGunzip(buf); if (gz) push(out, gz, 'hex+gzip');
  return out;
});

def('uuencode', (s) => {
  const t = s.trim().replace(/^begin [^\n]*\n/i, '').replace(/\nend$/i, '').replace(/\s+/g, '');
  if (t.length < 5 || !/^[\x20-\x60]+$/.test(t)) return [];
  const vals = [...t].map((c) => (c.charCodeAt(0) - 32) & 63);
  const len = vals[0]; const body = vals.slice(1); const bytes = [];
  for (let i = 0; i < body.length; i += 4) {
    const c = body.slice(i, i + 4); while (c.length < 4) c.push(0);
    bytes.push((c[0] << 2) | (c[1] >> 4), ((c[1] & 15) << 4) | (c[2] >> 2), ((c[2] & 3) << 6) | c[3]);
  }
  const text = Buffer.from(bytes.slice(0, len)).toString('utf8');
  return isText(text) ? [[text, 'uuencode']] : [];
});

def('ascii85', (s) => {
  let t = s.trim();
  if (t.startsWith('<~')) t = t.slice(2);
  if (t.endsWith('~>')) t = t.slice(0, -2);
  if (t.length < 5 || /[^\x21-\x75]/.test(t.replace(/z/g, ''))) return [];
  const out = []; let group = [];
  for (const ch of t) {
    if (ch === 'z' && group.length === 0) { out.push(0, 0, 0, 0); continue; }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) {
      let v = 0; for (const g of group) v = v * 85 + g;
      out.push((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
      group = [];
    }
  }
  if (group.length) {
    const n = group.length; while (group.length < 5) group.push(84);
    let v = 0; for (const g of group) v = v * 85 + g;
    const b = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
    out.push(...b.slice(0, n - 1));
  }
  const text = Buffer.from(out).toString('utf8');
  return isText(text) ? [[text, 'ascii85']] : [];
});

def('base91', (s) => {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!#$%&()*+,./:;<=>?@[]^_`{|}~"';
  if (!s || /[^A-Za-z0-9!#$%&()*+,./:;<=>?@\[\]^_`{|}~"]/.test(s)) return [];
  let b = 0, n = 0, v = -1; const out = [];
  for (const ch of s) {
    const c = A.indexOf(ch); if (c < 0) return [];
    if (v < 0) { v = c; } else { v += c * 91; b |= v << n; n += (v & 8191) > 88 ? 13 : 14; while (n > 7) { out.push(b & 255); b >>= 8; n -= 8; } v = -1; }
  }
  if (v + 1) out.push((b | (v << n)) & 255);
  const text = Buffer.from(out).toString('utf8');
  return isText(text) ? [[text, 'base91']] : [];
});

def('base58', (s) => {
  const A = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  if (s.length < 6 || /[^1-9A-HJ-NP-Za-km-z]/.test(s)) return [];
  let n = 0n; for (const ch of s) { const i = A.indexOf(ch); if (i < 0) return []; n = n * 58n + BigInt(i); }
  const bytes = []; while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  for (const ch of s) { if (ch === '1') bytes.unshift(0); else break; }
  const text = Buffer.from(bytes).toString('utf8');
  return isText(text) ? [[text, 'base58']] : [];
});

def('url', (s) => {
  if (!/%[0-9a-f]{2}/i.test(s)) return [];
  const out = [];
  try { push(out, decodeURIComponent(s.replace(/\+/g, ' ')), 'url'); } catch { /* ignore */ }
  try { push(out, decodeURIComponent(s), 'url'); } catch { /* ignore */ }
  return out;
});

def('html', (s) => {
  if (!/&#x?[0-9a-f]+;|&(amp|lt|gt|quot|apos|nbsp);/i.test(s)) return [];
  const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  let t = s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
           .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
           .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (_, k) => map[k.toLowerCase()]);
  return t !== s ? [[t, 'html']] : [];
});

def('unicode', (s) => {
  if (!/\\u[0-9a-fA-F]{4}|%u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}/.test(s)) return [];
  const t = s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
             .replace(/%u([0-9a-fA-F]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
             .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return t !== s ? [[t, 'unicode']] : [];
});

def('binary', (s) => {
  const t = s.replace(/\s+/g, '');
  if (t.length < 8 || t.length % 8 || !/^[01]+$/.test(t)) return [];
  const bytes = []; for (let i = 0; i < t.length; i += 8) bytes.push(parseInt(t.slice(i, i + 8), 2));
  const text = Buffer.from(bytes).toString('utf8');
  return isText(text) ? [[text, 'binary']] : [];
});

def('decimal', (s) => {
  const nums = s.match(/\d{1,3}/g) || [];
  if (nums.length < 3 || !/^[\d\s,.-]+$/.test(s)) return [];
  if (!nums.every((n) => Number(n) >= 32 && Number(n) <= 126)) return [];
  const text = nums.map((n) => String.fromCharCode(Number(n))).join('');
  return [[text, 'decimal']];
});

def('octal-escape', (s) => {
  if (!/\\[0-7]{3}/.test(s)) return [];
  const t = s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
  return t !== s ? [[t, 'octal']] : [];
});

def('morse', (s) => {
  if (!/^[.\- /|]+$/.test(s.trim()) || !/[.\-]/.test(s)) return [];
  const M = { '.-': 'A', '-...': 'B', '-.-.': 'C', '-..': 'D', '.': 'E', '..-.': 'F', '--.': 'G', '....': 'H', '..': 'I', '.---': 'J', '-.-': 'K', '.-..': 'L', '--': 'M', '-.': 'N', '---': 'O', '.--.': 'P', '--.-': 'Q', '.-.': 'R', '...': 'S', '-': 'T', '..-': 'U', '...-': 'V', '.--': 'W', '-..-': 'X', '-.--': 'Y', '--..': 'Z', '-----': '0', '.----': '1', '..---': '2', '...--': '3', '....-': '4', '.....': '5', '-....': '6', '--...': '7', '---..': '8', '----.': '9' };
  const tokens = s.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 3) return [];
  const out = tokens.map((c) => c === '/' ? ' ' : (M[c] || '?')).join('');
  return out.includes('?') ? [] : [[out, 'morse']];
});

def('bacon', (s) => {
  const t = s.replace(/[^A-Ba-b]/g, '').toUpperCase();
  if (t.length < 10 || t.length % 5) return [];
  const out = [];
  for (let i = 0; i < t.length; i += 5) out.push(String.fromCharCode(65 + parseInt(t.slice(i, i + 5).replace(/A/g, '0').replace(/B/g, '1'), 2)));
  return [[out.join(''), 'bacon']];
});

def('a1z26', (s) => {
  const nums = s.match(/\d{1,2}/g) || [];
  if (nums.length < 2 || !nums.every((n) => Number(n) >= 1 && Number(n) <= 26)) return [];
  return [[nums.map((n) => String.fromCharCode(64 + Number(n))).join(''), 'a1z26']];
});

def('caesar', (s) => {
  if (!/[a-zA-Z]/.test(s)) return [];
  const out = [];
  for (let k = 1; k < 26; k++) {
    const t = s.replace(/[a-z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 97 + k) % 26 + 97))
               .replace(/[A-Z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 65 + k) % 26 + 65));
    out.push([t, 'caesar-' + k]);
  }
  return out;
});

def('rot13', (s) => [[s.replace(/[a-z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 97 + 13) % 26 + 97)).replace(/[A-Z]/g, (c) => String.fromCharCode((c.charCodeAt(0) - 65 + 13) % 26 + 65)), 'rot13']]);
def('rot47', (s) => { let t = ''; for (const ch of s) { const c = ch.charCodeAt(0); t += (c >= 33 && c <= 126) ? String.fromCharCode(33 + ((c - 33 + 47) % 94)) : ch; } return [[t, 'rot47']]; });
def('atbash', (s) => [[s.replace(/[a-z]/g, (c) => String.fromCharCode(219 - c.charCodeAt(0))).replace(/[A-Z]/g, (c) => String.fromCharCode(155 - c.charCodeAt(0))), 'atbash']]);
def('reverse', (s) => [[[...s].reverse().join(''), 'reverse']]);

def('railfence', (s) => {
  const out = [];
  for (let rails = 2; rails <= 8; rails++) {
    if (s.length < rails * 2) continue;
    const pattern = []; let r = 0, dir = 1;
    for (let i = 0; i < s.length; i++) { pattern.push(r); r += dir; if (r === 0 || r === rails - 1) dir *= -1; }
    const counts = Array(rails).fill(0); for (const x of pattern) counts[x]++;
    const rows = []; let pos = 0;
    for (let i = 0; i < rails; i++) { rows.push(s.slice(pos, pos + counts[i])); pos += counts[i]; }
    const idx = Array(rails).fill(0);
    const t = pattern.map((x) => { const ch = rows[x][idx[x]++]; return ch == null ? '' : ch; }).join('');
    out.push([t, 'rail-' + rails]);
  }
  return out;
});

def('keyboard', (s) => {
  const rows = [['1234567890-=', '!@#$%^&*()_+'], ['qwertyuiop[]\\', 'QWERTYUIOP{}|'], ["asdfghjkl;'", 'ASDFGHJKL:"'], ['zxcvbnm,./', 'ZXCVBNM<>?']];
  const idx = new Map();
  rows.forEach(([u, sh], r) => { for (let c = 0; c < u.length; c++) { idx.set(u[c], { r, c, l: 0 }); idx.set(sh[c], { r, c, l: 1 }); } });
  const out = [];
  for (const dy of [-1, 0, 1]) for (const dx of [-1, 0, 1]) {
    if (!dx && !dy) continue;
    let t = '';
    for (const ch of s) {
      const p = idx.get(ch); if (!p) { t += ch; continue; }
      const rr = p.r + dy, cc = p.c + dx;
      if (rr < 0 || rr >= rows.length || cc < 0 || cc >= rows[rr][0].length) { t += '?'; continue; }
      t += rows[rr][p.l][cc];
    }
    out.push([t, 'keyboard(' + dy + ',' + dx + ')']);
  }
  return out;
});

def('qwe', (s) => {
  const map = 'qwertyuiopasdfghjklzxcvbnm';
  const t = s.toLowerCase().replace(/[a-z]/g, (c) => { const i = map.indexOf(c); return i >= 0 ? String.fromCharCode(97 + i) : c; });
  return t !== s.toLowerCase() ? [[t, 'qwe']] : [];
});

def('jwt', (s) => {
  const parts = s.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return [];
  const dec = (p) => { try { return Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch { return ''; } };
  const h = dec(parts[0]), b = dec(parts[1]);
  if (!h || !b) return [];
  return [[h + '\n' + b, 'jwt']];
});

def('brainfuck', (s) => {
  if (!/^[+\-<>\[\].,]+$/.test(s) || s.length < 8) return [];
  const tape = new Uint8Array(30000); let ptr = 0, pc = 0, out = '', steps = 0;
  const stack = []; const jumps = new Map();
  for (let i = 0; i < s.length; i++) { if (s[i] === '[') stack.push(i); else if (s[i] === ']') { const j = stack.pop(); if (j === undefined) return []; jumps.set(j, i); jumps.set(i, j); } }
  while (pc < s.length && steps++ < 300000) {
    const c = s[pc];
    if (c === '+') tape[ptr] = (tape[ptr] + 1) & 255;
    else if (c === '-') tape[ptr] = (tape[ptr] + 255) & 255;
    else if (c === '>') ptr = (ptr + 1) % tape.length;
    else if (c === '<') ptr = (ptr + tape.length - 1) % tape.length;
    else if (c === '.') out += String.fromCharCode(tape[ptr]);
    else if (c === '[' && tape[ptr] === 0) pc = jumps.get(pc);
    else if (c === ']' && tape[ptr] !== 0) pc = jumps.get(pc);
    pc++;
  }
  return isText(out) ? [[out, 'brainfuck']] : [];
});

// ── beam search ──────────────────────────────────────────────────────────
const results = [];
const seen = new Set();
let beam = [{ text: input, chain: [], sc: score(input) }];
seen.add(input);
const flagHits = [];
for (let depth = 1; depth <= DEPTH; depth++) {
  const next = [];
  for (const node of beam) {
    if (node.text.length > 150000) continue;
    for (const d of D) {
      let outs = [];
      try { outs = d.fn(node.text) || []; } catch { outs = []; }
      for (const [text, tag] of outs) {
        if (!text || text === node.text) continue;
        if (seen.has(text)) continue;
        seen.add(text);
        const chain = node.chain.concat(tag);
        const sc = score(text);
        const item = { text, chain, sc, depth };
        next.push(item);
        if (FLAG_RE.test(text)) flagHits.push(item);
      }
    }
  }
  if (!next.length) break;
  next.sort((a, b) => b.sc - a.sc || a.text.length - b.text.length);
  beam = next.slice(0, BEAM);
  results.push(...beam);
  if (flagHits.length && depth >= 1) { /* 继续一层，可能还有更干净的解 */ }
}
if (FLAG_RE.test(input)) flagHits.unshift({ text: input, chain: ['input'], sc: score(input) + 1000, depth: 0 });
const all = [...flagHits, ...results].sort((a, b) => b.sc - a.sc);
const uniq = [];
const seenOut = new Set();
for (const r of all) { const k = r.text.slice(0, 300); if (seenOut.has(k)) continue; seenOut.add(k); uniq.push(r); }

const out = { input, depth: DEPTH, results: uniq.slice(0, 15).map((r) => ({ score: Math.round(r.sc), chain: r.chain, flag: FLAG_RE.test(r.text), text: r.text })) };
if (has('json')) { console.log(JSON.stringify(out, null, 1)); process.exit(0); }

console.log('input  ' + input.length + ' chars  depth=' + DEPTH);
if (flagHits.length) {
  const f = flagHits[0];
  console.log('\nFLAG  ' + (f.text.match(FLAG_RE) || [f.text])[0]);
  console.log('chain ' + f.chain.join(' -> '));
  console.log('text  ' + f.text.slice(0, 300));
}
console.log('\nTop 候选：');
for (const r of uniq.slice(0, 10)) {
  console.log('  [' + Math.round(r.sc) + '] ' + r.chain.join(' -> '));
  console.log('      ' + r.text.replace(/\n/g, '\\n').slice(0, 220));
}
