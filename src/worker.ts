import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installUpdate } from './update/installer.ts'
import { disabledByOrca } from './native/command-setup.ts'
import { localCommands } from './native/orca-commands.ts'
import type { OrcaWorkerApi } from 'orca/worker'
import { Controller, type Services } from './core/controller.ts'
import { usageFile } from './core/usage-store.ts'
import { prepareRuntime } from './core/runtime.ts'
import { discoverCursorProfiles } from './agents/cursor-profiles.ts'
import { discoverPiProfiles } from './agents/pi-profiles.ts'
import { readOrcaAccounts } from './native/orca-accounts.ts'
import type { State } from './protocol.ts'

let current: Controller | undefined

export default async function activate(orca: OrcaWorkerApi) {
  let previous = ''
  const pluginDir = dirname(fileURLToPath(import.meta.url))
  const services: Services = {
    usageFile: usageFile(pluginDir),
    prepare: prepareRuntime,
    readAccounts: readOrcaAccounts,
    profiles: { cursor: discoverCursorProfiles, pi: discoverPiProfiles },
    installUpdate,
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
      if (!context?.workspaceId) return null
      const { workspaces } = await orca.host.call('workspace.list')
      const w = workspaces.find((item) => item.id === context.workspaceId)
      if (!w || (w.hostId && w.hostId !== 'local') || /^[\\/]{2}/.test(w.path)) return null
      return { id: w.id, path: w.path, name: w.name }
    },
    notify: (s: State) => {
      orca.panels.post('bridge.changed', s)
      const text = s.chat.approval
        ? '等待审批'
        : s.native.status === 'armed'
          ? s.native.automatic
            ? s.native.fullAccess
              ? '自动接入 · 完全访问'
              : '原生 Chat · 自动接入'
            : '原生 Chat 待接入'
          : s.native.status === 'active'
            ? s.chat.fullAccess
              ? '原生 Chat · 完全访问'
              : '原生 Chat 已接入'
            : s.chat.fullAccess
              ? s.chat.status === 'busy'
                ? '完全访问 · 工作中'
                : '设备桥 · 完全访问'
              : s.host.pending.length
                ? '配对待确认'
                : s.chat.status === 'busy'
                  ? (s.chat.agent === 'cursor' ? 'Cursor' : s.chat.agent === 'pi' ? 'Pi' : 'Codex') +
                    ' 工作中'
                  : s.client.status === 'online'
                    ? '设备桥已连接'
                    : s.host.running
                      ? '设备中心在线'
                      : s.runtime.status === 'error'
                        ? '执行器准备失败'
                        : s.runtime.status === 'downloading'
                          ? '正在下载 Codex'
                          : s.runtime.status === 'verifying'
                            ? '正在校验 Codex'
                            : '设备桥'
      if (text === previous) return
      previous = text
      void orca.host
        .call('statusBar.update', {
          id: 'bridge',
          text,
          tone:
            s.native.status === 'armed' ||
            s.chat.fullAccess ||
            s.chat.approval ||
            s.host.pending.length ||
            s.runtime.status === 'error'
              ? 'warning'
              : s.client.status === 'online' || s.host.running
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
}
export async function deactivate() {
  const c = current
  current = undefined
  await c?.shutdown()
}
