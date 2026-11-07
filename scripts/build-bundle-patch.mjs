#!/usr/bin/env node
// Regenerate dsh.bundle.yml from the three patch layers.
// Runs automatically on `npm run prepack`; run it by hand after editing a layer.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')

// The renderer is TypeScript in src/ and compiled to lib/, so a fresh checkout
// must have been built (prepack does `npm run build` first).
const { renderBundlePatch, BUNDLE_PATCH_OUTPUT } = await import(
  new URL('../lib/bundle/patch.js', import.meta.url)
)

const rendered = renderBundlePatch((relativePath) => readFileSync(join(root, relativePath), 'utf8'))
const target = join(root, BUNDLE_PATCH_OUTPUT)
writeFileSync(target, rendered, 'utf8')
process.stdout.write(`bundle:patch -> ${BUNDLE_PATCH_OUTPUT} (${String(rendered.split('\n').length)} lines)\n`)
