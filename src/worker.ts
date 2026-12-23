import type { OrcaWorkerApi } from 'orca/worker'
import { Controller, type Services } from './core/controller.ts'
import { probeCodex } from './core/platform.ts'
import type { State } from './protocol.ts'

let current: Controller | undefined

export default async function activate(orca: OrcaWorkerApi) {
  let previous = ''
  const services: Services = {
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
        : s.host.pending.length
          ? '配对待确认'
          : s.chat.status === 'busy'
            ? 'Codex 工作中'
            : s.client.status === 'online'
              ? '设备桥已连接'
              : s.host.running
                ? '设备中心在线'
                : '设备桥'
      if (text === previous) return
      previous = text
      void orca.host
        .call('statusBar.update', {
          id: 'bridge',
          text,
          tone:
            s.chat.approval || s.host.pending.length
              ? 'warning'
              : s.client.status === 'online' || s.host.running
                ? 'success'
                : 'neutral'
        })
        .catch(() => {})
    }
  }
  const info = await probeCodex().catch((e) => ({ binary: '', version: e.message as string }))
  const c = (current = new Controller({ binary: info.binary }, services))
  await c.init(info.version)
  orca.events.on('workspace.changed', () => c.focus())
  orca.panels.handle('bridge.state', async () => {
    await c.focus()
    return c.snapshot()
  })
  orca.panels.handle('bridge.act', (a) => c.act(a))
}
export async function deactivate() {
  const c = current
  current = undefined
  await c?.shutdown()
}
