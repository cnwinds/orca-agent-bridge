import assert from 'node:assert/strict'
import childProcess, { type ExecFileOptions } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { readOrcaAccounts } from '../src/native/orca-accounts.ts'

const id = '03ee7633-81aa-4821-8618-cdb119acea1d'
const other = '710aaed9-51e9-4eb1-a26f-e324434e2ea6'
const managed = {
  id,
  managedHomeRuntime: 'host',
  email: 'host@example.test',
  managedHomePath: 'private'
}
const system = { hasAuth: true, authKind: 'oauth', email: 'system@example.test' }

async function rejectsWith(
  promise: Promise<unknown>,
  code: string,
  details: Record<string, unknown> = {}
) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof Error)
    const fault = error as Error & { code?: unknown; details?: unknown }
    assert.equal(fault.code, code)
    assert.deepEqual(fault.details, details)
    assert.doesNotMatch(
      fault.message,
      /private|@example\.test|test profile|resources|SIGKILL|ENOENT|malformed|Command failed/i
    )
    return true
  })
}

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'orca-accounts-')))
  const resources = join(root, 'resources')
  const bin = join(resources, 'bin')
  const profile = join(root, 'test profile')
  const base = join(profile, 'codex-accounts')
  const home = join(base, id, 'home')
  const binary = join(
    bin,
    process.platform === 'win32' ? 'orca.exe' : process.platform === 'darwin' ? 'orca' : 'orca-ide'
  )
  mkdirSync(bin, { recursive: true })
  writeFileSync(binary, '')
  mkdirSync(home, { recursive: true })
  const previous = process.env
  t.after(() => {
    process.env = previous
    rmSync(root, { recursive: true, force: true })
  })
  process.env = {
    ORCA_USER_DATA_PATH: profile,
    ORCA_APP_RESOURCES_PATH: resources,
    PATH: root,
    ORCA_ENVIRONMENT: 'remote',
    ORCA_PAIRING_CODE: 'private',
    NODE_OPTIONS: 'private',
    CODEX_HOME: 'private',
    OPENAI_API_KEY: 'private'
  }
  const reply = { stdout: '', error: null as Error | null, failOnce: false }
  const script: { delay?: number; stdout?: string; error?: Error | null }[] = []
  const calls: { file: string; args: string[]; options: ExecFileOptions }[] = []
  const timeoutError = () =>
    Object.assign(Error('Command failed: private'), {
      code: null,
      signal: 'SIGKILL',
      killed: true
    })
  t.mock.method(
    childProcess,
    'execFile',
    (
      file: string,
      args: string[],
      options: ExecFileOptions,
      callback: (error: Error | null, text: string) => void
    ) => {
      calls.push({ file, args, options })
      const item = script.shift()
      if (item) {
        const timeout = options.timeout ?? 0
        if (item.delay && item.delay >= timeout) {
          setTimeout(() => callback(timeoutError(), ''), timeout)
        } else if (item.delay) {
          setTimeout(() => callback(item.error ?? null, item.stdout ?? ''), item.delay)
        } else callback(item.error ?? null, item.stdout ?? '')
        return
      }
      if (reply.failOnce) {
        reply.failOnce = false
        return callback(Error('private timeout'), '')
      }
      callback(reply.error, reply.stdout)
    }
  )
  const updatedAt = Date.now() - 2000
  function reading(accountId: string | null) {
    return {
      provider: 'codex',
      status: 'ok',
      updatedAt,
      planType: 'plus',
      usageMetadata: { readingAccount: { runtime: 'host', accountId }, credentialSource: 'private' },
      session: { usedPercent: 20, windowMinutes: 300, resetsAt: updatedAt + 60_000 },
      weekly: { usedPercent: 50, windowMinutes: 10080, resetsAt: updatedAt + 600_000 }
    }
  }
  function payload(
    codex: unknown = { accounts: [managed], activeAccountId: id },
    rateLimits: unknown = { codex: reading(id) }
  ) {
    return JSON.stringify({ ok: true, result: { codex, rateLimits } })
  }
  function read(rateLimits: unknown, codex: unknown = { accounts: [managed], activeAccountId: id }) {
    reply.stdout = JSON.stringify({
      ok: true,
      result: { codex, rateLimits, claude: 'private', cursor: 'private' }
    })
    return readOrcaAccounts()
  }
  return {
    root,
    resources,
    bin,
    profile,
    base,
    home,
    binary,
    calls,
    reply,
    script,
    timeoutError,
    payload,
    updatedAt,
    reading,
    read
  }
}

