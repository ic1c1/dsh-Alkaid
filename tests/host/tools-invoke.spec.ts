import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commanderTools, workerTools, RuntimeFactory, type AgentContext, type ToolDefinition } from '../../src/host/tools'
import { resetSessionEngagements } from '../../src/host/cwd'

// The registration tests prove WHICH tools exist. These prove they are WIRED:
// every call goes through the real ToolDefinition.execute with the argument shape
// the model is told to send, so an argument-mapping slip (a field read under the
// wrong name, a value passed through unparsed) fails here instead of silently in
// a live engagement.
//
// Both exec stubs carry `cwd` on purpose: without it cwdOf() falls back to
// process.cwd(), and the very first test would create its engagement inside the
// repository instead of a temp directory.

let dir: string
let prompts: { preset: string; prompt: string }[]
let ctx: AgentContext
let factory: RuntimeFactory
let commander: ToolDefinition[]
let worker: ToolDefinition[]

const tool = (list: ToolDefinition[], name: string): ToolDefinition => {
  const found = list.find((t) => t.name === name)
  if (found === undefined) throw new Error(`tool ${name} is not registered`)
  return found
}

const call = async (
  list: ToolDefinition[],
  name: string,
  args: Record<string, unknown>,
  exec: unknown
): Promise<any> => JSON.parse(await tool(list, name).execute(args, exec))

const commanderExec = (): unknown => ({ agent: { session: { id: 'sess-cmd' } }, cwd: dir })
const workerExec = (): unknown => ({ agent: { session: { id: 'sess-w-1' } }, cwd: dir })

const c = (name: string, args: Record<string, unknown> = {}): Promise<any> => call(commander, name, args, commanderExec())
const w = (name: string, args: Record<string, unknown> = {}): Promise<any> => call(worker, name, args, workerExec())

