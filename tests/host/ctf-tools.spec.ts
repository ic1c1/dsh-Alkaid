import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ctfEnabledOf } from '../../src/host/config'
import { ctfCorpora, ctfToolCommand, listDicts, searchKb, CTF_TOOLS } from '../../src/host/ctf'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-ctf-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 8 })
})

describe('CTF mode is a mode, not a second plugin', () => {
  it('is on by default: CTF is the only mode this plugin ships', () => {
    expect(ctfEnabledOf(undefined)).toBe(true)
    expect(ctfEnabledOf({})).toBe(true)
    expect(ctfEnabledOf({ ctf: {} })).toBe(true)
    expect(ctfEnabledOf({ ctf: { enabled: true } })).toBe(true)
    // An explicit `enabled: false` is the only way to turn it off (for a disruptive debug row).
    expect(ctfEnabledOf({ ctf: { enabled: false } })).toBe(false)
  })

  it('finds the corpora that ship with the plugin', () => {
    const roots = ctfCorpora({ DSH_HOME: join(dir, 'home') } as NodeJS.ProcessEnv)
    expect(roots.doctrine).toMatch(/doctrine-ctf$/)
    expect(roots.dicts).toMatch(/dicts$/)
    // The writeup collection is installed locally and is NOT redistributed with the plugin.
    expect(roots.kb === null || typeof roots.kb === 'string').toBe(true)
  })
})

describe('just-in-time knowledge retrieval', () => {
  it('returns hit lines, not whole files, and caps the result', async () => {
    const corpus = join(dir, 'corpus')
    await mkdir(corpus, { recursive: true })
    await writeFile(join(corpus, 'a.md'), '# tcache poisoning\nfree twice into tcache, write fd\nmore\n', 'utf8')
    await writeFile(join(corpus, 'b.md'), '# unrelated\nnothing here\n', 'utf8')
    const result = searchKb([corpus], 'tcache')
    expect(result.scanned).toBe(2)
    expect(result.hits).toHaveLength(2)
    expect(result.hits[0]?.text).toMatch(/tcache poisoning/)
    expect(result.hits[1]?.line).toBe(2)
  })

  it('says nothing rather than guessing when the corpus is missing', () => {
    const result = searchKb([null], 'anything')
    expect(result.hits).toEqual([])
    expect(result.scanned).toBe(0)
  })
})

describe('dictionaries and tool bridge', () => {
  it('reads the shipped manifest shape', async () => {
    const dictRoot = join(dir, 'dicts')
    await mkdir(join(dictRoot, 'passwords'), { recursive: true })
    await writeFile(join(dictRoot, 'passwords', 'top.txt'), 'a\nb\n', 'utf8')
    await writeFile(
      join(dictRoot, 'manifest.json'),
      JSON.stringify({ files: [{ name: 'passwords/top.txt', category: 'passwords', lines: 2 }] }),
      'utf8'
    )
    const dicts = listDicts(dictRoot)
    expect(dicts).toHaveLength(1)
    expect(dicts[0]?.name).toBe('passwords/top.txt')
    expect(dicts[0]?.bytes).toBeGreaterThan(0)
  })

  it('refuses a tool outside the whitelist instead of running it', () => {
    expect(Object.keys(CTF_TOOLS)).toContain('decode')
    expect(() => ctfToolCommand('rm-rf', [], { cwd: dir })).toThrow(/unknown ctf tool/)
  })

  it('quotes arguments and pins UTF-8 so a flag cannot be mangled by the console', () => {
    const command = ctfToolCommand('decode', ['flag{a b}'], { cwd: 'C:\\work' })
    expect(command).toContain('PYTHONIOENCODING=utf-8')
    expect(command).toContain('"flag{a b}"')
    expect(command).toMatch(/decode\.mjs/)
  })
})


describe('Des-CTF-Knowledge: the principle-first corpus', () => {
  it('ships the index, nodes and relation graph and health-checks them', { timeout: 30_000 }, async () => {
    const { PrincipleKnowledge } = await import('../../src/host/knowledge')
    const kn = new PrincipleKnowledge(ctfCorpora().knowledge ?? '')
    const health = kn.health()
    expect(health.present).toBe(true)
    expect(health.nodes).toBe(2511)
    expect(health.families).toBe(76)
    expect(health.relations).toBe(13165)
  })

  it('searches by Chinese mechanism words, returns fields, reads a node and follows relations', { timeout: 30_000 }, async () => {
    const { PrincipleKnowledge } = await import('../../src/host/knowledge')
    const kn = new PrincipleKnowledge(ctfCorpora().knowledge ?? '')
    const hits = kn.search('分配器元数据', { limit: 3 })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.node_id).toMatch(/^principle-\d{4}$/)
    expect(hits[0]!.matched_fields).toContain('title')
    const node = kn.read(hits[0]!.node_id)
    expect(node).not.toBeNull()
    expect(node!.title.length).toBeGreaterThan(0)
    expect(node!.family.length).toBeGreaterThan(0)
    const rel = kn.related(hits[0]!.node_id, { limit: 3 })
    expect(rel.length).toBeGreaterThan(0)
    for (const r of rel) expect(['prerequisite', 'causal', 'variant', 'specializes', 'related']).toContain(r.type)
  })

  it('is reachable from ctf_tool as the principle helper', () => {
    expect(CTF_TOOLS.principle?.file).toBe('des_knowledge.py')
    expect(ctfToolCommand('principle', ['health'], { cwd: dir })).toMatch(/des_knowledge\.py/)
  })
})


