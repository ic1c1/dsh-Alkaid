# dsh-Alkaid · 摇光

> **把智能花在判断上，而不是花在自我约束和记账上。**
> DSH Desktop 的双模式插件：**授权渗透编排** + **CTF 解题工作台**。
>
> ⚠️ 仅限获得明确授权的安全测试、红队评估、CTF 与漏洞赏金。使用者须自行确认授权。

---

## 思路

大多数「让 AI 更放手」的尝试，最后都变成更长的系统提示词：不许越权、记得先侦察、超时就停…… 规则越多，模型的智力越是被消耗在执行纪律上，而不是用在真正难的地方——看懂局面、决定下一步、卡住时换路。

Alkaid 走相反的方向：**该由结构保证的交给结构，该由智能决定的留给模型。**

| 卸下什么 | 交给谁 | 模型因此可以专心 |
|---|---|---|
| 记性 | 事实—意图图（落盘 `.alkaid/`）+ 只读教条 | 判断下一步，不必背历史 |
| 边界 | 不可变 Mandate + 执行前端点比对 | 做决策，不必自证克制 |
| 节奏 | 事件驱动（无定时器、无轮询） | 有新事实才被唤醒 |
| 评判 | 证据与结构化回报 | 下结论，不必自我宣称 |

两个模式共用同一内核，只有语料与工具面不同：渗透模式面向客户边界，CTF 模式面向记分板。**同一个事实—意图图、同一套执行审计、同一套派工与收口。**

## 关键设计

- **授权是前提，不是议题**：提示词第一段写死「已获授权」——不再索要授权证明、不因术语停手、不说教；范围仍由 mandate 硬约束，越界由宿主拒绝。CTF 模式则把 mandate 一次性开到「全部目标 + 全部动作」，因为比赛要求你打自己的靶机。
- **角色结构性互斥**：指挥官没有任何执行工具，工兵没有任何控制工具。隔离靠组合关系，另有结构断言与 `tools.guard` 兜底——提示词只是说明书。
- **授权是凭证，不是语气**：执行前从命令行解析端点、逐一比对 Mandate，越界即拒；范围只可收紧。审计链因此天然完整。
- **判读只看 URL 路径，不扫 body**：读语义 POST 照打；路径既不读也不写的 POST 归 `probe`（只读授权即可，标注副作用未证明）；路径里写着 delete/remove/upload 或 PUT/PATCH/DELETE 才算 `write`。认证按**词元**识别——`nonlogin` 里没有 `login` 这个词，读认证页是 `fetch`，提交凭据才是 `credential`。
- **本地处理不算动作**：解析、脚本、grep、删临时文件归 `local`，不吃授权额度。
- **三层文档**：事实与意图分 `title / summary`（进板子）与 `doc`（不进板子，按需读）。注意力是最稀缺的资源，别用它装档案。
- **记忆没有写端**：只读来源——本次交战的图、人类维护的只读教条、（可选）历史交战派生索引，统一由 `alkaid_recall` 召回，正文用 `alkaid_doc` / `alkaid_doctrine` 下钻。模型自己写的东西进事实并标记来源，不冒充「人类提示」。
- **事实不去重**：同一条横幅看两次是两条事实（第二次探测本身就是信息），标题撞车也绝不吞掉第二个 payload 的正文。
- **覆盖度是算出来的**：资产在交战内登记（去重键程序算，参数值不展开），事实锚定到资产，板子上直接给 `coverage: 31/128` 与未测清单——「我排查过了」从此有分母。
- **约束与收尾**：操作员的「不许」用 `alkaid_constraint` 存成自包含语句，注入工兵 brief 最上方；时间盒到点用 `alkaid_wrapup` 先收尾再收摊，被掐断的尝试仍能把事实写回，每条 assignment 记 `terminal_reason`。
- **报告按需，且需要你点一次批准**：派单或传话遇到「写报告」类内容会停下并弹宿主审批——批准就写，没人批准就只记事实。
- **一个目标一个交战目录**：换单位就换交战，`alkaid_init({directory})` 由宿主创建并切换；CTF 一个赛事一个目录。
- **工兵永远有命令行**：正常走 `alkaid_run` / `alkaid_exec_*`（分类 + 授权 + 记账）；万一没绑上 assignment，本地命令照样能跑（只是不记账），触及目标的命令才必须绑定。
- **工兵钉在派发它的交战上**：子会话按自己的 cwd 找 `.alkaid`，嵌套交战会开错目录；派单时直接把子会话钉到本条派单的交战。
- **多会话规则只有一条**：一个交战同一时刻只有一个指挥官；关掉旧会话再开新的会自动接管。
- **个体可死，工作不断**：brief 落盘，`alkaid_handover` 写接班快照，`resume_of` 接手时连前任的 brief 与最后报告一起交给继任者。
- **时间进入决策**：死线 + 每单时间盒，板子直接给剩余时间；watchdog 提前告警，到点请人拍板而不擅自暂停。

