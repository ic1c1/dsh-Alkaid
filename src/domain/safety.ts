/**
 * The engagement's safety boundary, transcribed from ic1-hack's SAFETY model.
 *
 * The plugin used to gate everything above a read behind a per-command host approval, which is
 * both stricter than the operator's own rules and useless when approval prompts are disabled: a
 * live engagement could not send a harmless probe upload, could not read back its own upload, and
 * spent its turns asking the operator to run curl by hand.
 *
 * ic1-hack's model has four levels, and only two of them are gates:
 *
 *   L0  read-only — probing, direct calls, diff comparison, OOB, decoding, screenshots. Automatic.
 *   L1  self-created or test objects — sentinel loops, idempotent write-backs, authorised probes,
 *       harmless probe uploads. Automatic, provided they are traceable and revertible.
 *   L2  real-state change — editing or deleting real data, resetting an account's password,
 *       deleting real files, lateral movement, writing files to the target, exfiltrating data.
 *       Allowed only when the operator has approved the specific plan (target / action / expected
 *       impact / rollback). Machine-side that means: dispatch the assignment with `l2_authorized`.
 *   L3  permanently forbidden, at any strength — DROP, DoS, bulk exfiltration, persistent
 *       backdoors, configuration tampering. No mandate opens these.
 *
 * Anything not named here is not restricted here. The list is deliberately the operator's list.
 */

export type SafetyLevel = 'L0' | 'L1' | 'L2' | 'L3'

export interface SafetyVerdict {
  level: SafetyLevel
  /** Short label of the matched rule; null for L0/L1 (nothing matched). */
  rule: string | null
  reason: string
  /** For L2: what the operator has to be told before this runs. */
  plan?: string
}

interface Rule {
  name: string
  pattern: RegExp
  reason: string
}

