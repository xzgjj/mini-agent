/**
 * 打包产物端到端：直接跑 `release/win-unpacked/mini-agent.exe`，证明「双击 exe
 * 就有复制入口」——开发态 E2E 用的是 `electron .`，打包漏文件时它照样通过。
 *
 * 需要先 `cd desktop && npm run dist`，再 `DESKTOP_E2E_PACKAGED=1`；缺产物整组跳过。
 */
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const EXE = resolve(ROOT, 'release', 'win-unpacked', 'mini-agent.exe')
const READY = process.env.DESKTOP_E2E_PACKAGED === '1' && existsSync(EXE)

/** 一次性 SSE provider：每回合回答「收到」。 */
async function providerServer(reply = '收到') {
  const server = createServer((request, response) => {
    request.on('data', () => {})
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`)
      response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
      response.end('data: [DONE]\n\n')
    })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}` }
}

function runSmoke(extra, home, baseUrl) {
  return new Promise((resolvePromise, reject) => {
    execFile(EXE, ['--smoke'], {
      timeout: 60_000,
      windowsHide: true,
      env: {
        ...process.env,
        DSH_MIN_CWD: ROOT,
        DSH_MIN_API_KEY: 'smoke-key',
        DSH_MIN_HOME: home,
        DSH_HOME: home,
        DSH_MIN_BASE_URL: baseUrl,
        DSH_MIN_PROVIDER: 'deepseek',
        DSH_MIN_MODEL: 'test-model',
        DSH_MIN_PERMISSION: 'ask',
        ...extra
      }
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

/** 同 smoke 测试：系统 TTS 生成 16k 单声道 WAV，喂给 Chromium 假麦克风。 */
function makeVoiceWav() {
  const file = join(tmpdir(), `mini-agent-packaged-voice-${String(process.pid)}.wav`)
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

describe('打包版复制入口', { skip: !READY && '需先打包并设置 DESKTOP_E2E_PACKAGED=1' }, () => {
  it('exe 里的回答按钮与选区胶囊都真实生效并写入系统剪贴板', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-packaged-'))
    const { server, baseUrl } = await providerServer()
    try {
      const answer = parse(await runSmoke({ DESKTOP_SMOKE_COPY: '1' }, home, baseUrl))
      assert.equal(answer.ui.copy.row, 'true', JSON.stringify(answer.ui.copy))
      assert.equal(answer.ui.copy.state, 'copied', JSON.stringify(answer.ui.copy))
      assert.equal(answer.ui.copy.label, '已复制到剪贴板')
      assert.equal(answer.clipboard, '收到')

      const selection = parse(await runSmoke({ DESKTOP_SMOKE_SELECT: '1' }, home, baseUrl))
      assert.equal(selection.ui.copy.shown, 'true', JSON.stringify(selection.ui.copy))
      assert.equal(selection.ui.copy.selectLabel, '已复制')
      assert.equal(selection.clipboard, '收到')
      assert.equal(selection.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('exe 里回答按 Markdown 渲染：标题、表格、代码卡与语法着色都在', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-packaged-md-'))
    const markdown = ['## 成都天气', '', '- 白天 12℃', '', '| 日期 | 天气 |', '| --- | --- |', '| 12/6 | 多云 |', '', '```python', 'print("hi")', '```'].join('\n')
    const { server, baseUrl } = await providerServer(markdown)
    try {
      const result = parse(await runSmoke({ DESKTOP_SMOKE_MARKDOWN: '1' }, home, baseUrl))
      const md = result.ui.markdown
      assert.equal(md.heading, '成都天气', JSON.stringify(md))
      assert.equal(md.items, '1')
      assert.equal(md.heads, '2')
      assert.equal(md.cell, '12/6')
      assert.equal(md.lang, 'python')
      assert.ok(Number(md.tokens) > 0, `定稿后应有语法着色：${md.tokens}`)
      assert.equal(md.rawStars, 'false')
      assert.equal(result.clipboard, 'print("hi")')
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('exe 里语音入口在输入卡内，点击录音后文字落进草稿', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mini-agent-packaged-voice-'))
    const wav = makeVoiceWav()
    const { server, baseUrl } = await providerServer()
    try {
      const result = parse(await runSmoke({
        DESKTOP_SMOKE_VOICE: '1',
        DESKTOP_SMOKE_AUDIO: wav
      }, home, baseUrl))
      assert.equal(result.ui.voice.visible, true, JSON.stringify(result.ui.voice))
      assert.equal(result.ui.voice.inside, true, JSON.stringify(result.ui.voice))
      assert.equal(result.ui.voice.stripHidden, true, JSON.stringify(result.ui.voice))
      assert.equal(result.ui.speech.status, 'ready', JSON.stringify(result.ui.speech))
      assert.equal(result.ui.speech.enabled, true, JSON.stringify(result.ui.speech))
      assert.match(result.ui.speech.modelDir, /sensevoice/u)
      assert.match(result.ui.voice.text, /日程安排/u, `SenseVoice 应识别出完整中文：${result.ui.voice.text}`)
      assert.ok(result.ui.composer.text >= 82 && result.ui.composer.text <= 84, JSON.stringify(result.ui.composer))
      assert.ok(result.ui.composer.bottom <= 44, JSON.stringify(result.ui.composer))
      assert.ok(result.ui.settingsUpdate.status.length > 0, '通用页应显示更新状态')
      assert.match(result.ui.settingsUpdate.action, /^(check|open)$/u)
      assert.equal(result.ui.error, '')
    } finally {
      server.close()
      await rm(home, { recursive: true, force: true })
      await rm(wav, { force: true })
    }
  })
})
