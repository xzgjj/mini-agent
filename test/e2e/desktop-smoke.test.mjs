import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DESKTOP = resolve(ROOT, 'desktop')
const ELECTRON = resolve(DESKTOP, 'node_modules', 'electron', 'dist', 'electron.exe')

function smoke(extra = {}) {
  return new Promise((resolvePromise, reject) => {
    execFile(ELECTRON, ['.', '--smoke'], {
      cwd: DESKTOP,
      timeout: 45_000,
      windowsHide: true,
      env: { ...process.env, DSH_MIN_CWD: ROOT, DSH_MIN_API_KEY: 'smoke-key', ...extra }
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`))
      else resolvePromise(stdout)
    })
  })
}

function parse(output) {
  const line = output.split(/\r?\n/).find(item => item.startsWith('{"ok"'))
  assert.ok(line, `没有冒烟输出: ${output}`)
  return JSON.parse(line)
}

async function providerServer(slowFirst = false) {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const slow = slowFirst && (body.includes('慢问') || body.includes('\\u6162\\u95ee') || body.includes('慢'))
      // 慢轮要压住「切回时仍在生成」（≈6s）又要在最终快照（≈10s）前答完，8s 两头都留余量。
      const timer = setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '收到' } }] })}\n\n`)
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\n`)
        response.end('data: [DONE]\n\n')
      }, slow ? 8000 : 0)
      timer.unref()
    })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}` }
}

/** First request thinks and asks for `read`, second writes the answer. */
async function cardServer() {
  let requests = 0
  const send = (response, chunk) => {
    response.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  const server = createServer((request, response) => {
    request.on('data', () => {})
    request.on('end', () => {
      requests += 1
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      if (requests === 1) {
        send(response, { choices: [{ delta: { reasoning_content: '先看包描述\n再读 package.json 确认入口' } }] })
        send(response, {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_read',
                type: 'function',
                function: { name: 'read', arguments: JSON.stringify({ path: 'package.json' }) }
              }]
            },
            finish_reason: 'tool_calls'
          }]
        })
      } else {
        send(response, { choices: [{ delta: { content: '读完了' } }] })
        send(response, { choices: [{ delta: {}, finish_reason: 'stop' }] })
      }
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}` }
}

/** 用系统 TTS 生成 16k 单声道 WAV，喂给 Chromium 假麦克风。 */
function makeVoiceWav() {
  const file = join(tmpdir(), `mini-agent-voice-${String(process.pid)}.wav`)
  const script = [
    "Add-Type -AssemblyName System.Speech",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)",
    `$s.SetOutputToWaveFile('${file.replace(/'/g, "''")}', $fmt)`,
    "$s.Speak('请帮我检查今天的日程安排')",
    "$s.Dispose()"
  ].join('; ')
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true })
  return file
}

