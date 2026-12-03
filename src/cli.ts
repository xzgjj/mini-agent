#!/usr/bin/env node
/**
 * Backwards-compatible entry: the bridge commands now live in `cli/legacy.ts`
 * and are routed by `cli/main.ts`. Kept as a thin wrapper so existing scripts
 * (`node src/cli.ts ...`) keep their old behavior.
 */
import { runLegacy } from './cli/legacy.ts'

process.exitCode = await runLegacy(process.argv.slice(2))
