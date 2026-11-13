import { describe, it, expect } from 'vitest'
import { checkFlagShape, submissionStop, summariseChallenges, type Challenge } from '../../src/domain/challenge'

const challenge = (over: Partial<Challenge> = {}): Challenge => ({
  id: 'ch001',
  title: 'ez_upload',
  category: 'web',
  points: 500,
  solves: 0,
  flag_format: 'flag{...}',
  status: 'open',
  attachments: [],
  target: null,
  intent_id: null,
  flag: null,
  dropped_reason: null,
  created_at: '2026-11-13T00:00:00.000Z',
  updated_at: '2026-11-13T00:00:00.000Z',
  ...over
})

describe('flag shape', () => {
  it('accepts a flag that matches the announced prefix', () => {
    expect(checkFlagShape('flag{abc123}', 'flag{...}').ok).toBe(true)
  })

  it('rejects truncation, placeholders and prefix mismatches', () => {
    expect(checkFlagShape('flag{abc\n}', null).reasons.join()).toMatch(/newline/)
    expect(checkFlagShape('flag{xxxx}', null).ok).toBe(false)
    expect(checkFlagShape('ctf{abc}', 'flag{...}').reasons.join()).toMatch(/prefix/)
  })

  it('notices surrounding whitespace, which is how a copy-paste dies', () => {
    expect(checkFlagShape(' flag{abc} ', null).reasons.join()).toMatch(/whitespace/)
  })
})

describe('submission tiers', () => {
  it('stops exactly at the tiers, not after them', () => {
    expect(submissionStop(39).stop).toBe(false)
    expect(submissionStop(40).stop).toBe(true)
    expect(submissionStop(40).tier).toBe(40)
    expect(submissionStop(120).stop).toBe(true)
    expect(submissionStop(121).stop).toBe(false)
    expect(submissionStop(40).message).toMatch(/your reading|YOUR reading/i)
  })
})

describe('scoreboard', () => {
  it('counts solved points, categories and the hanging pool', () => {
    const summary = summariseChallenges([
      challenge({ id: 'ch001', status: 'solved', points: 500, category: 'web' }),
      challenge({ id: 'ch002', title: 'b', status: 'solving', points: 300, category: 'pwn' }),
      challenge({ id: 'ch003', title: 'c', status: 'dropped', points: 900 }),
      challenge({ id: 'ch004', title: 'd', status: 'blocked', category: 'crypto' })
    ])
    expect(summary.total).toBe(4)
    expect(summary.solved_points).toBe(500)
    expect(summary.solved_by_category).toEqual({ web: 1 })
    expect(summary.by_status).toMatchObject({ solved: 1, solving: 1, dropped: 1, blocked: 1 })
    expect(summary.hanging.map((h) => h.id)).toEqual(['ch002', 'ch004'])
  })
})
