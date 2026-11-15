import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { AlkaidRuntime, rootFor, renderWorkerBrief, type NativeOps } from '../../src/host/runtime'
import { WORKER_ALL_TOOLS, CTF_WORKER_TOOL_NAMES } from '../../src/orchestrator/catalog'
import { CTF_WORKER_SECTION } from '../../src/protocol/ctf'

// "Complete tools" is not the roster — it is whether a worker can do what it is told to do and see
// what it needs to see. The roster was right; two things were missing around it.

let dir: string
let runtime: AlkaidRuntime
const ops = (): NativeOps => ({
  spawn: async () => ({ sessionId: 'w' }),
  send: async () => undefined,
  interrupt: async () => undefined
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-wtools-'))
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('cup', 'solve', 'CTF: cup')
  await runtime.engine.createMandate({
    policy_version: 'v1',
    scope: { targets: ['*'], actions: ['scan', 'read', 'fetch', 'probe', 'write', 'credential', 'exploit', 'submit', 'run', 'local'], backends: ['local'] },
    strength: 'read',
    source: 'user',
    basis: 'ctf'
  })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

describe('the worker contains the tools its own doctrine names', () => {
  it('registers execution, reporting, memory and corpus tools', () => {
    for (const name of [
      'alkaid_run',
      'alkaid_exec_start',
      'alkaid_exec_output',
      'alkaid_exec_stop',
      'alkaid_worker_report',
      'alkaid_evidence_add',
      'alkaid_asset',
      'alkaid_recall',
      'alkaid_doctrine'
    ]) {
      expect(WORKER_ALL_TOOLS, name).toContain(name)
    }
    expect(CTF_WORKER_TOOL_NAMES).toEqual(['ctf_kb', 'ctf_dict', 'ctf_tool', 'ctf_browser'])
  })

  it('names only tools it owns, and the ones it needs most', () => {
    // The worker charter mentions evidence, the corpus and the clock; all three must be real.
    expect(CTF_WORKER_SECTION).toMatch(/alkaid_evidence_add/)
    expect(CTF_WORKER_SECTION).toMatch(/alkaid_doctrine/)
    expect(CTF_WORKER_SECTION).toMatch(/time_left_ms/)
  })
})

describe('the worker can see its own clock', () => {
  it('reports time_left_ms on a start, and warns under five minutes', async () => {
    const [intent] = await runtime.reason([{ description: 'probe', from: ['goal'] }])
    const dispatched = await runtime.dispatch(
      { intent_id: intent!.id, mandate_id: 'md001', brief: 'echo hi', timebox_ms: 60_000 },
      ops()
    )
    const started = await runtime.execStart({ assignment_id: dispatched.assignment.id, command: 'echo hi' })
    expect(started.time_left_ms).toBeGreaterThan(0)
    expect(started.time_left_ms).toBeLessThanOrEqual(60_000)
    expect(started.wrap_up_hint).toMatch(/five minutes/)
    const clock = await runtime.clockOf(started.execution_id)
    expect(clock.time_left_ms).toBeGreaterThan(0)
  })
})

describe('the presets mount what the roster needs', () => {
  const blockOf = (bundle: string, id: string): string => {
    const start = bundle.indexOf(`id: ${id}`)
    if (start < 0) return ''
    const next = bundle.indexOf('- id: preset-', start + 10)
    return bundle.slice(start, next < 0 ? start + 2600 : next)
  }

  it('gives both workers fs, search and the plugin row; only CTF adds web', async () => {
    const bundle = await readFile('dsh.bundle.yml', 'utf8').catch(() => '')
    if (bundle === '') return // bundle not built in this checkout; the composition test covers it
    for (const preset of ['preset-alkaid-worker', 'preset-alkaid-ctf-worker']) {
      const block = blockOf(bundle, preset)
      expect(block, preset).toMatch(/tool-fs/)
      expect(block, preset).toMatch(/tool-fs-search/)
      expect(block, preset).toMatch(/alkaid-worker/)
    }
    // A penetration worker deliberately has no web MCP: egress goes through alkaid_run so every
    // request is classified and recorded. The CTF worker has no client boundary to protect.
    expect(blockOf(bundle, 'preset-alkaid-worker')).not.toMatch(/tool-web/)
    expect(blockOf(bundle, 'preset-alkaid-ctf-worker')).toMatch(/tool-web/)
  })
})

describe('a worker cannot delegate further', () => {
  it('does not mount the host subagent tool in either worker preset', async () => {
    for (const file of ['presets/alkaid-worker.patch.yml', 'presets/alkaid-ctf-worker.patch.yml']) {
      const text = await readFile(file, 'utf8')
      // Only comment lines may mention it; a mount would appear as `- id: ...` with a plugin name.
      const mounted = text
        .split('\n')
        .filter((line) => !line.trim().startsWith('#'))
        .filter((line) => /tool-subagent|dsh-tool-subagent/.test(line))
      expect(mounted, file).toEqual([])
    }
  })

  it('asks the host for depth 1, so even a mounted tool would refuse', async () => {
    const source = await readFile('src/host/tools.ts', 'utf8')
    // The spawn request carries `maxDepth: 1`; the host's subagent tool then reports
    // "remaining levels 0" to a worker at depth 1 and refuses.
    expect(source).toMatch(/maxDepth:\s*1/)
  })

  it('tells the worker not to delegate, in the brief it receives', async () => {
    const { renderWorkerBrief } = await import('../../src/host/runtime')
    const brief = renderWorkerBrief({
      assignmentId: 'a001',
      intentId: 'i001',
      description: 'probe',
      brief: 'do the thing',
      mandateId: 'md001'
    })
    expect(brief).toMatch(/Do not spawn further subagents/)
  })
})

describe('the CTF worker preset is actually spawned in CTF mode', () => {
  it('passes a preset through to the host spawn', async () => {
    // The bug this pins: `spawn({ preset: 'alkaid-worker' })` was hard-coded, so competition
    // workers never got ctf_kb / ctf_dict / ctf_tool / web — the preset was mounted and unused.
    const source = await readFile('src/host/runtime.ts', 'utf8')
    expect(source).not.toMatch(/preset:\s*'alkaid-worker'/)
    expect(source).toMatch(/preset:\s*this\.workerPreset/)
    const commander = await readFile('src/host/commander.ts', 'utf8')
    expect(commander).toMatch(/ctf \? 'alkaid-ctf-worker' : 'alkaid-worker'/)
  })

  it('uses the requested preset end to end', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = await mkdtemp(join(tmpdir(), 'alkaid-preset-'))
    const seen: string[] = []
    const runtime = new AlkaidRuntime({
      root: rootFor(dir),
      cwd: dir,
      workerPreset: 'alkaid-ctf-worker'
    })
    try {
      await runtime.init('cup', 'solve', 'CTF: cup')
      await runtime.engine.createMandate({
        policy_version: 'v1',
        scope: { targets: ['*'], actions: ['read', 'run', 'scan'], backends: ['local'] },
        strength: 'read',
        source: 'user',
        basis: 'ctf'
      })
      const [intent] = await runtime.reason([{ description: 'probe', from: ['goal'] }])
      await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, {
        spawn: async (request) => {
          seen.push(request.preset)
          return { sessionId: 'w' }
        },
        send: async () => undefined,
        interrupt: async () => undefined
      })
      expect(seen).toEqual(['alkaid-ctf-worker'])
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8 })
    }
  })
})

