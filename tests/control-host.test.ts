import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CommandError, type Context } from '../src/control/common.ts'
import { createDispatch } from '../src/control/dispatch.ts'
import { HOST_HELP, hostCommand } from '../src/control/host.ts'
import {
  initialState,
  type Action,
  type Device,
  type State,
  type UsageSummary
} from '../src/protocol.ts'

const idA = 'a'.repeat(64)
const idB = 'b'.repeat(64)
const pendingId = 'c'.repeat(64)
const relay1 = 'relay-' + '1'.repeat(64)
const relay2 = 'relay-' + '2'.repeat(64)
const groupA = '2a2a2a2a-1111-4a2a-8a2a-2a2a2a2a2a2a'
const groupB = '2b2b2b2b-2222-4b2b-8b2b-2b2b2b2b2b2b'
let createdGroups = 0
function mockGroupId() {
  createdGroups += 1
  const hex = createdGroups.toString(16).padStart(12, '0')
  return 'd' + hex.slice(0, 7) + '-0000-4000-8000-' + hex
}

function totals(turns: number): UsageSummary {
  return {
    turns,
    tokens: turns * 1000,
    reported: turns,
    input: 0,
    uncached: 0,
    cached: 0,
    output: 0,
    priced: 0,
    nanoUsd: 0,
    blocked: 0,
    models: []
  }
}

function deviceUsage(daily: number) {
  return {
    limit: { weight: 2 as const, daily, paused: false },
    status: '',
    today: totals(1),
    yesterday: totals(0),
    week: totals(2),
    seven: totals(3),
    month: totals(4)
  }
}

function baseState(): State {
  const state = initialState()
  state.name = '测试中心'
  state.host.addresses = ['127.0.0.1', '192.168.1.10']
  state.host.interfaces = [
    { name: '以太网', address: '192.168.1.10' },
    { name: '回环', address: '127.0.0.1' }
  ]
  state.host.listening = ['192.168.1.10']
  state.host.address = '192.168.1.10'
  state.host.port = 47681
  state.host.running = true
  state.host.devices = [
    {
      id: idA,
      name: '公司机',
      alias: '工作机一',
      online: true,
      access: { pi: '*' },
      canRelay: true,
      relays: [relay1],
      update: {
        managed: true,
        version: '0.17.0',
        target: '0.17.1',
        phase: 'available',
        percent: 0,
        canUpdate: true
      },
      usage: deviceUsage(80)
    },
    { id: idB, name: '家用机', online: false, access: {} }
  ]
  state.host.pending = [{ id: pendingId, name: '新工作机', code: '123456' }]
  state.host.groups = [
    { id: groupA, name: '重活组', access: { pi: '*' }, relays: [relay1] },
    { id: groupB, name: '轻活组', access: {} }
  ]
  state.host.usage = {
    settings: { mode: 'smart', reserve: 20, weekend: 25, auto: true, hourly: 60, steps: 13 },
    groups: []
  }
  state.host.relayModels = [
    { id: relay1, name: '中转一' },
    { id: relay2, name: '中转二' }
  ]
  state.cli = { items: [], message: '', checking: false }
  return state
}

function applyAction(base: State, action: Action): State {
  const state = structuredClone(base)
  const host = state.host
  switch (action.type) {
    case 'startHost':
      state.name = action.name
      host.running = true
      host.address = action.address
      host.listening =
        action.address === 'all'
          ? [
              ...new Set([
                ...(host.addresses ?? []),
                ...(host.interfaces ?? []).map((row) => row.address)
              ])
            ]
          : [action.address]
      host.port = action.port
      host.autoStart = action.autoStart
      break
    case 'listenHost':
      host.address = action.address
      host.listening =
        action.address === 'all'
          ? [
              ...new Set([
                ...(host.addresses ?? []),
                ...(host.interfaces ?? []).map((row) => row.address)
              ])
            ]
          : [action.address]
      break
    case 'stopHost':
      host.running = false
      host.autoStart = false
      break
    case 'invite':
      host.invitation = 'DB1.test-invitation'
      host.expires = 1234567890
      break
    case 'decide': {
      const index = host.pending.findIndex((row) => row.id === action.id)
      const pending = index >= 0 ? host.pending.splice(index, 1)[0] : undefined
      if (pending && action.accept) {
        const device: Device = { id: pending.id, name: pending.name, online: true, access: {} }
        if (action.groupId) {
          device.groupId = action.groupId
          const group = host.groups.find((row) => row.id === action.groupId)
          if (group) {
            device.access = { ...group.access }
            if (group.relays) device.relays = [...group.relays]
          }
        }
        host.devices.push(device)
      }
      break
    }
    case 'createGroup': {
      const group = { id: mockGroupId(), name: action.name, access: {} }
      host.groups.push(group)
      if (action.deviceId) {
        const device = host.devices.find((row) => row.id === action.deviceId)
        if (device) device.groupId = group.id
      }
      break
    }
    case 'renameGroup': {
      const group = host.groups.find((row) => row.id === action.id)
      if (group) group.name = action.name
      break
    }
    case 'deleteGroup':
      host.groups = host.groups.filter((row) => row.id !== action.id)
      for (const device of host.devices) if (device.groupId === action.id) delete device.groupId
      break
    case 'setDeviceGroup': {
      const device = host.devices.find((row) => row.id === action.id)
      if (device) {
        if (action.groupId) device.groupId = action.groupId
        else delete device.groupId
      }
      break
    }
    case 'setGroupAccess': {
      const group = host.groups.find((row) => row.id === action.id)
      if (group) {
        if (action.models === '*' || action.models.length) group.access[action.agent] = action.models
        else delete group.access[action.agent]
        for (const device of host.devices)
          if (device.groupId === group.id) {
            if (action.models === '*' || action.models.length)
              device.access[action.agent] = action.models
            else delete device.access[action.agent]
          }
      }
      break
    }
    case 'setGroupRelays': {
      const group = host.groups.find((row) => row.id === action.id)
      if (group) {
        if (action.models.length) group.relays = [...action.models]
        else delete group.relays
        for (const device of host.devices)
          if (device.groupId === group.id) {
            if (action.models.length) device.relays = [...action.models]
            else delete device.relays
          }
      }
      break
    }
    case 'renameDevice': {
      const device = host.devices.find((row) => row.id === action.id)
      if (device) {
        if (action.alias) device.alias = action.alias
        else delete device.alias
      }
      break
    }
    case 'revoke':
      host.devices = host.devices.filter((device) => device.id !== action.id)
      break
    case 'setAccess': {
      const device = host.devices.find((row) => row.id === action.id)
      if (device) {
        if (action.models === '*' || action.models.length) device.access[action.agent] = action.models
        else delete device.access[action.agent]
      }
      break
    }
    case 'setRelay': {
      const device = host.devices.find((row) => row.id === action.id)
      if (device) {
        if (action.enabled) device.canRelay = true
        else delete device.canRelay
      }
      break
    }
    case 'setRelays': {
      const device = host.devices.find((row) => row.id === action.id)
      if (device) {
        if (action.models.length) device.relays = [...action.models]
        else delete device.relays
      }
      break
    }
    case 'setAutoUpdate':
      host.autoUpdate = action.enabled
      break
    case 'setUpdateSource': {
      const device = host.devices.find((row) => row.id === action.id)
      if (device) {
        if (action.source === 'original') device.updateSource = 'original'
        else delete device.updateSource
      }
      break
    }
    case 'updateDevice': {
      const device = host.devices.find((row) => row.id === action.id)
      if (device?.update) device.update = { ...device.update, phase: 'requesting' }
      break
    }
    case 'setUsage':
      host.usage.settings = { ...action.settings }
      break
    case 'setDeviceLimit': {
      const device = host.devices.find((row) => row.id === action.id)
      if (device?.usage) device.usage.limit = { ...action.limit }
      break
    }
    case 'hostModels':
      host.catalog = {
        agent: action.agent,
        models: [{ model: 'model/a', displayName: 'Model A' }]
      }
      break
  }
  return state
}

