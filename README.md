# dsh-Alkaid · 北斗开阳

> **让智能体把智力花在判断上，而不是花在自我约束和记账上。**
> 面向 [DSH Desktop](https://github.com/deepseek-ai/deepseek-harness) 的授权渗透 / 红队编排模式。
>
> ⚠️ **仅限获得明确书面授权的安全测试、红队评估、CTF 与漏洞赏金。**
> 使用者须自行确认对目标拥有书面授权，作者不对未授权使用承担责任。

---

## 一、这是一件什么事

大多数「让 AI 更放手干活」的尝试，最后都变成了写更长的系统提示词：不许越权、记得先侦察、别忘了记结论、超时了就停…… 规则越堆越多，模型的智力被消耗在执行纪律上，而不是用在真正难的地方——**看懂局面、决定下一步、在卡住时换一条路**。

dsh-Alkaid 走相反的方向：**把该由结构保证的事交给结构，把该由智能决定的事留给模型**。

于是它只做四件事，每件都是把一种负担从模型身上卸走：

| 卸下什么 | 交给谁 | 模型因此可以专心做什么 |
|---|---|---|
| **记性** | 事实—意图图（落盘于 `.alkaid/`） | 不必在上下文里背诵此前所有发现；图比任何上下文都长命 |
| **边界** | 不可变授权凭证（Mandate）+ 执行前端点比对 | 不必靠自觉克制越权；它根本没有越权的工具 |
| **节奏** | 事件驱动的推进（无定时器、无轮询） | 不必操心“什么时候该看一眼”；有新事实才被唤醒 |
| **评判** | 证据与结构化回报 | 不必自我吹嘘结论；每条事实都要能指回证据 |

**这就是「更完全的激发智能体的灵魂」在这个项目里的具体含义**：不是让它更自由地乱来，而是把它从「记账员 + 自我约束者」这两个岗位上解放出来，让它只当决策者。

一个真实的天花板来自上下文：单一的字符串事实图有两个致命问题——**一处错处处错**，以及**无谓的上下文损耗**。Alkaid 的答案是三层文档：*标题 / 摘要 / 正文*。看标题知概况，要细节时才下钻。注意力是最稀缺的资源，别用它装档案。

---

## 二、设计思路

### 2.1 角色是结构性互斥的，不是靠提示词约束

指挥官（`alkaid`）与工兵（`alkaid-worker`）是两个**工具面不相交**的预设：

- 指挥官**没有任何执行工具**——没有 shell、没有文件读写、没有 web、没有 MCP；它只有控制面（读板、写意图、派单、读回报）。
- 工兵**没有任何控制工具**——它不能写意图、不能派单、不能向用户提问；它只能执行、回报、记证据。

隔离由**组合关系**保证，而非运行时开关，并且有两道兜底：`assertCommanderClean` / `assertWorkerCapable` 结构断言，以及执行前的 `tools.guard()` 二次拦截（动态挂进来的 MCP 工具也逃不过）。提示词里那句“你不要亲手执行”只是说明书，不是防线。

### 2.2 授权是凭证，不是语气

`Mandate` 是不可变凭证：目标、动作类、强度、后端。执行每一条命令前，运行时**从命令行里解析出端点**，逐一与 Mandate 比对，越界即拒。范围只可收紧（`alkaid_tighten` 会生成更窄的 Mandate 并暂停所有旧派工），不可放宽——放宽需要一个新决策。

这条设计带来一个副作用，也是它的价值：**审计链是天然的**。事后可以回答“当时到底授权了什么、交代了什么、执行了什么、结果是什么”。

### 2.3 记忆要能沉淀，但不能变成垃圾场

`.alkaid/` 是一次交战；`<DSH_HOME>/alkaid-kb` 是**跨交战的记忆**。它不放任增长：

- 完全重复 → 合并进原条目（`revision + 1`），不新建；
- 近重复（标题 token Jaccard ≥ 0.8）→ **拒绝写入**，回传 `similar` 列表要求合并；
- 硬上限（正文 8k / 命令 20 / tags 12）；
- `confidence: proposed` 的条目默认**不进检索**，由指挥官提升后才算知识。

读是共享的（读记忆不是授权），写与提升只属于指挥官（“什么值得沉淀”是决策）。

### 2.4 个体可以死亡，工作不该中断

- **brief 落盘**：指挥官当初怎么交代的，随派工写进图里。于是接手的人不必猜，审计也不必猜。
- **接班快照**：`alkaid_handover` 写下开放意图、在跑工兵、出交者的判断（当前假设、已排除的死路、下一步）。
- **死线与时间盒**：engagement 级 `deadline` + 每单 `timebox_ms`；板子直接给 `time_left_ms / overdue`，watchdog 提前告警、到点请人决策（**不擅自暂停**——时间用尽是人的事）。
- **上下文耗尽**不是崩溃：把判断交出去，换一个干净的继任者继续。

### 2.5 分工靠 brief 结构，不靠更多预设

同样的工兵预设，三种交代方式：

| 模板 | 用途 |
|---|---|
| `recon` | 廉价侦察：活着 / 暴露面 / 难度估计 / 先打哪里，禁止利用 |
| `grunt` | 量产活：一门已知手法，一进一出，带失败判据 |
| `assault` | 攻坚：多步链，必须先写下假设与**否证条件**，允许中途请决策 |

角色专业化不额外付出成本——**只换 brief 的结构**，不换 agent 组合。

### 2.6 上下文里只放“目录”，深度按需拉

事实与意图都带三层：`title` / `summary`（进板子）与 `doc`（不进板子，用 `alkaid_doc` 按需读）。
指挥官没有文件系统工具，所以这是它唯一能拿到深度的通道——也因此必须按需，而不能每回合背一遍。

---

## 三、功能

### 3.1 工具面（20 个）

**指挥官（18 个）**

| 工具 | 作用 |
|---|---|
| `alkaid_board` | 读板：项目、死线与剩余时间、前沿（可派/在跑/受阻/已完成）、事实摘要、最近回报、接班摘要 |
| `alkaid_init` | 建交战：目标、授权、范围、强度、可选死线 |
| `alkaid_reason` | 写意图（可带 playbook `doc`） |
| `alkaid_spawn` | 派单：意图 + Mandate + brief + 模板 + 时间盒 |
| `alkaid_peek` / `alkaid_msg` / `alkaid_kill` | 查看 / 纠偏 / 止损（释放意图回前沿） |
| `alkaid_doc` | 读一条事实或意图的正文层 |
| `alkaid_handover` | 写接班快照 |
| `alkaid_verify` | 请求复核（只对会改变决策的结论） |
| `alkaid_effect_resolve` | 处理结果未知的副作用（done / failed / pending） |
| `alkaid_capabilities` | 只读列出本模式的能力 |
| `alkaid_tighten` | 收紧范围（只可窄，不可宽） |
| `alkaid_kb_search` / `alkaid_kb_get` | 检索知识库（与工兵共享） |
| `alkaid_kb_add` / `alkaid_kb_promote` | 沉淀与提升知识（仅指挥官） |
| `alkaid_hint` | 记录操作者提示（是数据，不是授权） |

**工兵（8 个）**：`alkaid_worker_report`、`alkaid_evidence_add`、`alkaid_exec_start` / `alkaid_exec_output` / `alkaid_exec_stop`、`alkaid_run`、`alkaid_kb_search` / `alkaid_kb_get`，外加宿主注入的 shell / fs / fs-search。

### 3.2 其它

- **只读五视图面板**：图谱 / 前沿 / 工兵 / 证据 / 报告，会话页签内 4 秒刷新；只读路由 `/alkaid/view`，不接受客户端路径参数，输出前做凭据脱敏。头部有死线倒计时。
- **可替换执行后端**：Windows 本机异步执行（进程树管理、游标增量输出）+ 可选 Kali（系统 OpenSSH，连不上就如实报告，绝不伪造成功）。
- **事件驱动**：入站事件五种出口（重复 / 过滤 / 直投工兵 / 冷却合并 / 唤醒指挥官），无定时器、无轮询。
- **崩溃恢复**：重启后 in-flight 派工标记 `interrupted`，可 `resume_of` 接手；`unknown` 副作用禁止自动重放，须人工核查。
- **受限 watchdog**：只有四个动作（暂停 / 中断 / 请人 / 写报告），权限是闭合联合类型——想加一条得改 ADR，不是加个开关。

---

## 四、装与用

```powershell
# 从 Release 安装（免构建）
dsh plugin --profile desktop add https://github.com/ic1c1/dsh-Alkaid/releases/latest/download/dsh-alkaid.tar.gz

# 或从源码
git clone https://github.com/ic1c1/dsh-Alkaid.git
cd dsh-Alkaid
npm install
npm run build
dsh plugin --profile desktop add "D:\path\to\dsh-Alkaid"
```

**验证**：重启 DSH 后，新建任务的预设选择器出现 **「Alkaid 渗透模式」**；或
`dsh --profile desktop --dump-config | Select-String alkaid`（应含 `alkaid-host` / `alkaid-web` / `preset-alkaid`）。

**上手三步**

1. 新建任务，预设选 **「Alkaid 渗透模式」**；
2. 一句话说清 **目标 + 授权 + 范围**，例如：`已获授权测试 CTF 靶机 192.0.2.20，先侦察再定位可利用点。`
3. 指挥官自动建交战、写意图、派工兵；对话中随时纠偏；会话页签 **「Alkaid」** 看五视图。

> 授权级别决定一切：默认 `strength: read` 只够侦察。要利用 / 写入，一开始就说明。

**卸载**：插件面板移除，或 `dsh plugin --profile desktop remove dsh-alkaid`。`.alkaid/` 数据不会被删除。

---

## 五、与参考项目的关系

这个项目的骨架不是凭空来的，明确标注来源与差异：

| 项目 | 借鉴了什么 | 本项目的不同 |
|---|---|---|
| [nvwabase · 女娲基座](https://github.com/N1nEmAn/nvwabase) | **事实—意图图**这一核心机制：不可变事实 + 结构推导的意图 + 可回放的历史。本项目把它落进 DSH 的预设/工具模型，并加了 Mandate 授权层 | 强调「授权可审计」而非「通用长周期协作」 |
| [sapper-v2](https://github.com/N1nEmAn/sapper-v2) | 多 Agent 分工的**编排思路**与几条硬结论：三层文档（标题/摘要/正文，正文按需下钻）、跨战役知识库、死线与时间盒、上下文饱和换人接班、便宜的先做。本项目按 DSH 的结构互斥重做了这些，不搬它的 tmux/docker 形态 | 不绑任何容器与竞赛平台；权限靠组合关系，不靠提示词纪律 |
| [dsh-pentest](https://github.com/howmp/dsh-pentest) | 同类 DSH **bundle 的包结构**参照（patch 分层、preset 声明、client 注册） | 增加了授权、事件运行时与只读视图 |
| [Cairn](https://github.com/oritera/Cairn) | 经 sapper-v2 转述的启发：**怎么给 AI 记历史** | —— |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 宿主本体 | —— |

本项目是 [`uf9n1x/dsh-prism`](https://github.com/uf9n1x/dsh-prism) 的二开（改名 + 功能增强），沿用其 MIT 许可与版权声明。

---

## 六、文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 模块布局、角色工具面、事件运行时、执行后端、前沿判定、记忆与纪律 |
| [docs/data-model.md](docs/data-model.md) | `.alkaid/` 目录结构、三层文档、死线、接班、知识库、不变量 |
| [docs/security.md](docs/security.md) | Mandate 授权模型、执行前校验、凭据脱敏、不可信数据 |
| [docs/usage.md](docs/usage.md) | 快速上手、恢复、Kali / 审批配置、知识库、死线、模板、交接 |
| [docs/known-limits.md](docs/known-limits.md) | 已知边界（如实列出未实现/未验证项）、常见问题、环境要求 |

## 七、质量与验证

- `npm run verify` = 类型检查 + 构建 + bundle patch 生成 + 测试；当前 **307 项测试 / 35 个文件**。
- 结构不变量由测试守着：指挥官工具面不含任何执行能力、两个角色工具面互斥（唯一交集是显式声明的只读记忆工具）、预设不挂执行行、bundle 行可从合并 patch 中按序还原。
- 旧数据兼容：`schema_version` 1 → 2 只增可选字段，0.1.0 的图直接可读（有专门测试）。

## License

MIT，见 [LICENSE](LICENSE)。二开自 `uf9n1x/dsh-prism`，原作者版权声明保留。
