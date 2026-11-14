// Assignment — one worker execution attempt. Independent of native Session
// runtime state; supports failure / retry / worker swap / cold resume / history.
import { z } from 'zod'
import { BACKENDS } from './mandate.js'

export const ASSIGNMENT_STATUSES = [
  'spawned',
  'running',
  'waiting',
  'ready',
  'done',
  'failed',
  'cancelled',
  'paused',
  'interrupted'
] as const
export type AssignmentStatus = (typeof ASSIGNMENT_STATUSES)[number]

/** Statuses that a mandate revocation / tightening must pause. */
export const ACTIVE_ASSIGNMENT_STATUSES: readonly AssignmentStatus[] = [
  'spawned',
  'running',
  'waiting',
  'ready'
]

/**
 * Brief shapes the commander can dispatch with.
 *
 * The preset is the same in every case — only the brief structure changes, so
 * role specialisation costs no extra agent composition.
 *
 * - `recon`   — cheap scout: answer "is it alive, what is exposed, how hard does
 *               it look" and stop. No exploitation.
 * - `grunt`   — mass-produced work: one known technique, one pass/fail.
 * - `assault` — the expensive one: a multi-step chain with an explicit
 *               hypothesis and a written failure criterion.
 * - `custom`  — the commander writes the structure itself.
 */
export const ASSIGNMENT_TEMPLATES = ['recon', 'grunt', 'assault', 'verify', 'intake', 'submit', 'custom'] as const
export type AssignmentTemplate = (typeof ASSIGNMENT_TEMPLATES)[number]

export const AssignmentSchema = z.object({
  id: z.string().regex(/^a\d{3,}$/, 'assignment id must be aNNN'),
  intent_id: z.string().min(1),
  mandate_id: z.string().min(1),
  backend: z.enum(BACKENDS),
  /**
   * The commander's full task brief, persisted.
   *
   * It used to live only in the rendered child prompt, which meant a successor
   * taking over an interrupted assignment could not see what its predecessor was
   * told, and an auditor could not see what had actually been authorised in
   * words. It is capped at write time (`BRIEF_MAX_CHARS`) so the graph stays
   * bounded.
   */
  brief: z.string().default(''),
  template: z.enum(ASSIGNMENT_TEMPLATES).default('custom'),
  /** Per-attempt time box; `null` inherits the engagement deadline only. */
  timebox_ms: z.number().int().nonnegative().nullable().default(null),
  /** Absolute instant this attempt runs out of time (`created_at + timebox_ms`). */
  deadline_at: z.string().nullable().default(null),
  worker_session: z.string().nullable().default(null),
  /**
   * Whether the child session is still alive in the host.
   *
   * This is the only authoritative "is it running" fact, and it is deliberately NOT the status:
   * a worker can be alive with a `ready` assignment (still winding down, about to report again),
   * and a `running` assignment can outlive its session after a kill. A live run showed those two
   * numbers disagreeing badly enough that the commander believed eleven workers were running when
   * none were — and hit the host's eight-child limit without seeing it coming.
   */
  session_open: z.boolean().default(false),
  /** Last time this attempt was heard from, for spotting sessions that died silently. */
  last_seen_at: z.string().nullable().default(null),
  /**
   * The operator approved an L2 plan for this attempt (real-state change: delete/modify real data,
   * password reset, lateral movement, writing to the target, exfiltration). Trust flows from the
   * dispatch, which is where the conversation happens — not from the worker, which cannot grant
   * itself anything, and not from a per-command approval prompt, which may be disabled.
   */
  l2_authorized: z.boolean().default(false),
  status: z.enum(ASSIGNMENT_STATUSES),
  attempts: z.number().int().nonnegative().default(0),
  resume_of: z.string().nullable().default(null),
  /**
   * Why this attempt ended: `ready` / `blocked` / `failed` / `cancelled` (self-reported),
   * or `killed` / `wrapped-up` / `restart` / `timebox` (host-side). Without it the board
   * could not tell "never got anything done" from "was doing fine and got cut".
   */
  terminal_reason: z.string().nullable().default(null),
  created_at: z.string().min(1),
  updated_at: z.string().optional()
})
export type Assignment = z.infer<typeof AssignmentSchema>

/** Upper bound on a persisted brief, so one dispatch cannot bloat `.alkaid/`. */
export const BRIEF_MAX_CHARS = 8000
