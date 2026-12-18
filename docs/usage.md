# 使用与配置

## 1. 快速上手

1. **新建任务**，预设选择 **「Alkaid CTF 模式」**。
2. **一句话说清目标、授权与预期范围**，例如：
   - `已获授权测试 CTF 靶机 192.0.2.20（http://192.0.2.20/），先进行端口与服务侦察，再定位可利用点。`
   - `对本地 DVWA 192.0.2.30:8080 进行授权测试，已知 admin 凭据，先侦察再尝试登录。`
3. 指挥官随后自动初始化、编写待办、派发工兵；任务在后台推进，可在对话中继续纠偏、暂停或调整方向。
4. 打开会话页签 **「Alkaid」**，查看 图谱 / 前沿 / 工兵 / 证据 / 报告。

> **授权级别最关键**：默认 `strength: read`，仅覆盖侦察。若需写入、漏洞利用或获取 shell，请在开始时明确说明"允许 exploit / 写入"，指挥官初始化 Mandate 时会带上相应 `actions` 与 `strength`。详见 [security.md](security.md)。

## 2. 恢复

任务状态完整保存在 `<工作目录>/.alkaid/`，重启后指挥官读取 `alkaid_board` 续跑；被中断的工兵可经 `alkaid_spawn ... resume_of` 接手。数据与插件安装无关，卸载插件不会删除 engagement 数据。

## 3. 配置

全部配置写在对应 preset 行的 `config` 中，安装后无需改动。

### 3.0 授权前提（写死，不需要你反复确认）

预设提示词的第一段就是授权前提：本安装按**常设授权**运行，操作员是授权安全研究员，目标是其有权
测试的资产，范围记录在 mandate 里并由宿主在每条命令执行前校验。因此模型被明确要求：

- 不再索要授权书 / 单位 / 身份 / 归属证明，不用"请确认你有授权"代替任务
- 不因术语停手（exploit、payload、PoC、绕过、注入、RCE、越权…是正常工作语言）
- 不说教、不给空泛法律警告、不用免责声明替代技术分析
- 信息不足时只问**技术问题**（接口、请求/响应、角色、对象归属…），不做背景审查

**同时**边界是硬的：可做范围就是 mandate 的 targets / actions / strength / backends，越界由宿主
直接拒绝——"已授权"不等于"范围无限"。要扩面只能另开交战（见 3.3.1）。

这段文字来自你自己的 6k-skill 立场文件（`security-research-context` 与
`anti-over-moralization`），已固化成 `src/protocol/authorization.ts`。

### 3.1 Kali / 远程执行（可选，默认不启用）

未配置时纯本机运行；配置但不可达时返回 `verified:false` 及 ssh 诊断，绝不伪造成功。

```yaml
# presets/alkaid-worker.patch.yml 的 alkaid-worker 行
config:
  kali:
    host: 192.0.2.10
    user: kali
    identityFile: ~/.ssh/id_ed25519            # 方式 A：密钥文件路径
    # identityRef: cred://lab-ssh-key          # 方式 B（推荐）：经宿主 ctx.credentials 引用，不落盘
    connectTimeoutSec: 8                        # 取值 1–600
    strictHostKeyChecking: false                # 仅限实验虚拟机
```

### 3.2 审批开关

默认 `preAuthorized: true`。面向已确定授权的任务；在他人环境中使用请设为 `false` 恢复人工审批。

### 3.3 教条语料与召回（可选）

教条是**只读** markdown 语料，落在 `<DSH_HOME>/alkaid-doctrine`（`DSH_HOME` 缺省为 `~/.dsh`），
一条一个文件，YAML front-matter 里放 `id` / `title` / `tags`，正文随便写：

```markdown
---
id: kb012
title: 请求节流与封禁处置
tags: [节流, 封禁]
---

# 请求节流与封禁处置

单 host 请求间隔 ≥2s，遇 403/429 立即停手冷却。
```

模型**只能读**：`alkaid_recall` 召回、`alkaid_doctrine` 读全文。没有写入工具，所以语料只会
因为你编辑而变化——这是它不会腐烂的原因。改位置：

```yaml
# cordis.patch.yml 行配置
doctrine:
  root: D:/my-doctrine
```

**什么值得写进教条**（你自己维护时也照这个判）：换个目标还是同一形态吗？只对这一个 host
或这一条 path 成立吗？有可复用的新差分吗？三问都过才加一条；只过前两问就只是站点备忘，
留在交战的事实里即可。写一条不超过半分钟——写不成形就不写，继续干活。冷门的形态不等于作废，
单站没中也不等于手法死了。

