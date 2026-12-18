# 使用与配置（CTF）

本文是比赛流程的操作手册：从装好到交旗、写题解，以及每一层会拦住你的东西。
命令都写成可直接照抄的形状；参数名以工具 schema 为准。

## 1. 开局

### 1.1 预设

预设选择器里只有两个与本插件相关的条目：

| 预设 | id | 用途 |
|---|---|---|
| Alkaid CTF 模式 | `alkaid-ctf` | 你用的那个：赛事板、派单、交旗、题解 |
| Alkaid CTF 工兵（内部） | `alkaid-ctf-worker` | 由指挥官派单拉起，普通会话不直接选 |

新任务 → 选「Alkaid CTF 模式」→ 把赛事信息给它。指挥官会自己开局，不需要你手写 JSON。

### 1.2 `ctf_init`：一个赛事一个交战目录

```jsonc
ctf_init({
  competition: "某杯 2026 高职高专组",     // 必填，赛事名（也是交战 origin）
  goal: "solve the challenges",           // 可选，默认就是这句
  directory: "event-x",                   // 可选：<工作目录>/event-x；缺省用工作目录本身
  deadline: "2026-12-20T12:00:00Z",       // 可选：赛事结束时刻
  platform: ["ctf.example.com"],          // 平台主机（记分板 / 提交 API / 实例管理器）
  sessions: [                             // 可选：平台按场次运行时必填
    { "start": "2026-12-20T04:00:00Z", "end": "2026-12-20T07:45:00Z" },
    { "start": "2026-12-20T08:00:00Z", "end": "2026-12-20T11:45:00Z" }
  ],
  session_end_mode: "delete",             // delete = 边界处销毁实例；keep；unknown（默认）
  grace_seconds: 900                      // 边界后的宽限
})
```

要点：

- **`platform` 是结构闸的开关**。登记的平台主机在执行层被划为不可攻击：扫描、利用、凭据类动作，
  平台管理路径的读取，以及不是"交旗 / 自己实例管理"的写入，一律拒绝，且任何 mandate 都解不开。
  不传 `platform`（或传空数组）时返回 `platform_guard_off`——那时没有闸。
- **`directory` 把不同赛事分开**。同一目录再次 `ctf_init` 传同一个赛事名 = 接回已有交战（不报错）；
  目录里已有**别的**赛事名则会拒绝，让你换 `directory` 或改用原赛事名。
- `ctf_init` 顺便铸造一份覆盖全部目标与动作的 mandate（`targets:["*"]`、`actions` 含
  scan/read/fetch/probe/write/credential/exploit/submit/run/local、`backends:["local"]`）。
  派单要带它的 id，返回值里的 `mandate` 就是。

### 1.3 `ctf_clock`：先问时间，再许承诺

```
ctf_clock({})
```

返回：现在是否在场次内、本场何时结束、能不能开实例、能不能提交、`session_end_mode` 与
`ms_to_destroy`。`session_end_mode:"delete"` 时，场次边界会**销毁实例**：攒着不交的 flag 会跟着一起消失。
最后 10 分钟只提交、不开新实例——工具会在返回值里直接给这句 `discipline`。

没有登记场次时，`sessions_known:false`、一切「可以」，那是"未知"，不是"安全"。

## 2. 登记题目

题目是实体（`chNNN`），标题就是身份。平台题单一次录完：

```jsonc
ctf_challenge({ challenges: [
  { title: "ez_upload", category: "web", points: 500, solves: 0,
    flag_format: "flag{...}", attachments: ["attachments/ez_upload.zip"],
    target: "http://10.0.0.5:8080", attempt_limit: 3 },
  { title: "babypwn", category: "pwn", points: 1000, solves: 2 }
] })
```

单题登记 / 更新同一个接口：

```jsonc
ctf_challenge({ title: "ez_upload", status: "solving", intent_id: "i003" })
```