test('固定宿主 CLI、本机实例和参数，仅返回允许的字段与剩余额度', async (t) => {
  const f = fixture(t)
  const rows = await f.read(
    {
      codexTarget: { runtime: 'host' },
      codex: f.reading(id),
      inactiveCodexAccounts: [
        {
          accountId: 'codex-system-default',
          updatedAt: f.updatedAt,
          isFetching: false,
          rateLimits: { ...f.reading(null), session: null, planType: 'private' }
        }
      ]
    },
    { accounts: [managed], activeAccountId: id, systemDefault: system }
  )
  assert.deepEqual(rows, [
    { id: 'system', email: system.email, updatedAt: f.updatedAt, weekly: 50 },
    {
      id,
      email: managed.email,
      home: f.home,
      active: true,
      updatedAt: f.updatedAt,
      weekly: 50,
      session: 80,
      plan: 'plus'
    }
  ])
  assert.equal(f.calls.length, 1)
  const [{ file, args, options }] = f.calls
  assert.equal(file, f.binary)
  assert.deepEqual(args, ['account', 'list', '--json'])
  assert.equal(options.cwd, f.bin)
  assert.deepEqual(options.env, { PATH: f.bin, ORCA_USER_DATA_PATH: f.profile })
  assert.equal(options.shell, false)
  assert.equal(options.timeout, 8000)
  assert.equal(options.killSignal, 'SIGKILL')
  assert.ok(options.maxBuffer && options.maxBuffer <= 2 * 1024 * 1024)
})

test('默认登录仅查询本机 Codex，单项失败时再读完整快照，均不依赖额度', async (t) => {
  const f = fixture(t)
  const codex = { accounts: [managed], activeAccountId: id, systemDefault: { hasAuth: false } }
  const expected = [{ id, email: managed.email, home: f.home, active: true, updatedAt: 0 }]
  f.reply.stdout = JSON.stringify({ ok: true, result: codex })
  assert.deepEqual(await readOrcaAccounts('login'), expected)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].args, ['account', 'list', '--agent', 'codex', '--json'])
  assert.deepEqual(f.calls[0].options.env, { PATH: f.bin, ORCA_USER_DATA_PATH: f.profile })

  f.reply.failOnce = true
  f.reply.stdout = JSON.stringify({ ok: true, result: { codex, rateLimits: { codex: f.reading(id) } } })
  assert.deepEqual(await readOrcaAccounts('login'), expected)
  assert.deepEqual(f.calls[1].args, f.calls[0].args)
  assert.deepEqual(f.calls[2].args, ['account', 'list', '--json'])
  assert.equal(f.calls[1].options.timeout, 2000)
  assert.equal(f.calls[2].options.timeout, 8000)

  f.reply.stdout = JSON.stringify({ ok: true, result: { ...codex, accounts: [] } })
  assert.deepEqual(await readOrcaAccounts('login'), [])
  assert.equal(f.calls.length, 4)
  f.reply.error = Error('private')
  await rejectsWith(readOrcaAccounts('login'), 'ACCOUNT_READ_FAILED')
  assert.equal(f.calls.length, 6)
})

test('系统默认作为当前账号，非当前托管账号按宿主 ID 对齐，保留零额度', async (t) => {
  const f = fixture(t)
  const active = f.reading(null)
  const inactive = f.reading(id)
  inactive.session.usedPercent = 100
  inactive.weekly.usedPercent = 0
  const [a, b] = await f.read(
    {
      codex: active,
      inactiveCodexAccounts: [
        { accountId: id, updatedAt: f.updatedAt, isFetching: false, rateLimits: inactive }
      ]
    },
    { activeAccountId: null, accounts: [managed], systemDefault: system }
  )
  assert.equal(a.id, 'system')
  assert.equal(a.session, 80)
  assert.equal(b.session, 0)
  assert.equal(b.weekly, 100)
})

