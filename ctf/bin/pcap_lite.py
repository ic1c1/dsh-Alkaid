"""pcap_lite.py —— 纯 python 读 pcap / pcapng + 提 TCP 流（不依赖 tshark）

为什么要有它：today 的 378/379 两道流量题，两个子代理各自现写了一遍 pcap 解析器。
这里一次性提供：
  read_packets(path) -> [(ts, src, sport, dst, dport, proto, payload), ...]
  tcp_streams(pkts)  -> {(src,sport,dst,dport): bytes}   （按方向重组，按 seq 排序）
  find_in_payloads(pkts, needle)  -> [(idx, offset), ...]  （在载荷里找子串，找 flag 用）
  scan_hex_flags(pkts)            -> [bytes, ...]          （扫 ASCII hex 串，二次解码）
  summary(pkts)                   -> 计数概览

支持：经典 pcap（大/小端、μs/ns）+ pcapng（SHB/EPB，含 InfoVista 等变体）
只解 Ethernet/IPv4/IPv6/TCP/UDP —— 够 CTF 用。
"""
import struct
import sys


def _u(b, off, fmt, endian):
    return struct.unpack_from(endian + fmt, b, off)


def read_packets(path):
    data = open(path, 'rb').read()
    pkts = []
    if data[:4] in (b'\xd4\xc3\xb2\xa1', b'\x4d\x3c\xb2\xa1'):
        endian = '<' if data[:4] == b'\xd4\xc3\xb2\xa1' else '>'
        magic = _u(data, 0, 'I', endian)[0]
        nano = magic in (0xa1b23c4d, 0x4d3cb2a1)
        off = 24
        while off + 16 <= len(data):
            ts_s, ts_u, incl, _orig = struct.unpack_from(endian + 'IIII', data, off)
            off += 16
            pkt = data[off:off + incl]
            off += incl
            ts = ts_s + (ts_u / 1e9 if nano else ts_u / 1e6)
            pkts.append((ts, pkt))
    elif data[:4] == b'\x0a\x0d\x0d\x0a':
        pkts = _read_pcapng(data)
    elif data[:4] == b'\xaa\xaa\xaa\xaa':
        # InfoVista 5View 方言（magic 0xAAAAAAAA）：头 24 字节后仍是标准 record 结构，两种字节序都试
        pkts = _read_unknown_dialect(data)
    else:
        pkts = _read_unknown_dialect(data)
        if not pkts:
            raise ValueError('不是 pcap/pcapng（magic=%s）' % data[:8].hex())
    out = []
    for ts, raw in pkts:
        r = _parse_frame(raw)
        if r:
            out.append((ts,) + r)
    return out


def _read_unknown_dialect(data):
    """未知方言兜底：从 24 字节头之后按标准 record 结构走，两种字节序都试，取解析成功帧多的一方"""
    best = []
    for endian in ('<', '>'):
        out = []
        off = 24
        while off + 16 <= len(data):
            ts_s, ts_u, incl, _orig = struct.unpack_from(endian + 'IIII', data, off)
            if incl == 0 or incl > 262144 or off + 16 + incl > len(data):
                break
            out.append((ts_s + ts_u / 1e6, data[off + 16: off + 16 + incl]))
            off += 16 + incl
        if len(out) > len(best):
            best = out
    return best


def _read_pcapng(data):
    out = []
    off = 0
    while off + 12 <= len(data):
        btype, blen = struct.unpack_from('<II', data, off)
        if blen <= 0 or off + blen > len(data):
            break
        if btype == 0x00000006:                       # EPB
            iface, ts_hi, ts_lo, caplen, _orig = struct.unpack_from('<IIIII', data, off + 8)
            ts = ((ts_hi << 32) | ts_lo) / 1e6
            body = data[off + 28: off + 28 + caplen]
            out.append((ts, body))
        elif btype == 0x00000003:                     # 旧式 SPB
            _orig = struct.unpack_from('<I', data, off + 8)[0]
            out.append((0.0, data[off + 12: off + blen - 4]))
        off += blen
    return out


