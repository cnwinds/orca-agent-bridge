import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { prepareEdit } from '../src/core/edit.ts'
import { CenterClient } from '../src/core/client.ts'
import { initialState } from '../src/protocol.ts'
import type { Link } from '../src/core/transport.ts'
import { allowedFile, commandText, LocalExecutor, type Ask } from '../src/core/executor.ts'

const dirLink = process.platform === 'win32' ? 'junction' : 'dir'
const uri = (file: string) => pathToFileURL(file).href

function project(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const base = mkdtempSync(join(parent, 'orca-guard-'))
  const root = join(base, 'work')
  const other = root + '-other'
  mkdirSync(root)
  mkdirSync(other)
  const teardown: Array<() => void> = []
  t.after(async () => {
    for (const close of teardown) close()
    assert.equal(dirname(realpathSync.native(base)), parent)
    assert.ok(basename(base).startsWith('orca-guard-'))
    await rm(base, { force: true, recursive: true, maxRetries: 8 })
  })
  function edit(path: string, before = '', after = '新内容') {
    return prepareEdit(root, { type: 'edit', id: 'test', path, before, after })
  }
  return { root, other, edit, teardown }
}

test('新建前不写盘，同名文件与已使用过的请求均不可覆盖', (t) => {
  const { root, edit } = project(t)
  const file = join(root, '测试.txt')
  const proposal = edit('测试.txt')
  assert.match(proposal.preview, /新建 测试\.txt/)
  assert.ok(!existsSync(file))
  proposal.apply()
  assert.equal(readFileSync(file, 'utf8'), '新内容')
  assert.throws(() => proposal.apply())
  assert.throws(() => edit('测试.txt'))
  const other = edit('second.txt')
  writeFileSync(join(root, 'second.txt'), '刚刚写入')
  assert.throws(() => other.apply())
  assert.equal(readFileSync(join(root, 'second.txt'), 'utf8'), '刚刚写入')
})

test('仅允许唯一局部替换，保持换行、BOM 和相邻文本', (t) => {
  const { root, edit } = project(t)
  mkdirSync(join(root, 'src'))
  const file = join(root, 'src', 'main.ts')
  const body = '\ufeff// 上一行\r\nlet value = "old"\r\n// 下一行\r\n'
  writeFileSync(file, body)
  for (const [before, after] of [
    ['//', 'new'],
    ['old', ''],
    ['old', 'old'],
    [body, 'new'],
    ['missing', 'new']
  ]) {
    assert.throws(() => edit('src/main.ts', before, after))
  }
  const change = edit('src/main.ts', 'old', '新版')
  assert.match(change.preview, /第 2 行/)
  assert.equal(readFileSync(file, 'utf8'), body)
  change.apply()
  assert.equal(readFileSync(file, 'utf8'), body.replace('old', '新版'))
  assert.throws(() => change.apply())
})

test('Codex 完全访问放开预览长度和整篇精确替换，保留文件身份、路径、唯一匹配和字节上限', (t) => {
  const { root, other } = project(t)
  const edit = (path: string, before: string, after: string) =>
    prepareEdit(root, { type: 'edit', id: 'live', path, before, after }, true)
  const file = join(root, 'note')
  const long = '字'.repeat(349525) + '!'
  assert.equal(Buffer.byteLength(long), 1024 * 1024)
  edit('note', '', long).apply()
  assert.throws(() => edit('note', '', 'overwrite'))
  assert.throws(() => edit('note', '字', 'ambiguous'))
  assert.throws(() => edit('note', '!', 'too long'))
  assert.throws(() => edit('note', long, long + '!'))
  assert.throws(() => edit('../other', '', 'outside'))
  assert.throws(() => edit('.env', '', 'sensitive'))
  symlinkSync(other, join(root, 'link'), dirLink)
  assert.throws(() => edit('link/file', '', 'outside'))
  edit('note', long, 'short').apply()
  const stale = edit('note', 'short', 'overwrite')
  writeFileSync(file, 'changed')
  assert.throws(() => stale.apply())
  assert.equal(readFileSync(file, 'utf8'), 'changed')
})

