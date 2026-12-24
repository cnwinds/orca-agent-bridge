import { assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { initialState, type State, type Action } from './protocol'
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
  s.client = {
    status: 'online',
    code: '',
    host: '个人中心',
    saved: true,
    agents: ['codex', 'antigravity']
  }
  return s
}

async function render(s: State) {
  const actions: Action[] = []
  let scans = 0
  function snapshot() {
    return JSON.parse(JSON.stringify(s)) as State
  }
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

test('准备期间保留配对输入，下载显示进度，校验完成后允许连接', async () => {
  const s = sample()
  s.runtime = initialState().runtime
  s.version = ''
  const { view, post } = await render(s)
  assert.ok(view.find({ label: '正在检查 Codex CLI' }))
  await view.type({ label: '一次性邀请' }, 'sample-invite')
  assert.equal(view.find({ text: '申请配对' })?.disabled, true)
  s.runtime = { status: 'downloading', source: 'managed', received: 1024, total: 0, message: '' }
  await post()
  assert.ok(view.find({ text: '已下载 1.0 KiB' }))
  assert.equal(view.find({ type: 'Progress' })?.props.value, undefined)
  s.runtime.received = 2 * 1024 * 1024
  s.runtime.total = 8 * 1024 * 1024
  await post()
  assert.equal(view.find({ type: 'Progress' })?.props.value, 25)
  assert.ok(view.find({ text: '25%' }))
  assert.ok(view.find({ text: '已下载 2.0 MiB / 8.0 MiB' }))
  s.runtime.status = 'verifying'
  await post()
  assert.ok(view.find({ label: '正在校验 Codex CLI' }))
  assert.ok(!view.find({ type: 'Progress' }))
  assert.equal(view.find({ text: '申请配对' })?.disabled, true)
  s.runtime.status = 'ready'
  s.version = 'codex-cli 0.177.4'
  await post()
  assert.equal(view.valueOf({ label: '一次性邀请' }), 'sample-invite')
  assert.equal(view.find({ text: '申请配对' })?.disabled, false)
  await clean(view)
})

test('高级设置只显示当前插件版本，隐藏执行器版本、来源和就绪标记', async () => {
  const s = sample()
  s.client.direct = true
  s.updates.current = '1.2.3'
  const { view, post } = await render(s)
  assert.ok(!view.find({ text: '插件 1.2.3' }))
  await view.toggle(advanced)
  for (const source of ['system', 'managed'] as const) {
    s.runtime.source = source
    s.version = source === 'system' ? '0.177.4' : 'codex-cli 0.177.4'
    await post()
    assert.equal(view.findAll({ text: '插件 1.2.3' }).length, 1)
    assert.ok(!view.find({ text: /已就绪|Codex CLI|0\.177\.4|插件专用|系统安装/ }))
  }
  await clean(view)
})

test('准备失败时仅显示一次错误，可重试，未就绪不能重连或启动中心', async () => {
  const s = online()
  s.client.status = 'offline'
  s.runtime.status = 'error'
  s.runtime.message = '下载连接已中断。'
  s.error = s.runtime.message
  const { view, actions, post } = await render(s)
  assert.equal(view.findAll({ text: s.error }).length, 1)
  assert.equal(view.find({ text: '重新连接' })?.disabled, true)
  assert.ok(!view.find({ text: '移除中心' }))
  await view.toggle(advanced)
  assert.equal(view.find({ text: '移除中心' })?.disabled, false)
  await view.select({ label: '使用方式' }, 'host')
  assert.equal(view.find({ text: '启动中心' })?.disabled, true)
  s.runtime = initialState().runtime
  s.error = ''
  await view.press({ text: '重试' })
  assert.deepEqual(actions, [{ type: 'retryRuntime' }])
  assert.ok(!view.find({ text: '重试' }))
  s.runtime = { ...s.runtime, status: 'ready', source: 'system' }
  await post()
  assert.equal(view.find({ text: '启动中心' })?.disabled, false)
  await view.select({ label: '使用方式' }, 'work')
  assert.equal(view.find({ text: '重新连接' })?.disabled, false)
  s.client.status = 'online'
  s.runtime.status = 'checking'
  await post()
  assert.equal(view.find(setup)?.disabled, true)
  s.native.command = command
  s.nativeCommands = { codex: 'managed', antigravity: 'managed' }
  await post()
  assert.equal(view.find(arm)?.disabled, true)
  s.runtime.status = 'ready'
  await post()
  assert.equal(view.find(arm)?.disabled, false)
  await clean(view)
})

test('仅作为中心的机器在启动时显示恢复状态，自动完成后不重复发送启动请求', async () => {
  const s = sample()
  s.host.autoStart = true
  s.runtime = { ...initialState().runtime, source: 'managed' }
  const { view, actions, post } = await render(s)
  assert.equal(view.find({ text: '启动中心' })?.disabled, true)
  assert.ok(view.find({ text: /按插件说明在终端/ }))
  s.runtime.status = 'ready'
  s.host.running = true
  s.host.address = s.host.addresses[1]
  await post()
  assert.ok(view.find({ text: '中心已启动' }))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('工作机通过邀请配对，配对串不写入偏好', async () => {
  const s = sample()
  const { view, actions, post } = await render(s)
  assert.equal(view.find({ text: '申请配对' })?.disabled, true)
  await view.type({ label: '一次性邀请' }, ' demo-invite ')
  s.client = { status: 'pending', code: '456 837', host: '个人中心', saved: false }
  await view.press({ text: '申请配对' })
  assert.deepEqual(actions, [{ type: 'pair', name: s.name, invitation: 'demo-invite' }])
  assert.ok(view.find({ text: '456 837' }))
  assert.ok(!JSON.stringify(view.tree()).includes('demo-invite'))
  s.client.status = 'online'
  s.client.agents = ['codex']
  s.client.saved = true
  await post()
  compactSetup(view)
  noSidebarChat(view)
  await clean(view)
})

test('服务地址只能从可用列表选择，端口错误时阻止启动', async () => {
  const s = sample()
  const { view, actions } = await render(s)
  await view.select({ label: '使用方式' }, 'host')
  const replace = { replace: true }
  await view.type({ label: '端口' }, '888', replace)
  assert.equal(view.find({ text: '启动中心' })?.disabled, true)
  await view.type({ label: '端口' }, '47681', replace)
  assert.equal(view.find({ label: '插件启动时恢复中心' })?.props.checked, false)
  await view.toggle({ label: '插件启动时恢复中心' })
  await view.press({ text: '启动中心' })
  assert.deepEqual(actions, [
    { type: 'startHost', address: '192.168.10.2', port: 47681, name: s.name, autoStart: true }
  ])
  await clean(view)
})

test('中心按请求核对身份，撤销需明确二次确认', async () => {
  const s = sample()
  s.host.running = true
  s.host.address = '192.168.10.2'
  const { view, actions, post } = await render(s)
  s.host.invitation = 'demo-invite'
  s.host.expires = Date.now() + 300000
  await view.press({ text: '生成邀请' })
  assert.ok(JSON.stringify(view.tree()).includes('demo-invite'))
  await view.press({ text: '隐藏邀请' })
  assert.ok(!JSON.stringify(view.tree()).includes('demo-invite'))
  s.host.pending = [{ name: '公司电脑', id: 'p1', code: '3456' }]
  await post()
  assert.ok(view.find({ text: '3456' }))
  s.host.pending = []
  s.host.invitation = ''
  s.host.devices = [{ id: 'd1', name: '公司电脑', online: true, access: {} }]
  await view.press({ text: '号码一致，允许配对' })
  await view.press({ text: '撤销授权' })
  assert.deepEqual(actions, [{ type: 'invite' }, { type: 'decide', id: 'p1', accept: true }])
  await view.press({ text: '确认撤销授权' })
  assert.deepEqual(actions[2], { type: 'revoke', id: 'd1' })
  await clean(view)
})

function noSidebarChat(view: TestPanel) {
  assert.ok(!view.find({ type: 'Textarea' }))
  assert.ok(!view.find({ type: 'Markdown' }))
  assert.ok(!view.find({ label: /发送消息|工具记录|获准模型|会话窗口/ }))
  assert.ok(
    !view.find({
      type: 'Button',
      text: /使用侧栏对话|返回原生 Chat|新建会话|从中心选择模型|刷新可用模型|^发送$/
    })
  )
}

test('工作机只接入原生 Chat，配置、授权、等待、使用和停止时都没有侧栏对话或发消息入口', async () => {
  const s = online()
  const { view, actions, post } = await render(s)
  noSidebarChat(view)
  await view.toggle(advanced)
  noSidebarChat(view)
  const next = prepared()
  s.native = next.native
  s.nativeCommands = next.nativeCommands
  await post()
  assert.ok(view.find(arm))
  noSidebarChat(view)
  for (const phase of ['armed', 'active'] as const) {
    const state = nativeState(phase, false)
    s.native = state.native
    s.chat = state.chat
    await post()
    noSidebarChat(view)
    assert.ok(view.find({ text: phase === 'armed' ? '等待原生 Chat' : '原生 Chat 已接入' }))
  }
  s.chat.status = 'busy'
  await post()
  noSidebarChat(view)
  assert.ok(view.find({ text: '停止本轮' }))
  s.chat = next.chat
  s.native = next.native
  await view.press({ text: '结束原生会话' })
  noSidebarChat(view)
  assert.deepEqual(actions, [{ type: 'stopChat' }])
  await clean(view)
})

const permissions = { label: '执行权限' }
const fullConsent = { label: '我同意本次会话完全访问本机' }
const setup = { type: 'Button', text: '一键配置' }
const advanced = { label: '高级设置' }

function compactSetup(view: TestPanel) {
  assert.equal(view.findAll(setup).length, 1)
  assert.ok(!view.find({ label: /原生服务|会话窗口|获准模型|授权范围|执行权限/ }))
  assert.ok(!view.find({ text: /移除中心|从中心选择模型|授权下一次原生会话/ }))
  assert.equal(view.valueOf(advanced), false)
  assert.ok(!view.find({ label: /Command|首次使用原生 Chat/ }))
  assert.ok(!view.find({ type: 'Button', text: /准备启动器|重新检查并配置|Command/ }))
  assert.ok(!view.find({ type: 'Text', text: /Command|--orca-|原值备份|已备份原值/ }))
}

const arm = { text: '授权下一次原生会话' }
const reviewConsent = { label: '允许此会话使用上方目录' }
const command = '"C:\\Program Files\\Bridge\\launcher.exe" --orca-workspace'

function prepared() {
  const s = online()
  s.native.command = command
  s.nativeCommands = { codex: 'managed', antigravity: 'managed' }
  return s
}

function nativeState(status: 'armed' | 'active', fullAccess: boolean) {
  const s = prepared()
  s.native = {
    status,
    grantId: 'active-id',
    command,
    path: s.workspace!.path,
    expires: status === 'armed' ? Date.now() + 300000 : 0,
    model: 'test-model',
    fullAccess
  }
  if (status === 'active') s.chat = { ...s.chat, path: s.workspace!.path, status: 'ready', fullAccess }
  return s
}

test('重启后默认收起启动命令，可展开高级设置重新复制', async () => {
  const s = online()
  s.native.command = command
  const { view } = await render(s)
  compactSetup(view)
  await view.toggle(advanced)
  assert.equal(view.valueOf({ label: 'Codex Command' }), command)
  assert.ok(view.find({ text: /从 0\.4\.0 升级.*--orca-workspace/ }))
  await clean(view)
})

test('原生等待时提示新建 Chat，授权失败时直接显示原因并允许重试', async () => {
  const s = nativeState('armed', true)
  s.native.model = ''
  s.error = '请将原生 Chat 权限设为完全访问（Full Access），或在侧栏重新授权。'
  const { view, post } = await render(s)
  assert.ok(view.find({ text: /新建 Codex Chat/ }))
  assert.ok(view.find({ text: s.error }))
  assert.ok(view.find({ text: '撤销原生授权' }))
  s.error = ''
  s.native.status = 'active'
  s.chat.status = 'ready'
  s.chat.model = 'gpt-6.3-astra'
  await post()
  assert.ok(view.find({ text: 'gpt-6.3-astra' }))
  assert.ok(!view.find({ text: '跟随原生 Chat 的模型选择' }))
})

test('直连显示准备和使用状态，Pi 直接新建对话，无配置、授权和 Codex 中转步骤', async () => {
  const s = online()
  s.client.direct = true
  s.client.agents = ['pi', 'cursor']
  s.client.configuring = true
  const { view, post, actions } = await render(s)
  assert.ok(view.find({ text: '准备中' }))
  assert.ok(!view.find(setup))
  s.client.configuring = false
  Object.assign(s.native, {
    status: 'armed',
    automatic: true,
    grantId: 'direct',
    providers: ['pi', 'cursor'],
    path: s.workspace!.path
  })
  await post()
  assert.ok(view.find({ text: '中心就绪' }))
  assert.ok(view.find({ text: 'Pi' }))
  assert.ok(view.find({ text: 'Cursor' }))
  assert.ok(!view.find({ text: /Codex Chat|授权下一次|一键配置|关闭自动授权/ }))
  s.nativeCommands = { pi: 'changed', cursor: 'managed' }
  await post()
  assert.ok(view.find({ text: 'Pi · 本机' }))
  assert.ok(view.find({ text: '中心就绪' }))
  s.nativeCommands.cursor = 'changed'
  await post()
  assert.ok(view.find({ text: '未接入' }))
  assert.ok(view.find({ text: /用量不计入中心/ }))
  assert.ok(!view.find({ text: '中心就绪' }))
  s.nativeCommands = { pi: 'managed', cursor: 'managed' }
  s.native.status = 'active'
  s.native.agent = 'pi'
  s.chat.model = 'local/glm-5.3-flash'
  s.native.model = s.chat.model
  s.native.modelLabel = '🔗 GLM 5.3 Flash'
  s.chat.status = 'ready'
  await post()
  assert.ok(view.find({ text: '中心会话' }))
  assert.ok(view.find({ text: '🔗 GLM 5.3 Flash' }))
  assert.ok(!view.find({ text: 'local/glm-5.3-flash' }))
  delete s.native.agent
  s.native.fullAccess = true
  s.chat.fullAccess = false
  await post()
  assert.ok(view.find({ text: /按原生设置逐次审批/ }))
  await view.press({ text: '断开连接' })
  assert.deepEqual(actions, [{ type: 'disconnect' }])
  await clean(view)
})

test('多智能体一次授权原生 Chat，仅提交此设备的可用服务', async () => {
  const s = prepared()
  s.client.agents = ['pi', 'cursor', 'antigravity']
  const { view, actions } = await render(s)
  assert.ok(!view.find(setup))
  assert.ok(!view.find({ label: /会话窗口|原生服务|获准模型|智能体/ }))
  assert.ok(!view.find({ text: '从中心选择模型' }))
  assert.ok(view.find({ text: /Codex Chat.*Pi、Cursor.*Antigravity Chat/ }))
  assert.ok(view.find({ text: s.workspace!.path }))
  assert.ok(view.find({ text: s.client.host }))
  assert.ok(!view.find(reviewConsent))
  assert.equal(view.find(arm)?.disabled, false)
  await view.press(arm)
  assert.deepEqual(actions, [
    {
      type: 'armNative',
      providers: ['pi', 'cursor', 'antigravity'],
      fullAccess: false,
      host: s.client.host,
      workspaceId: s.workspace!.id,
      workspacePath: s.workspace!.path,
      model: ''
    }
  ])
  await clean(view)
})

test('双入口同时准备，按当前中心的服务展示手工命令', async () => {
  const s = online()
  s.native.command = command
  const { view, actions } = await render(s)
  compactSetup(view)
  assert.ok(view.find({ text: /所有项目和 Antigravity/ }))
  await view.toggle(advanced)
  assert.equal(view.valueOf({ label: 'Codex Command' }), command)
  assert.equal(
    view.valueOf({ label: 'Antigravity Command' }),
    command.replace('--orca-workspace', '--orca-antigravity')
  )
  await view.press(setup)
  assert.deepEqual(actions, [{ type: 'configureCommands', target: 'both' }])
  await clean(view)
})

test('中心仅在设备卡片内授权 Antigravity，两台同名设备互不影响', async () => {
  const s = sample()
  s.host.running = true
  s.host.devices = [
    { id: 'first', name: '工作机', online: true, access: { codex: '*' } },
    { id: 'second', name: '工作机', online: false, access: { pi: ['model-two'] } }
  ]
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ label: '提供 Antigravity' }))
  assert.equal(view.findAll({ text: 'Antigravity · 关闭' }).length, 0)
  assert.ok(view.find({ text: '设备 first' }))
  assert.ok(view.find({ text: 'Pi (1)' }))
  await view.press(view.findAll({ text: '设备权限' })[0])
  await view.select({ label: '智能体' }, 'antigravity')
  await view.select({ label: '允许使用' }, 'all')
  s.host.devices[0].access.antigravity = '*'
  await view.press({ text: '保存 Antigravity 权限' })
  assert.deepEqual(actions, [{ type: 'setAccess', agent: 'antigravity', id: 'first', models: '*' }])
  assert.equal(view.valueOf({ label: '允许使用' }), 'all')
  assert.equal(view.findAll({ text: 'Antigravity · 关闭' }).length, 0)
  await view.press({ text: '设备权限' })
  await view.select({ label: '智能体' }, 'antigravity')
  assert.equal(view.valueOf({ label: '允许使用' }), 'off')
  await view.select({ label: '智能体' }, 'pi')
  assert.ok(view.find({ label: 'model-two' })?.props.checked)
  s.host.devices[1].access.pi = ['model-new']
  await post()
  assert.ok(!view.find({ label: 'model-two' }))
  assert.ok(view.find({ label: 'model-new' })?.props.checked)
  await view.select({ label: '允许使用' }, 'off')
  await view.press({ text: '保存 Pi 权限' })
  assert.deepEqual(actions[1], { type: 'setAccess', agent: 'pi', id: 'second', models: [] })
  await clean(view)
})

