import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, readdir, cp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import https from 'node:https'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { runtimeDirectory } from '../src/core/runtime.ts'
import { CODEX_VERSION, RELEASES } from '../src/core/releases.ts'

// 显式联网验收。仅在隔离的测试子进程里运行，确保用户专用目录没有被使用。
test('发布包首次下载、禁网重启复用和专用执行器实际会话', { timeout: 790000 }, async (t) => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'device-runtime-check-')))
  const original = { ...process.env }
  const get = https.get
  let calls = 0
  let worker
  try {
    const isolated = { USERPROFILE: temp, HOME: temp, LOCALAPPDATA: temp, APPDATA: temp, PATH: temp }
    Object.assign(process.env, isolated)
    const root = runtimeDirectory()
    const platform = process.platform + '-' + process.arch
    assert.ok(!relative(temp, root).startsWith('..') && root.startsWith(temp))
    await cp(new URL('../dist/device-bridge/', import.meta.url), join(temp, 'plugin'), {
      recursive: true
    })
    const observed = new Set()
    const activate = async () => {
      const handlers = new Map()
      worker = await import(pathToFileURL(join(temp, 'plugin', 'worker.mjs')).href)
      await worker.default({
        secrets: { get: async () => null },
        storage: { get: async () => null, set: async () => {} },
        host: { call: async () => null },
        events: { on() {} },
        panels: {
          handle: (key, fn) => handlers.set(key, fn),
          post: (name, state) => observed.add(state.runtime.status)
        }
      })
      const read = handlers.get('bridge.state')
      assert.equal((await read()).runtime.status, 'idle')
      await handlers.get('bridge.act')({ type: 'cliAction', id: 'codex', op: 'prepare' })
      for (let n = 0; n < 6600; n++) {
        const s = await read()
        if (s.runtime.status === 'error') assert.fail(s.runtime.message)
        if (s.runtime.status === 'ready') {
          assert.equal(s.runtime.source, 'managed', '需要在无系统 Codex 的环境中运行该用例。')
          assert.equal(s.version, 'codex-cli ' + CODEX_VERSION)
          return
        }
        await delay(100)
      }
      assert.fail('专用执行器准备超时')
    }
    https.get = (url, ...args) => {
      calls++
      assert.equal(
        url,
        'https://registry.npmjs.org/@openai/codex/-/codex-' + CODEX_VERSION + '-' + platform + '.tgz'
      )
      return get.call(https, url, ...args)
    }
    await activate()
    await worker.deactivate()
    assert.equal(calls, 1)
    assert.ok(observed.has('downloading'))
    const folder = CODEX_VERSION + '-' + platform
    assert.deepEqual(await readdir(root), [folder])
    t.diagnostic('完成官方包校验与解压，字节数 ' + RELEASES[platform].size)
    https.get = () => {
      calls++
      throw Error('离线测试中检测到不必要的下载')
    }
    await activate()
    await worker.deactivate()
    assert.equal(calls, 1)
    const bin = join(root, folder, 'bin')
    const host = process.platform === 'win32' ? 'codex-code-mode-host.exe' : 'codex-code-mode-host'
    const help = await promisify(execFile)(join(bin, host), ['--help'], {
      cwd: temp,
      env: { ...isolated, CODEX_HOME: temp, SystemRoot: original.SystemRoot },
      timeout: 5000,
      windowsHide: true
    })
    assert.match(help.stdout, /Usage: codex-code-mode-host(?:\.exe)?\s/)
    // Node 测试进程的标记不能传给第二个独立测试运行器。
    const env = { ...original, ORCA_TEST_EXPECT_BIN: bin }
    delete env.NODE_TEST_CONTEXT
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', '--test', 'scripts/smoke.ts'],
      {
        env,
        timeout: 110000,
        windowsHide: true
      }
    )
    assert.match(stdout, /随机标记已从工作机回传/, stderr)
    t.diagnostic('离线复用成功。专用执行器已验证真实命令、审批、文本修改与撤销。')
  } finally {
    https.get = get
    await worker?.deactivate()
    for (const k of Object.keys(process.env)) if (!(k in original)) delete process.env[k]
    Object.assign(process.env, original)
    await rm(temp, { recursive: true, force: true, maxRetries: 5 })
  }
})
