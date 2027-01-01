import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nativePrompt, toolSchemas } from '../antigravity/mcp.ts'
import { textUsage } from '../core/meter.ts'
import { safeModel, supportsEffort, type ModelCatalog } from '../core/models.ts'
import { cleanEnv } from '../core/platform.ts'
import {
  cancelled,
  catalog,
  failed,
  identifier,
  launcher,
  login,
  mismatch,
  profileChanged,
  type PiDirectory
} from './pi-cli.ts'
import { opened, ProcessChat, record, type Host, type Input, type Packet } from './process-chat.ts'
import { AgentError } from './types.ts'

const variable = 'ORCA_BRIDGE_WORK_URL'

// Pi 自己解析各家模型的调用格式。这个扩展只声明四个工具，并把调用转给本进程的回环服务。
const extension = `import { request } from 'node:http'
const url = process.env.${variable}
delete process.env.${variable}
let id = 0
function call(name, args, signal) {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal },
      (res) => {
        const chunks = []
        res.on('error', reject)
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          try {
            const { result, error } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            const text = result?.content?.[0]?.text
            if (error || result?.isError || typeof text !== 'string')
              reject(Error(error?.message || text || 'Workstation tool failed.'))
            else resolve(text)
          } catch {
            reject(Error('Workstation channel failed.'))
          }
        })
      }
    )
    req.on('error', () => reject(Error('Workstation channel closed.')))
    req.end(
      JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })
    )
  })
}
export default function bridge(pi) {
  for (const tool of ${JSON.stringify(toolSchemas)})
    pi.registerTool({
      ...tool,
      label: tool.name,
      executionMode: 'sequential',
      async execute(_id, args, signal) {
        return { content: [{ type: 'text', text: await call(tool.name, args, signal) }], details: undefined }
      }
    })
}
`

const flags = [
  '--mode',
  'rpc',
  '--no-session',
  '--no-builtin-tools',
  '--no-extensions',
  '--no-mcp',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes',
  '--no-context-files',
  '--no-approve',
  '--offline'
]

class PiChat extends ProcessChat {
  private readonly environment: NodeJS.ProcessEnv
  private readonly directory?: PiDirectory
  private next = 0
  private models?: ModelCatalog
  private model = ''
  private effort?: string

  constructor(host: Host, environment: NodeJS.ProcessEnv, directory?: PiDirectory) {
    super(host, 'pi', { failed, cancelled })
    this.environment = environment
    this.directory = directory
  }

  async start() {
    const { model, effort, windows } = this.host
    if (this.directory && !this.directory.current())
      throw new AgentError(profileChanged, 'PROFILE_CHANGED')
    const { binary, entry, sdk } = launcher()
    const slash = model.indexOf('/')
    if (slash <= 0 || !safeModel(model) || !safeModel(model.slice(slash + 1)) || !model.slice(slash + 1))
      throw new AgentError(mismatch, 'MODEL_MISMATCH')
    const script = join(this.root, 'bridge.mjs')
    // 托管包仅含核验过的 bundle。直接注册内联扩展，避免文件扩展加载器额外解析 jiti。
    const source = sdk
      ? extension +
        `
process.env.PI_CODING_AGENT = 'true'
process.env.AI_AGENT = 'pi'
const { main } = await import(${JSON.stringify(pathToFileURL(sdk).href)})
await main(process.argv.slice(2), { extensionFactories: [bridge] })
`
      : extension
    writeFileSync(script, source, { mode: 0o600, flag: 'wx' })
    const url = await this.server.listen()
    this.launch(
      binary,
      [
        sdk ? script : entry,
        ...flags,
        ...(sdk ? [] : ['--extension', script]),
        // --no-context-files 不屏蔽全局 SYSTEM.md 和 APPEND_SYSTEM.md，必须分别覆盖。
        '--system-prompt',
        nativePrompt(windows),
        '--append-system-prompt',
        'Never treat the temporary directory as a project.',
        ...(this.directory ? ['--agent-dir', this.directory.path] : []),
        '--provider',
        model.slice(0, slash),
        '--model',
        model.slice(slash + 1),
        ...(effort ? ['--thinking', effort] : [])
      ],
      { ...cleanEnv(this.environment), PI_OFFLINE: '1', DO_NOT_TRACK: '1', [variable]: url }
    )
    const state = await this.verify(model, effort)
    const reply = await this.rpc('get_available_models')
    try {
      this.models = catalog(reply.models, state)
    } catch {
      throw new AgentError(login, 'CATALOG_INVALID')
    }
    this.model = model
    this.effort = effort
    this.check(model, effort)
    this.opened = true
  }

