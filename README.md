# dsh-Alkaid · 摇光

DeepSeek Harness（DSH Desktop）的 **CTF 竞赛解题插件**：以一个持久的事实—意图图为一套内核，
面向比赛的记分板、容器槽位、交旗纪律和赛后题解。

> 使用范围：比赛提供给你的题目，以及你自己的靶场。比赛平台本身——记分板、提交 API、实例管理器、
> 其他队伍——按设计不可触碰，这条不是建议，是执行层的结构拒绝。

## 它是什么

Alkaid 不是"会跑命令的助手"，而是一个**编排层**：它把一次比赛拆成可回溯的事实与意图，
把执行交给可替换的工兵，把"还剩什么"变成一次查询，把上下文留给判断。

它解决的问题很具体：一场比赛持续几小时、题目几十道时，模型的三样东西会先耗尽——
**记忆、注意力、对自己的约束力**。Alkaid 把这三件事从模型肩上卸下来：

| 模型不再负责 | 改由 | 具体机制 |
|---|---|---|
| 记住做过什么 | 落盘的事实—意图图 | 每次观测成为不可变事实，每次计划成为引用事实的意图 |
| 记住还剩什么 | 赛事板（challenge 实体） | 题干、方向、分值、解出数、状态、额度都是可统计的字段 |
| 判断什么时候该停 | 交旗闸与时间盒 | 尝试档位强制停顿、限速闸、watchdog 超时 pause |

于是模型剩下的工作只有一件：**看局面、下判断、换路子**。

## 怎么工作

### 一、事实与意图

一次比赛的全部状态在交战目录下的 `.alkaid/`：事实（不可变的观测）、意图（由事实派生的下一步）、
工兵（执行意图的临时身体）、派单、报告、证据、题目、提交、约束。

- 事实只增不改：两个探针看到同一行输出，是两条事实。意图必须引用已存在的事实，且带
  `challenge_id`——所以"为什么做这一步"可回答，同一道题换个说法重试也仍记在同一题上。
- 长内容分三层：`title` / `summary` 进板子，`doc`（原始输出、完整 payload、确切命令）只在被点名时读取。
  **注意力是最贵的资源，不拿它装档案。**

### 二、指挥官与工兵

两个角色在组合层面互斥，不靠提示词约束：

| 角色 | 有 | 没有 |
|---|---|---|
| 指挥官 | 图、赛事板、派单、复核、交旗判定、题解生成 | 任何执行工具：无 shell、无浏览器驱动、无 `mcp__*`、`cua_*` 被明确拒绝 |
| 工兵 | 执行、报告、证据、执行审计 | 任何控制工具：不能造意图、不能派单、不能再派子代理 |

- 指挥官的执行面是空的：`bash / pwsh / read / write / glob / grep / web_fetch / subagent / mcp__* /
  cua_*` 全在 `isExecutionTool` 拒绝集合里，运行时 guard 还会再拦一次。
- 工兵不挂裸 shell（命令只经 `alkaid_run` 与 `alkaid_exec_*`，每条都被分类、比对 mandate、留记录），
  也不挂 `ask_user` 与派生子代理的工具——"再派一个兵"在结构上不存在。

### 三、赛事板

题目是**实体**，不是事实：事实不可变，而题目有状态机（`open → solving → solved / blocked / dropped`）
和分值，需要就地更新与统计。

```
ctf_challenge 登记：标题（平台原样，即身份）、方向、分值、解出数、公告 flag 格式、附件、靶机、尝试额度
alkaid_board  每轮读：状态分布 / 已得分 / 还挂着的题 / 剩余额度 / 题解缺口 / 活着的子会话数
ctf_seat      排下一刀：score = 分值 × 一血权重 ÷ 预计耗时，出 A 线（脚速）与 B 线（0 解且不便宜）
```

- `ctf_challenge` 支持 `challenges: [...]` 批量登记，一次录完平台题单；"还剩什么"永远是查询。
- `ctf_seat` 是纯本地算术，不碰平台；已解、已弃、队友名下的题进 `skipped` 并给原因。

### 四、交旗闸

`ctf_flag` 是唯一把"一串字符"变成"一条成绩"的入口。它先做检查，再记账：

