import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor } from '../../src/host/runtime'
import { ctfCommanderTools, type CtfToolOptions } from '../../src/host/tools-ctf'
import { RuntimeFactory, type AgentContext, type ToolDefinition } from '../../src/host/tools'
import { seatPlan, EFFORT_MINUTES, firstBloodWeight, type Challenge } from '../../src/domain/challenge'

// Team play is where an automation mistake is expensive: a container is exclusive, and two
// sessions that cannot see each other's leases will both take it. These tests are the guard.

let dir: string
let shared: string
let runtime: AlkaidRuntime
let tools: ToolDefinition[]

const challenge = (over: Partial<Challenge> = {}): Challenge => ({
  id: 'ch001',
  title: 'ez',
  category: 'web',
  points: 500,
  solves: 0,
  flag_format: null,
  status: 'open',
  attachments: [],
  target: null,
  intent_id: null,
  owner: null,
  flag: null,
  dropped_reason: null,
  created_at: '2026-11-13T00:00:00.000Z',
  updated_at: '2026-11-13T00:00:00.000Z',
  ...over
})

const build = (session: string, options: CtfToolOptions): ToolDefinition[] => {
  const ctx = { get: () => undefined } as unknown as AgentContext
  return ctfCommanderTools(ctx, new RuntimeFactory(ctx), options)
}

