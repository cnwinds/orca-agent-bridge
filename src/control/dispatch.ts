import { createHash } from 'node:crypto'
import { providerIds, type State, type DiagnosticQuery } from '../protocol.ts'
import type { Controller } from '../core/controller.ts'
import type { Workspace } from '../core/sessions.ts'
import type { Dispatch } from './channel.ts'
import { CommandError, safeError, type Context } from './common.ts'
import { groupSelector, hostCommand } from './host.ts'
import { workCommand } from './work.ts'

type ControlHost = {
  controller: Pick<Controller, 'act' | 'snapshot' | 'focus' | 'workModels'> &
    Partial<Pick<Controller, 'upgradeStatus' | 'upgradeGuard'>>
  projects: () => Promise<Workspace[]>
  selectProject: (id: string) => void
}

// Orca 部分工作区的原始编号包含绝对路径。管理命令只展示可以回传的本地编号。
const projectId = (id: string) => 'project-' + createHash('sha256').update(id).digest('hex').slice(0, 24)

function status(s: State, activity?: ReturnType<Controller['upgradeStatus']>) {
  const {
    running,
    address,
    addresses,
    interfaces,
    listening,
    port,
    autoStart,
    autoUpdate,
    devices,
    pending
  } = s.host
  return {
    version: s.updates.current,
    name: s.name,
    host: {
      running,
      address,
      addresses: [...(addresses ?? [])],
      interfaces: (interfaces ?? []).map(({ name, address }) => ({ name, address })),
      listening: [...(listening ?? [])],
      port,
      autoStart,
      autoUpdate,
      ...(activity && { sessions: activity.sessions, busy: activity.busy, draining: activity.draining }),
      devices: devices.length,
      pending: pending.length
    },
    work: {
      selected: s.client.id,
      centers: s.centers.length,
      online: s.centers.filter((c) => c.status === 'online').length,
      sessions: s.sessions.length,
      approvals: s.sessions.filter((r) => r.approval).length,
      commands: s.nativeCommands,
      native: s.native.status
    },
    update: s.updates.status,
    ...(s.error && { error: safeError(s.error) })
  }
}

async function pool(ctx: Context, args: string[]) {
  const [agent, choice] = args
  if (args.length > 2 || !['codex', 'pi', 'cursor'].includes(agent))
    throw new CommandError('用法 pool codex|pi|cursor [off|编号,编号]')
  const profile = agent === 'pi' || agent === 'cursor' ? agent : undefined
  const enabled = choice !== 'off'
  const ids = enabled && choice ? choice.split(',') : []
  if (choice !== undefined && enabled && (!ids.length || !ids.every((id) => /^[a-f0-9]{64}$/.test(id))))
    throw new CommandError('请使用 pool 列出的登录编号。')
  const result = await ctx.act(
    choice === undefined
      ? profile
        ? { type: 'loadProfiles', agent: profile }
        : { type: 'loadCodexAccounts' }
      : profile
        ? { type: 'setProfilePool', agent: profile, enabled, ids }
        : { type: 'setCodexPool', enabled, ids }
  )
  const p = profile ? result.host.profilePools[profile] : result.host.codexPool
  if (p.error && choice === undefined) throw new CommandError(safeError(p.error))
  return {
    enabled: p.enabled,
    ids: p.ids,
    accounts: p.accounts?.map(({ id, busy, limited, unavailable, weekly, session }) => ({
      id,
      busy,
      limited,
      unavailable,
      weekly,
      session
    }))
  }
}

async function runtime(ctx: Context, args: string[]) {
  const [op, id, policy] = args
  if (!ctx.state.cli) throw new CommandError('当前插件不支持运行环境管理。')
  if (!args.length || (args.length === 1 && op === 'list')) return ctx.state.cli
  if (args.length === 1 && op === 'refresh') return (await ctx.act({ type: 'cliRefresh' })).cli
  const item = ctx.state.cli.items.find((row) => row.id === id)
  if (!item) throw new CommandError('请用 runtime list 核对程序编号。')
  if (op === 'show' && args.length === 2) return item
  let result: State
  if (
    op === 'policy' &&
    args.length === 3 &&
    (policy === 'stable' || policy === 'pinned' || policy === 'beta')
  ) {
    result = await ctx.act({ type: 'cliPolicy', id: item.id, policy })
  } else if (
    args.length === 2 &&
    (op === 'check' || op === 'prepare' || op === 'cancel' || op === 'login' || op === 'rollback')
  ) {
    if (item.manual && op !== 'check' && op !== 'login')
      throw new CommandError('此程序需手动安装，只支持检查和登录引导。')
    result = await ctx.act({ type: 'cliAction', id: item.id, op })
  } else throw new CommandError('运行环境命令或参数无效，请查看帮助。')
  return result.cli?.items.find((row) => row.id === id)
}

