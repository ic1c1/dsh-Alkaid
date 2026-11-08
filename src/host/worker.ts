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
    if (typeof toolName === 'string' && toolName.startsWith('alkaid_') && !allowed.has(toolName)) {
      return `alkaid worker may not use control tool "${toolName}"`
    }
    return undefined
  })
}

export default { name, inject, apply }
