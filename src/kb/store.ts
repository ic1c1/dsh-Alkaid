// Knowledge base — shared, offline, cross-engagement memory for Alkaid.
//
// The graph (`.alkaid/`) is one engagement and dies with it; the KB is the layer
// that survives. It is MECHANISM ONLY: the package ships no entries, and nothing
// here knows anything about a specific technique. An operator (or the commander,
// on their instruction) fills it in.
//
// The design pressure is the obvious one: a memory that only grows becomes a
// landfill, and a landfill is worse than no memory because it buries the useful
// entry under noise. So every write is filtered:
//
//   * exact duplicate  -> merged into the existing entry (never a second node);
//   * near duplicate   -> refused, with the similar ids handed back so the caller
//                         merges instead of forking the knowledge;
//   * hard caps        -> detail / commands / tags / description are bounded;
//   * `confidence`     -> `proposed` entries are hidden from search until the
//                         commander promotes them, so a half-verified guess can
//                         never masquerade as doctrine.
//
// Storage is one JSON file per entry under `<root>/entries/`, the same shape the
// graph uses, so the KB is diffable, greppable and safe to put in a repo.
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { atomicWriteJson, withLock } from '../graph/lock.js'

export const KB_ID_RE = /^kb\d{3,}$/
export const KB_CONFIDENCE = ['proposed', 'tentative', 'verified'] as const
export type KbConfidence = (typeof KB_CONFIDENCE)[number]

/** Hard caps. Overflow is truncated, not rejected, so a caller never loses work. */
export const KB_LIMITS = {
  title: 120,
  description: 400,
  detail: 8000,
  commands: 20,
  command: 400,
  tags: 12,
  source: 400
} as const

/** Above this title similarity an entry is treated as a re-worded duplicate. */
export const KB_DUPLICATE_THRESHOLD = 0.8

/**
 * Tag shape: letters/digits/underscore/hyphen, in ANY script.
 *
 * The first cut was `[a-z0-9][a-z0-9_-]*`, i.e. ASCII only — which silently
 * dropped every Chinese tag on a Chinese deployment (the wildcard a caller never
 * asked for). Unicode classes keep the intent (no spaces, no punctuation, no
 * slashes) without assuming the operator writes English.
 */
const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u

export const KbEntrySchema = z.object({
  id: z.string().regex(KB_ID_RE, 'kb id must look like kb001'),
  title: z.string().min(1),
  description: z.string().default(''),
  detail: z.string().default(''),
  commands: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  source: z.string().default(''),
  confidence: z.enum(KB_CONFIDENCE).default('tentative'),
  /** Bumped on every merge, so a merged entry is visibly the accumulated one. */
  revision: z.number().int().nonnegative().default(0),
  created_at: z.string().min(1),
  updated_at: z.string().min(1)
})
export type KbEntry = z.infer<typeof KbEntrySchema>

/** What search returns: never the body, only enough to decide whether to fetch it. */
export interface KbBrief {
  id: string
  title: string
  description: string
  tags: string[]
  confidence: KbConfidence
  revision: number
  has_detail: boolean
  n_commands: number
  score: number
}

export interface KbAddInput {
  title: string
  description?: string
  detail?: string
  commands?: string[]
  tags?: string[]
  source?: string
  confidence?: KbConfidence
  /** Merge into this known entry instead of creating a new one. */
  merge_into?: string
  /** Create even when a near-duplicate exists (the duplicate list is still returned). */
  force?: boolean
}

export interface KbAddResult {
  created: boolean
  merged: boolean
  entry: KbEntry
  /** Near-duplicates the caller should have merged into, when the add was refused. */
  similar: { id: string; title: string; score: number }[]
  note: string
}

const nowIso = () => new Date().toISOString()

/**
 * Tokeniser: ASCII words plus one token per CJK character.
 *
 * The KB is routinely written in Chinese, where whitespace tokenisation yields a
 * single unusable token per line; splitting CJK per character gives overlap
 * scoring something to work with, and it is what the reference implementation
 * does too.
 */
export function tokenize(text: string): string[] {
  const out: string[] = []
  for (const raw of String(text ?? '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []) {
    if (/[\u3400-\u9fff]/.test(raw)) {
      for (const ch of raw) out.push(ch)
    } else {
      out.push(raw)
    }
  }
  return out.filter((t) => t.length > 0)
}

const clamp = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : ''

const dedupe = (list: readonly string[], max: number): string[] => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const key = item.trim().toLowerCase()
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    out.push(item.trim())
    if (out.length >= max) break
  }
  return out
}

