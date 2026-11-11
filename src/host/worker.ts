// Worker row: mounted only inside the `alkaid-worker` agent preset.
//
// Publishes alkaid_worker_report plus the backend-mediated execution tools. It
// deliberately exposes none of the commander's control tools, mounts no
// ask-user tool, and cannot delegate further — the isolation is structural, not
// a matter of the worker's good behaviour.
import { workerTools, RuntimeFactory, type AgentContext } from './tools.js'
import { WORKER_PROTOCOL_SECTION } from '../protocol/sections.js'
import { doctrineRootOf, kaliConfigOf, precedentIndexPath, preAuthorizedOf } from './config.js'
import { SHARED_READ_TOOLS, WORKER_TOOL_NAMES } from '../orchestrator/catalog.js'

export const name = 'alkaid-worker'
export const inject = ['tools', 'systemPrompt']

/**
 * Host tools that execute arbitrary text outside the mandate. Removing the preset rows
 * keeps them out of the tool list; this set is the backstop when a host mounts them
 * anyway (profiles, future presets, a hand-edited composition).
 */
const RAW_SHELL_TOOLS = new Set(['bash', 'pwsh', 'powershell', 'cmd', 'shell', 'terminal', 'run_code'])

/**
 * MCP tools that are an execution surface in disguise.
 *
 * `browser_run_code_unsafe` is documented as RCE-equivalent: it evaluates JavaScript in
 * the Playwright server process, where `globalThis.constructor.constructor('return
 * process')()` reaches Node and `child_process` with it. A live engagement whose binding
 * was broken used exactly that to run commands — twelve workers "delivered last words"
 * through it because the audited path was refusing them. Denying it here closes the hole
 * at the same layer as the shell denial: anything that can execute arbitrary code must go
 * through alkaid_run.
 */
const CODE_EXEC_MCP = [
  /^mcp__playwright__browser_run_code_unsafe$/i,
  /_unsafe$/i,
  /^mcp__[^_].*__(run_code|execute_code|eval|shell|terminal|exec)$/i
]

/** `config` is the row's YAML block; see src/host/config.ts for the shape. */
export function apply(ctx: AgentContext, config?: unknown): void {
  // A worker opens the same .alkaid/ as its commander. Reconciling from here would
  // mark every live assignment interrupted — including its own — so it never does.
  const factory = new RuntimeFactory(ctx, {
    kaliConfig: kaliConfigOf(config),
    reconcileOnOpen: false,
    preAuthorized: preAuthorizedOf(config),
    doctrineRoot: doctrineRootOf(config),
    indexRoot: precedentIndexPath()
  })
  for (const definition of workerTools(ctx, factory)) {
    ctx.tools.register(definition)
  }
  ctx.get('systemPrompt')?.section?.({
    name: 'alkaid:worker',
    order: 490,
    text: WORKER_PROTOCOL_SECTION
  })
  // A worker may never reach a control tool, whatever else gets mounted.
  //
  // The allow-list is DERIVED from the catalog, not hand-written. It used to be a
  // literal chain (`!== 'alkaid_worker_report' && !startsWith('alkaid_exec') && !==
  // 'alkaid_run'`), which silently denied `alkaid_evidence_add` — a tool the worker
  // legitimately registers — so every attempt to record evidence was refused at
  // call time. Deriving it means a new worker tool cannot be half-added again.
  const allowed = new Set<string>([...WORKER_TOOL_NAMES, ...SHARED_READ_TOOLS])
  ctx.tools.guard?.((exec: any) => {
    const toolName: unknown = exec?.toolName ?? exec?.tool?.name ?? exec?.name
    if (typeof toolName !== 'string') return undefined
    if (toolName.startsWith('alkaid_') && !allowed.has(toolName)) {
      return `alkaid worker may not use control tool "${toolName}"`
    }
    // A raw shell bypasses the mandate entirely: the host shell tool runs whatever the
    // model writes, while authorize() only guards alkaid_run / alkaid_exec_*. A live
    // engagement proved the cost — its mandate refused `fetch`, the worker switched to
    // the mounted shell, and the run produced zero executions, zero evidence and no
    // audit trail, with every scope limit living in prose inside the brief.
    if (RAW_SHELL_TOOLS.has(toolName)) {
      return `alkaid worker must run commands through alkaid_run or alkaid_exec_start/alkaid_exec_output/alkaid_exec_stop; the raw "${toolName}" tool bypasses mandate enforcement and leaves no execution record`
    }
    if (CODE_EXEC_MCP.some((pattern) => pattern.test(toolName))) {
      return `"${toolName}" can execute arbitrary code in the host process, which bypasses mandate enforcement and leaves no execution record; run the command through alkaid_run instead`
    }
    return undefined
  })
}

export default { name, inject, apply }
