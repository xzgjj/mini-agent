/**
 * Authentication commands. P3 replaces this with DSH credential reuse
 * (`$DSH_HOME/.credentials.yaml`); until then the command explains the P1
 * environment-variable path instead of pretending to store a secret.
 */
import { RuntimeError } from '../runtime/errors.ts'
import type { ParsedArgs } from './args.ts'

/** `login` / `logout` */
export async function authCommand(parsed: ParsedArgs): Promise<number> {
  if (parsed.command === 'logout') throw new RuntimeError('CONFIG', 'logout lands with the credential store (P3)')
  throw new RuntimeError(
    'CONFIG',
    'login lands with the DSH credential store (P3); meanwhile set DEEPSEEK_API_KEY or DSH_MIN_API_KEY',
  )
}
