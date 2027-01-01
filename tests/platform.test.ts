import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import childProcess, { type ExecFileOptions } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { CODEX_VERSION } from '../src/core/releases.ts'
import { probeBinary, probeCodex, cleanEnv, toolEnv } from '../src/core/platform.ts'

const win = process.platform === 'win32'
const exe = win ? 'codex.exe' : 'codex'
const host = win ? 'codex-code-mode-host.exe' : 'codex-code-mode-host'
const version = 'codex-cli ' + CODEX_VERSION
const triple =
  (process.arch === 'arm64' ? 'aarch64' : 'x86_64') +
  '-' +
  (win ? 'pc-windows-msvc' : process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-musl')

function nativeHeader() {
  // 这些字节仅能通过文件头检查，不是可以运行的程序。
  const data = Buffer.alloc(96)
  if (win) {
    data.write('MZ')
    data.writeUInt32LE(64, 60)
    data.write('PE', 64)
  } else if (process.platform === 'linux') {
    data.writeUInt32BE(0x7f454c46)
    data[4] = 2
  } else data.writeUInt32BE(0xcffaedfe)
  return data
}

const outputs: Record<string, string> = {
  '--version': version + '\n',
  'exec-server --help': 'Usage: codex exec-server [OPTIONS]\n   --listen <URL>\n',
  'app-server --help': 'Usage: codex app-server [OPTIONS]\n'
}

type FakeReply = string | Error | { error: Error; stdout?: string }

function childError(message: string, fields: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), fields)
}

function safeFailure(err: Error, marker: string, root: string, file: string) {
  assert.match(err.message, /Codex CLI/)
  assert.ok(!err.message.includes(marker), '错误不应包含异常或输出文本')
  assert.ok(!err.message.includes(root), '错误不应包含隔离目录')
  assert.ok(!err.message.includes(file), '错误不应包含程序路径')
}

function fixture(
  t: TestContext,
  onExecute?: (call: { file: string; arg: string; opts: ExecFileOptions }) => void
) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(parent, 'device-platform-'))
  const calls: { file: string; arg: string; opts: ExecFileOptions }[] = []
  const path = process.env.PATH
  const cwd = process.cwd()
  const rules = new Map<string, Record<string, FakeReply | FakeReply[]>>()
  const fake = (
    file: string,
    args: string[],
    opts: ExecFileOptions,
    done: (err: Error | null, text: string) => void
  ) => {
    const arg = args.join(' ')
    const call = { file, arg, opts }
    calls.push(call)
    onExecute?.(call)
    const rule = rules.get(file)?.[arg]
    let reply: FakeReply | undefined
    if (Array.isArray(rule)) reply = rule.length > 1 ? rule.shift() : rule[0]
    else reply = rule
    if (reply === undefined) reply = outputs[arg]
    if (reply === undefined) done(new Error('未预期调用'), '')
    else if (typeof reply === 'string') done(null, reply)
    else if (reply instanceof Error) done(reply, '')
    else done(reply.error, reply.stdout ?? '')
  }
  t.mock.method(childProcess, 'execFile', fake)
  t.after(() => {
    process.chdir(cwd)
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
    assert.equal(dirname(realpathSync.native(root)), parent)
    rmSync(root, { recursive: true, force: true })
  })
  function create(dir: string, contents: string | Buffer = nativeHeader(), name = exe) {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, name)
    writeFileSync(file, contents, { mode: 0o700 })
    if (name === exe) writeFileSync(join(dir, host), nativeHeader(), { mode: 0o700 })
    return file
  }
  return { root, calls, rules, create }
}

test('隔离目录只运行版本和帮助探测，完成后立即清理', async (t) => {
  const { root, create, calls } = fixture(t)
  const file = create(root)
  assert.deepEqual(await probeBinary(file), { binary: file, version })
  assert.deepEqual(
    calls.map((c) => c.arg),
    Object.keys(outputs)
  )
  for (const { file: used, opts } of calls) {
    assert.equal(used, file)
    assert.equal(opts.shell, false)
    assert.equal(opts.timeout, 30000)
    assert.equal(opts.windowsHide, true)
    const cwd = opts.cwd
    assert.ok(typeof cwd === 'string' && cwd !== process.cwd())
    assert.equal(opts.env?.CODEX_HOME, cwd)
    assert.equal(opts.env?.HOME, cwd)
    assert.equal(opts.env?.USERPROFILE, cwd)
    assert.equal(opts.env?.PATH, '')
    assert.equal(opts.env?.OPENAI_API_KEY, undefined)
    assert.equal(opts.env?.NODE_OPTIONS, undefined)
    assert.equal(existsSync(cwd), false)
  }
  // 三次命令共用同一个总时限信号。
  assert.ok(calls[0].opts.signal)
  assert.equal(calls[0].opts.signal, calls[1].opts.signal)
  assert.equal(calls[1].opts.signal, calls[2].opts.signal)
})

