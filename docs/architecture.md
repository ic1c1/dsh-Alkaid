# 架构

> 本文只描述已落地的实现。本插件只有一个模式：CTF 竞赛解题。核心图与领域逻辑不进 UI、不进提示词；
> 依赖单向。

## 1. 单包组成

```
dsh-alkaid/
├── package.json                # bundle 声明（dsh.bundle.patch 单文件）+ dsh.client + 子路径 exports
├── dsh.bundle.yml              # 生成物：三层 patch 的合并（npm run bundle:patch；prepack 自动跑）
├── cordis.patch.yml            # 全局行：alkaid-host（不挂工具）+ alkaid-web（只读视图路由）
├── presets/
│   ├── alkaid-ctf.patch.yml        # 指挥官 preset（id: alkaid-ctf）
│   └── alkaid-ctf-worker.patch.yml # 工兵 preset（id: alkaid-ctf-worker，内部）
├── scripts/build-bundle-patch.mjs  # 生成器入口（渲染逻辑在 src/bundle/patch.ts，可被测试比对）
├── src/
│   ├── index.ts                # 包入口 = 全局行：只监听 subagent/end，把收尾变成事件并唤醒
│   ├── graph/                  # types / lock / store / frontier / validate（纯逻辑）
│   ├── domain/                 # challenge / submission / asset / constraint / mandate / assignment /
│   │                           #   report / execution / effect / event / scope / platform-guard / migrate
│   ├── engine/                 # AlkaidEngine —— 唯一领域写者；mandate 校验也在这里
│   ├── exec/                   # backend（接口与命令分类）/ local（本机执行后端）
│   ├── host/                   # runtime（控制面 + 执行闸）/ tools / tools-ctf / commander / worker /
│   │                           #   ctf（语料定位与关键词检索）/ knowledge（原理库）/ ctf-submit-gate /
│   │                           #   ctf-browser-lease / ctf-wp / webrow（只读 HTTP 视图）/ cwd / config
│   ├── orchestrator/           # catalog（工具目录 + 结构不变量）+ reconcile
│   ├── runtime/                # fastpath / outbox / recover / watchdog / guardrails
│   ├── projection/             # readmodel（board / graph / workers / evidence / report）+ untrusted
│   └── protocol/               # ctf（指挥官 / 工兵军规）+ brief-templates（brief 形状）
├── ctf/
│   ├── bin/                    # ctf_tool 白名单脚本（node / python）
│   ├── dicts/                  # 随包字典 + manifest.json
│   ├── doctrine-ctf/           # 自有教条：7 篇常驻 + playbooks/ 9 篇
│   └── knowledge/              # Des-CTF-Knowledge：nodes / 检索索引 / 关系图（只读数据）
├── client/alkaid-client.js     # 纯 JS 只读面板（手写，无 bundler）
└── tests/                      # 与 src 镜像
```

**依赖方向单向**：`graph → domain → engine → {exec, runtime, host, projection}`；`projection` 只读，
不被任何写入方依赖。

工程约束：

- **零运行时依赖宿主包**：不 `import` 任何 `@deepseek-ai/*`；工具以纯 JSON Schema 声明。
- **TypeScript ESM**：相对导入必须带 `.js` 扩展名。
- **单一写者**：所有领域写入经 `AlkaidEngine`（实体文件 + 原子写 + 目录锁 + zod 校验）。

## 2. 加载结构

`dsh.bundle.patch` 按序加载三层，打包时合并为一个 `dsh.bundle.yml`：

1. `cordis.patch.yml` —— 全局行 `alkaid-host`（始终加载、不挂任何工具）与 `alkaid-web`
   （只读视图 HTTP 路由，`inject: [webServer]`，没有 webServer 的 profile 里降级而不是 pending）。
2. `presets/alkaid-ctf.patch.yml` —— 注册 `alkaid-ctf`：persona / agent-instructions / ask-user /
   web（fetch+search）/ `dsh-alkaid/commander`。