test('审批期间删除、修改、同内容替换或者移到链接目录都要重审', (t) => {
  const { root, other, edit } = project(t)
  const dir = join(root, 'src')
  mkdirSync(dir)
  const file = join(dir, 'a')
  const old = 'A B'
  const request = () => edit('src/a', 'A', 'C')
  writeFileSync(file, old)
  const first = request()
  writeFileSync(file, 'A D')
  assert.throws(() => first.apply())
  assert.equal(readFileSync(file, 'utf8'), 'A D')
  const second = request()
  unlinkSync(file)
  assert.throws(() => second.apply())
  assert.ok(!existsSync(file))
  writeFileSync(file, old)
  const third = request()
  renameSync(file, join(dir, 'old'))
  writeFileSync(file, old)
  assert.throws(() => third.apply())
  const fourth = request()
  const newFile = edit('src/new')
  renameSync(dir, join(root, 'backup'))
  writeFileSync(join(other, 'a'), old)
  symlinkSync(other, dir, dirLink)
  assert.throws(() => fourth.apply())
  assert.throws(() => newFile.apply())
  assert.equal(readFileSync(join(other, 'a'), 'utf8'), old)
  assert.ok(!existsSync(join(other, 'new')))
})

test('拒绝父目录、绝对路径、设备名、隐藏文件、敏感文件与不可见控制字符', (t) => {
  const { root, other, edit } = project(t)
  for (const name of [
    '../outside',
    '..\\outside',
    'a/../x',
    '/x',
    'C:\\x',
    '\\\\server\\share',
    'a/',
    'a:b',
    'x.',
    'x ',
    'NUL.txt',
    'COM1',
    'Aux',
    'con',
    '.env',
    '.git/config',
    'auth.json',
    'id_ed25519',
    'file.pem',
    'file.key',
    'x\u202e.txt',
    'x\0',
    'a\nb',
    'x'.repeat(513)
  ]) {
    assert.throws(() => edit(name), name)
  }
  assert.throws(() => edit(join(other, 'x')))
  assert.throws(() => edit('x', '', 'a'.repeat(3001)))
  assert.throws(() => edit('x', '', 'a\u0000b'))
  assert.throws(() => edit('x', '', '\ud800'))
  assert.throws(() => edit('\ud800.txt'))
  writeFileSync(join(root, 'emoji'), 'ok: 😄')
  assert.throws(() => edit('emoji', '\ud83d', '\ude04'))
  assert.throws(() => edit('x', '', '\u2066abc'))
  assert.ok(!existsSync(join(root, 'x')))
  assert.ok(!existsSync(join(other, 'x')))
})

test('拒绝硬链接、只读、二进制、非 UTF-8 和超过 1 MiB 的文件', (t) => {
  const { root, other, edit } = project(t)
  const file = join(root, 'a')
  const request = () => edit('a', 'A', 'B')
  for (const bytes of [
    Buffer.from('A\0X'),
    Buffer.from([65, 0xff]),
    Buffer.from('A' + 'x'.repeat(1024 * 1024))
  ]) {
    writeFileSync(file, bytes)
    assert.throws(request)
  }
  writeFileSync(file, 'A X')
  chmodSync(file, 0o444)
  try {
    assert.throws(request)
  } finally {
    chmodSync(file, 0o600)
  }
  const proposal = request()
  linkSync(file, join(other, 'backup'))
  assert.throws(request)
  assert.throws(() => proposal.apply())
  assert.equal(readFileSync(file, 'utf8'), 'A X')
})