beforeEach(async () => {
  resetSessionEngagements()
  dir = await mkdtemp(join(tmpdir(), 'alkaid-tools-invoke-'))
  prompts = []
  // A tiny read-only doctrine corpus, in the shape the loader expects.
  await mkdir(join(dir, 'doctrine'), { recursive: true })
  await writeFile(
    join(dir, 'doctrine', 'kb012.md'),
    '---\nid: kb012\ntitle: 请求节流与封禁处置\ntags: [节流, 封禁]\n---\n\n# 请求节流与封禁处置\n\n单 host 请求间隔 ≥2s，遇 403/429 立即停手冷却。\n',
    'utf8'
  )
  ctx = {
    get(name: string) {
      if (name === 'subagents') {
        return {
          startActivation: async (request: {
            request?: { agentPreset?: string; prompt?: { text?: string }[] }
          }) => {
            prompts.push({
              preset: String(request.request?.agentPreset),
              prompt: request.request?.prompt?.[0]?.text ?? ''
            })
            return { childId: 'sess-w-1' }
          },
          sendMessage: async () => undefined,
          interrupt: async () => undefined
        }
      }
      return undefined
    },
    tools: {
      register: () => () => undefined,
      guard: () => () => undefined
    }
  }
  factory = new RuntimeFactory(ctx, { doctrineRoot: join(dir, 'doctrine'), indexRoot: join(dir, 'engagements.json') })
  commander = commanderTools(ctx, factory)
  worker = workerTools(ctx, factory)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const initEngagement = async (deadline?: string): Promise<void> => {
  await c('alkaid_init', {
    origin: 'acme',
    goal: 'find the auth bypass',
    authorization: 'SOE-42',
    targets: ['10.0.0.5'],
    actions: ['scan', 'read', 'run'],
    ...(deadline === undefined ? {} : { deadline })
  })
}

const dispatchOne = async (extra: Record<string, unknown> = {}): Promise<string> => {
  const intents = await c('alkaid_reason', { intents: [{ description: 'work', from: ['goal'] }] })
  const dispatched = await c('alkaid_spawn', {
    intent_id: intents[0].id,
    mandate_id: 'md001',
    brief: 'go',
    ...extra
  })
  return String(dispatched.assignment.id)
}

describe('commander tools are wired end to end', () => {
  it('alkaid_init accepts a deadline and the board reports the clock', async () => {
    const deadline = new Date(Date.now() + 2 * 3_600_000).toISOString()
    await initEngagement(deadline)
    const board = await c('alkaid_board')
    expect(board.present).toBe(true)
    expect(board.deadline_at).toBe(deadline)
    expect(board.time_left_ms).toBeGreaterThan(0)
    expect(board.overdue).toBe(false)
  })

  it('alkaid_init rejects a deadline in the past', async () => {
    await expect(initEngagement('2020-01-01T00:00:00Z')).rejects.toThrow(/past/i)
  })

  it('alkaid_reason stores the doc and alkaid_doc reads it back', async () => {
    await initEngagement()
    const intents = await c('alkaid_reason', {
      intents: [{ description: 'probe /admin', from: ['goal'], doc: 'curl -i http://10.0.0.5/admin' }]
    })
    const id = String(intents[0].id)
    const board = await c('alkaid_board')
    expect(board.frontier.available.find((i: { id: string }) => i.id === id)?.has_doc).toBe(true)
    const doc = await c('alkaid_doc', { id })
    expect(doc.kind).toBe('intent')
    expect(doc.doc).toContain('curl -i')
  })

  it('alkaid_spawn persists brief/template/time box and briefs the worker with them', async () => {
    await initEngagement()
    await dispatchOne({ brief: 'Run nmap -sV on 10.0.0.5:443 only.', template: 'grunt', timebox_ms: 300_000 })
    const workers = await c('alkaid_board')
    const assignment = workers.assignments[0]
    expect(assignment.template).toBe('grunt')
    expect(assignment.deadline_at).not.toBeNull()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.preset).toBe('alkaid-ctf-worker')
    expect(prompts[0]?.prompt).toContain('BRIEF TEMPLATE: grunt')
    expect(prompts[0]?.prompt).toContain('nmap -sV')
    expect(prompts[0]?.prompt).toContain('Hard stop:')
    // The persisted brief is what a successor would receive.
    const peeked = await c('alkaid_peek', { assignment_id: assignment.id })
    expect(peeked.assignment.brief).toContain('nmap -sV')
    expect(peeked.assignment.timebox_ms).toBe(300_000)
  })

  it('alkaid_handover writes a snapshot the board then summarises', async () => {
    await initEngagement()
    await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    const snapshot = await c('alkaid_handover', { notes: 'ruled out default creds' })
    expect(snapshot.frontier).toHaveLength(1)
    const board = await c('alkaid_board')
    expect(board.handover.notes).toContain('default creds')
  })

  it('alkaid_recall ranks the graph and alkaid_doc opens the winner', async () => {
    await initEngagement()
    await c('alkaid_reason', {
      intents: [
        {
          description: 'probe the tomcat AJP connector',
          from: ['goal'],
          doc: 'nmap -p 8009 --script ajp-methods <host>'
        }
      ]
    })
    const recalled = await c('alkaid_recall', { query: 'tomcat ajp connector', scope: 'graph' })
    expect(recalled.hits.length).toBeGreaterThan(0)
    expect(recalled.hits[0]?.title).toContain('tomcat')
    expect(recalled.hits[0]?.scope).toBe('graph')
    const doc = await c('alkaid_doc', { id: recalled.hits[0].id })
    expect(doc.doc).toContain('ajp-methods')
  })

  it('alkaid_doctrine reads the read-only doctrine corpus', async () => {
    await initEngagement()
    const recalled = await c('alkaid_recall', { query: '封禁 节流', scope: 'doctrine' })
    expect(recalled.counts.doctrine).toBeGreaterThan(0)
    const hit = recalled.hits.find((h: { scope: string }) => h.scope === 'doctrine')
    expect(hit).toBeDefined()
    const entry = await c('alkaid_doctrine', { id: hit!.id })
    expect(entry.body.length).toBeGreaterThan(20)
    await expect(c('alkaid_doctrine', { id: 'doctrine/nope' })).rejects.toThrow(/unknown doctrine/i)
  })
})

describe('worker tools are wired end to end', () => {
  it('a worker recalls the same graph the commander writes', async () => {
    await initEngagement()
    await dispatchOne()
    await w('alkaid_worker_report', {
      kind: 'progress',
      text: 'redis on 6379 answers without auth',
      facts: [{ title: 'redis unauth', summary: 'redis 7.2 on 6379 accepts commands without auth' }]
    })
    const recalled = await w('alkaid_recall', { query: 'redis 6379', scope: 'graph' })
    expect(recalled.hits.map((h: { title: string }) => h.title)).toContain('redis unauth')
  })

  it('a worker report carrying a doc becomes readable through alkaid_doc', async () => {
    await initEngagement()
    await dispatchOne()
    const reported = await w('alkaid_worker_report', {
      kind: 'ready',
      text: 'default creds work',
      facts: [
        {
          title: 'admin:admin works',
          summary: 'POST /login returns 302 with a session cookie',
          doc: 'POST /login\nuser=admin&pass=admin\n-> 302 Location: /dashboard'
        }
      ]
    })
    const factId = String(reported.fact_ids[0])
    const doc = await c('alkaid_doc', { id: factId })
    expect(doc.kind).toBe('fact')
    expect(doc.doc).toContain('Location: /dashboard')
  })

  it('alkaid_evidence_add records an artifact from the worker session', async () => {
    await initEngagement()
    await dispatchOne()
    const evidence = await w('alkaid_evidence_add', {
      title: 'nginx banner',
      summary: 'nginx/1.25.3',
      path: 'evidence/banner.txt',
      bytes: 42
    })
    expect(evidence.id).toBe('e001')
    expect(evidence.bytes).toBe(42)
  })

  it('the worker surface carries no commander-only tool', () => {
    const names = worker.map((t) => t.name)
    for (const forbidden of ['alkaid_reason', 'alkaid_spawn', 'alkaid_tighten', 'alkaid_doc', 'alkaid_handover']) {
      expect(names, `${forbidden} must not be on the worker surface`).not.toContain(forbidden)
    }
  })

})

describe('operator-supplied facts', () => {
  it('records what the operator observed and closes the intent with it', async () => {
    await initEngagement()
    const intents = await c('alkaid_reason', {
      intents: [{ description: 'operator runs the dns lookup', from: ['goal'] }]
    })
    const intentId = intents[0].id

    const recorded = await c('alkaid_fact', {
      title: 'card.nankai.edu.cn resolves to a cdn cname',
      summary: 'dig output pasted by the operator; cname points at a third-party cdn',
      doc: ';; ANSWER SECTION:\ncard.nankai.edu.cn. 300 IN CNAME x.cdn.example.',
      intent_id: intentId,
      evidence_ids: ['e999']
    })
    expect(recorded.fact.id).toMatch(/^f\d{3,}$/)
    expect(recorded.fact.has_doc).toBe(true)
    expect(recorded.closed_intent).toBe(intentId)

    // The fact is in the graph and recallable, and unknown evidence ids were dropped.
    const recalled = await c('alkaid_recall', { query: 'cdn cname', scope: 'graph' })
    expect(recalled.hits.map((h: { id: string }) => h.id)).toContain(recorded.fact.id)

    const board = await c('alkaid_board', {})
    expect(board.facts.some((f: { id: string }) => f.id === recorded.fact.id)).toBe(true)
    expect(board.counts.evidence).toBe(0)
  })

  it('stays off the worker surface: workers report, they do not author facts', async () => {
    expect(worker.map((t) => t.name)).not.toContain('alkaid_fact')
  })

describe('engagement directories', () => {
  it('creates the directory for a second engagement and moves the session into it', async () => {
    // The commander has no filesystem tools, so a new client org used to mean the
    // operator hand-creating a folder and starting a new session. It now provisions
    // the directory itself, bounded to the working directory.
    await initEngagement()
    const first = await c('alkaid_board', {})
    expect(first.root).toBe(join(dir, '.alkaid'))

    const nested = await c('alkaid_init', {
      origin: 'shzq',
      goal: 'enumerate the second org',
      authorization: 'SOE-43',
      targets: ['jy.shzq.edu.cn'],
      actions: ['scan', 'read'],
      directory: 'shzq'
    })
    expect(nested.attached).toBe(false)
    expect(nested.directory).toBe(join(dir, 'shzq'))
    expect(nested.root).toBe(join(dir, 'shzq', '.alkaid'))
    expect(existsSync(join(dir, 'shzq', '.alkaid', 'project.json'))).toBe(true)

    // Every later call in this session follows the pin, not the original cwd.
    const board = await c('alkaid_board', {})
    expect(board.root).toBe(join(dir, 'shzq', '.alkaid'))
    expect(board.origin).toBe('shzq')
  })

  it('attaches to an engagement that already exists instead of failing', async () => {
    await c('alkaid_init', {
      origin: 'one',
      goal: 'g',
      targets: ['a.example'],
      actions: ['read'],
      directory: 'one'
    })
    const again = await c('alkaid_init', {
      origin: 'one',
      goal: 'g',
      targets: ['a.example'],
      actions: ['read'],
      directory: 'one'
    })
    expect(again.attached).toBe(true)
    expect((await c('alkaid_board', {})).origin).toBe('one')
  })

  it('refuses a directory outside the working directory', async () => {
    await initEngagement()
    await expect(
      c('alkaid_init', {
        origin: 'evil',
        goal: 'g',
        targets: ['a.example'],
        actions: ['read'],
        directory: '..\\outside'
      })
    ).rejects.toThrow(/inside the working directory/)
  })
})


describe('report-writing guard at the chokepoints', () => {
  it('refuses a spawn whose brief asks for a report, and leaves no assignment behind', async () => {
    await initEngagement()
    const mandate = (await c('alkaid_board', {})).present ? null : null
    const intents = await c('alkaid_reason', {
      intents: [{ description: 'summarise the authz findings for the client', from: ['goal'] }]
    })
    const board = await c('alkaid_board', {})
    void mandate
    void board
    await expect(
      c('alkaid_spawn', {
        intent_id: intents[0].id,
        mandate_id: 'md001',
        brief: '写一份主报告：鉴权不一致 + 对象参数，落到 report/SHZQ_AUTHZ.md'
      })
    ).rejects.toThrow(/on request/i)
    // Nothing was dispatched, so the intent stays ready and can be re-briefed properly.
    expect((await c('alkaid_board', {})).frontier.ready.map((i: { id: string }) => i.id)).toContain(intents[0].id)
  })

  it('refuses a steering message that asks for a report', async () => {
    await initEngagement()
    const intents = await c('alkaid_reason', {
      intents: [{ description: 'enumerate studentid values', from: ['goal'] }]
    })
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: 'enumerate studentid= values and record status + length as facts'
    })
    await expect(
      c('alkaid_msg', { assignment_id: dispatched.assignment.id, text: '现在把结论写成报告，输出到 .md' })
    ).rejects.toThrow(/on request/i)
  })
})


describe('report work is requestable, with the operator in the loop', () => {
  const reportBrief = '写一份主报告：鉴权不一致，落到 report/SHZQ_AUTHZ.md'

  const withApproval = (outcome: string | Error): void => {
    const originalGet = ctx.get.bind(ctx)
    ;(ctx as unknown as { get: (name: string) => unknown }).get = (name: string) => {
      if (name === 'approval') {
        return {
          request: async () => {
            if (outcome instanceof Error) throw outcome
            return outcome
          }
        }
      }
      return originalGet(name)
    }
  }

  it('dispatches the report worker once the host approves', async () => {
    await initEngagement()
    const intents = await c('alkaid_reason', {
      intents: [{ description: 'write up the authz findings', from: ['goal'] }]
    })
    withApproval('allowed-once')
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: reportBrief
    })
    expect(dispatched.assignment.id).toMatch(/^a\d{3,}$/)
    expect(prompts.at(-1)?.preset).toBe('alkaid-ctf-worker')
  })

  it('refuses when the operator declines, and says the approval was the gate', async () => {
    await initEngagement()
    const intents = await c('alkaid_reason', {
      intents: [{ description: 'write up the authz findings', from: ['goal'] }]
    })
    withApproval('denied')
    await expect(
      c('alkaid_spawn', { intent_id: intents[0].id, mandate_id: 'md001', brief: reportBrief })
    ).rejects.toThrow(/needs the operator's approval/i)
    expect((await c('alkaid_board', {})).frontier.ready.map((i: { id: string }) => i.id)).toContain(
      intents[0].id
    )
  })

  it('refuses when the approval channel itself fails', async () => {
    await initEngagement()
    const intents = await c('alkaid_reason', {
      intents: [{ description: 'write up the authz findings', from: ['goal'] }]
    })
    withApproval(new Error('dialog crashed'))
    await expect(
      c('alkaid_spawn', { intent_id: intents[0].id, mandate_id: 'md001', brief: reportBrief })
    ).rejects.toThrow(/on request/i)
  })
})


