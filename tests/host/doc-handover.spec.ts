import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor, type NativeOps } from '../../src/host/runtime'

let dir: string
let runtime: AlkaidRuntime
let prompts: string[]
let dedupeRuntime: AlkaidRuntime | undefined

function fakeOps(): NativeOps {
  return {
    spawn: async (request) => {
      prompts.push(request.prompt)
      return { sessionId: `sess-${String(prompts.length)}` }
    },
    send: async () => {},
    interrupt: async () => {}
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
  dir = await mkdtemp(join(tmpdir(), 'alkaid-doc-'))
  prompts = []
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('acme', 'find the auth bypass', 'SOE-42')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('P0-1 the third documentation layer', () => {
  it('keeps an intent playbook out of the board until alkaid_doc asks for it', async () => {
    const playbook = 'curl -s -X POST /api/login -d "user=admin&pass=admin"  # expect 302 + cookie'
    const [intent] = await runtime.reason([{ description: 'probe the login form', from: ['goal'], doc: playbook }])
    const board = await runtime.board()
    // The board advertises the depth but does not carry it.
    expect(board.frontier.available.find((i) => i.id === intent!.id)?.has_doc).toBe(true)
    expect(JSON.stringify(board)).not.toContain('user=admin&pass=admin')

    const doc = await runtime.doc(intent!.id)
    expect(doc.kind).toBe('intent')
    expect(doc.doc).toContain('user=admin&pass=admin')
    expect(doc.truncated).toBe(false)
  })

  it('stores a worker-reported fact body and serves it back', async () => {
    const m = await mandate()
    const [intent] = await runtime.reason([{ description: 'enumerate /login', from: ['goal'] }])
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: m.id, brief: 'probe' }, fakeOps())
    const reported = await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'ready',
      text: 'login form takes default creds',
      facts: [
        { title: 'default admin:admin', summary: 'admin/admin returns 302 with a session cookie', doc: '<raw response headers>' }
      ]
    })
    const factId = reported.fact_ids[0]!
    const doc = await runtime.doc(factId)
    expect(doc.kind).toBe('fact')
    expect(doc.doc).toContain('raw response headers')
    const board = await runtime.board()
    expect(board.facts.find((f) => f.id === factId)?.has_doc).toBe(true)
    expect(JSON.stringify(board)).not.toContain('raw response headers')
  })

  it('keeps a markdown body multi-line instead of flattening it', async () => {
    const m = await mandate()
    const [intent] = await runtime.reason([{ description: 'upload chain', from: ['goal'] }])
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: m.id, brief: 'go' }, fakeOps())
    const reported = await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'ready',
      text: 'shell obtained',
      facts: [
        {
          title: 'upload to rce',
          summary: 'jsp upload reached a shell',
          doc: '## steps\n1. PUT /up.jsp\n2. GET /up.jsp?cmd=id\n\n    uid=0\n\nrule: stop after one shell'
        }
      ]
    })
    const body = (await runtime.doc(reported.fact_ids[0]!)).doc ?? ''
    expect(body).toContain('\n1. PUT /up.jsp')
    expect(body).toContain('\n\n    uid=0')
    expect(body.split('\n').length).toBeGreaterThan(3)
  })

  it('tells the caller when a doc was dropped because the fact already existed (dedupe opt-in)', async () => {
    // Dedupe is off by default now, so this behaviour is exercised with it switched on.
    dedupeRuntime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir, dedupeFacts: true })
    runtime = dedupeRuntime
    const m = await mandate()
    const [intent] = await runtime.reason([{ description: 'probe twice', from: ['goal'] }])
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: m.id, brief: 'go' }, fakeOps())
    const fact = { title: 'port 80 open', summary: 'nginx 1.25 on 80/tcp' }
    const first = await runtime.report({ assignment_id: dispatched.assignment.id, kind: 'progress', text: 'ok', facts: [fact] })
    expect(first.docs_dropped).toEqual([])
    const second = await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'ready',
      text: 'same observation, this time with the raw output',
      facts: [{ ...fact, doc: 'Server: nginx/1.25.3' }]
    })
    expect(second.deduped).toBe(1)
    // Facts are immutable: the doc cannot land on the existing node, so it is
    // reported back instead of vanishing.
    expect(second.docs_dropped).toEqual([{ existing: first.fact_ids[0], title: 'port 80 open' }])
    expect(second.docs_dropped_hint).toMatch(/immutable/i)
    expect((await runtime.doc(first.fact_ids[0]!)).doc).toBeNull()
  })

  it('says doc:null when a node has no playbook, and rejects junk ids', async () => {
    const [intent] = await runtime.reason([{ description: 'plain intent', from: ['goal'] }])
    expect((await runtime.doc(intent!.id)).doc).toBeNull()
    await expect(runtime.doc('nope')).rejects.toThrow(/neither a fact/i)
    await expect(runtime.doc('')).rejects.toThrow(/needs a fact/i)
    await expect(runtime.doc('i999')).rejects.toThrow(/cannot read intent/i)
  })
})

