/**
 * Copy smoke probes: `DESKTOP_SMOKE_COPY=1` exercises the answer button,
 * `DESKTOP_SMOKE_SELECT=1` the selection capsule.
 *
 * Each probe drives the real DOM (hover, click, real selection, real Escape) and
 * records what it saw on `document.body.dataset`, because the 1s feedback is gone
 * by the time the run finishes. The shell reads both the DOM state and the system
 * clipboard back, so the smoke proves the whole `desktop:clipboard:write` round
 * trip rather than a painted label.
 */

import { clipboard } from 'electron'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const TURN_WAIT_MS = 5000
const SETTLE_MS = 300

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Mid-step screenshot: the capsule is gone a second later, so the run's end is too late. */
async function captureShot(win, target) {
  if (target === null) return
  await delay(SETTLE_MS)
  const image = await win.webContents.capturePage()
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, image.toPNG())
}

/** The copy row of the last answer, or null while the answer is still streaming. */
const ROW_POINT = `(() => {
  const row = document.querySelector('.bubble.assistant .bubble-actions')
  if (row === null) return null
  const box = row.getBoundingClientRect()
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }
})()`

/** Hover the answer's copy row, click it, and record opacity/state/aria at once. */
export async function smokeAnswerCopy(win, { smokeValue, typePrompt }) {
  if (smokeValue('DESKTOP_SMOKE_COPY') !== '1' || win === null) return
  await typePrompt('复制我')
  await delay(TURN_WAIT_MS)
  // A hidden window never paints hover, so the row would stay at opacity 0.
  win.showInactive()
  await delay(SETTLE_MS)
  const point = await win.webContents.executeJavaScript(ROW_POINT)
  if (point === null) return
  win.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y })
  await delay(SETTLE_MS)
  await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelector('.bubble.assistant .bubble-actions')
    document.body.dataset.smokeCopyRow = String(row !== null)
    document.body.dataset.smokeCopyOpacity = row === null ? '' : getComputedStyle(row).opacity
    row?.querySelector('.bubble-action')?.click()
  })()`)
  await delay(SETTLE_MS)
  await win.webContents.executeJavaScript(`(() => {
    const row = document.querySelector('.bubble.assistant .bubble-actions')
    document.body.dataset.smokeCopyState = row?.dataset.state ?? ''
    document.body.dataset.smokeCopyLabel = row?.querySelector('.bubble-action')?.getAttribute('aria-label') ?? ''
  })()`)
  await delay(900)
}

/** Select the first answer, as a mouse drag would, and let the pointer release. */
async function selectAnswer(win) {
  await win.webContents.executeJavaScript(`(() => {
    const range = document.createRange()
    range.selectNodeContents(document.querySelector('.bubble.assistant .bubble-text'))
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    document.getElementById('chat-log').dispatchEvent(new PointerEvent('pointerup', { bubbles: true }))
  })()`)
  await delay(400)
}

/**
 * Show the capsule on a selection, prove Escape only dismisses it, then copy.
 */
export async function smokeSelectionCopy(win, { smokeValue, typePrompt }) {
  if (smokeValue('DESKTOP_SMOKE_SELECT') !== '1' || win === null) return
  await typePrompt('选中我')
  await delay(TURN_WAIT_MS)
  // 胶囊靠 requestAnimationFrame 显示；窗口被遮挡时 rAF 会被降频，探针必须先把窗口亮出来。
  win.showInactive()
  await delay(SETTLE_MS)
  await selectAnswer(win)
  await win.webContents.executeJavaScript(`(() => {
    const capsule = document.querySelector('.selection-copy')
    const box = capsule?.getBoundingClientRect()
    document.body.dataset.smokeSelectShown = String(capsule !== null && capsule.hidden === false)
    document.body.dataset.smokeSelectTop = String(Math.round(box?.top ?? 0))
    document.body.dataset.smokeSelectSize = String(Math.round(box?.height ?? 0))
  })()`)
  // Screenshot before Escape: the capsule disappears on the very next step.
  await captureShot(win, smokeValue('DESKTOP_SMOKE_SHOT_SELECT'))
  await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  await delay(200)
  await win.webContents.executeJavaScript(
    `document.body.dataset.smokeSelectEsc = String(document.querySelector('.selection-copy')?.hidden === true)`
  )
  await selectAnswer(win)
  await win.webContents.executeJavaScript(`document.querySelector('.selection-copy .selection-copy-btn')?.click()`)
  await delay(SETTLE_MS)
  await win.webContents.executeJavaScript(`(() => {
    const capsule = document.querySelector('.selection-copy')
    document.body.dataset.smokeSelectState = capsule?.dataset.state ?? ''
    document.body.dataset.smokeSelectLabel = capsule?.querySelector('.selection-copy-btn')?.textContent ?? ''
  })()`)
  await delay(900)
}

/** Copy state the probes recorded, surfaced through `probeUi()` as `ui.copy`. */
export async function probeCopy(win) {
  if (win === null) return {}
  return await win.webContents.executeJavaScript(`(() => ({
    row: document.body.dataset.smokeCopyRow ?? '',
    opacity: document.body.dataset.smokeCopyOpacity ?? '',
    state: document.body.dataset.smokeCopyState ?? '',
    label: document.body.dataset.smokeCopyLabel ?? '',
    shown: document.body.dataset.smokeSelectShown ?? '',
    esc: document.body.dataset.smokeSelectEsc ?? '',
    top: document.body.dataset.smokeSelectTop ?? '',
    height: document.body.dataset.smokeSelectSize ?? '',
    selectState: document.body.dataset.smokeSelectState ?? '',
    selectLabel: document.body.dataset.smokeSelectLabel ?? ''
  }))()`)
}

/**
 * System clipboard text after a copy probe. Read only when a copy probe ran, so a
 * plain smoke never logs the user's clipboard.
 */
export async function readClipboard(win, smokeValue) {
  if (win === null) return ''
  const ran = smokeValue('DESKTOP_SMOKE_COPY') === '1' || smokeValue('DESKTOP_SMOKE_SELECT') === '1' ||
    smokeValue('DESKTOP_SMOKE_MARKDOWN') === '1'
  if (!ran) return ''
  return await clipboard.readText()
}