- **`title` 按平台原样**：它是你之后找回来的唯一键；重复调用同名 title 是更新，不是建副本。
- 单次批量上限 200 条；空标题的条目会被跳过并在 `skipped` 里说明。
- `category` 取值：`web pwn reverse crypto misc forensics osint malware ai-ml unknown`。
- `solves` 填"已知解出数"，0 也是信息；不知道就省略（存 `null`）。
- **`attempt_limit` 题面写了就登记**。也可以交 `attempts_remaining`（从平台上次响应里读到）。
  两者都没记时返回 `quota_unknown_note`：在记下来之前，每次提交都按"可能是最后一次"对待——工具不会拦你，也拦不住。
- 状态机：`open → solving → blocked / solved / dropped`；`dropped_reason` 写 `bad`（部署/题面问题）
  或 `timeout`。
- 登记完如果发现"标了 solved 却没有 accepted 的 flag 记录"，返回值里会给 `record_gaps`；
  那不是提示，是账没记全。

## 3. 每一轮：板子 → 排期 → 意图 → 派单

### 3.1 `alkaid_board`

```
alkaid_board({ since: "2026-12-20T04:10:00Z", facts: "slim" })
```

它给的是：赛事板（`challenges`：状态分布、已得分、还挂着的题、`budget.tight` / `budget.unknown`）、
前沿（`frontier.ready/available/running/blocked/done`）、派单、事实（slim 只给标题与 `has_doc`）、
最近报告、`writeups`（`solved / written / missing`）、`counts.active`（活着的子会话）与
`counts.by_status`（派单状态）、`stale_claims`、`stale_sessions`、`loops`、`constraints`、
`deadline/time_left_ms/overdue`、`coverage`。

- `since` 是廉价重读：把"上一轮之后的新事实"取回来，而不是把整张图再灌一遍。
- `facts:"full"` 带摘要；正文永远只走 `alkaid_doc`。
- **`counts.active` 才是"谁还活着"**：它数活着的子会话，与宿主上限竞争；`by_status` 是派单状态，
  不是会话。混用会让你以为十一个工兵在跑，实际早就没了。

### 3.2 `ctf_seat`

```
ctf_seat({})
```

纯本地算术，不碰平台：`score = 分值 × 一血权重 ÷ 预计耗时`（一血权重按解出数：0 解 1.5、≤2 解 1.2、
≤10 解 1.0、其余 0.6；耗时按方向给基数，靶机 +5 分钟、附件超过 3 个 +5 分钟）。

- `fast`：预计 ≤10 分钟，现在就能开；
- `blood`：>10 分钟且 0 解 / 未知解出数，值得给时间盒；
- `later`：>10 分钟且已有人解出（`later` 不是"放弃"，是"排在后面"）；
- `skipped`：已解、已弃、队友名下，带原因。

开局 20 分钟内不要看解出人数（全是 0）；**每 20 分钟重跑一次**，权重随榜单变化。

### 3.3 `alkaid_reason`：事实变意图

```jsonc
alkaid_reason({ intents: [
  { description: "ez_upload：确认上传点是否校验后缀，走 .phtml 变体",
    from: ["f004"], challenge_id: "ch001",
    doc: "试 .phtml / .php5 / 双扩展；判据：返回 200 且能 GET 到 shell；失败则记录路径过滤" }
] })
```

- `from` 必须引用已存在的事实——"为什么做这一步"因此始终可回答。
- 意图带 `challenge_id`：同一道题换个说法重试，仍然记在同一题上，`loops` 才能看出"反复撞同一面墙"。
- 长内容放 `doc`（命令、期望证据、失败判据），不占每轮上下文；单条建议 ≤1500 字符。
- 一条意图只做一件事。**一题一意图一工兵**：同一意图同时只能有一个活派单，派第二个会被拒绝。

### 3.4 `alkaid_spawn`：派单

```jsonc
alkaid_spawn({
  intent_id: "i003",
  mandate_id: "md001",             // ctf_init 返回的那个
  template: "grunt",               // grunt | assault | verify | intake | submit | custom
  brief: "题面…附件路径…靶机…已排除的路线…只写自己的证据目录",
  timebox_ms: 2700000              // 45 分钟
})
```

模板决定 brief 的结构（工兵预设不变）：

