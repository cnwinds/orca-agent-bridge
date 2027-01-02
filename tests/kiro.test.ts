import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createKiro } from '../src/agents/kiro.ts'
import type { KiroSpawn } from '../src/agents/kiro-chat.ts'
import type { WorkCall } from '../src/agents/types.ts'
import type { Trace } from '../src/core/diagnostics.ts'

type Call = {
  binary: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  child: FakeChild
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly stdin = new PassThrough()
  readonly killed: string[] = []
  private closed = false
  private closeEmitted = false
  prompt = ''

  constructor() {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      this.prompt += chunk.toString('utf8')
    })
  }

  line(value: unknown) {
    if (!this.closed) this.stdout.write(JSON.stringify(value) + '\n')
  }

  raw(text: string) {
    if (!this.closed) this.stdout.write(text)
  }

  finish(code: number | null) {
    if (this.closed) return
    this.closed = true
    this.stdout.end()
    this.stderr.end()
    setImmediate(() => {
      if (this.closeEmitted) return
      this.closeEmitted = true
      this.emit('close', code, code === null ? 'SIGKILL' : null)
    })
  }

  kill(signal?: string | number) {
    this.killed.push(String(signal ?? 'SIGTERM'))
    this.finish(null)
    return true
  }
}

type FixtureOptions = {
  model?: string
  effort?: string
  tool?: WorkCall
  environment?: NodeJS.ProcessEnv
}

function fixture(
  t: TestContext,
  handler: (call: Call, index: number) => void | Promise<void>,
  options: FixtureOptions = {}
) {
  const calls: Call[] = []
  const tools: { name: string; args: Record<string, unknown> }[] = []
  const warnings: string[] = []
  const trace = {
    note() {},
    fail() {},
    warn: (code: string) => warnings.push(code)
  } as unknown as Trace
  let lost = 0
  const spawn: KiroSpawn = (binary, args, settings) => {
    const child = new FakeChild()
    const call: Call = { binary, args: [...args], cwd: settings.cwd, env: settings.env, child }
    const index = calls.length
    calls.push(call)
    child.stdin.on('end', () => {
      void Promise.resolve()
        .then(() => handler(call, index))
        .catch(() => child.finish(1))
    })
    return child as unknown as ReturnType<KiroSpawn>
  }
  const tool: WorkCall = async (name, args) => {
    tools.push({ name, args })
    if (options.tool) return options.tool(name, args)
    return 'RESULT:' + name
  }
  const agent = createKiro(
    async () => {
      throw Error('run must not be called')
    },
    {
      spawn,
      binary: 'kiro-cli',
      environment: options.environment ?? {
        PATH: '',
        SystemRoot: process.env.SystemRoot,
        windir: process.env.windir,
        KIRO_API_KEY: 'fixture-key',
        SECRET_TOKEN: 'DO_NOT_FORWARD'
      }
    }
  )
  const open = async (overrides: Partial<{ model: string; effort: string }> = {}) => {
    const chat = await agent.open!({
      model: overrides.model ?? options.model ?? 'example',
      effort: overrides.effort ?? options.effort,
      windows: true,
      tool,
      trace: () => trace,
      lost: () => {
        lost += 1
      }
    })
    t.after(() => chat.close())
    return chat
  }
  return { agent, calls, tools, warnings, open, lost: () => lost }
}

function profile(call: Call) {
  const home = call.env.KIRO_HOME ?? ''
  const agent = call.args[call.args.indexOf('--agent') + 1]
  const path = join(home, 'agents', agent + '.json')
  return {
    home,
    agent,
    path,
    config: JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  }
}

async function rpc(url: string, body: object) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000)
  })
  assert.equal(response.status, 200)
  return (await response.json()) as {
    jsonrpc: string
    id: number
    result?: Record<string, unknown>
    error?: { code: number; message: string }
  }
}

function started(child: FakeChild, extra: Record<string, unknown> = {}) {
  child.line({
    type: 'runStarted',
    data: {
      engine: 'v3',
      workspaceTrust: { trust: 'trusted', source: 'flag' },
      modelId: 'example',
      ...extra
    }
  })
}

