/**
 * 用户提问能力（user-questions capability seam）。
 *
 * 一比一移植 `deepseek-harness/packages/interaction/user-questions`：
 * 同一个闭集合错误码、同一套校验顺序（aborted → 空批次 → intent → provider）、
 * 同一个答案形状 `{ answers: [{ id, selected, custom? }] }`。
 *
 * 与上游的唯一差异：本桥没有 `AgentRegistry`，所以 `CALLER_NOT_LIVE` /
 * `DELEGATED_CALLER` 两级判定改为可注入的 `assertCaller` 回调；不注入时不做
 * 调用方鉴权（等价于上游的「无 agent 的程序化请求」路径）。
 */

/** 模型可选的回答项。 */
export interface AskUserQuestionOption {
  /** 对用户展示的标签；也是回填答案里 `selected` 的取值。 */
  label: string
  /** 一句话说明代价 / 影响。 */
  description?: string
}

/**
 * 调用方声明的展示意图。`plan-review` 表示 `detail` 是一份待审计划，
 * 决策只有批准 / 拒绝两种；只影响呈现，不改变答案协议。
 */
export interface AskUserQuestionIntent {
  kind: 'plan-review'
  /** 表示「批准」的那个选项标签；必须出现在本问题的选项里。 */
  approve: string
}

/** 一条待回答的问题。 */
export interface AskUserQuestionItem {
  /** 调用方给的稳定 id，答案里原样回显。 */
  id: string
  /** 展示给用户的问题文本。 */
  question: string
  /** 支持性细节（如待审计划），不进选项标签。 */
  detail?: string
  /** 可选短标题，如「确认」「选择模式」。 */
  header?: string
  /** 可选项；不推荐任何一项时按普通列表渲染。 */
  options?: AskUserQuestionOption[]
  /** 是否允许多选；缺省单选。 */
  multiSelect?: boolean
  /** 可选展示意图。 */
  intent?: AskUserQuestionIntent
}

/** 单条答案。 */
export interface AskUserQuestionAnswerItem {
  /** 回答的问题 id。 */
  id: string
  /** 被选中的选项标签；跳过时为空数组。 */
  selected: string[]
  /** 自由填写的内容；单选时覆盖 selected，多选时补充 selected。 */
  custom?: string
}

/** 整批答案。 */
export interface AskUserQuestionAnswer {
  answers: AskUserQuestionAnswerItem[]
}

/** 一次提问请求。 */
export interface AskUserQuestionRequest {
  /** 非空问题批次。 */
  questions: AskUserQuestionItem[]
  /** 调用方的中止信号；中止即 `ASK_ABORTED`。 */
  signal?: AbortSignal
  /** 发起提问的 agent（用于可选的调用方鉴权）。 */
  caller?: { id: string }
}

/** UI 侧提供者：把问题变成人的回答。 */
export interface UserQuestionProvider {
  ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer>
}

/** 闭集合错误码，与上游 `UserQuestionError` 一一对应（另加两个本桥需要的入参码）。 */
export type QuestionErrorCode =
  /** 问题批次为空。 */
  | 'EMPTY_QUESTIONS'
  /** intent 声明的 approve 不在选项里，或缺 detail。 */
  | 'BAD_INTENT'
  /** 没有注册 UI 提供者。 */
  | 'NO_PROVIDER'
  /** 同一上下文重复注册提供者。 */
  | 'DUPLICATE_PROVIDER'
  /** 用户在回答前中止（回合取消）。 */
  | 'ASK_ABORTED'
  /** 用户关闭了整组问题（UI 发 cancel）。 */
  | 'ASK_CANCELLED'
  /** 回答批次与本问题不匹配（id / 数量 / 标签 / 单选规则）。 */
  | 'INVALID_ANSWER'
  /** 模型给的参数形状不合法（schema 校验本应由 tools runtime 完成）。 */
  | 'INVALID_ARGUMENTS'
  /** 调用方不是当前存活 agent，或该 agent 归属于别的 agent。 */
  | 'CALLER_NOT_LIVE'

/** 全部问题错误码。 */
export const QUESTION_ERROR_CODES: readonly QuestionErrorCode[] = Object.freeze([
  'EMPTY_QUESTIONS',
  'BAD_INTENT',
  'NO_PROVIDER',
  'DUPLICATE_PROVIDER',
  'ASK_ABORTED',
  'ASK_CANCELLED',
  'INVALID_ANSWER',
  'INVALID_ARGUMENTS',
  'CALLER_NOT_LIVE',
])

/** 问题能力的类型化失败；`code` 是闭集合。 */
export class QuestionError extends Error {
  readonly code: QuestionErrorCode

  /**
   * @param message - 可直接进工具结果的说明（与上游文案一致）。
   * @param code - 闭集合错误码。
   * @param cause - 原始异常。
   */
  constructor(message: string, code: QuestionErrorCode, cause?: unknown) {
    super(message)
    this.name = 'QuestionError'
    this.code = code
    if (cause !== undefined) this.cause = cause
  }
}

/** 结构判定：跨序列化边界也成立。 */
export function isQuestionError(value: unknown): value is QuestionError {
  return value instanceof QuestionError
}