test('工作区只接受本地文件 URI，缺失子路径也必须核对已存在的父目录', (t) => {
  const { root, other } = project(t)
  const folder = join(root, 'src')
  mkdirSync(folder)
  assert.equal(allowedFile(root, uri(root)), true)
  assert.equal(allowedFile(root, uri(join(folder, '未创建.txt'))), true)
  for (const p of [
    undefined,
    root,
    uri(other),
    uri(join(other, 'file')),
    'https://example.invalid/a',
    'file://server/share',
    uri(root) + '/bad%00name',
    uri(root) + '/%2E%2E/outside'
  ]) {
    assert.equal(allowedFile(root, p), false, String(p))
  }
  symlinkSync(other, join(root, 'link'), dirLink)
  assert.equal(allowedFile(root, uri(join(root, 'link'))), false)
  assert.equal(allowedFile(root, uri(join(root, 'link', 'missing'))), false)
})

test('读取守卫屏蔽敏感文件和多处引用的同一文件', (t) => {
  const { root, other } = project(t)
  for (const name of [
    '.env',
    '.git/config',
    '.ssh/id_rsa',
    'auth.json',
    'credentials.json',
    'a.pem',
    'id_ed25519'
  ]) {
    assert.equal(allowedFile(root, uri(join(root, name))), false, name)
  }
  writeFileSync(join(other, 'outside'), 'test')
  linkSync(join(other, 'outside'), join(root, 'alias'))
  assert.equal(allowedFile(root, uri(join(root, 'alias'))), false)
})

type Response = {
  id: number
  result?: {
    params?: Record<string, unknown>
    config?: unknown
    requirements?: unknown
    results?: { Ok?: string; Err?: unknown }[]
  }
  error?: { message: string }
}
function harness(t: TestContext, active?: () => boolean, elevated?: () => boolean) {
  const { root, other, teardown } = project(t)
  const replies = new Map<number, Response>()
  const asks: { request: Ask; answer: (ok: boolean) => void }[] = []
  const failures: string[] = []
  // 此子进程只回显校验通过的请求，绝不执行请求中的命令。
  writeFileSync(
    join(root, 'exec-server'),
    `import('node:readline').then(({ createInterface }) => {
      createInterface({input:process.stdin}).on('line',line => {
        const {id,params} = JSON.parse(line)
        const results = params.paths?.map(path=>({Ok:path}))
        console.log(JSON.stringify({id,result:{params,results,config:{secret:true},requirements:{secret:true}}}))
      })
    })`
  )
  const agent = new LocalExecutor({
    binary: process.execPath,
    workspace: root,
    fullAccess: !!active,
    active: active ?? (elevated && (() => true)),
    elevated,
    publish: (data) => {
      const r = data as Response
      replies.set(r.id, r)
    },
    request: (request, answer) => asks.push({ request, answer }),
    failed: (why) => failures.push(why)
  })
  teardown.push(() => agent.close())
  let seq = 0
  const send = (method: string, params: Record<string, unknown> = {}) => {
    const id = ++seq
    agent.receive({ method, params, id })
    return id
  }
  async function reply(id: number) {
    const deadline = Date.now() + 5000
    while (!replies.has(id) && !failures.length && Date.now() < deadline) await sleep(8)
    assert.deepEqual(failures, [])
    const message = replies.get(id)
    assert.ok(message, '未收到工具请求 ' + id + ' 的回应')
    return message
  }
  const cwd = uri(root)
  const argv = ['powershell.exe', '-Command', 'Get-Content notes.txt']
  const permissions = {
    type: 'managed',
    file_system: {
      type: 'restricted',
      entries: [{ access: 'read', path: { type: 'special', value: { kind: 'root' } } }]
    },
    network: 'restricted'
  }
  const sandbox = { cwd, workspaceRoots: [cwd], permissions, windowsSandboxLevel: 'restricted-token' }
  const run = (patch: Record<string, unknown> = {}) =>
    send('process/start', { argv, cwd, sandbox, env: { SYNTHETIC: 'private' }, ...patch })
  send('initialize')
  return { agent, root, other, asks, replies, send, reply, run, argv, sandbox, permissions }
}