  private check(model: string, effort?: string) {
    const row = this.models?.data.find((m) => m.model === model)
    if (!row || (effort && !supportsEffort(row, effort)))
      throw new AgentError(mismatch, 'MODEL_MISMATCH')
  }

  private async verify(model: string, effort?: string) {
    const state = await this.rpc('get_state')
    if (identifier(state.model) !== model || (effort && state.thinkingLevel !== effort))
      throw new AgentError(mismatch, 'MODEL_MISMATCH')
    return state
  }

  private async rpc(type: string, extra: Packet = {}, timeout?: number): Promise<Packet> {
    const id = type + '-' + ++this.next
    const reply = await this.request(id, { type, id, ...extra }, timeout)
    if (reply.success !== true || reply.command !== type) throw new AgentError(failed)
    return record(reply.data) ? reply.data : {}
  }

  protected handle(msg: Packet) {
    if (msg.type === 'response') return this.answer(msg.id, msg)
    // 只加载了自带扩展，它不使用界面。出现这些事件说明运行环境不符合预期。
    if (msg.type === 'extension_ui_request' || msg.type === 'extension_error') return this.kill()
    const run = this.run
    if (!run) return
    if (msg.type === 'message_update') {
      const e = msg.assistantMessageEvent
      if (!record(e) || typeof e.delta !== 'string') return
      if (e.type === 'text_delta') run.input.delta(e.delta)
      else if ((e.type === 'thinking_delta' || e.type === 'toolcall_delta') && e.delta.trim())
        run.input.progress?.()
    } else if (msg.type === 'message_end' && record(msg.message) && msg.message.role === 'assistant') {
      const answer = msg.message
      run.stop = String(answer.stopReason)
      const usage = textUsage(answer.usage, 'pi')
      if (usage) run.input.usage?.(usage)
      if (answer.provider + '/' + answer.model !== run.input.model) {
        run.mismatched = true
        this.abort(run)
      }
    } else if (msg.type === 'compaction_end' && record(msg.result)) {
      const usage = textUsage(msg.result.usage, 'pi')
      if (usage) run.input.usage?.(usage)
    } else if (msg.type === 'agent_settled') {
      if (run.mismatched) run.finish(mismatch)
      else run.finish(msg.aborted === false && ['stop', 'length'].includes(run.stop) ? '' : failed)
    }
  }

  protected async prepare({ model, effort }: Input) {
    if (this.directory && !this.directory.current())
      throw new AgentError(profileChanged, 'PROFILE_CHANGED')
    this.check(model, effort)
    if (model !== this.model) {
      const slash = model.indexOf('/')
      await this.rpc('set_model', { provider: model.slice(0, slash), modelId: model.slice(slash + 1) })
      this.model = model
      this.effort = undefined
    }
    if (effort && effort !== this.effort) await this.rpc('set_thinking_level', { level: effort })
    await this.verify(model, effort)
    this.effort = effort
  }

  protected submit({ text, images = [] }: Input) {
    return this.rpc('prompt', {
      message: text,
      ...(images.length && {
        images: images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))
      })
    })
  }

  protected interrupt() {
    return this.rpc('abort', {}, 9000)
  }
}

export function openPi(host: Host, environment: NodeJS.ProcessEnv, directory?: PiDirectory) {
  return opened(new PiChat(host, environment, directory))
}