test('首次配置后仅显示授权，重新检查和恢复都不自动授权', async () => {
  const s = online()
  s.client.agents = ['codex']
  const { view, actions } = await render(s)
  compactSetup(view)
  assert.ok(view.find({ type: 'Text', text: /所有项目/ }))
  s.native.command = command
  s.nativeCommands = { codex: 'managed' }
  await view.press(setup)
  assert.deepEqual(actions, [{ type: 'configureCommands', target: 'codex' }])
  assert.ok(!view.find(setup))
  assert.equal(view.find(arm)?.disabled, false)
  await view.select(permissions, 'full')
  await view.toggle(fullConsent)
  await view.toggle(advanced)
  assert.ok(view.find({ text: 'Codex Command · 已备份原值' }))
  await view.press(setup)
  assert.deepEqual(actions[1], { type: 'configureCommands', target: 'codex' })
  assert.equal(view.valueOf(permissions), 'review')
  assert.equal(view.valueOf(advanced), false)
  await view.toggle(advanced)
  s.nativeCommands = {}
  await view.press({ text: '恢复 Codex Command' })
  assert.deepEqual(actions[2], { type: 'restoreCommand', target: 'codex' })
  assert.equal(view.valueOf(advanced), true)
  assert.ok(!view.find({ text: '恢复 Codex Command' }))
  assert.ok(view.find(setup))
  assert.ok(!view.find(arm))
  await clean(view)
})

