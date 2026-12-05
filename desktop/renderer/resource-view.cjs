/**
 * 统一资源视图（resource view）：纯模型 + 一个最小 DOM 容器。
 *
 * 模型部分（state / openTab / closeTab / htmlFrameAttrs / escapeHtml）不碰
 * DOM，可直接在 node:test 里断言；`mountResourceView` 只在渲染进程被调用。
 * 安全边界：HTML 永远进 sandbox iframe，且永不加 allow-same-origin；图片只
 * 用主进程签发的受限 URL；未知类型走 binary-download，不在浏览器里硬解。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./fold-common.cjs'))
  else root.ResourceView = factory(root.FoldCommon)
})(globalThis, function (FoldCommon) {
  'use strict'

  /** Long files start folded so the panel stays scannable. */
  const FOLD_TEXT_THRESHOLD = 4_000

  function createState() {
    return { tabs: [], activeId: '', seq: 0 }
  }

  /** 同路径复用已有标签，只把它激活；否则追加一条。 */
  function openTab(state, input) {
    const existing = state.tabs.find(tab => tab.path === input.path)
    if (existing !== undefined) return { ...state, activeId: existing.tabId }
    const seq = state.seq + 1
    const tab = {
      tabId: `tab-${String(seq)}`,
      viewerId: String(input.viewerId ?? 'binary-download'),
      path: String(input.path ?? ''),
      line: input.line ?? null,
      lineEnd: input.lineEnd ?? null,
      state: 'active',
      largeFile: input.largeFile === true,
      why: String(input.why ?? '')
    }
    return { tabs: [...state.tabs, tab], activeId: tab.tabId, seq }
  }

  /** 关闭后 active 回退相邻下标；没有标签时 activeId 为空。 */
  function closeTab(state, tabId) {
    const index = state.tabs.findIndex(tab => tab.tabId === tabId)
    if (index < 0) return state
    const tabs = state.tabs.filter(tab => tab.tabId !== tabId)
    if (state.activeId !== tabId) return { ...state, tabs }
    const next = tabs[Math.min(index, tabs.length - 1)]
    return { ...state, tabs, activeId: next?.tabId ?? '' }
  }

  function activeTab(state) {
    return state.tabs.find(tab => tab.tabId === state.activeId) ?? null
  }

  /**
   * iframe 的 sandbox 属性：默认全关，只有用户手动允许才有 allow-scripts。
   * allow-same-origin 永远不出现——它与 allow-scripts 同给等于没有沙箱。
   */
  function htmlFrameAttrs(options) {
    const allowScripts = options !== null && typeof options === 'object' && options.allowScripts === true
    return { sandbox: allowScripts ? 'allow-scripts' : '', referrerpolicy: 'no-referrer', loading: 'lazy' }
  }

  function escapeHtml(text) {
    return String(text ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;')
  }

  /** 链接协议白名单：不认识的协议一律不放行。 */
  function safeUrl(value) {
    const url = String(value ?? '').trim()
    if (/^https?:\/\//iu.test(url) || /^mailto:/iu.test(url)) return url
    return ''
  }

  /** 只读挂载；返回 `{open, close, destroy}`，由 app.js 的入口调用。 */
  function mountResourceView(options) {
    const document_ = options.document
    const container = options.container
    const bridge = options.bridge
    let state = createState()

    function render() {
      const strip = container.querySelector('[data-role="tabs"]')
      const body = container.querySelector('[data-role="body"]')
      strip.replaceChildren()
      container.hidden = state.tabs.length === 0
      for (const tab of state.tabs) {
        const button = document_.createElement('button')
        button.type = 'button'
        button.className = 'resource-tab'
        button.dataset.tabId = tab.tabId
        button.setAttribute('aria-selected', String(tab.tabId === state.activeId))
        button.textContent = `${tab.path.split(/[\\/]/u).pop() ?? tab.path} · ${tab.viewerId}`
        button.addEventListener('click', () => { state = { ...state, activeId: tab.tabId }; render() })
        const close = document_.createElement('span')
        close.className = 'resource-tab-close'
        close.textContent = '×'
        close.addEventListener('click', event => {
          event.stopPropagation()
          state = closeTab(state, tab.tabId)
          render()
        })
        button.append(close)
        strip.append(button)
      }
      renderBody(body)
    }

    function renderBody(body) {
      const tab = activeTab(state)
      body.replaceChildren()
      if (tab === null) return
      if (tab.viewerId === 'image') {
        const image = document_.createElement('img')
        image.className = 'resource-image'
        image.alt = tab.path
        void bridge.mediaUrl(tab.path).then(result => {
          if (result?.ok === true) image.src = result.url
          else image.alt = result?.error?.message ?? '图片加载失败'
        })
        body.append(image)
        return
      }
      if (tab.viewerId === 'binary-download') {
        const card = document_.createElement('div')
        card.className = 'resource-binary'
        const label = document_.createElement('p')
        label.textContent = '该类型不在浏览器内解码，可下载或用默认应用打开。'
        const open = document_.createElement('button')
        open.type = 'button'
        open.className = 'secondary-btn'
        open.textContent = '用默认应用打开'
        open.addEventListener('click', () => { void bridge.openExternal(tab.path) })
        card.append(label, open)
        body.append(card)
        return
      }
      void bridge.read(tab.path).then(result => {
        if (result?.ok !== true) {
          const error = document_.createElement('p')
          error.className = 'muted danger'
          error.textContent = result?.error?.message ?? '读取失败'
          body.replaceChildren(error)
          return
        }
        if (result.binary === true) {
          const note = document_.createElement('p')
          note.className = 'muted'
          note.textContent = '二进制文件：不做文本预览。'
          body.replaceChildren(note)
          return
        }
        if (tab.viewerId === 'html') {
          const frame = document_.createElement('iframe')
          const attrs = htmlFrameAttrs({ allowScripts: false })
          frame.setAttribute('sandbox', attrs.sandbox)
          frame.setAttribute('referrerpolicy', attrs.referrerpolicy)
          frame.setAttribute('loading', attrs.loading)
          frame.className = 'resource-frame'
          frame.srcdoc = result.text
          body.append(frame)
          return
        }
        const pre = document_.createElement('pre')
        pre.className = 'resource-text'
        pre.textContent = result.text
        if (result.text.length > FOLD_TEXT_THRESHOLD && FoldCommon !== undefined) {
          const wrap = document_.createElement('div')
          wrap.className = 'resource-long'
          const head = document_.createElement('button')
          head.type = 'button'
          head.className = 'resource-long-head'
          head.textContent = `展开全文 · ${String(result.text.split('\n').length)} 行`
          wrap.append(head, pre)
          FoldCommon.bindFold({
            head,
            body: pre,
            open: false,
            onChange: open => { head.textContent = open ? '收起全文' : `展开全文 · ${String(result.text.split('\n').length)} 行` }
          })
          body.append(wrap)
          return
        }
        body.append(pre)
      })
    }

    return {
      open(input) {
        state = openTab(state, input)
        render()
      },
      close(tabId) {
        state = closeTab(state, tabId)
        render()
      },
      destroy() {
        state = createState()
        container.hidden = true
      },
      getState() {
        return state
      }
    }
  }

  return {
    createState,
    openTab,
    closeTab,
    activeTab,
    htmlFrameAttrs,
    escapeHtml,
    safeUrl,
    mountResourceView
  }
})
