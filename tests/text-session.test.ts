import assert from 'node:assert/strict'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { HookUnavailable, ToolRefused, type TextAgent, type WorkChat } from '../src/agents/types.ts'
import { HookChannel, WorkFiles } from '../src/agents/hooked/channel.ts'
import { TextSession } from '../src/agents/session.ts'
import { unknownResult } from '../src/antigravity/mcp.ts'
import type { CodexEvent } from '../src/core/api.ts'
import type { ModelCatalog } from '../src/core/models.ts'
import { textLimit } from '../src/core/input.ts'
import type { Meter, Counts } from '../src/core/meter.ts'

const catalog: ModelCatalog = {
  data: [
    {
      model: 'test/one',
      displayName: 'One',
      isDefault: true,
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['low', 'high'].map((reasoningEffort) => ({
        reasoningEffort,
        description: ''
      }))
    },
    { model: 'two', displayName: 'Two', isDefault: false, supportedReasoningEfforts: [] }
  ],
  model: 'test/one',
  effort: 'high'
}
type Input = Parameters<TextAgent['run']>[0]
type Tool = Parameters<ConstructorParameters<typeof TextSession>[0]['tool']>[0]
function fixture(
  run: (input: Input, i: number) => string | Promise<string>,
  tool?: (data: Tool) => void,
  model = '',
  meter?: Meter,
  open?: TextAgent['open']
) {
  const inputs: Input[] = []
  const events: CodexEvent[] = []
  const fatal: string[] = []
  const calls: Tool[] = []
  const session = new TextSession({
    meter,
    adapter: {
      id: 'test',
      name: 'Test',
      open,
      requiresTools: open ? 2 : undefined,
      models: async () => catalog,
      run: async (input) => {
        inputs.push(input)
        return run(input, inputs.length - 1)
      }
    },
    catalog,
    tools: open ? 2 : undefined,
    model,
    fullAccess: false,
    windows: true,
    emit: (e) => events.push(e),
    fatal: (e) => fatal.push(e),
    tool: (data) => {
      calls.push(data)
      tool?.(data)
    }
  })
  return { session, inputs, events, fatal, calls }
}

test('文本协议在工作机工具回执后把插话交给同轮下一步，不重新执行工具', async () => {
  let delivered = 0
  const { session, inputs, events, calls } = fixture(
    (input, i) => (i === 0 ? action(input) : '已调整'),
    (tool) => {
      assert.equal(
        session.steer('增加说明', [], () => delivered++),
        true
      )
      assert.equal(delivered, 0)
      session.result({ ...tool, output: '结果' })
    }
  )
  await session.start()
  await session.send('先列文件', undefined, undefined, undefined, 'active')
  assert.equal(delivered, 1)
  assert.equal(calls.length, 1)
  assert.equal(inputs.length, 2)
  assert.doesNotMatch(inputs[0].prompt, /增加说明/)
  assert.match(inputs[1].prompt, /先列文件.*增加说明/)
  assert.match(inputs[1].prompt, /结果/)
  assert.deepEqual(events.at(-1), { type: 'complete', text: '已调整' })
  assert.equal(
    session.steer('已结束', [], () => {}),
    false
  )
  session.close()
})

test('首次和工具后的请求都检查限额，超额不重发、不关闭会话、不带出内部异常', async () => {
  const stats: Counts[] = []
  let checks = 0
  const { session, inputs, events, fatal } = fixture(
    (input, i) => {
      input.usage?.({ total: 17 + i })
      return i === 0 ? action(input) : '成功'
    },
    (tool) => session.result({ ...tool, output: 'ok' }),
    '',
    {
      quota: () => assert.fail(),
      usage: (c) => stats.push(c),
      beforeStep: () => {
        if (++checks === 2) throw Error('DO_NOT_FORWARD')
      }
    }
  )
  await session.start()
  await session.send('a', undefined, undefined, undefined, 'first')
  assert.equal(inputs.length, 1)
  assert.equal(events.at(-1)?.type, 'failure')
  assert.match(JSON.stringify(events), /用量限制/)
  assert.doesNotMatch(JSON.stringify(events), /DO_NOT_FORWARD/)
  await session.send('b', undefined, undefined, undefined, 'second')
  assert.deepEqual(stats, [{ total: 17 }, { total: 18 }])
  assert.equal(events.at(-1)?.type, 'complete')
  assert.equal(checks, 3)
  assert.equal(fatal.length, 0)
  session.close()
})
function nonce({ prompt }: Input) {
  return /"bridge":"([a-f0-9]{32})"/.exec(prompt)![1]
}
function action(input: Input, tool = 'list_files', args: Record<string, unknown> = { path: '.' }) {
  return JSON.stringify({ bridge: nonce(input), tool, args })
}