test('用户已另改命令时不显示已配置，保留高级设置中的备份提示', async () => {
  const s = online()
  s.native.command = command
  s.nativeCommands = { codex: 'changed' }
  const { view } = await render(s)
  compactSetup(view)
  await view.toggle(advanced)
  assert.ok(view.find({ text: 'Codex Command · 已手动更改，保留备份' }))
  assert.ok(view.find({ text: '恢复 Codex Command' }))
  assert.ok(view.find({ type: 'Text', text: /手动改过的命令会保留/ }))
})

test('按设备获准列表配置工作机，Pi 或 Cursor 与 Antigravity 可共存且不依赖 Codex 授权', async () => {
  const s = online()
  const { view, actions, post } = await render(s)
  for (const [agents, target] of [
    [['antigravity'], 'antigravity'],
    [['cursor'], 'codex'],
    [['pi'], 'codex'],
    [['pi', 'cursor'], 'codex'],
    [['antigravity', 'pi'], 'both'],
    [['cursor', 'antigravity'], 'both'],
    [['codex', 'pi', 'cursor', 'antigravity'], 'both']
  ] as const) {
    s.client.agents = [...agents]
    await post()
    compactSetup(view)
    await view.press(setup)
    assert.deepEqual(actions.at(-1), { type: 'configureCommands', target })
  }
  assert.equal(actions.length, 7)
  await clean(view)
})

test('两个入口需要同时配置，切换中心或服务会收起高级设置', async () => {
  const s = online()
  s.native.command = command
  s.nativeCommands = { codex: 'managed' }
  const { view, post, actions } = await render(s)
  compactSetup(view)
  s.nativeCommands.antigravity = 'existing'
  await post()
  assert.ok(view.find(arm))
  assert.ok(!view.find(setup))
  await view.toggle(advanced)
  s.client.host = '其他中心'
  await post()
  assert.equal(view.valueOf(advanced), false)
  await view.toggle(advanced)
  s.client.agents = ['pi']
  await post()
  assert.equal(view.valueOf(advanced), false)
  assert.ok(view.find(arm))
  assert.deepEqual(actions, [])
  await clean(view)
})

test('离线、移除中心、无工作区和无获准服务时仍能分别恢复原命令', async () => {
  const s = online()
  s.native.command = command
  s.nativeCommands = { codex: 'managed', antigravity: 'managed' }
  s.client.agents = []
  const { view, actions, post } = await render(s)
  const codex = { text: '恢复 Codex Command' },
    agy = { text: '恢复 Antigravity Command' }
  assert.ok(!view.find(setup))
  assert.equal(view.valueOf(advanced), false)
  assert.ok(!view.find(codex))
  assert.ok(!view.find(agy))
  await view.toggle(advanced)
  assert.equal(view.findAll(codex).length, 1)
  assert.equal(view.findAll(agy).length, 1)
  s.workspace = null
  await post()
  assert.equal(view.valueOf(advanced), false)
  await view.toggle(advanced)
  assert.equal(view.findAll(codex).length, 1)
  s.client.status = 'offline'
  s.runtime.status = 'error'
  await post()
  assert.equal(view.valueOf(advanced), false)
  await view.toggle(advanced)
  assert.equal(view.find(agy)?.disabled, false)
  delete s.nativeCommands.antigravity
  await view.press(agy)
  assert.deepEqual(actions, [{ type: 'restoreCommand', target: 'antigravity' }])
  assert.ok(!view.find(agy))
  assert.equal(view.valueOf(advanced), true)
  s.client = initialState().client
  await post()
  assert.equal(view.valueOf(advanced), false)
  await view.toggle(advanced)
  assert.equal(view.find(codex)?.disabled, false)
  delete s.nativeCommands.codex
  await view.press(codex)
  assert.deepEqual(actions[1], { type: 'restoreCommand', target: 'codex' })
  assert.ok(!view.find(codex))
  await clean(view)
})

test('已有相同命令且没有备份时不允许恢复，配置失败仍保留手工复制入口', async () => {
  const s = online()
  s.native.command = command
  s.nativeCommands = { codex: 'existing' }
  s.client.agents = ['codex']
  const { view, actions, post } = await render(s)
  assert.ok(view.find(arm))
  assert.ok(!view.find(setup))
  await view.toggle(advanced)
  assert.ok(view.find({ text: 'Codex Command · 已配置，无原值备份' }))
  assert.ok(!view.find({ text: '恢复 Codex Command' }))
  s.error = '无法更新命令，请按下方提示手动设置。'
  await view.press(setup)
  assert.deepEqual(actions, [{ type: 'configureCommands', target: 'codex' }])
  assert.ok(view.find({ text: s.error }))
  if (!view.valueOf(advanced)) await view.toggle(advanced)
  assert.equal(view.valueOf({ label: 'Codex Command' }), command)
  s.error = ''
  s.nativeCommands = { codex: 'managed' }
  s.native = nativeState('armed', false).native
  await post()
  assert.ok(!view.find({ text: '恢复 Codex Command' }))
  assert.ok(!view.find(setup))
  assert.ok(!view.find(advanced))
  s.native = initialState().native
  s.chat.status = 'ready'
  await post()
  assert.ok(!view.find({ text: '恢复 Codex Command' }))
  await clean(view)
})

test('首次使用原生 Chat 可复制完整命令，确认工作机权限后只授权下一次新会话', async () => {
  const s = online()
  const { view, actions, post } = await render(s)
  compactSetup(view)
  await view.toggle(advanced)
  assert.ok(view.find({ text: '准备启动器' }))
  assert.ok(!view.find({ label: '授权范围' }))
  assert.ok(!view.find(arm))
  s.native.command = command
  await view.press({ text: '准备启动器' })
  assert.deepEqual(actions, [{ type: 'prepareNative' }])
  assert.equal(view.valueOf(advanced), true)
  assert.equal(view.valueOf({ label: 'Codex Command' }), command)
  assert.ok(view.find({ text: /停用插件或手动断开中心时自动恢复已备份的设置/ }))
  await view.press({ text: '已手动配置，继续' })
  assert.equal(view.valueOf(advanced), false)
  assert.ok(!view.find(setup))
  assert.equal(view.find(arm)?.disabled, false)
  assert.ok(view.find({ text: /中心会收到对话/ }))
  await view.select(permissions, 'full')
  assert.equal(view.find(arm)?.disabled, true)
  assert.ok(view.find({ text: /项目外.*联网/ }))
  assert.ok(!view.find({ label: '获准模型' }))
  await view.toggle(fullConsent)
  s.native = nativeState('armed', true).native
  await view.press(arm)
  assert.deepEqual(actions[1], {
    type: 'armNative',
    fullAccess: true,
    workspaceId: 'w1',
    workspacePath: s.workspace!.path,
    model: '',
    providers: s.client.agents,
    host: '个人中心'
  })
  assert.ok(view.find({ text: '等待原生 Chat' }))
  assert.equal(view.find({ type: 'RelativeTime' })?.props.at, s.native.expires)
  assert.ok(view.find({ text: /新建 Codex Chat.*Full Access/ }))
  assert.ok(!view.find({ label: '发送消息' }))
  assert.ok(!view.find(arm))
  assert.ok(!view.find({ text: '完全访问已开启' }))
  await view.select({ label: '使用方式' }, 'host')
  s.native = { ...initialState().native, command }
  await view.press({ text: '撤销原生授权' })
  assert.deepEqual(actions[2], { type: 'stopChat' })
  await view.select({ label: '使用方式' }, 'work')
  assert.equal(view.valueOf(permissions), 'review')
  assert.equal(view.find(arm)?.disabled, false)
  await view.press(arm)
  assert.deepEqual(actions[3], {
    type: 'armNative',
    fullAccess: false,
    workspaceId: 'w1',
    workspacePath: s.workspace!.path,
    model: '',
    providers: s.client.agents,
    host: '个人中心'
  })
  await post()
  assert.equal(view.valueOf(permissions), 'review')
  await clean(view)
})

