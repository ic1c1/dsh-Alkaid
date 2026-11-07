# 使用与配置

## 1. 快速上手

1. **新建任务**，预设选择 **「Alkaid 渗透模式」**。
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

### 3.3 共享知识库（可选）

默认开启，落在 `<DSH_HOME>/alkaid-kb`（`DSH_HOME` 缺省为 `~/.dsh`），**故意放在 engagement 之外**：它的意义就是活得比单次任务久。改位置或关掉：

```yaml
# presets/alkaid.patch.yml 的 alkaid-commander 行
config:
  kb:
    root: D:/alkaid-kb        # 也可用环境变量 ALKAID_KB_ROOT
    enabled: false           # 关掉后 alkaid_kb_* 直接报错，不会偷偷写到别处
```

条目**不随包分发**，由你自己填：

- 工兵/指挥官检索：`alkaid_kb_search "tomcat ajp"` → 拿 brief；`alkaid_kb_get kb003` → 拿正文与方法。
- 沉淀：`alkaid_kb_add title=... detail=... commands=[...] tags=[...] source="engagement X f004"`。
- **不冗余是设计约束**：完全相同会自动合并进原条目（`revision+1`）；近重复（标题 token Jaccard ≥ 0.8）会被**拒绝**并回传 `similar` 列表，要求你用 `merge_into` 合并或写清差异。想让某条进入检索，用 `alkaid_kb_promote` 提升 `confidence`（`proposed → tentative → verified`）。

### 3.4 死线（可选）

`alkaid_init` 传 `deadline`（ISO 瞬时，例如 `2026-11-08T12:00:00Z`）：

- board 每次给 `time_left_ms` / `overdue`，指挥官据此收敛战线；
- watchdog 在最后 15 分钟报 `deadline-soon`（写观察报告），到点报 `deadline-reached`（**请求人工决策，不暂停任何工兵**——时间用尽是人的事）。

### 3.5 每单时间盒与 brief 模板

`alkaid_spawn` 支持：

- `timebox_ms`：本单的时间预算。写进 `assignment.deadline_at`，brief 里也会写明"到点即停"；超时由 watchdog `pause + interrupt`。
- `template`：`recon`（廉价侦察，只回答活着 / 暴露面 / 难度 / 先打哪里，禁利用）、`grunt`（单一已知技术一进一出）、`assault`（多步链，必须先写假设与否证条件）、`custom`（自己写结构）。**工兵预设不变**，只是 brief 结构不同。

### 3.6 交接与接手

- `alkaid_handover`：在上下文或时间耗尽前写下"开放意图 / 在跑工兵 / 你认为的真相 / 已排除的死路 / 下一步"。board 会给摘要，完整快照在 `.alkaid/handover.json`。
- 接手被打断的派工：`alkaid_spawn ... resume_of a003`。继任者会收到前任的 brief 与最后一份报告，不需要重新猜。

## 4. 卸载

于插件面板卸载，或 `dsh plugin --profile desktop remove dsh-alkaid`。`.alkaid/` 数据不会被删除；如需彻底清理某次 engagement，手动删除会话工作目录下的 `.alkaid/`。
