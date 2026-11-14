// AlkaidEngine — the ONLY domain writer for a `.alkaid/` engagement.
//
// Every control tool, worker report, event-runtime step and recovery routine
// goes through this class; GraphStore owns persistence and the UI only reads a
// projection. Keeping a single writer is what makes reference integrity,
// deduplication and the outbox ordering enforceable instead of advisory.
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { GraphStore } from '../graph/store.js'
import { atomicWriteJson, existsPath, readJson } from '../graph/lock.js'
import { ENTITY_DIRS, EvidenceSchema, type Evidence, type Handover, type Intent } from '../graph/types.js'
import { classify } from '../graph/frontier.js'
import { AssetSchema, assetKey, inferAssetType, type Asset, type AssetType } from '../domain/asset.js'
import {
  ChallengeSchema,
  SubmissionSchema,
  type Challenge,
  type ChallengeCategory,
  type ChallengeStatus,
  type Submission
} from '../domain/challenge.js'
import { ConstraintSchema, type Constraint } from '../domain/constraint.js'
import { actionCovers, firstOutOfScope } from '../domain/scope.js'
import {
  ASSIGNMENT_STATUSES,
  AssignmentSchema,
  ACTIVE_ASSIGNMENT_STATUSES,
  EffectSchema,
  EventRecordSchema,
  ExecutionRecordSchema,
  MandateSchema,
  ReportSchema,
  migrate,
  CURRENT_SCHEMA_VERSION,
  BRIEF_MAX_CHARS,
  type Assignment,
  type AssignmentStatus,
  type AssignmentTemplate,
  type Backend,
  type Effect,
  type EventRecord,
  type ExecutionRecord,
  type Mandate,
  type MandateScope,
  type MandateStrength,
  type Report,
  type ReportKind
} from '../domain/index.js'

const nowIso = () => new Date().toISOString()

/** Actions whose execution always needs a human confirmation, at any mandate strength. */
/**
 * Actions that still ask the host for confirmation on their own.
 *
 * `write` / `credential` / `exploit` used to live here, which meant every probe upload and every
 * login attempt needed a per-command approval — unusable in a session with approvals disabled, and
 * stricter than the operator's own rules. Those are now judged by `safetyVerdict`: L0/L1 automatic,
 * L2 when the dispatch carried the operator's plan approval, L3 never.
 */
export const HIGH_RISK_ACTIONS = ['submit', 'exfil', 'modify'] as const

/** Mandate strengths that always require confirmation, regardless of the action name. */
const CONFIRM_STRENGTHS: readonly MandateStrength[] = ['exploit']

/**
 * Action classes a generic `run` entry covers.
 *
 * `run` is how a mandate says "ordinary command execution", and reconnaissance
 * is ordinary: read/scan/fetch all have `side_effect: read`. It deliberately
 * does NOT cover write, credential, exploit or submit — those must be named.
 * An earlier version of the runtime retried any refused action as `run`, which
 * made `run` a wildcard: a mandate that allowed `run` allowed `rm` and `hydra`
 * with it, as long as confirmation was settled (and under standing
 * authorization it always was).
 */

/** Allowed assignment transitions; anything else is a programming error, not a domain event. */
const TRANSITIONS: Record<AssignmentStatus, readonly AssignmentStatus[]> = {
  spawned: ['running', 'paused', 'cancelled', 'failed', 'interrupted'],
  running: ['waiting', 'ready', 'done', 'failed', 'paused', 'cancelled', 'interrupted'],
  waiting: ['running', 'ready', 'done', 'failed', 'paused', 'cancelled', 'interrupted'],
  ready: ['running', 'done', 'failed', 'paused', 'cancelled', 'interrupted'],
  paused: ['running', 'cancelled', 'failed', 'interrupted'],
  interrupted: ['running', 'cancelled', 'failed'],
  done: [],
  failed: [],
  cancelled: []
}

export interface CreateMandateInput {
  policy_version: string
  scope: MandateScope
  strength: MandateStrength
  source: string
  basis: string
}

export interface CreateAssignmentInput {
  intent_id: string
  mandate_id: string
  backend: Backend
  worker_session?: string | null
  l2_authorized?: boolean
  resume_of?: string | null
  /** Persisted commander brief (see AssignmentSchema.brief). */
  brief?: string
  template?: AssignmentTemplate
  timebox_ms?: number | null
}

export interface AddReportInput {
  assignment_id: string
  kind: ReportKind
  text: string
  facts?: string[]
  evidence?: string[]
}

export interface RecordEventInput {
  source: string
  dedupe_key: string
  owner_session?: string | null
}

export interface EnqueueEffectInput {
  kind: string
  payload?: Record<string, unknown>
  idempotent?: boolean
  refs?: string[]
}

export interface AuthorizeRequest {
  assignment_id: string
  action: string
  target?: string
  /**
   * Every endpoint the pending command names. The runtime extracts these from
   * the command line so `scope.targets` bounds what actually runs, not only what
   * the caller chose to declare.
   */
  targets?: readonly string[]
  backend?: Backend
  /** A human approval already collected by the host for this exact action. */
  confirmed?: boolean
}

