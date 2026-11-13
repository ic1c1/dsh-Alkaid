// Bundle patch composition.
//
// `dsh.bundle.patch` has two shapes in the wild: a string (the original form,
// used by every `@deepseek-ai/*` bundle) and an array of paths (added later).
// dsh-alkaid shipped the array form, which the loader vendored with the older
// `dsh` CLI cannot resolve at all — `join(packageDir, patchSpec)` receives an
// array and dies with ERR_INVALID_ARG_TYPE, so on a version-skewed machine
// `dsh --profile <p> --dump-config` (the verification step in the README!) and
// `dsh --profile <p>` both fail before a single row is loaded.
//
// The array form bought nothing except three files instead of one, so this
// module concatenates the layers into a single YAML document — which every
// loader generation reads — and keeps the three readable sources under
// `cordis.patch.yml` + `presets/` as the thing authors actually edit.
//
// The concatenation is a plain join of three top-level YAML sequences; it is
// deterministic, so a test can assert the shipped file matches the sources and
// cannot silently drift.
export const BUNDLE_PATCH_SOURCES = [
  './cordis.patch.yml',
  './presets/alkaid.patch.yml',
  './presets/alkaid-worker.patch.yml',
  // CTF workbench: same core, different corpus and tool surface (see docs/ctf-mode-design.md).
  './presets/alkaid-ctf.patch.yml',
  './presets/alkaid-ctf-worker.patch.yml'
] as const

/** The single file `package.json` declares as `dsh.bundle.patch`. */
export const BUNDLE_PATCH_OUTPUT = 'dsh.bundle.yml'

const HEADER = `# GENERATED FILE — do not edit.
#
# Concatenation of the bundle's patch layers, in load order:
${BUNDLE_PATCH_SOURCES.map((rel, i) => `#   ${String(i + 1)}. ${rel}`).join('\n')}
#
# Edit those files, then run \`npm run bundle:patch\` (it also runs on \`prepack\`).
# \`tests/bundle.spec.ts\` fails when this file and its sources disagree.
`

/**
 * Render the merged patch document.
 *
 * `read` returns the text of a source layer; injected so the same logic serves
 * the pack script (fs) and the test (fixtures).
 */
export function renderBundlePatch(read: (relativePath: string) => string): string {
  const layers = BUNDLE_PATCH_SOURCES.map((rel) => {
    const body = read(rel).replace(/^\uFEFF/, '').trimEnd()
    if (body.trim() === '') throw new Error(`bundle patch layer ${rel} is empty`)
    if (/^---\s*$/m.test(body)) {
      throw new Error(`bundle patch layer ${rel} must not contain a YAML document separator`)
    }
    return { rel, body }
  })
  const parts = layers.map(({ rel, body }) => `# ── layer: ${rel} ${'─'.repeat(Math.max(0, 56 - rel.length))}\n${body}`)
  return `${HEADER}\n${parts.join('\n\n')}\n`
}
