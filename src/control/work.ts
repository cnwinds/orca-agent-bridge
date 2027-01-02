import { agentNames, usagePeriods } from '../protocol.ts'
import type { Action, ClientState, NativeCommand, State } from '../protocol.ts'
import { usd } from '../usage-format.ts'
import { CommandError, type Context } from './common.ts'

// 无头工作机命令。输入用户只能看到各命令返回的结构化摘要：
// 核对码仅 code 显示，审批内容仅 approval 显示，其余一律不含密钥、邀请、路径和账号文本。
export const WORK_HELP = [
  'work pair <设备名>   用标准输入传入的一次性邀请连接中心，邀请不会回显',
  'work centers   列出已配对的中心',
  'work code [中心编号]   显示待确认连接的核对码',
  'work select <中心编号>   切换当前中心',
  'work alias <中心编号> [备注]   设置中心备注，留空清除',
  'work disconnect <中心编号>   断开中心',
  'work reconnect <中心编号>   重新连接中心',
  'work forget <中心编号>   移除中心，再次使用需重新配对',
  'work usage [中心编号]   查看本机用量汇总',
  'work sessions   列出进行中的会话',
  'work approval <会话编号>   查看待确认审批的内容',
  'work approve <审批编号>   批准待确认审批',
  'work approve-session <审批编号> confirm   仅本次按原权限批准，从下一轮开启本会话完全访问',
  'work session-access on <会话编号> confirm   本会话下一轮可联网及改动项目外文件',
  'work session-access off <会话编号>   立即收回本会话完全访问',
  'work reject <审批编号>   拒绝待确认审批',
  'work cancel <会话编号>   停止会话',
  'work clear-history confirm   清除本机保存的聊天记录',
  'work keep-command <codex|antigravity|cursor|pi>   保留被手动修改的启动命令',
  'work project   查看当前项目的授权标识',
  'work full-access on|off <授权标识>   开关当前项目的完全访问'
].join('\n')

function fail(message: string): never {
  throw new CommandError(message)
}

// 命令不带任何选项，全部参数按位置传递，多余或不认识的输入一律拒绝。
function arity(name: string, args: string[], min: number, max = min) {
  if (args.some((arg) => arg.startsWith('-') && arg.length > 1))
    fail('work ' + name + ' 不接受选项，请按帮助中的用法传参。')
  if (args.length < min || args.length > max)
    fail('work ' + name + ' 的参数数量不符，请查看 work 帮助。')
}

function checkVisible(value: string, what: string) {
  const name = value.trim()
  if (!name || name.length > 40 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name))
    fail(what + '需为 1 到 40 个可见字符。')
  return name
}

// 无 id 的旧状态把选中的中心当作唯一一项。
function candidates(state: State) {
  const list = state.centers.length ? [...state.centers] : []
  if (state.client.id && !list.some((c) => c.id === state.client.id)) list.push(state.client)
  return list
}

function findCenter(state: State, id: string) {
  return candidates(state).find((c) => c.id === id)
}

function centerName(c: ClientState) {
  return c.title || c.alias || c.host || '中心'
}

function requireCenter(state: State, id: string): ClientState & { id: string } {
  const c = findCenter(state, id)
  if (!c?.id) fail('没有找到该中心，请用 work centers 核对编号。')
  return c as ClientState & { id: string }
}

async function run(ctx: Context, action: Action): Promise<State> {
  const next = await ctx.act(action)
  if (next.error) fail(next.error)
  return next
}

