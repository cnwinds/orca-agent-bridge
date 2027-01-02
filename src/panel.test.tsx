import { assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import {
  agentNames,
  initialState,
  providerIds,
  type Action,
  type CliItem,
  type Session,
  type State
} from './protocol'
import * as panel from './panel'

function sample() {
  const s = initialState()
  s.name = '家里的电脑'
  s.version = '0.177.4'
  s.runtime = { ...s.runtime, status: 'ready', source: 'system' }
  s.workspace = { id: 'w1', name: '项目一', path: 'D:\\demo' }
  s.host.addresses = ['127.0.0.1', '192.168.10.2']
  return s
}
function online() {
  const s = sample()
  s.client = { status: 'online', code: '', host: '个人中心', saved: true, agents: ['codex', 'pi'] }
  s.nativeCommands = { pi: 'managed' }
  return s
}
function ready(fullAccess = false) {
  const s = online()
  s.native = {
    status: 'armed',
    grantId: 'first',
    path: s.workspace!.path,
    providers: ['codex', 'pi'],
    fullAccess
  }
  return s
}
function active(fullAccess = false, ...others: Partial<Session>[]) {
  const s = ready(fullAccess)
  const session: Session = {
    id: 's1',
    project: '项目一',
    path: s.workspace!.path,
    agent: 'codex',
    model: 'gpt-6.3-astra',
    status: 'ready',
    fullAccess,
    approval: null
  }
  s.sessions = [session, ...others.map((other) => ({ ...session, ...other }))]
  return s
}
function running() {
  const s = sample()
  s.host.running = true
  s.host.address = '192.168.10.2'
  return s
}

async function render(s: State) {
  const actions: Action[] = []
  let scans = 0
  const snapshot = () => JSON.parse(JSON.stringify(s)) as State
  const host = mockHost({
    requests: {
      'bridge.state': snapshot,
      'bridge.discoverPools': () => {
        scans++
        return snapshot()
      },
      'bridge.act': (input) => {
        actions.push(input)
        s.rev++
        return snapshot()
      }
    }
  })
  const view = await mount(panel, { host })
  return {
    view,
    actions,
    scans: () => scans,
    post: async () => {
      s.rev++
      await view.post('bridge.changed', snapshot())
    }
  }
}
async function clean(view: TestPanel) {
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.persisted.plugin, {})
  assert.deepEqual(view.persisted.storage, {})
  await view.unmount()
}

const tabs = { label: '使用方式' }
const back = { text: '‹ 返回' }
const settings = { label: '中心设置' }
const more = { type: 'Collapsible', label: '更多' }
const full = { type: 'Switch', label: /「.+」完全访问$/ }
const idle = { type: 'Collapsible', label: /^(其他)?空闲会话 · / }
const authorize = { type: 'Button', text: '会话授权' }
const revoke = { type: 'Button', text: '撤销会话授权' }
const allowFull = { text: '确认开启完全访问' }
const device = (label: string) => ({ type: 'ListItem', label })
const station = (name: string) => ({ type: 'ListItem', text: new RegExp('^' + name + '(?:\\s|$)') })
const add = { label: '开放其他服务' }

test('准备期间保留配对输入，下载显示进度且不影响配对', async () => {
  const s = sample()
  s.runtime = initialState().runtime
  const { view, actions, post } = await render(s)
  const connect = { type: 'Button', text: '连接' }
  assert.ok(view.find({ label: '正在检查 Codex CLI' }))
  assert.ok(!view.find({ text: /仅 Codex 及沙箱命令/ }))
  assert.ok(String(view.find({ label: 'Codex CLI说明' })?.props.tooltip).includes('沙箱命令'))
  assert.equal(view.find(connect)?.disabled, true)
  await view.type({ label: '一次性邀请' }, 'sample-invite')
  assert.equal(view.find(connect)?.disabled, false)
  s.runtime = { status: 'downloading', source: 'managed', received: 1024, total: 0, message: '' }
  await post()
  assert.ok(view.find({ text: '已下载 1.00 KiB' }))
  assert.equal(view.find({ type: 'Progress' })?.props.value, undefined)
  assert.equal(view.find(connect)?.disabled, false)
  s.runtime.received = 2 * 1024 * 1024
  s.runtime.total = 8 * 1024 * 1024
  await post()
  assert.equal(view.find({ type: 'Progress' })?.props.value, 25)
  assert.ok(view.find({ text: '已下载 2.00 MiB / 8.00 MiB' }))
  s.runtime.status = 'verifying'
  await post()
  assert.ok(view.find({ label: '正在校验 Codex CLI' }))
  assert.equal(view.find(connect)?.disabled, false)
  s.runtime.status = 'ready'
  await post()
  assert.equal(view.valueOf({ label: '一次性邀请' }), 'sample-invite')
  assert.equal(view.find(connect)?.disabled, false)
  await view.press(connect)
  assert.deepEqual(actions, [{ type: 'pair', name: s.name, invitation: 'sample-invite' }])
  await clean(view)
})

test('准备失败时仅显示一次错误，可重试，失败不影响重连和启动中心', async () => {
  const s = online()
  s.client.status = 'offline'
  s.runtime.status = 'error'
  s.runtime.message = '下载连接已中断。'
  s.error = s.runtime.message
  const { view, actions, post } = await render(s)
  assert.equal(view.findAll({ text: s.error }).length, 1)
  assert.ok(!view.find({ text: /仅 Codex 及沙箱命令/ }))
  assert.ok(String(view.find({ label: 'Codex CLI说明' })?.props.tooltip).includes('沙箱命令'))
  assert.equal(view.find({ text: '重新连接' })?.disabled, false)
  await view.select(tabs, 'center')
  assert.equal(view.find({ text: '启动中心' })?.disabled, false)
  s.runtime = initialState().runtime
  s.error = ''
  await view.press({ text: '重试' })
  assert.deepEqual(actions, [{ type: 'retryRuntime' }])
  assert.ok(!view.find({ text: '重试' }))
  s.runtime = { ...s.runtime, status: 'ready', source: 'system' }
  await post()
  assert.equal(view.find({ text: '启动中心' })?.disabled, false)
  await view.select(tabs, 'work')
  assert.equal(view.find({ text: '重新连接' })?.disabled, false)
  await clean(view)
})

test('工作机通过邀请配对并核对号码，邀请不写入偏好', async () => {
  const s = sample()
  const { view, actions, post } = await render(s)
  await view.type({ label: '一次性邀请' }, ' demo-invite ')
  s.client = { status: 'pending', code: '456 837', host: '个人中心', saved: false }
  await view.press({ type: 'Button', text: '连接' })
  assert.deepEqual(actions, [{ type: 'pair', name: s.name, invitation: 'demo-invite' }])
  assert.ok(view.find({ text: '456 837' }))
  assert.ok(view.find({ text: '待确认' }))
  assert.ok(!JSON.stringify(view.tree()).includes('demo-invite'))
  s.client.status = 'connecting'
  await post()
  await view.press({ text: '取消连接' })
  assert.deepEqual(actions[1], { type: 'disconnect' })
  await clean(view)
})

test('就绪后只说明在 Pi Chat 选择中心模型，缺少的服务单独提示', async () => {
  const s = online()
  s.client.configuring = true
  const { view, post } = await render(s)
  assert.ok(view.find({ text: '同步中' }))
  assert.ok(view.find({ label: '正在同步中心模型' }))
  assert.ok(!view.find(full))
  const next = ready()
  s.client.configuring = false
  s.native = next.native
  s.client.agents = ['codex', 'pi', 'claude']
  s.client.catalogErrors = { claude: '等待中心返回模型列表超时，请稍后重试。' }
  await post()
  assert.ok(view.find({ text: '已就绪' }))
  assert.ok(view.find({ label: '模型使用说明' }))
  assert.ok(!view.find({ text: /新建 Pi Chat/ }))
  await view.press({ label: '模型使用说明' })
  assert.ok(view.find({ text: '新建 Pi Chat，选择带 🔗 的模型。' }))
  assert.ok(view.find({ text: 'Codex、Pi' }))
  assert.ok(view.find({ text: /^Claude 暂不可用/ }))
  assert.ok(view.find({ text: /^Claude 暂不可用.*超时/ }))
  assert.ok(!view.find({ text: /^Claude .*登录/ }))
  assert.ok(!view.find({ text: /Codex Chat|Antigravity Chat|Command|一键配置|授权/ }))
  assert.ok(!view.find({ type: 'Textarea' }))
  // 后台重新同步时不清空已经可用的内容。
  s.client.configuring = true
  await post()
  assert.ok(view.find({ text: 'Codex、Pi' }))
  await clean(view)
})

test('等待权限、没有开放模型和目录不可用时各说明一次，没有打开项目时不能修改权限', async () => {
  const s = online()
  delete s.client.agents
  const { view, post } = await render(s)
  assert.ok(view.find({ label: '正在读取设备权限' }))
  s.client.agents = []
  await post()
  assert.ok(view.find({ text: /^中心还没有为这台电脑开放模型/ }))
  s.client.agents = ['pi']
  await post()
  assert.ok(view.find({ text: '中心模型暂不可用，会自动重试。' }))
  assert.ok(view.find({ text: '未接入' }))
  assert.ok(!view.find(full))
  // 其他项目仍可新建会话，权限开关要等打开项目后才显示。
  s.workspace = null
  s.native = { status: 'armed', path: '', providers: ['pi'], fullAccess: false }
  await post()
  assert.ok(view.find({ text: '已就绪' }))
  assert.ok(view.find({ label: '模型使用说明' }))
  assert.ok(!view.find(full))
  await clean(view)
})

test('使用中显示服务和模型，可停止，排队时显示倒计时并可取消', async () => {
  const s = active()
  const [session] = s.sessions
  Object.assign(session, { label: 'GPT-6.3 Astra', effort: 'high', status: 'starting' })
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ text: '使用中' }))
  assert.ok(view.find({ text: 'Codex · GPT-6.3 Astra · high' }))
  assert.ok(view.find({ label: '正在接入' }))
  assert.ok(!view.find({ text: '停止' }))
  session.status = 'busy'
  session.waitSeconds = 8
  await post()
  assert.ok(view.find({ label: '排队中 · 8 秒' }))
  await view.press({ text: '取消排队' })
  delete session.waitSeconds
  await post()
  assert.ok(view.find({ label: '正在处理' }))
  session.status = 'ready'
  await view.press({ text: '停止' })
  assert.deepEqual(actions, [
    { type: 'cancel', id: 's1' },
    { type: 'cancel', id: 's1' }
  ])
  assert.ok(!view.find({ text: '停止' }))
  await clean(view)
})

test('同一中心三个项目会话只显示一个项目开关，运行中自动移出折叠组', async () => {
  const s = active(
    true,
    { id: 'two', effort: 'ultra', status: 'busy' },
    { id: 'three', agent: 'pi', model: 'team/a' }
  )
  s.client.id = 'primary'
  s.centers = [s.client]
  for (const session of s.sessions)
    Object.assign(session, { center: s.client.host, centerId: s.client.id, access: 'project' })
  Object.assign(s.sessions[0], { project: '项目二', path: 'D:\\next', effort: 'max' })
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ label: '添加中心' }))
  assert.ok(!view.find({ text: 'Codex、Pi' }))
  await view.press({ label: '模型使用说明' })
  assert.ok(view.find({ text: /Codex、Pi。新建 Pi Chat/ }))
  await view.press({ label: '模型使用说明' })
  assert.ok(view.find({ text: 'Codex · gpt-6.3-astra · ultra' }))
  assert.ok(view.find({ label: '空闲会话 · 2' }))
  assert.ok(!view.find({ text: '项目二' }))
  assert.ok(!view.find({ text: 'Pi · team/a' }))
  assert.equal(view.findAll({ text: s.client.host }).length, 1)
  assert.equal(view.findAll({ type: 'Switch' }).length, 1)
  assert.equal(view.valueOf({ label: '「项目一」完全访问' }), true)
  assert.ok(!view.find({ text: /跟随项目设置|不再询问|项目完全访问/ }))
  await view.toggle(idle)
  assert.ok(view.find({ text: '项目二' }))
  assert.ok(view.find({ text: 'Codex · gpt-6.3-astra · max' }))
  assert.equal(view.findAll({ text: '项目完全访问' }).length, 1)
  assert.equal(view.findAll({ type: 'Switch' }).length, 1)
  assert.ok(view.find({ text: 'Pi · team/a' }))
  s.sessions[1].waitSeconds = 4
  await post()
  assert.ok(view.find({ text: 'Pi · team/a' }))
  await view.toggle(idle)
  s.sessions[1].status = 'ready'
  delete s.sessions[1].waitSeconds
  s.sessions[2].status = 'busy'
  await post()
  assert.ok(view.find({ text: 'Pi · team/a' }))
  assert.ok(!view.find({ text: / · ultra$/ }))
  await view.press({ text: '停止' })
  assert.deepEqual(actions, [{ type: 'cancel', id: 'three' }])
  s.sessions[2].status = 'ready'
  await post()
  assert.ok(view.find({ label: '空闲会话 · 3' }))
  assert.ok(view.find({ text: '已就绪' }))
  assert.ok(!view.find({ text: '使用中' }))
  await clean(view)
})

test('各适配器只按真实状态展示项目、模型、档位和权限，不隐藏接入、审批与停止', async () => {
  const s = active()
  const session = s.sessions[0]
  const { view, post } = await render(s)
  for (const agent of providerIds) {
    Object.assign(session, { agent, status: 'starting', access: 'ask', model: 'sample' })
    await post()
    assert.ok(!view.find(idle))
    assert.ok(view.find({ text: agentNames[agent] + ' · sample' }))
    assert.ok(view.find({ label: '正在接入' }))
    assert.ok(!view.find({ text: '停止' }))
    session.status = 'busy'
    session.approval = { id: agent, command: 'ls', cwd: session.path, reason: '' }
    await post()
    assert.ok(view.find({ text: '等你确认' }))
    assert.ok(view.find({ text: '停止' }))
    assert.ok(!view.find(authorize))
    session.approval = null
    session.access = 'relay'
    await post()
    assert.ok(view.find({ text: '中转 · 逐次审批' }))
    assert.ok(!view.find(authorize))
    assert.ok(!view.find(revoke))
  }
  await clean(view)
})

test('临时授权空闲时仍可一键撤销，切中心和重连不误授，撤权过渡状态可见', async () => {
  const s = active(false, {
    id: 'other',
    agent: 'pi',
    model: 'team/a',
    access: 'session',
    center: '备用',
    centerId: 'b',
    fullAccess: true
  })
  s.client.id = 'a'
  s.centers = [s.client, { ...s.client, id: 'b', host: '备用' }]
  const second = s.sessions[1]
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ label: '其他空闲会话 · 1' }))
  assert.ok(view.find({ text: '项目一 · 备用 · 空闲' }))
  assert.ok(view.find({ label: '个人中心 · 「项目一」完全访问' }))
  assert.ok(view.find({ text: 'Pi · team/a' }))
  assert.equal(view.find(revoke)?.disabled, false)
  await view.toggle(idle)
  s.client = s.centers[1]
  s.centers[1].status = 'connecting'
  await post()
  assert.ok(view.find({ text: 'Codex · gpt-6.3-astra' }))
  await view.toggle(idle)
  second.access = 'ask'
  await view.press(revoke)
  assert.deepEqual(actions, [{ type: 'setSessionAccess', id: 'other', fullAccess: false }])
  assert.ok(view.find({ text: /本轮仍有完全访问权限/ }))
  assert.ok(!view.find(revoke))
  second.fullAccess = false
  await post()
  assert.ok(view.find({ label: '空闲会话 · 2' }))
  await view.toggle(idle)
  assert.ok(!view.find(authorize))
  await clean(view)
})

test('会话确认跟随同一个任务，收起、所属中心离线或出现审批时清除旧确认', async () => {
  const s = active()
  s.client.id = 'a'
  s.centers = [s.client, { ...s.client, id: 'b', host: '备用' }]
  const session = s.sessions[0]
  Object.assign(session, { access: 'ask', center: '备用', centerId: 'b' })
  const { view, actions, post } = await render(s)
  const confirm = { text: '确认开启本会话完全访问' }
  await view.toggle(idle)
  await view.press(authorize)
  await view.toggle(idle)
  await view.toggle(idle)
  assert.ok(!view.find(confirm))
  await view.press(authorize)
  session.status = 'busy'
  await post()
  assert.ok(view.find(confirm))
  assert.ok(!view.find(idle))
  s.centers[1].status = 'offline'
  await post()
  assert.ok(!view.find(confirm))
  assert.ok(!view.find(authorize))
  s.centers[1].status = 'online'
  await post()
  assert.ok(!view.find(confirm))
  await view.press(authorize)
  session.approval = { id: 'request', command: 'ls', cwd: session.path, reason: '' }
  await post()
  assert.ok(!view.find(confirm))
  assert.ok(!view.find(authorize))
  session.approval = null
  await post()
  assert.ok(!view.find(confirm))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('运行中打开会话授权后任务结束，确认仍可见，旧中心只显示已知权限', async () => {
  const s = active(false, { id: 'old', fullAccess: true })
  const current = s.sessions[0]
  Object.assign(current, { access: 'ask', status: 'busy' })
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ text: '完全访问' }))
  assert.ok(!view.find(revoke))
  assert.equal(view.findAll(authorize).length, 1)
  await view.press(authorize)
  current.status = 'ready'
  await post()
  assert.equal(view.valueOf(idle), true)
  await view.press({ text: '确认开启本会话完全访问' })
  assert.deepEqual(actions, [{ type: 'setSessionAccess', id: current.id, fullAccess: true }])
  await clean(view)
})

