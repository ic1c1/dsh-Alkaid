// Read-only projections of `.alkaid/`. The commander board, the worker briefing
// and the five Remote views all read these shapes; nothing here writes state.
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { existsPath } from '../graph/lock.js'
import { classify } from '../graph/frontier.js'
import { EvidenceSchema, HintSchema } from '../graph/types.js'
import type { AlkaidEngine } from '../engine/engine.js'
import { summariseChallenges } from '../domain/challenge.js'
import { renderConstraints } from '../domain/constraint.js'
import { oneLine } from './untrusted.js'

export interface FactView {
  id: string
  title: string
  /**
   * Empty when the board is read in slim mode (the default): 75 facts × summary is 30-60KB
   * per call, and a live engagement blew its context reading the same list a dozen times.
   * Read the body with alkaid_doc, or ask for `facts: 'full'` when you really need them.
   */
  summary: string
  evidence: string[]
  source_intent: string | null
  /** What the observation covered, for negative findings. Empty when none was declared. */
  coverage: string
  /** Fact that corrected this one, if any. A superseded fact is history, not current truth. */
  superseded_by: string | null
  /** Whether a deeper `doc` exists (read it with alkaid_doc; the body is never inlined). */
  has_doc: boolean
}

export interface IntentView {
  id: string
  description: string
  from: string[]
  to: string | null
  confirm: boolean
  approved: boolean
  claimed_by: string | null
  backend: string
  /** Whether a playbook `doc` exists (read it with alkaid_doc). */
  has_doc: boolean
}

export interface AssignmentView {
  id: string
  intent_id: string
  mandate_id: string
  status: string
  backend: string
  attempts: number
  worker_session: string | null
  resume_of: string | null
  /** Which brief shape this attempt was dispatched with. */
  template: string
  /** Absolute instant this attempt's own time box expires, if any. */
  deadline_at: string | null
  /** Why it ended (self-reported kind, or host-side killed / wrapped-up / restart). */
  terminal_reason: string | null
}

export interface ReportView {
  id: string
  assignment_id: string
  kind: string
  text: string
  facts: string[]
}

/** How long a live session may be silent before the board flags it as probably dead. */
export const STALE_SESSION_MS = 15 * 60_000

