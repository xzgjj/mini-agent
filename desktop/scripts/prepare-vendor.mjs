/**
 * Copy the xterm runtime into renderer/vendor so the sandboxed renderer can
 * load local scripts without node_modules or a bundler.
 */
import { cp, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'renderer', 'vendor')

const FILES = [
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js']
]

await mkdir(OUT, { recursive: true })
for (const [source, target] of FILES) {
  await cp(join(ROOT, 'node_modules', source), join(OUT, target))
}
console.log(`vendor: ${String(FILES.length)} file(s) → ${OUT}`)
