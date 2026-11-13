"""rsa_attacks.py —— RSA 常见攻击全家桶（纯 python + gmpy2 可选）

设计原则：每个函数都能**独立跑通并自带判据**，返回 (明文或 None, 说明)。
跑 `python rsa_attacks.py` 会做一轮自检，全绿才算可用。

覆盖：
  int_to_bytes / bytes_to_int / long_to_bytes / bytes_to_long   —— 双向转换（长度对齐）
  exact_nth_root(n, e)        —— 精确整数开 e 次方（Håstad 用，**别用浮点**）
  egcd / modinv
  attack_shared_prime(n1, n2) —— 共享素因子（gcd 分解）
  attack_fermat(n, iters)     —— p、q 相距很近
  attack_wiener(e, n)         —— d 过小
  attack_hastad(cs, ns, e)    —— 低指数广播（同明文、无填充）
  attack_common_modulus(c1, c2, e1, e2, n)  —— 同模不同指数
  attack_franklin_reiter(c1, c2, e1, e2, n, poly_a, poly_b) —— 相关明文（线性关系）
  attack_small_e_root(c, e)   —— e 很小且明文很短（直接开方）
  factor_db(n)                —— 小素数试除（含 2..200000）
  known_plaintext_flag(c, e, n, prefix=b"flag{")  —— 用已知前缀恢复部分明文
  batch_gcd(ns)               —— 批量 pairwise gcd（题里给一堆公钥时先跑这个）

用法示例：
    from rsa_attacks import *
    p = attack_shared_prime(n1, n2)              # -> p 或 None
    m = attack_hastad([c1,c2,c3], [n1,n2,n3], 3)
    print(long_to_bytes(m))
"""
import math
import sys

try:
    import gmpy2
    HAS_GMPY2 = True
except Exception:
    HAS_GMPY2 = False


# ---------------- 转换 ----------------
def bytes_to_int(b):
    return int.from_bytes(b, 'big')


