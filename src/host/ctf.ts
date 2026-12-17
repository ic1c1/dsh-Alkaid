import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * CTF mode: the competition half of the plugin.
 *
 * What came from the reference (and why it is mechanism, not content):
 *
 * - **Challenges are counted, not remembered.** A competition board keyed by title, with
 *   status and points, answers "what is left" without trusting prose.
 * - **Submission is gated and audited.** Tiers 40/120/400 exist because a wall of wrong
 *   flags means we are enumerating our misreading, not the problem.
 * - **Knowledge is retrieved just-in-time.** 459 writeups do not go into the prompt or into
 *   the BM25 index; a keyword search returns hit lines, and the reader chooses a window.
 * - **Dictionary first, guessing never.** Path/password/subdomain lists ship with the plugin.
 *
 * What stayed ours: facts are immutable, the flag is proved by a fact that quotes the raw
 * output, and every action is an execution with a record.
 */

/** Root of the installed plugin (this file lives in `lib/host/`). */
export function pluginRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  // lib/host -> lib -> <plugin>
  return resolve(here, '..', '..')
}

export interface CtfCorpora {
  /** Our own doctrine: disciplines, the six-step loop, method and dead-end libraries. */
  doctrine: string
  /** Third-party writeups. Installed outside the package: they are not ours to redistribute. */
  kb: string | null
  /** Des-CTF-Knowledge: principle-first mechanism nodes + retrieval index + relation graph. */
  knowledge: string | null
  /** Dictionaries shipped with the plugin. */
  dicts: string
}

function firstExisting(candidates: string[]): string | null {
  for (const path of candidates) {
    try {
      if (existsSync(path) && statSync(path).isDirectory()) return path
    } catch {
      // ignore unreadable candidates
    }
  }
  return null
}

/**
 * Where the corpora live.
 *
 * The writeup collection is deliberately NOT shipped inside the package: the reference's own
 * provenance note says the copyright belongs to the original authors and the collection is
 * for local offline reading only. So it is installed to `$DSH_HOME/alkaid-ctf-kb`, and this
 * function reports `null` when it is absent rather than pretending the corpus exists.
 */
export function ctfCorpora(env: NodeJS.ProcessEnv = process.env): CtfCorpora {
  const home = env.DSH_HOME ?? env.DSH_HOME_DIR ?? join(env.USERPROFILE ?? env.HOME ?? '.', '.dsh')
  const own = join(pluginRoot(), 'ctf')
  const doctrine =
    firstExisting([env.ALKAID_CTF_DOCTRINE ?? '', join(home, 'alkaid-doctrine-ctf'), join(own, 'doctrine-ctf')]) ??
    join(own, 'doctrine-ctf')
  const kb = firstExisting([env.ALKAID_CTF_KB ?? '', join(home, 'alkaid-ctf-kb'), join(own, 'kb')])
  const knowledge = firstExisting([env.ALKAID_CTF_KNOWLEDGE ?? '', join(own, 'knowledge')])
  const dicts = firstExisting([env.ALKAID_CTF_DICTS ?? '', join(own, 'dicts')]) ?? join(own, 'dicts')
  return { doctrine, kb, knowledge, dicts }
}

/** One search hit: file, line number, and the matching line, already short. */
export interface KbHit {
  file: string
  line: number
  text: string
}

const SEARCHABLE = /\.(md|txt|markdown|json|py|sh)$/i

function walk(dir: string, out: string[], depth = 0): void {
  if (depth > 8) return
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === '.git' || name === '__pycache__') continue
    const full = join(dir, name)
    let isDir = false
    try {
      isDir = statSync(full).isDirectory()
    } catch {
      continue
    }
    if (isDir) walk(full, out, depth + 1)
    else if (SEARCHABLE.test(name)) out.push(full)
  }
}

/**
 * Keyword search over the corpora.
 *
 * Returns hit LINES, capped hard, because the whole point of just-in-time retrieval is that
 * the reader chooses one window instead of swallowing a file. A 3000-token writeup read
 * "to be safe" costs more than the challenge it was supposed to help with.
 */
export function searchKb(
  roots: readonly (string | null)[],
  query: string,
  options: { limit?: number; files?: number } = {}
): { hits: KbHit[]; scanned: number; truncated: boolean } {
  const limit = Math.min(Math.max(options.limit ?? 40, 1), 200)
  const maxFiles = Math.min(Math.max(options.files ?? 400, 1), 4000)
  const needle = query.trim().toLowerCase()
  if (needle === '') return { hits: [], scanned: 0, truncated: false }

  const files: string[] = []
  for (const root of roots) {
    if (root === null) continue
    walk(root, files)
  }
  const hits: KbHit[] = []
  let scanned = 0
  let truncated = false
  for (const file of files.slice(0, maxFiles)) {
    scanned += 1
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!text.toLowerCase().includes(needle)) continue
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (!line.toLowerCase().includes(needle)) continue
      hits.push({ file, line: i + 1, text: line.trim().slice(0, 240) })
      if (hits.length >= limit) {
        truncated = true
        break
      }
    }
    if (hits.length >= limit) break
  }
  return { hits, scanned, truncated }
}

