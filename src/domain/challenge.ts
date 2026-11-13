import { z } from 'zod'

/**
 * A CTF challenge, as an engagement entity.
 *
 * The reference workbench keeps this in files (`exp/<qid>/{BRIEF,STATUS,RESULT}.json`) and
 * the discipline that made it work is one sentence: **file-as-state, so a killed process
 * loses nothing**. Alkaid already has durable state; what it lacked was the *shape* of a
 * challenge — a thing with a category, a point value, attachments, a container, and a
 * lifecycle that ends in a verified flag. That shape is what turns "solve this" into
 * something a board can count.
 *
 * Deliberately absent: the flag itself. The flag lives in a fact (immutable, auditable);
 * storing it here would create a second place to be wrong.
 */
export const CHALLENGE_STATUSES = ['open', 'solving', 'blocked', 'solved', 'dropped'] as const
export type ChallengeStatus = (typeof CHALLENGE_STATUSES)[number]

export const CHALLENGE_CATEGORIES = [
  'web',
  'pwn',
  'reverse',
  'crypto',
  'misc',
  'forensics',
  'osint',
  'malware',
  'ai-ml',
  'unknown'
] as const
export type ChallengeCategory = (typeof CHALLENGE_CATEGORIES)[number]

export const ChallengeSchema = z.object({
  id: z.string().regex(/^ch\d{3,}$/, 'challenge id must be chNNN'),
  /** Title exactly as the platform shows it — it is how the operator finds it again. */
  title: z.string().min(1),
  category: z.enum(CHALLENGE_CATEGORIES).default('unknown'),
  points: z.number().int().nonnegative().default(0),
  /** How many teams have solved it, when known. 0 is information, `null` is unknown. */
  solves: z.number().int().nonnegative().nullable().default(null),
  /** Verbatim flag format hint from the statement, e.g. `flag{...}` or `0xGame{...}`. */
  flag_format: z.string().nullable().default(null),
  status: z.enum(CHALLENGE_STATUSES).default('open'),
  /** Absolute paths or engagement-relative paths of the attachments pulled locally. */
  attachments: z.array(z.string()).default([]),
  /** Container / instance URL when the challenge is remote. */
  target: z.string().nullable().default(null),
  /** The intent currently working this challenge, if any. */
  intent_id: z.string().nullable().default(null),
  /**
   * Who on the team owns it (`alice`, or `me`). A challenge owned by somebody else must not be
   * worked on, because the container it needs is exclusive — see the roster in ctf_team.
   */
  owner: z.string().nullable().default(null),
  /**
   * Submission budget. `attempt_limit` is what the platform allows (statement or challenge
   * JSON), `attempts_remaining` what its last response said was left, and `quota_source` where
   * that came from. `unknown` means we are guessing — and a guess is spent as if it were one.
   */
  attempt_limit: z.number().int().positive().nullable().default(null),
  attempts_remaining: z.number().int().nonnegative().nullable().default(null),
  quota_source: z.enum(['statement', 'response', 'unknown']).default('unknown'),
  /** Verified flag, copied from the fact that proves it. Never the primary copy. */
  flag: z.string().nullable().default(null),
  /** Why it was dropped, when it was: `bad` (infrastructure) or `timeout`. */
  dropped_reason: z.string().nullable().default(null),
  created_at: z.string().min(1),
  updated_at: z.string().min(1)
})
export type Challenge = z.infer<typeof ChallengeSchema>

/** What the board shows about the competition, computed — never hand-maintained. */
export interface ChallengeSummary {
  total: number
  by_status: Record<string, number>
  solved_points: number
  /** Solved challenges whose category is set, for "what are we good at" decisions. */
  solved_by_category: Record<string, number>
  /** Unsolved but live: the pool that still deserves time. */
  hanging: { id: string; title: string; category: string; points: number }[]
  /**
   * Submission budgets that change what to do next: a challenge down to its last attempt, and one
   * whose limit was never written down (which is not the same as unlimited).
   */
  budget: {
    tight: { id: string; title: string; limit: number; remaining: number }[]
    unknown: string[]
  }
}

export function summariseChallenges(challenges: readonly Challenge[]): ChallengeSummary {
  const by_status: Record<string, number> = {}
  const solved_by_category: Record<string, number> = {}
  let solved_points = 0
  for (const c of challenges) {
    by_status[c.status] = (by_status[c.status] ?? 0) + 1
    if (c.status === 'solved') {
      solved_points += c.points
      solved_by_category[c.category] = (solved_by_category[c.category] ?? 0) + 1
    }
  }
  return {
    total: challenges.length,
    by_status,
    solved_points,
    solved_by_category,
    hanging: challenges
      .filter((c) => c.status === 'open' || c.status === 'solving' || c.status === 'blocked')
      .map((c) => ({ id: c.id, title: c.title, category: c.category, points: c.points })),
    budget: {
      tight: challenges
        .filter((c) => c.status !== 'solved' && c.attempts_remaining !== null && c.attempts_remaining <= 1)
        .map((c) => ({
          id: c.id,
          title: c.title,
          limit: c.attempt_limit ?? 0,
          remaining: c.attempts_remaining ?? 0
        })),
      unknown: challenges
        .filter((c) => c.status !== 'solved' && c.attempts_remaining === null && c.attempt_limit === null)
        .map((c) => c.id)
    }
  }
}