| 模板 | 用途 |
|---|---|
| `intake` | 平台接入：读题单、读平台限制，只读；登录墙就报 `waiting` 并停 |
| `grunt` | 一条已知技术，一进一出 + 失败判据 |
| `assault` | 多步链：先写假设与否证条件，允许中途 waiting/blocked |
| `verify` | 独立复核：只读、从零复现、结论三档 confirmed/inconclusive/falsified |
| `submit` | 只交一个 flag，逐字回报平台响应与剩余次数 |
| `custom` | 自己写结构 |

派单的硬约束（派单层，不是提示词）：

- 超过活会话上限（默认 8，`ALKAID_MAX_LIVE_WORKERS` 可覆盖）直接拒绝，并点名谁还活着；
- 同一意图已有活派单 → 拒绝；
- `verify` 意图不许 `resume_of` 被复核的那次尝试，brief 里也不许出现该题 flag（会直接报错）；
- `submit` 模板对同一道题同时只允许一个在飞。

### 3.5 收尾与止损

```
alkaid_wrapup({ assignment_id: "a004" })   // 时间盒到点：先暂停，再要求写回已看到的东西
alkaid_kill({ assignment_id: "a004", wrap_up: false })  // 立即停：先暂停再关会话；此后迟到报告标 late，只收事实
alkaid_spawn({ intent_id: "i003", mandate_id: "md001", brief: "…", resume_of: "a004" })  // 接手被中断的尝试（仅 interrupted 可接）
```

时间盒到点优先 `wrapup`：暂停后工兵仍能把观察写回；`kill` 是止损，不是收尾。

## 4. 容器槽位

平台通常只允许每队几个并发实例，所以"开环境"是独占资源。

```jsonc
ctf_slot({ action: "status" })
ctf_slot({ action: "acquire", challenge_id: "ch001" })   // 开之前拿
ctf_slot({ action: "release", challenge_id: "ch001" })   // 解开或放弃才放
ctf_slot({ action: "observe", challenge_id: "ch004", owner: "teammate:alice", source: "平台实例页" })
ctf_slot({ action: "refresh", observed: [                              // 整份快照替换：读平台此刻实例页
  { challenge_id: "ch004", owner: "teammate:alice" },
  { challenge_id: "ch007", owner: "unknown" }
] })                                                                   // 传 [] 即清空快照
ctf_slot({ action: "set-cap", cap: 3 })
```

- 账本 `<交战>/.alkaid/ctf-slots.json`，默认 `cap: 3`。
- `observe` 记**不是我们开的**一条实例；`forget` 清掉一条观测。`refresh` 用平台实例页的**当前完整清单**整份替换外部观测（原子写，传 `observed: []` 清空）。
- 队友占用是**动态的**：观测只是快照，默认 **15 分钟**后过期（`observed_stale` / `stale_observed` 列出过期项），过期的不再计入 cap。开波次前、或 `acquire` 返回 `full` 时，派一个工兵读平台实例页，再 `refresh`——不要信旧快照，也不要盲目重试开实例。
- **只能释放自己开的**：别人的槽位会拒绝，因为失败是静默的——别人的环境死了没人知道为什么。
- 队友在 `ctf_team` 里认领的题，`ctf_slot acquire` 直接拒绝。
- 多会话共用一本账：行配置 `ctf.slotsFile`，或环境变量 `ALKAID_CTF_SLOTS_FILE`。
- 附件题不占槽位，可以并行；靶机题按槽位串行。

队友花名册：

```jsonc
ctf_team({ action: "claim", challenge_id: "ch003", who: "alice" })  // 同时把 owner 打到题上
ctf_team({ action: "release", challenge_id: "ch003" })
ctf_team({ action: "list" })
```

`ctf_team claim` 后：`ctf_slot` 拒绝开它的容器，`ctf_seat` 排序时跳过。文件默认 `<交战>/teammates.json`，
可用 `ctf.teamFile` / `ALKAID_CTF_TEAM_FILE` 指定。

## 5. 浏览器租约

Playwright 是整场共享的一个 MCP 实例，两个工兵同时驱动会互相点掉对方的按钮。

```jsonc
ctf_browser({ action: "acquire", purpose: "读题单" })   // 拿不到就报 waiting，别抢
ctf_browser({ action: "renew" })                        // 干活期间续
ctf_browser({ action: "release" })                      // 做完释放
ctf_browser({ action: "status" })
```

