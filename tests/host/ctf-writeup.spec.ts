import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AlkaidRuntime, rootFor, type NativeOps } from '../../src/host/runtime'
import { ctfCommanderTools } from '../../src/host/tools-ctf'
import { RuntimeFactory } from '../../src/host/tools'

// A CTF result without a writeup is unfinished work. The writeup is assembled from the graph —
// deterministically, after the fact — so it cannot misremember and costs nothing to produce.

let dir: string
let runtime: AlkaidRuntime
let tools: ReturnType<typeof ctfCommanderTools>
const call = async (name: string, args: Record<string, unknown>) => {
  const found = tools.find((t) => t.name === name)
  if (found === undefined) throw new Error(`missing ${name}`)
  return JSON.parse(await found.execute(args, { agent: { session: { id: 's' } }, cwd: dir }))
}
const ops = (): NativeOps => ({
  spawn: async () => ({ sessionId: 'w' }),
  send: async () => undefined,
  interrupt: async () => undefined
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-wp-'))
  runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
  await runtime.init('cup', 'solve', 'CTF: cup')
  await runtime.engine.createMandate({
    policy_version: 'v1',
    scope: { targets: ['*'], actions: ['scan', 'read', 'run', 'probe', 'write', 'exploit', 'submit'], backends: ['local'] },
    strength: 'read',
    source: 'user',
    basis: 'ctf'
  })
  const ctx = { get: () => runtime } as never
  tools = ctfCommanderTools(ctx, { get: () => runtime } as unknown as RuntimeFactory, {})
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

describe('the writeup is built from the record', () => {
  it('writes metadata, timeline, dead ends, ledger and flag, and names its gaps', async () => {
    const created = await call('ctf_challenge', {
      title: 'vault 8090',
      category: 'web',
      points: 500,
      solves: 55,
      flag_format: 'flag{...}'
    })
    const id = created.challenge.id
    const [intent] = await runtime.reason([{ description: `solve ${id}`, from: ['goal'] }])
    await runtime.engine.upsertChallenge({ title: 'vault 8090', intent_id: intent!.id })
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'look' }, ops())

    // A dead end with coverage, then the correction that supersedes it.
    const first = await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'progress',
      text: 'checked the usual ports',
      facts: [{ title: 'vault 未部署', summary: 'nothing on 80/443/3000', coverage: '三个端口，对照 22 开' }]
    })
    await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'ready',
      text: 'found it on 8090',
      facts: [
        {
          title: 'vault 在 8090',
          summary: 'FLAG{real}',
          doc: '$ curl http://172.16.1.2:8090/\nFLAG{real}',
          coverage: '1-20000 全扫，对照 80',
          supersedes: first.fact_ids
        }
      ]
    })
    await call('ctf_flag', {
      challenge_id: id,
      flag: 'FLAG{real}',
      verdict: 'accepted',
      attempt_limit: 3
    })

    const out = await call('ctf_writeup', { challenge_id: id })
    expect(out.ok).toBe(true)
    const path = out.written[0].path as string
    const md = await readFile(path, 'utf8')
    expect(md).toContain('# vault 8090')
    expect(md).toContain('## 时间线')
    expect(md).toContain('## 死路与修正')
    expect(md).toContain('vault 未部署')
    expect(md).toContain('被推翻')
    expect(md).toContain('1-20000 全扫')
    expect(md).toContain('FLAG{real}')
    expect(md).toContain('| 1 |')
    expect(md).toContain('attempts_sent: 1')
    // The dead-end fact carries no command, so the writeup names that step as unreproducible —
    // an honest gap, not a silent omission.
    expect(out.written[0].gaps.join(' ')).toMatch(/没有记录命令与输出/)
  })

  it('says what it cannot say when the graph is thin', async () => {
    const created = await call('ctf_challenge', { title: 'thin', category: 'misc', points: 100 })
    const id = created.challenge.id
    const out = await call('ctf_writeup', { challenge_id: id })
    expect(out.written[0].gaps.length).toBeGreaterThan(0)
    const md = await readFile(out.written[0].path as string, 'utf8')
    expect(md).toContain('## 尚未写清的部分')
    expect(md).toContain('没有锚到这道题的事实')
  })
})