export interface BoardView {
  /** False when no engagement exists in this working directory. */
  present: boolean
  /** Absolute `.alkaid/` this board was read from: a session may hold several. */
  root: string
  origin: string
  goal: string
  status: string
  /**
   * Which engagement this is, so a session can tell its own task from the one this workspace
   * happened to hold before. A new session used to read the board, find the previous target and
   * announce "the board shows Nankai, not this task" — the answer belongs in the data.
   */
  engagement: {
    origin: string
    created_at: string | null
    /** The session that commands it, when one does. */
    commander_session: string | null
    /** Absolute directory that holds it. */
    directory: string
  }
  schema_version: number
  frontier: {
    ready: IntentView[]
    available: IntentView[]
    running: IntentView[]
    blocked: IntentView[]
    done: IntentView[]
  }
  assignments: AssignmentView[]
  /**
   * Intents that keep getting dispatched without closing. Three attempts on the same intent with
   * no new fact is the shape of head-butting a wall, and it costs tokens faster than anything else.
   */
  /**
   * Repeated attempts at the same piece of work. Keyed by CHALLENGE when the intents declare one,
   * because a live run dispatched ten workers at one challenge across nine different intents —
   * each re-wording got a fresh intent id, so an intent-keyed signal saw nothing.
   */
  /**
   * Intents whose claim points at an assignment with no live session. They are counted as available
   * (the work is not being done), and named here so a cleanup can see exactly what was left behind.
   */
  stale_claims: string[]
  /**
   * Live sessions that have gone quiet for a long time. A worker that dies without a closing message
   * never sends a terminal report, so nothing closes its session: it keeps counting against the
   * concurrency limit and its intent keeps looking claimed. These are the ones to kill.
   */
  stale_sessions: { assignment_id: string; intent_id: string; silent_ms: number }[]
  loops: { challenge_id: string | null; intent_id: string | null; dispatches: number; templates: string[] }[]
  /**
   * Writeup coverage per solved challenge. In CTF mode a solve without a writeup is unfinished
   * work, so this belongs on the board where it is read, not in a rule someone has to remember.
   */
  writeups: { solved: number; written: string[]; missing: string[] }
  facts: FactView[]
  recent_reports: ReportView[]
  /** Human hints, newest last. nvwabase injects these into the planning prompt; so do we. */
  hints: { id: string; text: string; created_at: string }[]
  /** Working notes the AGENT wrote (`alkaid_note`, source=model). Not doctrine, not hints. */
  notes: { id: string; text: string; created_at: string }[]
  /** Platform-imposed runtime limits (concurrency, submission rate, TTL, session windows). */
  platform_limits: string[]
  /** How the fact list was delivered, so a caller never mistakes slim for complete. */
  facts_mode: 'slim' | 'full'
  facts_total: number
  /**
   * The operator's own operational constraints, rendered. They outrank the exploration
   * heuristics, so they are on the board every turn rather than buried in the graph.
   */
  constraints: string
  /**
   * Competition scoreboard, computed from registered challenges. `null` outside CTF mode
   * (no challenges registered), so the penetration board does not grow a dead field.
   */
  challenges: {
    total: number
    by_status: Record<string, number>
    solved_points: number
    solved_by_category: Record<string, number>
    hanging: { id: string; title: string; category: string; points: number }[]
    /**
     * Submission budgets, because "one attempt left" changes the decision more than points do.
     * `unknown` is its own list: it is not "unlimited", it is "the statement said something we
     * never wrote down".
     */
    budget: {
      tight: { id: string; title: string; limit: number; remaining: number }[]
      unknown: string[]
    }
  } | null
  /**
   * Asset test coverage, computed — never self-reported.
   *
   * Adapted from ARTEX (`db/task_scope.go`): denominator = assets recorded in this
   * engagement, tested = those with at least one fact anchored to them. It is a LOWER
   * BOUND, because nothing here knows about an asset nobody enumerated — which is exactly
   * why the untested backlog matters more than the percentage.
   */
  coverage: {
    denominator: number
    tested: number
    pct: number | null
    by_type: { type: string; total: number; tested: number }[]
    /** Recorded but never touched, capped so the board stays readable. */
    untested: { id: string; type: string; label: string }[]
    untested_total: number
  }
  pending_effects: number
  unknown_effects: number
  /** Engagement deadline, if one was declared at alkaid_init. */
  deadline_at: string | null
  /** Milliseconds left on that deadline; null when none was declared. */
  time_left_ms: number | null
  /** True once the deadline passed — the board says so before the watchdog acts. */
  overdue: boolean
  /** Last succession snapshot, summarised (write one with alkaid_handover). */
  handover: { updated_at: string; notes: string; open_intents: number; live_workers: number } | null
  /** Assignments this open marked `interrupted` (restart reconciliation). */
  recovered: string[]
  /** Cheap totals so nav badges are accurate without fetching every view. */
  counts: {
    facts: number
    intents: number
    assignments: number
    /** Live child sessions — the number that competes with the host's concurrency limit. */
    active: number
    /** Assignments per status, which is a different question and used to be mistaken for the answer. */
    by_status: Record<string, number>
    reports: number
    executions: number
    evidence: number
  }
}

const emptyFrontier = () => ({ ready: [], available: [], running: [], blocked: [], done: [] })

/**
 * Coverage of the recorded assets, computed from anchors.
 *
 * Deliberately a lower bound: the denominator is what has been enumerated, so an
 * engagement that enumerated nothing reports `pct: null` rather than 100%. The number is
 * meant to be quoted in conclusions ("3 of 7 services touched") — a conclusion without it
 * is what rule 25 forbids.
 */
