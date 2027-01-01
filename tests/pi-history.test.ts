import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Image } from '../src/core/input.ts'
import { cleanCatalog } from '../src/core/models.ts'
import type { Windows } from '../src/core/native-catalog.ts'
import { combinedDirectory, hostedId, piDirectory, type CenterCatalog } from '../src/native/hosted.ts'
import { createPiServer, type Place } from '../src/native/pi-server.ts'
import type { NativeTarget, Opened } from '../src/native/types.ts'
import { openPi, workstation, type Packet } from './pi-fixture.ts'

const efforts = (...names: string[]) => names.map((reasoningEffort) => ({ reasoningEffort }))
const windows: Windows = {
  codex: cleanCatalog({
    data: [
      {
        model: 'gpt',
        displayName: 'GPT-6.3-Astra',
        supportedReasoningEfforts: efforts('low', 'high', 'max', 'ultra', 'persistent'),
        defaultReasoningEffort: 'high',
        inputModalities: ['text', 'image']
      }
    ]
  }),
  pi: cleanCatalog({ data: [{ model: 'team/plain' }, { model: 'team/vision', images: true }] }),
  cursor: cleanCatalog({ data: [{ model: 'auto-1' }] })
}
const gpt = hostedId('codex', 'gpt')
const image: Image = { mimeType: 'image/png', data: 'iVBORw0KGgo=' }
const attachment = { type: 'image', ...image }