test('旧中心不确认权限时不建立会话，中心要求的审批在本机拒绝，断开后清除授权', (t) => {
  const { root, teardown } = project(t)
  writeFileSync(join(root, 'exec-server'), 'process.stdin.resume()')
  const state = initialState()
  state.workspace = { id: 'one', name: '测试', path: root }
  let incoming!: (packet: unknown) => void
  let sid = ''
  const sent: unknown[] = []
  const link: Link = {
    id: 'center',
    name: '测试中心',
    close() {},
    onClose() {},
    onMessage(f) {
      incoming = f
    },
    send(packet) {
      sid = (packet as { sid: string }).sid
      sent.push(packet)
    }
  }
  const center = new CenterClient({ link, state, binary: process.execPath, changed: () => {} })
  teardown.push(() => center.dispose())
  const reasons: string[] = []
  const start = (fullAccess: boolean) =>
    center.open({
      project: { name: '测试', path: root },
      model: '',
      agent: 'codex',
      fullAccess,
      event: () => {},
      ended: (reason) => reasons.push(reason)
    })
  assert.throws(() => start(false), /设备权限/)
  incoming({ kind: 'nativeFeatures', version: 1, agy: true })
  assert.throws(() => start(false), /设备权限/)
  incoming({ kind: 'nativeFeatures', version: 1, agents: ['pi'], agy: true })
  assert.throws(() => start(false), /未授权/)
  assert.deepEqual(state.sessions, [])
  incoming({ kind: 'nativeFeatures', version: 1, agents: ['codex'] })
  for (const full of [true, false]) {
    start(full)
    const ready = full ? {} : { fullAccess: true }
    incoming({ sid, kind: 'event', event: { type: 'ready', model: 'test', ...ready } })
    assert.deepEqual(state.sessions, [])
    assert.match(state.error, /未确认/)
    assert.match(reasons.pop()!, /未确认/)
  }
  const chat = start(true)
  const status = () => state.sessions.map((s) => s.status)
  const previous = sid
  incoming({ sid, kind: 'event', event: { type: 'ready', model: 'test', fullAccess: true } })
  assert.deepEqual(status(), ['ready'])
  assert.throws(() => start(true), /请先结束/, '旧版中心只能有一个会话')
  chat.send('运行')
  for (const type of ['approval', 'edit']) {
    incoming({ sid, kind: 'event', event: { type, id: 'bad' } })
    assert.deepEqual(sent.at(-1), { kind: 'approve', id: 'bad', accept: false, sid })
  }
  const pending = () => state.sessions.map((s) => [s.status, s.approval])
  assert.deepEqual(pending(), [['busy', null]])
  chat.stop()
  assert.deepEqual(state.sessions, [])
  start(true)
  incoming({ sid: previous, kind: 'event', event: { type: 'ready', model: 'test', fullAccess: true } })
  assert.deepEqual(status(), ['starting'])
  reasons.length = 0
  center.dispose()
  assert.deepEqual(state.sessions, [])
  assert.deepEqual(reasons, [], '主动断开不再通知窗口')
})

test('完全访问需要有效的本机授权和活动回合，远端不能自行提权', async (t) => {
  let allowed = false
  const { root, agent, asks, run, send, reply } = harness(t, () => allowed)
  const patch = () => send('fs/writeFile', { path: uri(join(root, 'note.txt')), dataBase64: 'YQ==' })
  const cmd = () => run({ sandbox: null })
  agent.turn(true)
  assert.ok((await reply(cmd())).error)
  assert.ok((await reply(patch())).error)
  allowed = true
  for (let i = 0; i < 2; i++) {
    const params = (await reply(cmd())).result?.params
    assert.deepEqual(params?.env, {})
    assert.equal(params?.sandbox, null)
    assert.equal((await reply(patch())).result?.params?.dataBase64, 'YQ==')
  }
  agent.turn(false)
  assert.ok((await reply(cmd())).error)
  assert.ok((await reply(patch())).error)
  assert.deepEqual(asks, [])
  const regular = harness(t)
  regular.agent.turn(true)
  assert.ok((await regular.reply(regular.run({ sandbox: null, fullAccess: true }))).error)
})