/** Jaccard similarity over token sets; order-insensitive by construction. */
export function similarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const sa = new Set(a)
  const sb = new Set(b)
  let shared = 0
  for (const t of sa) if (sb.has(t)) shared += 1
  const union = sa.size + sb.size - shared
  return union === 0 ? 0 : shared / union
}

/**
 * Retrieval scoring.
 *
 * The first implementation was `max(titleHitRate, Jaccard(queryTokens, haystack))`
 * over per-character CJK tokens. Measured against a growing library it degrades:
 * with 227 entries, plausible-looking neighbours that merely share vocabulary
 * ("白盒审计的排期问题", "变体分析的沟通成本") push the correct entry out of the
 * top 3, because every common character counts as much as a rare one and a short
 * title has no advantage over a long body.
 *
 * So: BM25-lite — IDF (rare terms win), term-frequency saturation, length
 * normalisation — over tokens that carry CJK *bigrams* as well as single
 * characters. Bigrams are what stop 「变体分析」 from matching any text that merely
 * contains 变/体/分/析 somewhere; the unigrams stay so partial matches still rank,
 * just lower. Field weights keep the title authoritative.
 *
 * tests/kb/retrieval.spec.ts pins the property this is for: the fixture library
 * must keep answering its own queries in the top 3 after 500 neighbour entries are
 * mixed in.
 */
const VERIFIED_BOOST = 1.15
const BM25_K1 = 1.2
const BM25_B = 0.75
const DETAIL_INDEX_CHARS = 500
const FIELD_REPEAT = { title: 3, tags: 2, description: 1, detail: 1 } as const

/**
 * Weighted index tokens. Returns a token multiset: repetition IS the weight.
 *
 * CJK runs emit each bigram twice and each single character once, so a bigram
 * match outweighs two loose character matches — which is the actual signal.
 */
export function indexTokens(text: string): string[] {
  const out: string[] = []
  const source = String(text ?? '').toLowerCase()
  for (const run of source.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    const chars = [...run]
    for (let i = 0; i < chars.length; i++) {
      out.push(chars[i]!)
      if (i + 1 < chars.length) {
        const bigram = chars[i]! + chars[i + 1]!
        out.push(bigram, bigram)
      }
    }
  }
  for (const word of source.match(/[a-z0-9_]+/g) ?? []) out.push(word)
  return out
}

function docTokens(entry: KbEntry): string[] {
  const push = (list: string[], token: string, times: number): void => {
    for (let i = 0; i < times; i++) list.push(token)
  }
  const tokens: string[] = []
  for (const t of indexTokens(entry.title)) push(tokens, t, FIELD_REPEAT.title)
  for (const tag of entry.tags) for (const t of indexTokens(tag)) push(tokens, t, FIELD_REPEAT.tags)
  for (const t of indexTokens(entry.description)) push(tokens, t, FIELD_REPEAT.description)
  for (const t of indexTokens(entry.detail.slice(0, DETAIL_INDEX_CHARS))) push(tokens, t, FIELD_REPEAT.detail)
  return tokens
}

/**
 * Length used for BM25 normalisation: the SEARCH SURFACE (title + description +
 * tags), not the body.
 *
 * Plain BM25 divides by whole-document length, which here means a thorough entry
 * with a long `detail` is penalised for being thorough — measured: a one-line memo
 * titled 「锁面与自由跳的判定争议」 outranked the entry that actually answers
 * 「锁面 自由跳」. The body still contributes term frequencies; it just does not
 * make the entry "too long to match".
 */
function surfaceLength(entry: KbEntry): number {
  let length = 0
  length += indexTokens(entry.title).length * FIELD_REPEAT.title
  for (const tag of entry.tags) length += indexTokens(tag).length * FIELD_REPEAT.tags
  length += indexTokens(entry.description).length * FIELD_REPEAT.description
  return length
}

export class KnowledgeBase {
  readonly root: string

  constructor(root: string) {
    this.root = root
  }

  get entriesDir(): string {
    return join(this.root, 'entries')
  }

  get lockPath(): string {
    return join(this.root, '.lock')
  }

  /** Create the on-disk layout before taking the lock (the lock lives under root). */
  private async ensure(): Promise<void> {
    await mkdir(this.entriesDir, { recursive: true })
  }

  async list(): Promise<KbEntry[]> {
    let files: string[]
    try {
      files = (await readdir(this.entriesDir)).filter((f) => f.endsWith('.json'))
    } catch {
      return []
    }
    const out: KbEntry[] = []
    for (const file of files) {
      try {
        out.push(KbEntrySchema.parse(JSON.parse(await readFile(join(this.entriesDir, file), 'utf8'))))
      } catch {
        // A malformed entry must not take the whole memory down.
        continue
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id))
  }

