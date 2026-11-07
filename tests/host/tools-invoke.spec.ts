import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commanderTools, workerTools, RuntimeFactory, type AgentContext, type ToolDefinition } from '../../src/host/tools'

// The registration tests prove WHICH tools exist. These prove they are WIRED:
// every call goes through the real ToolDefinition.execute with the argument shape
// the model is told to send, so an argument-mapping slip (a field read under the
// wrong name, a value passed through unparsed) fails here instead of silently in
// a live engagement.
//
// Both exec stubs carry `cwd` on purpose: without it cwdOf() falls back to
// process.cwd(), and the very first test would create its engagement inside the
// repository instead of a temp directory.

let dir: string
let prompts: { preset: string; prompt: string }[]
let ctx: AgentContext
let factory: RuntimeFactory
let commander: ToolDefinition[]
let worker: ToolDefinition[]

const tool = (list: ToolDefinition[], name: string): ToolDefinition => {
  const found = list.find((t) => t.name === name)
  if (found === undefined) throw new Error(`tool ${name} is not registered`)
  return found
}

const call = async (
  list: ToolDefinition[],
  name: string,
  args: Record<string, unknown>,
  exec: unknown
): Promise<any> => JSON.parse(await tool(list, name).execute(args, exec))

const commanderExec = (): unknown => ({ agent: { session: { id: 'sess-cmd' } }, cwd: dir })
const workerExec = (): unknown => ({ agent: { session: { id: 'sess-w-1' } }, cwd: dir })

const c = (name: string, args: Record<string, unknown> = {}): Promise<any> => call(commander, name, args, commanderExec())
const w = (name: string, args: Record<string, unknown> = {}): Promise<any> => call(worker, name, args, workerExec())

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-tools-invoke-'))
  prompts = []
  ctx = {
    get(name: string) {
      if (name === 'subagents') {
        return {
          startActivation: async (request: {
            request?: { agentPreset?: string; prompt?: { text?: string }[] }
          }) => {
            prompts.push({
              preset: String(request.request?.agentPreset),
              prompt: request.request?.prompt?.[0]?.text ?? ''
            })
            return { childId: 'sess-w-1' }
          },
          sendMessage: async () => undefined,
          interrupt: async () => undefined
        }
      }
      return undefined
    },
    tools: {
      register: () => () => undefined,
      guard: () => () => undefined
    }
  }
  factory = new RuntimeFactory(ctx, { kbRoot: join(dir, 'kb') })
  commander = commanderTools(ctx, factory)
  worker = workerTools(ctx, factory)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const initEngagement = async (deadline?: string): Promise<void> => {
  await c('alkaid_init', {
    origin: 'acme',
    goal: 'find the auth bypass',
    authorization: 'SOE-42',
    targets: ['10.0.0.5'],
    actions: ['scan', 'read', 'run'],
    ...(deadline === undefined ? {} : { deadline })
  })
}

const dispatchOne = async (extra: Record<string, unknown> = {}): Promise<string> => {
  const intents = await c('alkaid_reason', { intents: [{ description: 'work', from: ['goal'] }] })
  const dispatched = await c('alkaid_spawn', {
    intent_id: intents[0].id,
    mandate_id: 'md001',
    brief: 'go',
    ...extra
  })
  return String(dispatched.assignment.id)
}

