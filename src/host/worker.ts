// Worker row: mounted inside the `alkaid-ctf-worker` agent preset.
//
// Publishes alkaid_worker_report plus the backend-mediated execution tools, and
// the CTF knowledge tools (ctf_kb / ctf_dict / ctf_tool / ctf_browser). It
// deliberately exposes none of the commander's control tools, mounts no
// ask-user tool, and cannot delegate further — the isolation is structural.
import { workerTools, RuntimeFactory, type AgentContext } from './tools.js'
import { ctfWorkerTools } from './tools-ctf.js'
import { ctfCorpora } from './ctf.js'
import { CTF_WORKER_SECTION } from '../protocol/ctf.js'
import { ctfToolOptionsOf, precedentIndexOf, preAuthorizedOf } from './config.js'
import { SHARED_BOOKKEEPING_TOOLS, SHARED_READ_TOOLS, WORKER_TOOL_NAMES } from '../orchestrator/catalog.js'

export const name = 'alkaid-worker'
export const inject = ['tools', 'systemPrompt']

const RAW_SHELL_TOOLS = new Set(['bash', 'pwsh', 'powershell', 'cmd', 'shell', 'terminal', 'run_code', 'cua_run_code'])

/** `config` is the row's YAML block; see src/host/config.ts for the shape. */
export function apply(ctx: AgentContext, config?: unknown): void {
  const factory = new RuntimeFactory(ctx, {
    reconcileOnOpen: false,
    ctfMode: true,
    preAuthorized: preAuthorizedOf(config),
    doctrineRoot: ctfCorpora().doctrine,
    indexRoot: precedentIndexOf(config)
  })
  const definitions = [...workerTools(ctx, factory), ...ctfWorkerTools(ctx, factory, ctfToolOptionsOf(config))]
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }
  ctx.get('systemPrompt')?.section?.({
    name: 'alkaid:worker',
    order: 490,
    text: CTF_WORKER_SECTION
  })
  const allowed = new Set<string>([...WORKER_TOOL_NAMES, ...SHARED_READ_TOOLS, ...SHARED_BOOKKEEPING_TOOLS])
  ctx.tools.guard?.((exec: any) => {
    const toolName: unknown = exec?.toolName ?? exec?.tool?.name ?? exec?.name
    if (typeof toolName !== 'string') return undefined
    if (toolName.startsWith('alkaid_') && !allowed.has(toolName)) {
      return `alkaid worker may not use control tool "${toolName}"`
    }
    if (RAW_SHELL_TOOLS.has(toolName)) {
      return `alkaid worker must run commands through alkaid_run or alkaid_exec_start/alkaid_exec_output/alkaid_exec_stop; the raw "${toolName}" tool bypasses mandate enforcement and leaves no execution record`
    }
    return undefined
  })
}

export default { name, inject, apply }
