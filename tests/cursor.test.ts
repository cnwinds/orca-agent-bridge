import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createCursor } from '../src/agents/cursor.ts'
import { ToolRefused } from '../src/agents/types.ts'
import type { Counts } from '../src/core/meter.ts'

const windows = { skip: process.platform !== 'win32', timeout: 30000 }
const version = '2026.12.04-3564be9'
const model = 'composer-2.5'
const prompt = '--model ignored-model --fixture-option\n中文测试 "引号" & %PATH% | <>\n第二行'

// 只使用临时安装目录和本次测试所用 Node。假命令不读真实配置，不访问网络。
const cli = String.raw`
const { appendFileSync,readFileSync }=require('node:fs')
const { join }=require('node:path')
const args=process.argv.slice(2)
const mode=readFileSync(join(__dirname,'fixture.txt'),'utf8')
const log=record=>appendFileSync(join(process.env.HOME,'calls.jsonl'),JSON.stringify(record)+'\n')
if(args.includes('--version')){
  console.log(mode==='wrong-version'?'2026.01.01-0000000':'2026.12.04-3564be9')
}else if(args.includes('--list-models')){
  console.log('composer-2.5 - Composer 2.5')
  console.log('test-family-low - Test Family Low')
  console.log('test-family-high - Test Family High')
  console.log('auto - Auto')
}else{
  const emit=obj=>console.log(JSON.stringify(obj))
  const text=readFileSync(0,'utf8').replace(/\r?\n$/,'')
  const option=key=>args.includes(key)?args[args.indexOf(key)+1]:args.find(arg=>arg.startsWith(key+'='))?.slice(key.length+1)
  log({text,pid:process.pid,model:option('--model'),format:option('--output-format'),
    mode:option('--mode'),single:args.includes('--single-turn'),
    child:process.permission?.has('child'),writeRuntime:process.permission?.has('fs.write',__dirname),
    injected:args.some(arg=>arg.includes('ignored-model')||arg.includes('--fixture-option'))})
  if(mode!=='missing-init')
    emit({type:'system',subtype:'init',model:mode==='wrong-model'?'Other':mode==='high'?'Test Family 256K High':'Composer 2.5'})
  if(mode!=='missing-user')
    emit({type:'user',message:{role:'user',content:[{type:'text',text:mode==='wrong-text'?'changed':text}]}})
  if(mode==='high')emit({type:'thinking',subtype:'delta'})
  if(mode==='calls'||mode==='summary'){
    for(const id of ['a','a','b']) emit({type:'usage',subtype:'model_call',model_call_id:id,usage:{inputTokens:4,outputTokens:3,cacheReadTokens:2,cacheWriteTokens:1,reasoningTokens:1}})
  }
  if(mode==='bad-line'){
    console.log('{"type":"assist')
    console.log('null')
    emit({type:'future_event'})
  }
  if(mode==='retry')emit({type:'retry',subtype:'starting',attempt:2})
  if(mode==='tool_call')emit({type:mode,subtype:'started'})
  if(mode!=='abort'&&mode!=='missing-result')
    emit({type:'result',subtype:mode==='failed'?'error':'success',is_error:mode==='failed',result:'测试成功',...(mode==='summary'&&{usage:{inputTokens:12,outputTokens:20,cacheReadTokens:8}})})
  // 出现工具后，即便后续有成功帧也必须终止，不能等正常退出。
  if(['abort','tool_call'].includes(mode))setTimeout(()=>process.exit(0),12000)
}
`
type RecordLine = {
  single: boolean
  child: boolean
  writeRuntime: boolean
  mode: string
  pid: number
  text: string
  model: string
  format: string
  injected: boolean
}

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge cursor offline-')))
  t.after(async () => {
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 })
  })
  const app = join(root, 'cursor-agent')
  const release = join(app, 'versions', version)
  const node = realpathSync.native(process.execPath)
  const entry = join(app, 'agent-orca.cmd')
  const binary = join(release, 'node.exe')
  const logs: string[] = []
  mkdirSync(release, { recursive: true })
  writeFileSync(binary, '')
  writeFileSync(join(release, 'fixture.cjs'), cli)
  writeFileSync(
    entry,
    [
      '@echo off',
      'setlocal DisableDelayedExpansion',
      '"' + node + '" "%~dp0versions\\' + version + '\\fixture.cjs" %*',
      'exit /b %errorlevel%',
      ''
    ].join('\r\n')
  )
  const system = process.env.SystemRoot!
  const env: NodeJS.ProcessEnv = {
    LOCALAPPDATA: root,
    USERPROFILE: root,
    HOME: root,
    APPDATA: root,
    TEMP: root,
    TMP: root,
    SystemRoot: system,
    windir: system,
    ComSpec: join(system, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PATH: join(system, 'System32') + ';' + dirname(node)
  }
  function mode(value: string) {
    writeFileSync(join(release, 'fixture.txt'), value)
  }
  mode('ok')
  const agent = createCursor(env)
  const runs = (): RecordLine[] =>
    logs.flatMap((log) => {
      if (!existsSync(log)) return []
      return readFileSync(log, 'utf8')
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line))
    })
  function input() {
    const cwd = mkdtempSync(join(root, 'empty-'))
    logs.push(join(cwd, 'calls.jsonl'))
    return { cwd, model, prompt, signal: new AbortController().signal }
  }
  return { entry, binary, mode, agent, input, runs }
}

async function eventually(check: () => boolean) {
  for (let i = 0; i < 250; i++) {
    if (check()) return
    await wait(20)
  }
  assert.fail('等待离线 Cursor 测试进程状态变化超时')
}

