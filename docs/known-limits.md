# 已知边界与常见问题

以下为**尚未实现、尚未验证或只能做到这个程度**的项目，如实列出，不包装为已完成。

## 1. 结构性边界（设计如此）

1. **平台闸要手动开**：`ctf_init` 不传 `platform` 就没有 `platformGuard`，工具会在返回值里给
   `platform_guard_off`。没有闸的时候，"不碰记分板"只剩模型自律。
2. **平台闸是启发式的**：它靠命令分类、端点抽取（URL / IP / user@host）与命令文本里的主机名匹配，
   加上路径正则（`/admin`、`/internal`、`/debug`、`/actuator`、`/metrics`、`.git`、`.env`、
   其他队伍数据）。经代理、短链、DNS 别名或间接跳转的访问不保证被识别——
   **它拦的是明显的越界，不是证明你不可能越界**。
3. **指挥官没有执行面**：不挂 shell、文件写入、`mcp__*`、`cua_*`（`cua_run_code` 这类"另一种
   shell"被明确算作执行工具）。这是结构保证，不是提示词。
4. **工兵不能再派工兵**：工兵预设不挂 `subagent` / `subagent_fork`，也不挂 `ask_user`；
   "卡住了再找个帮手"在这条路上不存在，只能回报给指挥官。
5. **浏览器租约是协作，不是锁**：它是一份 JSON 文件（owner + 心跳），双方都守规矩才有效；
   同一交战内 10 分钟不续自动过期，但**跨交战不共用**——两个交战各自持有一份租约时，
   它们仍可能抢同一个 Playwright 实例。
6. **槽位账本也是协作**：它防的是"我们自己重复开"，平台侧的真实配额以平台响应为准；
   队友在平台网页上开的实例只有 `ctf_slot observe` 之后才进账本。
7. **额度只有记下来才拦得住**：`attempt_limit` / `attempts_remaining` 没登记也没从平台响应里读到，
   工具就按"未知"处理，可以继续提交。未知不等于无限，但它拦不住你。
8. **档位按台账条数计**：40 / 120 / 400 数的是 `submissions/` 里的尝试条数，
   演练（`dry_run`）也在台账里——它不花题面额度，但会让档位来得更早。
9. **限速闸的三个默认值写死在源码里**（1.5 秒间隔 / 单题每小时 40 次 / 熔断 5 分钟），
   没有配置项；要改只能改代码。
10. **只有本机执行后端**：Kali / SSH 远程后端已移除；Windows 走 `cmd.exe`，ELF / pwn 等经 WSL 命令行调用。
11. **跨交战记忆默认关闭**：只有显式配置 `ALKAID_INDEX_PATH`（或行配置 `index.root`）才有先例索引；
    默认只读本次交战的图与只读教条。
12. **一个交战同一时刻只有一个指挥官**：占位检查同时挂在 `alkaid_init` 与 `ctf_init`；旧会话消失后新的 init 自动接管。
13. **同一 `.alkaid/` 不支持跨进程并发写**：目录锁串行化同一进程内的写；两个宿主进程同时写
    同一交战属未验证路径。
14. **只读面板按预设白名单放行**：`/alkaid/view` 只服务预设为 `alkaid-ctf`（或旧会话记录里的 `alkaid`）的会话；
    会话记录的预设与当前预设不一致时，面板会显示空态（`present:false` / `not-a-alkaid-session`）。
    这时以 `alkaid_board` 与 `wp/` 文件为准。

## 2. 未验证或精度有限

1. **平台语义未做系统性验证**：场次窗口、`session_end_mode`、提交额度、异步判分、读模型滞后，
   都是按你登记的值与平台响应推断的。不同平台（甚至同一平台不同年份）行为不同，
   `ctf_clock` 给的是"按你登记的信息算"，不是"平台一定如此"。
2. **原理库是词面检索，不是语义检索**：Des-CTF-Knowledge 的 2511 个节点、76 族、13165 条关系
   是静态数据，索引按中文机制词与族名切分。英文关键词（`tcache`、`SSTI`）可能没有索引项，
   换措辞的同一概念也可能搜不到——`no_hits_hint` 会提示你换查询形状，但不会替你懂。
   节点的适用条件也未逐条核对，读到时仍要拿实际观测比对。
3. **本地题解集不随包分发**：`$DSH_HOME/alkaid-ctf-kb` 没装时 `ctf_kb` 的 `kb` 层返回 `null`
   并说明；`scope:"principles"` 在原理库缺失时直接报错（预期路径 `<plugin>/ctf/knowledge`）。
