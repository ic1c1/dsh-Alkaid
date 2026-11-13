import { describe, it, expect } from 'vitest'
import { acquireLease, leaseOf, readLease, releaseLease, renewLease, type LeaseFile } from '../../src/host/ctf-browser-lease'

// Playwright is one shared MCP instance. Two workers driving it click each other's buttons; the
// doctrine said "one at a time" and nothing enforced it. This is the enforcement.

const empty: LeaseFile = { lease: null, last_evicted: null }
const T0 = 1_700_000_000_000

describe('browser lease', () => {
  it('lets one owner in and refuses the second with who and how long', () => {
    const first = acquireLease(empty, 'a001', 'read the challenge list', T0)
    expect(first.result.ok).toBe(true)
    const second = acquireLease(first.file, 'a002', 'submit a flag', T0 + 30_000)
    expect(second.result.ok).toBe(false)
    if (second.result.ok) throw new Error('unreachable')
    expect(second.result.holder.owner).toBe('a001')
    expect(second.result.reason).toMatch(/one shared/)
    expect(second.result.waited_ms).toBe(30_000)
  })

  it('is re-entrant for the same owner', () => {
    const first = acquireLease(empty, 'a001', 'x', T0)
    const again = acquireLease(first.file, 'a001', 'x', T0 + 1_000)
    expect(again.result.ok).toBe(true)
    expect(again.result.ok && again.result.lease.acquired_at).toBe(T0)
  })

  it('renew keeps it alive, and it expires without renewal', () => {
    const first = acquireLease(empty, 'a001', 'x', T0)
    const renewed = renewLease(first.file, 'a001', T0 + 9 * 60_000)
    expect(leaseOf(renewed, T0 + 10 * 60_000 + 1)).not.toBeNull()
    // Never renewed: a dead worker must not lock the team out.
    expect(leaseOf(first.file, T0 + 11 * 60_000)).toBeNull()
  })

  it('only the holder releases', () => {
    const first = acquireLease(empty, 'a001', 'x', T0)
    expect(releaseLease(first.file, 'a002', T0).ok).toBe(false)
    const released = releaseLease(first.file, 'a001', T0)
    expect(released.ok).toBe(true)
    expect(released.file.lease).toBeNull()
    expect(readLease('/nonexistent-dir-for-test')).toEqual({ lease: null, last_evicted: null })
  })
})
