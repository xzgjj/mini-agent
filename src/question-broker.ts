/**
 * 问题中转（question broker）：把 `ask()` 变成一对可回放的帧。
 *
 * 一比一移植 `deepseek-harness/packages/host/apiproxy/src/api-proxy.ts` 的
 * `PendingQuestion` / `claimQuestion` / `respond` 三段：
 *
 * - `ask()` 生成稳定 `rpcId`，广播 `question/requested`，然后挂起等待；
 * - `respond(rpcId, ...)` 先查表，再校验答案批次，最后**先删表再结算**，
 *   因此「第一个认领者获胜」，迟到的回答得到 `not-pending` 而不是重复结算；
 * - 中止 / 关闭 / 释放都会广播 `question/resolved`，并让调用方收到
 *   `ASK_ABORTED` / `ASK_CANCELLED`。
 *
 * 帧类型沿用上游 wire 名称（`question/requested`、`question/resolved`），
 * 这样宿主前端可以直接照搬 Harness 的渲染逻辑。
 */

import { QuestionError, validateAnswerBatch } from './questions.ts'
import type {
  AskUserQuestionAnswer, AskUserQuestionItem, AskUserQuestionRequest, UserQuestionProvider,
} from './questions.ts'

/** 结算结果。 */
export type QuestionOutcome = 'answered' | 'cancelled'

/** 广播给宿主前端的帧。 */
export type QuestionFrame =
  | { type: 'question/requested'; sessionId: string; rpcId: string; questions: AskUserQuestionItem[] }
  | { type: 'question/resolved'; sessionId: string; rpcId: string; outcome: QuestionOutcome }

/** 宿主前端回传的回答；`ok:false` 只能是「用户关闭整组问题」。 */
export type QuestionResponse =
  | { ok: true; sessionId: string; answer: AskUserQuestionAnswer }
  | { ok: false; code: 'cancelled'; message?: string }

/** 回执：与上游 `{ accepted, reason }` 同形。 */
export interface QuestionReceipt {
  accepted: boolean
  /** `not-pending`（已结算/无此请求）或 `bad-response`（形状不符）。 */
  reason?: 'not-pending' | 'bad-response'
}

/** 一条挂起的问题请求。 */
interface PendingQuestion {
  rpcId: string
  sessionId: string
  questions: AskUserQuestionItem[]
  resolve(answer: AskUserQuestionAnswer): void
  reject(error: QuestionError): void
  signal?: AbortSignal
  onAbort?: () => void
}

/** 构造参数。 */
export interface QuestionBrokerOptions {
  /** 会话标识，随帧一起发出，回答必须带回同一个 id。 */
  sessionId: string
  /** 帧出口（SSE / 控制台 / 测试收集器）。 */
  emit(frame: QuestionFrame): void
  /** id 生成器；测试注入固定值。 */
  newId?: () => string
}

/**
 * 一个会话一份的中转器，实现 {@link UserQuestionProvider}。
 *
 * @example
 * const broker = new QuestionBroker({ sessionId: 'c1', emit: frame => sse.send(frame) })
 * service.registerProvider(broker)
 * const pending = service.ask({ questions })
 * broker.respond(rpcId, { ok: true, sessionId: 'c1', answer })
 */
export class QuestionBroker implements UserQuestionProvider {
  private readonly pending = new Map<string, PendingQuestion>()
  private readonly sessionId: string
  private readonly emit: (frame: QuestionFrame) => void
  private readonly newId: () => string

  constructor(options: QuestionBrokerOptions) {
    this.sessionId = options.sessionId
    this.emit = options.emit
    this.newId = options.newId ?? (() => `q-${Math.random().toString(36).slice(2, 10)}`)
  }

  /** 当前挂起的问题数。 */
  get pendingCount(): number {
    return this.pending.size
  }

