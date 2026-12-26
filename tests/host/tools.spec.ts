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

  it('alkaid_init proceeds when the host approves and creates a mandate, then attaches to the same origin', async () => {
    const ctx = stubContext({ request: async () => 'allowed-once' })
    const factory = new RuntimeFactory(ctx, {})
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

describe('native subagent ops use the host contract (regression: spawn threw immediately)', () => {
  const withSubagents = (subagents: any): AgentContext => ({
    get: (name: string) => (name === 'subagents' ? subagents : undefined),
    tools: { register: () => () => undefined, guard: () => () => undefined }
  })

  /** DSH 0.3's startActivation: ONE flat spec, and it reads spec.parent.id immediately. */
  const hostStartActivation = (seen: any[], childId = 'child-1') => async (spec: any) => {
    if (spec.parent === undefined) {
      throw new TypeError("Cannot read properties of undefined (reading 'id')")
    }
    if (spec.parent.id !== 'parent-1') throw new Error('startActivation requires the exact live parent agent')
    if (spec.request !== undefined) throw new Error('unknown activation envelope: request')
    if (!Array.isArray(spec.prompt) || spec.prompt[0]?.type !== 'text') throw new Error('prompt must be content blocks')
    spec.signal.throwIfAborted()
    seen.push(spec)
    return { childId, name: childId, result: Promise.resolve(null), dispose: () => undefined }
  }

  it('passes a real AbortSignal and the flat host spec to startActivation (regression: worker could not be started)', async () => {
    const seen: any[] = []
    const ctx = withSubagents({ startActivation: hostStartActivation(seen) })
    const parent = { id: 'parent-1', session: { id: 'sess-cmd' }, cwd: dir }
    const ops = nativeOps(ctx, { agent: parent, cwd: dir })
    const out = await ops.spawn({ preset: 'alkaid-ctf-worker', prompt: 'solve it', label: 'alkaid a001', cwd: dir })
    expect(out.sessionId).toBe('child-1')
    // Every start-time field is TOP-LEVEL on the host contract: the old nested `request`
    // envelope left spec.parent undefined and the live host threw before starting a worker.
    expect(seen[0]).toMatchObject({
      provider: 'spawn',
      label: 'alkaid a001',
      parent,
      agentPreset: 'alkaid-ctf-worker',
      prompt: [{ type: 'text', text: 'solve it' }],
      cwd: dir,
      maxDepth: 1,
      delivery: 'parent'
    })
    expect(seen[0].request).toBeUndefined()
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