- 租约 `<交战>/.alkaid/ctf-browser-lease.json`，**10 分钟不续自动过期**：死掉的工兵不会锁死队伍。
- 只有持有者能 `renew` / `release`；`acquire` 失败会返回持有者与目的，让指挥官排顺序。

**登录流程（唯一走法）**：工兵读到登录墙 → 报 `waiting`（"logged out at &lt;url&gt;"）→ 指挥官用
`ask_user_question` 请你在**那个浏览器窗口**里登录 → `alkaid_msg` 让工兵继续。
向平台 POST 凭据会被执行层拒绝（平台越界），所以"把 token 塞进 curl"不是替代方案。

## 6. 交旗

### 6.1 演练 → 上平台 → 入账

```jsonc
// 1) 演练：跑完闸门，记为"未发送"，不花题面额度、不上平台
ctf_flag({ challenge_id: "ch001", flag: "flag{...}", dry_run: true })

// 2) 平台判对后回填：成为不可变事实，题目标 solved
ctf_flag({ challenge_id: "ch001", flag: "flag{...}", verdict: "accepted",
           platform_response: "{\"correct\":true,\"attempts_remaining\":2}" })

// 3) 被判错就记 rejected，别改写历史
ctf_flag({ challenge_id: "ch001", flag: "flag{...}", verdict: "rejected" })
```

`ctf_flag` 记录前做的检查：

| 检查 | 说明 |
|---|---|
| 形状 | 空、首尾空白、短于 4、长于 512、含换行、占位符（`flag{...}`/`xxxx`/`TODO`）、公告前缀 |
| 逐字命中 | 这串字符必须出现在我们自己产出的事实 / 证据里；只出现在对话里不算 |
| 额度 | `attempt_limit`、`attempts_remaining`、`quota_unlimited`；剩 1 次时要求 `reproduced:true` |
| 档位 | 第 40 / 120 / 400 次是强制停顿（**不记账**，停在闸上） |
| 限速闸 | 两次发送最小间隔、单题一小时上限、平台措辞触发熔断 |

- **演练只认 `dry_run:true`**：省略 `verdict` 且不演练，按"已经发出、判定未知"记账——会扣额度、
  计入限速与档位。不要把"没写 verdict"当演练。

### 6.2 额度纪律

- **题面没写额度 = 默认允许提交**，但第一次从题面 / 挑战 JSON / 平台响应得知额度有限时，返回值带
  `escalate` 块：用 `ask_user_question` 问操作员怎么花剩下的次数（继续 / 排队 / 放弃）。
- `attempts_remaining` 是"这次之后还剩多少"，总额度由它 + 已发送次数反推并落账。
- `dry_run:true` 记为未发送，**不计入题面额度**；但它仍然是台账里的一条尝试，会算进 40/120/400 档位。
- 只剩最后一次时，`reproduced:true` 是硬要求：两条独立路径得到同一串，或复核过程重新生成它；
  "对题面的另一种解释"不算复现。
- 判分器对任何值都给同样结果（无法判定）→ 记事实、停手、问人。

### 6.3 限速闸与熔断

执行层有一份独立的闸，落在 `<交战>/.alkaid/ctf-submit-gate.json`，默认值：

| 规则 | 默认 |
|---|---|
| 两次发送最小间隔 | 1.5 秒 |
| 单题一小时内发送上限 | 40 次 |
| `platform_response` 含 429 / 5xx / 限流 / 提交受限 | **整场熔断 5 分钟**，并返回 `escalate` |

它对**任何** `POST/PUT` 到平台 `submit|solve|flag` 路径的命令生效——不论是 `ctf_flag` 还是工兵的 `curl`，
且判定顺序在 mandate 校验之前。这三个默认值目前写死在源码里（`ctf-submit-gate.ts`），
没有配置项。

### 6.4 判定与读模型

- 平台判定可能是异步的：返回里没有 `solved:true` 不等于错，隔约 1 秒再查一次。
- 判定说 accepted、但平台列表还显示未解：`platform_reads:"unsolved"` 会带 `read_model_lag`，
  等约 30 秒重读，**不要重交**。
