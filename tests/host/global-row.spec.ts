import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../src/index'
import { AlkaidRuntime, rootFor } from '../../src/host/runtime'

// DSH 0.3 changed the `subagent/end` listener contract to ONE argument
// (SubagentRunEndInfo, carrying `parentSessionId`). The old handler read the parent
// agent from a second argument that is no longer passed: it fell back to
// process.cwd(), found no `.alkaid/`, and never woke the commander. These tests pin
// the new contract and the wake message shape.

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-global-row-'))
  const rt = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await rt.init('cup', 'solve', 'CTF')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

const waitFor = async (cond: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
}

function harness(options: { live: boolean }) {
  const woken: any[] = []
  const liveSession = { id: 'cmd-1', header: { cwd: dir } }
  const agent = {
    session: liveSession,
    followup(message: any) {
      woken.push(message)
    }
  }
  let listener: ((payload: any, legacyParent?: any) => void) | undefined
  const ctx = {
    on(name: string, fn: any) {
      if (name === 'subagent/end') listener = fn
    },
    logger: { warn: () => undefined },
    get(name: string) {
      if (name === 'sessions') {
        return {
          get: (id: string) => (options.live && id === 'cmd-1' ? liveSession : undefined),
          flush: async () => true
        }
      }
      if (name === 'sessionController') {
        return {
          resolveAgent: async (id: string) => (id === 'cmd-1' ? { agent } : { error: new Error('not found') })
        }
      }
      if (name === 'workingDirectory') return { get: (session: any) => (session === liveSession ? dir : undefined) }
      if (name === 'sessionPersistence') return { stat: async (id: string) => (id === 'cmd-1' ? { header: { cwd: dir } } : undefined) }
      if (name === 'subagents') return { interrupt: async () => undefined }
      return undefined
    }
  }
  apply(ctx)
  return { listener: listener!, woken }
}

describe('global row: subagent/end on DSH 0.3', () => {
  it('resolves the commander from parentSessionId (one-argument event) and wakes it', async () => {
    const { listener, woken } = harness({ live: true })
    listener({
      id: 'worker-1',
      stopReason: 'completed',
      parentSessionId: 'cmd-1',
      lastAssistantMessage: [{ type: 'text', text: 'worker finished' }]
    })
    await waitFor(() => woken.length > 0)
    expect(woken).toHaveLength(1)
    // The wake message is a complete host message: stable id + user role + text block.
    expect(typeof woken[0].id).toBe('string')
    expect(woken[0].id.length).toBeGreaterThan(10)
    expect(woken[0].role).toBe('user')
    expect(woken[0].content[0].text).toContain('<alkaid-wakeup>')
  })

  it('finds the engagement from the persisted header cwd when the commander session is closed', async () => {
    const { listener, woken } = harness({ live: false })
    listener({ id: 'worker-2', stopReason: 'completed', parentSessionId: 'cmd-1', lastAssistantMessage: [{ type: 'text', text: 'done' }] })
    await waitFor(() => woken.length > 0)
    expect(woken).toHaveLength(1)
    expect(woken[0].content[0].text).toContain('<alkaid-wakeup>')
  })

  it('still accepts the legacy second parent argument', async () => {
    const { listener, woken } = harness({ live: true })
    const legacyParent = { session: { id: 'cmd-1' } }
    listener({ id: 'worker-3', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'done' }] }, legacyParent)
    await waitFor(() => woken.length > 0)
    expect(woken).toHaveLength(1)
  })
})