test('文本回退保留 30000 字节命令结果，允许只读分页，继续拒绝写入虚拟路径', async () => {
  const path = '.bridge-output/12345678-1234-4321-8123-0123456789ab/0.txt'
  const { session, inputs, calls, events } = fixture(
    (input, i) => {
      if (i === 0) return action(input, 'run_command', { command: 'demo' })
      if (i === 1) return action(input, 'read_file', { path })
      if (i === 2) return action(input, 'write_file', { path, content: 'denied' })
      return '完成'
    },
    (data) => {
      const output = data.tool === 'run_command' ? 'x'.repeat(29996) + 'TAIL' : 'page data'
      session.result({ ...data, output })
    }
  )
  try {
    await session.start()
    await session.send('test', undefined, undefined, undefined, 'turn')
    assert.deepEqual(
      calls.map((c) => c.tool),
      ['run_command', 'read_file']
    )
    assert.match(inputs[1].prompt, /TAIL/)
    assert.match(inputs[2].prompt, /page data/)
    assert.equal(events.at(-1)?.type, 'complete')
  } finally {
    session.close()
  }
})
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

test('四项工具只发送到工作机，每次 CLI 使用独立空目录和新标记，多轮仅保留问答', async () => {
  const actions: [string, Record<string, string>][] = [
    ['list_files', { path: '.' }],
    ['read_file', { path: 'file.txt' }],
    ['write_file', { path: 'out.txt', content: 'a:b "x"\n测试' }],
    ['run_command', { command: 'Get-Content out.txt' }]
  ]
  const { session, inputs, events, calls } = fixture(
    (input, i) => {
      assert.deepEqual(readdirSync(input.cwd), [])
      writeFileSync(join(input.cwd, 'test'), 'temporary')
      if (i < actions.length) return action(input, ...actions[i])
      return i === 4 ? '完成第一轮' : '完成第二轮'
    },
    (data) => {
      session.result({ ...data, turn: 'wrong', output: 'stale' })
      session.result({ ...data, id: 'wrong', output: 'stale' })
      session.result({ ...data, output: 'work-result-' + data.tool, error: false })
      session.result({ ...data, output: 'duplicate' })
    }
  )
  await session.start()
  assert.deepEqual(events[0], { type: 'ready', model: 'test/one', effort: 'high', fullAccess: false })
  await session.send('/原始用户问题', 'low', 'test/one', undefined, 'first')
  assert.deepEqual(
    calls.map((c) => [c.tool, c.args]),
    actions
  )
  assert.equal(new Set(calls.map((c) => c.id)).size, 4)
  assert.ok(calls.every((c) => c.turn === 'first'))
  assert.deepEqual(events.slice(1), [
    { type: 'delta', text: '完成第一轮' },
    { type: 'complete', text: '完成第一轮' }
  ])
  assert.ok(inputs.every((e) => e.model === 'test/one' && e.effort === 'low'))
  assert.match(inputs[4].prompt, /work-result-run_command/)
  assert.doesNotMatch(inputs[4].prompt, /duplicate|stale/)
  await session.send('继续', undefined, 'two', undefined, 'second')
  assert.equal(inputs[5].model, 'two')
  assert.equal(inputs[5].effort, undefined)
  assert.match(inputs[5].prompt, /原始用户问题.*完成第一轮/)
  assert.doesNotMatch(inputs[5].prompt, /work-result-/)
  assert.equal(new Set(inputs.map((e) => e.cwd)).size, 6)
  assert.equal(new Set(inputs.map(nonce)).size, 6)
  assert.ok(inputs.every((e) => !existsSync(e.cwd)))
  session.close()
})

