import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { checkServerIdentity } from 'node:tls'
import { downloadVerified } from '../src/core/download.ts'

const base = 'https://registry.npmjs.org/@openai/codex/-/codex-0.177.4-'
const url = base + 'win32-x64.tgz'
const content = Buffer.from('验证流式写入')
const sri = (data: Buffer) => 'sha512-' + createHash('sha512').update(data).digest('base64')
const integrity = sri(content)
const noop = () => {}
type Reply = {
  stream?: Readable
  headers?: Record<string, string>
  status?: number
  authorized?: boolean
  complete?: boolean
  wait?: boolean
  error?: Error
}

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-download-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'archive.tgz')
  const control = new AbortController()
  const reply: Reply = {}
  const calls: { url: string; options: https.RequestOptions }[] = []
  let started!: () => void
  const requested = new Promise<void>((resolve) => {
    started = resolve
  })
  const fake = (target: string, options: https.RequestOptions, cb: (res: IncomingMessage) => void) => {
    calls.push({ url: target, options })
    const request = Object.assign(new EventEmitter(), { destroy: noop })
    queueMicrotask(() => {
      started()
      if (reply.wait) return
      if (reply.error) return void request.emit('error', reply.error)
      const stream = reply.stream ?? Readable.from([content.subarray(0, 5), content.subarray(5)])
      cb(
        Object.assign(stream, {
          statusCode: reply.status ?? 200,
          headers: reply.headers ?? {},
          complete: reply.complete ?? true,
          socket: { authorized: reply.authorized ?? true }
        }) as unknown as IncomingMessage
      )
    })
    return request
  }
  t.mock.method(https, 'get', fake as unknown as typeof https.get)
  const run = (
    target = url,
    signature = integrity,
    progress: (received: number, total: number) => void = noop
  ) => downloadVerified(target, signature, file, control.signal, progress)
  return { dir, file, run, control, reply, calls, requested }
}

test('六种发布包采用固定 npm 域名和严格 TLS，逐块校验并写入', async (t) => {
  const { run, file, calls, reply } = setup(t)
  reply.headers = { 'content-length': String(content.length) }
  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const arch of ['x64', 'arm64']) {
      const path = base + platform + '-' + arch + '.tgz'
      const events: number[][] = []
      await run(path, integrity, (n, total) => events.push([n, total]))
      assert.equal(calls.at(-1)?.url, path)
      const opt = calls.at(-1)!.options
      assert.equal(opt.agent, false)
      assert.equal(opt.rejectUnauthorized, true)
      assert.equal(opt.checkServerIdentity, checkServerIdentity)
      assert.equal(opt.servername, 'registry.npmjs.org')
      assert.deepEqual(events, [
        [0, content.length],
        [5, content.length],
        [content.length, content.length]
      ])
      assert.deepEqual(readFileSync(file), content)
      rmSync(file)
    }
  }
})

test('没有 Content-Length 时以实际流大小校验，进度总量保持为零', async (t) => {
  const { run, file } = setup(t)
  await run(url, integrity, (_n, total) => assert.equal(total, 0))
  assert.deepEqual(readFileSync(file), content)
})

test('拒绝假注册表、跳转路径、凭据 URL 和不规范的 SRI，完全不请求', async (t) => {
  const { run, calls, file } = setup(t)
  for (const unsafe of [
    url.replace('https:', 'http:'),
    url.replace('npmjs.org', 'npmjs.org.bad.invalid'),
    url.replace('registry', 'secret@registry'),
    url.replace('registry', 'registry%2e'),
    url.replace('@openai', 'a/../@openai'),
    url.replace('win32', 'android'),
    url.replace('x64', 'ia32'),
    url + '?token=DO_NOT_LEAK',
    url + '#mirror',
    url + '\n'
  ])
    await assert.rejects(run(unsafe), /官方地址/)
  for (const bad of [
    integrity + ' ',
    'sha256-AAA=',
    integrity.slice(0, -2),
    integrity.slice(0, -3) + 'x=='
  ]) {
    await assert.rejects(run(url, bad), /SHA-512/)
  }
  assert.equal(calls.length, 0)
  assert.ok(!existsSync(file))
})