function coverageOf(
  assets: readonly { id: string; type: string; label: string }[],
  facts: readonly { assets?: string[] }[]
): {
  denominator: number
  tested: number
  pct: number | null
  by_type: { type: string; total: number; tested: number }[]
  untested: { id: string; type: string; label: string }[]
  untested_total: number
} {
  const anchored = new Set<string>()
  for (const fact of facts) for (const id of fact.assets ?? []) anchored.add(id)
  const denominator = assets.length
  const tested = assets.filter((a) => anchored.has(a.id)).length
  const byType = new Map<string, { total: number; tested: number }>()
  for (const asset of assets) {
    const bucket = byType.get(asset.type) ?? { total: 0, tested: 0 }
    bucket.total += 1
    if (anchored.has(asset.id)) bucket.tested += 1
    byType.set(asset.type, bucket)
  }
  const untested = assets.filter((a) => !anchored.has(a.id))
  return {
    denominator,
    tested,
    pct: denominator === 0 ? null : Math.round((tested / denominator) * 1000) / 10,
    by_type: [...byType.entries()].map(([type, v]) => ({ type, total: v.total, tested: v.tested })),
    untested: untested.slice(0, 15).map((a) => ({ id: a.id, type: a.type, label: a.label })),
    untested_total: untested.length
  }
}

/**
 * Repeated dispatches on one intent.
 *
 * The count comes from assignments, not attempts, so a resumed attempt counts: a live run retried
 * the same challenge ten times while its own conclusion said the challenge was broken.
 */
function loopReport(
  assignments: readonly { intent_id: string; status: string; template: string }[],
  intents: readonly { id: string; to: string | null; challenge_id?: string | null }[],
  challenges: readonly { id: string; status: string; intent_id: string | null }[]
): { challenge_id: string | null; intent_id: string | null; dispatches: number; templates: string[] }[] {
  // A challenge is "open" while it is unsolved; only those can be looped on.
  const openChallenges = new Map(
    challenges.filter((c) => c.status !== 'solved').map((c) => [c.id, c] as const)
  )
  const intentToChallenge = new Map<string, string>()
  for (const challenge of challenges) {
    if (challenge.intent_id !== null) intentToChallenge.set(challenge.intent_id, challenge.id)
  }
  const challengeOfIntent = (intentId: string): string | null => {
    const declared = intents.find((i) => i.id === intentId)?.challenge_id ?? null
    return declared ?? intentToChallenge.get(intentId) ?? null
  }
  const openIntents = new Set(intents.filter((i) => i.to === null).map((i) => i.id))

  const byChallenge = new Map<string, { count: number; templates: string[]; intents: Set<string> }>()
  const byIntent = new Map<string, { count: number; templates: string[] }>()
  for (const a of assignments) {
    const challenge = challengeOfIntent(a.intent_id)
    const stillOpen = challenge !== null ? openChallenges.has(challenge) : openIntents.has(a.intent_id)
    if (!stillOpen) continue
    if (challenge !== null) {
      const row = byChallenge.get(challenge) ?? { count: 0, templates: [], intents: new Set<string>() }
      row.count += 1
      row.intents.add(a.intent_id)
      if (!row.templates.includes(a.template)) row.templates.push(a.template)
      byChallenge.set(challenge, row)
    } else {
      const row = byIntent.get(a.intent_id) ?? { count: 0, templates: [] }
      row.count += 1
      if (!row.templates.includes(a.template)) row.templates.push(a.template)
      byIntent.set(a.intent_id, row)
    }
  }
  return [
    ...[...byChallenge.entries()]
      .filter(([, row]) => row.count >= 3)
      .map(([challenge_id, row]) => ({
        challenge_id,
        intent_id: null,
        dispatches: row.count,
        templates: [...row.templates, `(${String(row.intents.size)} 个意图)`]
      })),
    ...[...byIntent.entries()]
      .filter(([, row]) => row.count >= 3)
      .map(([intent_id, row]) => ({ challenge_id: null as string | null, intent_id, dispatches: row.count, templates: row.templates }))
  ]
}

/**
 * Which solved challenges have a writeup on disk.
 *
 * A file check, not a claim: the board says what exists in `wp/`, so "no writeup yet" is a fact
 * about the directory rather than about somebody's memory.
 */
