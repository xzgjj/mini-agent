/**
 * Bundle the Node runtime that builds the app. The desktop shell otherwise
 * depends on the user having Node >= 22.19 on PATH; bundling keeps the
 * installer standalone. build/ is generated and git-ignored.
 */
import { copyFile, mkdir, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(ROOT, 'build', process.platform === 'win32' ? 'node.exe' : 'node')
const source = process.env.DSH_MIN_NODE ?? process.execPath

const exists = await stat(source).then(info => info.isFile(), () => false)
if (!exists) {
  console.warn(`node: runtime not found at ${source}`)
} else {
  await mkdir(join(ROOT, 'build'), { recursive: true })
  await copyFile(source, target)
  console.log(`node: ${source} → ${target}`)
}
