// Commander row: mounted inside the `alkaid-ctf` agent preset.
//
// It publishes the control tool surface and the CTF commander doctrine, and
// installs an execution guard as defence in depth: even if a capability is
// mounted dynamically (an MCP server appearing mid-session), a call to any
// execution tool from this agent is denied at execution time.
import { commanderTools, RuntimeFactory, type AgentContext } from './tools.js'
import { ctfCommanderTools } from './tools-ctf.js'
import { ctfCorpora } from './ctf.js'
import { CTF_COMMANDER_SECTION } from '../protocol/ctf.js'
import { isExecutionTool } from '../orchestrator/catalog.js'
import { ctfToolOptionsOf, precedentIndexOf, preAuthorizedOf } from './config.js'

export const name = 'alkaid-commander'
export const inject = ['tools', 'systemPrompt']

/** `config` is the row's YAML block; see src/host/config.ts for the shape. */
export function apply(ctx: AgentContext, config?: unknown): void {
  const factory = new RuntimeFactory(ctx, {
    preAuthorized: preAuthorizedOf(config),
    doctrineRoot: ctfCorpora().doctrine,
    indexRoot: precedentIndexOf(config),
    // The CTF worker preset is where ctf_kb / ctf_dict / ctf_tool and the web tools live.
    workerPreset: 'alkaid-ctf-worker',
    ctfMode: true
  })
  const definitions = [...commanderTools(ctx, factory, { ctf: true }), ...ctfCommanderTools(ctx, factory, ctfToolOptionsOf(config))]
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }
  ctx.get('systemPrompt')?.section?.({
    name: 'alkaid:commander',
    order: 480,
    text: CTF_COMMANDER_SECTION
  })
  ctx.tools.guard?.((exec: any) => {
    const toolName: unknown = exec?.toolName ?? exec?.tool?.name ?? exec?.name
    if (typeof toolName === 'string' && isExecutionTool(toolName)) {
      return `alkaid commander may not execute tools; "${toolName}" is a worker capability`
    }
    return undefined
  })
}

export default { name, inject, apply }