describe('the board knows which solves are still bare', () => {
  it('lists solved challenges that have no writeup file yet', async () => {
    const created = await call('ctf_challenge', { title: 'solved but unwritten', category: 'misc', points: 100 })
    await call('ctf_challenge', { title: 'open one', category: 'misc', points: 100 })
    await runtime.engine.upsertChallenge({ title: 'solved but unwritten', status: 'solved', flag: 'flag{a}' })
    const before = await runtime.board()
    expect(before.writeups.solved).toBe(1)
    expect(before.writeups.missing).toEqual([created.challenge.id])

    await call('ctf_writeup', { challenge_id: created.challenge.id })
    const after = await runtime.board()
    expect(after.writeups.written).toEqual([created.challenge.id])
    expect(after.writeups.missing).toEqual([])
  })
})

describe('a writeup is a reproduction, not a summary', () => {
  it('renders numbered steps with the real command and its output', async () => {
    const created = await call('ctf_challenge', {
      title: 'vault on 8090',
      category: 'web',
      points: 500,
      target: 'http://172.16.1.2:8090'
    })
    const id = created.challenge.id
    const [intent] = await runtime.reason([{ description: `solve ${id}`, from: ['goal'] }])
    await runtime.engine.upsertChallenge({ title: 'vault on 8090', intent_id: intent!.id })
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, ops())

    const first = await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'progress',
      text: 'scanned',
      facts: [{ title: 'vault 未部署', summary: '80/443 无响应', coverage: '3 个端口，对照 22' }]
    })
    await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'ready',
      text: 'found it',
      facts: [
        {
          title: 'vault 在 8090',
          summary: 'GET / 返回 FLAG{real}',
          coverage: '1-20000 全扫，对照 80',
          supersedes: first.fact_ids,
          doc: '$ curl -s http://172.16.1.2:8090/\n<h1>Vault</h1>\nFLAG{real}\n\n$ curl -s -X POST http://172.16.1.2:8090/unlock -d key=abc\nunlocked'
        }
      ]
    })
    await call('ctf_flag', { challenge_id: id, flag: 'FLAG{real}', verdict: 'accepted' })

    const out = await call('ctf_writeup', { challenge_id: id })
    const md = await readFile(out.written[0].path as string, 'utf8')

    expect(md).toContain('## 复现前置')
    expect(md).toContain('**入口**：`http://172.16.1.2:8090`')
    expect(md).toContain('## 复现步骤')
    expect(md).toContain('### 步骤 1 — vault 在 8090')
    expect(md).toContain('**命令 1.1**')
    expect(md).toContain('$ curl -s http://172.16.1.2:8090/')
    expect(md).toContain('FLAG{real}')
    expect(md).toContain('**命令 1.2**')
    expect(md).toContain('unlocked')
    expect(md).toContain('**用到的工具**：curl')
    expect(md).toContain('## 复现检查')
    // The dead-end fact had no command, so it is excluded from the steps and named as a gap.
    expect(out.written[0].gaps.join(' ')).toMatch(/没有记录命令与输出/)
  })

  it('says the flow is unreproducible when there is no command anywhere', async () => {
    const created = await call('ctf_challenge', { title: 'bare claim', category: 'misc', points: 100 })
    const id = created.challenge.id
    const [intent] = await runtime.reason([{ description: `solve ${id}`, from: ['goal'] }])
    await runtime.engine.upsertChallenge({ title: 'bare claim', intent_id: intent!.id })
    const dispatched = await runtime.dispatch({ intent_id: intent!.id, mandate_id: 'md001', brief: 'go' }, ops())
    await runtime.report({
      assignment_id: dispatched.assignment.id,
      kind: 'ready',
      text: 'solved it',
      facts: [{ title: '拿到了 flag', summary: 'FLAG{abc}' }]
    })
    const out = await call('ctf_writeup', { challenge_id: id })
    expect(out.written[0].gaps.join(' ')).toMatch(/没有记录命令与输出|无法复现/)
    const md = await readFile(out.written[0].path as string, 'utf8')
    expect(md).toContain('没有可复现的步骤')
  })
})