test('完全访问仍拒绝替换网络策略、递归删除和越界文件工具', async (t) => {
  const { root, other, agent, asks, run, send, reply } = harness(t, () => true)
  agent.turn(true)
  for (const patch of [
    { managedNetwork: {} },
    { enforceManagedNetwork: true },
    { tty: true },
    { arg0: 'foo' },
    { sandbox: undefined }
  ]) {
    assert.ok((await reply(run({ sandbox: null, ...patch }))).error)
  }
  for (const path of [root, join(root, '.env'), join(other, 'note.txt')]) {
    for (const method of ['fs/writeFile', 'fs/createDirectory', 'fs/remove']) {
      assert.ok((await reply(send(method, { path: uri(path), dataBase64: 'YQ==' }))).error)
    }
  }
  const path = uri(join(root, 'notes'))
  for (const patch of [
    { force: true },
    { recursive: true },
    { followSymlinks: true },
    { sandbox: {} }
  ]) {
    assert.ok((await reply(send('fs/remove', { path, ...patch }))).error)
  }
  assert.ok((await reply(send('fs/createDirectory', { path, recursive: true }))).result)
  assert.ok((await reply(send('fs/remove', { path }))).result)
  assert.deepEqual(asks, [])
})

test('执行器只转发已核对的只读接口，剥离环境配置', async (t) => {
  const { root, other, send, reply } = harness(t)
  const path = uri(join(root, 'notes.txt'))
  for (const [method, params] of [
    ['fs/writeFile', { path }],
    ['fs/open', { path, mode: 'write' }],
    ['fs/readFile', { path: uri(join(other, 'x')) }],
    ['fs/readFile', { path: uri(join(root, '.env')) }],
    ['environmentConfig/read', { cwd: uri(other) }],
    ['command/exec', {}]
  ] as const) {
    assert.ok((await reply(send(method, params))).error, method)
  }
  assert.ok((await reply(send('fs/readFile', { path }))).result)
  const result = (
    await reply(send('environmentConfig/read', { cwd: uri(root), configPaths: [['private']] }))
  ).result
  assert.deepEqual(result?.params?.configPaths, [['mcp_servers']])
  assert.deepEqual(result?.config, { layers: [], cloudInsertionIndex: 0 })
  assert.deepEqual(result?.requirements, { layers: [], cloudInsertionIndex: 0 })
})

test('未开回合、越界目录、写权限、交互、网络及篡改参数均在审批前拒绝', async (t) => {
  const { root, agent, other, run, reply, asks, permissions, sandbox } = harness(t)
  assert.ok((await reply(run())).error)
  agent.turn(true)
  for (const patch of [
    { argv: [] },
    { argv: ['\0'] },
    { argv: ['x\u202Etxt'] },
    { argv: ['x'.repeat(6001)] },
    { cwd: uri(other) },
    { tty: true },
    { pipeStdin: true },
    { managedNetwork: {} },
    { arg0: 'other' },
    { sandbox: null },
    {
      sandbox: {
        ...sandbox,
        permissions: { ...permissions, file_system: { type: 'restricted', entries: [] } }
      }
    },
    { sandbox: { ...sandbox, cwd: uri(other) } },
    { sandbox: { ...sandbox, workspaceRoots: [uri(other)] } },
    ...[root, other].map((dir) => ({
      sandbox: {
        ...sandbox,
        permissions: {
          ...permissions,
          file_system: {
            type: 'restricted',
            entries: [{ access: 'write', path: { type: 'path', path: uri(dir) } }]
          }
        }
      }
    })),
    { sandbox: { ...sandbox, permissions: { ...permissions, network: 'enabled' } } },
    { sandbox: { ...sandbox, permissions: { type: 'unmanaged' } } },
    ...(process.platform === 'win32'
      ? [{ sandbox: { ...sandbox, windowsSandboxLevel: 'disabled' } }]
      : [])
  ]) {
    const id = run(patch)
    assert.equal(asks.length, 0, JSON.stringify(patch))
    assert.ok((await reply(id)).error, JSON.stringify(patch))
  }
})