type Handler = (state: State, action: Action) => State | void | Promise<State | void>

function makeContext(state: State, handler?: Handler) {
  const actions: Action[] = []
  const ctx: Context = {
    state,
    async act(action) {
      actions.push(action)
      const custom = await handler?.(state, action)
      return custom || applyAction(state, action)
    }
  }
  return { ctx, actions }
}

async function call(state: State, args: string[], handler?: Handler) {
  const { ctx, actions } = makeContext(state, handler)
  const result = await hostCommand(ctx, args)
  return { result, actions, ctx }
}

async function rejects(state: State, args: string[], pattern?: RegExp, handler?: Handler) {
  const { ctx, actions } = makeContext(state, handler)
  await assert.rejects(
    () => hostCommand(ctx, args),
    (error) => {
      assert.ok(error instanceof CommandError, String(error))
      if (pattern) assert.match(error.message, pattern)
      return true
    }
  )
  return actions
}

function serializable(value: unknown) {
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
}

test('中心帮助与未知命令不泄露输入', async () => {
  const state = baseState()
  assert.equal((await call(state, [])).result, HOST_HELP)
  assert.equal((await call(state, ['help'])).result, HOST_HELP)
  assert.match(HOST_HELP, /host start <IP\|all>/)
  assert.match(HOST_HELP, /host listen <IP\|all>/)
  assert.match(HOST_HELP, /host invite \[<已监听的IP>\]/)
  const commandLines = HOST_HELP.split('\n').filter((line) => line.startsWith('  '))
  assert.ok(commandLines.length > 10)
  assert.ok(commandLines.every((line) => line.startsWith('  host ')))
  const approveLine = commandLines.find((line) => line.startsWith('  host approve '))
  assert.equal(
    approveLine,
    '  host approve <设备编号> [组编号]  从标准输入读取工作机六位核对码，一致后批准配对，可同时加入指定分组'
  )
  assert.match(HOST_HELP, /host groups  查看设备分组/)
  assert.match(HOST_HELP, /host update <设备编号>  请求工作机空闲时更新/)
  assert.match(HOST_HELP, /host update-source <设备编号> center\|original  指定该设备的更新包来源/)
  assert.match(HOST_HELP, /host group-create <名称> \[设备编号\]/)
  assert.match(HOST_HELP, /host group-delete <组编号> confirm/)
  assert.match(HOST_HELP, /host group-set <设备编号> <组编号\|none>/)
  assert.match(HOST_HELP, /设备和分组编号可使用完整编号或至少 12 位的唯一前缀/)
  assert.ok(!HOST_HELP.includes('<六位码>'))
  assert.ok(!HOST_HELP.includes('<六位核对码>'))
  const secret = 'DB1.secret-invitation'
  const { ctx } = makeContext(state)
  await assert.rejects(
    () => hostCommand(ctx, [secret]),
    (error) => error instanceof CommandError && !error.message.includes(secret)
  )
  await rejects(state, ['help', 'extra'], /不接受额外参数/)
})

test('host start 默认自动启动并校验地址、端口与名称', async () => {
  const state = baseState()
  state.host.running = false
  const plain = await call(state, ['start', '127.0.0.1'])
  assert.deepEqual(plain.actions, [
    { type: 'startHost', address: '127.0.0.1', port: 47681, name: '测试中心', autoStart: true }
  ])
  assert.deepEqual(plain.result, {
    running: true,
    address: '127.0.0.1',
    port: 47681,
    name: '测试中心',
    autoStart: true
  })
  serializable(plain.result)
  const custom = await call(state, ['start', '192.168.1.10', '5000', '机房', 'auto=off'])
  assert.deepEqual(custom.actions, [
    { type: 'startHost', address: '192.168.1.10', port: 5000, name: '机房', autoStart: false }
  ])
  assert.equal((custom.result as { autoStart: boolean }).autoStart, false)
  await rejects(state, ['start', '8.8.8.8'], /私网地址/)
  await rejects(state, ['start'], /监听地址/)
  await rejects(state, ['start', '127.0.0.1', '80'], /端口/)
  await rejects(state, ['start', '127.0.0.1', 'abc'], /端口/)
  await rejects(state, ['start', '127.0.0.1', '5000', '名称', 'extra'], /参数过多/)
  await rejects(state, ['start', '127.0.0.1', 'auto=maybe'], /on 或 off/)
  const duplicateAuto = await rejects(state, ['start', '127.0.0.1', 'auto=on', 'auto=off'], /重复/)
  assert.equal(duplicateAuto.length, 0)
  await rejects(state, ['start', 'auto=on', '127.0.0.1', 'auto=on'], /重复/)
  await rejects(state, ['start', '127.0.0.1', 'auto=off', 'auto=on'], /重复/)
  await rejects(state, ['start', '0.0.0.0'], /私网地址/)
  const all = await call(state, ['start', 'all'])
  assert.deepEqual(all.actions, [
    { type: 'startHost', address: 'all', port: 47681, name: '测试中心', autoStart: true }
  ])
  await rejects(state, ['start', '127.0.0.1', '--bad'], /不接受该选项/)
  await rejects(state, ['start', '127.0.0.1', '5000', 'a'.repeat(41)], /1 到 40/)
  const running = baseState()
  await rejects(running, ['start', '127.0.0.1'], /已启动/)
  const noAddress = baseState()
  noAddress.host.running = false
  noAddress.host.addresses = []
  noAddress.host.interfaces = []
  await rejects(noAddress, ['start', '127.0.0.1'], /私网地址/)
})