function update(child: FakeChild, value: Record<string, unknown>, sessionId = 'session-1234') {
  child.line({
    type: 'sessionUpdate',
    data: { sessionId, update: value }
  })
}

function finished(child: FakeChild, text: string, sessionId = 'session-1234', extra: object = {}) {
  child.line({
    type: 'runFinished',
    data: {
      sessionId,
      status: 'completed',
      stopReason: 'end_turn',
      finalText: text,
      ...extra
    }
  })
  child.finish(0)
}

async function until(check: () => boolean, timeout = 3000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw Error('timeout')
    await wait(10)
  }
}

async function removed(path: string) {
  for (let i = 0; i < 150 && existsSync(path); i++) await wait(50)
  assert.equal(existsSync(path), false)
}

test('Kiro 原生会话只挂 WorkMcp 四个工具，使用一次性档案并保留多轮上下文', async (t) => {
  let firstProfile: ReturnType<typeof profile> | undefined
  let url = ''
  const f = fixture(t, async (call, index) => {
    if (index === 0) {
      firstProfile = profile(call)
      const config = firstProfile.config
      assert.deepEqual(config.tools, ['@bridge'])
      assert.deepEqual(config.excludedTools, [])
      assert.equal(config.includeMcpJson, false)
      assert.equal(config.includePowers, false)
      assert.deepEqual(config.hooks, {})
      assert.deepEqual(config.resources, [])
      assert.match(String(config.prompt), /list_files/)
      assert.match(String(config.prompt), /run_command/)
      const servers = config.mcpServers as Record<string, Record<string, unknown>>
      assert.deepEqual(Object.keys(servers), ['bridge'])
      assert.equal(servers.bridge.type, 'http')
      assert.equal(servers.bridge.requestTimeout, 240000)
      url = String(servers.bridge.url)
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}$/)
      assert.equal(dirname(call.env.KIRO_HOME ?? ''), dirname(call.cwd))
      assert.equal(call.env.KIRO_API_KEY, 'fixture-key')
      assert.equal(call.env.SECRET_TOKEN, undefined)
      assert.equal(call.env.NO_COLOR, '1')
      assert.equal(call.env.DO_NOT_TRACK, '1')
      assert.deepEqual(readdirSync(call.cwd), [])
      assert.ok(!call.args.includes('--trust-all-tools'))
      assert.ok(call.args.includes('--v3'))
      assert.ok(call.args.includes('--no-interactive'))
      assert.deepEqual(
        call.args.slice(
          call.args.indexOf('--workspace-trust'),
          call.args.indexOf('--workspace-trust') + 2
        ),
        ['--workspace-trust', 'trusted']
      )
      assert.ok(call.args.includes('--trust-tools=@bridge'))
      assert.ok(call.args.includes('--require-mcp-startup'))
      assert.equal(call.args[call.args.indexOf('--output-format') + 1], 'stream-json')
      assert.equal(call.args[call.args.indexOf('--model') + 1], 'example')
      assert.ok(!call.args.includes('--resume-id'))
      assert.ok(!call.args.includes('--resume'))

      const init = await rpc(url, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' }
      })
      assert.equal((init.result?.serverInfo as Record<string, unknown>)?.name, 'bridge')
      const list = await rpc(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
      const toolNames = (list.result?.tools as { name: string }[]).map((tool) => tool.name)
      assert.deepEqual([...toolNames].sort(), ['list_files', 'read_file', 'run_command', 'write_file'])
      const result = await rpc(url, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: 'a.txt' } }
      })
      assert.equal(
        (result.result?.content as { type: string; text: string }[])[0]?.text,
        'RESULT:read_file'
      )

      started(call.child)
      update(call.child, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '第一' }
      })
      update(call.child, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: '@bridge/read_file',
        kind: 'read',
        status: 'in_progress'
      })
      update(call.child, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        title: 'Reading a.txt',
        status: 'completed'
      })
      update(call.child, {
        sessionUpdate: 'agent_message_chunk',
        content: [{ type: 'text', text: '轮' }]
      })
      finished(call.child, '第一轮')
    } else {
      assert.equal(call.child.prompt, '继续')
      assert.equal(call.args[call.args.indexOf('--resume-id') + 1], 'session-1234')
      assert.ok(!call.args.includes('--resume'))
      const second = profile(call)
      assert.equal(second.agent, firstProfile?.agent)
      assert.equal(second.path, firstProfile?.path)
      assert.equal(call.cwd, f.calls[0].cwd)
      started(call.child)
      update(call.child, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '第二' }
      })
      finished(call.child, '第二轮')
    }
  })
  const chat = await f.open()
  const first: string[] = []
  await chat.send({
    model: 'example',
    text: '第一问',
    signal: new AbortController().signal,
    delta: (text) => first.push(text)
  })
  assert.equal(first.join(''), '第一轮')
  assert.deepEqual(f.tools, [{ name: 'read_file', args: { path: 'a.txt' } }])
  assert.equal(f.calls[0]?.child.prompt, '第一问')
  const second: string[] = []
  await chat.send({
    model: 'example',
    text: '继续',
    signal: new AbortController().signal,
    delta: (text) => second.push(text)
  })
  assert.equal(second.join(''), '第二轮')
  assert.equal(f.calls.length, 2)
  assert.equal(f.lost(), 0)
  const root = dirname(f.calls[0]!.cwd)
  assert.ok(firstProfile)
  assert.equal(readdirSync(f.calls[0]!.cwd).length, 0)
  chat.close()
  await removed(root)
  await assert.rejects(
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
      signal: AbortSignal.timeout(1000)
    })
  )
})