test('无效模型、推理强度及会话状态均在运行前拒绝', async () => {
  await assert.rejects(fixture(() => '', undefined, 'bad').session.start(), /模型/)
  const { session, inputs } = fixture(() => 'answer')
  await assert.rejects(session.send('before', undefined, undefined, undefined, 't'))
  await session.start()
  await assert.rejects(session.send('x', 'low', 'two', undefined, 't'), /推理强度/)
  await assert.rejects(session.send('x', 'max', 'test/one', undefined, 't'), /推理强度/)
  await assert.rejects(session.send('x', undefined, 'absent', undefined, 't'), /模型/)
  await assert.rejects(session.send('x'))
  await assert.rejects(session.send('x'.repeat(textLimit + 1), undefined, undefined, undefined, 't'))
  assert.throws(() => session.approve())
  session.close()
  await assert.rejects(session.send('x', undefined, undefined, undefined, 't'))
  assert.equal(inputs.length, 0)
})

test('引用的 JSON、重名字段、混排文本、额外参数及越界路径都不触发工作机', async () => {
  const example = '{"bridge":"old","tool":"run_command","args":{"command":"echo example"}}'
  const bad = [
    (input: Input) => 'quoted ' + action(input),
    (input: Input) => action(input) + '\n' + action(input),
    (input: Input) => action(input).replace('"args"', '"tool":"run_command","args"'),
    (input: Input) => action(input).replace('"path"', '"path":"x","path"'),
    (input: Input) => action(input, 'list_files', { path: '.', extra: true }),
    (input: Input) => action(input, 'read_file', { path: '../a' }),
    (input: Input) => action(input, 'write_file', { path: 'C:\\foo', content: '' }),
    (input: Input) => action(input, 'run_command', { command: 'a'.repeat(32769) }),
    (input: Input) => action(input, 'run_command', { command: nonce(input) }),
    (input: Input) => action(input, 'unknown'),
    (input: Input) => action(input, 'write_file', { path: 'ok', content: { text: 'a' } })
  ]
  // 坏回复会要求重试一次，同一轮始终给出同一种，确保每一种都单独验证。
  let current: (input: Input) => string = () => example
  const { session, events, calls } = fixture((input) => current(input))
  await session.start()
  await session.send('请复述 ' + example, undefined, undefined, undefined, 'first')
  assert.deepEqual(events.at(-1), { type: 'complete', text: example })
  for (let i = 0; i < bad.length; i++) {
    current = bad[i]
    await session.send('example', undefined, undefined, undefined, 't' + i)
    assert.equal(events.at(-1)?.type, 'failure')
  }
  assert.equal(calls.length, 0)
})

test('模型误用自带工具时在同一轮内改正，连续三次才结束，其他错误不重试', async () => {
  const refuse = () => {
    throw new ToolRefused('DO_NOT_FORWARD')
  }
  // 两步各误用两次，成功的一步会重新计数。
  const plan = [refuse, refuse, action, refuse, refuse, () => '完成']
  const good = fixture(
    (input, i) => plan[i](input),
    (data) => good.session.result({ ...data, output: 'work-result' })
  )
  await good.session.start()
  await good.session.send('看下项目', undefined, undefined, undefined, 'first')
  assert.equal(good.inputs.length, 6)
  assert.equal(good.calls.length, 1)
  assert.match(good.inputs[1].prompt, /built-in tool/)
  assert.doesNotMatch(good.inputs[3].prompt, /called a built-in tool/)
  assert.match(good.inputs[5].prompt, /work-result/)
  assert.deepEqual(good.events.at(-1), { type: 'complete', text: '完成' })
  good.session.close()

  const bad = fixture(refuse)
  await bad.session.start()
  await bad.session.send('看下项目', undefined, undefined, undefined, 'first')
  assert.equal(bad.inputs.length, 3)
  assert.equal(bad.calls.length, 0)
  assert.match(JSON.stringify(bad.events.at(-1)), /没有正确调用工具/)
  assert.doesNotMatch(JSON.stringify(bad.events), /DO_NOT_FORWARD/)
  bad.session.close()

  const other = fixture(() => {
    throw Error('provider')
  })
  await other.session.start()
  await other.session.send('看下项目', undefined, undefined, undefined, 'first')
  assert.equal(other.inputs.length, 1)
  assert.match(JSON.stringify(other.events.at(-1)), /中心模型请求失败/)
  other.session.close()
})

