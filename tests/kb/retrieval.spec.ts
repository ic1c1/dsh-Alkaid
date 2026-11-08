import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeBase, KbEntrySchema, indexTokens } from '../../src/kb/store'
import { atomicWriteJson } from '../../src/graph/lock'

// THE PROPERTY THIS FILE EXISTS FOR
//
// "The library must not get worse the more it is used." Growth itself is not the
// problem — add()'s dedupe keeps obvious duplicates out (a 400-entry synthetic flood
// only lands 60). The problem is RANKING: once the library holds many entries that
// merely share vocabulary with a query, an unweighted token-overlap scorer pushes the
// right entry down. Measured with the old scorer: at 227 entries "白盒 0day 变体分析"
// stopped returning kb006 in the top 3 at all.
//
// So this test takes the real library's snapshot, mixes in neighbour entries that are
// deliberately built from the same words but mean something else, and asserts the
// queries still land. If someone later "improves" the scorer in a way that trades
// precision for growth, this fails.

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'kb-snapshot.json')

type Snapshot = { id: string; title: string; description: string; tags: string[]; confidence: string; detail: string }

// Each query is how an agent would actually ask, with the entry that must answer it.
const QUERIES: [string, string][] = [
  ['接口账本 负证据 四要素', 'kb007'],
  ['未授权接口 直调 302 响应头', 'kb008'],
  ['请求节流 封禁 429', 'kb012'],
  ['漏洞报告 版式 五章', 'kb016'],
  ['白盒 0day 变体分析', 'kb006'],
  ['BOLA 双向写 越权', 'kb011'],
  ['测绘 fofa 归属', 'kb003'],
  ['JS 逆向 运行态优先', 'kb010'],
  ['晋升三问 知识沉淀', 'kb005'],
  ['授权分级 L2 确认', 'kb014'],
  ['报告 红线 不编', 'kb017'],
  ['多按钮表单 副通道', 'kb009'],
  ['打穿门限 然后呢', 'kb013'],
  ['静默线索 质量门', 'kb015'],
  ['挖什么 类型矩阵', 'kb004'],
  ['锁面 自由跳', 'kb002'],
  ['能力观 增强包', 'kb001']
]

// Neighbours built FROM query vocabulary: they share words, answer nothing.
const NEIGHBOURS = [
  '接口账本在客户项目的落地形态', '负证据记录的另一种写法', '未授权接口清单整理模板',
  '302 响应头观察记录', '请求节流参数的现场调整', '封禁后的跟进记录', '漏洞报告版式在客户侧的分歧',
  '白盒审计的排期问题', '变体分析的沟通成本', 'BOLA 验证时对方不配合', '测绘归属判断的争议',
  'fofa 配额申请流程', 'JS 逆向工具选型记录', '运行态调试的环境差异', '晋升三问在团队内的落地',
  '知识沉淀会议的纪要', '授权分级沟通话术', 'L2 动作的审批链路', '报告红线的解释口径',
  '不编原则的边界讨论', '多按钮表单的兼容问题', '副通道命名的历史遗留', '打穿门限的产品侧反驳',
  '质量门卡点统计', '静默线索的展示方式', '类型矩阵表格的维护', '锁面与自由跳的判定争议',
  '能力观在周会上的说明', '增强包的采购流程', '四要素在 PPT 里的呈现', '测绘工具账号续费',
  '报告模板的版本管理', '节流阈值的经验数字', '响应头分析脚本维护', '越权验证的授权邮件模板'
]

let dir: string
let kb: KnowledgeBase

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'alkaid-retrieval-'))
  kb = new KnowledgeBase(join(dir, 'kb'))
  const snapshot = JSON.parse(await readFile(FIXTURE, 'utf8')) as Snapshot[]
  for (const entry of snapshot) await kb.add(entry)
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** Write neighbours straight to disk: the write gate is not what is under test. */
async function addNeighbours(copies: number): Promise<number> {
  let n = 0
  for (let copy = 0; copy < copies; copy++) {
    for (const title of NEIGHBOURS) {
      const entry = KbEntrySchema.parse({
        id: `kb${String(900 + n++)}`,
        title: copy === 0 ? title : `${title}（第${String(copy + 1)}次）`,
        description: `${title}——来自另一个项目的现场记录，与通用方法论无关`,
        detail: `# ${title}\n\n这是一次具体项目的过程记录，涉及沟通、排期与审批，不构成可复用判断。\n`.repeat(3),
        commands: [],
        tags: ['记录'],
        source: 'noise/project-memo',
        confidence: 'tentative',
        revision: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      await atomicWriteJson(join(kb.entriesDir, `${entry.id}.json`), entry)
    }
  }
  return n
}

async function measure(): Promise<{ hit1: number; hit3: number; misses: string[] }> {
  let hit1 = 0
  let hit3 = 0
  const misses: string[] = []
  for (const [query, expected] of QUERIES) {
    const found = await kb.search(query, { limit: 3 })
    const ids = found.entries.map((e) => e.id)
    if (ids[0] === expected) hit1 += 1
    if (ids.includes(expected)) hit3 += 1
    else misses.push(`${query} → expected ${expected}, got [${ids.join(', ')}]`)
  }
  return { hit1, hit3, misses }
}

describe('retrieval must not degrade as the library grows', () => {
  it('answers every query on the bare fixture', async () => {
    const { hit1, hit3 } = await measure()
    expect(hit3, 'top-3 on the clean library').toBe(QUERIES.length)
    expect(hit1, 'top-1 on the clean library').toBe(QUERIES.length)
  })

  for (const copies of [2, 6, 15]) {
    it(`keeps every query in the top 3 with ${String(copies)}x neighbour noise (${String(17 + copies * NEIGHBOURS.length)} entries)`, async () => {
      const added = await addNeighbours(copies)
      expect(added).toBe(copies * NEIGHBOURS.length)
      const { hit1, hit3, misses } = await measure()
      expect(hit3, `top-3\n${misses.join('\n')}`).toBe(QUERIES.length)
      // Top-1 may trade a place or two under heavy noise; it must not collapse.
      expect(hit1).toBeGreaterThanOrEqual(QUERIES.length - 2)
    })
  }

  it('ranks a bigram match above scattered single characters', async () => {
    // 「变体分析」 as a phrase beats text that only contains 变/体/分/析 apart.
    await kb.add({ title: '变体分析', description: 'two-character phrase hit' })
    const phrase = await kb.search('变体分析', { limit: 2 })
    expect(phrase.entries[0]?.title).toBe('变体分析')

    // The bigram appears once here, so it should outrank an entry whose characters
    // merely appear somewhere in a longer body.
    const tokens = indexTokens('白盒 0day 变体分析')
    expect(tokens).toContain('变体')
    expect(tokens).toContain('体分')
    expect(tokens).toContain('0day')
  })

  it('still treats an empty query with a tag as a browse', async () => {
    const browse = await kb.search('', { tag: '报告' })
    expect(browse.entries.length).toBeGreaterThan(0)
    expect(browse.entries.every((e) => e.score === 0)).toBe(true)
  })
})
