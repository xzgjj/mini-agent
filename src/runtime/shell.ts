/**
 * Shell used by the `bash` tool, and the wording the model sees about it.
 *
 * `spawn(command, { shell: true })` uses `cmd.exe` on Windows, so POSIX-isms a
 * model naturally writes (`ls -la`, `rm -rf`) fail and the model then retries
 * blind. Picking an explicit interpreter keeps one dialect per platform and lets
 * the prompt state which one applies.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

interface ShellSpec {
  file: string
  args: string[]
}
/** Windows PowerShell 7 when installed, else the built-in Windows PowerShell. */
function windowsShell(hasFile: (path: string) => boolean, env: NodeJS.ProcessEnv): string {
  const pf = env['ProgramFiles']
  if (pf !== undefined) {
    const pwsh7 = join(pf, 'PowerShell', '7', 'pwsh.exe')
    if (hasFile(pwsh7)) return pwsh7
  }
  return 'powershell.exe'
}

/**
 * Resolve the interpreter for one command.
 *
 * `DSH_MIN_SHELL` overrides detection; the extra arguments stay platform-based
 * (`-Command` on Windows, `-c` elsewhere).
 */
export function shellSpec(
  platform: NodeJS.Platform = process.platform,
  hasFile: (path: string) => boolean = existsSync,
  env: NodeJS.ProcessEnv = process.env,
): ShellSpec {
  const override = env['DSH_MIN_SHELL']?.trim()
  if (override !== undefined && override !== '') {
    return { file: override, args: platform === 'win32' ? ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'] : ['-c'] }
  }
  if (platform === 'win32') {
    return { file: windowsShell(hasFile, env), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command'] }
  }
  return { file: '/bin/sh', args: ['-c'] }
}

/** One prompt line telling the model which dialect the `bash` tool speaks. */
export function shellDialect(platform: NodeJS.Platform = process.platform, spec: ShellSpec = shellSpec(platform)): string {
  if (platform !== 'win32') return 'the bash tool runs /bin/sh -c'
  return `the bash tool runs ${spec.file} -Command, so write PowerShell (Get-ChildItem, Get-Content, Select-String); POSIX ls/cat/grep flags do not apply`
}