async function writeupCoverage(engine: AlkaidEngine): Promise<{ solved: number; written: string[]; missing: string[] }> {
  const challenges = await engine.listChallenges().catch(() => [])
  const solved = (challenges as { id: string; status: string }[])
    .filter((c) => c.status === 'solved')
    .map((c) => c.id)
  const dir = join(engine.store.root, '..', 'wp')
  let present: string[] = []
  try {
    present = (await readdir(dir)).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, ''))
  } catch {
    present = []
  }
  return {
    solved: solved.length,
    written: solved.filter((id) => present.includes(id)),
    missing: solved.filter((id) => !present.includes(id))
  }
}

/** Board projection: what the commander reads at the top of every turn. */
export interface BoardOptions {
  /** Only facts created after this ISO instant. The cheap way to re-read the board. */
  since?: string | null
  /** `slim` (default) returns id/title/has_doc; `full` returns summary too. */
  facts?: 'slim' | 'full'
}

export async function buildBoard(
  engine: AlkaidEngine,
  recovered: string[] = [],
  options: BoardOptions = {}
): Promise<BoardView> {
  const present = await engine.exists()
  if (!present) {
    return {
      present: false,
      root: engine.root,
      origin: '',
      engagement: {
        origin: '',
        created_at: null,
        commander_session: null,
        directory: engine.engagementDir
      },
      goal: '',
      status: 'absent',
      schema_version: 0,
      constraints: '',
      stale_claims: [],
      stale_sessions: [],
      loops: [],
      writeups: { solved: 0, written: [], missing: [] },
      notes: [],
      platform_limits: [],
      facts_mode: 'slim',
      facts_total: 0,
      challenges: null,
      coverage: { denominator: 0, tested: 0, pct: null, by_type: [], untested: [], untested_total: 0 },
      frontier: emptyFrontier(),
      assignments: [],
      facts: [],
      recent_reports: [],
      hints: [],
      pending_effects: 0,
      unknown_effects: 0,
      deadline_at: null,
      time_left_ms: null,
      overdue: false,
      handover: null,
      recovered,
      counts: {
        facts: 0,
        intents: 0,
        assignments: 0,
        active: 0,
        by_status: {},
        reports: 0,
        executions: 0,
        evidence: 0
      }
    }
  }
  const project = await engine.store.loadProject()
  const intents = await engine.store.listIntents()
  const facts = await engine.store.listFacts()
  // Running means "a live session is working on it", not "some field says claimed".
  // A live cleanup showed intents marked running whose assignments had finished long ago, which
  // made the commander believe eleven workers were still going.
  const byId = new Map(intents.map((i) => [i.id, i]))
  const toView = (list: { id: string }[]): IntentView[] =>
    list
      .map((entry) => byId.get(entry.id))
      .filter((i): i is NonNullable<typeof i> => i !== undefined)
      .map((i) => ({
        id: i.id,
        description: oneLine(i.description, 240),
        from: i.from,
        to: i.to,
        confirm: i.confirm,
        approved: i.approved,
        claimed_by: i.claimed_by,
        backend: i.backend,
        has_doc: (i.doc ?? '').length > 0
      }))
  const constraints = await engine.listConstraints()
  const factsMode: 'slim' | 'full' = options.facts === 'full' ? 'full' : 'slim'
  // Supersession is derived, never stored twice: the correcting fact names what it replaces.
  const supersededBy = new Map<string, string>()
  for (const fact of facts) for (const old of fact.supersedes ?? []) supersededBy.set(old, fact.id)
  // `since` is the cheap re-read: the commander calls the board every turn, and re-sending
  // facts it already has is how a 40-challenge engagement overflows its context.
  const visibleFacts = <T extends { created_at: string }>(rows: readonly T[]): readonly T[] =>
    sinceMs === null ? rows : rows.filter((f) => Date.parse(f.created_at) > sinceMs)
  const sinceParsed = typeof options.since === 'string' && options.since !== '' ? Date.parse(options.since) : Number.NaN
  const sinceMs: number | null = Number.isFinite(sinceParsed) ? sinceParsed : null
  const limits = constraints.filter((c) => c.kind === 'limit')

  const challengeRows = await engine.listChallenges()
  const assets = await engine.listAssets()
  const [assignments, reports, effects, executions, evidence, hints] = await Promise.all([
    engine.listAssignments(),
    engine.listReports(),
    engine.listEffects(),
    engine.listExecutions(),
    engine.store.listEntities('evidence', EvidenceSchema),
    engine.store.listEntities('hints', HintSchema)
  ])
  // Running means "a live session is working on it", not "some field says claimed". A live cleanup
  // showed intents marked running whose assignments had finished long ago, which made the commander
  // believe eleven workers were still going.
  const live = new Set(assignments.filter((a) => a.session_open).map((a) => a.id))
  const staleClaims = intents
    .filter((i) => i.claimed_by !== null && !live.has(i.claimed_by))
    .map((i) => i.id)
  const frontier = classify(
    intents.map((i) => (i.claimed_by !== null && !live.has(i.claimed_by) ? { ...i, claimed_by: null } : i)),
    facts
  )
  const handover = await engine.getHandover().catch(() => null)
  const deadline_at = project.deadline_at ?? null
  const deadlineMs = deadline_at === null ? null : Date.parse(deadline_at)
  const time_left_ms = deadlineMs === null || !Number.isFinite(deadlineMs) ? null : deadlineMs - Date.now()
  return {
    present: true,
    root: engine.root,
    origin: project.origin,
    engagement: {
      origin: project.origin,
      created_at: project.created_at ?? null,
      commander_session: project.commander_session ?? null,
      directory: engine.engagementDir
    },
    goal: project.goal,
    status: project.status,
    schema_version: project.schema_version ?? 0,
    frontier: {
      ready: toView(frontier.ready),
      available: toView(frontier.available),
      running: toView(frontier.running),
      blocked: toView(frontier.blocked),
      done: toView(frontier.done)
    },
    assignments: assignments.map((a) => ({
      id: a.id,
      intent_id: a.intent_id,
      mandate_id: a.mandate_id,
      status: a.status,
      backend: a.backend,
      attempts: a.attempts,
      worker_session: a.worker_session,
      resume_of: a.resume_of,
      template: a.template,
      deadline_at: a.deadline_at,
      // How long THIS attempt has left, so nobody has to guess before wrapping it up.
      time_left_ms: a.deadline_at === null ? null : Date.parse(a.deadline_at) - Date.now(),
      terminal_reason: a.terminal_reason ?? null
    })),
    facts: visibleFacts(facts)
      .filter((f) => f.id !== 'goal')
      .map((f) => ({
        id: f.id,
        title: oneLine(f.title, 160),
        summary: factsMode === 'full' ? oneLine(f.summary, 600) : '',
        evidence: f.evidence,
        source_intent: f.source_intent,
        coverage: f.coverage ?? '',
        superseded_by: supersededBy.get(f.id) ?? null,
        has_doc: (f.doc ?? '').length > 0
      })),
    recent_reports: reports.slice(-10).map((r) => ({
      id: r.id,
      assignment_id: r.assignment_id,
      kind: r.kind,
      text: oneLine(r.text, 600),
      facts: r.facts
    })),
    constraints: renderConstraints(constraints),
    stale_claims: staleClaims,
    stale_sessions: assignments
      .filter((a) => a.session_open && a.last_seen_at !== null)
      .map((a) => ({ assignment_id: a.id, intent_id: a.intent_id, silent_ms: Date.now() - Date.parse(a.last_seen_at as string) }))
      .filter((row) => Number.isFinite(row.silent_ms) && row.silent_ms > STALE_SESSION_MS),
    loops: loopReport(assignments, intents, challengeRows),
    writeups: await writeupCoverage(engine),
    notes: hints
      .filter((h) => h.source === 'model')
      .slice(-10)
      .map((h) => ({ id: h.id, text: oneLine(h.text, 400), created_at: h.created_at })),
    platform_limits: limits.map((c) => c.text),
    facts_mode: factsMode,
    facts_total: facts.filter((f) => f.id !== 'goal').length,
    challenges: challengeRows.length === 0 ? null : summariseChallenges(challengeRows),
    coverage: coverageOf(assets, facts),
    hints: hints
      .filter((h) => h.source !== 'model')
      .slice(-10)
      .map((h) => ({ id: h.id, text: oneLine(h.text, 400), created_at: h.created_at })),
    pending_effects: effects.filter((e) => e.status === 'pending').length,
    unknown_effects: effects.filter((e) => e.status === 'unknown').length,
    deadline_at,
    time_left_ms,
    overdue: time_left_ms !== null && time_left_ms <= 0,
    handover:
      handover === null
        ? null
        : {
            updated_at: handover.updated_at,
            notes: oneLine(handover.notes, 400),
            open_intents: handover.frontier.length,
            live_workers: handover.workers.length
          },
    recovered,
    counts: {
      facts: facts.filter((f) => f.id !== 'goal').length,
      intents: intents.length,
      assignments: assignments.length,
      // Live sessions, not statuses: this is the number that competes with the host's child limit.
    active: assignments.filter((a) => a.session_open).length,
    by_status: assignments.reduce<Record<string, number>>((acc, a) => {
      acc[a.status] = (acc[a.status] ?? 0) + 1
      return acc
    }, {}),
      reports: reports.length,
      executions: executions.length,
      evidence: evidence.length
    }
  }
}

