// C8 运行环境管理器集成独立验收：通过 Controller 的 Services.cli 注入全部夹具，
// 清单、存储与安装均为合成数据，不访问网络、真实用户目录或生产配置。
// 执行入口用 process.execPath 模拟（source system，不真正运行被管程序）。
import { strict as assert } from 'node:assert'
import { generateKeyPairSync } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { Controller, type Services } from '../src/core/controller.ts'
import { CODEX_VERSION } from '../src/core/releases.ts'
import { RuntimeError } from '../src/core/runtime-io.ts'
import { processError, probeError } from '../src/core/runtime-diagnostic.ts'
import { pluginVersion } from '../src/core/version.ts'
import { signFeed, type CliRelease } from '../src/cli/feed.ts'
import { versions } from '../src/cli/versions.ts'
import { logins } from '../src/cli/probe.ts'
import type { Executable } from '../src/cli/active.ts'
import type { Environment } from '../src/cli/manager.ts'
import type { Action, CliId, CliPolicy, State } from '../src/protocol.ts'

const platform = process.platform + '-' + process.arch
const digest = (fill: number) => fill.toString(16).padStart(2, '0').repeat(32)
const integrity = (fill: number) => 'sha512-' + Buffer.alloc(64, fill).toString('base64')
const entryOf = (id: 'codex' | 'node' | 'opencode' | 'claude') =>
  'bin/' + id + (process.platform === 'win32' ? '.exe' : '')

// 只构造能通过清单校验的合成发布条目，全部面向当前平台（pi 为 any）。
function release(id: CliRelease['id'], version: string): CliRelease {
  const pkg =
    id === 'codex'
      ? '@openai/codex'
      : id === 'node'
        ? 'node'
        : id === 'pi'
          ? '@earendil-works/pi-coding-agent'
          : id === 'opencode'
            ? 'opencode-' +
              platform.replace('win32-', 'windows-') +
              (platform.endsWith('x64') ? '-baseline' : '')
            : '@anthropic-ai/claude-code-' + platform
  const files =
    id === 'pi'
      ? [
          { path: 'package.json', offset: 0, size: 64, sha256: digest(1) },
          { path: 'dist/bundle/cli.js', offset: 512, size: 512, sha256: digest(2) },
          { path: 'dist/bundle/index.js', offset: 1536, size: 512, sha256: digest(3) }
        ]
      : id === 'codex'
        ? [
            { path: entryOf('codex'), offset: 512, size: 1024, sha256: digest(2) },
            {
              path: entryOf('codex').replace('codex', 'codex-code-mode-host'),
              offset: 1536,
              size: 128,
              sha256: digest(4)
            },
            { path: 'codex-package.json', offset: 2048, size: 64, sha256: digest(3) }
          ]
        : [{ path: entryOf(id), offset: 0, size: 2048, sha256: digest(4) }]
  return {
    id,
    version,
    platform: id === 'pi' ? 'any' : platform,
    channel: 'stable',
    pkg,
    integrity: integrity(1),
    size: id === 'node' ? 2048 : 4096,
    files
  }
}

// 每个文件一把临时密钥，公钥经夹具注入，不使用真实发布密钥。
const feedKeys = generateKeyPairSync('ed25519')
const publicKey = feedKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const feed = (sequence: number, releases: CliRelease[]) =>
  signFeed(
    {
      schema: 1,
      sequence,
      expires: Date.now() + 3600_000,
      bridge: pluginVersion,
      releases
    },
    feedKeys.privateKey
  )

type CliSaved = {
  bridge: string
  sequence: number
  feeds: string[]
  items: Partial<Record<CliId, { current?: string; previous?: string; policy: CliPolicy }>>
}
// Services.cli 只要求 load/save/可注入项，不含运行回调。
type CliFixture = Omit<Environment, 'busy' | 'notify'>

// 内存存储夹具：记录写入次数，可制造一次落盘失败。
function store() {
  let saved: CliSaved | undefined
  let failing = 0
  const writes = { count: 0 }
  const env: CliFixture = {
    load: async () => (saved ? structuredClone(saved) : undefined),
    save: async (state) => {
      if (failing > 0) {
        failing--
        throw Error('存储暂时不可用。')
      }
      writes.count++
      saved = structuredClone(state) as CliSaved
    }
  }
  return {
    env,
    writes,
    get saved() {
      return saved
    },
    failNextWrite() {
      failing = 1
    }
  }
}