test('Kiro V3 先确认启动模型，再加载桥接工具定义、调用工具并接收元数据', async (t) => {
  const f = fixture(t, ({ child }) => {
    child.line({
      type: 'runStarted',
      data: { engine: 'v3', workspaceTrust: { trust: 'trusted', source: 'flag', workspaceConfig: null } }
    })
    child.line({ type: 'sandboxStatus', data: { sessionId: 'session-1234', status: 'disabled' } })
    for (const currentValue of ['auto', 'example']) {
      update(child, {
        sessionUpdate: 'config_option_update',
        configOptions: [{ id: 'model', category: 'model', currentValue }]
      })
    }
    const id = 'tool::bridge::read_file'
    for (const [title, rawInput] of [
      ['Tool Load', { id }],
      ['Tool Call', { tool_id: id, arguments: { path: 'a.txt' } }],
      ['@bridge/read_file', { path: 'a.txt' }]
    ]) {
      update(child, {
        sessionUpdate: 'tool_call',
        toolCallId: title,
        title,
        rawInput,
        status: 'in_progress'
      })
      update(child, {
        sessionUpdate: 'tool_call_update',
        toolCallId: title,
        title,
        rawInput,
        status: 'completed'
      })
    }
    update(child, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
    child.line({ type: 'metadata', data: { sessionId: 'session-1234' } })
    finished(child, 'ok')
  })
  const chat = await f.open()
  let text = ''
  await chat.send({
    model: 'example',
    text: 'demo',
    signal: AbortSignal.timeout(3000),
    delta: (s) => (text += s)
  })
  assert.equal(text, 'ok')
})

test('Kiro 误用其他工具但未执行时继续本轮，确实执行完成才停止', async (t) => {
  for (const [title, rawInput] of [
    ['Tool Load', { id: 'tool::other::read_file' }],
    ['Tool Load', { id: 'tool::bridge::delete_file' }],
    ['Tool Call', { tool_id: 'list_files' }],
    ['Tool Call', { tool_id: 'tool::bridge::read_file::other' }],
    ['Tool Call', {}],
    ['write', {}],
    ['shell', {}],
    ['mcp__other__read_file', {}],
    ['@bridge/delete_file', {}]
  ] as const) {
    const f = fixture(t, ({ child }, index) => {
      started(child)
      const tool = { toolCallId: 'tool-1', title, rawInput }
      update(child, { sessionUpdate: 'tool_call', ...tool, status: 'in_progress' })
      update(child, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: index === 0 ? 'failed' : 'completed'
      })
      finished(child, '改用工作机')
    })
    const chat = await f.open()
    let text = ''
    const send = () =>
      chat.send({
        model: 'example',
        text: 'demo',
        signal: AbortSignal.timeout(3000),
        delta: (s) => (text += s)
      })
    await send()
    assert.equal(text, '改用工作机', title)
    assert.deepEqual(f.warnings, ['TOOL_DENIED'])
    assert.deepEqual(f.calls[0].child.killed, [])
    await assert.rejects(send(), /不允许的工具调用/)
    assert.equal(text, '改用工作机', title)
    assert.ok(f.calls[1].child.killed.includes('SIGKILL'))
    assert.equal(f.lost(), 0)
  }
})
test('Kiro 续聊前检查临时目录和独立档案，拒绝加载后放入的配置', async (t) => {
  for (const kind of ['directory', 'profile']) {
    const f = fixture(t, (call) => {
      started(call.child)
      finished(call.child, 'ok')
    })
    const chat = await f.open()
    const send = () =>
      chat.send({ model: 'example', text: 'demo', signal: AbortSignal.timeout(3000), delta() {} })
    await send()
    const call = f.calls[0]
    writeFileSync(kind === 'profile' ? profile(call).path : join(call.cwd, 'AGENTS.md'), '{}')
    await assert.rejects(send(), /模型或请求方式/)
    assert.equal(f.calls.length, 1)
  }
})