function root(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'bridge-window-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}
type Sent = { text: string; effort?: string; model?: string; images: Image[]; context: string }
type Setup = {
  steer?: NativeTarget['steer']
  centers?: CenterCatalog[]
  launch?: string[]
  place?: Partial<Place>
  extended?: boolean
  // 决定中心如何回应打开请求。
  open?: (thread?: string) => Partial<Opened>
}
function setup(agentDir: string | undefined, options: Setup = {}) {
  const { launch = [], place, extended = true, open = () => ({}) } = options
  const { catalog, find, resolve } = options.centers
    ? combinedDirectory(options.centers)
    : piDirectory(windows, extended)
  const opened: { model: string; agent: string; thread?: string }[] = []
  const sent: Sent[] = []
  const frames: Packet[] = []
  let cancels = 0
  const target: NativeTarget = {
    steer: options.steer,
    extended,
    catalog,
    find,
    route: resolve,
    async open(model, agent, thread) {
      opened.push({ model, agent, thread })
      return { model, ...open(thread) }
    },
    async send(text, effort, model, extra) {
      sent.push({ text, effort, model, images: extra?.images ?? [], context: extra?.context ?? '' })
    },
    cancel: () => void cancels++,
    stop() {}
  }
  const server = createPiServer(target, (frame) => frames.push(frame), launch, {
    cwd: '/project',
    agentDir,
    ...place
  })
  let id = 0
  function rpc(type: string, fields: Packet = {}): Packet {
    const key = 'r' + ++id
    server.receive({ id: key, type, ...fields })
    return frames.find((f) => f.type === 'response' && f.id === key)!
  }
  function select(name: string) {
    const row = rpc('get_available_models').data.models.find((m: Packet) => m.name.endsWith(name))
    assert.ok(row, name)
    assert.equal(rpc('set_model', { provider: row.provider, modelId: row.id }).success, true)
  }
  // 发出消息并等到交给中心。
  async function say(message: string, images: unknown[] = []) {
    const count = sent.length
    const reply = rpc('prompt', { message, images })
    assert.equal(reply.success, true, reply.error)
    for (let i = 0; i < 400 && sent.length === count && rpc('get_state').data.isStreaming; i++)
      await sleep(5)
    return sent[count]
  }
  async function turn(message: string, answer: string, images: unknown[] = []) {
    const packet = await say(message, images)
    server.event({ type: 'delta', text: answer })
    server.event({ type: 'complete', text: answer })
    return packet
  }
  const last = () => frames.filter((f) => f.type === 'message_end').at(-1)!.message
  const path = () => String(rpc('get_state').data.sessionFile)
  return { server, rpc, select, say, turn, last, path, opened, sent, frames, cancels: () => cancels }
}

test('同轮插话在确认后按顺序保存文字与图片，压缩期间等待，下一轮不重发', async (t) => {
  const inputs: { id: string; text: string; images: Image[] }[] = []
  const f = setup(root(t), {
    steer: async (_, id, text, images) => {
      inputs.push({ id, text, images })
      return true
    }
  })
  t.after(() => f.server.close())
  f.select('· GPT-6.3-Astra')
  await f.say('原任务')
  const turn = 'one'
  const entries = () =>
    f
      .rpc('get_entries')
      .data.entries.filter((e: Packet) => e.type === 'message')
      .map((e: Packet) => e.message)
  f.server.event({ type: 'steering', state: 'ready', turn })
  f.server.event({ type: 'delta', text: '先检查' })
  f.server.event({ type: 'compaction', phase: 'started' })
  const picture = { ...attachment }
  f.rpc('prompt', { message: '看图', images: [picture], streamingBehavior: 'steer' })
  picture.data = 'bad'
  await sleep(5)
  assert.equal(inputs.length, 0)
  f.server.event({ type: 'compaction', phase: 'completed' })
  await sleep(5)
  assert.equal(inputs.length, 1)
  assert.deepEqual(inputs[0].images, [image])
  assert.equal(entries().length, 1)
  f.server.event({ type: 'steering', state: 'accepted', turn, id: inputs[0].id })
  f.server.event({ type: 'delta', text: '已调整' })
  f.server.event({ type: 'complete', text: '已调整' })
  assert.deepEqual(
    entries().map((m: Packet) => [m.role, m.content[0].text]),
    [
      ['user', '原任务'],
      ['assistant', '先检查'],
      ['user', '看图'],
      ['assistant', '已调整']
    ]
  )
  assert.deepEqual(entries()[2].content[1], attachment)
  assert.equal(f.sent.length, 1)
  assert.equal(f.frames.filter((p) => p.type === 'turn_end').length, 1)
  await f.turn('继续', '完成')
  assert.deepEqual(
    f.sent.map((m) => m.text),
    ['原任务', '继续']
  )
})

test('排队的图片和文字按提交时快照交付，历史记录只在实际发送时追加', async (t) => {
  const dir = root(t)
  const f = setup(dir)
  t.after(() => f.server.close())
  f.select('· GPT-6.3-Astra')
  await f.say('一')
  const picture = { ...attachment }
  const queued = f.rpc('prompt', { message: '二', images: [picture], streamingBehavior: 'steer' })
  assert.equal(queued.data.disposition, 'queued')
  picture.data = 'QUJD'
  const history = () =>
    f
      .rpc('get_entries')
      .data.entries.filter((e: Packet) => e.type === 'message')
      .map((e: Packet) => e.message.content[0]?.text)
  assert.deepEqual(history(), ['一'])
  f.server.event({ type: 'complete', text: '甲' })
  for (let n = 0; n < 100 && f.sent.length < 2; n++) await sleep(5)
  assert.deepEqual(f.sent[1].images, [image])
  f.server.event({ type: 'complete', text: '乙' })
  assert.deepEqual(history(), ['一', '甲', '二', '乙'])
  assert.equal(f.opened.length, 1)
})

test('七档之外的强度成为单独的模型条目，选中后固定使用', async () => {
  const f = setup(undefined)
  const names = f.rpc('get_available_models').data.models.map((m: Packet) => m.name)
  assert.deepEqual(
    names.filter((name: string) => name.includes('Codex')),
    [
      '🔗 Codex · GPT-6.3-Astra',
      '🔗 Codex · GPT-6.3-Astra · Ultra',
      '🔗 Codex · GPT-6.3-Astra · Persistent'
    ]
  )
  f.select('· Ultra')
  const state = f.rpc('get_state').data
  assert.equal(state.model.reasoning, false)
  assert.deepEqual(state.model.input, ['text', 'image'])
  // Orca 会带上换模型之前保存的档位。
  assert.equal(f.rpc('set_thinking_level', { level: 'high' }).success, true)
  assert.equal(f.rpc('set_thinking_level', { level: 'ultra' }).success, false)
  assert.equal((await f.turn('一', '好')).effort, 'ultra')
  f.select('· GPT-6.3-Astra')
  assert.equal(f.rpc('get_state').data.thinkingLevel, 'high')
  f.rpc('set_thinking_level', { level: 'max' })
  const next = await f.turn('二', '好')
  assert.deepEqual([next.effort, next.model], ['max', 'gpt'])
  assert.equal(f.opened.length, 1, '同一服务内切换强度不重新接入')

  const cli = setup(undefined, { launch: ['--model', 'codex/gpt:persistent'] })
  assert.equal((await cli.turn('三', '好')).effort, 'persistent')
  const saved = setup(undefined, { launch: ['--model', 'codex/gpt:ultra', '--thinking', 'high'] })
  assert.equal((await saved.turn('四', '好')).effort, 'ultra')
  // 旧版中心不能处理子任务，不列出这些条目。
  const old = setup(undefined, { extended: false })
  assert.equal(old.rpc('get_available_models').data.models.length, 4)
})

test('同名模型在不同中心切换和恢复时分别保留对话、图片和线程，来源下线不改投', async (t) => {
  const dir = root(t)
  const centers = ['甲', '乙'].map((name, i) => ({
    name,
    source: String(i).repeat(24),
    windows,
    chat: true
  }))
  const first = setup(dir, { centers, open: () => ({ thread: 'thread-1' }) })
  first.select('甲 · Codex · GPT-6.3-Astra')
  await first.turn('甲问题', '甲回答', [attachment])
  first.select('乙 · Codex · GPT-6.3-Astra')
  const sent = await first.turn('乙问题', '乙回答')
  assert.equal(first.opened.length, 2)
  assert.equal(first.opened[1].thread, undefined)
  assert.equal(sent.context, '')
  assert.deepEqual(sent.images, [])
  const launch = ['--session', first.path()]
  first.server.close()
  const offline = setup(dir, { centers: centers.slice(0, 1), launch })
  assert.equal(offline.rpc('get_state').success, false)
  offline.server.close()
  const resumed = setup(dir, { centers, launch })
  t.after(() => resumed.server.close())
  resumed.select('甲 · Codex · GPT-6.3-Astra')
  const back = await resumed.turn('甲又问', '甲又答')
  assert.equal(resumed.opened[0].thread, undefined)
  assert.match(back.context, /甲问题[^]*甲回答/)
  assert.doesNotMatch(back.context, /乙问题|乙回答/)
  assert.deepEqual(back.images, [image])
})

test('重新打开会话后沿用模型和强度，中心保存的部分不重复发送', async (t) => {
  const dir = root(t)
  const saved: string[] = []
  const place = { saved: (path: string) => void saved.push(path) }
  const first = setup(dir, { place, open: () => ({ thread: 'thread-1', resumed: false }) })
  first.select('· GPT-6.3-Astra')
  first.rpc('set_thinking_level', { level: 'low' })
  await first.turn('第一问', '第一答')
  const path = first.path()
  assert.deepEqual(saved, [path])
  assert.equal(first.rpc('set_session_name', { name: '我的会话' }).success, true)
  // 换到其他服务时，之前的对话随消息带过去。
  first.select('plain')
  const other = await first.turn('第二问', '第二答')
  assert.match(other.context, /第一问[^]*第一答/)
  assert.equal(other.text, '第二问')
  first.server.close()

  const again = setup(dir, {
    place,
    launch: ['--mode', 'rpc', '--session', path],
    open: (thread) => ({ thread, resumed: true })
  })
  const state = again.rpc('get_state').data
  assert.equal(state.sessionFile, path)
  assert.equal(state.model.id, 'plain')
  assert.equal(again.rpc('get_entries').data.entries.length, 10)
  again.select('· GPT-6.3-Astra')
  const packet = await again.turn('第三问', '第三答')
  assert.equal(again.opened[0].thread, 'thread-1')
  assert.doesNotMatch(JSON.stringify(again.frames), /未能恢复原会话/)
  assert.ok(!packet.context.includes('第一问'), '中心已有第一轮')
  assert.match(packet.context, /第二问[^]*第二答/)
  again.server.close()

  // 中心已经没有这份会话时，补上全部对话。
  const lost = setup(dir, {
    launch: ['--session', path],
    open: () => ({ thread: 'thread-2', resumed: false })
  })
  assert.equal(lost.rpc('get_state').data.model.name, '🔗 Codex · GPT-6.3-Astra')
  const full = await lost.turn('第四问', '第四答')
  assert.ok(
    lost.frames.some(
      (p) => p.type === 'tool_execution_end' && /未能恢复原会话/.test(p.result.content[0].text)
    )
  )
  for (const text of ['第一问', '第二答', '第三答']) assert.ok(full.context.includes(text), text)
  lost.server.close()

  const fork = setup(dir, { launch: ['--fork', path], open: () => ({ thread: 'thread-3' }) })
  assert.notEqual(fork.path(), path)
  const copied = await fork.turn('分支', '好')
  assert.equal(fork.opened[0].thread, undefined)
  assert.match(copied.context, /第四问/)
})

test('会话中断后的下一条消息仍接着原来的会话，失败的消息不重复带上', async (t) => {
  let resumed = false
  const f = setup(root(t), { open: () => ({ thread: 'thread-1', resumed }) })
  f.select('· GPT-6.3-Astra')
  await f.turn('一', '答一')
  f.server.event({ type: 'lost', text: '' })
  resumed = true
  const next = await f.say('二')
  assert.equal(f.opened[1].thread, 'thread-1')
  assert.equal(next.context, '')
  f.server.event({ type: 'lost', text: '连接中断' })
  assert.equal(f.last().errorMessage, '连接中断')
  resumed = false
  const third = await f.turn('三', '答三')
  assert.ok(third.context.includes('答一') && !third.context.includes('"二"'))
})

test('额度失败后补充要求沿用 Ultra、原任务和已完成的步骤，不重放排队消息', async (t) => {
  const f = setup(root(t), {
    open: (thread) => (thread ? { thread: 'second', accountChanged: true } : { thread: 'first' })
  })
  f.select('· Ultra')
  await f.say('核对版本，发布一次')
  f.server.event({ type: 'delta', text: '已检查版本。' })
  f.server.event({
    type: 'command',
    id: 'x',
    cwd: '/project',
    text: 'check',
    status: 'completed',
    output: 'done'
  })
  f.rpc('prompt', { message: '旧队列', streamingBehavior: 'steer' })
  f.server.event({ type: 'failure', reason: 'usageLimitExceeded', text: '额度已用完' })
  assert.equal(f.sent.length, 1)
  assert.equal(f.opened.length, 1)
  const next = await f.turn('还要显示版本号', '好')
  assert.deepEqual(f.opened[1], { model: 'gpt', agent: 'codex', thread: 'first' })
  assert.deepEqual([next.model, next.effort, next.text], ['gpt', 'ultra', '还要显示版本号'])
  assert.match(next.context, /核对版本.*Interrupted by quota.*check.*done.*已检查版本/)
  assert.doesNotMatch(next.context, /旧队列|还要显示版本号/)
  assert.equal(f.sent.length, 2)
  assert.equal((await f.turn('下一步', '好')).context, '')
  assert.equal(f.opened.length, 2)
})

test('首条任务还没输出就遇限，重开窗口和一次分配失败后仍能接上任务', async (t) => {
  const dir = root(t)
  const first = setup(dir, { open: () => ({ thread: 'initial' }) })
  first.select('· GPT-6.3-Astra')
  await first.say('需要补上的原任务')
  first.server.event({ type: 'failure', reason: 'usageLimitExceeded', text: '用量上限' })
  const path = first.path()
  first.server.close()
  let attempts = 0
  const f = setup(dir, {
    launch: ['--session', path],
    open: () => {
      if (++attempts === 1) throw Error('没有可用账号')
      return { thread: 'new' }
    }
  })
  await f.say('重试一次')
  assert.match(f.last().errorMessage, /没有可用/)
  const next = await f.turn('继续', '收到')
  assert.match(next.context, /需要补上的原任务/)
  assert.doesNotMatch(next.context, /重试一次/)
  assert.deepEqual(
    f.opened.map((a) => a.thread),
    ['initial', 'initial']
  )
  assert.doesNotMatch(JSON.stringify(f.frames), /已切换/)
})

test('普通错误文字、设备限额和取消都不会触发自动换号', async () => {
  const f = setup(undefined, { open: () => ({ thread: 'initial' }) })
  f.select('· GPT-6.3-Astra')
  for (const text of ['中心当前账号的 Codex 用量已达上限。', '今天的用量已用完', 'usageLimitExceeded']) {
    await f.say('测试')
    f.server.event({ type: 'failure', text })
  }
  await f.say('取消')
  f.rpc('abort')
  f.server.event({ type: 'failure', reason: 'usageLimitExceeded', text: '取消' })
  await f.turn('继续', '收到')
  assert.equal(f.opened.length, 1)
})

test('Codex 重试是临时活动，不冒充工具、写历史或重发消息，恢复和取消都结束提示', async (t) => {
  const f = setup(root(t))
  t.after(() => f.server.close())
  f.select('· GPT-6.3-Astra')
  await f.say('测试')
  const entries = f.rpc('get_entries').data
  const retries = () => f.frames.filter((x) => x.type.startsWith('auto_retry_'))
  f.server.event({ type: 'responseWait', phase: 'waiting', elapsedSeconds: 15 })
  assert.deepEqual(retries(), [])
  const retry = () =>
    f.server.event({
      type: 'responseWait',
      phase: 'retrying',
      elapsedSeconds: 300,
      attempt: 1,
      maxAttempts: 5
    })
  retry()
  retry()
  assert.deepEqual(retries(), [
    {
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 5,
      errorMessage: 'Codex 正在重试，第 1 次重试，最多 5 次'
    }
  ])
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.rpc('get_entries').data, entries)
  f.server.event({ type: 'delta', text: '已恢复' })
  f.server.event({ type: 'responseWait', phase: 'cleared' })
  assert.equal(retries().length, 2)
  assert.equal(retries()[1].type, 'auto_retry_end')
  retry()
  f.rpc('abort')
  f.server.event({ type: 'failure', text: '取消' })
  assert.equal(retries().length, 4)
  assert.equal(retries().at(-1)?.type, 'auto_retry_end')
  assert.equal(f.sent.length, 1)
})

