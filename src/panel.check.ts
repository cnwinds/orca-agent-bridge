import { defineCheck } from 'orca/testing'
import { initialState, type State } from './protocol'

const fresh = initialState()
fresh.version = 'codex-cli 0.177.4'
fresh.runtime = { ...fresh.runtime, status: 'ready', source: 'system' }
const downloading = initialState()
downloading.runtime = {
  status: 'downloading',
  source: 'managed',
  received: 2097152,
  total: 8388608,
  message: ''
}
const failed = initialState()
failed.runtime = { ...failed.runtime, status: 'error', message: '下载连接已中断。请检查网络连接。' }
const workstation = {
  ...fresh,
  runtime: { ...fresh.runtime, source: 'managed' as const },
  name: '工作电脑',
  version: '0.177.4',
  workspace: { id: 'local-check', name: '示例工作区', path: 'D:\\projects\\sample' },
  client: {
    ...fresh.client,
    status: 'online' as const,
    host: '我的设备',
    saved: true,
    agents: ['codex', 'pi', 'cursor', 'antigravity']
  }
} satisfies State
const configured: State = {
  ...workstation,
  nativeCommands: { codex: 'managed', antigravity: 'managed' },
  native: { ...fresh.native, command: '"C:\\Program Files\\Bridge\\launcher.exe" --orca-workspace' }
}
const server = {
  ...fresh,
  name: '个人中心',
  host: {
    ...fresh.host,
    running: true,
    address: '127.0.0.1',
    pending: [{ name: '演示工作机', id: 'p', code: '12 34 56' }]
  }
}
const deviceUpdates: State = {
  ...server,
  updates: { ...fresh.updates, current: '0.9.2' },
  host: {
    ...server.host,
    pending: [],
    devices: [
      {
        id: '34190682',
        name: '工作电脑',
        access: { codex: '*' },
        online: true,
        update: { version: '0.9.1', target: '0.9.2', phase: 'available', canUpdate: true, percent: 0 }
      },
      {
        id: '73820418',
        name: '笔记本',
        access: {},
        online: true,
        update: {
          version: '0.9.1',
          target: '0.9.2',
          phase: 'downloading',
          canUpdate: false,
          percent: 51
        }
      },
      {
        id: '93741205',
        name: '家用电脑',
        access: {},
        online: false,
        update: { version: '0.9.2', target: '0.9.2', phase: 'offline', canUpdate: false, percent: 0 }
      }
    ]
  }
}
const codexPool: State = {
  ...deviceUpdates,
  host: {
    ...deviceUpdates.host,
    codexPool: {
      enabled: true,
      ids: ['primary', 'weekly'],
      accounts: [
        {
          id: 'primary',
          label: '系统 · a***@mail.test',
          plan: 'Plus',
          session: 68,
          weekly: 41,
          busy: 2
        },
        { id: 'weekly', label: 'b***@mail.test', weekly: 0, busy: 0 },
        { id: 'other', label: 'c***@mail.test', busy: 0 },
        { id: 'limited', label: 'd***@mail.test', busy: 0, limited: true }
      ]
    }
  }
}
const nativeApproval = {
  chat: {
    ...fresh.chat,
    path: workstation.workspace.path,
    status: 'busy' as const,
    approval: {
      id: 'a',
      cwd: workstation.workspace.path,
      command: 'Get-Content README.md',
      reason: '只读操作'
    }
  }
}
const armed: State = {
  ...workstation,
  native: {
    ...fresh.native,
    command: '"C:\\Program Files\\Bridge\\launcher.exe"',
    path: workstation.workspace.path,
    expires: Date.now() + 300000,
    fullAccess: true,
    grantId: 'primary',
    providers: ['codex', 'cursor', 'pi'],
    status: 'armed' as const
  }
}
const active = {
  ...armed,
  ...nativeApproval,
  native: { ...armed.native, fullAccess: false, expires: 0, status: 'active' as const }
}
const blocked = {
  ...workstation,
  client: { ...workstation.client, status: 'offline' as const },
  native: { ...fresh.native, command: armed.native.command, blocked: workstation.workspace.path }
}
const connected: State = {
  ...deviceUpdates,
  host: {
    ...deviceUpdates.host,
    autoStart: true,
    devices: [
      {
        ...deviceUpdates.host.devices[0],
        access: { codex: '*', cursor: '*', pi: '*' },
        update: {
          version: '0.9.2',
          target: '0.9.2',
          phase: 'current',
          canUpdate: false,
          percent: 0
        }
      }
    ]
  }
}
export default defineCheck({
  nativeBlocked: { requests: { 'bridge.state': blocked } },
  nativeArmed: { requests: { 'bridge.state': armed } },
  automatic: {
    requests: {
      'bridge.state': {
        ...armed,
        client: { ...armed.client, agents: armed.native.providers },
        native: { ...armed.native, automatic: true, expires: 0 },
        remembered: { count: 1, all: true, current: true }
      }
    }
  },
  nativeApproval: { theme: 'light', requests: { 'bridge.state': active } },
  downloading: { requests: { 'bridge.state': downloading } },
  failed: { theme: 'light', requests: { 'bridge.state': failed } },
  unpaired: { requests: { 'bridge.state': fresh } },
  workstation: { theme: 'light', requests: { 'bridge.state': workstation } },
  configured: { requests: { 'bridge.state': configured } },
  unapproved: {
    requests: { 'bridge.state': { ...workstation, client: { ...workstation.client, agents: [] } } }
  },
  server: { requests: { 'bridge.state': server, 'bridge.discoverPools': server } },
  deviceUpdates: { requests: { 'bridge.state': deviceUpdates, 'bridge.discoverPools': deviceUpdates } },
  codexPool: {
    requests: { 'bridge.state': codexPool, 'bridge.discoverPools': codexPool, 'bridge.act': codexPool }
  },
  connected: { requests: { 'bridge.state': connected, 'bridge.discoverPools': connected } },
  nativeFullAccess: {
    requests: {
      'bridge.state': {
        ...active,
        native: { ...active.native, fullAccess: true },
        chat: { ...active.chat, fullAccess: true, approval: null }
      }
    }
  }
})