test('host listen 与 all 按网卡地址运行时切换监听', async () => {
  const legacy = baseState()
  legacy.host.running = false
  legacy.host.addresses = []
  legacy.host.interfaces = [
    { name: '以太网', address: '192.168.1.10' },
    { name: '回环', address: '127.0.0.1' }
  ]
  const picked = await call(legacy, ['start', '192.168.1.10'])
  assert.deepEqual(picked.actions, [
    { type: 'startHost', address: '192.168.1.10', port: 47681, name: '测试中心', autoStart: true }
  ])
  const allStart = await call(legacy, ['start', 'all'])
  assert.equal(allStart.actions[0].type, 'startHost')
  await rejects(legacy, ['start', '10.0.0.1'], /私网地址/)

  const state = baseState()
  const one = await call(state, ['listen', '127.0.0.1'])
  assert.deepEqual(one.actions, [{ type: 'listenHost', address: '127.0.0.1' }])
  assert.deepEqual(one.result, { running: true, address: '127.0.0.1', listening: ['127.0.0.1'] })
  serializable(one.result)
  const all = await call(state, ['listen', 'all'])
  assert.deepEqual(all.actions, [{ type: 'listenHost', address: 'all' }])
  assert.deepEqual(all.result, {
    running: true,
    address: 'all',
    listening: ['127.0.0.1', '192.168.1.10']
  })
  await rejects(state, ['listen', '0.0.0.0'], /私网地址/)
  await rejects(state, ['listen', '8.8.8.8'], /私网地址/)
  await rejects(state, ['listen'], /监听地址/)
  await rejects(state, ['listen', '127.0.0.1', 'extra'], /监听地址/)
  const stopped = baseState()
  stopped.host.running = false
  await rejects(stopped, ['listen', '127.0.0.1'], /先启动中心/)
  const empty = baseState()
  empty.host.addresses = []
  empty.host.interfaces = []
  await rejects(empty, ['listen', 'all'], /私网地址/)
})

test('status 返回网卡列表和实际监听地址', async () => {
  const state = baseState()
  const dispatch = createDispatch({
    controller: { snapshot: () => state },
    projects: async () => [],
    selectProject: () => {}
  } as never)
  const result = (await dispatch({ args: ['status'] } as never)) as {
    host: { interfaces: { name: string; address: string }[]; listening: string[] }
  }
  assert.deepEqual(result.host.interfaces, [
    { name: '以太网', address: '192.168.1.10' },
    { name: '回环', address: '127.0.0.1' }
  ])
  assert.deepEqual(result.host.listening, ['192.168.1.10'])
})

test('host stop、invite、pending 与 auto-update', async () => {
  const state = baseState()
  const stopped = await call(state, ['stop'])
  assert.deepEqual(stopped.actions, [{ type: 'stopHost' }])
  assert.deepEqual(stopped.result, { running: false, autoStart: false })
  await rejects(state, ['stop', 'extra'], /不接受额外参数/)
  const invited = await call(state, ['invite'])
  assert.deepEqual(invited.actions, [{ type: 'invite' }])
  assert.deepEqual(invited.result, { invitation: 'DB1.test-invitation', expires: 1234567890 })
  const chosen = await call(state, ['invite', '192.168.1.10'])
  assert.deepEqual(chosen.actions, [{ type: 'invite', address: '192.168.1.10' }])
  assert.deepEqual(chosen.result, { invitation: 'DB1.test-invitation', expires: 1234567890 })
  await rejects(state, ['invite', '127.0.0.1'], /实际监听/)
  await rejects(state, ['invite', '0.0.0.0'], /实际监听/)
  const stoppedHost = baseState()
  stoppedHost.host.running = false
  await rejects(stoppedHost, ['invite'], /先启动中心/)
  await rejects(stoppedHost, ['invite', '192.168.1.10'], /先启动中心/)
  await rejects(state, ['invite', '192.168.1.10', 'extra'], /仅接受|参数/)
  const pending = await call(state, ['pending'])
  assert.deepEqual(pending.result, {
    pending: [{ id: pendingId, name: '新工作机', code: '123456' }]
  })
  await rejects(state, ['pending', 'extra'], /不接受额外参数/)
  const auto = await call(state, ['auto-update', 'off'])
  assert.deepEqual(auto.actions, [{ type: 'setAutoUpdate', enabled: false }])
  assert.deepEqual(auto.result, { autoUpdate: false })
  const autoOn = await call(state, ['auto-update', 'on'])
  assert.deepEqual(autoOn.result, { autoUpdate: true })
  await rejects(state, ['auto-update', 'yes'], /on 或 off/)
  await rejects(state, ['auto-update'], /on 或 off/)
  await rejects(state, ['auto-update', 'on', 'extra'], /on 或 off/)
})

test('host approve 与 deny 校验核对码、唯一前缀与重复前缀', async () => {
  const state = baseState()
  const wrong = await rejects(state, ['approve', pendingId.slice(0, 12), '654321'], /不匹配/)
  assert.equal(wrong.length, 0)
  await rejects(state, ['approve', pendingId.slice(0, 11), '123456'], /12 位/)
  await rejects(state, ['approve', pendingId.slice(0, 12), '12345'], /六位/)
  await rejects(state, ['approve', pendingId.slice(0, 12), '123456', 'extra'], /六位/)
  await rejects(state, ['approve', 'd'.repeat(12), '123456'], /未找到/)
  const approved = await call(state, ['approve', pendingId.slice(0, 12), '123456'])
  assert.deepEqual(approved.actions, [{ type: 'decide', id: pendingId, accept: true, code: '123456' }])
  assert.deepEqual(approved.result, {
    id: pendingId,
    name: '新工作机',
    status: 'approved',
    access: {}
  })
  serializable(approved.result)
  assert.ok(!JSON.stringify(approved.result).includes('123456'))
  const denied = await call(state, ['deny', pendingId.slice(0, 12)])
  assert.deepEqual(denied.actions, [{ type: 'decide', id: pendingId, accept: false }])
  assert.deepEqual(denied.result, { id: pendingId, name: '新工作机', status: 'denied' })
  await rejects(state, ['deny', pendingId.slice(0, 11)], /12 位/)
  await rejects(state, ['deny', pendingId, 'extra'], /一个设备编号/)
  await rejects(state, ['deny', 'd'.repeat(12)], /未找到/)
  const ambiguous = baseState()
  ambiguous.host.pending.push({
    id: 'c'.repeat(12) + 'd'.repeat(52),
    name: '另一台',
    code: '111111'
  })
  await rejects(ambiguous, ['approve', 'c'.repeat(12), '123456'], /不唯一/)
  const exact = await call(ambiguous, ['approve', pendingId, '123456'])
  assert.deepEqual(exact.actions, [{ type: 'decide', id: pendingId, accept: true, code: '123456' }])
})

