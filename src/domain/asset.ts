import { z } from 'zod'

/**
 * One in-scope thing that can be tested: the denominator behind "I checked it".
 *
 * Adapted from ARTEX's asset graph (`db/task_scope.go`, `agent/tools_insert.go`), with one
 * deliberate difference: ARTEX keeps a global Postgres asset truth库 shared across tasks,
 * while Alkaid keeps assets INSIDE the engagement. A global store would be a knowledge base
 * with a write side — exactly the thing this project removed — and it would have to answer
 * "whose asset is this" long before it pays off. Per-engagement is enough for the property
 * that matters: coverage that cannot drift.
 *
 * The rule carried over from ARTEX verbatim: **the agent submits raw observations, the
 * program computes identity**. A worker that finds `/api/v1/orders?id=7` and another that
 * finds `/api/v1/orders?id=9` are looking at one asset, and neither is asked to say so.
 */
export const ASSET_TYPES = ['host', 'endpoint', 'service', 'app', 'ip'] as const
export type AssetType = (typeof ASSET_TYPES)[number]

export const AssetSchema = z.object({
  id: z.string().regex(/^as\d{3,}$/, 'asset id must be asNNN'),
  type: z.enum(ASSET_TYPES),
  /** What the worker actually saw, verbatim. Never rewritten by the program. */
  label: z.string().min(1),
  /**
   * Program-computed identity: `<type>:<normalised form>`. Two labels normalising to the
   * same key are one asset, so a hundred IDOR probes do not become a hundred assets.
   */
  key: z.string().min(1),
  /** Evidence paths or ids the worker attaches when it files the asset. */
  evidence: z.array(z.string()).default([]),
  created_at: z.string().min(1)
})
export type Asset = z.infer<typeof AssetSchema>

/** Strip scheme, userinfo, default ports, query, fragment; lowercase the host. */
export function normaliseLabel(type: AssetType, label: string): string {
  let value = String(label ?? '').trim()
  if (value === '') return ''
  // A URL keeps its path: the path is the endpoint. The query does NOT get expanded —
  // expanding parameter values turns one endpoint into N "assets" and destroys the
  // denominator (ARTEX makes the same choice).
  const withoutFragment = value.split('#')[0] ?? value
  const withoutQuery = withoutFragment.split('?')[0] ?? withoutFragment
  let hostPart = withoutQuery
  let path = ''
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(withoutQuery)
  if (scheme !== null) {
    const rest = withoutQuery.slice(scheme[0].length)
    const slash = rest.indexOf('/')
    hostPart = slash === -1 ? rest : rest.slice(0, slash)
    path = slash === -1 ? '' : rest.slice(slash)
  } else {
    const slash = withoutQuery.indexOf('/')
    if (slash !== -1) {
      hostPart = withoutQuery.slice(0, slash)
      path = withoutQuery.slice(slash)
    }
  }
  hostPart = hostPart.replace(/^[^@]*@/, '').toLowerCase()
  // Drop default ports so `https://h:443/x` and `https://h/x` are one asset.
  hostPart = hostPart.replace(/:443$/, '').replace(/:80$/, '')
  if (path === '/') path = ''
  return `${hostPart}${path}`.toLowerCase()
}

/** Identity of an asset for dedupe: type plus the normalised label. */
export function assetKey(type: AssetType, label: string): string {
  return `${type}:${normaliseLabel(type, label)}`
}

/** Best-effort type from a raw label, so workers do not have to classify twice. */
export function inferAssetType(label: string): AssetType {
  const value = String(label ?? '').trim().toLowerCase()
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return 'ip'
  if (/:\d{2,5}(\/|$)/.test(value)) return 'service'
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value) && /\/[^/]/.test(value)) return 'endpoint'
  if (value.includes('/')) return 'endpoint'
  return 'host'
}
