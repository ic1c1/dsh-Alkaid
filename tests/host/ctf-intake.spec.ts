import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor, renderWorkerBrief } from '../../src/host/runtime'
import { ctfCommanderTools } from '../../src/host/tools-ctf'
import { RuntimeFactory } from '../../src/host/tools'
import { platformGuard } from '../../src/domain/platform-guard'
import { classifyCommand, pathsInCommand } from '../../src/exec/backend'
import { targetsInCommand } from '../../src/domain/scope'

// "Give it a URL and get the platform's contents" is three things: a brief that says what to
// extract, a worker that can reach a logged-in page, and a way to register 20 challenges without
// 20 calls. The middle one is why logging in has to happen in the browser.

let dir: string
let runtime: AlkaidRuntime
let tools: ReturnType<typeof ctfCommanderTools>
const call = async (name: string, args: Record<string, unknown>) => {
  const found = tools.find((t) => t.name === name)
  if (found === undefined) throw new Error(`missing ${name}`)
  return JSON.parse(await found.execute(args, { agent: { session: { id: 's' } }, cwd: dir }))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-intake-'))
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('cup', 'solve', 'CTF: cup')
  const ctx = { get: () => runtime } as never
  tools = ctfCommanderTools(ctx, { get: () => runtime } as unknown as RuntimeFactory, {})
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

describe('platform intake in one dispatch', () => {
  it('registers a whole listing, and says what it skipped', async () => {
    const out = await call('ctf_challenge', {
      challenges: [
        { title: 'ez_upload', category: 'web', points: 500, solves: 55, flag_format: 'flag{...}', attempt_limit: 3 },
        { title: 'greeter', category: 'pwn', points: 300, solves: 12 },
        { points: 100 } // no title: cannot be identified, must be reported not guessed
      ]
    })
    expect(out.registered).toBe(2)
    expect(out.ok).toBe(false)
    expect(out.skipped[0].why).toMatch(/identity/)
    const board = await runtime.board()
    expect(board.challenges?.total).toBe(2)
    const first = (await runtime.engine.getChallenge('ch001'))!
    expect(first.attempt_limit).toBe(3)
    expect(first.quota_source).toBe('statement')
  })

  it('the intake brief names the fields, the API-first rule and the login wall', () => {
    const brief = renderWorkerBrief({
      assignmentId: 'a001',
      intentId: 'i001',
      description: 'onboard the platform',
      brief: 'https://ctf.example.com',
      mandateId: 'md001',
      template: 'intake'
    })
    expect(brief).toMatch(/BRIEF TEMPLATE: intake/)
    expect(brief).toMatch(/JSON API over scraping/)
    expect(brief).toMatch(/do NOT invent credentials/)
    expect(brief).toMatch(/waiting/)
    expect(brief).toMatch(/flag_format/)
    expect(brief).toMatch(/attempt limit/)
  })

  it('a credential POST to the platform is refused, so login is browser-only', () => {
    const command = 'curl -X POST https://ctf.example.com/api/auth/login -d user=a'
    const verdict = platformGuard({
      platformHosts: ['ctf.example.com'],
      targets: targetsInCommand(command),
      action: classifyCommand(command).action,
      paths: pathsInCommand(command),
      commandText: command
    })
    expect(verdict.refused).toBe(true)
    expect(verdict.reason).toMatch(/out of bounds/)
  })
})

describe('ctf_init is attach-or-create, not create-or-die', () => {
  it('attaches to an existing engagement instead of failing', async () => {
    // The harness pre-creates the graph in beforeEach, which is itself the realistic case: the
    // session's engagement may already exist when ctf_init is called.
    const first = await call('ctf_init', { competition: 'cup', platform: ['ctf.example.com'] })
    expect(first.ok).toBe(true)
    // A retry, a resume after a crash, or a second call in the same session must not throw.
    const again = await call('ctf_init', { competition: 'cup' })
    expect(again.ok).toBe(true)
    expect(again.attached).toBe(true)
    // And the earlier data is still there.
    expect(await runtime.engine.listChallenges()).toHaveLength(0)
  })

  it('refuses to attach under a different event name', async () => {
    await call('ctf_init', { competition: 'cup' })
    await expect(call('ctf_init', { competition: 'other cup' })).rejects.toThrow(/already holds the engagement/)
  })
})


describe('ctf_init honours its directory argument', () => {
  it('creates a separate engagement directory instead of colliding with the existing board', async () => {
    // A real RuntimeFactory resolves the session's pinned directory; the shared fake factory
    // in this file always returns the root runtime.
    const ctx = { get: () => runtime } as never
    const real = ctfCommanderTools(ctx, new RuntimeFactory(ctx as never), {})
    const exec = { agent: { session: { id: 's-dir' } }, cwd: dir }
    const run = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await real.find((t) => t.name === name)!.execute(args, exec))
    const out = await run('ctf_init', { competition: 'new cup', directory: 'preseason-check' })
    expect(out.ok).toBe(true)
    expect(out.root.replace(/\\/g, '/')).toContain('/preseason-check/.alkaid')
    // The old engagement in the workspace root is untouched.
    expect((await runtime.engine.store.loadProject()).origin).toBe('cup')
    // A second competition in the same workspace gets its own directory too.
    const other = await run('ctf_init', { competition: 'another cup', directory: 'other-cup' })
    expect(other.ok).toBe(true)
    expect(other.root).not.toBe(out.root)
  })
})

describe('the platform boundary is the only structural brake in competition mode', () => {
  it('says so when no platform hosts were registered', async () => {
    const out = await call('ctf_init', { competition: 'cup' })
    expect(out.platform_guard_off).toMatch(/NOT armed/)
    const armed = await call('ctf_init', { competition: 'cup', platform: ['ctf.example.com'] })
    expect(armed.platform_guard_off).toBeUndefined()
  })
})