test('取消等待中的工具，丢弃过期响应，关闭时终止待处理的 CLI 请求', async () => {
  const first = deferred<Tool>(),
    second = deferred<Tool>(),
    running = deferred<AbortSignal>()
  const { session, events, inputs } = fixture(
    (input, i) => {
      if (i < 2) return action(input)
      if (i === 2) return '完成'
      running.resolve(input.signal)
      return new Promise(() => {})
    },
    (data) => (data.turn === 'first' ? first : second).resolve(data)
  )
  await session.start()
  const old = session.send('old', undefined, undefined, undefined, 'first')
  const stale = await first.promise
  await assert.rejects(session.send('overlap', undefined, undefined, undefined, 'second'))
  session.cancel()
  await old
  assert.deepEqual(events.at(-1), { type: 'complete', text: '' })
  const next = session.send('next', undefined, undefined, undefined, 'second')
  const current = await second.promise
  session.result({ ...stale, output: 'STALE' })
  session.result({ ...current, output: 'FRESH' })
  await next
  assert.match(inputs[2].prompt, /FRESH/)
  assert.doesNotMatch(inputs[2].prompt, /STALE|"old"/)
  const last = session.send('last', undefined, undefined, undefined, 'third')
  const signal = await running.promise
  session.close()
  await last
  assert.ok(signal.aborted)
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  assert.equal(existsSync(inputs[3].cwd), false)
})

test('文本工具超过 12 次仍可完成，保持历史有界、错误脱敏、拒绝超长响应', async () => {
  const secret = 'sensitive-test-value'
  const { session, events, inputs, calls } = fixture(
    (input, i) => {
      if (i === 0) throw Error(secret)
      if (i === 1) return 'x'.repeat(262145)
      if (i < 12) return 'a'.repeat(9000)
      if (i === 32) return '完成'
      return action(input)
    },
    (data) =>
      session.result({
        ...data,
        output: calls.length === 1 ? secret : '中'.repeat(100000),
        error: calls.length === 1
      })
  )
  await session.start()
  for (let i = 0; i <= 12; i++)
    await session.send('question-' + i, undefined, undefined, undefined, String(i))
  assert.equal(events[1].type, 'failure')
  assert.equal(events[2].type, 'failure')
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  assert.equal(calls.length, 20)
  assert.match(inputs.at(-1)!.prompt, /of 20 workstation results/)
  assert.ok(inputs.every((input) => !input.prompt.includes('tool limit is reached')))
  assert.ok(inputs.every((e) => Buffer.byteLength(e.prompt) <= 256 * 1024 && !e.prompt.includes(secret)))
  assert.doesNotMatch(JSON.stringify(events), /sensitive-test-value/)
  assert.doesNotMatch(inputs[12].prompt, /question-2"/)
  assert.match(inputs[13].prompt, /denied/)
  assert.match(inputs[14].prompt, /truncated/)
})

// 超过以往所有静默上限。
const silence = 31 * 60_000

test('从原生降级后连续处理 16 个工具，每步都静默超过半小时仍可完成', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, events, calls, fatal } = fixture(
    (input, i) => {
      t.mock.timers.tick(silence)
      return i < 16 ? action(input) : '完成'
    },
    (data) => {
      t.mock.timers.tick(silence)
      session.result({ ...data, output: 'ok' })
    },
    '',
    undefined,
    async () => {
      throw new HookUnavailable()
    }
  )
  await session.start()
  await session.send('任务', undefined, undefined, { responseWait: true }, 'one')
  assert.equal(calls.length, 16)
  assert.deepEqual(
    events.filter((e) => e.type === 'responseWait').map((e) => e.phase),
    Array.from({ length: 17 }, () => ['waiting', 'cleared']).flat()
  )
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  assert.deepEqual(fatal, [])
  session.close()
})