// 等待微任务级收尾（任务注销、镜像状态同步）后再发后续面板动作。
const settle = () => wait(20)

// 安装夹具：记录请求并可切换成功、失败与挂起。返回 process.execPath 模拟入口。
function acquireScript() {
  const calls: { id: string; version: string }[] = []
  const mode = { current: 'ok' as 'ok' | 'fail' | 'hang' }
  const acquire = async (r: CliRelease, signal: AbortSignal): Promise<Executable> => {
    calls.push({ id: r.id, version: r.version })
    if (mode.current === 'fail') throw Error('模拟安装失败。')
    if (mode.current === 'hang')
      await new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('已中止')), { once: true })
      )
    return { binary: process.execPath, version: r.version, source: 'system' }
  }
  return { calls, mode, acquire }
}

const noNetwork = async () => {
  throw Error('测试不得访问网络')
}

function services(cli: CliFixture): Services {
  return {
    cli,
    secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
    getPrefs: async () => ({}),
    save: async () => {},
    projects: async () => [],
    focus: async () => null,
    notify: () => {}
  }
}

function work(env: CliFixture) {
  return new Controller({ binary: '' }, services(env))
}

function track(t: TestContext, c: Controller) {
  t.after(() => c.shutdown())
  return c
}

async function ok(c: Controller, action: Action) {
  const s = await c.act(action)
  assert.equal(s.error, '', action.type + ':' + s.error)
  return s
}

function item(s: State, id: CliId) {
  const row = s.cli?.items.find((r) => r.id === id)
  assert.ok(row, '面板缺少 ' + id + ' 的条目')
  return row
}

async function until(read: () => State, ready: (s: State) => boolean, what: string) {
  const deadline = Date.now() + 10000
  let s = read()
  while (Date.now() < deadline && !ready(s)) {
    await wait(10)
    s = read()
  }
  if (!ready(s))
    assert.fail(
      '等待超时：' + what + ' ' + JSON.stringify(s.cli?.items.map((r) => [r.id, r.status, r.message]))
    )
  await settle()
  s = read()
  assert.ok(ready(s), '等待结束后面板状态回退：' + what)
  return s
}

async function loopbackPort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const bound = probe.address()
  assert.ok(bound && typeof bound !== 'string')
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  return bound.port
}

test('托管探测阶段与安全错误码到达工作机面板，失败只记一次，重试后恢复', async (t) => {
  const detail = 'Codex CLI 探测超时（检查 exec-server，PROBE_TIMEOUT）。'
  let attempts = 0
  const c = track(
    t,
    work({
      ...store().env,
      fetch: noNetwork,
      acquire: async (r) => {
        if (++attempts === 1) throw new RuntimeError(detail)
        return { binary: process.execPath, version: r.version, source: 'system' }
      }
    })
  )
  await c.init('')
  await ok(c, { type: 'retryRuntime' })
  const failed = await until(
    () => c.snapshot(),
    (s) => s.runtime.status === 'error',
    '首次失败'
  )
  assert.equal(item(failed, 'codex').message, detail)
  assert.equal(failed.runtime.message, detail)
  await ok(c, { type: 'retryRuntime' })
  await until(
    () => c.snapshot(),
    (s) => s.runtime.status === 'ready',
    '重试成功'
  )
  const log = await ok(c, { type: 'diagnostics', query: { code: 'RUNTIME_FAILED' } })
  assert.equal(log.diagnostics?.total, 1)
  assert.equal(log.diagnostics?.rows[0].target, CODEX_VERSION)
  assert.equal(attempts, 2)
})