describe('a dispatched worker opens the engagement that dispatched it', () => {
  // Measured failure (2026-11-11, D:\星环杯\supermall): the commander worked in a NESTED
  // engagement, but a worker session resolves its engagement from its own working
  // directory — which is the parent's. The worker therefore opened the outer .alkaid,
  // found no assignment for its session, and every alkaid_run returned "this session has
  // no live Alkaid assignment". With one engagement per workspace this is invisible.
  it('pins the child session to the nested engagement', async () => {
    await c('alkaid_init', {
      origin: 'supermall',
      goal: 'g',
      targets: ['10.0.0.5'],
      actions: ['scan', 'read'],
      directory: 'supermall'
    })
    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: 'curl -s http://10.0.0.5/ and record the status line as a fact'
    })
    expect(dispatched.child_session).toBe('sess-w-1')

    // The worker's own cwd is the parent's, yet its runtime must land in the nested
    // engagement — that is what the pin is for.
    const { liveSessionCwd } = await import('../../src/host/cwd')
    expect(liveSessionCwd({}, { id: 'sess-w-1' })).toBe(join(dir, 'supermall'))
  })

  it('lets that worker execute through its assignment', async () => {
    await c('alkaid_init', {
      origin: 'supermall',
      goal: 'g',
      targets: ['10.0.0.5'],
      actions: ['scan', 'read'],
      directory: 'supermall'
    })
    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: 'curl -s http://10.0.0.5/ and record the status line as a fact'
    })
    // Without the pin this threw: "this session has no live Alkaid assignment in
    // <dir>/.alkaid". A local command is enough to prove the binding resolves.
    const run = await w('alkaid_run', { command: 'echo bound' })
    expect(run.execution_id).toBeTruthy()
    // Let the child finish so the temp directory is not still locked at teardown.
    for (let i = 0; i < 40; i += 1) {
      const out = await w('alkaid_exec_output', { execution_id: run.execution_id })
      if (out.status !== 'running') break
      await new Promise((r) => setTimeout(r, 50))
    }
    expect(dispatched.assignment.status).toBe('running')
  })
})


