# 数据模型（`.alkaid/`）

Alkaid 的全部领域状态落在**会话工作目录**下的 `<cwd>/.alkaid/`，一文件一节点。`AlkaidEngine` 是唯一写入口；UI 与工具读到的都是只读投影。

共享知识库（KB）**不在** `.alkaid/` 内——它必须活得比单次 engagement 更久，见第 5 节。

## 1. 目录结构

```text
.alkaid/
├── project.json          # { id:'proj', schema_version, origin, authorization, goal, status, deadline_at, counters{...} }
├── handover.json         # 接班快照（单文件，非实体）：{ project_id, frontier[], workers[], notes, updated_at }
├── facts/{goal,fNNN}.json        # 不可变：{ title, summary, doc|null, evidence[], creator, source_intent, created_at }
├── intents/iNNN.json             # { description, doc|null, from[], to|null, confirm, approved, claimed_by, backend, stop_condition }
├── mandates/mNNN.json            # 不可变授权凭证
├── mandate_revocations/mdNNN.json
├── assignments/aNNN.json         # { intent_id, mandate_id, backend, brief, template, timebox_ms, deadline_at, worker_session, status, attempts, resume_of }
├── reports/rNNN.json             # { assignment_id, kind, text, facts[], evidence[] }
├── events/vNNN.json              # { source, dedupe_key, owner_session, status, filter_reason }
├── effects/xNNN.json             # Outbox：{ kind, payload, status, attempts, idempotent }
├── executions/xNNN.json          # { assignment_id, job_ref, command, status, output_cursor, side_effect, result }
├── hints/  workers/  messages/  evidence/  watchdog/
```

## 2. 三层文档（标题 / 摘要 / 正文）

每个 fact 与 intent 都可以带三层，**只有前两层进上下文**：

| 层 | 字段 | 投影到 board | 读取方式 |
|---|---|---|---|
| 标题 | `title`（fact）/ `description`（intent） | 是（截断 160 / 240 字符） | 直接可见 |
| 摘要 | `summary`（fact） | 是（截断 600 字符） | 直接可见 |
| 正文 | `doc` | **否**，只给 `has_doc: true` | `alkaid_doc <id>`（截断 12 000 字符） |

正文用于放「原始输出、确切 payload、越过一行的推理」。指挥官没有文件系统工具，所以 `doc` 是它唯一能拿到深度的通道——也因此它必须由 `alkaid_doc` 按需拉取，而不能随 board 一起下发。

- 事实的 `doc` 只能由产生它的工兵在 `alkaid_worker_report` 的 `facts[].doc` 里写入（fact 不可变，事后不可追加）。**若同一条 title+summary 已被记录，重复上报时带的 `doc` 无处落地，工具会在返回里列出 `docs_dropped`**——这是本层唯一可能丢数据的地方，所以不静默。
- 意图的 `doc` 由指挥官在 `alkaid_reason` 的 `doc` 里写入，单条上限 8 000 字符；派单时会被截断到 4 000 字符随 brief 送给工兵。

## 3. 时间：engagement 死线与工兵时间盒

- `project.deadline_at`：engagement 死线（ISO 瞬时），`alkaid_init` 的 `deadline` 参数写入；`null` 表示未声明，此时 watchog 只报停滞不报超时。
- `assignment.timebox_ms` / `assignment.deadline_at`：单次派工的时间盒与它的绝对死线（`created_at + timebox_ms`），由 `alkaid_spawn` 的 `timebox_ms` 写入。
- board 投影 `time_left_ms` / `overdue`，指挥官据此调整策略；watchdog 在这些时刻发出 `deadline-soon` / `deadline-reached` / `timebox-exceeded` 观测（见 architecture.md §10）。

## 4. brief 持久化与接班

`assignment.brief` 是**指挥官当初的完整交代**，落盘保存（上限 8 000 字符）。它以前只存在于子进程提示词里，导致两件事做不了：

1. **冷接手**：继任工兵看不到前任被要求做什么，于是重复已经失败的做法；
2. **审计**：事后无法回答"当时到底授权/交代了什么"。

现在派单即落盘，`alkaid_peek` 可查，`resume_of` 接手时会把前任的 `brief` 与最后一份报告一并注入继任者的 brief。

