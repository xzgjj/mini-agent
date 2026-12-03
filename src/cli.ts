#!/usr/bin/env node
/**
 * Command-line entry for the minimal agent bridge.
 *
 * The CLI never invents a Host: `run` requires `--host <file>` exporting the
 * `ctx.agents`-compatible factory. Everything else (contract dump, demo) works
 * with no Host at all, which makes the CLI usable in CI.
 *
 * Exit codes: 0 ok · 2 usage · 3 UNAVAILABLE · 4 BUSY · 5 EMPTY_REPLY ·
 * 6 CANCELED · 7 TIMEOUT · 8 PROTOCOL · 9 PROVIDER_ERROR/INTERNAL.
 */

import { pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'

import {
  DEFAULT_RETRY_POLICY,
  KNOWN_EVENT_TYPES,
  MAX_TOKENS,
  QuestionBroker,
  QuestionError,
  QuestionService,
  REQUIRED_EVENT_TYPES,
  TURN_TIMEOUT_MS,
  executeAskUser,
  isMinAgentError,
  isQuestionError,
  parseAskUserArgs,
  parseRecommendedLabel,
  resolveRetryPolicy,
  runTurn,
  type AgentFactoryLike,
  type AskUserQuestionAnswer,
  type AskUserQuestionItem,
  type MinAgentErrorCode,
  type QuestionFrame,
  type RetryPolicy,
} from './index.ts'
import { MIN_AGENT_ERROR_CODES } from './errors.ts'

const EXIT_CODES: Readonly<Record<MinAgentErrorCode, number>> = {
  UNAVAILABLE: 3,
  BUSY: 4,
  EMPTY_REPLY: 5,
  CANCELED: 6,
  TIMEOUT: 7,
  PROTOCOL: 8,
  PROVIDER_ERROR: 9,
  INTERNAL: 9,
}

const HELP = `dsh-min-agent — 最小 Agent 桥的命令行

用法:
  dsh-min-agent help
  dsh-min-agent contract [--json]
  dsh-min-agent demo
  dsh-min-agent ask --request <json|@文件> [选项]
  dsh-min-agent run --message <文本> --host <模块路径> [选项]

ask 选项:
  --request <json|@文件>  问题批次，形如 {"questions":[{id,question,header?,options?,multi_select?}]}（必填）
  --session <id>          会话标识，随 question/requested 帧下发，默认 cli
  --mock-answer <json>    非交互：直接回填 {"answers":[...]}，用于脚本与 CI
  --json                  只把结果 JSON 打到 stdout（问题卡片改走 stderr）

run 选项:
  --message <文本>        本轮用户消息（必填）
  --host <模块路径>       导出 ctx.agents 兼容工厂的模块（必填）
  --conversation <id>     会话标识，默认 cli
  --cwd <绝对路径>        新建会话的工作目录
  --model <provider/model> 模型路由，例如 deepseek/deepseek-v4
  --timeout <毫秒>        回合看门狗，默认 ${String(TURN_TIMEOUT_MS)}
  --max-retries <次数>    打开会话的重试次数，默认 ${String(DEFAULT_RETRY_POLICY.maxRetries)}
  --json                  以 JSON 打印完整结果

环境变量（优先级低于同名参数）:
  DSH_MIN_AGENT_TIMEOUT_MS
  DSH_MIN_AGENT_MAX_RETRIES
  DSH_MIN_AGENT_CONVERSATION

退出码: 0 成功 · 2 用法错误 · 3 UNAVAILABLE · 4 BUSY · 5 EMPTY_REPLY ·
        6 CANCELED · 7 TIMEOUT · 8 PROTOCOL · 9 PROVIDER_ERROR/INTERNAL ·
        10 提问失败（QuestionError，码见 stderr）
`

/** Parsed flags; `--key value` pairs plus boolean presence. */
type Flags = Map<string, string | true>

async function main(argv: readonly string[]): Promise<number> {
  const [command = 'help', ...rest] = argv
  const flags = parseFlags(rest)

  try {
    switch (command) {
      case 'help':
      case '--help':
      case '-h':
        process.stdout.write(HELP)
        return 0
      case 'contract':
        return contract(flags)
      case 'demo':
        await import('./demo.ts')
        return 0
      case 'run':
        return await run(flags)
      case 'ask':
        return await ask(flags)
      default:
        process.stderr.write(`unknown command: ${command}\n\n${HELP}`)
        return 2
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    process.stderr.write(`${error.message}\n\n${HELP}`)
    return 2
  }
}

/** Bad flag or environment value; maps to exit code 2, not to a provider fault. */
class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

/** Print the machine-readable contract this build implements. */
function contract(flags: Flags): number {
  const payload = {
    name: 'dsh-min-agent',
    version: '0.2.0',
    errorCodes: [...MIN_AGENT_ERROR_CODES],
    events: [...KNOWN_EVENT_TYPES],
    requiredEvents: [...REQUIRED_EVENT_TYPES],
    limits: { maxTokens: MAX_TOKENS, turnTimeoutMs: TURN_TIMEOUT_MS },
    retry: DEFAULT_RETRY_POLICY,
  }
  if (flags.has('--json')) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    process.stdout.write(`dsh-min-agent ${payload.version}\n`)
    process.stdout.write(`errors: ${payload.errorCodes.join(', ')}\n`)
    process.stdout.write(`events: ${payload.events.join(', ')}\n`)
    process.stdout.write(`turn watchdog: ${String(TURN_TIMEOUT_MS)} ms\n`)
    process.stdout.write(
      `retry: maxRetries=${String(payload.retry.maxRetries)} initial=${String(payload.retry.initialDelayMs)}ms `
      + `max=${String(payload.retry.maxDelayMs)}ms jitter=${String(payload.retry.jitterRatio)}\n`,
    )
  }
  return 0
}

/** Execute one turn through a caller-supplied Host module. */
async function run(flags: Flags): Promise<number> {
  const message = textFlag(flags, 'message')
  const host = textFlag(flags, 'host')
  if (message === null || host === null) {
    process.stderr.write('run requires --message <text> and --host <module>\n')
    return 2
  }

  const timeout = numberFlag(flags, 'timeout', 'DSH_MIN_AGENT_TIMEOUT_MS', 1)
  const maxRetries = numberFlag(flags, 'max-retries', 'DSH_MIN_AGENT_MAX_RETRIES', 0)
  const policy: RetryPolicy | undefined = maxRetries === null ? undefined : resolveRetryPolicy({ maxRetries })
  const conversationId = textFlag(flags, 'conversation') ?? process.env['DSH_MIN_AGENT_CONVERSATION'] ?? 'cli'
  const model = parseModel(textFlag(flags, 'model'))
  const cwd = textFlag(flags, 'cwd')

  const factory = await loadHost(host)
  if (factory === null) {
    process.stderr.write(`host module does not export an agent factory: ${host}\n`)
    return 3
  }

  try {
    const output = await runTurn(factory, {
      conversationId,
      message,
      ...(cwd === null ? {} : { cwd }),
      ...(model === null ? {} : { model }),
      ...(timeout === null ? {} : { turnTimeoutMs: timeout }),
      ...(policy === undefined ? {} : { retryPolicy: policy }),
      onDelta: flags.has('--json') ? undefined : text => process.stdout.write(text),
    })
    if (flags.has('--json')) {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
    } else {
      process.stdout.write(`\n[${output.completion}] steps=${String(output.steps)} tools=${String(output.toolCalls)} `
        + `tokens=${String(output.usage.totalTokens)} ${String(output.durationMs)}ms\n`)
    }
    return 0
  } catch (error) {
    if (!isMinAgentError(error)) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      return EXIT_CODES.INTERNAL
    }
    process.stderr.write(`${error.code}: ${error.message}\n`)
    return EXIT_CODES[error.code]
  }
}

