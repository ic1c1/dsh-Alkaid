import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CHALLENGE_CATEGORIES,
  CHALLENGE_STATUSES,
  checkFlagShape,
  submissionStop
} from '../domain/challenge.js'
import { atomicWriteJson } from '../graph/lock.js'
import { ENTITY_DIRS, EvidenceSchema } from '../graph/types.js'
import { CTF_TOOLS, ctfCorpora, ctfToolCommand, listDicts, searchKb } from './ctf.js'
import { objectSchema, tool, type AgentContext, type RuntimeFactory } from './tools.js'

/**
 * CTF tool surface.
 *
 * Split by role for the same reason the penetration surface is: the commander decides and
 * the worker acts. The commander gets challenge bookkeeping, the flag gate and the corpus
 * search; the worker gets the corpus, the dictionaries and the tool bridge. Neither gets a
 * shell — the bridge is a whitelist, not an interpreter.
 */

async function corpora() {
  return ctfCorpora()
}

/** Container leases live beside the graph, not in it: they expire and are not knowledge. */
interface SlotState {
  cap: number
  leases: Record<string, { challenge_id: string; acquired_at: string }>
}

function slotPath(root: string): string {
  return join(root, 'ctf-slots.json')
}

function readSlots(root: string): SlotState {
  const path = slotPath(root)
  if (!existsSync(path)) return { cap: 3, leases: {} }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SlotState>
    return { cap: typeof raw.cap === 'number' && raw.cap > 0 ? raw.cap : 3, leases: raw.leases ?? {} }
  } catch {
    return { cap: 3, leases: {} }
  }
}

async function writeSlots(root: string, state: SlotState): Promise<void> {
  await atomicWriteJson(slotPath(root), state)
}

