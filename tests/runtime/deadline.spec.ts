import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor, type NativeOps } from '../../src/host/runtime'
import { Watchdog } from '../../src/runtime/watchdog'
import { KnowledgeBase } from '../../src/kb/store'

let dir: string
let runtime: AlkaidRuntime
let interrupted: string[]

const ops: NativeOps = {
  spawn: async () => ({ sessionId: 'sess-w' }),
  send: async () => {},
  interrupt: async (sessionId) => {
    interrupted.push(sessionId)
  }
}

async function mandate() {
  return runtime.engine.createMandate({
    policy_version: 'v1',
    scope: { targets: ['10.0.0.5'], actions: ['scan', 'read', 'run'], backends: ['local'] },
    strength: 'read',
    source: 'user',
    basis: 'SOE-42'
  })
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-deadline-'))
  interrupted = []
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('P2-6 engagement deadline and per-attempt time box', () => {
  it('records the deadline and reports time left on the board', async () => {
    const deadline = new Date(Date.now() + 3_600_000).toISOString()
    runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    await runtime.init('acme', 'goal', 'SOE-42', deadline)
    const board = await runtime.board()
    expect(board.deadline_at).toBe(deadline)
    expect(board.time_left_ms).toBeGreaterThan(3_000_000)
    expect(board.time_left_ms).toBeLessThanOrEqual(3_600_000)
    expect(board.overdue).toBe(false)
  })

  it('refuses an already-expired deadline at init', async () => {
    runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    await expect(runtime.init('acme', 'goal', 'SOE-42', '2020-01-01T00:00:00Z')).rejects.toThrow(/past/i)
    await expect(runtime.init('acme', 'goal', 'SOE-42', 'not-a-date')).rejects.toThrow(/ISO instant/i)
  })

  it('marks the board overdue once the deadline has passed', async () => {
    const deadline = new Date(Date.now() + 600_000).toISOString()
    runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    await runtime.init('acme', 'goal', 'SOE-42', deadline)
    const file = join(rootFor(dir), 'project.json')
    const project = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    project.deadline_at = new Date(Date.now() - 60_000).toISOString()
    await writeFile(file, JSON.stringify(project, null, 2), 'utf8')
    const board = await runtime.board()
    expect(board.overdue).toBe(true)
    expect(board.time_left_ms).toBeLessThan(0)
  })

  it('warns before the deadline and escalates after it, without pausing anyone', async () => {
    runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    const deadline = new Date(Date.now() + 3_600_000).toISOString()
    await runtime.init('acme', 'goal', 'SOE-42', deadline)
    const m = await mandate()
    const [intent] = await runtime.reason([{ description: 'work', from: ['goal'] }])
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: m.id, brief: 'go' }, ops)

    // Stall detection is irrelevant here: only the deadline should fire.
    const calm = 48 * 3_600_000
    const soon = new Watchdog(runtime.engine, {
      stallMs: calm,
      maxActive: 8,
      now: Date.parse(deadline) - 5 * 60_000
    })
    const soonFindings = await soon.scan()
    expect(soonFindings.map((f) => f.reason)).toContain('deadline-soon')
    const soonReport = await soon.act(soonFindings, async () => false)
    expect(soonReport.actions.some((a) => a.op === 'write-watchdog-report')).toBe(true)
    expect((await runtime.engine.getAssignment(dispatched.assignment.id)).status).toBe('running')

    const past = new Watchdog(runtime.engine, {
      stallMs: calm,
      maxActive: 8,
      now: Date.parse(deadline) + 60_000
    })
    const pastFindings = await past.scan()
    expect(pastFindings.map((f) => f.reason)).toContain('deadline-reached')
    const pastReport = await past.act(pastFindings, async () => false)
    expect(pastReport.actions.some((a) => a.op === 'request-human')).toBe(true)
    // Running out of engagement time is a human decision: nobody gets paused.
    expect((await runtime.engine.getAssignment(dispatched.assignment.id)).status).toBe('running')
  })

  it('pauses an attempt whose own time box expired', async () => {
    runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    await runtime.init('acme', 'goal', 'SOE-42')
    const m = await mandate()
    const [intent] = await runtime.reason([{ description: 'work', from: ['goal'] }])
    const dispatched = await runtime.dispatch(
      { intent_id: intent!.id, mandate_id: m.id, brief: 'go', timebox_ms: 60_000 },
      ops
    )
    const stored = await runtime.engine.getAssignment(dispatched.assignment.id)
    const dog = new Watchdog(runtime.engine, {
      stallMs: 3_600_000,
      maxActive: 8,
      now: Date.parse(stored.deadline_at!) + 1_000
    })
    const findings = await dog.scan()
    expect(findings.map((f) => f.reason)).toContain('timebox-exceeded')
    await dog.act(findings, async (id) => {
      interrupted.push(id)
      return true
    })
    expect((await runtime.engine.getAssignment(dispatched.assignment.id)).status).toBe('paused')
    // act() interrupts by assignment id; the host maps it to the child session.
    expect(interrupted).toContain(dispatched.assignment.id)
  })
})

describe('P1-3 knowledge base wired through the runtime', () => {
  it('searches and curates through the runtime handle', async () => {
    const kbRoot = join(dir, 'kb')
    runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir, kbRoot })
    await runtime.init('acme', 'goal', 'SOE-42')
    expect(runtime.kbRootPath).toBe(kbRoot)
    expect(runtime.kb()).toBeInstanceOf(KnowledgeBase)

    const added = await runtime.kbAdd({ title: 'jboss jmx console', description: 'deploy a WAR through the JMX console', confidence: 'proposed' })
    expect((await runtime.kbSearch('jboss')).entries).toHaveLength(0)
    await runtime.kbPromote(added.entry.id, 'verified')
    const found = await runtime.kbSearch('jboss jmx')
    expect(found.entries.map((e) => e.id)).toEqual([added.entry.id])
    expect((await runtime.kbGet(added.entry.id)).description).toContain('JMX')
  })
})
