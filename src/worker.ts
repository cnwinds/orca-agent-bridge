import { agentNames } from './protocol.ts'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installUpdate, updateSource } from './update/installer.ts'
import { disabledByOrca } from './native/command-setup.ts'
import { localCommands } from './native/orca-commands.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { Controller, type Services } from './core/controller.ts'
import { usageFile } from './core/usage-store.ts'
import { discoverCursorProfiles } from './agents/cursor-profiles.ts'
import { discoverPiProfiles } from './agents/pi-profiles.ts'
import { readOrcaAccounts } from './native/orca-accounts.ts'
import type { State } from './protocol.ts'
import { attachControl } from './control/channel.ts'
import { createDispatch } from './control/dispatch.ts'

const waiting = (s: State) => s.sessions.some((session) => session.approval)
const unrestricted = (s: State) =>
  s.sessions.length
    ? s.sessions.some((v) => v.fullAccess || v.access === 'session' || v.access === 'project')
    : s.native.fullAccess

function statusText(s: State) {
  const { sessions, native } = s
  if (waiting(s)) return '等待审批'
  const suffix = unrestricted(s) ? ' · 完全访问' : ''
  if (sessions.some((s) => s.compaction)) return '正在压缩上下文' + suffix
  if (sessions.length)
    return (
      '中心 · ' +
      (sessions.length === 1 ? agentNames[sessions[0].agent] : sessions.length + ' 个会话') +
      suffix
    )
  if (s.client.configuring) return '同步中心模型'
  if (s.nativeCommands?.pi === 'changed') return '中心未接入'
  if (native.status === 'armed') return '中心就绪' + suffix
  if (s.centers.some((c) => c.ready)) return '中心就绪'
  if (s.host.pending.length) return '配对待确认'
  if (s.centers.some((c) => c.status === 'online')) return '中心未接入'
  if (s.host.running) return '设备中心在线'
  if (s.runtime.status === 'error') return '执行器准备失败'
  if (s.runtime.status === 'downloading') return '正在下载 Codex'
  if (s.runtime.status === 'verifying') return '正在校验 Codex'
  return '设备桥'
}

let current: Controller | undefined
let stopControl: (() => void) | undefined

export default async function activate(orca: OrcaWorkerApi) {
  let previous = ''
  let selectedProject = ''
  const pluginDir = dirname(fileURLToPath(import.meta.url))
  // 执行器只能在本机目录工作，不列出远程主机和网络路径上的项目。
  const projects = async () => {
    const { workspaces } = await orca.host.call('workspace.list')
    return workspaces
      .filter((w) => (!w.hostId || w.hostId === 'local') && !/^[\\/]{2}/.test(w.path))
      .map(({ id, path, name }) => ({ id, path, name }))
  }
  const services: Services = {
    usageFile: usageFile(pluginDir),
    threadsFile: join(dirname(usageFile(pluginDir)), 'threads.json'),
    cli: {
      load: () => orca.storage.get('cli-environment'),
      save: (state) => orca.storage.set('cli-environment', state)
    },
    readAccounts: readOrcaAccounts,
    profiles: { cursor: discoverCursorProfiles, pi: discoverPiProfiles },
    installUpdate,
    updateSource,
    commandSettings: (timeout) => localCommands(process.env.ORCA_USER_DATA_PATH || '', timeout),
    isDisabled: () => disabledByOrca(() => orca.storage.get('preferences'), pluginDir),
    secrets: orca.secrets,
    getPrefs: async () => {
      const p = await orca.storage.get('preferences')
      return p && typeof p === 'object' && !Array.isArray(p) ? p : {}
    },
    save: (p) => orca.storage.set('preferences', p),
    focus: async () => {
      const context = await orca.host.call('workspace.readContext')
      // 无窗口宿主可能没有当前项目。命令行只能选择 Orca 登记的本机项目。
      const id = context?.workspaceId || selectedProject
      if (!id) return null
      return (await projects()).find((w) => w.id === id) ?? null
    },
    projects,
    notify: (s: State) => {
      orca.panels.post('bridge.changed', s)
      const text = statusText(s)
      if (text === previous) return
      previous = text
      void orca.host
        .call('statusBar.update', {
          id: 'bridge',
          text,
          tone:
            unrestricted(s) ||
            text === '中心未接入' ||
            waiting(s) ||
            s.host.pending.length ||
            s.runtime.status === 'error'
              ? 'warning'
              : s.centers.some((c) => c.status === 'online') || s.host.running
                ? 'success'
                : 'neutral'
        })
        .catch(() => {})
    }
  }
  const c = (current = new Controller({ binary: '', pluginDir }, services))
  await c.init('')
  orca.events.on('workspace.changed', ({ context }) => c.workspaceChanged(context?.workspaceId))
  orca.panels.handle('bridge.state', async () => {
    await c.focus()
    return c.snapshot()
  })
  orca.panels.handle('bridge.discoverPools', () => c.discoverPools())
  orca.panels.handle('bridge.act', (a) => c.act(a))
  const profile = process.env.ORCA_USER_DATA_PATH
  // 预览和插件测试不得接管已安装插件的管理入口。
  if (!profile || relative(join(profile, 'plugins'), dirname(dirname(pluginDir))) !== '') return
  try {
    const stop = await attachControl(
      profile,
      createDispatch({
        controller: c,
        projects,
        selectProject: (id) => {
          selectedProject = id
        }
      })
    )
    if (current === c) stopControl = stop
    else stop?.()
  } catch {
    console.warn('命令行管理未启用，请检查配置目录权限。')
  }
}
export async function deactivate() {
  stopControl?.()
  stopControl = undefined
  const c = current
  current = undefined
  await c?.shutdown()
}