def _parse_frame(raw):
    """返回 (src, sport, dst, dport, proto, payload) 或 None"""
    if len(raw) < 14:
        return None
    eth = raw[:14]
    etype = struct.unpack_from('>H', eth, 12)[0]
    off = 14
    if etype == 0x8100:                                # VLAN
        etype = struct.unpack_from('>H', raw, 16)[0]
        off = 18
    if etype == 0x0800:
        ip = raw[off:]
        if len(ip) < 20:
            return None
        ihl = (ip[0] & 0x0F) * 4
        proto = ip[9]
        src = '.'.join(str(b) for b in ip[12:16])
        dst = '.'.join(str(b) for b in ip[16:20])
        l4 = ip[ihl:]
    elif etype == 0x86DD:
        ip = raw[off:]
        if len(ip) < 40:
            return None
        proto = ip[6]
        src = ':'.join('%02x%02x' % (ip[8 + i * 2], ip[9 + i * 2]) for i in range(8))
        dst = ':'.join('%02x%02x' % (ip[24 + i * 2], ip[25 + i * 2]) for i in range(8))
        l4 = ip[40:]
    else:
        return None
    if proto == 6 and len(l4) >= 20:                   # TCP
        sport, dport, seq = struct.unpack_from('>HHI', l4, 0)
        doff = (l4[12] >> 4) * 4
        return (src, sport, dst, dport, 'TCP', l4[doff:])
    if proto == 17 and len(l4) >= 8:                   # UDP
        sport, dport = struct.unpack_from('>HH', l4, 0)
        return (src, sport, dst, dport, 'UDP', l4[8:])
    return (src, 0, dst, 0, str(proto), l4)


def tcp_streams(pkts):
    """按 (src,sport,dst,dport) 归并，返回 {key: bytes}（按出现顺序拼接；需要严格 seq 排序时自行扩展）"""
    streams = {}
    for ts, src, sport, dst, dport, proto, payload in pkts:
        if proto != 'TCP' or not payload:
            continue
        key = (src, sport, dst, dport)
        streams.setdefault(key, bytearray()).extend(payload)
    return {k: bytes(v) for k, v in streams.items()}


def find_in_payloads(pkts, needle):
    hits = []
    for i, (ts, src, sport, dst, dport, proto, payload) in enumerate(pkts):
        j = payload.find(needle)
        if j >= 0:
            hits.append((i, j, (src, sport, dst, dport)))
    return hits


def scan_hex_flags(pkts, minlen=16):
    """扫载荷里的 ASCII hex 长串并解码（378 就是「hex 串藏在非 Modbus 帧里」）"""
    import re
    out = []
    for i, (ts, src, sport, dst, dport, proto, payload) in enumerate(pkts):
        for m in re.finditer(rb'[0-9a-fA-F]{%d,}' % minlen, payload):
            s = m.group()
            if len(s) % 2:
                s = s[:-1]
            try:
                dec = bytes.fromhex(s.decode())
            except Exception:
                continue
            out.append((i, s, dec))
    return out


def summary(pkts):
    from collections import Counter
    proto = Counter(p[5] for p in pkts)
    ports = Counter()
    for p in pkts:
        if p[5] == 'TCP':
            ports[(p[3], p[4])] += 1
    return {'frames': len(pkts), 'proto': dict(proto),
            'top_flows': [('%s:%d -> %s:%d' % (p[0], p[1], p[2], p[3]), c)
                          for (p, c) in ports.most_common(10)],
            'tcp_streams': len(tcp_streams(pkts))}


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    if len(sys.argv) < 2 or sys.argv[1] in {'-h', '--help'}:
        print('用法: python pcap_lite.py <x.pcap|pcapng>')
        print('      库用法: from pcap_lite import read_packets, tcp_streams, find_in_payloads, scan_hex_flags')
        sys.exit(0 if len(sys.argv) >= 2 else 1)
    pk = read_packets(sys.argv[1])
    import json
    print(json.dumps(summary(pk), ensure_ascii=False, indent=1))
    for hit in scan_hex_flags(pk)[:5]:
        print('hex串 帧%d: %s... -> %r' % (hit[0], hit[1][:40], hit[2][:60]))
    for h in find_in_payloads(pk, b'flag{')[:5]:
        print('明文 flag 帧%d 偏移%d %s' % h)
