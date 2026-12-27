import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { join } from 'node:path'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { WorkTools } from '../src/antigravity/work.ts'
import { outputLauncher } from './output-launcher.ts'
import type { CommandEvent } from '../src/core/api.ts'
import type { Ask } from '../src/core/executor.ts'
import { probeCodex } from '../src/core/platform.ts'
import { isWorkOp, locateRg } from '../src/core/work-ops.ts'

const win = process.platform === 'win32'
const runtime = await probeCodex().catch(() => undefined)
const needsCLI = { skip: !runtime && '当前环境没有匹配的本机 Codex CLI', timeout: 25000 }
const sha = (text: string) => createHash('sha256').update(Buffer.from(text)).digest('hex')

type SetupOptions = { fullAccess?: boolean; rg?: string | null }

function setup(t: TestContext, options: SetupOptions = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'work-ops-')))
  const root = join(base, '项目 工作区')
  mkdirSync(root)
  const controls = { active: true, decision: undefined as boolean | undefined }
  const asks: { ask: Ask; answer: (ok: boolean) => void }[] = []
  const events: CommandEvent[] = []
  const tools = new WorkTools({
    outputLauncher: runtime && !options.fullAccess ? outputLauncher() : undefined,
    binary: runtime?.binary ?? '',
    workspace: root,
    fullAccess: options.fullAccess ?? false,
    active: () => controls.active,
    request(ask, answer) {
      asks.push({ ask, answer })
      if (controls.decision !== undefined) answer(controls.decision)
    },
    event: (e) => events.push(e),
    ...(options.rg !== undefined ? { rg: options.rg } : {})
  })
  t.after(async () => {
    tools.close()
    await rm(base, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 })
  })
  const file = (path: string) => join(root, path)
  const call = async (name: string, args: unknown) =>
    JSON.parse(await tools.run(name, args)) as Record<string, any>
  return { base, root, file, call, tools, controls, asks, events }
}

test('isWorkOp 只认六项新操作', () => {
  for (const name of ['fs.read', 'fs.list', 'search', 'fs.write', 'fs.delete', 'shell'])
    assert.equal(isWorkOp(name), true)
  for (const name of ['read_file', 'write_file', 'list_files', 'run_command', 'unknown', 1, null])
    assert.equal(isWorkOp(name), false)
})

test('fs.read 返回内容、行数、大小、摘要，并支持分段和项目路径', async (t) => {
  const { file, call } = setup(t, { fullAccess: true })
  mkdirSync(file('文档'))
  const content = '第一行\n第二行\n第三行\n'
  const absolute = file('文档/说明.txt')
  const created = await call('fs.write', { path: absolute, content, sha256: null })
  assert.deepEqual(created, { lines: 3, size: Buffer.byteLength(content) })

  const full = await call('fs.read', { path: './文档/说明.txt' })
  assert.deepEqual(full, {
    content,
    totalLines: 3,
    size: Buffer.byteLength(content),
    sha256: sha(content),
    truncated: false
  })
  assert.deepEqual(await call('fs.read', { path: absolute, start: 2, limit: 1 }), {
    content: '第二行\n',
    totalLines: 3,
    size: Buffer.byteLength(content),
    sha256: sha(content),
    truncated: true
  })
  const beyond = await call('fs.read', { path: '文档/说明.txt', start: 10 })
  assert.equal(beyond.content, '')
  assert.equal(beyond.truncated, false)
  const empty = await call('fs.write', { path: 'empty', content: '', sha256: null })
  assert.deepEqual(empty, { lines: 0, size: 0 })
  const emptyRead = await call('fs.read', { path: 'empty' })
  assert.equal(emptyRead.totalLines, 0)
  assert.equal(emptyRead.content, '')
})