test('原生授权默认单次，记住项目或扩大范围必须重新同意', async () => {
  const s = prepared()
  const { view, actions } = await render(s)
  const scope = { label: '授权范围' }
  const auto = { text: '开启自动授权' }
  assert.equal(view.valueOf(scope), 'once')
  assert.ok(!view.find(reviewConsent))
  await view.select(scope, 'project')
  assert.equal(view.find(auto)?.disabled, true)
  await view.toggle({ label: '我同意自动接入并逐次审批' })
  await view.press(auto)
  const expected = {
    type: 'armNative',
    providers: s.client.agents,
    host: s.client.host,
    workspaceId: s.workspace!.id,
    workspacePath: s.workspace!.path,
    model: ''
  }
  assert.deepEqual(actions[0], { ...expected, fullAccess: false, remember: 'project' })
  assert.equal(view.valueOf(scope), 'once')
  await view.select(permissions, 'full')
  await view.toggle(fullConsent)
  await view.select(scope, 'project')
  assert.equal(view.find(auto)?.disabled, true)
  const allow = { label: '我同意自动授予完全访问' }
  await view.toggle(allow)
  await view.select(scope, 'all')
  assert.equal(view.find(auto)?.disabled, true)
  assert.ok(String(view.find(allow)?.props.description).includes('包括以后新建的项目'))
  assert.ok(view.find({ text: /项目外.*联网/ }))
  await view.toggle(allow)
  await view.press(auto)
  assert.deepEqual(actions[1], { ...expected, fullAccess: true, remember: 'all' })
  await clean(view)
})

test('持续授权不显示单次到期提示，等待与接入状态都允许跨页关闭', async () => {
  const s = nativeState('armed', true)
  s.native.automatic = true
  s.remembered = { count: 1, current: true, all: true }
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ type: 'RelativeTime' }))
  assert.ok(!view.find({ text: /5 分钟|授权超时/ }))
  assert.ok(view.find({ text: /所有本机项目 · 自动授权/ }))
  assert.ok(!view.find({ text: /新窗口可接替空闲会话/ }))
  assert.ok(view.find({ text: /Full Access/ }))
  assert.ok(view.find({ text: '关闭自动授权' }))
  assert.ok(!view.find({ text: '清除全部自动授权' }))
  s.native.status = 'active'
  s.chat.status = 'busy'
  s.remembered = { count: 2, current: true, all: false }
  await post()
  assert.ok(view.find({ text: /此项目 · 自动授权/ }))
  assert.ok(view.find({ text: '清除全部自动授权' }))
  assert.ok(view.find({ text: '停止本轮' }))
  await view.select({ label: '使用方式' }, 'host')
  await view.press({ text: '关闭自动授权' })
  assert.deepEqual(actions, [{ type: 'stopChat' }])
  await clean(view)
})

test('中心离线也能清除已记住的项目授权，更新设置仅在连接时可用', async () => {
  const s = online()
  s.client.status = 'offline'
  s.remembered = { count: 2, all: false, current: false }
  const { view, actions } = await render(s)
  assert.ok(!view.find({ label: '从中心更新' }))
  assert.ok(view.find({ text: '已记住 2 个项目的授权' }))
  s.remembered.count = 0
  await view.press({ text: '清除全部自动授权' })
  assert.deepEqual(actions, [{ type: 'clearRemembered' }])
  assert.ok(!view.find({ text: '清除全部自动授权' }))
  await clean(view)
})

test('同名工作机按设备编号更新，进度、重试和安装重连只影响对应的卡片', async () => {
  const s = sample()
  s.host.running = true
  const update = {
    version: '0.9.1',
    target: '0.9.2',
    phase: 'available' as const,
    percent: 0,
    canUpdate: true
  }
  s.host.devices = [
    {
      id: 'first',
      name: '工作机',
      access: {},
      online: true,
      update: { ...update, version: '0.9.2', phase: 'current', canUpdate: false }
    },
    { id: 'second', name: '工作机', access: {}, online: true, update }
  ]
  const { view, actions, post } = await render(s)
  const device = s.host.devices[1]
  const request = { type: 'updateDevice', id: 'second', current: update.version, target: update.target }
  assert.equal(view.findAll({ text: '更新' }).length, 1)
  assert.ok(view.find({ text: '插件 0.9.1 → 0.9.2' }))
  assert.ok(view.find({ text: '已是最新' }))
  device.update = { ...update, phase: 'requesting', canUpdate: false }
  await view.press({ text: '更新' })
  assert.deepEqual(actions, [request])
  assert.ok(view.find({ text: '已请求更新' }))
  assert.ok(!view.find({ text: '更新' }))
  for (const [phase, text] of [
    ['downloading', '下载中 43%'],
    ['waiting', '等待工作机空闲'],
    ['installing', '正在安装']
  ] as const) {
    device.update = { ...update, phase, percent: 43, canUpdate: false }
    await post()
    assert.ok(view.find({ text }))
    assert.ok(!view.find({ text: '更新' }))
    if (phase === 'downloading')
      assert.equal(view.find({ label: '工作机 插件下载进度' })?.props.value, 43)
  }
  device.online = false
  await post()
  assert.ok(view.find({ text: '等待重连' }))
  device.online = true
  device.update = { ...update, phase: 'error' }
  await post()
  assert.ok(view.find({ text: '更新失败' }))
  await view.press({ text: '重试更新' })
  assert.deepEqual(actions, [request, request])
  device.update = { ...update, version: '0.9.2', phase: 'current', canUpdate: false }
  await post()
  assert.equal(view.findAll({ text: '已是最新' }).length, 2)
  assert.ok(!view.find({ text: '重试更新' }))
  await clean(view)
})

test('旧版未上报、离线、未授权、无发布包和工作机版本较高时均不提供更新按钮', async () => {
  const s = sample()
  s.host.running = true
  s.host.devices = [{ id: 'device', name: '演示工作机', access: {}, online: true }]
  const { view, actions, post } = await render(s)
  const d = s.host.devices[0]
  assert.ok(view.find({ text: /未上报插件版本.*0\.9\.2/ }))
  assert.ok(!view.find({ text: '更新' }))
  d.online = false
  await post()
  assert.ok(view.find({ text: '插件版本待连接后确认' }))
  const base = { version: '0.9.1', target: '0.9.2', percent: 0, canUpdate: false }
  d.update = { ...base, phase: 'available', canUpdate: true }
  await post()
  assert.ok(view.find({ text: '上次上报插件版本 0.9.1' }))
  assert.ok(!view.find({ text: '更新' }))
  d.online = true
  for (const [phase, text] of [
    ['disabled', '旧版需先在工作机升级'],
    ['newer', '高于中心版本'],
    ['unavailable', '中心暂无可用更新包'],
    ['error', '更新失败']
  ] as const) {
    d.update = {
      ...base,
      phase,
      target: phase === 'newer' ? '0.9.0' : phase === 'unavailable' ? '' : base.target
    }
    await post()
    assert.ok(view.find({ text }))
    assert.ok(!view.find({ text: '更新' }))
    assert.ok(!view.find({ text: '重试更新' }))
  }
  assert.deepEqual(actions, [])
  await clean(view)
})

test('中心统一决定所有工作机是否自动更新，工作机无本地更新开关', async () => {
  const s = prepared()
  s.host.running = true
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ label: '从中心更新' }))
  assert.ok(!view.find({ label: '更新方式' }))
  assert.ok(!view.find({ label: '自动更新工作机' }))
  await view.select({ label: '使用方式' }, 'host')
  const toggle = { label: '自动更新工作机' }
  assert.equal(view.valueOf(toggle), true)
  s.host.autoUpdate = false
  await view.toggle(toggle)
  assert.equal(view.valueOf(toggle), false)
  s.host.autoUpdate = true
  await view.toggle(toggle)
  assert.deepEqual(actions, [
    { type: 'setAutoUpdate', enabled: false },
    { type: 'setAutoUpdate', enabled: true }
  ])
  await view.select({ label: '使用方式' }, 'work')
  s.updates.status = 'downloading'
  s.updates.offered = '0.9.3'
  s.updates.percent = 42
  await post()
  assert.equal(view.find({ type: 'Progress' })?.props.value, 42)
  s.updates.status = 'ready'
  await post()
  assert.ok(view.find({ text: /空闲时安装/ }))
  assert.ok(!view.find({ text: '安装更新' }))
  s.updates.status = 'error'
  s.updates.message = '签名不匹配'
  await post()
  assert.ok(view.find({ text: '签名不匹配' }))
  assert.ok(!view.find({ text: '重试更新' }))
  await clean(view)
})

const usageMenu = { type: 'Collapsible', label: /^用量管理/ }
const deviceMenu = { type: 'Collapsible', label: /^用量 · 今日/ }
const usageMode = { label: '用量模式' }
const usageAdvanced = { type: 'Collapsible', label: '限速设置' }
const limitMenu = { type: 'Collapsible', label: '设备限额' }
const saveUsage = { text: '保存用量设置' }
const hourly = { label: '每小时上限（轮）' }

