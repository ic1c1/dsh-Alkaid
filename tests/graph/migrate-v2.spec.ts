import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidEngine } from '../../src/engine/engine'
import { AlkaidRuntime } from '../../src/host/runtime'
import { CURRENT_SCHEMA_VERSION } from '../../src/domain/migrate'

// A 0.1.0 `.alkaid/` must open in 0.2.0 without a rewrite: the upgrade only added
// optional, defaulted fields. This fixture is written by hand (not through the
// engine) on purpose — it is what a real 0.1.0 engagement looks like on disk,
// including the absence of every new key.
let dir: string
let root: string

const V1_PROJECT = {
  id: 'proj',
  origin: 'legacy-client',
  authorization: 'SOE-1',
  goal: 'legacy goal',
  status: 'active',
  counters: {
    fact: 2,
    intent: 1,
    hint: 0,
    worker: 0,
    message: 0,
    evidence: 0,
    mandate: 1,
    assignment: 1,
    report: 1,
    event: 0,
    effect: 0,
    execution: 0
  },
  schema_version: 1,
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z'
}

const V1_GOAL_FACT = {
  id: 'goal',
  title: 'goal: legacy goal',
  summary: 'legacy goal',
  evidence: [],
  creator: 'system',
  source_intent: null,
  created_at: '2026-11-01T00:00:00.000Z'
}

const V1_FACT = {
  id: 'f001',
  title: 'tcp/80 open',
  summary: 'nginx 1.25 on 80/tcp',
  evidence: [],
  creator: 'worker:w001',
  source_intent: 'i001',
  created_at: '2026-11-01T00:01:00.000Z'
}

const V1_INTENT = {
  id: 'i001',
  description: 'enumerate 80/tcp',
  from: ['goal'],
  to: 'f001',
  confirm: false,
  approved: false,
  claimed_by: null,
  backend: 'local',
  stop_condition: null,
  created_at: '2026-11-01T00:00:30.000Z',
  updated_at: '2026-11-01T00:01:00.000Z'
}

const V1_MANDATE = {
  id: 'md001',
  policy_version: 'v1',
  scope: { targets: ['10.0.0.5'], actions: ['scan', 'read'], backends: ['local'] },
  strength: 'read',
  source: 'user',
  basis: 'SOE-1',
  created_at: '2026-11-01T00:00:10.000Z'
}

const V1_ASSIGNMENT = {
  id: 'a001',
  intent_id: 'i001',
  mandate_id: 'md001',
  backend: 'local',
  worker_session: 'sess-old',
  status: 'done',
  attempts: 1,
  resume_of: null,
  created_at: '2026-11-01T00:00:20.000Z',
  updated_at: '2026-11-01T00:01:00.000Z'
}

const V1_REPORT = {
  id: 'r001',
  assignment_id: 'a001',
  kind: 'ready',
  text: 'port 80 answers with nginx 1.25',
  facts: ['f001'],
  evidence: [],
  created_at: '2026-11-01T00:01:00.000Z'
}

async function writeLegacyGraph(): Promise<void> {
  const dirs = ['facts', 'intents', 'mandates', 'assignments', 'reports', 'events', 'effects', 'executions', 'hints', 'messages', 'evidence', 'workers', 'mandate_revocations']
  for (const d of dirs) await mkdir(join(root, d), { recursive: true })
  await writeFile(join(root, 'project.json'), JSON.stringify(V1_PROJECT, null, 2), 'utf8')
  await writeFile(join(root, 'facts', 'goal.json'), JSON.stringify(V1_GOAL_FACT), 'utf8')
  await writeFile(join(root, 'facts', 'f001.json'), JSON.stringify(V1_FACT), 'utf8')
  await writeFile(join(root, 'intents', 'i001.json'), JSON.stringify(V1_INTENT), 'utf8')
  await writeFile(join(root, 'mandates', 'md001.json'), JSON.stringify(V1_MANDATE), 'utf8')
  await writeFile(join(root, 'assignments', 'a001.json'), JSON.stringify(V1_ASSIGNMENT), 'utf8')
  await writeFile(join(root, 'reports', 'r001.json'), JSON.stringify(V1_REPORT), 'utf8')
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-migrate-'))
  root = join(dir, '.alkaid')
  await writeLegacyGraph()
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('schema v1 -> v2 on a real 0.1.0 engagement', () => {
  it('stamps the version without rewriting any node', async () => {
    const before = await readFile(join(root, 'facts', 'f001.json'), 'utf8')
    const engine = new AlkaidEngine(root)
    expect(await engine.schemaVersion()).toBe(1)
    expect(await engine.open()).toBe(CURRENT_SCHEMA_VERSION)
    expect(await engine.schemaVersion()).toBe(CURRENT_SCHEMA_VERSION)
    // Facts are immutable: the migration must not have touched the file.
    expect(await readFile(join(root, 'facts', 'f001.json'), 'utf8')).toBe(before)
  })

  it('fills every new field with a default instead of failing zod', async () => {
    const engine = new AlkaidEngine(root)
    await engine.open()
    const fact = await engine.store.getFact('f001')
    expect(fact.doc).toBeNull()
    const intent = await engine.store.getIntent('i001')
    expect(intent.doc).toBeNull()
    const assignment = await engine.getAssignment('a001')
    expect(assignment.brief).toBe('')
    expect(assignment.template).toBe('custom')
    expect(assignment.timebox_ms).toBeNull()
    expect(assignment.deadline_at).toBeNull()
    const project = await engine.store.loadProject()
    expect(project.deadline_at).toBeNull()
    expect(await engine.getHandover()).toBeNull()
  })

  it('projects a legacy graph onto the new board shape', async () => {
    const runtime = new AlkaidRuntime({ root, cwd: dir })
    const board = await runtime.board()
    expect(board.present).toBe(true)
    expect(board.schema_version).toBe(CURRENT_SCHEMA_VERSION)
    expect(board.deadline_at).toBeNull()
    expect(board.time_left_ms).toBeNull()
    expect(board.overdue).toBe(false)
    expect(board.handover).toBeNull()
    expect(board.facts.map((f) => f.id)).toEqual(['f001'])
    expect(board.facts[0]?.has_doc).toBe(false)
    expect(board.frontier.done.map((i) => i.id)).toEqual(['i001'])
    expect(board.assignments[0]?.template).toBe('custom')
  })

  it('keeps working on the legacy graph: new intent, handover, recall', async () => {
    const runtime = new AlkaidRuntime({ root, cwd: dir, indexRoot: join(dir, 'engagements.json') })
    const [intent] = await runtime.reason([{ description: 'exploit the legacy host', from: ['f001'], doc: 'PLAYBOOK: v2 doc on a v1 graph' }])
    expect((await runtime.doc(intent!.id)).doc).toContain('v2 doc on a v1 graph')

    const snapshot = await runtime.handover('legacy engagement, still open')
    expect(snapshot.frontier).toContain(intent!.id)
    const board = await runtime.board()
    expect(board.handover?.notes).toContain('legacy engagement')

    // Recall works on a graph that predates the recall feature: no migration needed.
    const recalled = await runtime.recall({ query: 'acceptance gate legacy', scope: 'graph' })
    expect(recalled.hits.map((h) => h.id)).toContain(intent!.id)
  })

  it('still audits clean after the upgrade', async () => {
    const engine = new AlkaidEngine(root)
    await engine.open()
    const audit = await engine.audit()
    expect(audit.ok).toBe(true)
    expect(audit.errors).toEqual([])
  })
})