`handover.json` 是**接班快照**，由 `alkaid_handover` 写入（`AlkaidEngine.saveHandover`）：`frontier` 是当前开放意图 id，`workers` 是活着的派工 id，`notes` 是出交者认为"图上读不出来"的东西。board 会给摘要（`updated_at` / 开放意图数 / 在跑工兵数 / notes 截断 400 字符），完整快照读文件。

## 5. 记忆的三个来源（`.alkaid/` 之外）

记忆**没有写端**：没有任何工具能往长期记忆里追加内容。三个来源，寿命与写入者各不相同：

| 来源 | 是什么 | 谁写 | 寿命 |
|---|---|---|---|
| `graph` | 本次交战的 fact / intent / report | 引擎（工兵回报 → 事实） | 一次交战 |
| `precedent` | 历史交战的派生索引（origin / goal / fact 标题与摘要） | 运行时在 `init` 与 `handover` 时刷新，**可完全重建** | 长期 |
| `doctrine` | 只读 markdown 语料（人 / 技能包投放） | 人。**模型没有写工具** | 长期 |

```text
<DSH_HOME>/alkaid-doctrine/          # 只读语料，ALKAID_DOCTRINE_ROOT 或行配置 doctrine.root 覆盖
└── kb001-xxx.md                    # 一文件一条：YAML front-matter(id/title/tags) + markdown 正文

<DSH_HOME>/alkaid-engagements.json   # 派生先例索引，ALKAID_INDEX_PATH 覆盖
└── { version, engagements: [{ root, origin, goal, status, created_at, updated_at, facts[], intents[] }] }
```

召唤用 `alkaid_recall`（三种来源统一打分，返回 id + 标题 + 摘要），下钻用 `alkaid_doc`（graph）
或 `alkaid_doctrine`（doctrine）。历史交战只回摘要，正文留在它自己的目录里——**证据不搬家**。

早期版本是"可写知识库 + confidence + 去重 + promote"，整层已删除：一个能被模型不断追加的
意见池，用得越久检索越糊。现在的做法是基座（nvwabase）的模型：记忆等于图，图不可变，
长期复用靠索引与只读教条。


- **原子写**：临时文件 → fsync → rename，进程崩溃不会留下半写节点。
- **跨平台目录锁**：同一 `.alkaid/` 的并发写由目录锁串行化（同进程内以"每 root 只恢复一次"兜底；跨进程多写者不受支持，见已知边界）。KB 目录同理。
- **zod 校验**：每次读取与写入都经 schema 校验，损坏文件在投影层显式报错而不是带病展示。KB 条目例外：单条损坏只被跳过并计入 `scanned`，不会让整个检索失败。

## 7. 前沿（frontier）判定

见 `src/graph/frontier.ts`，全部由结构推导：

- `done` = 已闭环（`to !== null`）；
- `running` = 开放且被认领（`claimed_by !== null`）；
- `ready` / `available` = 开放 ∧ 未被认领 ∧ `from` 事实全存在 ∧（无需确认或已批准）；
- `blocked` = 其余（缺前置事实或待确认）。

状态完全由图结构推导，**不设冗余状态镜像**（Assignment / Execution 例外：二者本就记录执行尝试状态）。

## 8. 不变量

- **不可变**：fact 与 mandate 同 ID 二次写入被拒绝；更正以新节点与关系表达（`doc` 也因此不能事后补写）。
- **引用完整性**：`from / to / evidence / claimed_by / mandate_id / assignment_id / intent_id` 必须指向存在实体，否则写入被拒。
- **schema 迁移**：`project.json` 携带 `schema_version`，旧版本经 `src/domain/migrate.ts` 显式升级后再校验。v1 → v2 只增加**可选带默认值**的字段（`doc` / `deadline_at` / `brief` / `template` / `timebox_ms` / `handover.json`），读取时由 zod 补齐，不重写既有节点。

## CTF 实体（0.8.0）

| 目录 | 实体 | 说明 |
|---|---|---|
| `challenges/` | `chNNN` | 题目：标题（身份）、方向、分值、解出数、公告 flag 格式、附件路径、靶机、状态、`intent_id`、`flag`（从事实复制，不是主副本） |
| `submissions/` | `sbNNN` | 每次交旗尝试：flag 原文、平台判定、闸门档位、第几次、时间 |

`assets/`（资产）与 `constraints/`（操作约束）在 0.6/0.7 引入，同样只增不改。

`ctf-slots.json` 放在交战根下而不是实体目录里：容器租约**会过期**，它不是知识。
