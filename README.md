# dsh-Alkaid · 摇光

DeepSeek Harness（DSH Desktop）的 **CTF 解题模式插件**：以事实—意图图为一套内核，
面向比赛的记分板、容器槽位与交旗纪律。

> ⚠️ 仅限获得明确授权的安全测试、红队评估、CTF 与自有靶场。使用者自行确认授权边界。
> 项目不对未授权使用承担任何责任。

---

## 它是什么

Alkaid 不是另一个"会跑命令的助手"，而是一个**编排层**：它把一次长期作业拆成可回溯的
事实与意图，把执行交给可替换的工兵，把边界写进授权，把上下文留给判断。

它解决的问题很具体：当任务持续数小时、目标几十个、步骤上百步时，模型的三样东西会先耗尽——
**记忆、注意力、以及它对自己的约束力**。Alkaid 把这三件事从模型的肩膀上卸下来：

| 模型不再负责 | 改由 | 具体机制 |
|---|---|---|
| 记住做过什么 | 落盘的事实—意图图 | 每次观测成为不可变事实，每次计划成为引用事实的意图 |
| 约束自己不越界 | 授权凭证 + 执行前校验 | 命令先解析目标与动作类别，再逐条比对 mandate |
| 判断何时该继续跑 | 宿主事件 | 工兵结束才唤醒指挥官，没有轮询、没有定时器 |

于是模型剩下的工作只有一件：**看局面、下判断、换路子**。

## 怎么工作

### 一、事实与意图

一次作业的全部状态在 `.alkaid/`：事实（不可变的观测）、意图（由事实派生的下一步）、
工兵（执行意图的临时身体）、证据、报告、资产、约束。

- 事实只增不改。两个探针看到同一行 banner，是两条事实——第二次探测本身就是信息。
- 意图必须引用已存在的事实，因此"为什么做这一步"始终可回答。
- 长内容分三层：`title` / `summary` 进板子，`doc`（原始输出、完整 payload、推理过程）
  只在被点名时读取。**注意力是最贵的资源，不拿它装档案。**

### 二、授权与执行

授权是凭证，不是语气。每次执行前：

```
命令行 → 解析目标端点 + 判定动作类别 → 比对 mandate 的动作与范围 → 通过后记录 → 执行
```

- 动作类别由命令的实际形状判定：本地处理（解析、脚本、grep）不算动作；读语义请求按读取执行；
  路径明确表示状态变更（销毁、上传、更新）或方法为 PUT/PATCH/DELETE 时才要求写入授权；
  提交凭据属凭据类；认证页面的读取与认证提交是两件事。
- 范围只可收紧。放宽由 `alkaid_tighten` 发起，且必须经过操作员在宿主里的批准。
- 越界不是"模型自律失败"，而是宿主拒绝并且留下记录。

### 三、指挥与执行分离

两个角色在组合层面互斥，不靠提示词约束：

| 角色 | 有 | 没有 |
|---|---|---|
| 指挥官 | 图、授权、派单、审批、收口 | 任何执行工具（无 shell、无浏览器、无 MCP 执行面） |
| 工兵 | 执行、报告、证据 | 任何控制工具（不能创造意图、不能派单、不能改范围） |

工兵不挂裸 shell：所有命令经 `alkaid_run` 与 `alkaid_exec_*`，因此每条命令都被分类、校验、
记录。出问题只需要查一个地方。

### 四、收口

- **报告按需**：作业进行中不产出文档；需要报告时由操作员决定，指挥官只给带证据编号的结论。
- **否定结论必须带覆盖**：事实可声明 `coverage`（试过什么、对照是什么）；
  缺覆盖的否定会在报告里被点名。错误的结论用 `supersedes` 显式取代，板子标记它；
  同一意图反复派单未关闭会出现在 `loops` 里。
- **覆盖度是算出来的**：资产在作业内登记，事实锚定到资产，板子直接给出"已触达/已登记"与未测清单。
  分母不会因为回忆而膨胀。
- **边界**：授权来自 mandate（范围 + 动作），平台主机结构化禁区；改真实状态的动作需要操作员批准的计划（派单带 `l2_authorized`）。L3（DoS、爆破、批量导出、持久化、webshell、改目标配置、DROP）永久禁止。
- **活着的只有一个答案**：`counts.active` 数的是**活着的子会话**（和宿主 8 个上限竞争的那个数），`counts.by_status` 是 assignment 状态，两者不再混用；派单超出上限会先拒绝并点名；`alkaid_kill` 立刻关会话，此后的迟到报告标 `late`，只收事实、不改状态、不抢回意图。
- **个体可死，工作不断**：brief 落盘，交接快照由 `alkaid_handover` 写入，继任者按 `resume_of` 接手前一次的
  brief 与最后一份报告。
- **收尾而非掐断**：时间盒到点用 `alkaid_wrapup` 先暂停再要求工兵写回观察；被中断的尝试仍有产出。

## CTF 模式