export interface WorkersView {
  assignments: AssignmentView[]
  executions: {
    id: string
    assignment_id: string
    status: string
    output_cursor: number
    job_ref: string | null
    command: string
  }[]
}

/** Workers view: assignment history plus live execution handles. */
export async function buildWorkers(engine: AlkaidEngine): Promise<WorkersView> {
  if (!(await existsPath(engine.root))) return { assignments: [], executions: [] }
  const [assignments, executions] = await Promise.all([engine.listAssignments(), engine.listExecutions()])
  return {
    assignments: assignments.map((a) => ({
      id: a.id,
      intent_id: a.intent_id,
      mandate_id: a.mandate_id,
      status: a.status,
      backend: a.backend,
      attempts: a.attempts,
      worker_session: a.worker_session,
      resume_of: a.resume_of,
      template: a.template,
      deadline_at: a.deadline_at,
      terminal_reason: a.terminal_reason ?? null
    })),
    executions: executions.map((x) => ({
      id: x.id,
      assignment_id: x.assignment_id,
      status: x.status,
      output_cursor: x.output_cursor,
      job_ref: x.job_ref,
      command: oneLine(x.command ?? '', 160)
    }))
  }
}

export interface EvidenceView {
  items: { id: string; title: string; summary: string; path: string; bytes: number }[]
}