describe('a worker is never left without a command line', () => {
  // The live failure (2026-11-11): a worker whose session opened the WRONG engagement got
  // "this session has no live Alkaid assignment" from every execution tool — including the
  // report tool — so it reached for an MCP escape hatch to run python. Local work needs no
  // authorisation, so it must not need an assignment either.
  const unboundWorker = (): unknown => ({ agent: { session: { id: 'sess-unbound' } }, cwd: dir })

  it('runs a local command with no assignment, and says it was not recorded', async () => {
    const out = await call(worker, 'alkaid_run', { command: 'echo local-ok' }, unboundWorker())
    expect(out.local).toBe(true)
    expect(out.recorded).toBe(false)
    expect(String(out.chunk)).toContain('local-ok')
    expect(String(out.hint)).toMatch(/no execution record/i)
  })

  it('still refuses a target-touching command, because that needs the mandate', async () => {
    await expect(
      call(worker, 'alkaid_run', { command: 'curl -s http://10.0.0.5/' }, unboundWorker())
    ).rejects.toThrow(/needs a live assignment/i)
  })
})


describe('binding is anchored to the engagement, not to the caller session', () => {
  // Both reference implementations keep this invariant (dsh-prism: `.prism/` in the cwd;
  // nvwabase: `nvwa spawn` opens its tmux window in the project dir): the engagement IS
  // the session's working directory. Alkaid broke it by letting a launch directory differ
  // from the engagement directory, so the worker opened the outer graph.
  it('starts the worker IN the engagement directory', async () => {
    const spawns: { preset: string; cwd?: string }[] = []
    const originalGet = ctx.get.bind(ctx)
    ;(ctx as unknown as { get: (n: string) => unknown }).get = (name: string) => {
      if (name !== 'subagents') return originalGet(name)
      return {
        startActivation: async (request: any) => {
          spawns.push({ preset: String(request.request?.agentPreset), cwd: request.request?.cwd })
          prompts.push({ preset: String(request.request?.agentPreset), prompt: '' })
          return { childId: 'sess-w-1' }
        },
        sendMessage: async () => undefined,
        interrupt: async () => undefined
      }
    }
    await c('alkaid_init', {
      origin: 'supermall',
      goal: 'g',
      targets: ['10.0.0.5'],
      actions: ['scan', 'read'],
      directory: 'supermall'
    })
    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    await c('alkaid_spawn', { intent_id: intents[0].id, mandate_id: 'md001', brief: 'curl -s http://10.0.0.5/' })
    expect(spawns.at(-1)?.cwd).toBe(join(dir, 'supermall'))
  })

  it('says which of the three binding failures happened', async () => {
    await c('alkaid_init', { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'read'] })
    const stranger = { agent: { session: { id: 'sess-never-dispatched' } }, cwd: dir }
    await expect(call(worker, 'alkaid_exec_start', { command: 'curl -s http://10.0.0.5/' }, stranger)).rejects.toThrow(
      /no assignment in .*A worker must be dispatched by alkaid_spawn/i
    )
  })

  it('refuses a second commander unless the operator authorises a takeover', async () => {
    await c('alkaid_init', {
      origin: 'a',
      goal: 'g',
      targets: ['10.0.0.5'],
      actions: ['scan', 'read'],
      directory: 'shared'
    })
    const other = (): unknown => ({ agent: { session: { id: 'sess-other-commander' } }, cwd: dir })
    await expect(
      call(
        commander,
        'alkaid_init',
        { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan'], directory: 'shared' },
        other()
      )
    ).rejects.toThrow(/is commanded by session/i)
    const took = await call(
      commander,
      'alkaid_init',
      { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan'], directory: 'shared', takeover: true },
      other()
    )
    expect(took.attached).toBe(true)
    expect(took.commander_previous).toBe('sess-cmd')
  })
})


describe('reporting survives a withdrawn attempt', () => {
  // The live engagement lost twelve workers' findings because the report tool resolved the
  // assignment the same way execution does: one broken binding and the work had nowhere to
  // go. Reporting is the last chance to save it, so it must be the most permissive path.
  it('accepts a report after the attempt was killed', async () => {
    await c('alkaid_init', { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'read'] })
    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: 'curl -s http://10.0.0.5/ and record the status line'
    })
    await c('alkaid_kill', { assignment_id: dispatched.assignment.id, reason: 'operator stopped it' })
    const reported = await w('alkaid_worker_report', {
      kind: 'blocked',
      text: 'still recorded what I saw',
      facts: [{ title: 'status line 200', summary: 'GET / returned 200 with 64 bytes' }]
    })
    expect(reported.fact_ids).toHaveLength(1)
    expect(reported.report_id).toBeTruthy()
  })

  it('still refuses to EXECUTE from a withdrawn attempt', async () => {
    await c('alkaid_init', { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'read'] })
    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: 'curl -s http://10.0.0.5/'
    })
    await c('alkaid_kill', { assignment_id: dispatched.assignment.id, reason: 'operator stopped it' })
    await expect(w('alkaid_exec_start', { command: 'curl -s http://10.0.0.5/' })).rejects.toThrow(
      /no longer holds authorisation/i
    )
  })
})


