#!/usr/bin/env python3
"""portscan.py — 全端口 TCP connect 扫描（零依赖，Windows/WSL 通用）。

存在理由：一次练习赛里指挥官给工兵发了 12 个端口的白名单，服务在第 13 个（8090），
于是"全拒"被读成"没部署"，两小时方向和 8 台实例全废。
内网段对封闭端口通常回 RST，所以全扫并不贵——贵的是信一份没验证过的清单。

用法：
  python portscan.py <host> [--ports 1-65535] [--control 80,22] [--timeout 0.4] [--workers 512] [--json]

输出：开放端口清单 + 用时。`--control` 里的端口用于证明扫描方法本身有效：
对照端口也没开，说明问题在网络/路由，不是"目标没服务"。
"""
import argparse
import json
import socket
import sys
import time

# A manual run on a GBK console must not die on a Chinese warning character; ctf_tool already pins
# UTF-8, this covers the case where a worker calls the script directly.
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass
from concurrent.futures import ThreadPoolExecutor


def parse_ports(spec: str):
    ports = []
    for part in spec.split(','):
        part = part.strip()
        if not part:
            continue
        if '-' in part:
            lo, hi = part.split('-', 1)
            ports.extend(range(int(lo), int(hi) + 1))
        else:
            ports.append(int(part))
    return sorted({p for p in ports if 0 < p < 65536})


def probe(host: str, port: int, timeout: float):
    """Return ('open', banner) or ('no-answer', None).

    Deliberately NOT distinguishing "refused" from "dropped": on this host category of Windows
    machine (firewall / WSL NAT / AV) a refused connect does not come back as ECONNREFUSED — it
    times out like a dropped one. Pretending to know which it was is precisely the false-negative
    we keep paying for. What this tool can prove is: the port answered, or it did not.
    """
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        if s.connect_ex((host, port)) == 0:
            banner = b''
            try:
                s.settimeout(0.5)
                banner = s.recv(64)
            except Exception:
                pass
            return port, 'open', banner
        return port, 'no-answer', None
    except Exception:
        return port, 'no-answer', None
    finally:
        s.close()


def main() -> int:
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument('host')
    ap.add_argument('--ports', default='1-65535')
    ap.add_argument('--control', default='', help='逗号分隔的对照端口，用来证明方法有效')
    ap.add_argument('--timeout', type=float, default=0.4)
    ap.add_argument('--workers', type=int, default=512)
    ap.add_argument('--json', action='store_true')
    args = ap.parse_args()

    try:
        ip = socket.gethostbyname(args.host)
    except Exception as exc:
        print(f'resolve failed: {exc}', file=sys.stderr)
        return 2

    ports = parse_ports(args.ports)
    started = time.time()
    open_ports = []
    silent = 0
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for result in pool.map(lambda p: probe(ip, p, args.timeout), ports):
            if result is None:
                continue
            port, state, banner = result
            if state == 'open':
                open_ports.append((port, banner))
            else:
                silent += 1
    elapsed = time.time() - started

    control = []
    for port in parse_ports(args.control) if args.control else []:
        hit = probe(ip, port, args.timeout)
        control.append({'port': port, 'open': hit is not None})

    payload = {
        'host': args.host,
        'ip': ip,
        'scanned': len(ports),
        'range': args.ports,
        'open': [
            {'port': p, 'banner': b.decode('utf-8', 'replace').strip()[:80]} for p, b in sorted(open_ports)
        ],
        'control': control,
        'no_answer': silent,
        'seconds': round(elapsed, 2),
        'coverage': f'{len(ports)} ports probed: {len(open_ports)} answered, {silent} did not, {elapsed:.1f}s'
    }
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(payload['coverage'])
        if silent > len(ports) * 0.9:
            print('  ⚠ 几乎全部端口都无回应：先查路由/隧道（ip route get），并确认目标段是否可达。')
        print('  注意：本工具只区分"有回应/无回应"。要区分"拒绝"与"丢包"用 WSL 的 nmap：')
        print('        wsl -d Alkaid-Ubuntu -u root -- nmap -Pn -p- --min-rate 2000 <IP>')
        for row in payload['open']:
            print(f"  {row['port']:5d} open{'  ' + row['banner'] if row['banner'] else ''}")
        if control:
            bad = [c for c in control if not c['open']]
            print('  对照端口: ' + ', '.join(f"{c['port']}=" + ('open' if c['open'] else 'CLOSED') for c in control))
            if bad:
                print('  ⚠ 对照端口也不通 —— 先查路由/隧道（ip route get），不要据此断定目标没有服务')
    return 0


if __name__ == '__main__':
    sys.exit(main())
