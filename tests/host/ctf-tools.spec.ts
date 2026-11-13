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
  it('is off unless the preset turns it on', () => {
    expect(ctfEnabledOf(undefined)).toBe(false)
    expect(ctfEnabledOf({})).toBe(false)
    expect(ctfEnabledOf({ ctf: {} })).toBe(false)
    expect(ctfEnabledOf({ ctf: { enabled: true } })).toBe(true)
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
