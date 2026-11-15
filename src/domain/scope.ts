// Target extraction and scope matching.
//
// A mandate's `targets` used to be declarative only: `authorize()` checked a
// target when the caller passed one, and `execStart` never did, so the list in
// the credential had no effect on what actually ran. This module closes that:
// it reads the endpoints out of a command line and answers whether every one of
// them is inside the mandate.
//
// It is deliberately conservative in one direction and honest in the other:
//   - anything it can recognise as an endpoint must match, or the command is
//     refused before a process starts;
//   - a command with no recognisable endpoint is allowed through, because a
//     local `whoami` is not a scope violation. That residual gap is documented
//     in README §8 rather than papered over.

const IPV4 = /(?<![\w.-])((?:\d{1,3}\.){3}\d{1,3})(?:\/(\d{1,2}))?(?![\w.-])/g
const URL_PATTERN = /\bhttps?:\/\/[^\s'"`<>]+/gi
/** `ssh://user@host:port` and plain `user@host` (host part only). */
const USER_AT_HOST = /(?:^|\s)[\w.-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?=[:/\s]|$)/g

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0'])

/** Parse one dotted quad to an unsigned 32-bit number, or null when invalid. */
export function ipv4ToInt(value: string): number | null {
  const parts = value.split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    out = (out << 8) | n
  }
  return out >>> 0
}

function maskOf(bits: number): number {
  if (bits <= 0) return 0
  if (bits >= 32) return 0xffffffff
  return (0xffffffff << (32 - bits)) >>> 0
}

/** Whether an IPv4 address sits inside a `a.b.c.d/nn` range. */
export function ipv4InCidr(address: string, cidr: string): boolean {
  const [base, bitsText] = cidr.split('/')
  if (bitsText === undefined) return false
  const ip = ipv4ToInt(address)
  const network = ipv4ToInt(base ?? '')
  const bits = Number(bitsText)
  if (ip === null || network === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false
  const mask = maskOf(bits)
  return (ip & mask) >>> 0 === (network & mask) >>> 0
}

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '')
}

/** Hostname from a URL, without credentials, port or path. */
function hostOfUrl(raw: string): string | null {
  try {
    const url = new URL(raw)
    return url.hostname === '' ? null : normalize(url.hostname.replace(/^\[|\]$/g, ''))
  } catch {
    return null
  }
}

/**
 * Endpoints a command line names. Returns normalized hosts and IPv4/CIDR
 * literals, de-duplicated, grouped by source: URL hosts first, then bare
 * addresses, then `user@host`. Order inside a group is the order of appearance;
 * order across groups is not, so callers must not read meaning into it.
 */
export function targetsInCommand(command: string): string[] {
  const text = String(command ?? '')
  const found: string[] = []
  const seen = new Set<string>()
  const push = (value: string): void => {
    const key = normalize(value)
    if (key === '' || seen.has(key)) return
    seen.add(key)
    found.push(key)
  }

  for (const match of text.matchAll(URL_PATTERN)) {
    const host = hostOfUrl(match[0])
    if (host !== null) push(host)
  }
  for (const match of text.matchAll(IPV4)) {
    const address = match[1] ?? ''
    if (ipv4ToInt(address) === null) continue
    push(match[2] === undefined ? address : `${address}/${match[2]}`)
  }
  for (const match of text.matchAll(USER_AT_HOST)) {
    const host = match[1] ?? ''
    if (host !== '') push(host)
  }
  return found
}

/**
 * Is one endpoint inside the mandate's target list?
 *
 * Accepted forms in the scope: an exact host or IP, an IPv4 CIDR, or a
 * `*.example.com` wildcard. Loopback is always inside: it is this machine, not
 * a remote target, and refusing it would break ordinary local tooling.
 */
export function targetInScope(candidate: string, scope: readonly string[]): boolean {
  const value = normalize(candidate)
  if (value === '') return false
  if (LOOPBACK.has(value)) return true
  const asIp = ipv4ToInt(value)
  for (const entryRaw of scope) {
    const entry = normalize(entryRaw)
    // `*` = every target. A competition has no scope boundary, and pretending otherwise
    // makes the worker refuse its own challenge instance. It is visible in the mandate, so
    // it stays the operator's decision rather than a silent default.
    if (entry === '*') return true
    if (entry === value) return true
    if (asIp !== null && entry.includes('/') && ipv4InCidr(value, entry)) return true
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1)
      if (value.endsWith(suffix) && value.length > suffix.length) return true
    }
  }
  return false
}

/** First endpoint outside the scope, or null when everything is covered. */
export function firstOutOfScope(targets: readonly string[], scope: readonly string[]): string | null {
  for (const target of targets) {
    if (!targetInScope(target, scope)) return target
  }
  return null
}

/**
 * Read-only action classes. A grant on any of them covers the others.
 *
 * Why this exists: a live engagement minted `actions: ['scan','read']` and every
 * `curl` was classified `fetch`, so the mandate refused EVERY execution with
 * "action fetch is outside mandate scope". The worker did not stop — it fell back to
 * the shell tool mounted in its own preset, which the mandate does not govern, and the
 * engagement ran with zero executions and zero evidence records. Two lessons: the
 * action vocabulary must not punish an operator for naming the read-only classes they
 * meant, and read-only coverage is a property of the EFFECT, not of the verb.
 */
export const READ_ONLY_ACTIONS: readonly string[] = [
  'read',
  'fetch',
  'scan',
  // `probe` = POST whose effect could not be proven from the command line (no read verb,
  // no mutating verb). It is what reconnaissance looks like, so a read-only grant covers
  // it; state-changing classes still have to be granted explicitly.
  'probe'
]

/** Actions a `run` grant covers (they are all read-only). */
export const RUN_COVERED_ACTIONS: readonly string[] = ['read', 'scan', 'fetch', 'probe']

/**
 * Whether a mandate's action list permits this action class.
 *
 * `run` covers the read-only classes, and the read-only classes cover each other:
 * "read-only" is one authorisation concept spelled several ways, and a scope that says
 * read-only must not be narrower than the words the classifier happens to emit.
 * State-changing classes (`write`, `submit`, `credential`, `exploit`) still require
 * themselves explicitly.
 */
export function actionCovers(actions: readonly string[], action: string): boolean {
  if (actions.includes(action)) return true
  // Local processing touches nothing outside this host, so it needs no grant: parsing a
  // saved body or running a helper script is not an action against the target.
  if (action === 'local') return true
  if (actions.includes('run') && RUN_COVERED_ACTIONS.includes(action)) return true
  if (READ_ONLY_ACTIONS.includes(action) && actions.some((a) => READ_ONLY_ACTIONS.includes(a))) return true
  // Logging in IS a write, so a mandate that permits writes permits it. The operator's own rules put
  // "log in with a test account you control" at L1 — automatic — and the classifier calls a login
  // POST a `credential` action. Requiring the literal token `credential` on top of `write` made a
  // live engagement stop dead at a login form it was explicitly allowed to test.
  if (action === 'credential' && (actions.includes('write') || actions.includes('exploit'))) return true
  if (action === 'submit' && actions.includes('write')) return true
  return false
}
