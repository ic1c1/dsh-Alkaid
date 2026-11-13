/**
 * Submission throttle, the piece a flag run actually needs.
 *
 * The reference package carries two gates for this and both exist because of real damage: a
 * `rate-gate` (minimum interval, hard cap, trip on 429/5xx/"limited") and a `submitgate`
 * (tiered pause at 40/120/400 against one challenge) — the second was written after a run fired
 * ~1800 submissions at a challenge whose answer was already correct and merely under-specified.
 *
 * Alkaid submits flags automatically — the commander decides, a submit worker posts, `ctf_flag`
 * records — so the throttle cannot live in a prompt. This is the state file and the rules.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson } from '../graph/lock.js'

export interface SubmitGateState {
  /** Last time anything was sent, ms epoch. */
  last_sent_at: number
  /** Sends per challenge in the current window. */
  per_challenge: Record<string, number>
  /** When the window started, ms epoch. */
  window_started_at: number
  /** Set when the platform pushed back: send nothing until then. */
  tripped_until: number
  trip_reason: string | null
}

export interface GateDecision {
  ok: boolean
  /** Why it refused, in words that tell the caller what to do next. */
  reason?: string
  tripped: boolean
  retry_after_ms: number | null
}

const DEFAULT_WINDOW_MS = 60 * 60_000
const DEFAULT_MIN_INTERVAL_MS = 1_500
const DEFAULT_PER_CHALLENGE_CAP = 40
/** Words a platform uses when it is pushing back. Matched against the reported response. */
const LIMIT_SIGNAL = /(429|too many requests|rate limit|限流|提交受限|频繁|slow down|5\d\d|service unavailable|bad gateway)/i

export function gatePath(engagementDir: string): string {
  return join(engagementDir, '.alkaid', 'ctf-submit-gate.json')
}

export function readGate(engagementDir: string): SubmitGateState {
  const path = gatePath(engagementDir)
  const fresh: SubmitGateState = {
    last_sent_at: 0,
    per_challenge: {},
    window_started_at: 0,
    tripped_until: 0,
    trip_reason: null
  }
  if (!existsSync(path)) return fresh
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SubmitGateState>
    return {
      last_sent_at: typeof raw.last_sent_at === 'number' ? raw.last_sent_at : 0,
      per_challenge: (raw.per_challenge ?? {}) as Record<string, number>,
      window_started_at: typeof raw.window_started_at === 'number' ? raw.window_started_at : 0,
      tripped_until: typeof raw.tripped_until === 'number' ? raw.tripped_until : 0,
      trip_reason: typeof raw.trip_reason === 'string' ? raw.trip_reason : null
    }
  } catch {
    return fresh
  }
}

export async function writeGate(engagementDir: string, state: SubmitGateState): Promise<void> {
  await atomicWriteJson(gatePath(engagementDir), state)
}

/** May we send right now? Pure function of the state and the clock, so it is testable. */
export function checkGate(
  state: SubmitGateState,
  challengeId: string,
  now: number,
  limits: { windowMs?: number; minIntervalMs?: number; perChallengeCap?: number } = {}
): GateDecision {
  const windowMs = limits.windowMs ?? DEFAULT_WINDOW_MS
  const minInterval = limits.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
  const cap = limits.perChallengeCap ?? DEFAULT_PER_CHALLENGE_CAP

  if (state.tripped_until > now) {
    return {
      ok: false,
      tripped: true,
      retry_after_ms: state.tripped_until - now,
      reason:
        `submissions are stopped until ${new Date(state.tripped_until).toISOString()} ` +
        `(${state.trip_reason ?? 'the platform pushed back'}). Do not retry in a loop: a platform that ` +
        'rate-limits a team is usually counting, and the operator needs to decide whether to wait.'
    }
  }
  const elapsed = now - state.last_sent_at
  if (state.last_sent_at !== 0 && elapsed < minInterval) {
    return {
      ok: false,
      tripped: false,
      retry_after_ms: minInterval - elapsed,
      reason: `too soon after the previous submission (${String(elapsed)}ms); wait ${String(minInterval - elapsed)}ms`
    }
  }
  const inWindow = state.window_started_at !== 0 && now - state.window_started_at < windowMs
  const sent = inWindow ? (state.per_challenge[challengeId] ?? 0) : 0
  if (sent >= cap) {
    return {
      ok: false,
      tripped: false,
      retry_after_ms: windowMs - (now - state.window_started_at),
      reason:
        `${String(sent)} submissions on ${challengeId} inside one hour. Stop: that is variants of OUR reading being ` +
        'enumerated, not the problem\'s freedom. Go get the definition (author, announcement, someone who solved it).'
    }
  }
  return { ok: true, tripped: false, retry_after_ms: null }
}

/** Trip the gate from evidence alone (no counter change): used when a caller reports the platform's words. */
export function tripGate(state: SubmitGateState, now: number, response: string): SubmitGateState {
  if (!LIMIT_SIGNAL.test(response)) return state
  return {
    ...state,
    tripped_until: now + 5 * 60_000,
    trip_reason: `platform pushed back: ${response.slice(0, 160)}`
  }
}

/** Record a send, and trip the gate when the platform's own words say to. */
export function noteSend(
  state: SubmitGateState,
  challengeId: string,
  now: number,
  platformResponse: string | null,
  limits: { windowMs?: number } = {}
): SubmitGateState {
  const windowMs = limits.windowMs ?? DEFAULT_WINDOW_MS
  const inWindow = state.window_started_at !== 0 && now - state.window_started_at < windowMs
  const next: SubmitGateState = {
    last_sent_at: now,
    window_started_at: inWindow ? state.window_started_at : now,
    per_challenge: inWindow ? { ...state.per_challenge } : {},
    tripped_until: state.tripped_until,
    trip_reason: state.trip_reason
  }
  next.per_challenge[challengeId] = (next.per_challenge[challengeId] ?? 0) + 1
  if (platformResponse !== null && LIMIT_SIGNAL.test(platformResponse)) {
    next.tripped_until = now + 5 * 60_000
    next.trip_reason = `platform pushed back: ${platformResponse.slice(0, 160)}`
  }
  return next
}