describe('Electron 壳冒烟', { skip: process.env.DESKTOP_E2E !== '1' && '设置 DESKTOP_E2E=1 才启动 GUI' }, () => {
  it('窗口可启动、原生对话骨架就绪、能退出', async () => {
    if (!existsSync(ELECTRON)) return
    const result = parse(await smoke())
    assert.equal(result.window, true)
    assert.equal(result.size[0], 1280)
    assert.ok(result.size[1] >= 820 && result.size[1] <= 822, `内容区高度 ${String(result.size[1])}`)
    assert.equal(result.workspace, ROOT)
    assert.equal(result.ui.empty, true)
    assert.equal(result.ui.live, 'live')
    assert.equal(result.ui.trace, false)
    assert.equal(result.ui.rail.hidden, true)
  })

  it('输入 @ 会打开工作区文件补全面板', async () => {
    if (!existsSync(ELECTRON)) return
    const result = parse(await smoke({ DESKTOP_SMOKE_COMPLETION: '@src' }))
    assert.equal(result.ui.completion.visible, true)
    assert.match(result.ui.completion.title, /@ 文件/u)
    assert.ok(result.ui.completion.items.some(item => item.includes('src/')), `补全项：${result.ui.completion.items.join(',')}`)
  })

  it('消息经 UI 发送后流式落成气泡并建立会话', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-home-'))
    const { server, baseUrl } = await providerServer()
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_PROMPT: '在吗',
        DESKTOP_SMOKE_SHOT: join(home, 'chat.png'),
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_BASE_URL: baseUrl,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_PERMISSION: 'ask'
      }))
      assert.equal(result.ui.users, 1)
      assert.equal(result.ui.assistants, 1)
      assert.equal(result.ui.empty, false)
      assert.equal(result.ui.live, 'live')
      assert.notEqual(result.ui.session, '新对话')
      assert.match(result.ui.session, /在吗|对话 /)
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('一轮过程卡：思考与工具收进同一张卡，结束即收起', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-card-'))
    const { server, baseUrl } = await cardServer()
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_PROMPT: '读一下包描述',
        DESKTOP_SMOKE_CARD: '1',
        DESKTOP_SMOKE_SHOT: join(home, 'card.png'),
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_BASE_URL: baseUrl,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_PERMISSION: 'allow'
      }))
      assert.equal(result.ui.users, 1)
      assert.equal(result.ui.assistants, 1)
      assert.equal(result.ui.process.cards, 1)
      assert.deepEqual(result.ui.process.statuses, ['done'])
      assert.equal(result.ui.cardCollapsed, '1')
      assert.equal(result.ui.process.expanded, 'true')
      assert.equal(result.ui.tools, 1)
      assert.deepEqual(result.ui.process.kinds, ['reasoning', 'tool'])
      assert.match(result.ui.process.summary, /读取/u)
      assert.ok(result.ui.process.labels.includes('思考'), result.ui.process.labels.join(','))
      assert.ok(result.ui.process.height > 0, JSON.stringify(result.ui.process))
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('两个回合后出现轮次导航，点击首轮刻度跳回并高亮', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-rail-'))
    const { server, baseUrl } = await providerServer()
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_PROMPT: '第一问',
        DESKTOP_SMOKE_PROMPT2: '第二问',
        DESKTOP_SMOKE_RAIL_PREVIEW: '1',
        DESKTOP_SMOKE_RAIL_CLICK: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_BASE_URL: baseUrl,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_PERMISSION: 'ask'
      }))
      assert.equal(result.ui.users, 2)
      assert.equal(result.ui.rail.hidden, false)
      assert.equal(result.ui.rail.label, '轮次导航')
      assert.equal(result.ui.rail.marks, 2)
      assert.equal(result.ui.rail.active, '1')
      assert.equal(result.ui.rail.preview.visible, true)
      assert.equal(result.ui.rail.preview.prompt, '第一问')
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('生成中可切到另一会话并跑完，再切回仍在生成的会话', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-switch-'))
    const { server, baseUrl } = await providerServer(true)
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_SWITCH: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_BASE_URL: baseUrl,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_PERMISSION: 'ask'
      }))
      assert.equal(result.ui.backgroundReply, '收到', JSON.stringify(result.ui))
      assert.equal(result.ui.switchFound, 'true', JSON.stringify(result.ui))
      assert.equal(result.ui.switchBusy, 'true', JSON.stringify(result.ui))
      assert.equal(result.ui.switchSendHidden, 'true')
      assert.equal(result.ui.running, 0)
      assert.equal(result.ui.busy, false)
      assert.equal(result.ui.stopVisible, false)
      assert.equal(result.ui.sendVisible, true)
      assert.equal(result.ui.sessionRows, 2)
      assert.equal(result.ui.users, 1)
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('生成中点击 Stop 中止回合并恢复发送按钮', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-stop-'))
    const { server, baseUrl } = await providerServer(true)
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_STOP: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_BASE_URL: baseUrl,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_PERMISSION: 'ask'
      }))
      assert.equal(result.ui.users, 1)
      assert.equal(result.ui.busy, false)
      assert.equal(result.ui.stopVisible, false)
      assert.equal(result.ui.sendVisible, true)
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('设置页展示 provider 目录与联网状态', async () => {    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-settings-'))
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_SETTINGS: '1',
        DESKTOP_SMOKE_ADD_PROVIDER: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home
      }))
      const settings = result.ui.settings
      assert.equal(settings.open, true)
      assert.equal(settings.providers.length, 1, '未配置的厂商不该铺满模型页')
      assert.equal(settings.providers[0].id, 'deepseek')
      assert.equal(settings.providers[0].removable, false)
      assert.ok(settings.catalogOptions.length >= 20, `添加弹窗仍要含全部厂商：${String(settings.catalogOptions.length)}`)
      for (const required of ['deepseek', 'openai', 'anthropic', 'google', 'moonshotai']) {
        assert.ok(settings.catalogOptions.includes(required), `目录缺厂商：${required}`)
      }

      // 登录是登录：只有一个 DeepSeek 账号，没有厂商选择器，也不再是 API key 面板。
      assert.equal(settings.account.providerSelect, false)
      assert.equal(settings.account.login, true)
      assert.equal(settings.account.key, true)
      assert.match(settings.account.state, /未登录|已登录/u)
      assert.match(settings.current, /deepseek\//u)
      assert.match(settings.context, /\d+(\.\d)?M · 输出 \d+K/u)
      assert.equal(settings.webSearch, 'deepseek-official')
      const update = result.ui.settingsUpdate
      assert.ok(update.status.length > 0, '通用页应有更新状态')
      assert.match(update.action, /^(check|open)$/u)
      assert.ok(update.label.length > 0, '通用页应有更新按钮文案')
      assert.equal(settings.webFetch, 'http')
      assert.match(settings.webHint, /搜索/u)
      assert.equal(settings.dialog.visible, true)
      assert.equal(settings.dialog.tab, 'catalog')
      assert.match(settings.dialog.title, /添加模型提供商/u)

      // 设置是居中弹窗，不是侧边抽屉；一次只显示一页，导航顺序固定。
      assert.equal(settings.modal, true)
      assert.deepEqual(settings.pages, ['general', 'plugins', 'models', 'balance', 'account', 'web', 'subagents', 'permission'])
      assert.equal(settings.pagesAtOpen, 'general', '打开时落在通用页')
      assert.deepEqual(settings.visiblePages, ['general'])
      assert.equal(settings.activeSection, 'general')
      assert.deepEqual(settings.navLabels, ['通用', '插件', '模型', '余额', '登录', '联网', '子 Agent', '权限'])
      assert.equal(settings.navClick, 'models', '点到模型页时只显示模型页')
      assert.equal(settings.balance.page, true, '余额页在模型与登录之间')
      assert.equal(settings.balance.nav, '余额')
      assert.equal(settings.balance.hero, true)
      assert.equal(settings.balance.refresh, true)

      // 通用页只剩版本与凭据；凭据文案与 CLI/TUI 的解析链一致。
      assert.equal(settings.generalKeys, 0, '快捷键列表已删除')
      assert.match(settings.credential, /\$DSH_HOME\/\.credentials\.yaml/u)
      assert.match(settings.credential, /环境变量/u)

      // 默认只看到当前那一家：切换下拉不列模型，内置删不掉。
      assert.deepEqual(settings.modelOptions, [])
      assert.equal(settings.deleteButtons.length, 1)
      assert.equal(settings.deleteButtons[0].disabled, true, '内置提供商不可删')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('设置插件页显示 SenseVoice 就绪、模型目录和启停开关', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-speech-'))
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_SETTINGS: '1',
        DESKTOP_SMOKE_SETTINGS_PAGE: 'plugins',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_API_KEY: 'sk-test'
      }))
      const speech = result.ui.speech
      assert.equal(speech.status, 'ready')
      assert.equal(speech.enabled, true)
      assert.equal(speech.toggle, true)
      assert.match(speech.modelDir, /sensevoice/u)
      assert.equal(speech.pluginStatus, '已就绪')
      assert.equal(result.ui.settings.stay, 'plugins', '停留在插件页时只显示插件页')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('插件页能停用语音再启用，状态从 disabled 回到 ready', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-speech-toggle-'))
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_SPEECH_TOGGLE: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_API_KEY: 'sk-test'
      }))
      assert.equal(result.ui.speech.toggleFlow, 'off:true;on:true', JSON.stringify(result.ui.speech))
      assert.equal(result.ui.speech.status, 'ready')
      assert.equal(result.ui.speech.enabled, true)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('输入区是一张大卡片，停止与发送占同一个主按钮位', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-composer-'))
    try {
      const result = parse(await smoke({ DSH_MIN_HOME: home, DSH_HOME: home }))
      const composer = result.ui.composer
      assert.ok(composer.card >= 140, `卡片要占住底部留白：${composer.card}`)
      // 空输入是旧 104px 的 80%（83px），不再是「至少三行」。
      assert.ok(composer.text >= 82 && composer.text <= 84, `输入区应为旧高度的 80%：${composer.text}`)
      assert.ok(composer.bottom <= 44, `输入卡应贴底，只留状态栏：${composer.bottom}`)
      assert.ok(composer.toolbar >= 28, `工具行要在卡片内部：${composer.toolbar}`)
      assert.equal(composer.stopInside, true)
      assert.equal(composer.sendInside, true)
      assert.equal(composer.permission, 'ask')
      assert.match(composer.placeholder, /拖/u)
      // 「纯白」落在输入卡上：白底 + 1px 发丝边，不是浅蓝底。
      assert.match(composer.background, /^rgb\(255, 255, 255\)$/u, `输入卡应为白底：${composer.background}`)
      assert.ok(Number.parseFloat(composer.borderWidth) > 0 && Number.parseFloat(composer.borderWidth) <= 1.5, `输入卡边框应为发丝线：${composer.borderWidth}`)
      assert.match(composer.border, /rgba?\(17, 24, 39/u, `输入卡边框应为发丝线：${composer.border}`)
      assert.equal(result.ui.sendVisible, true)
      assert.equal(result.ui.stopVisible, false)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('语音输入在输入框内，点击才录音，SenseVoice 停止后文字落进草稿', { skip: process.platform !== 'win32' && '只有 Windows 有离线听写' }, async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-voice-'))
    const wav = makeVoiceWav()
    try {
      const result = parse(await smoke({
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DESKTOP_SMOKE_VOICE: '1',
        DESKTOP_SMOKE_AUDIO: wav
      }))
      assert.equal(result.ui.voice.visible, true)
      assert.equal(result.ui.voice.inside, true)
      assert.equal(result.ui.voice.stripHidden, true)
      assert.equal(result.ui.speech.status, 'ready', 'SenseVoice 插件应已就绪')
      assert.equal(result.ui.speech.enabled, true, '模型存在时默认启用')
      assert.match(result.ui.voice.text, /日程安排/u, 'SenseVoice 应识别出完整中文内容')
    } finally {
      await rm(home, { recursive: true, force: true })
      await rm(wav, { force: true })
    }
  })

  it('拖入文件时出现遮罩，松手收起；附件条与 preload 面都在', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-drop-'))
    try {
      const result = parse(await smoke({ DESKTOP_SMOKE_DROP: '1', DSH_MIN_HOME: home, DSH_HOME: home }))
      const drop = result.ui.drop
      assert.equal(drop.enter, 'true', '拖入时应显示遮罩')
      assert.equal(drop.leave, 'true', '拖出后遮罩收起')
      assert.equal(drop.strip, true, '附件条容器存在')
      assert.equal(drop.stripHidden, true, '没有附件时整条隐藏')
      assert.equal(drop.api, 'function', 'preload 暴露 attachments.accept')
      assert.equal(drop.pathOf, 'string', 'pathOf 可调用且返回字符串')
      assert.equal(result.ui.dropIpc.entry, 'function')
      assert.deepEqual(result.ui.dropIpc.accepted, ['text', 'image'], '文本与图片文件都被收下')
      assert.equal(result.ui.dropIpc.rejected.length, 1, 'exe 被拒')
      assert.match(result.ui.dropIpc.rejected[0], /不支持这种类型/u)
      // 附件列表条目必须带路径：丢掉它，发送时图片就变成 undefined 的 IPC 参数。
      assert.equal(result.ui.dropIpc.keptPaths.length, 2, '两条附件都带路径')
      assert.equal(result.ui.dropIpc.keptImages.length, 1, '图片条目在 kept 里保留路径')
      assert.match(result.ui.dropIpc.keptImages[0], /shot\.png$/u)
      assert.equal(result.ui.dropIpc.readOk, true)
      assert.equal(result.ui.dropIpc.text, 'smoke 内容', 'IPC 能把文本读回来')
      assert.equal(result.ui.error, '')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('图片附件经 IPC 到模型：请求体带图，回包进气泡', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-image-'))
    let body = ''
    const server = createServer((request, response) => {
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '看到图了' } }] })}\n\n`)
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        response.end('data: [DONE]\n\n')
      })
    })
    try {
      await new Promise(listen => server.listen(0, '127.0.0.1', listen))
      const port = server.address()?.port
      // 路由声明自己收图，图片才会进请求体而不是退化成文本句柄。
      await writeFile(join(home, 'config.json'), JSON.stringify({ model: { inputModalities: ['text', 'image'] } }), 'utf8')
      const result = parse(await smoke({
        DESKTOP_SMOKE_IMAGE: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_BASE_URL: `http://127.0.0.1:${String(port)}`
      }))
      assert.equal(result.ui.image.error, '', '不应再出现附件路径错误')
      assert.match(result.ui.image.images, /shot\.png$/u, '渲染层保留了图片路径')
      assert.equal(result.ui.image.reply, '看到图了')
      assert.match(body, /"image_url"/u, '模型请求里有图片块')
      assert.match(body, /data:image\/png;base64,/u)
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('声明纯文本的路由：不发像素，占位带可读副本路径', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-text-only-'))
    let body = ''
    const server = createServer((request, response) => {
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '收到路径' } }] })}\n\n`)
        response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
        response.end('data: [DONE]\n\n')
      })
    })
    try {
      await new Promise(listen => server.listen(0, '127.0.0.1', listen))
      const port = server.address()?.port
      await writeFile(join(home, 'config.json'), JSON.stringify({ model: { inputModalities: ['text'] } }), 'utf8')
      const result = parse(await smoke({
        DESKTOP_SMOKE_IMAGE: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_BASE_URL: `http://127.0.0.1:${String(port)}`
      }))
      assert.equal(result.ui.image.error, '')
      assert.equal(result.ui.image.reply, '收到路径')
      assert.doesNotMatch(body, /"image_url"/u, '纯文本路由不得收到像素')
      const last = JSON.parse(body).messages.at(-1)
      const blocks = Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content ?? '') }]
      const placeholder = blocks.map(block => String(block.text ?? '')).join('\n')
      const stored = placeholder.match(/Stored at "([^"]+)"/u)?.[1] ?? ''
      assert.notEqual(stored, '', `占位应给出可读副本；text=${placeholder.slice(0, 700)}`)
      assert.equal(existsSync(stored), true, `副本应真的存在：${stored}`)
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('52k 字符的提示词能通过 IPC，不再报 prompt too long', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-long-'))
    const { server, baseUrl } = await providerServer()
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_LONG: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_BASE_URL: baseUrl
      }))
      assert.equal(result.ui.long.error, '', `长提示词失败：${result.ui.long.error}`)
      assert.equal(result.ui.long.length, '52098')
      assert.equal(result.ui.long.reply, '收到')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('底部统计药丸出数，轨迹表按轮分组并可打开详情', async () => {
    if (!existsSync(ELECTRON)) return
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-smoke-trace-'))
    const { server, baseUrl } = await providerServer()
    try {
      const result = parse(await smoke({
        DESKTOP_SMOKE_PROMPT: '第一问',
        DESKTOP_SMOKE_PROMPT2: '第二问',
        DESKTOP_SMOKE_TRACE: '1',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_BASE_URL: baseUrl,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_PERMISSION: 'ask',
        DSH_MIN_CONTEXT_WINDOW: '8000'
      }))
      assert.equal(result.ui.stats.hidden, false, '有回合后药丸应出现')
      assert.equal(result.ui.stats.pills, 3)
      assert.match(result.ui.stats.labels[0], /^\d+ 轮 · \d+ 步/u, result.ui.stats.labels[0])
      assert.match(result.ui.stats.labels[1], /tok · 缓存命中 \d+%/u, result.ui.stats.labels[1])
      assert.match(result.ui.stats.labels[2], /%$/u, result.ui.stats.labels[2])
      assert.equal(result.ui.trajectory.visible, 'true')
      assert.equal(result.ui.trajectory.groups, 2)
      assert.ok(result.ui.trajectory.rows >= 4, `轨迹行数应覆盖两轮问答：${String(result.ui.trajectory.rows)}`)
      assert.equal(result.ui.trajectory.drawer, 'true', '点行后打开详情抽屉')
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})