test('切换适配器后重试活动标明当前服务，次数和上限按实际信息独立显示', async (t) => {
  const f = setup(root(t))
  t.after(() => f.server.close())
  for (const [model, counts, message] of [
    ['Cursor · auto-1', { attempt: 7 }, 'Cursor 正在重试，第 7 次重试'],
    ['plain', { attempt: 2, maxAttempts: 8 }, 'Pi 正在重试，第 2 次重试，最多 8 次'],
    ['plain', {}, 'Pi 正在重试']
  ] as const) {
    f.select(model)
    await f.say('测试')
    f.server.event({ type: 'responseWait', phase: 'retrying', elapsedSeconds: 3, ...counts })
    assert.deepEqual(f.frames.at(-1), { type: 'auto_retry_start', ...counts, errorMessage: message })
    f.server.event({ type: 'complete', text: '完成' })
    assert.equal(f.frames.filter((x) => x.type.startsWith('auto_retry_')).at(-1)?.type, 'auto_retry_end')
  }
  assert.equal(f.sent.length, 3)
})

test('压缩只更新原生活动，不追加聊天条目、伪造用量或提前发送排队消息', async (t) => {
  const f = setup(root(t))
  t.after(() => f.server.close())
  f.select('· GPT-6.3-Astra')
  await f.say('第一轮')
  const state = () => f.rpc('get_state').data
  const phase = (phase: 'started' | 'completed') => f.server.event({ type: 'compaction', phase })
  const before = f.rpc('get_entries').data
  phase('started')
  phase('started')
  assert.ok(state().isCompacting && state().isStreaming)
  assert.equal(f.rpc('follow_up', { message: '第二轮' }).success, true)
  phase('completed')
  phase('completed')
  assert.equal(state().isCompacting, false)
  assert.equal(state().isStreaming, true)
  assert.equal(state().pendingMessageCount, 1)
  assert.equal(f.sent.length, 1)
  assert.deepEqual(f.rpc('get_entries').data, before)
  assert.deepEqual(
    f.frames.filter((x) => x.type.startsWith('compaction_')),
    [{ type: 'compaction_start' }, { type: 'compaction_end', aborted: false, willRetry: false }]
  )
  f.server.event({ type: 'complete', text: '已完成' })
  for (let i = 0; i < 100 && f.sent.length < 2; i++) await sleep(5)
  assert.equal(f.sent[1].text, '第二轮')
  assert.equal(state().isCompacting, false)
  f.server.event({ type: 'complete', text: '第二轮完成' })
  assert.doesNotMatch(readFileSync(f.path(), 'utf8'), /compaction|压缩/)
})

