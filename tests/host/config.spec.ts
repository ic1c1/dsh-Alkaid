// Row config is untrusted YAML: a typo must degrade gracefully, never break activation.
import { afterAll, describe, expect, it } from 'vitest'
import { ctfToolOptionsOf, dshHomeOf, precedentIndexOf } from '../../src/host/config.js'

describe('precedentIndexOf', () => {
  it('is off by default and reads index.root when given', () => {
    const before = process.env.ALKAID_INDEX_PATH
    delete process.env.ALKAID_INDEX_PATH
    try {
      expect(precedentIndexOf(undefined)).toBeNull()
      expect(precedentIndexOf({})).toBeNull()
      expect(precedentIndexOf({ index: { root: '  D:/idx  ' } })).toMatch(/idx$/)
    } finally {
      if (before !== undefined) process.env.ALKAID_INDEX_PATH = before
    }
  })
})

describe('ctfToolOptionsOf', () => {
  const keys = ['ALKAID_CTF_SLOTS_FILE', 'ALKAID_CTF_TEAM_FILE', 'ALKAID_CTF_OPERATOR']
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  const clear = (): void => {
    for (const k of keys) delete process.env[k]
  }
  afterAll(clear)
  afterAll(() => {
    for (const k of keys) {
      if (saved[k] !== undefined) process.env[k] = saved[k]
    }
  })

  it('reads the row config first', () => {
    clear()
    const out = ctfToolOptionsOf({ ctf: { slotsFile: 'D:/cup/slots.json', teamFile: 'D:/cup/team.json', operator: 'alice' } })
    expect(out.slotsFile).toMatch(/slots\.json$/)
    expect(out.teamFile).toMatch(/team\.json$/)
    expect(out.operator).toBe('alice')
  })

  it('falls back to the environment, and drops malformed values', () => {
    clear()
    process.env.ALKAID_CTF_OPERATOR = 'bob'
    expect(ctfToolOptionsOf(undefined).operator).toBe('bob')
    expect(ctfToolOptionsOf({ ctf: { operator: '   ' } }).operator).toBe('bob')
    expect(ctfToolOptionsOf({ ctf: 'nope' }).operator).toBe('bob')
    clear()
    expect(ctfToolOptionsOf({})).toEqual({})
  })
})

describe('dshHomeOf', () => {
  it('prefers DSH_HOME and falls back to ~/.dsh', () => {
    const before = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = 'D:/custom-dsh'
      expect(dshHomeOf().replace(/\\/g, '/')).toBe('D:/custom-dsh')
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
    }
  })
})
