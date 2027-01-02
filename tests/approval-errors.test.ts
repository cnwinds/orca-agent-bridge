import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { WorkTools } from '../src/antigravity/work.ts'
import { LocalExecutor, type Ask } from '../src/core/executor.ts'
import { processError } from '../src/core/runtime-diagnostic.ts'

const win = process.platform === 'win32'
const fakeServer = `Promise.all([import('node:fs'), import('node:readline')]).then(([fs, { createInterface }]) => {
  const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
  const externalError = fs.existsSync('external-error')
  createInterface({ input: process.stdin }).on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') return send({ id: msg.id, result: { sessionId: 'test' } })
    if (msg.method !== 'process/start') return
    fs.appendFileSync('started.log', msg.params.sandbox ? 'S' : 'N')
    if (externalError)
      return send({ id: msg.id, error: { code: -32001, message: '外部程序错误内容 /secret' } })
    const processId = msg.params.processId
    send({ id: msg.id, result: { processId, sandboxType: msg.params.sandbox ? 'restricted' : 'none' } })
    const output = Buffer.from('ok')
    const length = Buffer.alloc(8)
    length.writeBigUInt64LE(2n)
    const chunk = msg.params.argv.includes('--orca-capture') ?
      Buffer.concat([output,length,Buffer.from('${createHash('sha256').update('ok').digest('hex')}','hex')]) : output
    send({ method: 'process/output', params: { processId, chunk: chunk.toString('base64') } })
    send({ method: 'process/exited', params: { processId, exitCode: 0 } })
    send({ method: 'process/closed', params: { processId } })
  })
})`

function workspace(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'approval-errors-')))
  writeFileSync(join(root, 'exec-server'), fakeServer)
  const launcher = join(root, 'launcher.exe')
  writeFileSync(launcher, 'synthetic-launcher')
  const digest = createHash('sha256').update('synthetic-launcher').digest('hex')
  const cleanup = () => rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 60 })
  t.after(async () => {
    for (const f of closers) f()
    await cleanup()
  })
  const closers: Array<() => void> = []
  return { root, closers, outputLauncher: { source: launcher, digest } }
}

function toolsFor(
  t: TestContext,
  root: string,
  binary: string,
  outputLauncher?: { source: string; digest: string },
  elevated?: () => boolean
) {
  const asks: { ask: Ask; answer: (ok: boolean, expired?: boolean) => void }[] = []
  const tools = new WorkTools({
    binary,
    workspace: root,
    fullAccess: false,
    elevated,
    active: () => true,
    request: (ask, answer) => asks.push({ ask, answer }),
    event: () => {},
    rg: null,
    ...(outputLauncher && { outputLauncher })
  })
  t.after(() => tools.close())
  return { tools, asks }
}

async function until(check: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('等待条件超时')
}

test('工作机逐次写入审批成功、主动拒绝、超时和过期批准都不越权', async (t) => {
  const { root } = workspace(t)
  const { tools, asks } = toolsFor(t, root, '')
  const write = (content: string) => tools.run('write_file', { path: 'note', content })

  const first = write('一')
  await until(() => asks.length === 1)
  asks[0].answer(true)
  assert.equal(await first, '已写入文件。')

  const denied = write('二')
  await until(() => asks.length === 2)
  asks[1].answer(false)
  await assert.rejects(denied, (error: Error) => {
    assert.equal(error.message, '工作机拒绝写入。')
    return true
  })

  const timedOut = write('三')
  await until(() => asks.length === 3)
  asks[2].answer(false, true)
  await assert.rejects(timedOut, (error: Error) => {
    assert.match(error.message, /超时/)
    assert.doesNotMatch(error.message, /工作机拒绝操作/)
    return true
  })

  const late = write('四')
  await until(() => asks.length === 4)
  asks[3].answer(true, true)
  await assert.rejects(late, /超时/)

  assert.equal(existsSync(join(root, 'note')), true)
  const check = await tools.run('read_file', { path: 'note' })
  assert.equal(check, '一')
})

test('执行器审批回调区分超时与拒绝，过期批准不执行命令', async (t) => {
  const { root, closers } = workspace(t)
  const published: Record<string, unknown>[] = []
  const failures: string[] = []
  const asks: { ask: Ask; answer: (ok: boolean, expired?: boolean) => void }[] = []
  const agent = new LocalExecutor({
    binary: process.execPath,
    workspace: root,
    fullAccess: false,
    active: () => true,
    publish: (data) => published.push(data as Record<string, unknown>),
    request: (ask, answer) => asks.push({ ask, answer }),
    failed: (why) => failures.push(why)
  })
  closers.push(() => agent.close())
  agent.turn(true)
  agent.receive({ id: 1, method: 'initialize', params: {} })
  const cwd = pathToFileURL(root).href
  const sandbox = {
    cwd,
    workspaceRoots: [cwd],
    windowsSandboxLevel: win ? 'restricted-token' : 'disabled',
    permissions: {
      type: 'managed',
      file_system: {
        type: 'restricted',
        entries: [{ access: 'read', path: { type: 'special', value: { kind: 'root' } } }]
      },
      network: 'restricted'
    }
  }
  const start = (id: number) =>
    agent.receive({
      id,
      method: 'process/start',
      params: { processId: 'p' + id, argv: ['echo', 'test'], cwd, sandbox }
    })
  const lastError = () => {
    const message = published.at(-1) as { error?: { message?: string } }
    return message?.error?.message
  }
  assert.deepEqual(failures, [])

  start(2)
  assert.equal(asks.length, 1)
  asks[0].answer(false, true)
  assert.equal(lastError(), '本机审批超时未确认，命令未执行。')
  assert.equal(existsSync(join(root, 'started.log')), false)

  start(3)
  assert.equal(asks.length, 2)
  asks[1].answer(true, true)
  assert.equal(lastError(), '本机审批超时未确认，命令未执行。')
  assert.equal(existsSync(join(root, 'started.log')), false)

  start(4)
  assert.equal(asks.length, 3)
  asks[2].answer(false)
  assert.equal(lastError(), '本机拒绝执行')
  assert.equal(existsSync(join(root, 'started.log')), false)

  start(5)
  assert.equal(asks.length, 4)
  asks[3].answer(true)
  await until(() => existsSync(join(root, 'started.log')))
})