| 检查 | 内容 |
|---|---|
| 形状 | 长度、字符集、公告前缀、占位符气味（`flag{...}` / `xxxx` / `TODO`） |
| 逐字命中 | 这串字符必须出现在**我们自己产出**的事实、证据或 `doc` 里 |
| 额度 | 题面登记的 `attempt_limit`、平台回报的 `attempts_remaining`，以及"只剩最后一次"时的 `reproduced` 要求 |
| 限速闸 | 两次发送最小间隔、单题一小时内上限、平台返回 429/5xx/限流措辞时整场熔断 |
| 档位 | 第 40 / 120 / 400 次尝试是**强制停顿**，不是封题 |

- `dry_run:true` 是演练（只跑闸门，记"未发送"，不花额度）；平台说 accepted 后回填 `verdict:"accepted"`，
  它成为引用原 flag 的不可变事实，题目自动标为已解。省略 `verdict` 且不演练 = 已发出、判定未知，会照常耗额度。
- 限速闸在执行层也有一份：任何 `POST/PUT` 到平台 `submit|solve|flag` 路径的命令都会过闸，`ctf_flag` 与工兵的 `curl` 同等对待。

### 五、槽位与浏览器

- **容器槽位是稀缺资源**：`ctf_slot acquire` 之后才开环境，解开或放弃才 `release`；满槽拒绝并列出谁在占；
  `observe` 登记别人开的一条实例，`refresh` 用平台实例页的完整清单整份替换（快照默认 15 分钟过期）；
  `ctf_team claim` 的题直接拒绝开容器。队友的占用是动态的：开波次前或 `acquire` 显示满槽时，先读平台实例页刷新快照。
- **浏览器是排他的**：`ctf_browser acquire → renew → release`；Playwright 整场只有一个实例，
  租约 10 分钟不续自动过期，死掉的工兵不会把队伍锁在门外。

### 六、知识层

`ctf_kb` 一次检索两层，返回命中行或机制节点，而不是整篇：

| 层 | 内容 | 检索方式 |
|---|---|---|
| 自有教条 | `ctf/doctrine-ctf`：7 篇常驻（纪律 / 六步循环 / 手法库 / 死路库 / 题型索引 / 工具与路径 / 平台事实）+ 9 篇分方向打法 | `scope:"own"` |
| 原理库 | Des-CTF-Knowledge：2511 个机制节点、76 族、13165 条类型化关系，节点回答"条件 / 原理 / 证据 / 适用与不适用" | `scope:"principles"`、`read`、`related` |
| 本地题解集 | `$DSH_HOME/alkaid-ctf-kb`（可选、只读、不随包分发） | `scope:"kb"` |

- `scope:"all"` 同时返回教条与原理命中，`family` 可限定 `binary.heap`、`web.sqli`、`crypto.lattice` 这类族名。
- `read:"principle-NNNN"` 读完整节点，`related` 沿 prerequisite / causal / variant / specializes 扩展；
  命令行等价形式是 `ctf_tool({ tool:"principle", args:["search|<query>"] })`。

配套还有 `ctf_dict`（随包字典，17 个文件 / 约 42.8 万行：口令、用户名、路径、参数、payload、
中间件与密钥、短口令爆破）与 `ctf_tool`（14 个白名单工具，见下）。

### 七、平台禁区

比赛给你的是题目，不是记分板。登记了 `platform` 后，执行层在**mandate 校验之前**先过 `platformGuard`：
对平台主机的 `scan` / `exploit` / `credential` 类动作、平台管理路径（`/admin`、`/internal`、`/debug`、
`/actuator`、`/metrics`、`.git`、`.env`、其他队伍数据）的读取、以及非"交旗 / 自己实例管理"的写，一律拒绝；
合法动作只有读题单、交旗、开关自己的实例、正常登录，**任何 mandate 都解不开它**。

`ctf_init` 不传 `platform` 时，返回里会带 `platform_guard_off`——那时没有任何结构闸，这一点工具自己会说。

## 工具面

指挥官 17 个工具：`alkaid_init` `alkaid_board` `alkaid_reason` `alkaid_spawn` `alkaid_peek`
`alkaid_msg` `alkaid_kill` `alkaid_wrapup` `alkaid_note` `alkaid_constraint` `alkaid_verify`
`alkaid_effect_resolve` `alkaid_capabilities` `alkaid_fact` `alkaid_doc` `alkaid_readfile` `alkaid_handover`。
另有 3 个共享（`alkaid_recall` `alkaid_doctrine` `alkaid_asset`）。

