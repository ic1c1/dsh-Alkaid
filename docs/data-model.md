# 数据模型（`.alkaid/`）

一次比赛的全部领域状态落在**交战目录**（默认就是会话工作目录）下的 `.alkaid/`，一文件一节点。
`AlkaidEngine` 是唯一写入口；UI 与工具读到的都是只读投影。

语料（教条 / 原理库 / 本地题解集 / 字典）**不在** `.alkaid/` 里——它们必须活得比一次比赛更久，
位置见 architecture.md §9。

## 1. 目录结构

```text
<交战>/
├── .alkaid/
│   ├── project.json              # { id:'proj', schema_version, origin, authorization, goal, status,
│   │                             #   deadline_at, counters{...}, competition{...}|null,
│   │                             #   commander_session, commander_session_at }
│   ├── handover.json             # 接班快照（单文件）：{ project_id, frontier[], workers[], notes, updated_at }
│   ├── facts/{goal,fNNN}.json    # 不可变
│   ├── intents/iNNN.json
│   ├── mandates/mdNNN.json       # 不可变范围凭证
│   ├── mandate_revocations/mdNNN.json
│   ├── assignments/aNNN.json
│   ├── reports/rNNN.json
│   ├── events/vNNN.json
│   ├── effects/xNNN.json         # outbox（外部副作用）
│   ├── executions/xNNN.json      # 执行记录（命令 / 游标 / 副作用类）
│   ├── evidence/eNNN.json
│   ├── challenges/chNNN.json     # 题目实体
│   ├── submissions/sbNNN.json    # 交旗台账
│   ├── assets/asNNN.json
│   ├── constraints/cNNN.json
│   ├── hints/hNNN.json
│   ├── messages/mNNN.json
│   ├── ctf-slots.json            # 容器槽位账本（会过期，不是知识）
│   ├── ctf-submit-gate.json      # 交旗限速闸状态
│   └── ctf-browser-lease.json    # 浏览器租约（10 分钟 TTL）
└── wp/chNNN.md                   # 每篇题解（交付物，可重建）
```

上表路径都在交战目录内：指挥官没有文件工具，`alkaid_readfile` 只读交战目录内的文件。

## 2. 实体字段

### 2.1 `project.json`

| 字段 | 说明 |
|---|---|
| `origin` | 赛事名（`ctf_init` 的 `competition`） |
| `authorization` | 来源标注；CTF 下写入 `CTF: <赛事名>` |
| `goal` | 目标，默认 "solve the challenges" |
| `status` | `active` / `done` |
| `deadline_at` | 赛事结束时刻（ISO）；`null` 表示未声明 |
| `competition` | `{ sessions: [{start,end}], session_end_mode: delete / keep / unknown, grace_seconds, hosts[] }` 或 `null` |
| `counters` | 各实体自增编号：fact / intent / hint / worker / message / evidence / mandate / assignment / report / event / effect / execution |
| `commander_session` / `commander_session_at` | 正在指挥的会话与其声明时间（由 `alkaid_init` 写入） |
| `schema_version` | 旧图由 `domain/migrate.ts` 显式升级后再校验 |

`competition.hosts` 就是 `platformGuard` 的输入：**没有它就没有平台闸**。

### 2.2 事实 `FactSchema`（`facts/`，不可变）

| 字段 | 说明 |
|---|---|
| `id` | `goal` 或 `fNNN` |
| `title` / `summary` | 前两层文档，进板子 |
| `doc` | 第三层：原始输出、确切命令与 payload；只在 `alkaid_doc` 时读取 |
| `evidence[]` | 证据 id（`eNNN`） |
| `assets[]` | 这条观测是在哪些对象上做的（`asNNN`） |
| `coverage` | 否定结论的覆盖面：试过什么、对照是什么 |
| `challenge_id` | 这条观测属于哪道题（`chNNN`）——题解能生成全靠它 |
| `supersedes[]` | 被这条事实更正的旧事实；旧节点保留，板子标 `superseded_by` |
| `creator` / `source_intent` / `created_at` | 出处与时间 |

不可变是硬约束：同一 id 二次写入被拒绝；更正只能新写一条并声明 `supersedes`。

### 2.3 意图 `IntentSchema`（`intents/`）

| 字段 | 说明 |
|---|---|
| `description` | 一步工作，一句话 |
| `from[]` | 引用的事实 id（必须存在）——"为什么做这一步"的答案 |
| `to` | 结果事实 id；`null` = 未闭环 |
| `confirm` / `approved` | 需确认的意图与批准状态（CTF 的 mandate 覆盖全部动作，通常不设） |
| `claimed_by` | 当前认领它的派单 id |
| `backend` | `local` |
| `stop_condition` | 这条意图什么情况下停 |
| `challenge_id` | 服务于哪道题：换个说法重试仍算同一题的工作 |
| `kind` / `verifies` | `work` 或 `verification`；复核意图指向被复核的那条意图 |
| `doc` | 打法层：确切命令、期望证据、失败判据（不占每轮上下文） |