test('归属错误、时间失效、过期窗口、错误或缺失的快照只保留账号', async (t) => {
  const f = fixture(t)
  const ok = f.reading(id)
  const unknown = [{ id, email: managed.email, home: f.home, active: true, updatedAt: 0 }]
  for (const change of [
    f.reading(other),
    f.reading(null),
    { usageMetadata: {} },
    { usageMetadata: { readingAccount: { runtime: 'wsl', accountId: id } } },
    { usageMetadata: { ...ok.usageMetadata, apiKeyBilling: true } },
    { status: 'error' },
    { status: 'fetching' },
    { provider: 'claude' },
    { error: 'private' },
    { updatedAt: Date.now() - 16 * 60_000 },
    { updatedAt: Date.now() + 120_000 },
    { updatedAt: 'private' },
    { weekly: { ...ok.weekly, usedPercent: -1 } },
    { session: { ...ok.session, usedPercent: 101 } },
    { weekly: { ...ok.weekly, usedPercent: '0' } },
    { weekly: { ...ok.weekly, resetsAt: null } },
    { weekly: { ...ok.weekly, resetsAt: Date.now() } },
    { session: { ...ok.session, resetsAt: f.updatedAt - 1 } },
    { session: { ...ok.session, windowMinutes: 0 } },
    { weekly: null, session: null }
  ])
    assert.deepEqual(await f.read({ codex: { ...ok, ...change } }), unknown)
  assert.deepEqual(await f.read({ codexTarget: { runtime: 'wsl' }, codex: ok }), unknown)
  assert.deepEqual(await f.read(undefined), unknown)
})

test('非当前账号不接受他人额度、重复项、旧时间戳或刷新中的读数', async (t) => {
  const f = fixture(t)
  const item = { accountId: id, updatedAt: f.updatedAt, isFetching: false, rateLimits: f.reading(id) }
  for (const list of [
    [item, item],
    [{ ...item, updatedAt: 1 }],
    [{ ...item, isFetching: true }],
    [{ ...item, rateLimits: f.reading(null) }],
    [{ ...item, accountId: other }]
  ]) {
    const rows = await f.read(
      { inactiveCodexAccounts: list },
      { accounts: [managed], activeAccountId: null }
    )
    assert.deepEqual(rows, [{ id, email: managed.email, home: f.home, updatedAt: 0 }])
  }
})

test('拒绝无效账号、WSL、非 OAuth 系统身份和指向其他位置的账号目录', async (t) => {
  const f = fixture(t)
  symlinkSync(f.bin, join(f.base, other), 'junction')
  const rows = await f.read(
    { codex: f.reading(id) },
    {
      activeAccountId: id,
      accounts: [
        { ...managed, id: '../other' },
        { ...managed, id: other },
        { ...managed, managedHomeRuntime: 'wsl' },
        { ...managed, email: 'invalid' },
        { ...managed, signedOutAt: 1 }
      ],
      systemDefault: { ...system, authKind: 'api-key' }
    }
  )
  assert.deepEqual(rows, [])
  assert.deepEqual(await f.read(null, { accounts: [managed, managed] }), [])
  rmSync(f.home, { recursive: true })
  symlinkSync(f.bin, f.home, 'junction')
  assert.deepEqual(await f.read({ codex: f.reading(id) }), [])
})

test('不安全实例和目录不启动 CLI，失败时不泄露 stderr、原始 JSON 或路径', async (t) => {
  const f = fixture(t)
  const linked = join(f.root, 'linked')
  symlinkSync(f.profile, linked, 'junction')
  for (const path of ['', '.', '//remote/share', linked]) {
    process.env.ORCA_USER_DATA_PATH = path
    await rejectsWith(readOrcaAccounts(), 'ACCOUNT_READ_FAILED')
  }
  process.env.ORCA_USER_DATA_PATH = f.profile
  process.env.ORCA_APP_RESOURCES_PATH = '.'
  await rejectsWith(readOrcaAccounts(), 'ACCOUNT_READ_FAILED')
  assert.equal(f.calls.length, 0)
  process.env.ORCA_APP_RESOURCES_PATH = f.resources
  f.reply.error = null
  f.reply.stdout = 'private malformed response'
  await rejectsWith(readOrcaAccounts(), 'ACCOUNT_INVALID')
  f.reply.error = Error('private')
  f.reply.stdout = ''
  await rejectsWith(readOrcaAccounts(), 'ACCOUNT_READ_FAILED')
  assert.equal(f.calls.length, 2)
})

test('完整查询每次 8000ms，首轮慢于 6135ms 仍成功且不重试', async (t) => {
  const f = fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  f.script.push({ delay: 6135, stdout: f.payload() })
  const pending = readOrcaAccounts()
  t.mock.timers.tick(6135)
  const rows = await pending
  assert.equal(rows.length, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.calls[0].options.timeout, 8000)
  assert.equal(f.calls[0].options.killSignal, 'SIGKILL')
  assert.ok(f.calls[0].options.timeout! > 6135)
})

