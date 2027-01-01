import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import os, { tmpdir } from 'node:os'
import { checkManagedWindows } from '../src/core/runtime-diagnostic.ts'
import { RuntimeError } from '../src/core/runtime-io.ts'
import { join } from 'node:path'
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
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
test('仅对已核实的 Windows x64 托管包执行系统接口检查', () => {
  const check = (release: string, target = '0.177.4', arch = 'win32-x64') =>
    checkManagedWindows(arch, target, release)
  assert.throws(() => check('10.0.17762'), /17762.*17763/)
  check('10.0.17763')
  check('10.0.22000')
  check('unknown')
  check('10.0.14393', '0.177.5')
  check('10.0.14393', '0.177.4', 'win32-arm64')
  check('6.1.7601', '0.177.4', 'linux-x64')
})

test(
  'Windows 14393 在写目录、下载和启动托管程序之前给出系统兼容性提示',
  { skip: platform !== 'win32-x64' },
  async (t) => {
    const { deps, dir, stats } = await fixture(t)
    t.mock.method(os, 'release', () => '10.0.14393')
    await assert.rejects(makePreparer(deps)(session(), noop), (e) => {
      assert.ok(e instanceof RuntimeError)
      assert.match(e.message, /Windows.*14393.*0\.177\.4.*1809.*17763/)
      assert.doesNotMatch(e.message, /版本不符|exec-server|app-server/)
      assert.equal(e.details.windowsBuild, 14393)
      return true
    })
    assert.deepEqual(await readdir(dir), [])
    assert.deepEqual(stats, { calls: 0, probes: 0 })
    deps.lookup = async () => ({ binary: 'system-codex', version })
    assert.equal((await makePreparer(deps)(session(), noop)).source, 'system')
  }
)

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
test('文件占用时仅重试移动，最终目录复核通过后才首次启动', async (t) => {
  const { deps, target, binary, stats } = await fixture(t)
  let moves = 0
  deps.move = async (source, dest) => {
    assert.equal(dest, target)
    assert.equal(stats.probes, 0)
    if (++moves === 1) throw Object.assign(Error('busy'), { code: 'EBUSY' })
    await rename(source, dest)
  }
  assert.equal((await makePreparer(deps)(session(), noop)).binary, binary)
  assert.equal(moves, 2)
  assert.deepEqual(stats, { calls: 1, probes: 1 })
})
test('移动期间文件变化时拒绝执行，临时包已清理', async (t) => {
  const { deps, root, target, binary, stats } = await fixture(t)
  deps.move = async (source, dest) => {
    await rename(source, dest)
    await writeFile(binary, 'changed')
  }
  await assert.rejects(makePreparer(deps)(session(), noop), /文件不完整/)
  assert.deepEqual(stats, { calls: 1, probes: 0 })
  assert.equal(join(root, (await readdir(root))[0]), target)
  assert.equal((await readdir(root)).length, 1)
})
test('探测失败保留已验证安装，重试不联网且不暴露子进程错误', async (t) => {
  const { deps, binary, stats } = await fixture(t)
  const probe = deps.probe
  deps.probe = async (file) => {
    assert.equal(file, binary)
    throw Object.assign(Error('私有路径 ' + file), { code: 'ENOENT' })
  }
  const run = makePreparer(deps)
  await assert.rejects(
    run(session(), noop),
    (e: Error) =>
      /启动探测失败.*ENOENT/.test(e.message) &&
      !e.message.includes('私有路径') &&
      !e.message.includes(binary)
  )
  deps.probe = probe
  assert.equal((await run(session(), noop)).binary, binary)
  assert.equal(stats.calls, 1)
})
test('移动失败显示阶段和安全错误码，恢复原目录且不重放非占用错误', async (t) => {
  const { deps, root, target, binary } = await fixture(t)
  await mkdir(join(target, 'bin'), { recursive: true, mode: 0o700 })
  await writeFile(binary, 'original')
  let moves = 0
  deps.move = async (source, dest) => {
    if (++moves === 2) throw Object.assign(Error('私有目录 ' + root), { code: 'EIO' })
    await rename(source, dest)
  }
  await assert.rejects(
    makePreparer(deps)(session(), noop),
    (e: Error) => /移动安装目录失败.*EIO/.test(e.message) && !e.message.includes(root)
  )
  assert.equal(moves, 3)
  assert.equal(await readFile(binary, 'utf8'), 'original')
  assert.deepEqual(await readdir(root), [CODEX_VERSION + '-' + platform])
})
test('文件占用等待期间取消，仍恢复备份并清理暂存', async (t) => {
  const { deps, root, target, binary } = await fixture(t)
  const stop = new AbortController()
  await mkdir(join(target, 'bin'), { recursive: true, mode: 0o700 })
  await writeFile(binary, 'original')
  let moves = 0
  deps.move = async (source, dest) => {
    if (++moves === 2) {
      setTimeout(() => stop.abort(), 5)
      throw Object.assign(Error('busy'), { code: 'EBUSY' })
    }
    await rename(source, dest)
  }
  await assert.rejects(makePreparer(deps)(stop.signal, noop), { name: 'AbortError' })
  assert.equal(moves, 3)
  assert.equal(await readFile(binary, 'utf8'), 'original')
  assert.deepEqual(await readdir(root), [CODEX_VERSION + '-' + platform])
})
test('无法识别的异常即使含中文也只显示阶段，不透传内容或未知码', async (t) => {
  const { deps } = await fixture(t)
  for (const error of [Error('私有数据'), Object.assign(Error('私有数据'), { code: 'SECRET_CODE' })]) {
    deps.download = async () => {
      throw error
    }
    await assert.rejects(
      makePreparer(deps)(session(), noop),
      (e: Error) => e.message.includes('下载安装包') && !/私有数据|SECRET_CODE/.test(e.message)
    )
  }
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
