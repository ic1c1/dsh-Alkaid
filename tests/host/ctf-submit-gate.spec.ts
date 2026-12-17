import { describe, it, expect } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor } from '../../src/host/runtime'
import type { NativeOps } from '../../src/host/runtime'
import { seatPlan, summariseChallenges } from '../../src/domain/challenge'
import { renderBriefTemplate } from '../../src/protocol/brief-templates'
import { checkGate, noteSend, type SubmitGateState } from '../../src/host/ctf-submit-gate'
import { ctfCommanderTools } from '../../src/host/tools-ctf'
import { RuntimeFactory } from '../../src/host/tools'

// The reference package carries both a rate gate and a tiered submit gate, and both exist because
// of damage: ~1800 submissions at a challenge whose answer was already right. Our submission is
// automatic, so the brake is mechanical, not a sentence in a prompt.

const fresh = (): SubmitGateState => ({
  last_sent_at: 0,
  per_challenge: {},
  window_started_at: 0,
  tripped_until: 0,
  trip_reason: null
})

const T0 = 1_700_000_000_000

describe('minimum interval', () => {
  it('refuses a second submission inside the interval and says how long to wait', () => {
    const state = noteSend(fresh(), 'ch001', T0, null)
    const verdict = checkGate(state, 'ch001', T0 + 400)
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toMatch(/too soon/)
    expect(verdict.retry_after_ms).toBe(1_100)
  })

  it('allows the next one after it', () => {
    const state = noteSend(fresh(), 'ch001', T0, null)
    expect(checkGate(state, 'ch001', T0 + 2_000).ok).toBe(true)
  })
})

describe('per-challenge flood', () => {
  it('stops at the cap, and says it is our reading being enumerated', () => {
    let state = fresh()
    for (let i = 0; i < 40; i += 1) state = noteSend(state, 'ch001', T0 + i * 2_000, null)
    const verdict = checkGate(state, 'ch001', T0 + 200_000)
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toMatch(/variants of OUR reading/)
  })

  it('counts per challenge, so another challenge is unaffected', () => {
    let state = fresh()
    for (let i = 0; i < 40; i += 1) state = noteSend(state, 'ch001', T0 + i * 2_000, null)
    expect(checkGate(state, 'ch002', T0 + 200_000).ok).toBe(true)
  })
})

describe('platform pushback', () => {
  it('trips on 429 and refuses everything until the window passes', () => {
    const state = noteSend(fresh(), 'ch001', T0, 'HTTP/1.1 429 Too Many Requests')
    const tripped = checkGate(state, 'ch001', T0 + 1_000)
    expect(tripped.ok).toBe(false)
    expect(tripped.tripped).toBe(true)
    expect(tripped.reason).toMatch(/Do not retry in a loop/)
    expect(checkGate(state, 'ch999', T0 + 1_000).tripped).toBe(true)
    expect(checkGate(state, 'ch001', T0 + 6 * 60_000).ok).toBe(true)
  })

  it('recognises Chinese rate-limit wording too', () => {
    const state = noteSend(fresh(), 'ch001', T0, '{"detail":"提交失败：该账号提交受限"}')
    expect(state.tripped_until).toBeGreaterThan(T0)
    expect(state.trip_reason).toMatch(/提交受限/)
  })

  it('leaves a normal wrong verdict alone', () => {
    const state = noteSend(fresh(), 'ch001', T0, '{"correct":false,"solves":13}')
    expect(state.tripped_until).toBe(0)
  })
})

describe('the budget stays visible where decisions are made', () => {
  it('seat rows carry the remaining attempts, and say it in words', async () => {
    const row = (id: string, limit: number | null, remaining: number | null) => ({
      id,
      title: id,
      category: 'misc' as const,
      points: 100,
      solves: 1,
      flag_format: null,
      status: 'open' as const,
      attachments: [],
      target: null,
      intent_id: null,
      owner: null,
      attempt_limit: limit,
      attempts_remaining: remaining,
      quota_source: 'statement' as const,
      flag: null,
      dropped_reason: null,
      created_at: '2026-11-13T00:00:00.000Z',
      updated_at: '2026-11-13T00:00:00.000Z'
    })
    const plan = seatPlan([row('ch001', 3, 1), row('ch002', null, null), row('ch003', 3, 0)])
    const all = [...plan.fast, ...plan.blood, ...(plan.later ?? [])]
    expect(all.find((r) => r.id === 'ch001')?.attempts_note).toBe('1 left')
    expect(all.find((r) => r.id === 'ch002')?.attempts_note).toBe('unknown')
    expect(all.find((r) => r.id === 'ch003')?.attempts_note).toBe('exhausted')
  })

  it('the board lists tight and unknown budgets separately', async () => {
    const base = {
      title: 'x',
      category: 'misc' as const,
      points: 100,
      solves: 1,
      flag_format: null,
      status: 'open' as const,
      attachments: [],
      target: null,
      intent_id: null,
      owner: null,
      quota_source: 'statement' as const,
      flag: null,
      dropped_reason: null,
      created_at: '2026-11-13T00:00:00.000Z',
      updated_at: '2026-11-13T00:00:00.000Z'
    }
    const summary = summariseChallenges([
      { ...base, id: 'ch001', attempt_limit: 3, attempts_remaining: 1 },
      { ...base, id: 'ch002', attempt_limit: null, attempts_remaining: null },
      { ...base, id: 'ch003', attempt_limit: 10, attempts_remaining: 9 }
    ])
    expect(summary.budget.tight.map((b) => b.id)).toEqual(['ch001'])
    expect(summary.budget.unknown).toEqual(['ch002'])
  })

  it('the submit brief asks for the remaining count', async () => {
    expect(renderBriefTemplate('submit', '10 minutes')).toMatch(/how many attempts are left/)
  })
})