test('fs.read 拒绝越界、隐藏、敏感、链接、二进制和超限文件', async (t) => {
  const { base, file, call } = setup(t, { fullAccess: true })
  writeFileSync(file('.env'), 'hidden')
  writeFileSync(file('credentials.json'), 'hidden')
  writeFileSync(file('binary'), Buffer.from([0xff]))
  writeFileSync(file('large'), Buffer.alloc(1024 * 1024 + 1, 65))
  const external = join(base, 'other.txt')
  writeFileSync(external, 'other')
  linkSync(external, file('hard'))
  symlinkSync(base, file('jump'), win ? 'junction' : 'dir')
  for (const path of ['../other.txt', external, '.env', 'credentials.json', 'jump/other.txt', 'hard']) {
    const result = await call('fs.read', { path })
    assert.equal(result.error, 'permission_denied', path)
  }
  for (const path of ['binary', 'large']) {
    const result = await call('fs.read', { path })
    assert.equal(result.error, 'invalid_file', path)
  }
  assert.equal((await call('fs.read', { path: 'missing.txt' })).error, 'file_not_found')
  assert.equal((await call('fs.read', { path: '文档' })).error, 'file_not_found')
  assert.equal((await call('fs.read', { path: 'x', start: 0 })).error, 'invalid_request')
  assert.equal((await call('fs.read', { path: 'x', limit: 0 })).error, 'invalid_request')
  assert.equal((await call('fs.read', { path: 'x', extra: 1 })).error, 'invalid_request')
  assert.equal((await call('fs.read', {})).error, 'invalid_request')
})

test('fs.list 返回条目类型、深度和截断，并跳过受保护路径', async (t) => {
  const { file, root, call } = setup(t, { fullAccess: true })
  mkdirSync(file('src/sub'), { recursive: true })
  writeFileSync(file('src/a.ts'), 'a')
  writeFileSync(file('src/sub/b.ts'), 'b')
  writeFileSync(file('top.txt'), 't')
  writeFileSync(file('.hidden'), 'h')
  writeFileSync(file('credentials.json'), 'c')
  symlinkSync(root, file('jump'), win ? 'junction' : 'dir')

  assert.deepEqual(await call('fs.list', { path: '.' }), {
    entries: [
      { path: './src', type: 'directory' },
      { path: './top.txt', type: 'file' }
    ],
    truncated: false
  })
  assert.deepEqual(await call('fs.list', { path: root, depth: 2 }), {
    entries: [
      { path: './src', type: 'directory' },
      { path: './src/a.ts', type: 'file' },
      { path: './src/sub', type: 'directory' },
      { path: './top.txt', type: 'file' }
    ],
    truncated: false
  })
  assert.deepEqual(await call('fs.list', { path: root, depth: 3 }), {
    entries: [
      { path: './src', type: 'directory' },
      { path: './src/a.ts', type: 'file' },
      { path: './src/sub', type: 'directory' },
      { path: './src/sub/b.ts', type: 'file' },
      { path: './top.txt', type: 'file' }
    ],
    truncated: false
  })
  assert.deepEqual(await call('fs.list', { path: './src' }), {
    entries: [
      { path: './src/a.ts', type: 'file' },
      { path: './src/sub', type: 'directory' }
    ],
    truncated: false
  })
  assert.equal((await call('fs.list', { path: 'missing' })).error, 'file_not_found')
  assert.equal((await call('fs.list', { path: '.hidden' })).error, 'permission_denied')
  assert.equal((await call('fs.list', { path: 'top.txt' })).error, 'invalid_request')
})

test('fs.list 条目过多时截断', async (t) => {
  const { file, call } = setup(t, { fullAccess: true })
  for (let i = 0; i < 510; i++) writeFileSync(file('f' + String(i).padStart(3, '0')), 'x')
  const result = await call('fs.list', { path: '.' })
  assert.equal(result.entries.length, 500)
  assert.equal(result.truncated, true)
})