3. `presets/alkaid-ctf-worker.patch.yml` —— 注册 `alkaid-ctf-worker`：persona / agent-instructions /
   web / fs / fs-search / `dsh-alkaid/worker`；**不含** ask-user、goal、todo、subagent。

控制工具只挂在指挥官行，执行工具只挂在工兵行；普通会话不会加载任何 `alkaid_*` 工具或军规——
隔离由组合关系保证，不是运行时开关。

## 3. 角色与工具面

| | 指挥官（`alkaid-ctf`） | 工兵（`alkaid-ctf-worker`） |
|---|---|---|
| 控制工具 | 17 个 `alkaid_*`（init / board / reason / spawn / peek / msg / kill / wrapup / note / constraint / verify / effect_resolve / capabilities / fact / doc / readfile / handover） | — |
| 共享 | `alkaid_recall` `alkaid_doctrine` `alkaid_asset` | 同左（召回不产生权限；资产登记是记账） |
| CTF | `ctf_init` `ctf_challenge` `ctf_flag` `ctf_clock` `ctf_writeup` `ctf_browser` `ctf_kb` `ctf_seat` `ctf_slot` `ctf_team` `ctf_tool` `ctf_dict`（12） | `ctf_kb` `ctf_dict` `ctf_tool` `ctf_browser`（4） |
| 回报 | — | `alkaid_worker_report` `alkaid_evidence_add` |
| 执行 | **无**（不挂 shell / fs；`web_*` / `mcp__*` / `cua_*` 都在 `isExecutionTool` 拒绝集合里） | `alkaid_exec_start/output/stop` `alkaid_run` + 宿主 fs / fs-search / web |
| 交互 | 与用户对话 | 不向用户提问，以结构化 Report 交回指挥官 |

两道强制：

1. **组合层**：不同 preset 挂不同行；工兵不挂 `ask_user`、不挂派生子代理的工具。
2. **运行时 `tools.guard()`**：指挥官侧对 `isExecutionTool` 命中项直接拒绝（含 `mcp__*` 与
   `cua_*`）；工兵侧拒绝 `alkaid_*` 控制工具与裸 shell（`bash/pwsh/cmd/run_code/...`），
   执行必须走 `alkaid_run` / `alkaid_exec_*`。

`src/orchestrator/catalog.ts` 是这些集合的唯一来源，`tests/orchestrator/isolation.spec.ts` 守着
"两侧工具面互斥、唯一交集是显式声明的共享项"。

> 指挥官行虽然挂了 `tool-web`，但 `web_fetch` / `web_search` 在 `isExecutionTool` 名单里，
> 调用会被运行时 guard 拒绝；需要检索时派工兵（它才有 web 与浏览器）。

## 4. 运行时与事件

控制面集中在 `src/host/runtime.ts`（`AlkaidRuntime`），通过可注入接口与宿主解耦：派单/通讯
（`NativeOps`）、唤醒指挥官（`WakeHooks.followup`）。

系统事件驱动，无定时器、无固定轮询：`src/index.ts` 只监听 `subagent/end`。`runtime/fastpath.ts`
对每条入站事件给出五种出口之一：

- `duplicate` —— 去重键已存在，留痕但不路由；
- `filtered` —— 空体 / 自身事件；
- `route-assignment` —— 直接投递给绑定的工兵；
- `coalesced` —— 冷却窗内合并；
- `wake` —— `agent.followup` 唤醒指挥官。

断点恢复：崩溃时 `running` 的派单在重启后标为 `interrupted`（可 `resume_of` 接手）；`pending`
副作用留在 outbox 等待 drain；`unknown` 副作用禁止自动重放，须经 `alkaid_effect_resolve` 人工核查。

## 5. 执行链路：三道闸，顺序固定

