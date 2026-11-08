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

## 5. 共享知识库（`.alkaid/` 之外）

```text
<kb root>/                       # 默认 <DSH_HOME>/alkaid-kb，可用 ALKAID_KB_ROOT 或行配置 kb.root 覆盖
├── .lock                        # 目录锁，写入串行化
└── entries/kbNNN.json           # 一文件一条：{ id, title, description, detail, commands[], tags[], source, confidence, revision, created_at, updated_at }
```

**包内不带任何条目**：这是机制，不是内容。写入受四道过滤，目的是"能沉淀但不堆垃圾"：

| 过滤 | 行为 |
|---|---|
| 完全相同（标题 token 集合 Jaccard ≥ 0.999） | **合并**进已有条目，`revision += 1`，不新建 |
| 近重复（≥ 0.8） | **拒绝写入**，返回 `similar[{id,title,score}]` 与提示，要求 `merge_into` |
| 硬上限 | `detail` 8 000 字符、`commands` 20 条、`tags` 12 个、`description` 400 字符 |
| `confidence` | `proposed` 默认**不进检索结果**，由指挥官 `alkaid_kb_promote` 提升后才会被搜到 |

检索是 **BM25-lite**：IDF（常见词降权）+ tf 饱和 + 长度归一，字段权重 标题 ×3 / tags ×2 / 描述 ×1，正文（前 500 字）只贡献词频、不参与长度归一——否则写得越详细越吃亏。中文 token 同时生成**单字与 bigram**（bigram 权重更高），这样「变体分析」不会命中任何同时含「变/体/分/析」的文本。同等相关性下 `verified` 条目优先于 `tentative`（×1.15）：一条「关于某个话题的会议纪要」不应压过真正回答该话题的条目。返回**摘要级 brief**，正文由 `alkaid_kb_get` 按需读取。`tests/kb/retrieval.spec.ts` 用真实库快照 + 542 条同词噪声锁住这条性质：库变大，命中率不许降。KB 与 single-writer 无关：它是跨 engagement 的共享目录，多会话同时写由目录锁串行化。

## 6. 写保证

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