describe('closing a session and opening another in the same directory', () => {
  // Routine use must not look like a hijack: the old claim is released when the host
  // reports that session gone, or when it is old enough that nobody is holding it.
  const ctxKnowingSessions = (known: string[]): AgentContext => {
    const base = ctx as unknown as { get: (n: string) => unknown }
    const original = base.get.bind(base)
    return {
      get: (name: string) => {
        if (name !== 'sessions') return original(name)
        return { get: (id: string) => (known.includes(id) ? { id } : undefined) }
      }
    } as unknown as AgentContext
  }

  it('takes over automatically when the previous commander session no longer exists', async () => {
    await c('alkaid_init', {
      origin: 'a',
      goal: 'g',
      targets: ['10.0.0.5'],
      actions: ['scan', 'read'],
      directory: 'shared'
    })
    const newCtx = ctxKnowingSessions(['sess-new-commander'])
    const tools = commanderTools(newCtx, new RuntimeFactory(newCtx, {}))
    const exec = { agent: { session: { id: 'sess-new-commander' }, cwd: dir }, cwd: dir }
    const attached = JSON.parse(
      await tools
        .find((t) => t.name === 'alkaid_init')!
        .execute({ origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan'], directory: 'shared' }, exec)
    )
    expect(attached.attached).toBe(true)
    expect(attached.commander_previous).toBe('sess-cmd')
  })

  it('still refuses while the other commander session is alive', async () => {
    await c('alkaid_init', {
      origin: 'a',
      goal: 'g',
      targets: ['10.0.0.5'],
      actions: ['scan', 'read'],
      directory: 'shared2'
    })
    const newCtx = ctxKnowingSessions(['sess-cmd', 'sess-live-commander'])
    const tools = commanderTools(newCtx, new RuntimeFactory(newCtx, {}))
    const exec = { agent: { session: { id: 'sess-live-commander' }, cwd: dir }, cwd: dir }
    await expect(
      tools
        .find((t) => t.name === 'alkaid_init')!
        .execute({ origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan'], directory: 'shared2' }, exec)
    ).rejects.toThrow(/is commanded by session sess-cmd/)
  })
})


describe('operator constraints and settling an attempt (from ARTEX)', () => {
  it('records a constraint, warns about pronouns, and puts it in the worker brief', async () => {
    await c('alkaid_init', { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'read'] })
    const vague = await c('alkaid_constraint', { kind: 'deny', text: '只测当前目标，不许扫端口' })
    expect(vague.warning).toMatch(/pronoun/i)
    await c('alkaid_constraint', { kind: 'deny', text: '不扫 10.0.0.5 的端口，只做 HTTP' })
    await c('alkaid_constraint', { kind: 'allow', text: '只允许 GET 10.0.0.5 的页面' })
    const board = await c('alkaid_board', {})
    expect(board.constraints).toContain('不扫 10.0.0.5 的端口')
    expect(board.constraints).toContain('禁止（deny）')

    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    await c('alkaid_spawn', { intent_id: intents[0].id, mandate_id: 'md001', brief: 'curl -s http://10.0.0.5/' })
    const brief = prompts.at(-1)?.prompt ?? ''
    // Above the commander's brief, and above the template: the boundary wins the tug-of-war.
    expect(brief.indexOf('不扫 10.0.0.5 的端口')).toBeGreaterThan(-1)
    expect(brief.indexOf('不扫 10.0.0.5 的端口')).toBeLessThan(brief.indexOf('Brief from the commander'))
  })

  it('settles an attempt instead of killing it: execution closes, reporting still works', async () => {
    await c('alkaid_init', { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'read'] })
    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: 'curl -s http://10.0.0.5/'
    })
    const settled = await c('alkaid_wrapup', { assignment_id: dispatched.assignment.id, note: 'time box out' })
    expect(settled.ok).toBe(true)
    expect(settled.assignment.status).toBe('paused')
    expect(settled.assignment.terminal_reason).toBe('wrapped-up')
    expect(settled.message).toMatch(/alkaid_worker_report/)

    // The whole point: it can no longer act, but it can still file what it saw.
    await expect(w('alkaid_exec_start', { command: 'curl -s http://10.0.0.5/' })).rejects.toThrow(
      /no longer holds authorisation/i
    )
    const reported = await w('alkaid_worker_report', {
      kind: 'blocked',
      text: 'time box ended',
      facts: [{ title: 'GET / -> 200', summary: '64 bytes, nginx' }]
    })
    expect(reported.fact_ids).toHaveLength(1)
  })

  it('records why an attempt ended', async () => {
    await c('alkaid_init', { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'read'] })
    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: 'curl -s http://10.0.0.5/'
    })
    // Killing settles by default now: the pause lands immediately, and the attempt still gets
    // to write down what it saw. `wrap_up: false` is the hard stop.
    await c('alkaid_kill', { assignment_id: dispatched.assignment.id, reason: 'operator said stop' })
    const settled = (await c('alkaid_board', {})).assignments.find((a: { id: string }) => a.id === dispatched.assignment.id)
    expect(settled.terminal_reason).toBe('wrapped-up')

    const intents2 = await c('alkaid_reason', { intents: [{ description: 'second probe', from: ['goal'] }] })
    const second = await c('alkaid_spawn', { intent_id: intents2[0].id, mandate_id: 'md001', brief: 'curl -s http://10.0.0.5/' })
    await c('alkaid_kill', { assignment_id: second.assignment.id, reason: 'hard stop', wrap_up: false })
    const board = await c('alkaid_board', {})
    const view = board.assignments.find((a: { id: string }) => a.id === second.assignment.id)
    expect(view.terminal_reason).toBe('killed')
  })
})