test('压缩超时掉线时先停止活动再结算，保留原错误，继续时无残余状态', async (t) => {
  const f = setup(root(t))
  t.after(() => f.server.close())
  f.select('· GPT-6.3-Astra')
  await f.say('开始')
  f.server.event({ type: 'compaction', phase: 'started' })
  f.server.event({ type: 'lost', text: 'Codex 压缩上下文超时。' })
  f.server.event({ type: 'compaction', phase: 'completed' })
  assert.equal(f.rpc('get_state').data.isCompacting, false)
  const ends = f.frames.filter((x) => x.type === 'compaction_end')
  assert.deepEqual(ends, [{ type: 'compaction_end', aborted: true, willRetry: false }])
  assert.ok(f.frames.indexOf(ends[0]) < f.frames.findIndex((x) => x.type === 'turn_end'))
  assert.match(f.last().errorMessage, /压缩上下文超时/)
  await f.turn('继续', '继续执行')
  assert.equal(f.opened.length, 2)
  assert.equal(f.last().stopReason, 'stop')
})

test('Orca 按上次的位置读取新条目，工具结果与回答的顺序一致', async (t) => {
  const f = setup(root(t))
  await f.turn('一', '答一')
  const { leafId } = f.rpc('get_entries').data
  await f.say('二')
  f.server.event({ type: 'delta', text: '先查看。' })
  const command = { type: 'command' as const, id: 'x', cwd: '/project', text: 'dir' }
  f.server.event({ ...command, status: 'inProgress' })
  f.server.event({ ...command, status: 'completed', output: 'a.txt' })
  f.server.event({ type: 'tool', text: '写入 a.txt' })
  f.server.event({ type: 'tool', text: '等待确认', notice: true })
  f.server.event({ type: 'delta', text: '完成' })
  f.server.event({ type: 'complete', text: '完成' })
  const { entries } = f.rpc('get_entries', { since: leafId }).data
  assert.deepEqual(
    entries.map((e: Packet) => [e.message.role, e.message.toolName ?? e.message.stopReason ?? '']),
    [
      ['user', ''],
      ['assistant', 'toolUse'],
      ['toolResult', 'bash'],
      ['assistant', 'toolUse'],
      ['toolResult', '工作机'],
      ['assistant', 'stop']
    ]
  )
  assert.deepEqual(entries.at(-1).message.content, [{ type: 'text', text: '完成' }])
  const missing = f.rpc('get_entries', { since: 'unknown' })
  assert.equal(missing.success, false)
  assert.match(missing.error, /^Entry not found/)
  assert.ok(!JSON.stringify(entries).includes('等待确认'))
})