### 2.4 派单 `AssignmentSchema`（`assignments/`）

| 字段 | 说明 |
|---|---|
| `id` | `aNNN` |
| `intent_id` / `mandate_id` / `backend` | 做哪条意图、用哪份范围凭证、在哪个后端 |
| `brief` | 指挥官当初的完整交代（落盘，上限 8000 字符） |
| `template` | `grunt` / `assault` / `verify` / `intake` / `submit` / `custom` |
| `timebox_ms` / `deadline_at` | 本单时间盒与它的绝对死线 |
| `worker_session` / `session_open` | 子会话 id；**`session_open` 才是"还活着"的权威事实** |
| `last_seen_at` | 最后一次听到它；板子据此列 `stale_sessions`（>15 分钟） |
| `status` | spawned / running / waiting / ready / done / failed / cancelled / paused / interrupted |
| `attempts` / `resume_of` | 尝试次数；接手的上一单（仅 `interrupted` 可接） |
| `terminal_reason` | 为什么结束：`ready/blocked/failed/cancelled`（自报），`killed/wrapped-up/restart/timebox`（宿主侧） |

### 2.5 报告 `ReportSchema`（`reports/`）

`{ assignment_id, kind: progress|waiting|ready|blocked|failed|cancelled, text, facts[], evidence[] }`。
工兵不向用户提问：需要人（登录、额度、判分异常）以 `waiting` / `blocked` 表达，由指挥官转达。

### 2.6 证据 `EvidenceSchema`（`evidence/`）

`{ title, summary, path, bytes }`。只记路径与元信息，正文留在文件里；WP 与交旗检查引用它。

### 2.7 执行 `ExecutionRecordSchema`（`executions/`）

`{ assignment_id, job_ref, command, status: running|done|failed|stopped, output_cursor,
side_effect: none|read|write|unknown, result }`。命令在落盘前脱敏；`job_ref` 是进程内句柄，
所以 `command` 必须留下——否则审计只能看到"执行过"，看不到"执行了什么"。

### 2.8 题目 `ChallengeSchema`（`challenges/`）

| 字段 | 说明 |
|---|---|
| `id` | `chNNN` |
| `title` | 平台原样，题目身份 |
| `category` | web / pwn / reverse / crypto / misc / forensics / osint / malware / ai-ml / unknown |
| `points` / `solves` | 分值；解出数（`null` = 未知，0 是信息） |
| `flag_format` | 公告的格式提示（`flag{...}`），交旗时做前缀检查 |
| `status` | open / solving / blocked / solved / dropped |
| `attachments[]` / `target` | 本地附件路径；靶机或实例 URL |
| `intent_id` / `owner` | 正在做它的意图；队友认领时记 owner |
| `attempt_limit` / `attempts_remaining` / `quota_source` | 题面允许的次数 / 平台上次说还剩多少 / 来源（statement / response / unknown） |
| `flag` | 从 accepted 事实复制的副本，**不是主副本** |
| `dropped_reason` | 放弃原因：`bad`（部署/题面）或 `timeout` |

板子对 challenge 集合做一次纯计算：`total`、`by_status`、`solved_points`、`solved_by_category`、
`hanging`（open/solving/blocked）、`budget.tight`（剩 ≤1 次）、`budget.unknown`（额度从未记录）。

### 2.9 提交 `SubmissionSchema`（`submissions/`）

| 字段 | 说明 |
|---|---|
| `id` / `challenge_id` | `sbNNN` / `chNNN` |
| `flag` | 逐字记录：错的值也是之后诊断误读的证据 |
| `verdict` | accepted / rejected / unknown |
| `gate` | 哪道闸放行（如 `tier-0`、`tier-0, dry-run`） |
| `attempt` | 该题内第几次（1 起） |
| `submitted_by` | `me` 或队友名；一个队只有一份预算 |
| `attempts_remaining` | 平台在这次之后说还剩多少（`null` = 它没说） |
| `sent` | 是否真的发到平台；演练记 `false`，不花题面额度 |

### 2.10 范围凭证 `MandateSchema`（`mandates/`，不可变）

`{ policy_version, scope: { targets[], actions[], backends[] }, strength: read|confirm|write|exploit,
source, basis }`。`ctf_init` 铸造的那份：`targets:["*"]`，`actions` 覆盖
scan/read/fetch/probe/write/credential/exploit/submit/run/local，`strength:"exploit"`，
`backends:["local"]`，`basis:"competition: <赛事名>"`。

放大范围要新铸一份，旧凭证不动；撤销记 `mandate_revocations/`。执行前只比对动作、目标、后端，
**不设审批环节**——唯一的结构边界是平台闸。

