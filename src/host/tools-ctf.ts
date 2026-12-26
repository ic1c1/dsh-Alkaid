import { existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  CHALLENGE_CATEGORIES,
  CHALLENGE_STATUSES,
  checkFlagShape,
  seatPlan,
  submissionStop
} from '../domain/challenge.js'
import { atomicWriteJson } from '../graph/lock.js'
import { normaliseHost } from '../domain/platform-guard.js'
import { renderWriteup, writeWriteup } from './ctf-wp.js'
import { checkGate, readGate, tripGate, writeGate } from './ctf-submit-gate.js'
import { acquireLease, leaseOf, readLease, releaseLease, renewLease, writeLease } from './ctf-browser-lease.js'
import { ENTITY_DIRS, EvidenceSchema } from '../graph/types.js'
import { CTF_TOOLS, ctfCorpora, ctfToolCommand, listDicts, searchKb } from './ctf.js'
import { PrincipleKnowledge } from './knowledge.js'
import { claimCommander, cwdOf, objectSchema, tool, type AgentContext, type RuntimeFactory } from './tools.js'
import { engagementBaseDir, pinSessionEngagement, withinDir } from './cwd.js'

/**
 * CTF tool surface.
 *
 * Split by role: the commander decides and
 * the worker acts. The commander gets challenge bookkeeping, the flag gate and the corpus
 * search; the worker gets the corpus, the dictionaries and the tool bridge. Neither gets a
 * shell — the bridge is a whitelist, not an interpreter.
 */

async function corpora() {
  return ctfCorpora()
}

/**
 * Challenges marked solved with no accepted flag on record.
 *
 * Kept as a query rather than a rule: a lab without a platform has nothing to submit to, so the
 * honest move is to record the verdict locally — but the board must not claim a solve the graph
 * cannot back with a flag fact.
 */
async function solvedWithoutFlag(rt: any): Promise<string[]> {
  const challenges = await rt.engine.listChallenges()
  const facts = await rt.engine.store.listFacts()
  // Only a fact created by `ctf_flag` with `verdict: "accepted"` is a flag record. Any
  // challenge-anchored observation would otherwise count, and an observation is not an acceptance.
  const flagged = new Set<string>(
    (facts as { challenge_id?: string | null; creator?: string }[])
      .filter((f) => f.creator === 'ctf_flag' && f.challenge_id !== null && f.challenge_id !== undefined)
      .map((f) => f.challenge_id as string)
  )
  return (challenges as { id: string; title: string; status: string }[])
    .filter((c) => c.status === 'solved' && !flagged.has(c.id))
    .map((c) => `${c.id} ${c.title}`)
}

/**
 * Des-CTF-Knowledge: principle-first CTF knowledge, installed with the plugin at
 * `<plugin>/ctf/knowledge` (or `$ALKAID_CTF_KNOWLEDGE`). One lazy instance per process; the
 * data files are ~53 MB and are read only on the first query.
 */
let knowledgeInstance: PrincipleKnowledge | null | undefined
function principles(): PrincipleKnowledge | null {
  if (knowledgeInstance === undefined) {
    const root = ctfCorpora().knowledge
    knowledgeInstance = root === null ? null : new PrincipleKnowledge(root)
  }
  return knowledgeInstance !== null && knowledgeInstance.present ? knowledgeInstance : null
}

/**
 * Container leases live beside the graph, not in it: they expire and are not knowledge.
 *
 * Two properties matter more than anything else here, because the failure is silent:
 *
 * 1. **One ledger per competition, not per engagement.** A second session that keeps its own
 *    file believes every slot is free and takes one that is in use. `ctf.slotsFile` points
 *    every engagement at the same file when a competition runs across sessions.
 * 2. **Every lease says whose it is.** A human being careful cannot see another session's
 *    containers; the ledger can, so `release` refuses anything that is not ours.
 */
interface SlotLease {
  challenge_id: string
  /** `me` for us; a name for a teammate. Names come from the roster. */
  owner: string
  /** Engagement directory that opened it, so a foreign lease is recognisable. */
  engagement: string
  /** Session that opened it, for the "who is in there" question. */
  session: string
  acquired_at: string
}

interface SlotState {
  cap: number
  leases: Record<string, SlotLease>
  /**
   * Occupancy we did not create and cannot see: a teammate's instance, or one opened before
   * this session. Filled by `ctf_slot observe` from whatever a worker read off the platform
   * (playwright, the API, a screenshot). They count against the cap, because the platform
   * counts them — that is the whole point of writing them down.
   */
  observed: Record<string, { challenge_id: string; owner: string; source: string; at: string }>
}

/** How long an observation of somebody else's instance is believed. The platform list changes
 * while the competition runs: a teammate opens or closes a container at any moment, so an
 * observation is a snapshot, not a lease. After this window it stops counting against the cap
 * (and status says it is stale) until refreshed. */
export const OBSERVED_TTL_MS = 15 * 60_000

export interface CtfToolOptions {
  /** TTL for external slot observations, in ms (default 15 min). */
  observedTtlMs?: number

  /** Shared slot ledger: absolute path, or omitted for `<engagement>/ctf-slots.json`. */
  slotsFile?: string
  /** Roster of what teammates are working on: absolute path, or omitted for the engagement. */
  teamFile?: string
  /** Who this installation is, when more than one person shares a competition. */
  operator?: string
  /** Submission throttle limits; defaults are one hour / 1.5s / 40 per challenge. */
  submitLimits?: { windowMs?: number; minIntervalMs?: number; perChallengeCap?: number }
}

function slotPath(root: string, options: CtfToolOptions): string {
  return options.slotsFile ?? join(root, 'ctf-slots.json')
}

function readSlots(root: string, options: CtfToolOptions): SlotState {
  const path = slotPath(root, options)
  if (!existsSync(path)) return { cap: 3, leases: {}, observed: {} }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SlotState>
    const leases: Record<string, SlotLease> = {}
    for (const [slot, lease] of Object.entries(raw.leases ?? {})) {
      const row = lease as Partial<SlotLease>
      if (typeof row.challenge_id !== 'string') continue
      leases[slot] = {
        challenge_id: row.challenge_id,
        // A lease from before this field existed is ours by definition: nobody else could
        // have written it.
        owner: typeof row.owner === 'string' ? row.owner : 'me',
        engagement: typeof row.engagement === 'string' ? row.engagement : '',
        session: typeof row.session === 'string' ? row.session : '',
        acquired_at: typeof row.acquired_at === 'string' ? row.acquired_at : ''
      }
    }
    return {
      cap: typeof raw.cap === 'number' && raw.cap > 0 ? raw.cap : 3,
      leases,
      observed: (raw.observed ?? {}) as SlotState['observed']
    }
  } catch {
    return { cap: 3, leases: {}, observed: {} }
  }
}

/** Split external observations into fresh (believed) and stale (expired snapshot). */
function partitionObserved(
  state: SlotState,
  options: CtfToolOptions,
  now: number = Date.now()
): { fresh: [string, SlotState['observed'][string]][]; stale: [string, SlotState['observed'][string]][] } {
  const ttl = typeof options.observedTtlMs === 'number' && options.observedTtlMs > 0 ? options.observedTtlMs : OBSERVED_TTL_MS
  const fresh: [string, SlotState['observed'][string]][] = []
  const stale: [string, SlotState['observed'][string]][] = []
  for (const entry of Object.entries(state.observed)) {
    const at = Date.parse(entry[1]?.at ?? '')
    if (Number.isFinite(at) && now - at <= ttl) fresh.push(entry)
    else stale.push(entry)
  }
  return { fresh, stale }
}