/** Evidence view: recorded evidence nodes only (never file contents). */
export async function buildEvidence(engine: AlkaidEngine): Promise<EvidenceView> {
  if (!(await existsPath(engine.root))) return { items: [] }
  const items = await engine.store.listEntities('evidence', EvidenceSchema)
  return {
    items: items.map((e) => ({
      id: e.id,
      title: oneLine(e.title, 160),
      summary: oneLine(e.summary, 400),
      path: e.path,
      bytes: e.bytes
    }))
  }
}

export interface ReportView2 {
  generated_at: string
  origin: string
  goal: string
  facts: number
  intents: { open: number; done: number }
  assignments: Record<string, number>
  reports: ReportView[]
  effects: Record<string, number>
}/** Engagement report: the numbers a human reads at the end of a run. */
export async function buildReport(engine: AlkaidEngine): Promise<ReportView2> {
  if (!(await existsPath(engine.root))) {
    return {
      generated_at: new Date().toISOString(),
      origin: '',
      goal: '',
      facts: 0,
      intents: { open: 0, done: 0 },
      assignments: {},
      reports: [],
      effects: {}
    }
  }
  const project = await engine.store.loadProject()
  const [intents, facts, assignments, reports, effects] = await Promise.all([
    engine.store.listIntents(),
    engine.store.listFacts(),
    engine.listAssignments(),
    engine.listReports(),
    engine.listEffects()
  ])
  const tally = (values: string[]) =>
    values.reduce<Record<string, number>>((acc, v) => {
      acc[v] = (acc[v] ?? 0) + 1
      return acc
    }, {})
  return {
    generated_at: new Date().toISOString(),
    origin: project.origin,
    goal: project.goal,
    facts: facts.filter((f) => f.id !== 'goal').length,
    intents: { open: intents.filter((i) => i.to === null).length, done: intents.filter((i) => i.to !== null).length },
    assignments: tally(assignments.map((a) => a.status)),
    reports: reports.map((r) => ({
      id: r.id,
      assignment_id: r.assignment_id,
      kind: r.kind,
      text: oneLine(r.text, 400),
      facts: r.facts
    })),
    effects: tally(effects.map((e) => e.status))
  }
}

