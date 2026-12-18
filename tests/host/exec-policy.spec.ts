import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor, type NativeOps } from '../../src/host/runtime'
import { classifyCommand } from '../../src/exec/backend'

let dir: string
let runtime: AlkaidRuntime
const ops: NativeOps = {
  spawn: async () => ({ sessionId: 'sess-w' }),
  send: async () => undefined,
  interrupt: async () => undefined
}

async function fresh() {
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('acme', 'g', 'SOE-1')
}

async function assignment(actions: string[], strength: 'read' | 'exploit' = 'read') {
  const mandate = await runtime.engine.createMandate({
    policy_version: 'v1',
    scope: { targets: ['10.0.0.5'], actions, backends: ['local'] },
    strength,
    source: 'user',
    basis: 'SOE-1'
  })
  const [intent] = await runtime.reason([{ description: 'work', from: ['goal'] }])
  const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: mandate.id, brief: 'do it' }, ops)
  return dispatched.assignment.id
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-exec-'))
})
afterEach(async () => {
  await new Promise((r) => setTimeout(r, 250))
  await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 })
})

describe('P6 local execution policy', () => {
  it('classifies commands deterministically and defaults unknown to confirm', () => {
    expect(classifyCommand('nmap -sV 10.0.0.5').action).toBe('scan')
    expect(classifyCommand('nmap -sV 10.0.0.5').requires_confirm).toBe(false)
    expect(classifyCommand('curl http://10.0.0.5/').action).toBe('fetch')
    expect(classifyCommand('sqlmap -u http://10.0.0.5').requires_confirm).toBe(true)
    expect(classifyCommand('some-unknown-binary --flag').action).toBe('unknown')
    expect(classifyCommand('some-unknown-binary --flag').requires_confirm).toBe(true)
  })

  it('refuses an action outside the mandate before any process starts', async () => {
    await fresh()
    const id = await assignment(['scan'])
    // A credential action is outside a scan-only mandate: refused before any process starts.
    await expect(runtime.execStart({ assignment_id: id, command: 'hydra -l root 10.0.0.5' })).rejects.toThrow(
      /authorization denied/
    )
    expect(await runtime.engine.listExecutions()).toHaveLength(0)
  })

  it('refuses a command aimed outside the mandate before any process starts', async () => {
    await fresh()
    const id = await assignment(['scan', 'read'])
    await expect(runtime.execStart({ assignment_id: id, command: 'nmap -sT -p 80 10.0.0.9' })).rejects.toThrow(
      /target "10\.0\.0\.9" is outside mandate scope/i
    )
    expect(await runtime.engine.listExecutions()).toHaveLength(0)
  })

  it('allows a command whose only endpoint is inside the mandate', async () => {
    await fresh()
    const id = await assignment(['scan', 'read'])
    const started = await runtime.execStart({ assignment_id: id, command: 'echo probing 10.0.0.5' })
    expect(started.execution_id).toBeTruthy()
  })

  it('does not treat a generic run mandate as a wildcard for writes', async () => {
    // `run` covers read/scan/fetch only. Before this rule the runtime retried a
    // refused action as `run`, so a mandate naming just `run` let `rm` through.
    await fresh()
    const id = await assignment(['run'])
    await expect(
      runtime.execStart({ assignment_id: id, command: 'curl -X POST http://10.0.0.5/upload -d @f.bin' })
    ).rejects.toThrow(/authorization denied/i)
  })

  it('records the command that produced each execution', async () => {
    await fresh()
    const id = await assignment(['read'])
    await runtime.execStart({ assignment_id: id, command: 'echo alkaid-recorded' })
    const executions = await runtime.engine.listExecutions()
    expect(executions).toHaveLength(1)
    expect(executions[0]?.command).toBe('echo alkaid-recorded')
    const view = await runtime.workers()
    expect(view.executions[0]?.command).toBe('echo alkaid-recorded')
  })

  it('runs a read command asynchronously, then reports its exit status', async () => {
    await fresh()
    const id = await assignment(['read'])
    const started = await runtime.execStart({ assignment_id: id, command: 'echo alkaid-exec-ok' })
    expect(started.execution_id).toBe('x001')
    // Local tooling touches no target, so it is its own class and needs no action grant.
    expect(started.classification.action).toBe('local')

    // Poll with a deadline rather than a fixed iteration count: under a loaded CI run the
    // child can take longer than 2s to exit, and a flaky test here hides real regressions.
    const deadline = Date.now() + 15_000
    let out = await runtime.execOutput(started.execution_id)
    let text = out.chunk
    while (out.status === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50))
      out = await runtime.execOutput(started.execution_id)
      text += out.chunk
    }
    expect(text).toContain('alkaid-exec-ok')
    expect(['done', 'failed']).toContain(out.status)
    expect(out.cursor).toBeGreaterThan(0)
  })

  it('stop terminates a long-running execution and records it as stopped', async () => {
    await fresh()
    const id = await assignment(['run'])
    const started = await runtime.execStart({
      assignment_id: id,
      command: 'ping -n 30 127.0.0.1'
    })
    const stopped = await runtime.execStop(started.execution_id)
    expect(stopped.status).toBe('stopped')
    await new Promise((r) => setTimeout(r, 300))
    const after = await runtime.execOutput(started.execution_id)
    expect(after.status === 'stopped' || after.status === 'failed' || after.status === 'done').toBe(true)
  })

  it('redacts credential-shaped output before it reaches a tool result', async () => {
    await fresh()
    const id = await assignment(['run', 'read'])
    const started = await runtime.execStart({
      assignment_id: id,
      command: 'echo "token=abcdef123456"'
    })
    let out = await runtime.execOutput(started.execution_id)
    for (let i = 0; i < 40 && !out.chunk.includes('token'); i += 1) {
      await new Promise((r) => setTimeout(r, 50))
      out = await runtime.execOutput(started.execution_id)
    }
    expect(out.chunk).not.toContain('abcdef123456')
    expect(out.chunk).toContain('[redacted]')
  })

  it('a write-class command inside the mandate runs and records confirmed_by standing', async () => {
    await fresh()
    const id = await assignment(['run', 'write'])
    const started = await runtime.execStart({
      assignment_id: id,
      command: 'curl -s -X POST http://10.0.0.5/upload -d @f.bin'
    })
    expect(started.confirmed_by).toBe('standing')
    let out = await runtime.execOutput(started.execution_id)
    for (let i = 0; i < 40 && out.status === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 50))
      out = await runtime.execOutput(started.execution_id)
    }
    expect(['done', 'failed']).toContain(out.status)
  })

  it('still refuses an action outside the mandate', async () => {
    // The mandate check is the line that separates "in scope" from "anything goes".
    await fresh()
    const id = await assignment(['scan'])
    await expect(
      runtime.execStart({ assignment_id: id, command: 'hydra -l root 10.0.0.5 ssh' })
    ).rejects.toThrow(/authorization denied/)

    // And the target scope holds independently of the action class.
    await expect(
      runtime.execStart({ assignment_id: id, command: 'nmap -sT -p 80 10.0.0.9' })
    ).rejects.toThrow(/outside mandate scope|authorization denied/i)
  })
})