test('兼容性、启动和下载失败的安全字段从准备任务到面板与诊断保持一致', async (t) => {
  const failures = [
    probeError('windows', 'unsupported', { target: '0.177.4', windowsBuild: 14393 }),
    processError('version', { code: -1073741515, stderr: '私密内容' }),
    new RuntimeError('下载服务返回 HTTP 503。', {
      runtimeStep: 'download_connect',
      runtimeReason: 'http',
      http: 503
    }),
    new RuntimeError('下载写入失败（ENOSPC）。', {
      runtimeStep: 'download_write',
      runtimeReason: 'disk',
      systemCode: 'ENOSPC'
    })
  ]
  let i = 0
  const c = track(
    t,
    work({
      ...store().env,
      fetch: noNetwork,
      acquire: async () => {
        throw failures[i++]
      }
    })
  )
  await c.init('')
  for (const failure of failures) {
    await ok(c, { type: 'retryRuntime' })
    const s = await until(
      () => c.snapshot(),
      (s) => s.runtime.status === 'error' && s.runtime.message === failure.message,
      '工作机准备失败'
    )
    assert.equal(item(s, 'codex').message, failure.message)
    const { diagnostics } = await ok(c, { type: 'diagnostics', query: { code: 'RUNTIME_FAILED' } })
    assert.equal(diagnostics?.total, i)
    const latest = diagnostics!.rows.find((row) => row.runtimeStep === failure.details.runtimeStep)!
    assert.equal(latest.runtimeReason, failure.details.runtimeReason)
    if (i <= 2) assert.equal(latest.message, failure.message)
    if (i === 2) assert.match(latest.message, /0xC0000135.*DLL/)
    if (i === 3) assert.match(latest.message, /HTTP 503/)
    if (i === 4) assert.match(latest.message, /写入.*ENOSPC/)
    assert.doesNotMatch(JSON.stringify(latest), /私密内容|版本不符|exec-server/)
  }
})

test('新服务默认关闭：启动后全部待命，不准备任何运行环境也不写存储', async (t) => {
  const s0 = store()
  const a = acquireScript()
  let fetchCalls = 0
  const c = track(
    t,
    work({
      ...s0.env,
      key: publicKey,
      acquire: a.acquire,
      fetch: async () => {
        fetchCalls++
        return noNetwork()
      }
    })
  )
  await c.init('')
  await wait(50)
  const s = c.snapshot()
  assert.ok(s.cli)
  assert.equal(s.cli.checking, false)
  assert.equal(s.cli.message, '')
  assert.deepEqual(
    s.cli.items.map((r) => r.id),
    Object.keys(versions)
  )
  for (const row of s.cli.items) {
    assert.equal(row.status, 'idle', row.id)
    assert.equal(row.policy, 'stable', row.id)
    assert.equal(row.current, undefined, row.id)
    assert.equal(row.source, undefined, row.id)
  }
  assert.equal(item(s, 'codex').version, CODEX_VERSION)
  assert.equal(item(s, 'codex').message, '使用时自动准备。')
  for (const id of ['cursor', 'dsh', 'antigravity', 'kiro'] as const) {
    assert.equal(item(s, id).manual, true, id)
    assert.ok(item(s, id).message.length > 0, id)
  }
  assert.equal(s.runtime.status, 'idle')
  assert.equal(s.runtime.source, '')
  assert.deepEqual(a.calls, [])
  assert.equal(fetchCalls, 0)
  assert.equal(s0.writes.count, 0, '首次启动不写运行环境存储')
  // 登录提示为静态指引，不触发准备也不携带本机路径。
  await ok(c, { type: 'cliAction', id: 'codex', op: 'login' })
  assert.equal(item(c.snapshot(), 'codex').message, logins.codex)
  // 手动服务的策略不允许由面板直接修改。
  const manual = await c.act({ type: 'cliPolicy', id: 'cursor', policy: 'pinned' })
  assert.match(manual.error, /暂时无法改变更新策略/)
  assert.equal(item(manual, 'cursor').policy, 'stable')
  assert.deepEqual(a.calls, [])
  assert.equal(fetchCalls, 0)
  assert.equal(s0.writes.count, 0)
})

