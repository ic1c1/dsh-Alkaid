import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor, type NativeOps } from '../../src/host/runtime'

// One operator's cleanup exposed that "who is alive" was recorded in four places — host sessions,
// assignment status, intent claims and the board's own count — with no consistency guarantee. The
// result: a kill that did not stick, a count that said 0 while eight sessions were alive, and
// intents shown as running long after their assignment had finished.

let dir: string
let runtime: AlkaidRuntime
const spawns: string[] = []
const ops = (): NativeOps => ({
  spawn: async () => {
    const id = `w${spawns.length + 1}`
    spawns.push(id)
    return { sessionId: id }
  },
  send: async () => undefined,
  interrupt: async () => undefined
})

beforeEach(async () => {
  spawns.length = 0
  dir = await mkdtemp(join(tmpdir(), 'alkaid-live-'))
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir, maxLiveWorkers: 3 })
  await runtime.init('cup', 'solve', 'CTF: cup')
  await runtime.engine.createMandate({
    policy_version: 'v1',
    scope: { targets: ['*'], actions: ['read', 'run', 'scan'], backends: ['local'] },
    strength: 'read',
    source: 'user',
    basis: 'ctf'
  })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

const dispatch = async (description: string) => {
  const [intent] = await runtime.reason([{ description, from: ['goal'] }])
  return runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, ops())
}

describe('liveness has one writer', () => {
  it('counts live sessions, not statuses', async () => {
    const a = await dispatch('one')
    expect((await runtime.engine.getAssignment(a.assignment.id)).session_open).toBe(true)
    expect((await runtime.board()).counts.active).toBe(1)
    // A worker that reports `ready` is finished with the assignment: the session closes.
    await runtime.report({ assignment_id: a.assignment.id, kind: 'ready', text: 'done', facts: [{ title: 'x', summary: 'y' }] })
    const after = await runtime.engine.getAssignment(a.assignment.id)
    expect(after.status).toBe('ready')
    expect(after.session_open).toBe(false)
    expect((await runtime.board()).counts.active).toBe(0)
  })

  it('refuses to dispatch past the live-session cap and names who is alive', async () => {
    await dispatch('one')
    await dispatch('two')
    await dispatch('three')
    await expect(dispatch('four')).rejects.toThrow(/worker sessions are alive \(limit 3\)/)
    await expect(dispatch('four')).rejects.toThrow(/a0\d\d/)
  })
})

describe('a kill sticks', () => {
  it('closes the session and refuses to resurrect on a late report', async () => {
    const a = await dispatch('probe')
    await runtime.kill(a.assignment.id, ops(), 'operator stop')
    const killed = await runtime.engine.getAssignment(a.assignment.id)
    expect(killed.status).toBe('cancelled')
    expect(killed.session_open).toBe(false)

    // The dying worker's last word arrives after the kill.
    const late = await runtime.report({
      assignment_id: a.assignment.id,
      kind: 'progress',
      text: 'still here',
      facts: [{ title: 'late fact', summary: 'recorded anyway' }]
    })
    expect(late.late).toBe(true)
    expect(late.fact_ids).toHaveLength(1)
    const after = await runtime.engine.getAssignment(a.assignment.id)
    expect(after.status).toBe('cancelled')
    expect(after.session_open).toBe(false)
    const intent = await runtime.engine.store.getIntent(a.assignment.intent_id)
    expect(intent.claimed_by).toBeNull()
  })
})

describe('frontier follows liveness, not the claim field', () => {
  it('reports a stale claim as available and names it', async () => {
    const a = await dispatch('probe')
    await runtime.engine.setAssignmentStatus(a.assignment.id, 'cancelled')
    await runtime.engine.closeWorkerSession(a.assignment.id, 'test: session gone') // session died; claim left behind
    const board = await runtime.board()
    expect(board.frontier.running).toHaveLength(0)
    expect(board.frontier.available.some((i) => i.id === a.assignment.intent_id)).toBe(true)
    expect(board.stale_claims).toEqual([a.assignment.intent_id])
  })
})

describe('a session that goes quiet', () => {
  it('shows up as stale instead of counting as work in progress', async () => {
    const a = await dispatch('probe')
    const fresh = await runtime.board()
    expect(fresh.stale_sessions).toEqual([])
    // A subagent that dies without a closing message never reports, so nothing closes its session.
    await runtime.engine.setAssignmentStatus(a.assignment.id, 'running', {
      last_seen_at: new Date(Date.now() - 20 * 60_000).toISOString()
    })
    const board = await runtime.board()
    expect(board.stale_sessions.map((s) => s.assignment_id)).toEqual([a.assignment.id])
    expect(board.stale_sessions[0]!.silent_ms).toBeGreaterThan(15 * 60_000)
    // Killing it releases the session and the intent — the documented remedy.
    await runtime.kill(a.assignment.id, ops(), 'died silently')
    expect((await runtime.board()).stale_sessions).toEqual([])
    expect((await runtime.engine.store.getIntent(a.assignment.intent_id)).claimed_by).toBeNull()
  })
})
