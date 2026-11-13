"""flag 字节级核验（本机 CTF 常备件）

为什么需要它：SUSCTF 267 那次我把响应里的 `FUm05hop` 抄成了 `FUm05shop`
（多一个 s），提交被拒 —— 从此所有 flag 都必须字节级核对。

用法：
    from flagcheck import verify, find_flags, hexdump
    r = verify("susctf{...}", page_text_or_bytes, content_length=29)
    print(r)
"""
import re

FLAG_RE = re.compile(rb"[A-Za-z0-9_]{2,20}\{[^}\s]{3,128}\}")


def find_flags(blob):
    """从 bytes/str 里找出所有旗形串（去重、保持出现顺序）"""
    b = blob.encode("utf-8", "replace") if isinstance(blob, str) else blob
    out, seen = [], set()
    for m in FLAG_RE.finditer(b):
        s = m.group(0).decode("utf-8", "replace")
        if s not in seen:
            seen.add(s)
            out.append(s)
    return out


def hexdump(b, n=64):
    b = b.encode() if isinstance(b, str) else b
    return " ".join("%02x" % c for c in b[:n]) + (" …" if len(b) > n else "")


def verify(flag, blob=None, content_length=None, require_lower_prefix=None):
    """核验一个候选 flag。

    flag             : 候选串（逐字）
    blob             : 原始响应（bytes/str）；给了就检查它确实**逐字出现**
    content_length   : HTTP Content-Length；给了就要求 len(flag.encode()) 与之一致
    require_lower_prefix: 题面要求小写前缀时传 "susctf"

    返回 dict：{ok, length, hex, checks:[(名字, 通过?), ...]}
    """
    checks = []
    fb = flag.encode()
    checks.append(("是纯 ASCII", all(32 <= c < 127 for c in fb)))
    checks.append(("无前后空白", flag == flag.strip()))
    checks.append(("有花括号", "{" in flag and flag.endswith("}")))
    checks.append(("内部无空白/换行", not re.search(r"\s", flag[flag.find("{") + 1:-1] or " ")))
    if blob is not None:
        bb = blob.encode("utf-8", "replace") if isinstance(blob, str) else blob
        checks.append(("在原始响应中逐字出现", fb in bb))
    if content_length is not None:
        checks.append(("长度 == Content-Length(%d)" % content_length, len(fb) == content_length))
    if require_lower_prefix:
        checks.append(("前缀为小写 %s{" % require_lower_prefix,
                       flag.startswith(require_lower_prefix + "{")))
    return {
        "flag": flag,
        "ok": all(v for _, v in checks),
        "length": len(fb),
        "hex": hexdump(fb),
        "checks": checks,
    }


def show(result):
    print("flag : %s" % result["flag"])
    print("长度 : %d 字节" % result["length"])
    print("hex  : %s" % result["hex"])
    for name, ok in result["checks"]:
        print("  [%s] %s" % ("✓" if ok else "✗", name))
    print("结论 : %s" % ("全部通过" if result["ok"] else "!!! 有问题，不要提交"))
    return result["ok"]


if __name__ == "__main__":
    import sys
    if len(sys.argv) > 1:
        best = find_flags(sys.argv[1])
        print("发现旗形:", best)
        for f in best:
            show(verify(f, sys.argv[1]))
