import { assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { initialState, type State, type Action } from './protocol'
import * as panel from './panel'

function sample() {
  const s = initialState()
  s.name = '家里的电脑'
  s.version = '0.177.4'
  s.workspace = { id: 'w1', name: '项目一', path: 'D:\\demo' }
  s.host.addresses = ['127.0.0.1', '192.168.10.2']
  return s
}

function online() {
  const s = sample()
  s.client = { status: 'online', code: '', host: '个人中心', saved: true }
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
  s.client.saved = true
  await post()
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
  s.host.devices = [{ id: 'd1', name: '公司电脑', online: true }]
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
  const ok = { label: '允许此会话使用上方目录' }
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  await view.toggle(ok)
  s.workspace = { id: 'w2', name: '新目录', path: 'D:\\next' }
  await post()
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  await view.toggle(ok)
  await view.type({ label: '模型（可选）' }, '无效名称')
  assert.equal(view.find({ text: '新建会话' })?.disabled, true)
  await view.type({ label: '模型（可选）' }, ' test-model ', { replace: true })
  await view.press({ text: '新建会话' })
  assert.deepEqual(actions, [
    { type: 'startChat', workspaceId: 'w2', workspacePath: s.workspace.path, model: 'test-model' }
  ])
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
