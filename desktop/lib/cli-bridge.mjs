/**
 * Fixed-verb CLI bridge. The renderer never supplies an executable or a shell
 * string; every invocation is `node bin/dsh-min.mjs <allowlisted verb>`.
 */
import { execFile, spawn } from 'node:child_process'
import { assertCliRun, assertLoginStatus } from './contracts.mjs'

const MAX_BUFFER = 4 * 1024 * 1024
const DEFAULT_TIMEOUT = 20_000
const PROVIDER = /^[a-z][a-z0-9-]{1,30}$/

export class CliBridge {
  #nodePath
  #binPath
  #cwd
  #env
  #exec
  #spawn

  constructor(options) {
    this.#nodePath = options.nodePath
    this.#binPath = options.binPath
    this.#cwd = options.cwd
    this.#env = options.env ?? process.env
    this.#exec = options.execFile ?? execFile
    this.#spawn = options.spawn ?? spawn
  }

  /** Resolve with a captured result rather than throwing on a non-zero exit. */
  run(command, args = [], options = {}) {
    assertCliRun(command, args)
    return this.#execOnce(command, args, options)
  }

  #execOnce(command, args, options) {
    const timeout = options.timeout ?? DEFAULT_TIMEOUT
    return new Promise(resolve => {
      this.#exec(this.#nodePath, [this.#binPath, command, ...args], {
        cwd: this.#cwd,
        env: this.#env,
        timeout,
        windowsHide: true,
        maxBuffer: MAX_BUFFER
      }, (error, stdout, stderr) => {
        resolve({
          code: exitCode(error),
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? error?.message ?? '')
        })
      })
    })
  }

  /** Login status is a normal allowlisted read; never pass a key in argv. */
  loginStatus(provider) {
    return this.#execOnce('login', loginStatusArgs(provider), {})
  }

  /** Write the key through stdin (`--key-stdin`); the child never echoes it. */
  login(provider, key) {
    if (!PROVIDER.test(provider)) throw new TypeError(`invalid provider: ${provider}`)
    if (typeof key !== 'string' || key.trim() === '') throw new TypeError('API key is required')
    return new Promise(resolve => {
      const child = this.#spawn(this.#nodePath, [this.#binPath, 'login', '--provider', provider, '--key-stdin'], {
        cwd: this.#cwd,
        env: this.#env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = result => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const timer = setTimeout(() => {
        try { child.kill() } catch { /* already gone */ }
        finish({ code: -1, stdout, stderr: `${stderr}login timed out`.trim() })
      }, DEFAULT_TIMEOUT)
      timer.unref?.()
      child.stdout?.on('data', chunk => { stdout += String(chunk) })
      child.stderr?.on('data', chunk => { stderr += String(chunk) })
      child.on('error', error => finish({ code: -1, stdout, stderr: error.message }))
      child.on('close', code => finish({ code: code ?? -1, stdout, stderr }))
      child.stdin?.end(`${key.trim()}\n`)
    })
  }
}

/** CLI flag row for login status; exported for the contract tests. */
export function loginStatusArgs(provider) {
  return assertLoginStatus(provider)
}

function exitCode(error) {
  if (error === null || error === undefined) return 0
  if (typeof error.code === 'number') return error.code
  return -1
}