test('原生流式输出、推理和命令各静默超过半小时，等待提示随进展清除，本轮仍可完成', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, events, fatal, calls } = fixture(
    () => assert.fail(),
    (data) => {
      t.mock.timers.tick(silence)
      session.result({ ...data, output: 'ok' })
    },
    '',
    undefined,
    async (host) => ({
      close() {},
      async send(input) {
        t.mock.timers.tick(silence)
        input.delta('开始')
        t.mock.timers.tick(silence)
        input.progress?.()
        t.mock.timers.tick(silence)
        await host.tool('run_command', { command: 'echo ok' })
        t.mock.timers.tick(silence)
        input.delta('完成')
      }
    })
  )
  await session.start()
  await session.send('任务', undefined, undefined, { responseWait: true }, 'one')
  assert.equal(calls.length, 1)
  assert.deepEqual(
    events.filter((e) => e.type === 'responseWait').map((e) => e.phase),
    ['waiting', 'cleared', 'waiting', 'cleared', 'waiting', 'cleared', 'waiting', 'cleared']
  )
  assert.deepEqual(events.at(-1), { type: 'complete', text: '开始\n\n完成' })
  t.mock.timers.tick(silence)
  assert.deepEqual(fatal, [])
  session.close()
})

test('原生长时间只有空白、用量和重试时仍等到结果，迟到事件和用量不影响下一轮', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  type Native = Parameters<WorkChat['send']>[0]
  const entered = deferred<Native>()
  const done = deferred<void>()
  const counts: Counts[] = []
  let previous!: Native
  const { session, fatal, events } = fixture(
    () => assert.fail(),
    undefined,
    '',
    { usage: (c) => counts.push(c), beforeStep() {}, quota() {} },
    async () => ({
      close() {},
      async send(input) {
        if (input.text === '第一轮') {
          previous = input
          return input.delta('完成')
        }
        entered.resolve(input)
        await done.promise
      }
    })
  )
  await session.start()
  await session.send('第一轮', undefined, undefined, undefined, 'one')
  const running = session.send('第二轮', undefined, undefined, { responseWait: true }, 'two')
  const input = await entered.promise
  t.mock.timers.tick(silence)
  previous.retry?.(9)
  input.retry?.(1, 6)
  t.mock.timers.tick(silence)
  input.retryEnd?.()
  t.mock.timers.tick(silence)
  input.retry?.(2, 6)
  t.mock.timers.tick(silence)
  previous.delta('迟到')
  previous.progress?.()
  input.delta('  \n')
  t.mock.timers.tick(silence)
  input.usage?.({ total: 8 })
  previous.usage?.({ total: 1 })
  previous.retry?.(2, 6)
  t.mock.timers.tick(silence)
  assert.equal(input.signal.aborted, false)
  input.delta('结果')
  done.resolve()
  await running
  assert.deepEqual(events.at(-1), { type: 'complete', text: '  \n结果' })
  assert.deepEqual(fatal, [])
  assert.deepEqual(counts, [{ total: 8 }])
  assert.deepEqual(
    events.filter((e) => e.type === 'responseWait').map((e) => e.phase),
    ['waiting', 'retrying', 'cleared', 'waiting', 'retrying', 'cleared']
  )
  assert.doesNotMatch(JSON.stringify(events), /迟到/)
})

