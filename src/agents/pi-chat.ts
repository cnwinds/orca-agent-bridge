import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { nativePrompt, toolSchemas } from '../antigravity/mcp.ts'
import type { Image } from '../core/input.ts'
import { textUsage } from '../core/meter.ts'
import { retryCounts } from '../core/response-wait.ts'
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
import {
  noteActivity,
  opened,
  ProcessChat,
  record,
  type Host,
  type Input,
  type Packet,
  type Run
} from './process-chat.ts'
import { AgentError } from './types.ts'

type Steering = {
  run: Run
  text: string
  accepted: () => void
  state: 'sending' | 'queued' | 'delivered' | 'rejected' | 'closed'
  echoSeen: boolean
}

const echoText = (message: Packet): string | undefined => {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  let text = ''
  for (const part of content) {
    if (!record(part)) return undefined
    if (part.type === 'text' && typeof part.text === 'string') text += part.text
  }
  return text
}

// Pi 在处理图片时会于正文后补提示，回显仍以前面提交的原文开头。
const sameEcho = (actual: string | undefined, expected: string) =>
  actual === expected || (actual !== undefined && actual.startsWith(expected + '\n'))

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
  private steering?: Steering
  private initialEcho = false
  private blockedEcho = false
  private cancelling = false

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
    const state = await this.verify(model, effort, this.host.activity)
    const reply = await this.rpc('get_available_models', {}, this.host.activity)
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

  private async verify(model: string, effort?: string, activity?: () => void) {
    const state = await this.rpc('get_state', {}, activity)
    if (identifier(state.model) !== model || (effort && state.thinkingLevel !== effort))
      throw new AgentError(mismatch, 'MODEL_MISMATCH')
    return state
  }

  private async rpc(type: string, extra: Packet = {}, activity?: () => void): Promise<Packet> {
    const id = type + '-' + ++this.next
    const reply = await this.request(id, { type, id, ...extra }, activity)
    if (reply.success !== true || reply.command !== type) throw new AgentError(failed)
    return record(reply.data) ? reply.data : {}
  }

  protected handle(msg: Packet) {
    if (msg.type === 'response') return this.answer(msg.id, msg)
    // 只加载了自带扩展，它不使用界面。出现这些事件说明运行环境不符合预期。
    if (msg.type === 'extension_ui_request' || msg.type === 'extension_error') return this.kill()
    const run = this.run
    if (!run) return
    noteActivity(this.host, run.input)
    if (msg.type === 'auto_retry_start' || msg.type === 'summarization_retry_scheduled')
      return run.input.retry?.(...retryCounts(msg.attempt, msg.maxAttempts))
    if (msg.type === 'auto_retry_end' || msg.type === 'summarization_retry_finished')
      return run.input.retryEnd?.()
    if (msg.type === 'agent_start' || msg.type === 'turn_start') {
      this.blockedEcho = false
      return
    }
    if (msg.type === 'message_end' && record(msg.message) && msg.message.role === 'user') {
      return this.echo(run, msg.message)
    }
    if (msg.type === 'message_update') {
      const e = msg.assistantMessageEvent
      if (!record(e) || typeof e.delta !== 'string') return
      if (e.type === 'text_delta') run.input.delta(e.delta)
      else if ((e.type === 'thinking_delta' || e.type === 'toolcall_delta') && e.delta.trim())
        run.input.progress?.()
    } else if (msg.type === 'message_end' && record(msg.message) && msg.message.role === 'assistant') {
      const answer = msg.message
      run.stop = String(answer.stopReason)
      if (run.stop === 'error' || run.stop === 'aborted') this.blockedEcho = true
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
      const pending = this.steeringPending(run)
      if (pending) {
        // 整批已结算却没有交付，不能静默当作成功，也不能把残留队列带入下一轮。
        pending.state = 'closed'
        this.steering = undefined
        this.cancelling = true
        this.discardQueue()
        run.finish(run.mismatched ? mismatch : failed)
        return
      }
      if (run.mismatched) run.finish(mismatch)
      else run.finish(msg.aborted === false && ['stop', 'length'].includes(run.stop) ? '' : failed)
    }
  }

  private steeringPending(run: Run | undefined) {
    const pending = this.steering
    return pending &&
      run &&
      pending.run === run &&
      pending.state !== 'delivered' &&
      pending.state !== 'closed'
      ? pending
      : undefined
  }

  private echo(run: Run, message: Packet) {
    if (run !== this.run) return
    const text = echoText(message)
    if (!this.initialEcho && sameEcho(text, run.input.text)) {
      this.initialEcho = true
      return
    }
    const pending = this.steeringPending(run)
    if (!pending || this.blockedEcho || !sameEcho(text, pending.text)) return
    if (pending.state !== 'sending' && pending.state !== 'queued') return
    pending.echoSeen = true
    if (pending.state === 'queued') this.deliver(pending)
  }

  private deliver(pending: Steering) {
    if (this.steering !== pending || pending.run !== this.run) return
    if (pending.state === 'delivered' || pending.state === 'closed' || pending.state === 'rejected')
      return
    pending.state = 'delivered'
    this.steering = undefined
    pending.accepted()
  }

  private steerReply(pending: Steering, data: Packet) {
    if (pending.state === 'delivered') return
    const live =
      this.steering === pending &&
      pending.run === this.run &&
      pending.state !== 'closed' &&
      pending.state !== 'rejected'
    if (!live) {
      if (data.disposition === 'queued') this.discardLate()
      else if (data.disposition === 'started') this.kill()
      return
    }
    if (data.disposition === 'queued') {
      pending.state = 'queued'
      if (pending.echoSeen) this.deliver(pending)
      return
    }
    if (data.disposition === 'started' && this.cancelling) return this.kill()
    this.steerFail(pending)
  }

  private steerFail(pending: Steering) {
    if (pending.state === 'delivered' || pending.state === 'closed') return
    pending.state = 'rejected'
    const run = pending.run
    if (this.run !== run || this.closed) {
      if (this.steering === pending) this.steering = undefined
      if (!this.closed) this.discardLate()
      return
    }
    if (this.cancelling) return
    this.abort(run)
  }

  private async clearQueue() {
    try {
      const data = await this.rpc('clear_queue')
      return Array.isArray(data.steering) && Array.isArray(data.followUp)
    } catch {
      return false
    }
  }

  private discardQueue() {
    void this.clearQueue().then((ok) => {
      if (!ok) this.kill()
    })
  }

  private discardLate() {
    if (this.closed) return
    if (this.steering) return void this.kill()
    this.discardQueue()
  }

  steer(text: string, images: readonly Image[], accepted: () => void) {
    const run = this.run
    if (!run || this.closed || this.cancelling || this.blockedEcho) return false
    if (!text.trim() && !images.length) return false
    if (this.directory && !this.directory.current()) return false
    if (this.steering || run.input.signal.aborted) return false
    const pending: Steering = { run, text, accepted, state: 'sending', echoSeen: false }
    this.steering = pending
    const reply = this.rpc(
      'prompt',
      {
        message: text,
        ...(images.length && {
          images: images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))
        }),
        streamingBehavior: 'steer'
      },
      this.activityFor(run.input, () => this.run === run && this.steering === pending)
    )
    reply.then(
      (data) => this.steerReply(pending, data),
      () => this.steerFail(pending)
    )
    return true
  }

  protected async prepare(input: Input) {
    const { model, effort, signal } = input
    if (this.directory && !this.directory.current())
      throw new AgentError(profileChanged, 'PROFILE_CHANGED')
    this.check(model, effort)
    const activity = this.activityFor(input)
    if (model !== this.model) {
      const slash = model.indexOf('/')
      await this.rpc(
        'set_model',
        { provider: model.slice(0, slash), modelId: model.slice(slash + 1) },
        activity
      )
      this.model = model
      this.effort = undefined
    }
    signal.throwIfAborted()
    if (effort && effort !== this.effort)
      await this.rpc('set_thinking_level', { level: effort }, activity)
    signal.throwIfAborted()
    await this.verify(model, effort, activity)
    this.effort = effort
  }

  protected submit(input: Input) {
    if (this.steering) {
      this.steering.state = 'closed'
      this.steering = undefined
      this.discardQueue()
    }
    this.initialEcho = false
    this.blockedEcho = false
    this.cancelling = false
    return this.rpc(
      'prompt',
      {
        message: input.text,
        ...(input.images?.length && {
          images: input.images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }))
        })
      },
      this.activityFor(input, () => this.run?.input === input)
    )
  }

  protected async interrupt() {
    const run = this.run
    if (!run) return
    this.cancelling = true
    let failedAbort = false
    try {
      await this.rpc('abort')
    } catch {
      failedAbort = true
    }
    if (this.run !== run) return
    const pending = this.steeringPending(run)
    if (pending) {
      pending.state = 'closed'
      this.steering = undefined
      if (!(await this.clearQueue())) failedAbort = true
    }
    if (failedAbort && this.run === run) this.kill()
  }
}

export function openPi(host: Host, environment: NodeJS.ProcessEnv, directory?: PiDirectory) {
  return opened(new PiChat(host, environment, directory), host.openingSignal)
}
