import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ctfCorpora, searchKb } from '../../src/host/ctf'
import { ASSIGNMENT_TEMPLATES } from '../../src/domain/assignment'
import { renderBriefTemplate } from '../../src/protocol/brief-templates'

// The corpus is the part that makes the mode stronger than a prompt, so its shape is
// pinned: the six top-level files, one playbook per category, and retrieval that finds them.
const roots = ctfCorpora()

describe('CTF doctrine corpus', () => {
  it('ships the six entry documents', () => {
    for (const name of ['00-纪律.md', '10-六步循环.md', '20-手法库.md', '21-死路库.md', '30-题型索引.md', '40-工具与路径.md']) {
      expect(existsSync(join(roots.doctrine, name)), name).toBe(true)
    }
  })

  it('ships one playbook per category', () => {
    const dir = join(roots.doctrine, 'playbooks')
    const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort()
    expect(files).toEqual([
      'ai-ml.md',
      'crypto.md',
      'forensics.md',
      'malware.md',
      'misc.md',
      'osint.md',
      'pwn.md',
      'reverse.md',
      'web.md'
    ])
  })

  it('keeps every playbook small enough to read in one window', () => {
    const dir = join(roots.doctrine, 'playbooks')
    for (const file of readdirSync(dir)) {
      const bytes = readFileSync(join(dir, file), 'utf8').length
      // A playbook nobody can read in one pass is a playbook nobody reads.
      expect(bytes, `${file} is ${bytes} bytes`).toBeLessThan(6000)
    }
  })

  it('is retrievable by technique, not by challenge name', () => {
    const hits = searchKb([roots.doctrine], 'tcache')
    expect(hits.hits.length).toBeGreaterThan(0)
    expect(hits.hits[0]?.file).toMatch(/pwn\.md$/)
  })
})

describe('verify template', () => {
  it('is a first-class brief shape', () => {
    expect(ASSIGNMENT_TEMPLATES).toContain('verify')
  })

  it('tells a worker to distrust the claim and to name the verdict', () => {
    const text = renderBriefTemplate('verify', '15m')
    expect(text).toMatch(/read-only/i)
    expect(text).toMatch(/confirmed.*inconclusive.*falsified/is)
    expect(text).toMatch(/15m/)
    // The counter-example instruction is the part that makes it verification rather than
    // agreeing politely.
    expect(text).toMatch(/counter-example/i)
  })
})

describe('team options', () => {
  it('takes the shared ledger and roster from the environment when the row config is silent', async () => {
    const { ctfToolOptionsOf } = await import('../../src/host/config')
    const before = { ...process.env }
    try {
      process.env.ALKAID_CTF_SLOTS_FILE = 'D:/cup/slots.json'
      process.env.ALKAID_CTF_TEAM_FILE = 'D:/cup/team.json'
      process.env.ALKAID_CTF_OPERATOR = 'alice'
      const fromEnv = ctfToolOptionsOf({ ctf: { enabled: true } })
      expect(fromEnv.slotsFile).toMatch(/slots\.json$/)
      expect(fromEnv.teamFile).toMatch(/team\.json$/)
      expect(fromEnv.operator).toBe('alice')

      // Row config still wins.
      const fromConfig = ctfToolOptionsOf({ ctf: { enabled: true, operator: 'bob', slotsFile: 'D:/other/s.json' } })
      expect(fromConfig.operator).toBe('bob')
      expect(fromConfig.slotsFile).toMatch(/other/)
    } finally {
      for (const key of ['ALKAID_CTF_SLOTS_FILE', 'ALKAID_CTF_TEAM_FILE', 'ALKAID_CTF_OPERATOR']) {
        if (before[key] === undefined) delete process.env[key]
        else process.env[key] = before[key]
      }
    }
  })
})