test('系统安装缺少同目录的 code mode host 或文件无效时跳过，继续寻找完整安装', async (t) => {
  const { root, create, calls } = fixture(t)
  const first = join(root, 'first')
  const last = join(root, 'last')
  const broken = create(first)
  const wanted = create(last)
  process.env.PATH = [first, last].join(delimiter)
  rmSync(join(first, host))
  assert.equal((await probeCodex()).binary, wanted)
  create(first, 'invalid', host)
  await assert.rejects(probeBinary(broken), /Codex CLI/)
  assert.ok(calls.every((c) => c.file === wanted))
})

test('拒绝版本后缀、输出夹带内容、伪造 --listen 和缺失的 app-server，不重试也不泄露输出', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-output'
  const cases: [string, string, number][] = [
    ['--version', version + '-beta.1' + marker, 1],
    ['--version', 'extra\n' + version, 1],
    ['--version', version + '0', 1],
    ['exec-server --help', 'Usage: codex exec-server --listen-other', 2],
    ['app-server --help', 'Usage: codex', 3]
  ]
  for (const [arg, text, expected] of cases) {
    rules.set(file, { [arg]: text })
    const before = calls.length
    await assert.rejects(probeBinary(file), (err: Error) => {
      assert.match(err.message, /Codex CLI/)
      assert.ok(!err.message.includes(marker))
      assert.ok(!err.message.includes(root))
      return true
    })
    assert.equal(calls.length - before, expected)
  }
})

test('禁止相对路径、网络路径、命令包装器和伪装成可执行文件的脚本', async (t) => {
  const { root, calls, create } = fixture(t)
  const file = create(root, '#!/usr/bin/env node\n' + ' '.repeat(100))
  const other = create(root, nativeHeader(), 'codex.cmd')
  const invalid = create(join(root, 'invalid'), 'MZ' + ' '.repeat(100))
  for (const value of [
    file,
    relative(process.cwd(), file),
    other,
    invalid,
    '//server/share/codex',
    'codex',
    './codex'
  ]) {
    await assert.rejects(probeBinary(value))
  }
  assert.deepEqual(calls, [])
})

test('排除项目目录、局部 .bin 与脚本，跳过旧版并继续选择匹配的原生程序', async (t) => {
  const { root, calls, rules, create } = fixture(t)
  const here = join(root, 'project')
  const bad = join(root, 'node_modules', '.bin')
  const shim = join(root, 'scripts')
  const first = join(root, 'first')
  const last = join(root, 'last')
  create(here)
  create(bad)
  create(shim, '#!/usr/bin/env node\n' + ' '.repeat(128))
  const old = create(first)
  const wanted = create(last)
  rules.set(old, { '--version': 'codex-cli 0.1.0' })
  process.chdir(here)
  process.env.PATH = ['.', here, bad, shim, first, first, last].join(delimiter)
  assert.deepEqual(await probeCodex(), { binary: wanted, version })
  assert.deepEqual(
    calls.map((c) => c.file),
    [old, wanted, wanted, wanted]
  )
})

test('直接定位 npm 平台包，Unix 按实际链接定位，Windows 不运行 cmd 包装器', async (t) => {
  const { root, create, calls } = fixture(t)
  const bin = join(root, 'custom-prefix')
  const scope = join(win ? bin : root, 'node_modules', '@openai')
  const pkg = join(scope, 'codex')
  if (win) create(bin, '@echo off', 'codex.cmd')
  else {
    mkdirSync(bin)
    const shim = create(join(pkg, 'bin'), '#!/usr/bin/env node', 'codex.js')
    symlinkSync(shim, join(bin, exe))
  }
  const platform = 'codex-' + process.platform + '-' + process.arch
  const wanted = create(join(pkg, 'node_modules', '@openai', platform, 'vendor', triple, 'bin'))
  process.env.PATH = bin
  assert.equal((await probeCodex()).binary, wanted)
  assert.ok(calls.every((c) => c.file === wanted))
})

