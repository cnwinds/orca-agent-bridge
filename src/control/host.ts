import type { Action, Device, DeviceLimit, Grant, Provider, State, UsageSettings } from '../protocol.ts'
import { providerIds } from '../protocol.ts'
import { grant, provider } from '../core/access.ts'
import type { Context } from './common.ts'
import { CommandError } from './common.ts'

export const HOST_HELP = [
  '中心命令',
  '  start <IP|all> [端口] [名称] [auto=on|off]  启动中心（默认随插件自动启动）',
  '  stop  停止中心',
  '  listen <IP|all>  运行时切换监听。all 仅监听本机全部私网 IPv4 和回环地址',
  '  invite [<已监听的IP>]  生成一次性邀请（仅此命令显示邀请）',
  '  pending  查看待配对设备和核对码',
  '  approve <设备编号> [组编号]  从标准输入读取工作机六位核对码，一致后批准配对，可同时加入指定分组',
  '  deny <设备编号>  拒绝配对',
  '  devices  查看已配对设备',
  '  alias <设备编号> [备注]  设置或清除设备备注',
  '  revoke <设备编号>  撤销设备授权并断开',
  '  models <智能体>  读取中心可用模型',
  '  access <设备编号> <智能体> off|all|模型1,模型2  设置模型授权',
  '  relay <设备编号> on|off  允许或禁止该设备二次分享',
  '  relays [<设备编号> off|模型1,模型2]  查看或设置下游中转模型',
  '  groups  查看设备分组',
  '  group-create <名称> [设备编号]  创建分组，可同时加入一台未分组设备',
  '  group-rename <组编号> <名称>  重命名分组',
  '  group-delete <组编号> confirm  解散分组，成员保留当前模型',
  '  group-set <设备编号> <组编号|none>  调整设备分组，none 表示移出分组',
  '  group-access <组编号> <智能体> off|all|模型1,模型2  设置分组模型授权',
  '  group-relays <组编号> off|模型1,模型2  设置分组下游中转模型',
  '  auto-update on|off  设置工作机自动更新',
  '  update <设备编号>  请求工作机空闲时更新',
  '  update-source <设备编号> center|original  指定该设备的更新包来源：center 由中心传包（默认），original 沿用工作机原来源，可离线保存',
  '  usage [<设备编号>|off|observe|smart|fixed [key=value...]]  查看或设置用量',
  '  limit <设备编号> [daily=0..10000] [weight=1|2|3] [paused=on|off]  查看或设置设备限额',
  '用量设置项：reserve=0..40 weekend=10..100 auto=on|off hourly=1..600 steps=1..13',
  '设备和分组编号可使用完整编号或至少 12 位的唯一前缀。'
]
  .map((line) => (line.startsWith('  ') ? '  host ' + line.trimStart() : line))
  .join('\n')

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u
const RELAY_ID = /^relay-[0-9a-f]{64}$/
const MODES = ['off', 'observe', 'smart', 'fixed'] as const

function noArgs(name: string, rest: string[]) {
  if (rest.length) throw new CommandError(name + ' 不接受额外参数。')
}

const ALL_ADDRESSES = 'all'

function availableAddresses(state: State) {
  return [
    ...new Set([
      ...(state.host.addresses ?? []),
      ...(state.host.interfaces ?? []).map((row) => row.address)
    ])
  ]
}

function listenAddress(state: State, raw: string) {
  const available = availableAddresses(state)
  if (raw === ALL_ADDRESSES) {
    if (!available.length) throw new CommandError('请确认本机私网地址，仅支持当前可用的本机私网地址。')
    return raw
  }
  if (!available.includes(raw))
    throw new CommandError('请确认本机私网地址，仅支持当前可用的本机私网地址。')
  return raw
}

function listeningAddresses(state: State) {
  return [...new Set(state.host.listening ?? [])]
}