describe('one submit worker per challenge at a time', () => {
  it('refuses a second in-flight submit for the same challenge', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alkaid-submit-once-'))
    const runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    const ops = (): NativeOps => ({
      spawn: async () => ({ sessionId: 'w' }),
      send: async () => undefined,
      interrupt: async () => undefined
    })
    try {
      await runtime.init('cup', 'solve', 'CTF: cup')
      await runtime.engine.createMandate({
        policy_version: 'v1',
        scope: { targets: ['*'], actions: ['read', 'run', 'submit', 'write'], backends: ['local'] },
        strength: 'read',
        source: 'user',
        basis: 'ctf'
      })
      await runtime.engine.upsertChallenge({ title: 'one shot', points: 100, attempt_limit: 3 })
      const [a] = await runtime.reason([{ description: 'submit ch001', from: ['goal'], challenge_id: 'ch001' }])
      const first = await runtime.dispatch(
        { intent_id: a!.id, mandate_id: 'md001', brief: 'submit FLAG{x}', template: 'submit' },
        ops()
      )
      expect(first.assignment.template).toBe('submit')

      // A second, separately reasoned intent for the same challenge must not start another runner.
      const [b] = await runtime.reason([{ description: 'submit it again, differently', from: ['goal'], challenge_id: 'ch001' }])
      await expect(
        runtime.dispatch({ intent_id: b!.id, mandate_id: 'md001', brief: 'submit FLAG{y}', template: 'submit' }, ops())
      ).rejects.toThrow(/already has a submit worker in flight/)

      // Another challenge is unaffected.
      await runtime.engine.upsertChallenge({ title: 'other', points: 100 })
      const [c] = await runtime.reason([{ description: 'submit ch002', from: ['goal'], challenge_id: 'ch002' }])
      const second = await runtime.dispatch(
        { intent_id: c!.id, mandate_id: 'md001', brief: 'submit FLAG{z}', template: 'submit' },
        ops()
      )
      expect(second.assignment.intent_id).toBe(c!.id)
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8 })
    }
  })
})

describe('the executor is the layer that counts sends', () => {
  it('throttles a submission POST that does not come through ctf_flag', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alkaid-exec-gate-'))
    const runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    try {
      await runtime.init('cup', 'solve', 'CTF: cup')
      await runtime.engine.createMandate({
        policy_version: 'v1',
        scope: { targets: ['*'], actions: ['read', 'run', 'write', 'submit'], backends: ['local'] },
        strength: 'read',
        source: 'user',
        basis: 'ctf'
      })
      await runtime.engine.store.setCompetition({
        sessions: [],
        session_end_mode: 'unknown',
        grace_seconds: 0,
        hosts: ['ctf.example.com']
      })
      const [intent] = await runtime.reason([{ description: 'submit', from: ['goal'], challenge_id: 'ch001' }])
      const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, {
        spawn: async () => ({ sessionId: 'w' }),
        send: async () => undefined,
        interrupt: async () => undefined
      })
      const post = 'curl -X POST https://ctf.example.com/api/v1/submit -d "flag=x"'
      await runtime.execStart({ assignment_id: dispatched.assignment.id, command: post })
      // The second one is inside the minimum interval: the executor refuses it even though no
      // ctf_flag call was involved — that was the bypass.
      await expect(runtime.execStart({ assignment_id: dispatched.assignment.id, command: post })).rejects.toThrow(
        /too soon/
      )
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8 })
    }
  })
})

describe('the brake is for sends, not for records', () => {
  it('records a flag the worker already sent, even inside the minimum interval', async () => {
    // The worker posts the flag, then the commander records it. Refusing the record made the
    // commander look throttled for doing the right thing — and the platform never saw a second send.
    const dir = await mkdtemp(join(tmpdir(), 'alkaid-record-'))
    const runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    const ctx = { get: () => runtime }
    const tools = ctfCommanderTools(ctx, new RuntimeFactory(ctx), {})
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(
        await tools.find((t) => t.name === name)!.execute(args, { agent: { session: { id: 's' } }, cwd: dir })
      )
    try {
      await runtime.init('cup', 'solve', 'CTF')
      await call('ctf_init', { competition: 'cup', platform: ['ctf.example.com'] })
      await call('ctf_challenge', { challenges: [{ title: 'v', category: 'web', points: 100, attempt_limit: 3 }] })
      const [intent] = await runtime.reason([{ description: 'solve', from: ['goal'], challenge_id: 'ch001' }])
      const dispatched = await runtime.dispatch(
        { intent_id: intent!.id, mandate_id: 'md001', brief: 'go' },
        { spawn: async () => ({ sessionId: 'w' }), send: async () => undefined, interrupt: async () => undefined }
      )
      // The worker sends it; the executor throttles sends.
      await runtime.execStart({
        assignment_id: dispatched.assignment.id,
        command: 'curl -sS -X POST "https://ctf.example.com/api/v1/submit" -d "flag=FLAG{s}"'
      })
      // The commander records the platform's answer immediately: this must not be refused.
      const recorded = await call('ctf_flag', {
        challenge_id: 'ch001',
        flag: 'FLAG{s}',
        verdict: 'accepted',
        platform_response: '{"correct":true}'
      })
      expect(recorded.accepted).toBe(true)
      expect(recorded.throttled).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 8 })
    }
  })
})