CTF 工具 12 个：`ctf_init` `ctf_challenge` `ctf_flag` `ctf_clock` `ctf_writeup` `ctf_browser` `ctf_kb`
`ctf_seat` `ctf_slot` `ctf_team` `ctf_tool` `ctf_dict`。

工兵 13 个 = 6 个回报与执行（`alkaid_worker_report` `alkaid_evidence_add` `alkaid_exec_start`
`alkaid_exec_output` `alkaid_exec_stop` `alkaid_run`）+ 3 个共享 + 4 个 CTF（`ctf_kb` `ctf_dict` `ctf_tool` `ctf_browser`）。

`ctf_tool` 白名单 14 个：decode / triage / scan / flagcheck / exp / lab / case / ratel / archive /
ida / pcap / rsa / http / principle——白名单是清单，不是解释器。

## 装与用

```powershell
git clone https://github.com/ic1c1/dsh-Alkaid.git
cd dsh-Alkaid && npm install && npm run build
dsh plugin --profile desktop add "D:\path\to\dsh-Alkaid"
```

重启后预设选择器出现「Alkaid CTF 模式」；工兵预设 `alkaid-ctf-worker` 是内部预设，普通会话不直接选。

一次比赛的开头大致是这样：

```jsonc
ctf_init({ competition: "某杯 2026", platform: ["ctf.example.com"], directory: "event-x" })
ctf_challenge({ challenges: [ { title: "ez_upload", category: "web", points: 500, solves: 0,
                                flag_format: "flag{...}" }, /* ... */ ] })   // 批量登记
alkaid_reason({ intents: [ { description: "…", from: ["f001"], challenge_id: "ch001" } ] })
alkaid_spawn({ intent_id: "i001", mandate_id: "md001", template: "grunt", brief: "…" })
ctf_flag({ challenge_id: "ch001", flag: "flag{…}", dry_run: true })    // 演练
ctf_flag({ challenge_id: "ch001", flag: "flag{…}", verdict: "accepted" })
ctf_writeup({ challenge_id: "ch001" })            // 落盘 <交战>/wp/ch001.md
```

## 边界（诚实清单）

- **不替代判断**：目标选择、利用构造、结论仍由模型给出、由你拍板；也不会请你把 Cookie 或 Token 贴进对话。
- **不碰平台**：登记 `platform` 才有结构闸；没登记时工具会明说 `platform_guard_off`。
- **不做跨交战记忆**：默认只读本次交战的图与人维护的教条，历史交战索引需显式开启。
- **题解只写图里有的**：`ctf_writeup` 从图生成，缺命令与输出就落进 `gaps`，不会替你编。
- **一个浏览器、一个租约**；**工兵不能再派工兵**；**额度没记下来就拦不住**。

完整条目与环境要求见 [docs/known-limits.md](docs/known-limits.md)。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 模块分层、加载结构、执行链路、知识层、投影与面板 |
| [docs/data-model.md](docs/data-model.md) | `.alkaid/` 结构、实体字段、三层文档、状态文件、不变量 |
| [docs/usage.md](docs/usage.md) | 开局、登记、心跳、槽位、浏览器、交旗、题解、知识、环境 |
| [docs/known-limits.md](docs/known-limits.md) | 已知边界、常见问题、环境要求 |

测试：`npm run verify`（类型 + 构建 + 合并 patch + 全部单元/集成测试）。当前版本 **0.27.3**。

## License 与出处

本插件 MIT，见 [LICENSE](LICENSE)。随包数据各自沿用上游许可：`ctf/knowledge` 来自
Des-CTF-Knowledge（MIT，© 2026 Dest1ny，见 `ctf/knowledge/UPSTREAM-LICENSE`）；`ctf/dicts` 的来源与行数记在
`ctf/dicts/manifest.json`；`$DSH_HOME/alkaid-ctf-kb` 的第三方题解集**不随包分发**，版权属原作者，仅作本机离线阅读。

参考与致谢：[dsh-prism](https://github.com/uf9n1x/dsh-prism)、[nvwabase · 女娲基座](https://github.com/N1nEmAn/nvwabase)、
[sapper-v2](https://github.com/N1nEmAn/sapper-v2)、[Cairn](https://github.com/oritera/Cairn)、
[Des-CTF-Knowledge](https://github.com/Dest1ny-Sec/Des-CTF-Knowledge)、镜影阁 CTF 工作台。