test('fs.write 新建、摘要核对、覆盖和删除', async (t) => {
  const { file, call } = setup(t, { fullAccess: true })
  const first = await call('fs.write', { path: './note.txt', content: '原文\n', sha256: null })
  assert.deepEqual(first, { lines: 1, size: Buffer.byteLength('原文\n') })
  assert.equal(readFileSync(file('note.txt'), 'utf8'), '原文\n')
  assert.equal(
    (await call('fs.write', { path: 'note.txt', content: '覆盖', sha256: null })).error,
    'conflict'
  )
  const old = sha('原文\n')
  assert.equal(
    (await call('fs.write', { path: 'note.txt', content: '新文', sha256: '0'.repeat(64) })).error,
    'conflict'
  )
  const updated = await call('fs.write', { path: 'note.txt', content: '新文\n', sha256: old })
  assert.deepEqual(updated, { lines: 1, size: Buffer.byteLength('新文\n') })
  assert.equal(readFileSync(file('note.txt'), 'utf8'), '新文\n')
  assert.equal(
    (await call('fs.write', { path: 'absent.txt', content: 'x', sha256: old })).error,
    'conflict'
  )
  assert.equal(
    (await call('fs.write', { path: 'note.txt', content: 'x', sha256: null, extra: 1 })).error,
    'invalid_request'
  )
  assert.equal(
    (await call('fs.write', { path: 'note.txt', content: 'x', sha256: 'bad' })).error,
    'invalid_request'
  )
  assert.equal(
    (await call('fs.write', { path: '.hidden', content: 'x', sha256: null })).error,
    'permission_denied'
  )
  assert.equal(
    (await call('fs.write', { path: 'nul-content', content: '\0', sha256: null })).error,
    'invalid_request'
  )
  assert.equal(
    (await call('fs.write', { path: 'big', content: 'a'.repeat(1024 * 1024 + 1), sha256: null })).error,
    'invalid_request'
  )
  assert.equal((await call('fs.delete', { path: 'note.txt', sha256: '0'.repeat(64) })).error, 'conflict')
  assert.deepEqual(await call('fs.delete', { path: 'note.txt', sha256: sha('新文\n') }), {
    deleted: true
  })
  assert.equal(existsSync(file('note.txt')), false)
  assert.equal(
    (await call('fs.delete', { path: 'note.txt', sha256: sha('新文\n') })).error,
    'file_not_found'
  )
})

test('相隔数千行的多处修改在一次审批中分段展示', async (t) => {
  const { file, call, asks, controls } = setup(t)
  const unchanged = 'padding\n'.repeat(3500)
  const before = 'first\n' + unchanged + 'last\n'
  const content = 'new\nsecond\n' + unchanged + 'end\n'
  writeFileSync(file('large.txt'), before)
  controls.decision = true
  const result = await call('fs.write', { path: 'large.txt', content, sha256: sha(before) })
  assert.equal(result.lines, 3503)
  assert.equal(asks.length, 1)
  assert.match(
    asks[0].ask.command,
    /- first\n\+ new\n\+ second\n第 3502 行 → 第 3503 行\n- last\n\+ end/
  )
  assert.doesNotMatch(asks[0].ask.command, /padding/)
  assert.equal(readFileSync(file('large.txt'), 'utf8'), content)
})

