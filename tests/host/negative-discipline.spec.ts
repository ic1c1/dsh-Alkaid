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

describe('many workers on one challenge is visible even when the intent is re-worded', () => {
  it('aggregates by challenge, not by intent id', async () => {
    // The real failure: ten dispatches on SAMPLE-022 spread over nine different intents, because
    // each re-wording of the plan got a fresh id. An intent-keyed signal saw nothing.
    await runtime.engine.upsertChallenge({ title: 'vault 022', points: 500 })
    const challengeId = 'ch001'
    await runtime.engine.upsertChallenge({ title: 'vault 022', intent_id: 'i001' })

    let last: string | null = null
    for (const wording of ['look on node8', 'try node10 instead', 'scan the whole range']) {
      const [intent] = await runtime.reason([
        { description: wording, from: ['goal'], challenge_id: challengeId }
      ])
      if (last !== null) await runtime.engine.store.updateIntent(last, { claimed_by: null })
      const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, ops())
      last = intent!.id
      await runtime.engine.setAssignmentStatus(dispatched.assignment.id, 'interrupted')
    }

    const board = await runtime.board()
    const loop = board.loops.find((l) => l.challenge_id === challengeId)
    expect(loop?.dispatches).toBe(3)
    expect(loop?.templates.join(' ')).toMatch(/个意图/)
  })

  it('stops counting a challenge once it is solved', async () => {
    await runtime.engine.upsertChallenge({ title: 'solved one', points: 100 })
    await runtime.engine.upsertChallenge({ title: 'solved one', status: 'solved', flag: 'flag{x}' })
    const [intent] = await runtime.reason([{ description: 'work', from: ['goal'], challenge_id: 'ch001' }])
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, ops())
    await runtime.engine.setAssignmentStatus(dispatched.assignment.id, 'interrupted')
    for (const _ of [1, 2]) {
      await runtime.engine.store.updateIntent(intent!.id, { claimed_by: null })
      const again = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, ops())
      await runtime.engine.setAssignmentStatus(again.assignment.id, 'interrupted')
    }
    const board = await runtime.board()
    expect(board.loops.find((l) => l.challenge_id === 'ch001')).toBeUndefined()
  })
})

describe('verification has to be independent to mean anything', () => {
  const solveOnce = async (challengeId: string): Promise<{ intentId: string; assignmentId: string }> => {
    const [intent] = await runtime.reason([
      { description: 'solve it', from: ['goal'], challenge_id: challengeId }
    ])
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, ops())
    await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'ready',
      text: 'flag found',
      facts: [{ title: 'flag', summary: 'flag{secret}', doc: '$ cat flag\nflag{secret}' }]
    })
    return { intentId: intent!.id, assignmentId: dispatched.assignment.id }
  }

  it('refuses to verify by resuming the attempt it is checking', async () => {
    await runtime.engine.upsertChallenge({ title: 'target', points: 100 })
    const solved = await solveOnce('ch001')
    const verifying = await runtime.verify(solved.intentId, 'check the flag')
    expect(verifying.kind).toBe('verification')
    expect(verifying.verifies).toBe(solved.intentId)
    await expect(
      runtime.dispatch(
        { intent_id: verifying.id, mandate_id: 'md001', brief: 're-check', resume_of: solved.assignmentId },
        ops()
      )
    ).rejects.toThrow(/cannot resume the attempt it is meant to check/)
  })

  it('refuses a brief that already contains the answer', async () => {
    await runtime.engine.upsertChallenge({ title: 'target', points: 100 })
    const solved = await solveOnce('ch001')
    await runtime.engine.upsertChallenge({ title: 'target', flag: 'flag{secret}' })
    const verifying = await runtime.verify(solved.intentId, 'check the flag')
    await expect(
      runtime.dispatch({ intent_id: verifying.id, mandate_id: 'md001', brief: 'confirm it is flag{secret}' }, ops())
    ).rejects.toThrow(/verifier that is handed the answer/)
  })

  it('allows an independent verification', async () => {
    await runtime.engine.upsertChallenge({ title: 'target', points: 100 })
    const solved = await solveOnce('ch001')
    await runtime.engine.upsertChallenge({ title: 'target', flag: 'flag{secret}' })
    const verifying = await runtime.verify(solved.intentId, 'check the flag')
    const dispatched = await runtime.dispatch(
      { intent_id: verifying.id, mandate_id: 'md001', brief: 'get the flag yourself and report the exact string' },
      ops()
    )
    expect(dispatched.assignment.intent_id).toBe(verifying.id)
  })
})
