import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { allowsMicrophone } from '../../desktop/lib/media-permission.mjs'

const main = { id: 'main' }
const other = { id: 'other' }

describe('麦克风权限', () => {
  it('只放行主窗口的 audio', () => {
    assert.equal(allowsMicrophone(main, 'media', { mediaTypes: ['audio'] }, main), true)
    assert.equal(allowsMicrophone(main, 'media', { mediaType: 'audio' }, main), true)
  })

  it('摄像头混入、视频单独请求都拒绝', () => {
    assert.equal(allowsMicrophone(main, 'media', { mediaTypes: ['audio', 'video'] }, main), false)
    assert.equal(allowsMicrophone(main, 'media', { mediaTypes: ['video'] }, main), false)
    assert.equal(allowsMicrophone(main, 'media', { mediaType: 'video' }, main), false)
  })

  it('其他窗口与其他权限一律拒绝', () => {
    assert.equal(allowsMicrophone(other, 'media', { mediaTypes: ['audio'] }, main), false)
    assert.equal(allowsMicrophone(main, 'notifications', {}, main), false)
    assert.equal(allowsMicrophone(main, 'geolocation', {}, main), false)
  })

  it('缺 mediaTypes 信息时按拒绝处理', () => {
    assert.equal(allowsMicrophone(main, 'media', {}, main), false)
    assert.equal(allowsMicrophone(main, 'media', undefined, main), false)
  })
})