test('上游先于工作机回执退出时释放串行队列，迟到回执不影响下一轮', async (t) => {
  const issued = deferred<Tool>()
  const { session, calls, events } = fixture(
    () => assert.fail(),
    (data) => {
      if (data.turn === 'one') issued.resolve(data)
      else session.result({ ...data, output: '新结果' })
    },
    '',
    undefined,
    async (host) => ({
      close() {},
      async send(input) {
        const result = host.tool('list_files', { path: '.' })
        if (input.text === '第一轮') {
          void result.catch(() => {})
          await issued.promise
          throw Error('upstream failed')
        }
        input.delta(await result)
      }
    })
  )
  t.after(() => session.close())
  await session.start()
  await session.send('第一轮', undefined, undefined, undefined, 'one')
  assert.equal(events.at(-1)?.type, 'failure')
  const next = session.send('第二轮', undefined, undefined, undefined, 'two')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 2)
  session.result({ ...calls[0], output: '迟到' })
  await next
  assert.deepEqual(events.at(-1), { type: 'complete', text: '新结果' })
})

test('文本通道长时间无进展也不结束会话，取消后同一会话可继续', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const reply = deferred<string>()
  const { session, inputs, events, fatal } = fixture((_input, i) =>
    i === 0 ? new Promise<string>(() => {}) : reply.promise
  )
  await session.start()
  const first = session.send('取消', undefined, undefined, undefined, 'one')
  t.mock.timers.tick(silence)
  assert.equal(inputs[0].signal.aborted, false)
  session.cancel()
  await first
  const next = session.send('等待', undefined, undefined, undefined, 'two')
  t.mock.timers.tick(silence)
  assert.equal(inputs[1].signal.aborted, false)
  reply.resolve('完成')
  await next
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  assert.deepEqual(fatal, [])
  session.close()
})

test('适配器迟退时，取消后的旧轮次工具请求不会执行或污染新轮次', async () => {
  const late = deferred<string>()
  const next = deferred<string>()
  const { session, inputs, calls, events } = fixture((_input, i) =>
    i === 0 ? late.promise : next.promise
  )
  await session.start()
  const old = session.send('old', undefined, undefined, undefined, 'first')
  session.cancel()
  await old
  assert.ok(inputs[0].signal.aborted)
  const current = session.send('current', undefined, undefined, undefined, 'second')
  late.resolve(action(inputs[0], 'run_command', { command: 'echo late' }))
  next.resolve('new reply')
  await current
  assert.equal(calls.length, 0)
  assert.deepEqual(events.slice(1), [
    { type: 'complete', text: '' },
    { type: 'delta', text: 'new reply' },
    { type: 'complete', text: 'new reply' }
  ])
})

test('工作机的超长结果截断后交给模型，同一轮继续', async () => {
  const output = 'a'.repeat(2_000_000)
  const text = fixture(
    (input, i) => (i === 0 ? action(input) : 'ok'),
    (data) => text.session.result({ ...data, output })
  )
  await text.session.start()
  await text.session.send('oversized', undefined, undefined, undefined, 'one')
  assert.match(text.inputs[1].prompt, /a{24000} \[truncated\]/)
  assert.deepEqual(text.events.at(-1), { type: 'complete', text: 'ok' })
  text.session.close()

  const native = fixture(
    () => assert.fail(),
    (data) => native.session.result({ ...data, output }),
    '',
    undefined,
    async (host) => ({
      close() {},
      async send(input) {
        const result = await host.tool('run_command', { command: 'demo' })
        assert.match(result, /^a{48000}\n\[truncated: first 48000 of 2000000 characters/)
        input.delta('ok')
      }
    })
  )
  await native.session.start()
  await native.session.send('oversized', undefined, undefined, undefined, 'one')
  assert.deepEqual(native.events.at(-1), { type: 'complete', text: 'ok' })
  native.session.close()
})

test('原生正文很长时完整送达，不因长度中断', async () => {
  const part = '长'.repeat(300_000)
  const { session, events } = fixture(
    () => assert.fail(),
    undefined,
    '',
    undefined,
    async () => ({
      close() {},
      async send(input) {
        for (let i = 0; i < 3; i++) input.delta(part)
      }
    })
  )
  await session.start()
  await session.send('长文', undefined, undefined, undefined, 'one')
  const last = events.at(-1)!
  assert.ok(last.type === 'complete' && last.text === part.repeat(3))
  session.close()
})

test('工具回执超过半小时才到仍然有效', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = deferred<Tool>()
  const { session, inputs, events, fatal } = fixture(
    (input, i) => (i === 0 ? action(input) : '完成'),
    pending.resolve
  )
  await session.start()
  const running = session.send('x', undefined, undefined, undefined, 'id')
  const tool = await pending.promise
  t.mock.timers.tick(silence)
  session.result({ ...tool, output: '很晚的结果' })
  await running
  assert.match(inputs[1].prompt, /很晚的结果/)
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  assert.deepEqual(fatal, [])
  session.close()
})

