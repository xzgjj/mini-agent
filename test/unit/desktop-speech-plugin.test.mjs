// 语音识别插件：模型检查、下载校验、启停状态与缺失时的错误码。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  MODEL_SPECS,
  SpeechPlugin,
  downloadModelFile,
  inspectModel
} from '../../desktop/lib/speech-plugin.mjs'

const sha = text => createHash('sha256').update(text).digest('hex').toUpperCase()

function fakeStat(sizes) {
  return async path => {
    const name = path.split(/[\\/]/u).pop()
    if (!(name in sizes)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return { isFile: () => true, size: sizes[name] }
  }
}

describe('SenseVoice 插件', () => {
  it('模型目录缺文件时列出全部缺失项', async () => {
    const result = await inspectModel('D:\\missing', fakeStat({}))
    assert.equal(result.ready, false)
    assert.deepEqual(result.missing, MODEL_SPECS.map(spec => spec.name))
  })

  it('三个文件大小都匹配才算就绪', async () => {
    const sizes = Object.fromEntries(MODEL_SPECS.map(spec => [spec.name, spec.bytes]))
    const result = await inspectModel('D:\\models', fakeStat(sizes))
    assert.deepEqual(result, { ready: true, missing: [] })
    sizes['tokens.txt'] = 1
    const partial = await inspectModel('D:\\models', fakeStat(sizes))
    assert.deepEqual(partial.missing, ['tokens.txt'])
  })

  it('下载按 .part 落盘、校验大小与 SHA-256 后原子改名', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-speech-download-'))
    try {
      const body = 'hello'
      const spec = { name: 'a.bin', path: 'repo/a.bin', bytes: Buffer.byteLength(body), sha256: sha(body) }
      const progress = []
      const target = await downloadModelFile(spec, dir, {
        origins: ['https://mirror.test'],
        fetch: async url => {
          assert.equal(url, 'https://mirror.test/repo/a.bin')
          return new Response(body, { headers: { 'content-length': String(Buffer.byteLength(body)) } })
        },
        onProgress: (downloaded, total) => progress.push([downloaded, total])
      })
      assert.equal(target, join(dir, 'a.bin'))
      assert.equal(await readFile(target, 'utf8'), body)
      assert.deepEqual(progress.at(-1), [5, 5])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('下载内容大小不对或 SHA 不匹配都失败，不留下目标文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-speech-bad-'))
    try {
      const badSize = { name: 'a.bin', path: 'repo/a.bin', bytes: 6, sha256: sha('hello') }
      await assert.rejects(
        downloadModelFile(badSize, dir, {
          origins: ['https://mirror.test'],
          fetch: async () => new Response('hello')
        }),
        /文件大小不对/u
      )
      const badHash = { name: 'a.bin', path: 'repo/a.bin', bytes: 5, sha256: sha('other') }
      await assert.rejects(
        downloadModelFile(badHash, dir, {
          origins: ['https://mirror.test'],
          fetch: async () => new Response('hello')
        }),
        /SHA-256/u
      )
      await assert.rejects(readFile(join(dir, 'a.bin')), /ENOENT/u)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('镜像 404 时换下一个源，全部失败给出可读错误', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-speech-fallback-'))
    try {
      const spec = { name: 'a.bin', path: 'repo/a.bin', bytes: 5, sha256: sha('hello') }
      const target = await downloadModelFile(spec, dir, {
        origins: ['https://bad.test', 'https://good.test'],
        fetch: async url => url.startsWith('https://bad.test')
          ? new Response('nope', { status: 404 })
          : new Response('hello')
      })
      assert.equal(await readFile(target, 'utf8'), 'hello')
      await assert.rejects(
        downloadModelFile(spec, dir, {
          origins: ['https://bad.test'],
          fetch: async () => new Response('nope', { status: 500 })
        }),
        /下载 a\.bin 失败/u
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('模型存在时默认启用；关掉后状态是 disabled 且转写拒绝', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-speech-state-'))
    try {
      const sizes = Object.fromEntries(MODEL_SPECS.map(spec => [spec.name, spec.bytes]))
      const plugin = new SpeechPlugin({
        configFile: join(dir, 'speech-plugin.json'),
        stat: fakeStat(sizes),
        onState: () => {}
      })
      await plugin.init()
      assert.equal(plugin.state().enabled, true)
      assert.equal(plugin.state().status, 'ready')
      const off = await plugin.setEnabled(false)
      assert.equal(off.status, 'disabled')
      assert.equal(off.enabled, false)
      await assert.rejects(plugin.transcribe('AAAA'), error => error.code === 'VOICE_UNAVAILABLE')
      plugin.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('模型缺失且未启用时提示未安装，而不是尝试加载空路径', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mini-agent-speech-missing-'))
    try {
      const plugin = new SpeechPlugin({
        configFile: join(dir, 'speech-plugin.json'),
        stat: fakeStat({}),
        fetch: async () => { throw new Error('offline') },
        onState: () => {}
      })
      await plugin.init()
      assert.equal(plugin.state().enabled, false)
      assert.equal(plugin.state().status, 'disabled')
      await assert.rejects(plugin.transcribe('AAAA'), error => error.code === 'VOICE_UNAVAILABLE')
      const failed = await plugin.setEnabled(true)
      assert.equal(failed.status, 'error', '下载失败要停在 error，而不是假装就绪')
      assert.match(failed.message, /下载/u)
      plugin.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('模型目录不接受空值、NUL 和超长路径', async () => {
    const plugin = new SpeechPlugin({ configFile: null, stat: fakeStat({}) })
    await assert.rejects(plugin.setModelDir(''), /不合法/u)
    await assert.rejects(plugin.setModelDir('a\u0000b'), /不合法/u)
    await assert.rejects(plugin.setModelDir('x'.repeat(4097)), /不合法/u)
  })
})