/** Exit code reserved for question failures, kept out of the 8-code bridge set. */
const ASK_EXIT = 10

/**
 * Drive one question batch through the broker, exactly like a host UI would:
 * the frame arrives, the caller answers it, the tool call resolves.
 *
 * Cards go to stderr so `--json` keeps stdout machine-readable.
 */
async function ask(flags: Flags): Promise<number> {
  const request = textFlag(flags, 'request')
  if (request === null) {
    process.stderr.write('ask requires --request <json|@file>\n')
    return 2
  }

  let payload: unknown
  try {
    payload = JSON.parse(readSource(request))
  } catch {
    process.stderr.write('--request must be JSON, or @path pointing at a JSON file\n')
    return 2
  }

  const sessionId = textFlag(flags, 'session') ?? 'cli'
  const quiet = flags.has('--json')
  const mocked = textFlag(flags, 'mock-answer')
  let questions: readonly AskUserQuestionItem[]
  try {
    questions = parseAskUserArgs(payload)
  } catch (error) {
    return reportQuestionError(error)
  }
  let mockAnswers: AskUserQuestionAnswer | null = null
  if (mocked !== null) {
    try {
      mockAnswers = parseMockAnswers(mocked)
    } catch (error) {
      return reportQuestionError(error)
    }
  }

  const broker = new QuestionBroker({
    sessionId,
    emit: (frame: QuestionFrame) => {
      if (frame.type === 'question/requested') {
        void answerRequest(frame.rpcId, frame.questions, mockAnswers, quiet, sessionId, broker)
      }
    },
  })
  const service = new QuestionService()
  const release = service.registerProvider(broker)

  try {
    const result = await executeAskUser(payload, { service })
    process.stdout.write(`${JSON.stringify(result.ok ? result.value : { error: result.error })}\n`)
    if (!quiet) {
      const answered = result.ok
        ? result.value.answers.filter(answer => answer.selected.length > 0 || answer.custom !== undefined).length
        : 0
      process.stderr.write(`\nanswered ${String(answered)}/${String(questions.length)} in session ${sessionId}\n`)
    }
    return result.ok ? 0 : ASK_EXIT
  } catch (error) {
    return reportQuestionError(error)
  } finally {
    broker.cancelAll()
    release()
  }
}