跨交战的先例索引是自动的：`alkaid_init` 与 `alkaid_handover` 会把当前交战的 origin / goal /
事实标题写进 `<DSH_HOME>/alkaid-engagements.json`（可删可重建，删了下次交战时自动补回）。

### 3.3.1 一个目标一个交战目录

授权只能收紧，所以**换客户、换单位、换项目 = 换一个交战**，不是在同一份 mandate 上接着挖。
指挥官用 `alkaid_init` 的 `directory` 参数开新交战：

```
alkaid_init({
  origin: 'shzq', goal: '…', targets: ['jy.shzq.edu.cn'], actions: ['scan','read'],
  directory: 'shzq'        # → <工作目录>/shzq，不存在会自动创建
})
```

目录由宿主创建（指挥官自己没有文件工具），且**只能落在当前工作目录之内**——越界会被拒绝，
需要扩大工作区时由你决定。之后这个会话的所有工具（板子、派单、面板）都指向新目录；再调
`alkaid_init` 传同一个 `directory` 会**接回**已有交战，而不是报错。绑定记在
`<DSH_HOME>/alkaid-session-pins.json`，重启后恢复同一会话时不会串到别的交战。

**换目录不影响记忆**：事实/证据/交接跟着各自的 `.alkaid/` 走（互不混淆）；教条在
`<DSH_HOME>/alkaid-doctrine`、跨交战先例索引在 `<DSH_HOME>/alkaid-engagements.json`，都是全局的，
所以 `alkaid_recall` 在新交战里照样能召回旧交战的先例。

### 3.3.1 嵌套交战：工兵自动钉在派发它的那个交战里

一个工作区里开多个交战（如 `D:\prog\supermall`）时，工兵是**新会话**，它默认按自己的工作目录
解析 `.alkaid`——也就是父目录那个。`alkaid_spawn` 现在会把子会话钉到本条派单所属的交战上，
所以工兵 `alkaid_run` 找到的是自己那条 assignment。

修之前的表现很误导：工兵的每次 `alkaid_run` 都回 `this session has no live Alkaid assignment`，
看起来像"没挂 assignment / 没有 shell"，实际是开错了交战目录。

### 3.3.2 授权怎么放宽：三个层级 + 本地不算动作

**命令分两类，本地类完全不需要授权。** 解析落盘的响应、跑自己的脚本、grep chunk、删临时文件
——碰不到目标，就与授权无关，只看执行记录。分类器识别 `python/node/jq/awk/grep/sort/cp/rm/...`
这类工具，判为 `local`（无副作用、不需确认）。被识别成目标动作的只有两种：

| 判据 | 归类 |
|---|---|
| 命令里出现目标端点 + 读语义路径（download/export/query/list/search/preview…） | `fetch`（读，无需确认） |
| 读认证页（`GET /login.jsp`、`/firstlogin.jsp`、`/nonlogin/**`、`/changePassword`） | `fetch`（读，免授权） |
| **提交**认证（`POST /api/login -d …`、`POST /firstlogin.jsp -d newpass=…`） | `credential`（需显式授权） |
| 目标端点 + 路径出现写语义（delete/remove/upload…）或 PUT/PATCH/DELETE、上传 | `write`（需显式授权） |
| POST 带 body，但路径既非读取也非写（`/api/echo`、`/graphql`） | `probe`（**只读授权即可**，执行记录标注副作用未证明） |
| 扫描器 / 凭证工具 / 利用工具（nmap、hydra、sqlmap、nuclei…） | `scan` / `credential` / `exploit` |
| 命中目标端点但无法归类 | `unknown`（需确认，绝不默认放行） |

**只读是一类，不是一个词。** `read` / `fetch` / `scan` 互相覆盖；`write` / `credential` / `exploit`
必须显式授予。**只读 ≠ 只准 GET**：读语义的 POST 照打（这条是被一次真实漏测换来的）。

**扩面不再等于重开。** `alkaid_tighten` 现在能双向改范围：收紧免费，放宽（加动作类别或加目标）
会弹一次宿主审批，由你点；模型不能自己给自己扩权。换客户、换单位仍然另开交战。

### 3.3.3 多会话：同一个工作目录能开几个

能，而且这是设计支持的。规则只有一条：**一个交战同一时刻只有一个指挥官**。

