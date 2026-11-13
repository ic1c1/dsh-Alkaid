// Graph domain schema — the single authority for entity shapes.
// Facts are immutable nodes; intents are work units (edges). State is encoded in
// structure (open/claimed/done + dependency existence + confirm/approved), never a
// redundant status mirror.
import { z } from 'zod'

export const EPOCH = '1970-01-01T00:00:00.000Z'

export const FactSchema = z.object({
  id: z.string().regex(/^(goal|f\d{3,})$/, 'fact id must be "goal" or fNNN'),
  title: z.string().min(1),
  summary: z.string().min(1),
  /**
   * Optional third documentation layer: the long form behind `summary` (raw
   * output excerpts, reasoning, the exact command that produced it). It is never
   * projected onto the board — the commander reads it on demand via `alkaid_doc`,
   * which is what keeps that layer out of every turn's context.
   */
  doc: z.string().nullable().default(null),
  evidence: z.array(z.string()).default([]),
  /**
   * Assets this observation was made ON (`asNNN`). Anchors are what make coverage a
   * computation: an asset with at least one fact anchored to it has been looked at, and
   * "tested" stops being a claim the model makes about itself.
   */
  assets: z.array(z.string()).default([]),
  /**
   * What the observation actually covered, when the fact is a NEGATIVE ("not there", "not
   * deployed", "no such path"). A negative without its coverage is a guess about our own probe
   * wearing a finding's clothes — and negations compound faster than facts do.
   */
  coverage: z.string().nullable().default(null),
  /**
   * The challenge this observation belongs to (chNNN), when it belongs to one. Anchoring at write
   * time is what lets a writeup be assembled from the graph instead of from memory.
   */
  challenge_id: z.string().nullable().default(null),
  /**
   * Facts this one corrects. Facts stay immutable, so a wrong conclusion is superseded rather
   * than edited: the board marks the old node and the reasoning that followed from it can be
   * seen for what it was instead of quietly disappearing.
   */
  supersedes: z.array(z.string()).default([]),
  creator: z.string().min(1),
  source_intent: z.string().nullable().default(null),
  created_at: z.string().min(1)
})
export type Fact = z.infer<typeof FactSchema>

export const IntentSchema = z.object({
  id: z.string().regex(/^i\d{3,}$/, 'intent id must be iNNN'),
  description: z.string().min(1),
  from: z.array(z.string()).default([]),
  to: z.string().nullable().default(null),
  confirm: z.boolean().default(false),
  approved: z.boolean().default(false),
  claimed_by: z.string().nullable().default(null),
  backend: z.enum(['local', 'kali']).default('local'),
  stop_condition: z.string().nullable().default(null),
  /**
   * The challenge this intent serves, when there is one.
   *
   * A live run dispatched ten workers at the same challenge across NINE different intents — the
   * commander re-worded the plan each time and every re-wording got a fresh id. Without this
   * field, "ten attempts, not one solution" is invisible: neither the loop signal nor the
   * writeup can tell that those intents are the same piece of work.
   */
  challenge_id: z.string().nullable().default(null),
  /**
   * `work` produces the result; `verification` checks one. Verification is only worth anything if
   * it is independent, so the intent type is recorded rather than implied by wording — a live run
   * dispatched `verify` twice on an intent that had already been used to solve the same challenge,
   * which checks nothing.
   */
  kind: z.enum(['work', 'verification']).default('work'),
  /** For a verification intent: the intent whose result it checks. */
  verifies: z.string().nullable().default(null),
  /** Optional playbook layer behind `description`; read with `alkaid_doc`. */
  doc: z.string().nullable().default(null),
  created_at: z.string().min(1),
  updated_at: z.string().min(1).optional()
})
export type Intent = z.infer<typeof IntentSchema>