test('host devices 只返回安全摘要，alias 设置或清除备注，revoke 撤销设备', async () => {
  const state = baseState()
  const listed = await call(state, ['devices'])
  const devices = (listed.result as { devices: Record<string, unknown>[] }).devices
  assert.equal(devices.length, 2)
  assert.equal(devices[0].id, idA)
  assert.equal(devices[0].alias, '工作机一')
  assert.deepEqual(devices[0].access, { pi: '*' })
  assert.equal(devices[0].canRelay, true)
  assert.deepEqual(devices[0].relays, [relay1])
  assert.deepEqual(devices[0].usage, {
    limit: { weight: 2, daily: 80, paused: false },
    status: '',
    today: totals(1)
  })
  assert.equal(devices[1].usage, undefined)
  assert.equal('groupId' in devices[0], false)
  assert.equal('groupId' in devices[1], false)
  serializable(listed.result)
  const text = JSON.stringify(listed.result)
  assert.ok(!text.includes('123456'))
  assert.ok(!text.includes('DB1.test-invitation'))
  assert.ok(!text.includes(pendingId))
  await rejects(state, ['devices', 'extra'], /不接受额外参数/)

  const alias = await call(state, ['alias', idA.slice(0, 12), '新备注'])
  assert.deepEqual(alias.actions, [{ type: 'renameDevice', id: idA, alias: '新备注' }])
  assert.deepEqual(alias.result, { id: idA, name: '公司机', alias: '新备注' })
  const cleared = await call(state, ['alias', idA, ''])
  assert.deepEqual(cleared.actions, [{ type: 'renameDevice', id: idA, alias: '' }])
  assert.equal((cleared.result as { alias: string }).alias, '')
  await rejects(state, ['alias', idA, 'x'.repeat(41)], /40/)
  await rejects(state, ['alias', idA, 'bad\u0000name'], /40/)
  await rejects(state, ['alias', idA, 'a', 'b'], /可选备注/)
  await rejects(state, ['alias', 'a'.repeat(11), 'x'], /12 位/)
  await rejects(state, ['alias', 'd'.repeat(12), 'x'], /未找到/)

  const revoked = await call(state, ['revoke', idB.slice(0, 12)])
  assert.deepEqual(revoked.actions, [{ type: 'revoke', id: idB }])
  assert.deepEqual(revoked.result, { id: idB, name: '家用机', status: 'revoked' })
  await rejects(state, ['revoke', 'd'.repeat(12)], /未找到/)
  await rejects(state, ['revoke', idA, 'extra'], /一个设备编号/)
})

test('host models 返回模型、准备中返回 preparing 并校验智能体与启动状态', async () => {
  const state = baseState()
  const ready = await call(state, ['models', 'pi'])
  assert.deepEqual(ready.actions, [{ type: 'hostModels', agent: 'pi' }])
  assert.deepEqual(ready.result, {
    agent: 'pi',
    status: 'ready',
    models: [{ model: 'model/a', displayName: 'Model A' }]
  })
  serializable(ready.result)
  await rejects(state, ['models', 'unknown'], /未知智能体/)
  await rejects(state, ['models', 'pi', 'extra'], /一个智能体/)
  const stopped = baseState()
  stopped.host.running = false
  await rejects(stopped, ['models', 'pi'], /先启动中心/)

  const prepState = baseState()
  const preparing = await call(prepState, ['models', 'pi'], (base, action) => {
    if (action.type !== 'hostModels') return
    const next = structuredClone(base)
    delete next.host.catalog
    next.cli = {
      items: [
        {
          id: 'pi',
          status: 'downloading',
          version: '1.0.0',
          policy: 'stable',
          message: '',
          received: 25,
          total: 100
        }
      ],
      message: '',
      checking: false
    }
    return next
  })
  assert.equal(preparing.actions.length, 1)
  assert.deepEqual(preparing.result, {
    agent: 'pi',
    status: 'preparing',
    progress: { phase: 'downloading', received: 25, total: 100 }
  })
  serializable(preparing.result)

  const login = await call(prepState, ['models', 'pi'], (base, action) => {
    if (action.type !== 'hostModels') return
    const next = structuredClone(base)
    delete next.host.catalog
    next.cli = {
      items: [{ id: 'pi', status: 'login', version: '1.0.0', policy: 'stable', message: '' }],
      message: '',
      checking: false
    }
    return next
  })
  assert.equal((login.result as { status: string }).status, 'login')
  for (const [message, expected] of [
    [
      'Codex CLI 读取版本失败。进程退出码 0xC0000135。Windows 缺少 DLL（STATUS_DLL_NOT_FOUND）。',
      /0xC0000135.*STATUS_DLL_NOT_FOUND/
    ],
    ['系统错误 /private/hidden', /^运行环境准备失败，请用 runtime show 查看详情。$/]
  ] as const) {
    await rejects(prepState, ['models', 'codex'], expected, (base, action) => {
      if (action.type !== 'hostModels') return
      const next = structuredClone(base)
      delete next.host.catalog
      next.cli = {
        items: [{ id: 'codex', status: 'error', version: '0.177.4', policy: 'stable', message }],
        message: '',
        checking: false
      }
      return next
    })
  }
  await rejects(prepState, ['models', 'pi'], /准备失败/, (base, action) => {
    if (action.type !== 'hostModels') return
    const next = structuredClone(base)
    delete next.host.catalog
    next.cli = {
      items: [{ id: 'pi', status: 'error', version: '1.0.0', policy: 'stable', message: '' }],
      message: '',
      checking: false
    }
    return next
  })
  await rejects(prepState, ['models', 'pi'], /未读取到模型列表/, (base, action) => {
    if (action.type !== 'hostModels') return
    const next = structuredClone(base)
    delete next.host.catalog
    return next
  })
})

