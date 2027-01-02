import { defineCheck } from 'orca/testing'
import { initialState, type Device, type Session, type State } from './protocol'

const fresh = initialState()
fresh.name = '书房电脑'
fresh.runtime = { ...fresh.runtime, status: 'ready', source: 'system' }
fresh.updates.current = '0.19.7'
fresh.cli = {
  checking: false,
  message: '',
  items: [
    {
      id: 'codex',
      version: '0.177.4',
      current: '0.177.4',
      source: 'system',
      status: 'ready',
      policy: 'stable',
      message: ''
    },
    { id: 'pi', version: '1.8.0', status: 'idle', policy: 'stable', message: '' },
    {
      id: 'kiro',
      version: '3.13.0',
      status: 'idle',
      policy: 'pinned',
      manual: true,
      message: '请在本机安装 Kiro CLI。'
    }
  ]
}
fresh.host.addresses = ['127.0.0.1', '192.168.10.2']

const downloading: State = {
  ...fresh,
  runtime: { status: 'downloading', source: 'managed', received: 2097152, total: 8388608, message: '' }
}
const failed: State = {
  ...fresh,
  runtime: { ...fresh.runtime, status: 'error', message: '下载连接已中断。请检查网络连接。' }
}

// 工作机
const path = 'D:\\projects\\sample'
const pairing: State = {
  ...fresh,
  client: { status: 'pending', code: '456 837', host: '工作室主机', saved: false }
}
const ready: State = {
  ...fresh,
  name: '工作电脑',
  workspace: { id: 'local-check', name: '示例工作区', path },
  nativeCommands: { pi: 'managed' },
  client: {
    ...fresh.client,
    status: 'online',
    host: '工作室主机',
    saved: true,
    agents: ['codex', 'claude', 'pi', 'gemini'],
    chats: 12
  },
  native: {
    ...fresh.native,
    status: 'armed',
    grantId: 'primary',
    path,
    providers: ['codex', 'claude', 'pi', 'gemini']
  }
}
const partial: State = {
  ...ready,
  native: { ...ready.native, fullAccess: true, providers: ['codex', 'pi'] }
}
const session: Session = {
  id: 'one',
  project: '示例工作区',
  path,
  agent: 'codex',
  model: 'gpt-6.3-astra',
  label: 'GPT-6.3 Astra',
  effort: 'high',
  status: 'busy',
  fullAccess: false,
  approval: null
}
const { effort: _, ...plain } = session
const other: Session = {
  ...plain,
  id: 'two',
  project: '文档站',
  path: 'D:\\projects\\docs',
  agent: 'claude',
  model: 'opus-5.6',
  label: 'Opus 5.6',
  fullAccess: true
}
const busy: State = { ...ready, sessions: [session] }
// 同一中心下，两个项目的会话共用各自的长期授权。只有一个会话在运行。
const projectSession: Session = {
  ...session,
  center: ready.client.host,
  access: 'project',
  fullAccess: true
}
const compact: State = {
  ...ready,
  native: { ...ready.native, fullAccess: true },
  sessions: [
    { ...other, center: ready.client.host, access: 'project', status: 'ready' },
    projectSession,
    { ...projectSession, id: 'three', status: 'ready', effort: 'max' }
  ]
}
const several: State = {
  ...ready,
  sessions: [
    { ...session, access: 'ask', compaction: { elapsedSeconds: 12, timeoutSeconds: 1800 } },
    { ...other, access: 'session', waitSeconds: 6 },
    { ...other, access: 'session', id: 'three', status: 'ready' },
    { ...plain, access: 'relay', id: 'four', status: 'ready' }
  ]
}
const approval: State = {
  ...ready,
  sessions: [
    {
      ...session,
      approval: {
        id: 'a',
        cwd: path,
        command: 'Get-ChildItem src -Recurse | Select-String "TODO"',
        reason: '查找还没有完成的内容'
      }
    },
    other
  ]
}
const local: State = { ...ready, nativeCommands: { pi: 'changed', codex: 'changed' } }
const offline: State = {
  ...ready,
  client: { ...fresh.client, status: 'offline', host: '工作室主机', saved: true },
  native: fresh.native
}
const centers: State = {
  ...ready,
  client: { ...ready.client, id: 'primary', alias: '工作室' },
  centers: [
    { ...ready.client, id: 'primary', alias: '工作室' },
    { id: 'backup', alias: '备用', host: '备用中心', status: 'offline', code: '', saved: true },
    { id: 'office', host: '办公室', status: 'connecting', code: '', saved: true },
    { id: 'home', host: '家里的中心', status: 'idle', code: '', saved: true }
  ],
  updates: { ...fresh.updates, status: 'downloading', offered: '0.19.7', percent: 42 }
}

