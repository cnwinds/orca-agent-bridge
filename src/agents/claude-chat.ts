import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { nativePrompt, workTools } from '../antigravity/mcp.ts'
import type { Counts } from '../core/meter.ts'
import { retryCounts } from '../core/response-wait.ts'
import { mcpToolTimeoutMs } from '../core/turn-watch.ts'
import {
  noteActivity,
  opened,
  ProcessChat,
  record,
  type Host,
  type Input,
  type Packet
} from './process-chat.ts'
import { AgentError } from './types.ts'

type Options = {
  binary: string
  prefixArgs?: readonly string[]
  env: NodeJS.ProcessEnv
  messages: { failed: string; cancelled: string; mismatch: string }
  // 核对目录和强度，返回该名称实际对应的模型。
  resolve: (model: string, effort?: string) => string
  same: (a: string, b: string) => boolean
  usage: (value: unknown) => Counts | undefined
}

const names = workTools.map((tool) => 'mcp__bridge__' + tool.name).sort()

// 安全模式会同时关闭 MCP，因此逐项关闭内置工具、用户配置、钩子、技能和其他服务，
// 并在每轮开始时核对实际生效的工具名单。
const isolation = [
  '--tools',
  '',
  '--strict-mcp-config',
  '--allowedTools',
  names.join(','),
  '--disable-slash-commands',
  '--no-session-persistence',
  '--setting-sources',
  '',
  '--settings',
  JSON.stringify({ disableAllHooks: true }),
  '--permission-mode',
  'dontAsk',
  '--permission-prompts',
  'none',
  '--no-chrome'
]

class ClaudeChat extends ProcessChat {
  private readonly options: Options
  private model = ''
  private effort?: string
  private expected = ''
  private accept?: () => void

  constructor(host: Host, options: Options) {
    super(host, 'claude', options.messages)
    this.options = options
  }

  async start() {
    const { model, effort, windows } = this.host
    const { binary, prefixArgs = [], env, resolve } = this.options
    this.expected = resolve(model, effort)
    this.model = model
    this.effort = effort
    // 回环地址带有一次性路径，写入私有文件，不出现在进程参数里。
    const config = join(this.root, 'mcp.json')
    const url = await this.server.listen()
    writeFileSync(config, JSON.stringify({ mcpServers: { bridge: { type: 'http', url } } }), {
      mode: 0o600,
      flag: 'wx'
    })
    this.launch(
      binary,
      [
        ...prefixArgs,
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--include-partial-messages',
        '--verbose',
        '--model',
        model,
        ...(effort ? ['--effort', effort] : []),
        '--mcp-config',
        config,
        '--system-prompt',
        nativePrompt(windows),
        ...isolation
      ],
      {
        ...env,
        // 只有四个工具，不需要延迟加载，否则会多出一个占位工具。
        ENABLE_TOOL_SEARCH: 'false',
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
        MCP_TOOL_TIMEOUT: String(mcpToolTimeoutMs),
        MAX_MCP_OUTPUT_TOKENS: '60000'
      }
    )
    this.opened = true
  }

  private async control(request: Packet, activity?: () => void) {
    const id = randomUUID()
    const reply = await this.request(id, { type: 'control_request', request_id: id, request }, activity)
    if (reply.subtype !== 'success') throw new AgentError(this.options.messages.failed)
  }

  protected handle(msg: Packet) {
    if (msg.type === 'control_response') {
      if (record(msg.response)) this.answer(msg.response.request_id, msg.response)
      return
    }
    // 只允许预先批准的四个工具，不应再有权限或界面请求。
    if (msg.type === 'control_request') return this.kill()
    const run = this.run
    if (!run) return
    noteActivity(this.host, run.input)
    if (msg.type === 'system' && msg.subtype === 'init') {
      const tools = Array.isArray(msg.tools) ? msg.tools.map(String).sort() : []
      if (tools.join() !== names.join()) return this.kill()
      this.accept?.()
      this.accept = undefined
    } else if (msg.type === 'system' && msg.subtype === 'api_retry') {
      run.input.retry?.(...retryCounts(msg.attempt, msg.max_retries))
    } else if (msg.type === 'stream_event') {
      const e = msg.event
      if (!record(e) || e.type !== 'content_block_delta' || !record(e.delta)) return
      const d = e.delta
      if (d.type === 'text_delta' && typeof d.text === 'string') run.input.delta(d.text)
      else if (
        (d.type === 'thinking_delta' && typeof d.thinking === 'string' && d.thinking.trim()) ||
        (d.type === 'input_json_delta' && typeof d.partial_json === 'string' && d.partial_json.trim())
      )
        run.input.progress?.()
    } else if (msg.type === 'assistant' && record(msg.message)) {
      // 接口报错时 CLI 会合成一条说明，随后的 result 才是结论。
      const model = String(msg.message.model)
      if (model === '<synthetic>' || this.options.same(model, this.expected)) return
      run.mismatched = true
      this.abort(run)
    } else if (msg.type === 'result' && !this.accept) {
      const usage = this.options.usage(msg.usage)
      if (usage) run.input.usage?.(usage)
      const { failed, mismatch } = this.options.messages
      if (run.mismatched) run.finish(mismatch)
      else run.finish(msg.subtype === 'success' && msg.is_error === false ? '' : failed)
    }
  }

  protected async prepare(input: Input) {
    const { model, effort, signal } = input
    const expected = this.options.resolve(model, effort)
    const activity = this.activityFor(input)
    if (model !== this.model) await this.control({ subtype: 'set_model', model }, activity)
    this.model = model
    this.expected = expected
    signal.throwIfAborted()
    if (effort && effort !== this.effort) {
      await this.control({ subtype: 'apply_flag_settings', settings: { effortLevel: effort } }, activity)
      this.effort = effort
    }
    signal.throwIfAborted()
  }

  protected submit({ text, images = [] }: Input) {
    const accepted = new Promise<void>((resolve) => {
      this.accept = resolve
    })
    const content = images.length
      ? [
          { type: 'text', text },
          ...images.map(({ mimeType, data }) => ({
            type: 'image',
            source: { type: 'base64', media_type: mimeType, data }
          }))
        ]
      : text
    this.write({ type: 'user', message: { role: 'user', content } })
    return accepted
  }

  // 应答先于本轮的 result 到达，稍等 result 才能计入用量，并避免它落到下一轮。
  protected async interrupt() {
    const run = this.run
    if (!run) return
    await this.control({ subtype: 'interrupt' })
    if (this.run !== run) return
    await wait(3000, undefined, { ref: false })
  }
}

export function openClaude(host: Host, options: Options) {
  return opened(new ClaudeChat(host, options), host.openingSignal)
}