test('折起服务列表后仍展示同步异常和中转风险，添加中心与项目权限互不影响', async () => {
  const s = active()
  s.client.hasRelays = true
  s.client.catalogErrors = { pi: '目录没有更新。' }
  s.client.usage = 'off'
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ text: /Pi 本次同步失败.*目录没有更新/ }))
  assert.ok(view.find({ text: /两台中心均可见对话/ }))
  assert.ok(!view.find({ text: '中心已关闭用量统计。' }))
  await view.toggle(more)
  assert.ok(view.find({ text: '中心已关闭用量统计。' }))
  await view.press({ label: '添加中心' })
  assert.ok(view.find({ label: '一次性邀请' }))
  await view.press({ label: '收起添加中心' })
  assert.ok(!view.find({ label: '一次性邀请' }))
  assert.ok(view.find(full))
  s.workspace = null
  await post()
  assert.ok(!view.find(full))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('等待模型时显示时长，明确重试才显示次数，压缩、排队和审批优先', async () => {
  const s = active()
  const [session] = s.sessions
  session.status = 'busy'
  session.responseWait = { phase: 'waiting', elapsedSeconds: 36 }
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ label: '正在等待模型响应' }))
  assert.ok(view.find({ text: '已等待 36 秒' }))
  assert.ok(!view.find({ text: /第 .* 次重试/ }))
  session.responseWait = { phase: 'retrying', elapsedSeconds: 300 }
  await post()
  assert.ok(view.find({ label: '正在重试' }))
  assert.ok(view.find({ text: '已等待 300 秒' }))
  session.agent = 'cursor'
  session.responseWait = { ...session.responseWait, attempt: 7 }
  await post()
  assert.ok(view.find({ text: '已等待 300 秒 · 第 7 次重试' }))
  assert.ok(!view.find({ text: /最多 .* 次/ }))
  session.agent = 'codex'
  session.responseWait = { ...session.responseWait, attempt: 1, maxAttempts: 5 }
  await post()
  assert.ok(view.find({ text: '已等待 300 秒 · 第 1 次重试 · 最多 5 次' }))
  session.waitSeconds = 5
  await post()
  assert.ok(view.find({ label: '排队中 · 5 秒' }))
  assert.ok(!view.find({ label: '正在重试' }))
  delete session.waitSeconds
  session.compaction = { elapsedSeconds: 6, timeoutSeconds: 1800 }
  await post()
  assert.ok(view.find({ label: '正在压缩上下文' }))
  assert.ok(!view.find({ text: /第 1 次重试/ }))
  delete session.compaction
  session.approval = { id: 'test', command: 'pwd', cwd: session.path, reason: '' }
  await post()
  assert.ok(!view.find({ label: '正在重试' }))
  session.approval = null
  await post()
  await view.press({ text: '停止' })
  assert.deepEqual(actions, [{ type: 'cancel', id: session.id }])
  delete session.responseWait
  await post()
  assert.ok(view.find({ label: '正在处理' }))
  await clean(view)
})

test('忙碌且压缩时显示已等和超时秒数，不虚构百分比，完成后恢复原文案', async () => {
  const s = active()
  const [session] = s.sessions
  session.status = 'busy'
  const { view, post } = await render(s)
  assert.ok(view.find({ label: '正在处理' }))
  assert.ok(!view.find({ label: /正在压缩上下文/ }))
  session.compaction = { elapsedSeconds: 1901 }
  await post()
  assert.ok(view.find({ text: '已等待 1901 秒' }))
  assert.ok(!view.find({ text: /最长 30 分钟/ }))
  session.compaction = { elapsedSeconds: 4, timeoutSeconds: 1800 }
  await post()
  assert.ok(view.find({ label: '正在压缩上下文' }))
  assert.ok(view.find({ text: '已等待 4 秒 · 最长 30 分钟' }))
  assert.ok(!view.find({ type: 'Progress' }))
  assert.ok(view.find({ text: '停止' }))
  session.compaction = { elapsedSeconds: 17, timeoutSeconds: 1800 }
  await post()
  assert.ok(view.find({ text: '已等待 17 秒 · 最长 30 分钟' }))
  session.compaction = { elapsedSeconds: 1800, timeoutSeconds: 1800 }
  await post()
  assert.ok(view.find({ text: '已等待 30 分钟，等待中心确认结果' }))
  delete session.compaction
  await post()
  assert.ok(view.find({ label: '正在处理' }))
  assert.ok(!view.find({ label: /正在压缩上下文/ }))
  assert.ok(!view.find({ text: /已等待/ }))
  await clean(view)
})

test('压缩只在忙碌时显示，且不挤掉审批和停止按钮', async () => {
  const s = active()
  const [session] = s.sessions
  session.status = 'starting'
  session.compaction = { elapsedSeconds: 6, timeoutSeconds: 1800 }
  const { view, post } = await render(s)
  assert.ok(view.find({ label: '正在接入' }))
  assert.ok(!view.find({ label: /正在压缩上下文/ }))
  session.status = 'busy'
  await post()
  assert.ok(view.find({ label: '正在压缩上下文' }))
  assert.ok(view.find({ text: '已等待 6 秒 · 最长 30 分钟' }))
  session.approval = { id: 'approval-1', command: 'ls', cwd: 'D:\\demo', reason: '' }
  await post()
  assert.ok(view.find({ text: '等你确认' }))
  assert.ok(!view.find({ label: '正在压缩上下文' }))
  assert.ok(view.find({ text: '停止' }))
  await clean(view)
})

test('多个会话分别显示所属项目和进度，切换项目后仍能单独停止', async () => {
  const s = active(
    false,
    { id: 's2', project: '项目二', path: 'D:\\next', agent: 'pi', model: 'team/a', fullAccess: true },
    { id: 's3', model: 'gpt-next', status: 'busy' }
  )
  s.sessions[1].status = 'busy'
  s.workspace = { id: 'w3', name: '项目三', path: 'D:\\third' }
  s.native.path = s.workspace.path
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ text: 'Codex · gpt-6.3-astra' }))
  assert.ok(view.find({ text: 'Codex · gpt-next' }))
  assert.ok(view.find({ text: 'Pi · team/a' }))
  assert.ok(view.find({ text: '项目二' }))
  assert.ok(view.find({ text: '完全访问' }))
  assert.ok(view.find({ label: '「项目三」完全访问' }))
  assert.equal(view.findAll({ label: '正在处理' }).length, 2)
  assert.ok(view.find({ label: '模型使用说明' }), '有会话时仍可新建')
  assert.ok(!view.find({ text: /切回/ }))
  s.sessions[2].status = 'ready'
  await post()
  await view.press({ text: '停止' })
  assert.deepEqual(actions, [{ type: 'cancel', id: 's2' }])
  // 开关只针对当前项目，这个项目没有任务时不提示会停止。
  await view.toggle(full)
  assert.ok(view.find({ text: /^在「项目三」中/ }))
  assert.ok(!view.find({ text: /任务会停止/ }))
  await clean(view)
})

test('开启完全访问需要确认，授权变化后旧确认失效，关闭立即生效', async () => {
  const s = ready()
  const { view, actions, post } = await render(s)
  assert.equal(view.valueOf(full), false)
  await view.toggle(full)
  assert.deepEqual(actions, [])
  assert.ok(view.find({ text: /所选中心的直连模型.*执行命令.*项目外.*联网.*中转模型仍逐次审批/ }))
  assert.ok(!view.find({ text: /任务会停止/ }))
  await view.press({ text: '取消' })
  assert.equal(view.valueOf(full), false)
  await view.toggle(full)
  s.native.grantId = 'second'
  await post()
  assert.ok(!view.find(allowFull))
  s.sessions = active().sessions
  await post()
  await view.toggle(full)
  assert.ok(view.find({ text: /确认后立即生效，不打断正在运行的任务/ }))
  assert.ok(!view.find({ text: /任务会停止/ }))
  s.native.fullAccess = true
  s.native.grantId = 'third'
  await view.press(allowFull)
  assert.deepEqual(actions, [{ type: 'setFullAccess', grantId: 'second', fullAccess: true }])
  assert.equal(view.valueOf(full), true)
  s.native.fullAccess = false
  await view.toggle(full)
  assert.deepEqual(actions[1], { type: 'setFullAccess', grantId: 'third', fullAccess: false })
  assert.equal(view.valueOf(full), false)
  await clean(view)
})

test('独立的会话授权入口保留风险确认，项目授权只读，撤销会话授权立即生效', async () => {
  const s = active(false)
  const [session] = s.sessions
  session.status = 'busy'
  session.access = 'ask'
  const { view, actions, post } = await render(s)
  assert.ok(String(view.find(authorize)?.props.tooltip).includes('逐次审批'))
  await view.press(authorize)
  assert.deepEqual(actions, [])
  assert.ok(view.find({ text: /改动项目外的文件和联网/ }))
  assert.ok(view.find({ text: /确认后立即生效，不打断正在运行的任务/ }))
  await view.press({ text: '取消' })
  assert.ok(!view.find(revoke))
  await view.press(authorize)
  session.access = 'session'
  await post()
  assert.ok(!view.find({ text: '确认开启本会话完全访问' }))
  session.access = 'ask'
  session.fullAccess = false
  await post()
  await view.press(authorize)
  session.access = 'session'
  await view.press({ text: '确认开启本会话完全访问' })
  assert.deepEqual(actions, [{ type: 'setSessionAccess', id: 's1', fullAccess: true }])
  assert.ok(!view.find(authorize))
  assert.ok(String(view.find(revoke)?.props.tooltip).includes('撤销本会话完全访问'))
  session.access = 'ask'
  await view.press(revoke)
  assert.deepEqual(actions[1], { type: 'setSessionAccess', id: 's1', fullAccess: false })
  assert.ok(!view.find({ text: '确认开启本会话完全访问' }))
  session.access = 'project'
  await post()
  assert.ok(view.find({ text: '项目完全访问' }))
  assert.ok(!view.find(revoke))
  assert.ok(!view.find(authorize))
  await clean(view)
})

test('中转会话不能开启本会话完全访问，审批卡只保留单次允许和拒绝', async () => {
  const s = active(false)
  const [session] = s.sessions
  session.status = 'busy'
  session.access = 'relay'
  session.approval = { id: 'relay1', command: 'ls', cwd: session.path, reason: '' }
  const { view, actions } = await render(s)
  assert.ok(view.find({ text: '中转 · 逐次审批' }))
  assert.ok(!view.find({ label: '本会话完全访问' }))
  assert.ok(!view.find(authorize))
  assert.equal(view.findAll({ text: '中转模型始终逐次审批，不能开启本会话完全访问。' }).length, 1)
  assert.ok(!view.find({ type: 'Button', text: '本会话完全访问' }))
  await view.press({ text: '仅允许这一次' })
  assert.deepEqual(actions, [{ type: 'approve', id: 'relay1', accept: true }])
  await clean(view)
})

test('停止请求尚未返回时仍可收回完全访问，迟到的状态不能恢复', async () => {
  const s = active(true)
  s.sessions[0].status = 'busy'
  const actions: Action[] = []
  let release!: () => void
  let sent!: () => void
  const hold = new Promise<void>((resolve) => (release = resolve))
  const started = new Promise<void>((resolve) => (sent = resolve))
  const host = mockHost({
    requests: {
      'bridge.state': s,
      'bridge.act': async (action) => {
        actions.push(action)
        if (action.type !== 'cancel') return { ...ready(), rev: 2 }
        sent()
        await hold
        return { ...s, rev: 1 }
      }
    }
  })
  const view = await mount(panel, { host })
  const stopping = view.press({ text: '停止' })
  await started
  let revoking
  try {
    assert.equal(view.find(full)?.disabled, false)
    revoking = view.toggle(full)
    await Promise.resolve()
    assert.deepEqual(actions[1], { type: 'setFullAccess', grantId: 'first', fullAccess: false })
  } finally {
    release()
    await Promise.all([stopping, revoking])
  }
  assert.equal(view.valueOf(full), false)
  assert.ok(view.find({ text: '已就绪' }))
  await clean(view)
})

test('Pi 的命令被手动改过时说明没有经过中心，由用户决定是否重新接入', async () => {
  const s = ready()
  s.nativeCommands = { pi: 'changed', codex: 'changed', cursor: 'managed' }
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ text: '未接入' }))
  assert.ok(view.find({ text: /本机账号，不经过中心/ }))
  assert.ok(!view.find({ text: /🔗/ }))
  assert.ok(!view.find(full))
  assert.equal(view.findAll({ type: 'Callout' }).length, 2)
  s.nativeCommands.pi = 'managed'
  await view.press({ text: '重新接入中心' })
  assert.ok(view.find({ text: '已就绪' }))
  delete s.nativeCommands.codex
  await view.press({ text: '保留现值' })
  assert.deepEqual(actions, [
    { type: 'keepCommand', target: 'pi' },
    { type: 'keepCommand', target: 'codex' }
  ])
  assert.ok(!view.find({ type: 'Callout' }))
  s.nativeCommands.pi = 'changed'
  s.client.status = 'offline'
  await post()
  assert.ok(view.find({ text: '保留现值' }))
  assert.ok(!view.find({ text: '重新接入中心' }))
  await clean(view)
})

test('工作机和中心始终显示本机插件版本，忽略待更新版本和 Codex 版本', async () => {
  const s = sample()
  s.updates.current = '1.2.3'
  s.updates.offered = '1.2.4'
  const { view, post } = await render(s)
  assert.ok(view.find({ text: '本机插件 v1.2.3' }))
  await view.select(tabs, 'center')
  assert.ok(view.find({ text: '本机插件 v1.2.3' }))
  assert.ok(!view.find({ text: /1\.2\.4|0\.177\.4/ }))
  s.updates.current = '1.2.4'
  await post()
  assert.ok(view.find({ text: '本机插件 v1.2.4' }))
  assert.ok(!view.find({ text: /1\.2\.3/ }))
  s.updates.current = ''
  await post()
  assert.ok(!view.find({ text: /本机插件/ }))
  await clean(view)
})

test('断开和移除中心收在更多里，移除需要确认', async () => {
  const s = ready()
  s.updates.current = '1.2.3'
  const { view, actions } = await render(s)
  assert.equal(view.valueOf(more), false)
  assert.ok(!view.find({ text: /断开连接|移除中心|0\.177\.4/ }))
  assert.ok(view.find({ text: '本机插件 v1.2.3' }))
  await view.toggle(more)
  assert.ok(view.find({ text: '家里的电脑' }))
  assert.equal(view.findAll({ text: /1\.2\.3/ }).length, 1)
  assert.ok(!view.find({ text: /0\.177\.4/ }))
  s.client.status = 'offline'
  s.native = initialState().native
  await view.press({ text: '断开连接' })
  assert.ok(view.find({ text: '已断开' }))
  assert.ok(!view.find({ text: '断开连接' }))
  await view.press({ text: '移除中心' })
  assert.equal(actions.length, 1)
  s.client = initialState().client
  await view.press({ text: '确认移除中心' })
  assert.deepEqual(actions, [{ type: 'disconnect' }, { type: 'forget' }])
  assert.ok(view.find({ label: '一次性邀请' }))
  await clean(view)
})

test('旧中心证书不匹配时可以在自动重连期间确认移除，操作只发给选中的中心', async () => {
  const s = sample()
  s.client = { id: 'old', host: '旧中心', status: 'offline', code: '', saved: true }
  s.centers = [s.client, { ...online().client, id: 'other' }]
  s.error = '中心证书指纹不匹配，请重新核对设备'
  const { view, actions, post } = await render(s)
  await view.toggle(more)
  await view.press({ text: '移除中心' })
  const remove = { text: '确认移除中心' }
  assert.ok(view.find({ text: /旧中心.*无需连接中心/ }))
  for (const status of ['connecting', 'offline', 'connecting'] as const) {
    s.client.status = status
    await post()
    assert.equal(view.find(remove)?.disabled, false)
  }
  assert.deepEqual(actions, [])
  s.error = ''
  s.client = s.centers[1]
  s.centers = [s.client]
  await view.press(remove)
  assert.deepEqual(actions, [{ type: 'forget', centerId: 'old' }])
  assert.ok(!view.find({ text: /旧中心|证书指纹/ }))
  await clean(view)
})