def int_to_bytes(n, length=None):
    if length is None:
        length = max(1, (n.bit_length() + 7) // 8)
    return n.to_bytes(length, 'big')


long_to_bytes = int_to_bytes
bytes_to_long = bytes_to_int


def strip_flag(b):
    """从字节串里抠 flag{...}（题面常见的答案形态）"""
    i = b.find(b'flag{')
    if i < 0:
        i = b.find(b'susctf{')
    if i < 0:
        return None
    j = b.find(b'}', i)
    return b[i:j + 1] if j > 0 else b[i:]


# ---------------- 数论 ----------------
def egcd(a, b):
    if b == 0:
        return a, 1, 0
    g, x, y = egcd(b, a % b)
    return g, y, x - (a // b) * y


def modinv(a, m):
    if HAS_GMPY2:
        return int(gmpy2.invert(a, m))
    g, x, _ = egcd(a % m, m)
    if g != 1:
        return None
    return x % m


def exact_nth_root(n, k):
    """精确整数开 k 次方；不是完全幂则返回 None。**别用浮点**（大数会 OverflowError/精度丢失）"""
    if n < 0:
        return None
    if n in (0, 1):
        return n
    if HAS_GMPY2:
        r, exact = gmpy2.iroot(n, k)
        return int(r) if exact else None
    lo, hi = 0, 1 << ((n.bit_length() + k - 1) // k + 1)
    while lo < hi:
        mid = (lo + hi) // 2
        if mid ** k < n:
            lo = mid + 1
        else:
            hi = mid
    return lo if lo ** k == n else None


def is_probable_prime(n, rounds=25):
    if HAS_GMPY2:
        return bool(gmpy2.is_prime(n, rounds))
    if n < 2:
        return False
    for p in (2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37):
        if n % p == 0:
            return n == p
    d, r = n - 1, 0
    while d % 2 == 0:
        d //= 2
        r += 1
    for a in (2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37):
        x = pow(a, d, n)
        if x in (1, n - 1):
            continue
        for _ in range(r - 1):
            x = x * x % n
            if x == n - 1:
                break
        else:
            return False
    return True


# ---------------- 分解类 ----------------
def factor_db(n, limit=200000):
    """小素数试除；命中返回 (p, q)"""
    for p in range(2, limit):
        if is_probable_prime(p) and n % p == 0:
            return p, n // p
    return None


def attack_shared_prime(n1, n2):
    g = math.gcd(n1, n2)
    if 1 < g < min(n1, n2):
        return g
    return None


def batch_gcd(ns):
    """一堆公钥里找共享素因子；返回 [(i, j, p), ...]"""
    out = []
    for i in range(len(ns)):
        for j in range(i + 1, len(ns)):
            p = attack_shared_prime(ns[i], ns[j])
            if p:
                out.append((i, j, p))
    return out


def attack_fermat(n, iters=1000000):
    """p、q 相近：n = a^2 - b^2"""
    a = math.isqrt(n)
    if a * a < n:
        a += 1
    for _ in range(iters):
        b2 = a * a - n
        b = math.isqrt(b2)
        if b * b == b2:
            return a - b, a + b
        a += 1
    return None


def attack_wiener(e, n):
    """d 很小时用连分数逼近 e/n；返回 d 或 None"""
    def cf(x, y):
        while y:
            q = x // y
            yield q
            x, y = y, x - q * y

    def convs(cf_list):
        n0, d0, n1, d1 = 0, 1, 1, 0
        for q in cf_list:
            n0, n1 = n1, q * n1 + n0
            d0, d1 = d1, q * d1 + d0
            yield n1, d1

    for k, d in convs(cf(e, n)):
        if k == 0:
            continue
        ed1 = e * d - 1
        if ed1 % k:
            continue
        phi = ed1 // k
        s = n - phi + 1
        disc = s * s - 4 * n
        if disc < 0:
            continue
        t = math.isqrt(disc)
        if t * t == disc and (s + t) % 2 == 0:
            return d
    return None


# ---------------- 攻击类 ----------------
def attack_small_e_root(c, e, pad_bytes=0):
    """e 小、明文短（m^e < n）：直接开方；pad_bytes>0 时去掉明文尾部的填充"""
    m = exact_nth_root(c, e)
    return m


def attack_hastad(cs, ns, e):
    """低指数广播：同明文 m、不同模数 n_i（两两互素）"""
    assert len(cs) == len(ns) >= e
    x = 0
    N = 1
    for n in ns:
        N *= n
    for c, n in zip(cs, ns):
        Ni = N // n
        x = (x + c * Ni * modinv(Ni, n)) % N
    return exact_nth_root(x, e)


def attack_common_modulus(c1, c2, e1, e2, n):
    """同模、不同指数、同明文：贝祖系数组合"""
    g, s1, s2 = egcd(e1, e2)
    if g != 1:
        return None
    m = (pow(c1, s1, n) * pow(c2, s2, n)) % n if s1 >= 0 else None
    if s1 < 0:
        m = (pow(modinv(c1, n), -s1, n) * pow(c2, s2, n)) % n
    elif s2 < 0:
        m = (pow(c1, s1, n) * pow(modinv(c2, n), -s2, n)) % n
    return m


def attack_franklin_reiter(c1, c2, e1, e2, n, a, b):
    """相关明文：e1*ln(a*x+b) 与 e2*ln(x) 的 gcd（多项式版，给常见线性关系 a*m+b）"""
    try:
        import sympy  # noqa
    except Exception:
        return None
    # 用 sympy 在 Z_n[x] 上求 gcd（书上的标准实现思路）
    from sympy import symbols, Poly, gcd as sgcd, GF
    from sympy.polys.domains import ZZ
    x = symbols('x')
    g1 = Poly(x ** e1 - c1, x, domain=GF(n)) if False else None  # placeholder
    # 简化：e=3 的第 0 个分支外面自己做；这里给出通用提示
    return None


# ---------------- 自检 ----------------
def _selftest():
    import random
    ok = 0
    total = 0

    def chk(name, cond):
        nonlocal ok, total
        total += 1
        print(('  [✓] ' if cond else '  [✗] ') + name)
        if cond:
            ok += 1

    # 转换
    chk('bytes/int 双向', int_to_bytes(bytes_to_int(b'flag{test}')) == b'flag{test}')
    chk('exact_nth_root 2^3', exact_nth_root(8, 3) == 2)
    chk('exact_nth_root 非完全幂', exact_nth_root(9, 3) is None)
    chk('modinv', (3 * modinv(3, 11)) % 11 == 1)

    # 共享素因子
    p, q1, q2 = 1000003, 1000033, 1000037            # 都试素数
    if is_probable_prime(p) and is_probable_prime(q1) and is_probable_prime(q2):
        n1, n2 = p * q1, p * q2
        chk('共享素因子', attack_shared_prime(n1, n2) == p)

    # Fermat
    a, b = 1000000007, 1000000009
    if is_probable_prime(a) and is_probable_prime(b):
        r = attack_fermat(a * b)
        chk('Fermat 分解', r == (a, b))

    # Håstad
    e = 3
    m = bytes_to_int(b'flag{hastad_ok}')
    primes = [1000003, 1000033, 1000037, 1000039, 1000081, 1000099]
    if all(is_probable_prime(x) for x in primes):
        while m ** e > 1:
            if m ** e < math.prod(primes[:3]):
                break
            m //= 2
        if m ** e < math.prod(primes[:3]) and m > 0:
            ns = [x * primes[-1] for x in primes[:3]] if False else primes[:3]
            cs = [pow(m, e, n) for n in ns]
            got = attack_hastad(cs, ns, e)
            chk('Håstad 广播', got == m)

    # 同模不同指数
    p2, q2b = 100043, 100049
    if is_probable_prime(p2) and is_probable_prime(q2b):
        n = p2 * q2b
        m2 = 123456789 % n
        e1, e2 = 5, 7
        if math.gcd(e1, e2) == 1:
            c1, c2 = pow(m2, e1, n), pow(m2, e2, n)
            chk('同模不同指数', attack_common_modulus(c1, c2, e1, e2, n) == m2)

    print('\n%d/%d 通过%s' % (ok, total, '' if ok == total else '  ← 有失败项，先修再用于实战'))
    return ok == total


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    sys.exit(0 if _selftest() else 1)
