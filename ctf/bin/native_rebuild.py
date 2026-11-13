"""268 —— 规范的「原生包重建器」：按作者格式做字段级替换（每次都重新定位，避免偏移错位）。
原生格式（实测）：
  04 08  7b <fixnum 4>
   键:   49 22 <len+5> <key bytes> 06 3b 00 54
   值:   name     → 49 22 <len+5> <data> 06 3b 00 54
         src      → 30 (nil)
         bytecode → 22 <len> <data>
         sig      → 22 <len> <data>
"""
import io
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")


def mlen(n):
    if n < 123: return bytes([n + 5])
    if n < 256: return bytes([1, n])
    if n < 65536: return bytes([2]) + n.to_bytes(2, "little")
    return bytes([3]) + n.to_bytes(3, "little")


def read_mlen(buf, i):
    """返回 (值, 消耗字节数)"""
    c = buf[i]
    if 5 <= c <= 127: return c - 5, 1
    if 128 <= c <= 255: return c - 256 + 5, 1
    if c == 1: return buf[i + 1], 2
    if c == 2: return int.from_bytes(buf[i + 1:i + 3], "little"), 3
    if c == 3: return int.from_bytes(buf[i + 1:i + 4], "little"), 4
    if c == 4: return int.from_bytes(buf[i + 1:i + 5], "little"), 5
    raise ValueError("bad fixnum 0x%02x" % c)


def key_bytes(key):
    b = key.encode()
    return b"\x49\x22" + mlen(len(b)) + b + b"\x06\x3b\x00\x54"


def find_value_span(buf, key):
    """定位 key 之后的值区间。
    键名模式: 49 22 <len+5> <key bytes>
    其后是 1 个 ivar 的框架: 06 ( 3a <len> <sym> | 3b <ref> ) 54   ← 因键而异，需解析
    值的类型: 30=nil | 22 <len> <data> | 49 22 <len> <data> 06 3b 00 54
    """
    kb = b"\x49\x22" + mlen(len(key)) + key.encode()
    i = buf.find(kb)
    if i < 0:
        raise KeyError(key)
    v = i + len(kb)
    assert buf[v] == 0x06, "期望 1 个 ivar，实际 0x%02x" % buf[v]
    v += 1
    if buf[v] == 0x3a:                      # :E 之类（带名字的符号）
        ln, lb = read_mlen(buf, v + 1)
        v += 1 + lb + ln
    elif buf[v] == 0x3b:                    # 符号引用
        v += 2
    else:
        raise ValueError("未知符号编码 0x%02x" % buf[v])
    assert buf[v] == 0x54, "期望 true，实际 0x%02x" % buf[v]
    v += 1
    if buf[v] == 0x30:
        return v, v + 1, "nil"
    if buf[v] == 0x22:
        ln, lb = read_mlen(buf, v + 1)
        return v, v + 1 + lb + ln, "str"
    if buf[v:v + 2] == b"\x49\x22":
        ln, lb = read_mlen(buf, v + 2)
        end = v + 2 + lb + ln
        if buf[end:end + 4] == b"\x06\x3b\x00\x54":
            end += 4
        return v, end, "istr"
    raise ValueError("未知值类型 0x%02x" % buf[v])


def set_str(buf, key, data):
    s, e, t = find_value_span(buf, key)
    if t == "istr":
        nv = b"\x49\x22" + mlen(len(data)) + data + b"\x06\x3b\x00\x54"
    else:
        nv = b"\x22" + mlen(len(data)) + data
    return buf[:s] + nv + buf[e:]


def rebuild(orig, name=None, src=None, bytecode=None, sig=None):
    b = orig
    if name is not None:
        s, e, t = find_value_span(b, "name")
        nv = (b"\x49\x22" + mlen(len(name)) + name + b"\x06\x3b\x00\x54") if t == "istr" else (b"\x22" + mlen(len(name)) + name)
        b = b[:s] + nv + b[e:]
    if src is not None:
        s, e, t = find_value_span(b, "src")
        nv = (b"\x49\x22" + mlen(len(src)) + src + b"\x06\x3b\x00\x54") if t == "istr" else (b"\x22" + mlen(len(src)) + src)
        b = b[:s] + nv + b[e:]
    if bytecode is not None:
        b = set_str(b, "bytecode", bytecode)
    if sig is not None:
        b = set_str(b, "sig", sig)
    return b


if __name__ == "__main__":
    orig = io.open("sys0_exploit.hkt", "rb").read()
    for key in ("name", "src", "bytecode", "sig"):
        s, e, t = find_value_span(orig, key)
        print("  %-9s 值 [%d:%d] 类型=%s  前 12 字节 %s" % (key, s, e, t, orig[s:s + 12].hex()))
    # 回归测试：重建为与原来相同的内容，应逐字节相同
    b = rebuild(orig, name=b"node-bootstrap")
    print("\n重建（name 相同）字节级一致?", b == orig)