test('核验清单后准备 Codex 成功，面板、存储与执行入口一致', async (t) => {
  const s0 = store()
  const a = acquireScript()
  const raw = feed(7, [
    release('codex', '0.178.0'),
    release('node', '24.15.0'),
    release('pi', '1.9.0'),
    release('claude', '2.1.400'),
    release('opencode', '1.20.0')
  ])
  const c = track(t, work({ ...s0.env, key: publicKey, fetch: async () => raw, acquire: a.acquire }))
  await c.init('')
  await ok(c, { type: 'cliRefresh' })
  const fed = await until(
    () => c.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === '已核验兼容清单，序号 7。',
    '清单核验完成'
  )
  assert.equal(item(fed, 'codex').version, '0.178.0')
  assert.equal(item(fed, 'node').version, '24.15.0')
  assert.equal(item(fed, 'pi').version, '1.9.0')
  assert.equal(item(fed, 'claude').version, '2.1.400')
  assert.equal(item(fed, 'opencode').version, '1.20.0')
  assert.equal(s0.writes.count, 1)
  const saved1 = s0.saved!
  assert.equal(saved1.bridge, pluginVersion)
  assert.equal(saved1.sequence, 7)
  assert.deepEqual(saved1.feeds, [raw])
  await ok(c, { type: 'cliAction', id: 'codex', op: 'prepare' })
  const ready = await until(
    () => c.snapshot(),
    (st) =>
      item(st, 'codex').status === 'ready' &&
      st.runtime.status === 'ready' &&
      st.version === 'codex-cli 0.178.0',
    'codex 就绪'
  )
  assert.deepEqual(a.calls, [{ id: 'codex', version: '0.178.0' }])
  assert.equal(item(ready, 'codex').current, '0.178.0')
  assert.equal(item(ready, 'codex').previous, undefined)
  assert.equal(item(ready, 'codex').source, 'system')
  assert.equal(ready.runtime.status, 'ready')
  assert.equal(ready.runtime.source, 'system')
  // 清单里有更新的其他服务不会被顺带准备。
  for (const id of ['pi', 'claude', 'opencode', 'node'] as const)
    assert.equal(item(ready, id).status, 'idle', id)
  const saved2 = s0.saved!
  assert.deepEqual(Object.keys(saved2.items).sort(), ['claude', 'codex', 'node', 'opencode', 'pi'])
  assert.deepEqual(saved2.items.codex, { policy: 'stable', current: '0.178.0' })
  assert.deepEqual(saved2.items.pi, { policy: 'stable' })
  assert.equal(s0.writes.count, 2)
})

test('断线或清单异常时保留已验证版本和序号', async (t) => {
  const s0 = store()
  const a = acquireScript()
  let current: string | Error = feed(7, [release('codex', '0.178.0')])
  const c = track(
    t,
    work({
      ...s0.env,
      key: publicKey,
      acquire: a.acquire,
      fetch: async () => {
        if (current instanceof Error) throw current
        return current
      }
    })
  )
  await c.init('')
  await ok(c, { type: 'cliRefresh' })
  await ok(c, { type: 'cliAction', id: 'codex', op: 'prepare' })
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').status === 'ready' && st.runtime.status === 'ready',
    '首次准备'
  )
  assert.equal(item(c.snapshot(), 'codex').current, '0.178.0')
  const afterPrepare = s0.writes.count
  // 清单服务断开：目标版本与存储序号都不变。
  current = Error('清单服务不可用。')
  await ok(c, { type: 'cliRefresh' })
  const offline = await until(
    () => c.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === '清单服务不可用。',
    '断线提示'
  )
  assert.equal(item(offline, 'codex').version, '0.178.0')
  assert.equal(s0.writes.count, afterPrepare)
  assert.equal(s0.saved!.sequence, 7)
  // 已验证版本仍可重新核验（同一版本重装成功）。
  await ok(c, { type: 'cliAction', id: 'codex', op: 'check' })
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').status === 'ready' && st.runtime.status === 'ready',
    '重核验'
  )
  assert.deepEqual(a.calls.at(-1), { id: 'codex', version: '0.178.0' })
  const afterCheck = s0.writes.count
  // 同一序号的清单内容变化被拒绝。
  current = feed(7, [release('codex', '0.199.0')])
  await ok(c, { type: 'cliRefresh' })
  const replay = await until(
    () => c.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === '同一序号的清单发生变化。',
    '同序号变化提示'
  )
  assert.equal(item(replay, 'codex').version, '0.178.0')
  assert.equal(s0.writes.count, afterCheck)
  assert.equal(s0.saved!.sequence, 7)
  // 回退序号被拒绝。
  current = feed(6, [release('codex', '0.177.4')])
  await ok(c, { type: 'cliRefresh' })
  const older = await until(
    () => c.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === 'CLI 清单序号低于已安装版本。',
    '回退序号提示'
  )
  assert.equal(item(older, 'codex').version, '0.178.0')
  assert.equal(s0.writes.count, afterCheck)
  assert.equal(s0.saved!.sequence, 7)
})

