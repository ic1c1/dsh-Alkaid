/**
 * One browser, one driver.
 *
 * Playwright is a single MCP server shared by every worker in the session: two of them driving it
 * at once click each other's buttons — one closes a tab the other is reading, one types into the
 * wrong field. A live run hit this and "solved" it with a sentence in the doctrine, which is not a
 * solution.
 *
 * The lease is deliberately dumb: a file with an owner, an id and a heartbeat. A worker takes it
 * before touching the browser, renews it while working, and releases it when done. Nothing else can
 * take it until then, and an abandoned lease expires so a dead worker cannot lock the team out.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteJson } from '../graph/lock.js'

export interface BrowserLease {
  owner: string
  /** What it is being used for — a worker's assignment id, or the commander's reason. */
  purpose: string
  acquired_at: number
  /** Last heartbeat; the lease expires when this goes stale. */
  renewed_at: number
}

export interface LeaseFile {
  lease: BrowserLease | null
  /** Free-form note appended when a lease is forcibly taken over. */
  last_evicted: string | null
}

/** A worker that dies mid-task must not lock the browser for the rest of the competition. */
export const LEASE_TTL_MS = 10 * 60_000

export function leasePath(engagementDir: string): string {
  return join(engagementDir, '.alkaid', 'ctf-browser-lease.json')
}

export function readLease(engagementDir: string): LeaseFile {
  const path = leasePath(engagementDir)
  if (!existsSync(path)) return { lease: null, last_evicted: null }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<LeaseFile>
    return {
      lease: raw.lease === undefined ? null : (raw.lease as BrowserLease | null),
      last_evicted: typeof raw.last_evicted === 'string' ? raw.last_evicted : null
    }
  } catch {
    return { lease: null, last_evicted: null }
  }
}

export async function writeLease(engagementDir: string, file: LeaseFile): Promise<void> {
  await atomicWriteJson(leasePath(engagementDir), file)
}

export function leaseOf(file: LeaseFile, now: number, ttlMs = LEASE_TTL_MS): BrowserLease | null {
  if (file.lease === null) return null
  if (now - file.lease.renewed_at > ttlMs) return null
  return file.lease
}

export type AcquireResult =
  | { ok: true; lease: BrowserLease }
  | { ok: false; holder: BrowserLease; waited_ms: number; reason: string }

/** Take the browser, or find out who has it and for how long. */
export function acquireLease(
  file: LeaseFile,
  owner: string,
  purpose: string,
  now: number,
  ttlMs = LEASE_TTL_MS
): { result: AcquireResult; file: LeaseFile } {
  const current = leaseOf(file, now, ttlMs)
  if (current !== null && current.owner !== owner) {
    return {
      result: {
        ok: false,
        holder: current,
        waited_ms: now - current.acquired_at,
        reason:
          `the browser is held by ${current.owner} for "${current.purpose}" ` +
          `(${String(Math.round((now - current.acquired_at) / 1000))}s). Playwright is one shared ` +
          'instance: two drivers click each other\'s buttons. Wait, or report `waiting` and let the ' +
          'commander serialise the work.'
      },
      file
    }
  }
  const lease: BrowserLease = {
    owner,
    purpose,
    acquired_at: current !== null && current.owner === owner ? current.acquired_at : now,
    renewed_at: now
  }
  return { result: { ok: true, lease }, file: { ...file, lease } }
}

export function renewLease(file: LeaseFile, owner: string, now: number): LeaseFile {
  if (file.lease === null || file.lease.owner !== owner) return file
  return { ...file, lease: { ...file.lease, renewed_at: now } }
}

export function releaseLease(file: LeaseFile, owner: string, now: number): { ok: boolean; file: LeaseFile } {
  if (file.lease === null) return { ok: true, file }
  if (file.lease.owner !== owner) return { ok: false, file }
  return { ok: true, file: { ...file, lease: null, last_evicted: `released by ${owner} at ${new Date(now).toISOString()}` } }
}