test('逐次审批只显示差异，拒绝、取消和等待期间的修改都不能写入', async (t) => {
  const { file, call, tools, asks, controls } = setup(t)
  const pending = call('fs.write', { path: 'note.txt', content: '第一行\n', sha256: null })
  for (let i = 0; i < 100 && !asks.length; i++) await delay(10)
  assert.equal(asks[0].ask.kind, 'edit')
  assert.match(asks[0].ask.command, /新建 note\.txt/)
  assert.match(asks[0].ask.command, /\+ 第一行/)
  assert.equal(existsSync(file('note.txt')), false)
  asks[0].answer(true)
  assert.deepEqual(await pending, { lines: 1, size: Buffer.byteLength('第一行\n') })

  const update = call('fs.write', {
    path: 'note.txt',
    content: '第一行\n第二行\n',
    sha256: sha('第一行\n')
  })
  for (let i = 0; i < 100 && asks.length < 2; i++) await delay(10)
  assert.match(asks[1].ask.command, /修改 note\.txt · 第 2 行/)
  assert.match(asks[1].ask.command, /\+ 第二行/)
  assert.doesNotMatch(asks[1].ask.command, /- 第一行/)
  writeFileSync(file('note.txt'), '外部修改\n')
  asks[1].answer(true)
  assert.equal((await update).error, 'conflict')
  assert.equal(readFileSync(file('note.txt'), 'utf8'), '外部修改\n')

  controls.decision = false
  assert.equal(
    (await call('fs.write', { path: 'note.txt', content: 'x', sha256: sha('外部修改\n') })).error,
    'rejected'
  )
  controls.decision = undefined
  const waiting = call('fs.delete', { path: 'note.txt', sha256: sha('外部修改\n') })
  for (let i = 0; i < 100 && asks.length < 4; i++) await delay(10)
  assert.match(asks[3].ask.command, /删除 note\.txt/)
  tools.cancel()
  assert.equal((await waiting).error, 'cancelled')
  assert.equal(existsSync(file('note.txt')), true)

  const big = '新'.repeat(5000)
  const long = await call('fs.write', {
    path: 'note.txt',
    content: big,
    sha256: sha('外部修改\n')
  })
  assert.equal(long.error, 'invalid_request')
  assert.match(long.message, /拆分/)
  assert.equal(asks.length, 4)
  assert.equal(readFileSync(file('note.txt'), 'utf8'), '外部修改\n')
})

test('逐次审批保留换行差异并拒绝控制符', async (t) => {
  const { file, call, asks, controls } = setup(t)
  controls.decision = true
  await call('fs.write', { path: 'crlf.txt', content: 'a\nb\n', sha256: null })
  controls.decision = undefined
  const noNewline = call('fs.write', {
    path: 'crlf.txt',
    content: 'a\nb',
    sha256: sha('a\nb\n')
  })
  for (let i = 0; i < 100 && asks.length < 2; i++) await delay(10)
  assert.match(asks[1].ask.command, /末尾无换行/)
  asks[1].answer(false)
  assert.equal((await noNewline).error, 'rejected')
  const crlf = call('fs.write', {
    path: 'crlf.txt',
    content: 'a\r\nb\r\n',
    sha256: sha('a\nb\n')
  })
  for (let i = 0; i < 100 && asks.length < 3; i++) await delay(10)
  assert.match(asks[2].ask.command, /\\r/)
  asks[2].answer(true)
  assert.equal((await crlf).lines, 2)
  assert.equal(readFileSync(file('crlf.txt'), 'utf8'), 'a\r\nb\r\n')
  const before = asks.length
  const hidden = await call('fs.write', {
    path: 'crlf.txt',
    content: 'a\x01b\n',
    sha256: sha('a\r\nb\r\n')
  })
  assert.equal(hidden.error, 'invalid_request')
  assert.equal(asks.length, before)
})

for (const action of ['write', 'delete'] as const) {
  test('审批后重新核对路径祖先链接（' + action + '）', async (t) => {
    const { base, file, call, asks, controls } = setup(t)
    controls.decision = true
    mkdirSync(file('dir'))
    await call('fs.write', { path: 'dir/note.txt', content: 'old\n', sha256: null })
    controls.decision = undefined
    writeFileSync(join(base, 'note.txt'), 'old\n')
    const pending =
      action === 'write'
        ? call('fs.write', { path: 'dir/note.txt', content: 'new\n', sha256: sha('old\n') })
        : call('fs.delete', { path: 'dir/note.txt', sha256: sha('old\n') })
    for (let i = 0; i < 100 && asks.length < 2; i++) await delay(10)
    renameSync(file('dir'), file('dir-old'))
    symlinkSync(base, file('dir'), win ? 'junction' : 'dir')
    asks[1].answer(true)
    const result = await pending
    assert.equal(result.error, 'permission_denied')
    assert.equal(readFileSync(join(base, 'note.txt'), 'utf8'), 'old\n')
  })
}

