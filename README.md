# dsh-Alkaid · 摇光

> **让智能体把智力花在判断上，而不是花在自我约束和记账上。**
> DSH Desktop 的授权渗透 / 红队编排模式。
>
> ⚠️ 仅限获得明确书面授权的安全测试、红队评估、CTF 与漏洞赏金。使用者须自行确认授权。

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

这就是「更完全的激发智能体的灵魂」在这个项目里的含义：**不是放任它乱来，而是把它从「记账员 + 自我约束者」两个岗位上解放出来，只当决策者。**

## 关键设计

- **授权是前提，不是议题**：提示词第一段就写死「已获授权」——不再索要授权证明、不因术语停手、不说教；范围仍由 mandate 硬约束，越界由宿主拒绝。
- **角色结构性互斥**：指挥官（`alkaid`）没有任何执行工具，工兵（`alkaid-worker`）没有任何控制工具。隔离靠组合关系，另有结构断言与 `tools.guard` 兜底——提示词只是说明书。
- **授权是凭证，不是语气**：执行前从命令行解析端点、逐一比对 Mandate，越界即拒；范围只可收紧。审计链因此天然完整。
- **三层文档**：事实与意图分 `title / summary`（进板子）与 `doc`（不进板子，`alkaid_doc` 按需读）。注意力是最稀缺的资源，别用它装档案。
- **记忆没有写端**：三种只读来源——本次交战的图、历史交战的派生索引、人类维护的只读教条——统一由 `alkaid_recall` 召回，正文用 `alkaid_doc` / `alkaid_doctrine` 下钻。没有"让 AI 自己往库里写"的通道，所以用得再久也不会被自己的旧结论带偏。
- **一个目标一个交战目录**：换单位就换交战（授权只收不放），`alkaid_init({directory})` 由宿主创建目录并切换会话，指挥官不需要文件权限，你也不用手动建文件夹。
- **报告按需，且需要你点一次批准**：`alkaid_spawn` / `alkaid_msg` 遇到「写报告」类内容会停下并弹宿主审批——你批准就写，没人批准就只记事实。审批模型伪造不了。
- **认证页 ≠ 认证提交**：`/nonlogin/**`、`/firstlogin.jsp` 这类按**词元**识别（`nonlogin` 里没有 `login` 这个词），读页面是 `fetch`（免授权），提交凭据/改密才是 `credential`（需显式授权）。
- **只读 ≠ 只准 GET**：读语义 POST 照打；路径既不读也不写的 POST 归 `probe`（只读授权即可，标注副作用未证明）；只有路径里写着 delete/remove/upload 或 PUT/PATCH/DELETE 才算 `write`。判读只看 **URL 路径**，不扫 body——否则 body 里一个 `search=1` 就能把删除伪装成读。
- **只读就是只读，但不等于只准 GET**：读语义的 POST（download/export/query/list/preview）照打；`read` / `fetch` / `scan` 属同一授权概念。**本地处理（解析、脚本、grep、删临时文件）根本不算动作**，不吃授权额度。
- **扩面不用重开**：`alkaid_tighten` 收紧免费、放宽弹一次你的审批——模型不能自己扩权。
- **工兵开在交战目录里**：与 dsh-prism（`.prism/` 在 cwd）和 nvwabase（tmux 窗口开在项目目录）同一不变量——`alkaid_spawn` 把交战目录作为 cwd 交给宿主，工兵自己就在对的交战里，不靠推断。
- **工兵永远有命令行**：正常走 `alkaid_run` / `alkaid_exec_*`（分类+授权+记账）；万一没绑上 assignment，本地命令照样能跑（只是不记账），触及目标的命令才必须绑定——两次事故的根因都是"拿不到命令行"，不是"绕路"。
- **工兵钉在派发它的交战上**：子会话默认按自己的 cwd 找 `.alkaid`，嵌套交战会开错目录；`alkaid_spawn` 现在直接把子会话钉到本条派单的交战。
- **约束与收尾（抄自 ARTEX）**：操作员的「不许」用 `alkaid_constraint` 存成自包含语句，注入到工兵 brief 的最上方；时间盒到点用 `alkaid_wrapup` 先收尾再收摊，被掐断的尝试仍能把事实写回。每条 assignment 都记 `terminal_reason`。
- **覆盖度是算出来的（抄自 ARTEX）**：资产在交战内登记（去重键程序算，参数值不展开），事实锚定到资产，板子上直接给 `coverage: 31/128` 与未测清单——"我排查过了"从此有分母。
- **多会话规则只有一条**：一个交战同一时刻只有一个指挥官。不同交战可在同一目录并行；关掉旧会话再开新的会自动接管，不需要额外动作。
- **个体可死，工作不断**：指挥官交代的 brief 落盘，`alkaid_handover` 写接班快照，`resume_of` 接手时连前任的 brief 与最后报告一起交给继任者。
- **时间进入决策**：engagement 死线 + 每单时间盒，板子直接给剩余时间；watchdog 提前告警，到点请人拍板而不擅自暂停。
- **分工靠 brief 结构**：`recon` 侦察 / `grunt` 量产 / `assault` 攻坚 / `custom`——工兵预设不变，只换 brief。