test('已取消的探测不再搜索 PATH 或启动子进程', async (t) => {
  const { root, create, calls } = fixture(t)
  const file = create(root)
  const signal = AbortSignal.abort()
  await assert.rejects(probeBinary(file, signal), { name: 'AbortError' })
  await assert.rejects(probeCodex(signal), { name: 'AbortError' })
  assert.deepEqual(calls, [])
})

test('运行环境剥离凭证和相对搜索目录', () => {
  const env = cleanEnv({
    Path: ['.', process.cwd(), 'relative'].join(delimiter),
    NODE_OPTIONS: 'test',
    OPENAI_API_KEY: 'test',
    CODEX_HOME: 'test'
  })
  assert.deepEqual(env, { PATH: process.cwd() })
})

test('项目命令能找到同一个 Orca 实例，不带会话凭据，也不改变原有命令的优先级', (t) => {
  const { root } = fixture(t)
  const profile = join(root, 'profile')
  const resources = join(root, 'resources')
  const bin = join(resources, 'bin')
  const input = {
    PATH: process.cwd(),
    ORCA_USER_DATA_PATH: profile,
    ORCA_APP_RESOURCES_PATH: resources,
    ORCA_TERMINAL_HANDLE: 'test',
    OPENAI_API_KEY: 'test'
  }
  // 安装目录里没有命令时不加入 PATH。
  assert.deepEqual(toolEnv(input), { PATH: process.cwd(), ORCA_USER_DATA_PATH: profile })
  mkdirSync(bin, { recursive: true })
  const both = [process.cwd(), bin].join(delimiter)
  assert.deepEqual(toolEnv(input), { PATH: both, ORCA_USER_DATA_PATH: profile })
  assert.equal(toolEnv({ ...input, PATH: both }).PATH, both)
  assert.deepEqual(toolEnv({ ...input, ORCA_USER_DATA_PATH: undefined }), { PATH: process.cwd() })
})

test('检查过程中取消会立即停止后续帮助命令和其他 PATH 候选', async (t) => {
  const controller = new AbortController()
  const { root, create, calls } = fixture(t, () => controller.abort())
  const first = join(root, 'first'),
    second = join(root, 'second')
  create(first)
  create(second)
  process.env.PATH = [first, second].join(delimiter)
  await assert.rejects(probeCodex(controller.signal), { name: 'AbortError' })
  assert.deepEqual(
    calls.map((v) => v.arg),
    ['--version']
  )
  assert.equal(calls[0].opts.signal?.aborted, true)
  assert.ok(!existsSync(String(calls[0].opts.cwd)))
})

test('整轮时限到达后更换隔离目录和信号，保留超时发生的阶段', async (t) => {
  const rounds: AbortController[] = []
  const { root, create, calls } = fixture(t, ({ arg }) => {
    if (arg === 'app-server --help') rounds.at(-1)!.abort()
  })
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 30_000)
    const controller = new AbortController()
    rounds.push(controller)
    return controller.signal
  })
  let retries = 0
  await assert.rejects(
    probeBinary(create(root), undefined, CODEX_VERSION, () => retries++),
    /app-server.*PROBE_TIMEOUT/
  )
  assert.equal(retries, 1)
  assert.equal(rounds.length, 2)
  assert.equal(calls.length, 6)
  assert.notEqual(calls[0].opts.cwd, calls[3].opts.cwd)
  assert.ok(calls.every(({ opts }) => !existsSync(String(opts.cwd))))
})

test('探测超时后整组重试一次并从版本命令重新开始，成功后保持隔离和清理', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const timeout = Object.assign(new Error('spawn ' + file + ' ETIMEDOUT secret-01810-timeout'), {
    code: 'ETIMEDOUT'
  })
  rules.set(file, { 'exec-server --help': [timeout, outputs['exec-server --help']] })
  assert.deepEqual(await probeBinary(file), { binary: file, version })
  assert.deepEqual(
    calls.map((c) => c.arg),
    ['--version', 'exec-server --help', '--version', 'exec-server --help', 'app-server --help']
  )
  assert.equal(calls[0].opts.signal, calls[1].opts.signal)
  assert.equal(calls[2].opts.signal, calls[3].opts.signal)
  assert.equal(calls[3].opts.signal, calls[4].opts.signal)
  for (const { opts } of calls) {
    assert.equal(opts.timeout, 30000)
    assert.equal(opts.env?.CODEX_HOME, opts.cwd)
    assert.equal(opts.env?.HOME, opts.cwd)
    assert.equal(opts.env?.PATH, '')
    assert.equal(opts.env?.OPENAI_API_KEY, undefined)
    assert.ok(!existsSync(String(opts.cwd)))
  }
})

