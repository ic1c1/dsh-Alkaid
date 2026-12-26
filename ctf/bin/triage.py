r"""triage.py —— 附件秒级分诊：一条命令把「这是什么、里面有什么、下一步打哪」摊开

用法（主控或子代理都直接用）：
  node bin\ctf-run.mjs bin\triage.py <文件或目录> [--out <输出md>]

输出（同时写 TRIAGE.md 到附件同级）：
  1. 类型与指纹（magic/大小/sha256/md5）
  2. 压缩包/容器展开（zip/tar/gz/7z 的条目列表，前 60 条）
  3. 可打印字符串（长度 ≥8，前 40 条，含 flag/susctf/ctf/key/password 高亮）
  4. 熵（判断是否加密/压缩）
  5. 按类型追加：ELF/PE 安全属性 · pcap 协议分布 · 图片尺寸与 EXIF · 文本首尾
  6. 建议路线（基于命中的特征给 3 条，附确切命令）
"""
import hashlib
import io
import math
import os
import re
import shutil
import subprocess
import sys
import zipfile

sys.stdout.reconfigure(encoding="utf-8")

INTEREST = re.compile(rb"(flag|susctf|ctf|key|pass|secret|token|admin|/flag|\.pcap|\.sql|\.pcz)", re.I)


def sh(cmd, timeout=40):
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=timeout)
        out = (r.stdout or b"") + (r.stderr or b"")
        return out.decode("utf-8", "replace")
    except Exception as e:
        return "[cmd failed] %s" % e


def describe_magic(head):
    """Pure-Python `file -b` fallback for hosts without the `file` command (Windows)."""
    if head[:4] == b"\x7fELF":
        return "ELF executable/shared object"
    if head[:2] == b"MZ":
        return "PE32 executable (MS-DOS/Windows)"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "PNG image data"
    if head[:3] == b"\xff\xd8\xff":
        return "JPEG image data"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "GIF image data"
    if head[:4] == b"%PDF":
        return "PDF document"
    if head[:4] in (b"PK\x03\x04", b"PK\x05\x06"):
        return "Zip archive data"
    if head[:2] == b"\x1f\x8b":
        return "gzip compressed data"
    if head[:4] in (b"\xd4\xc3\xb2\xa1", b"\x4d\x3c\xb2\xa1") or head[:8] == b"\x0a\x0d\x0d\x0a":
        return "pcap/pcapng capture"
    if head[:4] == b"RIFF":
        return "RIFF container"
    if head[:4] == b"\x00asm":
        return "WebAssembly (wasm) binary module"
    if head[:6] == b"7z\xbc\xaf\x27\x1c":
        return "7-zip archive data"
    if head[:4] == b"Rar!":
        return "RAR archive data"
    if head[:3] == b"BZh":
        return "bzip2 compressed data"
    if head[:4] == b"\x28\xb5\x2f\xfd":
        return "Zstandard compressed data"
    if head[:6] == b"\xfd7zXZ\x00":
        return "XZ compressed data"
    if head[:2] in (b"\xfe\xff", b"\xff\xfe"):
        return "UTF-16 text"
    sample = head[:512]
    if sample and all(b in (9, 10, 13) or 32 <= b < 127 for b in sample):
        return "ASCII text"
    return "data (no signature match)"


def printable_strings(data, minlen=8):
    """Pure-Python `strings -n 8` fallback: printable ASCII runs of at least minlen."""
    return [m.group(0).decode("ascii", "replace") for m in re.finditer(rb"[\x20-\x7e]{%d,}" % minlen, data)]


def entropy(b):
    if not b:
        return 0.0
    from collections import Counter
    c = Counter(b)
    n = len(b)
    return -sum((v / n) * math.log2(v / n) for v in c.values())


