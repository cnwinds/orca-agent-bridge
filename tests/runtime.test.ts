import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { makePreparer, type Release, type PrepareRuntime } from '../src/core/runtime.ts'
import { CODEX_VERSION, RELEASES } from '../src/core/releases.ts'
import { Controller } from '../src/core/controller.ts'
import type { RuntimeStatus } from '../src/protocol.ts'

const platform = process.platform + '-' + process.arch
const version = 'codex-cli ' + CODEX_VERSION
const binaryPath = process.platform === 'win32' ? 'bin/codex.exe' : 'bin/codex'
const hostPath =
  process.platform === 'win32' ? 'bin/codex-code-mode-host.exe' : 'bin/codex-code-mode-host'
const session = () => new AbortController().signal
const noop = () => {}
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')

async function fixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'bridge-prepare-')))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 4 })
  })
  const root = join(dir, 'private')
  const target = join(root, CODEX_VERSION + '-' + platform)
  const binary = join(target, binaryPath)
  const payload = Buffer.alloc(550000, 44)
  const host = Buffer.from('code-mode-host')
  const data = Buffer.from('sample')
  const content = Buffer.concat([
    Buffer.alloc(512, 32),
    payload,
    host,
    Buffer.alloc(50 - host.length, 1),
    data,
    Buffer.alloc(100)
  ])
  const archive = gzipSync(content)
  const release: Release = {
    integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64'),
    size: archive.length,
    files: [
      { path: binaryPath, offset: 512, size: payload.length, sha256: digest(payload) },
      { path: hostPath, offset: 512 + payload.length, size: host.length, sha256: digest(host) },
      {
        path: 'codex-package.json',
        offset: 562 + payload.length,
        size: data.length,
        sha256: digest(data)
      }
    ]
  }
  const stats = { calls: 0, probes: 0 }
  const deps: Parameters<typeof makePreparer>[0] = {
    directory: () => root,
    packages: { [platform]: release },
    lookup: async () => {
      throw Error('模拟不兼容的安装')
    },
    probe: async (path) => {
      stats.probes++
      assert.equal(digest(await readFile(path)), digest(payload))
      return { binary: path, version }
    },
    download: async (url, integrity, dest, signal, progress) => {
      assert.equal(
        url,
        'https://registry.npmjs.org/@openai/codex/-/codex-' + CODEX_VERSION + '-' + platform + '.tgz'
      )
      assert.equal(integrity, release.integrity)
      stats.calls++
      signal.throwIfAborted()
      await writeFile(dest, archive, { flag: 'wx' })
      progress(archive.length, archive.length)
    }
  }
  return { root, target, dir, binary, stats, deps, release, payload, content }
}
test('六种官方包均锁定完整包与所需文件的摘要、大小及偏移', () => {
  assert.equal(Object.keys(RELEASES).length, 6)
  for (const [key, r] of Object.entries(RELEASES)) {
    assert.match(r.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
    assert.ok(r.size > 0 && r.size < 256 * 1024 * 1024)
    let cursor = 0
    for (const f of r.files) {
      assert.match(f.sha256, /^[a-f0-9]{64}$/)
      assert.ok(f.offset >= cursor && f.offset % 512 === 0)
      cursor = f.offset + f.size
      assert.ok(cursor < 640 * 1024 * 1024)
    }
    const names = new Set<string>(r.files.map((f) => f.path))
    for (const f of key.startsWith('win32')
      ? [
          'bin/codex.exe',
          'bin/codex-code-mode-host.exe',
          'codex-path/rg.exe',
          'codex-resources/codex-command-runner.exe',
          'codex-resources/codex-windows-sandbox-setup.exe'
        ]
      : ['bin/codex', 'bin/codex-code-mode-host', 'codex-path/rg'])
      assert.ok(names.has(f))
    if (key.startsWith('linux')) assert.ok(names.has('codex-resources/bwrap'))
    assert.ok(names.has('codex-package.json'))
  }
})
test('优先复用兼容系统安装，不访问网络或创建缓存', async (t) => {
  const { deps, dir, stats } = await fixture(t)
  deps.lookup = async () => ({ binary: 'system-codex', version })
  assert.deepEqual(await makePreparer(deps)(session(), noop), {
    source: 'system',
    binary: 'system-codex',
    version
  })
  assert.deepEqual(await readdir(dir), [])
  assert.equal(stats.calls, 0)
})
test('隔离安装只写固定文件，不解释包内路径，离线重启可复用', async (t) => {
  const { deps, binary, target, root, stats } = await fixture(t)
  const events: RuntimeStatus[] = []
  const run = makePreparer(deps)
  assert.deepEqual(await run(session(), (s) => events.push(s)), { binary, version, source: 'managed' })
  assert.equal(stats.calls, 1)
  assert.deepEqual(await readdir(root), [CODEX_VERSION + '-' + platform])
  assert.deepEqual((await readdir(target)).sort(), ['bin', 'codex-package.json'])
  assert.equal(await readFile(join(target, 'codex-package.json'), 'utf8'), 'sample')
  assert.equal(events.at(-1)?.status, 'verifying')
  assert.ok(events.some((s) => s.status === 'downloading' && s.total > 0 && s.total === s.received))
  deps.download = async () => assert.fail('重复联网')
  assert.equal((await run(session(), noop)).binary, binary)
})
test('旧版缓存缺少 code mode host 时修复同版本，离线复用完整副本', async (t) => {
  const { deps, stats, target, binary, root } = await fixture(t)
  const run = makePreparer(deps)
  await run(session(), noop)
  const host = join(target, hostPath)
  await rm(host)
  assert.equal((await run(session(), noop)).binary, binary)
  assert.equal(await readFile(host, 'utf8'), 'code-mode-host')
  assert.equal(stats.calls, 2)
  assert.deepEqual(await readdir(root), [CODEX_VERSION + '-' + platform])
  deps.download = async () => assert.fail('重复联网')
  assert.equal((await run(session(), noop)).binary, binary)
})
test('缺少 host 且夹带未知文件时修复后保留原副本', async (t) => {
  const { deps, target, root } = await fixture(t)
  const run = makePreparer(deps)
  await run(session(), noop)
  await rm(join(target, hostPath))
  await writeFile(join(target, 'extra.txt'), '保留')
  await run(session(), noop)
  const backup = (await readdir(root)).find((name) => name.startsWith('.damaged-'))
  assert.ok(backup)
  assert.equal(await readFile(join(root, backup, 'extra.txt'), 'utf8'), '保留')
})
test('同长度文件损坏或混入额外程序时先重校验，再恢复专用版', async (t) => {
  const { deps, stats, target, binary, payload } = await fixture(t)
  const run = makePreparer(deps)
  await run(session(), noop)
  const changed = Buffer.from(payload)
  changed[800] ^= 1
  await writeFile(binary, changed)
  await run(session(), noop)
  assert.equal(stats.calls, 2)
  await writeFile(join(target, 'bin', 'unknown.dll'), '非安装文件')
  await run(session(), noop)
  assert.equal(stats.calls, 3)
  assert.deepEqual(
    (await readdir(join(target, 'bin'))).sort(),
    [binaryPath.slice(4), hostPath.slice(4)].sort()
  )
})
test('校验失败不启动任何下载内容、不保留半成品', async (t) => {
  const { deps, stats, release, root } = await fixture(t)
  release.files[0].sha256 = '0'.repeat(64)
  await assert.rejects(makePreparer(deps)(session(), noop), /文件不完整/)
  assert.equal(stats.probes, 0)
  assert.deepEqual(await readdir(root), [])
})
test('白名单外或重叠的落盘范围在联网前被拒绝', async (t) => {
  const { deps, stats, release } = await fixture(t)
  release.files[1].offset = 513
  await assert.rejects(makePreparer(deps)(session(), noop), /清单/)
  release.files[0].path = '../escape'
  await assert.rejects(makePreparer(deps)(session(), noop), /清单/)
  assert.equal(stats.calls, 0)
})
test('专用目录的链接不能用于写入，旧版目录保持不变', async (t) => {
  const { deps, target, root, dir, stats } = await fixture(t)
  const old = join(dir, 'old')
  await mkdir(old)
  await writeFile(join(old, 'important'), '保留')
  await mkdir(root)
  await symlink(old, target, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(makePreparer(deps)(session(), noop), /不安全/)
  assert.equal(stats.calls, 0)
  assert.deepEqual(await readdir(old), ['important'])
})
test('下载被取消或网络异常清理临时文件，再试能成功', async (t) => {
  const { deps, root, stats } = await fixture(t)
  const download = deps.download
  const stop = new AbortController()
  deps.download = async (_url, _hash, dest) => {
    await writeFile(dest, 'partial')
    stop.abort()
  }
  await assert.rejects(makePreparer(deps)(stop.signal, noop), { name: 'AbortError' })
  assert.deepEqual(await readdir(root), [])
  deps.download = async () => {
    throw Error('private proxy data')
  }
  await assert.rejects(makePreparer(deps)(session(), noop), /无法准备/)
  assert.deepEqual(await readdir(root), [])
  deps.download = download
  await makePreparer(deps)(session(), noop)
  assert.equal(stats.calls, 1)
})
test('并发准备不会发布半成品', async (t) => {
  const { deps, binary } = await fixture(t)
  const run = makePreparer(deps)
  const results = await Promise.all([run(session(), noop), run(session(), noop)])
  assert.deepEqual(
    results.map((r) => r.binary),
    [binary, binary]
  )
})
function controller(prepare: PrepareRuntime) {
  return new Controller(
    { binary: '' },
    {
      prepare,
      secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
      getPrefs: async () => ({}),
      save: async () => {},
      projects: async () => [],
      focus: async () => null,
      notify: noop
    }
  )
}
test('启动不等待下载，出错后可重试，重复点击只启动一次', async (t) => {
  let calls = 0
  let resume!: () => void
  const c = controller(async (_signal, report) => {
    calls++
    if (calls === 1) throw Error('测试下载失败')
    report({ status: 'downloading', source: 'managed', message: '', received: 2, total: 10 })
    await new Promise<void>((r) => {
      resume = r
    })
    return { binary: 'fake', version, source: 'managed' }
  })
  t.after(() => c.shutdown())
  await c.init('')
  await delay(10)
  assert.equal(c.snapshot().runtime.status, 'error')
  await Promise.all([c.act({ type: 'retryRuntime' }), c.act({ type: 'retryRuntime' })])
  assert.equal(c.snapshot().runtime.received, 2)
  assert.equal(calls, 2)
  assert.match((await c.act({ type: 'reconnect' })).error, /请选择已配对的中心/)
  resume()
  await delay(10)
  assert.equal(c.snapshot().runtime.source, 'managed')
  assert.equal(c.snapshot().runtime.status, 'ready')
  assert.equal(c.snapshot().version, version)
})
test('关闭插件时取消尚未完成的准备操作', async () => {
  let aborted = false
  const c = controller(async (signal) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener(
        'abort',
        () => {
          aborted = true
          resolve()
        },
        { once: true }
      )
    )
    throw Error('操作取消')
  })
  await c.init('')
  await c.shutdown()
  assert.ok(aborted)
})