test('Kiro 原生会话接受桥接工具名变体，收到权限请求时停止', async (t) => {
  const allowed = fixture(t, (call) => {
    started(call.child)
    for (const title of [
      'list_files',
      'bridge/read_file',
      'mcp__bridge__write_file',
      '@bridge/run_command',
      // 没有名称的更新无法判断是哪个工具，按普通进度处理。
      ''
    ])
      update(call.child, {
        sessionUpdate: 'tool_call',
        toolCallId: title,
        title,
        status: 'in_progress'
      })
    finished(call.child, 'ok')
  })
  const chat = await allowed.open()
  const chunks: string[] = []
  await chat.send({
    model: 'example',
    text: '列出',
    signal: new AbortController().signal,
    delta: (text) => chunks.push(text)
  })
  assert.equal(chunks.join(''), 'ok')
  assert.deepEqual(allowed.warnings, [])

  const permission = fixture(t, (call) => {
    started(call.child)
    call.child.line({
      jsonrpc: '2.0',
      id: 'p1',
      method: 'session/request_permission',
      params: { sessionId: 'session-1234', options: [] }
    })
    finished(call.child, '不应完成')
  })
  const p = await permission.open()
  await assert.rejects(
    p.send({
      model: 'example',
      text: '命令',
      signal: new AbortController().signal,
      delta: () => {}
    }),
    /不允许的工具调用/
  )
})