一次 `alkaid_run` / `alkaid_exec_start` 在执行层依次经过：

```text
命令
 → 命令分类（classifyCommand：local / read / fetch / probe / write / credential / exploit / scan / run）
 → 目标抽取（targetsInCommand：URL / IP / user@host）
 → ① 平台闸 platformGuard（仅在 ctf_init 登记了 platform 时存在；在 mandate 校验之前判定，任何 mandate 解不开）
 → ② 交旗限速闸（POST/PUT 到平台 submit|solve|flag 路径时；账本 .alkaid/ctf-submit-gate.json）
 → ③ mandate 校验（actions / targets / backends；CTF 的 mandate 覆盖全部目标与动作）
 → ExecutionBackend.start() → 写 ExecutionRecord（命令、游标、副作用类、结果）
```

- **`ExecutionBackend`** 统一接口：`healthCheck() / start() / output() / stop()`，全异步；只有本机执行后端 `LocalBackend`（Windows 走 `cmd.exe`），512KB 环形输出缓冲，按字节游标增量返回。
- **授权只有范围校验**：`engine.authorize` 只比对动作、目标、后端，没有审批环节；真正拦人的是①。每条命令都留执行记录。
- 命令里的端点必须全部落在 mandate 目标内；识别不出端点的命令按动作类放行（`whoami` 不是越界）。

## 6. 图与前沿

事实不可变；意图引用事实。前沿（frontier）不是独立存储，而是对意图图做一次**纯函数分类**：

| 分类 | 判定（`src/graph/frontier.ts`） |
|---|---|
| `done` | 已闭环（`to !== null`） |
| `running` | 有**活会话**在做（按 `assignment.session_open`，不是 `claimed_by` 字段） |
| `ready` / `available` | 开放、未被认领、`from` 事实全存在（两者内容一致，语义不同） |
| `blocked` | 其余：缺前置事实，或需确认而尚未批准 |

状态由结构实时计算，不设冗余 `status` 镜像（Assignment / Execution 例外：它们本就记录尝试状态）。

## 7. CTF 的状态放在哪

| 位置 | 内容 | 为什么在这里 |
|---|---|---|
| `.alkaid/challenges/chNNN.json` | 题目实体：标题、方向、分值、解出数、状态、额度、附件、靶机、flag 副本 | 题目有状态机与统计需求，事实不能改 |
| `.alkaid/submissions/sbNNN.json` | 每次交旗尝试：原串、判定、档位、第几次、谁交的、剩余次数 | 台账要能回答"谁烧掉了尝试" |
| `.alkaid/assets/`、`.alkaid/constraints/` 等 | 资产、操作约束等通用实体 | 与图同寿命，走同一套锁与校验 |
| `<交战>/.alkaid/ctf-slots.json` | 容器槽位账本 | 租约会过期，不是知识；且可跨会话共享 |
| `<交战>/.alkaid/ctf-submit-gate.json` | 限速闸状态 | 同上：是运行状态，不是图节点 |
| `<交战>/.alkaid/ctf-browser-lease.json` | 浏览器租约 | 10 分钟 TTL，属运行状态 |
| `<交战>/wp/chNNN.md` | 每篇题解 | 交付物，可重建，不占图 |

## 8. 投影与面板

- **board**（`projection/readmodel.ts`）：指挥官每轮读的那一份。含 `challenges`（状态分布、已得分、
  挂着的题、`budget.tight` / `budget.unknown`）、`writeups`（`solved/written/missing`，对 `wp/` 做文件检查）、
  `frontier`、`assignments`、`facts`（默认 slim）、`stale_claims`、`stale_sessions`、`loops`、
  `counts.active` / `counts.by_status`、`coverage`、`handover` 摘要、`deadline`。
- **HTTP 视图**：`GET /alkaid/view?view=<board|graph|frontier|workers|evidence|report>&session=<id>`，
  同源只读；只接受 session id，路径由会话解析，普通会话即便目录里有 `.alkaid/` 也只得到 `present:false`。
