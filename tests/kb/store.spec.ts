import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KB_DUPLICATE_THRESHOLD,
  KB_LIMITS,
  KnowledgeBase,
  similarity,
  tokenize
} from '../../src/kb/store'

let dir: string
let kb: KnowledgeBase

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-kb-'))
  kb = new KnowledgeBase(join(dir, 'kb'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('KB mechanism — accumulation without redundancy', () => {
  it('creates an entry and finds it by keyword', async () => {
    const added = await kb.add({
      title: 'Tomcat AJP Ghostcat',
      description: 'AJP connector read-file via CVE-2020-1938',
      detail: 'nmap -p8009 --script ajp-... ',
      commands: ['nmap -p 8009 --script ajp-methods <host>'],
      tags: ['tomcat', 'ajp'],
      source: 'engagement acme f004',
      confidence: 'verified'
    })
    expect(added.created).toBe(true)
    expect(added.entry.id).toBe('kb001')
    const found = await kb.search('tomcat ajp')
    expect(found.entries.map((e) => e.id)).toContain('kb001')
    expect(found.entries[0]?.score).toBeGreaterThan(0)
    // Search returns a brief, never the body.
    expect(found.entries[0]).not.toHaveProperty('detail')
    expect(found.entries[0]?.has_detail).toBe(true)
  })

  it('merges a re-stated duplicate instead of writing a second entry', async () => {
    const first = await kb.add({ title: 'weak password spray', description: 'try a small password list' })
    const second = await kb.add({
      title: 'Weak password spray',
      description: 'try a small password list against ssh',
      commands: ['hydra -L users -P pass ssh://<host>'],
      tags: ['ssh']
    })
    expect(second.merged).toBe(true)
    expect(second.created).toBe(false)
    expect(second.entry.id).toBe(first.entry.id)
    expect(second.entry.revision).toBe(1)
    expect(second.entry.commands).toContain('hydra -L users -P pass ssh://<host>')
    expect(await kb.list()).toHaveLength(1)
  })

  it('refuses a near-duplicate and hands back the similar id', async () => {
    await kb.add({ title: 'sql injection manual confirmation' })
    const attempt = await kb.add({ title: 'sql injection manual confirmation bypass' })
    expect(attempt.created).toBe(false)
    expect(attempt.merged).toBe(false)
    expect(attempt.similar[0]?.id).toBe('kb001')
    expect(attempt.similar[0]?.score).toBeGreaterThanOrEqual(KB_DUPLICATE_THRESHOLD)
    expect(attempt.note).toMatch(/merge/i)
    expect(await kb.list()).toHaveLength(1)
  })

  it('merges into an explicitly named entry', async () => {
    await kb.add({ title: 'nmap service scan' })
    const merged = await kb.add({ title: 'nmap service scan variants', merge_into: 'kb001', detail: 'nmap -sV -sC' })
    expect(merged.merged).toBe(true)
    expect(merged.entry.id).toBe('kb001')
    expect(merged.entry.detail).toBe('nmap -sV -sC')
    expect(await kb.list()).toHaveLength(1)
  })

  it('caps stored text so one entry cannot bloat the base', async () => {
    const added = await kb.add({
      title: 'long body',
      detail: 'x'.repeat(KB_LIMITS.detail + 5000),
      commands: Array.from({ length: KB_LIMITS.commands + 10 }, (_, i) => `cmd-${String(i)}`),
      tags: Array.from({ length: KB_LIMITS.tags + 5 }, (_, i) => `tag${String(i)}`)
    })
    expect(added.entry.detail.length).toBe(KB_LIMITS.detail)
    expect(added.entry.commands).toHaveLength(KB_LIMITS.commands)
    expect(added.entry.tags).toHaveLength(KB_LIMITS.tags)
  })

  it('hides proposed entries from search until they are promoted', async () => {
    const added = await kb.add({ title: 'unverified guess about struts2', confidence: 'proposed' })
    expect((await kb.search('struts2')).entries).toHaveLength(0)
    expect((await kb.search('struts2', { includeProposed: true })).entries).toHaveLength(1)
    await kb.setConfidence(added.entry.id, 'verified')
    const after = await kb.search('struts2')
    expect(after.entries.map((e) => e.id)).toEqual([added.entry.id])
    expect(after.entries[0]?.confidence).toBe('verified')
  })

  it('browses by tag alone and rejects an unknown entry id', async () => {
    await kb.add({ title: 'kerberoasting', tags: ['ad'] })
    await kb.add({ title: 'jenkins script console', tags: ['web'] })
    const tagged = await kb.search('', { tag: 'ad' })
    expect(tagged.scanned).toBe(2)
    // A tag with no query is a browse, not an empty result.
    expect(tagged.entries.map((e) => e.title)).toEqual(['kerberoasting'])
    await expect(kb.get('kb999')).rejects.toThrow(/unknown kb entry/i)
    await expect(kb.get('nope')).rejects.toThrow(/kb001/i)
  })

  it('keeps non-ASCII tags instead of silently dropping them', async () => {
    const added = await kb.add({ title: '弱口令爆破的三条纪律', tags: ['越权', 'BOLA', 'auth-bypass', '坏 tag!'] })
    expect(added.entry.tags).toEqual(['越权', 'bola', 'auth-bypass'])
    // and they are searchable as a tag filter
    const byTag = await kb.search('', { tag: '越权' })
    expect(byTag.entries.map((e) => e.title)).toEqual(['弱口令爆破的三条纪律'])
  })

  it('tokenises CJK per character so Chinese entries are searchable', () => {
    expect(tokenize('弱口令爆破 ssh')).toEqual(expect.arrayContaining(['弱', '口', '令', '爆', '破', 'ssh']))
    expect(similarity(tokenize('弱口令'), tokenize('弱口令爆破'))).toBeGreaterThan(0)
  })

  it('writes one file per entry, so the base is diffable', async () => {
    await kb.add({ title: 'edge case: LFI wrapper' })
    const raw = JSON.parse(await readFile(join(kb.entriesDir, 'kb001.json'), 'utf8')) as { id: string; title: string }
    expect(raw.id).toBe('kb001')
    expect(raw.title).toBe('edge case: LFI wrapper')
  })

  it('survives a malformed entry on disk instead of failing the whole search', async () => {
    await kb.add({ title: 'good entry about redis' })
    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(kb.entriesDir, 'kb002.json'), '{ not json', 'utf8')
    const found = await kb.search('redis')
    expect(found.entries.map((e) => e.id)).toEqual(['kb001'])
  })
})
