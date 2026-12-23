// 只读加载可信的 Orca 源码，在内存中回放真实原生请求。不会运行示例命令或读取用户配置。
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'
import { cleanCatalog } from '../src/core/models.ts'
import { createNativeServer } from '../src/native/server.ts'
import { loadNativeChat } from './orca-native-lab.ts'

const root = process.argv[2]
if (!root || root === '--help' || process.argv.length !== 3) {
  console.log('用法  node scripts/orca-native-controls.mjs <Orca v1.4.318 源码根目录>')
  process.exit(root === '--help' ? 0 : 1)
}

// 只提取模型目录、原生滑杆和日志行的真实转换函数，跳过 Electron 启动副作用。
const bundle = await build({
  stdin: {
    resolveDir: resolve(root, 'src'),
    loader: 'ts',
    contents: `
      export { fetchCodexModelCatalogListing, composeCodexSessionOptionCatalog } from './main/codex/structured/catalog/codex-structured-model-catalog'
      export { applyCodexStructuredSessionOption } from './main/codex/structured/catalog/codex-structured-session-options'
      export { discoveredModel } from './shared/agent-session/options/model-catalog/structured-agent-session-discovered-model'
      export { effortSliderLevels } from './renderer/src/components/native-chat/session/options/controls/native-chat-effort-levels'
      export { codexItemBody } from './main/codex/structured/items/codex-structured-item-translation'
    `
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  packages: 'external',
  write: false,
  metafile: true,
  plugins: [
    {
      name: 'orca-controls',
      setup(builder) {
        builder.onResolve({ filter: /^\./ }, async (a) => {
          if (a.pluginData) return
          const entry = await builder.resolve(a.path, {
            kind: a.kind,
            resolveDir: a.resolveDir,
            pluginData: true
          })
          return { path: entry.path, sideEffects: false }
        })
      }
    }
  ]
})
for (const output of Object.values(bundle.metafile.outputs))
  for (const dep of output.imports) assert.equal(dep.path, 'node:crypto', '原版引入了新依赖')
const controls = await import(
  'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64')
)
const chat = await loadNativeChat(root)
const cwd = process.cwd()
const model = 'gpt-6.3-astra'
const alternate = 'orca-probe-second'
const catalog = cleanCatalog({
  model,
  effort: 'medium',
  data: [
    {
      model,
      displayName: 'GPT 6.3 Astra',
      defaultReasoningEffort: 'low',
      supportedReasoningEfforts: ['high', 'low', 'xhigh', 'medium'].map((reasoningEffort) => ({
        reasoningEffort
      }))
    },
    {
      model: alternate,
      displayName: '模拟模型二',
      defaultReasoningEffort: 'high',
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'minimal' }]
    }
  ]
})
const sent = [],
  frames = []
const server = createNativeServer(
  {
    workspace: cwd,
    model: '',
    catalog,
    fullAccess: true,
    open: async (requested) => {
      assert.equal(requested, model)
      return { model, effort: catalog.effort }
    },
    send: async (text, effort, requested) => {
      sent.push({ text, effort, model: requested })
    },
    cancel() {},
    stop() {}
  },
  (frame) => frames.push(frame)
)

let sequence = 0
const connection = {
  async request(method, params = {}) {
    const id = ++sequence
    server.receive({ id, method, params })
    await tick()
    const replies = frames.filter((frame) => frame.id === id)
    assert.equal(replies.length, 1, method)
    assert.ok(!replies[0].error, replies[0].error?.message)
    return replies[0].result
  }
}
await connection.request('initialize')
server.receive({ method: 'initialized' })
const listing = await controls.fetchCodexModelCatalogListing({ connection, cwd })
assert.equal(listing.complete, true)
const current = { model, effort: 'xhigh' }
const rows = controls.composeCodexSessionOptionCatalog(listing, { current }).models
function slider(id, expectedDefault) {
  const selected = rows.find((row) => row.id === id)
  assert.ok(selected, '缺少中心目录的模型 ' + id)
  assert.equal(selected.isDefault, id === model)
  const picker = controls.discoveredModel(selected, false, 'codex')
  const option = picker.options.find((o) => o.id === 'effort')?.kind
  assert.equal(option?.defaultValue, expectedDefault)
  return controls.effortSliderLevels(option.choices).stops.map((stop) => stop.value)
}
const levels = slider(model, 'medium')
const otherLevels = slider(alternate, 'high')
assert.deepEqual(levels, ['low', 'medium', 'high', 'xhigh'])
assert.deepEqual(otherLevels, ['minimal', 'high'])