- **面板**：`client/alkaid-client.js` 注册 `conversation.view#alkaid`（与「对话 / 轨迹」同排），
  五个只读页签（图谱 / 前沿 / 工兵 / 证据 / 报告），页签可见时每 4 秒刷新。

## 9. 知识层

| 语料 | 位置 | 谁写 |
|---|---|---|
| 自有教条 | `<plugin>/ctf/doctrine-ctf`（或 `$ALKAID_CTF_DOCTRINE`、`<DSH_HOME>/alkaid-doctrine-ctf`） | 人；模型只有读工具 |
| 原理库 | `<plugin>/ctf/knowledge`（或 `$ALKAID_CTF_KNOWLEDGE`） | 上游数据，只读 |
| 本地题解集 | `$DSH_HOME/alkaid-ctf-kb`（或 `$ALKAID_CTF_KB`） | 人装的第三方语料，只读、不分发 |
| 字典 | `<plugin>/ctf/dicts`（或 `$ALKAID_CTF_DICTS`） | 随包，`manifest.json` 记来源与行数 |

`host/knowledge.ts`（`PrincipleKnowledge`）是 Des-CTF-Knowledge 上游 MCP 网关的**进程内等价物**：
`search / read / related / families / health`，一次一实例、惰性加载（nodes ≈11.3MB、检索索引 ≈35.7MB、
关系图 ≈3.9MB，首次查询才读）。检索是字段感知的词面匹配（title / aliases / summary / observables /
invariants / conditions / failure_modes / applicability 各有权重），中文按 bigram 切分，
所以索引语言是"机制词"而不是题名。

题解集不进 `alkaid_recall` 的 BM25 索引：数百篇量级的语料进每次召回会拖慢并稀释排序，
而 `ctf_kb` 返回**命中行**（文件 + 行号 + 片段），读者自己选窗口。

## 10. 题解生成

`host/ctf-wp.ts` 是纯函数 + 一次写盘，不调模型、不花 token：

- 输入：challenge、锚到该题的 facts、submissions、相关 intents / assignments / reports；
- 步骤提取只认一种约定：fact 的 `doc` 里一行 `$ <command>`，其下是逐字输出；
- 输出：`<交战>/wp/chNNN.md`，含元信息、一句话、复现前置、复现步骤、死路与修正、提交台账、
  时间线、意图、复现检查、尚未写清的部分；
- **缺材料回 `gaps`**——那不是文案问题，是图里少了一条事实。

## 11. 设计取舍

| 项 | 做法 | 原因 |
|---|---|---|
| 题目是实体不是事实 | `challenges/` 就地更新 + 统计 | 事实不可变；"还剩什么"必须是查询 |
| 保留范围凭证（mandate） | 只比对动作/目标/后端，不设审批 | 执行前端点比对与审计链挂在它上面；CTF 的范围是全部目标与动作类，可见可审 |
| 平台写成结构化禁区 | `domain/platform-guard.ts`，mandate 校验之前判定 | 记分板不是题目；一次越界是不可回滚的取消资格 |
| 槽位账本放在图外 | `.alkaid/ctf-slots.json`，可多会话共享 | 租约会过期；共享账本才能避免两个会话开同一个容器 |
| 交旗限速在执行层 | `ctf-submit-gate.ts` + 执行前检查 | 提交是自动的，刹车必须机械；提示词里的自律拦不住 1800 次提交 |
| 题解从图生成 | 确定性渲染 + `gaps` | 不花 token、不会记错；缺口暴露的是记录缺失 |
| 知识按需命中 | `ctf_kb` 返回行，不预读整篇 | 3000 token 的题解"读一遍保险"比题目本身更贵 |
| 事件驱动 | 只监听 `subagent/end`，无定时器 | 没有任务休眠，也没有轮询风暴 |
