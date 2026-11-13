# crypto · 打法

## 判定与第一步
给参数（n/e/c、曲线、密文、脚本）即判定。**先量参数关系，再选攻击。**

```python
# RSA 先看这几个
print(n.bit_length(), e, len(hex(c)))
gcd(e, phi)  # 想清楚能不能算
```

## RSA 决策树
| 现象 | 攻击 |
|---|---|
| e=3/小，c 远小于 n | 小指数开方（整数根） |
| 同一 m 多个模数、同 e | 低指数广播（CRT） |
| 两个 n 共享因子 | 共模攻击（`gcd(n1,n2)`） |
| n 很大但可分解/费马数 | 查已知分解 / Fermat 分解 |
| 给了两组 (n,e,c) 与不同 e | 共模（同 n 不同 e） |
| d 很小 | Wiener / Boneh-Durfee |
| 有 padding 报错 oracle | Bleichenbacher |

## 其它
- **AES-CBC**：翻转攻击（改 IV/前块）、padding oracle、密钥复用。
- **AES-ECB**：相同明文块相同密文 → 分组字典攻击。
- **流密码/异或**：已知明文攻击；两段密文异或消密钥。
- **格**：给了线性关系与"小未知量"就考虑 LLL（`ctf_tool rsa` 里有基础）。
- **哈希长度扩展**：MD5/SHA1/SHA2 的 `secret||msg` 结构。
- **古典**：先 `ctf_tool decode`，再频率分析。

## 陷阱
- 直接硬分解大 n（先查 factordb 与已知分解）。
- 忘记 `c` 可能是十进制字符串、或需要先转字节序。
- 明文是 `bytes` 还是 `long` 混淆导致开方失败。

## 收尾证据
求解脚本 + 关键中间量（p/q/d/plaintext hex）+ flag 逐字。