const mode = 'full-access'
const opened = await chat.openCodexThread(
  connection,
  {
    cwd,
    model,
    resumeThreadId: null,
    permissionPolicy: chat.codexStructuredPermissionPolicy(mode)
  },
  null
)
assert.equal(opened.model, model)
assert.equal(opened.effort, 'medium')
const host = {
  connection,
  threadId: opened.threadId,
  options: new Map(Object.entries(current)),
  permissions: { acquiredMode: mode, launchSandboxIntact: true },
  dispatchEchoes: {
    arm: () => true,
    expect: () => {},
    answeredUnopenedTurn: () => null,
    answeredTurnLeftUnopened: () => null
  }
}
// 同一条原生线程先调强度，再切模型并选它独有的档位，最后切回第一个模型。
const turns = [
  [model, levels[0]],
  [model, levels.at(-1)],
  [alternate, otherLevels[0]],
  [model, levels[1]]
]
for (const [nextModel, value] of turns) {
  const switching = host.options.get('model') !== nextModel
  if (switching) await controls.applyCodexStructuredSessionOption(host, 'model', nextModel)
  await controls.applyCodexStructuredSessionOption(host, 'effort', value)
  const text = '模拟请求 ' + value
  const reply = await chat.startCodexTurn(host, {
    clientMessageId: crypto.randomUUID(),
    requestedAt: Date.now(),
    body: { blocks: [{ type: 'text', text }] }
  })
  assert.deepEqual(sent.at(-1), { text, effort: value, model: nextModel })
  const command = { type: 'command', id: 'cmd-' + value, text: 'git status', cwd }
  server.event({ ...command, status: 'inProgress' })
  server.event({ ...command, status: 'completed', output: 'clean', exitCode: 0, durationMs: 15 })
  server.event({ type: 'complete', text: '模拟回复' })
  const turn = frames.filter((f) => f.params?.turnId === reply.turnId)
  assert.deepEqual(
    turn
      .filter((f) => f.method === 'item/completed' && f.params.item.type === 'agentMessage')
      .map((f) => f.params.item.text),
    ['模拟回复'],
    '命令和工具输出不应再次写入聊天正文'
  )
  const items = turn.filter((f) => f.params.item?.type === 'commandExecution')
  assert.deepEqual(
    items.map((f) => f.method),
    ['item/started', 'item/completed']
  )
  const [start, done] = items.map((frame) => controls.codexItemBody(frame.params.item))
  assert.equal(start.state, 'running')
  assert.equal(done.state, 'completed')
  assert.equal(start.callId, done.callId)
  assert.equal(done.kind, 'tool-call')
  assert.equal(done.name, 'shell')
  assert.equal(done.input.command, command.text)
  assert.equal(done.output.head, 'clean')
  assert.equal(done.exitCode, 0)
  assert.equal(done.durationMs, 15)
}
server.close()
assert.equal(sent.length, turns.length)
console.log('通过  原生模型目录与滑杆档位', levels, otherLevels, '逐轮切换模型和推理强度', turns)
console.log(
  '通过  Orca 将每轮命令均解析为包含运行、完成和输出的 shell 工具调用。仅在内存验证，未点击桌面。'
)