test('命令、目录必须精确一致才能用一次性授权，子进程不能收到注入的环境变量', async (t) => {
  const { agent, root, argv, run, reply, asks } = harness(t)
  const sub = join(root, 'sub')
  mkdirSync(sub)
  const allow = () =>
    agent.allowOnce({ id: 'one', command: commandText(argv), cwd: root, reason: '测试' })
  agent.turn(true)
  allow()
  const params = (await reply(run({ envPolicy: { set: { SYNTHETIC: 'private' } } }))).result?.params
  assert.deepEqual(params?.env, {})
  assert.doesNotMatch(JSON.stringify(params?.envPolicy), /SYNTHETIC/)
  assert.equal(asks.length, 0)
  const refused = async (patch: Record<string, unknown> = {}) => {
    const id = run(patch)
    const prompt = asks.shift()
    assert.ok(prompt)
    prompt.answer(false)
    assert.ok((await reply(id)).error)
  }
  await refused()
  for (const patch of [{ cwd: uri(sub) }, { argv: [...argv, 'extra'] }]) {
    allow()
    // 不相符的命令要另行确认，也不会用掉已有的授权。授权只够执行一次。
    await refused(patch)
    assert.ok((await reply(run())).result)
    await refused()
  }
  allow()
  agent.turn(true)
  await refused()
})

test('执行器已退出但后台进程仍占用输出时，及时报告而不是一直等待', { timeout: 20000 }, async (t) => {
  const { root, teardown } = project(t)
  // 后台进程继承标准输出，执行器随后退出。
  writeFileSync(
    join(root, 'exec-server'),
    `const { spawn } = require('node:child_process')
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {
      stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true
    })
    require('node:fs').writeFileSync('child.pid', String(child.pid))
    child.unref()
    setTimeout(() => process.exit(3), 200)`
  )
  const started = Date.now()
  const reason = await new Promise<string>((resolve) => {
    const agent = new LocalExecutor({
      binary: process.execPath,
      workspace: root,
      fullAccess: false,
      publish() {},
      request() {},
      failed: resolve
    })
    teardown.push(() => agent.close())
  })
  const elapsed = Date.now() - started
  process.kill(Number(readFileSync(join(root, 'child.pid'), 'utf8')))
  assert.match(reason, /Codex/)
  assert.ok(elapsed < 6000, String(elapsed))
})

