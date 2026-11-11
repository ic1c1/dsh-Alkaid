import { describe, it, expect } from 'vitest'
import { apply as applyWorker } from '../../src/host/worker'
import { apply as applyCommander } from '../../src/host/commander'
import { SHARED_READ_TOOLS } from '../../src/orchestrator/catalog'

interface Harness {
  guards: ((exec: unknown) => string | undefined)[]
  registered: string[]
  sections: string[]
}

function harness(): { ctx: any; out: Harness } {
  const out: Harness = { guards: [], registered: [], sections: [] }
  const ctx = {
    get(name: string) {
      if (name === 'systemPrompt') {
        return {
          section: (section: { name: string }) => {
            out.sections.push(section.name)
            return () => undefined
          }
        }
      }
      return undefined
    },
    tools: {
      register: (definition: { name: string }) => {
        out.registered.push(definition.name)
        return () => undefined
      },
      guard: (guard: (exec: unknown) => string | undefined) => {
        out.guards.push(guard)
        return () => undefined
      }
    }
  }
  return { ctx, out }
}

const verdict = (guards: ((exec: unknown) => string | undefined)[], toolName: string): string | undefined => {
  for (const guard of guards) {
    const answer = guard({ toolName })
    if (answer !== undefined) return answer
  }
  return undefined
}

describe('worker guard: reading memory is not control', () => {
  it('denies every control tool to a worker', () => {
    const { ctx, out } = harness()
    applyWorker(ctx, {})
    for (const name of ['alkaid_spawn', 'alkaid_kill', 'alkaid_tighten', 'alkaid_kb_add', 'alkaid_kb_promote', 'alkaid_doc']) {
      expect(verdict(out.guards, name), `${name} must be denied to a worker`).toMatch(/may not use control tool/)
    }
  })

  it('allows the worker its own report and exec tools', () => {
    const { ctx, out } = harness()
    applyWorker(ctx, {})
    for (const name of ['alkaid_worker_report', 'alkaid_evidence_add', 'alkaid_exec_start', 'alkaid_exec_output', 'alkaid_exec_stop', 'alkaid_run']) {
      expect(verdict(out.guards, name), `${name} must be allowed`).toBeUndefined()
    }
  })

  it('allows the shared read-only KB tools and nothing else shared', () => {
    const { ctx, out } = harness()
    applyWorker(ctx, {})
    for (const name of SHARED_READ_TOOLS) {
      expect(verdict(out.guards, name), `${name} must be allowed`).toBeUndefined()
    }
    // Guardrail for the future: any new alkaid_* tool is denied until it is named.
    expect(verdict(out.guards, 'alkaid_something_new')).toMatch(/may not use control tool/)
  })

  it('registers the worker surface plus the shared read tools', () => {
    const { ctx, out } = harness()
    applyWorker(ctx, {})
    expect(out.registered).toContain('alkaid_worker_report')
    for (const name of SHARED_READ_TOOLS) expect(out.registered).toContain(name)
    expect(out.registered).not.toContain('alkaid_spawn')
    expect(out.sections).toEqual(['alkaid:worker'])
  })
})

describe('commander guard', () => {
  it('denies execution tools but allows the new read/curation tools', () => {
    const { ctx, out } = harness()
    applyCommander(ctx, {})
    for (const name of ['bash', 'pwsh', 'read', 'grep', 'mcp__kali__run', 'alkaid_run', 'web_fetch']) {
      expect(verdict(out.guards, name), `${name} must be denied to the commander`).toMatch(/may not execute/)
    }
    for (const name of ['alkaid_doc', 'alkaid_handover', 'alkaid_kb_add', 'alkaid_kb_search', 'alkaid_board']) {
      expect(verdict(out.guards, name), `${name} must be allowed`).toBeUndefined()
    }
    expect(out.sections).toEqual(['alkaid:commander'])
  })

describe('worker guard: no raw shell', () => {
  it('denies the host shell tools, whatever else is mounted', () => {
    const { ctx, out } = harness()
    applyWorker(ctx, {})
    for (const name of ['bash', 'pwsh', 'powershell', 'cmd', 'shell', 'terminal', 'run_code']) {
      expect(verdict(out.guards, name), `${name} must be denied`).toMatch(/alkaid_run|bypasses mandate/)
    }
  })

  it('still allows the ordinary file tools the worker needs', () => {
    const { ctx, out } = harness()
    applyWorker(ctx, {})
    for (const name of ['read', 'write', 'glob', 'grep']) {
      expect(verdict(out.guards, name), name).toBeUndefined()
    }
  })
})


describe('worker guard: MCP tools that are execution surfaces', () => {
  it('denies the Playwright escape hatch and any *_unsafe tool', () => {
    const { ctx, out } = harness()
    applyWorker(ctx, {})
    expect(verdict(out.guards, 'mcp__playwright__browser_run_code_unsafe')).toMatch(/alkaid_run/)
    expect(verdict(out.guards, 'mcp__something__anything_unsafe')).toMatch(/alkaid_run/)
    expect(verdict(out.guards, 'mcp__x__run_code')).toMatch(/alkaid_run/)
    expect(verdict(out.guards, 'mcp__x__execute_code')).toMatch(/alkaid_run/)
  })

  it('keeps the analysis and reconnaissance MCP tools a worker legitimately needs', () => {
    const { ctx, out } = harness()
    applyWorker(ctx, {})
    for (const name of [
      'mcp__fofa__get_alerts',
      'mcp__playwright__browser_click',
      'mcp__playwright__browser_evaluate',
      'mcp__rea__inspect_native_exports',
      'mcp__rea__analyze_function'
    ]) {
      expect(verdict(out.guards, name), name).toBeUndefined()
    }
  })
})

})