function usageSample() {
  const s = sample()
  s.host.running = true
  const day = {
    turns: 6,
    tokens: 31000,
    reported: 5,
    blocked: 2,
    models: [
      { agent: 'codex' as const, model: 'sample', effort: 'high', turns: 5, tokens: 31000, reported: 5 },
      { agent: 'antigravity' as const, model: 'demo', effort: '', turns: 1, tokens: 0, reported: 0 }
    ]
  }
  const total = (turns: number, tokens: number) => ({
    turns,
    tokens,
    reported: turns - 1,
    blocked: 2,
    models: [{ ...day.models[0], turns: turns - 1, tokens, reported: turns - 1 }, day.models[1]]
  })
  s.host.devices = ['alpha', 'beta'].map((id, i) => ({
    id,
    name: '同名工作机',
    online: !i,
    access: { codex: '*', antigravity: '*' },
    usage: {
      limit: { weight: 2, daily: i ? 0 : 20, paused: false },
      today: day,
      seven: total(72, 87000),
      month: total(98, 130000),
      status: ''
    }
  }))
  return s
}
test('中心显式保存智能限速，相关配置按模式折叠，用量刷新保留草稿', async () => {
  const s = usageSample()
  const { view, actions, post } = await render(s)
  assert.equal(view.valueOf(usageMenu), false)
  assert.ok(!view.find(deviceMenu))
  await view.toggle(usageMenu)
  assert.equal(view.valueOf(usageMode), 'off')
  await view.select(usageMode, 'observe')
  assert.ok(!view.find(usageAdvanced))
  await view.select(usageMode, 'fixed')
  const reserve = { label: '本人保留（%）' }
  assert.ok(!view.find(reserve))
  await view.select(usageMode, 'smart')
  assert.equal(view.valueOf(reserve), 20)
  await view.slide(reserve, 30)
  assert.ok(!view.find(hourly))
  await view.toggle(usageAdvanced)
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
  const settings = {
    mode: 'smart' as const,
    auto: false,
    weekend: 35,
    hourly: 36,
    reserve: 30,
    steps: 8
  }
  s.host.usage.settings = settings
  await view.press(saveUsage)
  assert.deepEqual(actions, [{ type: 'setUsage', settings }])
  assert.ok(!view.find(saveUsage))
  assert.ok(view.find({ text: '使用 Codex 后显示额度和限速原因。' }))
  s.host.usage.groups = [
    {
      label: '账号 A',
      rate: 18,
      at: Date.now(),
      reason: '周额度消耗较快',
      week: 38,
      short: 75,
      weekend: 35,
      target: 12,
      left: 3
    }
  ]
  await post()
  assert.ok(!view.find({ text: '账号 A' }))
  await view.toggle({ type: 'Collapsible', label: /^Codex 额度/ })
  assert.ok(view.find({ text: '周额度消耗较快' }))
  assert.ok(view.find({ text: '18 轮/小时' }))
  assert.ok(view.find({ text: '今日分配 12% · 还可用 3% 周额度' }))
  Object.assign(s.host.usage.groups[0], { rate: 36, reason: '正常' })
  await post()
  assert.ok(!view.find({ text: '正常' }))
  assert.ok(view.find({ type: 'Collapsible', label: 'Codex 额度' }))
  await view.select({ label: '使用方式' }, 'work')
  assert.ok(!view.find(usageMenu))
  assert.ok(!view.find(deviceMenu))
  assert.ok(!view.find({ text: '账号 A' }))
  await view.select({ label: '使用方式' }, 'host')
  assert.equal(view.valueOf(usageMenu), false)
  await clean(view)
})
test('用量按周期展开，缺少统计的模型不显示零消耗，观察时隐藏所有设备限额', async () => {
  const s = usageSample()
  s.host.usage.settings.mode = 'observe'
  const { view, actions, post } = await render(s)
  const stats = { label: '统计周期' }
  assert.ok(!view.find(stats))
  const rows = view.findAll(deviceMenu)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].label, '用量 · 今日 6 轮 · 已知 3.1 万 Token')
  await view.toggle(rows[0])
  assert.ok(!view.find(limitMenu))
  assert.ok(view.find({ text: '6 轮 · 已知 31000 Token · 拦截 2 次' }))
  assert.ok(view.find({ text: '1 轮未返回 Token' }))
  assert.ok(view.find({ text: 'Codex · sample · high' }))
  assert.ok(view.find({ text: '1 轮 · Token 未知' }))
  await view.select(stats, 'seven')
  assert.ok(view.find({ text: '72 轮 · 已知 87000 Token · 拦截 2 次' }))
  await view.select(stats, 'month')
  assert.ok(view.find({ text: '98 轮 · 已知 130000 Token · 拦截 2 次' }))
  s.host.usage.settings.mode = 'off'
  await post()
  assert.ok(!view.find(deviceMenu))
  assert.deepEqual(actions, [])
  await clean(view)
})
test('同名工作机独立设置优先级、日限和暂停，跨设备切换不沿用上一台草稿', async () => {
  const s = usageSample()
  s.host.usage.settings.mode = 'fixed'
  const { view, actions, post } = await render(s)
  const daily = { label: '每日上限（轮，0 不限）' }
  const save = { text: '保存设备限额' }
  const pause = { label: '暂停新请求' }
  await view.toggle(view.findAll(deviceMenu)[0])
  assert.ok(!view.find(daily))
  await view.toggle(limitMenu)
  assert.equal(view.valueOf(daily), '20')
  await view.type(daily, '30', { replace: true })
  await view.toggle(view.findAll(deviceMenu)[1])
  await view.toggle(limitMenu)
  assert.equal(view.valueOf(daily), '0')
  await view.type(daily, '10001', { replace: true })
  assert.equal(view.find(save)?.disabled, true)
  await view.type(daily, '25', { replace: true })
  await view.select({ label: '优先级' }, '3')
  await view.toggle(pause)
  await post()
  assert.equal(view.valueOf(pause), true)
  assert.deepEqual(actions, [])
  const limit = { weight: 3 as const, daily: 25, paused: true }
  s.host.devices[1].usage!.limit = limit
  await view.press(save)
  assert.deepEqual(actions, [{ type: 'setDeviceLimit', id: 'beta', limit }])
  assert.equal(view.findAll(deviceMenu)[1].label, '用量 · 今日 6/25 轮 · 已暂停')
  assert.ok(!view.find(save))
  s.host.devices.pop()
  await post()
  assert.ok(!view.find(pause))
  await clean(view)
})

const accountSettings = { type: 'Collapsible', label: /^账号分配/ }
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

test('只有中心多账号时显示，首次预选全部，点击启用才提交', async () => {
  const s = prepared()
  s.host.running = true
  const { view, actions, scans } = await render(s)
  assert.equal(scans(), 0)
  s.host.codexPool.accounts = [mainAccount, weekAccount, extraAccount]
  assert.ok(!view.find(accountSettings))
  await view.select({ label: '使用方式' }, 'host')
  assert.equal(scans(), 1)
  assert.equal(view.find(accountSettings)?.label, '账号分配 · Codex')
  assert.equal(view.valueOf(accountSettings), false)
  assert.ok(!view.find({ text: '刷新账号' }))
  assert.deepEqual(actions, [])
  await view.toggle(accountSettings)
  assert.ok(!view.find({ label: '分配设置' }))
  assert.deepEqual(actions, [{ type: 'loadCodexAccounts' }])
  assert.ok(view.find({ text: '仅对新会话生效' }))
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
  const enable = { text: '启用智能分配' }
  assert.equal(view.find(enable)?.disabled, true)
  await view.toggle(first)
  assert.equal(actions.length, 1)
  s.host.codexPool.enabled = true
  s.host.codexPool.ids = ['a']
  await view.press(enable)
  assert.deepEqual(actions.at(-1), { type: 'setCodexPool', enabled: true, ids: ['a'] })
  assert.equal(view.find(accountSettings)?.label, '账号分配 · Codex 1')
  assert.equal(view.find({ text: '保存调整' })?.disabled, true)
  await view.select({ label: '使用方式' }, 'work')
  assert.ok(!view.find(first))
  await view.select({ label: '使用方式' }, 'host')
  assert.equal(view.valueOf(accountSettings), false)
  await clean(view)
})

test('刷新保留账号勾选，不自动纳入新增账号，保存只提交可见名单', async () => {
  const s = sample()
  s.host.running = true
  s.host.codexPool = { enabled: true, ids: ['b', 'missing'], accounts: [mainAccount, weekAccount] }
  const { view, actions, post } = await render(s)
  assert.ok(!JSON.stringify(view.tree()).includes(weekAccount.label))
  await view.toggle(accountSettings)
  const first = { label: /^系统 · a/ }
  const week = { label: weekAccount.label }
  const other = { label: extraAccount.label }
  assert.ok(view.find({ text: '1 个已选账号不可用，保存后将移除。' }))
  assert.equal(view.valueOf(first), false)
  assert.equal(view.valueOf(week), true)
  await view.toggle(first)
  await view.toggle(week)
  s.host.codexPool.accounts = [extraAccount, { ...mainAccount, limited: true }, weekAccount]
  await view.press({ text: '刷新账号' })
  assert.equal(view.find(first)?.props.description, '额度受限 · 暂不可用 · 2 个会话')
  assert.equal(view.valueOf(first), true)
  assert.equal(view.valueOf(week), false)
  assert.equal(view.valueOf(other), false)
  assert.deepEqual(actions, [{ type: 'loadCodexAccounts' }, { type: 'loadCodexAccounts' }])
  s.host.codexPool.ids = ['a']
  await view.press({ text: '保存调整' })
  assert.deepEqual(actions.at(-1), { type: 'setCodexPool', enabled: true, ids: ['a'] })
  assert.ok(!view.find({ text: /已选账号不可用/ }))
  await view.toggle(other)
  s.host.codexPool.ids = ['b']
  await post()
  assert.equal(view.valueOf(week), true)
  assert.equal(view.valueOf(other), false)
  await clean(view)
})