test('图片按模型能力发送，超出大小时先缩小，做不到就说明', async (t) => {
  const calls: number[] = []
  const small = { mimeType: 'image/jpeg', data: 'QUJD' }
  let result: Image | undefined = small
  const f = setup(root(t), {
    place: {
      shrink: async (_, max) => {
        calls.push(max)
        return result
      }
    }
  })
  f.select('plain')
  assert.match(f.rpc('prompt', { message: '看图', images: [attachment] }).error, /不支持图片/)
  f.select('vision')
  const packet = await f.turn('', '一张图', [attachment])
  assert.deepEqual(packet.images, [image])
  assert.equal(packet.text, '[image]')
  assert.deepEqual(calls, [])
  const large = { ...attachment, data: 'A'.repeat(5 * 1024 * 1024) }
  assert.deepEqual((await f.turn('大图', '好', [large])).images, [small])
  assert.equal(calls[0], 4.5 * 1024 * 1024)
  result = undefined
  await f.say('大图', [large])
  assert.match(f.last().errorMessage, /图片过大/)
  assert.match(f.rpc('prompt', { message: '多', images: Array(21).fill(attachment) }).error, /20 张/)
  assert.match(
    f.rpc('prompt', { message: 'svg', images: [{ ...attachment, mimeType: 'image/svg+xml' }] }).error,
    /格式/
  )
  // 换到另一个服务时，早先的图片一起带上并注明归属。
  result = small
  f.select('· GPT-6.3-Astra')
  const moved = await f.turn('刚才的图是什么', '好', [attachment])
  assert.equal(moved.images.length, 3)
  assert.deepEqual(moved.images.at(-1), image)
  assert.match(moved.context, /first 2 attached image/)
  const old = setup(undefined, { extended: false })
  assert.match(old.rpc('prompt', { message: '看图', images: [attachment] }).error, /先升级中心/)
})