/**
 * Flag shape check: is this even a plausible flag?
 *
 * Cheap, and it exists because the expensive failure is not "wrong flag", it is
 * "submitted a truncated/garbled flag and burned an attempt". The reference does five
 * checks here; the fifth (byte-exact occurrence in our own output) needs the evidence, so
 * it lives in the tool.
 */
export interface FlagShapeVerdict {
  ok: boolean
  reasons: string[]
}

export function checkFlagShape(flag: string, format: string | null): FlagShapeVerdict {
  const reasons: string[] = []
  const value = String(flag ?? '')
  if (value === '') return { ok: false, reasons: ['empty'] }
  if (value !== value.trim()) reasons.push('leading or trailing whitespace')
  if (value.length < 4) reasons.push('shorter than any real flag')
  if (value.length > 512) reasons.push('implausibly long')
  if (/[\r\n]/.test(value)) reasons.push('contains a newline (truncation or two flags pasted together)')
  // Homoglyph / placeholder smells: `flag{...}`, `FLAG{example}`, `xxxx`, `TODO`.
  if (/^(flag|ctf)?\{?(x+|X+|\.+|\*+|0+)\}?$/i.test(value)) reasons.push('placeholder, not a flag')
  if (format !== null && format !== '') {
    // Turn the statement's hint into a loose shape test: `flag{...}` → must start with flag.
    // Only the literal head before the brace matters; escaping and regex-splitting here was
    // the sort of cleverness that reports a false mismatch on every real flag.
    const rawHead = format.includes('{')
      ? format.slice(0, format.indexOf('{'))
      : format.replace(/\.{2,}|…/g, '')
    const head = rawHead.replace(/[^A-Za-z0-9_-]/g, '')
    if (head !== '' && !value.toLowerCase().startsWith(head.toLowerCase())) {
      reasons.push(`does not start with the announced prefix (${head})`)
    }
  }
  return { ok: reasons.length === 0, reasons }
}

/**
 * Submission discipline, per challenge.
 *
 * The reference gates attempts in tiers 40 → 120 → 400 and calls reaching a tier "not a
 * verdict, a forced pause". That rule is the whole point: a wall of wrong submissions means
 * we are enumerating variants of our own misreading, not exploring the problem's freedom.
 */
export const SUBMIT_TIERS = [40, 120, 400] as const

export function submissionStop(attempts: number): { stop: boolean; tier: number | null; message: string } {
  for (const tier of SUBMIT_TIERS) {
    if (attempts === tier) {
      return {
        stop: true,
        tier,
        message: `attempt ${tier} reached: stop and answer one question — are you enumerating variants of YOUR reading of the statement, or the problem's actual freedom? If it is your reading, go get the definition (author, announcement, someone who solved it). If it is the problem's freedom, write the new hypothesis and continue.`
      }
    }
  }
  return { stop: false, tier: null, message: '' }
}

/** One submission attempt: the ledger that makes "N attempts" auditable after the fact. */
export const SubmissionSchema = z.object({
  id: z.string().regex(/^sb\d{3,}$/, 'submission id must be sbNNN'),
  challenge_id: z.string().min(1),
  /** What we sent. Kept verbatim — a wrong flag is how a misreading is diagnosed later. */
  flag: z.string().min(1),
  verdict: z.enum(['accepted', 'rejected', 'unknown']).default('unknown'),
  /** Which gate allowed it (e.g. `tier-0`, `forced-pause-40`). */
  gate: z.string().nullable().default(null),
  /** 1-based attempt number within this challenge. */
  attempt: z.number().int().positive(),
  /** Who sent it: `me`, or a teammate's name. Attempts are a shared budget. */
  submitted_by: z.string().default('me'),
  /** Attempts the platform said were left after this one; null when it never said. */
  attempts_remaining: z.number().int().nonnegative().nullable().default(null),
  /**
   * Whether this attempt actually reached the platform. A dry run is our own gate deciding the
   * shape is right — it spends no quota, and counting it against the statement's stated limit is
   * how a three-attempt challenge gets spent on two rehearsals and one guess.
   */
  sent: z.boolean().default(true),
  at: z.string().min(1)
})
export type Submission = z.infer<typeof SubmissionSchema>

