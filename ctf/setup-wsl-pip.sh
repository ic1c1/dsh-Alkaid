#!/bin/bash
# pip 用国内镜像重跑：直连 PyPI 在这里慢到像卡住。
set -uo pipefail
pkill -f "pip3 install" 2>/dev/null || true
sleep 2
PY=https://pypi.tuna.tsinghua.edu.cn/simple
echo "== pip via tuna mirror =="
pip3 install --break-system-packages -q -i $PY \
  pwntools z3-solver pycryptodome gmpy2 sympy \
  ROPgadget ropper capstone unicorn keystone-engine \
  pyelftools requests pillow pwncli 2>&1 | tail -5
echo "== gem via tuna mirror =="
gem sources --add https://mirrors.tuna.tsinghua.edu.cn/rubygems/ --remove https://rubygems.org/ 2>/dev/null | tail -1
gem install --no-document zsteg seccomp-tools 2>&1 | tail -3
echo "== gef =="
if [ ! -s /opt/gef.py ]; then
  curl -sL --max-time 60 -o /opt/gef.py https://mirrors.tuna.tsinghua.edu.cn/github-raw/hugsy/gef/main/gef.py || \
  curl -sL --max-time 60 -o /opt/gef.py https://raw.githubusercontent.com/hugsy/gef/main/gef.py || true
fi
grep -q "gef.py" /root/.gdbinit 2>/dev/null || echo 'source /opt/gef.py' >> /root/.gdbinit
echo "== verify =="
python3 - <<'PY'
mods = ["pwn","z3","Crypto","gmpy2","ropper","pwnlib"]
for m in mods:
    try:
        __import__(m); print(" ok", m)
    except Exception as e:
        print(" MISSING", m, type(e).__name__)
PY
for t in gdb checksec ROPgadget ropper binwalk exiftool steghide zsteg seccomp-tools; do
  printf '%-14s %s\n' "$t" "$(command -v $t || echo MISSING)"
done
echo "== done =="
