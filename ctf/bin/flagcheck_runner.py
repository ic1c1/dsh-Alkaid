"""flagcheck_runner.py —— flag 逐字核验 CLI（配合 exp/_lib/flagcheck.py）

用法：
    python flagcheck_runner.py "<候选flag>" [--blob 原始响应文件] [--content-length 29] [--lower]

例：
    python flagcheck_runner.py "susctf{h3KaTOn73060529860327}" --blob exp/.../flag_page.html --content-length 29
退出码：0 全部通过（可提交）；1 有问题（不要提交）
"""
import argparse
import os
import sys

_MODE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for _p in (os.path.join(_MODE, 'lib'), os.path.join(_MODE, 'exp', '_lib'), os.path.join(_MODE, '_lib')):
    sys.path.insert(0, _p)
from flagcheck import find_flags, show, verify


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('flag', nargs='?', help='候选 flag（留空则从 --blob 里自动提取）')
    ap.add_argument('--blob', help='原始响应/证据文件')
    ap.add_argument('--content-length', type=int, default=None)
    ap.add_argument('--lower', action='store_true', help='要求小写前缀 susctf{')
    a = ap.parse_args()

    blob = None
    if a.blob:
        if not os.path.exists(a.blob):
            print('[!] 文件不存在: %s' % a.blob)
            return 1
        blob = open(a.blob, 'rb').read()
        print('证据文件: %s (%d 字节)' % (a.blob, len(blob)))
        cands = find_flags(blob)
        if not a.flag:
            if not cands:
                print('[!] 该文件里没有旗形串')
                return 1
            print('自动提取: %s' % cands)
            a.flag = cands[0]

    if not a.flag:
        ap.print_help()
        return 1

    ok = show(verify(a.flag, blob, a.content_length, 'susctf' if a.lower else None))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.exit(main())