describe('ctf_kb reaches the principle layer through the tool surface', () => {
  // The knowledge files are ~53 MB; the first query parses them. Under full-suite load that is slow.
  it('searches, reads and relates a principle node via the commander tool', { timeout: 30_000 }, async () => {
    const { AlkaidRuntime, rootFor } = await import('../../src/host/runtime')
    const { ctfCommanderTools } = await import('../../src/host/tools-ctf')
    const { RuntimeFactory } = await import('../../src/host/tools')
    const runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    const ctx = { get: () => runtime }
    const tools = ctfCommanderTools(ctx, new RuntimeFactory(ctx), {})
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools.find((t) => t.name === name)!.execute(args, { agent: { session: { id: 's' } }, cwd: dir }))
    await runtime.init('cup', 'solve', 'CTF')
    const found = await call('ctf_kb', { query: '分配器元数据', scope: 'principles', limit: 3 })
    expect(found.scope).toBe('principles')
    expect(found.principles.length).toBeGreaterThan(0)
    expect(found.health.present).toBe(true)
    const node = await call('ctf_kb', { query: '', scope: 'principles', read: found.principles[0].node_id })
    expect(node.node.title.length).toBeGreaterThan(0)
    expect(Array.isArray(node.related)).toBe(true)
    const related = await call('ctf_kb', { query: '', scope: 'principles', related: found.principles[0].node_id, limit: 3 })
    expect(related.related.length).toBeGreaterThan(0)
    // scope:all also carries the principle hits alongside corpus hits
    const both = await call('ctf_kb', { query: '分配器元数据', limit: 4 })
    expect(both.scope).toBe('all')
    expect(Array.isArray(both.principles)).toBe(true)
    expect(both.available.principles).toBe(true)
  })
})


describe('a fact can name its challenge', () => {
  it('anchors an operator-recorded fact so the writeup can find it', { timeout: 30_000 }, async () => {
    // A live test run recorded twenty facts with no challenge id (the parameter did not exist),
    // so every writeup came back with "no facts anchored to this challenge".
    const { AlkaidRuntime, rootFor } = await import('../../src/host/runtime')
    const { commanderTools } = await import('../../src/host/tools')
    const { ctfCommanderTools } = await import('../../src/host/tools-ctf')
    const { RuntimeFactory } = await import('../../src/host/tools')
    const runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    const ctx = { get: () => runtime, tools: { register() {} } }
    const base = commanderTools(ctx, new RuntimeFactory(ctx), { ctf: true })
    const ctf = ctfCommanderTools(ctx, new RuntimeFactory(ctx), {})
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(
        await [...base, ...ctf].find((t) => t.name === name)!.execute(args, { agent: { session: { id: 's' } }, cwd: dir })
      )
    await runtime.init('cup', 'solve', 'CTF')
    await call('ctf_init', { competition: 'cup' })
    await call('ctf_challenge', { challenges: [{ title: 'one', category: 'web', points: 100 }] })
    await call('alkaid_fact', {
      title: 'reached the flag',
      summary: 'flag{l4b} appeared in the response',
      doc: '$ curl http://h/\nflag{l4b}',
      challenge_id: 'ch001'
    })
    const writeup = await call('ctf_writeup', { challenge_id: 'ch001' })
    expect(writeup.written[0].gaps).not.toContain('没有锚到这道题的事实：wp 里只有台账，没有过程')
    const fact = (await runtime.engine.store.listFacts()).at(-1) as { challenge_id?: string | null }
    expect(fact.challenge_id).toBe('ch001')
  })
})

describe('a board that says solved must be backed by the graph', () => {
  it('reports record gaps when nothing has been accepted', { timeout: 30_000 }, async () => {
    const { AlkaidRuntime, rootFor } = await import('../../src/host/runtime')
    const { ctfCommanderTools } = await import('../../src/host/tools-ctf')
    const { RuntimeFactory } = await import('../../src/host/tools')
    const runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    const ctx = { get: () => runtime }
    const tools = ctfCommanderTools(ctx, new RuntimeFactory(ctx), {})
    const call = async (name: string, args: Record<string, unknown>) =>
      JSON.parse(await tools.find((t) => t.name === name)!.execute(args, { agent: { session: { id: 's' } }, cwd: dir }))
    await runtime.init('cup', 'solve', 'CTF')
    await call('ctf_init', { competition: 'cup' })
    const out = await call('ctf_challenge', {
      challenges: [{ title: 'solved by hand', category: 'web', points: 100, status: 'solved' }]
    })
    expect(out.record_gaps.length).toBe(1)
    expect(out.record_gaps_note).toMatch(/ctf_flag with verdict "accepted"/)
    // Recording the acceptance clears it.
    await call('ctf_flag', { challenge_id: 'ch001', flag: 'flag{x}', verdict: 'accepted' })
    const again = await call('ctf_challenge', { challenges: [{ title: 'solved by hand', status: 'solved' }] })
    expect(again.record_gaps).toBeUndefined()
  })
})