/** One frame → one answer. Mocked runs settle immediately; interactive runs read stdin. */
async function answerRequest(
  rpcId: string,
  questions: readonly AskUserQuestionItem[],
  mocked: AskUserQuestionAnswer | null,
  quiet: boolean,
  sessionId: string,
  broker: QuestionBroker,
): Promise<void> {
  try {
    const answer = mocked ?? await readAnswers(questions, quiet)
    const receipt = broker.respond(rpcId, { ok: true, sessionId, answer })
    // 终端没有「重答」这一循环：拒收即取消，免得工具调用永远挂着。
    if (!receipt.accepted) {
      process.stderr.write(`bad-response: the answer batch did not match the question frame\n`)
      broker.respond(rpcId, { ok: false, code: 'cancelled' })
    }
  } catch (error) {
    broker.respond(rpcId, { ok: false, code: 'cancelled' })
    if (isQuestionError(error) && error.code === 'INVALID_ANSWER') {
      process.stderr.write(`INVALID_ANSWER: ${error.message}\n`)
    }
  }
}

/** Parse `{"answers":[...]}` from a `--mock-answer` payload. */
function parseMockAnswers(raw: string): AskUserQuestionAnswer {
  let parsed: unknown
  try {
    parsed = JSON.parse(readSource(raw))
  } catch {
    throw new QuestionError('--mock-answer must be JSON or @path', 'INVALID_ANSWER')
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray((parsed as { answers?: unknown }).answers)) {
    throw new QuestionError('--mock-answer needs an "answers" array', 'INVALID_ANSWER')
  }
  return parsed as AskUserQuestionAnswer
}

/** Render the card and read one line per question; empty line means skipped. */
async function readAnswers(
  questions: readonly AskUserQuestionItem[],
  quiet: boolean,
): Promise<AskUserQuestionAnswer> {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answers: AskUserQuestionAnswer['answers'] = []
    for (const [index, question] of questions.entries()) {
      if (!quiet) process.stderr.write(`\n${renderQuestion(question, index, questions.length)}\n`)
      const line = (await rl.question('> ')).trim()
      answers.push(interpretAnswer(question, line))
    }
    return { answers }
  } finally {
    rl.close()
  }
}

