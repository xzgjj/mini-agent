/**
 * Build a runnable distribution: payload + thin launcher + archive.
 * Pass `--no-archive` to stop after `dist/` (desktop packaging only needs the tree).
 *
 * No bundler and no dependency install: the shipped tree runs under Node's
 * default type stripping. The launcher is optional and only built when the
 * in-box C# compiler exists.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const DIST = join(ROOT, 'dist')
const RELEASE = join(ROOT, 'release')
const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
const version = String(pkg.version)
/** `--no-archive`：只要 `dist/`，供桌面打包使用（release 只留两个 exe）。 */
const writeArchive = !process.argv.includes('--no-archive')

await rm(DIST, { recursive: true, force: true })
// Keep the desktop installers: release/ also hosts electron-builder output.
for (const entry of readdirSync(RELEASE, { withFileTypes: true, throwIfNoEntry: false }) ?? []) {
  if (/^dsh-min-.*\.zip$/u.test(entry.name)) await rm(join(RELEASE, entry.name), { force: true })
}
await mkdir(join(DIST, 'bin'), { recursive: true })
await mkdir(join(DIST, 'scripts'), { recursive: true })
await mkdir(RELEASE, { recursive: true })

await cp(join(ROOT, 'bin'), join(DIST, 'bin'), { recursive: true })
await cp(join(ROOT, 'src'), join(DIST, 'src'), { recursive: true })
for (const file of ['package.json', 'README.md', 'LICENSE']) {
  await cp(join(ROOT, file), join(DIST, file))
}
for (const file of ['install.ps1', 'install.sh']) {
  await cp(join(ROOT, 'scripts', file), join(DIST, 'scripts', file))
}

let launcher = false
if (process.platform === 'win32') {
  const csc = join(process.env['WINDIR'] ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  if (existsSync(csc)) {
    const result = spawnSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(ROOT, 'scripts', 'build-launcher.ps1'), '-Out', 'dist/dsh-min.exe'], { cwd: ROOT, stdio: 'inherit' })
    if (result.status !== 0) throw new Error('launcher build failed')
    launcher = true
  } else {
    console.warn('build: csc.exe not found, skipping the Windows launcher')
  }
}

/**
 * Smoke the shipped tree before it is archived: it must start from `dist` alone
 * and agree with the version that names the archive. A broken relative import
 * only surfaces at runtime, so building without this check ships a dead zip.
 */
const smoke = (args) => {
  const run = spawnSync(process.execPath, [join(DIST, 'bin', 'dsh-min.mjs'), ...args], { cwd: DIST, encoding: 'utf8' })
  if (run.status !== 0) throw new Error(`build: dist smoke (${args.join(' ')}) failed\n${run.stderr ?? ''}`)
  return String(run.stdout ?? '')
}

if (!smoke(['version']).includes(version)) throw new Error(`build: dist reports a version other than ${version}`)
smoke(['help'])
/**
 * The closed vocabularies are what hosts embed against; CI gates them too.
 * Checking them here catches a dist that starts but answers the wrong contract
 * (for example a routing change that leaves `contract` unreachable).
 */
const contract = JSON.parse(smoke(['contract', '--json']))
if (!Array.isArray(contract.errorCodes) || contract.errorCodes.length !== 8) throw new Error('build: dist contract lost the closed error vocabulary')
if (!Array.isArray(contract.events) || contract.events.length !== 11) throw new Error('build: dist contract lost the event vocabulary')

/**
 * `--no-archive` 只产 `dist/`：打桌面安装包时用它，避免 `release/` 里多出一份 CLI zip。
 */
const archive = writeArchive ? join(RELEASE, `dsh-min-${version}-${process.platform}-${process.arch}.zip`) : null
if (archive && process.platform === 'win32') {
  const result = spawnSync('pwsh', ['-NoProfile', '-Command', `Compress-Archive -Path '${DIST}\\*' -DestinationPath '${archive}' -Force`], { stdio: 'inherit' })
  if (result.status !== 0) throw new Error('zip failed')
} else if (archive) {
  const result = spawnSync('tar', ['-czf', archive.replace(/\.zip$/, '.tar.gz'), '-C', DIST, '.'], { stdio: 'inherit' })
  if (result.status !== 0) throw new Error('tar failed')
}

console.log(`build: dist ready (${launcher ? 'with' : 'without'} launcher), ${archive ? `archive at ${archive}` : 'archive skipped (--no-archive)'}`)

/**
 * 发布证据：只留结构化摘要（commit、工具版本、sha256），不留 stdout 日志。
 */
async function writeBuildInfo(artifact) {
  if (artifact === null || !existsSync(artifact)) return
  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
  const bytes = await readFile(artifact)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const info = {
    product: 'dsh-min',
    version,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    launcher,
    commit: String(commit.stdout ?? '').trim() || 'unknown',
    artifact: { file: basename(artifact), bytes: bytes.length, sha256: digest },
    builtAt: new Date().toISOString(),
  }
  await writeFile(join(RELEASE, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`, 'utf8')
  console.log('build: release evidence at release/build-info.json')
}

const artifact = archive === null ? null : process.platform === 'win32' ? archive : archive.replace(/\.zip$/u, '.tar.gz')
await writeBuildInfo(artifact)