export interface Decision {
  allowed: boolean
  requiresConfirm: boolean
  reason?: string
}

export interface RevocationRecord {
  mandate_id: string
  reason: string
  revoked_at: string
  paused: string[]
}

export class AlkaidEngine {
  readonly root: string
  readonly store: GraphStore

  constructor(root: string) {
    this.root = root
    this.store = new GraphStore(root)
  }

  // -- lifecycle -----------------------------------------------------------

  /** Create a fresh engagement: schema-versioned graph plus every entity directory. */
  async init(origin: string, goal: string, authorization = '', deadlineAt: string | null = null): Promise<void> {
    await mkdir(this.root, { recursive: true })
    for (const dir of Object.values(ENTITY_DIRS)) {
      await mkdir(join(this.root, dir), { recursive: true })
    }
    const created = await this.store.init(origin, goal, authorization, deadlineAt)
    await migrate(this.root)
    return void created
  }

  /** Engagement directory holding this graph (`<root>/.alkaid` is `this.root`). */
  get engagementDir(): string {
    return dirname(this.root)
  }

  /**
   * Record the session that commands this engagement, refusing to displace a live one.
   *
   * Two commanders on one engagement produced crossed intents and duplicate assignment
   * claims in a real engagement; taking over has to be deliberate.
   */
  async claimCommanderSession(
    sessionId: string,
    options: {
      takeover?: boolean
      /** A claim older than this is treated as abandoned. */
      staleAfterMs?: number
      /** Whether the previously claiming session still exists, when the host can tell. */
      claimantAlive?: (id: string) => boolean | null
    } = {}
  ): Promise<
    | { ok: true; previous: string | null; released?: 'absent' | 'stale' | 'takeover' }
    | { ok: false; current: string; since: string | null }
  > {
    const project = await this.store.loadProject()
    const current = project.commander_session
    const previous = typeof current === 'string' && current !== '' ? current : null
    if (previous !== null && previous !== sessionId) {
      // Closing a session and opening a new one in the same directory is normal, and must
      // not require the operator to know about takeover. A claim is therefore released when
      // its session is gone, or when it is old enough that nobody is holding it.
      const alive = options.claimantAlive === undefined ? null : options.claimantAlive(previous)
      const since = project.commander_session_at
      const ageMs = typeof since === 'string' ? Date.now() - Date.parse(since) : Number.POSITIVE_INFINITY
      const staleAfter = options.staleAfterMs ?? 12 * 60 * 60 * 1000
      if (options.takeover === true) {
        await this.store.updateProject({ commander_session: sessionId, commander_session_at: nowIso() })
        return { ok: true, previous, released: 'takeover' }
      }
      if (alive === false) {
        await this.store.updateProject({ commander_session: sessionId, commander_session_at: nowIso() })
        return { ok: true, previous, released: 'absent' }
      }
      if (Number.isFinite(ageMs) && ageMs > staleAfter) {
        await this.store.updateProject({ commander_session: sessionId, commander_session_at: nowIso() })
        return { ok: true, previous, released: 'stale' }
      }
      return { ok: false, current: previous, since: typeof since === 'string' ? since : null }
    }
    if (previous !== sessionId) {
      await this.store.updateProject({ commander_session: sessionId, commander_session_at: nowIso() })
    }
    return { ok: true, previous: null }
  }

  /** Clear the commander claim when that session detaches. */
  async releaseCommanderSession(sessionId: string): Promise<void> {
    const project = await this.store.loadProject()
    if (project.commander_session === sessionId) {
      await this.store.updateProject({ commander_session: null, commander_session_at: null })
    }
  }

  /**
   * Assignments bound to one worker session, read from THIS engagement only.
   *
   * The old lookup read every assignment in whatever graph the session happened to open
   * — which is how a worker in a nested engagement found nothing and concluded it had no
   * capability. Callers that want a cross-engagement search ask for it explicitly.
   */
  async assignmentsForSession(sessionId: string): Promise<Assignment[]> {
    const all = await this.store.listEntities(ENTITY_DIRS.assignments, AssignmentSchema)
    return all.filter((a) => a.worker_session === sessionId)
  }

  // -- CTF: challenges and submission attempts --------------------------------