test('发现失败或已选登录全部消失时隐藏设置，设备权限里可单独确认恢复默认', async () => {
  const s = sample()
  s.host.running = true
  s.host.devices = [{ id: 'test', name: '工作机', online: true, access: { codex: '*' } }]
  s.host.codexPool = { enabled: true, ids: ['a'], error: '无法读取 Codex 账号' }
  const { view, actions, post } = await render(s)
  assert.ok(!view.find(accountSettings))
  assert.ok(!view.find({ text: '无法读取 Codex 账号' }))
  await view.press({ text: '设备权限' })
  assert.ok(view.find({ text: '无法读取 Codex 账号' }))
  s.host.codexPool = { enabled: true, ids: ['a'], accounts: [] }
  await post()
  assert.ok(!view.find(accountSettings))
  assert.ok(view.find({ text: '中心已选的登录不可用。' }))
  s.host.codexPool.accounts = [weekAccount]
  await post()
  assert.ok(!view.find(accountSettings))
  await view.press({ text: '恢复 Codex 默认登录' })
  assert.deepEqual(actions, [])
  s.host.codexPool = { enabled: false, ids: [], accounts: [weekAccount] }
  await view.press({ text: '确认恢复 Codex 默认登录' })
  assert.deepEqual(actions, [{ type: 'setCodexPool', enabled: false, ids: [] }])
  assert.ok(!view.find(accountSettings))
  assert.ok(!view.find({ text: '恢复 Codex 默认登录' }))
  await clean(view)
})

test('各有一个登录时不显示分配，刷新识别新增的 Pi 配置，减少后自动收起', async () => {
  const s = sample()
  s.host.running = true
  s.host.codexPool = { enabled: true, ids: ['a', 'b'], accounts: [mainAccount] }
  s.host.profilePools.cursor.accounts = [{ id: 'cmd', label: 'agent-orca.cmd', busy: 0 }]
  const pi = s.host.profilePools.pi
  pi.accounts = [{ id: 'default', label: '默认', busy: 0 }]
  const { view, scans, post, actions } = await render(s)
  assert.equal(scans(), 1)
  assert.ok(!view.find(accountSettings))
  assert.ok(!view.find({ label: '分配设置' }))
  pi.accounts.push({ id: 'second', label: 'second', busy: 0 })
  await view.press({ label: '刷新状态' })
  assert.equal(scans(), 2)
  assert.equal(view.find(accountSettings)?.label, '账号分配 · Pi')
  await view.toggle(accountSettings)
  assert.deepEqual(actions.at(-1), { type: 'loadProfiles', agent: 'pi' })
  assert.ok(!view.find({ label: '分配设置' }))
  assert.ok(!view.find({ label: /系统 · a/ }))
  await view.toggle({ label: 'second' })
  assert.equal(view.valueOf({ label: 'second' }), true)
  pi.accounts.pop()
  await post()
  assert.ok(!view.find(accountSettings))
  assert.ok(!view.find({ text: '启用均衡分配' }))
  pi.accounts.push({ id: 'second', label: 'second', busy: 0 })
  await post()
  assert.equal(view.valueOf(accountSettings), false)
  await view.toggle(accountSettings)
  assert.equal(view.valueOf({ label: 'second' }), false)
  await view.select({ label: '使用方式' }, 'work')
  await view.press({ label: '刷新状态' })
  assert.equal(scans(), 2)
  await view.select({ label: '使用方式' }, 'host')
  assert.equal(scans(), 3)
  assert.ok(!actions.some((a) => a.type === 'setCodexPool' || a.type === 'setProfilePool'))
  await clean(view)
})

test('只列出多个配置的服务，展开时移除选中服务会切换且清除旧草稿', async () => {
  const s = sample()
  s.host.running = true
  s.host.codexPool.accounts = [mainAccount, weekAccount]
  s.host.profilePools.pi.accounts = [
    { id: 'a', label: 'work', busy: 0 },
    { id: 'b', label: 'test', busy: 0 }
  ]
  s.host.profilePools.cursor.accounts = [{ id: 'one', label: 'agent-orca.cmd', busy: 0 }]
  const { view, post, actions } = await render(s)
  await view.toggle(accountSettings)
  const radio = { label: '分配设置' }
  assert.equal(view.valueOf(radio), 'codex')
  assert.equal(view.find(accountSettings)?.label, '账号分配 · Codex · Pi')
  assert.ok(!JSON.stringify(view.find(radio)?.props.options).includes('cursor'))
  await view.toggle({ label: weekAccount.label })
  s.host.codexPool.accounts = [mainAccount]
  await post()
  assert.ok(!view.find(radio))
  assert.ok(!view.find({ text: '刷新账号' }))
  assert.equal(view.valueOf({ label: 'work' }), false)
  await view.toggle({ label: 'work' })
  await view.press({ text: '启用均衡分配' })
  assert.deepEqual(actions.at(-1), { type: 'setProfilePool', agent: 'pi', enabled: true, ids: ['a'] })
  await clean(view)
})

test('首次发现超过 32 个账号时提示缩小范围，只有周额度的账号可选', async () => {
  const s = sample()
  s.host.running = true
  s.host.codexPool.accounts = Array.from({ length: 33 }, (_, i) => ({
    id: String(i),
    label: '账号 ' + i,
    weekly: 80,
    busy: 0
  }))
  const { view, actions } = await render(s)
  await view.toggle(accountSettings)
  const enable = { text: '启用智能分配' }
  assert.ok(view.find({ text: '最多选择 32 个账号' }))
  assert.equal(view.find(enable)?.disabled, true)
  assert.equal(view.find({ label: '账号 32' })?.props.description, '周剩余 80% · 空闲')
  await view.toggle({ label: '账号 32' })
  assert.equal(view.find(enable)?.disabled, false)
  assert.deepEqual(actions, [{ type: 'loadCodexAccounts' }])
  await clean(view)
})

test('等待原生 Chat 时可以直接降权，升权显示授权范围并且旧确认不能沿用', async () => {
  const s = nativeState('armed', true)
  s.native.automatic = true
  s.remembered = { all: true, count: 1, current: true }
  const { view, actions, post } = await render(s)
  const perms = { label: '执行权限' }
  assert.equal(view.valueOf(perms), 'full')
  s.native.fullAccess = false
  s.native.grantId = 'second'
  await view.select(perms, 'review')
  assert.deepEqual(actions, [{ type: 'setFullAccess', grantId: 'active-id', fullAccess: false }])
  await view.select(perms, 'full')
  assert.equal(view.valueOf(perms), 'review')
  assert.ok(view.find({ text: /所有本机项目.*项目外文件/ }))
  s.native.grantId = 'third'
  await post()
  assert.ok(!view.find({ text: '确认切换' }))
  await view.select(perms, 'full')
  await view.press({ text: '确认切换' })
  assert.deepEqual(actions[1], { type: 'setFullAccess', grantId: 'third', fullAccess: true })
  await clean(view)
})

test('原生对话切换权限前说明任务会停止，取消切换不影响原授权', async () => {
  const s = nativeState('active', false)
  s.chat.status = 'busy'
  const { view, actions } = await render(s)
  const perms = { label: '执行权限' }
  await view.select(perms, 'full')
  assert.ok(view.find({ text: /停止当前任务.*新建 Chat/ }))
  await view.press({ text: '取消' })
  assert.deepEqual(actions, [])
  assert.equal(view.valueOf(perms), 'review')
  await view.select(perms, 'full')
  await view.press({ text: '确认切换' })
  assert.deepEqual(actions, [{ type: 'setFullAccess', fullAccess: true, grantId: 'active-id' }])
  await clean(view)
})

test('异常断开后离线也可恢复本地 Codex，恢复不依赖中心重连', async () => {
  const s = online()
  s.client.status = 'offline'
  s.native = { ...s.native, command, blocked: s.workspace!.path }
  const { view, actions } = await render(s)
  const restore = { text: '恢复此项目的本地 Codex' }
  assert.ok(view.find({ text: s.workspace!.path }))
  assert.ok(view.find({ text: /新原生 Chat 暂不使用本地 Codex/ }))
  assert.equal(view.find(restore)?.disabled, false)
  s.native = { ...initialState().native, command }
  await view.press(restore)
  assert.deepEqual(actions, [{ type: 'restoreNativeLocal' }])
  assert.ok(!view.find(restore))
  assert.ok(view.find({ text: '重新连接' }))
  await clean(view)
})