## 两个模式

| | `Alkaid 渗透模式` | `Alkaid CTF 工作台` |
|---|---|---|
| 面向 | 授权渗透 / SRC / 红队 | CTF 竞赛 / 靶场 |
| 编排单位 | 意图（子目标） | 题目（`ch001`，可统计状态与分值） |
| 边界 | 客户范围（mandate，逐命令校验） | 记分板（mandate 全开） |
| 知识 | 人类维护的只读教条 | CTF 语料（纪律 / 六步循环 / 手法库 / 死路库 / 题型索引）+ 本机题库与字典 |
| 收口 | 事实 + 证据 + 覆盖度 | 事实 + 逐字证据 + 交旗台账 |
| 军规 | 27 条（每条都有事故代价） | 一段（比赛纪律，其余按需检索） |

## 功能

**渗透模式指挥官 17 个工具**

| 分组 | 工具 |
|---|---|
| 交战控制 | `alkaid_init` `alkaid_board` `alkaid_reason` `alkaid_spawn` `alkaid_peek` `alkaid_msg` `alkaid_kill` `alkaid_wrapup` `alkaid_tighten` `alkaid_note` `alkaid_capabilities` |
| 判断与校验 | `alkaid_verify` `alkaid_constraint` `alkaid_effect_resolve` |
| 记忆与交接 | `alkaid_fact` `alkaid_doc` `alkaid_handover` `alkaid_recall` `alkaid_doctrine` |

**CTF 模式追加 10 个**：`ctf_init` `ctf_clock` `ctf_challenge` `ctf_flag` `ctf_kb` `ctf_seat` `ctf_slot` `ctf_team` `ctf_tool` `ctf_dict`

**工兵**：`alkaid_worker_report` `alkaid_evidence_add` `alkaid_asset` `alkaid_exec_start` `alkaid_exec_output` `alkaid_exec_stop` `alkaid_run` `alkaid_recall` `alkaid_doctrine`；CTF 工兵追加 `ctf_kb` `ctf_dict` `ctf_tool` 与网页检索/抓取。宿主另注入 fs / fs-search。

**它的边界在哪**：工兵不挂裸 shell，所有执行经 `alkaid_run` 分类、授权、记账；指挥官不执行任何东西。

其它：只读五视图面板（图谱 / 前沿 / 工兵 / 证据 / 报告，路由 `/alkaid/view`，不接受客户端路径、输出脱敏、含死线倒计时）· Windows 本机异步执行 + 可选 Kali（OpenSSH，失败不伪造）· 崩溃恢复与 `unknown` 副作用禁止自动重放 · 受限 watchdog（只能暂停 / 中断 / 请人 / 写报告四种动作）。

## 装与用

```powershell
git clone https://github.com/ic1c1/dsh-Alkaid.git
cd dsh-Alkaid && npm install && npm run build
dsh plugin --profile desktop add "D:\path\to\dsh-Alkaid"
```

重启后预设选择器出现 **「Alkaid 渗透模式」** 与 **「Alkaid CTF 工作台」**。

**渗透**：新建任务 → 选「Alkaid 渗透模式」→ 一句话说清 **目标 + 授权 + 范围**（例：`已获授权测试 192.0.2.20，先侦察再定位可利用点。`）→ 页签「Alkaid」看五视图。默认 `strength: read` 只够侦察；要利用 / 写入，一开始就说明。

**CTF**：新建任务 → 选「Alkaid CTF 工作台」→ `把这场比赛的题都过一遍，先打简单的`。先 `ctf_init` 建赛事，再逐题 `ctf_challenge` 登记，然后一题一工兵推进，交旗走 `ctf_flag`。

## CTF 模式的三个部件

