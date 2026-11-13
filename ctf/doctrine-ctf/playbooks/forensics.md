# forensics · 打法

## 判定与第一步
给的是 pcap / 内存镜像 / 磁盘镜像 / 日志 → 取证类。**先看规模与协议分布，别急着 strings。**

```bash
ctf_tool pcap <file>                 # 协议/会话概览
capinfos <file> 2>/dev/null | head
```

## 流量
1. 协议分布 → 有哪些会话；HTTP 先看 URI 列表与响应体，DNS 看异常长域名（隧道）。
2. 导出对象（HTTP/TLS/SMB），看上传下载。
3. 时间线：按时间排序找"谁先异常"，别只看流量大小。
4. TLS：有 key log / 私钥才解得开；否则看 SNI 与证书。
5. USB/蓝牙：按端点分方向重组（键盘 = 8 字节报告）。

## 内存镜像
```bash
vol -f mem.raw windows.pslist          # 或 linux.pslist
vol -f mem.raw windows.cmdline
vol -f mem.raw windows.netscan
vol -f mem.raw windows.filescan | grep -i flag
```
先进程 → 命令行 → 网络 → 文件 → dump 可疑进程内存再 grep。

## 磁盘镜像
`mmls` 找分区 → `fls` 列文件 → 已删除用 `icat`/`tsk_recover`；注意时间戳（MACB）与 slack 空间。

## 陷阱
- 只 strings 整个镜像（慢且噪声大）。
- 忽略时区（时间类题常考）。
- 大文件先切片段再分析，别一次读进内存。

## 收尾证据
关键会话/进程/文件的原始片段 + 导出文件路径 + flag 逐字。
