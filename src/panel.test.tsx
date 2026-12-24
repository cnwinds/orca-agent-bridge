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
  function snapshot() {
    return JSON.parse(JSON.stringify(s)) as State
  }
  const host = mockHost({
    requests: {
      'bridge.state': snapshot,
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
  assert.ok(!view.find({ text: 'Codex CLI 0.177.4 · 插件专用' }))
  await view.toggle(advanced)
  assert.ok(view.find({ text: 'Codex CLI 0.177.4 · 插件专用' }))
  assert.equal(view.valueOf({ label: '一次性邀请' }), 'sample-invite')
  assert.equal(view.find({ text: '申请配对' })?.disabled, false)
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
  assert.ok(!view.find({ text: 'Codex CLI 0.177.4 · 系统安装' }))
  assert.equal(view.find({ text: '启动中心' })?.disabled, false)
  await view.select({ label: '使用方式' }, 'work')
  assert.equal(view.find({ text: '重新连接' })?.disabled, false)
  s.client.status = 'online'
  s.runtime.status = 'checking'
  await post()
  assert.equal(view.find(setup)?.disabled, true)
  await view.press(sidebar)
  await view.toggle({ label: '允许此会话使用上方目录' })
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  s.runtime.status = 'ready'
  await post()
  assert.equal(view.find({ text: '新建会话' })?.disabled, false)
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
  await view.press(sidebar)
  assert.ok(view.find({ text: '新建会话' }))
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

test('切换工作区后重新同意，再用所选模型发起会话', async () => {
  const s = online()
  const { view, actions, post } = await render(s)
  await view.press(sidebar)
  const ok = { label: '允许此会话使用上方目录' }
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  await view.toggle(ok)
  s.workspace = { id: 'w2', name: '新目录', path: 'D:\\next' }
  await post()
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  s.client.catalog = { agent: 'codex', models: ['test-model'] }
  await post()
  assert.ok(!view.find({ label: '模型（可选）' }))
  await view.select({ label: '获准模型' }, 'test-model')
  await view.toggle(ok)
  await view.press({ text: '新建会话' })
  assert.deepEqual(actions, [
    { type: 'startChat', workspaceId: 'w2', workspacePath: s.workspace.path, model: 'test-model' }
  ])
  await clean(view)
})

const permissions = { label: '执行权限' }
const fullConsent = { label: '我同意本次会话完全访问本机' }
const fullStart = { text: '以完全访问新建会话' }

const sidebar = { text: '使用侧栏对话' }
const native = { text: '返回原生 Chat' }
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

test('多智能体一次授权原生 Chat，仅提交此设备的可用服务，不沿用侧栏模型', async () => {
  const s = prepared()
  s.client.agents = ['pi', 'cursor', 'antigravity']
  s.client.catalog = { agent: 'cursor', models: ['cursor-only'] }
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

test('两个入口需要同时配置，切换窗口、中心或服务会收起高级设置', async () => {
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
  await view.press(sidebar)
  assert.ok(!view.find(setup))
  assert.equal(view.valueOf(advanced), false)
  await view.press(native)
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
  s.client.catalog = { agent: 'codex', models: ['test-model'] }
  await post()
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

test('原生或侧栏对话切换权限前说明任务会停止，取消切换不影响原授权', async () => {
  for (const native of [true, false]) {
    const s = nativeState('active', false)
    s.chat.status = 'busy'
    if (!native) {
      s.native = initialState().native
      s.chat.grantId = 'sidebar-id'
    }
    const { view, actions } = await render(s)
    const perms = { label: '执行权限' }
    await view.select(perms, 'full')
    assert.ok(view.find({ text: native ? /停止当前任务.*新建 Chat/ : /停止当前任务.*重建侧栏/ }))
    await view.press({ text: '取消' })
    assert.deepEqual(actions, [])
    assert.equal(view.valueOf(perms), 'review')
    await view.select(perms, 'full')
    await view.press({ text: '确认切换' })
    assert.deepEqual(actions, [
      { type: 'setFullAccess', fullAccess: true, grantId: native ? 'active-id' : 'sidebar-id' }
    ])
    await clean(view)
  }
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

test('保护期间可给原项目重新授权，其他项目需先恢复本地 Codex，侧栏照常可用', async () => {
  const s = prepared()
  const first = s.workspace!
  s.native = { ...s.native, command, blocked: first.path }
  s.workspace = { id: 'w2', name: '第二个项目', path: 'D:\\next' }
  const { view, post, actions } = await render(s)
  assert.ok(view.find({ text: first.path }))
  assert.ok(view.find({ text: /为其他项目授权前/ }))
  await view.press(sidebar)
  await view.toggle(reviewConsent)
  assert.equal(view.find({ text: '新建会话' })?.disabled, false)
  await view.press(native)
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

test('切换窗口、中心、服务、目录、配置和断线都会清空原生完全访问许可', async () => {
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
  await view.press(sidebar)
  assert.equal(view.valueOf(permissions), 'review')
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  await view.press(native)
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

test('原生会话仅在侧栏保留状态与审批控件，可停止本轮并结束会话', async () => {
  const s = nativeState('active', false)
  s.chat.status = 'starting'
  const { view, actions, post } = await render(s)
  assert.ok(view.find({ text: '正在连接原生 Chat' }))
  s.chat.status = 'busy'
  s.chat.messages = [{ role: 'assistant', text: '仅在原生窗口显示的回复' }]
  s.chat.approval = { id: 'cmd', cwd: s.chat.path, command: 'Get-Content notes.txt', reason: '只读' }
  await post()
  assert.ok(view.find({ text: '原生 Chat 已接入' }))
  assert.ok(!view.find({ label: '发送消息' }))
  assert.ok(!JSON.stringify(view.tree()).includes('仅在原生窗口显示的回复'))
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

test('逐次审批的同意不适用于完全访问，按中心和目录明确授权，随时一键撤销', async () => {
  const s = online()
  const { view, actions } = await render(s)
  await view.press(sidebar)
  assert.equal(view.valueOf(permissions), 'review')
  await view.toggle({ label: '允许此会话使用上方目录' })
  await view.select(permissions, 'full')
  assert.equal(view.find(fullStart)?.disabled, true)
  assert.equal(view.find(fullConsent)?.props.checked, false)
  assert.ok(view.find({ text: '个人中心' }))
  assert.ok(view.find({ text: /用你的身份执行命令.*项目外.*联网.*无需审批/ }))
  assert.ok(String(view.find(fullConsent)?.props.description).includes('切换项目、结束会话或断开后失效'))
  assert.ok(view.find({ text: s.workspace!.path }))
  await view.toggle(fullConsent)
  assert.equal(view.find(fullStart)?.disabled, false)
  s.chat = { ...s.chat, path: s.workspace!.path, status: 'busy', fullAccess: true }
  await view.press(fullStart)
  assert.deepEqual(actions, [
    {
      type: 'startChat',
      workspaceId: 'w1',
      workspacePath: s.workspace!.path,
      model: '',
      fullAccess: true,
      host: '个人中心'
    }
  ])
  assert.ok(view.find({ text: '完全访问已开启' }))
  assert.ok(!view.find({ text: '结束会话' }))
  s.chat.status = 'ready'
  await view.press({ text: '停止本轮' })
  assert.deepEqual(actions[1], { type: 'cancel' })
  assert.ok(view.find({ text: '完全访问已开启' }))
  await view.select({ label: '使用方式' }, 'host')
  s.chat = initialState().chat
  await view.press({ text: '撤销完全访问' })
  assert.deepEqual(actions[2], { type: 'stopChat' })
  assert.ok(!view.find({ text: '完全访问已开启' }))
  await view.select({ label: '使用方式' }, 'work')
  assert.equal(view.valueOf(permissions), 'review')
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  await clean(view)
})

test('授权范围变化、连接断开和切回逐次审批后都不沿用完全访问许可', async () => {
  const s = online()
  const { view, actions, post } = await render(s)
  await view.press(sidebar)
  const allow = async () => {
    assert.equal(view.valueOf(permissions), 'review')
    assert.equal(view.find({ text: '新建会话' })?.disabled, true)
    await view.select(permissions, 'full')
    assert.equal(view.find(fullStart)?.disabled, true)
    await view.toggle(fullConsent)
    assert.equal(view.find(fullStart)?.disabled, false)
  }
  await allow()
  s.workspace!.path = 'D:\\next'
  await post()
  await allow()
  s.client.host = '另一台中心'
  await post()
  await allow()
  s.client.status = 'offline'
  await post()
  s.client.status = 'online'
  await post()
  await allow()
  await view.select(permissions, 'review')
  await allow()
  s.error = '项目已切换，请重新授权。'
  await view.press(fullStart)
  assert.equal(view.valueOf(permissions), 'review')
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  assert.equal(actions.length, 1)
  await clean(view)
})

test('重新打开面板时沿用实际会话状态，完全访问启动中也可撤销', async () => {
  const s = online()
  s.chat = { ...s.chat, path: s.workspace!.path, status: 'starting', fullAccess: true }
  const { view, actions } = await render(s)
  assert.equal(view.find({ label: '发送消息' })?.disabled, true)
  assert.ok(view.find({ text: '完全访问已开启' }))
  s.chat = initialState().chat
  await view.press({ text: '撤销完全访问' })
  assert.deepEqual(actions, [{ type: 'stopChat' }])
  assert.equal(view.valueOf(permissions), 'review')
  await clean(view)
})

test('消息请求尚未返回时可立即撤销，迟到的消息状态不能恢复完全访问', async () => {
  const s = online()
  s.chat = { ...s.chat, path: s.workspace!.path, status: 'ready', fullAccess: true }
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
        if (action.type === 'send') {
          sent()
          await hold
          return { ...s, rev: 1 }
        }
        return { ...s, rev: 2, chat: initialState().chat }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.type({ label: '发送消息' }, '运行测试')
  const sending = view.press({ text: '发送' })
  await started
  let revocation
  try {
    assert.equal(view.find({ text: '撤销完全访问' })?.disabled, false)
    revocation = view.press({ text: '撤销完全访问' })
    await Promise.resolve()
    assert.deepEqual(actions[1], { type: 'stopChat' })
  } finally {
    release()
    await Promise.all([sending, revocation])
  }
  assert.equal(view.valueOf(permissions), 'review')
  assert.ok(!view.find({ text: '完全访问已开启' }))
  await clean(view)
})

test('流式回复、命令单次审批和旧状态丢弃', async () => {
  const s = online()
  s.chat.status = 'ready'
  s.chat.path = s.workspace!.path
  const { view, actions, post } = await render(s)
  await view.type({ label: '发送消息' }, ' 查看文件 ', { submit: true })
  assert.deepEqual(actions[0], { type: 'send', text: '查看文件' })
  assert.equal(view.valueOf({ label: '发送消息' }), '')
  s.chat.status = 'busy'
  s.chat.messages = [
    { role: 'user', text: '查看文件' },
    { role: 'assistant', text: '正在读取' },
    { role: 'tool', text: 'Get-Content' }
  ]
  s.chat.approval = { id: 'req1', command: 'Get-Content demo.txt', cwd: s.chat.path, reason: '只读' }
  await post()
  await view.post('bridge.changed', online())
  assert.ok(JSON.stringify(view.tree()).includes('Get-Content demo.txt'))
  assert.ok(JSON.stringify(view.tree()).includes('正在读取'))
  const workspace = s.workspace
  s.workspace = null
  await post()
  assert.equal(view.find({ text: '仅允许这一次' })?.disabled, true)
  s.workspace = workspace
  await post()
  await view.press({ text: '仅允许这一次' })
  assert.deepEqual(actions[1], { type: 'approve', id: 'req1', accept: true })
  s.chat.approval = { id: 'req2', command: 'echo \u202eread', cwd: s.chat.path, reason: '' }
  await post()
  assert.equal(view.find({ text: '仅允许这一次' })?.disabled, true)
  await view.press({ text: '拒绝' })
  assert.deepEqual(actions[2], { type: 'approve', id: 'req2', accept: false })
  s.chat.approval = null
  s.chat.status = 'ready'
  s.chat.messages.push({ role: 'assistant', text: '看完了。'.repeat(5000) })
  await post()
  assert.equal(view.find({ text: '发送' })?.disabled, true)
  await view.press({ text: '上一页' })
  assert.ok(view.find({ text: '下一页' }))
  await view.type({ label: '发送消息' }, '请继续')
  await view.press({ text: '发送' })
  assert.deepEqual(actions[3], { type: 'send', text: '请继续' })
  await clean(view)
})

test('离线重连、空工作区、切换后暂停发消息', async () => {
  const s = online()
  s.client.status = 'offline'
  const { view, actions, post } = await render(s)
  s.workspace = null
  s.client.status = 'online'
  await view.press({ text: '重新连接' })
  assert.deepEqual(actions, [{ type: 'reconnect' }])
  assert.ok(view.find({ label: '还没有可用的本机工作区' }))
  s.chat.path = 'D:\\another'
  s.chat.status = 'ready'
  await post()
  assert.equal(view.find({ label: '发送消息' })?.disabled, true)
  await view.press({ text: '结束会话' })
  await view.press({ text: '确认结束会话' })
  assert.deepEqual(actions[1], { type: 'stopChat' })
  await clean(view)
})

test('发送失败时保留草稿，允许清除提示', async () => {
  const s = online()
  s.chat.status = 'ready'
  s.chat.path = s.workspace!.path
  const { view, actions } = await render(s)
  s.error = '连接已断开'
  await view.type({ label: '发送消息' }, '保留草稿', { submit: true })
  assert.equal(view.valueOf({ label: '发送消息' }), '保留草稿')
  assert.ok(view.find({ text: '连接已断开' }))
  s.error = ''
  await view.press({ text: '关闭提示' })
  assert.deepEqual(actions[1], { type: 'clearError' })
  assert.ok(!view.find({ text: '连接已断开' }))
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
  const s = online()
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

test('输入上限内的长消息发送完整', async () => {
  const s = online()
  s.chat.status = 'busy'
  s.chat.path = s.workspace!.path
  const { view, actions, post } = await render(s)
  const text = '甲'.repeat(11999) + '尾'
  await view.type({ label: '发送消息' }, text)
  s.chat.messages = [{ role: 'assistant', text: '长对话'.repeat(2666) }]
  s.chat.approval = {
    kind: 'edit',
    id: 'edit2',
    command: '字'.repeat(6500),
    cwd: s.chat.path,
    reason: '审阅修改'
  }
  await post()
  assert.equal(view.valueOf({ label: '发送消息' })?.toString().length, 12000)
  assert.equal(view.find({ text: '发送' })?.disabled, true)
  s.chat.approval = null
  s.chat.status = 'ready'
  await post()
  await view.press({ text: '发送' })
  const sent = actions[0]
  assert.ok(sent.type === 'send')
  assert.equal(sent.text.length, 12000)
  assert.ok(sent.text.endsWith('尾'))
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
  assert.ok(!view.find(sidebar))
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

test('工作机侧栏从中心选择获准模型，切换智能体不会继续使用先前的模型', async () => {
  const s = online()
  s.client.agents = ['cursor', 'pi']
  const { view, actions, post } = await render(s)
  await view.press(sidebar)
  await view.press({ text: '从中心选择模型' })
  assert.deepEqual(actions[0], { type: 'workModels', agent: 'cursor' })
  s.client.catalog = { agent: 'cursor', models: ['demo/one', 'demo/two'] }
  await post()
  await view.select({ label: '获准模型' }, 'demo/two')
  assert.equal(view.valueOf({ label: '获准模型' }), 'demo/two')
  await view.select({ label: '智能体' }, 'pi')
  assert.ok(!JSON.stringify(view.tree()).includes('demo/two'))
  assert.ok(!view.find({ label: '获准模型' }))
  await clean(view)
})

test('工作机等待授权时不推测服务，撤回后不显示上一次的目录', async () => {
  const s = prepared()
  delete s.client.agents
  s.client.catalog = { agent: 'codex', models: ['private-example'] }
  const { view, post, actions } = await render(s)
  assert.ok(!view.find({ label: '智能体' }))
  assert.ok(!view.find(arm))
  assert.ok(!view.find(sidebar))
  assert.ok(!JSON.stringify(view.tree()).includes('private-example'))
  s.client.agents = ['pi']
  await post()
  assert.ok(!view.find({ label: '获准模型' }))
  await view.press(sidebar)
  assert.deepEqual(view.find({ label: '智能体' })?.props.options, [{ value: 'pi', label: 'Pi' }])
  s.client.catalog = { agent: 'pi', models: ['work/model'] }
  await post()
  await view.select({ label: '获准模型' }, 'work/model')
  await view.toggle(reviewConsent)
  assert.equal(view.find({ text: '新建会话' })?.disabled, false)
  s.client.agents = []
  delete s.client.catalog
  await post()
  assert.ok(!view.find({ label: '智能体' }))
  assert.ok(!JSON.stringify(view.tree()).includes('work/model'))
  s.client.agents = ['pi']
  s.client.catalog = { agent: 'pi', models: ['work/model'] }
  await post()
  assert.equal(view.valueOf({ label: '获准模型' }), 'bridge-default')
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  assert.deepEqual(actions, [])
  await clean(view)
})

test('仅授权 Antigravity 时隐藏侧栏，使用专属配置并仅授权 Antigravity', async () => {
  const s = online()
  s.client.agents = ['antigravity']
  s.native.command = command
  const { view, actions, post } = await render(s)
  assert.ok(!view.find({ label: '智能体' }))
  assert.ok(!view.find(sidebar))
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

test('工作机可从大型授权目录中选择最后一项，模型被移除后重新确认', async () => {
  const s = online()
  s.client.agents = ['cursor']
  const models = Array.from({ length: 252 }, (_, i) => 'family/item-' + i)
  s.client.catalog = { agent: 'cursor', models }
  const { view, post } = await render(s)
  await view.press(sidebar)
  await view.select({ label: '获准模型' }, 'family/item-251')
  await view.toggle(reviewConsent)
  assert.equal(view.find({ text: '新建会话' })?.disabled, false)
  s.client.catalog = { agent: 'cursor', models: ['family/item-4'] }
  await post()
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  assert.ok(!JSON.stringify(view.tree()).includes('family/item-251'))
  assert.equal(view.valueOf({ label: '获准模型' }), 'bridge-default')
  await clean(view)
})
