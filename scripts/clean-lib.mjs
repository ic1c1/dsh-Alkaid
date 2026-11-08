// Remove build output before compiling, so a deleted source file cannot survive as
// a stale module in the published package (0.3.0 shipped lib/kb/*.js exactly that way).
import { rmSync } from 'node:fs'
rmSync('lib', { recursive: true, force: true })
console.log('lib/ cleaned')