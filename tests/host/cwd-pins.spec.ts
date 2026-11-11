import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import {
  clearSessionEngagement,
  engagementBaseDir,
  liveSessionCwd,
  pinSessionEngagement,
  resetSessionEngagements,
  withinDir
} from '../../src/host/cwd'

// A pin decides which `.alkaid/` a session reads and writes. Everything downstream —
// board, spawn cwd, the read-only panel, and the subagent-end event handler that feeds
// the guardrail tracker — resolves through these three functions, so they are the
// place to pin the behaviour down.

let home: string

let previousPinsPath: string | undefined

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'alkaid-pins-'))
  previousPinsPath = process.env.ALKAID_PINS_PATH
  process.env.ALKAID_PINS_PATH = join(home, 'alkaid-session-pins.json')
  resetSessionEngagements()
})

afterEach(async () => {
  if (previousPinsPath === undefined) delete process.env.ALKAID_PINS_PATH
  else process.env.ALKAID_PINS_PATH = previousPinsPath
  await rm(home, { recursive: true, force: true })
})

const session = { id: 'sess-1' }
const ctxWith = (cwd: string): any => ({ get: (name: string) => (name === 'workingDirectory' ? { get: () => cwd } : undefined) })

describe('engagement pins', () => {
  // A pin only makes sense for a directory that exists: production creates it before
  // pinning, and a stale pin (directory deleted) is now dropped on load.
  const make = (...parts: string[]): string => {
    const dir = join(...parts)
    mkdirSync(dir, { recursive: true })
    return dir
  }

  it('resolves to the working directory until a pin exists', () => {
    const work = join(home, 'work')
    expect(liveSessionCwd(ctxWith(work), session)).toBe(work)
  })

  it('wins over the working directory once pinned, and keeps its base', () => {
    const work = join(home, 'work')
    const shzq = make(work, 'shzq')
    const ctx = ctxWith(work)
    pinSessionEngagement(session, shzq, work)
    expect(liveSessionCwd(ctx, session)).toBe(shzq)
    // The base is what a second pin resolves against: without it, a pin would nest
    // inside itself (`one` -> `one/one`).
    expect(engagementBaseDir(ctx, session)).toBe(work)
  })

  it('survives a reload, so a resumed session does not read the wrong engagement', () => {
    const work = join(home, 'work')
    const shzq = make(work, 'shzq')
    pinSessionEngagement(session, shzq, work)
    const file = join(home, 'alkaid-session-pins.json')
    expect(existsSync(file)).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf8')).pins['sess-1']).toEqual({ dir: shzq, base: work })
  })

  it('forgets a pin when cleared', () => {
    const work = join(home, 'work')
    const ctx = ctxWith(work)
    pinSessionEngagement(session, make(work, 'shzq'), work)
    clearSessionEngagement(session)
    expect(liveSessionCwd(ctx, session)).toBe(work)
  })

  it('bounds directories to the workspace', () => {
    const work = join(home, 'work')
    expect(withinDir(work, join(work, 'shzq'))).toBe(true)
    expect(withinDir(work, work)).toBe(true)
    expect(withinDir(work, join(home, 'workx'))).toBe(false)
    expect(withinDir(work, join(home, 'other'))).toBe(false)
    expect(withinDir('relative', join('relative', 'x'))).toBe(false)
  })
})