test('fs.delete 逐次审批拒绝后保留文件', async (t) => {
  const { file, call, controls } = setup(t)
  controls.decision = true
  await call('fs.write', { path: 'keep.txt', content: 'keep\n', sha256: null })
  controls.decision = false
  const denied = await call('fs.delete', { path: 'keep.txt', sha256: sha('keep\n') })
  assert.equal(denied.error, 'rejected')
  assert.equal(existsSync(file('keep.txt')), true)
  assert.equal((await call('fs.delete', { path: '.', sha256: sha('') })).error, 'permission_denied')
})

for (const mode of ['auto', 'node'] as const) {
  test('search 内容、上下文、过滤和上限（' + mode + '）', async (t) => {
    const { file, call } = setup(t, { fullAccess: true, rg: mode === 'node' ? null : undefined })
    mkdirSync(file('src/sub'), { recursive: true })
    mkdirSync(file('docs'))
    writeFileSync(file('src/a.ts'), 'const foo = 1\nconst bar = 2\nfoo()\n')
    writeFileSync(file('src/b.js'), 'foo in js\n')
    writeFileSync(file('src/sub/c.ts'), 'FOO nested\nfoo nested\n')
    writeFileSync(file('docs/d.md'), 'foo doc\n')
    writeFileSync(file('binary'), Buffer.from([0xff, 0x0a, 0x66, 0x6f, 0x6f, 0x0a]))
    writeFileSync(file('.hidden'), 'foo hidden\n')
    writeFileSync(file('credentials.json'), 'foo secret\n')

    assert.deepEqual(await call('search', { pattern: 'foo' }), {
      matches: [
        { path: './docs/d.md', line: 1, text: 'foo doc' },
        { path: './src/a.ts', line: 1, text: 'const foo = 1' },
        { path: './src/a.ts', line: 3, text: 'foo()' },
        { path: './src/b.js', line: 1, text: 'foo in js' },
        { path: './src/sub/c.ts', line: 2, text: 'foo nested' }
      ],
      truncated: false
    })

    const ts = await call('search', { pattern: 'foo', glob: '*.ts' })
    assert.deepEqual(
      ts.matches.map((m: any) => m.path + ':' + m.line),
      ['./src/a.ts:1', './src/a.ts:3', './src/sub/c.ts:2']
    )

    const nested = await call('search', { pattern: 'foo', glob: 'src/**/*.ts' })
    assert.deepEqual(
      nested.matches.map((m: any) => m.path + ':' + m.line),
      ['./src/a.ts:1', './src/a.ts:3', './src/sub/c.ts:2']
    )

    assert.deepEqual(await call('search', { glob: '*.js' }), {
      matches: [{ path: './src/b.js' }],
      truncated: false
    })

    assert.deepEqual(await call('search', { pattern: 'bar', path: 'src/a.ts', context: 1 }), {
      matches: [
        { path: './src/a.ts', line: 1, text: 'const foo = 1', context: true },
        { path: './src/a.ts', line: 2, text: 'const bar = 2' },
        { path: './src/a.ts', line: 3, text: 'foo()', context: true }
      ],
      truncated: false
    })

    const limited = await call('search', { pattern: 'foo', limit: 2 })
    assert.equal(limited.matches.length, 2)
    assert.equal(limited.truncated, true)

    const insensitive = await call('search', { pattern: 'FOO', ignoreCase: true, path: 'src/sub' })
    assert.deepEqual(
      insensitive.matches.map((m: any) => m.path + ':' + m.line),
      ['./src/sub/c.ts:1', './src/sub/c.ts:2']
    )

    const literal = await call('search', { pattern: 'foo(', literal: true, path: 'src/a.ts' })
    assert.deepEqual(literal.matches, [{ path: './src/a.ts', line: 3, text: 'foo()' }])

    const multiline = await call('search', {
      pattern: 'const foo = 1\\nconst bar',
      multiline: true,
      path: 'src/a.ts'
    })
    assert.deepEqual(multiline.matches, [
      { path: './src/a.ts', line: 1, text: 'const foo = 1\nconst bar' }
    ])

    const typed = await call('search', { pattern: 'foo', type: 'ts' })
    assert.deepEqual(
      typed.matches.map((m: any) => m.path + ':' + m.line),
      ['./src/a.ts:1', './src/a.ts:3', './src/sub/c.ts:2']
    )

    const subdir = await call('search', { pattern: 'foo', path: 'src' })
    assert.deepEqual(
      subdir.matches.map((m: any) => m.path + ':' + m.line),
      ['./src/a.ts:1', './src/a.ts:3', './src/b.js:1', './src/sub/c.ts:2']
    )
  })
}