test('host access 设置授权，relay 与 relays 管理二次分享和下游模型', async () => {
  const state = baseState()
  const off = await call(state, ['access', idA.slice(0, 12), 'pi', 'off'])
  assert.deepEqual(off.actions, [{ type: 'setAccess', id: idA, agent: 'pi', models: [] }])
  assert.deepEqual(off.result, { id: idA, agent: 'pi', access: [] })
  const all = await call(state, ['access', idA, 'codex', 'all'])
  assert.deepEqual(all.actions, [{ type: 'setAccess', id: idA, agent: 'codex', models: '*' }])
  assert.deepEqual(all.result, { id: idA, agent: 'codex', access: '*' })
  const list = await call(state, ['access', idA, 'pi', 'model/a, model/b'])
  assert.deepEqual(list.actions, [
    { type: 'setAccess', id: idA, agent: 'pi', models: ['model/a', 'model/b'] }
  ])
  assert.deepEqual(list.result, { id: idA, agent: 'pi', access: ['model/a', 'model/b'] })
  const duplicate = await call(state, ['access', idA, 'pi', 'model/a,model/a'])
  assert.deepEqual(duplicate.actions[0], {
    type: 'setAccess',
    id: idA,
    agent: 'pi',
    models: ['model/a']
  })
  await rejects(state, ['access', idA, 'bad', 'off'], /未知智能体/)
  await rejects(state, ['access', idA, 'pi', 'bad model'], /模型授权无效/)
  await rejects(state, ['access', idA, 'pi', 'a,,b'], /格式无效/)
  await rejects(state, ['access', idA, 'pi', 'bridge-default'], /模型授权无效/)
  await rejects(state, ['access', idA, 'pi'], /需要/)
  await rejects(state, ['access', idA, 'pi', 'off', 'extra'], /需要/)
  const stopped = baseState()
  stopped.host.running = false
  await rejects(stopped, ['access', idA, 'pi', 'off'], /先启动中心/)

  const relay = await call(state, ['relay', idA.slice(0, 12), 'off'])
  assert.deepEqual(relay.actions, [{ type: 'setRelay', id: idA, enabled: false }])
  assert.deepEqual(relay.result, { id: idA, canRelay: false })
  const relayOn = await call(state, ['relay', idA, 'on'])
  assert.deepEqual(relayOn.result, { id: idA, canRelay: true })
  await rejects(state, ['relay', idA, 'maybe'], /on 或 off/)
  await rejects(state, ['relay', idA], /需要/)
  await rejects(state, ['relay', 'd'.repeat(12), 'on'], /未找到/)

  const listing = await call(state, ['relays'])
  assert.deepEqual(listing.result, {
    available: [
      { id: relay1, name: '中转一' },
      { id: relay2, name: '中转二' }
    ],
    devices: [
      { id: idA, name: '公司机', alias: '工作机一', relays: [relay1] },
      { id: idB, name: '家用机', relays: [] }
    ]
  })
  serializable(listing.result)
  const setOff = await call(state, ['relays', idA.slice(0, 12), 'off'])
  assert.deepEqual(setOff.actions, [{ type: 'setRelays', id: idA, models: [] }])
  assert.deepEqual(setOff.result, { id: idA, relays: [] })
  const set = await call(state, ['relays', idA, relay1 + ',' + relay2.toUpperCase()])
  assert.deepEqual(set.actions, [{ type: 'setRelays', id: idA, models: [relay1, relay2] }])
  assert.deepEqual(set.result, { id: idA, relays: [relay1, relay2] })
  await rejects(state, ['relays', idA, 'relay-bad'], /格式无效/)
  await rejects(state, ['relays', idA, 'off', 'extra'], /需要/)
  await rejects(state, ['relays', 'd'.repeat(12), 'off'], /未找到/)
  const ambiguous = baseState()
  ambiguous.host.devices.push({
    id: 'a'.repeat(12) + 'e'.repeat(52),
    name: '第三台',
    online: true,
    access: {}
  })
  await rejects(ambiguous, ['relays', 'a'.repeat(12), 'off'], /不唯一/)
})

test('host groups 列出分组、成员数，devices 显示分组编号', async () => {
  const state = baseState()
  state.host.devices[0].groupId = groupA
  const listed = await call(state, ['groups'])
  assert.deepEqual(listed.result, {
    groups: [
      { id: groupA, name: '重活组', access: { pi: '*' }, relays: [relay1], members: 1 },
      { id: groupB, name: '轻活组', access: {}, relays: [], members: 0 }
    ]
  })
  serializable(listed.result)
  await rejects(state, ['groups', 'extra'], /不接受额外参数/)

  const devices = await call(state, ['devices'])
  const rows = (devices.result as { devices: Record<string, unknown>[] }).devices
  assert.equal(rows[0].groupId, groupA)
  assert.equal('groupId' in rows[1], false)
  serializable(devices.result)
})

