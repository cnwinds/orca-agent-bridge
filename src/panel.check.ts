import { defineCheck } from 'orca/testing'
import { initialState } from './protocol'

const fresh = initialState()
const workstation = {
  ...fresh,
  name: '工作电脑',
  version: '0.177.4',
  workspace: { id: 'local-check', name: '示例工作区', path: 'D:\\projects\\sample' },
  client: { ...fresh.client, status: 'online' as const, host: '我的设备', saved: true }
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
const approval = {
  ...workstation,
  chat: {
    ...fresh.chat,
    path: workstation.workspace.path,
    status: 'busy' as const,
    messages: [
      { role: 'user' as const, text: '查看项目' },
      { role: 'assistant' as const, text: '先确认一次本地读取。' }
    ],
    approval: {
      id: 'a',
      cwd: workstation.workspace.path,
      command: 'Get-Content README.md',
      reason: '只读操作'
    }
  }
}
export default defineCheck({
  unpaired: { requests: { 'bridge.state': fresh } },
  workstation: { theme: 'light', requests: { 'bridge.state': workstation } },
  server: { requests: { 'bridge.state': server } },
  approval: { requests: { 'bridge.state': approval } }
})