test('Kiro 模型不符或上游失败只结束本轮，错误不外泄，同一会话可继续', async (t) => {
  const cases: {
    name: string
    pattern: RegExp
    handler: (call: Call) => void
  }[] = [
    {
      name: 'runStarted 模型不符',
      pattern: /模型或请求方式与所选值不一致/,
      handler: (call) => {
        started(call.child, { modelId: 'other-model' })
        finished(call.child, 'x')
      }
    },
    {
      name: 'sessionUpdate 模型不符',
      pattern: /模型或请求方式与所选值不一致/,
      handler: (call) => {
        started(call.child)
        update(call.child, {
          sessionUpdate: 'session_info_update',
          _meta: { kiro: { modelId: 'other-model' } }
        })
        finished(call.child, 'x')
      }
    },
    {
      name: '开始调用工具时仍未切换到指定模型',
      pattern: /模型或请求方式与所选值不一致/,
      handler: (call) => {
        started(call.child)
        update(call.child, {
          sessionUpdate: 'config_option_update',
          configOptions: [{ id: 'model', currentValue: 'auto' }]
        })
        update(call.child, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tool-1',
          title: 'Tool Call',
          rawInput: { tool_id: 'tool::bridge::read_file' }
        })
        finished(call.child, 'x')
      }
    },
    {
      name: 'runError 脱敏',
      pattern: /未完成本次请求/,
      handler: (call) => {
        started(call.child)
        call.child.line({
          type: 'runError',
          data: {
            sessionId: 'session-1234',
            stage: 'model',
            message: 'DO_NOT_LEAK_PRIVATE_DETAILS',
            errorType: 'ThrottlingException'
          }
        })
      }
    },
    {
      name: 'runFinished 失败',
      pattern: /未完成本次请求/,
      handler: (call) => {
        started(call.child)
        call.child.line({
          type: 'runFinished',
          data: { sessionId: 'session-1234', status: 'failed', stopReason: 'error' }
        })
        call.child.finish(0)
      }
    },
    {
      name: '缺少完成记录',
      pattern: /未完成本次请求/,
      handler: (call) => {
        started(call.child)
        call.child.finish(0)
      }
    },
    {
      name: 'MCP 启动失败',
      pattern: /无法启动工作机工具/,
      handler: (call) => {
        call.child.finish(3)
      }
    }
  ]
  for (const item of cases) {
    const f = fixture(t, (call, index) => {
      if (index === 0) return item.handler(call)
      started(call.child)
      finished(call.child, '恢复')
    })
    const chat = await f.open()
    await assert.rejects(
      chat.send({
        model: 'example',
        text: '测试',
        signal: new AbortController().signal,
        delta: () => {}
      }),
      (error: Error) => {
        assert.match(error.message, item.pattern, item.name)
        assert.doesNotMatch(error.message, /DO_NOT_LEAK_PRIVATE_DETAILS|ThrottlingException|other-model/)
        return true
      }
    )
    let text = ''
    await chat.send({
      model: 'example',
      text: '再试',
      signal: new AbortController().signal,
      delta: (s) => (text += s)
    })
    assert.equal(text, '恢复', item.name)
    assert.equal(f.lost(), 0)
  }
})

test('Kiro 跳过坏数据和未知事件，不核对引擎、信任来源和会话编号', async (t) => {
  const f = fixture(t, ({ child }) => {
    started(child, { engine: 'v4', workspaceTrust: { trust: 'trusted', source: 'saved' } })
    update(child, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '前' } })
    child.raw('{"type":"sessionUpdate"\n[]\n')
    child.line({ type: 'futureEvent', data: {} })
    child.line({ jsonrpc: '2.0', method: 'session/future', params: {} })
    update(
      child,
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后' } },
      'session-other'
    )
    // 最后一行没有换行符也要处理。
    child.raw(JSON.stringify({ type: 'runFinished', data: { status: 'completed', finalText: '前后' } }))
    child.finish(0)
  })
  const chat = await f.open()
  for (let i = 0; i < 2; i++) {
    let text = ''
    await chat.send({
      model: 'example',
      text: '测试',
      signal: new AbortController().signal,
      delta: (s) => (text += s)
    })
    assert.equal(text, '前后')
  }
  const skipped = ['STREAM_INVALID_JSON', 'STREAM_INVALID_EVENT']
  assert.deepEqual(f.warnings, [...skipped, ...skipped])
  assert.equal(f.calls[1].args[f.calls[1].args.indexOf('--resume-id') + 1], 'session-other')
  assert.equal(f.lost(), 0)
})

