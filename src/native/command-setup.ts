import type { NativeCommand, NativeCommands } from '../protocol.ts'
import type { SecretStore } from '../core/transport.ts'
import { type CommandSettings, validCommand } from './orca-commands.ts'

const names: NativeCommand[] = ['codex', 'antigravity']
const key = (agent: NativeCommand) => 'bridge-command-' + agent
const conflict = () =>
  Error('Orca 的 Command 已在其他地方修改，未覆盖。请核对设置，填回设备桥命令或原值后再恢复。')
const backupError = () => Error('无法安全读取或保存原命令，请检查本机插件密钥存储。')
const unavailable = () => Error('无法确认 Orca 的命令设置。请检查本机 Orca 或使用手动配置。')
type Backup = { version: 1; agent: NativeCommand; original: string; applied: string }
type Plan = {
  agent: NativeCommand
  original: string
  applied: string
  saved: Backup | null
  attempted: boolean
}

function launcher(value: unknown, agent: NativeCommand) {
  const suffix = agent === 'codex' ? ' --orca-workspace' : ' --orca-antigravity'
  return (
    validCommand(value) && value.endsWith(suffix) && /^"[^"\r\n]+"$/.test(value.slice(0, -suffix.length))
  )
}
async function backup(store: SecretStore, agent: NativeCommand): Promise<Backup | null> {
  try {
    const raw = await store.get(key(agent))
    if (raw === null) return null
    const item = JSON.parse(raw)
    if (
      item?.version !== 1 ||
      item.agent !== agent ||
      !validCommand(item.original) ||
      !launcher(item.applied, agent) ||
      item.original === item.applied
    )
      throw backupError()
    return item
  } catch {
    throw backupError()
  }
}
async function save(store: SecretStore, agent: NativeCommand, record: Backup | null) {
  try {
    if (record) await store.set(key(agent), JSON.stringify(record))
    else await store.delete(key(agent))
    const check = await backup(store, agent)
    if (check?.applied !== record?.applied || check?.original !== record?.original) throw backupError()
  } catch {
    throw backupError()
  }
}
export async function savedCommands(store: SecretStore): Promise<NativeCommands> {
  const status: NativeCommands = {}
  for (const agent of names) if (await backup(store, agent)) status[agent] = 'managed'
  return status
}
async function read(settings: CommandSettings) {
  try {
    const values = await settings.read()
    if (!names.every((agent) => validCommand(values[agent]))) throw unavailable()
    return values
  } catch {
    throw unavailable()
  }
}

// 写前备份到本机插件的密钥存储。只在能核实当前值仍是本次写入时回滚。
async function undo(settings: CommandSettings, store: SecretStore, plans: Plan[]) {
  let complete = true
  for (const { agent, original, applied, saved, attempted } of plans.reverse()) {
    try {
      if (attempted) {
        const now = (await read(settings))[agent]
        if (now === applied) await settings.write(agent, original)
        if ((await read(settings))[agent] !== original) throw conflict()
      }
      await save(store, agent, saved)
    } catch {
      complete = false
    }
  }
  return complete
}
export async function configureCommands(
  settings: CommandSettings,
  store: SecretStore,
  command: string,
  target: NativeCommand | 'both'
): Promise<NativeCommands> {
  if ((target !== 'both' && !names.includes(target)) || !launcher(command, 'codex'))
    throw Error('无效的本机启动器或服务。')
  const result: NativeCommands = {}
  const plans: Plan[] = []
  const current = await read(settings)
  for (const agent of names) {
    if (target !== 'both' && agent !== target) continue
    const saved = await backup(store, agent)
    const original = current[agent]
    const applied =
      agent === 'codex' ? command : command.replace(/ --orca-workspace$/, ' --orca-antigravity')
    if (saved && original !== saved.applied) throw conflict()
    if (original === applied) {
      result[agent] = saved ? 'managed' : 'existing'
      continue
    }
    result[agent] = 'managed'
    plans.push({ agent, original, applied, saved, attempted: false })
  }
  const staged: Plan[] = []
  let phase: 'backup' | 'conflict' | 'apply' = 'backup'
  try {
    for (const plan of plans) {
      staged.push(plan)
      const { agent, applied, original, saved } = plan
      await save(store, agent, { version: 1, agent, applied, original: saved?.original ?? original })
    }
    phase = 'apply'
    for (const plan of plans) {
      const { agent, applied, original } = plan
      if ((await read(settings))[agent] !== original) {
        phase = 'conflict'
        throw conflict()
      }
      plan.attempted = true
      await settings.write(agent, applied)
    }
    if (plans.length) {
      const after = await read(settings)
      if (plans.some((p) => after[p.agent] !== p.applied)) throw unavailable()
    }
    return result
  } catch {
    if (!(await undo(settings, store, staged)))
      throw Error('未能确认全部命令已恢复。请检查 Orca 设置，使用保留的备份恢复原值。')
    if (phase === 'backup') throw backupError()
    if (phase === 'conflict') throw conflict()
    throw unavailable()
  }
}
export async function restoreCommand(
  settings: CommandSettings,
  store: SecretStore,
  agent: NativeCommand
): Promise<void> {
  if (!names.includes(agent)) throw Error('未知的本机命令。')
  const saved = await backup(store, agent)
  if (!saved) throw Error('没有该命令的原值备份，未修改设置。')
  const now = (await read(settings))[agent]
  if (now !== saved.original) {
    if (now !== saved.applied) throw conflict()
    try {
      await settings.write(agent, saved.original)
      if ((await read(settings))[agent] !== saved.original) throw unavailable()
    } catch {
      throw Error('无法确认已恢复原命令，备份仍保留，请核对 Orca 设置。')
    }
  }
  await save(store, agent, null)
}
