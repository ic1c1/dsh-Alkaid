# 架构

> 本文描述 Alkaid 的已落地实现。模块边界：核心图与领域逻辑不进 UI、不进提示词；依赖单向。

## 1. 单包组成

```
dsh-alkaid/
├── package.json            # bundle 声明：dsh.bundle.patch（单一文件）+ dsh.client + 子路径 exports
├── dsh.bundle.yml          # 生成物：三层 patch 的合并（npm run bundle:patch；prepack 自动跑）
├── scripts/
│   └── build-bundle-patch.mjs  # 生成器入口（渲染逻辑在 src/bundle/patch.ts，可被测试比对）
├── cordis.patch.yml        # 全局 host 行：alkaid-host（不挂工具）+ alkaid-web（只读视图路由）
├── presets/
│   ├── alkaid.patch.yml         # 指挥官组合（alkaid）
│   └── alkaid-worker.patch.yml  # 工兵组合（alkaid-worker）
├── src/
│   ├── index.ts            # 包入口 = 全局 host 行（仅监听 subagent/end）
│   ├── graph/              # 图引擎：types / lock / store / frontier / validate（纯逻辑，无 UI）
│   ├── domain/             # mandate / assignment / report / event / effect / execution / scope / migrate
│   ├── engine/             # AlkaidEngine —— 唯一领域写者
│   ├── exec/               # backend（命令分类）+ local（异步）+ kali + ssh（OpenSSH）+ credential
│   ├── host/               # runtime（控制面）+ tools + commander + worker + webrow + cwd + config
│   ├── orchestrator/       # catalog（工具目录 / 结构断言）+ reconcile
│   ├── runtime/            # fastpath（事件）+ outbox + recover + watchdog + guardrails
│   ├── projection/         # readmodel（只读投影）+ untrusted（净化 / 脱敏）
│   └── protocol/           # commander / worker 的系统提示词 section
├── client/
│   └── alkaid-client.js     # 纯 JS 面板 bundle（手写，无 bundler）
└── tests/                  # 与 src 镜像
```

**依赖方向单向**：`graph → domain → engine → {exec, runtime, host, projection}`；`projection` 只读，不被任何写入方依赖。

工程约束：

- **零运行时依赖宿主包**：不 `import` 任何 `@deepseek-ai/*`，`alkaid_*` 工具以纯 JSON Schema 对象声明。
- **TypeScript ESM**：所有相对导入必须带 `.js` 扩展名。

## 2. 安装后的加载结构

`dsh.bundle.patch` 按序加载三层：

1. `cordis.patch.yml` —— 全局行 `alkaid-host`（始终加载但不挂工具）与 `alkaid-web`（只读视图 HTTP 路由，`inject: [webServer]`）。
2. `presets/alkaid.patch.yml` —— 注册 `alkaid`：persona / agent-instructions / ask-user / `dsh-alkaid/commander`。
3. `presets/alkaid-worker.patch.yml` —— 注册 `alkaid-worker`：bash / pwsh / fs / fs-search / `dsh-alkaid/worker`，不含 ask-user / goal / todo / subagent。

这三层在打包时被合并为单一文件 `dsh.bundle.yml`，`dsh.bundle.patch` 指向它——字符串形式是各代加载器都支持的唯一形态；数组形式会让旧版 `dsh` CLI 的 `join(packageDir, patchSpec)` 直接抛 `ERR_INVALID_ARG_TYPE`，profile 连 compose 都进不去。

控制工具仅挂载于 `alkaid`，执行工具仅挂载于 `alkaid-worker`。普通会话不会加载任何 `alkaid_*` 工具或 Alkaid 提示词——隔离由组合关系保证，而非运行时开关。

## 3. 角色与工具面（结构性互斥）

| | `alkaid`（指挥官） | `alkaid-worker`（工兵） |
|---|---|---|
| 控制工具 | `alkaid_board` `alkaid_init` `alkaid_reason` `alkaid_hint` `alkaid_spawn` `alkaid_peek` `alkaid_msg` `alkaid_kill` `alkaid_verify` `alkaid_effect_resolve` `alkaid_capabilities` `alkaid_tighten` `alkaid_doc` `alkaid_handover` `alkaid_fact` | — |
| 回报工具 | — | `alkaid_worker_report` `alkaid_evidence_add` |
| 执行工具 | —（不挂 shell / fs / web / MCP） | `alkaid_exec_start` `alkaid_exec_output` `alkaid_exec_stop` `alkaid_run` + 宿主 bash / pwsh / fs / fs-search |
| 共享只读工具 | `alkaid_recall` `alkaid_doctrine` | 同左（召回不是授权，故两侧共有；**没有写端**） |
| 交互 | 与用户对话 | 不直接向用户提问，以结构化 Report 交由指挥官处理 |

