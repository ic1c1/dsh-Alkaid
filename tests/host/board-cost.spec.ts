import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor } from '../../src/host/runtime'

// A live engagement re-read a 30-60KB board a dozen times and blew its context on facts it
// already had. These tests pin the two escape hatches: slim facts, and `since`.

let dir: string
let runtime: AlkaidRuntime

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-board-cost-'))
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('cup', 'solve', 'CTF: cup')
  for (let i = 0; i < 12; i += 1) {
    await runtime.engine.store.addFact({
      title: `fact ${i}`,
      summary: `x`.repeat(400),
      creator: 'w',
      assets: []
    })
  }
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

describe('board payload', () => {
  it('is slim by default and says so', async () => {
    const slim = await runtime.board()
    expect(slim.facts_mode).toBe('slim')
    expect(slim.facts_total).toBe(12)
    expect(slim.facts.every((f) => f.summary === '')).toBe(true)
    expect(slim.facts[0]?.title).toBe('fact 0')
  })

  it('returns summaries only when asked', async () => {
    const full = await runtime.board({ facts: 'full' })
    expect(full.facts_mode).toBe('full')
    expect(full.facts.some((f) => f.summary.length > 0)).toBe(true)
  })

  it('filters by since, and an unparsable since does not silently hide everything', async () => {
    const all = await runtime.board()
    const future = await runtime.board({ since: new Date(Date.now() + 60_000).toISOString() })
    expect(future.facts).toHaveLength(0)
    expect(all.facts.length).toBe(12)
    const junk = await runtime.board({ since: 'not-a-date' })
    expect(junk.facts.length).toBe(12)
  })
})
