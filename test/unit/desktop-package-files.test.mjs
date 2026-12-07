/**
 * 打包完整性：`electron-builder` 只复制 `build.files` 命中的文件，主进程里
 * 一个没被覆盖的 `./lib/xxx.mjs` 就能让安装版启动即崩（复制冒烟模块踩过）。
 * 这里把「入口引用的文件」和「打包白名单」对一遍，把这类漏包挡在 CI 里。
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const DESKTOP = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'desktop')

/** 把 electron-builder 的 glob 翻成正则：`**` 跨目录，`*` 不跨。 */
function toRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const body = escaped
    .replaceAll('**/', '\u0001')
    .replaceAll('**', '\u0002')
    .replaceAll('*', '\u0003')
    .replaceAll('?', '\u0004')
    .replaceAll('\u0001', '(?:.*/)?')
    .replaceAll('\u0002', '.*')
    .replaceAll('\u0003', '[^/]*')
    .replaceAll('\u0004', '[^/]')
  return new RegExp(`^${body}$`)
}

/** 相对导入的说明符：静态 import/export、`import()`、`require()`。 */
function relativeSpecifiers(source) {
  const found = new Set()
  const patterns = [
    /(?:from|import)\s*\(?\s*'(\.[^']+)'/g,
    /require\(\s*'(\.[^']+)'\s*\)/g
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) found.add(match[1])
  }
  return [...found].map(specifier => specifier.replace(/^\.\//, ''))
}

describe('桌面打包白名单', () => {
  it('glob 判定与 electron-builder 一致：lib/** 覆盖子目录，根目录脚本只认显式条目', () => {
    const lib = toRegExp('lib/**/*.mjs')
    assert.ok(lib.test('lib/smoke-copy.mjs'))
    assert.ok(lib.test('lib/nested/deep.mjs'))
    assert.ok(!lib.test('smoke-copy.mjs'))
    const root = toRegExp('renderer/**/*')
    assert.ok(root.test('renderer/copy-ui.cjs'))
    assert.ok(root.test('renderer/nested/deep.css'), 'renderer/**/* 允许嵌套')
    assert.ok(!root.test('copy-ui.cjs'))
  })
  it('主进程与 preload 引用的每个本地文件都在 build.files 内且有实体', async () => {
    const manifest = JSON.parse(await readFile(join(DESKTOP, 'package.json'), 'utf8'))
    const patterns = manifest.build.files.map(toRegExp)
    const covered = specifier => patterns.some(pattern => pattern.test(specifier))
    const entrypoints = ['main.mjs', 'preload.cjs']
    const problems = []
    for (const entry of entrypoints) {
      const source = await readFile(join(DESKTOP, entry), 'utf8')
      for (const specifier of relativeSpecifiers(source)) {
        const onDisk = await readFile(join(DESKTOP, specifier), 'utf8').then(
          () => true,
          () => false
        )
        if (!onDisk) problems.push(`${entry} 引用了不存在的 ${specifier}`)
        else if (!covered(specifier)) problems.push(`${entry} 引用的 ${specifier} 不在 build.files 内`)
      }
    }
    assert.deepEqual(problems, [], problems.join('；'))
  })

  it('便携版每次启动用独立临时目录，避免互删 runtime', async () => {
    const manifest = JSON.parse(await readFile(join(DESKTOP, 'package.json'), 'utf8'))
    // electron-builder 26 只有 unpackDirName=true 才不写死 UNPACK_DIR_NAME，
    // 改用本次启动唯一的 $PLUGINSDIR；false/字符串都会落到固定 $TEMP 目录，
    // 第二次启动会 RMDir 掉第一次的 resources/runtime，报 dsh-min.mjs 缺失。
    assert.equal(manifest.build.portable.unpackDirName, true)
  })

  it('渲染层脚本与样式都能被 renderer/** 覆盖，且都在 index.html 里登记', async () => {
    const manifest = JSON.parse(await readFile(join(DESKTOP, 'package.json'), 'utf8'))
    const covered = specifier => manifest.build.files.map(toRegExp).some(pattern => pattern.test(specifier))
    const html = await readFile(join(DESKTOP, 'renderer', 'index.html'), 'utf8')
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:cjs|js|css))"/g)].map(match => match[1])
    assert.ok(assets.length > 0, 'index.html 没有引用任何本地资源')
    for (const asset of assets) {
      assert.ok(covered(`renderer/${asset}`), `index.html 引用的 renderer/${asset} 不在 build.files 内`)
      await readFile(join(DESKTOP, 'renderer', asset), 'utf8')
    }
  })
})