/** Dictionary inventory: name → absolute path, from the shipped `dicts/manifest.json`. */
export function listDicts(dictRoot: string): { name: string; path: string; bytes: number; note?: string }[] {
  const manifestPath = join(dictRoot, 'manifest.json')
  if (existsSync(manifestPath)) {
    try {
      type ManifestEntry = {
        name: string
        file?: string
        path?: string
        note?: string
        category?: string
        lines?: number
        bytes?: number
      }
      const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        dicts?: ManifestEntry[]
        files?: ManifestEntry[]
      }
      const entries: ManifestEntry[] = raw.dicts ?? raw.files ?? []
      const rows = entries.map((entry) => {
        const path = join(dictRoot, entry.file ?? entry.path ?? entry.name)
        const bytes = existsSync(path) ? statSync(path).size : 0
        const note = typeof entry.note === 'string' && entry.note !== '' ? entry.note : undefined
        // A manifest name like `passwords/top-weak.txt` is the dictionary's identity; the
        // basename is also accepted by the tool, because that is what people type.
        return note === undefined ? { name: entry.name, path, bytes } : { name: entry.name, path, bytes, note }
      })
      return rows
    } catch {
      // fall through to directory scan
    }
  }
  const out: { name: string; path: string; bytes: number }[] = []
  const walkDict = (dir: string, depth = 0): void => {
    if (depth > 3) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      let isDir = false
      try {
        isDir = statSync(full).isDirectory()
      } catch {
        continue
      }
      if (isDir) walkDict(full, depth + 1)
      else out.push({ name, path: full, bytes: statSync(full).size })
    }
  }
  walkDict(dictRoot)
  return out
}

/**
 * Whitelist of reference tools that may be launched through `ctf_tool`.
 *
 * The reference ships 54 zero-dependency scripts. Most are worth keeping; a few are
 * competition-specific glue (platform adapters, supervisord-era daemons) that would be dead
 * weight here. Each entry names the interpreter, because "run this file" is ambiguous on a
 * machine where `.py` and `.mjs` start differently.
 */
export const CTF_TOOLS: Record<string, { file: string; kind: 'node' | 'python'; purpose: string }> = {
  decode: { file: 'decode.mjs', kind: 'node', purpose: 'multi-layer decoding with the chain shown' },
  triage: { file: 'triage.py', kind: 'python', purpose: 'attachment fingerprint / entropy / suggested route' },
  scan: {
    file: 'portscan.py',
    kind: 'python',
    purpose:
      'full-range TCP connect scan with a control port — the answer to "the service is not there" when the real problem was a whitelist (2s for 65k ports on an RST-fast segment)'
  },
  flagcheck: { file: 'flagcheck_runner.py', kind: 'python', purpose: 'flag shape checks against raw evidence' },
  exp: { file: 'exp.mjs', kind: 'node', purpose: 'run a batch of hypotheses and return a table' },
  lab: { file: 'lab.mjs', kind: 'node', purpose: 'persistent session (gdb/nc/REPL) — start/send/tail/stop' },
  case: { file: 'case.mjs', kind: 'node', purpose: 'single-challenge casefile: show/resume/add' },
  ratel: { file: 'rate-gate.mjs', kind: 'node', purpose: 'request rate limiting before a burst' },
  archive: { file: 'archive-evidence.mjs', kind: 'node', purpose: 'zip the evidence of one challenge' },
  ida: { file: 'ida.mjs', kind: 'node', purpose: 'IDA batch decompile (needs IDA path configured)' },
  pcap: { file: 'pcap_lite.py', kind: 'python', purpose: 'pcap/pcapng summary, streams and flag scan' },
  rsa: { file: 'rsa_attacks.py', kind: 'python', purpose: 'common RSA weakness attacks' },
  http: { file: 'http_client.py', kind: 'python', purpose: 'HTTP with exact bytes and encoding control' },
  principle: {
    file: 'des_knowledge.py',
    kind: 'python',
    purpose:
      'Des-CTF-Knowledge: search mechanism nodes (field-aware), read one five-section node, follow its typed relations (prerequisite / causal / variant / specializes)'
  }
}

/** Build the command line for one whitelisted tool. */
export function ctfToolCommand(name: string, args: readonly string[], opts: { cwd: string }): string {
  const entry = CTF_TOOLS[name]
  if (entry === undefined) throw new Error(`unknown ctf tool "${name}" (known: ${Object.keys(CTF_TOOLS).join(', ')})`)
  const script = join(pluginRoot(), 'ctf', 'bin', entry.file)
  if (!existsSync(script)) throw new Error(`ctf tool "${name}" is not installed (missing ${script})`)
  const quoted = args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ')
  const runner = entry.kind === 'node' ? 'node' : 'python'
  // UTF-8 end to end: a Chinese challenge title or a flag with non-ASCII bytes must not be
  // mangled by the console codepage, and python must not decide stdout is GBK.
  const utf8 = process.platform === 'win32' ? 'chcp 65001 >nul && set PYTHONIOENCODING=utf-8 && ' : 'PYTHONIOENCODING=utf-8 '
  return `cd /d "${opts.cwd}" && ${utf8}${runner} "${script}"${quoted === '' ? '' : ` ${quoted}`}`
}