test('工作机命令透传本机固定提示，替换外部程序错误内容', async (t) => {
  const { root, outputLauncher, closers } = workspace(t)
  const { tools, asks } = toolsFor(t, root, process.execPath, outputLauncher)
  closers.push(() => tools.close())
  const command = 'echo test'

  const expired = tools.run('run_command', { command })
  await until(() => asks.length === 1)
  asks[0].answer(false, true)
  await assert.rejects(expired, (error: Error) => {
    assert.match(error.message, /超时/)
    assert.doesNotMatch(error.message, /本机拒绝执行/)
    return true
  })
  assert.equal(existsSync(join(root, 'started.log')), false)

  const denied = tools.run('run_command', { command })
  await until(() => asks.length === 2)
  asks[1].answer(false)
  await assert.rejects(denied, (error: Error) => {
    assert.equal(error.message, '工作机拒绝执行命令。')
    return true
  })
  assert.equal(existsSync(join(root, 'started.log')), false)

  const ok = tools.run('run_command', { command })
  await until(() => asks.length === 3)
  asks[2].answer(true)
  const result = await ok
  assert.match(result, /退出码 0[\s\S]+ok/)
  assert.equal(existsSync(join(root, 'started.log')), true)

  writeFileSync(join(root, 'external-error'), '1')
  const external = tools.run('run_command', { command })
  await until(() => asks.length === 4)
  asks[3].answer(true)
  await assert.rejects(external, (error: Error) => {
    assert.equal(error.message, '命令启动失败，请检查执行器和沙箱。')
    assert.doesNotMatch(error.message, /外部程序|secret/)
    return true
  })
})

test('等待确认时获得完全访问，这条和后续命令不带沙箱，收回后恢复', async (t) => {
  const { root, outputLauncher, closers } = workspace(t)
  let elevated = false
  const { tools, asks } = toolsFor(t, root, process.execPath, outputLauncher, () => elevated)
  closers.push(() => tools.close())
  const run = () => tools.run('run_command', { command: 'echo test' })
  const started = () => readFileSync(join(root, 'started.log'), 'utf8')
  const waiting = run()
  await until(() => asks.length === 1)
  elevated = true
  asks[0].answer(true)
  assert.match(await waiting, /退出码 0/)
  assert.match(await run(), /退出码 0/)
  assert.equal(asks.length, 1)
  assert.equal(started(), 'NN')
  assert.equal(tools.unrestricted, false, '命令结束后不再占用')
  // 启动命令的瞬间收回授权，不能继续不带沙箱执行。
  const racing = run()
  elevated = false
  await assert.rejects(racing)
  assert.equal(started(), 'NN')
  const last = run()
  await until(() => asks.length === 2)
  asks[1].answer(true)
  assert.match(await last, /退出码 0/)
  assert.equal(started(), 'NNS')
})

test(
  '执行器初始化期间获得授权时，仍核对输出启动器',
  { skip: !win && '仅 Windows 使用输出启动器' },
  async (t) => {
    const { root, outputLauncher, closers } = workspace(t)
    let elevated = false
    const { tools, asks } = toolsFor(t, root, process.execPath, outputLauncher, () => elevated)
    closers.push(() => tools.close())
    const running = tools.run('run_command', { command: 'echo test' })
    elevated = true
    writeFileSync(outputLauncher.source, 'replaced')
    await assert.rejects(running, /启动器校验失败/)
    assert.equal(asks.length, 0)
    assert.equal(existsSync(join(root, 'started.log')), false)
  }
)

test('执行器退出提示来自固定的进程诊断文案', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'approval-exit-')))
  writeFileSync(join(root, 'exec-server'), 'process.exit(7)')
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 120 }))
  const failures: string[] = []
  const agent = new LocalExecutor({
    binary: process.execPath,
    workspace: root,
    fullAccess: false,
    active: () => true,
    publish: () => {},
    request: () => {},
    failed: (why) => failures.push(why)
  })
  t.after(() => agent.close())
  await until(() => failures.length > 0)
  const expected = processError('execStart', { code: 7, signal: null }, '本机 Codex').message
  assert.equal(failures[0], expected)
  assert.match(failures[0], /进程退出码 7/)
})