test('升级失败或取消都回退到已验证版本', async (t) => {
  const s0 = store()
  const a = acquireScript()
  let current: string | Error = feed(7, [release('codex', '0.178.0')])
  const raw7 = current
  const c = track(
    t,
    work({
      ...s0.env,
      key: publicKey,
      acquire: a.acquire,
      fetch: async () => {
        if (current instanceof Error) throw current
        return current
      }
    })
  )
  await c.init('')
  await ok(c, { type: 'cliRefresh' })
  await ok(c, { type: 'cliAction', id: 'codex', op: 'prepare' })
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').status === 'ready' && st.runtime.status === 'ready',
    '首次准备'
  )
  assert.equal(item(c.snapshot(), 'codex').current, '0.178.0')
  // 清单推送新版本，安装失败：自动升级保留旧版。
  a.mode.current = 'fail'
  current = feed(8, [release('codex', '0.179.0')])
  await ok(c, { type: 'cliRefresh' })
  const failed = await until(
    () => c.snapshot(),
    (st) =>
      item(st, 'codex').status === 'ready' &&
      item(st, 'codex').message === '模拟安装失败。已保留上次可用版本。',
    '升级失败保留旧版'
  )
  assert.equal(item(failed, 'codex').current, '0.178.0')
  assert.equal(item(failed, 'codex').previous, undefined)
  assert.equal(item(failed, 'codex').policy, 'stable')
  assert.equal(failed.version, 'codex-cli 0.178.0')
  assert.equal(failed.runtime.status, 'ready')
  assert.equal(failed.runtime.source, 'system')
  // 按主控定案：version 指示目标版本，current 才是实际在用版本；失败消息已说明保留旧版。
  assert.equal(item(failed, 'codex').version, '0.179.0')
  const afterFail = s0.writes.count
  // 手动重试同样失败，不落盘。
  await c.act({ type: 'cliAction', id: 'codex', op: 'prepare' })
  await until(
    () => c.snapshot(),
    (st) =>
      item(st, 'codex').status === 'ready' &&
      item(st, 'codex').message === '模拟安装失败。已保留上次可用版本。',
    '手动重试失败'
  )
  assert.equal(s0.writes.count, afterFail)
  // 新版本推送后取消挂起的升级：同样保留旧版。
  a.mode.current = 'hang'
  current = feed(9, [release('codex', '0.180.0')])
  const raw9 = current
  await ok(c, { type: 'cliRefresh' })
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').status === 'checking',
    '升级挂起'
  )
  await ok(c, { type: 'cliAction', id: 'codex', op: 'cancel' })
  const cancelled = await until(
    () => c.snapshot(),
    (st) =>
      item(st, 'codex').status === 'ready' &&
      item(st, 'codex').message === '操作已取消。已保留上次可用版本。',
    '取消后保留旧版'
  )
  assert.equal(item(cancelled, 'codex').current, '0.178.0')
  assert.equal(item(cancelled, 'codex').previous, undefined)
  assert.equal(cancelled.version, 'codex-cli 0.178.0')
  assert.equal(s0.writes.count, afterFail + 1)
  const saved = s0.saved!
  assert.equal(saved.sequence, 9)
  // 清单缓存只保留最新清单和已验证版本所在的清单。
  assert.deepEqual(saved.feeds, [raw9, raw7])
  assert.deepEqual(saved.items.codex, { policy: 'stable', current: '0.178.0' })
})

