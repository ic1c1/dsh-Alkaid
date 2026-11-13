import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor, type NativeOps } from '../../src/host/runtime'

// A live practice run polled `alkaid_peek` 40 times in 35 minutes: progress reports did not wake
// the commander, so watching a worker meant asking repeatedly. These tests pin the fix and its
// throttle, because an unthrottled wake is its own failure mode.

let dir: string
let runtime: AlkaidRuntime
let woken: string[]

const ops = (): NativeOps => ({
  spawn: async () => ({ sessionId: 'sess-w' }),
  send: async () => undefined,
  interrupt: async () => undefined
})

const mandate = () =>
  runtime.engine.createMandate({
    policy_version: 'v1',
    scope: { targets: ['10.0.0.5'], actions: ['scan', 'read', 'run'], backends: ['local'] },
    strength: 'read',
    source: 'user',
    basis: 'test'
  })

const dispatch = async (): Promise<string> => {
  await mandate()
  const [intent] = await runtime.reason([{ description: 'probe', from: ['goal'] }])
  const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, ops())
  return dispatched.assignment.id
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-wake-'))
  woken = []
  runtime = new AlkaidRuntime({
    root: rootFor(dir),
    cwd: dir,
    progressWakeMs: 60_000,
    wake: { wakeCommander: async (_session: string, text: string) => void woken.push(text) }
  })
  await runtime.init('acme', 'goal', 'basis')
  runtime.setCommanderSession('sess-cmd')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

describe('progress wakes', () => {
  it('wakes once for a burst of progress reports, then again after the window', async () => {
    const id = await dispatch()
    await runtime.report({ assignment_id: id, kind: 'progress', text: 'parsed the statement' })
    await runtime.report({ assignment_id: id, kind: 'progress', text: 'found an upload form' })
    expect(woken).toHaveLength(1)
    expect(woken[0]).toMatch(/progress/)
    expect(woken[0]).toMatch(/alkaid_board/)

    // Pretend the window has passed.
    ;(runtime as unknown as { progressWokeAt: Map<string, number> }).progressWokeAt.set(id, Date.now() - 61_000)
    await runtime.report({ assignment_id: id, kind: 'progress', text: 'shell landed' })
    expect(woken).toHaveLength(2)
  })

  it('always wakes on a terminal report', async () => {
    const id = await dispatch()
    await runtime.report({ assignment_id: id, kind: 'progress', text: 'working' })
    const before = woken.length
    await runtime.report({ assignment_id: id, kind: 'ready', text: 'done' })
    expect(woken.length).toBe(before + 1)
    expect(woken.at(-1)).toMatch(/ready/)
  })
})

describe('progress wakes can be switched off', () => {
  it('never wakes on progress when the window is zero', async () => {
    await rm(dir, { recursive: true, force: true })
    dir = await mkdtemp(join(tmpdir(), 'alkaid-wake-off-'))
    woken = []
    runtime = new AlkaidRuntime({
      root: rootFor(dir),
      cwd: dir,
      progressWakeMs: 0,
      wake: { wakeCommander: async (_session: string, text: string) => void woken.push(text) }
    })
    await runtime.init('acme', 'goal', 'basis')
    runtime.setCommanderSession('sess-cmd')
    const id = await dispatch()
    await runtime.report({ assignment_id: id, kind: 'progress', text: 'working' })
    expect(woken).toEqual([])
    await runtime.report({ assignment_id: id, kind: 'ready', text: 'done' })
    expect(woken).toHaveLength(1)
  })
})