def triage_one(path, lines):
    st = os.stat(path)
    head = open(path, "rb").read(min(st.st_size, 4 * 1024 * 1024))
    sha = hashlib.sha256(open(path, "rb").read()).hexdigest() if st.st_size < 200 * 1024 * 1024 else "(too big)"
    md5 = hashlib.md5(head).hexdigest() if st.st_size <= len(head) else "(head only)"
    lines.append("### `%s`" % os.path.basename(path))
    lines.append("")
    lines.append("| 项 | 值 |")
    lines.append("|---|---|")
    lines.append("| 大小 | %d 字节 |" % st.st_size)
    lines.append("| magic 前 16B | `%s` |" % head[:16].hex())
    kind = sh(["file", "-b", path]).strip() if shutil.which("file") else ""
    if not kind or kind.startswith("[cmd failed]"):
        kind = describe_magic(head)
    lines.append("| file | %s |" % kind[:160])
    lines.append("| sha256 | `%s` |" % sha)
    lines.append("| 熵 | %.2f / 8（>7.5 基本是加密或压缩） |" % entropy(head))
    lines.append("")

    # ---- 压缩包 ----
    if zipfile.is_zipfile(path):
        try:
            z = zipfile.ZipFile(path)
            names = z.namelist()
            lines.append("**ZIP 条目（%d 个，前 60）**" % len(names))
            lines.append("```")
            for n in names[:60]:
                info = z.getinfo(n)
                lines.append("%-58s %9d B  crc=%08x  flag=0x%04x" % (n[:58], info.file_size, info.CRC, info.flag_bits))
            if len(names) > 60:
                lines.append("... 还有 %d 个" % (len(names) - 60))
            lines.append("```")
            enc = [n for n in names if z.getinfo(n).flag_bits & 1]
            if enc:
                lines.append("⚠ 有 %d 个条目**加密**（ZipCrypto/AES）⇒ 要口令；先试弱口令字典，再考虑已知明文" % len(enc))
            lines.append("")
        except Exception as e:
            lines.append("[zip 读取失败] %s\n" % e)

    # ---- 字符串 ----
    if shutil.which("strings"):
        s = sh(["strings", "-n", "8", path])
        strs = [x for x in s.split("\n") if x.strip()] if not s.startswith("[cmd failed]") else []
    else:
        strs = []
    if not strs:
        # Windows has no `strings`: extract printable ASCII runs in pure Python.
        try:
            with open(path, "rb") as fh:
                strs = printable_strings(fh.read(8 * 1024 * 1024))
        except Exception:
            strs = []
    hits = [x for x in strs if INTEREST.search(x.encode("utf-8", "ignore"))]
    lines.append("**字符串（%d 条，命中关键词 %d 条）**" % (len(strs), len(hits)))
    lines.append("```")
    for x in (hits[:30] if hits else strs[:25]):
        lines.append(x[:150])
    if not strs:
        lines.append("(无 ≥8 字符的可打印串)")
    lines.append("```")
    lines.append("")

    # ---- 按类型 ----
    low = path.lower()
    if head[:4] == b"\x7fELF":
        lines.append("**ELF**")
        lines.append("```")
        lines.append(sh(["readelf", "-h", path])[:800])
        lines.append("```")
        lines.append("⇒ 路线：`node bin\\ida.mjs decompile <文件>` 出全函数伪代码 + 字符串引用表；有 canary/NX/PIE 先用 checksec 口径确认\n")
    elif head[:2] == b"MZ":
        lines.append("**PE**\n⇒ 路线：`node bin\\ida.mjs decompile <文件>`；先看导入表有无 `system/exec/CreateProcess`\n")
    elif head[:4] in (b"\x89PNG", b"\xff\xd8\xff\xe0", b"\xff\xd8\xff\xe1", b"GIF8"):
        lines.append("**图片**\n⇒ 路线：`exiftool` 看元数据 → `zsteg`/`stegsolve` 看位平面 → `binwalk` 看尾部附加数据 → 二维码就 `zxing`\n")
    elif head[:4] == b"\xd4\xc3\xb2\xa1" or head[:4] == b"\x4d\x3c\xb2\xa1" or head[:8] == b"\x0a\x0d\x0d\x0a":
        lines.append("**抓包（pcap/pcapng）**")
        lines.append("```")
        lines.append(sh(["tshark", "-r", path, "-q", "-z", "io,phs"])[:1500])
        lines.append("```")
        lines.append("⇒ 路线：先 `-z io,phs` 定协议 → 再按题目问的东西过滤字段（**注意端口对但载荷不是该协议的情况**，用 `frame.protocols` 分组找异常帧）\n")
    elif head[:2] in (b"PK",) or low.endswith((".docx", ".xlsx", ".pptx")):
        lines.append("**Office/OOXML**\n⇒ 路线：`unzip -o` 后看 `word/document.xml` / `xl/sharedStrings.xml`；旧版 .doc 用 UTF-16LE 直接抽\n")
    else:
        txt = head[:600].decode("utf-8", "replace")
        if sum(1 for c in txt if 32 <= ord(c) < 127 or ord(c) > 127) > len(txt) * 0.85:
            lines.append("**看起来是文本**（前 400 字符）")
            lines.append("```")
            lines.append(txt[:400])
            lines.append("```")
            lines.append("")

    # ---- 建议 ----
    lines.append("**建议路线（按性价比）**")
    tips = []
    if hits:
        tips.append("字符串里已命中 %s —— 先逐条看这些串的上下文（`strings -t x` 拿偏移，再 `xxd -s <偏移>`）" %
                    ", ".join(sorted({str(h).split(':')[0][:20] for h in hits[:3]})))
    if zipfile.is_zipfile(path):
        tips.append("是 zip ⇒ 先列条目；有加密条目就先跑常见口令字典（**判据：全量 inflate 到 usize 且 CRC32 命中，1 字节校验会假阳性**）")
    if entropy(head) > 7.5:
        tips.append("熵 >7.5 ⇒ 内容接近随机：要么是加密数据（找密钥/口令），要么是压缩流（找解压方式）")
    tips.append("先算 flag 的形状（长度/前缀），再决定要不要做全量爆破 —— 别一上来就爆破")
    for t in tips[:4]:
        lines.append("- " + t)
    lines.append("")


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if not args:
        print(__doc__)
        return 1
    target = args[0]
    out = None
    if "--out" in sys.argv:
        out = sys.argv[sys.argv.index("--out") + 1]

    lines = ["# 附件分诊报告", "", "目标：`%s`　生成：%s" % (target, __import__("datetime").datetime.now().strftime("%Y-%m-%d %H:%M:%S")), ""]
    files = []
    if os.path.isdir(target):
        for base, _d, fs in os.walk(target):
            for f in sorted(fs):
                p = os.path.join(base, f)
                if os.path.getsize(p) < 300 * 1024 * 1024:
                    files.append(p)
    else:
        files = [target]
    for p in files[:12]:
        triage_one(p, lines)
        lines.append("---\n")

    md = "\n".join(lines)
    print(md)
    if out is None:
        base = target if os.path.isdir(target) else os.path.dirname(target)
        out = os.path.join(base, "TRIAGE.md")
    io.open(out, "w", encoding="utf-8", newline="\n").write(md)
    print("\n[✓] 报告已写 %s" % out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