export type GraphNodeKind = 'fact' | 'intent' | 'assignment'

export interface GraphNode {
  id: string
  kind: GraphNodeKind
  label: string
  /** Derived frontier state for intents, assignment status otherwise. */
  state: string
}

export interface GraphEdge {
  from: string
  to: string
  kind: 'from' | 'result' | 'claim'
}

export interface GraphView {
  present: boolean
  nodes: GraphNode[]
  edges: GraphEdge[]
  counts: { fact: number; intent: number; assignment: number }
  /** Live activity totals, shown alongside the DAG instead of as clutter nodes. */
  activity: { reports: number; executions: number; evidence: number }
}

/**
 * Graph view: the fact-intent reasoning DAG plus the assignments that claim its
 * intents. Live activity (reports, executions, evidence) is surfaced as counts,
 * not as one node per report: dumping 25 progress reports into the graph turned
 * it into a useless tall column (BUG-004).
 */
export async function buildGraph(engine: AlkaidEngine): Promise<GraphView> {
  const empty: GraphView = {
    present: false,
    nodes: [],
    edges: [],
    counts: { fact: 0, intent: 0, assignment: 0 },
    activity: { reports: 0, executions: 0, evidence: 0 }
  }
  if (!(await engine.exists())) return empty
  const [intents, facts, assignments, reports, executions, evidence] = await Promise.all([
    engine.store.listIntents(),
    engine.store.listFacts(),
    engine.listAssignments(),
    engine.listReports(),
    engine.listExecutions(),
    engine.store.listEntities('evidence', EvidenceSchema)
  ])
  const liveIds = new Set(assignments.filter((a) => a.session_open).map((a) => a.id))
  const frontier = classify(
    intents.map((i) => (i.claimed_by !== null && !liveIds.has(i.claimed_by) ? { ...i, claimed_by: null } : i)),
    facts
  )
  const stateOf = new Map<string, string>()
  for (const [state, list] of Object.entries(frontier)) {
    for (const entry of list as { id: string }[]) stateOf.set(entry.id, state)
  }

  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  for (const fact of facts) {
    nodes.push({ id: fact.id, kind: 'fact', label: oneLine(fact.title, 120), state: 'fact' })
  }
  for (const intent of intents) {
    nodes.push({
      id: intent.id,
      kind: 'intent',
      label: oneLine(intent.description, 120),
      state: stateOf.get(intent.id) ?? 'unknown'
    })
    for (const from of intent.from) edges.push({ from, to: intent.id, kind: 'from' })
    if (intent.to !== null) edges.push({ from: intent.id, to: intent.to, kind: 'result' })
  }
  for (const assignment of assignments) {
    // Label the worker node by its own id (a001…), not the shared intent id, so
    // four assignments of one intent do not look like a single node (BUG-004).
    nodes.push({ id: assignment.id, kind: 'assignment', label: assignment.id, state: assignment.status })
    edges.push({ from: assignment.intent_id, to: assignment.id, kind: 'claim' })
  }

  return {
    present: true,
    nodes,
    edges,
    counts: {
      fact: nodes.filter((n) => n.kind === 'fact').length,
      intent: nodes.filter((n) => n.kind === 'intent').length,
      assignment: nodes.filter((n) => n.kind === 'assignment').length
    },
    activity: { reports: reports.length, executions: executions.length, evidence: evidence.length }
  }
}
