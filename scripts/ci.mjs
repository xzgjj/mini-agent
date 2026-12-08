/**
 * CI gate for the minimal agent: syntax → tests → CLI contract → demo.
 *
 * Runs sequentially and stops at the first failure, so "CI passed" always means
 * every layer below the one that failed is also green. No third-party deps.
 */

import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const NODE = process.execPath

/** Run one step and stream its output. */
function step(label, args) {
  console.log(`\n▶ ${label}`)
  const result = spawnSync(NODE, args, { cwd: ROOT, encoding: 'utf8' })
  const stdout = (result.stdout ?? '').trimEnd()
  if (stdout !== '') console.log(stdout)
  const stderr = (result.stderr ?? '').trimEnd()
  if (stderr !== '') console.error(stderr)
  if (result.status !== 0) {
    console.error(`\n✗ ${label} failed (exit ${String(result.status)})`)
    process.exit(1)
  }
  console.log(`✓ ${label}`)
  return stdout
}

step('root hygiene', ['scripts/check-root-hygiene.mjs'])
step('check (syntax)', ['scripts/check.mjs'])
step('strip import', ['scripts/check-strip.mjs'])
step('docs policy', ['scripts/docs-policy.mjs'])

const testOutput = step('test (four tiers)', [
  '--experimental-strip-types', '--test',
  'test/unit/**/*.test.ts', 'test/contract/**/*.test.ts',
  'test/integration/**/*.test.ts', 'test/e2e/**/*.test.ts',
])
const summary = testOutput.split('\n').filter(line => /^# (tests|pass|fail)/.test(line))
for (const line of summary) console.log(`  ${line}`)

const contractOutput = step('cli contract', ['--experimental-strip-types', 'bin/dsh-min.mjs', 'contract', '--json'])
let contract
try {
  contract = JSON.parse(contractOutput)
} catch {
  console.error('✗ cli contract did not print valid JSON')
  process.exit(1)
}
if (!Array.isArray(contract.errorCodes) || contract.errorCodes.length !== 8) {
  console.error('✗ cli contract is missing the closed error vocabulary')
  process.exit(1)
}
if (!Array.isArray(contract.events) || contract.events.length !== 11) {
  console.error('✗ cli contract is missing the event vocabulary')
  process.exit(1)
}
console.log('  contract: 8 error codes / 11 event types')

step('question contract', ['--experimental-strip-types', 'scripts/questions-gate.mjs'])

const askOutput = step('cli ask (smoke)', [
  '--experimental-strip-types', 'bin/dsh-min.mjs', 'ask', '--json',
  '--request', JSON.stringify({
    questions: [{ id: 'pkg', question: 'Which package manager?', options: [{ label: 'pnpm (Recommended)' }, { label: 'npm' }] }],
  }),
  '--mock-answer', JSON.stringify({ answers: [{ id: 'pkg', selected: ['pnpm (Recommended)'] }] }),
])
assertAsk(askOutput)

step('demo (smoke)', ['--experimental-strip-types', 'src/demo.ts'])

step('package (smoke)', ['scripts/package-smoke.mjs'])

console.log('\nCI passed')

/** `ask` 的 stdout 必须是与协议同形的答案批次，不多一个字段。 */
function assertAsk(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    console.error('✗ cli ask did not print valid JSON')
    process.exit(1)
  }
  const expected = { answers: [{ id: 'pkg', selected: ['pnpm (Recommended)'] }] }
  if (JSON.stringify(parsed) !== JSON.stringify(expected)) {
    console.error(`✗ cli ask returned ${JSON.stringify(parsed)}, expected ${JSON.stringify(expected)}`)
    process.exit(1)
  }
}
