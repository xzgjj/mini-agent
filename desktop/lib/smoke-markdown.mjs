/**
 * Markdown 冒烟探针（`DESKTOP_SMOKE_MARKDOWN=1`）：发一句会触发格式化回答的话，
 * 等定稿后把 DOM 结果记到 `document.body.dataset`，由壳层汇总进 probe。
 *
 * 只读 DOM，不改状态；代码卡复制走真实点击，验证高亮后的 `pre.textContent`
 * 也能原样落到系统剪贴板。
 */

const TURN_WAIT_MS = 5000
const SETTLE_MS = 300

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** 点一次代码卡的复制按钮，记录按钮反馈。 */
const CLICK_CODE_COPY = `(() => {
  const button = document.querySelector('.bubble.assistant .md-code .md-code-copy')
  button?.click()
})()`

export async function smokeMarkdown(win, { smokeValue, typePrompt }) {
  if (smokeValue('DESKTOP_SMOKE_MARKDOWN') !== '1' || win === null) return
  await typePrompt('给我一份带格式的回答')
  await delay(TURN_WAIT_MS)
  await win.webContents.executeJavaScript(`(() => {
    const bubble = document.querySelector('.bubble.assistant')
    const body = bubble?.querySelector('.bubble-text')
    const record = document.body.dataset
    record.smokeMdHeading = body?.querySelector('h2')?.textContent ?? ''
    record.smokeMdStrong = body?.querySelector('strong')?.textContent ?? ''
    record.smokeMdItems = String(body?.querySelectorAll('li').length ?? 0)
    record.smokeMdTableHeads = String(body?.querySelectorAll('table th').length ?? 0)
    record.smokeMdCell = body?.querySelector('table td')?.textContent ?? ''
    record.smokeMdLang = body?.querySelector('.md-code-lang')?.textContent ?? ''
    record.smokeMdTokens = String(body?.querySelectorAll('.md-code .t-kw, .md-code .t-str, .md-code .t-com').length ?? 0)
    record.smokeMdSource = typeof body?.mdSource === 'string' ? 'kept' : ''
    record.smokeMdRawStars = String(body?.textContent?.includes('**') ?? false)
  })()`)
  await win.webContents.executeJavaScript(CLICK_CODE_COPY)
  await delay(SETTLE_MS)
  await win.webContents.executeJavaScript(`(() => {
    const button = document.querySelector('.bubble.assistant .md-code .md-code-copy')
    document.body.dataset.smokeMdCopy = button?.textContent ?? ''
  })()`)
  await delay(900)
}

export async function probeMarkdown(win) {
  if (win === null) return {}
  return await win.webContents.executeJavaScript(`(() => ({
    heading: document.body.dataset.smokeMdHeading ?? '',
    strong: document.body.dataset.smokeMdStrong ?? '',
    items: document.body.dataset.smokeMdItems ?? '',
    heads: document.body.dataset.smokeMdTableHeads ?? '',
    cell: document.body.dataset.smokeMdCell ?? '',
    lang: document.body.dataset.smokeMdLang ?? '',
    tokens: document.body.dataset.smokeMdTokens ?? '',
    source: document.body.dataset.smokeMdSource ?? '',
    rawStars: document.body.dataset.smokeMdRawStars ?? '',
    copy: document.body.dataset.smokeMdCopy ?? ''
  }))()`)
}