test('重连成功或切换中心后，旧的移除确认失效', async () => {
  const s = sample()
  s.client = { id: 'a', host: '甲', status: 'connecting', code: '', saved: true }
  s.centers = [s.client, { ...s.client, id: 'b', host: '乙', status: 'offline' }]
  const { view, actions, post } = await render(s)
  await view.toggle(more)
  await view.press({ text: '移除中心' })
  s.client.status = 'online'
  await post()
  assert.ok(!view.find({ text: '确认移除中心' }))
  s.client.status = 'connecting'
  await post()
  await view.press({ text: '移除中心' })
  s.client = s.centers[1]
  await post()
  await view.toggle(more)
  assert.ok(!view.find({ text: '确认移除中心' }))
  assert.ok(view.find({ text: '移除中心' }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('有聊天记录时才显示清除，确认后执行，移除中心时提示记录仍会保留', async () => {
  const s = ready()
  const { view, actions, post } = await render(s)
  await view.toggle(more)
  assert.ok(!view.find({ text: '清除聊天记录' }))
  s.client.chats = 3
  await post()
  assert.ok(view.find({ text: /^保存了 3 份聊天记录/ }))
  await view.press({ text: '移除中心' })
  assert.ok(view.find({ text: /聊天记录仍留在这台电脑上/ }))
  await view.press({ text: '取消' })
  await view.press({ text: '清除聊天记录' })
  assert.deepEqual(actions, [])
  s.client.chats = 0
  await view.press({ text: '确认清除聊天记录' })
  assert.deepEqual(actions, [{ type: 'clearHistory' }])
  assert.ok(!view.find({ text: '清除聊天记录' }))
  await clean(view)
})

test('离线时可以重新连接，不显示权限和会话', async () => {
  const s = online()
  s.client.status = 'offline'
  const { view, actions } = await render(s)
  assert.ok(!view.find(full))
  Object.assign(s, { client: ready().client, native: ready().native })
  await view.press({ text: '重新连接' })
  assert.deepEqual(actions, [{ type: 'reconnect' }])
  assert.ok(view.find({ text: '已就绪' }))
  await clean(view)
})

test('各会话的审批在任意页签和项目都可处理，旧状态和不可见字符不能批准', async () => {
  const s = active(false, { id: 's2', project: '项目二', path: 'D:\\next', status: 'busy' })
  const [session, other] = s.sessions
  s.cli = { checking: false, message: '', items: [] }
  s.host.running = true
  const { view, actions, post } = await render(s)
  session.status = 'busy'
  session.approval = { id: 'req1', command: 'Get-Content demo.txt', cwd: session.path, reason: '只读' }
  await post()
  assert.ok(view.find({ text: '等你确认' }))
  await view.post('bridge.changed', online())
  assert.ok(view.find({ label: '允许在本机执行此命令？' }))
  await view.select(tabs, 'center')
  assert.equal(view.find({ type: 'CodeView' })?.props.code, 'Get-Content demo.txt')
  const once = { text: '仅允许这一次' }
  s.workspace = null
  other.approval = { id: 'req0', command: 'git status', cwd: other.path, reason: '' }
  await post()
  await view.select(tabs, 'runtimes')
  assert.equal(view.findAll(once).length, 2)
  assert.ok(view.find({ text: /^项目二 · 目录/ }))
  other.approval = null
  await post()
  await view.press(once)
  for (const command of ['echo \u202eread', '  ', 'echo \u0007']) {
    session.approval = { id: 'req2', command, cwd: session.path, reason: '' }
    await post()
    assert.equal(view.find(once)?.disabled, true)
    assert.ok(view.find({ text: /只能拒绝/ }))
  }
  session.approval = null
  await view.press({ text: '拒绝' })
  assert.deepEqual(actions, [
    { type: 'approve', id: 'req1', accept: true },
    { type: 'approve', id: 'req2', accept: false }
  ])
  assert.ok(!view.find(once))
  await clean(view)
})

test('审批卡提前说明风险，选择本会话完全访问只批准对应卡片，不再二次确认', async () => {
  const s = active(false, { id: 's2', project: '项目二', path: 'D:\\next' })
  const [first, second] = s.sessions
  for (const session of s.sessions) {
    session.status = 'busy'
    session.access = 'ask'
  }
  first.approval = { id: 'req1', command: 'ls', cwd: first.path, reason: '' }
  second.approval = { id: 'req2', command: 'pwd', cwd: second.path, reason: '' }
  const { view, actions, post } = await render(s)
  const escalate = { type: 'Button', text: '本会话完全访问' }
  const confirmText = { text: '确认开启本会话完全访问' }
  assert.equal(view.findAll(escalate).length, 2)
  assert.ok(!view.find(authorize))
  first.access = 'project'
  await post()
  assert.equal(view.findAll(escalate).length, 1)
  first.access = 'session'
  await post()
  assert.equal(view.findAll(escalate).length, 1)
  first.access = 'ask'
  await post()
  assert.equal(view.findAll(escalate).length, 2)
  assert.ok(view.find({ text: /立即批准本次操作/ }))
  assert.ok(view.find({ text: /改动项目外的文件和联网/ }))
  second.access = 'session'
  await view.press(view.findAll(escalate)[1])
  assert.ok(!view.find(confirmText))
  assert.deepEqual(actions, [{ type: 'approve', id: 'req2', accept: true, scope: 'session' }])
  await clean(view)
})

test('修改审批完整显示 6500 个字符，不截断也不折叠', async () => {
  const s = active()
  const [session] = s.sessions
  session.status = 'busy'
  const preview = '+ '.padEnd(6499, '字') + '尾'
  session.approval = {
    kind: 'edit',
    id: 'edit1',
    command: preview,
    cwd: session.path,
    reason: '审阅修改'
  }
  const { view } = await render(s)
  assert.ok(view.find({ label: '允许修改本机文件？' }))
  const blocks = view.findAll({ type: 'CodeView' })
  assert.equal(blocks.map((item) => item.props.code).join(''), preview)
  assert.ok(blocks.every((item) => item.props.maxHeight === 'none'))
  await clean(view)
})

test('错误提示可以关闭', async () => {
  const s = ready()
  s.error = '项目已切换，请重试。'
  const { view, actions } = await render(s)
  assert.ok(view.find({ text: s.error }))
  s.error = ''
  await view.press({ text: '知道了' })
  assert.deepEqual(actions, [{ type: 'clearError' }])
  assert.ok(!view.find({ text: '项目已切换，请重试。' }))
  await clean(view)
})

test('仅作为中心的机器直接显示中心，自动恢复后不重复发送启动请求', async () => {
  const s = sample()
  s.host.autoStart = true
  s.runtime = { ...initialState().runtime, source: 'managed' }
  const { view, actions, post } = await render(s)
  assert.equal(view.find({ text: '启动中心' })?.disabled, false)
  assert.ok(String(view.find({ label: '启动中心说明' })?.props.tooltip).includes('登录引导'))
  assert.ok(view.find({ text: '仅在可信私网内启动。' }))
  s.runtime.status = 'ready'
  s.host.running = true
  s.host.address = s.host.addresses[1]
  await post()
  assert.ok(view.find({ text: '运行中' }))
  assert.ok(view.find({ text: '192.168.10.2:47681' }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('监听设置默认收起，端口错误时保持展开并阻止启动', async () => {
  const s = sample()
  const { view, actions } = await render(s)
  await view.select(tabs, 'center')
  const listen = { type: 'Collapsible', label: /^监听/ }
  assert.equal(view.find(listen)?.label, '监听 192.168.10.2:47681')
  assert.ok(!view.find({ label: '端口' }))
  await view.toggle(listen)
  await view.type({ label: '端口' }, '888', { replace: true })
  assert.equal(view.find({ text: '启动中心' })?.disabled, true)
  await view.toggle(listen)
  assert.ok(view.find({ text: /1024 至 65535/ }))
  await view.type({ label: '端口' }, '47682', { replace: true })
  const resume = { label: '随插件自动启动' }
  assert.equal(view.valueOf(resume), false)
  await view.toggle(resume)
  await view.press({ text: '启动中心' })
  assert.deepEqual(actions, [
    { type: 'startHost', address: '192.168.10.2', port: 47682, name: s.name, autoStart: true }
  ])
  await clean(view)
})

test('启动时按网卡名称选择，全部私网可随插件恢复', async () => {
  const s = sample()
  s.host.interfaces = [{ name: '家庭网络', address: '192.168.10.2' }]
  const { view, actions } = await render(s)
  await view.select(tabs, 'center')
  await view.toggle({ type: 'Collapsible', label: /^监听/ })
  const select = { label: '监听网卡' }
  assert.ok(JSON.stringify(view.find(select)?.props.options).includes('家庭网络 · 192.168.10.2'))
  assert.equal(view.valueOf(select), '192.168.10.2')
  await view.select(select, 'all')
  await view.toggle({ label: '随插件自动启动' })
  await view.press({ text: '启动中心' })
  assert.deepEqual(actions, [
    { type: 'startHost', address: 'all', port: 47681, name: s.name, autoStart: true }
  ])
  await clean(view)
})

test('点击运行地址选择监听范围，草稿可放弃，切换不停止中心', async () => {
  const s = running()
  s.host.listening = [s.host.address]
  const { view, actions } = await render(s)
  await view.press({ text: '192.168.10.2:47681' })
  const select = { label: '监听网卡' }
  await view.select(select, 'all')
  assert.ok(view.find({ text: /所有接入的私网/ }))
  await view.press({ text: '取消' })
  assert.equal(view.valueOf(select), '192.168.10.2')
  await view.select(select, 'all')
  s.host.address = 'all'
  s.host.listening = ['192.168.10.2', '127.0.0.1']
  await view.press({ text: '应用监听' })
  assert.ok(!view.find({ text: '应用监听' }))
  assert.deepEqual(actions, [{ type: 'listenHost', address: 'all' }])
  await view.press({ text: '‹ 返回' })
  assert.ok(view.find({ text: '全部私网 · 47681' }))
  await clean(view)
})

test('多网卡可选择邀请 IP，重新生成前保留原邀请，退出后清空选择', async () => {
  const s = running()
  s.host.address = 'all'
  s.host.interfaces = [{ name: '隧道', address: '100.80.1.2' }]
  s.host.listening = ['192.168.10.2', '100.80.1.2', '127.0.0.1']
  const { view, actions } = await render(s)
  await view.press({ text: '添加' })
  assert.equal(view.valueOf({ label: '邀请地址' }), '192.168.10.2')
  await view.select({ label: '邀请地址' }, '100.80.1.2')
  assert.deepEqual(actions, [])
  s.host.invitation = 'sample-invite'
  s.host.expires = Date.now() + 300000
  s.host.inviteAddress = '100.80.1.2'
  await view.press({ text: '生成邀请' })
  assert.deepEqual(actions, [{ type: 'invite', address: '100.80.1.2' }])
  assert.ok(view.find({ text: '隧道 · 100.80.1.2' }))
  await view.press({ text: '重新生成' })
  assert.equal(view.valueOf({ label: '邀请地址' }), '100.80.1.2')
  await view.select({ label: '邀请地址' }, '127.0.0.1')
  assert.ok(view.find({ text: /仅同一台电脑/ }))
  await view.press({ text: '取消' })
  assert.ok(JSON.stringify(view.tree()).includes('sample-invite'))
  await view.press(settings)
  await view.press({ text: '‹ 返回' })
  assert.ok(!JSON.stringify(view.tree()).includes('sample-invite'))
  assert.ok(!view.find({ label: '邀请地址' }))
  assert.equal(actions.length, 1)
  await clean(view)
})

test('添加工作机后核对号码，允许后直接进入设备页，移除需要确认', async () => {
  const s = running()
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ label: '添加工作机说明' }))
  assert.ok(!view.find({ text: /生成一次性邀请/ }))
  s.host.invitation = 'demo-invite'
  s.host.expires = Date.now() + 300000
  await view.press({ text: '添加' })
  assert.ok(JSON.stringify(view.tree()).includes('demo-invite'))
  await view.press({ text: '收起' })
  assert.ok(!JSON.stringify(view.tree()).includes('demo-invite'))
  await view.press({ text: '添加' })
  assert.ok(JSON.stringify(view.tree()).includes('demo-invite'))
  assert.deepEqual(actions, [{ type: 'invite' }])
  s.host.pending = [
    { name: '陌生设备', id: 'p0', code: '1111' },
    { name: '公司电脑', id: 'p1', code: '3456' }
  ]
  await post()
  assert.ok(!JSON.stringify(view.tree()).includes('demo-invite'))
  assert.ok(view.find({ text: '3456' }))
  // 进入其他页面后仍能处理配对。
  await view.press(settings)
  s.host.pending = [s.host.pending[1]]
  await view.press(view.findAll({ text: '拒绝' })[0])
  assert.deepEqual(actions[1], { type: 'decide', id: 'p0', accept: false })
  await view.press(back)
  s.host.pending = []
  s.host.invitation = ''
  s.host.devices = [{ id: 'p1', name: '公司电脑', online: true, access: {} }]
  await view.press({ text: '号码一致，允许' })
  assert.deepEqual(actions[2], { type: 'decide', id: 'p1', accept: true })
  assert.ok(view.find(add))
  await view.press({ text: '移除设备' })
  assert.equal(actions.length, 3)
  s.host.devices = []
  await view.press({ text: '确认移除设备' })
  assert.deepEqual(actions[3], { type: 'revoke', id: 'p1' })
  assert.ok(view.find({ text: '运行中' }))
  await clean(view)
})

test('已有工作机建组后配置整组模型，收紧会提示，解散需要确认', async () => {
  const s = running()
  const source = { id: 'a', name: '主机', online: true, access: { pi: ['one'] } }
  s.host.devices = [source]
  const { view, actions } = await render(s)
  await view.press({ text: '新建分组' })
  assert.equal(view.find({ text: '创建分组' })?.disabled, true)
  await view.type({ label: '分组名称' }, '  工作室 ')
  await view.select({ label: '模型配置' }, source.id)
  s.host.groups = [{ id: 'office', name: '工作室', access: source.access }]
  s.host.devices[0].groupId = 'office'
  await view.press({ text: '创建分组' })
  assert.deepEqual(actions[0], { type: 'createGroup', name: '工作室', deviceId: 'a' })
  assert.ok(view.find({ text: '组内工作机 · 1 台' }))
  await view.press(device('Pi'))
  assert.ok(view.find({ text: /工作室.*对整组生效/ }))
  await view.select({ label: '开放范围' }, 'off')
  assert.ok(view.find({ text: /立即断开组内所有在线工作机/ }))
  s.host.groups[0].access = {}
  s.host.devices[0].access = {}
  await view.press({ text: '保存' })
  assert.deepEqual(actions[1], { type: 'setGroupAccess', id: 'office', agent: 'pi', models: [] })
  await view.press({ text: '改名' })
  await view.type({ label: '分组名称' }, '家用', { replace: true })
  s.host.groups[0].name = '家用'
  await view.press({ text: '保存名称' })
  assert.deepEqual(actions[2], { type: 'renameGroup', id: 'office', name: '家用' })
  await view.press({ text: '解散分组' })
  assert.equal(actions.length, 3)
  assert.ok(view.find({ text: /保留当前模型/ }))
  s.host.groups = []
  delete s.host.devices[0].groupId
  await view.press({ text: '确认解散分组' })
  assert.deepEqual(actions[3], { type: 'deleteGroup', id: 'office' })
  assert.ok(view.find(station('主机')))
  await clean(view)
})

test('配对选择只适用于当次请求，组员共用配置且保留单机二次分享', async () => {
  const s = running()
  const group = { id: 'g', name: '研发', access: { pi: ['model'] } }
  s.host.groups = [group]
  const p = { id: 'a', name: '甲', code: '111111' }
  s.host.pending = [p]
  const { view, actions, post } = await render(s)
  const choice = { label: '配对后加入' }
  assert.equal(view.valueOf(choice), 'none')
  await view.select(choice, 'g')
  assert.ok(view.find({ text: /配对后立即生效/ }))
  p.code = '222222'
  await post()
  assert.equal(view.valueOf(choice), 'none')
  await view.select(choice, 'g')
  s.host.pending = []
  s.host.devices = [{ id: 'a', name: '甲', online: true, groupId: 'g', access: group.access }]
  await view.press({ text: '号码一致，允许' })
  assert.deepEqual(actions[0], { type: 'decide', id: 'a', accept: true, code: p.code, groupId: 'g' })
  assert.ok(!view.find(station('甲')))
  assert.ok(view.find({ text: '1/1' }))
  await view.toggle({ type: 'Collapsible', label: '研发' })
  await view.press(station('甲'))
  assert.ok(!view.find(add))
  await view.toggle({ label: '允许二次分享' })
  assert.deepEqual(actions[1], { type: 'setRelay', id: 'a', enabled: true })
  await view.press({ text: '编辑分组模型' })
  assert.ok(view.find(add))
  assert.ok(!view.find({ label: '允许二次分享' }))
  await view.press(back)
  await view.press(station('甲'))
  await view.select({ label: '工作机分组' }, 'none')
  assert.ok(view.find({ text: /退出后保留当前模型/ }))
  delete s.host.devices[0].groupId
  await view.press({ text: '退出分组' })
  assert.deepEqual(actions[2], { type: 'setDeviceGroup', id: 'a', groupId: null })
  assert.ok(view.find(add))
  await clean(view)
})

test('分组可添加旧工作机并编辑中转模型，设备入组后旧授权草稿失效', async () => {
  const s = running()
  s.host.groups = [{ id: 'g', name: '设计', access: {} }]
  s.host.devices = [{ id: 'a', name: '甲', online: true, access: { pi: '*' } }]
  s.host.relayModels = [{ id: 'relay-one', name: '演示中转' }]
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ text: '0/0' }))
  assert.ok(!view.find(station('甲')))
  await view.press({ text: '配置' })
  await view.select({ label: '添加组员' }, 'a')
  assert.ok(view.find({ text: /收紧权限会断开/ }))
  assert.deepEqual(actions, [])
  s.host.devices[0].groupId = 'g'
  s.host.devices[0].access = {}
  await view.press({ text: '加入分组' })
  assert.deepEqual(actions[0], { type: 'setDeviceGroup', id: 'a', groupId: 'g' })
  await view.toggle({ label: '演示中转' })
  s.host.groups[0].relays = ['relay-one']
  await view.press({ text: '保存授权' })
  assert.deepEqual(actions[1], { type: 'setGroupRelays', id: 'g', models: ['relay-one'] })
  await view.press(back)
  delete s.host.devices[0].groupId
  await post()
  await view.toggle({ type: 'Collapsible', label: '未分组' })
  await view.press(station('甲'))
  await view.select(add, 'pi')
  await view.select({ label: '开放范围' }, 'all')
  s.host.devices[0].groupId = 'g'
  await post()
  assert.ok(!view.find({ text: '保存' }))
  assert.ok(view.find({ text: '编辑分组模型' }))
  await clean(view)
})

test('Codex 指定模型重试期间不显示上次的登录提示，读到模型后可勾选', async () => {
  const s = running()
  s.host.devices = [{ id: 'first', name: '电脑一', online: true, access: { codex: '*' } }]
  s.cli = { checking: false, message: '', items: [cliItem({ id: 'codex', status: 'login' })] }
  let resolve!: (value: State) => void
  const result = new Promise<State>((done) => (resolve = done))
  const { view, actions, snapshot } = await renderDiag(s, () => result)
  await view.press(station('电脑一'))
  await view.press(device('Codex'))
  const warning = { text: '需登录后才能读取模型。' }
  assert.ok(view.find(warning))
  const read = view.select({ label: '开放范围' }, 'selected')
  try {
    await waitFor(() => !!view.find({ text: '正在读取模型…' }))
    assert.deepEqual(actions, [{ type: 'hostModels', agent: 'codex' }])
    assert.ok(!view.find(warning))
    assert.ok(!view.find({ text: '查看 Codex 运行环境' }))
  } finally {
    s.cli.items[0].status = 'ready'
    s.host.catalog = { agent: 'codex', models: [{ model: 'test-model', displayName: 'test-model' }] }
    resolve(snapshot())
    await read
  }
  assert.ok(!view.find(warning))
  await view.toggle({ label: 'test-model' })
  assert.equal(view.find({ text: '保存' })?.disabled, false)
  await clean(view)
})

test('设备权限只修改选中的设备和服务，指定模型从目录勾选', async () => {
  const s = running()
  s.host.devices = [
    { id: 'first', name: '电脑一', online: true, access: { codex: '*' } },
    { id: 'second', name: '电脑二', online: true, access: { codex: '*' } }
  ]
  const { view, actions, post } = await render(s)
  await view.press(station('电脑二'))
  assert.ok(view.find(device('Codex')))
  assert.ok(!view.find(device('Pi')))
  await view.select(add, 'pi')
  const scope = { label: '开放范围' }
  const save = { text: '保存' }
  assert.equal(view.valueOf(scope), 'off')
  assert.equal(view.find(save)?.disabled, true)
  await view.select(scope, 'selected')
  assert.deepEqual(actions, [{ type: 'hostModels', agent: 'pi' }])
  s.cli = {
    items: [cliItem({ id: 'pi', version: '1.8.0', status: 'downloading', received: 5, total: 10 })],
    checking: false,
    message: ''
  }
  await post()
  assert.equal(
    view.find({ type: 'Progress', label: '正在准备 Pi，完成后自动读取模型' })?.props.value,
    50
  )
  assert.equal(view.find({ text: '读取模型' })?.disabled, true)
  s.cli.items[0].status = 'ready'
  s.host.catalog = {
    agent: 'pi',
    models: [
      { model: 'family/aaa', displayName: 'A' },
      { model: 'family/bbb', displayName: 'B' }
    ]
  }
  await post()
  assert.equal(view.find(save)?.disabled, true)
  await view.toggle({ label: 'family/bbb' })
  await post()
  assert.equal(view.valueOf({ label: 'family/bbb' }), true)
  s.host.devices[1].access = { codex: '*', pi: ['family/bbb'] }
  await view.press(save)
  assert.deepEqual(actions[1], { type: 'setAccess', id: 'second', agent: 'pi', models: ['family/bbb'] })
  assert.ok(view.find({ text: '已开放 2 项服务' }))
  assert.ok(view.find({ text: '1 个模型' }))
  assert.ok(view.find({ text: '全部模型' }))
  // 收紧会断开设备，保存前先说明。
  await view.press(device('Codex'))
  await view.select(scope, 'off')
  assert.ok(view.find({ text: /立即断开这台工作机/ }))
  s.host.devices[1].access = { pi: ['family/bbb'] }
  await view.press(save)
  assert.deepEqual(actions[2], { type: 'setAccess', id: 'second', agent: 'codex', models: [] })
  assert.ok(!view.find(device('Codex')))
  await clean(view)
})

test('模型较多时可以搜索和翻页，保存失败时留在原页', async () => {
  const s = running()
  s.host.devices = [{ id: 'd', name: '电脑', online: true, access: { gemini: ['old'] } }]
  s.host.catalog = {
    agent: 'gemini',
    models: Array.from({ length: 23 }, (_, i) => ({ model: 'model-' + i, displayName: 'Model ' + i }))
  }
  const { view, actions, post } = await render(s)
  await view.press(station('电脑'))
  await view.press(device('Gemini'))
  assert.equal(view.find({ label: 'old' })?.props.description, '中心当前没有此模型')
  assert.ok(view.find({ text: '1 / 3' }))
  assert.equal(view.findAll({ type: 'Checkbox' }).length, 10)
  await view.press({ text: '下一页' })
  assert.ok(view.find({ label: 'model-9' }))
  await view.type({ label: '搜索模型' }, 'model-2')
  assert.equal(view.findAll({ type: 'Checkbox' }).length, 4)
  await view.toggle({ label: 'model-22' })
  s.error = '保存失败'
  await view.press({ text: '保存' })
  assert.deepEqual(actions.at(-1), {
    type: 'setAccess',
    id: 'd',
    agent: 'gemini',
    models: ['old', 'model-22']
  })
  assert.equal(view.valueOf({ label: 'model-22' }), true)
  // 权限已被其他操作改变时重新读取，不提交旧草稿。
  s.error = ''
  s.host.devices[0].access.gemini = ['model-1']
  await post()
  assert.ok(JSON.stringify(view.tree()).includes('指定模型 · 已选 1'))
  await clean(view)
})

test('中心停止后仍可查看和移除设备，但不能修改权限或添加', async () => {
  const s = sample()
  s.host.autoStart = true
  s.host.devices = [{ id: 'd', name: '电脑', online: false, access: { codex: '*' } }]
  const { view, actions } = await render(s)
  assert.ok(!view.find({ text: '添加' }))
  await view.press(station('电脑'))
  assert.ok(view.find({ text: '启动中心后可以调整。' }))
  assert.ok(!view.find(add))
  await view.press({ text: '移除设备' })
  await view.press({ text: '确认移除设备' })
  assert.deepEqual(actions, [{ type: 'revoke', id: 'd' }])
  await clean(view)
})

test('中心工作机行区分相同备注和原名，徽标只显示本机上报的版本，整行进入对应详情', async () => {
  const s = running()
  const update = { version: '0.19.1', target: '0.19.9', percent: 43, canUpdate: false }
  s.host.devices = [
    {
      id: 'a',
      alias: '书房',
      name: '甲',
      online: true,
      access: { pi: '*' },
      update: { ...update, phase: 'downloading', source: 'folder' }
    },
    {
      id: 'b',
      alias: '书房',
      name: '乙',
      online: false,
      access: { pi: '*' },
      update: { ...update, phase: 'available', canUpdate: true }
    },
    { id: 'c', alias: '丙', name: '丙', online: true, access: {} }
  ]
  const { view, post, actions } = await render(s)
  const [a, b] = view.findAll(station('书房'))
  assert.ok(a.text.includes('（甲）') && a.text.includes('下载 43%'))
  assert.ok(b.text.includes('（乙）') && b.text.includes('离线 · v0.19.1'))
  assert.equal(a.props.icon, 'download')
  assert.equal(b.props.icon, 'terminal')
  assert.equal(view.find({ type: 'Badge', text: 'v0.19.1' })?.props.tone, 'success')
  assert.equal(view.find({ type: 'Badge', text: '离线 · v0.19.1' })?.props.tone, 'neutral')
  assert.ok(view.find({ type: 'List', label: '书房（甲） · 在线 · v0.19.1' }))
  assert.ok(!view.find({ text: /可更新|0\.19\.9|（丙）/ }))
  const c = view.find(station('丙'))!
  assert.ok(c.text.includes('在线') && !c.text.includes('v0.'))
  assert.equal(c.props.icon, 'bot')
  await view.press(b)
  assert.ok(view.find({ text: '原名 乙' }))
  await view.press(back)
  s.host.devices[0].online = false
  s.host.devices[0].update!.phase = 'installing'
  delete s.host.devices[1].update
  await post()
  const [first, second] = view.findAll(station('书房'))
  assert.ok(first.text.includes('等待重连') && first.text.includes('离线 · v0.19.1'))
  assert.ok(second.text.includes('离线') && !second.text.includes('v0.'))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('十个服务和中转共享设备状态，限额只在启用时提示，更新与访问限制可同时看到', async () => {
  const s = usageSample()
  const d = s.host.devices[0]
  const row = station('工作机 alpha')
  const { view, post } = await render(s)
  for (const provider of providerIds) {
    d.access = { [provider]: '*' }
    await post()
    assert.equal(view.find(row)?.props.icon, 'terminal')
    assert.ok(!view.find(row)?.text.includes('未开放模型'))
  }
  d.access = {}
  d.relays = ['relay']
  s.host.usage.settings.mode = 'smart'
  d.usage!.limit.daily = d.usage!.today.turns
  await post()
  assert.equal(view.find(row)?.props.icon, 'gauge')
  assert.ok(view.find(row)?.text.includes('已达日限'))
  d.update = { version: '0.19.1', target: '0.19.2', phase: 'error', percent: 0, canUpdate: true }
  d.usage!.limit.paused = true
  await post()
  assert.equal(view.find(row)?.props.icon, 'error')
  assert.ok(view.find(row)?.text.includes('更新失败'))
  assert.ok(view.find(row)?.text.includes('已暂停'))
  assert.ok(!view.find(row)?.text.includes('已达日限'))
  s.host.usage.settings.mode = 'observe'
  await post()
  assert.ok(!view.find(row)?.text.includes('已暂停'))
  assert.ok(view.find(row)?.text.includes('更新失败'))
  await clean(view)
})

test('同名工作机按设备编号更新，进度、重试和重连只影响对应设备', async () => {
  const s = running()
  const update = {
    version: '0.9.1',
    target: '0.9.2',
    phase: 'available' as const,
    percent: 0,
    canUpdate: true
  }
  s.host.devices = [
    {
      id: 'first-device',
      name: '工作机',
      access: { pi: '*' },
      online: true,
      update: { ...update, version: '0.9.2', phase: 'current', canUpdate: false }
    },
    { id: 'second-device', name: '工作机', access: { pi: '*' }, online: true, update }
  ]
  const { view, actions, post } = await render(s)
  const rows = view.findAll(station('工作机'))
  assert.ok(rows[0].text.includes('#first-de'))
  assert.ok(rows[1].text.includes('#second-d'))
  assert.equal(rows[0].props.icon, 'terminal')
  assert.equal(rows[1].props.icon, 'download')
  assert.ok(rows[1].text.includes('可更新'))
  assert.ok(view.find({ type: 'Badge', text: 'v0.9.1' }))
  assert.ok(view.find({ type: 'Badge', text: 'v0.9.2' }))
  await view.press(rows[1])
  const target = s.host.devices[1]
  const request = {
    type: 'updateDevice',
    id: 'second-device',
    current: update.version,
    target: update.target
  }
  assert.ok(view.find({ text: '工作机插件 v0.9.1' }))
  assert.ok(view.find({ text: '可更新到 0.9.2' }))
  target.update = { ...update, phase: 'requesting', canUpdate: false }
  await view.press({ text: '更新' })
  assert.deepEqual(actions, [request])
  for (const [phase, text] of [
    ['requesting', '已请求更新'],
    ['downloading', '下载中 43%'],
    ['waiting', '等待工作机空闲'],
    ['installing', '正在安装']
  ] as const) {
    target.update = { ...update, phase, percent: 43, canUpdate: false }
    await post()
    assert.ok(view.find({ text: '工作机插件 v0.9.1 · ' + text }))
    assert.ok(!view.find({ text: '更新' }))
    if (phase === 'downloading')
      assert.equal(view.find({ label: '工作机 插件下载进度' })?.props.value, 43)
  }
  target.online = false
  await post()
  assert.ok(view.find({ text: /等待重连/ }))
  target.online = true
  target.update = {
    ...update,
    phase: 'error',
    failure: {
      message: '备份原目录失败。（EBUSY）',
      code: 'UPDATE_INSTALL',
      ref: 'ERR-0123456789ABCDEF'
    }
  }
  await post()
  assert.ok(view.find({ text: '备份原目录失败。（EBUSY）' }))
  assert.ok(view.find({ text: 'UPDATE_INSTALL · ERR-0123456789ABCDEF' }))
  await view.press({ text: '重试' })
  assert.deepEqual(actions, [request, request])
  await view.press(back)
  const failed = view.findAll(station('工作机'))[1]
  assert.equal(failed.props.icon, 'error')
  assert.ok(failed.text.includes('#second-d') && failed.text.includes('更新失败'))
  assert.equal(view.find({ type: 'Text', text: '更新失败' })?.props.tone, 'danger')
  await clean(view)
})

test('未上报、离线、无发布包和版本较高时都不提供更新', async () => {
  const s = running()
  s.host.devices = [{ id: 'device', name: '演示工作机', access: {}, online: true }]
  const { view, actions, post } = await render(s)
  const d = s.host.devices[0]
  await view.press(station('演示工作机'))
  assert.ok(view.find({ text: '尚未开放服务' }))
  assert.ok(view.find({ text: '工作机插件版本未知' }))
  assert.ok(view.find({ text: '请在工作机手动更新插件。' }))
  const base = { version: '0.9.1', target: '0.9.2', percent: 0, canUpdate: false }
  d.online = false
  d.update = { ...base, phase: 'available', canUpdate: true }
  await post()
  assert.ok(view.find({ text: '工作机插件 v0.9.1' }))
  assert.ok(!view.find({ text: '更新' }))
  d.online = true
  for (const [phase, text] of [
    ['disabled', '需从原主中心或工作机本机更新'],
    ['newer', '高于中心版本'],
    ['unavailable', '中心没有可用的更新包'],
    ['error', '更新失败']
  ] as const) {
    d.update = {
      ...base,
      phase,
      target: phase === 'newer' ? '0.9.0' : phase === 'unavailable' ? '' : base.target
    }
    await post()
    assert.ok(view.find({ text: '工作机插件 v0.9.1 · ' + text }))
    assert.ok(!view.find({ type: 'Button', text: /更新|重试/ }))
  }
  assert.deepEqual(actions, [])
  await clean(view)
})

test('旧版工作机显示真实安装状态并引导确认中心传包', async () => {
  const s = running()
  const base = { version: '0.9.1', target: '0.9.2', percent: 43, canUpdate: false }
  s.host.devices = [
    {
      id: 'd',
      name: '工作机',
      access: { pi: '*' },
      online: true,
      update: { ...base, phase: 'downloading', source: 'git' }
    }
  ]
  const { view, actions, post } = await render(s)
  assert.equal(view.find(station('工作机'))?.props.icon, 'refresh')
  assert.ok(view.find(station('工作机'))?.text.includes('核对版本'))
  assert.ok(!view.find({ text: /43%/ }))
  await view.press(station('工作机'))
  assert.ok(view.find({ text: '工作机插件 v0.9.1 · 正在核对版本' }))
  assert.ok(!view.find({ label: '工作机 插件下载进度' }))
  const d = s.host.devices[0]
  d.update = { ...base, phase: 'waiting', source: 'git' }
  await post()
  assert.ok(view.find({ text: '工作机插件 v0.9.1 · 等待工作机空闲' }))
  d.update = { ...base, phase: 'installing', source: 'git' }
  await post()
  assert.ok(view.find({ text: '工作机插件 v0.9.1 · Orca 正在从 GitHub 安装' }))
  d.update = { ...base, phase: 'downloading', source: 'folder' }
  await post()
  assert.ok(view.find({ text: '工作机插件 v0.9.1 · 下载中 43%' }))
  assert.equal(view.find({ label: '工作机 插件下载进度' })?.props.value, 43)
  d.update = { ...base, phase: 'installing', source: 'folder' }
  await post()
  assert.ok(view.find({ text: '工作机插件 v0.9.1 · 正在安装' }))
  d.update = {
    ...base,
    version: '0.19.1',
    target: '0.19.3',
    canUpdate: true,
    phase: 'available',
    manualFolderOnly: true
  }
  await post()
  assert.ok(view.find({ text: '从中心更新' }))
  assert.ok(!view.find({ label: '工作机 Git 升级地址' }))
  assert.ok(view.find({ text: '0.19.1 文件夹版可直接安装，Git 版需在工作机确认一次。' }))
  d.update = { ...base, phase: 'waiting', needsSourceChange: true }
  await post()
  assert.ok(view.find({ text: '工作机插件 v0.9.1 · 待旧版工作机处理' }))
  assert.ok(
    view.find({
      text: '请在旧版工作机点「确认切换并安装」，以后由中心传包。'
    })
  )
  await view.press(back)
  assert.equal(view.find(station('工作机'))?.props.icon, 'warning')
  assert.equal(view.find({ type: 'Text', text: '待工作机确认' })?.props.tone, 'warning')
  assert.deepEqual(actions, [])
  await clean(view)
})

test('设备详情移除更新来源，仍能查看状态、修改备注和手动更新', async () => {
  const s = running()
  const base = { version: '0.19.7', target: '0.19.8', percent: 0, canUpdate: true }
  s.host.devices = [{ id: 'd', name: '工作机', access: {}, online: false }]
  const d = s.host.devices[0]
  Object.assign(d, { updateSource: 'original' })
  const { view, actions, post } = await render(s)
  await view.press(station('工作机'))
  function checkDetails() {
    assert.ok(!view.find({ label: '更新来源' }))
    assert.ok(!view.find({ text: /更新来源|沿用原来源|不支持由中心指定来源/ }))
    assert.ok(view.find({ text: '设备备注' }))
  }
  checkDetails()
  d.online = true
  d.update = { ...base, phase: 'current', target: base.version, canUpdate: false }
  await post()
  checkDetails()
  assert.ok(view.find({ text: '工作机插件 v0.19.7 · 已是最新' }))
  d.update = { ...base, phase: 'available', canSwitchSource: true }
  await post()
  checkDetails()
  await view.press({ type: 'Button', text: '更新' })
  assert.deepEqual(actions, [
    { type: 'updateDevice', id: 'd', current: base.version, target: base.target }
  ])
  await clean(view)
})

test('自动更新由中心设置，工作机只显示进度和失败原因', async () => {
  const s = ready()
  s.host.running = true
  const { view, actions, post } = await render(s)
  const toggle = { label: '自动更新工作机' }
  assert.ok(!view.find(toggle))
  await view.select(tabs, 'center')
  assert.ok(!view.find(toggle))
  await view.press(settings)
  assert.equal(view.valueOf(toggle), true)
  s.host.autoUpdate = false
  await view.toggle(toggle)
  assert.equal(view.valueOf(toggle), false)
  assert.deepEqual(actions, [{ type: 'setAutoUpdate', enabled: false }])
  await view.select(tabs, 'work')
  Object.assign(s.updates, { status: 'downloading', source: 'folder', offered: '0.9.3', percent: 42 })
  await post()
  assert.equal(view.find({ type: 'Progress' })?.props.value, 42)
  s.updates.status = 'ready'
  await post()
  assert.ok(view.find({ text: '插件 0.9.3 会在空闲时安装。' }))
  s.updates.status = 'installing'
  await post()
  assert.equal(view.find(full)?.disabled, true)
  assert.ok(view.find({ label: '正在更新插件' }))
  s.updates.status = 'error'
  s.updates.message = '签名不匹配'
  await post()
  assert.ok(view.find({ text: '插件更新失败。签名不匹配' }))
  await clean(view)
})

test('中心设置可修改我的名称，保存和取消清理草稿，不停止中心', async () => {
  const s = running()
  s.host.running = true
  const { view, actions, post } = await render(s)
  const input = { label: '我的名称' }
  const save = { text: '保存名称' }
  const cancel = { text: '取消' }
  await view.press(settings)
  assert.equal(view.valueOf(input), '家里的电脑')
  assert.equal(view.find(input)?.props.maxLength, 40)
  assert.ok(!view.find(save))
  assert.ok(!view.find(cancel))
  await view.type(input, '临时名称', { replace: true })
  assert.equal(view.valueOf(input), '临时名称')
  assert.ok(view.find(save))
  await view.press(cancel)
  assert.equal(view.valueOf(input), '家里的电脑')
  assert.ok(!view.find(save))
  assert.ok(!view.find(cancel))
  await view.type(input, '   ', { replace: true })
  assert.equal(view.find(save)?.disabled, true)
  assert.ok(view.find({ text: '请填 1 到 40 个字。' }))
  await view.type(input, '新中心', { replace: true })
  s.updates.status = 'installing'
  await post()
  assert.equal(view.find(save)?.disabled, true)
  assert.equal(view.find(input)?.disabled, true)
  s.updates.status = 'idle'
  await post()
  assert.equal(view.find(save)?.disabled, false)
  s.name = '新中心'
  await view.press(save)
  assert.deepEqual(actions, [{ type: 'setName', name: '新中心' }])
  assert.equal(s.host.running, true)
  assert.ok(!view.find(save))
  assert.ok(!view.find(cancel))
  assert.equal(view.valueOf(input), '新中心')
  await view.type(input, '未保存', { replace: true })
  await view.press(back)
  await view.press(settings)
  assert.equal(view.valueOf(input), '新中心')
  assert.ok(!view.find(save))
  await clean(view)
})

test('中心未启动时也可保存我的名称，并去除首尾空白', async () => {
  const s = sample()
  const { view, actions } = await render(s)
  await view.select(tabs, 'center')
  await view.press(settings)
  const input = { label: '我的名称' }
  await view.type(input, ' 书房中心 ', { replace: true })
  s.name = '书房中心'
  await view.press({ text: '保存名称' })
  assert.deepEqual(actions, [{ type: 'setName', name: '书房中心' }])
  assert.equal(s.host.running, false)
  assert.equal(view.valueOf(input), '书房中心')
  await clean(view)
})

test('Git 工作机更新只核对版本，等待空闲后由 Orca 从 GitHub 安装', async () => {
  const s = ready()
  const { view, actions, post } = await render(s)
  Object.assign(s.updates, { status: 'downloading', source: 'git', offered: '0.20.0', percent: 40 })
  await post()
  assert.ok(view.find({ text: '正在核对插件 0.20.0 的版本。' }))
  assert.ok(!view.find({ type: 'Progress' }))
  assert.ok(!JSON.stringify(view.tree()).includes('40%'))
  s.updates.status = 'ready'
  await post()
  assert.ok(view.find({ text: '插件 0.20.0 会在空闲时安装。' }))
  assert.ok(!view.find({ text: '确认切换并安装' }))
  assert.ok(!view.find({ text: '暂不更新' }))
  s.updates.status = 'installing'
  await post()
  assert.equal(view.find(full)?.disabled, true)
  assert.ok(view.find({ label: 'Orca 正在从 GitHub 更新插件' }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('停止中心需要确认，完成后回到中心首页', async () => {
  const s = running()
  const { view, actions } = await render(s)
  await view.press(settings)
  await view.press({ text: '停止中心' })
  assert.deepEqual(actions, [])
  s.host.running = false
  await view.press({ text: '确认停止中心' })
  assert.deepEqual(actions, [{ type: 'stopHost' }])
  assert.ok(view.find({ text: '启动中心' }))
  await clean(view)
})

const usageMode = { label: '用量模式' }
const saveUsage = { text: '保存用量设置' }
const hourly = { label: '每小时上限（轮）' }
function usageSample() {
  const s = running()
  const empty = { input: 0, uncached: 0, cached: 0, output: 0, priced: 0, nanoUsd: 0 }
  const parts = {
    input: 30000,
    uncached: 10000,
    cached: 20000,
    output: 1000,
    priced: 31000,
    nanoUsd: 128000000
  }
  const day = {
    ...parts,
    turns: 6,
    tokens: 31000,
    reported: 5,
    blocked: 2,
    models: [
      {
        ...parts,
        agent: 'codex' as const,
        model: 'gpt-6.3-astra',
        effort: 'high',
        turns: 4,
        tokens: 31000,
        reported: 4
      },
      {
        ...empty,
        agent: 'antigravity' as const,
        model: 'demo',
        effort: '',
        turns: 1,
        tokens: 0,
        reported: 0
      }
    ]
  }
  s.host.devices = ['alpha', 'beta'].map((id, i) => ({
    id,
    name: '工作机 ' + id,
    online: !i,
    access: { codex: '*', antigravity: '*' },
    usage: {
      limit: { weight: 2, daily: i ? 0 : 20, paused: false },
      today: day,
      yesterday: { ...day, turns: 12, reported: 12, tokens: 160000, priced: 160000, nanoUsd: 500000000 },
      week: { ...day, turns: 25, reported: 25, tokens: 270000, priced: 270000, nanoUsd: 740000000 },
      seven: { ...day, turns: 72, reported: 72, tokens: 98000 },
      month: {
        ...day,
        turns: 98,
        reported: 98,
        tokens: 130000,
        input: 120000,
        uncached: 0,
        cached: 0,
        output: 10000,
        priced: 0,
        nanoUsd: 0,
        models: []
      },
      status: ''
    }
  }))
  return s
}

test('离线中心和重启后手动断开的中心可在列表直接确认移除，在线中心不显示列表删除按钮', async () => {
  const s = ready()
  s.client.id = 'a'
  s.client.alias = '甲'
  s.centers = [
    s.client,
    { id: 'b', alias: '乙', host: '备用', status: 'offline', code: '', saved: true },
    { id: 'c', host: '丙', status: 'connecting', code: '', saved: true },
    { id: 'd', alias: '丁', host: '', status: 'idle', code: '', saved: true },
    { id: 'e', alias: '戊', host: '', status: 'idle', code: '', saved: false }
  ]
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ label: '移除「甲」' }))
  assert.ok(view.find({ label: '移除「乙」' }))
  assert.ok(view.find({ label: '移除「丙」' }))
  assert.ok(view.find({ label: '移除「丁」' }), '已保存的 idle 行与 offline 一致')
  assert.ok(!view.find({ label: '移除「戊」' }), '未保存的 idle 行不提供移除')
  await view.press({ label: '移除「乙」' })
  assert.ok(view.find({ text: /移除「乙」的配对.*无需连接中心/ }))
  assert.deepEqual(actions, [])
  await view.press({ text: '取消' })
  assert.ok(!view.find({ text: '确认移除中心' }))
  await view.press({ label: '移除「丁」' })
  assert.ok(view.find({ text: /移除「丁」的配对.*无需连接中心/ }))
  await view.press({ text: '取消' })
  assert.deepEqual(actions, [])
  await view.press({ label: '移除「丙」' })
  await view.press({ text: '确认移除中心' })
  assert.deepEqual(actions, [{ type: 'forget', centerId: 'c', offlineOnly: true }])
  s.client.status = 'offline'
  await post()
  await view.toggle(more)
  assert.ok(view.find({ text: '移除中心' }), '原来的更多入口仍保留')
  await view.toggle(more)
  await clean(view)
})

test('列表移除确认在自动重连间保留，上线、切换中心或目标消失后失效', async () => {
  const s = ready()
  s.client.id = 'a'
  s.client.alias = '甲'
  s.centers = [
    s.client,
    { id: 'b', alias: '乙', host: '', status: 'offline', code: '', saved: true },
    { id: 'c', alias: '丙', host: '', status: 'offline', code: '', saved: true }
  ]
  const { view, actions, post } = await render(s)
  const remove = { text: '确认移除中心' }
  await view.press({ label: '移除「乙」' })
  assert.ok(view.find(remove))
  for (const status of ['connecting', 'offline', 'connecting'] as const) {
    s.centers[1].status = status
    await post()
    assert.ok(view.find(remove), status)
  }
  s.centers[1].status = 'online'
  await post()
  assert.ok(!view.find(remove))
  s.centers[1].status = 'offline'
  await post()
  await view.press({ label: '移除「乙」' })
  assert.ok(view.find(remove))
  s.centers = [s.centers[0], s.centers[2]]
  await post()
  assert.ok(!view.find(remove), '目标消失后确认失效')
  assert.ok(view.find({ label: '移除「丙」' }))
  await view.press({ label: '移除「丙」' })
  assert.ok(view.find(remove))
  s.client = s.centers[1]
  await post()
  assert.ok(!view.find(remove), '切换中心后需重新确认')
  s.centers = [s.client]
  await post()
  await view.press({ label: '移除「丙」' })
  assert.ok(view.find(remove))
  await view.press({ text: '取消' })
  assert.deepEqual(actions, [])
  await clean(view)
})

test('工作机按中心切换只读统计和备注，选中离线中心仍能批准其他中心的操作', async () => {
  const s = active()
  const { today, yesterday, week, seven, month } = usageSample().host.devices[0].usage!
  s.client.id = 'a'
  s.client.alias = '家用'
  s.client.usage = { today, yesterday, week, seven, month }
  s.centers = [s.client, { id: 'b', host: '备用', status: 'offline', code: '', saved: true }]
  const { view, actions, post } = await render(s)
  const mine = { type: 'Collapsible', label: '我的用量' }
  assert.equal(view.valueOf(mine), false)
  const summary = ['今日 6 轮', '已知 0.03M Token', '部分估价 $0.13', '拦截 2 次']
  for (const text of summary) assert.ok(view.find({ text }))
  assert.ok(!view.find({ label: '统计周期' }))
  await view.toggle(mine)
  assert.ok(!view.find({ text: '今日 6 轮' }))
  assert.ok(!view.find({ text: '用量概览' }))
  assert.ok(view.find({ text: '0.03M' }))
  await view.select({ label: '统计周期' }, 'week')
  assert.ok(view.find({ text: '0.27M' }))
  await view.toggle(mine)
  for (const text of summary) assert.ok(view.find({ text }))
  assert.ok(!view.find({ text: /0\.27M/ }))
  await view.toggle(mine)
  assert.equal(view.valueOf({ label: '统计周期' }), 'week')
  await view.press({ text: '查看明细' })
  assert.ok(view.find({ text: '缓存命中' }))
  await view.toggle(more)
  assert.ok(!view.find({ text: '保存备注' }))
  assert.ok(String(view.find({ label: '备注说明' })?.props.tooltip).includes('留空保存'))
  await view.type({ label: '备注名' }, '书房', { replace: true })
  await view.press({ text: '保存备注' })
  assert.deepEqual(actions.at(-1), { type: 'renameCenter', id: 'a', alias: '书房' })
  await view.press(device('备用'))
  assert.deepEqual(actions.at(-1), { type: 'selectCenter', id: 'b' })
  s.client = s.centers[1]
  s.native = initialState().native
  Object.assign(s.sessions[0], {
    centerId: 'a',
    center: '家用',
    status: 'busy',
    approval: { id: 'ask', command: 'echo test', cwd: s.workspace!.path, reason: '' }
  })
  await post()
  assert.ok(!view.find(mine))
  await view.press({ text: '仅允许这一次' })
  assert.deepEqual(actions.at(-1), { type: 'approve', id: 'ask', accept: true })
  await view.press({ text: '重新连接' })
  assert.deepEqual(actions.at(-1), { type: 'reconnect', centerId: 'b' })
  s.updates = { ...s.updates, status: 'downloading', offered: '0.19.3', percent: 42 }
  await post()
  assert.equal(view.find({ type: 'Progress' })?.props.value, 42)
  await clean(view)
})

test('我的用量跟随当前中心和今日快照，区分未用、漏报、零值、部分估价和同步异常', async () => {
  const s = ready()
  const { today, yesterday, week, seven, month } = usageSample().host.devices[0].usage!
  const usage = { today, yesterday, week, seven, month }
  s.client.id = 'source'
  s.client.usage = usage
  const { view, post, actions } = await render(s)
  const mine = { type: 'Collapsible', label: '我的用量' }
  const summary = (...values: string[]) => {
    assert.equal(view.valueOf(mine), false)
    for (const text of values) assert.ok(view.find({ type: 'Text', text }), text)
  }
  Object.assign(today, { turns: 3, tokens: 0, reported: 0, priced: 0, nanoUsd: 0, blocked: 0 })
  await post()
  summary('今日 3 轮', 'Token 未知', '未估价')
  today.reported = 3
  await post()
  summary('今日 3 轮', '0.00M Token', '未估价')
  Object.assign(today, { tokens: 3000, priced: 1000, nanoUsd: 30000 })
  await post()
  summary('今日 3 轮', '< 0.01M Token', '部分估价 < $0.01')
  await view.toggle(mine)
  s.client = { ...s.client, id: 'other', usage: { ...usage, today: yesterday } }
  await post()
  summary('今日 12 轮', '0.16M Token', '估价 $0.50', '拦截 2 次')
  assert.ok(!view.find({ text: '今日 3 轮' }))
  Object.assign(yesterday, { turns: 0, reported: 0, tokens: 0, priced: 0, nanoUsd: 0 })
  await post()
  summary('今日未使用', '拦截 2 次')
  assert.ok(!view.find({ text: /0\.16M|未估价|估价 \$/ }))
  yesterday.blocked = 0
  await post()
  summary('今日未使用')
  assert.ok(!view.find({ text: /拦截 2 次/ }))
  s.client.usage = 'error'
  await post()
  assert.ok(!view.find(mine))
  assert.ok(view.find({ text: '暂时无法读取本机用量。' }))
  delete s.client.usage
  await post()
  assert.ok(!view.find(mine))
  assert.ok(view.find({ text: /尚未收到本机用量/ }))
  s.client.usage = 'off'
  await post()
  assert.ok(!view.find(mine))
  assert.ok(!view.find({ text: /今日未使用|尚未收到本机用量/ }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('中心设备页按设备保存备注和二次共享权限', async () => {
  const s = usageSample()
  const id = 'relay-' + 'a'.repeat(64)
  s.host.relayModels = [{ id, name: '书房 · Pi · 测试模型' }]
  const { view, actions } = await render(s)
  await view.press(station('工作机 alpha'))
  assert.ok(!view.find({ text: '保存备注' }))
  assert.ok(!view.find({ text: /把本机授权给它/ }))
  assert.ok(view.find({ text: /中转机可见对话与工具数据/ }))
  await view.press({ label: '二次分享说明' })
  assert.ok(view.find({ text: /把本机授权给它/ }))
  await view.press({ label: '下游授权说明' })
  assert.ok(!view.find({ text: /把本机授权给它/ }))
  assert.ok(view.find({ text: /默认不开放/ }))
  await view.type({ label: '备注名' }, '测试机')
  await view.press({ text: '保存备注' })
  await view.toggle({ label: '允许二次分享' })
  await view.toggle({ label: '书房 · Pi · 测试模型' })
  await view.press({ text: '保存授权' })
  assert.deepEqual(actions, [
    { type: 'renameDevice', id: 'alpha', alias: '测试机' },
    { type: 'setRelay', id: 'alpha', enabled: true },
    { type: 'setRelays', id: 'alpha', models: [id] }
  ])
  await clean(view)
})

test('用量设置需要保存，按模式只显示相关参数，刷新时保留草稿', async () => {
  const s = usageSample()
  const { view, actions, post } = await render(s)
  const reserve = { label: '本人保留（%）' }
  const limits = { type: 'Collapsible', label: '限速设置' }
  await view.press(settings)
  assert.equal(view.valueOf(usageMode), 'observe')
  assert.ok(!view.find(limits))
  await view.select(usageMode, 'off')
  assert.ok(!view.find(limits))
  await view.select(usageMode, 'fixed')
  assert.ok(!view.find(reserve))
  await view.select(usageMode, 'smart')
  await view.slide(reserve, 30)
  await view.toggle(limits)
  await view.toggle({ label: '自动学习周末用量' })
  await view.slide({ label: '周末用量占工作日（%）' }, 35)
  await view.type(hourly, '601', { replace: true })
  assert.equal(view.find(saveUsage)?.disabled, true)
  await view.type(hourly, '36', { replace: true })
  await view.slide({ label: 'Pi 和 Cursor 每轮调用上限' }, 8)
  await post()
  assert.equal(view.valueOf(hourly), '36')
  assert.equal(view.valueOf(reserve), 30)
  assert.deepEqual(actions, [])
  const next = {
    mode: 'smart' as const,
    auto: false,
    weekend: 35,
    hourly: 36,
    reserve: 30,
    steps: 8
  }
  s.host.usage.settings = next
  await view.press(saveUsage)
  assert.deepEqual(actions, [{ type: 'setUsage', settings: next }])
  assert.ok(!view.find(saveUsage))
  assert.ok(!view.find({ text: /使用 Codex 后显示额度/ }))
  assert.ok(
    String(view.find({ label: '用量模式说明' })?.props.tooltip).includes('使用 Codex 后显示额度')
  )
  s.host.usage.groups = [
    {
      label: '账号 A',
      rate: 18,
      at: Date.now(),
      reason: '周额度消耗较快',
      week: 38,
      short: 75,
      target: 12,
      left: 3
    }
  ]
  await post()
  assert.ok(!view.find({ text: '账号 A' }))
  await view.toggle({ type: 'Collapsible', label: 'Codex 额度 · 正在限速' })
  assert.ok(view.find({ text: '周额度消耗较快' }))
  assert.ok(view.find({ text: '18 轮/小时' }))
  assert.ok(view.find({ text: '今日分配 12% · 还可用 3% 周额度' }))
  Object.assign(s.host.usage.groups[0], { rate: 36, reason: '正常' })
  await post()
  assert.ok(!view.find({ text: '正常' }))
  assert.ok(view.find({ type: 'Collapsible', label: 'Codex 额度' }))
  await clean(view)
})

test('分组默认收起，保留在线数、配置和今日合计，更新或改名不影响折叠状态', async () => {
  const s = usageSample()
  s.host.groups = [{ id: 'one', name: '开发', access: {} }]
  for (const d of s.host.devices) d.groupId = 'one'
  const { view, post, actions } = await render(s)
  const group = { type: 'Collapsible', label: '开发' }
  const alpha = station('工作机 alpha')
  const beta = station('工作机 beta')
  assert.ok(!view.find(alpha))
  assert.ok(!view.find(beta))
  assert.ok(view.find({ text: '1/2' }))
  assert.ok(view.find({ text: '今日合计 已知 0.06M Token' }))
  await view.toggle(group)
  assert.ok(view.find(alpha))
  assert.ok(view.find(beta))
  assert.ok(view.find({ text: '今日合计 已知 0.06M Token' }))
  assert.ok(view.find({ text: '部分估价 $0.26' }))
  await view.toggle(group)
  assert.ok(!view.find(alpha))
  assert.ok(!view.find(beta))
  assert.ok(view.find({ text: '今日合计 已知 0.06M Token' }))
  await view.press({ text: '配置' })
  assert.ok(view.find({ text: '组内工作机 · 2 台' }))
  await view.press(back)
  assert.ok(!view.find(alpha))
  s.host.groups[0].name = '研发'
  s.host.devices[1].usage!.today = {
    ...s.host.devices[1].usage!.today,
    tokens: 1000000,
    priced: 1000000,
    nanoUsd: 1000000000,
    reported: 6
  }
  await post()
  assert.ok(!view.find(beta))
  assert.ok(view.find({ text: '今日合计 已知 1.03M Token' }))
  assert.ok(view.find({ text: '部分估价 $1.13' }))
  delete s.host.devices[1].groupId
  await post()
  assert.ok(view.find({ text: '今日合计 已知 0.03M Token' }))
  assert.ok(view.find({ text: '今日合计 1.00M Token' }))
  assert.ok(!view.find(alpha))
  assert.ok(!view.find(beta))
  assert.ok(view.find({ text: '0/1' }))
  assert.ok(view.find({ text: '1/1' }))
  await view.toggle({ type: 'Collapsible', label: '未分组' })
  assert.ok(view.find(beta))
  assert.ok(!view.find(alpha))
  await view.toggle({ type: 'Collapsible', label: '未分组' })
  await view.toggle({ type: 'Collapsible', label: '研发' })
  assert.ok(view.find(alpha))
  assert.ok(!view.find(beta))
  s.host.usage.settings.mode = 'off'
  await post()
  assert.ok(!view.find({ text: /今日合计/ }))
  assert.ok(!view.find({ text: /部分估价/ }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('分组标题实时显示在线数和总数，独立展开后刷新仍保留，无分组直接平铺', async () => {
  const s = running()
  s.host.groups = [
    { id: 'team', name: '开发组', access: {} },
    { id: 'test', name: '测试组', access: {} }
  ]
  s.host.devices = Array.from({ length: 7 }, (_, i) => ({
    id: 'pc' + i,
    name: '电脑' + i,
    online: i < 5,
    access: {},
    groupId: i < 6 ? 'team' : 'test'
  }))
  const { view, post, actions } = await render(s)
  const first = station('电脑0')
  const last = station('电脑6')
  assert.ok(view.find({ text: '5/6' }))
  assert.ok(view.find({ text: '0/1' }))
  assert.ok(!view.find(first) && !view.find(last))
  await view.toggle({ type: 'Collapsible', label: '开发组' })
  s.host.devices[5].online = true
  s.host.devices[6].online = true
  s.host.groups[0].name = '新开发组'
  await post()
  assert.ok(view.find({ text: '6/6' }))
  assert.ok(view.find({ text: '1/1' }))
  assert.ok(view.find(first) && !view.find(last))
  s.host.groups = []
  for (const d of s.host.devices) delete d.groupId
  await post()
  assert.ok(view.find(first) && view.find(last))
  assert.ok(!view.find({ type: 'Collapsible', label: '未分组' }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('中心列表始终显示今日 Token 和估价，切换详情周期不改变列表，暂停和离线也保留统计', async () => {
  const s = usageSample()
  s.host.usage.settings.mode = 'fixed'
  const beta = s.host.devices[1].usage!
  beta.today = {
    ...beta.today,
    reported: 6,
    tokens: 1950000,
    priced: 1950000,
    nanoUsd: 9500000000
  }
  beta.limit.paused = true
  const { view, post } = await render(s)
  assert.ok(view.find({ text: '今日 已知 0.03M Token' }))
  assert.ok(view.find({ text: '部分估价 $0.13' }))
  assert.equal(view.find(station('工作机 beta'))?.props.icon, 'pause')
  assert.ok(view.find(station('工作机 beta'))?.text.includes('已暂停'))
  assert.ok(view.find({ text: '今日 1.95M Token' }))
  assert.ok(view.find({ text: '估价 $9.50' }))
  await view.press(station('工作机 beta'))
  await view.select({ label: '统计周期' }, 'yesterday')
  assert.ok(view.find({ text: '$0.50' }))
  await view.press(back)
  assert.ok(view.find({ text: '估价 $9.50' }))
  Object.assign(beta.today, { reported: 0, tokens: 0, priced: 0, nanoUsd: 0 })
  await post()
  assert.ok(view.find({ text: '今日 Token 未知' }))
  assert.ok(view.find({ text: '未估价' }))
  beta.today.turns = 0
  await post()
  assert.ok(view.find({ text: '今日未使用' }))
  s.host.usage.settings.mode = 'off'
  await post()
  assert.ok(!view.find({ text: '今日未使用' }))
  assert.ok(!view.find({ text: '部分估价 $0.13' }))
  await clean(view)
})

test('设备用量按周期切换，概览保留统计缺口，展开后才列出费用和 Token 构成', async () => {
  const s = usageSample()
  s.host.usage.settings.mode = 'observe'
  const { view, actions, post } = await render(s)
  const show = { text: '查看明细' }
  assert.equal(view.findAll({ text: '今日 已知 0.03M Token' }).length, 2)
  assert.equal(view.findAll({ text: '部分估价 $0.13' }).length, 2)
  await view.press(station('工作机 alpha'))
  assert.ok(!view.find({ type: 'Collapsible', label: /^限额/ }))
  for (const text of [
    '用量概览',
    '对话轮数',
    '6',
    '已知 Token',
    '0.03M',
    'API 估算（部分）',
    '$0.13',
    '拦截 2 次',
    '1 轮未返回 Token',
    '模型用量',
    'gpt-6.3-astra',
    'Codex · high',
    '4 轮',
    'Token 未知',
    '只列出使用最多的 2 项'
  ])
    assert.ok(view.find({ text }), text)
  assert.equal(
    view.find({ type: 'Row', text: /对话轮数.*已知 Token.*API 估算（部分）/ })?.props.wrap,
    true
  )
  assert.ok(!view.find({ text: '未命中输入' }))
  assert.ok(!view.find({ text: /以账单为准/ }))
  await view.press(show)
  for (const text of ['未命中输入', '0.01M', '缓存命中', '0.02M', '输出', '< 0.01M'])
    assert.ok(view.find({ text }))
  assert.equal(view.find({ type: 'Row', text: /未命中输入.*缓存命中.*输出/ })?.props.wrap, true)
  assert.equal(view.find({ type: 'Box', text: /缓存命中.*0\.02M/ })?.props.shrink, false)
  assert.ok(view.find({ text: 'API 估算 $0.13（仅计 0.03M）' }))
  assert.ok(!view.find({ text: /以账单为准/ }))
  await view.press({ label: '用量估算说明' })
  assert.ok(view.find({ text: /1M = 100 万 Token.*以账单为准/ }))
  await view.press({ label: '用量估算说明' })
  assert.ok(view.find({ text: 'API 估算 $0.13' }))
  await view.select({ label: '统计周期' }, 'yesterday')
  assert.ok(view.find({ text: '12' }))
  assert.ok(view.find({ text: '0.16M' }))
  assert.ok(view.find({ text: '$0.50' }))
  assert.ok(view.find(show))
  await view.select({ label: '统计周期' }, 'week')
  assert.ok(view.find({ text: '25' }))
  assert.ok(view.find({ text: '0.27M' }))
  assert.ok(view.find({ text: '$0.74' }))
  await view.select({ label: '统计周期' }, 'seven')
  assert.ok(view.find({ text: '72' }))
  assert.ok(view.find({ text: '0.10M' }))
  assert.ok(view.find({ text: '已知用量中有 0.07M 未估价' }))
  assert.ok(!view.find({ text: '未拆分' }))
  await view.press(show)
  assert.ok(view.find({ text: '未拆分' }))
  assert.ok(view.find({ text: '0.07M' }))
  assert.ok(String(view.find({ label: '用量估算说明' })?.props.tooltip).includes('未计入'))
  await view.select({ label: '统计周期' }, 'month')
  assert.ok(view.find({ text: '98' }))
  assert.ok(view.find({ text: '0.13M' }))
  assert.ok(view.find({ text: '未估价' }))
  assert.ok(view.find({ text: 'Token 构成与估价' }))
  await view.press(show)
  for (const text of ['输入（含缓存）', '0.12M', '缓存命中', '未知', '输出', '0.01M'])
    assert.ok(view.find({ text }))
  assert.ok(!view.find({ text: /API 估算 \$/ }))
  s.host.usage.settings.mode = 'off'
  await post()
  assert.ok(!view.find({ label: '统计周期' }))
  assert.ok(!view.find({ text: '用量概览' }))
  assert.ok(view.find({ text: '模型权限' }))
  s.host.usage.settings.mode = 'observe'
  await post()
  assert.ok(view.find(show))
  assert.ok(!view.find({ text: '输入（含缓存）' }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('概览和明细显示合并请求按标准档估价，区分未上报与未计价', async () => {
  const s = usageSample()
  s.host.usage.settings.mode = 'observe'
  const day = s.host.devices[0].usage!.today
  const combined = {
    input: 400000,
    uncached: 100000,
    cached: 300000,
    output: 20000,
    tokens: 420000,
    priced: 420000,
    nanoUsd: 1720000000
  }
  Object.assign(day, combined)
  Object.assign(day.models[0], combined)
  const { view } = await render(s)
  await view.press(station('工作机 alpha'))
  assert.ok(view.find({ text: '$1.72' }))
  assert.ok(view.find({ text: '1 轮未返回 Token' }))
  assert.ok(!view.find({ text: /已知用量中有/ }))
  await view.press({ text: '查看明细' })
  assert.ok(view.find({ text: 'API 估算 $1.72（仅计 0.42M）' }))
  assert.ok(view.find({ text: 'API 估算 $1.72' }))
  await clean(view)
})

test('模型名和用量分列，长名称可展开，刷新保留明细，切换设备收起', async () => {
  const s = usageSample()
  s.host.usage.settings.mode = 'observe'
  const model = s.host.devices[0].usage!.today.models[0]
  model.model = 'example-provider/a-very-long-model-name-for-the-narrow-sidebar'
  model.reported = 3
  const { view, actions, post } = await render(s)
  await view.press(station('工作机 alpha'))
  const name = { type: 'Text', text: model.model }
  assert.equal(view.find(name)?.props.truncate, true)
  assert.equal(view.find({ type: 'Box', text: /^已知 0\.03M.*4 轮$/ })?.props.shrink, false)
  await view.press({ text: '查看明细' })
  await post()
  assert.ok(view.find(name))
  assert.ok(!view.find(name)?.props.truncate)
  assert.ok(view.find({ text: 'Codex · high · 4 轮' }))
  await view.press({ text: '收起明细' })
  assert.equal(view.find(name)?.props.truncate, true)
  await view.press({ text: '查看明细' })
  await view.press(back)
  await view.press(station('工作机 beta'))
  assert.ok(view.find({ text: '查看明细' }))
  assert.ok(!view.find({ text: '缓存命中' }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('用量未知、已知为零和没有使用分别显示，拦截次数独立保留', async () => {
  const s = usageSample()
  s.host.usage.settings.mode = 'observe'
  const day = s.host.devices[0].usage!.today
  Object.assign(day, {
    turns: 1,
    reported: 0,
    tokens: 0,
    priced: 0,
    input: 0,
    cached: 0,
    uncached: 0,
    output: 0,
    nanoUsd: 0,
    models: []
  })
  const { view, post } = await render(s)
  await view.press(station('工作机 alpha'))
  assert.ok(view.find({ text: '未知' }))
  assert.ok(view.find({ text: '1 轮未返回 Token' }))
  assert.ok(!view.find({ text: '0.00M' }))
  assert.ok(!view.find({ text: '查看明细' }))
  day.reported = 1
  await post()
  assert.ok(view.find({ text: '0.00M' }))
  assert.ok(!view.find({ text: '1 轮未返回 Token' }))
  day.turns = day.reported = 0
  await post()
  assert.ok(view.find({ text: '本期暂无用量' }))
  assert.ok(view.find({ text: '拦截 2 次' }))
  assert.ok(!view.find({ text: '0.00M' }))
  assert.ok(!view.find({ text: '查看明细' }))
  await clean(view)
})

test('每台工作机单独设置限额，切换设备不沿用草稿', async () => {
  const s = usageSample()
  s.host.usage.settings.mode = 'fixed'
  const { view, actions, post } = await render(s)
  const daily = { label: '每日上限（轮，0 不限）' }
  const save = { text: '保存限额' }
  const limits = { type: 'Collapsible', label: /^限额/ }
  await view.press(station('工作机 alpha'))
  assert.equal(view.find(limits)?.label, '限额 · 普通优先级 · 每日 20 轮')
  await view.toggle(limits)
  await view.type(daily, '30', { replace: true })
  await view.press(back)
  await view.press(station('工作机 beta'))
  assert.equal(view.valueOf(limits), false)
  await view.toggle(limits)
  assert.equal(view.valueOf(daily), '0')
  await view.type(daily, '10001', { replace: true })
  assert.equal(view.find(save)?.disabled, true)
  await view.type(daily, '25', { replace: true })
  await view.select({ label: '优先级' }, '3')
  await view.toggle({ label: '暂停新请求' })
  await post()
  assert.equal(view.valueOf({ label: '暂停新请求' }), true)
  assert.deepEqual(actions, [])
  const limit = { weight: 3 as const, daily: 25, paused: true }
  s.host.devices[1].usage!.limit = limit
  await view.press(save)
  assert.deepEqual(actions, [{ type: 'setDeviceLimit', id: 'beta', limit }])
  assert.equal(view.find(limits)?.label, '限额 · 已暂停')
  await view.press(back)
  assert.ok(view.find(station('工作机 beta'))?.text.includes('已暂停'))
  assert.equal(view.find({ type: 'Text', text: '已暂停' })?.props.tone, 'warning')
  await clean(view)
})

const codexPool = { type: 'Collapsible', label: /^Codex · / }
const cursorPool = { type: 'Collapsible', label: /^Cursor · / }
const piPool = { type: 'Collapsible', label: /^Pi · / }
const mainAccount = {
  id: 'a',
  label: '系统 · a***@mail.test',
  plan: 'Plus',
  session: 63,
  weekly: 41,
  busy: 2
}
const weekAccount = { id: 'b', label: 'b***@mail.test', weekly: 0, busy: 0 }
const extraAccount = { id: 'c', label: 'c***@mail.test', busy: 0 }

test('打开中心页才检查登录，Codex 首次预选全部，启用后才提交', async () => {
  const s = ready()
  s.host.running = true
  s.host.codexPool.accounts = [mainAccount, weekAccount, extraAccount]
  const { view, actions, scans } = await render(s)
  assert.equal(scans(), 0)
  await view.select(tabs, 'center')
  assert.equal(scans(), 1)
  await view.press(settings)
  assert.equal(view.find(codexPool)?.label, 'Codex · 默认登录')
  assert.deepEqual(actions, [])
  await view.toggle(codexPool)
  assert.deepEqual(actions, [{ type: 'loadCodexAccounts' }])
  const first = { label: '系统 · a***@mail.test · Plus' }
  const week = { label: weekAccount.label }
  const other = { label: extraAccount.label }
  assert.equal(view.find(first)?.props.description, '5 小时剩余 63% · 周剩余 41% · 2 个会话')
  assert.equal(view.find(week)?.props.description, '周剩余 0% · 暂不可用')
  assert.equal(view.find(other)?.props.description, '额度未知 · 暂不可用')
  for (const box of [week, other, first]) {
    assert.equal(view.valueOf(box), true)
    await view.toggle(box)
  }
  assert.equal(view.find({ text: '启用分配' })?.disabled, true)
  await view.toggle(first)
  s.host.codexPool.enabled = true
  s.host.codexPool.ids = ['a']
  await view.press({ text: '启用分配' })
  assert.deepEqual(actions.at(-1), { type: 'setCodexPool', enabled: true, ids: ['a'] })
  assert.equal(view.find(codexPool)?.label, 'Codex · 使用 1 个登录')
  await clean(view)
})

test('重新读取保留账号勾选，不自动纳入新增账号，失效的登录保存后移除', async () => {
  const s = running()
  s.host.codexPool = { enabled: true, ids: ['b', 'missing'], accounts: [mainAccount, weekAccount] }
  const { view, actions, post } = await render(s)
  await view.press(settings)
  assert.ok(!JSON.stringify(view.tree()).includes(weekAccount.label))
  await view.toggle(codexPool)
  const first = { label: /^系统 · a/ }
  const week = { label: weekAccount.label }
  assert.ok(view.find({ text: '1 个选中的登录已失效，保存后移除。' }))
  await view.toggle(first)
  await view.toggle(week)
  s.host.codexPool.accounts = [extraAccount, { ...mainAccount, limited: true }, weekAccount]
  await view.press({ text: '重新读取' })
  assert.equal(view.find(first)?.props.description, '额度受限 · 暂不可用 · 2 个会话')
  assert.equal(view.valueOf(first), true)
  assert.equal(view.valueOf(week), false)
  assert.equal(view.valueOf({ label: extraAccount.label }), false)
  // 选择已在别处改变时放弃草稿。
  s.host.codexPool.ids = ['b']
  await post()
  assert.equal(view.valueOf(codexPool), false)
  await view.toggle(codexPool)
  assert.equal(view.valueOf(week), true)
  s.host.codexPool = { enabled: false, ids: [], accounts: s.host.codexPool.accounts }
  await view.press({ text: '恢复默认登录' })
  assert.deepEqual(actions.at(-1), { type: 'setCodexPool', enabled: false, ids: [] })
  await clean(view)
})

test('选中的登录全部失效时只在对应服务的权限页恢复默认', async () => {
  const s = running()
  s.host.devices = [{ id: 'test', name: '工作机', online: true, access: { codex: '*', pi: '*' } }]
  s.host.codexPool = { enabled: true, ids: ['a'], error: '无法读取 Codex 账号' }
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ text: '无法读取 Codex 账号' }))
  await view.press(station('工作机'))
  await view.press(device('Pi'))
  assert.ok(!view.find({ text: '恢复默认登录' }))
  await view.press(back)
  await view.press(device('Codex'))
  assert.ok(view.find({ text: '无法读取 Codex 账号' }))
  s.host.codexPool = { enabled: true, ids: ['a'], accounts: [weekAccount] }
  await post()
  assert.ok(view.find({ text: '中心选用的登录已失效。' }))
  await view.press({ text: '恢复默认登录' })
  assert.deepEqual(actions, [])
  s.host.codexPool = { enabled: false, ids: [], accounts: [weekAccount] }
  await view.press({ text: '确认恢复默认登录' })
  assert.deepEqual(actions, [{ type: 'setCodexPool', enabled: false, ids: [] }])
  assert.ok(!view.find({ text: '恢复默认登录' }))
  await clean(view)
})

test('只列出有多个登录的服务，减少后自动收起并清除草稿', async () => {
  const s = running()
  s.host.codexPool = { enabled: true, ids: ['a', 'b'], accounts: [mainAccount] }
  s.host.profilePools.cursor.accounts = [{ id: 'cmd', label: 'agent-orca.cmd', busy: 0 }]
  const pi = s.host.profilePools.pi
  pi.accounts = [{ id: 'default', label: '默认', busy: 0 }]
  const { view, scans, post } = await render(s)
  await view.press(settings)
  assert.ok(!view.find({ text: '账号分配' }))
  await view.press(back)
  pi.accounts.push({ id: 'second', label: 'second', busy: 0 })
  await view.press({ label: '刷新状态' })
  assert.equal(scans(), 2)
  await view.press(settings)
  assert.ok(!view.find(codexPool))
  assert.ok(!view.find(cursorPool))
  await view.toggle(piPool)
  await view.toggle({ label: 'second' })
  assert.equal(view.valueOf({ label: 'second' }), true)
  pi.accounts.pop()
  await post()
  assert.ok(!view.find(piPool))
  pi.accounts.push({ id: 'second', label: 'second', busy: 0 })
  await post()
  assert.equal(view.valueOf(piPool), false)
  await view.toggle(piPool)
  assert.equal(view.valueOf({ label: 'second' }), false)
  await clean(view)
})

test('各服务单独分配登录，Cursor 与 Pi 默认不选，超过 32 个时不能启用', async () => {
  const s = running()
  s.host.codexPool.accounts = Array.from({ length: 33 }, (_, i) => ({
    id: String(i),
    label: '账号 ' + i,
    weekly: 80,
    busy: 0
  }))
  const { cursor, pi } = s.host.profilePools
  cursor.accounts = [
    { id: 'original', label: 'agent-orca.cmd', busy: 0 },
    { id: 'cmd', label: 'agent-orca-dev.cmd', busy: 0 }
  ]
  pi.accounts = [
    { id: 'dir', label: 'work', busy: 1 },
    { id: 'default', label: '默认', busy: 0 }
  ]
  const { view, actions } = await render(s)
  const enable = { text: '启用分配' }
  await view.press(settings)
  await view.toggle(codexPool)
  assert.ok(view.find({ text: '最多选择 32 个。' }))
  assert.equal(view.find(enable)?.disabled, true)
  assert.equal(view.find({ label: '账号 32' })?.props.description, '周剩余 80% · 空闲')
  await view.toggle({ label: '账号 32' })
  assert.equal(view.find(enable)?.disabled, false)
  await view.toggle(cursorPool)
  assert.deepEqual(actions.at(-1), { type: 'loadProfiles', agent: 'cursor' })
  assert.ok(!view.find({ label: '账号 1' }))
  assert.equal(view.valueOf({ label: 'agent-orca-dev.cmd' }), false)
  assert.equal(view.find(enable)?.disabled, true)
  await view.toggle(piPool)
  assert.equal(view.find({ label: 'work' })?.props.description, '1 个会话')
  await view.toggle({ label: 'work' })
  pi.enabled = true
  pi.ids = ['dir']
  await view.press(enable)
  assert.deepEqual(actions.at(-1), { type: 'setProfilePool', agent: 'pi', enabled: true, ids: ['dir'] })
  assert.equal(view.find(piPool)?.label, 'Pi · 使用 1 个登录')
  assert.equal(view.find(cursorPool)?.label, 'Cursor · 默认登录')
  await clean(view)
})

type DiagPage = NonNullable<State['diagnostics']>
type DiagEntry = DiagPage['rows'][number]

function diagEntry(overrides: Partial<DiagEntry> = {}): DiagEntry {
  return {
    at: 1760000000000,
    ref: 'diag-ref-1',
    side: 'work',
    level: 'error',
    code: 'CURSOR_TOOL_UNSUPPORTED',
    stage: 'cursor.event',
    version: '0.15.2',
    message: '已脱敏消息',
    ...overrides
  }
}

function diagPage(rows: DiagEntry[], extra: Partial<DiagPage> = {}): DiagPage {
  return {
    rows,
    total: rows.length,
    dropped: 0,
    volatile: false,
    devices: [{ id: 'dev-1', name: '敏感设备名' }],
    codes: Array.from(new Set(rows.map((row) => row.code))),
    ...extra
  }
}

function diagState() {
  const s = running()
  s.client = { status: 'online', code: '', host: '个人中心', saved: true, agents: ['codex'] }
  s.host.devices = [{ id: 'dev-1', name: '工作电脑', online: true, access: { codex: '*' } }]
  return s
}

async function renderDiag(s: State, reply: (action: Action) => State | Promise<State> | undefined) {
  const actions: Action[] = []
  const snapshot = () => JSON.parse(JSON.stringify(s)) as State
  const host = mockHost({
    requests: {
      'bridge.state': snapshot,
      'bridge.discoverPools': snapshot,
      'bridge.act': async (input) => {
        actions.push(input)
        const out = await reply(input)
        if (out) return out
        s.rev++
        return snapshot()
      }
    }
  })
  const view = await mount(panel, { host })
  return { view, actions, snapshot }
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  assert.fail('等待条件超时')
}

test('诊断日志可从中心、设备和工作机进入，保留返回路径并按设备预筛选', async () => {
  const s = diagState()
  const page = diagPage([diagEntry()])
  const { view, actions } = await renderDiag(s, (action) => {
    if (action.type === 'diagnostics') return { ...s, rev: s.rev + 1, diagnostics: page }
    return undefined
  })
  await view.press({ text: '诊断日志' })
  assert.deepEqual(actions[0], { type: 'diagnostics', query: {} })
  assert.ok(view.find({ label: 'CURSOR_TOOL_UNSUPPORTED' }))
  await view.press(back)
  assert.ok(view.find({ text: '个人中心' }))

  await view.select(tabs, 'center')
  await view.press({ text: '诊断日志' })
  assert.deepEqual(actions[1], { type: 'diagnostics', query: {} })
  await view.press(back)
  assert.ok(view.find({ text: '运行中' }))

  await view.press(station('工作电脑'))
  await view.press({ text: '诊断日志' })
  assert.deepEqual(actions[2], { type: 'diagnostics', query: { device: 'dev-1' } })
  await view.press(back)
  assert.ok(view.find({ text: '移除设备' }))
  await clean(view)
})

test('诊断日志支持时间、服务、设备、错误码和编号筛选及每页 20 条分页', async () => {
  const s = diagState()
  const rows = Array.from({ length: 45 }, (_, i) =>
    diagEntry({
      ref: 'ref-' + i,
      at: 1760000000000 + i * 1000,
      code: i % 2 ? 'MODEL_MISMATCH' : 'PROCESS_EXITED',
      message: '消息 ' + i
    })
  )
  const { view, actions } = await renderDiag(s, (action) => {
    if (action.type !== 'diagnostics') return undefined
    const offset = action.query.offset ?? 0
    return {
      ...s,
      rev: s.rev + 1,
      diagnostics: diagPage(rows.slice(offset, offset + 20), {
        total: rows.length,
        devices: [{ id: 'dev-1', name: '敏感设备名' }],
        codes: ['CURSOR_TOOL_UNSUPPORTED', 'MODEL_MISMATCH']
      })
    }
  })
  await view.press({ text: '诊断日志' })
  assert.equal(view.findAll({ type: 'ListItem' }).length, 20)
  assert.ok(view.find({ text: '1 / 3' }))
  await view.press({ text: '下一页' })
  const second = actions.at(-1)
  assert.ok(second?.type === 'diagnostics' && second.query.offset === 20)
  assert.ok(view.find({ text: '2 / 3' }))
  assert.ok(view.find({ text: /ref-20/ }))

  await view.select({ label: '时间' }, '1h')
  const timeQuery = actions.at(-1)
  assert.ok(timeQuery?.type === 'diagnostics')
  assert.ok(timeQuery.query.since !== undefined)
  assert.ok(timeQuery.query.since <= Date.now() && timeQuery.query.since > Date.now() - 3700000)
  assert.equal(timeQuery.query.offset, undefined)

  await view.select({ label: '服务' }, 'codex')
  const serviceQuery = actions.at(-1)
  assert.ok(serviceQuery?.type === 'diagnostics' && serviceQuery.query.agent === 'codex')
  await view.select({ label: '设备' }, 'dev-1')
  const deviceQuery = actions.at(-1)
  assert.ok(deviceQuery?.type === 'diagnostics' && deviceQuery.query.device === 'dev-1')
  await view.select({ label: '错误码' }, 'MODEL_MISMATCH')
  const codeQuery = actions.at(-1)
  assert.ok(codeQuery?.type === 'diagnostics' && codeQuery.query.code === 'MODEL_MISMATCH')
  await view.type({ label: '诊断编号' }, ' ref-9 ')
  const refQuery = actions.at(-1)
  assert.ok(refQuery?.type === 'diagnostics' && refQuery.query.ref === 'ref-9')
  await clean(view)
})

test('诊断日志独立保存，迟到结果不覆盖当前筛选，通知快照不会清空', async () => {
  const s = diagState()
  const oldPage = diagPage([diagEntry({ ref: 'old-ref', message: '旧结果' })])
  const newPage = diagPage([diagEntry({ ref: 'new-ref', message: '新结果' })])
  const pending: { resolve: (state: State) => void }[] = []
  const { view } = await renderDiag(s, (action) => {
    if (action.type !== 'diagnostics') return undefined
    return new Promise<State>((resolve) => pending.push({ resolve }))
  })
  const opening = view.press({ text: '诊断日志' })
  await waitFor(() => pending.length === 1 && !!view.find({ label: '正在读取诊断日志' }))
  assert.ok(view.find({ label: '正在读取诊断日志' }))
  const selecting = view.select({ label: '服务' }, 'codex')
  await waitFor(() => pending.length === 2)
  pending[1].resolve({ ...s, rev: s.rev + 1, diagnostics: newPage })
  // 宿主在 settled() 时等待所有请求。先让新筛选返回，再放行旧请求。
  await new Promise((resolve) => setTimeout(resolve, 0))
  pending[0].resolve({ ...s, rev: s.rev + 1, diagnostics: oldPage })
  await Promise.all([opening, selecting])
  await view.settled()
  assert.ok(view.find({ text: /new-ref/ }))
  assert.ok(!view.find({ text: /old-ref/ }))

  s.rev++
  await view.post('bridge.changed', JSON.parse(JSON.stringify(s)) as State)
  assert.ok(view.find({ text: /new-ref/ }))
  await clean(view)
})

test('诊断日志显示空状态，读取失败可重试', async () => {
  const s = diagState()
  let fail = true
  const { view, actions } = await renderDiag(s, (action) => {
    if (action.type !== 'diagnostics') return undefined
    if (fail) return { ...s, rev: s.rev + 1, error: '读取诊断日志失败。' }
    return { ...s, rev: s.rev + 1, diagnostics: diagPage([]) }
  })
  await view.press({ text: '诊断日志' })
  assert.ok(view.find({ label: '读取诊断日志失败' }))
  fail = false
  await view.press({ text: '重试' })
  assert.ok(view.find({ label: '暂无诊断日志' }))
  assert.equal(actions.length, 2)
  const help = { label: '诊断日志说明' }
  assert.ok(!view.find({ text: /不含聊天内容/ }))
  await view.press(help)
  assert.ok(view.find({ text: /不含聊天内容/ }))
  await view.press(back)
  await view.press({ text: '诊断日志' })
  assert.ok(!view.find({ text: /不含聊天内容/ }))
  assert.equal(actions.length, 3)
  await clean(view)
})

test('诊断日志支持选中详情、刷新和清空确认后重新请求', async () => {
  const s = diagState()
  const row = diagEntry({ device: 'dev-1', agent: 'codex', model: 'gpt-test', message: '脱敏消息' })
  let cleared = false
  const { view, actions } = await renderDiag(s, (action) => {
    if (action.type === 'clearDiagnostics') {
      cleared = true
      return { ...s, rev: s.rev + 1 }
    }
    if (action.type === 'diagnostics')
      return {
        ...s,
        rev: s.rev + 1,
        diagnostics: cleared ? diagPage([]) : diagPage([row])
      }
    return undefined
  })
  await view.press({ text: '诊断日志' })
  const item = view.find({ type: 'ListItem' })
  assert.ok(item)
  await view.press(item)
  assert.ok(view.find({ type: 'KeyValue' }))
  assert.ok(view.find({ text: /gpt-test/ }))
  const before = actions.length
  await view.press({ text: '刷新' })
  assert.equal(actions.length, before + 1)
  assert.deepEqual(actions.at(-1), { type: 'diagnostics', query: {} })
  await view.press({ text: '清空日志' })
  assert.ok(view.find({ label: '清空诊断日志？' }))
  assert.equal(actions.length, before + 1)
  await view.press({ text: '确认清空诊断日志' })
  assert.deepEqual(actions.slice(before + 1), [
    { type: 'clearDiagnostics' },
    { type: 'diagnostics', query: {} }
  ])
  assert.ok(view.find({ label: '暂无诊断日志' }))
  await clean(view)
})

test('复制单条和本页脱敏摘要不含设备显示名，只含固定字段和消息', async () => {
  const s = diagState()
  const first = diagEntry({
    ref: 'ref-1',
    code: 'MODEL_MISMATCH',
    message: '已脱敏消息一',
    device: 'dev-1',
    agent: 'codex',
    model: 'gpt-test'
  })
  const second = diagEntry({
    ref: 'ref-2',
    code: 'PROCESS_EXITED',
    message: '已脱敏消息二',
    device: 'dev-2'
  })
  ;(first as unknown as Record<string, unknown>).deviceName = '额外敏感名'
  const page = diagPage([first, second], {
    devices: [
      { id: 'dev-1', name: '敏感设备名' },
      { id: 'dev-2', name: '另一敏感名' }
    ]
  })
  const copied: string[] = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async (text: string) => copied.push(text) } }
  })
  try {
    const { view } = await renderDiag(s, (action) =>
      action.type === 'diagnostics' ? { ...s, rev: s.rev + 1, diagnostics: page } : undefined
    )
    await view.press({ text: '诊断日志' })
    const copies = view.findAll({ label: '复制单条摘要' })
    assert.equal(copies.length, 2)
    await view.press(copies[0])
    assert.equal(copied.length, 1)
    assert.ok(copied[0].includes('ref-1'))
    assert.ok(copied[0].includes('MODEL_MISMATCH'))
    assert.ok(copied[0].includes('已脱敏消息一'))
    assert.ok(!copied[0].includes('敏感设备名'))
    assert.ok(!copied[0].includes('额外敏感名'))
    assert.ok(!copied[0].includes('dev-1'))
    await view.press({ text: '复制本页摘要' })
    assert.equal(copied.length, 2)
    assert.ok(copied[1].includes('ref-1') && copied[1].includes('ref-2'))
    assert.ok(copied[1].includes('已脱敏消息二'))
    assert.ok(!copied[1].includes('敏感设备名'))
    assert.ok(!copied[1].includes('另一敏感名'))
    assert.ok(view.find({ text: '已复制本页摘要' }))
    await clean(view)
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original)
    else delete (globalThis as { navigator?: unknown }).navigator
  }
})

function cliItem(overrides: Partial<CliItem> & Pick<CliItem, 'id'>): CliItem {
  return {
    version: '1.0.0',
    status: 'ready',
    message: '',
    policy: 'stable',
    ...overrides
  }
}

test('旧状态没有 cli 时中心页保持兼容', async () => {
  const s = sample()
  delete s.cli
  const { view, actions } = await render(s)
  await view.select(tabs, 'center')
  assert.ok(!view.find({ label: '运行环境' }))
  assert.equal(view.find({ text: '启动中心' })?.disabled, false)
  await view.press({ text: '启动中心' })
  assert.deepEqual(actions, [
    { type: 'startHost', address: '192.168.10.2', port: 47681, name: s.name, autoStart: false }
  ])
  await clean(view)
})

test('运行环境面板展示版本、进度、策略和操作，manual 仅检查与引导', async () => {
  const s = running()
  s.cli = {
    checking: false,
    message: '已检查签名兼容更新。',
    items: [
      cliItem({
        id: 'codex',
        version: '0.177.5',
        current: '0.177.4',
        source: 'managed',
        status: 'downloading',
        received: 2 * 1024 * 1024,
        total: 8 * 1024 * 1024,
        message: '正在下载托管版本。',
        policy: 'stable',
        previous: '0.177.3'
      }),
      cliItem({
        id: 'claude',
        version: '2.1.347',
        current: '2.1.347',
        source: 'system',
        status: 'login',
        message: '',
        login: '在中心终端运行 claude 并输入 /login',
        policy: 'pinned'
      }),
      cliItem({
        id: 'cursor',
        version: '2026.12.04',
        current: '2026.12.04',
        source: 'system',
        status: 'ready',
        message: '',
        manual: true,
        policy: 'pinned'
      })
    ]
  }
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ text: '检查兼容更新' }))
  await view.select(tabs, 'runtimes')
  assert.ok(view.find({ text: '已检查签名兼容更新。' }))
  assert.ok(String(view.find({ label: '本机程序说明' })?.props.tooltip).includes('签名清单'))
  assert.ok(view.find({ text: '检查兼容更新' }))
  assert.ok(view.find({ text: '下载中' }))
  assert.equal(view.find(device('Codex'))?.props.description, '当前 v0.177.4 → 目标 v0.177.5 · 托管')
  assert.equal(view.find({ type: 'Progress', label: '正在下载 Codex' })?.props.value, 25)
  assert.ok(view.find({ text: '已下载 2.00 MiB / 8.00 MiB' }))
  assert.ok(!view.find({ label: 'Codex 更新策略' }))
  assert.equal(view.findAll({ type: 'Button', text: '取消' }).length, 1)
  assert.ok(!view.find({ text: /安装$|检查修复|登录引导|回滚/, type: 'Button' }))
  assert.ok(view.find({ text: '需登录' }))
  assert.equal(view.find(device('Claude'))?.props.description, 'v2.1.347 · 系统')
  assert.equal(view.find(device('Cursor'))?.props.description, 'v2026.12.04 · 系统')
  assert.ok(view.find({ text: '手动安装' }))
  await view.press(device('Codex'))
  assert.equal(view.find({ label: 'Codex 更新策略' })?.disabled, true)
  await view.press({ text: '取消' })
  await view.press(device('Claude'))
  assert.ok(!view.find({ label: 'Codex 更新策略' }))
  assert.ok(!view.find({ text: /在中心终端运行 claude/ }))
  s.cli.items[1].message = '在中心终端运行 claude 并输入 /login'
  await view.press({ text: '登录引导' })
  assert.ok(view.find({ text: '在中心终端运行 claude 并输入 /login' }))
  await view.press(device('Cursor'))
  assert.ok(!view.find({ label: 'Cursor 更新策略' }))
  assert.ok(!view.find({ text: '安装' }))
  assert.ok(!view.find({ text: '回滚' }))
  await view.press({ text: '检查版本' })
  await view.press(device('Claude'))
  await view.select({ label: 'Claude 更新策略' }, 'beta')
  assert.deepEqual(actions, [
    { type: 'cliAction', id: 'codex', op: 'cancel' },
    { type: 'cliAction', id: 'claude', op: 'login' },
    { type: 'cliAction', id: 'cursor', op: 'check' },
    { type: 'cliPolicy', id: 'claude', policy: 'beta' }
  ])
  await view.press(device('Codex'))
  const codex = s.cli.items[0]
  codex.status = 'error'
  codex.message = '下载校验失败。'
  delete codex.received
  delete codex.total
  await post()
  assert.ok(view.find({ text: '失败' }))
  assert.ok(view.find({ text: '下载校验失败。' }))
  assert.ok(!view.find({ type: 'Progress', label: '正在下载 Codex' }))
  assert.equal(view.findAll({ type: 'Button', text: '取消' }).length, 0)
  assert.equal(view.findAll({ type: 'Button', text: '更新' }).length, 1)
  assert.ok(view.find({ text: '回滚到 0.177.3' }))
  assert.equal(view.find({ label: 'Codex 更新策略' })?.disabled, false)
  await view.select({ label: 'Codex 更新策略' }, 'beta')
  assert.deepEqual(actions.at(-1), { type: 'cliPolicy', id: 'codex', policy: 'beta' })
  await view.press({ text: '回滚到 0.177.3' })
  assert.deepEqual(actions.at(-1), { type: 'cliAction', id: 'codex', op: 'rollback' })
  await view.press({ type: 'Button', text: '更新' })
  assert.deepEqual(actions.at(-1), { type: 'cliAction', id: 'codex', op: 'prepare' })
  codex.status = 'ready'
  codex.current = '0.177.5'
  codex.message = ''
  await post()
  assert.equal(view.findAll({ type: 'Button', text: '安装' }).length, 0)
  assert.equal(view.find(device('Codex'))?.props.description, 'v0.177.5 · 托管')
  assert.ok(view.find({ text: '检查修复' }))
  assert.ok(view.find({ text: '回滚到 0.177.3' }))
  await view.press({ text: '检查兼容更新' })
  assert.deepEqual(actions.at(-1), { type: 'cliRefresh' })
  await clean(view)
})

test('检查兼容更新显示进度并禁用重复请求，下载总长未知时保持不定进度', async () => {
  const s = running()
  s.cli = {
    checking: true,
    message: '',
    items: [
      cliItem({
        id: 'node',
        version: '24.1.0',
        current: '24.0.0',
        source: 'managed',
        status: 'downloading',
        received: 1024,
        total: 0,
        policy: 'stable'
      })
    ]
  }
  const { view, actions, post } = await render(s)
  await view.select(tabs, 'runtimes')
  assert.ok(view.find({ label: '正在检查兼容更新' }))
  assert.equal(view.find({ text: '检查兼容更新' })?.disabled, true)
  assert.equal(view.find({ type: 'Progress', label: '正在下载 Node.js' })?.props.value, undefined)
  assert.ok(view.find({ text: '已下载 1.00 KiB' }))
  assert.equal(view.find(device('Node.js'))?.props.description, '当前 v24.0.0 → 目标 v24.1.0 · 托管')
  s.cli.checking = false
  s.cli.message = '没有兼容的新版本。'
  s.cli.items[0] = {
    ...s.cli.items[0],
    status: 'error',
    message: '下载校验失败。',
    received: undefined,
    total: undefined
  }
  await post()
  assert.ok(!view.find({ label: '正在检查兼容更新' }))
  assert.equal(view.find({ text: '检查兼容更新' })?.disabled, false)
  assert.ok(view.find({ text: '没有兼容的新版本。' }))
  assert.ok(view.find({ text: '下载校验失败。' }))
  assert.ok(!view.find({ type: 'Progress' }))
  await view.press({ text: '检查兼容更新' })
  assert.deepEqual(actions, [{ type: 'cliRefresh' }])
  await clean(view)
})

test('执行器下载失败时仍可配对，准备状态保留重试', async () => {
  const s = sample()
  s.runtime = {
    status: 'error',
    source: 'managed',
    received: 0,
    total: 0,
    message: '下载连接已中断。'
  }
  s.error = s.runtime.message
  const { view, actions } = await render(s)
  assert.equal(view.findAll({ text: s.error }).length, 1)
  assert.ok(!view.find({ text: /仅 Codex 及沙箱命令/ }))
  assert.ok(String(view.find({ label: 'Codex CLI说明' })?.props.tooltip).includes('沙箱命令'))
  assert.ok(view.find({ text: '重试' }))
  assert.equal(view.find({ text: '连接' })?.disabled, true)
  await view.type({ label: '一次性邀请' }, 'demo-invite')
  await view.type({ label: '本机名称' }, '工作电脑', { replace: true })
  assert.equal(view.find({ text: '连接' })?.disabled, false)
  await view.press({ text: '连接' })
  assert.deepEqual(actions, [{ type: 'pair', name: '工作电脑', invitation: 'demo-invite' }])
  await clean(view)
})

test('说明支持悬停、点击展开和收起，换页清理，查看环境不启动中心或扫描登录', async () => {
  const s = sample()
  s.cli = {
    checking: false,
    message: '',
    items: [cliItem({ id: 'pi', status: 'idle', login: '启动 Pi 后输入 /login' })]
  }
  const { view, actions, scans, post } = await render(s)
  const help = { label: '配对说明' }
  assert.equal(view.find(help)?.props.icon, 'info')
  assert.ok(String(view.find(help)?.props.tooltip).includes('邀请'))
  assert.ok(!view.find({ text: /把邀请粘贴到这里/ }))
  await view.press(help)
  assert.ok(view.find({ text: /把邀请粘贴到这里/ }))
  await view.press(help)
  assert.ok(!view.find({ text: /把邀请粘贴到这里/ }))
  await view.press(help)
  await view.select(tabs, 'runtimes')
  assert.ok(!view.find({ text: '启动中心' }))
  assert.ok(!view.find({ text: '安装' }))
  await view.press(device('Pi'))
  assert.ok(view.find({ text: '安装' }))
  await view.press({ label: '本机程序说明' })
  assert.ok(view.find({ text: /签名清单/ }))
  await view.press({ label: 'Pi 更新策略说明' })
  assert.ok(!view.find({ text: /签名清单/ }))
  assert.ok(view.find({ text: /回滚后自动固定/ }))
  await view.select(tabs, 'work')
  assert.ok(!view.find({ text: /把邀请粘贴到这里/ }))
  await view.select(tabs, 'runtimes')
  assert.ok(!view.find({ label: 'Pi 更新策略' }))
  assert.equal(scans(), 0)
  assert.deepEqual(actions, [])
  await view.press(device('Pi'))
  s.cli.items[0].message = '启动 Pi 后输入 /login'
  await view.press({ text: '登录引导' })
  assert.ok(view.find({ text: '启动 Pi 后输入 /login' }))
  await view.press({ text: '安装' })
  assert.deepEqual(actions, [
    { type: 'cliAction', id: 'pi', op: 'login' },
    { type: 'cliAction', id: 'pi', op: 'prepare' }
  ])
  delete s.cli
  await post()
  assert.ok(view.find({ label: '一次性邀请' }))
  assert.ok(!view.find({ text: '检查兼容更新' }))
  await clean(view)
})

test('从授权页直达出错程序，返回保留草稿，撤权时清理草稿', async () => {
  const s = running()
  s.host.devices = [{ id: 'first', name: '电脑一', online: true, access: { pi: '*' } }]
  s.cli = {
    checking: false,
    message: '',
    items: [
      cliItem({ id: 'pi', status: 'error', message: '准备失败。', login: '启动 Pi 后输入 /login' })
    ]
  }
  const { view, actions, post } = await render(s)
  await view.press(station('电脑一'))
  await view.press(device('Pi'))
  const scope = { label: '开放范围' }
  await view.select(scope, 'off')
  assert.ok(view.find({ text: '授权对象　电脑一' }))
  assert.ok(view.find({ text: /立即断开这台工作机/ }))
  assert.ok(view.find({ text: '准备失败。' }))
  await view.press({ text: '查看 Pi 运行环境' })
  assert.ok(view.find({ label: 'Pi 更新策略' }))
  assert.ok(view.find({ text: '安装' }))
  s.cli.items[0].status = 'login'
  s.cli.items[0].message = ''
  await post()
  await view.press({ text: '‹ 返回授权' })
  assert.equal(view.valueOf(scope), 'off')
  assert.ok(view.find({ text: '需登录后才能读取模型。' }))
  await view.press({ text: '查看 Pi 运行环境' })
  assert.ok(view.find({ text: '登录引导' }))
  s.host.devices = []
  await post()
  assert.ok(!view.find({ text: '‹ 返回授权' }))
  await view.select(tabs, 'center')
  assert.ok(view.find({ text: '尚未配对工作机' }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('运行环境只有一份 Codex 进度，失败后收起仍能看到原因', async () => {
  const s = sample()
  s.runtime = { ...s.runtime, status: 'downloading', received: 1, total: 10 }
  s.cli = {
    checking: false,
    message: '',
    items: [cliItem({ id: 'codex', status: 'downloading', received: 1, total: 10 })]
  }
  const { view, post } = await render(s)
  await view.select(tabs, 'runtimes')
  assert.equal(view.findAll({ type: 'Progress' }).length, 1)
  s.runtime.status = 'error'
  s.runtime.message = s.error = '网络中断。'
  Object.assign(s.cli.items[0], { status: 'error', message: s.error })
  await post()
  assert.equal(view.findAll({ text: '网络中断。' }).length, 1)
  s.runtime.message = s.error = s.cli.items[0].message = ''
  await post()
  assert.ok(view.find({ text: '请展开程序，检查安装后重试。' }))
  s.runtime.message = s.error = s.cli.items[0].message = '网络中断。'
  await post()
  await view.select(tabs, 'work')
  assert.equal(view.findAll({ text: '网络中断。' }).length, 1)
  assert.ok(view.find({ text: '重试' }))
  await clean(view)
})
