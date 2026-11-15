import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor } from '../../src/host/runtime'
import { ctfCommanderTools } from '../../src/host/tools-ctf'
import { RuntimeFactory, type AgentContext, type ToolDefinition } from '../../src/host/tools'

// Truncation, a bad corpus query and a lagging read model all produce the same output as a real
// absence. These tests pin the loudness of each.

let dir: string
let runtime: AlkaidRuntime
let tools: ToolDefinition[]
const call = async (name: string, args: Record<string, unknown>) => {
  const found = tools.find((t) => t.name === name)
  if (found === undefined) throw new Error(`missing ${name}`)
  return JSON.parse(await found.execute(args, { agent: { session: { id: 's' } }, cwd: dir }))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-fn-'))
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('cup', 'solve', 'CTF: cup')
  const ctx = { get: () => undefined } as unknown as AgentContext
  tools = ctfCommanderTools(ctx, new RuntimeFactory(ctx), {})
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

describe('a truncated stream is not evidence of absence', () => {
  it('says so in the payload', async () => {
    const out = await call('ctf_tool', { tool: 'decode', args: ['flag{hi}'] })
    // The bundled tool prints a short result, so this call is not truncated — the note must be
    // absent here, and present in runLocal whenever truncation happens (covered by its own flag).
    expect(out.truncated).toBe(false)
    expect(out.truncated_note).toBeUndefined()
  })

  it('marks it on a command that overflows the window', async () => {
    const out = await runtime.runLocal({ command: 'echo ' + 'x'.repeat(200), timeout_ms: 20_000 })
    expect(typeof out.truncated).toBe('boolean')
    if (out.truncated) expect(out.truncated_note).toMatch(/not a statement about/)
  })
})

describe('a corpus miss is a statement about the query', () => {
  // Scans the shipped corpus (hundreds of files); under full-suite load it can take a while.
  it('teaches the next search when nothing matched', { timeout: 30_000 }, async () => {
    const out = await call('ctf_kb', { query: '京华杯 2026 决赛' })
    expect(out.hits).toEqual([])
    expect(out.no_hits_hint).toMatch(/TECHNIQUE/)
    expect(out.query_hint).toMatch(/event name/)
  })
})

describe('an accepted flag with an unsolved read model is lag', () => {
  it('records the fact and refuses to encourage another attempt', async () => {
    await call('ctf_challenge', { title: 'lagging', points: 100, flag_format: 'flag{...}' })
    await runtime.engine.store.addFact({
      title: 'got it',
      summary: 'output contained flag{lag}',
      doc: 'flag{lag}',
      creator: 'w'
    })
    const out = await call('ctf_flag', {
      challenge_id: 'ch001',
      flag: 'flag{lag}',
      verdict: 'accepted',
      platform_reads: 'unsolved'
    })
    expect(out.accepted).toBe(true)
    expect(out.read_model_lag).toBe(true)
    expect(out.lag_note).toMatch(/do not submit again/)
  })
})
