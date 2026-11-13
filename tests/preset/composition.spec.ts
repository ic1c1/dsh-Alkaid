import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

interface Row {
  id?: string
  name?: string
  disabled?: unknown
  config?: any
}
const root = join(import.meta.dirname, '..', '..')

function rows(rel: string): Row[] {
  const doc = parse(readFileSync(join(root, rel), 'utf8')) as { insert?: Row[] }[]
  const out: Row[] = []
  for (const entry of doc ?? []) for (const row of entry.insert ?? []) out.push(row)
  return out
}

const presetPlugins = (rel: string): Row[] => {
  const row = rows(rel).find((r) => r.config?.id !== undefined)
  return (row?.config?.plugins ?? []) as Row[]
}
const ids = (rs: Row[]) => new Set(rs.map((r) => r.id).filter(Boolean) as string[])
const names = (rs: Row[]) => rs.map((r) => r.name ?? '').join('\n')

const EXEC_ROW_IDS = ['tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search', 'tool-web', 'tool-subagent', 'tool-mcp']
const EXEC_PKGS = ['dsh-tool-bash', 'dsh-tool-pwsh', 'dsh-tool-fs', 'dsh-tool-web', 'dsh-scanner-tools', 'dsh-mcp-client']

describe('P2 preset composition isolation', () => {
  const commander = presetPlugins('presets/alkaid.patch.yml')
  const worker = presetPlugins('presets/alkaid-worker.patch.yml')
  const cIds = ids(commander)
  const wIds = ids(worker)

  it('declares the Alkaid commander preset with the alkaid control row', () => {
    const declared = rows('presets/alkaid.patch.yml').find((r) => r.config?.id === 'alkaid')
    expect(declared?.name).toBe('@deepseek-ai/dsh-agent-preset')
    expect(String(declared?.config?.name)).toContain('Alkaid')
    expect(cIds.has('alkaid-commander')).toBe(true)
  })

  it('commander preset mounts NO execution rows or packages', () => {
    for (const id of EXEC_ROW_IDS) expect(cIds.has(id), `commander must not mount ${id}`).toBe(false)
    const cNames = names(commander)
    for (const pkg of EXEC_PKGS) expect(cNames, `commander must not mount ${pkg}`).not.toContain(pkg)
  })

  it('worker preset mounts the alkaid worker row and filesystem access, but no raw shell', () => {
    expect(wIds.has('tool-fs')).toBe(true)
    expect(wIds.has('alkaid-worker')).toBe(true)
    // A raw shell runs whatever the model writes, outside authorize() — a live
    // engagement whose mandate refused `fetch` switched to it and produced zero
    // executions, zero evidence and no audit trail (docs/postmortem-2026-11-09-ailab.md).
    // Commands must go through alkaid_run / alkaid_exec_*, which classify and record.
    const rawShell = ['tool-bash', 'tool-pwsh'].filter((id) => wIds.has(id))
    expect(rawShell, 'worker must not mount a raw shell').toEqual([])
  })

  it('worker preset does not mount ask-user, goal, todo or delegation', () => {
    for (const id of ['tool-ask-user', 'tool-goal', 'tool-todo', 'tool-subagent', 'tool-subagent-control']) {
      expect(wIds.has(id), `worker must not mount ${id}`).toBe(false)
    }
  })

  it('worker preset does NOT mount the commander control row', () => {
    expect(wIds.has('alkaid-commander')).toBe(false)
  })

  it('neither preset mounts both control and exec roles', () => {
    expect(cIds.has('alkaid-commander') && cIds.has('tool-fs')).toBe(false)
    expect(wIds.has('alkaid-worker') && wIds.has('alkaid-commander')).toBe(false)
  })
})

describe('CTF presets', () => {
  const read = (name: string): string => readFileSync(join('presets', name), 'utf8')

  it('gives the CTF worker search and fetch, because the osint playbook asks for them', () => {
    const preset = read('alkaid-ctf-worker.patch.yml')
    expect(preset).toContain("'@deepseek-ai/dsh-tool-web'")
    expect(preset).toMatch(/fetch:\s*true/)
  })

  it('still mounts no shell and no delegation on any worker', () => {
    for (const file of ['alkaid-worker.patch.yml', 'alkaid-ctf-worker.patch.yml']) {
      const preset = read(file)
      expect(preset, file).not.toMatch(/dsh-tool-(bash|pwsh)/)
      expect(preset, file).not.toContain("'@deepseek-ai/dsh-tool-subagent'")
    }
  })

  it('keeps the CTF commander without a shell but with a browser-free web tool', () => {
    const preset = read('alkaid-ctf.patch.yml')
    expect(preset).not.toMatch(/dsh-tool-(bash|pwsh)/)
    expect(preset).toContain("'@deepseek-ai/dsh-tool-web'")
    expect(preset).toMatch(/ctf:\s*\n\s+enabled:\s*true/)
  })
})

describe('worker execution discipline', () => {
  it('tells workers to poll long commands instead of blocking on alkaid_run', async () => {
    const { WORKER_PROTOCOL_SECTION } = await import('../../src/protocol/sections')
    const { CTF_WORKER_SECTION } = await import('../../src/protocol/ctf')
    for (const text of [WORKER_PROTOCOL_SECTION, CTF_WORKER_SECTION]) {
      expect(text).toMatch(/alkaid_exec_start/)
      expect(text).toMatch(/30 seconds|~30 seconds/)
      expect(text).toMatch(/alkaid_run/)
    }
  })

  it('numbers the commander rules without gaps or duplicates', async () => {
    const { COMMANDER_PROTOCOL_SECTION } = await import('../../src/protocol/sections')
    // The section opens with a short numbered surface list, then the rules; only the second
    // run is the rule set, so the sequence is checked after its restart at 1.
    const all = [...COMMANDER_PROTOCOL_SECTION.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]))
    const start = all.lastIndexOf(1)
    const rules = all.slice(start)
    expect(rules).toEqual(Array.from({ length: rules.length }, (_, i) => i + 1))
  })
})

describe('two rules the practice run paid for', () => {
  it('forbids asking for secrets, in both commander doctrines', async () => {
    const { COMMANDER_PROTOCOL_SECTION } = await import('../../src/protocol/sections')
    const { CTF_COMMANDER_SECTION } = await import('../../src/protocol/ctf')
    for (const text of [COMMANDER_PROTOCOL_SECTION, CTF_COMMANDER_SECTION]) {
      expect(text).toMatch(/never ask the operator to paste/i)
      expect(text).toMatch(/log in/i)
    }
  })

  it('names the tools the loop must use, instead of leaving them on a menu', async () => {
    const { CTF_COMMANDER_SECTION } = await import('../../src/protocol/ctf')
    for (const tool of ['alkaid_board', 'ctf_seat', 'ctf_slot', 'alkaid_reason', 'alkaid_spawn', 'ctf_clock']) {
      expect(CTF_COMMANDER_SECTION, tool).toContain(tool)
    }
  })
})

describe('the rule the practice run paid two hours for', () => {
  it('is in the doctrine that ships, not only in the commit message', async () => {
    const { CTF_COMMANDER_SECTION } = await import('../../src/protocol/ctf')
    // It was written once, claimed in a commit, and absent from the file: the check is here now.
    // Renamed when the rule was generalised from one incident to the whole class of false
    // negatives; the assertion follows the section that ships.
    expect(CTF_COMMANDER_SECTION).toMatch(/Absence has many parents/)
    expect(CTF_COMMANDER_SECTION).toMatch(/hypothesis/)
    expect(CTF_COMMANDER_SECTION).toMatch(/control/i)
  })
})
