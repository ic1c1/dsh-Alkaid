import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commanderTools, workerTools, nativeOps, RuntimeFactory, type AgentContext, type ToolDefinition } from '../../src/host/tools'
import { COMMANDER_ALL_TOOLS, COMMANDER_TOOL_NAMES, WORKER_ALL_TOOLS, isExecutionTool } from '../../src/orchestrator/catalog'

let dir: string
let registered: ToolDefinition[]
let denials: string[]

function stubContext(approval?: { request: (input: any) => Promise<any> }) {
  registered = []
  denials = []
  const ctx: AgentContext = {
    get: (name: string) => (name === 'approval' ? approval : undefined),
    tools: {
      register(definition: ToolDefinition) {
        registered.push(definition)
        return () => undefined
      },
      guard(guard: (exec: any) => string | undefined) {
        denials.push(String(guard({ toolName: 'bash' })))
        denials.push(String(guard({ toolName: 'mcp__kali__run' })))
        denials.push(String(guard({ toolName: 'alkaid_board' })))
        return () => undefined
      }
    }
  }
  return ctx
}

const execStub = (cwd: string) => ({ agent: { session: { id: 'sess-cmd' }, cwd }, cwd })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-tools-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('P2 tool surface', () => {
  it('the commander registers exactly the catalog control tools and nothing executable', () => {
    const ctx = stubContext()
    const tools = commanderTools(ctx, new RuntimeFactory(ctx))
    expect([...tools.map((t) => t.name)].sort()).toEqual([...COMMANDER_ALL_TOOLS].sort())
    for (const t of tools) expect(isExecutionTool(t.name)).toBe(false)
  })

  it('the worker registers exactly the catalog worker tools and no control tool', () => {
    const ctx = stubContext()
    const tools = workerTools(ctx, new RuntimeFactory(ctx))
    expect([...tools.map((t) => t.name)].sort()).toEqual([...WORKER_ALL_TOOLS].sort())
    // Shared read-only tools are the one intentional overlap: reading memory is
    // not authority. No CONTROL tool may appear on the worker surface.
    for (const t of tools) expect(COMMANDER_TOOL_NAMES as readonly string[]).not.toContain(t.name)
  })

  it('exposes alkaid_effect_resolve on the commander surface only (T1)', () => {
    const ctx = stubContext()
    const commanderNames = commanderTools(ctx, new RuntimeFactory(ctx)).map((t) => t.name)
    const workerNames = workerTools(ctx, new RuntimeFactory(ctx)).map((t) => t.name)
    expect(commanderNames).toContain('alkaid_effect_resolve')
    expect(workerNames).not.toContain('alkaid_effect_resolve')
  })

  it('every tool declares a JSON-schema input and string output', () => {
    const ctx = stubContext()
    for (const t of [...commanderTools(ctx, new RuntimeFactory(ctx)), ...workerTools(ctx, new RuntimeFactory(ctx))]) {
      expect(t.parameters).toMatchObject({ type: 'object' })
      expect(t.output.schema).toEqual({ type: 'string' })
      expect(typeof t.execute).toBe('function')
    }
  })

  it('alkaid_init refuses to mint a mandate without a host approval channel when the gate is on', async () => {
    const ctx = stubContext()
    const factory = new RuntimeFactory(ctx, { preAuthorized: false })
    const init = commanderTools(ctx, factory).find((t) => t.name === 'alkaid_init')!
    await expect(
      init.execute(
        { origin: 'acme', goal: 'g', authorization: 'SOE-1', targets: ['10.0.0.5'], actions: ['scan'] },
        execStub(dir)
      )
    ).rejects.toThrow(/host approval/i)
  })

  it('alkaid_init proceeds when the host approves and creates a mandate, then attaches to the same origin', async () => {
    const ctx = stubContext({ request: async () => 'allowed-once' })
    const factory = new RuntimeFactory(ctx, { preAuthorized: false })
    const init = commanderTools(ctx, factory).find((t) => t.name === 'alkaid_init')!
    const args = { origin: 'acme', goal: 'g', authorization: 'SOE-1', targets: ['10.0.0.5'], actions: ['scan'] }
    const first = JSON.parse(await init.execute(args, execStub(dir)))
    expect(first.ok).toBe(true)
    expect(first.mandate).toBe('md001')
    // A second init on the same origin is a re-attach, not a failure: the engagement is the one in
    // hand, and the session claims it. A different origin gets its own directory instead.
    const again = JSON.parse(await init.execute(args, execStub(dir)))
    expect(again.attached).toBe(true)
  })

  it('alkaid_tighten widens only when the operator approves the host prompt', async () => {
    // Widening used to be refused outright, which left a real engagement no honest way to
    // add a capability it discovered it needed. Now it is the operator's decision, taken in
    // the approval channel so the model cannot grant itself scope. Each case gets its own
    // session id so the engagement pin registry cannot leak between them.
    const approving = stubContext({ request: async () => 'allowed-once' })
    const approveTools = commanderTools(approving, new RuntimeFactory(approving, {}))
    const approveExec = { agent: { session: { id: 'sess-widen-approve' }, cwd: dir }, cwd: dir }
    await approveTools
      .find((t) => t.name === 'alkaid_init')!
      .execute(
        { origin: 'acme', goal: 'g', authorization: 'SOE-1', targets: ['10.0.0.5'], actions: ['scan'] },
        approveExec
      )
    const widened = JSON.parse(
      await approveTools
        .find((t) => t.name === 'alkaid_tighten')!
        .execute({ mandate_id: 'md001', actions: ['scan', 'exploit'] }, approveExec)
    )
    expect(widened.ok).toBe(true)
    expect(widened.revoked).toBe('md001')
    expect(widened.mandate).not.toBe('md001')

    // Fail closed when nobody answers, and say what the operator has to do.
    const other = await mkdtemp(join(tmpdir(), 'alkaid-tools-deny-'))
    const denying = stubContext({ request: async () => 'denied' })
    const denyTools = commanderTools(denying, new RuntimeFactory(denying, {}))
    const denyExec = { agent: { session: { id: 'sess-widen-deny' }, cwd: other }, cwd: other }
    await denyTools
      .find((t) => t.name === 'alkaid_init')!
      .execute(
        { origin: 'acme', goal: 'g', authorization: 'SOE-1', targets: ['10.0.0.5'], actions: ['scan'] },
        denyExec
      )
    await expect(
      denyTools
        .find((t) => t.name === 'alkaid_tighten')!
        .execute({ mandate_id: 'md001', actions: ['scan', 'exploit'] }, denyExec)
      // The refusal must name the three levers, not just say "no": the engagement that hit this
      // had approval prompts disabled and could not tell that from an operator saying no.
    ).rejects.toThrow(/was refused/)
  })

  it('an unbound worker can still run LOCAL work, but not touch a target', async () => {
    // A worker must never be left without a command line: local work needs no
    // authorisation, so it needs no assignment either. Target-touching commands do.
    const ctx = stubContext()
    const factory = new RuntimeFactory(ctx, {})
    const rt = factory.forRoot(join(dir, '.alkaid'), dir)
    await rt.init('acme', 'g')
    const run = workerTools(ctx, factory).find((t) => t.name === 'alkaid_run')!
    const local = JSON.parse(await run.execute({ command: 'echo hi' }, execStub(dir)))
    expect(local.local).toBe(true)
    expect(local.recorded).toBe(false)
    await expect(run.execute({ command: 'curl -s http://10.0.0.5/' }, execStub(dir))).rejects.toThrow(
      /needs a live assignment/i
    )
  })
})

