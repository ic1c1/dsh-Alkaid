// Explicit schema migration for `.alkaid/`. Version is carried on project.json.
// v0 (legacy, no schema_version) -> v1 is a stamp-on-read upgrade.
//
// v1 -> v2 added only OPTIONAL, defaulted fields — `fact.doc`, `intent.doc`,
// `project.deadline_at`, `assignment.brief/template/timebox_ms/deadline_at` and
// the `handover.json` snapshot. Zod fills the defaults on read, so existing
// records stay readable and no file is rewritten; only the version stamp moves.
// Future STRUCTURAL changes add their own step function here.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteJson } from '../graph/lock.js'

export const CURRENT_SCHEMA_VERSION = 2

export async function migrate(root: string): Promise<number> {
  const file = join(root, 'project.json')
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    // No graph yet — nothing to migrate.
    return CURRENT_SCHEMA_VERSION
  }
  const proj = JSON.parse(raw) as Record<string, unknown>
  const current = typeof proj.schema_version === 'number' ? proj.schema_version : 0
  if (current >= CURRENT_SCHEMA_VERSION) return CURRENT_SCHEMA_VERSION
  // Future stepwise migrations would run here for versions < CURRENT.
  proj.schema_version = CURRENT_SCHEMA_VERSION
  await atomicWriteJson(file, proj)
  return CURRENT_SCHEMA_VERSION
}