- 一队只有一份提交预算：`submitted_by` 记谁交的，队友交中的题不要再交。

## 7. 题解

```jsonc
ctf_writeup({ challenge_id: "ch001" })   // 解出来就写，趁上下文还在
ctf_writeup({ all: true })               // 赛后补齐：所有非 open 的题（solved / solving / blocked / dropped）
```

- 产物 `<交战>/wp/chNNN.md`，**从图生成，不花 token**，所以不会记错。
- 结构：元信息 → 一句话（flag）→ 复现前置 → 复现步骤 → 死路与修正 → 提交台账 → 时间线 →
  意图 → 复现检查 → 尚未写清的部分。
- 步骤只认一种形式：事实的 `doc` 里一行以 `$ ` 开头的命令，其下是它的逐字输出。
  没有命令的事实不会进步骤，而是落进 `gaps`——**gaps 是"图里没记到"的清单**，不是文笔问题。
- 板子 `writeups.missing` 列出"已解但还没 wp"的题；它是查询，不是记忆。

## 8. 知识

```jsonc
ctf_kb({ query: "堆溢出 tcache 重复释放", scope: "principles" })
ctf_kb({ query: "SSTI", scope: "own" })
ctf_kb({ query: "", scope: "principles", read: "principle-0123" })
ctf_kb({ query: "", scope: "principles", related: "principle-0123", relation: "variant" })
ctf_kb({ query: "padding oracle", scope: "all", family: "crypto.oracle" })
```

| `scope` | 检索对象 |
|---|---|
| `own` | 自有教条：7 篇常驻 + 9 篇方向打法（`ctf/doctrine-ctf`） |
| `kb` | 本地题解集 `$DSH_HOME/alkaid-ctf-kb`（可选、只读；未安装时返回 `null` 并说明） |
| `principles` | Des-CTF-Knowledge：2511 节点 / 76 族 / 13165 条关系 |
| `all` | 教条 + 题解集，并附原理命中 |

- 返回的是**命中行**（文件、行号、片段），不是整篇。别整读题解。
- 原理库用中文机制词与族名做索引：搜"机制 / 条件 / 观测到的信号"，不要搜赛事名或题名。
  英文关键词（如 `tcache`）可能没有索引项——`no_hits_hint` 会提示你换查询形状。
- `read` 读完整五段式节点（范围 / 条件 / 原理 / 证据与推导 / 适用性），`related` 沿
  prerequisite / causal / variant / specializes 扩展。
- 命令行形式：`ctf_tool({ tool: "principle", args: ["search", "<query>"] })`。

字典：

```jsonc
ctf_dict({})                      // 列出全部（名称 / 绝对路径 / 字节数）
ctf_dict({ name: "passwords/top-weak.txt" })
```

随包 17 个文件（约 42.8 万行），分 `passwords / payloads / web / service / brute`。
**别现场造字典**，先看这里有没有。

## 9. `ctf_tool` 白名单

| 工具 | 用途 |
|---|---|
| `decode` | 多层解码，命中 flag 直接给链路 |
| `triage` | 附件指纹 / 类型 / 熵 / 建议路线 |
| `scan` | 全端口 TCP connect 扫描，带对照端口（判断"服务不在"还是"白名单"） |
| `flagcheck` | flag 形状与逐字校验 |
| `exp` | 批量假设实验，返回表格 |
| `lab` | 常驻会话（gdb / nc / REPL）：start / send / tail / stop |
| `case` | 单题 casefile：show / resume / add |
| `ratel` | 批量请求限速 / 熔断 |
| `archive` | 单题证据打 zip |
| `ida` | IDA 批处理反编译（需先配 IDA 路径） |
| `pcap` | pcap/pcapng 摘要、流与 flag 扫描 |
| `rsa` | 常见 RSA 弱点攻击 |
| `http` | 精确字节与编码控制的 HTTP 客户端 |
| `principle` | Des-CTF-Knowledge 命令行：search / read / related |

输出 UTF-8、尾部截断、带 `exit_code`。非零退出且 stderr 为空本身就是一条发现，不是"工具坏了"。
输出被截断时返回 `truncated_note`：**截断流里的"没找到"只覆盖可见窗口**。

## 10. 复核

