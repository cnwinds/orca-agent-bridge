import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { transform } from 'esbuild'
import { join, dirname, basename } from 'node:path'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { files, newer, releaseKey, verifyRelease } from '../src/update/release.ts'
import { fixture } from './release-fixture.ts'

// 仅在内存加载的测试副本中替换公钥，实际工作机没有动态换钥入口。
async function temporaryVerifier() {
  const { publicKey, signed } = fixture()
  const source = readFileSync(new URL('../src/update/release.ts', import.meta.url), 'utf8')
  const transformed = await transform(source.replace(releaseKey, publicKey), {
    loader: 'ts',
    format: 'esm'
  })
  const api: typeof import('../src/update/release.ts') = await import(
    'data:text/javascript;base64,' + Buffer.from(transformed.code).toString('base64')
  )
  return { api, signed }
}
function unpack(t: TestContext, contents: Map<string, Buffer>) {
  const project = realpathSync.native(process.cwd())
  const root = mkdtempSync(join(project, 'tmp-selftest-release-'))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), project)
    assert.ok(basename(root).startsWith('tmp-selftest-release-'))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const plugin = join(root, 'device-bridge')
  for (const [file, data] of contents) {
    const path = join(plugin, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
  return { root, plugin }
}

test('仅允许严格递增的三段数值版本，拒绝前导零、截断和整数溢出', () => {
  assert.equal(newer('0.10.0', '0.9.99'), true)
  assert.equal(newer('1.1.10', '1.1.9'), true)
  assert.equal(newer('2.0.0', '1.99.99'), true)
  assert.equal(newer('1.0.0', '1.0.0'), false)
  assert.equal(newer('0.9.1', '1.0.0'), false)
  for (const invalid of [
    '01.0.0',
    '1.1',
    '1.-1.0',
    'v9.0.0',
    '9.1.0-dev',
    '9.1.1+1',
    '9007199254740992.0.0',
    '1.0.0\n',
    ' 1.0.0',
    '0.0.0.1'
  ]) {
    assert.equal(newer(invalid, '0.0.0'), false, invalid)
    assert.equal(newer('9.9.9', invalid), false, invalid)
  }
})
test('仅接受可信公钥签名的完整发布包，按原始字节核对全部启动器、清单和版本', async () => {
  const { api, signed } = await temporaryVerifier()
  const data = signed('1.2.3')
  assert.equal(files.length, 12)
  assert.deepEqual([...data.keys()], files)
  assert.equal(api.verifyRelease(new Map([...data].reverse())), '1.2.3')
  assert.throws(() => verifyRelease(data), /签名无效/)
  assert.throws(() => api.verifyRelease(fixture().signed('1.2.3')), /签名无效/)
  for (const file of files) {
    const changed = new Map(data)
    changed.delete(file)
    assert.throws(() => api.verifyRelease(changed))
    changed.set(file, Buffer.concat([data.get(file)!, Buffer.from('\n')]))
    assert.throws(() => api.verifyRelease(changed))
  }
  const altered = new Map(data)
  altered.set(
    'release.json',
    Buffer.from(data.get('release.json')!.toString().replace('1.2.3', '9.9.9'))
  )
  assert.throws(() => api.verifyRelease(altered))
  altered.set('worker.mjs', Buffer.alloc(8 * 1024 * 1024 + 1))
  assert.throws(() => api.verifyRelease(altered), /大小异常/)
  assert.throws(() => api.verifyRelease(data.set('../extra', Buffer.from('file'))))
})
test('目录读取禁止多余文件和硬链接', async (t) => {
  const { api, signed } = await temporaryVerifier()
  const data = signed('1.0.0')
  const { root, plugin } = unpack(t, data)
  const found = api.readRelease(plugin)
  assert.deepEqual(found, data)
  const extra = join(plugin, 'src', 'extra.ts')
  writeFileSync(extra, 'extra')
  assert.throws(() => api.readRelease(plugin), /未列出/)
  renameSync(extra, join(root, 'extra.ts'))
  linkSync(join(plugin, 'worker.mjs'), join(root, 'worker-link'))
  assert.throws(() => api.readRelease(plugin), /链接/)
})
test('从目录读取前拒绝根路径和包内目录链接', async (t) => {
  const { api, signed } = await temporaryVerifier()
  const { root, plugin } = unpack(t, signed('1.0.0'))
  const alias = join(root, 'alias')
  const kind = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(plugin, alias, kind)
  assert.throws(() => api.readRelease(alias))
  const moved = join(root, 'moved')
  renameSync(join(plugin, 'src'), moved)
  symlinkSync(moved, join(plugin, 'src'), kind)
  assert.throws(() => api.readRelease(plugin))
})
