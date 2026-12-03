#!/usr/bin/env node
/**
 * `dsh-min` executable entry.
 *
 * Node 22 strips TypeScript by default, so the shipped package can point the
 * bin straight at `src/cli/main.ts` without a build step. Exit codes are owned
 * by `main`; this file only forwards argv and never swallows a rejection.
 */
import { main } from '../src/cli/main.ts'

const code = await main(process.argv.slice(2))
process.exitCode = code