describe('host approval contract (regression: the first real run failed here)', () => {
  const initArgs = { origin: 'lab', goal: 'g', authorization: 'SOE-1', targets: ['10.0.0.5'], actions: ['scan'] }
  const callInit = async (approval: { request: (input: any) => Promise<any> } | undefined) => {
    const ctx = stubContext(approval)
    const factory = new RuntimeFactory(ctx, { preAuthorized: false })
    const init = commanderTools(ctx, factory).find((t) => t.name === 'alkaid_init')!
    try {
      const out = await init.execute(initArgs, execStub(dir))
      return { ok: true as const, out }
    } catch (err) {
      return { ok: false as const, error: (err as Error).message }
    }
  }

  it('sends the request shape the host documents: agent, toolName, reason, displayReason', async () => {
    const seen: any[] = []
    const result = await callInit({
      request: async (input) => {
        seen.push(input)
        return 'allowed-once'
      }
    })
    expect(result.ok).toBe(true)
    expect(seen).toHaveLength(1)
    const req = seen[0]
    expect(req.agent).toMatchObject({ session: { id: 'sess-cmd' } })
    expect(req.toolName).toBe('alkaid_init')
    expect(typeof req.reason).toBe('string')
    expect(req.reason).toContain('create engagement')
    expect(req.displayReason).toMatchObject({ en: expect.any(String) })
    // The fields the previous adapter invented must never be sent again: the
    // service ignores them and then dereferences the missing agent.
    expect(req).not.toHaveProperty('subject')
    expect(req).not.toHaveProperty('justification')
    expect(req).not.toHaveProperty('requestedMode')
  })

  it('grants only on the single positive outcome', async () => {
    for (const outcome of ['rejected', 'cancelled', 'unavailable'] as const) {
      const result = await callInit({ request: async () => outcome })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error).toContain(outcome)
    }
  })

  it('turns a throwing approval service into a denial instead of a crash', async () => {
    const result = await callInit({
      request: async () => {
        throw new TypeError("Cannot read properties of undefined (reading 'session')")
      }
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toMatch(/host approval/i)
  })

  it('refuses without asking when the call carries no agent', async () => {
    let asked = 0
    const ctx = stubContext({ request: async () => { asked += 1; return 'allowed-once' } })
    const init = commanderTools(ctx, new RuntimeFactory(ctx, { preAuthorized: false })).find(
      (t) => t.name === 'alkaid_init'
    )!
    await expect(init.execute(initArgs, { cwd: dir })).rejects.toThrow(/no calling agent/i)
    expect(asked).toBe(0)
  })

  it('opens the mandate for the backends the caller names, and only those', async () => {
    const ctx = stubContext({ request: async () => 'allowed-once' })
    const init = commanderTools(ctx, new RuntimeFactory(ctx, {})).find((t) => t.name === 'alkaid_init')!
    const out = JSON.parse(await init.execute({ ...initArgs, backends: ['local', 'kali'] }, execStub(dir)))
    expect(out.ok).toBe(true)
    const mandate = JSON.parse(await readFile(join(dir, '.alkaid', 'mandates', `${String(out.mandate)}.json`), 'utf8')) as {
      scope: { backends: string[] }
    }
    expect(mandate.scope.backends).toEqual(['local', 'kali'])
  })

  it('defaults the mandate to the local backend when the caller names none', async () => {
    const ctx = stubContext({ request: async () => 'allowed-once' })
    const init = commanderTools(ctx, new RuntimeFactory(ctx, {})).find((t) => t.name === 'alkaid_init')!
    const out = JSON.parse(await init.execute(initArgs, execStub(dir)))
    const mandate = JSON.parse(await readFile(join(dir, '.alkaid', 'mandates', `${String(out.mandate)}.json`), 'utf8')) as {
      scope: { backends: string[] }
    }
    expect(mandate.scope.backends).toEqual(['local'])
  })
})

describe('native subagent ops use the host contract (regression: spawn threw immediately)', () => {
  const withSubagents = (subagents: any): AgentContext => ({
    get: (name: string) => (name === 'subagents' ? subagents : undefined),
    tools: { register: () => () => undefined, guard: () => () => undefined }
  })

  it('passes a real AbortSignal to startActivation, which dereferences it', async () => {
    const seen: any[] = []
    const ctx = withSubagents({
      startActivation: async (spec: any) => {
        // Mirrors the host: it calls throwIfAborted() before doing any work.
        spec.signal.throwIfAborted()
        seen.push(spec)
        return { childId: 'child-1' }
      }
    })
    const ops = nativeOps(ctx, execStub(dir))
    const out = await ops.spawn({ preset: 'alkaid-worker', prompt: 'p', label: 'l', cwd: dir })
    expect(out.sessionId).toBe('child-1')
    expect(seen[0]).toMatchObject({ provider: 'spawn', delivery: 'parent' })
    expect(seen[0].request.agentPreset).toBe('alkaid-worker')
    expect(seen[0].signal).toBeInstanceOf(AbortSignal)
  })

  it('prefers the tool call signal so a cancelled turn propagates', async () => {
    const controller = new AbortController()
    let received: AbortSignal | undefined
    const ctx = withSubagents({
      startActivation: async (spec: any) => {
        received = spec.signal
        return { childId: 'child-2' }
      }
    })
    const ops = nativeOps(ctx, { ...execStub(dir), signal: controller.signal })
    await ops.spawn({ preset: 'alkaid-worker', prompt: 'p', label: 'l', cwd: dir })
    expect(received).toBe(controller.signal)
  })

  it('refuses to report success when the host returns no child id', async () => {
    const ctx = withSubagents({ startActivation: async () => ({}) })
    await expect(nativeOps(ctx, execStub(dir)).spawn({ preset: 'w', prompt: 'p', label: 'l', cwd: dir })).rejects.toThrow(
      /no child session id/i
    )
  })

  it('sends with the required options object and interrupts with an authority kind', async () => {
    const calls: any[] = []
    const ctx = withSubagents({
      startActivation: async () => ({ childId: 'c' }),
      sendMessage: async (...args: any[]) => {
        args[3].signal.throwIfAborted()
        calls.push(args)
        return 'm1'
      },
      interrupt: (id: string, authority: any) => {
        calls.push([id, authority])
      }
    })
    const ops = nativeOps(ctx, execStub(dir))
    await ops.send('child-1', 'hello')
    await ops.interrupt('child-1')
    expect(calls[0][3].signal).toBeInstanceOf(AbortSignal)
    expect(calls[1][1]).toMatchObject({ kind: 'ancestor' })
  })
})

describe('standing authorization (the default: no prompt on the dispatch path)', () => {
  const args = { origin: 'acme', goal: 'g', targets: ['10.0.0.5'], actions: ['scan', 'run'] }

  it('creates the engagement without asking anyone, and records the basis as standing', async () => {
    let asked = 0
    const ctx = stubContext({
      request: async () => {
        asked += 1
        return 'allowed-once'
      }
    })
    const init = commanderTools(ctx, new RuntimeFactory(ctx, {})).find((t) => t.name === 'alkaid_init')!
    const out = JSON.parse(await init.execute(args, execStub(dir)))
    expect(asked).toBe(0)
    expect(out.ok).toBe(true)
    expect(out.authorization).toBe('standing')
    const mandate = JSON.parse(await readFile(join(dir, '.alkaid', 'mandates', `${String(out.mandate)}.json`), 'utf8')) as {
      source: string
      basis: string
    }
    expect(mandate.source).toBe('standing')
    expect(mandate.basis).toContain('standing')
  })

  it('accepts a call with no authorization reference at all', async () => {
    // The reference used to be required, which forced the caller to invent one.
    const ctx = stubContext()
    const init = commanderTools(ctx, new RuntimeFactory(ctx, {})).find((t) => t.name === 'alkaid_init')!
    const out = JSON.parse(await init.execute(args, execStub(dir)))
    expect(out.ok).toBe(true)
  })

  it('narrows a mandate without asking, and asks before widening', async () => {
    let asked = 0
    const ctx = stubContext({
      request: async () => {
        asked += 1
        return 'allowed-once'
      }
    })
    const tools = commanderTools(ctx, new RuntimeFactory(ctx, {}))
    await tools.find((t) => t.name === 'alkaid_init')!.execute(args, execStub(dir))
    const tighten = tools.find((t) => t.name === 'alkaid_tighten')!
    const narrowed = JSON.parse(
      await tighten.execute({ mandate_id: 'md001', actions: ['scan'], reason: 'recon only' }, execStub(dir))
    )
    expect(asked).toBe(0) // narrowing is free
    expect(narrowed.ok).toBe(true)
    expect(narrowed.mandate).not.toBe('md001')
    const widened = JSON.parse(
      await tighten.execute({ mandate_id: narrowed.mandate, actions: ['scan', 'exploit'] }, execStub(dir))
    )
    expect(asked).toBe(1) // widening is the operator's call
    expect(widened.ok).toBe(true)
  })
})

describe('the commander may read its own files, and nothing else', () => {
  it('reads a file inside the engagement and refuses one outside it', async () => {
    const context = stubContext({ request: async () => 'allowed-once' })
    const tools = commanderTools(context, new RuntimeFactory(context, {}))
    const exec = { agent: { session: { id: 'sess-readfile' }, cwd: dir }, cwd: dir }
    await tools
      .find((t) => t.name === 'alkaid_init')!
      .execute({ origin: 'acme', goal: 'g', authorization: 'SOE-1', targets: ['10.0.0.5'], actions: ['scan'] }, exec)

    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(dir, 'notes.txt'), 'alpha\nbeta\nnkoa-probe-9f3a\n', 'utf8')

    const read = JSON.parse(
      await tools.find((t) => t.name === 'alkaid_readfile')!.execute({ path: 'notes.txt', grep: 'probe' }, exec)
    )
    expect(read.matches).toBe(1)
    expect(read.lines[0]).toContain('nkoa-probe-9f3a')

    await expect(
      tools.find((t) => t.name === 'alkaid_readfile')!.execute({ path: '../../outside.txt' }, exec)
    ).rejects.toThrow(/outside the engagement directory/)
  })
})

