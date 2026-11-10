import { describe, it, expect } from 'vitest'
import { actionCovers } from '../../src/domain/scope'

// Measured failure this pins: a mandate minted with actions ['scan','read'] refused
// every `curl` (classified `fetch`) with "outside mandate scope", so the worker fell
// back to the raw shell mounted in its preset — the engagement then ran with zero
// execution records and no mandate enforcement at all.

describe('mandate action coverage', () => {
  it('treats read-only classes as one authorisation concept', () => {
    for (const granted of ['read', 'fetch', 'scan']) {
      for (const needed of ['read', 'fetch', 'scan']) {
        expect(actionCovers([granted], needed), `${granted} -> ${needed}`).toBe(true)
      }
    }
  })

  it('keeps the read-only grant from covering state-changing classes', () => {
    for (const needed of ['write', 'submit', 'credential', 'exploit']) {
      expect(actionCovers(['read', 'fetch', 'scan'], needed), needed).toBe(false)
    }
  })

  it('still lets an explicit grant through, and run cover the read-only family', () => {
    expect(actionCovers(['write'], 'write')).toBe(true)
    expect(actionCovers(['run'], 'fetch')).toBe(true)
    expect(actionCovers(['run'], 'exploit')).toBe(false)
  })

  it('refuses everything when nothing read-only was granted', () => {
    expect(actionCovers(['write'], 'fetch')).toBe(false)
    expect(actionCovers([], 'read')).toBe(false)
  })
})