test('附件内容随消息发送，记录中只保留路径', async (t) => {
  const dir = root(t)
  const folder = join(dir, 'agent-session-attachments', '01234567-89ab-cdef-0123-456789abcdef')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, 'notes.txt')
  writeFileSync(file, '附件正文')
  const message = '总结 @"' + file + '"'
  const f = setup(dir)
  assert.match((await f.turn(message, '好')).text, /^总结[^]*附件正文/)
  assert.ok(!readFileSync(f.path(), 'utf8').includes('附件正文'))
  f.select('Cursor · auto-1')
  assert.match((await f.turn('继续', '好')).context, /附件正文/)
  const old = setup(undefined, { extended: false })
  assert.match((await old.turn(message, '好')).text, /附件正文/)
  const next = await old.turn('继续', '好')
  assert.equal(next.context, '')
})

test('旧版中心把早先的对话合并进消息，长度不超过原来的上限', async (t) => {
  const dir = root(t)
  const f = setup(dir, { extended: false })
  await f.turn('一'.repeat(3000), '答'.repeat(9000))
  await f.turn('最近一问', '最近一答')
  const path = f.path()
  f.server.close()
  const again = setup(dir, { extended: false, launch: ['--session', path] })
  const text = (await again.turn('继续', '好')).text
  assert.ok(text.includes('最近一答') && text.endsWith('Current message:\n继续'))
  assert.ok(text.length <= 24000)
  const long = setup(dir, { extended: false, launch: ['--session', path] })
  assert.equal((await long.turn('长'.repeat(24000), '好')).text.length, 24000)
})

