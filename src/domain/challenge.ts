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
      .map((c) => ({ id: c.id, title: c.title, category: c.category, points: c.points }))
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
  at: z.string().min(1)
})
export type Submission = z.infer<typeof SubmissionSchema>