强制手段有两层：**组合层**（不同预设挂载不同插件行）与**运行时 `tools.guard()`**（执行前再次拦截执行类工具）；工兵在无绑定 Assignment 时任何执行均被拒绝。

## 4. 运行时与事件

控制面集中于 `src/host/runtime.ts`（`AlkaidRuntime`），通过三个可注入的接口与宿主解耦：派单/通讯（`NativeOps`）、唤醒指挥官（`WakeHooks.followup`）、审批（`ApprovalBroker`，缺失时 fail-closed）。

系统事件驱动，无定时器、无固定轮询：`src/index.ts` 仅监听 `subagent/end`。`runtime/fastpath.ts` 对每条入站事件给出五种出口之一：

- `duplicate` —— 去重键已存在，仍留痕但不路由；
- `filtered` —— 空体 / 自身事件；
- `route-assignment` —— 直接投递给绑定的工兵，不打扰指挥官；
- `coalesced` —— 冷却窗内合并；
- `wake` —— `agent.followup` 唤醒指挥官。

## 5. 执行后端

统一接口 `ExecutionBackend`：`healthCheck() / start() / output() / stop()`，全部异步。

- **LocalBackend**：Windows `cmd.exe` 执行，512KB 环形输出缓冲，`taskkill /T /F` 终止整棵进程树，`output()` 按字节游标增量返回。
- **KaliBackend**：通过系统 OpenSSH 客户端（`BatchMode=yes`、`StrictHostKeyChecking` 可配置）连接；未配置或不可达时返回 `verified:false` 并附带 ssh 诊断，`start()` 直接抛错，绝不返回模拟成功。

## 6. 只读界面与面板

- **数据通道**：`GET /alkaid/view?view=<board|graph|frontier|workers|evidence|report>&session=<id>`，同源只读。仅接受 session id，不接受任何路径参数；工作目录由宿主 session 解析后拼接 `.alkaid/`。普通会话即便目录中存在 `.alkaid/` 也返回 `present:false`（双重门禁：engagement 存在且该会话预设为 `alkaid`）。
- **面板**：`client/alkaid-client.js` 注册 `conversation.view#alkaid`（与「对话 / 轨迹」同排的会话页签）。顶部展示 `origin · goal` 与关键指标，下方为五个子页签：**图谱 / 前沿 / 工兵 / 证据 / 报告**，全部只读 `.alkaid/`，页签可见时每 4 秒刷新。
- **图谱**：同层 SVG，三列（事实 / 意图 / 派单），边为贝塞尔曲线（结果边虚线），节点可点选、键盘聚焦、悬停高亮相邻。报告、执行、证据的数量以活动计数展示，不逐条绘制为节点。

## 7. 前沿（Frontier）：图的工作队列

「前沿」不是一块独立存储，也不是一个动作，而是对整张意图图做一次**纯函数分类**得到的工作队列，回答"当前前沿上哪些工作可执行、哪些执行中、哪些受阻、哪些已完成"。指挥官每步经 `alkaid_board` 读取的 `frontier` 与面板「前沿」页签为同一份数据（`GET /alkaid/view?view=frontier` 直接返回 `board.frontier`）。

| 分类 | 判定（均由结构推导，见 `src/graph/frontier.ts`） |
|---|---|
| `done` | 已闭环（`to !== null`） |
| `running` | 开放且已被某 assignment 认领（`claimed_by !== null`） |
| `ready` / `available` | 开放、未被认领、`from` 引用的事实全部存在且（无需确认或已批准），即"当前可派单" |
| `blocked` | 开放但不可执行：前置事实缺失，或需确认而尚未批准 |

该分类为只读推导，不落盘、不可写、无镜像状态。设计上刻意不为每个意图维护 `status` 字段——状态始终由图结构实时计算，避免状态与结构不一致。`ready` 与 `available` 内容一致，前者用于语义表达，后者强调"可立即派单"。

## 8. 任务执行流程

```text
用户：新建任务 → 选择「Alkaid 渗透模式」→ 说明目标 / 授权 / 预期范围
  │
指挥官 alkaid_init       建立 engagement，铸造不可变 Mandate（目标 · 动作 · 强度 · 后端）
指挥官 alkaid_reason     读取事实 → 编写候选 Intent（from 引用已有事实）
指挥官 alkaid_spawn      派单给工兵（异步返回；接班时携带 resume_of）
  └─ 工兵 alkaid_exec_start → alkaid_exec_output（游标） → alkaid_exec_stop   经 ExecutionBackend 实际执行
  └─ 工兵 alkaid_worker_report  结构化回报 progress / waiting / ready / blocked / failed + facts + evidence
指挥官 alkaid_board      事实回图 → frontier 更新 → 决策下一轮
  （纠偏 alkaid_msg / 止损 alkaid_kill / 复核 alkaid_verify / 副作用 alkaid_effect_resolve）
```