/** Turn one typed line into a protocol answer: indexes, free text, or skip. */
function interpretAnswer(question: AskUserQuestionItem, line: string): AskUserQuestionAnswer['answers'][number] {
  if (line === '') return { id: question.id, selected: [] }
  const options = question.options ?? []
  if (/^\d+(,\d+)*$/.test(line)) {
    const labels = line.split(',').map(part => {
      const picked = options[Number(part) - 1]
      if (picked === undefined) {
        throw new QuestionError(`${part} is not an option of ${question.id}`, 'INVALID_ANSWER')
      }
      return picked.label
    })
    return { id: question.id, selected: labels }
  }
  return { id: question.id, selected: [], custom: line }
}

/** Text rendering of one question, mirroring the HTML card's information order. */
function renderQuestion(question: AskUserQuestionItem, index: number, total: number): string {
  const lines: string[] = []
  const eyebrow = question.header ?? '提问 · 等待回答'
  lines.push(`── ${eyebrow} ${String(index + 1)} / ${String(total)} ──`)
  if (question.detail !== undefined) lines.push(question.detail, '')
  lines.push(question.question)
  for (const [position, option] of (question.options ?? []).entries()) {
    const { label, recommended } = parseRecommendedLabel(option.label)
    lines.push(`  ${String(position + 1)}. ${label}${recommended ? '  [推荐]' : ''}`)
    if (option.description !== undefined) lines.push(`     ${option.description}`)
  }
  if ((question.options ?? []).length === 0) lines.push('  （输入你的答案，回车提交）')
  lines.push('  （直接回车=跳过；填序号或自由文本）')
  return lines.join('\n')
}

/** Read a literal JSON argument or an `@path` file. */
function readSource(value: string): string {
  if (!value.startsWith('@')) return value
  return readFileSync(resolve(value.slice(1)), 'utf8')
}

/** Print a QuestionError as `CODE: message` and return the reserved exit code. */
function reportQuestionError(error: unknown): number {
  if (isQuestionError(error)) {
    process.stderr.write(`${error.code}: ${error.message}\n`)
    return ASK_EXIT
  }
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`INVALID_ANSWER: ${message}\n`)
  return ASK_EXIT
}

/** Import one module and pick the factory export it offers; null when unusable. */
async function loadHost(modulePath: string): Promise<AgentFactoryLike | null> {
  const url = pathToFileURL(resolve(modulePath)).href
  let loaded: unknown
  try {
    loaded = await import(url)
  } catch {
    return null
  }
  if (typeof loaded !== 'object' || loaded === null) return null
  const record = loaded as Record<string, unknown>
  const candidate = record['factory'] ?? record['agents'] ?? record['default']
  if (typeof candidate !== 'object' || candidate === null) return null
  const shape = candidate as Record<string, unknown>
  if (typeof shape['create'] !== 'function' || typeof shape['resume'] !== 'function') return null
  return candidate as AgentFactoryLike
}

/** Parse `--key value` and bare `--flag` tokens. */
function parseFlags(tokens: readonly string[]): Flags {
  const flags: Flags = new Map()
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === undefined || !token.startsWith('--')) continue
    const next = tokens[index + 1]
    if (next === undefined || next.startsWith('--')) {
      flags.set(token, true)
      continue
    }
    flags.set(token, next)
    index += 1
  }
  return flags
}

/** Read a required string flag. */
function textFlag(flags: Flags, key: string): string | null {
  const value = flags.get(`--${key}`)
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** Read a numeric flag or environment variable; `min` is the smallest legal value. */
function numberFlag(flags: Flags, key: string, env: string, min: number): number | null {
  const raw = textFlag(flags, key) ?? process.env[env] ?? null
  if (raw === null) return null
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min) {
    throw new UsageError(`--${key} needs an integer >= ${String(min)}, got ${JSON.stringify(raw)}`)
  }
  return parsed
}

/** Parse `provider/model` into the route shape the contract expects. */
function parseModel(value: string | null): { provider: string; model: string } | null {
  if (value === null) return null
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) {
    throw new UsageError(`--model needs "provider/model", got ${JSON.stringify(value)}`)
  }
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) }
}

const exitCode = await main(process.argv.slice(2))
process.exitCode = exitCode
