// Shared session working-directory resolution.
//
// The tool surface (`src/host/tools.ts`) and the read-only view route
// (`src/host/webrow.ts`) MUST agree on which `.alkaid/` is "the" engagement for a
// session. They used to differ: `cwdOf` preferred the live `workingDirectory`
// service while `createSessionResolver` preferred the immutable `header.cwd`, so
// after an operator switched into a sub-directory the panel read a different,
// frozen `.alkaid/` — the graph looked frozen while real work continued elsewhere
// (BUG-001). Both now resolve through this single helper.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

const overrides = new Map<string, string>()
const bases = new Map<string, string>()

/**
 * Where pins are remembered. A pin that lives only in memory is lost on the next app
 * start, and a resumed session then reads whatever `.alkaid/` happens to sit in its
 * working directory — i.e. the other client's engagement, silently.
 */
/**
 * Persistence is skipped under test unless a test sets DSH_HOME explicitly.
 *
 * The same lesson as the precedent index: a plugin that writes to the real home from a
 * test run leaves junk behind, and here the junk is a session pin pointing at a temp
 * directory that no longer exists.
 */
function persistenceAllowed(): boolean {
  // Explicit path wins (tests, headless hosts); otherwise never persist while running
  // under vitest. `DSH_HOME` cannot be the signal here — the harness exports it, so it
  // is always set and the guard would never fire.
  if (typeof process.env.ALKAID_PINS_PATH === 'string' && process.env.ALKAID_PINS_PATH !== '') return true
  return process.env.VITEST !== 'true'
}

function pinsPath(): string {
  const explicit = process.env.ALKAID_PINS_PATH
  if (typeof explicit === 'string' && explicit !== '') return resolve(explicit)
  const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.cwd(), '.dsh')
  return join(home, 'alkaid-session-pins.json')
}

let loaded = false

function loadPins(): void {
  if (loaded) return
  loaded = true
  if (!persistenceAllowed()) return
  try {
    const raw = JSON.parse(readFileSync(pinsPath(), 'utf8')) as {
      pins?: Record<string, { dir?: string; base?: string }>
    }
    let dropped = 0
    for (const [id, value] of Object.entries(raw.pins ?? {})) {
      // A pin pointing at a directory that no longer exists is worse than no pin: it
      // answers "this engagement" with a path that holds no graph, and the session then
      // looks like a worker without an assignment. Drop it and fall back to the cwd.
      if (typeof value?.dir !== 'string' || value.dir === '') continue
      if (!existsSync(value.dir)) {
        dropped += 1
        continue
      }
      overrides.set(id, value.dir)
      if (typeof value?.base === 'string' && value.base !== '') bases.set(id, value.base)
    }
    if (dropped > 0) savePins()
  } catch {
    // No file yet, or unreadable: pins simply start empty.
  }
}

function savePins(): void {
  if (!persistenceAllowed()) return
  try {
    const path = pinsPath()
    mkdirSync(dirname(path), { recursive: true })
    const pins: Record<string, { dir: string; base?: string }> = {}
    for (const [id, dir] of overrides) {
      const base = bases.get(id)
      pins[id] = base === undefined ? { dir } : { dir, base }
    }
    writeFileSync(path, JSON.stringify({ version: 1, pins }, null, 2) + '\n', 'utf8')
  } catch {
    // Persistence is a convenience: never fail a tool call over it.
  }
}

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
  loadPins()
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
  loadPins()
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
  if (!existsSync(dir)) return
  if (base !== undefined && !bases.has(id)) bases.set(id, resolve(base))
  overrides.set(id, dir)
  savePins()
}

/** Drop the pin (tests, and a session that returns to its working directory). */
export function clearSessionEngagement(session: any): void {
  const id = idOf(session)
  if (id === null) return
  overrides.delete(id)
  savePins()
}

/** Forget every pin. Tests only: production session ids never repeat. */
export function resetSessionEngagements(): void {
  overrides.clear()
  bases.clear()
  loaded = true
}