test('策略固定版本，beta 渠道仅在显式选择后生效，存储失败回滚', async (t) => {
  const s0 = store()
  const a = acquireScript()
  let current: string | Error = feed(7, [release('codex', '0.178.0')])
  const c = track(
    t,
    work({
      ...s0.env,
      key: publicKey,
      acquire: a.acquire,
      fetch: async () => {
        if (current instanceof Error) throw current
        return current
      }
    })
  )
  await c.init('')
  await ok(c, { type: 'cliRefresh' })
  await ok(c, { type: 'cliAction', id: 'codex', op: 'prepare' })
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').status === 'ready' && st.runtime.status === 'ready',
    '首次准备'
  )
  // 固定后推送 beta 版不切换。
  await ok(c, { type: 'cliPolicy', id: 'codex', policy: 'pinned' })
  assert.equal(item(c.snapshot(), 'codex').policy, 'pinned')
  assert.equal(item(c.snapshot(), 'codex').version, '0.178.0')
  current = feed(8, [release('codex', '0.178.0'), { ...release('codex', '0.179.0'), channel: 'beta' }])
  await ok(c, { type: 'cliRefresh' })
  const pinned = await until(
    () => c.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === '已核验兼容清单，序号 8。',
    '固定后清单'
  )
  assert.equal(item(pinned, 'codex').version, '0.178.0')
  assert.equal(a.calls.length, 1)
  // 切到 beta 才会接收 beta 条目并自动升级。
  await ok(c, { type: 'cliPolicy', id: 'codex', policy: 'beta' })
  const beta = await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').current === '0.179.0',
    'beta 升级'
  )
  assert.deepEqual(a.calls.at(-1), { id: 'codex', version: '0.179.0' })
  assert.equal(item(beta, 'codex').previous, '0.178.0')
  assert.deepEqual(s0.saved!.items.codex, {
    policy: 'beta',
    current: '0.179.0',
    previous: '0.178.0'
  })
  // 存储失败：策略改动回滚，已验证版本不受影响。
  s0.failNextWrite()
  const failed = await c.act({ type: 'cliPolicy', id: 'codex', policy: 'pinned' })
  assert.match(failed.error, /存储暂时不可用。/)
  assert.equal(item(failed, 'codex').policy, 'beta')
  assert.equal(item(failed, 'codex').current, '0.179.0')
  assert.deepEqual(s0.saved!.items.codex.policy, 'beta')
  assert.equal(a.calls.length, 2)
  // 恢复后固定成功，且不触发重新准备。
  await ok(c, { type: 'cliPolicy', id: 'codex', policy: 'pinned' })
  assert.equal(item(c.snapshot(), 'codex').policy, 'pinned')
  assert.equal(item(c.snapshot(), 'codex').version, '0.179.0')
  assert.equal(a.calls.length, 2)
  // 非法策略值被拒绝。
  const invalid = await c.act({
    type: 'cliPolicy',
    id: 'codex',
    policy: 'auto' as unknown as CliPolicy
  })
  assert.match(invalid.error, /暂时无法改变更新策略/)
  assert.equal(item(invalid, 'codex').policy, 'pinned')
})

test('清单持久化失败时序号和目标回退，恢复后可继续升级', async (t) => {
  const s0 = store()
  const a = acquireScript()
  const raw7 = feed(7, [release('codex', '0.178.0')])
  const raw8 = feed(8, [release('codex', '0.179.0')])
  let current: string = raw7
  const c = track(
    t,
    work({
      ...s0.env,
      key: publicKey,
      acquire: a.acquire,
      fetch: async () => current
    })
  )
  await c.init('')
  await ok(c, { type: 'cliRefresh' })
  await ok(c, { type: 'cliAction', id: 'codex', op: 'prepare' })
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').status === 'ready' && st.runtime.status === 'ready',
    '首次准备'
  )
  const afterPrepare = s0.writes.count
  s0.failNextWrite()
  current = raw8
  await ok(c, { type: 'cliRefresh' })
  const failed = await until(
    () => c.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === '存储暂时不可用。',
    '清单落盘失败提示'
  )
  assert.equal(failed.error, '', '清单失败不影响面板命令')
  assert.equal(item(failed, 'codex').version, '0.178.0')
  assert.equal(s0.writes.count, afterPrepare)
  assert.equal(s0.saved!.sequence, 7)
  assert.deepEqual(s0.saved!.feeds, [raw7])
  // 恢复后同一清单重新核验成功并自动升级。
  await ok(c, { type: 'cliRefresh' })
  const retry = await until(
    () => c.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === '已核验兼容清单，序号 8。',
    '重试清单'
  )
  assert.equal(retry.error, '')
  assert.equal(s0.saved!.sequence, 8)
  assert.equal(item(retry, 'codex').version, '0.179.0')
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').current === '0.179.0',
    '恢复后升级'
  )
  assert.deepEqual(a.calls.at(-1), { id: 'codex', version: '0.179.0' })
  assert.equal(item(c.snapshot(), 'codex').previous, '0.178.0')
})