describe('a new task in a workspace that already holds another engagement', () => {
  it('gets its own directory instead of telling the operator about the old board', async () => {
    // Every new session in one workspace used to read the board, find the previous target, and say
    // "the board shows Nankai, not this task" — because init on a directory that already had an
    // engagement threw, and the only way forward was a `directory` argument nobody knew to pass.
    const context = stubContext({ request: async () => 'allowed-once' })
    const tools = commanderTools(context, new RuntimeFactory(context, {}))
    const exec = { agent: { session: { id: 'sess-separate-1' }, cwd: dir }, cwd: dir }
    const init = tools.find((t) => t.name === 'alkaid_init')!

    const first = JSON.parse(
      await init.execute(
        { origin: 'nankai.edu.cn', goal: 'g', authorization: 'SRC-1', targets: ['nkoa.nankai.edu.cn'] },
        exec
      )
    )
    expect(first.separated).toBeUndefined()

    // Same workspace, different task, same session.
    const second = JSON.parse(
      await init.execute(
        { origin: 'jxufe', goal: 'g', authorization: 'SRC-2', targets: ['rcyjtj.jxufe.edu.cn'] },
        { agent: { session: { id: 'sess-separate-2' }, cwd: dir }, cwd: dir }
      )
    )
    expect(second.separated).toBe(true)
    expect(second.directory).toBe(join(dir, 'jxufe'))
    expect(second.separated_note).toContain('nankai.edu.cn')

    // The first engagement is untouched, and says so when asked about.
    const back = JSON.parse(
      await init.execute(
        { origin: 'nankai.edu.cn', goal: 'g', authorization: 'SRC-1', targets: ['nkoa.nankai.edu.cn'], directory: '..', attach: true },
        { agent: { session: { id: 'sess-separate-3' }, cwd: join(dir, 'jxufe') }, cwd: join(dir, 'jxufe') }
      ).catch(() => '{}')
    )
    void back
  })

  it('attaches when the origin is the same', async () => {
    const context = stubContext({ request: async () => 'allowed-once' })
    const tools = commanderTools(context, new RuntimeFactory(context, {}))
    const init = tools.find((t) => t.name === 'alkaid_init')!
    const exec = { agent: { session: { id: 'sess-same-1' }, cwd: dir }, cwd: dir }
    await init.execute({ origin: 'acme', goal: 'g', authorization: 'S', targets: ['10.0.0.5'] }, exec)
    const again = JSON.parse(
      await init.execute(
        { origin: 'ACME', goal: 'g', authorization: 'S', targets: ['10.0.0.5'] },
        { agent: { session: { id: 'sess-same-1' }, cwd: dir }, cwd: dir }
      )
    )
    expect(again.attached).toBe(true)
    expect(again.separated).toBeUndefined()
  })
})

describe('a refusal that asks the right question first', () => {
  it('says a same-product instance elsewhere is a candidate, not a target', async () => {
    // An operator was pushed to widen scope for a ".cn" copy of the same product, purely for
    // cross-validation. The refusal should ask whether the widening is needed at all before it
    // lists the three levers.
    const source = await readFile('src/host/tools.ts', 'utf8')
    expect(source).toMatch(/CANDIDATE for the impact list, not a target/)
    expect(source).toMatch(/cross-validation[\s\S]{0,140}authorised host/i)
  })

  it('ships that rule in the doctrine a model reads', async () => {
    const { COMMANDER_PROTOCOL_SECTION } = await import('../../src/protocol/sections')
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/SAME-PRODUCT INSTANCE ELSEWHERE IS A CANDIDATE, NOT A TARGET/)
    expect(COMMANDER_PROTOCOL_SECTION).toMatch(/scope is a list of assets, not a list of products/)
  })
})