// 前两次回执格式错误，之后恢复正常。
const receipts = [{ output: 5 }, { output: 'ok', error: 'yes' }, { output: '正常结果' }]

test('回执格式错误时原生会话的模型得知结果未知，同一轮继续调用工具', async () => {
  const seen: string[] = []
  const { session, calls, events, fatal } = fixture(
    () => assert.fail(),
    (data) => session.result({ ...data, ...receipts[calls.length - 1] }),
    '',
    undefined,
    async (host) => ({
      close() {},
      async send(input) {
        for (const _ of receipts)
          seen.push(await host.tool('list_files', { path: '.' }).catch((e: Error) => e.message))
        input.delta('完成')
      }
    })
  )
  await session.start()
  await session.send('任务', undefined, undefined, undefined, 'one')
  assert.deepEqual(seen, [unknownResult, unknownResult, '正常结果'])
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  assert.deepEqual(fatal, [])
  session.close()
})

test('回执格式错误时文本协议的同一轮继续，之后的结果照常使用', async () => {
  const { session, inputs, calls, events, fatal } = fixture(
    (input, i) => (i < receipts.length ? action(input) : '完成'),
    (data) => session.result({ ...data, ...receipts[calls.length - 1] })
  )
  await session.start()
  await session.send('任务', undefined, undefined, undefined, 'one')
  assert.equal(calls.length, receipts.length)
  assert.match(inputs[3].prompt, /正常结果/)
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  assert.deepEqual(fatal, [])
  session.close()
})

test('回执格式错误时文本协议的模型得知结果未知', async () => {
  const { session, inputs } = fixture(
    (input, i) => (i === 0 ? action(input) : '完成'),
    (data) => session.result({ ...data, output: 5 })
  )
  await session.start()
  await session.send('任务', undefined, undefined, undefined, 'one')
  session.close()
  assert.ok(inputs[1].prompt.includes(unknownResult))
})

test('回执格式错误时 Hook 通道的模型得知结果未知', async () => {
  const identity = { version: '1.0.0', hashes: {} }
  let result: Record<string, unknown> = {}
  const { session, events } = fixture(
    () => assert.fail(),
    (data) => session.result({ ...data, output: 5 }),
    '',
    undefined,
    async (host) => ({
      close() {},
      async send(input) {
        const channel = new HookChannel(host, new WorkFiles(host), identity, () => {})
        try {
          const { url, challenge } = JSON.parse(await channel.listen())
          channel.onReady(() => {})
          const post = async (body: object) => {
            const headers = { 'Content-Type': 'application/json' }
            const reply = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
            return (await reply.json()) as Record<string, unknown>
          }
          const { ready } = await post({ type: 'hello', challenge, ...identity })
          await post({ type: 'ready', ready })
          const args = { command: 'demo' }
          result = await post({ type: 'call', name: 'shell', id: 'one', op: 'shell', args })
        } finally {
          channel.close()
        }
        input.delta('完成')
      }
    })
  )
  await session.start()
  await session.send('任务', undefined, undefined, undefined, 'one')
  session.close()
  assert.deepEqual(events.at(-1), { type: 'complete', text: '完成' })
  assert.equal(result.message, unknownResult)
})