async function writeSlots(root: string, options: CtfToolOptions, state: SlotState): Promise<void> {
  await atomicWriteJson(slotPath(root, options), state)
}

/** The roster: who on the team is working on what. Absent file = solo play, no filtering. */
export interface TeamRoster {
  challenges: Record<string, string>
  updated_at?: string
}

function teamPath(root: string, options: CtfToolOptions): string {
  return options.teamFile ?? join(root, 'teammates.json')
}

function readTeam(root: string, options: CtfToolOptions): TeamRoster {
  const path = teamPath(root, options)
  if (!existsSync(path)) return { challenges: {} }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<TeamRoster>
    const challenges: Record<string, string> = {}
    for (const [id, who] of Object.entries(raw.challenges ?? {})) {
      if (typeof who === 'string' && who !== '') challenges[id] = who
    }
    return raw.updated_at === undefined ? { challenges } : { challenges, updated_at: raw.updated_at }
  } catch {
    return { challenges: {} }
  }
}

async function writeTeam(root: string, options: CtfToolOptions, roster: TeamRoster): Promise<void> {
  await atomicWriteJson(teamPath(root, options), roster)
}

export function ctfCommanderTools(ctx: AgentContext, factory: RuntimeFactory, options: CtfToolOptions = {}) {
  return [
    tool(
      'ctf_init',
      'Start (or attach to) a competition engagement: creates the graph, claims it for this session and provisions ONE mandate covering every target and every action class — a CTF asks you to break your own instance. `directory` keeps several competitions apart (one per event). Call this before registering challenges.',
      objectSchema(
        {
          competition: { type: 'string', description: 'Event label, e.g. "羊城杯2026 高职高专组".' },
          goal: { type: 'string', description: 'Defaults to "solve the challenges".' },
          directory: { type: 'string', description: 'Engagement directory relative to the working directory.' },
          deadline: { type: 'string', description: 'Optional ISO instant the competition ends.' },
          sessions: {
            type: 'array',
            items: { type: 'object' },
            description:
              'Optional session windows as [{start, end}] ISO instants, when the platform runs in sessions. A boundary is a harder deadline than the contest end.'
          },
          session_end_mode: {
            type: 'string',
            enum: ['delete', 'keep', 'unknown'],
            description: 'What happens to instances at the session boundary: delete (destroyed), keep, or unknown.'
          },
          grace_seconds: { type: 'number', description: 'Platform grace period after a session ends.' },
          platform: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Competition platform hosts or URLs (scoreboard / submission API / instance manager). Recorded so the platform can be put out of bounds structurally: read and submit and instance management stay allowed, anything that looks like attacking it is refused.'
          }
        },
        ['competition']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const competition = String(args.competition ?? '').trim()
        if (competition === '') throw new Error('competition label is required')
        const goal = typeof args.goal === 'string' && args.goal.trim() !== '' ? args.goal.trim() : 'solve the challenges'
        const deadline = typeof args.deadline === 'string' && args.deadline.trim() !== '' ? args.deadline.trim() : null
        // `directory` keeps several competitions apart under one working directory. It was
        // declared in the schema but never applied: ctf_init always used the session's current
        // root, so a second competition in the same workspace failed with "this directory
        // already holds the engagement ..." and the agent fell back to the old board. Resolve
        // it exactly like alkaid_init: relative to the engagement base, inside it, created if
        // missing, and pin the session so every later tool reads the same root.
        const session = exec?.agent?.session
        const requested = typeof args.directory === 'string' ? args.directory.trim() : ''
        if (requested !== '') {
          const base = engagementBaseDir(ctx, session) ?? cwdOf(ctx, exec)
          const target = resolve(base, requested)
          if (!withinDir(base, target)) {
            throw new Error(
              `engagement directory must stay inside the working directory (${base}); "${requested}" resolves to ${target}.`
            )
          }
          await mkdir(target, { recursive: true })
          pinSessionEngagement(session, target, base)
        }
        const rt = factory.get(ctx, exec)
        // Idempotent on purpose. An engagement outlives a session: resuming after a crash, retrying
        // a call that timed out, or attaching to a directory an earlier run created all used to
        // fail here with "graph already exists" — which reads like a broken tool at the worst
        // possible moment (ten minutes into a competition).
        let attached = false
        try {
          await rt.init(competition, goal, `CTF: ${competition}`, deadline)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (!/already exists/i.test(message)) throw error
          attached = true
        }
        // Claim the engagement for this session, the same way alkaid_init does. Without this the
        // CTF entry point never claimed — two sessions on one engagement would both believe they
        // commanded it and rewrite each other's intents.
        const claim = await claimCommander(rt, exec, false, ctx)
        if (!claim.ok) {
          throw new Error(
            `engagement at ${rt.root} is commanded by session ${claim.current}` +
              (claim.since === null ? '' : ` (since ${claim.since})`) +
              '. One competition engagement has one commander; use a different directory or wait for the other session to close.'
          )
        }
        const project = await rt.engine.store.loadProject()
        if (attached && project.origin !== competition) {
          throw new Error(
            `this directory already holds the engagement "${project.origin}", not "${competition}". ` +
              'Pass the existing label, or give a different `directory` so the two competitions stay apart.'
          )
        }
        const sessions = Array.isArray(args.sessions)
          ? (args.sessions as { start?: unknown; end?: unknown }[])
              .filter((row) => typeof row?.start === 'string' && typeof row?.end === 'string')
              .map((row) => ({ start: String(row.start), end: String(row.end) }))
          : []
        if (sessions.length > 0 || typeof args.session_end_mode === 'string' || Array.isArray(args.platform)) {
          await rt.engine.store.setCompetition({
            sessions,
            session_end_mode:
              args.session_end_mode === 'delete' || args.session_end_mode === 'keep' ? args.session_end_mode : 'unknown',
            grace_seconds: typeof args.grace_seconds === 'number' ? Math.max(0, Math.trunc(args.grace_seconds)) : 0,
            hosts: Array.isArray(args.platform)
              ? (args.platform as unknown[]).map((h) => normaliseHost(String(h))).filter((h) => h !== '')
              : (project.competition?.hosts ?? [])
          })
        }
        const mandate = await rt.engine.createMandate({
          policy_version: 'v1',
          scope: {
            targets: ['*'],
            actions: ['scan', 'read', 'fetch', 'probe', 'write', 'credential', 'exploit', 'submit', 'run', 'local'],
            backends: ['local']
          },
          strength: 'exploit',
          source: 'user',
          basis: `competition: ${competition}`
        })
        return {
          ok: true,
          attached,
          root: rt.root,
          engagement: rt.engagementDir,
          mandate: mandate.id,
          note: 'mandate covers every target and action: this is a competition, and the boundary that matters is the scoreboard',
          // The platform boundary is the only structural brake. It is armed by registering the
          // platform hosts — with none registered there is no guard, and saying so is cheaper
          // than discovering it.
          ...(Array.isArray(args.platform) && (args.platform as unknown[]).length > 0
            ? {}
            : {
                platform_guard_off:
                  'no platform hosts registered: the structural refusal that keeps the scoreboard, submission API and instance manager out of bounds is NOT armed. Pass `platform: ["host"]` in ctf_init — the competition authorises the challenges, not the platform.'
              })
        }
      }
    ),
    tool(
      'ctf_clock',
      'Answer the three timing questions a competition actually turns on, from the session windows registered at ctf_init: can I open an instance now, can I submit now, and how long until instances are destroyed. A boundary is not just "no more submissions" — with session_end_mode=delete it destroys every live instance, so a solved flag kept for later stops existing. Use this before promising to "submit after the break".',
      objectSchema({}),
      async (_args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const project = await rt.engine.store.loadProject()
        const competition = project.competition ?? null
        if (competition === null || competition.sessions.length === 0) {
          return {
            sessions_known: false,
            can_open_instance: true,
            can_submit: true,
            ms_to_destroy: null,
            message:
              'no session windows registered — if the platform has them, call ctf_init again with sessions/session_end_mode. Until then treat this as "no boundary", not as "safe".'
          }
        }
        const now = Date.now()
        const windows = competition.sessions
          .map((w) => ({ start: Date.parse(w.start), end: Date.parse(w.end) }))
          .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end))
          .sort((a, b) => a.start - b.start)
        const current = windows.find((w) => now >= w.start && now <= w.end) ?? null
        const next = windows.find((w) => w.start > now) ?? null
        const lastEnd = windows.length > 0 ? (windows[windows.length - 1]?.end ?? null) : null
        const graceMs = competition.grace_seconds * 1000
        const destroyAt = current !== null && competition.session_end_mode === 'delete' ? current.end + graceMs : null
        return {
          sessions_known: true,
          now: new Date(now).toISOString(),
          in_session: current !== null,
          session_ends_at: current === null ? null : new Date(current.end).toISOString(),
          ms_to_session_end: current === null ? null : current.end - now,
          next_session_starts_at: next === null ? null : new Date(next.start).toISOString(),
          can_open_instance: current !== null,
          can_submit: current !== null,
          session_end_mode: competition.session_end_mode,
          grace_seconds: competition.grace_seconds,
          destroys_instances: competition.session_end_mode === 'delete',
          ms_to_destroy: destroyAt === null ? null : destroyAt - now,
          last_session_ends_at: lastEnd === null ? null : new Date(lastEnd).toISOString(),
          discipline:
            current !== null && current.end - now < 10 * 60_000
              ? 'inside the last 10 minutes of the session: submit what you already have and do NOT open a new instance'
              : undefined
        }
      }
    ),
    tool(
      'ctf_challenge',
      'Register or update a CTF challenge. A challenge is the unit the competition is scored in, so it is an entity, not a fact: title (exactly as the platform prints it), category, points, solves count, the announced flag format, attachments already pulled, and the container URL. Re-registering the same title updates that row instead of creating a twin — do that after pulling attachments or opening a container.',
      objectSchema(
        {
          // Bulk registration: one call registers or updates every challenge in a platform intake.
          // Each row takes the same fields as the single-challenge form below.
          challenges: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                category: { type: 'string', enum: [...CHALLENGE_CATEGORIES] },
                points: { type: 'number' },
                solves: { type: 'number', description: 'How many teams solved it. 0 is information; omit if unknown.' },
                flag_format: { type: 'string', description: 'Verbatim hint from the statement, e.g. flag{...}' },
                status: { type: 'string', enum: [...CHALLENGE_STATUSES] },
                attachments: { type: 'array', items: { type: 'string' } },
                target: { type: 'string' },
                intent_id: { type: 'string', description: 'The intent working this challenge.' },
                owner: { type: 'string', description: 'Who on the team owns it (a teammate name, or omit).' },
                attempt_limit: { type: 'number', description: 'Attempts the statement allows, when stated.' },
                attempts_remaining: { type: 'number', description: 'Attempts the platform says are left.' },
                dropped_reason: { type: 'string', description: 'When dropping: "bad" (infrastructure) or "timeout".' }
              },
              required: ['title']
            },
            description: 'Batch form: register or update many challenges in one call. Same fields as the single form.'
          },
          title: { type: 'string' },
          category: { type: 'string', enum: [...CHALLENGE_CATEGORIES] },
          points: { type: 'number' },
          solves: { type: 'number', description: 'How many teams solved it. 0 is information; omit if unknown.' },
          flag_format: { type: 'string', description: 'Verbatim hint from the statement, e.g. flag{...}' },
          status: { type: 'string', enum: [...CHALLENGE_STATUSES] },
          attachments: { type: 'array', items: { type: 'string' } },
          target: { type: 'string' },
          intent_id: { type: 'string', description: 'The intent working this challenge.' },
          owner: { type: 'string', description: 'Who on the team owns it (a teammate name, or omit).' },
          attempt_limit: { type: 'number', description: 'Attempts the statement allows, when stated.' },
          attempts_remaining: { type: 'number', description: 'Attempts the platform says are left.' },
          dropped_reason: { type: 'string', description: 'When dropping: "bad" (infrastructure) or "timeout".' }
        },
        []
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        // A platform intake returns a list, not one title. Registering it one call at a time was
        // 18 calls in a live run, all of them transcription.
        if (Array.isArray(args.challenges)) {
          const rows = (args.challenges as unknown[]).filter(
            (row): row is Record<string, unknown> => typeof row === 'object' && row !== null
          )
          if (rows.length === 0) throw new Error('challenges[] was empty')
          if (rows.length > 200) throw new Error('refusing to register more than 200 challenges in one call')
          const created: unknown[] = []
          const skipped: { title: string; why: string }[] = []
          for (const row of rows) {
            const title = typeof row.title === 'string' ? row.title.trim() : ''
            if (title === '') {
              skipped.push({ title: '(no title)', why: 'a challenge needs its platform title — it is the identity' })
              continue
            }
            created.push(
              await rt.engine.upsertChallenge({
                ...(row as Parameters<typeof rt.engine.upsertChallenge>[0]),
                title,
                quota_source: typeof row.attempt_limit === 'number' ? 'statement' : 'unknown'
              })
            )
          }
          return {
            ok: skipped.length === 0,
            registered: created.length,
            skipped,
            challenges: created,
            next: 'ask the commander to run ctf_seat; unrecorded attempt limits are spent as if unlimited until they surface',
            // A challenge flipped to solved without ctf_flag accepted leaves the record split: the
            // board says solved, the graph has no flag fact, and the writeup reports all three gaps.
            // A live test did exactly this for all twenty challenges.
            ...((await solvedWithoutFlag(rt)) as string[]).length === 0
              ? {}
              : {
                  record_gaps: await solvedWithoutFlag(rt),
                  record_gaps_note:
                    'marked solved with no accepted flag on record: call ctf_flag with verdict "accepted" (and the flag text) so the graph holds the evidence the writeup is generated from — a board that says solved and a graph that says nothing is a claim without a chain'
                }
          }
        }
        if (typeof args.title !== 'string' || args.title.trim() === '') {
          throw new Error('ctf_challenge needs a title (the platform title is the identity), or a challenges[] batch')
        }
        const challenge = await rt.engine.upsertChallenge({
          ...(args as unknown as Parameters<typeof rt.engine.upsertChallenge>[0]),
          quota_source:
            typeof args.attempts_remaining === 'number'
              ? 'response'
              : typeof args.attempt_limit === 'number'
                ? 'statement'
                : 'unknown'
        })
        return {
          ok: true,
          challenge,
          ...(typeof args.attempt_limit !== 'number' && typeof args.attempts_remaining !== 'number'
            ? {
                quota_unknown_note:
                  'submission budget not recorded: until it is, every attempt is treated as the last one. Look for `attempts`/`max_attempts` in the statement or challenge JSON, or read it from a submission response.'
              }
            : {})
        }
      }
    ),
    tool(
      'ctf_flag',
      'Submit a flag. Five checks run before anything is recorded: shape (length, charset, announced prefix, placeholder smells), verbatim presence in our OWN evidence, prior attempts, and the submit gate. Attempt tiers 40/120/400 force a pause — reaching a tier means you are enumerating variants of your reading of the statement, so go get the definition instead of trying number 41. Pass verdict="accepted" only when the platform actually said so; an accepted flag becomes an immutable fact quoting itself, and the challenge is marked solved.',
      objectSchema(
        {
          challenge_id: { type: 'string' },
          flag: { type: 'string' },
          verdict: {
            type: 'string',
            enum: ['accepted', 'rejected', 'unknown'],
            description: 'What the platform said. Omit when you have not submitted yet (dry run).'
          },
          evidence: { type: 'string', description: 'Fact/evidence id or path that contains the flag verbatim.' },
          dry_run: {
            type: 'boolean',
            description:
              'Rehearse the gate without spending an attempt: the submission is recorded as not sent, so it does not count against the stated budget.'
          },
          attempt_limit: {
            type: 'number',
            description: 'Attempts the statement allows for this challenge, when you are reading it fresh.'
          },
          quota_unlimited: {
            type: 'boolean',
            description: 'The statement states no limit on submissions for this challenge.'
          },
          platform_response: {
            type: 'string',
            description:
              'What the platform returned for this submission (status line, code, body). Pass it verbatim: the throttle reads it for 429/5xx/limit wording and stops the whole run when the platform pushes back.'
          },
          reproduced: {
            type: 'boolean',
            description:
              'True only when the flag was obtained twice by independent means (two routes, or a verify pass that regenerates it). Required when this is the last attempt or when the budget is unknown.'
          },
          platform_reads: {
            type: 'string',
            enum: ['solved', 'unsolved', 'unknown'],
            description:
              'What the platform READ MODEL shows after the submission. A run saw correct:true while the challenge list still said 0 — the read lags the write. Say "unsolved" rather than re-submitting.'
          },
          attempts_remaining: {
            type: 'number',
            description:
              'Attempts the platform says are left for this challenge, read from the previous submission response. 0 means the quota is gone: the flag cannot be submitted again, so do not spend the last one on a guess.'
          },
          submitted_by: {
            type: 'string',
            description: 'Who submitted it on the platform: "me" (default) or a teammate name. The ledger keeps it so "who burned the attempts" is answerable.'
          }
        },
        ['challenge_id', 'flag']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const challenge = await rt.engine.getChallenge(String(args.challenge_id))
        if (challenge === undefined) throw new Error(`unknown challenge ${String(args.challenge_id)}`)
        const flag = String(args.flag).trim()
        const shape = checkFlagShape(flag, challenge.flag_format)

        const history = await rt.engine.listSubmissions(challenge.id)
        const attempts = history.length
        // Only attempts that actually reached the platform spend the statement's budget. A dry run
        // is our own gate; counting it meant a three-attempt challenge could be spent on two
        // rehearsals and one guess, which is what happened in a live run.
        const sentBefore = history.filter((row) => row.sent !== false).length
        const dryRun = args.dry_run === true

        const declaredLimit =
          typeof args.attempt_limit === 'number' && args.attempt_limit > 0 ? args.attempt_limit : null
        const limit = declaredLimit ?? challenge.attempt_limit ?? null
        const unlimited = args.quota_unlimited === true
        // The platform's own refusal/response is the most reliable source: `attempts_remaining`
        // tells us what is left, and what is left plus what we already sent is the whole budget.
        const learned = typeof args.attempts_remaining === 'number' ? args.attempts_remaining : null
        // `attempts_remaining` is what is left AFTER the submission that produced it, so the whole
        // budget is that number plus what we had already sent plus this one.
        const inferred = limit === null && learned !== null ? learned + sentBefore + (args.dry_run === true ? 0 : 1) : null
        const effectiveLimit = unlimited ? null : (limit ?? inferred)
        const remaining = effectiveLimit === null ? null : Math.max(0, effectiveLimit - sentBefore)
        // Default is "no stated limit, submit freely". The moment a finite budget becomes visible —
        // from the statement, the challenge JSON, or a submission response — we stop and ask the
        // operator how to spend what is left. That decision is theirs, not ours.
        const newlyLimited = challenge.quota_source === 'unknown' && effectiveLimit !== null
        const reproduced = args.reproduced === true

        // Does our own evidence actually contain this string? A flag that only exists in the
        // conversation is a flag somebody typed, not one a tool produced.
        const facts = await rt.engine.store.listFacts()
        const evidences = await rt.engine.store.listEntities(ENTITY_DIRS.evidence, EvidenceSchema)
        const haystack = [
          ...facts.flatMap((f) => [f.summary, f.doc ?? '', f.title]),
          ...evidences.flatMap((e: { title: string; summary: string }) => [e.title, e.summary])
        ].join('\n')
        const inEvidence = haystack.includes(flag)

        if (remaining !== null && remaining <= 0) {
          return {
            ok: false,
            quota_exhausted: true,
            attempts,
            sent: sentBefore,
            attempt_limit: effectiveLimit,
            escalate: {
              ask:
                `${challenge.id} has no attempts left (budget ${effectiveLimit ?? 'now known to be finite'}, ` +
                `${sentBefore} sent). Stop here: record what we have as a fact and ask the operator whether ` +
                'a fresh instance, a different challenge, or a teammate with remaining attempts changes it.',
              why: 'a spent budget is the operator\'s decision to work around, not something to route around silently'
            },
            message: `the budget of ${effectiveLimit} attempt(s) is spent: this challenge cannot be submitted again.`
          }
        }
        if (!dryRun && remaining === 1 && !reproduced) {
          return {
            ok: false,
            needs_reproduction: true,
            attempts,
            sent: sentBefore,
            attempt_limit: limit,
            attempts_remaining: remaining,
            message:
              `this is the last of ${limit} attempt(s): a last attempt is for a flag that was reproduced, not for our best ` +
              'reading of the statement. Reproduce it independently first — a second route yielding the same string, or a verify ' +
              'pass that regenerates it — then submit with reproduced:true. If the answer is an interpretation (a counter value, ' +
              'a timestamp, a derived number), say which alternative readings you ruled out and why.'
          }
        }
        // Rate/throttle gate: submission is automatic, so the brake has to be mechanical. A run
        // once fired ~1800 submissions at a challenge whose answer was already right.
        //
        // It applies to SENDS, not to records. When the caller brings back the platform's own
        // response, the send already happened somewhere else (usually the worker's curl), and
        // refusing to RECORD it made the commander look throttled for doing the right thing.
        const alreadySent = typeof args.platform_response === 'string' && args.platform_response !== ''
        if (!dryRun && !alreadySent) {
          const state = readGate(rt.engagementDir)
          const decision = checkGate(state, challenge.id, Date.now(), options.submitLimits ?? {})
          if (!decision.ok) {
            return {
              ok: false,
              throttled: true,
              tripped: decision.tripped,
              retry_after_ms: decision.retry_after_ms,
              attempts,
              sent: sentBefore,
              message: decision.reason,
              escalate:
                decision.tripped
                  ? {
                      ask:
                        `submissions on ${challenge.id} are stopped by the throttle (${decision.retry_after_ms ?? 0}ms left). ` +
                        'Ask the operator whether to wait it out, drop the challenge, or spend attempts on another one.',
                      why: 'a platform pushback is counted against the team, not the challenge — the operator decides'
                    }
                  : undefined
            }
          }
          // Trip on the platform's own words when the caller brought them back; the send itself is
          // counted by the executor, which is the layer that actually posts.
          if (typeof args.platform_response === 'string' && args.platform_response !== '') {
            await writeGate(rt.engagementDir, tripGate(state, Date.now(), String(args.platform_response)))
          }
        }
        const gate = submissionStop(attempts + 1)
        const verdict = args.verdict === 'accepted' || args.verdict === 'rejected' ? args.verdict : 'unknown'
        const warnings: string[] = []
        if (!shape.ok) warnings.push(...shape.reasons)
        if (!inEvidence) warnings.push('the flag does not appear verbatim in any recorded fact or evidence')
        if (limit === null && !unlimited) {
          warnings.push(
            'attempt budget unknown: the statement usually states it — record it with ctf_challenge so the next submission knows what is left'
          )
        }

        if (gate.stop) {
          // Do not record: this is the pause itself, not an attempt.
          return {
            ok: false,
            stopped: true,
            attempts: attempts + 1,
            gate: `forced-pause-${gate.tier}`,
            message: gate.message,
            warnings
          }
        }

        const nextRemaining = remaining !== null && !dryRun ? Math.max(0, remaining - 1) : remaining
        await rt.engine.upsertChallenge({
          title: challenge.title,
          ...(effectiveLimit !== null ? { attempt_limit: effectiveLimit } : {}),
          ...(nextRemaining !== null ? { attempts_remaining: nextRemaining } : {}),
          ...(declaredLimit !== null
            ? { quota_source: 'statement' as const }
            : learned !== null
              ? { quota_source: 'response' as const }
              : {})
        })
        const recorded = await rt.engine.recordSubmission({
          challenge_id: challenge.id,
          flag,
          verdict,
          attempts_remaining: nextRemaining,
          sent: !dryRun,
          gate: `tier-0${dryRun ? ', dry-run' : ''}`
        })

        if (verdict === 'accepted') {
          const fact = await rt.engine.store.addFact({
            title: `flag accepted: ${challenge.title}`,
            summary: `platform accepted ${flag} (attempt ${recorded.attempts})`,
            doc: `${flag}\n${JSON.stringify({ challenge: challenge.id, attempt: recorded.attempts, sent: !dryRun })}`,
            creator: 'ctf_flag',
            // The accepted fact is the only record tying a flag to a challenge. Without it the
            // writeup generator found nothing for the challenge it had just solved.
            challenge_id: challenge.id,
            assets: []
          })
          await rt.engine.upsertChallenge({ title: challenge.title, status: 'solved', flag })
          const lag = args.platform_reads === 'unsolved'
          return {
            ok: true,
            accepted: true,
            attempt: recorded.attempts,
            fact_id: fact.id,
            sent: !dryRun,
            warnings,
            ...(lag
              ? {
                  read_model_lag: true,
                  lag_note:
                    'accepted but the platform still reads unsolved: that is a read-model lag. Wait ~30s and re-read; do not submit again.'
                }
              : {}),
            message: dryRun ? 'dry run: recorded as not sent, marked solved' : 'recorded as a fact; challenge marked solved'
          }
        }

        return {
          ok: shape.ok && inEvidence,
          accepted: false,
          attempt: recorded.attempts,
          attempts_remaining: nextRemaining,
          attempt_limit: effectiveLimit,
          budget_unknown: effectiveLimit === null && !unlimited,
          limit_discovered: newlyLimited || undefined,
          sent: !dryRun,
          dry_run: dryRun,
          ...(newlyLimited || (remaining !== null && remaining <= 1)
            ? {
                escalate: {
                  ask:
                    `${challenge.id} turns out to have a finite budget: ${effectiveLimit ?? 'unknown'} attempts, ` +
                    `${nextRemaining ?? '?'} left after this one. Ask the operator how to spend the rest — ` +
                    'whether to keep this challenge in the wave, queue it, or drop it.',
                  why: 'once we learn a budget is limited, spending it is the operator\'s call, not ours'
                }
              }
            : {}),
          verdict,
          warnings: remaining !== null && remaining <= 2
            ? [...warnings, `only ${remaining} of ${limit} attempts were left before this one`]
            : warnings,
          message: dryRun
            ? 'dry run: the gate is satisfied and no attempt was spent; submit on the platform and record the verdict'
            : inEvidence && shape.ok
              ? 'shape and evidence look right; submit it on the platform and record the verdict'
              : 'fix the warnings before submitting — a rejected attempt costs a try'
        }
      }
    ),
    tool(
      'ctf_browser',
      'Take, renew or release the shared browser. Playwright is ONE MCP instance for the whole session, so two workers driving it click each other\'s buttons: acquire before you open or read a page, renew while you work, release when done. An abandoned lease expires after ten minutes, so a dead worker cannot lock the team out. If acquire fails, report `waiting` — the commander serialises the work instead of fighting for the mouse.',
      objectSchema({
        action: { type: 'string', enum: ['acquire', 'renew', 'release', 'status'] },
        purpose: { type: 'string', description: 'What you need the browser for — the commander reads this to decide who goes next.' },
        owner: { type: 'string', description: "Defaults to this session's id." }
      }, ['action']),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const owner = String(args.owner ?? exec?.agent?.session?.id ?? 'worker')
        const purpose = String(args.purpose ?? 'browser work')
        const now = Date.now()
        const file = readLease(rt.engagementDir)
        const action = String(args.action ?? 'status')

        if (action === 'acquire') {
          const { result, file: next } = acquireLease(file, owner, purpose, now)
          if (next !== file) await writeLease(rt.engagementDir, next)
          return result.ok
            ? { ok: true, action, lease: result.lease, note: 'you hold the browser; renew every few minutes and release when done' }
            : { ok: false, action, held_by: result.holder, refused: true, message: result.reason }
        }
        if (action === 'renew') {
          const next = renewLease(file, owner, now)
          if (next === file) throw new Error(`you do not hold the browser lease (owner: ${file.lease?.owner ?? 'none'})`)
          await writeLease(rt.engagementDir, next)
          return { ok: true, action, lease: next.lease }
        }
        if (action === 'release') {
          const { ok, file: next } = releaseLease(file, owner, now)
          if (!ok) throw new Error(`the lease belongs to ${file.lease?.owner ?? 'nobody'}; only the holder releases it`)
          await writeLease(rt.engagementDir, next)
          return { ok: true, action, released: true }
        }
        const current = leaseOf(file, now)
        return {
          action,
          holder: current,
          free: current === null,
          note: current === null ? 'the browser is free' : `held by ${current.owner} for "${current.purpose}"`
        }
      }
    ),
    tool(
      'ctf_writeup',
      'Write the per-challenge writeup from the graph: metadata, timeline, the route as facts with their raw output, the dead ends and the corrections, the submission ledger, and the flag. Deterministic — it costs no model tokens and cannot forget what the session saw. Call it when a challenge is solved (before the context that solved it is gone), or with all:true after the competition to fill in the rest. Missing material comes back as `gaps`, which is the honest list of what the writeup cannot say.',
      objectSchema({
        challenge_id: { type: 'string', description: 'Write this one. Omit with all:true to write every solved challenge.' },
        all: { type: 'boolean', description: 'Write every challenge that is solved or has facts.' }
      }),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const challenges = await rt.engine.listChallenges()
        const targets =
          args.all === true
            ? challenges.filter((c) => c.status === 'solved' || c.status !== 'open')
            : [await rt.engine.getChallenge(String(args.challenge_id ?? ''))].filter(
                (c): c is NonNullable<typeof c> => c !== undefined
              )
        if (targets.length === 0) throw new Error('no challenge to write up: pass challenge_id, or all:true')

        const facts = await rt.engine.store.listFacts()
        const intents = await rt.engine.store.listIntents()
        const assignments = await rt.engine.listAssignments()
        const reports = await rt.engine.listReports()
        const written: { challenge: string; path: string; gaps: string[] }[] = []

        for (const challenge of targets) {
          const linkedIntents = intents.filter(
            (i) => i.id === challenge.intent_id || facts.some((f) => f.challenge_id === challenge.id && f.source_intent === i.id)
          )
          const linkedAssignments = assignments.filter((a) => linkedIntents.some((i) => i.id === a.intent_id))
          const linkedReports = reports.filter((r) => linkedAssignments.some((a) => a.id === r.assignment_id))
          const rendered = renderWriteup({
            challenge,
            facts,
            submissions: await rt.engine.listSubmissions(challenge.id),
            assignments: linkedAssignments,
            reports: linkedReports,
            intents: linkedIntents
          })
          const path = await writeWriteup(rt.engagementDir, challenge.id, rendered.markdown)
          written.push({ challenge: challenge.id, path, gaps: rendered.gaps })
        }

        return {
          ok: true,
          written,
          note: 'writeups live in <engagement>/wp/; they are generated from the graph, so a gap is a missing fact rather than missing prose',
          ...(written.some((w) => w.gaps.length > 0)
            ? { close_the_gaps: 'a gap means the graph never captured it: record the command and its output as a fact doc next time, and re-run this' }
            : {})
        }
      }
    ),
    tool(
      'ctf_kb',
      'Search the CTF knowledge corpora and return hit LINES, not files. `own` = our method library and dead-end library (triggers, judgement criteria); `kb` = the third-party writeup collection (installed locally, read-only); `all` = both. Always search before improvising: the same idea usually has a writeup, and a dead end usually has a reason. Never read a whole writeup — take the hit window and one section around it.',
      objectSchema(
        {
          query: { type: 'string' },
          scope: { type: 'string', enum: ['all', 'own', 'kb', 'principles'], description: 'own = doctrine corpus; kb = local writeup collection; principles = Des-CTF-Knowledge mechanism nodes (search/index, or read/related a node); all = everything.' },
          limit: { type: 'number', description: 'Max results (default 8 for principles, 40 for corpus hits).' },
          family: { type: 'string', description: 'Filter principle search to a family, e.g. crypto.lattice, binary.heap, web.' },
          read: { type: 'string', description: 'Principle node id (principle-NNNN): return the five-section node with its related nodes.' },
          related: { type: 'string', description: 'Principle node id: return its typed relations (prerequisite / causal / variant / specializes).' },
          relation: { type: 'string', description: 'With related: filter by relation type (prerequisite | causal | variant | specializes).' }
        },
        ['query']
      ),
      async (args: Record<string, unknown>) => {
        const roots = await corpora()
        const scope = args.scope === 'own' || args.scope === 'kb' || args.scope === 'principles' ? args.scope : 'all'
        // Des-CTF-Knowledge: principle-first retrieval (field-aware lexical index + typed graph).
        // scope:"principles" searches only this; the default also includes it alongside the corpus.
        const kn = principles()
        const family = typeof args.family === 'string' ? args.family : undefined
        const limit = Math.min(typeof args.limit === 'number' ? args.limit : 8, 20)
        if (scope === 'principles') {
          if (kn === null) {
            throw new Error('Des-CTF-Knowledge is not installed (expected at <plugin>/ctf/knowledge or $ALKAID_CTF_KNOWLEDGE)')
          }
          if (typeof args.read === 'string' && args.read !== '') {
            const node = kn.read(args.read)
            if (node === null) throw new Error(`no principle node ${args.read}`)
            return {
              node,
              related: kn.related(args.read, { relationType: typeof args.relation === 'string' ? args.relation : undefined, limit: 8 })
            }
          }
          if (typeof args.related === 'string' && args.related !== '') {
            return {
              node_id: args.related,
              related: kn.related(args.related, { relationType: typeof args.relation === 'string' ? args.relation : undefined, limit })
            }
          }
          const hits = kn.search(String(args.query ?? ''), { family, limit })
          // Des-CTF-Knowledge is worded in Chinese mechanism language with family qualifiers
          // (binary.heap, web.sqli, crypto.lattice …): an English token like "tcache" has no index
          // entry, so a miss is a statement about the query. Say so and show the families that
          // exist, so the next query is the right shape.
          const familyHints = family === undefined
            ? kn.families().map((f) => f.family).filter((f) => /heap|stack|sqli|ssrf|oracle|lattice|random/i.test(f))
            : []
          return {
            scope,
            principles: hits,
            health: kn.health(),
            hint: hits.length > 0
              ? 'read one node with ctf_kb({ query:"", scope:"principles", read:"<node_id>" }), then follow related'
              : 'search the mechanism, condition or observed signal, not a challenge name',
            ...(hits.length === 0 ? { no_hits_hint: 'no hit in Des-CTF-Knowledge — the corpus is Chinese-mechanism-worded with family qualifiers (e.g. binary.heap, web.sqli, crypto.lattice, crypto.oracle). Try a Chinese condition phrase or a family; scope:"all" also searches the own doctrine and local writeup corpus' } : {}),
            families_hint: familyHints.length > 0 ? familyHints : undefined
          }
        }
        if (kn !== null && (typeof args.read === 'string' && args.read !== '' || typeof args.related === 'string' && args.related !== '')) {
          const nodeId = typeof args.read === 'string' ? args.read : String(args.related)
          const node = kn.read(nodeId)
          if (node === null) throw new Error(`no principle node ${nodeId}`)
          return { node, related: kn.related(nodeId, { relationType: typeof args.relation === 'string' ? args.relation : undefined, limit: 8 }) }
        }
        const dirs =
          scope === 'own' ? [roots.doctrine] : scope === 'kb' ? [roots.kb] : [roots.doctrine, roots.kb]
        const result = searchKb(dirs, String(args.query), { limit: typeof args.limit === 'number' ? args.limit : 40 })
        // Des-CTF-Knowledge runs alongside the corpus: mechanism nodes give conditions and signals,
        // the corpus gives concrete cases. Both are returned so one call answers "is there a principle"
        // and "is there a worked example".
        const knHits = kn === null ? [] : kn.search(String(args.query ?? ''), { family, limit: Math.min(limit, 12) })
        // A corpus search that returns nothing usually means the query was wrong, not that the
        // technique is unknown: a live run searched the competition's name and concluded "no
        // reference exists".
        const queryLooksLikeEvent = /(杯|赛|ctf|20\d\d|round|qual|final)/i.test(String(args.query))
        return {
          scope,
          hits: result.hits,
          scanned_files: result.scanned,
          truncated: result.truncated,
          available: { own: true, kb: roots.kb !== null, principles: kn !== null, families: kn === null ? 0 : kn.families().length },
          principles: knHits,
          ...(result.hits.length === 0
            ? {
                no_hits_hint:
                  'no hits — search for the TECHNIQUE (tcache, SSTI, IDAT, PKCS#1, canary, padding oracle), not the competition or challenge name; ' +
                  'the corpus is indexed by method, and a miss is a statement about the query.'
              }
            : {}),
          ...(knHits.length > 0
            ? { principle_hint: 'principle hits carry the mechanism, conditions and signals; read one with ctf_kb({ query:"", scope:"principles", read:"<node_id>" })' }
            : {}),
          ...(queryLooksLikeEvent && result.hits.length === 0
            ? { query_hint: 'that query looks like an event name; try the mechanism instead of the event' }
            : {}),
          note:
            roots.kb === null
              ? 'the third-party writeup collection is not installed on this machine (expected at $DSH_HOME/alkaid-ctf-kb)'
              : undefined
        }
      }
    ),
    tool(
      'ctf_seat',
      'Rank what to attack next — pure local arithmetic over the challenges you have registered, no platform access. Score = points × first-blood weight ÷ estimated effort; `fast` is the footrace line (open now, cheap), `blood` is the unsolved-and-not-cheap line worth a time box. Solved, dropped and teammate-owned challenges are listed in `skipped` with the reason. Re-run it every twenty minutes: the weight moves as solve counts come in.',
      objectSchema({}),
      async (_args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const challenges = await rt.engine.listChallenges()
        return seatPlan(challenges, { me: options.operator ?? 'me' })
      }
    ),
    tool(
      'ctf_slot',
      'Container slot lease. Competition platforms allow only a few live instances at a time, so opening one is an exclusive resource: acquire before opening, release only your own, and never release one somebody else is working in. Every lease records its owner, engagement and session, so a shared ledger across sessions cannot hand the same container to two people. Challenges claimed by a teammate in the roster are refused outright. Use `observe` for one instance you did NOT open, or `refresh` with the complete live list from the platform page to replace that snapshot atomically — external occupancy counts against the cap while it is fresh (15 minutes by default), because the platform counts it whether or not we can see it. A teammate\'s instances change at any moment: before a wave, and whenever `acquire` says full, re-read the platform list and refresh the snapshot instead of trusting an old one.',
      objectSchema(
        {
          action: { type: 'string', enum: ['status', 'acquire', 'release', 'set-cap', 'observe', 'refresh', 'forget'] },
          challenge_id: { type: 'string' },
          cap: { type: 'number' },
          observed: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                challenge_id: { type: 'string' },
                owner: { type: 'string', description: 'Who holds it — "teammate:<name>" or "unknown".' },
                source: { type: 'string', description: 'Where you read it (platform page, API, screenshot).' }
              },
              required: ['challenge_id']
            },
            description:
              'For refresh: the complete list of instances you did NOT open that are live right now, as read off the platform. This replaces the previous snapshot in one write (an empty array clears it).'
          },
          owner: {
            type: 'string',
            description: 'For observe: who holds it — "teammate:<name>" or "unknown" (an instance opened before this session).'
          },
          source: { type: 'string', description: 'For observe: where you read it (platform page, API, screenshot).' }
        },
        ['action']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const state = readSlots(rt.root, options)
        const me = options.operator ?? 'me'
        const sessionId = String(exec?.agent?.session?.id ?? '')
        const action = String(args.action)
        const rid = (lease: SlotLease): string =>
          `${lease.challenge_id}${lease.owner === me ? '' : `（${lease.owner}）`}${lease.session === sessionId ? '' : ' ← 另一个会话'}`

        if (action === 'refresh') {
          const rows = Array.isArray(args.observed) ? (args.observed as unknown[]) : null
          if (rows === null) throw new Error('refresh needs observed: the complete live list as [{challenge_id, owner?, source?}] (an empty array clears the snapshot)')
          const observed: SlotState['observed'] = {}
          for (const row of rows) {
            const item = (row ?? {}) as { challenge_id?: unknown; owner?: unknown; source?: unknown }
            const id = String(item.challenge_id ?? '').trim()
            if (id === '') throw new Error('every observed row needs a challenge_id (which challenge that instance serves)')
            const owner = String(item.owner ?? 'unknown')
            if (owner === me) {
              throw new Error('that instance is ours: use action:"acquire" for our own leases, not refresh')
            }
            observed[id] = {
              challenge_id: id,
              owner,
              source: String(item.source ?? 'refresh'),
              at: new Date().toISOString()
            }
          }
          await writeSlots(rt.root, options, { ...state, observed })
          return {
            ok: true,
            observed,
            counted: Object.keys(state.leases).length + Object.keys(observed).length,
            cap: state.cap,
            note: 'snapshot replaced: this is what is live right now, not a lease of ours'
          }
        }
        if (action === 'observe') {
          const id = String(args.challenge_id ?? '')
          if (id === '') throw new Error('observe needs a challenge_id (which challenge is that instance serving)')
          const owner = String(args.owner ?? 'unknown')
          const source = String(args.source ?? 'unstated')
          if (owner === me) {
            // Observing our own instance is a lease, not an observation — say so instead of
            // silently double-counting it.
            throw new Error('that instance is ours: use action:"acquire" for our own leases')
          }
          const observed: SlotState['observed'] = {
            ...state.observed,
            [id]: { challenge_id: id, owner, source, at: new Date().toISOString() }
          }
          await writeSlots(rt.root, options, { ...state, observed })
          return {
            ok: true,
            observed,
            counted: Object.keys(state.leases).length + Object.keys(observed).length,
            cap: state.cap,
            note: 'external occupancy counts against the cap: the platform counts it whether or not we can see it'
          }
        }
        if (action === 'forget') {
          const id = String(args.challenge_id ?? '')
          const observed: SlotState['observed'] = { ...state.observed }
          delete observed[id]
          await writeSlots(rt.root, options, { ...state, observed })
          return { ok: true, observed }
        }
        if (action === 'set-cap') {
          const cap = Number(args.cap)
          if (!Number.isFinite(cap) || cap < 1) throw new Error('cap must be a positive number')
          await writeSlots(rt.root, options, { ...state, cap })
          return { ok: true, cap }
        }
        if (action === 'acquire') {
          const id = String(args.challenge_id ?? '')
          if (id === '') throw new Error('acquire needs a challenge_id')
          const held = Object.entries(state.leases)
          // A teammate's challenge is theirs: taking the slot fights them for a resource the
          // platform will not give us twice.
          const owner = readTeam(rt.root, options).challenges[id]
          if (owner !== undefined && owner !== me) {
            return {
              ok: false,
              teammate: owner,
              message: `${id} is on the roster under ${owner}; do not open it. Pick a different challenge or ask them to release it.`
            }
          }
          const mine = held.find(([, lease]) => lease.challenge_id === id)
          if (mine !== undefined) return { ok: true, already: true, slot: mine[0], cap: state.cap, leases: state.leases }
          // External occupancy counts while the snapshot is fresh. A stale observation is a
          // statement about an old platform page, not about now — it must not block us forever.
          const { fresh, stale } = partitionObserved(state, options)
          const used = held.length + fresh.length
          if (used >= state.cap) {
            return {
              ok: false,
              full: true,
              cap: state.cap,
              ours: held.length,
              observed_external: fresh.length,
              observed_stale: stale.length,
              held: held.map(([slot, lease]) => ({ slot, holder: rid(lease), ...lease })),
              observed: state.observed,
              message:
                'all slots are accounted for (ours + observed external). Release ours, or `observe` again if a teammate freed theirs.'
            }
          }
          const slot = `s${held.length + 1}`
          const leases: SlotState['leases'] = {
            ...state.leases,
            [slot]: {
              challenge_id: id,
              owner: me,
              engagement: rt.engagementDir,
              session: sessionId,
              acquired_at: new Date().toISOString()
            }
          }
          await writeSlots(rt.root, options, { ...state, leases })
          return { ok: true, slot, cap: state.cap, leases }
        }
        if (action === 'release') {
          const id = String(args.challenge_id ?? '')
          const target = Object.entries(state.leases).find(([, lease]) => lease.challenge_id === id)
          if (target === undefined) return { ok: true, nothing_to_release: id, leases: state.leases }
          const [, lease] = target
          if (lease.owner !== me) {
            // The one mistake worth a hard stop: closing a container somebody is inside.
            return {
              ok: false,
              refused: true,
              holder: rid(lease),
              message: `slot ${target[0]} belongs to ${lease.owner}; releasing it would close a container someone may be working in. Ask them to release it.`
            }
          }
          const leases: SlotState['leases'] = {}
          for (const [slot, row] of Object.entries(state.leases)) {
            if (row.challenge_id !== id) leases[slot] = row
          }
          await writeSlots(rt.root, options, { ...state, leases })
          return { ok: true, released: id, cap: state.cap, leases }
        }
        {
          const { fresh, stale } = partitionObserved(state, options)
          return {
            cap: state.cap,
            ledger: slotPath(rt.root, options),
            ours: Object.keys(state.leases).length,
            observed_external: fresh.length,
            observed_stale: stale.length,
            left: Math.max(0, state.cap - Object.keys(state.leases).length - fresh.length),
            held: Object.entries(state.leases).map(([slot, lease]) => ({ slot, holder: rid(lease), ...lease })),
            observed: state.observed,
            ...(stale.length > 0
              ? {
                  stale_observed: stale.map(([id, row]) => `${id}${row.owner === me ? '' : `（${row.owner}）`} @ ${row.at}`),
                  stale_note:
                    'these observations are older than the TTL and no longer count against the cap: re-read the platform instance list and ctf_slot refresh before acting on them'
                }
              : {})
          }
        }
      }
    ),
    tool(
      'ctf_team',
      'Roster of what the team is working on, so nobody opens a container or submits a flag somebody else already owns. `claim <challenge> <who>` marks it (it also stamps the challenge owner and makes ctf_slot refuse it); `release <challenge>` gives it back; `list` shows the roster. Solo play needs none of this — an absent roster filters nothing.',
      objectSchema(
        {
          action: { type: 'string', enum: ['list', 'claim', 'release'] },
          challenge_id: { type: 'string' },
          who: { type: 'string' }
        },
        ['action']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const roster = readTeam(rt.root, options)
        const action = String(args.action)
        if (action === 'claim') {
          const id = String(args.challenge_id ?? '')
          const who = String(args.who ?? '').trim()
          if (id === '' || who === '') throw new Error('claim needs a challenge_id and who')
          const challenges = { ...roster.challenges, [id]: who }
          await writeTeam(rt.root, options, { challenges, updated_at: new Date().toISOString() })
          const challenge = await rt.engine.getChallenge(id)
          // Stamp the owner on the challenge too, so the board shows it without reading the file.
          if (challenge !== undefined) await rt.engine.upsertChallenge({ title: challenge.title, owner: who })
          return { ok: true, roster: challenges, file: teamPath(rt.root, options) }
        }
        if (action === 'release') {
          const id = String(args.challenge_id ?? '')
          const challenges = { ...roster.challenges }
          delete challenges[id]
          await writeTeam(rt.root, options, { challenges, updated_at: new Date().toISOString() })
          const challenge = await rt.engine.getChallenge(id)
          if (challenge !== undefined) await rt.engine.upsertChallenge({ title: challenge.title, owner: null })
          return { ok: true, roster: challenges }
        }
        return { roster: roster.challenges, file: teamPath(rt.root, options), me: options.operator ?? 'me' }
      }
    ),
    tool(
      'ctf_tool',
      `Run one of the bundled CTF tools. Available: ${Object.entries(CTF_TOOLS)
        .map(([name, meta]) => `${name} (${meta.purpose})`)
        .join('; ')}. Output is UTF-8, truncated at the tail, and carries the exit code — a non-zero exit with empty stderr is itself a finding, not a failure to hide.`,
      objectSchema(
        {
          tool: { type: 'string', enum: Object.keys(CTF_TOOLS) },
          args: { type: 'array', items: { type: 'string' } },
          timeout_ms: { type: 'number' }
        },
        ['tool']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const command = ctfToolCommand(String(args.tool), Array.isArray(args.args) ? args.args.map(String) : [], {
          cwd: rt.engagementDir
        })
        const out = await rt.runLocal({
          command,
          timeout_ms: typeof args.timeout_ms === 'number' ? args.timeout_ms : 120_000
        })
        return {
          tool: args.tool,
          exit_code: out.exit_code,
          status: out.status,
          output: out.chunk.length > 12_000 ? `…(head trimmed)\n${out.chunk.slice(-12_000)}` : out.chunk,
          truncated: out.truncated,
          // Absence reported from a truncated stream is not absence.
          ...(out.truncated
            ? { truncated_note: 'output was truncated: a "not found" here covers the visible window only. Re-run with a narrower command or write to a file and grep that.' }
            : {})
        }
      }
    ),
    tool(
      'ctf_dict',
      'Dictionaries that ship with the plugin (paths, passwords, subdomains…). Call with no name to list them; call with a name to get the absolute path for a scan. Never build a wordlist by hand when one exists here.',
      objectSchema({ name: { type: 'string' } }),
      async (args: Record<string, unknown>) => {
        const roots = await corpora()
        const dicts = listDicts(roots.dicts)
        if (typeof args.name === 'string' && args.name !== '') {
          const wanted = String(args.name)
          const hit = dicts.find((d) => d.name === wanted || d.path.endsWith(wanted))
          if (hit === undefined) throw new Error(`no dictionary named "${wanted}" (have: ${dicts.map((d) => d.name).join(', ')})`)
          return { path: hit.path, bytes: hit.bytes }
        }
        return {
          root: roots.dicts,
          dicts: dicts.map((d) => ({ name: d.name, path: d.path, bytes: d.bytes }))
        }
      }
    )
  ]
}

/** The worker's slice: read-only corpora and the whitelisted tool bridge. */
export function ctfWorkerTools(ctx: AgentContext, factory: RuntimeFactory, options: CtfToolOptions = {}) {
  return ctfCommanderTools(ctx, factory, options).filter((t) =>
    ['ctf_kb', 'ctf_dict', 'ctf_tool', 'ctf_browser'].includes(t.name)
  )
}
