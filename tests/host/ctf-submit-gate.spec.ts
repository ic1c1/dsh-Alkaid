import { describe, it, expect } from 'vitest'
import { checkGate, noteSend, type SubmitGateState } from '../../src/host/ctf-submit-gate'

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
