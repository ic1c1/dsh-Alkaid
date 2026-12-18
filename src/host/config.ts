// Row configuration for `dsh-alkaid/commander` and `dsh-alkaid/worker` (CTF mode).
//
// The values arrive as untrusted YAML from the profile's patch file, so every field is read
// defensively: a malformed entry is dropped rather than allowed to throw during activation,
// which would take the whole agent preset down.
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

function envString(name: string): string | undefined {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** `<DSH_HOME>`, resolved the same way the rest of the host resolves it. */
export function dshHomeOf(): string {
  const env = process.env.DSH_HOME ?? process.env.DSH_HOME_DIR
  if (typeof env === 'string' && env.trim() !== '') return env.trim()
  return join(homedir(), '.dsh')
}

/**
 * Derived index over past engagements, used by recall for precedents.
 *
 * It is a CACHE, not a store: everything in it can be rebuilt from the engagement directories.
 * OFF by default — the model is strictly per-project, and a default-on cross-project recall
 * would let a worker in competition B reason from competition A's conclusions.
 * Opt in with `ALKAID_INDEX_PATH` (or `index.root` in the row config).
 */
export function precedentIndexPath(): string | null {
  const env = process.env.ALKAID_INDEX_PATH
  if (typeof env === 'string' && env.trim() !== '') return resolve(env.trim())
  return null
}

/** `index.root` from the row config, else the opt-in default. */
export function precedentIndexOf(config: unknown): string | null {
  if (isObject(config) && isObject(config.index)) {
    const root = asString(config.index.root)
    if (root !== undefined) return resolve(root)
  }
  return precedentIndexPath()
}

/**
 * Options for the CTF tool surface.
 *
 * `slotsFile` and `teamFile` point several sessions at ONE ledger and ONE roster, which is the
 * whole point in a team: a per-engagement file makes every session believe the containers are
 * free. `operator` names this installation so the ledger can tell "mine" from "theirs".
 */
export function ctfToolOptionsOf(config: unknown): { slotsFile?: string; teamFile?: string; operator?: string } {
  const ctf = isObject(config) && isObject(config.ctf) ? config.ctf : undefined
  const out: { slotsFile?: string; teamFile?: string; operator?: string } = {}
  // Config first, environment second. The environment fallback exists because the alternative
  // for a team is editing a YAML inside node_modules — which nobody does twice.
  const slots = asString(ctf?.slotsFile) ?? envString('ALKAID_CTF_SLOTS_FILE')
  if (slots !== undefined) out.slotsFile = resolve(slots)
  const team = asString(ctf?.teamFile) ?? envString('ALKAID_CTF_TEAM_FILE')
  if (team !== undefined) out.teamFile = resolve(team)
  const operator = asString(ctf?.operator) ?? envString('ALKAID_CTF_OPERATOR')
  if (operator !== undefined) out.operator = operator
  return out
}
