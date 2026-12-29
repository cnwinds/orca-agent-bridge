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

function fixture(t: TestContext, onExecute?: () => void) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(parent, 'device-platform-'))
  const calls: { file: string; arg: string; opts: ExecFileOptions }[] = []
  const path = process.env.PATH
  const cwd = process.cwd()
  const rules = new Map<string, Record<string, string>>()
  const fake = (
    file: string,
    args: string[],
    opts: ExecFileOptions,
    done: (err: Error | null, text: string) => void
  ) => {
    const arg = args.join(' ')
    calls.push({ file, arg, opts })
    onExecute?.()
    const output = rules.get(file)?.[arg] ?? outputs[arg]
    if (output === undefined) done(new Error('未预期调用'), '')
    else done(null, output)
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
    assert.equal(opts.timeout, 5000)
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

test('拒绝版本后缀、输出夹带内容、伪造 --listen 和缺失的 app-server', async (t) => {
  const { root, create, rules } = fixture(t)
  const file = create(root)
  for (const [arg, text] of [
    ['--version', version + '-beta.1'],
    ['--version', 'extra\n' + version],
    ['--version', version + '0'],
    ['exec-server --help', 'Usage: codex exec-server --listen-other'],
    ['app-server --help', 'Usage: codex']
  ]) {
    rules.set(file, { [arg]: text })
    await assert.rejects(probeBinary(file), /Codex CLI/)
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