describe('the brief tells the worker where the line is', () => {
  it('says L2 is not approved, and what to report instead', () => {
    const brief = renderWorkerBrief({
      assignmentId: 'a1',
      intentId: 'i1',
      description: 'prove the upload',
      brief: 'upload a probe',
      mandateId: 'md1'
    })
    expect(brief).toMatch(/Real-state change \(L2\) is NOT approved/)
    expect(brief).toMatch(/target \/ action \/ expected impact \/ rollback/)
    expect(brief).toMatch(/DoS or stress testing, brute force/)
  })

  it('says L2 is approved when the dispatch carried the operator\'s plan', () => {
    const brief = renderWorkerBrief({
      assignmentId: 'a1',
      intentId: 'i1',
      description: 'delete the test object',
      brief: 'go',
      mandateId: 'md1',
      l2Authorized: true
    })
    expect(brief).toMatch(/Real-state change \(L2\) is approved/)
    expect(brief).toMatch(/say what you changed and how to undo it/)
  })
})

describe('two ways a turn gets lost, both now in writing', () => {
  it('warns both doctrines about the JSON quote trap', async () => {
    // A finished analysis was lost because a doc string contained a table row with a raw double
    // quote inside it — the tool call never parsed, so the turn died before anything was recorded.
    const workerBrief = renderWorkerBrief({ assignmentId: 'a', intentId: 'i', description: 'd', brief: 'b', mandateId: 'm' })
    expect(workerBrief).toMatch(/never a ' \+|quote with 「」 or a single quote/i)
    const { COMMANDER_PROTOCOL_SECTION } = await import('../../src/protocol/sections')
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/QUOTE WITH 「」, NOT A DOUBLE QUOTE/)
  })

  it('tells the commander what to do with a worker that died silently', async () => {
    const { COMMANDER_PROTOCOL_SECTION } = await import('../../src/protocol/sections')
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/A WORKER THAT DIES SILENTLY KEEPS ITS INTENT HOSTAGE/)
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/stale_sessions/)
  })
})
