# pwn · 打法

## 判定与第一步
给了二进制或远程端口即判定。**先看保护，再看交互，再找溢出点。**

```bash
file ./chall && checksec --file=./chall
./chall            # 手动交互一次，看提示与输入格式
```

## 决策树
| 保护 | 可用手段 |
|---|---|
| No PIE + No Canary | 栈溢出直接 ROP / ret2libc |
| Canary | 泄漏 canary（格式化串 / 越界读），或走堆 |
| Full RELRO + PIE | 堆利用、格式化串任意写、`environ` 泄漏 |
| 有 `seccomp` | 只能 open/read/write，ROP 用 ORW 链，用 `seccomp-tools` 看规则 |

## 常用手法
- **格式化字符串**：先找偏移（`%p` 扫），再任意读写（`%n` 系列）。
- **ret2libc**：泄漏 puts/read 的 GOT → 算 libc base → 二次 ROP。**libc 版本必须先确认**（题目给 / `libc-database`）。
- **堆**：tcache poisoning（`free` 两次写 fd）、UAF、fastbin dup、house of 系列。先看分配大小落在哪个 bin。
- **one_gadget**：约束多，先验证寄存器条件，别当首选。
- **整数溢出 / off-by-one**：注意 `size-1` 与补齐。

## 陷阱
- 读 flag 前先看权限：flag 常是 `0400` + 专用 uid —— ROP 打通也读不到，改 `system("sh")`。
- 本地通了远程不通：环境变量、argv[0]、ASLR 关闭、seccomp、libc 不同。
- 栈对齐：`ret` 垫一条再 `pop rdi`。

## 收尾证据
完整 exp 脚本 + 远程会话原文（含 flag 行）；记录 libc 版本与保护输出。