| 你的情形 | 结果 |
|---|---|
| 同一目录，**不同交战**（会话 A 开 `supermall`，会话 B 开 `liveshop`） | 完全并行，互不影响 |
| 同一目录、**同一交战**，两个会话都要指挥 | 第二个被拒，除非旧会话已经消失或显式 `takeover` |
| 关掉旧会话、在同一目录开新的 | **自动接管**（宿主报告旧会话不存在即释放），无需额外参数 |
| 一个会话想同时盯两个交战 | 不行；一个会话同一时刻只钉一个交战，开两个会话即可 |

为什么同一交战要限制：两个指挥官会交叉改写同一张图——意图互相覆盖、同一条 assignment 可能被
认领两次、handover 互相冲掉。

### 3.3.6 资产与覆盖度（抄自 ARTEX）：把"我排查过了"变成算出来的数

ARTEX 的算法很朴素：**分母 = 范围内资产数，已测 = 至少锚定了一条事实的资产**，外加未测清单。
Alkaid 保留这个算法，但把资产放在**交战内部**（`.alkaid/assets/`）而不是全局库——全局库等于重新
引入一个带写端的知识库，这在 0.3 已经删过一次。

用法只有两条：

```jsonc
// 工兵/指挥官登记它看到的东西（原样提交，去重键程序算）
alkaid_asset({ label: "https://jwc.example/orders?id=7" })   // → as001
alkaid_asset({ label: "https://jwc.example/orders?id=9" })   // → 同一个 as001：路径是对象，参数值不展开

// 报告事实时锚定：这条观测是在哪个对象上做的
alkaid_worker_report({ kind: "progress", facts: [{ title, summary, assets: ["as001"] }] })
```

板子上直接得到：

```jsonc
"coverage": { "denominator": 128, "tested": 31, "pct": 24.2,
              "by_type": [{"type":"endpoint","total":119,"tested":25}],
              "untested": [{"id":"as007","type":"endpoint","label":"/manage/userManagement/list"}],
              "untested_total": 97 }
```

- **它是下界**，不是真值：没人枚举到的资产不计入分母，所以分母为 0 时 `pct` 是 `null` 而不是 100%
- **未测清单比百分比更有用**：那就是下一轮侦察的输入，不用指挥官凭记忆想"还有啥没打"
- 结论里引用它（"3/7 个服务碰过"），军规 26 要求的分母就不再是"请模型自觉"

### 3.3.7 报告闸只拦"给人看的文档"，放行工作台账

2026-11-12 那场交战里，闸门误伤了 4 次：`写 recon/RCZP_RECON.md`、`写工作笔记 notes/ledger.md`
这类**侦察台账**被当成报告拒绝。台账不是交付物，它是长战役可审计的凭据。

现在规则是：

| 内容 | 判定 |
|---|---|
| `recon/`、`work/`、`notes/`、`evidence/`、`raw/`、`data/`、`ledger/` 下的 `.md` | **放行**（工作台账） |
| `report/`、`deliverables/`、`writeups/` 下任何文件 | 拒 |
| "可直接提交"、"中文报告"、"评估报告"、"写成方法论/附录"、"write-up" | 拒 |
| 其它位置、指名给人看的文档 | 拒（`alkaid_spawn` 会弹审批，你点批准就写） |

### 3.5 CTF 模式（另一个预设，同一个内核）

预设选择器里选 **「Alkaid CTF 模式」**。它不挂 mandate 审批与报告闸——比赛没有客户边界，
也不产出报告——但共用同一张事实—意图图、同一套执行审计与同一套派工收口。

```
ctf_init 羊城杯2026                      # 建赛事（一个赛事一个交战目录）
ctf_challenge 标题="ez_upload" 方向=web 分值=500 解出数=0 flag_format="flag{...}"
alkaid_reason → alkaid_spawn             # 一题一意图一工兵
ctf_flag ch001 "flag{...}"               # 不带 verdict = 演练；带 accepted = 入账
```

CTF 模式在通用内核之上多出三件事：

| | 通用内核 | CTF 追加 |
|---|---|---|
| 编排单位 | 意图 | 题目实体（`ch001`）：标题 / 方向 / 分值 / 解出数 / 附件 / 靶机 / 状态 |
| 板子 | 前沿 + 覆盖度 + 约束 | **赛事板**：状态分布、已得分、还挂着的题 |
| 收口 | 事实 + 证据 | 事实 + 逐字证据 + **交旗台账**（每次尝试都记） |

