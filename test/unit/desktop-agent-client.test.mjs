import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'

import { AgentClient } from '../../desktop/lib/agent-client.mjs'

/** Minimal child that answers every NDJSON request with an empty result. */
function fakeChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.kill = () => {}
  child.stdin.on('data', chunk => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const request = JSON.parse(line)
      if (request.method === 'prompt') continue
      child.stdout.write(`${JSON.stringify({ id: request.id, result: { ok: true } })}\n`)
    }
  })
  return child
}

function client(spawn) {
  return new AgentClient({ nodePath: 'node', binPath: 'bin.mjs', cwd: '.', env: {}, spawn })
}

describe('AgentClient 生命周期', () => {
  it('重启后旧进程的迟到 exit 不击穿新进程', async () => {
    const children = []
    const exits = []
    const subject = client(() => {
      const child = fakeChild()
      children.push(child)
      return child
    })
    subject.onExit(code => exits.push(code))

    await subject.start({ newSession: true })
    subject.close()
    await subject.start({ newSession: true })

    children[0].emit('exit', 0)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(exits, [])

    children[1].emit('exit', 1)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.deepEqual(exits, [1])
  })

  it('主动 close 会拒绝未完成请求', async () => {
    const subject = client(() => fakeChild())
    await subject.start({ newSession: true })
    const pending = subject.request('prompt', { message: 'hi' })
    subject.close()
    await assert.rejects(pending, /agent closed/)
  })
})
