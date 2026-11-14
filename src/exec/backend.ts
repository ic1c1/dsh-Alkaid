// ExecutionBackend contract. Every backend is fully asynchronous: `start`
// returns a handle immediately, `output` polls a cursor, `stop` terminates. A
// long scan must never block the commander or lose its ability to be steered
// and stopped.
import type { Backend, ExecStatus, SideEffect } from '../domain/index.js'
import { targetsInCommand } from '../domain/scope.js'

export interface ExecRequest {
  command: string
  cwd: string
  /** Wall-clock ceiling; the backend kills the process at the deadline. */
  timeoutMs?: number
  env?: Record<string, string>
}

export interface ExecHandle {
  ref: string
  backend: Backend
  started_at: string
}

export interface OutputChunk {
  chunk: string
  cursor: number
  status: ExecStatus
  exit_code: number | null
  /** True when the buffer dropped older output because the consumer fell behind. */
  truncated: boolean
}

export interface HealthStatus {
  backend: Backend
  ok: boolean
  /** True only after a real round trip to the backend succeeded. */
  verified: boolean
  detail: string
}

export interface ExecutionBackend {
  readonly kind: Backend
  healthCheck(): Promise<HealthStatus>
  start(request: ExecRequest): Promise<ExecHandle>
  output(ref: string, cursor: number): Promise<OutputChunk>
  stop(ref: string): Promise<void>
}

/**
 * Action classes the policy layer understands.
 *
 * `local` is the one that stops a read-only engagement from being useless: parsing a
 * saved body, running a Python helper, grepping a chunk, or deleting a scratch file
 * cannot touch the target, so it must not require a target-action grant. Measured cost
 * of the old behaviour: under `actions: ['read']` every `python`, `jq`, `grep >` and
 * `rm` came back "outside mandate scope", i.e. the worker could fetch but could not
 * process what it fetched.
 */
export const ACTION_CLASSES = [
  'scan',
  'read',
  'fetch',
  'write',
  'credential',
  'exploit',
  'submit',
  /**
   * A request whose effect we cannot prove from the command line: a POST with a body to a
   * path with no read-shaped and no mutating verb (`/api/echo`, `/graphql`, `/rpc`).
   *
   * It exists because the previous model forced a lie. POST was "write" unless the path
   * happened to contain a read word, so a harmless probe was refused under a read-only
   * mandate while `POST /delete -d "search=1"` counted as a read. Neither is acceptable:
   * `probe` is allowed by a read-only grant (it is what reconnaissance looks like) and is
   * recorded as unproven in the execution, so conclusions must not claim its effect.
   */
  'probe',
  'local',
  'unknown'
] as const
export type ActionClass = (typeof ACTION_CLASSES)[number]

type Rule = { action: ActionClass; effect: SideEffect; pattern: RegExp }

/** Tools that act on a target regardless of how the command line is written. */
const TARGET_TOOL_RULES: Rule[] = [
  { action: 'scan', effect: 'read', pattern: /\b(nmap|masscan|nikto|whatweb|rustscan|gobuster|ffuf|dirb|feroxbuster)\b/i },
  { action: 'credential', effect: 'write', pattern: /\b(hydra|medusa|john|hashcat|crackmapexec|secretsdump|kerberoast)\b/i },
  { action: 'exploit', effect: 'write', pattern: /\b(msfconsole|metasploit|sqlmap|nuclei|searchsploit|msfvenom|psexec)\b/i },
  { action: 'submit', effect: 'write', pattern: /\b(git push|gh pr|npm publish)\b/i }
]

/**
 * Utils that only touch this host. An allow-list, not "anything without a URL": an
 * unidentified binary must not inherit local-effect status by omission.
 */
