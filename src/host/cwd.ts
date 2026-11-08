// Shared session working-directory resolution.
//
// The tool surface (`src/host/tools.ts`) and the read-only view route
// (`src/host/webrow.ts`) MUST agree on which `.alkaid/` is "the" engagement for a
// session. They used to differ: `cwdOf` preferred the live `workingDirectory`
// service while `createSessionResolver` preferred the immutable `header.cwd`, so
// after an operator switched into a sub-directory the panel read a different,
// frozen `.alkaid/` — the graph looked frozen while real work continued elsewhere
// (BUG-001). Both now resolve through this single helper.

import { isAbsolute, resolve, sep } from 'node:path'

const overrides = new Map<string, string>()
const bases = new Map<string, string>()

function idOf(session: any): string | null {
  const id = session?.id ?? session?.sessionId
  return typeof id === 'string' && id !== '' ? id : null
}

/** The host `workingDirectory` answer, ignoring any engagement pin. */
function rawLiveCwd(ctx: any, session: any): string | null {  if (session === undefined || session === null) return null
  try {
    const wd = ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory
    if (wd === undefined || wd === null || typeof wd.get !== 'function') return null
    const dir = wd.get(session)
    return typeof dir === 'string' && dir.length > 0 ? dir : null
  } catch {
    return null
  }
}

/**
 * The live working directory of a session.
 *
 * An engagement pin wins: it is the directory this session currently works in, and
 * the panel must show the same one the tools write to.
 */
export function liveSessionCwd(ctx: any, session: any): string | null {
  const id = idOf(session)
  if (id !== null) {
    const pinned = overrides.get(id)
    if (pinned !== undefined) return pinned
  }
  return rawLiveCwd(ctx, session)
}

/**
 * The directory engagement pins must stay inside: the session's working directory
 * as it was before the first pin. Recorded so a pinned session cannot be used to
 * walk up or sideways out of the operator's workspace.
 */
export function engagementBaseDir(ctx: any, session: any): string | null {
  const id = idOf(session)
  if (id === null) return rawLiveCwd(ctx, session)
  const known = bases.get(id)
  if (known !== undefined) return known
  const raw = rawLiveCwd(ctx, session)
  if (raw !== null) bases.set(id, raw)
  return raw
}

/** True when `target` is `base` or below it (case-insensitive on Windows). */
export function withinDir(base: string, target: string): boolean {
  if (!isAbsolute(base) || !isAbsolute(target)) return false
  const fold = (value: string): string => {
    const resolved = resolve(value)
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const b = fold(base)
  const t = fold(target)
  return t === b || t.startsWith(b.endsWith(sep) ? b : b + sep)
}

/**
 * Pin this session to an engagement directory (already validated + created).
 *
 * `base` is the workspace the pin was resolved against. Recording it here matters:
 * `engagementBaseDir` derives the base from the host's working-directory service,
 * which a caller-supplied cwd (tests, headless hosts) does not provide — and without
 * it a second pin resolves relative to the FIRST pin (`one` -> `one/one`).
 */
export function pinSessionEngagement(session: any, dir: string, base?: string): void {
  const id = idOf(session)
  if (id === null) return
  if (base !== undefined && !bases.has(id)) bases.set(id, resolve(base))
  overrides.set(id, dir)
}

/** Drop the pin (tests, and a session that returns to its working directory). */
export function clearSessionEngagement(session: any): void {
  const id = idOf(session)
  if (id === null) return
  overrides.delete(id)
}

/** Forget every pin. Tests only: production session ids never repeat. */
export function resetSessionEngagements(): void {
  overrides.clear()
  bases.clear()
}
