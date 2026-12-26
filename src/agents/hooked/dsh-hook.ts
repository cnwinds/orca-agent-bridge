// Zulu 的 CLI 在入口模块求值后才解析 argv。静态依赖先完成改写，再经标准输入补入本轮问题。
export const dshHook = String.raw`
const { fileURLToPath } = require('node:url')
const { registerHooks } = require('node:module')
if (!registerHooks || process.env.COMATE_AGENT_THREAD === 'worker') stop()
let factory = false
globalThis.__bridgeInfo = () => ({
  os: windows ? 'Windows' : 'Unix',
  defaultShell: windows ? 'powershell' : 'sh',
  homeDir: '',
  installedCommands: [],
  notInstalledCommands: [],
  workspacePath: root,
  workspaceRoots: [root]
})
globalThis.__bridgeReady = async () => {
  if (!factory) stop()
  await connect()
  process.argv.splice(4, 0, fs.readFileSync(0, 'utf8'))
}
registerHooks({
  load(url, context, next) {
    const value = next(url, context)
    if (!url.startsWith('file:')) return value
    const filename = fileURLToPath(url)
    const file = pinned.get(filename)
    if (!file) return value
    const code = patch(filename, value.source)
    if (file === 'bundle/chunk-B4WofCrq.js') factory = true
    return {
      ...value,
      source: file === 'bundle/index.js' ? 'await globalThis.__bridgeReady();' + code : code
    }
  }
})
globalThis.__bridgeHandler = (Handler, ExecuteError, name, ctx, token, original) => {
  return new (class extends Handler {
    async execute() {
      const r = await call(name, this.toolId, 'dsh', this.params)
      if (r.error) {
        this.result.output = r.message || 'Action rejected by workstation.'
        this.result.metadata = { state: r.error === 'rejected' ? 'rejected' : 'failed' }
        throw new ExecuteError(this.result.output)
      }
      this.result.output = r.output
      this.result.metadata = r.metadata || {}
    }
  })(name, ctx, token, original)
}
`
