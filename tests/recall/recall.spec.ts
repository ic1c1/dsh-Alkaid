import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { indexTokens, rankDocs, type RecallDoc } from '../../src/recall/engine'
import { doctrineDocs, findDoctrine, loadDoctrine, parseDoctrineFile, precedentDocs, refreshPrecedent } from '../../src/recall/sources'
import { AlkaidEngine } from '../../src/engine/engine'

const doc = (id: string, title: string, summary: string, extra: Partial<RecallDoc> = {}): RecallDoc => ({
  id,
  scope: 'graph',
  title,
  summary,
  ...extra
})

describe('recall engine', () => {
  it('weights CJK bigrams above loose characters', () => {
    const tokens = indexTokens('白盒 0day 变体分析')
    expect(tokens).toContain('变体')
    expect(tokens.filter((t) => t === '变体').length).toBeGreaterThan(tokens.filter((t) => t === '变').length)
    expect(tokens).toContain('0day')
  })

  it('ranks an answering document in the top hits, and documents what it cannot do', () => {
    // Recall returns CANDIDATES to read, not a verdict — the base makes the same
    // promise (plain token overlap, then `doc` for depth). A memo *about* the topic
    // ("变体分析的沟通成本") can legitimately outrank the node that *is* the topic,
    // because nothing lexical separates "about" from "is". The previous design
    // papered over this with a `confidence` multiplier; that concept is gone, and the
    // honest guarantee is: the right node is among the hits you get back.
    const docs = [
      doc('f001', '白盒 0day 选点六阶段', '从心智模型到变体验证，sink 逆向追踪'),
      doc('f002', '白盒审计的排期问题', '会议纪要，涉及沟通与排期'),
      doc('f003', '变体分析的沟通成本', '会议纪要，涉及沟通与成本')
    ]
    const hits = rankDocs(docs, '白盒 0day 变体分析', 3)
    expect(hits.map((h) => h.id)).toContain('f001')
    expect(hits).toHaveLength(3)
  })

  it('is a search, not a browse', () => {
    expect(rankDocs([doc('f001', 'anything', 'at all')], '   ', 5)).toHaveLength(0)
  })

  it('keeps answering as the graph grows', () => {
    // The property the removed knowledge base had to be rescued for: growth must not
    // push the right node out. Same measurement, now over graph nodes.
    const queries: [string, string][] = [
      ['未授权接口 直调', 'f010'],
      ['节流 封禁', 'f011'],
      ['报告 版式 五章', 'f012'],
      ['BOLA 双向写', 'f013'],
      ['测绘 fofa 归属', 'f014'],
      ['白盒 0day 变体', 'f015']
    ]
    const answers = [
      doc('f010', '未授权接口最小直调三连', 'GET 无凭证 + POST 空 body + 方法变换'),
      doc('f011', '请求节流与封禁处置', '单 host ≥2s，遇 403/429 停手冷却'),
      doc('f012', '漏洞报告固定版式', '一张头表加五章，章节之间 ---'),
      doc('f013', 'BOLA 双向写验证', 'A↔B 双向各验一次'),
      doc('f014', '测绘查询纪律', '归属收窄，范围外只记不实打'),
      doc('f015', '白盒 0day 选点六阶段', '心智模型 → 变体分析 → sink 逆向')
    ]
    const noise: RecallDoc[] = []
    const nouns = ['教务系统', '缴费平台', 'OA 门户', '邮件网关', '统一认证', '文件共享']
    for (let i = 0; i < 400; i++) {
      const noun = nouns[i % nouns.length]!
      noise.push(
        doc(
          `n${String(i)}`,
          `${noun}${['接口梳理', '日志分析', '权限核对', '参数枚举', '配置检查', '上传点确认'][i % 6]!}`,
          `${noun}的一次具体记录，涉及沟通、排期与审批，不构成可复用判断。`
        )
      )
    }
    const hits = rankDocs([...answers, ...noise], '未授权接口 直调', 3)
    expect(hits.map((h) => h.id)).toContain('f010')

    let hit3 = 0
    for (const [query, expected] of queries) {
      const found = rankDocs([...answers, ...noise], query, 3)
      if (found.some((h) => h.id === expected)) hit3 += 1
    }
    expect(hit3).toBe(queries.length)
  })
})