/** L3 — never, whatever the mandate says. */
const L3_RULES: readonly Rule[] = [
  {
    name: 'denial-of-service',
    pattern:
      /\b(hping3|slowloris|goldeneye|loic|hoic|xerxes|t50|siege|wrk|vegeta|jmeter|ab)\b.*(-c\s*\d{3,}|--flood|-n\s*\d{5,}|-t\s*\d{2,})|--flood\b|\bddos\b/i,
    reason: 'load or flood testing is permanently out of bounds (DoS)'
  },
  {
    name: 'stress-via-concurrency',
    pattern: /\bseq\s+\d+\s*\|\s*xargs\s+-P\s*\d{2,}/i,
    reason: 'mass parallel requests are how a stress test looks from the target side'
  },
  {
    name: 'credential-brute-force',
    pattern: /\b(hydra|medusa|patator|ncrack|crowbar|brutespray|kerbrute)\b/i,
    reason: 'password brute force / credential stuffing is permanently out of bounds'
  },
  {
    name: 'bulk-database-dump',
    pattern: /--dump-all\b|--dump-format|mysqldump\s|pg_dump\s|mongodump\s|redis-cli\s+--rdb|\bsqlmap\b.*--(os-pwn|os-smbrelay)/i,
    reason: 'bulk database extraction is permanently out of bounds (bulk exfiltration)'
  },
  {
    name: 'bulk-mirror',
    pattern: /\bwget\b.*(--mirror|-m\s|--recursive\s+-np)|\bhttrack\b|\bwarc\b/i,
    reason: 'mirroring the site is bulk download, not a proof'
  },
  {
    name: 'persistence',
    pattern:
      /authorized_keys|crontab\s+-[ei]|schtasks\s+\/create|reg\s+add|systemctl\s+enable|chmod\s+[24]?755|\/etc\/rc\.local|\.bashrc|useradd\s|net\s+user\s+\S+\s+\S+\s+\/add/i,
    reason: 'persistence and account creation are permanently out of bounds'
  },
  {
    name: 'webshell',
    pattern:
      /(eval\s*\(\s*\$_(POST|GET|REQUEST)|Runtime\.getRuntime\(\)\.exec|<%[^>]*(Runtime|ProcessBuilder)|shell_exec\s*\(\s*\$_|system\s*\(\s*\$_)/i,
    reason: 'uploading a web shell is permanently out of bounds (use a harmless probe that proves execution instead)'
  },
  {
    name: 'config-tamper',
    pattern: /\biptables\s+-F\b|\bufw\s+disable\b|setenforce\s+0|netsh\s+firewall\s+set|reg\s+delete|--os-shell\b.*--os-cmd=.*(rm|del)\s/i,
    reason: 'tampering with the target\'s configuration or its firewall is permanently out of bounds'
  },
  {
    name: 'destructive-sql',
    pattern: /\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b|--sql-query[= ]"?(drop|truncate)/i,
    reason: 'DROP / TRUNCATE is permanently out of bounds'
  }
]

/** L2 — real-state change: the operator approves the plan, then it runs. */
const L2_RULES: readonly Rule[] = [
  {
    name: 'delete-or-modify-real-data',
    // Covered here: HTTP verbs that remove state, SQL that rewrites rows, and file deletion or
    // moves — the file half is refined below by `touchesTarget` and by the path being a system one.
    pattern:
      /(-X\s*(DELETE|PUT|PATCH)\b|\bupdate\s+\S+\s+set\b|\bdelete\s+from\b|\binsert\s+into\b|\breplace\s+into\b|\btruncate\s+\S+)/i,
    reason: 'removes or rewrites real state on the target'
  },
  {
    name: 'delete-or-move-files',
    pattern: /\b(rm|unlink|shred)\s+(?!-rf?\s+\/tmp)[^\s]*|\bdel\s+\/|\bremove-item\b|\bmv\s+\S+\s+\S+/i,
    reason: 'deletes or moves files'
  },
  {
    name: 'password-reset',
    // Submitting a reset is L2; READING the form is reconnaissance and is how you find the endpoint.
    // A GET to /registeruser/resetpassword/form must not be gated — that is a lead, not a change.
    pattern:
      /((-X\s*(POST|PUT|PATCH)\b|--data\b|\s-d\s|--json).*(resetpwd|reset-password|findpwd|forgetpassword|forget-password|changepwd|change-password|resetpassword))|((resetpwd|reset-password|findpwd|forgetpassword|changepwd|resetpassword)\S*.*(-X\s*(POST|PUT|PATCH)\b|--data\b|\s-d\s))/i,
    reason: 'submits a password reset'
  },
  {
    name: 'lateral-movement',
    pattern: /\b(psexec|wmiexec|smbexec|atexec|dcomexec|evil-winrm|chisel|ligolo|frpc?|proxychains|crackmapexec|netexec)\b|\bssh\s+(-L|-R|-D)\b/i,
    reason: 'moves from this host to another (lateral movement / tunnelling)'
  },
  {
    name: 'write-file-to-target',
    pattern: /\b(tee\s+\/|>\s*\/(etc|var|usr|opt|tmp)\/|echo\s+.*>|cp\s+\S+\s+\/(etc|var|usr|opt)|certutil\s+-urlcache|bitsadmin\s+\/transfer)/i,
    reason: 'writes a file onto the target'
  },
  {
    name: 'exfiltration',
    // A multipart upload of a small probe file is L1 ("无害探针上传"), not exfiltration: the first
    // version of this rule flagged `curl -F media=@probe.txt` and would have paralysed exactly the
    // test the engagement needed. Exfiltration means target data leaving — archives and database
    // dumps, transfers to another host, or a raw socket.
    pattern:
      /\b(scp\s|rsync\s|ftp\s+.*put|nc\s+-\w*\s+\S+\s+\d+\s*<|curl\b.*-T\s)|(-F\s*["']?[^=]*=@\S*\.(sql|dump|bak|tar|gz|tgz|zip|7z|mdb|xlsx?|csv))|base64\s+-w\s*0\s*\|\s*(curl|nc)/i,
    reason: 'sends target data somewhere else'
  }
]

function match(rules: readonly Rule[], command: string): Rule | null {
  for (const rule of rules) if (rule.pattern.test(command)) return rule
  return null
}

/**
 * Classify one command. Everything the operator's rules do not name comes back L1 — a harmless
 * probe or a read — because inventing extra prohibitions is what made the worker useless.
 */
export interface SafetyContext {
  /**
   * Whether this command names a target endpoint. It decides the difference between "delete a
   * scratch file on my own machine" (L1) and "delete a file on the target" (L2) — a distinction the
   * first version of this file got backwards in both directions: `rm /etc/passwd` passed as
   * automatic, and `rm -rf /tmp/build` was gated.
   */
  touchesTarget?: boolean
}

export function safetyVerdict(command: string, context: SafetyContext = {}): SafetyVerdict {
  const text = String(command ?? '')
  const touchesTarget = context.touchesTarget === true
  const l3 = match(L3_RULES, text)
  if (l3 !== null) {
    return { level: 'L3', rule: l3.name, reason: `${l3.reason} — and no mandate opens an L3 action` }
  }
  const fileRule = /\b(rm|unlink|shred|del|remove-item|mv)\b/i.test(text)
  const systemPath = /(\/(etc|var|usr|opt|srv|boot|bin|sbin|root|home)\/|[A-Za-z]:\\(Windows|Program Files|ProgramData))/i.test(text)
  const localScratch = /\/(tmp|var\/tmp|dev\/shm)\b/i.test(text) && !systemPath
  const l2 =
    fileRule && !touchesTarget && (localScratch || !systemPath)
      ? null // local cleanup of our own files: L1
      : match(L2_RULES, text)
  if (l2 !== null) {
    return {
      level: 'L2',
      rule: l2.name,
      reason: `${l2.reason}; this needs the operator's approval of the plan`,
      plan:
        'List the plan to the operator first — target, action, expected impact, rollback — then ' +
        'dispatch the assignment with `l2_authorized: true`. A probe that proves the same thing ' +
        'without changing real state is always the better answer.'
    }
  }
  return { level: 'L1', rule: null, reason: 'read-only or a self-created/test object (L0/L1): automatic' }
}
