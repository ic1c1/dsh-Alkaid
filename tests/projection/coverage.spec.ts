import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidEngine } from '../../src/engine/engine'
import { buildBoard } from '../../src/projection/readmodel'

// Coverage is the answer to "I checked it" — computed from anchors, never self-reported.
// The live failure it prevents: an engagement that had tested 14 of 130 enumerated chunks
// and still announced "no surface here".

let dir: string
let engine: AlkaidEngine

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-coverage-'))
  engine = new AlkaidEngine(join(dir, '.alkaid'))
  await engine.init('acme', 'goal', 'SOE-1')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
})

const fact = async (assets: string[], title: string): Promise<void> => {
  await engine.store.addFact({ title, summary: `${title} observed`, creator: 'w', assets })
}

describe('asset coverage', () => {
  it('reports no percentage before anything is enumerated', async () => {
    const board = await buildBoard(engine)
    expect(board.coverage.denominator).toBe(0)
    expect(board.coverage.pct).toBeNull()
  })

  it('counts an asset as tested only when a fact is anchored to it', async () => {
    const a = await engine.addAsset({ label: 'https://h.example/a', type: 'endpoint' })
    const b = await engine.addAsset({ label: 'https://h.example/b', type: 'endpoint' })
    await fact([a.id], 'a returns 200')
    const board = await buildBoard(engine)
    expect(board.coverage.denominator).toBe(2)
    expect(board.coverage.tested).toBe(1)
    expect(board.coverage.pct).toBe(50)
    expect(board.coverage.untested.map((u) => u.id)).toEqual([b.id])
    expect(board.coverage.untested_total).toBe(1)
  })

  it('dedupes repeats so the denominator does not inflate', async () => {
    const first = await engine.addAsset({ label: 'https://h.example/x?id=1' })
    const second = await engine.addAsset({ label: 'https://h.example/x?id=2' })
    expect(second.id).toBe(first.id)
    const board = await buildBoard(engine)
    expect(board.coverage.denominator).toBe(1)
  })

  it('breaks coverage down by type', async () => {
    const host = await engine.addAsset({ label: 'h.example', type: 'host' })
    await engine.addAsset({ label: '10.0.0.5', type: 'ip' })
    await fact([host.id], 'host resolves')
    const board = await buildBoard(engine)
    const byType = Object.fromEntries(board.coverage.by_type.map((t) => [t.type, t]))
    expect(byType.host).toEqual({ type: 'host', total: 1, tested: 1 })
    expect(byType.ip).toEqual({ type: 'ip', total: 1, tested: 0 })
  })
})
