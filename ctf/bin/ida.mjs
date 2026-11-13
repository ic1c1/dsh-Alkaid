#!/usr/bin/env node
/**
 * ida.mjs —— IDA Pro 统一入口（本机 IDA 8.3 Portable 封装）
 *
 * 为什么要封装：
 *   · 机器上有两份 IDA（`D:\AI\dsh\aigongju\...` 与 `D:\AI\codex\shentou2\...`），要认一份
 *   · 32/64 位要选对 idat（idat.exe / idat64.exe），选错会白跑
 *   · 批量模式必须 `-A`（无人值守）+ `-L` 日志，否则卡在对话框上
 *   · 每次跑完要把「产出在哪、反编译成功率多少」直接告诉调用方
 *   · 用独立 IDAUSR，**不污染你在 GUI 里的个人设置**
 *
 * 用法：
 *   node bin/ida.mjs decompile <二进制> [--out DIR] [--32] [--keep-db]
 *   node bin/ida.mjs run <任意 IDAPython 脚本> <二进制> [--out DIR]
 *   node bin/ida.mjs gui <二进制>                     # 打开图形界面（用你自己的配置）
 *   node bin/ida.mjs info                             # 打印识别到的安装与版本
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOTS = [
  'D:\\AI\\dsh\\aigongju\\IDA_Pro_v8.3_Portable',
  'D:\\AI\\codex\\shentou2\\aigongju\\IDA_Pro_v8.3_Portable',
];
const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));   // 会正确解码路径里的 %20
const DECOMP_SCRIPT = path.join(HERE, 'bin', 'ida-decompile.py');

function findIda() {
  for (const r of ROOTS) {
    if (fs.existsSync(path.join(r, 'idat64.exe'))) return r;
  }
  return null;
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes('--' + n);

const IDA = findIda();
if (!IDA) { console.error('[!] 没找到 IDA（找过: ' + ROOTS.join(' | ') + '）'); process.exit(1); }

function info() {
  const key = path.join(IDA, 'ida.key');
  console.log('IDA 安装   : ' + IDA);
  console.log('ida.key    : ' + (fs.existsSync(key) ? '存在（' + fs.statSync(key).size + ' B）' : '缺失'));
  const probes = ['ida64.exe', 'idat64.exe', 'plugins\\hexx64.dll', 'plugins\\idapython3_64.dll',
                  'python311\\python.exe', 'plugins\\findcrypt3.py'];
  for (const p of probes) console.log('  ' + (fs.existsSync(path.join(IDA, p)) ? '✓' : '✗') + ' ' + p);
  for (const exe of ['idat64.exe', 'idat.exe']) {
    const p = path.join(IDA, exe);
    if (!fs.existsSync(p)) continue;
    const r = spawnSync(p, ['-h'], { encoding: 'utf8', timeout: 20000, cwd: IDA });
    const ver = ((r.stdout || '') + (r.stderr || '')).match(/IDA(?: Professional)?[^\n]*?(\d+\.\d+[^\n]*)/i);
    console.log(exe.padEnd(11) + ': ' + (ver ? ver[0].trim().slice(0, 70) : '（未取到版本串）'));
  }
}

function runIda(target, scriptPath, extraArgs, useGui) {
  const is64 = !has('32');
  const exe = path.join(IDA, useGui ? (is64 ? 'ida64.exe' : 'ida.exe') : (is64 ? 'idat64.exe' : 'idat.exe'));
  const outDir = path.resolve(opt('out', path.resolve(target) + '.ida'));   // ★ 必须绝对路径：cwd 是 IDA 目录
  // ★ 同样的坑：-L 的路径也不能含空格 ⇒ 日志统一放 IDA 目录下（无空格），跑完再报告位置
  const logDir = path.join(IDA, 'user-ctf', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const log = path.join(logDir, path.basename(target).replace(/[^\w.-]/g, '_') + '.log');

  const env = { ...process.env, IDA_OUT: outDir, IDAUSR: path.join(IDA, 'user-ctf') };
  fs.mkdirSync(env.IDAUSR, { recursive: true });

  // ★ 关键坑：IDA 的 -S 参数会被它自己按空白切分，而本工作区路径含空格（"deepseek harness"）
  //   ⇒ 把脚本拷到无空格目录再传给它。
  let scriptForIda = null;
  if (scriptPath) {
    const safeDir = path.join(IDA, 'user-ctf', 'scripts');
    fs.mkdirSync(safeDir, { recursive: true });
    scriptForIda = path.join(safeDir, path.basename(scriptPath));
    fs.copyFileSync(scriptPath, scriptForIda);
  }

  const args = [];
  if (!useGui) {
    args.push('-A');                                  // 无人值守：不弹任何对话框
    if (scriptForIda) args.push('-S' + scriptForIda); // 无 shell ⇒ 不加引号；且路径必须无空格
    else args.push('-B');                             // 没有脚本时才用 -B 批处理（-B 会挤掉 -S）
  }
  args.push('-L' + log);
  args.push(target);

  console.log(`[ida] ${path.basename(exe)} ${useGui ? '(GUI)' : '(batch)'} ← ${target}`);
  console.log(`[ida] 脚本 ${scriptPath || '(无)'}`);
  console.log(`[ida] 产出 ${outDir}   日志 ${log}`);
  const t0 = Date.now();
  let r;
  if (useGui) {
    r = spawnSync(exe, args, { cwd: IDA, env, stdio: 'inherit' });
  } else {
    // ★ IDA 是 Qt 程序：从 Node 的管道 stdio 启动会立刻退出（实测 exit 0 却什么都不做）
    //   ⇒ 写一个 .bat 让 cmd 去启动（有控制台），输出重定向到文件。
    const cap = path.join(path.dirname(log), path.basename(log, '.log') + '.out.txt');
    const bat = path.join(path.dirname(log), path.basename(log, '.log') + '.bat');
    const lines = [
      '@echo off',
      'cd /d "' + IDA + '"',
      'set "IDA_OUT=' + outDir + '"',
      'set "IDAUSR=' + env.IDAUSR + '"',
      '"' + exe + '" ' + args.map((a) => (/\s/.test(a) ? '"' + a + '"' : a)).join(' ') +
        ' > "' + cap + '" 2>&1',
      'exit /b %ERRORLEVEL%',
    ];
    fs.writeFileSync(bat, lines.join('\r\n'), 'utf8');
    r = spawnSync('cmd.exe', ['/c', bat], { cwd: IDA, env, encoding: 'utf8', timeout: 3600000 });
    if (fs.existsSync(cap)) {
      const body = fs.readFileSync(cap, 'utf8').trim();
      if (body) console.log(body.split('\n').slice(-12).join('\n'));
    }
    if (r.error) console.error('[!] ' + r.error.message);
    if (r.status !== 0) console.error('[i] 批处理: ' + bat);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`[ida] exit=${r.status}  用时 ${secs}s`);

  // 汇总
  const sum = path.join(outDir, 'summary.txt');
  if (fs.existsSync(sum)) {
    console.log('---- summary ----');
    console.log(fs.readFileSync(sum, 'utf8').trim());
    console.log('---- 产物 ----');
    for (const f of fs.readdirSync(outDir)) {
      const p = path.join(outDir, f);
      console.log(`  ${f.padEnd(18)} ${(fs.statSync(p).size / 1024).toFixed(1)} KB`);
    }
  } else if (!useGui) {
    console.log('[!] 没有 summary.txt —— 看日志里的报错：' + log);
  }
  process.exit(r.status ?? 1);
}

if (cmd === 'info') info();
else if (cmd === 'decompile') {
  const t = argv[1];
  if (!t || !fs.existsSync(t)) { console.error('[!] 用法: ida.mjs decompile <二进制> [--out DIR] [--32]'); process.exit(1); }
  runIda(path.resolve(t), DECOMP_SCRIPT, [], false);
} else if (cmd === 'run') {
  const [script, t] = [argv[1], argv[2]];
  if (!script || !t) { console.error('[!] 用法: ida.mjs run <脚本.py> <二进制>'); process.exit(1); }
  runIda(path.resolve(t), path.resolve(script), [], false);
} else if (cmd === 'gui') {
  const t = argv[1];
  if (!t) { console.error('[!] 用法: ida.mjs gui <二进制>'); process.exit(1); }
  runIda(path.resolve(t), null, [], true);
} else {
  console.log('用法: ida.mjs info | decompile <bin> | run <script.py> <bin> | gui <bin>');
}
