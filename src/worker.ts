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

function statusText(s: State) {
  if (s.chat.approval) return '等待审批'
  if (s.client.configuring) return '同步中心模型'
  if (
    s.native.status === 'armed' &&
    s.native.providers?.length &&
    s.native.providers.every((id) => s.nativeCommands?.[id] === 'changed')
  )
    return '中心未接入'
  if (s.native.status === 'armed') return s.native.fullAccess ? '中心就绪 · 完全访问' : '中心就绪'
  if (s.native.status === 'active') {
    const service = s.native.agy
      ? 'Antigravity'
      : s.native.agent === 'pi'
        ? 'Pi'
        : s.native.agent === 'cursor'
          ? 'Cursor'
          : 'Codex'
    return '中心 · ' + service + (s.chat.fullAccess ? ' · 完全访问' : '')
  }
  if (s.host.pending.length) return '配对待确认'
  if (s.client.status === 'online') return '中心未接入'
  if (s.host.running) return '设备中心在线'
  if (s.runtime.status === 'error') return '执行器准备失败'
  if (s.runtime.status === 'downloading') return '正在下载 Codex'
  if (s.runtime.status === 'verifying') return '正在校验 Codex'
  return '设备桥'
}

let current: Controller | undefined

export default async function activate(orca: OrcaWorkerApi) {
  let previous = ''
  const pluginDir = dirname(fileURLToPath(import.meta.url))
  const services: Services = {
    directChat: true,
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
      const text = statusText(s)
      if (text === previous) return
      previous = text
      void orca.host
        .call('statusBar.update', {
          id: 'bridge',
          text,
          tone:
            (s.native.status === 'armed' && s.native.fullAccess) ||
            text === '中心未接入' ||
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
