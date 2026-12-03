/**
 * `ask_user_question` 工具定义（模型侧）。
 *
 * 一比一移植 `deepseek-harness/packages/interaction/tool-ask-user/src/index.ts`：
 * 工具名、描述、参数 schema、答案形状与「错误也作为工具结果返回」的语义都保持一致，
 * 因为这三项决定了模型在看到工具时的行为，不能各写一套。
 *
 * 与上游的差异只在依赖注入：上游执行 `ctx.userQuestions.ask()`，
 * 这里执行注入的 {@link QuestionService}。
 */

import type {
  AskUserQuestionAnswer, AskUserQuestionIntent, AskUserQuestionItem, AskUserQuestionOption,
  QuestionErrorCode, QuestionService,
} from './questions.ts'
import { QuestionError, isQuestionError, renderAnswer } from './questions.ts'

/** 工具名：与上游一致，模型与 UI 都按这个名字识别。 */
export const ASK_USER_TOOL_NAME = 'ask_user_question'

/**
 * 工具描述：与上游逐字一致。
 *
 * 这句话就是「触发机制」的一半——模型据此决定何时该停下来问人。
 */
export const ASK_USER_DESCRIPTION =
  'Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding. '
  + 'Send one or more questions, each with a stable id that will be echoed in the answer.'

/** 单个选项的 JSON Schema。 */
const OPTION_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    label: { type: 'string', description: 'Short user-facing option label.' },
    description: { type: 'string', description: 'One sentence explaining the tradeoff or impact.' },
  },
  required: ['label'],
} as const

/** 单个问题的 JSON Schema。 */
const QUESTION_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    id: { type: 'string', description: 'Stable id for this question; echoed in the answer.' },
    question: { type: 'string', description: 'The specific question to ask the user.' },
    header: { type: 'string', description: 'Optional short heading for the question, such as "Confirm" or "Choose Mode".' },
    detail: { type: 'string', description: 'Optional supporting detail rendered with the question, kept out of option labels.' },
    options: {
      type: 'array',
      description: 'Optional choices to show the user. If you recommend one, put it first and append "(Recommended)" to that label.',
      items: OPTION_SCHEMA,
    },
    multi_select: {
      type: 'boolean',
      description: 'Whether the user may select more than one option. Defaults to false.',
    },
    intent: {
      type: 'object',
      description: 'Optional presentation intent for capable UIs; absent asks for the generic option list.',
      properties: {
        kind: { type: 'string', enum: ['plan-review'] },
        approve: { type: 'string' },
      },
      required: ['kind', 'approve'],
    },
  },
  required: ['id', 'question'],
} as const

/** 工具入参 schema（标准 JSON Schema，可直接交给任意 tools runtime）。 */
export const ASK_USER_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      description: 'Questions to ask the user before continuing.',
      items: QUESTION_SCHEMA,
    },
  },
  required: ['questions'],
} as const

/** 工具出参 schema：结构化的答案批次。 */
export const ASK_USER_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          selected: { type: 'array', items: { type: 'string' } },
          custom: { type: 'string' },
        },
        required: ['id', 'selected'],
      },
    },
  },
  required: ['answers'],
} as const

/** 一次工具调用的结果：成功给结构化值，失败给闭集合错误码与模型可见文本。 */
export type AskUserToolResult =
  | { ok: true; value: AskUserQuestionAnswer; content: Array<{ type: 'text'; text: string }> }
  | {
    ok: false
    /** 原始错误名；问题能力自己抛的固定是 `QuestionError`，宿主侧意外错误保留原名。 */
    error: { name: string; code: string }
    content: Array<{ type: 'text'; text: string }>
  }

/** 执行工具的依赖。 */
export interface AskUserExecution {
  /** 提问能力（由宿主注入）。 */
  service: QuestionService
  /** 工具调用的中止信号；回合取消时打断等待。 */
  signal?: AbortSignal
  /** 发起调用的 agent；用于可选的调用方鉴权。 */
  caller?: { id: string }
}

/**
 * 把模型参数规整成请求项（`multi_select` → `multiSelect`），并做形状校验。
 *
 * 上游把这层交给 tools runtime 的 schema 校验；本桥没有 runtime，所以在这里补，
 * 失败归入 `INVALID_ARGUMENTS`，而不是让 `ask()` 收到半截数据。
 *
 * @param args - 模型给的原始参数。
 * @returns 规整后的问题批次。
 * @throws QuestionError `INVALID_ARGUMENTS`。
 */
export function parseAskUserArgs(args: unknown): AskUserQuestionItem[] {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new QuestionError('ask_user_question arguments must be an object', 'INVALID_ARGUMENTS')
  }
  const raw = (args as Record<string, unknown>)['questions']
  if (!Array.isArray(raw)) {
    throw new QuestionError('ask_user_question requires a questions array', 'INVALID_ARGUMENTS')
  }
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new QuestionError(`questions[${String(index)}] must be an object`, 'INVALID_ARGUMENTS')
    }
    const item = entry as Record<string, unknown>
    const id = nonEmptyString(item['id'])
    const question = nonEmptyString(item['question'])
    if (id === null) throw new QuestionError(`questions[${String(index)}].id is required`, 'INVALID_ARGUMENTS')
    if (question === null) throw new QuestionError(`questions[${String(index)}].question is required`, 'INVALID_ARGUMENTS')
    const options = parseOptions(item['options'], index)
    const intent = parseIntent(item['intent'], index)
    const header = nonEmptyString(item['header'])
    const detail = typeof item['detail'] === 'string' && item['detail'].trim() !== '' ? item['detail'] : null
    const multiSelect = item['multi_select']
    if (multiSelect !== undefined && typeof multiSelect !== 'boolean') {
      throw new QuestionError(`questions[${String(index)}].multi_select must be a boolean`, 'INVALID_ARGUMENTS')
    }
    return {
      id,
      question,
      ...header === null ? {} : { header },
      ...detail === null ? {} : { detail },
      ...options === null ? {} : { options },
      ...multiSelect === undefined ? {} : { multiSelect },
      ...intent === null ? {} : { intent },
    } satisfies AskUserQuestionItem
  })
}