test('探测超时耗尽后只重试一次，错误包含阶段和 ETIMEDOUT 且脱敏', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-timeout'
  const timeout = Object.assign(new Error('spawn ' + file + ' ETIMEDOUT ' + marker + ' ' + root), {
    code: 'ETIMEDOUT'
  })
  rules.set(file, { '--version': timeout })
  await assert.rejects(probeBinary(file), (err: Error) => {
    assert.match(err.message, /ETIMEDOUT/)
    assert.match(err.message, /--version|version|版本/i)
    assert.ok(!err.message.includes(marker))
    assert.ok(!err.message.includes(root))
    assert.ok(!err.message.includes(file))
    return true
  })
  assert.deepEqual(
    calls.map((c) => c.arg),
    ['--version', '--version']
  )
  for (const { opts } of calls) {
    assert.equal(opts.timeout, 30000)
    assert.equal(opts.env?.PATH, '')
    assert.ok(!existsSync(String(opts.cwd)))
  }
})

test('文件占用 EBUSY 短暂失败可重试恢复，并保持隔离清理', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const busy = Object.assign(new Error('spawn ' + file + ' EBUSY secret-01810-busy'), {
    code: 'EBUSY'
  })
  rules.set(file, { '--version': [busy, outputs['--version']] })
  assert.deepEqual(await probeBinary(file), { binary: file, version })
  assert.deepEqual(
    calls.map((c) => c.arg),
    ['--version', '--version', 'exec-server --help', 'app-server --help']
  )
  for (const { opts } of calls) {
    assert.equal(opts.timeout, 30000)
    assert.equal(opts.env?.HOME, opts.cwd)
    assert.equal(opts.env?.PATH, '')
    assert.ok(!existsSync(String(opts.cwd)))
  }
})

test('文件持续占用 EBUSY 耗尽后有限重试，错误包含阶段和 EBUSY 且脱敏', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-busy'
  const busy = Object.assign(new Error('spawn ' + file + ' EBUSY ' + marker + ' ' + root), {
    code: 'EBUSY'
  })
  rules.set(file, { 'exec-server --help': busy })
  await assert.rejects(probeBinary(file), (err: Error) => {
    assert.match(err.message, /EBUSY/)
    assert.match(err.message, /exec-server/)
    assert.ok(!err.message.includes(marker))
    assert.ok(!err.message.includes(root))
    assert.ok(!err.message.includes(file))
    return true
  })
  const attempts = calls.filter((c) => c.arg === 'exec-server --help')
  assert.equal(attempts.length, 2)
  assert.ok(calls.every((c) => c.arg === '--version' || c.arg === 'exec-server --help'))
  for (const { opts } of calls) {
    assert.equal(opts.timeout, 30000)
    assert.equal(opts.env?.PATH, '')
    assert.ok(!existsSync(String(opts.cwd)))
  }
})

test('可重试错误期间取消不会重试，错误保持取消语义', async (t) => {
  const controller = new AbortController()
  const { root, create, calls, rules } = fixture(t, () => controller.abort())
  const file = create(root)
  const timeout = Object.assign(new Error('spawn ' + file + ' ETIMEDOUT'), { code: 'ETIMEDOUT' })
  rules.set(file, { '--version': timeout })
  await assert.rejects(probeBinary(file, controller.signal), { name: 'AbortError' })
  assert.deepEqual(
    calls.map((c) => c.arg),
    ['--version']
  )
  assert.ok(!existsSync(String(calls[0].opts.cwd)))
})