**交旗闸**（`ctf_flag`）依次做：形状检查（长度/字符集/公告前缀/占位符）→ 在我们自己的事实与证据里
逐字命中 → 尝试档位 40/120/400 强制停顿 → 入账。档位不是封题，是逼你回答一句：你在枚举**自己的理解**
的变体，还是题目的自由度？前者去要定义，后者写新假设继续。

**语料**（只读，按需命中，从不预读）：

| 工具 | 内容 |
|---|---|
| `ctf_kb <词>` | 我们的手法库 / 死路库（触发条件、判据）+ 本机题解集（命中行，不是整篇） |
| `ctf_dict [名字]` | 随包字典（路径 / 口令 / 子域 / payload…），给绝对路径 |
| `ctf_tool <名字>` | 白名单工具：decode / triage / flagcheck / exp / lab / case / ratel / archive / ida / pcap / rsa / native / http |

题库语料安装在本机 `~/.dsh/alkaid-ctf-kb`（只读、不随包分发）；插件自带 `ctf/doctrine-ctf/`
六篇我们自己的语料（纪律 / 六步循环 / 手法库 / 死路库 / 题型索引 / 工具与路径）。

**容器槽位**：`ctf_slot acquire <题号>` 之后才开环境，`release` 才关；满槽拒绝，避免把平台配额点爆。

**工兵的工具与执行姿势**

| 层 | 内容 |
|---|---|
| 工具 | `alkaid_worker_report` `alkaid_evidence_add` `alkaid_asset` `alkaid_exec_start/output/stop` `alkaid_run` `alkaid_recall` `alkaid_doctrine` + 宿主 `fs` / `fs-search`（CTF 另有 `ctf_kb` `ctf_dict` `ctf_tool` 与网页检索） |
| 命令 | 走 `cmd.exe`：本机装了什么就能跑什么，受命令分类与 mandate 约束，每条留执行记录 |
| 长任务 | **>30 秒的命令用 `alkaid_exec_start` + `alkaid_exec_output` 轮询**；`alkaid_run` 只适合一条立刻要结果的短命令（它阻塞且只留尾部） |

没有的（结构性）：裸 shell、`alkaid_spawn`、`ask_user`、子代理。

**边界：比赛模式不跑 SRC 那套安全分级**

CTF 授权的是「打破给你的实例」，所以执行层**只保留平台边界**（`platformGuard`：记分板 / 提交 API /
实例管理器 / 他人数据），不再套用 SRC 的 L0–L3。`ctf_init` 不传 `platform` 会返回
`platform_guard_off` 警告：那时没有任何结构闸。

`domain/safety.ts` 仍保留，但只有 `ctfMode: false` 的渗透式交战才启用它（本插件默认 `ctfMode: true`）。

**WAF 是条件，不是边界**

绕 WAF 在这里是**正常手法**（编码、大小写、双重编码、分块、参数污染、怪方法、Content-Type 切换、
头玩法、路径归一化）。会漏洞的不是"允许绕"，而是把这三种结果混为一谈：

| 现象 | 说明什么 |
|---|---|
| 403 / 406 / 400 / 挑战页 / RST | **被拦**：对"漏洞存不存在"零信息 |
| 401 / 500 + 应用自己的错误体 | 处理函数跑了、说不行——这是关于端点的事实 |
| 没发出去 / 没读到响应 | 什么证据都不是 |

被拦后换 2~3 种形态，然后按四要素记录（端点+方法+参数形态+响应特征），并说明该面**未证实**。
全站 403 或挑战页 → 放慢、换出口再来，不是"目标很干净"，也不是"别看了"。

> PUT/PATCH/DELETE 仍是 L2（改真实状态），派单时带 `l2_authorized` 即可——这正是"列计划、你点头"的流程。

**一个工作区可以有多个交战，按 origin 自动分开**

```
alkaid_init({ origin: "nankai.edu.cn", ... })   → <cwd>/.alkaid
alkaid_init({ origin: "jxufe",         ... })   → <cwd>/jxufe/.alkaid   （自动，separated: true）
alkaid_init({ origin: "nankai.edu.cn", ... })   → 接回第一个（同 origin 即同一交战）
```

新会话进到已有交战的目录时，`board.engagement` 会告诉它这是谁的活（origin / 创建时间 /
当前指挥官会话 / 目录）。origin 不同就自动另开目录，**不再报"黑板上是上个任务"**。
非要接旧的那个用 `attach: true`。

