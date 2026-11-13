import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { parse } from 'yaml'
import {
  BUNDLE_PATCH_OUTPUT,
  BUNDLE_PATCH_SOURCES,
  renderBundlePatch
} from '../src/bundle/patch'

const root = join(import.meta.dirname, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const pkg = JSON.parse(read('package.json'))

describe('bundle manifest', () => {
  it('declares a single patch file, in the shape every loader generation reads', () => {
    // A string, not an array: the loader vendored with older `dsh` CLI releases
    // does join(packageDir, patchSpec), which throws on an array — and that made
    // `dsh --profile <p> --dump-config` (the README's verify step) unreachable.
    expect(pkg.name).toBe('dsh-alkaid')
    expect(pkg.dsh?.bundle?.patch).toBe(`./${BUNDLE_PATCH_OUTPUT}`)
    expect(Array.isArray(pkg.dsh?.bundle?.patch)).toBe(false)
  })

  it('ships the generated patch and keeps it in sync with its layers', () => {
    const abs = join(root, BUNDLE_PATCH_OUTPUT)
    expect(existsSync(abs), `missing ${BUNDLE_PATCH_OUTPUT}`).toBe(true)
    expect(pkg.files).toContain(BUNDLE_PATCH_OUTPUT)
    const expected = renderBundlePatch((rel) => read(rel))
    expect(read(BUNDLE_PATCH_OUTPUT), 'run `npm run bundle:patch`').toBe(expected)
  })

  it('the declared patch file parses as an insert list with every layer and row', () => {
    const doc = parse(read(BUNDLE_PATCH_OUTPUT)) as { insert?: { id?: string }[] }[]
    expect(Array.isArray(doc)).toBe(true)
    expect(doc.length).toBe(BUNDLE_PATCH_SOURCES.length)
    const ids = doc.flatMap((entry) => entry.insert ?? []).map((row) => row.id)
    expect(ids).toEqual([
      'alkaid-host',
      'alkaid-web',
      'preset-alkaid',
      'preset-alkaid-worker',
      // The CTF workbench is a second MODE of the same core, not a second plugin.
      'preset-alkaid-ctf',
      'preset-alkaid-ctf-worker'
    ])
  })

  it('keeps every source layer as a readable, non-empty patch array', () => {
    for (const rel of BUNDLE_PATCH_SOURCES) {
      const doc = parse(read(rel))
      expect(Array.isArray(doc), `${rel} must be a patch array`).toBe(true)
      expect(doc.length).toBeGreaterThan(0)
    }
  })

  it('every row name in the shipped patch resolves to this package or a DSH package', () => {
    const rows: { name?: string }[] = []
    for (const entry of parse(read(BUNDLE_PATCH_OUTPUT)) as { insert?: { name?: string }[] }[]) {
      for (const row of entry.insert ?? []) rows.push(row)
    }
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) {
      expect(row.name, 'every row needs a package name').toBeTruthy()
      const name = String(row.name)
      const local = name === 'dsh-alkaid' || name.startsWith('dsh-alkaid/')
      const official = name.startsWith('@deepseek-ai/')
      expect(local || official, `unexpected row package ${name}`).toBe(true)
    }
  })

  it('exposes the subpath entries the presets reference', () => {
    expect(pkg.exports['./commander']).toBe('./lib/host/commander.js')
    expect(pkg.exports['./worker']).toBe('./lib/host/worker.js')
    expect(pkg.exports['./web']).toBe('./lib/host/webrow.js')
    expect(pkg.exports['.']).toBe('./lib/index.js')
    expect(pkg.exports['./presets/*.patch.yml']).toBeTruthy()
  })

  it('declares a web client bundle whose entry exists and whose id matches the package', () => {
    expect(pkg.dsh.client?.platform).toBe('web')
    const entry = join(root, pkg.exports['./client'])
    expect(existsSync(entry), 'missing client entry').toBe(true)
    const source = readFileSync(entry, 'utf8')
    expect(source).toContain(`id: '${pkg.name}'`)
    // The bundle may open with a comment banner; the loader call must still be
    // the first statement, because the module table evaluates the file as-is.
    expect(/^window\.__ModuleLoader__\.load\(\{/m.test(source)).toBe(true)
  })

  it('keeps the web view row separate from the always-on host row', () => {
    const rows: { id?: string; name?: string; inject?: string[] }[] = []
    for (const entry of parse(read('cordis.patch.yml')) as { insert?: { id?: string; name?: string }[] }[]) {
      for (const row of entry.insert ?? []) rows.push(row)
    }
    expect(rows.find((row) => row.id === 'alkaid-host')?.inject).toBeUndefined()
    const web = rows.find((row) => row.id === 'alkaid-web')
    expect(web?.name).toBe('dsh-alkaid/web')
    expect(web?.inject).toEqual(['webServer'])
  })

  it('keeps the public docs present and linked from the README', () => {
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    for (const f of [
      'docs/architecture.md',
      'docs/data-model.md',
      'docs/security.md',
      'docs/usage.md',
      'docs/known-limits.md'
    ]) {
      expect(existsSync(join(root, f)), `missing ${f}`).toBe(true)
      expect(readme, `README does not link ${f}`).toContain(f)
    }
  })
})

// The README is the first thing anyone reads, and it drifted: the package said 0.10.1 while the
// README still advertised 0.8.1, because the version line was updated by string replacement that
// silently matched nothing. A number nobody checks is a number that lies.
describe('README claims match the package', () => {
  it('advertises the version in package.json', () => {
    const pkg = JSON.parse(read('package.json')) as { version: string }
    const readme = read('README.md')
    expect(readme).toContain(`当前版本 **${pkg.version}**`)
  })

  it('counts the CTF tools it adds on top', () => {
    const readme = read('README.md')
    const catalog = read('src/orchestrator/catalog.ts')
    const block = /CTF_COMMANDER_TOOL_NAMES = \[([\s\S]*?)\]/.exec(catalog)?.[1] ?? ''
    const count = block.split('\n').filter((line) => line.includes("'ctf_")).length
    expect(readme).toContain(`追加 ${count} 个`)
  })

  it('counts the commander tools it actually registers', () => {
    const readme = read('README.md')
    const catalog = read('src/orchestrator/catalog.ts')
    const block = /COMMANDER_TOOL_NAMES = \[([\s\S]*?)\]/.exec(catalog)?.[1] ?? ''
    const count = block.split('\n').filter((line) => line.includes("'alkaid_")).length
    expect(readme).toContain(`指挥官 ${count} 个工具`)
  })
})