test('保护期间可给原项目重新授权，其他项目需先恢复本地 Codex', async () => {
  const s = prepared()
  const first = s.workspace!
  s.native = { ...s.native, command, blocked: first.path }
  s.workspace = { id: 'w2', name: '第二个项目', path: 'D:\\next' }
  const { view, post, actions } = await render(s)
  assert.ok(view.find({ text: first.path }))
  assert.ok(view.find({ text: /为其他项目授权前/ }))
  noSidebarChat(view)
  assert.ok(!view.find(reviewConsent))
  assert.equal(view.find(arm)?.disabled, true)
  s.workspace = first
  await post()
  assert.equal(view.find(arm)?.disabled, false)
  s.native = nativeState('armed', false).native
  await view.press(arm)
  assert.deepEqual(actions, [
    {
      type: 'armNative',
      providers: s.client.agents,
      workspaceId: first.id,
      workspacePath: first.path,
      host: s.client.host,
      model: '',
      fullAccess: false
    }
  ])
  assert.ok(!view.find({ text: '恢复此项目的本地 Codex' }))
  assert.ok(view.find({ text: '撤销原生授权' }))
  assert.ok(view.find({ text: /超时会暂停本地接入/ }))
  await clean(view)
})

test('切换中心、服务、目录、配置和断线都会清空原生完全访问许可', async () => {
  const s = prepared()
  const { view, actions, post } = await render(s)
  const full = async () => {
    assert.equal(view.valueOf(permissions), 'review')
    await view.select(permissions, 'full')
    assert.equal(view.find(arm)?.disabled, true)
    await view.toggle(fullConsent)
    assert.equal(view.find(arm)?.disabled, false)
  }
  await full()
  s.native.command = 'launcher-next'
  await post()
  await full()
  s.client.agents = ['codex', 'pi']
  await post()
  await full()
  s.client.host = '另一个中心'
  await post()
  await full()
  s.workspace!.path += '-changed'
  await post()
  await full()
  s.client.status = 'offline'
  await post()
  s.client.status = 'online'
  await post()
  assert.equal(view.valueOf(permissions), 'review')
  assert.deepEqual(actions, [])
  await clean(view)
})

test('合并授权只提示本次可用入口，保留跨页撤销', async () => {
  const s = nativeState('armed', false)
  s.client.agents = ['cursor', 'pi', 'antigravity']
  s.native.providers = ['cursor', 'pi']
  s.native.model = ''
  const { view, post } = await render(s)
  assert.ok(view.find({ text: /Codex Chat.*Cursor、Pi/ }))
  assert.ok(view.find({ text: 'Antigravity 暂不可用。' }))
  assert.ok(!view.find({ text: /新建.*Antigravity/ }))
  s.native.providers = ['antigravity']
  await post()
  assert.ok(view.find({ text: /新建 Antigravity Chat/ }))
  assert.ok(view.find({ text: 'Cursor、Pi 暂不可用。' }))
  s.native.automatic = true
  s.native.agent = 'pi'
  delete s.native.providers
  await post()
  assert.ok(view.find({ text: /Cursor、Antigravity 暂不可用。.*关闭自动授权后重新授权/ }))
  assert.ok(view.find({ text: '关闭自动授权' }))
  s.native.automatic = false
  await post()
  assert.ok(view.find({ text: '撤销原生授权' }))
  await clean(view)
})

test('原生 Chat 限速时显示倒计时，可在发送前取消且保留会话', async () => {
  const s = nativeState('active', false)
  s.chat.status = 'busy'
  s.chat.waitSeconds = 8
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ label: '排队中 · 8 秒' }))
  s.chat.waitSeconds = 5
  await post()
  assert.ok(view.find({ label: '排队中 · 5 秒' }))
  assert.ok(!view.find({ text: '停止本轮' }))
  delete s.chat.waitSeconds
  s.chat.status = 'ready'
  await view.press({ text: '取消排队' })
  assert.deepEqual(actions, [{ type: 'cancel' }])
  assert.ok(!view.find({ text: '取消排队' }))
  assert.ok(view.find({ text: '原生 Chat 已接入' }))
  await clean(view)
})

test('原生会话仅在侧栏保留状态与审批控件，可停止本轮并结束会话', async () => {
  const s = nativeState('active', false)
  s.chat.status = 'starting'
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ text: '正在连接原生 Chat' }))
  s.chat.status = 'busy'
  s.chat.approval = { id: 'cmd', cwd: s.chat.path, command: 'Get-Content notes.txt', reason: '只读' }
  await post()
  assert.ok(view.find({ text: '原生 Chat 已接入' }))
  noSidebarChat(view)
  assert.equal(view.find({ type: 'CodeView' })?.props.code, 'Get-Content notes.txt')
  s.chat.approval = null
  await view.press({ text: '仅允许这一次' })
  s.chat.status = 'ready'
  await view.press({ text: '停止本轮' })
  assert.ok(view.find({ text: /本机操作在这里审批/ }))
  s.chat = initialState().chat
  s.native = { ...initialState().native, command }
  await view.press({ text: '结束原生会话' })
  assert.deepEqual(actions, [
    { type: 'approve', id: 'cmd', accept: true },
    { type: 'cancel' },
    { type: 'stopChat' }
  ])
  assert.equal(view.valueOf(permissions), 'review')
  assert.ok(!view.find(fullConsent))
  await clean(view)
})

test('原生完全访问只显示一个可跨页撤销的提示，等待状态到期后需重新确认', async () => {
  const s = nativeState('armed', true)
  const { view, actions, post } = await render(s)
  s.native = { ...initialState().native, command }
  await post()
  assert.equal(view.valueOf(permissions), 'review')
  assert.ok(!view.find(fullConsent))
  const fresh = nativeState('active', true)
  s.native = fresh.native
  s.chat = fresh.chat
  await post()
  assert.ok(view.find({ text: /完全访问/ }))
  assert.equal(view.findAll({ text: '撤销完全访问' }).length, 1)
  assert.ok(!view.find({ label: '发送消息' }))
  await view.select({ label: '使用方式' }, 'host')
  await view.press({ text: '撤销完全访问' })
  assert.deepEqual(actions, [{ type: 'stopChat' }])
  await clean(view)
})

test('原生完全访问授权失败后重置权限并允许清除提示', async () => {
  const s = prepared()
  const { view, actions } = await render(s)
  await view.select(permissions, 'full')
  assert.equal(view.find(arm)?.disabled, true)
  assert.ok(view.find({ text: /用你的身份执行命令.*项目外.*联网.*无需审批/ }))
  assert.ok(String(view.find(fullConsent)?.props.description).includes('切换项目、结束会话或断开后失效'))
  await view.toggle(fullConsent)
  s.error = '项目已切换，请重新授权。'
  await view.press(arm)
  assert.equal(view.valueOf(permissions), 'review')
  assert.ok(view.find({ text: s.error }))
  s.error = ''
  await view.press({ text: '关闭提示' })
  assert.deepEqual(actions[1], { type: 'clearError' })
  assert.ok(!view.find({ text: '项目已切换，请重新授权。' }))
  await clean(view)
})

test('重新打开面板时沿用实际会话状态，完全访问启动中也可撤销', async () => {
  const s = nativeState('active', true)
  s.chat.status = 'starting'
  const { view, actions } = await render(s)
  noSidebarChat(view)
  assert.ok(view.find({ text: '正在连接原生 Chat' }))
  s.native = prepared().native
  s.chat = initialState().chat
  await view.press({ text: '撤销完全访问' })
  assert.deepEqual(actions, [{ type: 'stopChat' }])
  assert.equal(view.valueOf(permissions), 'review')
  await clean(view)
})

test('停止本轮请求尚未返回时可立即撤销，迟到的状态不能恢复完全访问', async () => {
  const s = nativeState('active', true)
  s.chat.status = 'busy'
  const actions: Action[] = []
  let release!: () => void
  let sent!: () => void
  const hold = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    sent = resolve
  })
  const host = mockHost({
    requests: {
      'bridge.state': s,
      'bridge.act': async (action) => {
        actions.push(action)
        if (action.type === 'cancel') {
          sent()
          await hold
          return { ...s, rev: 1 }
        }
        return { ...s, rev: 2, native: prepared().native, chat: initialState().chat }
      }
    }
  })
  const view = await mount(panel, { host })
  const stopping = view.press({ text: '停止本轮' })
  await started
  let revocation
  try {
    assert.equal(view.find({ text: '撤销完全访问' })?.disabled, false)
    revocation = view.press({ text: '撤销完全访问' })
    await Promise.resolve()
    assert.deepEqual(actions[1], { type: 'stopChat' })
  } finally {
    release()
    await Promise.all([stopping, revocation])
  }
  assert.equal(view.valueOf(permissions), 'review')
  assert.ok(!view.find({ text: '撤销完全访问' }))
  await clean(view)
})

test('原生 Chat 单次审批丢弃旧状态，切换工作区和含控制字符时禁止批准', async () => {
  const s = nativeState('active', false)
  const { view, actions, post } = await render(s)
  s.chat.status = 'busy'
  s.chat.approval = { id: 'req1', command: 'Get-Content demo.txt', cwd: s.chat.path, reason: '只读' }
  await post()
  await view.post('bridge.changed', online())
  assert.ok(JSON.stringify(view.tree()).includes('Get-Content demo.txt'))
  const workspace = s.workspace
  s.workspace = null
  await post()
  assert.equal(view.find({ text: '仅允许这一次' })?.disabled, true)
  s.workspace = workspace
  await post()
  await view.press({ text: '仅允许这一次' })
  assert.deepEqual(actions[0], { type: 'approve', id: 'req1', accept: true })
  s.chat.approval = { id: 'req2', command: 'echo \u202eread', cwd: s.chat.path, reason: '' }
  await post()
  assert.equal(view.find({ text: '仅允许这一次' })?.disabled, true)
  await view.press({ text: '拒绝' })
  assert.deepEqual(actions[1], { type: 'approve', id: 'req2', accept: false })
  await clean(view)
})