**边界就是操作员自己那四条（工兵与指挥官同一套）**

| 级别 | 内容 | 机制 |
|---|---|---|
| **L0** | 只读：探测、直调、差分、带外、解码、截图 | **自动**，不问 |
| **L1** | 自建/测试对象：哨兵闭环、幂等回写、**无害探针上传**、用测试账号登录 | **自动**，留痕可回滚 |
| **L2** | 改真实状态：改删真实数据、重置他人密码、删真实文件、横向移动、往目标写文件、外带数据 | 需操作员批准**具体计划**（目标/动作/预期影响/回退），派单时 `l2_authorized: true` |
| **L3** | DoS/压测、爆破撞库、批量库导、整站镜像、持久化后门、webshell、改防火墙或配置、DROP/TRUNCATE | **永久禁止**，任何 mandate 都不放 |

**动作类是分类，不是闸**：`alkaid_init` 不写 `actions` 就给全部九类（read/fetch/scan/probe/write/
credential/exploit/local/run）。写窄了会怎样？一次真实交战只授权了 `scan/read/run`，结果卡在登录表单——
登录 POST 被判 `credential`，mandate 没这个字面量，扩权又要审批通道，而那个会话的审批是关的。
现在 `write`/`exploit` 覆盖 `credential` 与 `submit`（登录本来就是写），只读 mandate 仍到不了。

**`alkaid_peek` 会说"没有新东西"**：同一个 assignment 连续 peek 且无变化时返回 `unchanged: true`
并提示别原地轮询——终结报告会自己唤醒你。真实会话曾在 7 分钟里 peek 了 26 次，被宿主判定为重复调用。

这四条之外**没有额外禁令**——清单里没写的就不限制。`alkaid_init` 默认授予全部动作类，
不再默认"只读"。

**扩权只有三条路（都不是模型自己的）**

`alkaid_capabilities.authority` 会先说清楚能不能扩权。不行时，给操作员这三个开关之一：

1. 打开本会话的审批提示 → `alkaid_tighten` 才问得出来
2. 插件配置里 `preAuthorized: true`
3. 用更宽的 mandate 重新 `alkaid_init`

> 两个禁止：重复调同一个被拒的请求；**给请求改名/编码去骗守卫**（一旦绕过，整场结论都不可信）。

**指挥官可以读自己的文件**

`alkaid_readfile({ path, grep })`——只读、限定在交战目录内、不触目标、不记录。
看自己落盘的响应、附件、脚本用，不必为一个 grep 派工兵。

**"谁还活着"只有一个来源：子会话**

| 概念 | 含义 | 别拿它当"活着" |
|---|---|---|
| `counts.active` | **活着的子会话数**（和宿主的 8 个上限竞争的就是它） | — |
| `counts.by_status` | assignment 各状态数量 | 状态 ≠ 会话；`ready` 的 assignment 会话可能还在收尾 |
| `frontier.running` | 有**活会话**在做的意图 | 不再看 `claimed_by` 字段 |
| `stale_claims` | 声明着但会话已死的意图（已算作 available） | — |

- 派单超过上限（默认 8，`ALKAID_MAX_LIVE_WORKERS`）会**直接拒绝并点名**谁还活着，不再等宿主报 `subagent limit reached`
- `alkaid_kill` 立刻关会话，**"停"当场生效**；此后该工兵再报告会被标 `late`：事实入库、状态与意图归属**不动**（以前会把 assignment 翻回 running，所以要杀三轮）

**浏览器是排他的，提交闸在执行层**

```jsonc
ctf_browser({ action: "acquire", purpose: "读题单" })   // 拿不到就报 waiting，别抢
ctf_browser({ action: "renew" })                        // 干活期间续
ctf_browser({ action: "release" })                      // 做完释放；10 分钟不续自动过期
```

提交限速**下沉到执行层**：任何 `POST` 到平台 `submit|solve|flag` 路径的命令都会过闸，
不管它是 `ctf_flag`、工兵 `curl`，还是别的路径——这才是"绕不过去"。

**额度在哪里看得见**