test('重启后从本地记忆恢复序号、清单和已验证版本，篡改被忽略', async (t) => {
  const s0 = store()
  const raw = feed(7, [release('codex', '0.178.0')])
  const a1 = acquireScript()
  const c1 = track(t, work({ ...s0.env, key: publicKey, fetch: async () => raw, acquire: a1.acquire }))
  await c1.init('')
  await ok(c1, { type: 'cliRefresh' })
  await ok(c1, { type: 'cliAction', id: 'codex', op: 'prepare' })
  await until(
    () => c1.snapshot(),
    (st) => item(st, 'codex').status === 'ready',
    '首次准备'
  )
  await c1.shutdown()
  // 同一存储重启：恢复序号与已验证版本，只重新核验有记录的服务。
  const a2 = acquireScript()
  const c2 = track(t, work({ ...s0.env, key: publicKey, fetch: async () => raw, acquire: a2.acquire }))
  await c2.init('')
  const restored = await until(
    () => c2.snapshot(),
    (st) =>
      item(st, 'codex').status === 'ready' &&
      st.runtime.status === 'ready' &&
      st.version === 'codex-cli 0.178.0',
    '重启后恢复就绪'
  )
  assert.deepEqual(a2.calls, [{ id: 'codex', version: '0.178.0' }])
  assert.equal(item(restored, 'codex').current, '0.178.0')
  assert.equal(item(restored, 'codex').policy, 'stable')
  assert.equal(restored.version, 'codex-cli 0.178.0')
  assert.equal(restored.runtime.status, 'ready')
  for (const id of ['pi', 'claude', 'opencode', 'node'] as const)
    assert.equal(item(restored, id).status, 'idle', id)
  // 恢复的本地序号让同一清单重放被接受。
  await ok(c2, { type: 'cliRefresh' })
  await until(
    () => c2.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === '已核验兼容清单，序号 7。',
    '重启后重放清单'
  )
  await c2.shutdown()
  // 记忆中的未知版本被忽略，不触发准备。
  s0.saved!.items.codex!.current = '9.9.9'
  const a3 = acquireScript()
  const c3 = track(t, work({ ...s0.env, key: publicKey, fetch: async () => raw, acquire: a3.acquire }))
  await c3.init('')
  await wait(50)
  const tampered = c3.snapshot()
  assert.equal(item(tampered, 'codex').status, 'idle')
  assert.equal(item(tampered, 'codex').current, undefined)
  assert.deepEqual(a3.calls, [])
  await c3.shutdown()
  // 桥本号不匹配时丢弃全部记忆，重新核验后按内置版本继续。
  s0.saved!.bridge = '0.0.1'
  const a4 = acquireScript()
  const raw9 = feed(9, [release('codex', '0.180.0')])
  const c4 = track(t, work({ ...s0.env, key: publicKey, fetch: async () => raw9, acquire: a4.acquire }))
  await c4.init('')
  assert.equal(item(c4.snapshot(), 'codex').status, 'idle')
  await ok(c4, { type: 'cliRefresh' })
  const fresh = await until(
    () => c4.snapshot(),
    (st) => !st.cli!.checking && st.cli!.message === '已核验兼容清单，序号 9。',
    '丢弃记忆后重新核验'
  )
  assert.equal(item(fresh, 'codex').version, '0.180.0')
  assert.equal(item(fresh, 'codex').current, undefined)
  assert.deepEqual(a4.calls, [])
})

test('中心未启动时读取模型直接拒绝，不触发准备也不写存储', async (t) => {
  const s0 = store()
  const a = acquireScript()
  const c = track(t, work({ ...s0.env, key: publicKey, acquire: a.acquire, fetch: noNetwork }))
  await c.init('')
  const refused = await c.act({ type: 'hostModels', agent: 'codex' })
  assert.match(refused.error, /请先启动中心并选择智能体。/)
  assert.equal(item(refused, 'codex').status, 'idle')
  assert.deepEqual(a.calls, [], '未启动中心不得提前准备服务')
  assert.equal(s0.writes.count, 0)
  const again = await c.act({ type: 'hostModels', agent: 'codex' })
  assert.match(again.error, /请先启动中心并选择智能体。/)
  assert.deepEqual(a.calls, [])
  assert.equal(s0.writes.count, 0)
  await settle()
  assert.equal(item(c.snapshot(), 'codex').status, 'idle')
})