### 2.11 约束 `ConstraintSchema`（`constraints/`）

`{ kind: allow|deny（schema 另留 limit）, text, source: operator|commander }`。
约束是操作员原话的落地，必须是自足的（不能出现"本站/当前目标"这类指代），渲染在探索启发式之上。
CTF 里真正的"物理约束"（场次窗口、并发实例上限、提交配额）走 `competition` 与
`challenge.attempt_limit`，不要写成 allow/deny。

### 2.12 副作用 `EffectSchema`（`effects/`，outbox）

`{ kind, payload, status: pending|done|failed|unknown, attempts, idempotent, refs[] }`。
只有领域提交之后才执行；结果未知标 `unknown`，必须核对，**绝不自动重放**。

### 2.13 接班快照 `HandoverSchema`（`handover.json`）

`{ project_id, frontier[]（开放意图）, workers[]（在跑派单）, notes, updated_at }`。
`notes` 是"图上读不出来"的那部分；板子只给摘要（时间、开放意图数、在跑工兵数、notes 截断 400）。

### 2.14 其他

| 实体 | 形态 | 说明 |
|---|---|---|
| `hints/` `hNNN` | `{ text, source: user / system / model }` | `source:model` 是模型自己的工作笔记（`alkaid_note`），永不升级为教条 |
| `events/` `vNNN` | `{ source, dedupe_key, owner_session, status, filter_reason }` | 事件运行时：同 dedupe_key 只路由一次，重复仍留痕 |
| `assets/` `asNNN` | `{ type: host / endpoint / service / app / ip, label, key, evidence[] }` | 程序算身份（同端点不重复）；板子给 `coverage`（下界，不是真值） |

`messages/` 目录由 `ENTITY_DIRS` 创建，但当前没有写入者：指挥官的纠偏走 `alkaid_msg` 直投宿主会话，
不入图。`WorkerSchema` 也只在类型层存在，工兵的存活状态看 `assignment.session_open`。

## 3. 三层文档

| 层 | 字段 | 进板子 | 读取 |
|---|---|---|---|
| 标题 | fact `title` / intent `description` | 是（截断 160 / 240） | 直接可见 |
| 摘要 | fact `summary` | 是（截断 600） | 直接可见 |
| 正文 | `doc` | 否，只给 `has_doc` | `alkaid_doc <id>`（截断 12000） |

`doc` 是深度通道：原始输出、确切 payload、越过一行的推理。事实的 `doc` 只能在产生它时写入
（不可变），所以工兵必须在 `alkaid_worker_report` 的 `facts[].doc` 里一次带齐；
意图的 `doc` 由指挥官在 `alkaid_reason` 写入。

题解的复现步骤只认 `doc` 里 `$ 命令行 + 逐字输出` 这一种形状（见 architecture.md §10）。

## 4. 时间

- `project.deadline_at`：赛事死线；板子给 `time_left_ms` / `overdue`，watchdog 在最后 15 分钟报
  `deadline-soon`，到点报 `deadline-reached`（**请求人工决策，不暂停任何人**）。
- `competition.sessions` + `session_end_mode`：平台场次。`delete` 表示边界销毁实例，
  `ctf_clock` 据此给 `ms_to_destroy`。
- `assignment.timebox_ms` / `deadline_at`：单次派工的时间盒；超时由 watchdog `pause + interrupt`。

## 5. 前沿判定

见 `src/graph/frontier.ts`，全部由结构推导：

- `done` = 已闭环（`to !== null`）；
- `running` = 有活会话在做的意图（看 `assignment.session_open`）；
- `ready` / `available` = 开放 ∧ 未被认领 ∧ `from` 事实全存在 ∧（无需确认或已批准）；
- `blocked` = 其余。

不设冗余状态镜像；`stale_claims` 是"声明着但会话已死"的意图，已按 available 计算。

## 6. 不变量

- **不可变**：fact、mandate 同 id 二次写入被拒绝；更正以新节点 + `supersedes` 表达。
- **引用完整性**：`from / to / evidence / claimed_by / mandate_id / assignment_id / intent_id /
  challenge_id` 必须指向存在实体，否则写入被拒。
- **原子写**：临时文件 → fsync → rename，崩溃不留半写节点。
- **目录锁**：同一 `.alkaid/` 的并发写串行化；跨进程多写者不受支持（见 known-limits）。
- **zod 校验**：读写都过 schema；损坏文件在投影层显式报错，而不是带病展示。
- **事实去重默认关闭**：`ALKAID_DEDUPE_FACTS=1` 才按完全相同的 `title+summary` 去重；
  默认允许同一结论以不同措辞各成一条事实。
- **schema 迁移**：`project.json` 带 `schema_version`，旧版本显式升级；只增加带默认值的可选字段。