test('系统 PATH 搜索使用短时限，遇到探测超时会继续寻找下一个兼容安装', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const first = join(root, 'first')
  const last = join(root, 'last')
  const broken = create(first)
  const wanted = create(last)
  const timeout = Object.assign(new Error('spawn ' + broken + ' ETIMEDOUT secret-01810-path'), {
    code: 'ETIMEDOUT'
  })
  rules.set(broken, { '--version': timeout })
  process.env.PATH = [first, last].join(delimiter)
  assert.deepEqual(await probeCodex(), { binary: wanted, version })
  const firstCalls = calls.filter((c) => c.file === broken)
  assert.equal(firstCalls.length, 1)
  assert.equal(calls.filter((c) => c.file === wanted).length, 3)
  for (const { opts } of calls) {
    assert.ok(typeof opts.timeout === 'number' && opts.timeout > 0 && opts.timeout < 30000)
    assert.ok(!existsSync(String(opts.cwd)))
  }
})

test('未列入安全名单的系统错误码和原始错误内容不会出现在探测错误中', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-code'
  const unsafe = Object.assign(new Error('spawn ' + file + ' ESECRET01810 ' + marker), {
    code: 'ESECRET01810'
  })
  rules.set(file, { '--version': unsafe })
  await assert.rejects(probeBinary(file), (err: Error) => {
    assert.match(err.message, /Codex CLI/)
    assert.ok(!err.message.includes('ESECRET01810'))
    assert.ok(!err.message.includes(marker))
    assert.ok(!err.message.includes(root))
    return true
  })
  assert.deepEqual(
    calls.map((c) => c.arg),
    ['--version']
  )
  assert.ok(!existsSync(String(calls[0].opts.cwd)))
})

test('读取版本非零退出保留阶段和退出码，不重试也不泄露异常、输出或路径', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-exit'
  const error = childError('spawn ' + file + ' ' + marker, {
    code: 101,
    signal: null,
    stdout: marker,
    stderr: marker
  })
  rules.set(file, { '--version': { error, stdout: marker + '\n' } })
  let retries = 0
  await assert.rejects(
    probeBinary(file, undefined, CODEX_VERSION, () => retries++),
    (err: Error) => {
      safeFailure(err, marker, root, file)
      assert.match(err.message, /读取版本/)
      assert.match(err.message, /退出/)
      assert.match(err.message, /101/)
      assert.ok(!/exec-server|app-server/.test(err.message))
      return true
    }
  )
  assert.equal(retries, 0)
  assert.deepEqual(
    calls.map((c) => c.arg),
    ['--version']
  )
  assert.ok(!existsSync(String(calls[0].opts.cwd)))
})

test('帮助阶段非零退出和未知错误保留阶段，不重试也不泄露异常、输出或路径', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-help'
  for (const arg of ['exec-server --help', 'app-server --help']) {
    const stage = arg.split(' ')[0]
    const expected =
      stage === 'exec-server'
        ? ['--version', 'exec-server --help']
        : ['--version', 'exec-server --help', 'app-server --help']
    const failures: [() => Error, RegExp[]][] = [
      [
        () =>
          childError('spawn ' + file + ' ' + marker, {
            code: 101,
            signal: null,
            stdout: marker,
            stderr: marker
          }),
        [/退出/, /101/]
      ],
      [() => childError('spawn ' + file + ' ' + marker), [/失败/]]
    ]
    for (const [make, checks] of failures) {
      rules.set(file, { [arg]: { error: make(), stdout: marker + '\n' } })
      let retries = 0
      const before = calls.length
      await assert.rejects(
        probeBinary(file, undefined, CODEX_VERSION, () => retries++),
        (err: Error) => {
          safeFailure(err, marker, root, file)
          assert.match(err.message, new RegExp(stage))
          for (const check of checks) assert.match(err.message, check)
          return true
        }
      )
      assert.equal(retries, 0)
      assert.deepEqual(
        calls.slice(before).map((c) => c.arg),
        expected
      )
      assert.ok(calls.slice(before).every(({ opts }) => !existsSync(String(opts.cwd))))
    }
  }
})

