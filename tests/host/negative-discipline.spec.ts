import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor, type NativeOps } from '../../src/host/runtime'

// The class, not the incident: a negative conclusion from a self-imposed probe, then compounding.
// Three mechanisms answer it — coverage on the fact, supersession of the wrong conclusion, and a
// loop signal when one intent keeps getting dispatched without closing.

let dir: string
let runtime: AlkaidRuntime
const ops = (): NativeOps => ({
  spawn: async () => ({ sessionId: 'w' }),
  send: async () => undefined,
  interrupt: async () => undefined
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-negative-'))
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('cup', 'solve', 'CTF: cup')
  await runtime.engine.createMandate({
    policy_version: 'v1',
    scope: { targets: ['*'], actions: ['scan', 'read', 'run', 'probe', 'write', 'exploit'], backends: ['local'] },
    strength: 'read',
    source: 'user',
    basis: 'ctf'
  })
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

const dispatch = async (): Promise<{ intent: string; assignment: string }> => {
  const [intent] = await runtime.reason([{ description: 'find the service', from: ['goal'] }])
  const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'probe' }, ops())
  return { intent: intent!.id, assignment: dispatched.assignment.id }
}

describe('a negative finding must say what it covered', () => {
  it('flags the fact and still stores it', async () => {
    const { assignment } = await dispatch()
    const reported = await runtime.report({
      assignment_id: assignment,
      kind: 'progress',
      text: 'checked the usual ports',
      facts: [{ title: 'vault 未部署', summary: 'the vault service is not deployed on either node' }]
    })
    expect(reported.coverage_gaps).toEqual(['vault 未部署'])
    // Stored anyway: the observation happened, and hiding it would be its own lie.
    expect(reported.fact_ids).toHaveLength(1)
  })

  it('is quiet when the negative carries coverage', async () => {
    const { assignment } = await dispatch()
    const reported = await runtime.report({
      assignment_id: assignment,
      kind: 'progress',
      text: 'scanned the full range',
      facts: [
        {
          title: 'vault 未部署',
          summary: 'no listener on 1-20000',
          coverage: 'ports 1-20000 on 172.16.12.254, control port 80 answered'
        }
      ]
    })
    expect(reported.coverage_gaps).toBeUndefined()
  })
})

describe('a wrong conclusion is superseded, not forgotten', () => {
  it('marks the old fact with the one that corrected it', async () => {
    const { assignment } = await dispatch()
    const first = await runtime.report({
      assignment_id: assignment,
      kind: 'progress',
      text: 'first pass',
      facts: [{ title: 'vault 未部署', summary: 'not on 80/443/3000', coverage: 'those three ports, control 22' }]
    })
    const second = await runtime.report({
      assignment_id: assignment,
      kind: 'progress',
      text: 'full scan',
      facts: [
        {
          title: 'vault 在 8090',
          summary: 'listening on 8090, found by 1-20000 scan',
          coverage: 'ports 1-20000, control 80',
          supersedes: first.fact_ids
        }
      ]
    })
    const board = await runtime.board({ facts: 'full' })
    const old = board.facts.find((f) => f.id === first.fact_ids[0])
    expect(old?.superseded_by).toBe(second.fact_ids[0])
    const corrected = board.facts.find((f) => f.id === second.fact_ids[0])
    expect(corrected?.superseded_by).toBeNull()
    expect(corrected?.coverage).toMatch(/1-20000/)
  })
})

describe('head-butting a wall is visible', () => {
  it('reports an intent that keeps getting dispatched without closing', async () => {
    const { intent, assignment } = await dispatch()
    // Retries in the real thing look like this: the attempt ends, a successor takes over.
    let last = assignment
    for (let i = 0; i < 2; i += 1) {
      await runtime.engine.setAssignmentStatus(last, 'interrupted')
      // Interrupting the attempt does not release the claim; resuming hands it to the successor.
      await runtime.engine.store.updateIntent(intent, { claimed_by: null })
      const again = await runtime.dispatch(
        { intent_id: intent, mandate_id: 'md001', brief: 'again', resume_of: last },
        ops()
      )
      last = again.assignment.id
    }
    const board = await runtime.board()
    expect((await runtime.engine.listAssignments()).filter((a) => a.intent_id === intent)).toHaveLength(3)
    const loop = board.loops.find((l) => l.intent_id === intent)
    expect(loop?.dispatches).toBe(3)
  })
})

describe('the other parents of a false negative', () => {
  it('nags when a coverage statement carries no quantity', async () => {
    const { assignment } = await dispatch()
    const reported = await runtime.report({
      assignment_id: assignment,
      kind: 'progress',
      text: 'looked around',
      facts: [{ title: '未发现 vault', summary: 'nothing on the internal range', coverage: '扫了内网段' }]
    })
    expect(reported.coverage_thin).toEqual(['未发现 vault'])
  })

  it('says nothing when the coverage has a size', async () => {
    const { assignment } = await dispatch()
    const reported = await runtime.report({
      assignment_id: assignment,
      kind: 'progress',
      text: 'scanned',
      facts: [
        {
          title: '未发现 vault',
          summary: 'nothing on the internal range',
          coverage: '8 个实例、2 个节点、1-20000 端口'
        }
      ]
    })
    expect(reported.coverage_thin).toBeUndefined()
  })
})
