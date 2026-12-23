// 只传入可信的上游源码。用法见 node scripts/orca-command-check.mjs --help。
// 只在内存中构建和调用 Orca 的参数解析与路由函数，不运行命令、不启动应用或登录。
import assert from 'node:assert/strict'
import { loadNativeChat } from './orca-native-lab.ts'

const [root] = process.argv.slice(2)
if (!root || root === '--help' || process.argv.length !== 3) {
  console.log('用法  node scripts/orca-command-check.mjs <Orca v1.4.318 源码根目录>')
  process.exit(root === '--help' ? 0 : 1)
}

const api = await loadNativeChat(root)
const plan = (command) => api.structuredAgentCommandPlan(command, 'win32')
const exe = 'C:\\Program Files\\Orca Bridge\\bridge.exe'
const script = 'C:\\Program Files\\Orca Bridge\\bridge.mjs'
assert.equal(api.hasExplicitTuiLaunchCommand({}, 'codex'), false)
assert.equal(plan(''), null)
assert.deepEqual(plan('codex'), { program: 'codex', prefixArgs: [] })
assert.deepEqual(plan('"' + exe + '"'), { program: exe, prefixArgs: [] })
assert.deepEqual(plan('node "' + script + '"'), { program: 'node', prefixArgs: [script] })
assert.equal(plan('TEMP_VALUE=demo node bridge.mjs'), null)
assert.equal(plan('node bridge.mjs && echo test'), null)
console.log('通过  Windows 默认命令、带空格 EXE、Node 脚本前缀及不支持的命令格式')

const prefs = { agentDefaultSurface: 'terminal', nativeChatProviders: { codex: true } }
assert.equal(api.nativeChatPreferenceFor(prefs, 'codex'), true)
const local = {
  executionHostId: 'local',
  agent: 'codex',
  hostCapabilities: ['agent-session.structured.v1']
}
assert.deepEqual(api.resolveStructuredNativeChatSupport(local), { supported: true })
assert.deepEqual(api.resolveStructuredNativeChatSupport({ ...local, agent: 'unregistered-bridge' }), {
  supported: false,
  blocker: 'agent-without-structured-session'
})
assert.deepEqual(api.resolveStructuredNativeChatSupport({ ...local, projectExecutionKind: 'ssh' }), {
  supported: false,
  blocker: 'remote-execution-host'
})
console.log('通过  本地 Codex 可选 Chat，未注册的代理和 SSH 项目不走这条路由')

const args = api.codexStructuredLaunchArgs
assert.deepEqual(
  args([
    '--remote',
    'unix:///tmp/example.sock',
    '--remote-auth-token-env',
    'EXAMPLE',
    '-m',
    'example-model'
  ]),
  ['-m', 'example-model']
)
assert.deepEqual(
  args(['--remote=ws://127.0.0.1:12345', '--remote-auth-token-env=EXAMPLE', '--profile', 'example']),
  []
)
assert.deepEqual(
  args([
    '-c',
    'model_provider="example"',
    '-c',
    'model_providers.example.base_url="http://127.0.0.1:12345/v1"'
  ]),
  [
    '-c',
    'model_provider="example"',
    '-c',
    'model_providers.example.base_url="http://127.0.0.1:12345/v1"'
  ]
)
assert.deepEqual(
  args([
    '--yolo',
    '--sandbox',
    'read-only',
    '-a',
    'on-request',
    '-c',
    'approval_policy="never"',
    '-c',
    'sandbox_mode="workspace-write"',
    '-c',
    'approvals_reviewer="user"',
    '-c',
    'sandbox_workspace_write.network_access=true'
  ]),
  []
)
console.log('通过  Chat 参数丢弃 --remote、认证环境变量名、--profile 和权限选项，保留模型与服务配置')

const ask = { approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user' }
assert.deepEqual(api.codexStructuredPermissionPolicy('ask'), ask)
assert.deepEqual(api.codexStructuredPermissionPolicy('accept-edits'), ask)
assert.deepEqual(api.codexStructuredPermissionPolicy('auto'), {
  approvalPolicy: 'on-request',
  sandbox: 'workspace-write',
  approvalsReviewer: 'auto_review'
})
assert.deepEqual(api.codexStructuredPermissionPolicy('full-access'), {
  approvalPolicy: 'never',
  sandbox: 'danger-full-access'
})
console.log('通过  Codex Chat 的 Ask、Auto、Full Access 及不支持的模式回落策略')
// 截获真实 Orca 发出的 RPC，thread/start 在解析回复前停止，turn/start 使用内存应答。
const requests = []
const captured = new Error('已截获请求')
const connection = {
  async request(method, params) {
    requests.push({ method, params })
    if (method === 'thread/start') throw captured
    return { turn: { id: 'turn-1' } }
  }
}
const cwd = 'C:\\demo',
  model = 'example-model',
  threadId = 'thread-1',
  effort = 'medium'
const launch = { cwd, model, resumeThreadId: null, permissionPolicy: ask, developerInstructions: 'demo' }
await assert.rejects(api.openCodexThread(connection, launch, null), (e) => e === captured)
const input = [{ type: 'text', text: 'demo' }]
await api.startCodexTurn(
  {
    connection,
    threadId,
    options: new Map(Object.entries({ model, effort })),
    dispatchEchoes: {
      arm: () => true,
      expect: () => {},
      answeredUnopenedTurn: () => null,
      answeredTurnLeftUnopened: () => null
    }
  },
  { clientMessageId: 'client-1', requestedAt: 1, body: { blocks: input } }
)
assert.deepEqual(requests, [
  {
    method: 'thread/start',
    params: { cwd, model, ...ask, threadSource: 'user', developerInstructions: 'demo' }
  },
  {
    method: 'turn/start',
    params: {
      threadId,
      clientUserMessageId: 'client-1',
      input,
      model,
      effort,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: { type: 'readOnly' },
      collaborationMode: {
        mode: 'default',
        settings: { model, reasoning_effort: effort, developer_instructions: null }
      }
    }
  }
])
console.log('通过  Ask 模式的内存 RPC 请求', JSON.stringify(requests))
console.log('以上为源码函数验证，未验证命令实际启动、账号、网络或原生窗口端到端对话。')