const LOCAL_TOOL =
  /\b(python3?|py|node|deno|bun|jq|awk|sed|grep|egrep|fgrep|sort|uniq|cut|tr|head|tail|wc|base64|xxd|hexdump|iconv|openssl|tar|zip|unzip|7z|gzip|gunzip|mkdir|cp|mv|rm|del|rmdir|type|cat|echo|printf|findstr|select-string|get-childitem|dir|ls|tee|set-content|out-file|more|less|diff|sha256sum|sha1sum|md5sum|strings|file)\b/i

/**
 * Endpoint paths whose semantics are reads, whatever the HTTP method.
 *
 * Applied to the URL PATH only. Matching the whole command line (as an earlier version
 * did) meant a body containing "query" or "search" turned any POST into a read — so
 * `POST /delete -d "search=1"` slipped through as read-only traffic.
 */
const READ_PATH = /(download|export|query|list|search|preview|stat|read|get|fetch|condition|report|print|view|show|detail)/i

/** Path segments that name a state change. Matched against the path, never the body. */
const MUTATE_PATH =
  /(delete|remove|clear|reset|update|create|add|edit|save|upload|import|write|drop|insert|truncate|rename|move|approve|reject|publish|enable|disable|grant|revoke|sync|unbind|logout|signout|destroy|kill|start|stop|restart|exec|run)/i

/**
 * Segments that change state even on a GET.
 *
 * A GET is a read unless the path names something destructive. Without this split, a bare
 * `GET /emp/api/media/upload?type=image` classified as `write` — and a live engagement could not
 * even READ BACK the file whose upload it was trying to prove, so a whole line of enquiry ended as
 * "untested" instead of answered. Creation words (upload/create/add/import) on a GET are just a
 * badly named read: nothing is sent.
 */
const DESTRUCTIVE_PATH = /(delete|remove|destroy|drop|truncate|purge|revoke|reset|wipe|logout|signout|shutdown|kill)/i