| 维度 | 做法 |
|---|---|
| 面向 | 比赛题目与记分板 |
| 编排单位 | 题目实体（方向、分值、解出数、附件、靶机、状态）；一次 `intake` 派单可批量登记全平台题单 |
| 边界 | mandate 覆盖全部目标与动作；外加平台自身的配额、场次与节流，平台主机结构化禁区 |
| 语料 | 比赛纪律、六步循环、手法库、死路库、九篇分类型打法、平台事实；**Des-CTF-Knowledge 原理库**（2511 个机制节点 / 76 族 / 13165 条关系） |
| 收口 | 事实 + 逐字证据 + 交旗台账 + **每题一篇 wp**（`wp/chNNN.md`，从图生成） |

**知识检索**：`ctf_kb` 同时检索原理库与本地语料，返回两类命中。`scope:"principles"` 专搜
Des-CTF-Knowledge（按机制、条件、信号，返回节点），`read` 读完整五段式节点，`related` 沿
prerequisite / causal / variant / specializes 关系扩展；`scope:"own"|"kb"|"all"` 检索自有教条与本地题解库。
也可以用 `ctf_tool({ tool:"principle", args:["search|<query>"] })`。

## 工具面

**指挥官 18 个工具**

| 分组 | 工具 |
|---|---|
| 作业控制 | `alkaid_init` `alkaid_board` `alkaid_reason` `alkaid_spawn` `alkaid_peek` `alkaid_msg` `alkaid_kill` `alkaid_wrapup` |
| 授权与判断 | `alkaid_tighten` `alkaid_constraint` `alkaid_verify` `alkaid_capabilities` `alkaid_effect_resolve` |
| 记忆与交接 | `alkaid_fact` `alkaid_doc` `alkaid_readfile` `alkaid_handover` `alkaid_recall` `alkaid_doctrine` `alkaid_asset` `alkaid_note` |

**工兵**（12 个，含时钟）：`alkaid_worker_report` `alkaid_evidence_add` `alkaid_asset` `alkaid_exec_start` `alkaid_exec_output`
`alkaid_exec_stop` `alkaid_run` `alkaid_recall` `alkaid_doctrine`，外加宿主注入的文件与检索工具。

**CTF 工具 12 个**：`ctf_init` `ctf_clock` `ctf_challenge` `ctf_flag` `ctf_seat` `ctf_slot` `ctf_team` `ctf_writeup` `ctf_browser` `ctf_kb`
`ctf_tool` `ctf_dict`；工兵追加 `ctf_kb` `ctf_dict` `ctf_tool` `ctf_browser` 4 个。

## 装与用

```powershell
git clone https://github.com/ic1c1/dsh-Alkaid.git
cd dsh-Alkaid && npm install && npm run build
dsh plugin --profile desktop add "D:\path\to\dsh-Alkaid"
```

重启后预设选择器出现「Alkaid CTF 模式」（工兵预设 `alkaid-ctf-worker` 内用）。

**CTF**：新建任务 → 选预设 → 给它赛事信息。开局 `ctf_init` 建赛事（可登记场次窗口），
逐题 `ctf_challenge` 登记，然后一题一工兵推进；交旗走 `ctf_flag`，建议先演练再上平台。

## 边界

- 不替代判断：它把执行与记账从模型身上拿走，但目标选择、利用构造、结论仍由模型给出、由你拍板。
- 不索要凭据：模型不会请你把 Cookie、Token 或口令贴进对话；缺会话时用它已有浏览器，或请你自己登录。
- 不攻击比赛平台：登记平台主机后，对它的扫描、利用、凭据类动作与平台管理路径的读取在执行前被拒绝，且不可通过放宽授权解除。比赛授权的是题目，不是记分板。
- 不读平台网页：插件内没有浏览器客户端。需要看平台时由工兵通过环境里已有的浏览器 MCP 读取，
  再把结果结构化登记。
- 不做跨作业记忆：默认只读本次作业的图与人类维护的教条，历史作业需显式开启派生索引。
- 已知限制与环境要求见 [docs/known-limits.md](docs/known-limits.md)。

## 参考项目

- [dsh-prism](https://github.com/uf9n1x/dsh-prism)
- [nvwabase · 女娲基座](https://github.com/N1nEmAn/nvwabase)
- [sapper-v2](https://github.com/N1nEmAn/sapper-v2)
- [dsh-pentest](https://github.com/howmp/dsh-pentest)
- [Cairn](https://github.com/oritera/Cairn)
- 镜影阁 CTF 工作台

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 模块布局、工具面、事件运行时、CTF 模式 |
| [docs/data-model.md](docs/data-model.md) | `.alkaid/` 结构、三层文档、死线、交接、记忆来源 |
| [docs/security.md](docs/security.md) | 授权模型、执行前校验、凭据脱敏 |
| [docs/usage.md](docs/usage.md) | 上手、恢复、审批、教条与召回、死线、CTF 全流程 |
| [docs/ctf-mode-design.md](docs/ctf-mode-design.md) | CTF 模式的域模型、工具面、知识层与自动化边界 |
| [docs/known-limits.md](docs/known-limits.md) | 已知边界、常见问题、环境要求 |

测试：`npm run verify`（类型 + 构建 + 合并 patch + 全部单元/集成测试）。当前版本 **0.26.0**。

## License

MIT，见 [LICENSE](LICENSE)。