4. **字典可用性未逐条校验**：随包 17 个文件、约 42.8 万行（来源与行数见 `ctf/dicts/manifest.json`），
   整理自本机字典源；命中率取决于目标，不保证一份字典能打穿。
5. **题解只写图里有的**：`ctf_writeup` 是确定性渲染，没有模型参与。事实的 `doc` 里没有
   `$ 命令 + 逐字输出`，那一步就不进"复现步骤"，只落进 `gaps`；`gaps` 不会被润色掉。
6. **板子默认 slim**：`alkaid_board` 默认只给事实的 id / 标题 / `has_doc`，要摘要得
   `facts:"full"`，要增量得 `since`。忘了这两点会重复读一大段，或者以为事实没有内容。
7. **`writeups.missing` 只查文件是否存在**：它不判断题解写得对不对，只回答"有没有这个文件"。
8. **浏览器登录态会过期**：租约只解决"谁在驱动"，不解决"session 掉没掉"；掉登录仍然是
   工兵报 `waiting`、你去那个窗口重新登录。
9. **交旗的"逐字命中"只查我们自己的事实与证据**：flag 只出现在对话里（人贴的、模型复述的）
   不算证据；反过来，一条事实里恰好包含这串字符就算命中——它检查的是"我们产出过没有"，
   不是"这串字符对不对"。
10. **行配置**只读 `ctf.slotsFile` / `ctf.teamFile` / `ctf.operator` 与 `index.root`；其余环境变量见 `usage.md`。
11. **`ctf_flag` 的演练只认 `dry_run: true`**：省略 `verdict` 且不演练，按"已发出、判定未知"记账——会扣额度并计入限速。

## 3. 平台与执行环境

- **Windows 是已验证平台**；Linux / macOS 的本机执行路径存在但未实测。
- **ELF / pwn / kernel 在 WSL 里做**；Windows 侧只适合远程目标与 PE。
- **Windows 没有 nmap**：一律 `wsl -d Alkaid-Ubuntu -u root -- nmap …`，`-d` 不能省
  （默认发行版可能不是它）。
- **命令走 `cmd.exe`**：引号与重定向都有坑；文件一律 UTF-8，用 node/python 写。
  shell 重定向可能产出 UTF-16，把真 flag 变成假阴性。
- **构建需要 Node ≥ 20**；`vitest@4` 在 Node 21 上启动即崩，请用 Node 22 或 24。

## 4. 安装 / 运行常见问题

- **重复安装**返回 `already-installed`：覆盖安装需先卸载再安装。
- **`ERR_PNPM_UNEXPECTED_STORE`**：该 profile 的 `node_modules` 由旧版 pnpm 链接，与 DSH 自带
  pnpm 的新 store 不兼容（装任何插件都可能遇到，与本插件无关）。请完全退出 DSH 后，
  在外部终端用与 DSH 同版本的 pnpm 对该 profile 执行一次 `install` 重新链接。
- **headless / ACP profile 出现 `preset-alkaid-ctf ... pending (waiting for service: agentPresets)`**：
  属正常现象，请使用包含 `agentPresets` / `webServer` 服务的 web / desktop profile。
- **面板空白**：先确认会话用的是「Alkaid CTF 模式」、工作目录里确实有 `.alkaid/`；
  再看 `GET /alkaid/view?view=board&session=<id>&probe=1` 的诊断输出（它会说明预设来源）。
- **`ctf_kb` 一直没命中**：多半是查询形状不对（搜了赛事名 / 题名）。搜机制、条件或观测到的信号；
  原理层另外试族名（`binary.heap`、`web.sqli`、`crypto.lattice`、`crypto.oracle`）。
- **`ctf_slot` 说满了但看不到谁占着**：`ctf_slot status` 看 `held` 与 `observed` 两部分；
  `observed` 是别人（或上一场）开的实例，需要 `observe` / `forget` 手动维护。

## 5. 交付与信任

- **题解是交付物，但不是判分依据**：判分只认平台。不过在本地也可以记 `verdict:"accepted"`
  （没有平台的练习环境只能如此），题目标 solved 是本地记账，不等于平台确认过。
  `accepted` 的 flag 事实与 `submissions/` 台账才是证据链，题解是从这两样渲染出来的。
- **演练不是提交**：`dry_run` 记为未发送，平台不会知道；"演练通过"不等于"这题能过"。
- **平台读模型会滞后**：`accepted` 之后列表仍显示未解是常见现象，等约 30 秒重读，不要重交。
