import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setup, model, secret } from './dsh-fixture.ts'
import { createDsh } from '../src/agents/dsh.ts'
import { dshProfile } from '../src/agents/hooked/profiles.ts'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { Diagnostics, sanitize, type Trace } from '../src/core/diagnostics.ts'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

test(
  'DSH 原生进程经过握手和工作机，工具结果可回读，中心路径不进入请求',
  { timeout: 90000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    assert.equal(f.catalog.toolMode, 'native', '当前 DSH 构建未通过整组校验或缺少原生运行环境')
    const calls: string[] = []
    const workspace = 'W:\\fixture'
    const chat = await f.agent.open!({
      model,
      workspace,
      windows: true,
      lost() {},
      async tool(name) {
        calls.push(name)
        const content = 'SAMPLE_CONTENT'
        return JSON.stringify({
          content,
          totalLines: 1,
          sha256: createHash('sha256').update(content).digest('hex'),
          size: content.length,
          truncated: false
        })
      }
    })
    t.after(() => chat.close())
    let text = ''
    await chat.send({
      model,
      signal: AbortSignal.timeout(30000),
      text: 'unsolicited-tool',
      delta: (part) => {
        text += part
      }
    })
    assert.deepEqual(calls, ['fs.read'])
    assert.equal(text, '中文内容\n第二行')
    assert.ok(f.executes.some((r) => r.body.includes('SAMPLE_CONTENT')))
    for (const r of f.executes) {
      assert.ok(!r.body.includes(secret))
      assert.ok(!r.body.includes('bridge-session-'))
      assert.equal((r.parsed.sysInfo as { workspacePath: string }).workspacePath, workspace)
    }
    assert.ok(!existsSync(join(f.cwd, 'pwned.txt')))
  }
)

const chunk = 'bundle/chunk.js'
const syntheticFiles: Record<string, string> = {
  'bin/zulu': `
if (process.argv[2] === 'model') console.log('Fixture  (${model})')
else await import('../bundle/index.js')
`,
  [chunk]: `
export class Handler {
  constructor(name) {
    this.toolId = 'call-' + name
    this.params = { file_path: 'a.txt' }
    this.result = {}
  }
}
export class ExecuteError extends Error {}
`,
  // 按本轮问题的最后一行决定输出。历史放在问题之前。
  'bundle/index.js': `
import { Handler, ExecuteError } from './chunk.js'
const prompt = process.argv[4]
const mode = prompt.split('\\n').at(-1)
const model = process.argv[process.argv.indexOf('--model') + 1]
const emit = (packet) => console.log(JSON.stringify(packet))
const status = (status) => emit({ type: 'conversation-status', conversationInfo: { status } })
const show = (children, modelId = model) =>
  emit({
    type: 'conversation-messages',
    messages: [
      { role: 'user', payload: { model: { modelId } } },
      { role: 'assistant', id: 'a1', status: 'success', elements: [{ id: 'e1', children }] }
    ]
  })
const text = (content) => ({ id: 't1', type: 'TEXT', content })
if (mode === 'exit') process.exit(3)
if (mode === 'model') show([text('不应显示')], 'other')
if (mode === 'failed') {
  show([text('部分答复')])
  status('Failed')
}
if (mode === 'history') {
  show([text(String(prompt.includes('部分答复')))])
  status('Completed')
}
if (mode === 'bad-line') {
  const handler = globalThis.__bridgeHandler(Handler, ExecuteError, 'read_file', {}, {}, 'read_file')
  await handler.execute()
  const tool = { id: 'x1', type: 'TOOL', toolName: 'read_file', toolId: handler.toolId, toolState: 'executed' }
  show([tool, text('前')])
  process.stdout.write('{"type":"conversation\\n[]\\n')
  emit({ type: 'future-event' })
  show([tool, text('前后')])
  status('Completed')
}
`
}

// 合成的 Zulu 目录，受信任摘要在用例期间临时替换。不依赖真实 CLI、账号或网络。
async function synthetic(t: TestContext, tool: (name: string) => string, trace: () => Trace) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-synthetic-')))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }))
  const root = join(home, 'Programs/Comate/resources/app/extensions/baiducomate.comate/dist/zulu-cli')
  const hashes: Record<string, string> = {}
  for (const [name, source] of Object.entries(syntheticFiles)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), source)
    hashes[name] = createHash('sha256').update(source).digest('hex')
  }
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: '@comate/zulu', version: dshProfile.version, type: 'module' })
  )
  const original = { ...dshProfile }
  Object.assign(dshProfile, { hashes, edits: {}, factoryChunk: chunk })
  t.after(() => Object.assign(dshProfile, original))
  const agent = createDsh({
    LOCALAPPDATA: home,
    ProgramFiles: home,
    'ProgramFiles(x86)': home,
    COMATE_AUTH_DIR: join(home, 'auth'),
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir
  })
  assert.equal((await agent.models()).toolMode, 'native')
  const chat = await agent.open!({
    model,
    workspace: 'W:\\fixture',
    windows: true,
    trace,
    lost: (reason) => assert.fail(reason?.code),
    tool: async (name) => tool(name)
  })
  t.after(() => chat.close())
  return async (text: string) => {
    let answer = ''
    await chat.send({
      model,
      text,
      signal: AbortSignal.timeout(20000),
      delta: (part) => (answer += part)
    })
    return answer
  }
}

test(
  '合成 DSH 夹坏数据仍完成，失败只结束本轮，已显示内容留给下一轮',
  { skip: process.platform !== 'win32' && '仅 Windows 可指定 Comate 安装目录', timeout: 60000 },
  async (t) => {
    const d = new Diagnostics(new DiagnosticStore(undefined, sanitize))
    t.after(() => d.close())
    const begin = () => d.begin('center', 'stream', { agent: 'dsh' })
    let trace = begin()
    const calls: string[] = []
    const send = await synthetic(
      t,
      (name) => {
        calls.push(name)
        return JSON.stringify({ content: 'x', totalLines: 1, sha256: 'a'.repeat(64), size: 1 })
      },
      () => trace
    )
    assert.equal(await send('bad-line'), '前后')
    assert.deepEqual(calls, ['fs.read'])
    assert.deepEqual(
      (await d.query({ ref: trace.ref }, [])).rows.map((row) => row.code),
      ['STREAM_INVALID_EVENT', 'STREAM_INVALID_JSON']
    )
    for (const [text, code] of [
      ['model', 'MODEL_MISMATCH'],
      ['exit', 'PROCESS_EXITED'],
      ['silent', 'RESULT_MISSING'],
      ['failed', 'REQUEST_FAILED']
    ]) {
      trace = begin()
      await assert.rejects(send(text), { code }, text)
    }
    assert.equal(await send('history'), 'true')
  }
)