/** Pull the URL paths named by a command, ignoring bodies and query values. */
export function pathsInCommand(command: string): string[] {
  const text = String(command ?? '')
  const found = new Set<string>()
  for (const match of text.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`'<>]+/gi)) {
    const raw = match[0].split('#')[0] ?? ''
    const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    const slash = withoutScheme.indexOf('/')
    const hostPart = slash === -1 ? withoutScheme : withoutScheme.slice(0, slash)
    const pathPart = slash === -1 ? '' : withoutScheme.slice(slash).split('?')[0] ?? ''
    if (pathPart !== '') found.add(pathPart)
    // A bare host still carries no path information; keep it out of the path test.
    void hostPart
  }
  for (const match of text.matchAll(/(?:^|\s)(\/[A-Za-z0-9._~\-/]{1,200})/g)) {
    const pathPart = (match[1] ?? '').split('?')[0] ?? ''
    if (pathPart !== '' && pathPart !== '/') found.add(pathPart)
  }
  return [...found]
}

/**
 * Authentication WORDS, matched as whole tokens — never as substrings.
 *
 * Substring matching classified `GET /firstlogin.jsp` as an authentication submission and
 * refused it under a read-only mandate, and `/nonlogin/**` (resources served precisely
 * WITHOUT login) matched too, because "login" is inside both. Those two families were the
 * highest-value leads in that engagement: an unauthenticated surface and a first-login
 * password chain.
 */
const AUTH_TOKENS = new Set([
  'login',
  'logon',
  'signin',
  'signup',
  'signout',
  'logout',
  'sso',
  'oauth',
  'cas',
  'auth',
  'token',
  'session',
  'otp',
  'captcha',
  'password',
  'passwd',
  'pwd',
  'reset',
  'forgot',
  'register',
  'verify',
  'mfa',
  '2fa'
])

/** Glued forms that ARE authentication despite reading as one token. */
const AUTH_GLUED = /^(?:(?:first|second|third|re)(?:login|logon|signin)|(?:change|update|set|reset|forgot)(?:password|passwd|pwd)|(?:get|send|verify)(?:otp|code|sms))$/

/**
 * Split a path into words: on punctuation AND on camelCase boundaries, so `changePassword`
 * and `change_password` are the same two words.
 */
export function pathWords(path: string): string[] {
  return String(path ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '')
}

/** Does this path name an authentication flow? Tokens, not substrings. */
export function namesAuthFlow(path: string): boolean {
  for (const word of pathWords(path)) {
    if (AUTH_TOKENS.has(word)) return true
    if (AUTH_GLUED.test(word)) return true
  }
  return false
}

/**
 * Shapes that change target state on their own: a hard method, or an upload.
 *
 * `-X POST` is deliberately NOT here. POST is how reads are requested on plenty of APIs,
 * and treating the method as intent is the mistake that hid an arbitrary file read for
 * 45 minutes — in the other direction this time.
 */
const MUTATING_REQUEST = /(-X\s*(PUT|PATCH|DELETE)\b|--upload-file|\s-F\s|\s--form\b)/i

/** A POST that carries a body: the effect is not decidable from the command line. */
const POST_WITH_BODY = /(-X\s*POST\b|--data\b|--data-raw\b|--data-binary\b|\s-d\s|\s--json\s)/i

/** Anything that could open a network connection, even without a parseable endpoint. */
const NETWORK_TOOL = /\b(curl|wget|iwr|invoke-webrequest|http|nc|ncat|socat|telnet|ssh|scp|rsync|ftp|smbclient|certutil)\b/i

const RULES: Rule[] = [
  { action: 'scan', effect: 'read', pattern: /\b(nmap|masscan|nikto|whatweb|rustscan|gobuster|ffuf|dirb|feroxbuster)\b/i },
  { action: 'credential', effect: 'write', pattern: /\b(hydra|medusa|john|hashcat|crackmapexec|secretsdump|kerberoast)\b/i },
  { action: 'exploit', effect: 'write', pattern: /\b(msfconsole|metasploit|sqlmap|nuclei|searchsploit|msfvenom|psexec)\b/i },
  { action: 'fetch', effect: 'read', pattern: /\b(curl|wget|iwr|invoke-webrequest|httpie|nc|ncat|socat|telnet)\b/i },
  { action: 'write', effect: 'write', pattern: /(^|\s)(>|>>|tee\b|set-content\b|out-file\b|rm\b|del\b|remove-item)/i },
  { action: 'read', effect: 'read', pattern: /\b(type|cat|dir|ls|get-childitem|findstr|select-string|whoami|ipconfig|systeminfo|ping|echo|printf|nslookup|dig)\b/i },
  { action: 'submit', effect: 'write', pattern: /\b(git push|gh pr|npm publish|scp|rsync)\b/i }
]

export interface Classification {
  action: ActionClass
  side_effect: SideEffect
  requires_confirm: boolean
  reason: string
}

/**
 * Classify one command deterministically. Anything unrecognised is `unknown`
 * plus confirm-required: an unclassifiable action must never inherit the
 * permissive default of a read-only probe.
 */
export function classifyCommand(command: string): Classification {
  const text = command.trim()
  if (text === '') {
    return { action: 'unknown', side_effect: 'unknown', requires_confirm: true, reason: 'empty command' }
  }

  // 1. A target-touching tool decides by itself. A scanner or an exploit tool is never
  //    "local" just because its arguments omit a parseable endpoint.
  for (const rule of TARGET_TOOL_RULES) {
    if (rule.pattern.test(text)) {
      return {
        action: rule.action,
        side_effect: rule.effect,
        requires_confirm: rule.effect === 'write' || rule.action === 'unknown',
        reason: `matched ${rule.action}`
      }
    }
  }

  const endpoints = targetsInCommand(text)

  // 2. Nothing here can reach a target: local tooling, and it needs no grant. This is
  //    the class that keeps a read-only engagement usable — parse a saved body, run a
  //    helper, grep a chunk, delete a scratch file.
  if (endpoints.length === 0 && !NETWORK_TOOL.test(text)) {
    if (LOCAL_TOOL.test(text)) {
      return { action: 'local', side_effect: 'none', requires_confirm: false, reason: 'local tooling, no target endpoint' }
    }
    return {
      action: 'unknown',
      side_effect: 'unknown',
      requires_confirm: true,
      reason: 'no policy class matched; defaulting to confirm'
    }
  }

  // 3. A target IS named. Judge the intent, not the verb: a read-shaped path stays a
  //    read even when it is served over POST (download/export/query), which is exactly
  //    the distinction that costs an engagement a hidden file read when you get it wrong.
  const paths = pathsInCommand(text)
  const pathText = paths.join(' ')
  const submits = MUTATING_REQUEST.test(text) || POST_WITH_BODY.test(text)
  const readShapedRequest = !MUTATING_REQUEST.test(text) && !POST_WITH_BODY.test(text) && !/-X\s*(POST|PUT|PATCH)\b/i.test(text)
  // Destructive beats auth-shaped: `/session/logout` and `/api/user/delete` are state changes even
  // when sent as a GET, and letting the auth-flow rule answer first made a logout look like a read.
  if (readShapedRequest && DESTRUCTIVE_PATH.test(pathText)) {
    return { action: 'write', side_effect: 'write', requires_confirm: true, reason: 'GET on a destructive path' }
  }
  if (namesAuthFlow(pathText)) {
    // READING an auth page is reconnaissance; SUBMITTING to it is a credential action.
    // The distinction is what a read-only engagement needs: `/firstlogin.jsp` is a lead,
    // `POST /login -d user=..` is the thing that must be authorised explicitly.
    return submits
      ? { action: 'credential', side_effect: 'write', requires_confirm: true, reason: 'submits to an authentication flow' }
      : { action: 'fetch', side_effect: 'read', requires_confirm: false, reason: 'reads an authentication page' }
  }
  // A state-changing verb in the PATH wins over a read-shaped one: `/api/list/delete` — but only
  // when the request can actually change something. A plain GET to `…/media/upload` is a read:
  // it is how you read back the result of an upload you are trying to prove, and refusing it
  // turns an answerable question into an untested one.
  if (!readShapedRequest && (MUTATE_PATH.test(pathText) || MUTATING_REQUEST.test(text))) {
    return { action: 'write', side_effect: 'write', requires_confirm: true, reason: 'request mutates target state' }
  }
  if (readShapedRequest && MUTATE_PATH.test(pathText) && !READ_PATH.test(pathText)) {
    // Named like a write, sent as a read: record it as a read but keep the name visible, because
    // a GET that creates state does exist and the operator should see why it looks odd.
    return {
      action: 'probe',
      side_effect: 'read',
      requires_confirm: false,
      reason: 'GET on a write-named path: read unless it answers otherwise'
    }
  }
  if (MUTATE_PATH.test(pathText) || MUTATING_REQUEST.test(text)) {
    return { action: 'write', side_effect: 'write', requires_confirm: true, reason: 'request mutates target state' }
  }
  if (READ_PATH.test(pathText)) {
    return { action: 'fetch', side_effect: 'read', requires_confirm: false, reason: 'read-shaped endpoint path' }
  }
  if (POST_WITH_BODY.test(text)) {
    // POST with a body to a path that names neither a read nor a mutation: unproven.
    return { action: 'probe', side_effect: 'unknown', requires_confirm: false, reason: 'POST with body; effect not decidable from the command line' }
  }
  for (const rule of RULES) {
    if (rule.pattern.test(text)) {
      return {
        action: rule.action,
        side_effect: rule.effect,
        requires_confirm: rule.effect === 'write' || rule.action === 'unknown',
        reason: `matched ${rule.action}`
      }
    }
  }
  // A target is named but nothing tells us what the command does with it.
  return { action: 'unknown', side_effect: 'unknown', requires_confirm: true, reason: 'target named, command unclassified' }
}