test('子任务状态按 Orca 的格式更新，本轮结束时全部收起', async (t) => {
  const f = setup(root(t))
  await f.say('分派')
  f.server.event({
    type: 'agents',
    running: [{ id: 'c1', name: 'scout', startedAt: 5 }],
    ended: {}
  })
  const status = () => {
    const frame = f.frames.filter((x) => x.type === 'extension_ui_request').at(-1)!
    assert.deepEqual([frame.method, frame.statusKey], ['setStatus', 'orca-subagents'])
    return JSON.parse(frame.statusText)
  }
  assert.deepEqual(status(), {
    subagents: [{ id: 'c1', state: 'working', startedAt: 5, description: 'scout' }],
    ended: {}
  })
  f.server.event({ type: 'lost', text: '连接中断' })
  assert.deepEqual(status(), { subagents: [], ended: { c1: 'aborted' } })
})

test('传图期间停止会通知会话层，迟到的结果不再结算', async (t) => {
  const f = setup(root(t))
  await f.say('一')
  f.rpc('abort')
  f.rpc('abort')
  assert.equal(f.cancels(), 1)
  f.server.event({ type: 'complete', text: '' })
  assert.equal(f.frames.filter((x) => x.type === 'agent_settled').length, 1)
  assert.equal(f.last().stopReason, 'aborted')
})

