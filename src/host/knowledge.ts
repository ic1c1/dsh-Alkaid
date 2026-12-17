/**
 * Des-CTF-Knowledge: principle-first CTF knowledge base.
 *
 * The upstream repository (Dest1ny-Sec/Des-CTF-Knowledge) publishes 2511 mechanism nodes in 76
 * families, each answering five questions: scope, conditions, principle, evidence & derivation,
 * applicability. It also ships a field-aware lexical retrieval index and a typed relation graph.
 * Its data is installed under `<plugin>/ctf/knowledge` (or `$ALKAID_CTF_KNOWLEDGE`) and is
 * read-only; nothing here writes into it.
 *
 * This module is the in-process equivalent of its MCP gateway (search / read_principle /
 * related_principles / list_families / health), so a worker can reach the knowledge through
 * `ctf_kb` and `ctf_tool` without a second MCP server being mounted.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface PrincipleNode {
  node_id: string
  title: string
  family: string
  scope?: string
  conditions?: string[]
  explanation?: string
  evidence?: string
  derivation?: string
  applicability?: string
  ontology?: { domain?: string; family?: string; aliases?: string[] }
  observables?: string[]
  invariants?: string[]
  failure_modes?: string[]
  applicable_when?: string[]
  not_applicable_when?: string[]
  retrieval_summary?: string
}

export interface PrincipleSearchHit {
  node_id: string
  title: string
  family: string
  score: number
  summary: string
  conditions: string[]
  observables: string[]
  matched_fields: string[]
}

export interface PrincipleRelated {
  node_id: string
  title: string
  family: string
  type: string
  weight?: number
  reason?: string
}

export interface KnowledgeHealth {
  present: boolean
  root: string
  nodes?: number
  families?: number
  relations?: number
  error?: string
}

interface RetrievalIndex {
  ranking: Record<string, number>
  count: number
  nodes: Record<string, { title: string; family: string; field_terms?: Record<string, string[]> }>
  families: Record<string, string[]>
  terms: Record<string, string[]>
}

interface PrincipleGraph {
  related: Record<string, string[]>
  edges: { from: string; to: string; type: string; weight?: number; reason?: string }[]
}

const STOP = new Set([
  'the', 'and', 'with', 'from', 'into', 'this', 'that', 'using', 'for', 'are', 'you', 'can',
  '条件', '原理', '证据', '推导', '适用', '输入', '处理', '结果', '机制', '关系', '状态', '可以', '需要',
  '通过', '进行', '这个', '那个', '以及', '如果', '否则', '其中', '之后', '然后', '一个', '具体', '参数',
  '题目', '构造'
])
const CJK = /[\u4e00-\u9fff]/
const TOKEN_RE = /[a-z0-9_+#.-]{2,}|[\u4e00-\u9fff]{2,}/gi

/** Lowercase tokens: ASCII words, plus CJK bigrams for segmentation-free matching. */
export function principleTokens(text: string): string[] {
  const out = new Set<string>()
  const lower = text.toLowerCase()
  for (const m of lower.matchAll(TOKEN_RE)) {
    const tok = m[0]
    if (CJK.test(tok)) {
      if (tok.length <= 6 && !STOP.has(tok)) out.add(tok)
      for (let i = 0; i + 1 < tok.length; i += 1) {
        const bi = tok.slice(i, i + 2)
        if (!STOP.has(bi)) out.add(bi)
      }
    } else if (tok.length > 1 && !STOP.has(tok)) {
      out.add(tok)
    }
  }
  return [...out]
}

export class PrincipleKnowledge {
  private readonly root: string
  private index: RetrievalIndex | null = null
  private graph: PrincipleGraph | null = null
  private byId: Map<string, PrincipleNode> | null = null

  constructor(root: string) {
    this.root = root
  }

  get dir(): string { return this.root }

  get present(): boolean {
    return existsSync(join(this.root, 'principles', 'RETRIEVAL-INDEX.json')) && existsSync(join(this.root, 'principles', 'CORE-NODES.jsonl'))
  }

  private loadIndex(): RetrievalIndex {
    if (this.index === null) {
      const path = join(this.root, 'principles', 'RETRIEVAL-INDEX.json')
      if (!existsSync(path)) throw new Error(`Des-CTF-Knowledge index not installed at ${path}`)
      this.index = JSON.parse(readFileSync(path, 'utf8')) as RetrievalIndex
    }
    return this.index
  }

  private loadGraph(): PrincipleGraph {
    if (this.graph === null) {
      const path = join(this.root, 'principles', 'PRINCIPLE-GRAPH.json')
      if (!existsSync(path)) throw new Error(`Des-CTF-Knowledge graph not installed at ${path}`)
      this.graph = JSON.parse(readFileSync(path, 'utf8')) as PrincipleGraph
    }
    return this.graph
  }