test('离线重连后无本机工作区时不提供原生授权', async () => {
  const s = online()
  s.client.status = 'offline'
  const { view, actions } = await render(s)
  s.workspace = null
  s.client.status = 'online'
  await view.press({ text: '重新连接' })
  assert.deepEqual(actions, [{ type: 'reconnect' }])
  assert.ok(view.find({ label: '还没有可用的本机工作区' }))
  assert.ok(!view.find(arm))
  noSidebarChat(view)
  await clean(view)
})

test('未保存的本地连接可取消，中心可拒绝陌生设备', async () => {
  const s = sample()
  s.client.status = 'connecting'
  const { view, actions, post } = await render(s)
  await view.press({ text: '取消连接' })
  assert.deepEqual(actions[0], { type: 'disconnect' })
  s.host.running = true
  s.host.pending = [{ name: '未知设备', id: 'other', code: '112233' }]
  await post()
  await view.select({ label: '使用方式' }, 'host')
  await view.press({ text: '拒绝' })
  assert.deepEqual(actions[1], { type: 'decide', id: 'other', accept: false })
  await clean(view)
})

test('本机修改审批保留 6500 个字符的完整内容，拒绝后仍可继续', async () => {
  const s = nativeState('active', false)
  s.chat.status = 'busy'
  s.chat.path = s.workspace!.path
  const preview = '+ '.padEnd(6499, '字') + '尾'
  s.chat.approval = { kind: 'edit', id: 'edit1', command: preview, cwd: s.chat.path, reason: '审阅修改' }
  const { view, actions } = await render(s)
  assert.ok(view.find({ label: '允许修改本机文件？' }))
  const blocks = view.findAll({ type: 'CodeView' })
  assert.equal(blocks.map((item) => item.props.code).join(''), preview)
  assert.ok(blocks.every((item) => item.props.maxHeight === 'none'))
  s.chat.approval = null
  s.chat.status = 'ready'
  await view.press({ text: '拒绝' })
  assert.deepEqual(actions[0], { type: 'approve', id: 'edit1', accept: false })
  await clean(view)
})

test('设备权限只修改选中设备和智能体，指定模型由目录勾选', async () => {
  const s = sample()
  s.host.running = true
  s.host.devices = [{ id: 'device', name: '公司电脑', online: true, access: { codex: '*' } }]
  const { view, actions, post } = await render(s)
  await view.press({ text: '设备权限' })
  await view.select({ label: '智能体' }, 'pi')
  await view.select({ label: '允许使用' }, 'selected')
  assert.deepEqual(actions, [{ type: 'hostModels', agent: 'pi' }])
  s.host.catalog = {
    agent: 'pi',
    models: [
      { model: 'family/aaa', displayName: 'A' },
      { model: 'family/bbb', displayName: 'B' }
    ]
  }
  await post()
  assert.equal(view.find({ text: '保存 Pi 权限' })?.disabled, true)
  await view.toggle({ label: 'family/bbb' })
  await view.press({ text: '保存 Pi 权限' })
  assert.deepEqual(actions[1], { type: 'setAccess', id: 'device', agent: 'pi', models: ['family/bbb'] })
  await clean(view)
})

test('新配对未授权无启动入口，授权后只向原生 Chat 转交可用的智能体', async () => {
  const s = prepared()
  s.client.agents = []
  const { view, actions, post } = await render(s)
  assert.ok(!view.find(arm))
  assert.ok(!view.find(setup))
  noSidebarChat(view)
  s.client.agents = ['cursor', 'pi']
  await post()
  assert.ok(!view.find({ label: '原生服务' }))
  assert.ok(view.find({ text: /Codex Chat.*Cursor、Pi/ }))
  await view.toggle(advanced)
  assert.equal(view.valueOf({ label: 'Codex Command' }), command)
  assert.ok(!view.find({ label: 'Antigravity Command' }))
  await view.press(arm)
  assert.deepEqual(actions[0], {
    type: 'armNative',
    providers: ['cursor', 'pi'],
    workspaceId: 'w1',
    workspacePath: s.workspace!.path,
    model: '',
    host: s.client.host,
    fullAccess: false
  })
  await clean(view)
})

test('工作机等待授权时不推测服务，撤回后不再允许原生接入', async () => {
  const s = prepared()
  delete s.client.agents
  const { view, post, actions } = await render(s)
  assert.ok(!view.find({ label: '智能体' }))
  assert.ok(!view.find(arm))
  noSidebarChat(view)
  s.client.agents = ['pi']
  await post()
  assert.ok(!view.find({ label: '获准模型' }))
  assert.ok(view.find({ text: /Codex Chat.*Pi/ }))
  assert.ok(view.find(arm))
  await view.select(permissions, 'full')
  await view.toggle(fullConsent)
  s.client.agents = []
  await post()
  assert.ok(!view.find({ label: '智能体' }))
  assert.ok(!view.find(arm))
  s.client.agents = ['pi']
  await post()
  assert.equal(view.valueOf(permissions), 'review')
  noSidebarChat(view)
  assert.deepEqual(actions, [])
  await clean(view)
})

test('仅授权 Antigravity 时使用专属配置并仅授权 Antigravity', async () => {
  const s = online()
  s.client.agents = ['antigravity']
  s.native.command = command
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ label: '智能体' }))
  noSidebarChat(view)
  compactSetup(view)
  await view.toggle(advanced)
  assert.ok(view.find({ label: 'Antigravity Command' }))
  assert.ok(!view.find({ label: 'Codex Command' }))
  s.nativeCommands = { antigravity: 'managed' }
  await post()
  await view.press(arm)
  assert.deepEqual(actions, [
    {
      type: 'armNative',
      providers: ['antigravity'],
      host: s.client.host,
      workspaceId: 'w1',
      workspacePath: s.workspace!.path,
      model: '',
      fullAccess: false
    }
  ])
  await clean(view)
})

test('各智能体单独勾选，切换不串用，Cursor 与 Pi 的新增配置默认不选', async () => {
  const s = sample()
  s.host.running = true
  s.host.codexPool = { enabled: true, ids: ['a'], accounts: [mainAccount, weekAccount] }
  const cursor = s.host.profilePools.cursor
  const pi = s.host.profilePools.pi
  const original = { id: 'original', label: 'agent-orca.cmd', busy: 0 }
  cursor.accounts = [original, { id: 'cmd', label: 'agent-orca-dev.cmd', busy: 0 }]
  pi.accounts = [
    { id: 'dir', label: 'work', busy: 1 },
    { id: 'default', label: '默认', busy: 0 }
  ]
  const { view, actions } = await render(s)
  const radio = { label: '分配设置' }
  const script = { label: 'agent-orca-dev.cmd' }
  const directory = { label: 'work' }
  const start = { text: '启用均衡分配' }
  await view.toggle(accountSettings)
  await view.select(radio, 'cursor')
  assert.deepEqual(actions.at(-1), { type: 'loadProfiles', agent: 'cursor' })
  assert.ok(!view.find({ label: /系统 · a/ }))
  assert.equal(view.valueOf(script), false)
  assert.equal(view.find(start)?.disabled, true)
  await view.toggle(script)
  assert.equal(view.find(start)?.disabled, false)
  await view.select(radio, 'pi')
  assert.deepEqual(actions.at(-1), { type: 'loadProfiles', agent: 'pi' })
  assert.equal(view.valueOf(directory), false)
  assert.equal(view.find(directory)?.props.description, '1 个会话')
  assert.ok(!view.find(script))
  await view.toggle(directory)
  pi.enabled = true
  pi.ids = ['dir']
  await view.press(start)
  assert.deepEqual(actions.at(-1), { type: 'setProfilePool', agent: 'pi', enabled: true, ids: ['dir'] })
  assert.equal(view.find(accountSettings)?.label, '账号分配 · Codex 1 · Cursor · Pi 1')
  await view.select(radio, 'cursor')
  assert.equal(view.valueOf(script), false)
  await view.toggle(script)
  cursor.enabled = true
  cursor.ids = ['cmd']
  await view.press(start)
  assert.deepEqual(actions.at(-1), {
    type: 'setProfilePool',
    agent: 'cursor',
    enabled: true,
    ids: ['cmd']
  })
  cursor.accounts = [original, { id: 'new', label: 'agent-orca-dev.cmd', busy: 0 }]
  await view.press({ text: '刷新' })
  assert.equal(view.valueOf(script), false)
  assert.ok(view.find({ text: /1 项已变更/ }))
  await view.press({ text: '恢复系统默认' })
  assert.deepEqual(actions.at(-1), { type: 'setProfilePool', agent: 'cursor', enabled: false, ids: [] })
  await clean(view)
})
