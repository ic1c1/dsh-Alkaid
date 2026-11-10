# 复盘：59.76.186.231 那次为什么把容易的洞漏了

> 2026-11-09 的一次真实交战（会话 `session-3230123e`，14 个意图、32 条事实、19 次派单）。
> 本文记录四个根因、证据位置，以及已经落进代码的修法。给未来的自己看，也给下一个改这个项目的人看。

## 结果先说

那次最终**是挖到了**：`f031` 记录了零凭证任意文件读取
（`POST /ailab/admin/learning/condition/download/user/code/path`），另有 admin 族 6/8 未鉴权（`f021`）、
师生名单无凭证可读（`f026`）、生产 `DEBUG=True` 的 128 路由 + 187 settings 泄露（`f005`/`f006`）。

问题是**代价**：45 分钟、3 次报告修订（30KB → 57KB → 75KB）、0 条执行记录、0 条证据条目，
而且那条文件读取是你追问之后才被翻出来的。一次"容易的洞"本来应该在 10 分钟内闭合。

## 根因一：授权词汇把工兵逼到了裸 shell（最严重）

`mandates/md001.json` 的 `actions` 是 `["scan","read"]`。而 `curl` 被命令分类器归为 `fetch`，
旧的 `actionAllowed` 只有在 `actions` 含 `"run"` 时才让 `fetch` 通过：

```
action "fetch" is outside mandate md001 scope
```

于是**每一条 `alkaid_run` / `alkaid_exec_start` 都被拒**。工兵没有停，它改用了预设里同时挂载的
裸 `pwsh` —— 那条路不走 `authorize()`。结果：

- `executions: 0`（没有任何执行记录）
- `evidence: 0`（没有一条证据条目）
- 报告里的结论全靠散文，无法回溯到 artifact
- 所有红线（"严禁删除"、"只准 GET"）都活在 brief 的中文句子里，**没有任何机制在拦**

**修法（已落地）**：`domain/scope.ts` 的 `actionCovers()` 把 read-only 家族（`read`/`fetch`/`scan`）
视为同一个授权概念，任一被授予即互相覆盖；`write`/`submit`/`credential`/`exploit` 仍必须显式授予。
同时工兵预设**移除了 `tool-bash` / `tool-pwsh`**，并在 `tools.guard` 里加了兜底拒绝——
命令只能走 `alkaid_run` / `alkaid_exec_*`，一律分类、比对 mandate、落执行记录。

## 根因二：用 HTTP 方法推断读写语义

指挥官自己在 `f030` 里写了：

> 我在 i004/a009 的筛除规则里写「剔除 POST/写语义端点」→ worker 据此把「读语义但方法为 POST」的
> 下载族并入"写/生命周期类 21 条 → 只登记零调用" → 我亲手把任意文件读取筛掉了

`/learning/condition/download/user/code/path` 是 `POST + arraybuffer` 的**下载**端点，语义是读，
方法恰好是 POST。它就这样被归进"写类"，登记、零调用、从视野里消失。

**修法（已落地）**：军规第 22 条——只读＝无副作用，不等于"只准 GET"；读语义的 POST
（download/export/query/list/search/preview/statistics）在只读授权下照打；**禁止用 HTTP 方法推断语义**。

## 根因三：结论不带分母

`f022` 记「JS 台账只覆盖 11/254 个 chunk」，`f025` 又更正为「具名惰性 chunk 实为 130 个，本地落盘 14 个」。
也就是说：**它一直在 14/130 的可见面上宣布"这个面没有了"**。`/manage/userManagement/*` 的列表 URL
就在没取回的 chunk 里——那一整个后台面从未进入视野，却被当成"已排查"。

**修法（已落地）**：军规第 23 条——结论必须带覆盖分母；说不出分母就别说"没有"。

## 根因四：没有对账自己的筛除规则

`i013` 是一次自审，问的是"这条路径是不是当时就在我方台账里"。答案是：在，`work/AILAB_ENDPOINTS.md`
第 72 行逐字登记过。**漏掉它的不是目标，是我自己的规则。**

**修法（已落地）**：军规第 24 条——宣布某个面干净/不存在之前，先查台账里这条路径、以及把这条排除掉的那条规则。

## 附带的两个系统缺陷（同期修复）

1. **报告闸漏三次、误伤一次**：`写一份可直接提交…的中文报告 report\X.md`（动词到名词隔 15 字）、
   `产出新文件 report\X_v2.md`（Windows 反斜杠 + 距离 20 字）全部漏过；而合法的
   `写副作用立刻停并报告` 被误判。现已按"成品特征优先 + 动词窗口放宽 + 排除'并报告'动词用法"重写，
   并把这次的 10 条真实 brief 做成回归语料（`tests/runtime/report-guard.spec.ts`）。
2. **报告成为预算黑洞**：14 个意图里 3 个是报告修订。现在报告需要操作员在宿主审批里点一次批准。

## 一句话

**这次不是"目标难"，是"授权词汇 + 方法推断 + 没有分母 + 不对账"四件事互相放大。**
四件都已在代码或军规里闭合，且有测试盯着：`tests/domain/action-scope.spec.ts`、
`tests/runtime/report-guard.spec.ts`、以及 bundle 测试（工兵预设不得再出现 shell 行）。