  /**
   * 广播一个请求并等待回答。
   *
   * @param request - 问题批次与中止信号。
   * @returns 人的回答。
   * @throws QuestionError `ASK_ABORTED` 当信号在回答前触发。
   */
  ask(request: AskUserQuestionRequest): Promise<AskUserQuestionAnswer> {
    return new Promise<AskUserQuestionAnswer>((resolve, reject) => {
      // 已中止的信号不会再触发 `abort` 事件：必须在这里直接拒绝，否则永远挂起。
      if (request.signal?.aborted === true) {
        reject(new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
        return
      }
      const rpcId = this.claimId()
      const entry: PendingQuestion = {
        rpcId,
        sessionId: this.sessionId,
        questions: request.questions,
        resolve,
        reject,
        ...request.signal === undefined ? {} : { signal: request.signal },
      }
      const onAbort = (): void => {
        this.claim(entry, 'cancelled')
        reject(new QuestionError('ask_user_question was aborted before the user answered', 'ASK_ABORTED'))
      }
      entry.onAbort = onAbort
      this.pending.set(rpcId, entry)
      request.signal?.addEventListener('abort', onAbort, { once: true })
      this.safeEmit({ type: 'question/requested', sessionId: this.sessionId, rpcId, questions: request.questions })
    })
  }

  /**
   * 结算一条挂起请求。答案不合格时**不删表**（用户还可以重答）。
   *
   * @param rpcId - 请求 id。
   * @param response - 回答或关闭。
   * @returns 回执。
   */
  respond(rpcId: string, response: QuestionResponse): QuestionReceipt {
    const entry = this.pending.get(rpcId)
    if (entry === undefined) return { accepted: false, reason: 'not-pending' }

    if (!response.ok) {
      this.claim(entry, 'cancelled')
      entry.reject(new QuestionError('the user cancelled ask_user_question', 'ASK_CANCELLED'))
      return { accepted: true }
    }

    if (response.sessionId !== entry.sessionId) return { accepted: false, reason: 'bad-response' }
    if (!isAnswerShape(response.answer)) return { accepted: false, reason: 'bad-response' }
    if (!validateAnswerBatch(entry.questions, response.answer.answers)) {
      return { accepted: false, reason: 'bad-response' }
    }
    this.claim(entry, 'answered')
    entry.resolve(response.answer)
    return { accepted: true }
  }

  /** 宿主卸载：把所有挂起请求按「关闭」结算，避免 promise 悬挂。 */
  cancelAll(): void {
    for (const entry of [...this.pending.values()]) {
      this.claim(entry, 'cancelled')
      entry.reject(new QuestionError('web user-questions provider was disposed', 'ASK_ABORTED'))
    }
  }

  /** 先删表再结算：同步删除让第一个认领者获胜，且只会结算一次。 */
  private claim(entry: PendingQuestion, outcome: QuestionOutcome): void {
    this.pending.delete(entry.rpcId)
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort)
    }
    this.safeEmit({ type: 'question/resolved', sessionId: entry.sessionId, rpcId: entry.rpcId, outcome })
  }

  /** 取一个未被占用的 id；注入的生成器可能撞号，撞了就追加后缀，绝不覆盖已有挂起项。 */
  private claimId(): string {
    const base = this.newId()
    if (!this.pending.has(base)) return base
    let suffix = 2
    while (this.pending.has(`${base}-${String(suffix)}`)) suffix += 1
    return `${base}-${String(suffix)}`
  }

  /** 宿主回调（SSE/终端）出错不能反过来打断中转：一帧发不出去不等于提问失败。 */
  private safeEmit(frame: QuestionFrame): void {
    try {
      this.emit(frame)
    } catch {
      // 传输层故障由宿主自行上报；这里只保证挂起表与 Promise 仍然自洽。
    }
  }
}

/** 校验回答信封的最外层形状（等价于上游 zod parse 的作用）。 */
function isAnswerShape(value: unknown): value is AskUserQuestionAnswer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const answers = (value as Record<string, unknown>)['answers']
  if (!Array.isArray(answers)) return false
  return answers.every(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return false
    const record = item as Record<string, unknown>
    if (typeof record['id'] !== 'string') return false
    const selected = record['selected']
    if (!Array.isArray(selected) || !selected.every(label => typeof label === 'string')) return false
    const custom = record['custom']
    return custom === undefined || typeof custom === 'string'
  })
}