  private loadNodes(): Map<string, PrincipleNode> {
    if (this.byId === null) {
      const path = join(this.root, 'principles', 'CORE-NODES.jsonl')
      if (!existsSync(path)) throw new Error(`Des-CTF-Knowledge nodes not installed at ${path}`)
      const out = new Map<string, PrincipleNode>()
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (line.trim() === '') continue
        try {
          const node = JSON.parse(line) as PrincipleNode
          out.set(node.node_id, node)
        } catch {
          // A truncated last line must not take the whole corpus down.
        }
      }
      this.byId = out
    }
    return this.byId
  }

  /** Field-aware lexical search, equivalent to the upstream MCP `search` tool. */
  search(query: string, options: { family?: string; limit?: number } = {}): PrincipleSearchHit[] {
    const index = this.loadIndex()
    const tokens = principleTokens(query)
    if (tokens.length === 0) return []
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 8), 1), 50)
    const family = typeof options.family === 'string' && options.family !== '' ? options.family : null
    const candidates = new Set<string>()
    for (const token of tokens) {
      for (const id of index.terms[token] ?? []) {
        if (family === null || (index.families[family] ?? []).includes(id)) candidates.add(id)
      }
    }
    const termSets = new Map<string, Set<string>>()
    const scored: { node_id: string; score: number; matched: string[] }[] = []
    for (const id of candidates) {
      const entry = index.nodes[id]
      if (entry === undefined) continue
      const fieldTerms = entry.field_terms ?? {}
      let score = 0
      const matched: string[] = []
      for (const [field, terms] of Object.entries(fieldTerms)) {
        const hits = tokens.filter((t) => terms.includes(t))
        if (hits.length > 0) {
          score += hits.length * (index.ranking[field] ?? 0.8)
          matched.push(field)
        }
      }
      const union = new Set<string>()
      for (const t of tokens) {
        for (const [field, terms] of Object.entries(fieldTerms)) {
          if (terms.includes(t)) union.add(t)
          void field
        }
      }
      score += (union.size / Math.max(tokens.length, 1)) * 2.5
      scored.push({ node_id: id, score, matched })
    }
    scored.sort((a, b) => b.score - a.score || a.node_id.localeCompare(b.node_id))
    const nodes = this.loadNodes()
    return scored.slice(0, limit).map((row) => {
      const node = nodes.get(row.node_id)
      return {
        node_id: row.node_id,
        title: node?.title ?? index.nodes[row.node_id]?.title ?? row.node_id,
        family: node?.family ?? index.nodes[row.node_id]?.family ?? '',
        score: Math.round(row.score * 1000) / 1000,
        summary: (node?.retrieval_summary ?? node?.explanation ?? '').slice(0, 320),
        conditions: (node?.conditions ?? []).slice(0, 3),
        observables: (node?.observables ?? []).slice(0, 3),
        matched_fields: row.matched
      }
    })
  }

  /** One complete five-section mechanism node. */
  read(nodeId: string): PrincipleNode | null {
    return this.loadNodes().get(nodeId) ?? null
  }

  /** Neighbours of a node in the typed relation graph (prerequisite / causal / variant / specializes). */
  related(nodeId: string, options: { relationType?: string; limit?: number } = {}): PrincipleRelated[] {
    const graph = this.loadGraph()
    const nodes = this.loadNodes()
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 6), 1), 20)
    const typed = graph.edges
      .filter((e) => e.from === nodeId && (options.relationType === undefined || options.relationType === '' || e.type === options.relationType))
      .slice(0, limit)
    if (typed.length > 0) {
      return typed.map((e) => ({
        node_id: e.to,
        title: nodes.get(e.to)?.title ?? e.to,
        family: nodes.get(e.to)?.family ?? '',
        type: e.type,
        ...(e.weight === undefined ? {} : { weight: e.weight }),
        ...(e.reason === undefined ? {} : { reason: e.reason })
      }))
    }
    return (graph.related[nodeId] ?? []).slice(0, limit).map((id) => ({
      node_id: id,
      title: nodes.get(id)?.title ?? id,
      family: nodes.get(id)?.family ?? '',
      type: 'related'
    }))
  }

  families(): { family: string; count: number }[] {
    const index = this.loadIndex()
    return Object.entries(index.families)
      .map(([family, ids]) => ({ family, count: ids.length }))
      .sort((a, b) => b.count - a.count || a.family.localeCompare(b.family))
  }

  health(): KnowledgeHealth {
    if (!this.present) return { present: false, root: this.root, error: 'Des-CTF-Knowledge not installed' }
    try {
      const index = this.loadIndex()
      const graph = this.loadGraph()
      const nodes = this.loadNodes()
      return {
        present: true,
        root: this.root,
        nodes: nodes.size,
        families: Object.keys(index.families).length,
        relations: graph.edges.length
      }
    } catch (err) {
      return { present: false, root: this.root, error: (err as Error).message }
    }
  }
}