async function diagnostics(ctx: Context, args: string[]) {
  if (args.length === 2 && args[0] === 'clear' && args[1] === 'confirm') {
    await ctx.act({ type: 'clearDiagnostics' })
    return { cleared: true }
  }
  const query: DiagnosticQuery = {}
  for (const arg of args) {
    const m = /^(agent|ref|device|code|since|offset)=([A-Za-z0-9_-]{1,80})$/.exec(arg)
    if (!m || Object.hasOwn(query, m[1])) throw new CommandError('诊断筛选参数无效或重复。')
    const [, key, value] = m
    if (key === 'offset' || key === 'since') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new CommandError('请填写有效的时间或偏移量。')
      query[key] = Number(value)
    } else if (key === 'agent') {
      const provider = providerIds.find((id) => id === value)
      if (!provider) throw new CommandError('未知智能体。')
      query.agent = provider
    } else if (key === 'ref' || key === 'device' || key === 'code') query[key] = value
  }
  return (await ctx.act({ type: 'diagnostics', query })).diagnostics
}

export function createDispatch(host: ControlHost): Dispatch {
  const c = host.controller
  return async ({ args: [group, ...args], input }) => {
    const ctx: Context = {
      state: c.snapshot(),
      act: async (action) => {
        const result = await c.act(action)
        if (result.error) throw new CommandError(safeError(result.error))
        return result
      }
    }
    if (group === 'status' && !args.length) return status(ctx.state, c.upgradeStatus?.())
    if (group === 'refresh' && !args.length)
      return status(await ctx.act({ type: 'refresh' }), c.upgradeStatus?.())
    if (group === 'upgrade-guard' && args.length === 2) {
      const state = c.upgradeGuard?.(args[0], args[1])
      if (!state) throw new CommandError('中心无法取得升级保护，请核对运行版本和其他更新任务。')
      return state
    }
    if (group === 'runtime') return runtime(ctx, args)
    if (group === 'diagnostics') return diagnostics(ctx, args)
    if (group === 'pool') return pool(ctx, args)
    if (group === 'host') {
      if (args[0] === 'approve') {
        const grouped = args.length === 3 && groupSelector(args[2])
        if ((args.length !== 2 && !grouped) || !input || !/^[0-9]{6}$/.test(input))
          throw new CommandError('请从标准输入提供六位核对码。')
        args.push(input)
      }
      return hostCommand(ctx, args)
    }
    if (group === 'work') {
      if ((args[0] === 'models' || args[0] === 'projects') && args.length !== 1)
        throw new CommandError('列出模型或项目时不接受额外参数。')
      if (args[0] === 'models') return c.workModels()
      if (args[0] === 'projects')
        return (await host.projects()).map(({ id, name }) => ({ id: projectId(id), name }))
      if (args[0] === 'project' && args.length <= 2) {
        const id = args[1]
        if (id !== undefined) {
          const matches = (await host.projects()).filter((p) => projectId(p.id) === id)
          if (matches.length !== 1) throw new CommandError('请用 work projects 核对本机项目。')
          host.selectProject(matches[0].id)
        }
        try {
          await c.focus(true)
        } catch {
          if (id !== undefined) host.selectProject('')
          throw new CommandError('工作区正在变化，请用 work projects 核对项目后重试。')
        }
        ctx.state = c.snapshot()
        if (ctx.state.workspace)
          ctx.state.workspace = { ...ctx.state.workspace, id: projectId(ctx.state.workspace.id) }
        if (id !== undefined && ctx.state.workspace?.id !== id) {
          host.selectProject('')
          throw new CommandError('项目已变化或当前窗口正在使用其他项目。')
        }
        return workCommand(ctx, ['project'])
      }
      return workCommand(ctx, args, input)
    }
    throw new CommandError('未知命令或参数，请执行 orca --help。')
  }
}