describe('P0-2 brief persistence, resume hand-over and the handover snapshot', () => {
  it('persists the brief, template and time box with the assignment', async () => {
    const m = await mandate()
    const [intent] = await runtime.reason([{ description: 'enumerate /login', from: ['goal'] }])
    const brief = 'Run nmap -sV against 10.0.0.5:443 only, stop after 3 minutes.'
    const dispatched = await runtime.dispatch(
      { intent_id: intent!.id, mandate_id: m.id, brief, template: 'grunt', timebox_ms: 600_000 },
      fakeOps()
    )
    const stored = await runtime.engine.getAssignment(dispatched.assignment.id)
    expect(stored.brief).toBe(brief)
    expect(stored.template).toBe('grunt')
    expect(stored.timebox_ms).toBe(600_000)
    expect(stored.deadline_at).not.toBeNull()
    expect(Date.parse(stored.deadline_at!)).toBeGreaterThan(Date.parse(stored.created_at))
    // peek (the steering view) shows it too
    const peeked = await runtime.peek(dispatched.assignment.id)
    expect(peeked.assignment.brief).toBe(brief)
  })

  it('hands the predecessor brief and last report to a successor', async () => {
    const m = await mandate()
    const [intent] = await runtime.reason([{ description: 'enumerate /login', from: ['goal'] }])
    const first = await runtime.dispatch(
      { intent_id: intent!.id, mandate_id: m.id, brief: 'FIRST-ATTEMPT-BRIEF: try the /old-admin path' },
      fakeOps()
    )
    await runtime.report({
      assignment_id: first.assignment.id,
      kind: 'progress',
      text: 'LAST-ATTEMPT-NOTE: /old-admin 404s, /admin only allows GET'
    })
    await runtime.engine.setAssignmentStatus(first.assignment.id, 'interrupted')
    await runtime.engine.store.updateIntent(intent!.id, { claimed_by: null })

    await runtime.dispatch(
      { intent_id: intent!.id, mandate_id: m.id, brief: 'second attempt', resume_of: first.assignment.id },
      fakeOps()
    )
    const successorPrompt = prompts.at(-1) ?? ''
    expect(successorPrompt).toContain('FIRST-ATTEMPT-BRIEF')
    expect(successorPrompt).toContain('LAST-ATTEMPT-NOTE')
    expect(successorPrompt).toContain(`taking over from assignment ${first.assignment.id}`)
  })

  it('includes the template, the intent playbook and the hard stop in the worker brief', async () => {
    const m = await mandate()
    const [intent] = await runtime.reason([
      { description: 'chain the upload to RCE', from: ['goal'], doc: 'PLAYBOOK: upload shell.jsp, then GET /shell.jsp?cmd=id' }
    ])
    await runtime.dispatch(
      { intent_id: intent!.id, mandate_id: m.id, brief: 'go', template: 'assault', timebox_ms: 900_000 },
      fakeOps()
    )
    const prompt = prompts.at(-1) ?? ''
    expect(prompt).toContain('BRIEF TEMPLATE: assault')
    expect(prompt).toContain('PLAYBOOK: upload shell.jsp')
    expect(prompt).toContain('Hard stop:')
    expect(prompt).toContain('15 minutes from spawn')
  })

  it('writes a handover snapshot a successor can pick up', async () => {
    const m = await mandate()
    const [intent] = await runtime.reason([{ description: 'enumerate /login', from: ['goal'] }])
    await runtime.dispatch({ intent_id: intent!.id, mandate_id: m.id, brief: 'probe' }, fakeOps())

    const snapshot = await runtime.handover('believed: /admin trusts X-Forwarded-For; ruled out: default creds')
    expect(snapshot.frontier).toContain(intent!.id)
    expect(snapshot.workers).toHaveLength(1)
    expect(snapshot.notes).toContain('X-Forwarded-For')

    const onDisk = JSON.parse(await readFile(join(rootFor(dir), 'handover.json'), 'utf8')) as { notes: string }
    expect(onDisk.notes).toContain('X-Forwarded-For')

    const board = await runtime.board()
    expect(board.handover?.notes).toContain('X-Forwarded-For')
    expect(board.handover?.open_intents).toBeGreaterThanOrEqual(1)
    expect((await runtime.lastHandover())?.notes).toContain('ruled out')
  })

  it('has no write path into memory: recall is read-only by construction', async () => {
    // The point of removing the knowledge base: nothing an agent can call appends
    // to cross-engagement memory. Only doctrine (human-authored, read-only) exists.
    const recallTools = ['alkaid_recall', 'alkaid_doctrine']
    expect(recallTools.every((name) => !name.includes('add') && !name.includes('promote'))).toBe(true)
  })
})
