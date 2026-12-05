/**
 * 附件 DOM：拖放遮罩 + 输入框上方的附件条。
 *
 * 只管「拖进来给谁」和「画成什么样」；准入判断在 attachment-model.cjs，
 * 文件落到哪里由主进程决定，所以这里没有任何 fs / 路径拼装。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.AttachmentUI = factory()
})(globalThis, function () {
  'use strict'

  const FORMAT = text => String(text)

  /**
   * 绑定拖放与附件条。
   * @param options.surface - 拖放热区（对话区）。
   * @param options.overlay - 拖放遮罩元素。
   * @param options.strip - 附件条容器（`ul`）。
   * @param options.onDrop - `(files: File[]) => void`，由调用方解析成路径。
   * @param options.onRemove - `(index: number) => void`。
   * @param options.formatBytes - `(size: number) => string`。
   * @returns `{ render(items) }`
   */
  function bind(options) {
    const { surface, overlay, strip, onDrop, onRemove, formatBytes } = options
    let depth = 0

    const show = () => {
      if (overlay !== null) overlay.hidden = false
    }
    const hide = () => {
      depth = 0
      if (overlay !== null) overlay.hidden = true
    }
    const hasFiles = event => {
      const types = event.dataTransfer?.types
      return types !== undefined && [...types].includes('Files')
    }

    if (surface !== null) {
      surface.addEventListener('dragenter', event => {
        if (!hasFiles(event)) return
        event.preventDefault()
        depth += 1
        show()
      })
      surface.addEventListener('dragover', event => {
        if (!hasFiles(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      })
      surface.addEventListener('dragleave', event => {
        if (!hasFiles(event)) return
        depth -= 1
        if (depth <= 0) hide()
      })
      surface.addEventListener('drop', event => {
        if (!hasFiles(event)) return
        event.preventDefault()
        hide()
        const files = [...(event.dataTransfer?.files ?? [])]
        if (files.length > 0) onDrop(files)
      })
    }

    // 拖到对话区外面、或者拖出窗口：遮罩要收回，否则窗口里会粘一块灰。
    // 同时挡掉默认行为，免得 Electron 直接把文件当页面打开。
    window.addEventListener('dragover', event => {
      if (hasFiles(event)) event.preventDefault()
    })
    window.addEventListener('drop', event => {
      if (!hasFiles(event)) return
      event.preventDefault()
      hide()
    })
    window.addEventListener('dragend', () => hide())

    const chip = (item, index) => {
      const li = document.createElement('li')
      li.className = 'attachment-chip'
      const kind = document.createElement('span')
      kind.className = `attachment-kind attachment-kind-${item.kind}`
      kind.textContent = item.kind === 'image' ? '图' : '文'
      const name = document.createElement('span')
      name.className = 'attachment-name'
      name.textContent = item.name
      name.title = item.path
      const size = document.createElement('span')
      size.className = 'attachment-size'
      size.textContent = typeof formatBytes === 'function' ? FORMAT(formatBytes(item.size)) : `${String(item.size)} B`
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'attachment-remove'
      remove.setAttribute('aria-label', `移除 ${item.name}`)
      remove.textContent = '×'
      remove.addEventListener('click', () => onRemove(index))
      li.append(kind, name, size, remove)
      return li
    }

    /** 附件列表变化时整条重画；空列表时整条隐藏。 */
    function render(items) {
      const list = Array.isArray(items) ? items : []
      if (strip === null) return
      strip.hidden = list.length === 0
      strip.replaceChildren(...list.map(chip))
    }

    return { render }
  }

  return { bind }
})