export const ProjectSchema = z.object({
  id: z.literal('proj'),
  origin: z.string().min(1),
  authorization: z.string().default(''),
  goal: z.string().min(1),
  status: z.enum(['active', 'done']).default('active'),
  /**
   * Engagement deadline (ISO instant). `null` means none was declared, and the
   * watchdog then only reports stalls rather than running out of time.
   */
  deadline_at: z.string().nullable().default(null),
  counters: z.record(z.string(), z.number().int().nonnegative()).default({}),
  /**
   * Competition timing, when the platform has it. A CTF platform can run in sessions that
   * end by DELETING instances, which makes the session boundary a harder deadline than the
   * contest deadline: a solved flag kept for "later" stops existing. Optional and additive.
   */
  competition: z
    .object({
      sessions: z.array(z.object({ start: z.string(), end: z.string() })).default([]),
      /** `delete` = instances are destroyed at the boundary; `keep` = they survive. */
      session_end_mode: z.enum(['delete', 'keep', 'unknown']).default('unknown'),
      grace_seconds: z.number().int().nonnegative().default(0),
      /**
       * Competition platform hosts (scoreboard, submission API, instance manager). They are
       * reachable only for the operations a competition requires; see domain/platform-guard.
       */
      hosts: z.array(z.string()).default([])
    })
    .nullable()
    .default(null),
  // Carried on project.json so a `.alkaid/` directory is self-describing. Kept
  // optional here: legacy graphs are stamped by `domain/migrate.ts` on open.
  schema_version: z.number().int().nonnegative().optional(),
  /** Session currently acting as commander, so a second one cannot silently take over. */
  commander_session: z.string().nullable().default(null),
  /** When that claim was made; a stale claim is released instead of blocking a new session. */
  commander_session_at: z.string().nullable().default(null),
  created_at: z.string().min(1),
  updated_at: z.string().optional()
})
export type Project = z.infer<typeof ProjectSchema>

export const WorkerSchema = z.object({
  id: z.string().regex(/^w\d{3,}$/),
  intent_id: z.string().nullable().default(null),
  backend: z.enum(['local', 'kali']).default('local'),
  status: z.enum(['spawning', 'running', 'idle', 'done', 'error', 'killed']),
  resumed_from: z.string().nullable().default(null),
  last_activity: z.string().nullable().default(null),
  created_at: z.string().min(1)
})
export type Worker = z.infer<typeof WorkerSchema>

export const MessageSchema = z.object({
  id: z.string().regex(/^m\d{3,}$/),
  from: z.string().min(1),
  to: z.string().min(1),
  text: z.string().min(1),
  intent_id: z.string().nullable().default(null),
  created_at: z.string().min(1)
})
export type Message = z.infer<typeof MessageSchema>

export const HintSchema = z.object({
  id: z.string().regex(/^h\d{3,}$/),
  text: z.string().min(1),
  /** `model` = a working note the agent wrote itself; it is never doctrine. */
  source: z.enum(['user', 'system', 'model']).default('user'),
  created_at: z.string().min(1)
})
export type Hint = z.infer<typeof HintSchema>

export const EvidenceSchema = z.object({
  id: z.string().regex(/^e\d{3,}$/),
  title: z.string().min(1),
  summary: z.string().min(1),
  path: z.string().min(1),
  bytes: z.number().int().nonnegative().default(0),
  created_at: z.string().min(1)
})
export type Evidence = z.infer<typeof EvidenceSchema>

export const HandoverSchema = z.object({
  project_id: z.string().min(1),
  frontier: z.array(z.string()).default([]),
  workers: z.array(z.string()).default([]),
  notes: z.string().default(''),
  updated_at: z.string().min(1)
})
export type Handover = z.infer<typeof HandoverSchema>

export const COUNTER_KINDS = [
  'fact',
  'intent',
  'hint',
  'worker',
  'message',
  'evidence',
  'mandate',
  'assignment',
  'report',
  'event',
  'effect',
  'execution'
] as const
export type CounterKind = (typeof COUNTER_KINDS)[number]

/** Entity directories under `.alkaid/` that hold domain records (one file per id). */
export const ENTITY_DIRS = {
  facts: 'facts',
  intents: 'intents',
  hints: 'hints',
  messages: 'messages',
  evidence: 'evidence',
  mandates: 'mandates',
  revocations: 'mandate_revocations',
  assignments: 'assignments',
  reports: 'reports',
  events: 'events',
  effects: 'effects',
  executions: 'executions',
  constraints: 'constraints',
  assets: 'assets',
  challenges: 'challenges',
  submissions: 'submissions'
} as const
export type EntityDir = (typeof ENTITY_DIRS)[keyof typeof ENTITY_DIRS]