关键语义：

- **意图仅在 `ready` 且携带事实时关闭**；`failed / cancelled` 的终态回报会释放 claim，使意图回到 frontier 重新派单——失败不视为结果。
- **同一 `dedupe_key` 的事件仅路由一次**：重复入站仍持久化留痕，但不会重复派单。
- **断点恢复**：崩溃时处于 `running` 的 Assignment 重启后标记为 `interrupted`（可经 `alkaid_spawn ... resume_of` 接手）；`pending` 副作用留于 outbox 待 drain；`unknown` 副作用禁止自动重放，须人工核查。

## 9. 设计取舍

核心设计（单个授权 engagement、指挥官经 Fact–Intent 图指挥可替换 worker、事件驱动可恢复、`.alkaid/` 权威存储、`AlkaidEngine` 唯一写者、不可变 Mandate、角色互斥、只读五视图、Windows 本机 + 可选 Kali）在实现中全部保留；以下为实现层与早期设计稿的差异及原因：

| 项 | 早期设想 | 实际做法 | 原因 |
|---|---|---|---|
| 预设声明 | 独立 `preset/<id>/` 目录 | `@deepseek-ai/dsh-agent-preset` 的 patch 行 | 贴合当前宿主的预设法 |
| 派生子代理 | 自建 `subagents.registerProvider` | 复用宿主 `subagents.startActivation` | 受"零运行时依赖"约束，无法 import 宿主包 |
| UI 数据通道 | `@Remote` + typert codegen | 同源只读 HTTP 路由（`/alkaid/view`） | codegen 仅在宿主 monorepo 构建期可用；视图契约独立，可平移 |
| 面板入口 | 右上角按钮 + 模态弹窗 | `conversation.view#alkaid` 会话页签 | 入口更符合预期；代价是无法按会话隐藏 |
| 推进机制 | 专门的 loop 模块 | 事件 fast-path（无定时器 / 轮询） | 以事件本身保证"无任务休眠"，更简单可靠 |

## 10. 记忆与纪律（0.2.0）

0.1.0 解决了「怎么让 AI 不越权」；这一层解决「怎么让 AI 积累经验、控制成本与时间」。四块能力都遵守同一条原则：**深度按需拉取，绝不随回合下发**。

### 10.1 三层文档与 `alkaid_doc`

fact / intent 各多一层可选 `doc`（正文：原始输出、确切 payload、越过一行的推理）。board 只投影标题与摘要，并给 `has_doc: true`；正文由 `alkaid_doc <id>` 按需读取（截断 12 000 字符）。

这不是可选优化而是补洞：指挥官的工具面里没有任何 fs 读取工具，`evidence` 只记路径，因此在此之前**第三层对它根本不可达**——图谱越深，越只能靠 140 字摘要猜。

### 10.2 brief 持久化与接班

`assignment.brief` 现在是落盘字段（上限 8 000 字符），派单即写。于是：

- `alkaid_peek` 能看到"当时怎么交代的"，审计链补齐；
- `resume_of` 接手时，继任者会收到前任的 `brief` + 最后一份报告，不再盲目重复失败路径。

`handover.json`（`HandoverSchema`）由 `alkaid_handover` 写入：开放意图、在跑派工、出交者的 notes。schema 早在 0.1.0 就定义了却没有任何代码写过它——本版补上写者与 board 摘要。

### 10.3 记忆：图 / 先例索引 / 只读教条

记忆层在 0.3.0 重做了一次，删掉了"可写知识库（含 confidence / 去重 / promote）"整整一层。

- **`src/recall/engine.ts`**：唯一的排序代码，BM25-lite（IDF + tf 饱和 + 长度归一），中文单字 + bigram，字段权重 title ×3 / tags ×2 / 摘要 ×1，正文只贡献词频。它排的是**证据**，不是意见。
- **`src/recall/sources.ts`**：三种来源。`graph`（本次交战的 fact/intent/report）、`precedent`（历史交战的**派生**索引，init 与 handover 时刷新，可完全重建）、`doctrine`（只读 markdown，人维护）。
- **没有写端**：没有任何工具能追加长期记忆。事实只能由工兵回报产生，教条只能由人编辑。这正是它不会随使用而腐烂的原因。
- **权限**：`alkaid_recall` / `alkaid_doctrine` 两侧共有——召回不是授权，也不能扩大授权面。
### 10.4 死线、时间盒与 brief 模板

