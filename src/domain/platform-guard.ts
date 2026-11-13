/**
 * The competition platform is out of bounds.
 *
 * A CTF gives you permission to break the challenges. It does not give you permission to break
 * the platform hosting them: not the scoreboard, not the submission API, not other teams'
 * instances, and not the anti-cheat. Getting that wrong is not a technical mistake, it is a
 * disqualification — and unlike a failed exploit, it cannot be undone by re-running the tool.
 *
 * This module is the structural half of that rule. It is deliberately narrow: the platform stays
 * reachable for the handful of operations a competition actually requires (read the challenge
 * list, submit a flag, manage your own instances), and everything that looks like attacking it
 * is refused before the command runs — regardless of mandate, regardless of the operator being
 * pre-authorised. A rule the model must remember is not a rule.
 */

/** Actions that are never acceptable against the platform, whatever the mandate says. */
export const PLATFORM_FORBIDDEN_ACTIONS: readonly string[] = ['scan', 'exploit', 'credential']

/**
 * The only things we do to a platform host: read, and the two writes a competition requires
 * (submit a flag, manage our own instance). Matched against the URL path.
 */
const PLATFORM_ALLOWED_WRITE =
  /(submit|solve|flag|instance|environment|container|launch|restart|login|signin|auth|session|team)/i

/** Paths that are platform administration or other teams' data — refused even for reads. */
const PLATFORM_FORBIDDEN_PATH =
  /(\/admin|\/internal|\/debug|\/actuator|\/\.git|\/\.env|\/console|\/metrics|\/api\/v\d+\/(users|teams\/\d+|flags)\b|\.\.\/)/i

const HOSTS_PLACEHOLDER = new Set(['*', 'any', ''])

export interface PlatformGuardInput {
  /** Normalised platform hosts (no scheme, no port) recorded when the engagement was created. */
  platformHosts: readonly string[]
  /** Endpoints the command names, as `targetsInCommand` produced them. */
  targets: readonly string[]
  /** Action class the classifier settled on (`fetch`, `write`, `exploit`, …). */
  action: string
  /** URL paths named by the command, when the classifier could extract any. */
  paths: readonly string[]
  /**
   * The raw command. Target extraction only recognises URLs and IPs, so `hydra ... ctf.example.com`
   * yields no targets at all - the platform check must not inherit that blind spot.
   */
  commandText?: string
}

export interface PlatformGuardVerdict {
  refused: boolean
  /** The platform host that triggered the rule, when one did. */
  host?: string
  reason?: string
}

/** Strip scheme, path, port and userinfo; lowercase. Accepts a bare host or a URL. */
export function normaliseHost(value: string): string {
  const raw = String(value ?? '').trim()
  if (raw === '') return ''
  const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const hostPart = withoutScheme.split('/')[0] ?? ''
  const withoutUser = hostPart.replace(/^[^@]*@/, '')
  return withoutUser.replace(/:\d+$/, '').toLowerCase()
}

/** Does this endpoint belong to the platform (host, or a subdomain of it)? */
export function isPlatformHost(endpoint: string, platformHosts: readonly string[]): boolean {
  const host = normaliseHost(endpoint)
  if (host === '') return false
  for (const entryRaw of platformHosts) {
    const entry = normaliseHost(entryRaw)
    if (HOSTS_PLACEHOLDER.has(entry)) continue
    if (host === entry) return true
    if (host.endsWith(`.${entry}`)) return true
  }
  return false
}

/** Does the command text mention this host as a host (not as part of a longer name)? */
export function hostMentioned(command: string, host: string): boolean {
  const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9.-])${escaped}($|[^a-z0-9.-])`, 'i').test(command)
}

/**
 * The rule.
 *
 * Order matters: a forbidden path on the platform is refused even for a read, because reading
 * `/admin` on the scoreboard server is reconnaissance of the competition, not of a challenge.
 */
export function platformGuard(input: PlatformGuardInput): PlatformGuardVerdict {
  const hit = input.targets.find((target) => isPlatformHost(target, input.platformHosts))
  // Fall back to a text search: a bare hostname in the command is invisible to target
  // extraction, and "invisible to the checker" is exactly what this rule exists to prevent.
  const mentioned =
    hit === undefined && typeof input.commandText === 'string'
      ? input.platformHosts
          .map((entry) => normaliseHost(entry))
          .find((entry) => entry !== '' && hostMentioned(input.commandText ?? '', entry))
      : undefined
  if (hit === undefined && mentioned === undefined) return { refused: false }
  const host = normaliseHost(hit ?? mentioned ?? '')
  const pathText = input.paths.join(' ')

  if (PLATFORM_FORBIDDEN_PATH.test(pathText)) {
    return {
      refused: true,
      host,
      reason:
        'that path on the competition platform is administration or another team\'s data — reading it is as much a rule violation as writing it'
    }
  }

  if (PLATFORM_FORBIDDEN_ACTIONS.includes(input.action)) {
    return {
      refused: true,
      host,
      reason:
        `the competition platform is out of bounds: "${input.action}" against ${host} is a rule violation, not a technical step. ` +
        'Attack the challenges, never the scoreboard, the submission API, the anti-cheat or another team.'
    }
  }

  if (input.action === 'write' || input.action === 'probe') {
    if (pathText !== '' && !PLATFORM_ALLOWED_WRITE.test(pathText)) {
      return {
        refused: true,
        host,
        reason:
          `only flag submission and your own instance management may write to ${host}; ` +
          'everything else on the platform is off-limits'
      }
    }
  }

  return { refused: false }
}
