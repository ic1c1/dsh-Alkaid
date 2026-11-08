// Recall sources: what can be searched, and how each source is produced.
//
// Three sources, deliberately kept apart because they age differently:
//
//   graph      — this engagement's facts / intents / reports. Authoritative,
//                written by the engine, never duplicated anywhere.
//   precedent  — a DERIVED index over past engagements (origin, goal, fact titles
//                and summaries). Regenerable from the engagement directories, so it
//                cannot become a curated opinion store: nothing is authored here.
//   doctrine   — read-only markdown the operator (or a skill pack) dropped into
//                <DSH_HOME>/alkaid-doctrine. There is no write tool for it, which is
//                the point: doctrine is edited by a human, not accumulated by an
//                agent. That is the whole difference from the removed knowledge base.
import { mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { AlkaidEngine } from '../engine/engine.js'
import { atomicWriteJson, existsPath, readJson, withLock } from '../graph/lock.js'
import type { RecallDoc } from './engine.js'

/** Bounds, so a long engagement cannot make the derived index unbounded. */
export const PRECEDENT_FACT_CAP = 200
export const PRECEDENT_INTENT_CAP = 200
/** How many engagements the derived index keeps (newest first). */
export const PRECEDENT_ENGAGEMENT_CAP = 50

/** This engagement, as searchable documents. */
export async function graphDocs(engine: AlkaidEngine): Promise<RecallDoc[]> {
  const [facts, intents, reports] = await Promise.all([
    engine.store.listFacts(),
    engine.store.listIntents(),
    engine.listReports()
  ])
  const docs: RecallDoc[] = []
  for (const fact of facts) {
    if (fact.id === 'goal') continue
    docs.push({
      id: fact.id,
      scope: 'graph',
      title: fact.title,
      summary: fact.summary,
      ...(fact.doc === null || fact.doc === '' ? {} : { body: fact.doc }),
      meta: {
        kind: 'fact',
        ...(fact.source_intent === null ? {} : { from_intent: fact.source_intent }),
        evidence: String(fact.evidence.length)
      }
    })
  }
  for (const intent of intents) {
    docs.push({
      id: intent.id,
      scope: 'graph',
      title: intent.description,
      summary: intent.to === null ? 'open intent' : `closed by ${intent.to}`,
      ...(intent.doc === null || intent.doc === '' ? {} : { body: intent.doc }),
      meta: { kind: 'intent', claimed_by: intent.claimed_by ?? 'none', from: intent.from.join(',') }
    })
  }
  for (const report of reports.slice(-50)) {
    docs.push({
      id: report.id,
      scope: 'graph',
      title: `report ${report.kind} (${report.assignment_id})`,
      // Reports are raw worker output: cap what recall can carry back.
      summary: report.text.slice(0, 1000),
      meta: { kind: 'report', facts: report.facts.join(',') }
    })
  }
  return docs
}

export interface PrecedentEntry {
  root: string
  origin: string
  goal: string
  status: string
  created_at: string
  updated_at: string
  facts: { id: string; title: string; summary: string }[]
  intents: { id: string; description: string }[]
}

export interface PrecedentIndex {
  version: 1
  engagements: PrecedentEntry[]
}

const EMPTY_INDEX: PrecedentIndex = { version: 1, engagements: [] }

async function readIndex(indexPath: string): Promise<PrecedentIndex> {
  try {
    const raw = await readJson<PrecedentIndex>(indexPath)
    if (!Array.isArray(raw.engagements)) return { ...EMPTY_INDEX }
    return { version: 1, engagements: raw.engagements }
  } catch {
    return { ...EMPTY_INDEX }
  }
}

/**
 * Record (or refresh) this engagement in the derived index.
 *
 * Called when an engagement is created and when it is handed over — the two moments
 * its state is worth remembering. Bounded by caps, and keyed by absolute root so a
 * second call replaces rather than duplicates.
 */
export async function refreshPrecedent(root: string, indexPath: string): Promise<PrecedentEntry | null> {
  const engine = new AlkaidEngine(root)
  if (!(await engine.exists())) return null
  const [project, facts, intents] = await Promise.all([
    engine.store.loadProject(),
    engine.store.listFacts(),
    engine.store.listIntents()
  ])
  const entry: PrecedentEntry = {
    root,
    origin: project.origin,
    goal: project.goal,
    status: project.status,
    created_at: project.created_at,
    updated_at: new Date().toISOString(),
    facts: facts
      .filter((f) => f.id !== 'goal')
      .slice(-PRECEDENT_FACT_CAP)
      .map((f) => ({ id: f.id, title: f.title, summary: f.summary })),
    intents: intents
      .slice(-PRECEDENT_INTENT_CAP)
      .map((i) => ({ id: i.id, description: i.description }))
  }
  await mkdir(join(indexPath, '..'), { recursive: true })
  // Read-modify-write under a lock: two engagements can be handed over at once, and
  // a lost update here means silently forgetting an engagement.
  await withLock(`${indexPath}.lock`, async () => {
    const index = await readIndex(indexPath)
    const next: PrecedentIndex = {
      version: 1,
      engagements: [...index.engagements.filter((e) => e.root !== root), entry]
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        .slice(0, PRECEDENT_ENGAGEMENT_CAP)
    }
    await atomicWriteJson(indexPath, next)
  })
  return entry
}

/** Past engagements, as searchable documents (summaries only — depth stays on disk). */
export async function precedentDocs(indexPath: string, limit = 20): Promise<RecallDoc[]> {
  const index = await readIndex(indexPath)
  const docs: RecallDoc[] = []
  let seen = 0
  for (const engagement of index.engagements) {
    if (seen >= limit) break
    // A root that no longer exists is a ghost: the index is derived, so skipping it
    // is correct and needs no cleanup pass.
    if (!(await existsPath(engagement.root))) continue
    seen += 1
    const label = `${engagement.origin} · ${engagement.goal.slice(0, 60)}`
    docs.push({
      id: engagement.root,
      scope: 'precedent',
      title: `engagement ${engagement.origin}`,
      summary: engagement.goal,
      tags: ['engagement', engagement.status],
      meta: { root: engagement.root, updated_at: engagement.updated_at, status: engagement.status }
    })
    for (const fact of engagement.facts) {
      docs.push({
        id: `${engagement.root}#${fact.id}`,
        scope: 'precedent',
        title: fact.title,
        summary: fact.summary,
        tags: [engagement.origin],
        meta: { root: engagement.root, fact: fact.id, engagement: label, updated_at: engagement.updated_at }
      })
    }
  }
  return docs
}

export interface DoctrineEntry {
  id: string
  title: string
  tags: string[]
  body: string
  path: string
}

/**
 * Parse one doctrine markdown file: front-matter (id/title/tags) + body.
 *
 * The front-matter is read by hand rather than with a YAML parser. It is four flat
 * fields, and a bare `yaml` import turned out to be the only runtime dependency this
 * project added to its critical import path — a cost with no payoff, and one more way
 * for the host to fail loading the worker module.
 */
export function parseDoctrineFile(path: string, text: string): DoctrineEntry {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  let meta: Record<string, unknown> = {}
  let body = text
  if (match !== null) {
    meta = parseFlatFrontMatter(match[1]!)
    body = text.slice(match[0].length)
  }
  const fallbackId = path.replace(/\\/g, '/').split('/').pop()?.replace(/\.md$/i, '') ?? path
  const tags = Array.isArray(meta.tags)
    ? meta.tags.map((t) => String(t))
    : typeof meta.tags === 'string'
      ? String(meta.tags).split(/[,\s]+/).filter((t) => t !== '')
      : []
  return {
    id: typeof meta.id === 'string' && meta.id !== '' ? meta.id : fallbackId,
    title: typeof meta.title === 'string' && meta.title !== '' ? meta.title : fallbackId,
    tags,
    body: body.trim(),
    path
  }
}

/**
 * Read `key: value` pairs, with `[a, b]` recognised as a list.
 *
 * Deliberately not a YAML parser: unknown keys are ignored, quoting is stripped, and
 * a malformed line is skipped instead of aborting the whole corpus.
 */
function parseFlatFrontMatter(raw: string): Record<string, unknown> {
  const meta: Record<string, unknown> = {}
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    const key = match[1]!
    const value = match[2]!.trim().replace(/^["']|["']$/g, '')
    if (value.startsWith('[') && value.endsWith(']')) {
      meta[key] = value
        .slice(1, -1)
        .split(',')
        .map((item) => item.trim().replace(/^["']|["']$/g, ''))
        .filter((item) => item !== '')
      continue
    }
    meta[key] = value
  }
  return meta
}

/** Every doctrine entry on disk. Missing directory is an empty corpus, not an error. */
export async function loadDoctrine(root: string): Promise<DoctrineEntry[]> {
  let files: string[]
  try {
    files = (await readdir(root)).filter((f) => f.toLowerCase().endsWith('.md')).sort()
  } catch {
    return []
  }
  const entries: DoctrineEntry[] = []
  for (const file of files) {
    try {
      entries.push(parseDoctrineFile(join(root, file), await readFile(join(root, file), 'utf8')))
    } catch {
      continue
    }
  }
  return entries
}

export async function doctrineDocs(root: string): Promise<RecallDoc[]> {
  const entries = await loadDoctrine(root)
  return entries.map((entry) => ({
    id: `doctrine/${entry.id}`,
    scope: 'doctrine',
    title: entry.title,
    summary: firstSentence(entry.body).slice(0, 240),
    body: entry.body,
    tags: entry.tags,
    meta: { file: entry.path }
  }))
}

export async function findDoctrine(root: string, id: string): Promise<DoctrineEntry | null> {
  const wanted = id.replace(/^doctrine\//, '')
  const entries = await loadDoctrine(root)
  return entries.find((entry) => entry.id === wanted) ?? null
}

/** First non-heading line of a markdown body, as a one-line summary. */
function firstSentence(body: string): string {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('|') || trimmed.startsWith('>')) continue
    return trimmed.replace(/^[-*]\s+/, '').slice(0, 240)
  }
  return body.split(/\r?\n/).find((l) => l.trim() !== '')?.slice(0, 240) ?? ''
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