test('证书未验证、重定向、错误状态、压缩格式、长度异常、损坏或超限都清理暂存包', async (t) => {
  const { run, reply, file } = setup(t)
  for (const bad of [
    { authorized: false },
    { status: 302, headers: { location: 'http://invalid.example/' } },
    { status: 206 },
    { headers: { 'content-encoding': 'gzip' } },
    { headers: { 'content-length': '0' } },
    { headers: { 'content-length': '1e2' } },
    { headers: { 'content-length': '268435457' } },
    { headers: { 'content-length': '1' } },
    { headers: { 'content-length': '1024' } },
    { complete: false },
    { stream: Readable.from([]) },
    { stream: Readable.from([Buffer.from('corrupted')]) }
  ]) {
    for (const key of Object.keys(reply)) Reflect.deleteProperty(reply, key)
    Object.assign(reply, bad)
    await assert.rejects(run(), /证书|重定向|编码|长度|数据不完整|256 MiB|SHA-512/)
    assert.ok(!existsSync(file))
  }
})

test('目标已存在时不覆盖，下载中被换走时不会误删替换文件', async (t) => {
  const { run, file, calls, dir } = setup(t)
  writeFileSync(file, '原文件')
  await assert.rejects(run(), /已存在/)
  assert.equal(calls.length, 0)
  assert.equal(readFileSync(file, 'utf8'), '原文件')
  rmSync(file)
  await assert.rejects(
    run(url, integrity, (n) => {
      if (n === 0) {
        renameSync(file, join(dir, 'other'))
        writeFileSync(file, '替换文件')
      }
    }),
    /目标已变更/
  )
  assert.equal(readFileSync(file, 'utf8'), '替换文件')
})

test('下载前或传输过程中可取消，错误和取消信息不含私密内容', async (t) => {
  const { run, reply, control, file, calls } = setup(t)
  reply.error = Object.assign(new Error('DO_NOT_LEAK'), { code: 'ECONNRESET' })
  await assert.rejects(
    run(),
    (e: Error) => /下载连接中断.*ECONNRESET/.test(e.message) && !e.message.includes('DO_NOT_LEAK')
  )
  delete reply.error
  reply.stream = Readable.from(
    (async function* () {
      yield Buffer.from('a')
      throw Error('DO_NOT_LEAK')
    })()
  )
  await assert.rejects(
    run(),
    (e) => e instanceof Error && /下载中断/.test(e.message) && !e.message.includes('DO_NOT_LEAK')
  )
  delete reply.stream
  await assert.rejects(
    run(url, integrity, (n) => {
      if (n) control.abort(Error('DO_NOT_LEAK'))
    }),
    /已取消/
  )
  await assert.rejects(run(), /已取消/)
  assert.equal(calls.length, 3)
  assert.ok(!existsSync(file))
})

test('没有 Content-Length 时也拒绝超过 256 MiB 的数据块', async (t) => {
  const { run, file, reply } = setup(t)
  // 仅模拟超大数据块的长度，避免在离线测试中写入 256 MiB。
  const chunk = Object.defineProperty(Buffer.from('x'), 'length', { value: 256 * 1024 * 1024 + 1 })
  reply.stream = Readable.from([chunk])
  await assert.rejects(run(), /256 MiB/)
  assert.ok(!existsSync(file))
})

for (const waiting of [true, false]) {
  test(waiting ? '等待响应头时主动取消会清理' : '等待正文时主动取消会清理', async (t) => {
    const { run, file, reply, requested, control } = setup(t)
    reply.wait = waiting
    reply.stream = new PassThrough()
    const result = assert.rejects(run(), /已取消/)
    await requested
    await new Promise((resolve) => setImmediate(resolve))
    control.abort()
    await result
    assert.ok(!existsSync(file))
  })
  test(waiting ? '没有响应头会超时并清理' : '读取响应停滞会超时并清理', async (t) => {
    const { run, file, reply, requested } = setup(t)
    reply.wait = waiting
    reply.stream = new PassThrough()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const result = assert.rejects(run(), waiting ? /连接 npm 超时/ : /读取安装包超时/)
    await requested
    await new Promise((resolve) => setImmediate(resolve))
    t.mock.timers.tick(31_000)
    await result
    assert.ok(!existsSync(file))
  })
}