test('search 拒绝错误参数、越界和恶意正则', async (t) => {
  const { file, call } = setup(t, { fullAccess: true, rg: null })
  writeFileSync(file('a.txt'), 'foo\n')
  assert.equal((await call('search', {})).error, 'invalid_request')
  assert.equal((await call('search', { pattern: '' })).error, 'invalid_request')
  assert.equal((await call('search', { glob: '' })).error, 'invalid_request')
  assert.equal((await call('search', { pattern: '[' })).error, 'invalid_request')
  assert.equal((await call('search', { pattern: 'foo(', literal: false })).error, 'invalid_request')
  assert.equal((await call('search', { pattern: '(a+)+$' })).error, 'invalid_request')
  assert.equal((await call('search', { pattern: '(foo|bar)+' })).error, 'invalid_request')
  assert.equal((await call('search', { pattern: 'foo', path: 'missing' })).error, 'file_not_found')
  assert.equal((await call('search', { pattern: 'foo', path: '.hidden' })).error, 'permission_denied')
  assert.equal((await call('search', { pattern: 'foo', path: '../x' })).error, 'permission_denied')
  assert.equal((await call('search', { pattern: 'foo', limit: 0 })).error, 'invalid_request')
  assert.equal((await call('search', { pattern: 'foo', context: -1 })).error, 'invalid_request')
  assert.equal((await call('search', { pattern: 'a*a*a*a*a*a*a*b' })).error, 'invalid_request')
  assert.deepEqual(await call('search', { pattern: 'f.o+' }), {
    matches: [{ path: './a.txt', line: 1, text: 'foo' }],
    truncated: false
  })
})

test('search 按总字节数限长', async (t) => {
  const { file, call } = setup(t, { fullAccess: true, rg: null })
  writeFileSync(file('many.txt'), ('x'.repeat(800) + '\n').repeat(600))
  const result = await call('search', { pattern: 'x', limit: 2000 })
  assert.equal(result.truncated, true)
  assert.ok(result.matches.length > 0 && result.matches.length < 600)
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 256 * 1024)
})

test('locateRg 只在 Codex 二进制附近查找', async (t) => {
  const { base } = setup(t, { fullAccess: true })
  assert.equal(locateRg(''), null)
  assert.equal(locateRg(join(base, 'bin', 'codex')), null)
})

test('shell 在子目录安全执行并返回结构化结果', needsCLI, async (t) => {
  const { file, call } = setup(t, { fullAccess: true })
  mkdirSync(file('sub'))
  const script = win
    ? "Set-Content -Path here.txt -Value ok; Write-Output '中文输出'; exit 3"
    : "echo ok > here.txt; printf '中文输出'; exit 3"
  const result = await call('shell', { command: script, cwd: 'sub' })
  assert.equal(result.exitCode, 3)
  assert.match(result.output, /中文输出/)
  assert.equal(typeof result.durationMs, 'number')
  assert.ok(result.durationMs >= 0)
  assert.equal(readFileSync(file('sub/here.txt'), 'utf8').trim(), 'ok')
  assert.equal(existsSync(file('here.txt')), false)

  const absolute = await call('shell', {
    command: win ? 'Write-Output absolute-ok' : 'echo absolute-ok',
    cwd: file('sub')
  })
  assert.equal(absolute.exitCode, 0)
  assert.match(absolute.output, /absolute-ok/)

  assert.equal((await call('shell', { command: 'echo x', cwd: 'missing' })).error, 'file_not_found')
  assert.equal(
    (await call('shell', { command: 'echo x', cwd: 'sub/here.txt' })).error,
    'invalid_request'
  )
  assert.equal((await call('shell', { command: '' })).error, 'invalid_request')
  assert.equal((await call('shell', { command: 'echo x', extra: 1 })).error, 'invalid_request')
})