test(
  'Windows NTSTATUS 退出保留大写十六进制并提示 DLL 或入口，不重试也不泄露输出或路径',
  { skip: !win },
  async (t) => {
    const { root, create, calls, rules } = fixture(t)
    const file = create(root)
    const marker = 'secret-01810-status'
    const cases: [number, string, RegExp][] = [
      [0xc0000135, '0xC0000135', /DLL/],
      [-1073741515, '0xC0000135', /DLL/],
      [0xc0000139, '0xC0000139', /入口/]
    ]
    for (const [code, hex, hint] of cases) {
      const error = childError('spawn ' + file + ' ' + marker, {
        code,
        signal: null,
        stdout: marker,
        stderr: marker
      })
      rules.set(file, { '--version': { error, stdout: marker } })
      let retries = 0
      const before = calls.length
      await assert.rejects(
        probeBinary(file, undefined, CODEX_VERSION, () => retries++),
        (err: Error) => {
          safeFailure(err, marker, root, file)
          assert.match(err.message, /读取版本/)
          assert.ok(err.message.includes(hex))
          assert.ok(!err.message.includes(hex.toLowerCase()))
          assert.match(err.message, hint)
          assert.match(err.message, /退出/)
          assert.ok(!/exec-server|app-server/.test(err.message))
          return true
        }
      )
      assert.equal(retries, 0)
      assert.deepEqual(
        calls.slice(before).map((c) => c.arg),
        ['--version']
      )
      assert.ok(!existsSync(String(calls[before].opts.cwd)))
    }
  }
)

test('进程被信号终止时保留信号名，不重试也不泄露异常、输出或路径', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-signal'
  const error = childError('spawn ' + file + ' ' + marker, {
    code: null,
    signal: 'SIGTERM',
    stdout: marker,
    stderr: marker
  })
  rules.set(file, { '--version': { error, stdout: marker } })
  let retries = 0
  await assert.rejects(
    probeBinary(file, undefined, CODEX_VERSION, () => retries++),
    (err: Error) => {
      safeFailure(err, marker, root, file)
      assert.match(err.message, /读取版本/)
      assert.match(err.message, /SIGTERM/)
      assert.ok(!/exec-server|app-server/.test(err.message))
      return true
    }
  )
  assert.equal(retries, 0)
  assert.deepEqual(
    calls.map((c) => c.arg),
    ['--version']
  )
  assert.ok(!existsSync(String(calls[0].opts.cwd)))
})

test('版本输出不符有版本提示，空输出提示未返回，均不暗示帮助命令也不重试', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-output'
  const mismatch = /版本[^。]*(?:不符|不一致|不匹配)|(?:不符|不一致|不匹配)[^。]*版本/
  const cases: [string, string, RegExp, RegExp | undefined, boolean][] = [
    ['--version', 'codex-cli 0.1.0', mismatch, undefined, true],
    ['--version', '', /未返回/, /读取版本/, true],
    ['exec-server --help', '', /未返回/, /exec-server/, false]
  ]
  for (const [arg, text, expected, stage, versionStage] of cases) {
    rules.set(file, { [arg]: text })
    let retries = 0
    const before = calls.length
    await assert.rejects(
      probeBinary(file, undefined, CODEX_VERSION, () => retries++),
      (err: Error) => {
        safeFailure(err, marker, root, file)
        assert.match(err.message, expected)
        if (stage) assert.match(err.message, stage)
        if (versionStage) assert.ok(!/exec-server|app-server/.test(err.message))
        return true
      }
    )
    assert.equal(retries, 0)
    assert.deepEqual(
      calls.slice(before).map((c) => c.arg),
      arg === '--version' ? ['--version'] : ['--version', 'exec-server --help']
    )
    assert.ok(calls.slice(before).every(({ opts }) => !existsSync(String(opts.cwd))))
  }
})

test('读取版本未知错误不暗示帮助命令，不重试也不泄露异常、输出或路径', async (t) => {
  const { root, create, calls, rules } = fixture(t)
  const file = create(root)
  const marker = 'secret-01810-unknown'
  const errors = [
    childError('spawn ' + file + ' ' + marker, { stdout: marker, stderr: marker }),
    childError('spawn ' + file + ' ESECRET01810 ' + marker, {
      code: 'ESECRET01810',
      stdout: marker,
      stderr: marker
    })
  ]
  for (const error of errors) {
    rules.set(file, { '--version': { error, stdout: marker } })
    let retries = 0
    const before = calls.length
    await assert.rejects(
      probeBinary(file, undefined, CODEX_VERSION, () => retries++),
      (err: Error) => {
        safeFailure(err, marker, root, file)
        assert.match(err.message, /读取版本/)
        assert.ok(!err.message.includes('ESECRET01810'))
        assert.ok(!/exec-server|app-server/.test(err.message))
        return true
      }
    )
    assert.equal(retries, 0)
    assert.equal(calls.length, before + 1)
    assert.equal(calls[before].arg, '--version')
    assert.ok(!existsSync(String(calls[before].opts.cwd)))
  }
})
