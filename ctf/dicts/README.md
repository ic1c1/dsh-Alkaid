# 本地字典库（dsh-ctf-mode/dicts）

从 `D:\dictionary` 精选/去重/归一化后复制过来，给 CTF 爆破、目录扫描、口令猜测直接用。
共 17 个文件、42.8 万行、约 8.5 MB。原始大列表没有全量搬（见文末）。

## 目录

| 文件 | 行数 | 用途 |
|---|---:|---|
| passwords/top-weak.txt | 18026 | 常见弱口令（合并多份） |
| passwords/users.txt | 9849 | 常见用户名 |
| passwords/names-cn.txt | 10000 | 中文姓名全拼 |
| web/paths-top.txt | 20000 | 目录/文件路径，常用优先 |
| web/paths-full.txt | 120000 | 路径扩展池（封顶 12 万） |
| web/php-paths.txt | 40000 | PHP 参数路径 |
| web/sensitive-files.txt | 21154 | 敏感文件/信息泄露路径 |
| web/params.txt | 15408 | 参数名 |
| web/backup-files.txt | 2878 | 备份文件 |
| payloads/sqli.txt | 583 | SQL 注入/登录绕过/过滤绕过 |
| payloads/ssti.txt | 293 | SSTI fuzz |
| payloads/rce.txt | 228 | 命令执行拼接 |
| payloads/headers.txt | 225 | 请求头/Log4j2/IP 绕过/UA |
| service/shiro-keys.txt | 100000 | Shiro 默认 key |
| service/middleware.txt | 4053 | 中间件路径（tomcat/weblogic/spring 等） |
| brute/short-3.txt | 15625 | 3 字符路径 |
| brute/short-4.txt | 50000 | 4 字符路径（封顶 5 万） |

## 用法

```bat
node bin\dict.mjs list
node bin\dict.mjs path passwords/top-weak      :: 给 hydra/hashcat/dirsearch -w 用
node bin\dict.mjs head passwords/top-weak 20
node bin\dict.mjs grep shiro --limit 10
```

## 说明

- 编码统一 UTF-8/LF，已按文件去重；payload 保留原始空格，路径/口令做了 trim。
- 未全量搬运的原始文件（仍在 `D:\dictionary`）：
  `路径.txt`（52 万行）、`php后缀参数路径_top30万.txt`（32 万行）、
  `密码字典4952222条.rar`（约 495 万条，未解压）、`H3-5w敏感文件.txt`（6 万行，取前 2 万）。
- 需要更大列表时用 `dict path web/paths-full` 或直接去源目录取。
- 重新生成：`dicts/manifest.json` 记录了每个文件的来源与 sha256，构建脚本可按 manifest 复现。