// 中心
const update = { version: '0.19.7', target: '0.19.7', percent: 0, canUpdate: false }
const day = {
  turns: 53,
  reported: 53,
  tokens: 360000,
  input: 300000,
  uncached: 120000,
  cached: 180000,
  output: 60000,
  priced: 360000,
  nanoUsd: 2936000000,
  blocked: 2,
  models: [
    {
      agent: 'codex' as const,
      model: 'gpt-6.3-astra',
      effort: 'high',
      turns: 37,
      tokens: 240000,
      input: 200000,
      uncached: 100000,
      cached: 100000,
      output: 40000,
      priced: 240000,
      nanoUsd: 2440000000,
      reported: 37
    },
    {
      agent: 'claude' as const,
      model: 'opus-5.6',
      effort: '',
      turns: 16,
      tokens: 120000,
      reported: 16,
      input: 100000,
      uncached: 20000,
      cached: 80000,
      output: 20000,
      priced: 120000,
      nanoUsd: 496000000
    }
  ]
}
const withUsage: State = {
  ...compact,
  client: {
    ...compact.client,
    usage: { today: day, yesterday: day, week: day, seven: day, month: day }
  }
}
const devices: Device[] = [
  {
    id: '34190682',
    name: '工作电脑',
    alias: '设计机',
    online: true,
    access: { codex: '*', claude: '*', gemini: ['gemini-4-neon'] },
    update: { ...update, phase: 'current' },
    usage: {
      limit: { daily: 80, paused: false, weight: 2 },
      today: day,
      yesterday: day,
      week: day,
      seven: day,
      month: day,
      status: ''
    }
  },
  {
    id: '73820418',
    name: '笔记本',
    online: true,
    access: {},
    update: { ...update, version: '0.12.0', phase: 'available', canUpdate: true }
  },
  {
    id: '93741205',
    name: '家用电脑',
    online: false,
    access: { pi: '*' },
    update: { ...update, phase: 'offline' }
  }
]
const center: State = {
  ...fresh,
  name: '工作室主机',
  host: {
    ...fresh.host,
    running: true,
    autoStart: true,
    address: '192.168.10.2',
    devices,
    usage: {
      settings: { ...fresh.host.usage.settings, mode: 'smart' },
      groups: [
        {
          label: 'Codex 账号 A',
          week: 29,
          short: 35,
          target: 12,
          left: 3,
          weekend: 25,
          at: Date.now(),
          rate: 30,
          reason: '今天的额度消耗较快'
        }
      ]
    },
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
        { id: 'weekly', label: 'b***@mail.test', weekly: 0, busy: 0 }
      ]
    }
  }
}
const stopped: State = { ...fresh, host: { ...fresh.host, autoStart: true } }
const deviceStates: State = {
  ...center,
  host: {
    ...center.host,
    devices: [
      ...devices,
      {
        ...devices[0],
        id: 'download',
        alias: '构建机',
        name: 'LONG-WORKSTATION-NAME-0123456789',
        update: { ...update, version: '0.19.1', phase: 'downloading', percent: 43 }
      },
      {
        ...devices[0],
        id: 'error',
        alias: '测试机',
        name: '主机',
        update: { ...update, version: '0.19.2', phase: 'error' },
        usage: { ...devices[0].usage!, limit: { paused: true, daily: 0, weight: 1 } }
      },
      { id: 'old', name: '旧设备', online: false, access: { pi: '*' } }
    ]
  }
}
const grouped: State = {
  ...center,
  host: {
    ...center.host,
    groups: [{ id: 'office', name: '工作室', access: devices[0].access }],
    devices: devices.map((d, i) =>
      i === 2 ? d : { ...d, groupId: 'office', access: devices[0].access }
    )
  }
}
const requested: State = {
  ...grouped,
  host: { ...grouped.host, pending: [{ name: '演示工作机', id: 'p', code: '12 34 56' }] }
}

const at = (state: State) => ({
  requests: { 'bridge.state': state, 'bridge.discoverPools': state, 'bridge.act': state }
})
export default defineCheck({
  unpaired: at(fresh),
  downloading: at(downloading),
  failed: { theme: 'light', ...at(failed) },
  pairing: at(pairing),
  ready: at(ready),
  partial: { theme: 'light', ...at(partial) },
  busy: at(busy),
  compact: at(compact),
  withUsage: at(withUsage),
  several: at(several),
  approval: { theme: 'light', ...at(approval) },
  local: at(local),
  offline: at(offline),
  centers: { theme: 'light', ...at(centers) },
  stopped: at(stopped),
  center: at(center),
  deviceStates: at(deviceStates),
  grouped: at(grouped),
  requested: { theme: 'light', ...at(requested) }
})