test('Codex 送审时的引号写法与本机不同，同一条命令只确认一次', async (t) => {
  const { agent, root, run, reply, asks } = harness(t)
  agent.turn(true)
  const script = `ps aux | grep "orca" && echo 'a b' $HOME \\ done`
  const allow = (command: string) => agent.allowOnce({ id: 'one', command, cwd: root, reason: '' })
  const quoted = "'" + script.replaceAll("'", `'"'"'`) + "'"
  const double = '"' + script.replace(/[\\"$`]/g, '\\$&') + '"'
  for (const body of [quoted, double]) {
    allow('/bin/bash -lc ' + body)
    assert.ok((await reply(run({ argv: ['/bin/bash', '-lc', script] }))).result)
    assert.equal(asks.length, 0, body)
  }
  // 参数有任何不同都要重新确认，引号不完整的文本不能当作已批准。
  for (const command of [
    '/bin/bash -lc ' + quoted + ' extra',
    '/bin/bash -lc ' + quoted.replace('orca', 'Orca'),
    '/bin/sh -lc ' + quoted,
    '/bin/bash -lc ' + script,
    '/bin/bash -lc ' + quoted.slice(0, -1)
  ]) {
    allow(command)
    const id = run({ argv: ['/bin/bash', '-lc', script] })
    const prompt = asks.shift()
    assert.ok(prompt, command)
    prompt.answer(false)
    assert.ok((await reply(id)).error)
  }
})

test('Codex 授权本会话后，已排队和后续的审批直接放行，撤权后恢复询问', async (t) => {
  const { root, teardown } = project(t)
  writeFileSync(join(root, 'exec-server'), 'process.stdin.resume()')
  const state = initialState()
  state.workspace = { id: 'one', name: '测试', path: root }
  let incoming!: (packet: unknown) => void
  const sent: Record<string, unknown>[] = []
  const link: Link = {
    id: 'center',
    name: '测试中心',
    close() {},
    onClose() {},
    onMessage(f) {
      incoming = f
    },
    send: (packet) => void sent.push(packet as Record<string, unknown>)
  }
  const center = new CenterClient({ link, state, binary: process.execPath, changed: () => {} })
  teardown.push(() => center.dispose())
  incoming({ kind: 'nativeFeatures', version: 1, agents: ['codex'] })
  let elevated = false
  const shown: string[] = []
  const chat = center.open({
    project: { name: '测试', path: root },
    model: '',
    agent: 'codex',
    fullAccess: false,
    elevated: () => elevated,
    event: (e) => {
      if (e.type === 'approval') shown.push(e.ask.command)
    },
    ended: () => {}
  })
  const { sid } = sent.at(-1)!
  const event = (e: unknown) => incoming({ sid, kind: 'event', event: e })
  assert.equal(sent.at(-1)!.liveEdits, 1)
  const query = (turn: unknown) => incoming({ sid, kind: 'accessQuery', turn, id: randomUUID() })
  const access = () => sent.filter((p) => p.kind === 'accessResult').map((p) => p.fullAccess)
  query('idle')
  event({ type: 'ready', model: 'test', fullAccess: false })
  chat.send('运行')
  const turn = sent.at(-1)!.turn
  incoming({ sid, kind: 'accessQuery', turn, id: 'invalid' })
  query('other')
  query(turn)
  assert.deepEqual(access(), [false])
  const ask = (id: string) => event({ type: 'approval', id, command: 'ls ' + id, cwd: root, reason: '' })
  const approvals = () => sent.filter((p) => p.kind === 'approve').map((p) => [p.id, p.accept])
  for (const id of ['a', 'b', 'c']) ask(id)
  assert.deepEqual(shown, ['ls a'])
  elevated = true
  chat.approve(state.sessions[0].approval!.id, true)
  ask('d')
  assert.deepEqual(
    approvals(),
    ['a', 'b', 'c', 'd'].map((id) => [id, true])
  )
  assert.deepEqual(shown, ['ls a'])
  query(turn)
  assert.deepEqual(access(), [false, true])
  const file = join(root, 'live.txt')
  writeFileSync(file, 'old')
  const long = 'x'.repeat(5000)
  const edit = (id: string, before: string, after: string) =>
    event({ type: 'edit', id, path: 'live.txt', before, after, fullAccess: true })
  edit('long', 'old', long)
  assert.equal(readFileSync(file, 'utf8'), long)
  assert.deepEqual(approvals().at(-1), ['long', true])
  elevated = false
  query(turn)
  assert.deepEqual(access(), [false, true, false])
  edit('revoked', long, 'forbidden')
  assert.deepEqual(approvals().at(-1), ['revoked', false])
  assert.equal(sent.at(-1)!.editFailure, 'preview_limit')
  assert.equal(readFileSync(file, 'utf8'), long)
  ask('e')
  assert.deepEqual(shown, ['ls a', 'ls e'])
  assert.equal(approvals().length, 6)
  chat.stop()
})

test('中途授权后，等待确认和后续的命令都去掉沙箱，收回后恢复受限和询问', async (t) => {
  let elevated = false
  const { agent, run, reply, asks, sandbox } = harness(t, undefined, () => elevated)
  const box = async (id: number) => (await reply(id)).result?.params?.sandbox
  agent.turn(true)
  const once = run()
  const { request, answer } = asks.shift()!
  answer(true)
  assert.deepEqual(await box(once), sandbox, '只允许一次时仍在沙箱内执行')
  assert.equal(agent.unrestricted, false)
  const waiting = run()
  elevated = true
  asks.shift()!.answer(true)
  assert.equal(await box(waiting), null)
  assert.equal(agent.unrestricted, true)
  for (const patch of [{}, { sandbox: null }]) assert.equal(await box(run(patch)), null)
  // 授权期间放行的审批随这次执行用掉，收回后不能再用一次。
  agent.allowOnce(request)
  assert.equal(await box(run()), null)
  assert.equal(asks.length, 0)
  elevated = false
  assert.ok((await reply(run({ sandbox: null }))).error)
  const last = run()
  asks.shift()!.answer(true)
  assert.deepEqual(await box(last), sandbox)
  elevated = true
  agent.turn(false)
  assert.ok((await reply(run())).error, '没有进行中的回合时不能执行')
})

test('子任务同时执行的命令各自确认，互不影响', async (t) => {
  const { agent, argv, run, reply, asks } = harness(t)
  agent.turn(true)
  const first = run()
  const second = run({ argv: [...argv, 'second'] })
  assert.equal(asks.length, 2)
  assert.notEqual(asks[0].request.command, asks[1].request.command)
  asks[1].answer(true)
  asks[0].answer(false)
  assert.ok((await reply(second)).result)
  assert.ok((await reply(first)).error)
})

test('审批期间结束回合，旧答复不能代替下一轮的审批或阻塞它', async (t) => {
  const { agent, run, reply, asks, replies } = harness(t)
  agent.turn(true)
  const first = run()
  const prior = asks.shift()
  assert.ok(prior)
  agent.turn(false)
  agent.turn(true)
  const next = run()
  const active = asks.shift()
  assert.ok(active)
  prior.answer(true)
  active.answer(true)
  assert.ok((await reply(next)).result)
  assert.ok(!replies.get(first)?.result)
})
test('批量查询过滤越界项，返回项顺序与原数组一致', async (t) => {
  const { root, other, send, reply } = harness(t)
  const paths = [uri(join(root, 'a')), uri(other), uri(join(root, '.env')), uri(join(root, 'b'))]
  const result = (await reply(send('fs/getMetadataBatch', { paths }))).result
  assert.deepEqual(result?.params?.paths, [paths[0], paths[3]])
  assert.equal(result?.results?.length, 4)
  assert.equal(result.results[0].Ok, paths[0])
  assert.ok(result.results[1].Err)
  assert.ok(result.results[2].Err)
  assert.equal(result.results[3].Ok, paths[3])
  assert.ok((await reply(send('fs/getMetadataBatch', { paths: Array(1025).fill(paths[0]) }))).error)
})

test('确认命令时重新检查执行目录，拒绝等待期间被替换的链接', async (t) => {
  const { root, other, run, agent, asks, reply } = harness(t)
  const dir = join(root, 'sub')
  mkdirSync(dir)
  agent.turn(true)
  const id = run({ cwd: uri(dir) })
  const pending = asks.shift()
  assert.ok(pending)
  renameSync(dir, dir + '-old')
  symlinkSync(other, dir, dirLink)
  pending.answer(true)
  assert.ok((await reply(id)).error)
})
test('内外目录链接都不可读，POSIX 下普通文件软链接同样拒绝', (t) => {
  const { root, edit } = project(t)
  const src = join(root, 'src')
  mkdirSync(src)
  const file = join(src, 'notes')
  writeFileSync(file, 'A B')
  symlinkSync(src, join(root, 'internal'), dirLink)
  assert.equal(allowedFile(root, uri(join(root, 'internal', 'notes'))), false)
  assert.throws(() => edit('internal/notes', 'A', 'C'))
  if (process.platform !== 'win32') {
    symlinkSync(file, join(root, 'alias'), 'file')
    assert.equal(allowedFile(root, uri(join(root, 'alias'))), false)
    assert.throws(() => edit('alias', 'A', 'C'))
  }
})
