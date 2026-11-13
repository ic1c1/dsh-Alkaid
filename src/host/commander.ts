// Commander row: mounted only inside the `alkaid` agent preset.
//
// It publishes the control tool surface and the commander doctrine section, and
// installs a scope guard as defence in depth: even if a capability is mounted
// dynamically (an MCP server appearing mid-session), a call to any execution
// tool from this agent is denied at execution time.
import { commanderTools, RuntimeFactory, type AgentContext } from './tools.js'
import { ctfCommanderTools } from './tools-ctf.js'
import { ctfCorpora } from './ctf.js'
import { COMMANDER_PROTOCOL_SECTION } from '../protocol/sections.js'
import { CTF_COMMANDER_SECTION } from '../protocol/ctf.js'
import { isExecutionTool } from '../orchestrator/catalog.js'
import { ctfEnabledOf, ctfToolOptionsOf, doctrineRootOf, kaliConfigOf, precedentIndexOf, preAuthorizedOf } from './config.js'

export const name = 'alkaid-commander'
export const inject = ['tools', 'systemPrompt']

/** `config` is the row's YAML block; see src/host/config.ts for the shape. */
export function apply(ctx: AgentContext, config?: unknown): void {
  const ctf = ctfEnabledOf(config)
  const factory = new RuntimeFactory(ctx, {
    kaliConfig: kaliConfigOf(config),
    preAuthorized: preAuthorizedOf(config),
    // In CTF mode the doctrine corpus IS the workbench corpus (method library, dead ends,
    // per-category playbooks); the penetration default would point at an empty directory.
    doctrineRoot: ctf ? ctfCorpora().doctrine : doctrineRootOf(config),
    indexRoot: precedentIndexOf(config),
    // The CTF worker preset is where ctf_kb / ctf_dict / ctf_tool and the web tools live; spawning
    // the penetration worker in CTF mode silently denied every one of them.
    workerPreset: ctf ? 'alkaid-ctf-worker' : 'alkaid-worker'
  })
  const definitions = ctfEnabledOf(config)
    ? [...commanderTools(ctx, factory, { ctf: true }), ...ctfCommanderTools(ctx, factory, ctfToolOptionsOf(config))]
    : commanderTools(ctx, factory)
  for (const definition of definitions) {
    ctx.tools.register(definition)
  }
  // A competition has no authorisation boundary, no client and no report: the 27-rule
  // penetration section would be noise here, so the mode swaps rather than appends.
  ctx.get('systemPrompt')?.section?.({
    name: 'alkaid:commander',
    order: 480,
    text: ctf ? CTF_COMMANDER_SECTION : COMMANDER_PROTOCOL_SECTION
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