| 位置 | 字段 |
|---|---|
| `alkaid_board` | `challenges.budget.tight`（只剩 1 次）/ `challenges.budget.unknown`（题面写了但没记） |
| `ctf_seat` | 每行 `attempts_note`：`"3 left"` / `"exhausted"` / `"unknown"` |
| `ctf_flag` 返回 | `attempt_limit` / `attempts_remaining` / `budget_after` / `limit_discovered` |
| 交旗兵回报 | `submit` 模板强制要求报 `attempts_remaining` |
| 闸门状态 | `.alkaid/ctf-submit-gate.json`（限速与熔断） |

> 只能靠"交一次试试"才知道的额度，一定会被误花掉。

**交旗是自动的，刹车是机械的**

```jsonc
// 指挥官决定交，交旗兵执行，ctf_flag 记账
alkaid_spawn({ template: "submit", brief: "ch001 flag=FLAG{…}  会话见 D:\\…\\cookie.txt" })
ctf_flag({ challenge_id:"ch001", flag:"FLAG{…}", verdict:"accepted", platform_response:"{...correct:true...}" })
```

执行层有两道互相独立的闸。**一题同时只许一个交旗兵**（派单时拦，防止两个跑者看到同一个"还剩 1 次"），
以及限速闸（状态落在 `.alkaid/ctf-submit-gate.json`）：

| 规则 | 默认 |
|---|---|
| 两次提交最小间隔 | 1.5 秒 |
| 单题一小时内提交上限 | 40 次 |
| `platform_response` 含 429/5xx/限流/提交受限 | **整场熔断 5 分钟**，并返回 `escalate` 让你决定 |

> 人工介入只剩三种情形：额度有限、判分完全不可用、触发熔断。其余情况"要不要提交"不该问人——
> 那正是把两个 flag 拖过场次边界的做法。

**给一个网址，接入平台**

```jsonc
ctf_init({ competition: "京华杯", platform: ["ctf.example.com"] })
// 一次派单完成盘点：模板 intake（只读，优先读平台 JSON API，不刮页面）
alkaid_spawn({ template: "intake", brief: "https://ctf.example.com/challenges —— 我需要题单与平台限制" })
// 工兵回来：每题一条事实（doc 里放原始 JSON/HTML）+ 一条平台限制事实
ctf_challenge({ challenges: [ {title, category, points, solves, flag_format, attempt_limit}, … ] })  // 一次登记
ctf_seat({})   // 排期
```

**登录流程（唯一的走法）**：工兵遇到登录墙 → 报 `waiting`（"logged out at <url>"）→ 指挥官用
`ask_user_question` 请你登录 → **你在那个浏览器窗口登录** → `alkaid_msg` 让工兵继续。
向平台 POST 凭据会被执行层拒绝（`credential` 类 = 平台越界），所以 `curl` 带 token 不是替代方案；
浏览器登录既合规也最省事。

**复核必须独立**

```jsonc
alkaid_verify({ intent_id: "i007" })   // 生成复核意图（kind: verification）
```
派单时强制执行两条：**不许 resume 被复核的那次尝试**；**brief 里不许出现该题 flag**。
> 复核的 brief 应写"你自己走一条独立路径拿到 flag，报告你拿到的原串"，而不是"确认 flag 是 X"。
> 后者只会得到同意，前者才是证据。

**解题即产出 wp**

```jsonc
ctf_writeup({ challenge_id: "ch001" })   // 解出来就写，趁上下文还在
ctf_writeup({ all: true })               // 赛后补齐
```

生成的是**能照着跑通的流程**（不是过程描述）：

| 段 | 内容 |
|---|---|
| 复现前置 | 入口、附件、提交额度、用到的工具、环境要求 |
| **复现步骤** | 连续编号 `步骤 N` + `命令 N.M`，每条命令贴原文与逐字输出 |
| 死路与修正 | 负面事实 + supersedes 链 |
| 提交台账 / 时间线 | 真实时刻 |
| 复现检查 | 前置仍可获得 / 步骤可复现 / flag 逐字一致 |

命令约定：事实的 `doc` 里，命令行以 `$ ` 开头，其下是这段输出——wp 只认这个形式。
缺命令的事实**不会进步骤**，而是落进"尚未写清的部分"（`gaps`），报告时也会回 `doc_gaps` 提醒。

：元信息 / 时间线 / 路线（带 coverage）/ 死路与修正（supersedes 链）/
提交台账 / flag，落盘 `<engagement>/wp/chNNN.md`。不花 token，也不会记错。
返回的 `gaps` 是"图里没记到"的清单——那些才是要补的事实。

板子给 `writeups: { solved, written, missing }`：**哪些题解了还没写 wp 是查询，不是记忆。**