test('只探测目录或没有数据目录时不写文件，参数冲突时拒绝', async (t) => {
  const dir = root(t)
  const probe = setup(dir, { launch: ['--no-session', '--no-tools'] })
  assert.equal(probe.rpc('get_state').success, true)
  const none = setup(undefined)
  await none.turn('一', '好')
  assert.ok(!existsSync(join(dir, 'sessions')) && !existsSync(none.path()))
  for (const launch of [
    ['--session', join(dir, 'x.jsonl'), '--fork', join(dir, 'x.jsonl')],
    ['--session', join(dir, 'x.jsonl'), '--no-session'],
    ['--session', join(dir, 'x.jsonl')]
  ])
    assert.equal(setup(dir, { launch }).rpc('get_state').success, false)
})

test('经由插件保存、恢复和清除聊天记录，中心不在线时稍后补发', { timeout: 40000 }, async (t) => {
  const f = await workstation(t, { agents: ['pi'], sessions: 8, chat: true })
  await f.armed('pi')
  const agentDir = root(t)
  const pi = async (args: string[] = ['--mode', 'rpc']) => {
    const chat = await openPi(f.route(), args, f.first.path, agentDir)
    t.after(() => chat.socket.destroy())
    return chat
  }
  const chat = await pi()
  assert.equal((await chat.prompt('第一问')).content, '合成响应')
  const path = (await chat.rpc('get_state')).data.sessionFile
  assert.ok(existsSync(path))
  assert.equal(f.work.snapshot().client.chats, 1)
  chat.socket.destroy()
  const again = await pi(['--mode', 'rpc', '--session', path])
  assert.equal((await again.rpc('get_state')).data.sessionFile, path)
  await again.prompt('第二问')
  assert.match(f.of('prompt').at(-1)!.context, /第一问[^]*合成响应/)
  assert.equal(f.of('start').at(-1)!.chat, 1)

  await f.act({ type: 'clearHistory' })
  assert.ok(!existsSync(path))
  assert.equal(f.of('forget').length, 1)
  assert.equal(f.work.snapshot().client.chats, 0)
  // 窗口仍可使用，但不再带上旧的对话。
  await again.prompt('第三问')
  assert.equal(f.of('prompt').at(-1)!.context, undefined)
  assert.equal(f.work.snapshot().client.chats, 1)
  await f.until((s) => s.client.chats === 1)

  f.forgetting(false)
  const partial = await f.work.act({ type: 'clearHistory' })
  assert.match(partial.error, /下次连接/)
  assert.equal(partial.client.chats, 0)
  assert.equal(f.stored()?.forgetChats, true)
  f.forgetting(true)
  await f.restart()
  await f.until(() => f.of('forget').length === 3)
  await f.until(() => !f.stored()?.forgetChats)
  await f.armed('pi')
})