test('完整查询仅在确认超时后重试一次，总预算 16 秒', async (t) => {
  const f = fixture(t)
  f.script.push({ error: f.timeoutError() }, { stdout: f.payload() })
  const rows = await readOrcaAccounts()
  assert.equal(rows.length, 1)
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls[0].args, ['account', 'list', '--json'])
  assert.deepEqual(f.calls[1].args, f.calls[0].args)
  assert.equal(f.calls[0].options.timeout, 8000)
  assert.equal(f.calls[1].options.timeout, 8000)
  assert.ok(f.calls[0].options.timeout! + f.calls[1].options.timeout! <= 16000)

  f.script.push(
    { error: Object.assign(Error('private'), { code: 'ETIMEDOUT' }) },
    { stdout: f.payload() }
  )
  assert.equal((await readOrcaAccounts()).length, 1)
  assert.equal(f.calls.length, 4)
})

test('完整查询连续两次超时报 ACCOUNT_TIMEOUT，不再继续重试', async (t) => {
  const f = fixture(t)
  f.script.push({ error: f.timeoutError() }, { error: f.timeoutError() })
  await rejectsWith(readOrcaAccounts(), 'ACCOUNT_TIMEOUT', { stoppedBy: 'timeout' })
  assert.equal(f.calls.length, 2)

  f.script.push(
    { error: Object.assign(Error('private'), { code: 'ETIMEDOUT' }) },
    { error: Object.assign(Error('private'), { code: 'ETIMEDOUT' }) }
  )
  await rejectsWith(readOrcaAccounts(), 'ACCOUNT_TIMEOUT', { stoppedBy: 'timeout' })
  assert.equal(f.calls.length, 4)
})

test('永久执行失败、异常退出、外部信号和超长输出不重试，按结构分类', async (t) => {
  const f = fixture(t)
  const cases: [Error, string][] = [
    [
      Object.assign(Error('spawn private'), { code: 'ENOENT', syscall: 'spawn private' }),
      'ACCOUNT_READ_FAILED'
    ],
    [
      Object.assign(Error('Command failed: private'), { code: 3, signal: null, killed: false }),
      'ACCOUNT_READ_FAILED'
    ],
    [
      Object.assign(Error('Command failed: private'), { code: null, signal: 'SIGKILL', killed: false }),
      'ACCOUNT_READ_FAILED'
    ],
    [
      Object.assign(Error('Command failed: private'), { code: null, signal: 'SIGTERM', killed: false }),
      'ACCOUNT_READ_FAILED'
    ],
    [Error('private timeout'), 'ACCOUNT_READ_FAILED'],
    [
      Object.assign(Error('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      }),
      'ACCOUNT_INVALID'
    ]
  ]
  for (const [error, code] of cases) {
    const before = f.calls.length
    f.script.push({ error })
    await rejectsWith(readOrcaAccounts(), code)
    assert.equal(f.calls.length, before + 1)
  }
})

test('登录查询先 2000ms 单项，失败后 8000ms 完整一次，不再重试', async (t) => {
  const f = fixture(t)
  f.script.push({ error: f.timeoutError() }, { stdout: f.payload() })
  const rows = await readOrcaAccounts('login')
  assert.equal(rows.length, 1)
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls[0].args, ['account', 'list', '--agent', 'codex', '--json'])
  assert.deepEqual(f.calls[1].args, ['account', 'list', '--json'])
  assert.equal(f.calls[0].options.timeout, 2000)
  assert.equal(f.calls[1].options.timeout, 8000)
  assert.ok(f.calls[0].options.timeout! + f.calls[1].options.timeout! <= 10000)

  f.script.push({ error: f.timeoutError() }, { error: f.timeoutError() })
  await rejectsWith(readOrcaAccounts('login'), 'ACCOUNT_TIMEOUT', { stoppedBy: 'timeout' })
  assert.equal(f.calls.length, 4)
})

test('损坏、恶意或结构异常的响应报 ACCOUNT_INVALID，不重试也不回显内容', async (t) => {
  const f = fixture(t)
  const payloads = [
    '',
    'private malformed response',
    'null',
    '[]',
    JSON.stringify({ ok: false, result: { codex: { accounts: [] } } }),
    JSON.stringify({ ok: 'true', result: { codex: { accounts: [] } } }),
    JSON.stringify({ ok: true }),
    JSON.stringify({ ok: true, result: null }),
    JSON.stringify({ ok: true, result: [] }),
    JSON.stringify({ ok: true, result: { codex: null } }),
    JSON.stringify({ ok: true, result: { codex: { accounts: 'private' } } }),
    JSON.stringify({ ok: true, result: { codex: { accounts: { 0: 'private' } } } })
  ]
  for (const stdout of payloads) {
    const before = f.calls.length
    f.reply.error = null
    f.reply.stdout = stdout
    await rejectsWith(readOrcaAccounts(), 'ACCOUNT_INVALID')
    assert.equal(f.calls.length, before + 1)
  }
})
