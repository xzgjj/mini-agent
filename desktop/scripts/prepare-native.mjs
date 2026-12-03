/**
 * node-pty ships N-API prebuilds but its winpty fallback expects the agent and
 * DLLs under build/Release. Copy the platform slice there after install.
 */
import { cp, mkdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PTY = join(ROOT, 'node_modules', 'node-pty')
const source = join(PTY, 'prebuilds', `${process.platform}-${process.arch}`)
const target = join(PTY, 'build', 'Release')

const exists = await stat(source).then(info => info.isDirectory(), () => false)
if (!exists) {
  console.warn(`native: no prebuild for ${process.platform}-${process.arch}`)
} else {
  await mkdir(target, { recursive: true })
  await cp(source, target, { recursive: true })
  console.log(`native: ${process.platform}-${process.arch} → ${target}`)
}