## 功能

**指挥官 17 个工具**

| 分组 | 工具 |
|---|---|
| 交战控制 | `alkaid_init` `alkaid_board` `alkaid_reason` `alkaid_spawn` `alkaid_peek` `alkaid_msg` `alkaid_kill` `alkaid_verify` `alkaid_tighten` `alkaid_hint` `alkaid_capabilities` |
| 记忆与交接 | `alkaid_doc` `alkaid_handover` `alkaid_fact` `alkaid_recall` `alkaid_doctrine` |
| 副作用审计 | `alkaid_effect_resolve` |

**工兵 8 个**：`alkaid_worker_report` `alkaid_evidence_add` `alkaid_exec_start` `alkaid_exec_output` `alkaid_exec_stop` `alkaid_run` `alkaid_recall` `alkaid_doctrine`，外加宿主注入的 shell / fs / fs-search。

其它：只读五视图面板（图谱 / 前沿 / 工兵 / 证据 / 报告，路由 `/alkaid/view`，不接受客户端路径、输出脱敏、含死线倒计时）· Windows 本机异步执行 + 可选 Kali（OpenSSH，失败不伪造）· 崩溃恢复与 `unknown` 副作用禁止自动重放 · 受限 watchdog（只有暂停 / 中断 / 请人 / 写报告四种动作）。

## 装与用

```powershell
# 从源码安装
git clone https://github.com/ic1c1/dsh-Alkaid.git
cd dsh-Alkaid && npm install && npm run build
dsh plugin --profile desktop add "D:\path\to\dsh-Alkaid"
```

验证：重启 DSH 后预设选择器出现 **「Alkaid 渗透模式」**；或
`dsh --profile desktop --dump-config | Select-String alkaid`（应含 `alkaid-host` / `alkaid-web` / `preset-alkaid`）。

上手：新建任务 → 预设选「Alkaid 渗透模式」→ 一句话说清 **目标 + 授权 + 范围**（例：`已获授权测试 CTF 靶机 192.0.2.20，先侦察再定位可利用点。`）→ 页签「Alkaid」看五视图。

> 默认 `strength: read` 只够侦察；要利用 / 写入，一开始就说明。

## 参考项目

- [dsh-prism](https://github.com/uf9n1x/dsh-prism) —— 本项目基于它改进，沿用其 MIT 许可与版权声明
- [nvwabase · 女娲基座](https://github.com/N1nEmAn/nvwabase) —— 事实—意图图与分层记忆（本项目按其模型重做了记忆层）
- [sapper-v2](https://github.com/N1nEmAn/sapper-v2) —— 多 Agent 编排思路（三层文档、死线、接班）
- [dsh-pentest](https://github.com/howmp/dsh-pentest) —— DSH bundle 包结构
- [Cairn](https://github.com/oritera/Cairn) —— 给 AI 记历史的思路

## 文档

| 文档 | 内容 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | 模块布局、工具面、事件运行时、记忆与纪律 |
| [docs/data-model.md](docs/data-model.md) | `.alkaid/` 结构、三层文档、死线、接班、三种记忆来源 |
| [docs/security.md](docs/security.md) | Mandate 授权模型、执行前校验、凭据脱敏 |
| [docs/usage.md](docs/usage.md) | 上手、恢复、Kali / 审批、教条与召回、死线、模板 |
| [docs/known-limits.md](docs/known-limits.md) | 已知边界、常见问题、环境要求 |

测试：`npm run verify`（类型 + 构建 + 合并 patch + 311 项测试）。当前版本 **0.3.0**；schema 1 → 2 为纯附加，旧数据直接可读。

## License

MIT，见 [LICENSE](LICENSE)。