describe('assets make coverage computable (from ARTEX)', () => {
  it('a worker registers assets verbatim and anchors facts to them', async () => {
    await c('alkaid_init', { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'read'] })
    const intents = await c('alkaid_reason', { intents: [{ description: 'probe', from: ['goal'] }] })
    await c('alkaid_spawn', { intent_id: intents[0].id, mandate_id: 'md001', brief: 'curl -s http://10.0.0.5/' })

    const one = await w('alkaid_asset', { label: 'https://h.example/orders?id=1' })
    const two = await w('alkaid_asset', { label: 'https://h.example/orders?id=2' })
    const other = await w('alkaid_asset', { label: 'https://h.example/profile' })
    // Identity is computed: two parameter values are one endpoint.
    expect(two.asset.id).toBe(one.asset.id)
    expect(other.asset.id).not.toBe(one.asset.id)

    await w('alkaid_worker_report', {
      kind: 'progress',
      text: 'orders enumerated, profile untouched',
      facts: [{ title: 'orders returns 200', summary: 'two rows, id param accepted', assets: [one.asset.id] }]
    })

    const board = await c('alkaid_board', {})
    expect(board.coverage.denominator).toBe(2)
    expect(board.coverage.tested).toBe(1)
    expect(board.coverage.pct).toBe(50)
    expect(board.coverage.untested.map((u: { id: string }) => u.id)).toEqual([other.asset.id])
  })
})


