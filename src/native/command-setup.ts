import { lstatSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { NativeCommand, NativeCommands } from '../protocol.ts'
import type { SecretStore } from '../core/transport.ts'
import {
  type CommandSettings,
  type Overrides,
  nativeCommandNames as names,
  validCommand
} from './orca-commands.ts'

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

const flags: Record<NativeCommand, string> = {
  codex: ' --orca-workspace',
  antigravity: ' --orca-antigravity',
  pi: ' --orca-pi',
  cursor: ' --orca-cursor'
}
function launcher(value: unknown, agent: NativeCommand) {
  const suffix = flags[agent]
  return (
    validCommand(value) && value.endsWith(suffix) && /^"[^"\r\n]+"$/.test(value.slice(0, -suffix.length))
  )
}
function decode(raw: string | null, agent: NativeCommand): Backup | null {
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
}
async function backup(store: SecretStore, agent: NativeCommand): Promise<Backup | null> {
  try {
    return decode(await store.get(key(agent)), agent)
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
    return await settings.read(true)
  } catch {
    throw unavailable()
  }
}
function valueOf(values: Overrides, agent: NativeCommand) {
  const value = values?.[agent]
  if (!validCommand(value)) throw unavailable()
  return value
}

// 写前备份到本机插件的密钥存储。只在能核实当前值仍是本次写入时回滚。
async function undo(settings: CommandSettings, store: SecretStore, plans: Plan[]) {
  let complete = true
  for (const { agent, original, applied, saved, attempted } of plans.reverse()) {
    try {
      if (attempted) {
        const now = valueOf(await read(settings), agent)
        if (now === applied) await settings.write(agent, original)
        if (valueOf(await read(settings), agent) !== original) throw conflict()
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
  target: NativeCommand | 'both' | NativeCommand[]
): Promise<NativeCommands> {
  // 旧版 both 只代表 Codex 和 Antigravity，不能因为新增智能体就扩大修改范围。
  const agents: NativeCommand[] = Array.isArray(target)
    ? target
    : target === 'both'
      ? ['codex', 'antigravity']
      : [target]
  return applyCommands(settings, store, command, agents, false)
}

export async function syncCommands(
  settings: CommandSettings,
  store: SecretStore,
  command: string,
  agents: NativeCommand[]
): Promise<NativeCommands> {
  return applyCommands(settings, store, command, agents, true)
}

async function applyCommands(
  settings: CommandSettings,
  store: SecretStore,
  command: string,
  agents: NativeCommand[],
  sync: boolean
): Promise<NativeCommands> {
  if (
    !Array.isArray(agents) ||
    (!sync && !agents.length) ||
    agents.length > names.length ||
    new Set(agents).size !== agents.length ||
    !Array.from(agents).every((agent) => names.includes(agent)) ||
    !launcher(command, 'codex')
  )
    throw Error('无效的本机启动器或服务。')
  const selected = new Set(agents)
  const result: NativeCommands = {}
  const plans: Plan[] = []
  // 先还原已撤销的入口。新增入口写失败时也不能重新接管已经撤销的项。
  if (sync) {
    let failed = false
    for (const agent of names) {
      if (selected.has(agent)) continue
      try {
        const saved = await backup(store, agent)
        if (!saved) continue
        const current = valueOf(await read(settings), agent)
        if (current !== saved.applied && current !== saved.original) {
          result[agent] = 'changed'
          continue
        }
        await restoreValue(settings, saved)
        await save(store, agent, null)
      } catch {
        failed = true
      }
    }
    if (failed) throw Error('部分已撤销的启动设置未能恢复。请检查 Orca 设置和本机密钥存储。')
    if (!selected.size) return result
  }
  const current = await read(settings)
  for (const agent of names) {
    if (!selected.has(agent)) continue
    const saved = await backup(store, agent)
    const original = valueOf(current, agent)
    const applied = command.slice(0, -flags.codex.length) + flags[agent]
    if (saved && original !== saved.applied) {
      if (!sync) throw conflict()
      result[agent] = 'changed'
      continue
    }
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
      if (valueOf(await read(settings), agent) !== original) {
        phase = 'conflict'
        throw conflict()
      }
      plan.attempted = true
      await settings.write(agent, applied)
    }
    if (plans.length) {
      const after = await read(settings)
      if (plans.some((p) => valueOf(after, p.agent) !== p.applied)) throw unavailable()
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
  await restoreValue(settings, saved)
  await save(store, agent, null)
}

async function restoreValue(settings: CommandSettings, saved: Backup) {
  const agent = saved.agent
  const now = valueOf(await read(settings), agent)
  if (now !== saved.original) {
    if (now !== saved.applied) throw conflict()
    try {
      await settings.write(agent, saved.original)
      if (valueOf(await read(settings), agent) !== saved.original) throw unavailable()
    } catch {
      throw Error('无法确认已恢复原命令，备份仍保留，请核对 Orca 设置。')
    }
  }
}

// 停用后 Orca 可能已收回密钥存储访问权。只缓存本机已配置入口的备份，
// 不把原命令放入偏好、面板状态、日志或其他文件。
export class CommandBackups implements SecretStore {
  #store: SecretStore
  #cache = new Map<NativeCommand, Backup>()
  constructor(store: SecretStore) {
    this.#store = store
  }
  private agent(name: string) {
    const agent = names.find((a) => key(a) === name)
    if (!agent) throw backupError()
    return agent
  }
  async get(name: string) {
    const agent = this.agent(name)
    const raw = await this.#store.get(name)
    this.#cache.delete(agent)
    const value = decode(raw, agent)
    if (value) this.#cache.set(agent, value)
    return raw
  }
  async set(name: string, value: string) {
    this.agent(name)
    // save() 在写入 Command 前要通过 get 回读并校验。
    await this.#store.set(name, value)
  }
  async delete(name: string) {
    const agent = this.agent(name)
    await this.#store.delete(name)
    this.#cache.delete(agent)
  }

  // 停用时不能删密钥。再次激活先核对实际配置，原值已恢复才清理对应备份。
  async load(open: () => CommandSettings): Promise<NativeCommands> {
    const status: NativeCommands = {}
    let failed = false
    for (const agent of names) {
      try {
        const saved = await backup(this, agent)
        if (!saved) continue
        const current = valueOf(await read(open()), agent)
        if (current === saved.original) await save(this, agent, null)
        else status[agent] = current === saved.applied ? 'managed' : 'changed'
      } catch {
        failed = true
      }
    }
    if (failed) throw Error('部分启动设置或备份无法核对，请检查 Orca 设置和本机密钥存储。')
    return status
  }

  get pending() {
    return this.#cache.size > 0
  }

  // 用户主动断开时仍能访问密钥。逐项回读原备份，成功一项就清理一项。
  async onDisconnect(open: () => CommandSettings) {
    let failed = false
    // 回读会更新缓存，先固定本次要处理的入口。
    for (const agent of [...this.#cache.keys()]) {
      try {
        await restoreCommand(open(), this, agent)
      } catch {
        failed = true
      }
    }
    return !failed
  }

  async onDisable(open: () => CommandSettings) {
    for (const saved of [...this.#cache.values()]) {
      try {
        await restoreValue(open(), saved)
      } catch {
        // 一项失败不阻塞另一项。保留备份，重新启用后仍可核对和手动恢复。
      }
    }
  }
}

// Orca 1.4 的 deactivate 没有停止原因。停用和升级都会收回旧 Worker 权限，
// 但升级时 current 已切到新包。只在原包仍是当前版本、且授权已收回时恢复。
export async function disabledByOrca(
  probe: () => Promise<unknown>,
  pluginDir: string
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 300)
      }),
      probe()
    ])
    return false
  } catch (e) {
    if (typeof e !== 'object' || !e || !('code' in e) || e.code !== 'consent_required') return false
    try {
      const hash = basename(pluginDir)
      if (!/^[a-f0-9]{64}$/.test(hash)) return false
      const pointer = join(dirname(pluginDir), 'current')
      const stat = lstatSync(pointer)
      return stat.isFile() && stat.size <= 128 && readFileSync(pointer, 'utf8').trim() === hash
    } catch {
      return false
    }
  } finally {
    clearTimeout(timer)
  }
}