  /**
   * Register a challenge, or update the one with the same title.
   *
   * Identity is the title (as the platform prints it): a competition board is keyed by
   * title, and a re-run of `ctf_challenge` after pulling attachments must land on the same
   * row rather than creating a twin.
   */
  async upsertChallenge(input: {
    title: string
    category?: ChallengeCategory
    points?: number
    solves?: number | null
    flag_format?: string | null
    status?: ChallengeStatus
    attachments?: string[]
    target?: string | null
    intent_id?: string | null
    owner?: string | null
    attempt_limit?: number | null
    attempts_remaining?: number | null
    quota_source?: 'statement' | 'response' | 'unknown'
    flag?: string | null
    dropped_reason?: string | null
  }): Promise<Challenge> {
    const title = input.title.trim()
    if (title === '') throw new Error('a challenge needs a title')
    const existing = (await this.listChallenges()).find((c) => c.title === title)
    const now = nowIso()
    if (existing !== undefined) {
      const next = ChallengeSchema.parse({
        ...existing,
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.points !== undefined ? { points: input.points } : {}),
        ...(input.solves !== undefined ? { solves: input.solves } : {}),
        ...(input.flag_format !== undefined ? { flag_format: input.flag_format } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.attachments !== undefined
          ? { attachments: [...new Set([...existing.attachments, ...input.attachments])] }
          : {}),
        ...(input.target !== undefined ? { target: input.target } : {}),
        ...(input.intent_id !== undefined ? { intent_id: input.intent_id } : {}),
        ...(input.owner !== undefined ? { owner: input.owner } : {}),
        ...(input.attempt_limit !== undefined ? { attempt_limit: input.attempt_limit } : {}),
        ...(input.attempts_remaining !== undefined ? { attempts_remaining: input.attempts_remaining } : {}),
        ...(input.quota_source !== undefined ? { quota_source: input.quota_source } : {}),
        ...(input.flag !== undefined ? { flag: input.flag } : {}),
        ...(input.dropped_reason !== undefined ? { dropped_reason: input.dropped_reason } : {}),
        updated_at: now
      })
      await this.store.writeEntity(ENTITY_DIRS.challenges, existing.id, next)
      return next
    }
    const id = await this.store.nextId('challenge', 'ch', ENTITY_DIRS.challenges)
    const challenge = ChallengeSchema.parse({
      id,
      title,
      category: input.category ?? 'unknown',
      points: input.points ?? 0,
      solves: input.solves ?? null,
      flag_format: input.flag_format ?? null,
      status: input.status ?? 'open',
      attachments: input.attachments ?? [],
      target: input.target ?? null,
      intent_id: input.intent_id ?? null,
      owner: input.owner ?? null,
      attempt_limit: input.attempt_limit ?? null,
      attempts_remaining: input.attempts_remaining ?? null,
      quota_source: input.quota_source ?? 'unknown',
      flag: input.flag ?? null,
      dropped_reason: input.dropped_reason ?? null,
      created_at: now,
      updated_at: now
    })
    await this.store.writeEntity(ENTITY_DIRS.challenges, id, challenge)
    return challenge
  }

  async listChallenges(): Promise<Challenge[]> {
    return this.store.listEntities(ENTITY_DIRS.challenges, ChallengeSchema)
  }

  async getChallenge(id: string): Promise<Challenge | undefined> {
    return (await this.listChallenges()).find((c) => c.id === id)
  }

  /**
   * Submission ledger: one row per attempt, so "why did we submit 137 times" is answerable
   * after the competition. The reference keeps this in `exp/_submitgate/audit.jsonl`; here
   * it is the same idea with the graph's identity.
   */
  async recordSubmission(entry: {
    challenge_id: string
    flag: string
    verdict: 'accepted' | 'rejected' | 'unknown'
    gate?: string | null
    submitted_by?: string
    attempts_remaining?: number | null
    sent?: boolean
  }): Promise<{ id: string; attempts: number }> {
    const existing = await this.store.listEntities(ENTITY_DIRS.submissions, SubmissionSchema)
    const attempts = existing.filter((s) => s.challenge_id === entry.challenge_id).length + 1
    const id = await this.store.nextId('submission', 'sb', ENTITY_DIRS.submissions)
    const row = SubmissionSchema.parse({
      id,
      challenge_id: entry.challenge_id,
      flag: entry.flag,
      verdict: entry.verdict,
      gate: entry.gate ?? null,
      attempt: attempts,
      submitted_by: entry.submitted_by ?? 'me',
      attempts_remaining: entry.attempts_remaining ?? null,
      sent: entry.sent ?? true,
      at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.submissions, id, row)
    return { id, attempts }
  }

  async listSubmissions(challengeId?: string): Promise<Submission[]> {
    const all = await this.store.listEntities(ENTITY_DIRS.submissions, SubmissionSchema)
    return challengeId === undefined ? all : all.filter((s) => s.challenge_id === challengeId)
  }

  // -- assets: the denominator behind "I checked it" -------------------------

  /**
   * Record one asset, idempotently.
   *
   * Identity is computed here, not submitted: the caller passes what it saw, and two
   * observations that normalise to the same key are one asset. A report that files the same
   * endpoint three times gets one id back three times, so the denominator stays honest.
   */
  async addAsset(input: { type?: AssetType; label: string; evidence?: string[] }): Promise<Asset> {
    const label = input.label.trim()
    if (label === '') throw new Error('an asset needs a label')
    const type = input.type ?? inferAssetType(label)
    const key = assetKey(type, label)
    const existing = (await this.listAssets()).find((a) => a.key === key)
    if (existing !== undefined) {
      const merged = [...new Set([...existing.evidence, ...(input.evidence ?? [])])]
      if (merged.length !== existing.evidence.length) {
        const next = AssetSchema.parse({ ...existing, evidence: merged })
        await this.store.writeEntity(ENTITY_DIRS.assets, existing.id, next)
        return next
      }
      return existing
    }
    const id = await this.store.nextId('asset', 'as', ENTITY_DIRS.assets)
    const asset = AssetSchema.parse({
      id,
      type,
      label,
      key,
      evidence: input.evidence ?? [],
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.assets, id, asset)
    return asset
  }

  async listAssets(): Promise<Asset[]> {
    return this.store.listEntities(ENTITY_DIRS.assets, AssetSchema)
  }

  // -- operational constraints (the operator's own boundary) -----------------

  /** Record one operator constraint. Append-only: a boundary is not edited, it is added. */
  async addConstraint(input: { kind: 'allow' | 'deny'; text: string; source?: 'operator' | 'commander' }): Promise<Constraint> {
    const id = await this.store.nextId('constraint', 'c', ENTITY_DIRS.constraints)
    const constraint = ConstraintSchema.parse({
      id,
      kind: input.kind,
      text: input.text.trim(),
      source: input.source ?? 'operator',
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.constraints, id, constraint)
    return constraint
  }

  async listConstraints(): Promise<Constraint[]> {
    return this.store.listEntities(ENTITY_DIRS.constraints, ConstraintSchema)
  }

  async exists(): Promise<boolean> {
    return this.store.exists()
  }

  /** Open an existing engagement, migrating it to the current schema version. */
  async open(): Promise<number> {
    return migrate(this.root)
  }

  // -- mandates (immutable credentials) ------------------------------------

  async createMandate(input: CreateMandateInput): Promise<Mandate> {
    if (input.scope.targets.length === 0 && input.scope.actions.length === 0) {
      throw new Error('a mandate must scope at least one target or action')
    }
    const id = await this.store.nextId('mandate', 'md', ENTITY_DIRS.mandates)
    const mandate = MandateSchema.parse({
      id,
      policy_version: input.policy_version,
      scope: input.scope,
      strength: input.strength,
      source: input.source,
      basis: input.basis,
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.mandates, id, mandate)
    return mandate
  }

  async getMandate(id: string): Promise<Mandate> {
    const m = await this.store.readEntityOrNull<Mandate>(ENTITY_DIRS.mandates, id, MandateSchema)
    if (m === null) throw new Error(`unknown mandate ${id}`)
    return m
  }

  async listMandates(): Promise<Mandate[]> {
    return this.store.listEntities(ENTITY_DIRS.mandates, MandateSchema)
  }

  async isRevoked(mandateId: string): Promise<boolean> {
    return existsPath(join(this.root, ENTITY_DIRS.revocations, `${mandateId}.json`))
  }

  /**
   * Revoke a mandate and pause every affected live assignment in one step.
   * Mandates are immutable, so revocation is a separate record — history stays
   * readable and a replayed event can never resurrect the credential.
   */
  async revokeMandate(mandateId: string, reason = 'revoked'): Promise<RevocationRecord> {
    await this.getMandate(mandateId)
    const assignments = await this.listAssignments()
    const affected = assignments.filter(
      (a) => a.mandate_id === mandateId && ACTIVE_ASSIGNMENT_STATUSES.includes(a.status)
    )
    const record: RevocationRecord = {
      mandate_id: mandateId,
      reason,
      revoked_at: nowIso(),
      paused: affected.map((a) => a.id)
    }
    await this.store.writeEntity(ENTITY_DIRS.revocations, mandateId, record)
    for (const a of affected) {
      await this.setAssignmentStatus(a.id, 'paused')
    }
    return record
  }

  /** Replace a mandate with a narrower one: new immutable credential + revocation of the old. */
  async supersedeMandate(oldId: string, next: CreateMandateInput, reason = 'tightened'): Promise<Mandate> {
    const mandate = await this.createMandate(next)
    await this.revokeMandate(oldId, reason)
    return mandate
  }

  // -- assignments ---------------------------------------------------------

  async createAssignment(input: CreateAssignmentInput): Promise<Assignment> {
    const intent = await this.store.getIntent(input.intent_id).catch(() => null)
    const mandate = await this.store
      .readEntityOrNull(ENTITY_DIRS.mandates, input.mandate_id, MandateSchema)
      .catch(() => null)
    if (intent === null) throw new Error(`unknown intent ${input.intent_id} for assignment`)
    if (mandate === null) throw new Error(`unknown mandate ${input.mandate_id} for assignment`)
    if (!mandate.scope.backends.includes(input.backend)) {
      throw new Error(`mandate ${mandate.id} does not authorize backend ${input.backend}`)
    }
    const id = await this.store.nextId('assignment', 'a', ENTITY_DIRS.assignments)
    const t = nowIso()
    const timebox = typeof input.timebox_ms === 'number' && input.timebox_ms > 0 ? input.timebox_ms : null
    const assignment = AssignmentSchema.parse({
      id,
      intent_id: input.intent_id,
      mandate_id: input.mandate_id,
      backend: input.backend,
      brief: typeof input.brief === 'string' ? input.brief.slice(0, BRIEF_MAX_CHARS) : '',
      template: input.template ?? 'custom',
      timebox_ms: timebox,
      deadline_at: timebox === null ? null : new Date(Date.parse(t) + timebox).toISOString(),
      worker_session: input.worker_session ?? null,
      session_open: false,
      last_seen_at: null,
      // Set at dispatch by the commander, which is where the operator's plan approval happens.
      // The worker cannot grant itself L2, and the executor refuses L2 without this flag.
      l2_authorized: input.l2_authorized === true,
      status: 'spawned',
      attempts: 0,
      resume_of: input.resume_of ?? null,
      created_at: t,
      updated_at: t
    })
    await this.store.writeEntity(ENTITY_DIRS.assignments, id, assignment)
    return assignment
  }

  async getAssignment(id: string): Promise<Assignment> {
    const a = await this.store.readEntityOrNull(ENTITY_DIRS.assignments, id, AssignmentSchema)
    if (a === null) throw new Error(`unknown assignment ${id}`)
    return a
  }

  async listAssignments(): Promise<Assignment[]> {
    return this.store.listEntities(ENTITY_DIRS.assignments, AssignmentSchema)
  }

  async setAssignmentStatus(
    id: string,
    status: AssignmentStatus,
    patch: Partial<Assignment> = {}
  ): Promise<Assignment> {
    if (!ASSIGNMENT_STATUSES.includes(status)) throw new Error(`unknown assignment status ${status}`)
    const current = await this.getAssignment(id)
    if (current.status !== status && !TRANSITIONS[current.status].includes(status)) {
      throw new Error(`illegal assignment transition ${current.status} -> ${status} for ${id}`)
    }
    const next = AssignmentSchema.parse({
      ...current,
      ...patch,
      id: current.id,
      status,
      updated_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.assignments, id, next)
    return next
  }

  /** Attach the native subagent session id to an assignment (spawn acknowledged). */
  async bindWorkerSession(id: string, workerSession: string): Promise<Assignment> {
    return this.setAssignmentStatus(id, 'running', {
      worker_session: workerSession,
      session_open: true,
      last_seen_at: nowIso(),
      attempts: (await this.getAssignment(id)).attempts + 1
    })
  }

  /**
   * Record that the child session is gone.
   *
   * One writer for liveness: spawn opens it, this closes it. Nothing else may infer liveness from
   * assignment status — a `ready` assignment can still have a live session finishing its turn, and
   * a killed one can outlive the kill for a moment.
   */
  async closeWorkerSession(id: string, note: string): Promise<Assignment> {
    const current = await this.getAssignment(id)
    if (!current.session_open) return current
    const next = AssignmentSchema.parse({
      ...current,
      session_open: false,
      last_seen_at: nowIso(),
      updated_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.assignments, id, next)
    void note
    return next
  }

  /** Who is actually alive in the host right now. */
  async liveAssignments(): Promise<Assignment[]> {
    return (await this.listAssignments()).filter((a) => a.session_open)
  }

  /**
   * Restart reconciliation: a live assignment cannot survive a process exit, so
   * every non-terminal attempt is marked `interrupted` (never `failed`, which
   * would claim a verdict the engine did not observe).
   */
  async recoverAssignments(): Promise<string[]> {
    const assignments = await this.listAssignments()
    const interrupted: string[] = []
    for (const a of assignments) {
      if (!ACTIVE_ASSIGNMENT_STATUSES.includes(a.status)) continue
      const next = AssignmentSchema.parse({
        ...a,
        status: 'interrupted',
        session_open: false,
        updated_at: nowIso()
      })
      await this.store.writeEntity(ENTITY_DIRS.assignments, a.id, next)
      interrupted.push(a.id)
    }
    return interrupted
  }

  // -- reports -------------------------------------------------------------

  async addReport(input: AddReportInput): Promise<Report> {
    const assignment = await this.store
      .readEntityOrNull<Assignment>(ENTITY_DIRS.assignments, input.assignment_id, AssignmentSchema)
      .catch(() => null)
    if (assignment === null) {
      throw new Error(`unknown assignment ${input.assignment_id} for report`)
    }
    const id = await this.store.nextId('report', 'r', ENTITY_DIRS.reports)
    const report = ReportSchema.parse({
      id,
      assignment_id: input.assignment_id,
      kind: input.kind,
      text: input.text,
      facts: input.facts ?? [],
      evidence: input.evidence ?? [],
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.reports, id, report)
    return report
  }

  async listReports(): Promise<Report[]> {
    return this.store.listEntities(ENTITY_DIRS.reports, ReportSchema)
  }

  /**
   * Commander-authored audit report not bound to a live worker. Used where the
   * commander records a decision (e.g. resolving an unknown effect) that must
   * leave a durable trail but does not come from a worker assignment.
   */
  async addCommanderReport(input: { ref: string; kind: ReportKind; text: string }): Promise<Report> {
    const id = await this.store.nextId('report', 'r', ENTITY_DIRS.reports)
    const report = ReportSchema.parse({
      id,
      assignment_id: input.ref,
      kind: input.kind,
      text: input.text,
      facts: [],
      evidence: [],
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.reports, id, report)
    return report
  }

  // -- evidence ------------------------------------------------------------

  /**
   * Record an immutable evidence artifact a worker actually observed (a flag
   * file, config, banner, hash). Evidence ids are cited from fact.evidence.
   * path defaults to a synthetic in-tree location so it is never empty.
   */
  async addEvidence(input: { title: string; summary: string; path?: string; bytes?: number }): Promise<Evidence> {
    const id = await this.store.nextId('evidence', 'e', ENTITY_DIRS.evidence)
    const evidence = EvidenceSchema.parse({
      id,
      title: input.title,
      summary: input.summary,
      path: input.path !== undefined && input.path.length > 0 ? input.path : `evidence/${id}`,
      bytes: input.bytes ?? 0,
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.evidence, id, evidence)
    return evidence
  }

  // -- events (persist first, then route) ----------------------------------

  /**
   * Persist an event record. A repeated `dedupe_key` returns the existing record
   * with `duplicate: true` and writes nothing, so no downstream step can create
   * a second intent or assignment from the same source event.
   */
  async recordEvent(input: RecordEventInput): Promise<{ record: EventRecord; duplicate: boolean }> {
    const events = await this.listEvents()
    const existing = events.find((e) => e.dedupe_key === input.dedupe_key)
    if (existing !== undefined) return { record: existing, duplicate: true }
    const id = await this.store.nextId('event', 'v', ENTITY_DIRS.events)
    const record = EventRecordSchema.parse({
      id,
      source: input.source,
      dedupe_key: input.dedupe_key,
      owner_session: input.owner_session ?? null,
      status: 'pending',
      filter_reason: null,
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.events, id, record)
    return { record, duplicate: false }
  }

  async listEvents(): Promise<EventRecord[]> {
    return this.store.listEntities(ENTITY_DIRS.events, EventRecordSchema)
  }

  async markEvent(
    id: string,
    patch: { status?: EventRecord['status']; filter_reason?: string | null; owner_session?: string | null }
  ): Promise<EventRecord> {
    const existing = await this.store.readEntityOrNull<EventRecord>(ENTITY_DIRS.events, id, EventRecordSchema)
    if (existing === null) throw new Error(`unknown event ${id}`)
    const next = EventRecordSchema.parse({ ...existing, ...patch, id: existing.id })
    await this.store.writeEntity(ENTITY_DIRS.events, id, next)
    return next
  }

  // -- effects / outbox ----------------------------------------------------

  async enqueueEffect(input: EnqueueEffectInput): Promise<Effect> {
    const id = await this.store.nextId('effect', 'x', ENTITY_DIRS.effects)
    const effect = EffectSchema.parse({
      id,
      kind: input.kind,
      payload: input.payload ?? {},
      status: 'pending',
      attempts: 0,
      idempotent: input.idempotent ?? false,
      refs: input.refs ?? [],
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.effects, id, effect)
    return effect
  }

  async getEffect(id: string): Promise<Effect> {
    const effect = await this.store.readEntityOrNull<Effect>(ENTITY_DIRS.effects, id, EffectSchema)
    if (effect === null) throw new Error(`unknown effect ${id}`)
    return effect
  }

  async listEffects(): Promise<Effect[]> {
    return this.store.listEntities(ENTITY_DIRS.effects, EffectSchema)
  }

  /** Effects that may run now: pending only. `unknown` never appears here. */
  async claimableEffects(): Promise<Effect[]> {
    return (await this.listEffects()).filter((e) => e.status === 'pending')
  }

  async completeEffect(id: string): Promise<Effect> {
    return this.patchEffect(id, { status: 'done', attempts: (await this.getEffect(id)).attempts + 1 })
  }

  async failEffect(id: string, reason?: string): Promise<Effect> {
    const current = await this.getEffect(id)
    return this.patchEffect(id, {
      status: 'failed',
      attempts: current.attempts + 1,
      ...(reason === undefined ? {} : { payload: { ...current.payload, error: reason } })
    })
  }

  /**
   * Mark an effect whose outcome could not be observed. `unknown` is a terminal
   * state for automatic dispatch: the only exits are an explicit verified
   * resolution, never a replay.
   */
  async markEffectUnknown(id: string, reason = 'outcome not observed'): Promise<Effect> {
    const current = await this.getEffect(id)
    return this.patchEffect(id, {
      status: 'unknown',
      payload: { ...current.payload, unknown_reason: reason }
    })
  }

  /**
   * Resolve an `unknown` effect after an external check, without running it.
   *
   * `done`    → the side effect did land; closed.
   * `failed`  → it did not land; closed.
   * `pending` → confirmed NOT to have landed, so the outbox may retry it later.
   *
   * Resolving never replays anything itself: `pending` only re-arms the record,
   * and the ordinary `drain()` is the retry (a human decision, not a silent
   * replay). Only an effect currently `unknown` can be resolved.
   */
  async resolveUnknownEffect(id: string, outcome: 'done' | 'failed' | 'pending', note: string): Promise<Effect> {
    const current = await this.getEffect(id)
    if (current.status !== 'unknown') {
      throw new Error(`effect ${id} is ${current.status}, not unknown; nothing to resolve`)
    }
    return this.patchEffect(id, {
      status: outcome,
      payload: { ...current.payload, resolved_note: note }
    })
  }

  /**
   * Replay an effect. A `done` effect is a no-op (idempotent by construction);
   * an `unknown` effect must be verified first — replaying it could repeat an
   * external side effect whose first attempt already landed.
   */
  async replayEffect(id: string): Promise<Effect> {
    const current = await this.getEffect(id)
    if (current.status === 'done') return current
    if (current.status === 'unknown') {
      throw new Error(
        `effect ${id} has an unknown outcome; verify it externally and resolve it before any replay`
      )
    }
    return this.patchEffect(id, { status: 'pending', attempts: current.attempts + 1 })
  }

  private async patchEffect(id: string, patch: Partial<Effect>): Promise<Effect> {
    const current = await this.getEffect(id)
    const next = EffectSchema.parse({ ...current, ...patch, id: current.id, updated_at: nowIso() })
    await this.store.writeEntity(ENTITY_DIRS.effects, id, next)
    return next
  }

  // -- executions ----------------------------------------------------------

  async createExecution(input: {
    assignment_id: string
    job_ref?: string | null
    side_effect?: ExecutionRecord['side_effect']
    command?: string
  }): Promise<ExecutionRecord> {
    await this.getAssignment(input.assignment_id)
    const id = await this.store.nextId('execution', 'x', ENTITY_DIRS.executions)
    const record = ExecutionRecordSchema.parse({
      id,
      assignment_id: input.assignment_id,
      job_ref: input.job_ref ?? null,
      command: input.command ?? '',
      status: 'running',
      output_cursor: 0,
      side_effect: input.side_effect ?? 'none',
      result: null,
      created_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.executions, id, record)
    return record
  }

  async updateExecution(id: string, patch: Partial<ExecutionRecord>): Promise<ExecutionRecord> {
    const current = await this.store.readEntityOrNull<ExecutionRecord>(ENTITY_DIRS.executions, id, ExecutionRecordSchema)
    if (current === null) throw new Error(`unknown execution ${id}`)
    const next = ExecutionRecordSchema.parse({
      ...current,
      ...patch,
      id: current.id,
      updated_at: nowIso()
    })
    await this.store.writeEntity(ENTITY_DIRS.executions, id, next)
    return next
  }

  async listExecutions(): Promise<ExecutionRecord[]> {
    return this.store.listEntities(ENTITY_DIRS.executions, ExecutionRecordSchema)
  }

  // -- authorization (Host-enforced) ---------------------------------------

  /**
   * Decide whether one action may execute. This is the deterministic gate the
   * tools call before every execution: model prose, a `confirm` intent or a
   * report cannot grant authority — only a live mandate can.
   */
  async authorize(request: AuthorizeRequest): Promise<Decision> {
    const assignment = await this.store
      .readEntityOrNull<Assignment>(ENTITY_DIRS.assignments, request.assignment_id, AssignmentSchema)
      .catch(() => null)
    if (assignment === null) {
      return { allowed: false, requiresConfirm: false, reason: `unknown assignment ${request.assignment_id}` }
    }
    if (assignment.status === 'paused') {
      return { allowed: false, requiresConfirm: false, reason: 'assignment is paused (authorization withdrawn)' }
    }
    if (assignment.status === 'cancelled' || assignment.status === 'failed' || assignment.status === 'done') {
      return { allowed: false, requiresConfirm: false, reason: `assignment is ${assignment.status}; no further work` }
    }
    const mandate = await this.store
      .readEntityOrNull(ENTITY_DIRS.mandates, assignment.mandate_id, MandateSchema)
      .catch(() => null)
    if (mandate === null) {
      return { allowed: false, requiresConfirm: false, reason: `unknown mandate ${assignment.mandate_id}` }
    }
    if (await this.isRevoked(mandate.id)) {
      return { allowed: false, requiresConfirm: false, reason: `mandate ${mandate.id} is revoked; assignment is paused` }
    }
    if (!this.actionAllowed(mandate.scope.actions, request.action)) {
      return {
        allowed: false,
        requiresConfirm: false,
        reason: `action "${request.action}" is outside mandate ${mandate.id} scope`
      }
    }
    const backend = request.backend ?? assignment.backend
    if (!mandate.scope.backends.includes(backend)) {
      return { allowed: false, requiresConfirm: false, reason: `backend "${backend}" is outside mandate scope` }
    }
    const endpoints = [...(request.target === undefined ? [] : [request.target]), ...(request.targets ?? [])]
    if (endpoints.length > 0) {
      if (mandate.scope.targets.length === 0) {
        return { allowed: false, requiresConfirm: false, reason: 'mandate names no targets' }
      }
      const outside = firstOutOfScope(endpoints, mandate.scope.targets)
      if (outside !== null) {
        return { allowed: false, requiresConfirm: false, reason: `target "${outside}" is outside mandate scope` }
      }
    }
    const requiresConfirm =
      CONFIRM_STRENGTHS.includes(mandate.strength) ||
      (HIGH_RISK_ACTIONS as readonly string[]).includes(request.action)
    if (requiresConfirm && request.confirmed !== true) {
      return { allowed: true, requiresConfirm: true, reason: `action "${request.action}" requires confirmation` }
    }
    return { allowed: true, requiresConfirm: false }
  }

  /** Whether a mandate's action list covers this action class. */
  private actionAllowed(actions: readonly string[], action: string): boolean {
    return actionCovers(actions, action)
  }

  // -- handover (succession snapshot) --------------------------------------

  /**
   * Write the succession snapshot: what is open, who is working on it, and the
   * outgoing commander's notes.
   *
   * The schema always existed but nothing wrote it, so a successor (or a human
   * taking over after the context ran out) had to reconstruct the situation from
   * the board alone — including intents already claimed by workers that no longer
   * exist. This is the missing writer.
   */
  async saveHandover(notes: string): Promise<Handover> {
    const intents = await this.store.listIntents()
    const facts = await this.store.listFacts()
    const frontier = classify(intents, facts)
    // `ready` and `available` deliberately carry the same intents (one is semantic,
    // one emphasises "dispatchable now"), so a plain concat lists each twice — the
    // snapshot counted open work double until a test read it back.
    const open = [...new Set([...frontier.ready, ...frontier.available, ...frontier.running].map((i) => i.id))]
    const live = (await this.listAssignments()).filter((a) =>
      (ACTIVE_ASSIGNMENT_STATUSES as readonly string[]).includes(a.status)
    )
    return this.store.saveHandover({
      project_id: 'proj',
      frontier: open,
      workers: live.map((a) => a.id),
      notes,
      updated_at: nowIso()
    })
  }

  /** Last handover snapshot, or null when the engagement never wrote one. */
  async getHandover(): Promise<Handover | null> {
    return this.store.loadHandover()
  }

  /** Read-only project access for the narrow port the watchdog is handed. */
  async loadProject() {
    return this.store.loadProject()
  }

  // -- integrity -----------------------------------------------------------

  /** Reference integrity audit across the domain records. */
  async audit(): Promise<{ ok: boolean; errors: string[] }> {
    const errors: string[] = []
    const intents = await this.store.listIntents().catch((): Intent[] => [])
    const intentIds = new Set(intents.map((i) => i.id))
    const mandates = await this.listMandates()
    const mandateIds = new Set(mandates.map((m) => m.id))
    const assignments = await this.listAssignments()
    const assignmentIds = new Set(assignments.map((a) => a.id))
    for (const a of assignments) {
      if (!intentIds.has(a.intent_id)) errors.push(`assignment ${a.id} references missing intent ${a.intent_id}`)
      if (!mandateIds.has(a.mandate_id)) errors.push(`assignment ${a.id} references missing mandate ${a.mandate_id}`)
    }
    for (const r of await this.listReports()) {
      if (!assignmentIds.has(r.assignment_id)) errors.push(`report ${r.id} references missing assignment ${r.assignment_id}`)
    }
    for (const x of await this.listExecutions()) {
      if (!assignmentIds.has(x.assignment_id)) errors.push(`execution ${x.id} references missing assignment ${x.assignment_id}`)
    }
    return { ok: errors.length === 0, errors }
  }

  /** Current schema version on disk (0 for a legacy graph). */
  async schemaVersion(): Promise<number> {
    try {
      // readJson already parses; parsing its result again threw (and the catch then
      // reported 0), so every recovery report claimed a legacy graph regardless of
      // the real version on disk.
      const raw = await readJson<{ schema_version?: number }>(join(this.root, 'project.json'))
      return typeof raw.schema_version === 'number' ? raw.schema_version : 0
    } catch {
      return 0
    }
  }

  /** Test/ops helper: write a record at a caller-chosen id (imports, fixtures). */
  async importEntity(dirName: string, id: string, value: unknown): Promise<void> {
    await atomicWriteJson(join(this.root, dirName, `${id}.json`), value)
  }

  static readonly CURRENT_SCHEMA_VERSION = CURRENT_SCHEMA_VERSION

  /** Directory listing helper for projection/audit (read-only). */
  async listDir(dirName: string): Promise<string[]> {
    try {
      return (await readdir(join(this.root, dirName))).filter((f) => f.endsWith('.json'))
    } catch {
      return []
    }
  }
}