export async function workCommand(ctx: Context, args: string[], input?: string): Promise<unknown> {
  const [verb, ...rest] = args
  if (!verb) fail('请提供 work 子命令。可用命令：\n' + WORK_HELP)
  switch (verb) {
    case 'pair': {
      arity('pair', rest, 1)
      const name = checkVisible(rest[0], '设备名')
      // 邀请只能经标准输入传入，不进入命令行、输出或错误提示。
      const invitation = (input ?? '').trim()
      if (!invitation) fail('请通过标准输入提供一次性邀请，不要把邀请写进命令行。')
      if (invitation.length > 2048) fail('邀请内容无效，请重新生成后完整粘贴。')
      const next = await run(ctx, { type: 'pair', invitation, name })
      return { name, status: next.client.status, saved: !!next.client.saved }
    }
    case 'centers': {
      arity('centers', rest, 0)
      const currentId = ctx.state.client.id
      return {
        centers: candidates(ctx.state).map((c) => ({
          id: c.id ?? null,
          name: centerName(c),
          alias: c.alias ?? null,
          original: c.alias && c.host && c.alias !== c.host ? c.host : null,
          status: c.status,
          current: !!c.id && c.id === currentId,
          saved: !!c.saved
        }))
      }
    }
    case 'code': {
      arity('code', rest, 0, 1)
      const c = rest[0] ? requireCenter(ctx.state, rest[0]) : ctx.state.client
      if (!c.code) fail('该中心当前没有待确认的连接，没有可显示的核对码。')
      return { centerId: c.id ?? null, name: centerName(c), code: c.code, status: c.status }
    }
    case 'select': {
      arity('select', rest, 1)
      const c = requireCenter(ctx.state, rest[0])
      const next = await run(ctx, { type: 'selectCenter', id: c.id })
      return { selected: c.id, name: centerName(c), status: next.client.status }
    }
    case 'alias': {
      arity('alias', rest, 1, 2)
      const c = requireCenter(ctx.state, rest[0])
      let alias = ''
      if (rest[1] !== undefined) {
        const value = rest[1].trim()
        if (value) alias = checkVisible(value, '备注名')
      }
      const next = await run(ctx, { type: 'renameCenter', id: c.id, alias })
      const updated = findCenter(next, c.id)
      return { id: c.id, alias: updated?.alias ?? null, name: centerName(updated ?? c) }
    }
    case 'disconnect':
    case 'reconnect':
    case 'forget': {
      arity(verb, rest, 1)
      const c = requireCenter(ctx.state, rest[0])
      const next = await run(ctx, { type: verb, centerId: c.id })
      if (verb === 'forget') return { removed: true, id: c.id, name: centerName(c) }
      const updated = findCenter(next, c.id)
      return { id: c.id, name: centerName(c), status: updated?.status ?? 'offline' }
    }
    case 'usage': {
      arity('usage', rest, 0, 1)
      const c = rest[0] ? requireCenter(ctx.state, rest[0]) : ctx.state.client
      const base = { centerId: c.id ?? null, name: centerName(c) }
      const data = c.usage
      if (data === undefined)
        return { ...base, status: 'unavailable', note: '尚未收到本机用量。', periods: [] }
      if (data === 'off') return { ...base, status: 'off', note: '中心已关闭用量统计。', periods: [] }
      if (data === 'error')
        return { ...base, status: 'error', note: '暂时无法读取本机用量。', periods: [] }
      return {
        ...base,
        status: 'ok',
        periods: usagePeriods.map(({ value, label }) => {
          const span = data[value]
          return {
            period: value,
            label,
            turns: span.turns,
            tokens: span.tokens,
            reported: span.reported,
            cached: span.cached,
            output: span.output,
            blocked: span.blocked,
            usd: span.priced ? usd(span.nanoUsd) : null,
            models: span.models.map((m) => ({
              agent: agentNames[m.agent],
              model: m.model,
              effort: m.effort,
              turns: m.turns,
              tokens: m.tokens,
              usd: m.priced ? usd(m.nanoUsd) : null
            }))
          }
        })
      }
    }
    case 'sessions': {
      arity('sessions', rest, 0)
      return {
        sessions: ctx.state.sessions.map((s) => ({
          id: s.id,
          agent: agentNames[s.agent],
          model: s.model,
          label: s.label ?? null,
          effort: s.effort ?? null,
          status: s.status,
          center: s.center ?? null,
          centerId: s.centerId ?? null,
          project: s.project,
          fullAccess: s.fullAccess,
          ...(s.access && { access: s.access }),
          waitingApproval: !!s.approval,
          waitSeconds: s.waitSeconds ?? null,
          ...(s.compaction
            ? {
                compaction: {
                  elapsedSeconds: s.compaction.elapsedSeconds,
                  ...(s.compaction.timeoutSeconds !== undefined && {
                    timeoutSeconds: s.compaction.timeoutSeconds
                  })
                }
              }
            : {}),
          ...(s.responseWait
            ? {
                responseWait: {
                  phase: s.responseWait.phase,
                  elapsedSeconds: s.responseWait.elapsedSeconds,
                  ...(s.responseWait.attempt !== undefined ? { attempt: s.responseWait.attempt } : {}),
                  ...(s.responseWait.maxAttempts !== undefined
                    ? { maxAttempts: s.responseWait.maxAttempts }
                    : {})
                }
              }
            : {})
        }))
      }
    }
    case 'approval': {
      arity('approval', rest, 1)
      const session = ctx.state.sessions.find((s) => s.id === rest[0])
      if (!session) fail('没有找到该会话，请用 work sessions 核对编号。')
      const ask = session.approval
      if (!ask) fail('该会话当前没有待确认的审批。')
      // 审批目录属于本机项目，只显示项目名，不输出完整路径。
      return {
        session: session.id,
        center: session.center ?? null,
        project: session.project,
        approval: {
          id: ask.id,
          kind: ask.kind === 'edit' ? 'edit' : 'command',
          command: ask.command,
          reason: ask.reason
        }
      }
    }
    case 'approve':
    case 'approve-session':
    case 'reject': {
      const grant = verb === 'approve-session'
      arity(verb, rest, grant ? 2 : 1)
      const session = ctx.state.sessions.find((s) => s.approval?.id === rest[0])
      if (!session?.approval) fail('该审批已失效或不存在，请用 work approval 核对编号。')
      if (grant && (rest[1] !== 'confirm' || session.access !== 'ask'))
        fail('请核对会话权限并显式确认开启。')
      const accept = verb !== 'reject'
      await run(ctx, {
        type: 'approve',
        id: session.approval.id,
        accept,
        via: 'control',
        ...(grant && { scope: 'session' as const })
      })
      return {
        id: session.approval.id,
        accepted: accept,
        ...(grant && { access: 'session' }),
        session: session.id,
        project: session.project
      }
    }
    case 'session-access': {
      const [mode, id, confirmation] = rest
      arity(verb, rest, mode === 'on' ? 3 : 2)
      if (mode !== 'off' && (mode !== 'on' || confirmation !== 'confirm'))
        fail('完全访问允许联网和改动项目外文件，请显式确认开启。')
      const session = ctx.state.sessions.find((s) => s.id === id)
      if (!session || session.access !== (mode === 'on' ? 'ask' : 'session'))
        fail('请用 work sessions 核对会话和权限范围。')
      const next = await run(ctx, { type: 'setSessionAccess', id, fullAccess: mode === 'on' })
      const view = next.sessions.find((s) => s.id === id)
      return { id, access: view?.access ?? 'ask', fullAccess: view?.fullAccess ?? false, ended: !view }
    }
    case 'cancel': {
      arity('cancel', rest, 1)
      const session = ctx.state.sessions.find((s) => s.id === rest[0])
      if (!session) fail('没有找到该会话，请用 work sessions 核对编号。')
      await run(ctx, { type: 'cancel', id: session.id })
      return { cancelled: true, id: session.id, project: session.project }
    }
    case 'clear-history': {
      arity('clear-history', rest, 1)
      if (rest[0] !== 'confirm') fail('清除聊天记录不可恢复，请输入 work clear-history confirm 确认。')
      const next = await run(ctx, { type: 'clearHistory' })
      return { cleared: true, remainingChats: next.client.chats ?? 0 }
    }
    case 'keep-command': {
      arity('keep-command', rest, 1)
      const target = rest[0] as NativeCommand
      if (!['codex', 'antigravity', 'cursor', 'pi'].includes(target))
        fail('请指定 codex、antigravity、cursor 或 pi。')
      if (ctx.state.nativeCommands?.[target] !== 'changed')
        fail('该启动命令没有被手动修改，无需保留现值。')
      await run(ctx, { type: 'keepCommand', target })
      return { kept: target }
    }
    case 'project': {
      arity('project', rest, 0)
      const { workspace, native, client } = ctx.state
      return {
        workspace: workspace ? { id: workspace.id, name: workspace.name } : null,
        center: native.grantId ? { id: client.id ?? null, name: centerName(client) } : null,
        grantId: native.grantId ?? null,
        fullAccess: native.fullAccess,
        providers: native.providers ?? []
      }
    }
    case 'full-access': {
      arity('full-access', rest, 2)
      const [mode, grantId] = rest
      if (mode !== 'on' && mode !== 'off') fail('请用 on 或 off 指定完全访问。')
      const { native, workspace } = ctx.state
      if (!native.grantId) fail('当前项目还没有授权标识，请确认已连接中心并在项目目录中打开 Pi Chat。')
      if (grantId !== native.grantId) fail('授权标识与当前项目不一致，请用 work project 核对。')
      if (mode === 'off' && !native.fullAccess) fail('当前项目的完全访问已是关闭状态。')
      const next = await run(ctx, { type: 'setFullAccess', fullAccess: mode === 'on', grantId })
      return {
        grantId: next.native.grantId ?? null,
        fullAccess: next.native.fullAccess,
        project: workspace?.name ?? null
      }
    }
    default:
      fail('未知的 work 命令。可用命令：\n' + WORK_HELP)
  }
}
