// Recall engine — BM25-lite over plain documents.
//
// This is the only ranking code in the project, and it exists to answer one
// question: "given a gist, which nodes are worth reading in full?" It ranks
// EVIDENCE (graph nodes, past engagements, doctrine documents), never a pool of
// opinions — that distinction is why the scoring can stay this simple.
//
// Measured on the previous text-pool design: a naive token-overlap scorer degraded
// as the pool grew (with 227 neighbours, the entry that answered 「白盒 0day 变体分析」
// fell out of the top 3). BM25 (IDF + tf saturation + length normalisation) plus CJK
// bigrams fixed that; there is a regression test for the property, now aimed at
// recall over a growing graph (tests/recall/engine.spec.ts).

export interface RecallDoc {
  /** Stable id, e.g. `f004`, `i002`, `acme-2026-11/f004`, `doctrine/kb007`. */
  id: string
  /** Where it came from: `graph`, `precedent`, `doctrine`. */
  scope: string
  title: string
  summary: string
  /** Optional deeper body; only the head is indexed, the rest is for drill-down. */
  body?: string
  tags?: string[]
  /** Free-form extras handed back to the caller (path, dates, links). */
  meta?: Record<string, string>
}

export interface RecallHit {
  id: string
  scope: string
  title: string
  summary: string
  score: number
  meta?: Record<string, string>
}

const BM25_K1 = 1.2
const BM25_B = 0.75
const BODY_INDEX_CHARS = 500
const FIELD_REPEAT = { title: 3, tags: 2, summary: 1, body: 1 } as const

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g
const ASCII_WORD = /[a-z0-9_]+/g

/**
 * Index tokens, weighted by repetition.
 *
 * CJK runs emit every bigram twice and every single character once, so a bigram
 * match outweighs two loose character matches — 「变体分析」 must not match any text
 * that merely contains 变/体/分/析 somewhere. ASCII stays word-based.
 */
export function indexTokens(text: string): string[] {
  const out: string[] = []
  const source = String(text ?? '').toLowerCase()
  for (const run of source.match(CJK_RUN) ?? []) {
    const chars = [...run]
    for (let i = 0; i < chars.length; i++) {
      out.push(chars[i]!)
      if (i + 1 < chars.length) {
        const bigram = chars[i]! + chars[i + 1]!
        out.push(bigram, bigram)
      }
    }
  }
  for (const word of source.match(ASCII_WORD) ?? []) out.push(word)
  return out
}

function docTokens(doc: RecallDoc): { tf: Map<string, number>; surface: number } {
  const tf = new Map<string, number>()
  const add = (token: string, times: number): void => {
    for (let i = 0; i < times; i++) tf.set(token, (tf.get(token) ?? 0) + 1)
  }
  let surface = 0
  const titleTokens = indexTokens(doc.title)
  for (const t of titleTokens) add(t, FIELD_REPEAT.title)
  surface += titleTokens.length * FIELD_REPEAT.title
  for (const tag of doc.tags ?? []) {
    const tokens = indexTokens(tag)
    for (const t of tokens) add(t, FIELD_REPEAT.tags)
    surface += tokens.length * FIELD_REPEAT.tags
  }
  const summaryTokens = indexTokens(doc.summary)
  for (const t of summaryTokens) add(t, FIELD_REPEAT.summary)
  surface += summaryTokens.length * FIELD_REPEAT.summary
  // The body contributes frequency only: a thorough entry must not be penalised
  // for being thorough (that mistake is recorded in the previous design).
  for (const t of indexTokens((doc.body ?? '').slice(0, BODY_INDEX_CHARS))) add(t, FIELD_REPEAT.body)
  return { tf, surface }
}

/**
 * Rank documents against a query.
 *
 * Returns hits with a 0..1 score, sorted. An empty query returns nothing: recall
 * is a search, not a browse (browse is `alkaid_board`).
 */
export function rankDocs(docs: readonly RecallDoc[], query: string, limit: number): RecallHit[] {
  const qTokens = indexTokens(query)
  if (qTokens.length === 0) return []
  const unique = [...new Set(qTokens)]
  const prepared = docs.map((doc) => ({ doc, ...docTokens(doc) }))
  const totalSurface = prepared.reduce((sum, entry) => sum + entry.surface, 0)
  const avgSurface = prepared.length === 0 ? 0 : totalSurface / prepared.length

  const df = new Map<string, number>()
  for (const token of unique) {
    let count = 0
    for (const entry of prepared) if (entry.tf.has(token)) count += 1
    df.set(token, count)
  }
  const idf = (token: string): number => {
    const n = prepared.length
    const d = df.get(token) ?? 0
    return Math.log(1 + (n - d + 0.5) / (d + 0.5))
  }
  const maxScore = unique.reduce((sum, token) => sum + idf(token) * (BM25_K1 + 1), 0)

  const hits: RecallHit[] = []
  for (const entry of prepared) {
    let raw = 0
    for (const token of unique) {
      const frequency = entry.tf.get(token) ?? 0
      if (frequency === 0) continue
      const norm = 1 - BM25_B + BM25_B * (avgSurface === 0 ? 1 : entry.surface / avgSurface)
      raw += idf(token) * ((frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * norm))
    }
    if (raw === 0) continue
    hits.push({
      id: entry.doc.id,
      scope: entry.doc.scope,
      title: entry.doc.title,
      summary: entry.doc.summary,
      score: maxScore === 0 ? 0 : Math.round(Math.min(1, raw / maxScore) * 1000) / 1000,
      ...(entry.doc.meta === undefined ? {} : { meta: entry.doc.meta })
    })
  }
  hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  return hits.slice(0, Math.max(1, Math.min(limit, 25)))
}
