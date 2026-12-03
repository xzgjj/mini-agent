/**
 * 提问卡片的回归测试：用最小 DOM 桩把 HTML 里的真实脚本跑起来。
 *
 * 背景：卡片最初把「跳过」只写成清空草稿，提交校验把跳过的题当成未作答，
 * 于是末题跳过会被退回原题并报「请先完成这道问题」——看起来像按钮没反应。
 * 这里直接驱动真实脚本，钉住「跳过是终态」和「未作答不许前进」。
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { it } from 'node:test'
import { createContext, runInContext } from 'node:vm'

/** 极简元素：只实现卡片用到的属性与查询。 */
interface StubNode {
  tag: string
  children: StubNode[]
  className: string
  id: string
  textContent: string
  value: string
  type: string
  disabled: boolean
  placeholder: string
  rows: number
  style: Record<string, string>
  dataset: Record<string, string>
  attrs: Record<string, string>
  onclick: (() => void) | null
  innerHTML: string
  setAttribute(key: string, value: string): void
  append(...nodes: StubNode[]): void
  appendChild(node: StubNode): void
  querySelector(selector: string): StubNode | null
  querySelectorAll(selector: string): StubNode[]
  focus(): void
}

/** 造一个元素；`innerHTML = ''` 用于清空子节点。 */
function node(tag: string): StubNode {
  const element: StubNode = {
    tag,
    children: [],
    className: '',
    id: '',
    textContent: '',
    value: '',
    type: '',
    disabled: false,
    placeholder: '',
    rows: 0,
    style: {},
    dataset: {},
    attrs: {},
    onclick: null,
    _html: '',
    set innerHTML(value: string) {
      this._html = value
      if (value === '') this.children = []
    },
    get innerHTML(): string {
      return this._html
    },
    setAttribute(key, value) {
      this.attrs[key] = value
      if (key === 'id') this.id = value
    },
    append(...nodes) {
      for (const child of nodes) this.appendChild(child)
    },
    appendChild(child) {
      this.children.push(child)
    },
    querySelector(selector) {
      return walk(this, selector, true)[0] ?? null
    },
    querySelectorAll(selector) {
      return walk(this, selector, false)
    },
    focus() {
      /* 记录焦点不属于被测行为 */
    },
  } as StubNode & { _html: string }
  return element
}

/** 深度优先找匹配元素；`id`/`.class` 两种选择器就够用。 */
function walk(root: StubNode, selector: string, first: boolean): StubNode[] {
  const matches: StubNode[] = []
  const visit = (element: StubNode): void => {
    const hit = selector.startsWith('#')
      ? element.id === selector.slice(1)
      : selector.startsWith('.')
        ? element.className.split(/\s+/).includes(selector.slice(1))
        : false
    if (hit) matches.push(element)
    for (const child of element.children) visit(child)
  }
  for (const child of root.children) {
    visit(child)
    if (first && matches.length > 0) break
  }
  return matches
}

/** 深度优先收集子树里的所有元素。 */
function all(root: StubNode): StubNode[] {
  const nodes: StubNode[] = []
  const visit = (element: StubNode): void => {
    nodes.push(element)
    for (const child of element.children) visit(child)
  }
  for (const child of root.children) visit(child)
  return nodes
}

/** 按可见文案找按钮（卡片重绘后需要重新找）。 */
function button(card: StubNode, label: string): StubNode {
  const hit = all(card).find(element => element.tag === 'button' && element.textContent.trim() === label)
  assert.ok(hit !== undefined, `button "${label}" not found`)
  return hit
}

/** 找当前题的标题文案。 */
function title(card: StubNode): string {
  return card.querySelector('.title')?.textContent ?? ''
}

/** 加载卡片脚本：真实的 HTML、真实的入口、桩化的 DOM。 */
function loadCard(): { ask: (questions: unknown[]) => Promise<unknown>; card: StubNode } {
  const html = readFileSync(resolve(import.meta.dirname, '..', '..', 'ui', 'ask-question-card.html'), 'utf8')
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1]
  assert.ok(script !== undefined, 'card must inline one script')
  const card = node('div')
  card.id = 'card'
  const trace = node('div')
  trace.id = 'trace'
  const window: Record<string, unknown> = {}
  const document = {
    getElementById: (id: string) => (id === 'card' ? card : trace),
    createElement: (tag: string) => node(tag),
  }
  const context = createContext({ window, document, setTimeout, console })
  runInContext(script, context)
  return { ask: window['askUserQuestions'] as (questions: unknown[]) => Promise<unknown>, card }
}

const QUESTION_ONE = '第一题：选个场景'
const QUESTION_TWO = '第二题：还有补充吗'

const QUESTIONS = [
  {
    id: 'scene',
    header: '选择演示场景',
    question: QUESTION_ONE,
    options: [{ label: '当前对话本身 (Recommended)', description: '零浪费' }, { label: '交付物规格不清' }],
  },
  { id: 'note', header: '补充', question: QUESTION_TWO, options: [] },
]

/** 卡片脚本跑在独立 vm realm 里，返回的数组原型不同，先落成纯 JSON 再断言。 */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value))
}

it('skip advances to the next question', async () => {
  const { ask, card } = loadCard()
  const pending = ask(QUESTIONS)
  assert.equal(title(card), QUESTION_ONE)
  button(card, '跳过').onclick?.()
  assert.equal(title(card), QUESTION_TWO)
  assert.equal(card.querySelector('#ask-error')?.textContent ?? '', '')
  button(card, '跳过').onclick?.()

  const result = (await pending) as { answers: Array<{ id: string; selected: string[] }> }
  assert.deepEqual(plain(result.answers), [{ id: 'scene', selected: [] }, { id: 'note', selected: [] }])
})

it('skipping the last question submits instead of bouncing back with an error', async () => {
  const { ask, card } = loadCard()
  const pending = ask([QUESTIONS[1]!])
  button(card, '跳过').onclick?.()
  const result = (await pending) as { answers: Array<{ id: string }> }
  assert.deepEqual(plain(result.answers), [{ id: 'note', selected: [] }])
})

it('next on an unanswered question keeps the page and shows the unanswered hint', async () => {
  const { ask, card } = loadCard()
  ask(QUESTIONS)
  button(card, '下一题').onclick?.()
  assert.equal(title(card), QUESTION_ONE)
  assert.equal(card.querySelector('#ask-error')?.textContent, '请选择一个选项或填写自定义答案。')
})

it('answering cancels the skipped mark, and a later skip still submits', async () => {
  const { ask, card } = loadCard()
  const pending = ask(QUESTIONS)
  const firstOption = card.querySelector('.option')
  assert.ok(firstOption !== null)
  firstOption.onclick?.()
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(title(card), QUESTION_TWO)
  button(card, '跳过').onclick?.()

  const result = (await pending) as { answers: Array<{ id: string; selected: string[] }> }
  assert.deepEqual(plain(result.answers), [
    { id: 'scene', selected: ['当前对话本身 (Recommended)'] },
    { id: 'note', selected: [] },
  ])
})