describe('commander tools are wired end to end', () => {
  it('alkaid_init accepts a deadline and the board reports the clock', async () => {
    const deadline = new Date(Date.now() + 2 * 3_600_000).toISOString()
    await initEngagement(deadline)
    const board = await c('alkaid_board')
    expect(board.present).toBe(true)
    expect(board.deadline_at).toBe(deadline)
    expect(board.time_left_ms).toBeGreaterThan(0)
    expect(board.overdue).toBe(false)
  })

  it('alkaid_init rejects a deadline in the past', async () => {
    await expect(initEngagement('2020-01-01T00:00:00Z')).rejects.toThrow(/past/i)
  })

  it('alkaid_reason stores the doc and alkaid_doc reads it back', async () => {
    await initEngagement()
    const intents = await c('alkaid_reason', {
      intents: [{ description: 'probe /admin', from: ['goal'], doc: 'curl -i http://10.0.0.5/admin' }]
    })
    const id = String(intents[0].id)
    const board = await c('alkaid_board')
    expect(board.frontier.available.find((i: { id: string }) => i.id === id)?.has_doc).toBe(true)
    const doc = await c('alkaid_doc', { id })
    expect(doc.kind).toBe('intent')
    expect(doc.doc).toContain('curl -i')
  })

  it('alkaid_spawn persists brief/template/time box and briefs the worker with them', async () => {
    await initEngagement()
    await dispatchOne({ brief: 'Run nmap -sV on 10.0.0.5:443 only.', template: 'grunt', timebox_ms: 300_000 })
    const workers = await c('alkaid_board')
    const assignment = workers.assignments[0]
    expect(assignment.template).toBe('grunt')
    expect(assignment.deadline_at).not.toBeNull()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.preset).toBe('alkaid-worker')
    expect(prompts[0]?.prompt).toContain('BRIEF TEMPLATE: grunt')
    expect(prompts[0]?.prompt).toContain('nmap -sV')
    expect(prompts[0]?.prompt).toContain('Hard stop:')
    // The persisted brief is what a successor would receive.
    const peeked = await c('alkaid_peek', { assignment_id: assignment.id })
    expect(peeked.assignment.brief).toContain('nmap -sV')
    expect(peeked.assignment.timebox_ms).toBe(300_000)
  })

  it('alkaid_handover writes a snapshot the board then summarises', async () => {
    await initEngagement()
    await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    const snapshot = await c('alkaid_handover', { notes: 'ruled out default creds' })
    expect(snapshot.frontier).toHaveLength(1)
    const board = await c('alkaid_board')
    expect(board.handover.notes).toContain('default creds')
  })

  it('alkaid_kb_add merges duplicates, refuses near-duplicates, and promote exposes an entry', async () => {
    await initEngagement()
    const first = await c('alkaid_kb_add', {
      title: 'tomcat ajp file read',
      description: 'AJP connector file read',
      confidence: 'proposed'
    })
    expect(first.created).toBe(true)
    expect((await c('alkaid_kb_search', { query: 'tomcat' })).entries).toHaveLength(0)
    await c('alkaid_kb_promote', { id: first.entry.id, confidence: 'verified' })
    const found = await c('alkaid_kb_search', { query: 'tomcat ajp file' })
    expect(found.entries.map((e: { id: string }) => e.id)).toEqual([first.entry.id])

    const dup = await c('alkaid_kb_add', { title: 'Tomcat AJP file read' })
    expect(dup.merged).toBe(true)
    expect(dup.entry.id).toBe(first.entry.id)
    // 4 shared title tokens out of 5 -> Jaccard 0.8, i.e. at the refusal threshold.
    const near = await c('alkaid_kb_add', { title: 'tomcat ajp file read bypass' })
    expect(near.created).toBe(false)
    expect(near.merged).toBe(false)
    expect(near.similar[0].id).toBe(first.entry.id)

    const entry = await c('alkaid_kb_get', { id: first.entry.id })
    expect(entry.description).toContain('AJP')
  })
})

describe('worker tools are wired end to end', () => {
  it('a worker reads the shared knowledge base it did not write', async () => {
    await initEngagement()
    await dispatchOne()
    await c('alkaid_kb_add', { title: 'redis unauth write', tags: ['redis'], confidence: 'verified' })
    const found = await w('alkaid_kb_search', { query: 'redis' })
    expect(found.entries.map((e: { title: string }) => e.title)).toContain('redis unauth write')
    const entry = await w('alkaid_kb_get', { id: found.entries[0].id })
    expect(entry.tags).toContain('redis')
  })

  it('a worker report carrying a doc becomes readable through alkaid_doc', async () => {
    await initEngagement()
    await dispatchOne()
    const reported = await w('alkaid_worker_report', {
      kind: 'ready',
      text: 'default creds work',
      facts: [
        {
          title: 'admin:admin works',
          summary: 'POST /login returns 302 with a session cookie',
          doc: 'POST /login\nuser=admin&pass=admin\n-> 302 Location: /dashboard'
        }
      ]
    })
    const factId = String(reported.fact_ids[0])
    const doc = await c('alkaid_doc', { id: factId })
    expect(doc.kind).toBe('fact')
    expect(doc.doc).toContain('Location: /dashboard')
  })

  it('alkaid_evidence_add records an artifact from the worker session', async () => {
    await initEngagement()
    await dispatchOne()
    const evidence = await w('alkaid_evidence_add', {
      title: 'nginx banner',
      summary: 'nginx/1.25.3',
      path: 'evidence/banner.txt',
      bytes: 42
    })
    expect(evidence.id).toBe('e001')
    expect(evidence.bytes).toBe(42)
  })

  it('the worker surface carries no commander-only tool', () => {
    const names = worker.map((t) => t.name)
    for (const forbidden of ['alkaid_kb_add', 'alkaid_kb_promote', 'alkaid_doc', 'alkaid_handover', 'alkaid_spawn']) {
      expect(names, `${forbidden} must not be on the worker surface`).not.toContain(forbidden)
    }
  })
})