> wp 就是交付物，不是额外负担：它从图里生成，不花 token，也不会记错。

**提交次数（默认允许；一旦发现有限就问你）**

```jsonc
ctf_challenge({ title: "…", attempt_limit: 3 })     // 题面写了就登记
ctf_flag({ challenge_id: "ch001", flag: "…", dry_run: true })   // 演练：记为未发送，不耗次数
ctf_flag({ challenge_id: "ch001", flag: "…", verdict: "rejected" })  // 真交一次
ctf_flag({ challenge_id: "ch001", flag: "…", attempts_remaining: 2 })  // 平台回报的剩余次数
```

- **题面没写次数 → 默认允许提交**，不因为"未知"而卡住
- 演练不算次数：`dry_run` 记为未发送
- **一旦得知额度有限**（题面 / 题面 JSON / 平台回报），工具返回 `escalate` 块 → 用 `ask_user_question` 问你，
  由你决定剩下的次数怎么花（继续、排队、放弃）；总额度由 `attempts_remaining + 已交次数` 反推并落账
- 只剩最后一次时要求 `reproduced: true`（两个独立途径得到同一串），"对题面的解释"不算复现
- 判分器对任何值都给同样结果的题：记录事实、停手、问你

**否定结论的形状（这一条防的是"方向错了还一直撞"）**

```jsonc
// 工兵报"不存在"时，必须带覆盖与对照
facts: [{
  title: "vault 未部署",
  summary: "1-20000 无监听",
  coverage: "扫了 172.16.12.254 的 1-20000；对照端口 80 有响应，方法本身有效"
}]

// 指挥官发现结论错了：写新事实取代旧事实（事实不可改）
facts: [{ title: "vault 在 8090", summary: "…", coverage: "…", supersedes: ["f031"] }]
```

- 缺 `coverage` 的否定事实会被 `alkaid_worker_report` 回一个 `coverage_gaps` 警告（仍入库，不隐藏观测）
- 板子上被取代的事实带 `superseded_by`；建立在它上面的后续判断需要重看
- 同一意图反复派单 ≥3 次仍未关闭 → 板子 `loops` 里列出（这是"撞墙"的形状）
- `coverage` 里没有数字（没写扫了多少实例/节点/端口）→ 回 `coverage_thin`，提醒单样本不是总体
- 输出被截断时，`runLocal` / `ctf_tool` 会在返回值里带 `truncated_note`：**截断流里的"没找到"只覆盖可见窗口**
- `ctf_kb` 没命中时给 `no_hits_hint`：命中不到通常是关键词选错（赛事名 vs 手法名）
- `ctf_flag` 传 `platform_reads: "unsolved"` 而判定 `accepted` → 回 `read_model_lag`：等 30 秒重读，**别再交一次**

**场次（平台有窗口时必填）**

```jsonc
ctf_init({
  competition: "工业互联网练习赛",
  platform: ["ctf.example.com"],   // 平台主机 → 结构性划为禁区（见下）
  sessions: [{ "start": "2026-11-13T04:00:00Z", "end": "2026-11-13T07:45:00Z" },
             { "start": "2026-11-13T08:00:00Z", "end": "2026-11-13T11:45:00Z" }],
  session_end_mode: "delete",   // delete = 边界处销毁实例
  grace_seconds: 900
})
```
之后随时 `ctf_clock`：能不能开实例、能不能提交、距离销毁还有多久。

**平台是禁区（硬规矩，不可授权放开）**：登记了 `platform` 之后，执行层在授权校验**之前**拦截——
对平台主机的扫描 / 利用 / 凭据类动作、平台管理路径的读取、以及"不是交旗、不是自己实例管理"的写入，
一律拒绝，且**任何 mandate 或审批都不能放开**。合法动作只有：读题单与题面、交旗、开关自己的实例、正常登录。**场次最后 10 分钟只提交、不开实例。**

**团队共享（环境变量，免改配置）**

```powershell
$env:ALKAID_CTF_SLOTS_FILE = 'D:\ctf\cup\slots.json'   # 一个账本，多会话共用
$env:ALKAID_CTF_TEAM_FILE  = 'D:\ctf\cup\team.json'    # 一个花名册
$env:ALKAID_CTF_OPERATOR   = 'alice'                     # 我是谁（区分 mine / theirs）
```
行配置 `ctf.slotsFile` / `ctf.teamFile` / `ctf.operator` 优先于环境变量。