test('group-create 创建分组并校验名称与未分组设备', async () => {
  const state = baseState()
  const plain = await call(state, ['group-create', '新组'])
  assert.deepEqual(plain.actions, [{ type: 'createGroup', name: '新组' }])
  const created = plain.result as { id: string; name: string; members: number }
  assert.match(created.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(created.name, '新组')
  assert.equal(created.members, 0)
  serializable(plain.result)
  const joined = await call(state, ['group-create', '加入组', idB.slice(0, 12)])
  assert.deepEqual(joined.actions, [{ type: 'createGroup', name: '加入组', deviceId: idB }])
  const joinedResult = joined.result as { id: string; name: string; members: number; device: string }
  assert.match(joinedResult.id, /^[0-9a-f-]{36}$/)
  assert.equal(joinedResult.name, '加入组')
  assert.equal(joinedResult.members, 1)
  assert.equal(joinedResult.device, idB)
  serializable(joined.result)
  await rejects(state, ['group-create'], /需要/)
  await rejects(state, ['group-create', '名', idA, 'extra'], /需要/)
  await rejects(state, ['group-create', 'x'.repeat(41)], /1 到 40/)
  await rejects(state, ['group-create', '坏\u0000名'], /1 到 40/)
  await rejects(state, ['group-create', '名称', 'd'.repeat(12)], /未找到/)
  const grouped = baseState()
  grouped.host.devices[1].groupId = groupB
  await rejects(grouped, ['group-create', '名称', idB], /已加入分组/)
})

test('group-rename 重命名分组，group-delete 需要明确确认', async () => {
  const state = baseState()
  state.host.devices[1].groupId = groupB
  const renamed = await call(state, ['group-rename', groupB.slice(0, 12), '新名字'])
  assert.deepEqual(renamed.actions, [{ type: 'renameGroup', id: groupB, name: '新名字' }])
  assert.deepEqual(renamed.result, { id: groupB, name: '新名字' })
  serializable(renamed.result)
  await rejects(state, ['group-rename', groupA], /需要/)
  await rejects(state, ['group-rename', groupA, '名字', 'extra'], /需要/)
  await rejects(state, ['group-rename', groupA, ''], /1 到 40/)
  await rejects(state, ['group-rename', groupA.slice(0, 11), '名字'], /12 位/)
  await rejects(state, ['group-rename', 'e'.repeat(12), '名字'], /未找到/)

  const dissolved = await call(state, ['group-delete', groupB, 'confirm'])
  assert.deepEqual(dissolved.actions, [{ type: 'deleteGroup', id: groupB }])
  assert.deepEqual(dissolved.result, { id: groupB, name: '轻活组', members: 1, status: 'dissolved' })
  serializable(dissolved.result)
  await rejects(state, ['group-delete', groupB], /确认/)
  await rejects(state, ['group-delete', groupB, 'yes'], /确认/)
  await rejects(state, ['group-delete', groupB, 'confirm', 'extra'], /确认/)
  await rejects(state, ['group-delete', 'e'.repeat(12), 'confirm'], /未找到/)
})

test('group-set 调整设备分组并拒绝重复与无效编号', async () => {
  const state = baseState()
  state.host.devices[0].groupId = groupA
  const moved = await call(state, ['group-set', idA.slice(0, 12), groupB.slice(0, 12)])
  assert.deepEqual(moved.actions, [{ type: 'setDeviceGroup', id: idA, groupId: groupB }])
  assert.deepEqual(moved.result, { id: idA, name: '公司机', groupId: groupB, group: '轻活组' })
  serializable(moved.result)
  const removed = await call(state, ['group-set', idA, 'none'])
  assert.deepEqual(removed.actions, [{ type: 'setDeviceGroup', id: idA, groupId: null }])
  assert.deepEqual(removed.result, { id: idA, name: '公司机', groupId: null })
  serializable(removed.result)
  const joined = await call(state, ['group-set', idB.slice(0, 12), groupA])
  assert.deepEqual(joined.actions, [{ type: 'setDeviceGroup', id: idB, groupId: groupA }])
  assert.deepEqual(joined.result, { id: idB, name: '家用机', groupId: groupA, group: '重活组' })
  await rejects(state, ['group-set', idA], /需要/)
  await rejects(state, ['group-set', idA, 'd'.repeat(12)], /未找到/)
  await rejects(state, ['group-set', 'd'.repeat(12), groupA], /未找到/)
  await rejects(state, ['group-set', idA, groupA.slice(0, 11)], /12 位/)
  await rejects(state, ['group-set', idB, 'none'], /不在任何分组中/)
  await rejects(state, ['group-set', idA, groupA], /已在该分组中/)
})

test('group-access 与 group-relays 设置分组授权，组员拒绝单机命令', async () => {
  const state = baseState()
  state.host.devices[0].groupId = groupA
  const off = await call(state, ['group-access', groupA.slice(0, 12), 'pi', 'off'])
  assert.deepEqual(off.actions, [{ type: 'setGroupAccess', id: groupA, agent: 'pi', models: [] }])
  assert.deepEqual(off.result, { id: groupA, name: '重活组', agent: 'pi', access: [] })
  const all = await call(state, ['group-access', groupA, 'codex', 'all'])
  assert.deepEqual(all.actions, [{ type: 'setGroupAccess', id: groupA, agent: 'codex', models: '*' }])
  assert.deepEqual(all.result, { id: groupA, name: '重活组', agent: 'codex', access: '*' })
  const list = await call(state, ['group-access', groupB, 'pi', 'model/a, model/b'])
  assert.deepEqual(list.actions, [
    { type: 'setGroupAccess', id: groupB, agent: 'pi', models: ['model/a', 'model/b'] }
  ])
  assert.deepEqual(list.result, {
    id: groupB,
    name: '轻活组',
    agent: 'pi',
    access: ['model/a', 'model/b']
  })
  serializable(list.result)
  const dedup = await call(state, ['group-access', groupB, 'pi', 'model/a,model/a'])
  assert.deepEqual(dedup.actions[0], {
    type: 'setGroupAccess',
    id: groupB,
    agent: 'pi',
    models: ['model/a']
  })
  await rejects(state, ['group-access', groupA, 'bad', 'off'], /未知智能体/)
  await rejects(state, ['group-access', groupA, 'pi', 'a,,b'], /格式无效/)
  await rejects(state, ['group-access', groupA, 'pi', 'bridge-default'], /模型授权无效/)
  await rejects(state, ['group-access', 'e'.repeat(12), 'pi', 'off'], /未找到/)
  await rejects(state, ['group-access', groupA.slice(0, 11), 'pi', 'off'], /12 位/)
  const stopped = baseState()
  stopped.host.running = false
  await rejects(stopped, ['group-access', groupA, 'pi', 'off'], /先启动中心/)
  await rejects(stopped, ['group-relays', groupA, 'off'], /先启动中心/)

  const relaysOff = await call(state, ['group-relays', groupA.slice(0, 12), 'off'])
  assert.deepEqual(relaysOff.actions, [{ type: 'setGroupRelays', id: groupA, models: [] }])
  assert.deepEqual(relaysOff.result, { id: groupA, name: '重活组', relays: [] })
  const relaysSet = await call(state, ['group-relays', groupB, relay1 + ',' + relay2.toUpperCase()])
  assert.deepEqual(relaysSet.actions, [{ type: 'setGroupRelays', id: groupB, models: [relay1, relay2] }])
  assert.deepEqual(relaysSet.result, { id: groupB, name: '轻活组', relays: [relay1, relay2] })
  serializable(relaysSet.result)
  await rejects(state, ['group-relays', groupA, 'relay-bad'], /格式无效/)
  await rejects(state, ['group-relays', groupA], /需要/)
  await rejects(state, ['group-relays', 'e'.repeat(12), 'off'], /未找到/)

  const guarded = await rejects(state, ['access', idA.slice(0, 12), 'pi', 'off'], /group-access/)
  assert.equal(guarded.length, 0)
  const guardedRelays = await rejects(state, ['relays', idA.slice(0, 12), 'off'], /group-relays/)
  assert.equal(guardedRelays.length, 0)
  const relayToggle = await call(state, ['relay', idA.slice(0, 12), 'off'])
  assert.deepEqual(relayToggle.actions, [{ type: 'setRelay', id: idA, enabled: false }])
  const relabeled = await call(state, ['alias', idA.slice(0, 12), '新备注'])
  assert.deepEqual(relabeled.actions, [{ type: 'renameDevice', id: idA, alias: '新备注' }])
})

test('approve 批准时可指定加入分组', async () => {
  const state = baseState()
  const approved = await call(state, ['approve', pendingId.slice(0, 12), groupA.slice(0, 12), '123456'])
  assert.deepEqual(approved.actions, [
    { type: 'decide', id: pendingId, accept: true, code: '123456', groupId: groupA }
  ])
  assert.deepEqual(approved.result, {
    id: pendingId,
    name: '新工作机',
    status: 'approved',
    access: { pi: '*' },
    groupId: groupA,
    group: '重活组'
  })
  serializable(approved.result)
  assert.ok(!JSON.stringify(approved.result).includes('123456'))
  await rejects(state, ['approve', pendingId.slice(0, 12), 'e'.repeat(12), '123456'], /未找到/)
  await rejects(state, ['approve', pendingId.slice(0, 12), groupA.slice(0, 11), '123456'], /12 位/)
  await rejects(state, ['approve', pendingId.slice(0, 12), groupA, '1234'], /六位/)
})

test('host update 仅在可更新时请求工作机更新', async () => {
  const state = baseState()
  const ok = await call(state, ['update', idA.slice(0, 12)])
  assert.deepEqual(ok.actions, [{ type: 'updateDevice', id: idA, current: '0.17.0', target: '0.17.1' }])
  assert.deepEqual(ok.result, {
    id: idA,
    current: '0.17.0',
    target: '0.17.1',
    status: 'requested'
  })
  serializable(ok.result)
  await rejects(state, ['update', idB.slice(0, 12)], /不在线/)
  await rejects(state, ['update', idA, 'extra'], /一个设备编号/)
  await rejects(state, ['update', 'd'.repeat(12)], /未找到/)
  const stopped = baseState()
  stopped.host.running = false
  await rejects(stopped, ['update', idA], /先启动中心/)
  const noInfo = baseState()
  delete noInfo.host.devices[0].update
  await rejects(noInfo, ['update', idA], /尚未上报/)
  const current = baseState()
  current.host.devices[0].update = {
    version: '0.17.1',
    target: '0.17.1',
    phase: 'current',
    percent: 0,
    canUpdate: true
  }
  await rejects(current, ['update', idA], /已是最新/)
  const newer = baseState()
  newer.host.devices[0].update = {
    version: '0.18.0',
    target: '0.17.1',
    phase: 'newer',
    percent: 0,
    canUpdate: false
  }
  await rejects(newer, ['update', idA], /高于中心版本/)
  const unavailable = baseState()
  unavailable.host.devices[0].update = {
    version: '0.17.0',
    target: '0.17.1',
    phase: 'unavailable',
    percent: 0,
    canUpdate: true
  }
  await rejects(unavailable, ['update', idA], /没有可用的更新包/)
  const disabled = baseState()
  disabled.host.devices[0].update = {
    version: '0.17.0',
    target: '0.17.1',
    phase: 'disabled',
    percent: 0,
    canUpdate: false
  }
  await rejects(disabled, ['update', idA], /不支持中心更新/)
  const busy = baseState()
  busy.host.devices[0].update = {
    version: '0.17.0',
    target: '0.17.1',
    phase: 'downloading',
    percent: 10,
    canUpdate: true
  }
  await rejects(busy, ['update', idA], /进行中/)
  const retry = baseState()
  retry.host.devices[0].update = {
    version: '0.17.0',
    target: '0.17.1',
    phase: 'error',
    percent: 0,
    canUpdate: true
  }
  const retried = await call(retry, ['update', idA])
  assert.equal(retried.actions.length, 1)
})

test('host update-source 严格参数、离线保存、恢复与旧版告知', async () => {
  const state = baseState()
  state.host.devices[0].update!.canSwitchSource = true
  const set = await call(state, ['update-source', idA.slice(0, 12), 'original'])
  assert.deepEqual(set.actions, [{ type: 'setUpdateSource', id: idA, source: 'original' }])
  assert.deepEqual(set.result, { id: idA, name: '公司机', source: 'original', supported: true })
  serializable(set.result)
  const restored = await call(state, ['update-source', idA, 'center'])
  assert.deepEqual(restored.actions, [{ type: 'setUpdateSource', id: idA, source: 'center' }])
  assert.deepEqual(restored.result, { id: idA, name: '公司机', source: 'center', supported: true })
  serializable(restored.result)
  await rejects(state, ['update-source', idA, 'git'], /center 或 original/)
  await rejects(state, ['update-source', idA, 'folder'], /不接受其他值/)
  await rejects(state, ['update-source', idA, 'CENTER'], /center 或 original/)
  await rejects(state, ['update-source', idA], /需要/)
  await rejects(state, ['update-source', idA, 'center', 'extra'], /需要/)
  await rejects(state, ['update-source', idA.slice(0, 11), 'center'], /12 位/)
  await rejects(state, ['update-source', 'd'.repeat(12), 'center'], /未找到/)

  const offline = baseState()
  offline.host.running = false
  const saved = await call(offline, ['update-source', idB.slice(0, 12), 'original'])
  assert.deepEqual(saved.actions, [{ type: 'setUpdateSource', id: idB, source: 'original' }])
  assert.deepEqual(saved.result, {
    id: idB,
    name: '家用机',
    source: 'original',
    supported: false,
    notice: '该工作机当前不支持指定更新来源，升级到支持版本前将按原流程更新。'
  })
  serializable(saved.result)
  const legacy = baseState()
  const legacySet = await call(legacy, ['update-source', idA, 'center'])
  assert.equal((legacySet.result as { supported: boolean }).supported, false)
  assert.match((legacySet.result as { notice: string }).notice, /按原流程更新/)

  const summary = baseState()
  summary.host.devices[0].updateSource = 'original'
  const listed = await call(summary, ['devices'])
  const rows = (listed.result as { devices: Record<string, unknown>[] }).devices
  assert.equal(rows[0].updateSource, 'original')
  assert.equal('updateSource' in rows[1], false)
  serializable(listed.result)

  const legacyUpdate = baseState()
  legacyUpdate.host.devices[0].updateSource = 'original'
  const updated = await call(legacyUpdate, ['update', idA.slice(0, 12)])
  assert.deepEqual(updated.actions, [
    { type: 'updateDevice', id: idA, current: '0.17.0', target: '0.17.1' }
  ])
  assert.equal((updated.result as { status: string }).status, 'requested')
})

test('host usage 查看设备与配置用量模式，拒绝错误设置项', async () => {
  const state = baseState()
  state.host.usage.groups = [{ label: 'Codex 1', rate: 30, reason: '', short: 50, at: 1000 }]
  const summary = await call(state, ['usage'])
  assert.equal(summary.actions.length, 0)
  const view = summary.result as {
    settings: { mode: string }
    groups: { label: string }[]
    devices: { limit: { daily: number }; today: { turns: number } }[]
  }
  assert.equal(view.settings.mode, 'smart')
  assert.equal(view.groups[0].label, 'Codex 1')
  assert.equal(view.devices[0].limit.daily, 80)
  assert.equal(view.devices[0].today.turns, 1)
  serializable(summary.result)
  const detail = await call(state, ['usage', idA.slice(0, 12)])
  assert.deepEqual(detail.result, {
    id: idA,
    name: '公司机',
    alias: '工作机一',
    mode: 'smart',
    usage: state.host.devices[0].usage
  })
  await rejects(state, ['usage', 'd'.repeat(12)], /未找到/)
  await rejects(state, ['usage', idA, 'extra'], /参数无效/)

  const configured = await call(state, [
    'usage',
    'fixed',
    'hourly=30',
    'steps=5',
    'reserve=30',
    'weekend=35',
    'auto=off'
  ])
  assert.deepEqual(configured.actions, [
    {
      type: 'setUsage',
      settings: { mode: 'fixed', reserve: 30, weekend: 35, auto: false, hourly: 30, steps: 5 }
    }
  ])
  assert.equal((configured.result as { settings: { mode: string } }).settings.mode, 'fixed')
  const observe = await call(state, ['usage', 'observe'])
  assert.deepEqual(observe.actions, [
    { type: 'setUsage', settings: { ...state.host.usage.settings, mode: 'observe' } }
  ])
  const off = await call(state, ['usage', 'off'])
  assert.deepEqual(off.actions, [
    { type: 'setUsage', settings: { ...state.host.usage.settings, mode: 'off' } }
  ])
  const bounds = await call(state, [
    'usage',
    'smart',
    'reserve=0',
    'weekend=100',
    'hourly=600',
    'steps=1',
    'auto=on'
  ])
  assert.deepEqual(bounds.actions, [
    {
      type: 'setUsage',
      settings: { mode: 'smart', reserve: 0, weekend: 100, auto: true, hourly: 600, steps: 1 }
    }
  ])
  await rejects(state, ['usage', 'smart', 'reserve=-1'], /应为整数/)
  await rejects(state, ['usage', 'smart', 'weekend=101'], /10 至 100/)
  await rejects(state, ['usage', 'smart', 'steps=0'], /1 至 13/)
  await rejects(state, ['usage', 'off', 'hourly=10'], /不接受其他设置项/)
  await rejects(state, ['usage', 'smart', 'hourly=0'], /1 至 600/)
  await rejects(state, ['usage', 'smart', 'hourly=601'], /1 至 600/)
  await rejects(state, ['usage', 'smart', 'reserve=41'], /0 至 40/)
  await rejects(state, ['usage', 'smart', 'weekend=9'], /10 至 100/)
  await rejects(state, ['usage', 'smart', 'steps=14'], /1 至 13/)
  await rejects(state, ['usage', 'smart', 'hourly=1', 'hourly=2'], /重复/)
  await rejects(state, ['usage', 'smart', 'weekly=20'], /不支持的设置项/)
  await rejects(state, ['usage', 'smart', 'auto=1'], /on 或 off/)
  await rejects(state, ['usage', 'smart', '__proto__=on'], /格式应为/)
  await rejects(state, ['usage', 'smart', 'hourly'], /格式应为/)
  await rejects(state, ['usage', 'smart', 'hourly=-1'], /应为整数/)
  await rejects(state, ['usage', 'smart', 'hourly=123456'], /应为整数/)
})

test('host limit 查看与更新设备限额，拒绝错误设置项', async () => {
  const state = baseState()
  const show = await call(state, ['limit', idA.slice(0, 12)])
  assert.equal(show.actions.length, 0)
  assert.deepEqual(show.result, {
    id: idA,
    name: '公司机',
    alias: '工作机一',
    limit: { weight: 2, daily: 80, paused: false }
  })
  const set = await call(state, ['limit', idA, 'daily=120', 'weight=3', 'paused=on'])
  assert.deepEqual(set.actions, [
    { type: 'setDeviceLimit', id: idA, limit: { weight: 3, daily: 120, paused: true } }
  ])
  assert.deepEqual(set.result, {
    id: idA,
    name: '公司机',
    alias: '工作机一',
    limit: { weight: 3, daily: 120, paused: true }
  })
  serializable(set.result)
  const min = await call(state, ['limit', idA, 'daily=0', 'weight=1', 'paused=off'])
  assert.deepEqual(min.actions, [
    { type: 'setDeviceLimit', id: idA, limit: { weight: 1, daily: 0, paused: false } }
  ])
  const max = await call(state, ['limit', idA, 'daily=10000', 'weight=3'])
  assert.deepEqual(max.actions, [
    { type: 'setDeviceLimit', id: idA, limit: { weight: 3, daily: 10000, paused: false } }
  ])
  await rejects(state, ['limit', idA, 'daily=10001'], /0 至 10000/)
  await rejects(state, ['limit', idA, 'weight=4'], /1、2 或 3/)
  await rejects(state, ['limit', idA, 'weight=0'], /1、2 或 3/)
  await rejects(state, ['limit', idA, 'paused=1'], /on 或 off/)
  await rejects(state, ['limit', idA, 'daily=1', 'daily=2'], /重复/)
  await rejects(state, ['limit', idA, 'reserve=10'], /不支持的设置项/)
  await rejects(state, ['limit', 'd'.repeat(12), 'daily=1'], /未找到/)
  await rejects(state, ['limit'], /一个设备编号/)
  const off = baseState()
  off.host.usage.settings.mode = 'off'
  await rejects(off, ['limit', idA], /先开启用量管理/)
  await rejects(off, ['limit', idA, 'daily=1'], /先开启用量管理/)
  await rejects(state, ['limit', idB.slice(0, 12)], /先开启用量管理/)
})

test('host 拒绝多余参数且不调用 act', async () => {
  const state = baseState()
  for (const args of [
    ['start', '127.0.0.1', '5000', '名称', 'extra'],
    ['stop', 'extra'],
    ['invite', '192.168.1.10', 'extra'],
    ['pending', 'extra'],
    ['deny', pendingId, 'extra'],
    ['devices', 'extra'],
    ['alias', idA, '备注', 'extra'],
    ['revoke', idA, 'extra'],
    ['models', 'pi', 'extra'],
    ['access', idA, 'pi', 'off', 'extra'],
    ['relay', idA, 'on', 'extra'],
    ['relays', idA, 'off', 'extra'],
    ['relays', idA],
    ['groups', 'extra'],
    ['group-create'],
    ['group-create', '名', idA, 'extra'],
    ['group-rename', groupA],
    ['group-rename', groupA, '名', 'extra'],
    ['group-delete', groupA],
    ['group-set', idA],
    ['group-access', groupA, 'pi'],
    ['group-relays', groupA, 'off', 'extra'],
    ['approve', pendingId, '123456', groupA, 'extra'],
    ['auto-update', 'on', 'extra'],
    ['update', idA, 'extra'],
    ['update-source', idA],
    ['update-source', idA, 'maybe'],
    ['update-source', idA, 'center', 'extra'],
    ['usage', idA, 'extra'],
    ['usage', 'off', 'hourly=10'],
    ['usage', 'smart', 'hourly=10', 'extra'],
    ['limit', idA, 'daily=10', 'extra']
  ]) {
    const actions = await rejects(state, args, /额外参数|需要|参数|选项|设置项|格式|不接受|确认/)
    assert.equal(actions.length, 0, args.join(' '))
  }
})

test('host 统一处理 act 错误并隐藏私有路径', async () => {
  const state = baseState()
  await assert.rejects(
    () =>
      hostCommand(
        makeContext(state, (base) => ({ ...structuredClone(base), error: '设备不存在' })).ctx,
        ['stop']
      ),
    (error) => error instanceof CommandError && error.message === '设备不存在'
  )
  await assert.rejects(
    () =>
      hostCommand(
        makeContext(state, (base) => ({
          ...structuredClone(base),
          error: '读取失败 /home/me/secret/file'
        })).ctx,
        ['stop']
      ),
    (error) =>
      error instanceof CommandError &&
      error.message.includes('读取失败') &&
      !error.message.includes('/home/me')
  )
  await assert.rejects(
    () =>
      hostCommand(
        makeContext(state, () => {
          throw new Error('raw failure C:\\Users\\me\\private\\file')
        }).ctx,
        ['stop']
      ),
    (error) => error instanceof CommandError && !error.message.includes('private')
  )
  await assert.rejects(
    () =>
      hostCommand(
        makeContext(state, () => {
          throw new CommandError('无法读取 /Users/me/secret/file')
        }).ctx,
        ['stop']
      ),
    (error) => error instanceof CommandError && !error.message.includes('/Users/me')
  )
})