/** 服务构造参数。 */
interface QuestionServiceOptions {
  /** 调用方鉴权；不注入即不做 agent 级校验（上游的 agentless 路径）。 */
  assertCaller?: (caller: { id: string }) => void
}

/**
 * `ctx.userQuestions` 的最小同构：一个活动 UI 提供者 + `ask()`。
 *
 * @example
 * const service = new QuestionService()
 * const dispose = service.registerProvider({ ask: async () => ({ answers: [] }) })
 * const answer = await service.ask({ questions: [{ id: 'q', question: '继续吗？' }] })
 * dispose()
 */
export class QuestionService {
  private provider: UserQuestionProvider | undefined
  private readonly options: QuestionServiceOptions

  constructor(options: QuestionServiceOptions = {}) {
    this.options = options
  }

  /**
   * 注册 UI 提供者；同一上下文只允许一个。
   *
   * @param provider - 收集回答的实现。
   * @returns 注销函数。
   * @throws QuestionError `DUPLICATE_PROVIDER` 当已有提供者。
   */
  registerProvider(provider: UserQuestionProvider): () => void {
    if (this.provider !== undefined) {
      throw new QuestionError('a user-questions provider is already registered', 'DUPLICATE_PROVIDER')
    }
    this.provider = provider
    return () => {
      if (this.provider === provider) this.provider = undefined
    }
  }

  /** 当前是否有提供者。 */
  get hasProvider(): boolean {
    return this.provider !== undefined
  }

  /**
   * 等待人的回答。
   *
   * 校验顺序与上游一致：先看信号，再看空批次，再校验 intent，最后才要求
   * 提供者存在——因此「没装 UI」不会掩盖「问题本身写错了」。
   *
   * @param request - 问题批次、可选调用方与中止信号。
   * @returns 人的回答。
   * @throws QuestionError 见 {@link QuestionErrorCode}。
   */
  async ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    if (request.signal?.aborted === true) {
      throw new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
    }
    if (request.questions.length === 0) {
      throw new QuestionError('ask_user_question requires at least one question', 'EMPTY_QUESTIONS')
    }
    if (request.caller !== undefined && this.options.assertCaller !== undefined) {
      this.options.assertCaller(request.caller)
    }
    for (const item of request.questions) {
      const intent = item.intent
      if (intent === undefined) continue
      const approved = (item.options ?? []).some(option => option.label === intent.approve)
      if (!approved) {
        throw new QuestionError(
          `question ${item.id} declares intent ${intent.kind} whose approve label `
          + `${JSON.stringify(intent.approve)} names none of its options`,
          'BAD_INTENT')
      }
      if (item.detail === undefined) {
        throw new QuestionError(
          `question ${item.id} declares intent ${intent.kind} without the detail it reviews`,
          'BAD_INTENT')
      }
    }
    if (this.provider === undefined) {
      throw new QuestionError('no user-questions provider is registered', 'NO_PROVIDER')
    }
    return this.provider.ask(request)
  }
}

/**
 * 校验一批答案是否正好回答了这批问题（逐一移植自 apiproxy 的 `matchesQuestions`）。
 *
 * 规则：答案数量与问题数量一致、id 顺序与取值一致、同一题内标签不重复、
 * 单选不得同时给 selected 与 custom、单选最多一个标签、标签必须在选项里。
 *
 * @param questions - 原问题批次。
 * @param answers - 待校验答案。
 * @returns 是否可被接受。
 */
export function validateAnswerBatch(
  questions: readonly AskUserQuestionItem[],
  answers: readonly AskUserQuestionAnswerItem[],
): boolean {
  if (answers.length !== questions.length) return false
  return answers.every((answer, index) => {
    const question = questions[index]
    if (question === undefined) return false
    if (answer.id !== question.id) return false
    const selected = answer.selected
    if (new Set(selected).size !== selected.length) return false
    const custom = answer.custom?.trim()
    if (custom !== undefined && custom === '') return false
    if (question.multiSelect !== true) {
      if (custom !== undefined && selected.length > 0) return false
      if (selected.length > 1) return false
    }
    const labels = new Set((question.options ?? []).map(option => option.label))
    return selected.every(label => labels.has(label))
  })
}

/**
 * 拆分「(Recommended) / （推荐）」后缀，但返回的 `label` 仍是原文（回填值不变）。
 *
 * UI 用它决定是否显示「推荐」徽标；协议里没有 `recommended` 字段，
 * 约定是「放第一位 + 标签带后缀」。
 *
 * @param label - 选项原始标签。
 * @returns 展示用标签 + 是否推荐。
 */
export function parseRecommendedLabel(label: string): { label: string; recommended: boolean } {
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
  if (!suffix.test(label)) return { label, recommended: false }
  const stripped = label.replace(suffix, '')
  // 只有后缀、没有正文时宁可保留原文，也不要渲染出一个空标签。
  return { label: stripped === '' ? label : stripped, recommended: true }
}

/**
 * 把答案压成模型看到的紧凑 JSON（与上游 `render` 一致）。
 *
 * @param answer - 结构化答案。
 * @returns 单行 JSON。
 */
export function renderAnswer(answer: AskUserQuestionAnswer): string {
  return JSON.stringify({
    answers: answer.answers.map(item => ({
      id: item.id,
      selected: [...item.selected],
      ...item.custom === undefined ? {} : { custom: item.custom },
    })),
  })
}