```jsonc
alkaid_verify({ intent_id: "i003", description: "独立复现 ch001 的上传链，报告你拿到的原串" })
```

生成一条 `kind:"verification"` 的意图，派单时强制两条：**不许 resume 被复核的那次尝试**；
**brief 里不许出现该题 flag**。复核 brief 应写"你自己走一条独立路径拿到 flag，报告你拿到的原串"，
而不是"确认 flag 是 X"——后者只会得到同意。

## 11. 环境

| 项 | 事实 |
|---|---|
| 命令执行 | Windows 走 `cmd.exe`；本机装了什么就能跑什么，每条命令留执行记录 |
| ELF / pwn / kernel | 在 WSL 里做；Windows 侧只打远程与 PE |
| nmap | Windows 侧没有；一律 `wsl -d Alkaid-Ubuntu -u root -- nmap …`（`-d` 不能省） |
| Python 库 | pwntools / z3 / pycryptodome 优先用 WSL 的 python |
| 编码 | 文件一律 UTF-8，用 node/python 写；shell 重定向可能写成 UTF-16，把真 flag 变成假阴性 |
| 长命令 | >30 秒用 `alkaid_exec_start` + `alkaid_exec_output` 轮询；`alkaid_run` 只适合一条立刻要结果的短命令（阻塞、只留尾部） |
| 执行后端 | 只有本机 `local`（Windows 为 cmd.exe）；WSL 经命令行调用 |

时间盒参考：坏题（部署故障、要运维 key、附件与题面矛盾）10 分钟砍并记原因；难题 45 分钟，
到点 `alkaid_wrapup`。

## 12. 恢复与多会话

- 状态全在 `<工作目录>/<交战>/.alkaid/`，重启后 `alkaid_board` 续跑；被中断的派单可经
  `alkaid_spawn ... resume_of` 接手（只有 `interrupted` 可接，继任者会收到前任 brief 与最后一份报告）。
- **一个交战同一时刻只有一个指挥官**：会话占位检查挂在 `alkaid_init` 与 `ctf_init` 两处；
  旧会话已消失时新的 `ctf_init` / `alkaid_init` 会自动接管，也可以显式传 `takeover: true` 接手。
- 同一工作目录可以放多个交战（不同 `directory`），互不影响。
- `counts.active` 与 `by_status` 是两个问题；`stale_claims` / `stale_sessions`（静默 >15 分钟）
  是"该杀谁"的清单。

## 13. 配置

行配置（`presets/*.patch.yml` 里 `alkaid-commander` / `alkaid-worker` 行的 `config`）：

| 键 | 作用 |
|---|---|
| `ctf.slotsFile` | 多会话共用的槽位账本（绝对路径） |
| `ctf.teamFile` | 队友花名册文件 |
| `ctf.operator` | 本安装的身份，用来区分"我 / 队友" |
| `index.root` | 跨交战先例索引的根目录（默认关闭；也可用 `ALKAID_INDEX_PATH`） |

语料位置走下面的环境变量。

环境变量（行配置优先）：

```powershell
$env:ALKAID_CTF_SLOTS_FILE = 'D:\ctf\cup\slots.json'
$env:ALKAID_CTF_TEAM_FILE  = 'D:\ctf\cup\team.json'
$env:ALKAID_CTF_OPERATOR   = 'alice'
$env:ALKAID_MAX_LIVE_WORKERS = '8'
$env:ALKAID_CTF_DOCTRINE   = 'D:\ctf\doctrine'      # 自有教条根
$env:ALKAID_CTF_KNOWLEDGE  = 'D:\ctf\knowledge'     # Des-CTF-Knowledge 根
$env:ALKAID_CTF_KB         = 'D:\ctf\writeups'      # 本地题解集
$env:ALKAID_CTF_DICTS      = 'D:\ctf\dicts'         # 字典根
```

`ALKAID_INDEX_PATH` 打开跨交战先例索引（默认关闭）。

## 14. 卸载

插件面板卸载，或：

```powershell
dsh plugin --profile desktop remove dsh-alkaid
```

`.alkaid/` 与 `wp/` 不会被删除；要清掉一次比赛，手动删工作目录下对应交战目录即可。