/** 执行一次 `ask_user_question`：规整 → 等待 → 结构化答案。 */
export async function executeAskUser(args: unknown, execution: AskUserExecution): Promise<AskUserToolResult> {
  try {
    const questions = parseAskUserArgs(args)
    const answer = await execution.service.ask({
      questions,
      ...execution.signal === undefined ? {} : { signal: execution.signal },
      ...execution.caller === undefined ? {} : { caller: execution.caller },
    })
    return {
      ok: true,
      value: answer,
      content: [{ type: 'text', text: renderAnswer(answer) }],
    }
  } catch (caught) {
    const code = isQuestionError(caught) ? caught.code : 'INVALID_ARGUMENTS'
    const message = caught instanceof Error ? caught.message : String(caught)
    // 宿主 provider 抛的 TypeError 不能伪装成 QuestionError：模型据此判断是「问错了」还是「环境坏了」。
    const name = caught instanceof Error ? caught.name : 'Error'
    return {
      ok: false,
      error: { name, code },
      content: [{ type: 'text', text: `Error: ${message}` }],
    }
  }
}

/**
 * 工具定义，形状与 Harness `defineTool` 对齐：`execute` 返回结构化值，
 * `render` 把它压成模型可见的紧凑 JSON。
 *
 * 宿主可直接把这份定义交给自己的 tools runtime（dsh-rea 的 `agentCtx.tools.register`）。
 */
export interface AskUserToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render(args: unknown, value: AskUserQuestionAnswer): Array<{ type: 'text'; text: string }>
  }
  execute(args: unknown, exec: { signal?: AbortSignal; caller?: { id: string } }): Promise<AskUserQuestionAnswer>
}

/** 构造工具定义（每个 agent 作用域一份，共享同一个 service）。 */
export function createAskUserTool(service: QuestionService): AskUserToolDefinition {
  return {
    name: ASK_USER_TOOL_NAME,
    description: ASK_USER_DESCRIPTION,
    parameters: ASK_USER_PARAMETERS as unknown as Record<string, unknown>,
    output: {
      schema: ASK_USER_OUTPUT_SCHEMA as unknown as Record<string, unknown>,
      render: (_args, value) => [{ type: 'text', text: renderAnswer(value) }],
    },
    async execute(args, exec) {
      const result = await executeAskUser(args, {
        service,
        ...exec.signal === undefined ? {} : { signal: exec.signal },
        ...exec.caller === undefined ? {} : { caller: exec.caller },
      })
      if (!result.ok) {
        const text = result.content[0]?.text ?? 'ask_user_question failed'
        throw new QuestionError(text.replace(/^Error: /, ''), result.error.code as QuestionErrorCode)
      }
      return result.value
    },
  }
}

/** 读一个非空字符串字段。 */
function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** 解析选项数组；缺省或空数组都视为「无选项」。 */
function parseOptions(value: unknown, index: number): AskUserQuestionOption[] | null {
  if (value === undefined) return null
  if (!Array.isArray(value)) {
    throw new QuestionError(`questions[${String(index)}].options must be an array`, 'INVALID_ARGUMENTS')
  }
  const options = value.map((entry, optionIndex) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new QuestionError(
        `questions[${String(index)}].options[${String(optionIndex)}] must be an object`, 'INVALID_ARGUMENTS')
    }
    const option = entry as Record<string, unknown>
    const label = nonEmptyString(option['label'])
    if (label === null) {
      throw new QuestionError(
        `questions[${String(index)}].options[${String(optionIndex)}].label is required`, 'INVALID_ARGUMENTS')
    }
    const description = nonEmptyString(option['description'])
    return { label, ...description === null ? {} : { description } } satisfies AskUserQuestionOption
  })
  return options.length === 0 ? null : options
}

/** 解析展示意图；未知 kind 直接拒绝，避免 UI 静默降级成普通列表。 */
function parseIntent(value: unknown, index: number): AskUserQuestionIntent | null {
  if (value === undefined) return null
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new QuestionError(`questions[${String(index)}].intent must be an object`, 'INVALID_ARGUMENTS')
  }
  const intent = value as Record<string, unknown>
  const kind = intent['kind']
  const approve = nonEmptyString(intent['approve'])
  if (kind !== 'plan-review') {
    throw new QuestionError(
      `questions[${String(index)}].intent.kind must be "plan-review"`, 'INVALID_ARGUMENTS')
  }
  if (approve === null) {
    throw new QuestionError(`questions[${String(index)}].intent.approve is required`, 'INVALID_ARGUMENTS')
  }
  return { kind, approve }
}
