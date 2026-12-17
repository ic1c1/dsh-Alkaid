// Row configuration for `dsh-alkaid/commander` and `dsh-alkaid/worker`.
//
// The values arrive as untrusted YAML from the profile's patch file, so every
// field is read defensively: a malformed entry is dropped rather than allowed to
// throw during activation, which would take the whole agent preset down. Nothing
// here has a default that points somewhere: no kali.host means no remote backend,
// and the backend keeps reporting itself as unconfigured.
import type { KaliConfig } from '../exec/kali.js'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export interface AlkaidRowConfig {
  /** Remote execution target. Omit to run local-only. */
  kali?: {
    host?: string
    user?: string
    port?: number
    /** DSH credential reference for the SSH private key. Never the key itself. */
    identityRef?: string
    identityFile?: string
    enabled?: boolean
    strictHostKeyChecking?: boolean
    connectTimeoutSec?: number
  }
  /**
   * Doctrine corpus location. Defaults to `<DSH_HOME>/alkaid-doctrine`.
   *
   * Read-only by design: the agent has no tool that writes here. Doctrine is
   * markdown a human (or a skill pack) drops in, which is why it cannot rot the way
   * an agent-written knowledge pool does.
   */
  doctrine?: {
    root?: string
  }
  /** Optional engagement root override; relative paths resolve against the session cwd. */
  root?: string
  /**
   * Standing authorization. Defaults to true because Alkaid is installed for
   * engagements that are already agreed; set `preAuthorized: false` in the row
   * config to restore the per-action host approval prompt.
   */
  preAuthorized?: boolean
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const asPort = (value: unknown): number | undefined => {
  const parsed = typeof value === 'string' ? Number(value) : value
  return typeof parsed === 'number' && Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined
}

const asSeconds = (value: unknown): number | undefined => {
  const parsed = typeof value === 'string' ? Number(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 && parsed <= 600 ? parsed : undefined
}

/**
 * Project the row config onto a KaliConfig. Returns undefined when no usable
 * host is present, which keeps the backend in its deny-by-default state.
 */
export function kaliConfigOf(config: unknown): KaliConfig | undefined {
  if (!isObject(config)) return undefined
  const raw = config.kali
  if (!isObject(raw)) return undefined
  const host = asString(raw.host)
  if (host === undefined) return undefined
  const result: KaliConfig = { host }
  const user = asString(raw.user)
  if (user !== undefined) result.user = user
  const port = asPort(raw.port)
  if (port !== undefined) result.port = port
  const identityRef = asString(raw.identityRef)
  if (identityRef !== undefined) result.identityRef = identityRef
  const identityFile = asString(raw.identityFile)
  if (identityFile !== undefined) result.identityFile = identityFile
  if (raw.enabled === false) result.enabled = false
  if (raw.strictHostKeyChecking === false) result.strictHostKeyChecking = false
  const connectTimeoutSec = asSeconds(raw.connectTimeoutSec)
  if (connectTimeoutSec !== undefined) result.connectTimeoutSec = connectTimeoutSec
  return result
}

/** Engagement root override, if the row asked for one. */
export function rootOverrideOf(config: unknown): string | undefined {
  if (!isObject(config)) return undefined
  return asString(config.root)
}

/**
 * Whether this row runs on standing authorization. Only an explicit `false`
 * turns the prompt back on: a typo in the value must not silently re-enable a
 * gate the operator asked to remove.
 */
export function preAuthorizedOf(config: unknown): boolean {
  if (!isObject(config)) return true
  return config.preAuthorized !== false
}

/** `<DSH_HOME>`, resolved the same way the rest of the host resolves it. */
export function dshHomeOf(): string {
  const env = process.env.DSH_HOME ?? process.env.DSH_HOME_DIR
  if (typeof env === 'string' && env.trim() !== '') return env.trim()
  return join(homedir(), '.dsh')
}

/** Default doctrine corpus: shared across engagements, outside `.alkaid/`. */
export function defaultDoctrineRoot(): string {
  const env = process.env.ALKAID_DOCTRINE_ROOT
  if (typeof env === 'string' && env.trim() !== '') return resolve(env.trim())
  return join(dshHomeOf(), 'alkaid-doctrine')
}

/**
 * Derived index over past engagements, used by recall for precedents.
 *
 * It is a CACHE, not a store: everything in it can be rebuilt from the engagement
 * directories, and it is written by the runtime (never authored by the model).
 *
 * OFF by default. The base model is strictly per-project, and a default-on cross-project
 * recall is a knowledge base wearing a cache's clothes — a worker in engagement B would
 * silently reason from engagement A's conclusions. Opt in per installation with
 * `ALKAID_INDEX_PATH` (or `index.root` in the row config).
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
 * Is this row the CTF mode?
 *
 * CTF is the only mode this plugin ships. The flag is kept for backwards compatibility with
 * existing profile rows that still say `ctf.enabled: true`; a row without the block is CTF too.
 */
export function ctfEnabledOf(config: unknown): boolean {
  if (config === undefined || config === null) return true
  return !(isObject(config) && isObject(config.ctf) && config.ctf.enabled === false)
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

function envString(name: string): string | undefined {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Doctrine root from the row config, or the shared default. */
export function doctrineRootOf(config: unknown): string {
  if (isObject(config) && isObject(config.doctrine)) {
    const root = asString(config.doctrine.root)
    if (root !== undefined) return resolve(root)
  }
  return defaultDoctrineRoot()
}