- `alkaid_init` 的 `deadline` 写入 `project.deadline_at`；board 投影 `time_left_ms` / `overdue`；watchdog 新增两个观测 `deadline-soon`（默认 15 分钟内）与 `deadline-reached`（`request-human`，**不暂停任何人**——时间用尽是人的决策）。
- `alkaid_spawn` 的 `timebox_ms` 写入 `assignment.timebox_ms` / `deadline_at`；watchdog 超出即 `timebox-exceeded`，按既有权限 `pause + interrupt`。
- `alkaid_spawn` 的 `template` 决定 brief 结构，**工兵预设不变**：`recon`（廉价侦察：活着 / 暴露面 / 难度估计 / 先打哪里，禁利用）、`grunt`（单一已知技术，一进一出 + 失败判据）、`assault`（多步链，须先写假设与否证条件，允许中途 waiting/blocked）、`custom`。模板文本由 `src/protocol/sections.ts` 渲染进工兵提示词。
- 指挥官军规由 30 行扩到 15 条战术纪律（便宜的先做、侦察先于攻坚、凭据复用、同版本同 CVE、每单失败判据、派单前查重、失败也是事实、注入即发现、卡住回头收割、死线塑形、先写交接、只核验会改变决策的结论、沉淀而非堆积……）。

### 10.5 权限边界没有放松

新增的都是**只读或非执行**能力，`isExecutionTool` 的拒绝集合未变（`bash/pwsh/read/write/glob/grep/web_*/subagent/worktree/mcp__*`）。`alkaid_recall` / `alkaid_doctrine` / `alkaid_doc` / `alkaid_handover` 都不接触目标、不执行命令。结构不变量由 `tests/orchestrator/isolation.spec.ts` 继续守护：两个角色工具面仍然互斥，唯一的交集是显式声明的 `SHARED_READ_TOOLS`。

## CTF 模式（0.8.0）

一个插件，两个模式：`ctf.enabled: true` 的行挂上 CTF 工具面与 CTF 语料，其余完全相同。

```
preset-alkaid-ctf          → alkaid-commander  (config.ctf.enabled)
                             persona + tool-ask-user + tool-web
preset-alkaid-ctf-worker   → alkaid-worker     (config.ctf.enabled)
                             tool-fs + tool-fs-search
```

| 层 | 渗透模式 | CTF 模式 |
|---|---|---|
| 编排单位 | intent | intent + **challenge 实体**（`challenges/`） |
| 授权 | mandate（客户范围，逐命令） | mandate 全开（`targets: ['*']`，`strength: exploit`） |
| 军规 | 27 条（授权/报告/覆盖度） | 一段（比赛纪律 + 按需语料） |
| 工具 | 17 + 5 | 追加 `ctf_init` `ctf_challenge` `ctf_flag` `ctf_kb` `ctf_slot` `ctf_tool` `ctf_dict` |
| 收口 | 事实 + 证据 + 覆盖度 | 事实 + 逐字证据 + `submissions/` 台账 |

**为什么 mandate 不取消**：执行前端点比对、审计链、审批通道都挂在 mandate 上，取消它等于为 CTF
另起一套执行路径。CTF 只是把它的范围写成「全部」——可见、可审、可撤回。

**为什么题目是实体而不是事实**：事实不可变、只增不改；题目有状态机（open → solving → solved /
blocked / dropped）和分值，需要就地更新与统计。把它塞进事实会让「还剩什么」变成读一串历史。

**为什么题库不进 recall 索引**：13MB / 459 篇，进 BM25 会把每一次召回都拖慢并稀释。题库走
`ctf_kb` 的关键词命中（返回行号与片段），本机安装在 `~/.dsh/alkaid-ctf-kb`，不随包分发。

## 会话与交战的绑定（为什么工兵开在交战目录里）

两个参考实现都靠同一条不变量：**交战目录就是会话的工作目录**——dsh-prism 用 cwd 下的
`.prism/`，nvwabase 的 `nvwa spawn` 把 tmux 窗口开在项目目录里。因此它们的工兵不需要"我在哪个
交战"的映射：它自己就在那里。

Alkaid 多了一个能力：`alkaid_init({directory})` 可以让交战目录不等于会话 cwd（一个工作区多个
交战）。这打破了上面那条不变量，而工兵一开始没有跟着改，于是嵌套交战里工兵解析到**外层**
`.alkaid`，按自己的 session id 找不到 assignment，所有执行与回报工具统一报
"this session has no live Alkaid assignment"。

现在的规则：

1. `alkaid_spawn` 启动工兵时**把交战目录作为 cwd 传给宿主**（`startActivation.request.cwd`），
   恢复参考实现的不变量。
2. `assignmentFor`（现 `workerBinding`）把三种失败分开报：没有绑定、绑定在别的交战（并自动纠正
   pin 后继续）、绑定已撤回。执行要求 assignment 仍然有效；**报告不允许失败**——撤回后仍可写回。
3. pin 只钉真实存在的目录；载入时丢弃失效条目。
4. 一个交战只有一个指挥官：第二个会话 attach 会被拒绝，除非显式 `takeover`。