test('shell 等待审批时不消耗命令执行时间，批准后仍能超时停止', needsCLI, async (t) => {
  const { call, asks, events } = setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const running = call('shell', {
    command: win ? 'Start-Sleep -Seconds 10' : 'sleep 10',
    timeoutMs: 5000
  })
  for (let i = 0; i < 200 && !asks.length; i++) await delay(25)
  assert.equal(asks.length, 1)
  t.mock.timers.tick(80_000)
  assert.equal(events.at(-1)?.status, 'inProgress')
  asks[0].answer(true)
  t.mock.timers.tick(5001)
  const result = await running
  assert.equal(result.error, 'failed')
  assert.match(result.message, /超时/)
  t.mock.timers.reset()
})

test('shell 逐次审批、拒绝和超时', needsCLI, async (t) => {
  const { call, controls, events } = setup(t)
  controls.decision = false
  const denied = await call('shell', { command: win ? 'Write-Output denied' : 'echo denied' })
  assert.equal(denied.error, 'rejected')
  assert.equal(events.at(-1)?.status, 'declined')
  controls.decision = true
  const ok = await call('shell', { command: win ? 'Write-Output allowed' : 'echo allowed' })
  assert.equal(ok.exitCode, 0)
  assert.match(ok.output, /allowed/)

  const slow = setup(t, { fullAccess: true })
  const timeout = await slow.call('shell', {
    command: win ? 'Start-Sleep -Seconds 5' : 'sleep 5',
    timeoutMs: 300
  })
  assert.equal(timeout.error, 'failed')
  assert.match(timeout.message, /超时/)
})

test('search 显式文件路径拒绝非文本', async (t) => {
  const { file, call } = setup(t, { fullAccess: true, rg: null })
  writeFileSync(file('binary'), Buffer.from([0xff, 0x0a]))
  writeFileSync(file('text.txt'), 'ok\n')
  assert.equal((await call('search', { pattern: 'ok', path: 'binary' })).error, 'invalid_file')
  assert.deepEqual(await call('search', { pattern: 'ok', path: 'text.txt' }), {
    matches: [{ path: './text.txt', line: 1, text: 'ok' }],
    truncated: false
  })
})

test('新操作在繁忙或关闭后返回 JSON 错误', async (t) => {
  const { call, tools, asks } = setup(t)
  const pending = call('fs.write', { path: 'note.txt', content: 'x', sha256: null })
  for (let i = 0; i < 100 && !asks.length; i++) await delay(10)
  const busy = await call('fs.read', { path: 'note.txt' })
  assert.equal(busy.error, 'failed')
  asks[0].answer(true)
  await pending
  tools.close()
  const closed = await call('fs.read', { path: 'note.txt' })
  assert.equal(closed.error, 'cancelled')
})

test('受限模式的 shell 在子目录执行', needsCLI, async (t) => {
  const { file, call, controls, asks } = setup(t)
  mkdirSync(file('sub'))
  controls.decision = true
  const result = await call('shell', {
    command: win ? 'Write-Output sub-ok' : 'echo sub-ok',
    cwd: 'sub'
  })
  assert.equal(result.exitCode, 0)
  assert.match(result.output, /sub-ok/)
  assert.ok(asks[0].ask.cwd.endsWith('sub'))
})
