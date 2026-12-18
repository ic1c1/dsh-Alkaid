// Tool catalog declarations + isolation invariants.
// The commander (decision agent) must NEVER expose execution tools; workers own
// them. These constants are the single source used by presets, the dynamic scope
// reconciler and the structural tests.

export const COMMANDER_TOOL_NAMES = [
  'alkaid_board',
  'alkaid_init',
  'alkaid_reason',
  'alkaid_note',
  'alkaid_spawn',
  'alkaid_peek',
  'alkaid_msg',
  'alkaid_kill',
  'alkaid_wrapup',
  'alkaid_constraint',
  'alkaid_verify',
  'alkaid_effect_resolve',
  'alkaid_capabilities',
  'alkaid_tighten',
  // Third documentation layer: read one fact/intent body on demand. Read-only,
  // touches nothing but `.alkaid/`, and grants no execution capability.
  'alkaid_doc',
  'alkaid_readfile',
  // Succession snapshot (HandoverSchema): what a successor needs to take over.
  'alkaid_handover',
  // Recording an OPERATOR-supplied observation. Facts otherwise only arrive through
  // worker reports, so without this a worker that will not start leaves the graph
  // unable to receive anything at all.
  'alkaid_fact'
] as const

/**
 * Read-only tools both roles may use.
 *
 * Recalling what is already known is not authority: a worker that can search the
 * graph is not a worker that can widen a scope. Keeping these in their own list is
 * what lets the isolation invariants stay literal — the two role sets remain
 * disjoint and neither contains anything executable or controlling.
 *
 * There is no write side: memory is written by the engine (facts, intents, reports,
 * hints), never by a tool. Doctrine is markdown a human drops in.
 */
export const SHARED_READ_TOOLS = ['alkaid_recall', 'alkaid_doctrine'] as const

/**
 * Bookkeeping both roles may do. Registering an asset records an observation — it mints
 * no authority, executes nothing and is idempotent — so it belongs to neither the control
 * surface (commander only) nor the execution surface (worker only).
 */
export const SHARED_BOOKKEEPING_TOOLS = ['alkaid_asset'] as const

export const WORKER_EXEC_TOOLS = [
  'alkaid_exec_start',
  'alkaid_exec_output',
  'alkaid_exec_stop',
  'alkaid_run'
] as const

export const WORKER_TOOL_NAMES = [
  'alkaid_worker_report',
  'alkaid_evidence_add',
  // Registering an asset touches nothing: it is bookkeeping, so a worker may do it
  // without a live assignment (the write is idempotent and identity is computed).
  ...WORKER_EXEC_TOOLS
] as const

/** Full surface each role registers, for tests and `alkaid_capabilities`. */
export const COMMANDER_ALL_TOOLS = [
  ...COMMANDER_TOOL_NAMES,
  ...SHARED_READ_TOOLS,
  ...SHARED_BOOKKEEPING_TOOLS
] as const
export const WORKER_ALL_TOOLS = [...WORKER_TOOL_NAMES, ...SHARED_READ_TOOLS, ...SHARED_BOOKKEEPING_TOOLS] as const

// Native DSH execution tools that must never reach the commander.
const NATIVE_EXEC_TOOLS = new Set([
  'bash',
  'pwsh',
  'powershell',
  'cmd',
  'shell',
  'terminal',
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'web_fetch',
  'web_search',
  'run_code',
  'subagent',
  'subagent_fork',
  'worktree'
])

const EXEC_TOOL_SET = new Set<string>([...NATIVE_EXEC_TOOLS, ...WORKER_EXEC_TOOLS])

export function isExecutionTool(name: string): boolean {
  if (EXEC_TOOL_SET.has(name)) return true
  // Computer-use is a shell by another name: `cua_run_code` runs arbitrary TypeScript with
  // filesystem and process access, and the desktop host mounts it outside any preset. A live test
  // run solved 20/20 challenges itself through it, dispatched zero workers, and left the board
  // showing assignments: 0 — because the commander's guard did not know this family existed.
  if (name.startsWith('cua_')) return true
  if (name.startsWith('mcp__')) return true // any MCP tool is treated as executable capability
  return false
}

export function isControlTool(name: string): boolean {
  return (COMMANDER_TOOL_NAMES as readonly string[]).includes(name)
}

/** A tool every role may call: reads memory, holds no authority. */
export function isSharedReadTool(name: string): boolean {
  return (SHARED_READ_TOOLS as readonly string[]).includes(name)
}

export function assertCommanderClean(names: readonly string[]): void {
  const leaked = names.filter(isExecutionTool)
  if (leaked.length > 0) {
    throw new Error(`commander must not expose execution tools: ${leaked.join(', ')}`)
  }
}

export function assertWorkerCapable(names: readonly string[]): void {
  const missing = WORKER_EXEC_TOOLS.filter((t) => !names.includes(t))
  if (missing.length > 0) {
    throw new Error(`worker missing exec tools: ${missing.join(', ')}`)
  }
  const leakedControl = names.filter(isControlTool)
  if (leakedControl.length > 0) {
    throw new Error(`worker must not expose control tools: ${leakedControl.join(', ')}`)
  }
}

/** CTF surface, mounted on top of the base one when the row is a competition mode. */
export const CTF_COMMANDER_TOOL_NAMES = [
  'ctf_init',
  'ctf_challenge',
  'ctf_flag',
  'ctf_clock',
  'ctf_writeup',
  'ctf_browser',
  'ctf_kb',
  'ctf_seat',
  'ctf_slot',
  'ctf_team',
  'ctf_tool',
  'ctf_dict'
] as const

export const CTF_WORKER_TOOL_NAMES = ['ctf_kb', 'ctf_dict', 'ctf_tool', 'ctf_browser'] as const
