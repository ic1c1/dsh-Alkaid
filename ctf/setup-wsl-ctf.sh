#!/usr/bin/env bash
# CTF toolchain for the Alkaid WSL2 distro.
# Goal: ELF/pwn/reverse/forensics work runs here; Windows keeps net/https/PE.
#
# 用法（管理员 PowerShell）：
#   wsl --import Alkaid-Ubuntu D:\wsl\alkaid-ubuntu <ubuntu-base-*.tar.gz> --version 2
#   wsl -d Alkaid-Ubuntu -u root -- bash /mnt/d/<path>/ctf/setup-wsl-ctf.sh
#   wsl -d Alkaid-Ubuntu -u root -- bash /mnt/d/<path>/ctf/setup-wsl-pip.sh
#
# 为什么要分两个脚本：apt 走 HTTP 源（母镜像没有证书信任库），pip/gem 走国内镜像，
# 直连 PyPI 在这里慢到像卡住——分开跑才能分别重试。
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive

echo "== apt mirror =="
# 24.04 ships *.sources only; keep the sed harmless when the legacy file is absent.
[ -f /etc/apt/sources.list ] && sed -i 's|http://archive.ubuntu.com/ubuntu|https://mirrors.tuna.tsinghua.edu.cn/ubuntu|g; s|http://security.ubuntu.com/ubuntu|https://mirrors.tuna.tsinghua.edu.cn/ubuntu|g' /etc/apt/sources.list || true
cat > /etc/apt/sources.list.d/ubuntu.sources <<'EOF'
Types: deb
URIs: http://mirrors.tuna.tsinghua.edu.cn/ubuntu
Suites: noble noble-updates noble-backports
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: http://mirrors.tuna.tsinghua.edu.cn/ubuntu
Suites: noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
rm -f /etc/apt/sources.list

echo "== ca first over http (base image has no trust store yet) =="
apt-get update -qq || true
apt-get install -y -qq --no-install-recommends ca-certificates || true
update-ca-certificates || true

echo "== apt update =="
apt-get update -qq

echo "== core tooling =="
apt-get install -y -qq --no-install-recommends \
  ca-certificates curl wget git vim-common unzip zip xz-utils tar \
  python3 python3-pip python3-venv python3-dev \
  build-essential pkg-config \
  file binutils gdb gdb-multiarch strace ltrace \
  netcat-openbsd socat openssl dnsutils iputils-ping \
  nmap masscan \
  patchelf libc6-dbg libc6-dev \
  binwalk foremost sleuthkit \
  libimage-exiftool-perl steghide pngcheck \
  ruby ruby-dev zlib1g-dev \
  qemu-user qemu-user-static \
  libgmp-dev libmpc-dev libmpfr-dev \
  libffi-dev libssl-dev zlib1g-dev libjpeg-dev \
  tcpdump tshark \
  afl++ 2>/dev/null || true

echo "== pip: pwn / crypto / re =="
pip3 install --break-system-packages -q \
  pwntools z3-solver pycryptodome gmpy2 sympy \
  ROPgadget ropper capstone unicorn keystone-engine \
  pyelftools requests pillow pwncli 2>/dev/null || \
pip3 install --break-system-packages -q \
  pwntools z3-solver pycryptodome gmpy2 sympy ROPgadget ropper capstone unicorn pyelftools requests pillow

echo "== ruby gems: zsteg / seccomp-tools (forensics + pwn) =="
gem install --no-document zsteg seccomp-tools 2>/dev/null || true

echo "== gef (gdb) =="
mkdir -p /opt && cd /opt
if [ ! -d gef ]; then
  wget -q -O gef.py https://mirrors.tuna.tsinghua.edu.cn/github-raw/hugsy/gef/main/gef.py 2>/dev/null \
    || wget -q -O gef.py https://raw.githubusercontent.com/hugsy/gef/main/gef.py 2>/dev/null || true
fi

echo "== versions =="
python3 - <<'PY'
import sys
print("python", sys.version.split()[0])
for m in ("pwn","z3","Crypto","gmpy2","pwnlib"):
    try:
        __import__(m); print(" ok", m)
    except Exception as e:
        print(" MISSING", m, e)
PY
for t in gdb checksec ROPgadget ropper binwalk exiftool steghide zsteg; do
  printf '%-10s %s\n' "$t" "$(command -v "$t" || echo MISSING)"
done
echo "== done =="