test('Kiro 原生会话支持取消、中断记录，并只续用已完成的会话', async (t) => {
  const f = fixture(t, (call, index) => {
    if (index === 0) {
      started(call.child)
      update(call.child, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '部分' }
      })
      return
    }
    if (index === 1) {
      assert.equal(call.args.includes('--resume-id'), false)
      assert.equal(call.args.includes('--resume'), false)
      started(call.child)
      update(
        call.child,
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '完成' }
        },
        'session-new'
      )
      finished(call.child, '完成', 'session-new')
      return
    }
    assert.equal(call.args[call.args.indexOf('--resume-id') + 1], 'session-new')
    started(call.child)
    update(
      call.child,
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '新一轮' }
      },
      'session-new'
    )
    finished(call.child, '新一轮', 'session-new')
  })
  const chat = await f.open()
  const chunks: string[] = []
  const controller = new AbortController()
  const running = chat.send({
    model: 'example',
    text: '等待',
    signal: controller.signal,
    delta: (text) => chunks.push(text)
  })
  await until(() => chunks.join('') === '部分')
  controller.abort()
  await assert.rejects(running, /取消/)
  assert.ok(f.calls[0]!.child.killed.includes('SIGKILL'))
  await chat.send({
    model: 'example',
    text: '重试',
    signal: new AbortController().signal,
    delta: () => {}
  })
  assert.equal(f.calls.length, 2)
  await chat.send({
    model: 'example',
    text: '第三轮',
    signal: new AbortController().signal,
    delta: () => {}
  })
  assert.equal(f.calls[2]!.args[f.calls[2]!.args.indexOf('--resume-id') + 1], 'session-new')

  const pre = fixture(t, () => {})
  const preChat = await pre.open()
  await assert.rejects(
    preChat.send({
      model: 'example',
      text: '取消',
      signal: AbortSignal.abort(),
      delta: () => {}
    }),
    /取消/
  )
  assert.equal(pre.calls.length, 0)

  const interrupted = fixture(t, (call) => {
    started(call.child)
    update(
      call.child,
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '半截' }
      },
      'session-interrupted'
    )
    call.child.line({
      type: 'runFinished',
      data: {
        sessionId: 'session-interrupted',
        status: 'interrupted',
        stopReason: 'cancelled',
        finalText: '半截'
      }
    })
    call.child.finish(0)
  })
  const interruptedChat = await interrupted.open()
  await assert.rejects(
    interruptedChat.send({
      model: 'example',
      text: '中断',
      signal: new AbortController().signal,
      delta: () => {}
    }),
    /取消/
  )
  assert.ok(interrupted.calls[0]!.child.killed.includes('SIGKILL'))

  const record = fixture(t, (call) => {
    started(call.child)
    call.child.line({ type: 'runInterrupted', data: {} })
    call.child.finish(0)
  })
  const recordChat = await record.open()
  await assert.rejects(
    recordChat.send({
      model: 'example',
      text: '中断记录',
      signal: new AbortController().signal,
      delta: () => {}
    }),
    /取消/
  )
})

test('Kiro 原生会话拒绝无效模型和强度，关闭时终止进程并清理临时目录', async (t) => {
  const f = fixture(t, (call) => {
    started(call.child)
    update(call.child, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '部分' }
    })
  })
  await assert.rejects(f.open({ model: 'auto' }), /模型或强度无效/)
  await assert.rejects(f.open({ effort: 'high' }), /模型或强度无效/)
  assert.equal(f.calls.length, 0)

  const chat = await f.open()
  const chunks: string[] = []
  const running = chat.send({
    model: 'example',
    text: '等待关闭',
    signal: new AbortController().signal,
    delta: (text) => chunks.push(text)
  })
  await until(() => chunks.join('') === '部分')
  const root = dirname(f.calls[0]!.cwd)
  chat.close()
  await assert.rejects(running, /取消/)
  assert.ok(f.calls[0]!.child.killed.includes('SIGKILL'))
  await removed(root)
  await assert.rejects(
    chat.send({
      model: 'example',
      text: '关闭后',
      signal: new AbortController().signal,
      delta: () => {}
    }),
    /未完成本次请求/
  )
})

test('Kiro 保留 run 文本协议兼容', async () => {
  const prompts: string[] = []
  const agent = createKiro(async (args, cwd, env, signal, stdin) => {
    if (args[0] === '--version') return 'kiro-cli 3.13.0'
    if (args.includes('--list-models'))
      return JSON.stringify({ models: [{ model_id: 'auto' }, { model_id: 'example' }] })
    prompts.push(String(stdin))
    assert.ok(args.includes('--trust-tools='))
    assert.equal(args[args.indexOf('--output-format') + 1], 'text')
    return 'ok\n'
  })
  const signal = new AbortController().signal
  assert.deepEqual(
    (await agent.models()).data.map((row) => row.model),
    ['example']
  )
  assert.equal(await agent.run({ model: 'example', prompt: 'hello', cwd: process.cwd(), signal }), 'ok')
  assert.deepEqual(prompts, ['hello'])
})