function redact(text: string) {
  return text
    .replace(/[A-Za-z]:\\(?:[^\s，。；：、"'）)]+\\)*[^\s，。；：、"'）)]*/g, '<路径>')
    .replace(
      /\/(?:home|Users|root|private|var|tmp|etc|opt|mnt|srv|data)\/[^\s，。；：、"'）)]*/g,
      '<路径>'
    )
    .slice(0, 480)
}

async function run(ctx: Context, action: Action): Promise<State> {
  let state: State
  try {
    state = await ctx.act(action)
  } catch (error) {
    if (error instanceof CommandError) {
      const message = redact(error.message)
      throw message === error.message ? error : new CommandError(message)
    }
    const raw =
      error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message.slice(0, 480) : ''
    const message = raw ? redact(raw) : ''
    throw new CommandError(message || '操作失败，请稍后重试。')
  }
  if (state?.error) throw new CommandError(redact(String(state.error)) || '操作失败，请稍后重试。')
  return state
}

function resolveId<T extends { id: string }>(rows: T[], raw: string, label: string): T {
  const key = raw.trim().toLowerCase()
  if (!key) throw new CommandError(label + '编号不能为空。')
  const exact = rows.filter((row) => row.id.toLowerCase() === key)
  if (exact.length === 1) return exact[0]
  if (key.length < 12) throw new CommandError(label + '编号至少需要 12 位前缀。')
  const matches = rows.filter((row) => row.id.toLowerCase().startsWith(key))
  if (!matches.length) throw new CommandError('未找到' + label + '，请先查看列表核对编号。')
  if (matches.length > 1) throw new CommandError(label + '编号前缀不唯一，请提供更长的编号。')
  return matches[0]
}

function findDevice(state: State, raw: string) {
  return resolveId(state.host.devices, raw, '设备')
}

function findPending(state: State, raw: string) {
  return resolveId(state.host.pending, raw, '待配对设备')
}

function findGroup(state: State, raw: string) {
  return resolveId(state.host.groups, raw, '分组')
}

// 标准输入追加核对码前，先排除把六位码误作分组参数的调用。
export function groupSelector(value: string) {
  return /^[0-9a-f-]{12,36}$/i.test(value)
}

function agentArg(raw: string): Provider {
  if (!provider(raw)) throw new CommandError('未知智能体，可用：' + providerIds.join('、') + '。')
  return raw
}

function toggle(value: string, name: string) {
  if (value === 'on') return true
  if (value === 'off') return false
  throw new CommandError(name + ' 仅支持 on 或 off。')
}

function groupName(raw: string) {
  const name = raw.trim()
  if (!name || name.length > 40 || INVISIBLE.test(raw))
    throw new CommandError('分组名称需为 1 到 40 个可见字符。')
  return name
}

function memberCount(state: State, groupId: string) {
  return state.host.devices.filter((device) => device.groupId === groupId).length
}

function accessModels(rule: string): Grant {
  if (rule === 'off') return []
  if (rule === 'all' || rule === '*') return '*'
  const parts = rule.split(',').map((item) => item.trim())
  if (!parts.length || parts.some((item) => !item))
    throw new CommandError('模型列表格式无效，请用逗号分隔模型 ID。')
  try {
    return grant([...new Set(parts)])
  } catch (error) {
    throw new CommandError(error instanceof Error ? error.message : '模型授权无效。')
  }
}

function relayModelIds(raw: string): string[] {
  if (raw === 'off') return []
  const parts = raw.split(',').map((item) => item.trim().toLowerCase())
  if (!parts.length || parts.some((item) => !RELAY_ID.test(item)))
    throw new CommandError('中转模型编号格式无效，请使用 relays 查看可用编号。')
  const models = [...new Set(parts)]
  if (models.length > 256) throw new CommandError('最多指定 256 个中转模型。')
  return models
}

type OptionKind = 'flag' | 'number'

function parseOptions(parts: string[], kinds: Record<string, OptionKind>) {
  const result: Record<string, boolean | number> = {}
  for (const part of parts) {
    const match = /^([a-z]+)=([^\s]+)$/.exec(part)
    if (!match) throw new CommandError('设置项格式应为 key=value，例如 daily=80。')
    const [, key, value] = match
    if (!Object.hasOwn(kinds, key)) throw new CommandError('不支持的设置项：' + key + '。')
    if (Object.hasOwn(result, key)) throw new CommandError('设置项重复：' + key + '。')
    if (kinds[key] === 'flag') {
      if (value !== 'on' && value !== 'off') throw new CommandError(key + ' 仅支持 on 或 off。')
      result[key] = value === 'on'
    } else {
      if (!/^\d{1,5}$/.test(value)) throw new CommandError(key + ' 应为整数。')
      result[key] = Number(value)
    }
  }
  return result
}

function usageEdits(parts: string[]): Partial<UsageSettings> {
  const raw = parseOptions(parts, {
    reserve: 'number',
    weekend: 'number',
    auto: 'flag',
    hourly: 'number',
    steps: 'number'
  })
  const edits: Partial<UsageSettings> = {}
  if (Object.hasOwn(raw, 'reserve')) {
    const value = raw.reserve as number
    if (value < 0 || value > 40) throw new CommandError('reserve 应在 0 至 40 之间。')
    edits.reserve = value
  }
  if (Object.hasOwn(raw, 'weekend')) {
    const value = raw.weekend as number
    if (value < 10 || value > 100) throw new CommandError('weekend 应在 10 至 100 之间。')
    edits.weekend = value
  }
  if (Object.hasOwn(raw, 'auto')) edits.auto = raw.auto as boolean
  if (Object.hasOwn(raw, 'hourly')) {
    const value = raw.hourly as number
    if (value < 1 || value > 600) throw new CommandError('hourly 应在 1 至 600 之间。')
    edits.hourly = value
  }
  if (Object.hasOwn(raw, 'steps')) {
    const value = raw.steps as number
    if (value < 1 || value > 13) throw new CommandError('steps 应在 1 至 13 之间。')
    edits.steps = value
  }
  return edits
}

function limitEdits(parts: string[]): Partial<DeviceLimit> {
  const raw = parseOptions(parts, { daily: 'number', weight: 'number', paused: 'flag' })
  const edits: Partial<DeviceLimit> = {}
  if (Object.hasOwn(raw, 'daily')) {
    const value = raw.daily as number
    if (value < 0 || value > 10000) throw new CommandError('daily 应在 0 至 10000 之间。')
    edits.daily = value
  }
  if (Object.hasOwn(raw, 'weight')) {
    const value = raw.weight as number
    if (value < 1 || value > 3) throw new CommandError('weight 仅支持 1、2 或 3。')
    edits.weight = value as 1 | 2 | 3
  }
  if (Object.hasOwn(raw, 'paused')) edits.paused = raw.paused as boolean
  return edits
}

function summarizeDevice(device: Device) {
  return {
    id: device.id,
    name: device.name,
    ...(device.groupId ? { groupId: device.groupId } : {}),
    ...(device.alias ? { alias: device.alias } : {}),
    online: device.online,
    access: { ...device.access },
    canRelay: device.canRelay === true,
    relays: device.relays ? [...device.relays] : [],
    ...(device.updateSource ? { updateSource: device.updateSource } : {}),
    ...(device.update ? { update: { ...device.update } } : {}),
    ...(device.usage
      ? {
          usage: {
            limit: { ...device.usage.limit },
            status: device.usage.status,
            today: device.usage.today
          }
        }
      : {})
  }
}

function usageSummary(state: State) {
  const { settings, groups, error } = state.host.usage
  return {
    settings: { ...settings },
    groups: groups.map((group) => ({ ...group })),
    ...(error ? { error } : {}),
    devices: state.host.devices.map((device) => ({
      id: device.id,
      name: device.name,
      ...(device.alias ? { alias: device.alias } : {}),
      ...(device.usage
        ? { limit: { ...device.usage.limit }, status: device.usage.status, today: device.usage.today }
        : {})
    }))
  }
}

function usageDevice(state: State, device: Device) {
  return {
    id: device.id,
    name: device.name,
    ...(device.alias ? { alias: device.alias } : {}),
    mode: state.host.usage.settings.mode,
    usage: device.usage ? { ...device.usage } : null
  }
}

export async function hostCommand(ctx: Context, args: string[]): Promise<unknown> {
  if (!args.length) return HOST_HELP
  const [command, ...rest] = args
  if (command === 'help' || command === '--help' || command === '-h') {
    noArgs('help', rest)
    return HOST_HELP
  }
  switch (command) {
    case 'start': {
      let autoStart: boolean | undefined
      const positional: string[] = []
      for (const arg of rest) {
        if (arg.startsWith('auto=')) {
          if (autoStart !== undefined) throw new CommandError('auto 不能重复。')
          autoStart = toggle(arg.slice(5), 'auto')
          continue
        }
        if (arg.startsWith('-') || arg.includes('='))
          throw new CommandError('start 不接受该选项，请查看 host help。')
        positional.push(arg)
      }
      if (!positional.length) throw new CommandError('请指定本机私网监听地址。')
      if (positional.length > 3) throw new CommandError('start 参数过多，请查看 host help。')
      const [rawAddress, rawPort, rawName] = positional
      const address = listenAddress(ctx.state, rawAddress)
      const port = rawPort === undefined ? ctx.state.host.port || 47681 : Number(rawPort)
      if (
        (rawPort !== undefined && !/^\d{1,5}$/.test(rawPort)) ||
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535
      )
        throw new CommandError('端口应为 1024 至 65535 的整数。')
      const nameSource = rawName ?? (ctx.state.name || '本机')
      const name = nameSource.trim()
      if (!name || name.length > 40 || INVISIBLE.test(nameSource))
        throw new CommandError('请输入 1 到 40 个可见字符作为名称。')
      if (ctx.state.host.running) throw new CommandError('中心已启动，请先停止后再重新启动。')
      const next = await run(ctx, {
        type: 'startHost',
        address,
        port,
        name,
        autoStart: autoStart ?? true
      })
      return {
        running: next.host.running,
        address: next.host.address,
        port: next.host.port,
        name: next.name,
        autoStart: next.host.autoStart
      }
    }
    case 'stop': {
      noArgs(command, rest)
      const next = await run(ctx, { type: 'stopHost' })
      return { running: next.host.running, autoStart: next.host.autoStart }
    }
    case 'listen': {
      if (rest.length !== 1) throw new CommandError('listen 需要一个监听地址或 all。')
      if (!ctx.state.host.running) throw new CommandError('请先启动中心。')
      const address = listenAddress(ctx.state, rest[0])
      const next = await run(ctx, { type: 'listenHost', address })
      return {
        running: next.host.running,
        address: next.host.address,
        listening: listeningAddresses(next)
      }
    }
    case 'invite': {
      if (rest.length > 1) throw new CommandError('invite 仅接受一个已监听的 IP 作为参数。')
      if (!ctx.state.host.running) throw new CommandError('请先启动中心。')
      const address = rest[0]
      if (address !== undefined && !listeningAddresses(ctx.state).includes(address))
        throw new CommandError('请选择当前实际监听的地址。')
      const next = await run(ctx, {
        type: 'invite',
        ...(address === undefined ? {} : { address })
      })
      if (!next.host.invitation) throw new CommandError('邀请生成失败，请重试。')
      return { invitation: next.host.invitation, expires: next.host.expires }
    }
    case 'pending': {
      noArgs(command, rest)
      return {
        pending: ctx.state.host.pending.map(({ id, name, code }) => ({ id, name, code }))
      }
    }
    case 'approve': {
      if (rest.length !== 2 && rest.length !== 3)
        throw new CommandError('approve 需要设备编号、可选分组编号和六位核对码。')
      const code = rest[rest.length - 1]
      if (!/^\d{6}$/.test(code)) throw new CommandError('核对码应为六位数字。')
      const pending = findPending(ctx.state, rest[0])
      if (pending.code !== code) throw new CommandError('核对码不匹配，未批准。')
      const group = rest.length === 3 ? findGroup(ctx.state, rest[1]) : undefined
      const next = await run(ctx, {
        type: 'decide',
        id: pending.id,
        accept: true,
        code,
        ...(group ? { groupId: group.id } : {})
      })
      const device = next.host.devices.find((row) => row.id === pending.id)
      const joined = group ? next.host.groups.find((row) => row.id === group.id) : undefined
      return {
        id: pending.id,
        name: device?.name ?? pending.name,
        status: 'approved',
        access: device ? { ...device.access } : {},
        ...(group ? { groupId: group.id, ...(joined ? { group: joined.name } : {}) } : {})
      }
    }
    case 'deny': {
      if (rest.length !== 1) throw new CommandError('deny 需要一个设备编号。')
      const pending = findPending(ctx.state, rest[0])
      await run(ctx, { type: 'decide', id: pending.id, accept: false })
      return { id: pending.id, name: pending.name, status: 'denied' }
    }
    case 'devices': {
      noArgs(command, rest)
      return { devices: ctx.state.host.devices.map(summarizeDevice) }
    }
    case 'alias': {
      if (rest.length < 1 || rest.length > 2) throw new CommandError('alias 需要设备编号和可选备注。')
      const device = findDevice(ctx.state, rest[0])
      const rawAlias = rest[1] ?? ''
      const alias = rawAlias.trim()
      if (INVISIBLE.test(rawAlias) || alias.length > 40)
        throw new CommandError('设备备注最多 40 个可见字符。')
      const next = await run(ctx, { type: 'renameDevice', id: device.id, alias })
      const updated = next.host.devices.find((row) => row.id === device.id)
      return { id: device.id, name: updated?.name ?? device.name, alias: updated?.alias ?? '' }
    }
    case 'revoke': {
      if (rest.length !== 1) throw new CommandError('revoke 需要一个设备编号。')
      const device = findDevice(ctx.state, rest[0])
      await run(ctx, { type: 'revoke', id: device.id })
      return { id: device.id, name: device.name, status: 'revoked' }
    }
    case 'models': {
      if (rest.length !== 1) throw new CommandError('models 需要一个智能体名称。')
      const agent = agentArg(rest[0])
      if (!ctx.state.host.running) throw new CommandError('请先启动中心。')
      const next = await run(ctx, { type: 'hostModels', agent })
      const catalog = next.host.catalog
      if (catalog?.agent === agent) {
        return {
          agent,
          status: 'ready',
          ...(catalog.toolMode ? { toolMode: catalog.toolMode } : {}),
          models: catalog.models.map(({ model, displayName }) => ({ model, displayName }))
        }
      }
      const item = next.cli?.items.find((row) => row.id === agent)
      if (
        item &&
        !item.current &&
        ['checking', 'downloading', 'verifying', 'pending', 'idle'].includes(item.status)
      ) {
        return {
          agent,
          status: 'preparing',
          progress: { phase: item.status, received: item.received ?? 0, total: item.total ?? 0 }
        }
      }
      if (item?.status === 'login')
        return {
          agent,
          status: 'login',
          message: '请先在中心完成登录，再重新读取模型。'
        }
      if (item?.status === 'error')
        throw new CommandError('运行环境准备失败，请检查安装、网络和磁盘空间。')
      throw new CommandError('未读取到模型列表，请检查运行环境和登录状态后重试。')
    }
    case 'access': {
      if (rest.length !== 3) throw new CommandError('access 需要设备编号、智能体和 off|all|模型列表。')
      const [rawId, rawAgent, rule] = rest
      const agent = agentArg(rawAgent)
      const device = findDevice(ctx.state, rawId)
      if (device.groupId)
        throw new CommandError('该设备已加入分组，模型授权由分组控制，请使用 group-access。')
      if (!ctx.state.host.running) throw new CommandError('请先启动中心。')
      const models = accessModels(rule)
      const next = await run(ctx, { type: 'setAccess', id: device.id, agent, models })
      const updated = next.host.devices.find((row) => row.id === device.id)
      return { id: device.id, agent, access: updated?.access[agent] ?? [] }
    }
    case 'relay': {
      if (rest.length !== 2) throw new CommandError('relay 需要设备编号和 on|off。')
      const device = findDevice(ctx.state, rest[0])
      const enabled = toggle(rest[1], 'relay')
      const next = await run(ctx, { type: 'setRelay', id: device.id, enabled })
      const updated = next.host.devices.find((row) => row.id === device.id)
      return { id: device.id, canRelay: updated?.canRelay === true }
    }
    case 'relays': {
      if (!rest.length)
        return {
          available: (ctx.state.host.relayModels ?? []).map(({ id, name }) => ({ id, name })),
          devices: ctx.state.host.devices.map((device) => ({
            id: device.id,
            name: device.name,
            ...(device.alias ? { alias: device.alias } : {}),
            relays: device.relays ? [...device.relays] : []
          }))
        }
      if (rest.length !== 2) throw new CommandError('relays 需要设备编号和 off|中转模型列表。')
      const device = findDevice(ctx.state, rest[0])
      if (device.groupId)
        throw new CommandError('该设备已加入分组，下游中转由分组控制，请使用 group-relays。')
      const value = rest[1]
      const models = relayModelIds(value)
      const next = await run(ctx, { type: 'setRelays', id: device.id, models })
      const updated = next.host.devices.find((row) => row.id === device.id)
      return { id: device.id, relays: updated?.relays ? [...updated.relays] : [] }
    }
    case 'groups': {
      noArgs(command, rest)
      return {
        groups: ctx.state.host.groups.map((group) => ({
          id: group.id,
          name: group.name,
          access: { ...group.access },
          relays: group.relays ? [...group.relays] : [],
          members: memberCount(ctx.state, group.id)
        }))
      }
    }
    case 'group-create': {
      if (rest.length < 1 || rest.length > 2)
        throw new CommandError('group-create 需要分组名称和可选设备编号。')
      const name = groupName(rest[0])
      let deviceId: string | undefined
      if (rest[1] !== undefined) {
        const device = findDevice(ctx.state, rest[1])
        if (device.groupId) throw new CommandError('该设备已加入分组，请选择未分组设备。')
        deviceId = device.id
      }
      const next = await run(ctx, { type: 'createGroup', name, ...(deviceId ? { deviceId } : {}) })
      const created = next.host.groups.find((group) => group.name === name)
      if (!created) throw new CommandError('分组创建失败，请重试。')
      return {
        id: created.id,
        name: created.name,
        members: memberCount(next, created.id),
        ...(deviceId ? { device: deviceId } : {})
      }
    }
    case 'group-rename': {
      if (rest.length !== 2) throw new CommandError('group-rename 需要分组编号和新名称。')
      const group = findGroup(ctx.state, rest[0])
      const name = groupName(rest[1])
      const next = await run(ctx, { type: 'renameGroup', id: group.id, name })
      const updated = next.host.groups.find((row) => row.id === group.id)
      return { id: group.id, name: updated?.name ?? name }
    }
    case 'group-delete': {
      if (rest.length !== 2 || rest[1] !== 'confirm')
        throw new CommandError('解散分组不可恢复，请输入 host group-delete <分组编号> confirm 确认。')
      const group = findGroup(ctx.state, rest[0])
      const members = memberCount(ctx.state, group.id)
      await run(ctx, { type: 'deleteGroup', id: group.id })
      return { id: group.id, name: group.name, members, status: 'dissolved' }
    }
    case 'group-set': {
      if (rest.length !== 2) throw new CommandError('group-set 需要设备编号和组编号或 none。')
      const device = findDevice(ctx.state, rest[0])
      let groupId: string | null
      if (rest[1] === 'none') {
        if (!device.groupId) throw new CommandError('该设备不在任何分组中。')
        groupId = null
      } else {
        const group = findGroup(ctx.state, rest[1])
        if (device.groupId === group.id) throw new CommandError('该设备已在该分组中。')
        groupId = group.id
      }
      const next = await run(ctx, { type: 'setDeviceGroup', id: device.id, groupId })
      const updated = next.host.devices.find((row) => row.id === device.id)
      const target = updated?.groupId
        ? next.host.groups.find((row) => row.id === updated.groupId)
        : undefined
      return {
        id: device.id,
        name: device.name,
        groupId: updated?.groupId ?? null,
        ...(target ? { group: target.name } : {})
      }
    }
    case 'group-access': {
      if (rest.length !== 3)
        throw new CommandError('group-access 需要分组编号、智能体和 off|all|模型列表。')
      const [rawId, rawAgent, rule] = rest
      const agent = agentArg(rawAgent)
      const group = findGroup(ctx.state, rawId)
      if (!ctx.state.host.running) throw new CommandError('请先启动中心。')
      const models = accessModels(rule)
      const next = await run(ctx, { type: 'setGroupAccess', id: group.id, agent, models })
      const updated = next.host.groups.find((row) => row.id === group.id)
      return {
        id: group.id,
        name: updated?.name ?? group.name,
        agent,
        access: updated?.access[agent] ?? []
      }
    }
    case 'group-relays': {
      if (rest.length !== 2) throw new CommandError('group-relays 需要分组编号和 off|中转模型列表。')
      const group = findGroup(ctx.state, rest[0])
      if (!ctx.state.host.running) throw new CommandError('请先启动中心。')
      const models = relayModelIds(rest[1])
      const next = await run(ctx, { type: 'setGroupRelays', id: group.id, models })
      const updated = next.host.groups.find((row) => row.id === group.id)
      return {
        id: group.id,
        name: updated?.name ?? group.name,
        relays: updated?.relays ? [...updated.relays] : []
      }
    }
    case 'auto-update': {
      if (rest.length !== 1) throw new CommandError('auto-update 需要 on 或 off。')
      const enabled = toggle(rest[0], 'auto-update')
      const next = await run(ctx, { type: 'setAutoUpdate', enabled })
      return { autoUpdate: next.host.autoUpdate }
    }
    case 'update': {
      if (rest.length !== 1) throw new CommandError('update 需要一个设备编号。')
      const device = findDevice(ctx.state, rest[0])
      if (!ctx.state.host.running) throw new CommandError('请先启动中心。')
      if (!device.online) throw new CommandError('工作机不在线，请在上线后重试。')
      const info = device.update
      if (!info?.version) throw new CommandError('工作机尚未上报插件版本，请在工作机手动更新。')
      const target = info.target && info.target !== info.version ? info.target : ''
      if (info.phase === 'current') throw new CommandError('工作机已是最新版本。')
      if (info.phase === 'newer') throw new CommandError('工作机版本高于中心版本。')
      if (info.phase === 'unavailable') throw new CommandError('中心没有可用的更新包。')
      if (info.phase === 'disabled')
        throw new CommandError(
          '该工作机当前不支持中心更新。旧版需先通过原主中心或在工作机本机升级到 0.18.8。'
        )
      if (!info.canUpdate) throw new CommandError('该工作机当前不支持中心更新，请先在工作机手动更新。')
      if (!target) throw new CommandError('当前没有可安装的更新版本。')
      if (['requesting', 'downloading', 'waiting', 'installing'].includes(info.phase))
        throw new CommandError('更新已在进行中。')
      if (info.phase !== 'available' && info.phase !== 'error')
        throw new CommandError('当前无法更新，请检查设备状态。')
      await run(ctx, { type: 'updateDevice', id: device.id, current: info.version, target })
      return { id: device.id, current: info.version, target, status: 'requested' }
    }
    case 'update-source': {
      if (rest.length !== 2) throw new CommandError('update-source 需要设备编号和 center|original。')
      const rawSource = rest[1]
      if (rawSource !== 'center' && rawSource !== 'original')
        throw new CommandError('更新来源仅支持 center 或 original，不接受其他值。')
      const device = findDevice(ctx.state, rest[0])
      const next = await run(ctx, { type: 'setUpdateSource', id: device.id, source: rawSource })
      const updated = next.host.devices.find((row) => row.id === device.id)
      const supported = updated?.update?.canSwitchSource === true
      return {
        id: device.id,
        name: updated?.name ?? device.name,
        source: updated?.updateSource === 'original' ? 'original' : 'center',
        supported,
        ...(supported
          ? {}
          : { notice: '该工作机当前不支持指定更新来源，升级到支持版本前将按原流程更新。' })
      }
    }
    case 'usage': {
      if (!rest.length) return usageSummary(ctx.state)
      const [first, ...options] = rest
      if ((MODES as readonly string[]).includes(first)) {
        if (first === 'off' && options.length) throw new CommandError('关闭用量模式不接受其他设置项。')
        const edits = usageEdits(options)
        const settings: UsageSettings = {
          ...ctx.state.host.usage.settings,
          ...edits,
          mode: first as UsageSettings['mode']
        }
        const next = await run(ctx, { type: 'setUsage', settings })
        return usageSummary(next)
      }
      if (rest.length !== 1) throw new CommandError('usage 参数无效，请查看 host help。')
      const device = findDevice(ctx.state, first)
      return usageDevice(ctx.state, device)
    }
    case 'limit': {
      if (rest.length < 1) throw new CommandError('limit 需要一个设备编号。')
      const device = findDevice(ctx.state, rest[0])
      if (ctx.state.host.usage.settings.mode === 'off' || !device.usage)
        throw new CommandError('请先开启用量管理。')
      const options = rest.slice(1)
      if (!options.length)
        return {
          id: device.id,
          name: device.name,
          ...(device.alias ? { alias: device.alias } : {}),
          limit: { ...device.usage.limit }
        }
      const edits = limitEdits(options)
      const limit: DeviceLimit = { ...device.usage.limit, ...edits }
      const next = await run(ctx, { type: 'setDeviceLimit', id: device.id, limit })
      const updated = next.host.devices.find((row) => row.id === device.id)
      const alias = updated?.alias ?? device.alias
      return {
        id: device.id,
        name: updated?.name ?? device.name,
        ...(alias ? { alias } : {}),
        limit: updated?.usage?.limit ? { ...updated.usage.limit } : limit
      }
    }
    default:
      throw new CommandError('未知中心命令，请使用 host help 查看用法。')
  }
}