/**
 * Effort estimate per category, in minutes, for the seat ranking.
 *
 * Deliberately crude and fixed: the point is a stable ordering that does not wobble with mood,
 * not a prediction. If it is wrong, the challenge gets wrapped up and the estimate is revised
 * by editing this table — one number, one place, visible in the tests.
 */
export const EFFORT_MINUTES: Record<string, number> = {
  misc: 8,
  osint: 8,
  crypto: 12,
  web: 15,
  forensics: 15,
  reverse: 20,
  'ai-ml': 20,
  pwn: 25,
  malware: 25,
  unknown: 15
}

/** First-blood weight: an unsolved challenge is worth more than the scoreboard suggests. */
export function firstBloodWeight(solves: number | null): number {
  if (solves === null) return 1.1 // unknown reads as "probably untouched"; not a reason to chase
  if (solves === 0) return 1.5
  if (solves <= 2) return 1.2
  if (solves <= 10) return 1
  return 0.6
}

export interface SeatRow {
  id: string
  title: string
  category: string
  points: number
  solves: number | null
  effort_minutes: number
  score: number
  /** Submission budget as recorded: total, what the last response said was left, and a word for it. */
  attempt_limit: number | null
  attempts_remaining: number | null
  /** "N left" / "exhausted" / "unknown" — the string a reader can act on. */
  attempts_note: string
}

export interface SeatPlan {
  /** Fast, cheap challenges: the first blood window. */
  fast: SeatRow[]
  /** Unsolved and not fast: worth a time box, not the first ten minutes. */
  blood: SeatRow[]
  /** Everything else that is still ours to do. Nothing may fall through the cracks. */
  later: SeatRow[]
  /** Left out, with the reason, so "why is this not on the list" is answerable. */
  skipped: { id: string; title: string; reason: string }[]
  formula: string
}

/**
 * Rank what to work on next.
 *
 * `score = points × firstBloodWeight ÷ effort`. Deterministic input, deterministic output —
 * this is the part a human does badly across forty challenges at 02:00, and the part that has
 * to be re-done every twenty minutes as the scoreboard moves.
 *
 * Excluded: solved, dropped, and anything owned by a teammate (their container is exclusive).
 */
export function seatPlan(challenges: readonly Challenge[], options: { me?: string } = {}): SeatPlan {
  const me = options.me ?? 'me'
  const skipped: SeatPlan['skipped'] = []
  const rows: SeatRow[] = []
  for (const challenge of challenges) {
    if (challenge.status === 'solved') {
      skipped.push({ id: challenge.id, title: challenge.title, reason: 'solved' })
      continue
    }
    if (challenge.status === 'dropped') {
      skipped.push({ id: challenge.id, title: challenge.title, reason: 'dropped' })
      continue
    }
    if (challenge.owner !== null && challenge.owner !== me) {
      skipped.push({ id: challenge.id, title: challenge.title, reason: `teammate: ${challenge.owner}` })
      continue
    }
    // Base by category, then the two things that actually cost time: a container to open and
    // a pile of attachments to read. A live engagement showed 11 of 17 challenges vanishing
    // from the plan because they were neither "fast" nor "zero-solve"; the arithmetic was
    // fine, the bucketing was not.
    let effort = EFFORT_MINUTES[challenge.category] ?? EFFORT_MINUTES.unknown ?? 15
    if (challenge.target !== null && challenge.target !== '') effort += 5
    if (challenge.attachments.length > 3) effort += 5
    const remaining = challenge.attempts_remaining
    const note =
      remaining === null
        ? challenge.attempt_limit === null
          ? 'unknown'
          : `${String(Math.max(0, challenge.attempt_limit - 0))} allowed`
        : remaining <= 0
          ? 'exhausted'
          : `${String(remaining)} left`
    rows.push({
      attempt_limit: challenge.attempt_limit,
      attempts_remaining: remaining,
      attempts_note: note,
      id: challenge.id,
      title: challenge.title,
      category: challenge.category,
      points: challenge.points,
      solves: challenge.solves,
      effort_minutes: effort,
      score: Math.round(((challenge.points * firstBloodWeight(challenge.solves)) / effort) * 100) / 100
    })
  }
  rows.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  return {
    // <=10 minutes of estimated effort counts as a footrace: it costs nothing to open now.
    fast: rows.filter((r) => r.effort_minutes <= 10),
    blood: rows.filter((r) => r.effort_minutes > 10 && (r.solves === 0 || r.solves === null)),
    // Everything not already listed. Without this bucket a challenge that is expensive AND
    // has solvers exists in the graph and nowhere on the plan.
    later: rows.filter((r) => r.effort_minutes > 10 && r.solves !== null && r.solves > 0),
    skipped,
    formula: 'score = points × firstBloodWeight ÷ estimated_minutes; firstBloodWeight: 0 solves=1.5, ≤2=1.2, ≤10=1.0, else 0.6'
  }
}