async function stopped(pid: number) {
  await eventually(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ESRCH'
    }
  })
}

test('Cursor 自建命令固定版本和模型，含命令行字符的多行消息仅通过标准输入传递', windows, async (t) => {
  const f = fixture(t)
  const catalog = await f.agent.models()
  assert.equal(catalog.model, model)
  assert.equal(catalog.data[0].displayName, 'Composer 2.5')
  assert.equal(f.runs().length, 0)
  assert.equal(await f.agent.run(f.input()), '测试成功')
  const [call] = f.runs()
  assert.equal(f.runs().length, 1)
  assert.equal(call.model, model)
  assert.equal(call.format, 'stream-json')
  assert.equal(call.mode, 'ask')
  assert.equal(call.single, true)
  assert.equal(call.child, false)
  assert.equal(call.writeRuntime, false)
  assert.equal(call.injected, false)
  assert.equal(call.text, prompt)
})

test('Cursor 只把目录列出的推理强度映射到对应命令行模型', windows, async (t) => {
  const f = fixture(t)
  const { data } = await f.agent.models()
  assert.deepEqual(
    data.map((row) => row.model),
    [model, 'test-family', 'auto']
  )
  const family = data[1]
  assert.equal(family.displayName, 'Test Family')
  assert.deepEqual(
    family.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    ['low', 'high']
  )
  f.mode('high')
  await assert.rejects(f.agent.run({ ...f.input(), model: family.model, effort: 'medium' }))
  assert.equal(await f.agent.run({ ...f.input(), model: family.model, effort: 'high' }), '测试成功')
  assert.deepEqual(
    f.runs().map((r) => r.model),
    ['test-family-high']
  )
})

test('Cursor 命令优先使用总计，缺少总计时按调用标识去重，缺报不计零', windows, async (t) => {
  const f = fixture(t)
  await f.agent.models()
  for (const name of ['ok', 'calls', 'summary']) {
    f.mode(name)
    const stats: Counts[] = []
    assert.equal(await f.agent.run({ ...f.input(), usage: (c) => stats.push(c) }), '测试成功')
    const one = { total: 10, input: 7, output: 3, cached: 2, write: 1, reasoning: 1 }
    assert.deepEqual(
      stats,
      name === 'ok'
        ? []
        : name === 'calls'
          ? [one, one]
          : [{ total: 40, input: 20, output: 20, cached: 8, aggregate: true }]
    )
  }
})

test('Cursor 拒绝模型和推理参数注入，拒绝从真实项目目录启动', windows, async (t) => {
  const f = fixture(t)
  await f.agent.models()
  for (const patch of [
    { model: model + ' --fixture-option' },
    { model: model + '&rem' },
    { effort: 'high --fixture-option' }
  ]) {
    await assert.rejects(f.agent.run({ ...f.input(), ...patch }))
  }
  const input = f.input()
  writeFileSync(join(input.cwd, 'README.md'), 'fixture')
  await assert.rejects(f.agent.run(input))
  assert.equal(f.runs().length, 0)
})

test('Cursor 模型不符、结果失败或缺少结果时本次请求失败', windows, async (t) => {
  const f = fixture(t)
  await f.agent.models()
  for (const [mode, message] of [
    ['wrong-model', /模型与本次请求不一致/],
    ['missing-result', /返回异常/],
    ['failed', /返回异常/]
  ] as const) {
    f.mode(mode)
    const count = f.runs().length
    await assert.rejects(f.agent.run(f.input()), message)
    assert.equal(f.runs().length, count + 1)
  }
})

test('Cursor 缺少回显、夹坏数据或上游重试时仍返回最终结果', windows, async (t) => {
  const f = fixture(t)
  await f.agent.models()
  const retries: unknown[][] = []
  for (const mode of ['wrong-text', 'missing-init', 'missing-user', 'bad-line', 'retry']) {
    f.mode(mode)
    const count = f.runs().length
    const text = await f.agent.run({ ...f.input(), retry: (...counts) => retries.push(counts) })
    assert.equal(text, '测试成功', mode)
    assert.equal(f.runs().length, count + 1)
  }
  assert.deepEqual(retries, [[2]])
})

test('Cursor 文本通道出现工具调用即停止，后续成功帧无效', windows, async (t) => {
  const f = fixture(t)
  await f.agent.models()
  f.mode('tool_call')
  const started = Date.now()
  await assert.rejects(f.agent.run(f.input()), ToolRefused)
  assert.ok(Date.now() - started < 10000)
  assert.equal(f.runs().length, 1)
  await stopped(f.runs()[0].pid)
})

test('Cursor 取消会结束命令子进程，取消后不能再次发出请求', windows, async (t) => {
  const f = fixture(t)
  await f.agent.models()
  f.mode('abort')
  const controller = new AbortController()
  const pending = assert.rejects(f.agent.run({ ...f.input(), signal: controller.signal }))
  try {
    await eventually(() => f.runs().length === 1)
  } finally {
    controller.abort()
  }
  await pending
  await stopped(f.runs()[0].pid)
  await assert.rejects(f.agent.run({ ...f.input(), signal: controller.signal }))
  assert.equal(f.runs().length, 1)
})

test('Cursor 缺少自建命令、指定运行时或版本不匹配时均拒绝启动', windows, async (t) => {
  for (const missing of ['command', 'binary', 'version']) {
    const f = fixture(t)
    if (missing === 'version') f.mode('wrong-version')
    else unlinkSync(missing === 'command' ? f.entry : f.binary)
    await assert.rejects(f.agent.models())
    assert.equal(f.runs().length, 0)
  }
})