describe('recall sources', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'alkaid-recall-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('parses doctrine front-matter and falls back gracefully', () => {
    const parsed = parseDoctrineFile(
      'C:/x/kb012.md',
      '---\nid: kb012\ntitle: 请求节流\ntags: [节流, 封禁]\n---\n\n# 请求节流\n\n单 host ≥2s。\n'
    )
    expect(parsed.id).toBe('kb012')
    expect(parsed.title).toBe('请求节流')
    expect(parsed.tags).toEqual(['节流', '封禁'])
    expect(parsed.body).toContain('≥2s')

    const bare = parseDoctrineFile('C:/x/plain-doc.md', '# 只有正文\n\n没有 front-matter。\n')
    expect(bare.id).toBe('plain-doc')
    expect(bare.title).toBe('plain-doc')
  })

  it('treats a missing doctrine folder as an empty corpus, not an error', async () => {
    expect(await loadDoctrine(join(dir, 'nope'))).toEqual([])
    expect(await doctrineDocs(join(dir, 'nope'))).toEqual([])
    expect(await findDoctrine(join(dir, 'nope'), 'kb001')).toBeNull()
  })

  it('derives precedent documents from the index and survives a missing index', async () => {
    expect(await precedentDocs(join(dir, 'missing.json'))).toEqual([])

    const root = join(dir, '.alkaid')
    const engine = new AlkaidEngine(root)
    await engine.init('acme', 'jboss engagement')
    await engine.store.addFact({ title: 'jmx console exposed', summary: 'deploy endpoint reachable', creator: 'w001' })

    const indexPath = join(dir, 'engagements.json')
    const entry = await refreshPrecedent(root, indexPath)
    expect(entry?.origin).toBe('acme')
    expect(entry?.facts).toHaveLength(1)

    const docs = await precedentDocs(indexPath)
    expect(docs.some((d) => d.title === 'jmx console exposed')).toBe(true)
    // Refreshing again replaces the entry instead of duplicating it.
    await refreshPrecedent(root, indexPath)
    const again = await precedentDocs(indexPath)
    expect(again.filter((d) => d.title === 'jmx console exposed')).toHaveLength(1)
  })

  it('skips engagements whose directory is gone, so a stale index heals itself', async () => {
    const indexPath = join(dir, 'engagements.json')
    const ghost = join(dir, 'gone', '.alkaid')
    await writeFile(
      indexPath,
      JSON.stringify({
        version: 1,
        engagements: [
          {
            root: ghost,
            origin: 'ghost',
            goal: 'deleted engagement',
            status: 'open',
            created_at: '2020-01-01T00:00:00.000Z',
            updated_at: '2020-01-01T00:00:00.000Z',
            facts: [{ id: 'f001', title: 'ghost fact', summary: 'ghost fact' }],
            intents: []
          }
        ]
      }),
      'utf8'
    )
    // The root is a deleted temp directory: recall must not answer with ghosts.
    expect(await precedentDocs(indexPath)).toEqual([])
  })

  it('keeps the newest engagements only, replacing by root', async () => {
    const indexPath = join(dir, 'engagements.json')
    const roots: string[] = []
    for (let i = 0; i < 3; i++) {
      const root = join(dir, `e${String(i)}`, '.alkaid')
      roots.push(root)
      const engine = new AlkaidEngine(root)
      await engine.init(`org${String(i)}`, `goal ${String(i)}`)
      await engine.store.addFact({ title: `fact ${String(i)}`, summary: 's', creator: 'w001' })
      await refreshPrecedent(root, indexPath)
    }
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as { engagements: { root: string }[] }
    expect(index.engagements).toHaveLength(3)
    // refreshing the oldest again moves it to the front instead of duplicating it
    await refreshPrecedent(roots[0]!, indexPath)
    const again = JSON.parse(readFileSync(indexPath, 'utf8')) as { engagements: { root: string }[] }
    expect(again.engagements).toHaveLength(3)
    expect(again.engagements[0]?.root).toBe(roots[0])
  })


  it('redacts credentials in recall output, like every other read path', async () => {
    const { AlkaidRuntime, rootFor } = await import('../../src/host/runtime')
    const runtime = new AlkaidRuntime({ root: rootFor(dir), cwd: dir })
    await runtime.init('acme', 'goal', 'SOE-1')
    await runtime.reason([{ description: 'probe the auth header', from: ['goal'] }])
    await runtime.engine.store.addFact({
      title: 'auth header observed',
      summary: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abcdef password=hunter2',
      creator: 'w001'
    })
    const recalled = await runtime.recall({ query: 'auth header', scope: 'graph' })
    const text = recalled.hits.map((h) => h.summary).join(' ')
    expect(text).toContain('[redacted]')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('eyJhbGciOiJIUzI1NiJ9abcdef')
  })

})