test('关闭后不再写入存储，任何面板动作都被拒绝', async (t) => {
  const s0 = store()
  const a = acquireScript()
  const raw = feed(7, [release('codex', '0.178.0')])
  const c = track(t, work({ ...s0.env, key: publicKey, fetch: async () => raw, acquire: a.acquire }))
  await c.init('')
  await ok(c, { type: 'cliRefresh' })
  await ok(c, { type: 'cliAction', id: 'codex', op: 'prepare' })
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').status === 'ready' && st.runtime.status === 'ready',
    '首次准备'
  )
  const writesBefore = s0.writes.count
  const savedBefore = structuredClone(s0.saved)
  await c.shutdown()
  for (const action of [
    { type: 'cliRefresh' },
    { type: 'cliAction', id: 'codex', op: 'prepare' },
    { type: 'cliAction', id: 'codex', op: 'cancel' },
    { type: 'cliPolicy', id: 'codex', policy: 'pinned' },
    { type: 'retryRuntime' }
  ] as Action[]) {
    const s = await c.act(action)
    assert.match(s.error, /插件正在停止。/, action.type)
  }
  assert.equal(s0.writes.count, writesBefore)
  assert.deepEqual(s0.saved, savedBefore)
})

test('关闭时中止未完成的准备且不落盘', async (t) => {
  const s0 = store()
  const a = acquireScript()
  a.mode.current = 'hang'
  const c = track(t, work({ ...s0.env, key: publicKey, acquire: a.acquire, fetch: noNetwork }))
  await c.init('')
  void c.act({ type: 'cliAction', id: 'codex', op: 'prepare' })
  await until(
    () => c.snapshot(),
    (st) => item(st, 'codex').status === 'checking',
    '准备挂起'
  )
  await c.shutdown()
  const s = c.snapshot()
  assert.equal(item(s, 'codex').status, 'idle')
  assert.equal(item(s, 'codex').message, '操作已取消。')
  assert.equal(item(s, 'codex').current, undefined)
  assert.equal(a.calls.length, 1)
  assert.equal(s0.writes.count, 0)
  assert.equal(s0.saved, undefined)
})

function memory(): Services {
  const data = new Map<string, string>()
  let saved: Parameters<Services['save']>[0] | undefined
  return {
    secrets: {
      get: async (k) => data.get(k) ?? null,
      set: async (k, v) => {
        data.set(k, v)
      },
      delete: async (k) => {
        data.delete(k)
      }
    },
    getPrefs: async () => structuredClone(saved ?? {}),
    save: async (prefs) => {
      saved = structuredClone(prefs)
    },
    projects: async () => [],
    focus: async () => null,
    notify: () => {}
  }
}

test('Codex 准备失败仍能启动中心并完成基础配对', { timeout: 20000 }, async (t) => {
  const s0 = store()
  const a = acquireScript()
  a.mode.current = 'fail'
  const host = track(t, work({ ...s0.env, key: publicKey, acquire: a.acquire, fetch: noNetwork }))
  const peer = track(t, new Controller({ binary: process.execPath }, memory()))
  await host.init('')
  await peer.init('test')
  await host.act({ type: 'cliAction', id: 'codex', op: 'prepare' })
  const broken = await until(
    () => host.snapshot(),
    (st) => item(st, 'codex').status === 'error' && st.runtime.status === 'error',
    'codex 准备失败'
  )
  assert.equal(broken.runtime.source, '')
  assert.equal(item(broken, 'codex').message, '模拟安装失败。')
  // 执行器失败不阻塞作为中心启动。
  const port = await loopbackPort()
  await ok(host, { type: 'startHost', address: '127.0.0.1', port, name: '中心', autoStart: false })
  const { invitation } = (await ok(host, { type: 'invite' })).host
  await ok(peer, { type: 'pair', invitation, name: '工作机' })
  await until(
    () => host.snapshot(),
    (st) => st.host.pending.length > 0,
    '配对待确认'
  )
  const { id, code } = host.snapshot().host.pending[0]
  assert.equal(peer.snapshot().client.code, code)
  await ok(host, { type: 'decide', id, accept: true })
  await until(
    () => peer.snapshot(),
    (st) => st.client.status === 'online',
    '基础配对上线'
  )
  assert.equal(peer.snapshot().error, '')
  const devices = host.snapshot().host.devices
  assert.equal(devices.length, 1)
  assert.equal(devices[0].online, true)
  assert.equal(host.snapshot().runtime.status, 'error', '中心运行不依赖执行器就绪')
  // 配对期间重试准备仍失败，连接不受影响。
  await host.act({ type: 'retryRuntime' })
  await until(
    () => host.snapshot(),
    (st) => item(st, 'codex').status === 'error',
    '重试仍失败'
  )
  assert.equal(peer.snapshot().client.status, 'online')
  assert.ok(a.calls.filter((r) => r.id === 'codex').length >= 2)
  await peer.shutdown()
})