export function ctfCommanderTools(ctx: AgentContext, factory: RuntimeFactory) {
  return [
    tool(
      'ctf_init',
      'Start (or attach to) a competition engagement: creates the graph, claims it for this session and provisions ONE mandate that covers a competition rather than a client — every target, every action class, because a CTF asks you to break your own instance, not to stay inside a client scope. `directory` keeps several competitions apart (one per event). Call this before registering challenges.',
      objectSchema(
        {
          competition: { type: 'string', description: 'Event label, e.g. "羊城杯2026 高职高专组".' },
          goal: { type: 'string', description: 'Defaults to "solve the challenges".' },
          directory: { type: 'string', description: 'Engagement directory relative to the working directory.' },
          deadline: { type: 'string', description: 'Optional ISO instant the competition ends.' }
        },
        ['competition']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const competition = String(args.competition ?? '').trim()
        if (competition === '') throw new Error('competition label is required')
        const goal = typeof args.goal === 'string' && args.goal.trim() !== '' ? args.goal.trim() : 'solve the challenges'
        const deadline = typeof args.deadline === 'string' && args.deadline.trim() !== '' ? args.deadline.trim() : null
        await rt.init(competition, goal, `CTF: ${competition}`, deadline)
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
          root: rt.root,
          engagement: rt.engagementDir,
          mandate: mandate.id,
          note: 'mandate covers every target and action: this is a competition, and the boundary that matters is the scoreboard'
        }
      }
    ),
    tool(
      'ctf_challenge',
      'Register or update a CTF challenge. A challenge is the unit the competition is scored in, so it is an entity, not a fact: title (exactly as the platform prints it), category, points, solves count, the announced flag format, attachments already pulled, and the container URL. Re-registering the same title updates that row instead of creating a twin — do that after pulling attachments or opening a container.',
      objectSchema(
        {
          title: { type: 'string' },
          category: { type: 'string', enum: [...CHALLENGE_CATEGORIES] },
          points: { type: 'number' },
          solves: { type: 'number', description: 'How many teams solved it. 0 is information; omit if unknown.' },
          flag_format: { type: 'string', description: 'Verbatim hint from the statement, e.g. flag{...}' },
          status: { type: 'string', enum: [...CHALLENGE_STATUSES] },
          attachments: { type: 'array', items: { type: 'string' } },
          target: { type: 'string' },
          intent_id: { type: 'string', description: 'The intent working this challenge.' },
          dropped_reason: { type: 'string', description: 'When dropping: "bad" (infrastructure) or "timeout".' }
        },
        ['title']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const challenge = await rt.engine.upsertChallenge(args as never)
        return { ok: true, challenge }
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
          evidence: { type: 'string', description: 'Fact/evidence id or path that contains the flag verbatim.' }
        },
        ['challenge_id', 'flag']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const challenge = await rt.engine.getChallenge(String(args.challenge_id))
        if (challenge === undefined) throw new Error(`unknown challenge ${String(args.challenge_id)}`)
        const flag = String(args.flag).trim()
        const shape = checkFlagShape(flag, challenge.flag_format)
        const attempts = (await rt.engine.listSubmissions(challenge.id)).length

        // Does our own evidence actually contain this string? A flag that only exists in the
        // conversation is a flag somebody typed, not one a tool produced.
        const facts = await rt.engine.store.listFacts()
        const evidences = await rt.engine.store.listEntities(ENTITY_DIRS.evidence, EvidenceSchema)
        const haystack = [
          ...facts.flatMap((f) => [f.summary, f.doc ?? '', f.title]),
          ...evidences.flatMap((e: { title: string; summary: string }) => [e.title, e.summary])
        ].join('\n')
        const inEvidence = haystack.includes(flag)
        const explicit =
          typeof args.evidence === 'string' && args.evidence !== ''
            ? args.evidence
            : facts.find((f) => `${f.summary}\n${f.doc ?? ''}`.includes(flag))?.id

        const gate = submissionStop(attempts + 1)
        const verdict = args.verdict === 'accepted' || args.verdict === 'rejected' ? args.verdict : 'unknown'

        const warnings: string[] = []
        if (!shape.ok) warnings.push(...shape.reasons)
        if (!inEvidence) warnings.push('the flag does not appear verbatim in any recorded fact or evidence')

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

        const recorded = await rt.engine.recordSubmission({
          challenge_id: challenge.id,
          flag,
          verdict,
          gate: attempts === 0 ? 'tier-0' : `attempt-${attempts + 1}`
        })

        if (verdict === 'accepted') {
          const fact = await rt.engine.store.addFact({
            title: `flag accepted: ${challenge.title}`,
            summary: `Verified flag for ${challenge.id} (${challenge.category}, ${challenge.points} pts): ${flag}`,
            doc:
              `Submitted and accepted by the platform on attempt ${recorded.attempts}.` +
              (explicit === undefined ? '' : `\nEvidence: ${explicit}`),
            creator: 'commander',
            evidence: explicit === undefined ? [] : [explicit]
          })
          await rt.engine.upsertChallenge({ title: challenge.title, status: 'solved', flag })
          return {
            ok: true,
            accepted: true,
            attempt: recorded.attempts,
            fact_id: fact.id,
            warnings,
            message: 'recorded as a fact; challenge marked solved'
          }
        }

        return {
          ok: shape.ok && inEvidence,
          accepted: false,
          attempt: recorded.attempts,
          verdict,
          warnings,
          message:
            inEvidence && shape.ok
              ? 'shape and evidence look right; submit it on the platform and record the verdict'
              : 'fix the warnings before submitting — a rejected attempt costs a try'
        }
      }
    ),
    tool(
      'ctf_kb',
      'Search the CTF knowledge corpora and return hit LINES, not files. `own` = our method library and dead-end library (triggers, judgement criteria); `kb` = the third-party writeup collection (installed locally, read-only); `all` = both. Always search before improvising: the same idea usually has a writeup, and a dead end usually has a reason. Never read a whole writeup — take the hit window and one section around it.',
      objectSchema(
        {
          query: { type: 'string' },
          scope: { type: 'string', enum: ['all', 'own', 'kb'] },
          limit: { type: 'number', description: 'Max hit lines (default 40).' }
        },
        ['query']
      ),
      async (args: Record<string, unknown>) => {
        const roots = await corpora()
        const scope = args.scope === 'own' || args.scope === 'kb' ? args.scope : 'all'
        const dirs =
          scope === 'own' ? [roots.doctrine] : scope === 'kb' ? [roots.kb] : [roots.doctrine, roots.kb]
        const result = searchKb(dirs, String(args.query), { limit: typeof args.limit === 'number' ? args.limit : 40 })
        return {
          hits: result.hits,
          scanned_files: result.scanned,
          truncated: result.truncated,
          available: { own: true, kb: roots.kb !== null },
          note:
            roots.kb === null
              ? 'the third-party writeup collection is not installed on this machine (expected at $DSH_HOME/alkaid-ctf-kb)'
              : undefined
        }
      }
    ),
    tool(
      'ctf_slot',
      'Container slot lease. Competition platforms allow only a few live instances at a time, so opening one is an exclusive resource: acquire before opening, release only when solved or abandoned, and never release a slot somebody is still working in. `status` shows leases and the cap.',
      objectSchema(
        {
          action: { type: 'string', enum: ['status', 'acquire', 'release', 'set-cap'] },
          challenge_id: { type: 'string' },
          cap: { type: 'number' }
        },
        ['action']
      ),
      async (args: Record<string, unknown>, exec: any) => {
        const rt = factory.get(ctx, exec)
        const state = readSlots(rt.root)
        const action = String(args.action)
        if (action === 'set-cap') {
          const cap = Number(args.cap)
          if (!Number.isFinite(cap) || cap < 1) throw new Error('cap must be a positive number')
          await writeSlots(rt.root, { ...state, cap })
          return { ok: true, cap }
        }
        if (action === 'acquire') {
          const id = String(args.challenge_id ?? '')
          if (id === '') throw new Error('acquire needs a challenge_id')
          const held = Object.entries(state.leases)
          if (held.some(([, lease]) => lease.challenge_id === id)) return { ok: true, already: true, ...state }
          if (held.length >= state.cap) {
            return {
              ok: false,
              full: true,
              cap: state.cap,
              held: held.map(([slot, lease]) => ({ slot, ...lease })),
              message: 'all slots are leased — release one, or finish what is in them before opening another'
            }
          }
          const slot = `s${held.length + 1}`
          const leases = { ...state.leases, [slot]: { challenge_id: id, acquired_at: new Date().toISOString() } }
          await writeSlots(rt.root, { ...state, leases })
          return { ok: true, slot, leases }
        }
        if (action === 'release') {
          const id = String(args.challenge_id ?? '')
          const leases: SlotState['leases'] = {}
          for (const [slot, lease] of Object.entries(state.leases)) {
            if (lease.challenge_id !== id) leases[slot] = lease
          }
          await writeSlots(rt.root, { ...state, leases })
          return { ok: true, leases }
        }
        return { ...state, held: Object.entries(state.leases).map(([slot, lease]) => ({ slot, ...lease })) }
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
          truncated: out.truncated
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
export function ctfWorkerTools(ctx: AgentContext, factory: RuntimeFactory) {
  return ctfCommanderTools(ctx, factory).filter((t) =>
    ['ctf_kb', 'ctf_dict', 'ctf_tool'].includes(t.name)
  )
}