const call = async (list: ToolDefinition[], name: string, args: Record<string, unknown>, session: string) => {
  const found = list.find((t) => t.name === name)
  if (found === undefined) throw new Error(`missing tool ${name}`)
  return JSON.parse(await found.execute(args, { agent: { session: { id: session } }, cwd: dir }))
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-ctf-team-'))
  shared = join(dir, 'shared')
  await mkdir(shared, { recursive: true })
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('cup', 'solve', 'CTF: cup')
  tools = build('sess-a', { slotsFile: join(shared, 'slots.json'), teamFile: join(shared, 'team.json') })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

describe('one ledger for the whole competition', () => {
  it('a second session sees the first session’s lease instead of believing the slot is free', async () => {
    await call(tools, 'ctf_challenge', { title: 'a', points: 100 }, 'sess-a')
    const first = await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch001' }, 'sess-a')
    expect(first.ok).toBe(true)

    // A different session, on the same shared ledger.
    const other = build('sess-b', { slotsFile: join(shared, 'slots.json'), teamFile: join(shared, 'team.json') })
    const status = await call(other, 'ctf_slot', { action: 'status' }, 'sess-b')
    expect(status.held).toHaveLength(1)
    expect(status.held[0].challenge_id).toBe('ch001')

    await call(other, 'ctf_slot', { action: 'set-cap', cap: 1 }, 'sess-b')
    await call(other, 'ctf_challenge', { title: 'b', points: 100 }, 'sess-b')
    const blocked = await call(other, 'ctf_slot', { action: 'acquire', challenge_id: 'ch002' }, 'sess-b')
    expect(blocked.ok).toBe(false)
    expect(blocked.full).toBe(true)
  })

  it('refuses to release a slot that is not ours', async () => {
    await call(tools, 'ctf_challenge', { title: 'a', points: 100 }, 'sess-a')
    await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch001' }, 'sess-a')

    // A second installation that identifies itself as a different person.
    const teammate = build('sess-b', {
      slotsFile: join(shared, 'slots.json'),
      teamFile: join(shared, 'team.json'),
      operator: 'alice'
    })
    const refused = await call(teammate, 'ctf_slot', { action: 'release', challenge_id: 'ch001' }, 'sess-b')
    expect(refused.ok).toBe(false)
    expect(refused.refused).toBe(true)
    expect(refused.message).toMatch(/someone may be working/i)

    // The owner can.
    const released = await call(tools, 'ctf_slot', { action: 'release', challenge_id: 'ch001' }, 'sess-a')
    expect(released.ok).toBe(true)
  })
})

describe('roster', () => {
  it('stamps the owner on the challenge and refuses to lease it', async () => {
    await call(tools, 'ctf_challenge', { title: 'hard one', points: 800 }, 'sess-a')
    const claim = await call(tools, 'ctf_team', { action: 'claim', challenge_id: 'ch001', who: 'alice' }, 'sess-a')
    expect(claim.roster).toEqual({ ch001: 'alice' })
    expect((await runtime.engine.getChallenge('ch001'))?.owner).toBe('alice')

    const refused = await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch001' }, 'sess-a')
    expect(refused.ok).toBe(false)
    expect(refused.teammate).toBe('alice')

    await call(tools, 'ctf_team', { action: 'release', challenge_id: 'ch001' }, 'sess-a')
    expect((await runtime.engine.getChallenge('ch001'))?.owner).toBeNull()
    const ok = await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch001' }, 'sess-a')
    expect(ok.ok).toBe(true)
  })

  it('writes the roster where a second session can read it', async () => {
    await call(tools, 'ctf_team', { action: 'claim', challenge_id: 'ch001', who: 'bob' }, 'sess-a')
    expect(existsSync(join(shared, 'team.json'))).toBe(true)
    const other = build('sess-b', { slotsFile: join(shared, 'slots.json'), teamFile: join(shared, 'team.json') })
    const listed = await call(other, 'ctf_team', { action: 'list' }, 'sess-b')
    expect(listed.roster).toEqual({ ch001: 'bob' })
  })
})

describe('seat ranking', () => {
  it('is deterministic and puts cheap high-value challenges first', () => {
    const plan = seatPlan([
      challenge({ id: 'ch001', title: 'warmup', category: 'misc', points: 100, solves: 40 }),
      challenge({ id: 'ch002', title: 'zero-solve misc', category: 'misc', points: 500, solves: 0 }),
      challenge({ id: 'ch003', title: 'pwn monster', category: 'pwn', points: 1000, solves: 0 }),
      challenge({ id: 'ch004', title: 'done', status: 'solved', points: 300 }),
      challenge({ id: 'ch005', title: 'alice', owner: 'alice', points: 900 })
    ])
    expect(plan.fast.map((r) => r.id)).toEqual(['ch002', 'ch001'])
    expect(plan.blood.map((r) => r.id)).toEqual(['ch003'])
    expect(plan.skipped.map((s) => s.reason)).toEqual(['solved', 'teammate: alice'])
    // Same input twice, same plan — that is the whole reason it is code and not a hunch.
    expect(seatPlan([challenge({ id: 'ch002', title: 'x', category: 'misc', points: 500, solves: 0 })])).toEqual(
      seatPlan([challenge({ id: 'ch002', title: 'x', category: 'misc', points: 500, solves: 0 })])
    )
    expect(plan.formula).toMatch(/firstBloodWeight/)
  })

  it('weights a zero-solve challenge above a widely-solved one', () => {
    expect(firstBloodWeight(0)).toBeGreaterThan(firstBloodWeight(40))
    expect(EFFORT_MINUTES.misc).toBeLessThan(EFFORT_MINUTES.pwn ?? 999)
  })
})

describe('session windows', () => {
  it('drops nothing from the plan: expensive challenges with solvers land in `later`', () => {
    const plan = seatPlan([
      challenge({ id: 'ch001', title: 'expensive+solved', category: 'pwn', points: 900, solves: 40 }),
      challenge({ id: 'ch002', title: 'cheap', category: 'misc', points: 100, solves: 5 })
    ])
    expect(plan.fast.map((r) => r.id)).toEqual(['ch002'])
    expect(plan.blood).toEqual([])
    expect(plan.later.map((r) => r.id)).toEqual(['ch001'])
  })

  it('counts a container and a pile of attachments as extra effort', () => {
    const bare = seatPlan([challenge({ id: 'ch001', category: 'web', points: 100, solves: 1 })])
    const heavy = seatPlan([
      challenge({ id: 'ch001', category: 'web', points: 100, solves: 1, target: 'http://h:1', attachments: ['a', 'b', 'c', 'd'] })
    ])
    expect(heavy.later[0]?.effort_minutes ?? heavy.fast[0]?.effort_minutes).toBeGreaterThan(
      bare.later[0]?.effort_minutes ?? bare.fast[0]?.effort_minutes ?? 0
    )
  })
})

describe('external occupancy', () => {
  it('counts what we did not open against the cap', async () => {
    await call(tools, 'ctf_slot', { action: 'set-cap', cap: 2 }, 'sess-a')
    await call(tools, 'ctf_slot', { action: 'observe', challenge_id: 'ch003', owner: 'teammate:alice', source: 'page' }, 'sess-a')
    await call(tools, 'ctf_challenge', { title: 'ours', points: 100 }, 'sess-a')
    const first = await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch001' }, 'sess-a')
    expect(first.ok).toBe(true)

    await call(tools, 'ctf_challenge', { title: 'second', points: 100 }, 'sess-a')
    const blocked = await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch002' }, 'sess-a')
    expect(blocked.ok).toBe(false)
    expect(blocked.observed_external).toBe(1)
    expect(blocked.ours).toBe(1)

    // When the teammate frees theirs, the observation is withdrawn by hand.
    await call(tools, 'ctf_slot', { action: 'forget', challenge_id: 'ch003' }, 'sess-a')
    const ok = await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch002' }, 'sess-a')
    expect(ok.ok).toBe(true)
  })

  it('refuses to observe our own instance (that is a lease, not an observation)', async () => {
    const refused = await call(tools, 'ctf_slot', { action: 'observe', challenge_id: 'ch001', owner: 'me' }, 'sess-a').catch(
      (error: Error) => ({ thrown: error.message })
    )
    expect(refused.thrown).toMatch(/use action:"acquire"/)
  })
})

describe('the attempt budget', () => {
  it('spends a stated budget, counts no dry run, and refuses once it is gone', async () => {
    await call(tools, 'ctf_challenge', { title: 'one shot', points: 500, attempt_limit: 1 }, 'sess-a')

    // A dry run is our own gate: it must not consume the single attempt.
    const dry = await call(tools, 'ctf_flag', { challenge_id: 'ch001', flag: 'flag{x}', dry_run: true }, 'sess-a')
    expect(dry.sent).toBe(false)

    // The real one needs to be reproduced, because it is the last of one.
    const needs = await call(tools, 'ctf_flag', { challenge_id: 'ch001', flag: 'flag{x}' }, 'sess-a')
    expect(needs.needs_reproduction).toBe(true)

    const spent = await call(tools, 'ctf_flag', { challenge_id: 'ch001', flag: 'flag{x}', reproduced: true }, 'sess-a')
    expect(spent.attempts_remaining).toBe(0)

    const exhausted = await call(tools, 'ctf_flag', { challenge_id: 'ch001', flag: 'flag{x}', reproduced: true }, 'sess-a')
    expect(exhausted.quota_exhausted).toBe(true)
    expect(exhausted.escalate.ask).toMatch(/no attempts left/)
  })

  it('allows submissions freely while the statement states no limit', async () => {
    await call(tools, 'ctf_challenge', { title: 'unstated', points: 100 }, 'sess-a')
    const first = await call(tools, 'ctf_flag', { challenge_id: 'ch001', flag: 'flag{y}' }, 'sess-a')
    expect(first.ok).toBe(false) // only because the flag is not in our evidence
    expect(first.budget_unknown).toBe(true)
    const second = await call(tools, 'ctf_flag', { challenge_id: 'ch001', flag: 'flag{y}' }, 'sess-a')
    // No refusal for being unknown: the operator's default is "submit freely".
    expect(second.quota_exhausted).toBeUndefined()
    expect(second.needs_reproduction).toBeUndefined()
  })

  it('stops and asks the operator the moment a finite budget turns up', async () => {
    await call(tools, 'ctf_challenge', { title: 'surprise budget', points: 200 }, 'sess-a')
    // The platform's first response reveals two attempts left.
    const learned = await call(
      tools,
      'ctf_flag',
      { challenge_id: 'ch001', flag: 'flag{z}', attempts_remaining: 2 },
      'sess-a'
    )
    expect(learned.limit_discovered).toBe(true)
    expect(learned.escalate.ask).toMatch(/finite budget/)
    // Inferred total = remaining + already sent, and it is on the record now.
    const challenge = await runtime.engine.getChallenge('ch001')
    expect(challenge?.attempt_limit).toBe(3)
    expect(challenge?.quota_source).toBe('response')
    expect(challenge?.attempts_remaining).toBe(2)
  })
})

describe('the tools that answer a false negative', () => {
  it('ships a full-range scanner, because a whitelist is a hypothesis', async () => {
    const { CTF_TOOLS } = await import('../../src/host/ctf')
    expect(CTF_TOOLS.scan?.file).toBe('portscan.py')
    const { readFile } = await import('node:fs/promises')
    const source = await readFile('ctf/bin/portscan.py', 'utf8')
    expect(source).toMatch(/--control/)
    expect(source).toMatch(/不要据此断定目标没有服务/)
  })
})


describe('teammates change their instances while the competition runs', () => {
  it('refresh replaces the external snapshot in one write', async () => {
    await call(tools, 'ctf_slot', { action: 'set-cap', cap: 3 }, 'sess-a')
    await call(tools, 'ctf_slot', { action: 'observe', challenge_id: 'ch003', owner: 'teammate:alice' }, 'sess-a')
    let status = await call(tools, 'ctf_slot', { action: 'status' }, 'sess-a')
    expect(status.observed_external).toBe(1)

    // The teammate closed ch003 and opened two others: the platform page shows the new truth.
    await call(tools, 'ctf_slot', {
      action: 'refresh',
      observed: [
        { challenge_id: 'ch004', owner: 'teammate:bob' },
        { challenge_id: 'ch005', owner: 'unknown' }
      ]
    }, 'sess-a')
    status = await call(tools, 'ctf_slot', { action: 'status' }, 'sess-a')
    expect(status.observed_external).toBe(2)
    expect(Object.keys(status.observed).sort()).toEqual(['ch004', 'ch005'])
    // 2 external + 1 ours = 3 = cap -> the next acquire is refused and says why.
    expect((await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch001' }, 'sess-a')).ok).toBe(true)
    const full = await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch002' }, 'sess-a')
    expect(full.full).toBe(true)
    expect(full.observed_external).toBe(2)
    // An empty refresh clears the snapshot.
    await call(tools, 'ctf_slot', { action: 'refresh', observed: [] }, 'sess-a')
    expect((await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch002' }, 'sess-a')).ok).toBe(true)
  })

  it('an old observation expires instead of blocking us forever', async () => {
    const { readFile, writeFile } = await import('node:fs/promises')
    const ledger = join(shared, 'slots.json')
    await call(tools, 'ctf_slot', { action: 'set-cap', cap: 1 }, 'sess-a')
    await call(tools, 'ctf_slot', { action: 'observe', challenge_id: 'ch003', owner: 'teammate:alice' }, 'sess-a')
    expect((await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch001' }, 'sess-a')).full).toBe(true)

    // 16 minutes later the snapshot is stale: it no longer proves the teammate's container is live.
    const state = JSON.parse(await readFile(ledger, 'utf8')) as { observed: Record<string, { at: string }> }
    state.observed.ch003.at = new Date(Date.now() - 16 * 60_000).toISOString()
    await writeFile(ledger, JSON.stringify(state), 'utf8')

    const status = await call(tools, 'ctf_slot', { action: 'status' }, 'sess-a')
    expect(status.observed_stale).toBe(1)
    expect(status.observed_external).toBe(0)
    expect(status.stale_observed[0]).toContain('ch003')
    expect(status.stale_note).toMatch(/refresh/)
    expect((await call(tools, 'ctf_slot', { action: 'acquire', challenge_id: 'ch001' }, 'sess-a')).ok).toBe(true)
  })

  it('refresh refuses rows that try to claim our own instance is external', async () => {
    await expect(
      call(tools, 'ctf_slot', { action: 'refresh', observed: [{ challenge_id: 'ch001', owner: 'me' }] }, 'sess-a')
    ).rejects.toThrow(/ours/)
  })
})