describe('board drift reminder (2026-11-12 engagement: 2 board reads, 19 dispatches)', () => {
  it('nags after several dispatches without reading the board, and stops after a read', async () => {
    await c('alkaid_init', { origin: 'a', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'read'] })
    await c('alkaid_board', {}) // clears the counter
    let seen = false
    for (let i = 0; i < 6; i += 1) {
      const intents = await c('alkaid_reason', { intents: [{ description: `probe ${i}`, from: ['goal'] }] })
      const dispatched = await c('alkaid_spawn', {
        intent_id: intents[0].id,
        mandate_id: 'md001',
        brief: 'curl -s http://10.0.0.5/'
      })
      if (typeof dispatched.reminder === 'string') {
        expect(dispatched.reminder).toMatch(/alkaid_board/)
        seen = true
        break
      }
    }
    expect(seen).toBe(true)
    // Reading the board resets it.
    await c('alkaid_board', {})
    const intents = await c('alkaid_reason', { intents: [{ description: 'after board', from: ['goal'] }] })
    const dispatched = await c('alkaid_spawn', {
      intent_id: intents[0].id,
      mandate_id: 'md001',
      brief: 'curl -s http://10.0.0.5/'
    })
    expect(dispatched.reminder).toBeUndefined()
  })
})


describe('the CTF loop end to end', () => {
  // CTF tools live on the same runtime, mounted only when the mode is on. This exercises the
  // whole competition path with the real handlers: init → register → report a flag → gate →
  // accept → scoreboard, plus the ledger that makes an attempt history auditable.
  let ctfCommander: ToolDefinition[]
  let ctfWorker: ToolDefinition[]
  let prevFactory: RuntimeFactory

  const ctfCall = async (list: ToolDefinition[], name: string, args: Record<string, unknown>, exec: unknown) =>
    JSON.parse(await tool(list, name).execute(args, exec))

  beforeEach(async () => {
    const { ctfCommanderTools, ctfWorkerTools } = await import('../../src/host/tools-ctf')
    prevFactory = factory
    ctfCommander = ctfCommanderTools(ctx, factory)
    ctfWorker = ctfWorkerTools(ctx, factory)
  })

  it('registers a challenge, gates a flag, then scores it', async () => {
    const exec = commanderExec()

    const init = await ctfCall(ctfCommander, 'ctf_init', { competition: 'TestCup2026', directory: 'ctf' }, exec)
    expect(init.ok).toBe(true)
    expect(init.mandate).toMatch(/^md\d+$/)

    const created = await ctfCall(
      ctfCommander,
      'ctf_challenge',
      { title: 'ez_upload', category: 'web', points: 500, solves: 0, flag_format: 'flag{...}' },
      exec
    )
    expect(created.challenge.id).toBe('ch001')

    // Re-registering updates rather than duplicating — the platform's title is the identity.
    const again = await ctfCall(ctfCommander, 'ctf_challenge', { title: 'ez_upload', target: 'http://10.0.0.9:8080' }, exec)
    expect(again.challenge.id).toBe('ch001')
    expect(again.challenge.target).toBe('http://10.0.0.9:8080')
    expect(again.challenge.points).toBe(500)

    // A worker reports the observation with the raw output in the doc.
    const rt = prevFactory.get(ctx as never, exec)
    await rt.engine.store.addFact({
      title: 'upload bypass works',
      summary: 'shell landed; flag{ez_p4th_tr4v3rs4l}',
      doc: '$ curl -F file=@x.php http://10.0.0.9:8080/upload\nflag{ez_p4th_tr4v3rs4l}',
      creator: 'sess-w-1'
    })

    // Dry run: shape OK, verbatim in our own evidence → do not submit yet.
    const dry = await ctfCall(
      ctfCommander,
      'ctf_flag',
      { challenge_id: 'ch001', flag: 'flag{ez_p4th_tr4v3rs4l}', dry_run: true },
      exec
    )
    expect(dry.ok).toBe(true)
    expect(dry.accepted).toBe(false)
    expect(dry.attempt).toBe(1)

    // The platform said yes.
    const accepted = await ctfCall(
      ctfCommander,
      'ctf_flag',
      { challenge_id: 'ch001', flag: 'flag{ez_p4th_tr4v3rs4l}', verdict: 'accepted' },
      exec
    )
    expect(accepted.accepted).toBe(true)
    expect(accepted.fact_id).toMatch(/^f\d+$/)

    const board = await ctfCall(ctfCommander, 'alkaid_board', {}, exec).catch(() => null)
    const challenges = await rt.engine.listChallenges()
    expect(challenges[0]?.status).toBe('solved')
    expect(challenges[0]?.flag).toBe('flag{ez_p4th_tr4v3rs4l}')
    const submissions = await rt.engine.listSubmissions('ch001')
    expect(submissions).toHaveLength(2)
    expect(submissions.map((s) => s.verdict)).toEqual(['unknown', 'accepted'])
    void board
  })

  it('refuses a flag that is not in our evidence and says why', async () => {
    const exec = commanderExec()
    await ctfCall(ctfCommander, 'ctf_init', { competition: 'TestCup', directory: 'ctf2' }, exec)
    await ctfCall(ctfCommander, 'ctf_challenge', { title: 'warmup', category: 'misc', points: 100 }, exec)
    const result = await ctfCall(ctfCommander, 'ctf_flag', { challenge_id: 'ch001', flag: 'flag{guessed}' }, exec)
    expect(result.ok).toBe(false)
    expect(result.warnings.join(' ')).toMatch(/verbatim/)
  })

  it('exposes only the worker slice to a worker', () => {
    const names = ctfWorker.map((t) => t.name).sort()
    expect(names).toEqual(['ctf_browser', 'ctf_dict', 'ctf_kb', 'ctf_tool'])
  })
})

})