1. **赛事板**：题目是实体（标题 / 方向 / 分值 / 解出数 / 附件 / 靶机 / 状态），`alkaid_board` 每轮给出状态分布、已得分与还挂着的题——「还剩什么」是查询，不是记忆。板子默认精简（fact 只回 id+标题），`since` 只回增量：一次全量是 30–60KB。
2. **交旗闸**：形状检查（长度 / 字符集 / 公告前缀 / 占位符）→ 证据逐字命中 → 尝试档位 40 / 120 / 400 强制停顿 → 入账。`verdict: accepted` 才写事实并把题标记为已解；每次尝试都进台账，赛后能回答「这题为什么交了 N 次」。
3. **语料**：`ctf_kb` 按关键词返回命中行（只读、按需、从不预读）；`ctf_dict` 给字典路径；`ctf_tool` 白名单运行自带工具（解码 / 分诊 / 批量实验 / 常驻会话 / pcap / RSA / flagcheck）。自带六篇我们自己的语料 + 九篇分类型打法手册；题库语料安装在本机 `~/.dsh/alkaid-ctf-kb`，不随包分发。
4. **复核**：`alkaid_spawn({template:'verify'})` 派只读工兵从零复现结论，三档判定 confirmed / inconclusive / falsified。
5. **场次与时钟**：`ctf_init` 可登记 `sessions` / `session_end_mode` / `grace`；`ctf_clock` 回答"能不能开实例 / 能不能提交 / 距离实例销毁还有多久"。平台在场次边界销毁实例时，flag 的有效期短于实例 TTL——"攒着回头交"会白解。
6. **团队护栏**：`ctf_slot observe` 把看不到的占用（队友开的、之前开的）记进账本并计入配额；销毁只许动自己开过的；浏览器同一时刻只给一个工兵。`ctf_team` 记队友在打的题（容器直接拒绝开），槽位账本可跨会话共享且每条带归属（别人的环境不许关），`ctf_seat` 按 `分值×一血÷耗时` 本地排序出脚速线与血线。

## 环境

- Windows：原生执行（cmd.exe），HTTP / PE / 远程目标够用。
- ELF / pwn / 内核：用 WSL2。`wsl -d Alkaid-Ubuntu` 内有 gdb(+gef)、pwntools、z3、ROPgadget、checksec、binwalk、exiftool、seccomp-tools 等，并由 `ctf_tool` 统一调用。

## 参考项目

- [dsh-prism](https://github.com/uf9n1x/dsh-prism) —— 本项目基于它改进，沿用其 MIT 许可与版权声明
- [nvwabase · 女娲基座](https://github.com/N1nEmAn/nvwabase) —— 事实—意图图与分层记忆（本项目按其模型重做了记忆层）
- [sapper-v2](https://github.com/N1nEmAn/sapper-v2) —— 多 Agent 编排思路（三层文档、死线、接班）
- [dsh-pentest](https://github.com/howmp/dsh-pentest) —— DSH bundle 包结构
- [Cairn](https://github.com/oritera/Cairn) —— 给 AI 记历史的思路
- 镜影阁 CTF 工作台 —— CTF 解题工作台的打法、题库与工具集（本项目的 CTF 模式参照其结构）

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 模块布局、工具面、事件运行时、记忆与纪律 |
| [docs/data-model.md](docs/data-model.md) | `.alkaid/` 结构、三层文档、死线、接班、记忆来源 |
| [docs/security.md](docs/security.md) | Mandate 授权模型、执行前校验、凭据脱敏 |
| [docs/usage.md](docs/usage.md) | 上手、恢复、Kali / 审批、教条与召回、死线、模板、CTF 模式 |
| [docs/ctf-mode-design.md](docs/ctf-mode-design.md) | CTF 模式的域模型、工具面、知识层与实施阶段 |
| [docs/audit-2026-11-13-before-ctf.md](docs/audit-2026-11-13-before-ctf.md) | 接入 CTF 前的自审：错误、偏离与修正 |
| [docs/known-limits.md](docs/known-limits.md) | 已知边界、常见问题、环境要求 |

测试：`npm run verify`（类型 + 构建 + 合并 patch + 全部单元/集成测试）。当前版本 **0.10.2**；schema 2，新增实体为纯附加，旧数据直接可读。

## License

MIT，见 [LICENSE](LICENSE)。