  async get(id: string): Promise<KbEntry> {
    if (!KB_ID_RE.test(id)) throw new Error(`kb entry id must look like kb001, got "${id}"`)
    const entry = (await this.list()).find((e) => e.id === id)
    if (entry === undefined) throw new Error(`unknown kb entry ${id}`)
    return entry
  }

  /**
   * Search by token overlap.
   *
   * `confidence: 'proposed'` entries are hidden unless asked for: they are the
   * ones an unverified report produced, and letting them into ordinary search
   * results is exactly how a KB becomes untrustworthy.
   */
  async search(
    query: string,
    options: { tag?: string; limit?: number; includeProposed?: boolean } = {}
  ): Promise<{ entries: KbBrief[]; total: number; scanned: number }> {
    const entries = await this.list()
    const qTokens = indexTokens(query)
    const qUnique = new Set(qTokens)
    const tag = options.tag?.trim().toLowerCase()
    const includeProposed = options.includeProposed === true
    const limit = Math.max(1, Math.min(options.limit ?? 5, 20))

    // Everything that will actually be considered, so IDF is computed over the
    // candidate set rather than the whole library (a tag filter must not be
    // scored against entries it excluded).
    const candidates = entries.filter((entry) => {
      if (!includeProposed && entry.confidence === 'proposed') return false
      if (tag !== undefined && !entry.tags.some((t) => t.toLowerCase() === tag)) return false
      return true
    })
    const docs = candidates.map((entry) => {
      const tokens = docTokens(entry)
      const tf = new Map<string, number>()
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
      // tf from every field; length from the search surface only (see surfaceLength).
      return { entry, tf, length: surfaceLength(entry) }
    })
    const totalLength = docs.reduce((sum, doc) => sum + doc.length, 0)
    const avgLength = docs.length === 0 ? 0 : totalLength / docs.length

    const df = new Map<string, number>()
    for (const token of qUnique) {
      let count = 0
      for (const doc of docs) if (doc.tf.has(token)) count += 1
      df.set(token, count)
    }
    const idf = (token: string): number => {
      const n = docs.length
      const d = df.get(token) ?? 0
      // Smoothed IDF: a term in every document contributes almost nothing.
      return Math.log(1 + (n - d + 0.5) / (d + 0.5))
    }
    const maxScore = [...qUnique].reduce((sum, token) => sum + idf(token) * (BM25_K1 + 1), 0)

    const scored: KbBrief[] = []
    for (const doc of docs) {
      let raw = 0
      for (const token of qUnique) {
        const tf = doc.tf.get(token) ?? 0
        if (tf === 0) continue
        const norm = 1 - BM25_B + BM25_B * (avgLength === 0 ? 1 : doc.length / avgLength)
        raw += idf(token) * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm))
      }
      // An empty query with a tag is a legitimate browse ("show me everything
      // tagged ad"), so it lists matches at score 0 instead of returning nothing.
      if (raw === 0 && !(qUnique.size === 0 && tag !== undefined)) continue
      const base = maxScore === 0 ? 0 : Math.min(1, raw / maxScore)
      // At comparable relevance, curated knowledge outranks an unvetted note.
      // Measured need: a memo titled 「锁面与自由跳的判定争议」 mentions the query
      // words twice (title + description) and so slightly outscores the canonical
      // entry, which explains the distinction without repeating the keywords. No
      // lexical scorer can separate "about the topic" from "is the topic"; this can.
      const score = Math.min(1, base * (doc.entry.confidence === 'verified' ? VERIFIED_BOOST : 1))
      scored.push({
        id: doc.entry.id,
        title: doc.entry.title,
        description: doc.entry.description,
        tags: doc.entry.tags,
        confidence: doc.entry.confidence,
        revision: doc.entry.revision,
        has_detail: doc.entry.detail.length > 0,
        n_commands: doc.entry.commands.length,
        score: Math.round(score * 1000) / 1000
      })
    }
    scored.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id))
    return { entries: scored.slice(0, limit), total: scored.length, scanned: entries.length }
  }

  /**
   * Add or merge. Never creates a near-duplicate.
   *
   * The return value is deliberately explicit about which of the three things
   * happened — created, merged, refused — because the caller (an LLM) has to be
   * told why nothing was written, or it will retry the same add forever.
   */
  async add(input: KbAddInput): Promise<KbAddResult> {
    const title = clamp(input.title, KB_LIMITS.title)
    if (title === '') throw new Error('a kb entry needs a title')
    const tags = dedupe(
      (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter((t) => TAG_RE.test(t)),
      KB_LIMITS.tags
    )
    const commands = dedupe(
      (input.commands ?? []).map((c) => clamp(c, KB_LIMITS.command)),
      KB_LIMITS.commands
    )
    const description = clamp(input.description, KB_LIMITS.description)
    const detail = clamp(input.detail, KB_LIMITS.detail)
    const source = clamp(input.source, KB_LIMITS.source)
    const confidence: KbConfidence = input.confidence ?? 'tentative'

    await this.ensure()
    return withLock(this.lockPath, async () => {
      const entries = await this.list()
      const myTitle = tokenize(title)

      // 1) Explicit merge target wins.
      if (input.merge_into !== undefined) {
        const target = entries.find((e) => e.id === input.merge_into)
        if (target === undefined) throw new Error(`unknown kb entry ${input.merge_into} to merge into`)
        const merged = await this.writeMerge(target, { description, detail, commands, tags, source, confidence })
        return { created: false, merged: true, entry: merged, similar: [], note: `merged into ${merged.id}` }
      }

      // 2) Exact / near duplicate -> merge or refuse.
      const ranked = entries
        .map((e) => ({ entry: e, score: similarity(myTitle, tokenize(e.title)) }))
        .filter((r) => r.score >= KB_DUPLICATE_THRESHOLD)
        .sort((a, b) => b.score - a.score)
      const best = ranked[0]
      if (best !== undefined) {
        const same = best.score >= 0.999
        if (same) {
          const merged = await this.writeMerge(best.entry, { description, detail, commands, tags, source, confidence })
          return {
            created: false,
            merged: true,
            entry: merged,
            similar: [],
            note: `this entry already existed as ${merged.id}; merged the new material into it (revision ${String(merged.revision)})`
          }
        }
        if (input.force !== true) {
          return {
            created: false,
            merged: false,
            entry: best.entry,
            similar: ranked.map((r) => ({ id: r.entry.id, title: r.entry.title, score: Math.round(r.score * 100) / 100 })),
            note:
              'a similar entry already exists; merge into it with merge_into, or narrow this one to the actual difference. ' +
              'Nothing was written.'
          }
        }
      }

      // 3) Create.
      await mkdir(this.entriesDir, { recursive: true })
      const id = this.nextId(entries.map((e) => e.id))
      const t = nowIso()
      const entry = KbEntrySchema.parse({
        id,
        title,
        description,
        detail,
        commands,
        tags,
        source,
        confidence,
        revision: 0,
        created_at: t,
        updated_at: t
      })
      await atomicWriteJson(join(this.entriesDir, `${id}.json`), entry)
      return {
        created: true,
        merged: false,
        entry,
        similar: ranked.map((r) => ({ id: r.entry.id, title: r.entry.title, score: Math.round(r.score * 100) / 100 })),
        note: 'created'
      }
    })
  }

  /** Promote a proposed entry to tentative/verified, or demote it. Commander-only. */
  async setConfidence(id: string, confidence: KbConfidence): Promise<KbEntry> {
    if (!(KB_CONFIDENCE as readonly string[]).includes(confidence)) {
      throw new Error(`unknown confidence ${confidence}; expected one of ${KB_CONFIDENCE.join(', ')}`)
    }
    await this.ensure()
    return withLock(this.lockPath, async () => {
      const entries = await this.list()
      const entry = entries.find((e) => e.id === id)
      if (entry === undefined) throw new Error(`unknown kb entry ${id}`)
      const next = KbEntrySchema.parse({ ...entry, confidence, updated_at: nowIso() })
      await atomicWriteJson(join(this.entriesDir, `${id}.json`), next)
      return next
    })
  }

  /** Merge material into an existing entry: union, keep the richer text, bump revision. */
  private async writeMerge(
    target: KbEntry,
    patch: { description: string; detail: string; commands: string[]; tags: string[]; source: string; confidence: KbConfidence }
  ): Promise<KbEntry> {
    const longer = (a: string, b: string): string => (b.length > a.length ? b : a)
    const rank: Record<KbConfidence, number> = { proposed: 0, tentative: 1, verified: 2 }
    const next = KbEntrySchema.parse({
      ...target,
      description: longer(target.description, patch.description),
      detail: longer(target.detail, patch.detail),
      commands: dedupe([...target.commands, ...patch.commands], KB_LIMITS.commands),
      tags: dedupe([...target.tags, ...patch.tags], KB_LIMITS.tags),
      source: longer(target.source, patch.source),
      confidence: rank[patch.confidence] > rank[target.confidence] ? patch.confidence : target.confidence,
      revision: target.revision + 1,
      updated_at: nowIso()
    })
    await atomicWriteJson(join(this.entriesDir, `${next.id}.json`), next)
    return next
  }

  private nextId(existing: readonly string[]): string {
    let n = existing.length + 1
    const taken = new Set(existing)
    while (taken.has(`kb${String(n).padStart(3, '0')}`)) n += 1
    return `kb${String(n).padStart(3, '0')}`
  }
}