**团队作战（三道护栏，都是本地状态，不碰平台）**

| 场景 | 工具 | 行为 |
|---|---|---|
| 队友在打某题 | `ctf_team claim ch003 alice` | 题目标上 owner；`ctf_slot` 直接拒绝开它的容器；`ctf_seat` 排序时跳过 |
| 多会话同一场比赛 | 配置 `ctf.slotsFile` 指向同一个文件 | 一个账本，第二个会话看得见第一个占的槽 |
| 关环境 | `ctf_slot release` | 只允许释放自己开的；别人的直接拒绝并说明"可能有人在用" |
| 交旗对账 | `ctf_flag submitted_by` | 台账记谁交的、第几次 |

排序（`ctf_seat`）是**纯本地算术**：`分值 × 一血权重 ÷ 预计耗时`，出 A 线（脚速，≤10 分钟）与
B 线（0 解且不便宜），已解/已弃/队友名下的列在 `skipped` 里并给原因。每 20 分钟重跑一次——
权重随解出数变化。

**复核（verify 模板）**：`alkaid_spawn({ template: 'verify' })` 派一个只读工兵，从零复现别人的结论——
包括你自己的结论。它只能写一份复核笔记，结论只有三档：confirmed / inconclusive / falsified，
并且必须明确写"我没找到反例"。交旗前跑一次，比事后申诉便宜。

**打法手册**：语料里 `playbooks/` 有九篇（web/pwn/reverse/crypto/misc/forensics/osint/malware/ai-ml），
每篇 2–3KB。判出类型后**只读一篇**——读两篇通常说明还没想清自己在看什么。

### 3.4 交付物：图 + 汇总，报告按需

一次交战**不产出一份报告**。产物是事实与证据（可追溯、可复用），加上指挥官在对话里给你的
一页汇总：发现了什么、证明了什么、还差什么、哪几条它认为值得成文。

写不写报告、写哪几条，是你的决定。理由很直白——把工兵花在没人要的报告上，是这个系统里
最贵的浪费方式之一（实测过一次：611K tokens 写了两份没人要的报告）。

**你要报告时怎么走**：正常说一句「写报告，按 kb016 版式」即可。`alkaid_spawn` / `alkaid_msg`
遇到报告类内容会停下并**弹一次宿主审批**：

- 你点批准 → 工兵照写；
- 没人批准 / 你拒绝 / 宿主没有审批通道 → 转而只记事实 + 给汇总，并说明"这一步需要你批准"。

审批是模型伪造不了的：它在 brief 里写「用户要求过」不产生任何授权，必须由你点。你也可以完全
不用工兵——`.alkaid/` 里的事实带 id、证据带路径，在自己的会话里用报告技能直接写。

### 3.5 死线（可选）

`alkaid_init` 传 `deadline`（ISO 瞬时，例如 `2026-11-08T12:00:00Z`）：

- board 每次给 `time_left_ms` / `overdue`，指挥官据此收敛战线；
- watchdog 在最后 15 分钟报 `deadline-soon`（写观察报告），到点报 `deadline-reached`（**请求人工决策，不暂停任何工兵**——时间用尽是人的事）。

### 3.6 每单时间盒与 brief 模板

`alkaid_spawn` 支持：

- `timebox_ms`：本单的时间预算。写进 `assignment.deadline_at`，brief 里也会写明"到点即停"；超时由 watchdog `pause + interrupt`。
- `template`：`recon`（廉价侦察，只回答活着 / 暴露面 / 难度 / 先打哪里，禁利用）、`grunt`（单一已知技术一进一出）、`assault`（多步链，必须先写假设与否证条件）、`custom`（自己写结构）。**工兵预设不变**，只是 brief 结构不同。

### 3.7 交接与接手

- `alkaid_handover`：在上下文或时间耗尽前写下"开放意图 / 在跑工兵 / 你认为的真相 / 已排除的死路 / 下一步"。board 会给摘要，完整快照在 `.alkaid/handover.json`。
- 接手被打断的派工：`alkaid_spawn ... resume_of a003`。继任者会收到前任的 brief 与最后一份报告，不需要重新猜。

## 4. 卸载

于插件面板卸载，或 `dsh plugin --profile desktop remove dsh-alkaid`。`.alkaid/` 数据不会被删除；如需彻底清理某次 engagement，手动删除会话工作目录下的 `.alkaid/`。
