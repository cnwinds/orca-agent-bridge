import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { safeModel, supportsEffort, type ModelCatalog } from '../core/models.ts'
import { cleanEnv } from '../core/platform.ts'
import { retryCounts } from '../core/response-wait.ts'
import { textUsage } from '../core/meter.ts'
import {
  cancelled,
  catalog,
  failed,
  identifier,
  launcher,
  levels,
  login,
  mismatch,
  profileChanged,
  record,
  type Packet,
  type PiDirectory
} from './pi-cli.ts'
import { openPi } from './pi-chat.ts'
import { AgentError, type TextAgent } from './types.ts'

type Input = Parameters<TextAgent['run']>[0]

const flags = [
  '--mode',
  'rpc',
  '--no-session',
  '--no-tools',
  '--no-extensions',
  '--no-mcp',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes',
  '--no-context-files',
  '--no-approve',
  '--offline',
  // --no-context-files 不屏蔽全局 SYSTEM.md 和 APPEND_SYSTEM.md，必须分别覆盖。
  '--system-prompt',
  'You are a text-only assistant. Follow the workstation protocol in the user message.',
  '--append-system-prompt',
  'Never access the center machine or treat the temporary directory as a project.'
]

async function invoke(
  cwd: string,
  env: NodeJS.ProcessEnv,
  directory?: PiDirectory,
  signal?: AbortSignal,
  input?: Input
): Promise<ModelCatalog | string> {
  if (signal?.aborted) throw new AgentError(cancelled, 'CANCELLED')
  if (directory && !directory.current()) throw new AgentError(profileChanged, 'PROFILE_CHANGED')
  const { binary, entry } = launcher()
  const args = [entry, ...flags]
  if (directory) args.push('--agent-dir', directory.path)
  if (input) {
    const slash = input.model.indexOf('/')
    if (
      slash <= 0 ||
      !safeModel(input.model) ||
      !safeModel(input.model.slice(slash + 1)) ||
      !input.model.slice(slash + 1) ||
      (input.effort !== undefined && !levels.includes(input.effort))
    )
      throw new AgentError(mismatch, 'MODEL_MISMATCH')
    args.push('--provider', input.model.slice(0, slash), '--model', input.model.slice(slash + 1))
    if (input.effort) args.push('--thinking', input.effort)
  }
  try {
    if (!isAbsolute(cwd) || relative(realpathSync.native(cwd), cwd) !== '' || readdirSync(cwd).length)
      throw Error()
  } catch {
    throw new AgentError('Pi 需要独立的空临时目录。')
  }
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd,
      env: { ...cleanEnv(env), PI_OFFLINE: '1', DO_NOT_TRACK: '1' },
      windowsHide: true,
      shell: false,
      stdio: 'pipe'
    })
    let state: Packet | undefined
    let result: ModelCatalog | string | undefined
    let error: Error | undefined
    let requested = false
    let counted = false
    let accepted = false
    let text = ''
    let partial = ''
    let bytes = 0
    let stopping = false
    let force: NodeJS.Timeout | undefined
    const timer = input ? undefined : setTimeout(() => stop('中心 Pi 请求超时。', 'TIMEOUT'), 15000)
    const abort = () => stop(cancelled, 'CANCELLED')
    function stop(why = '', diagnostic?: AgentError['diagnostic']) {
      if (stopping) return
      stopping = true
      if (why) error = new AgentError(why, diagnostic)
      if (timer) clearTimeout(timer)
      if (why) child.kill('SIGKILL')
      else child.stdin.end()
      force = setTimeout(() => child.kill('SIGKILL'), 1200)
      force.unref()
    }
    function send(type: string, extra: Packet = {}) {
      child.stdin.write(JSON.stringify({ type, id: type, ...extra }) + '\n')
    }
    function handle(msg: Packet) {
      if (msg.type === 'response') {
        if (msg.id !== msg.command || msg.success !== true || !record(msg.data)) return stop(failed)
        if (msg.id === 'get_state' && !state) {
          state = msg.data
          if (
            input &&
            (identifier(state.model) !== input.model ||
              (input.effort && state.thinkingLevel !== input.effort))
          )
            return stop(mismatch, 'MODEL_MISMATCH')
          return send('get_available_models')
        }
        if (msg.id === 'get_available_models' && state && !requested) {
          // CLI 启动期间配置可能被移除或替换，发送提示前再次核对。
          if (directory && !directory.current()) return stop(profileChanged, 'PROFILE_CHANGED')
          let models: ModelCatalog
          try {
            models = catalog(msg.data.models, state)
          } catch {
            return stop(login, 'CATALOG_INVALID')
          }
          if (!input) {
            result = models
            return stop()
          }
          const row = models.data.find((m) => m.model === input.model)
          if (!row || (input.effort && !supportsEffort(row, input.effort)))
            return stop(mismatch, 'MODEL_MISMATCH')
          requested = true
          return send('prompt', { message: input.prompt })
        }
        if (msg.id === 'prompt' && msg.data.disposition === 'started' && requested && !accepted) {
          accepted = true
          return
        }
        return stop(failed)
      }
      if (msg.type === 'tool_execution_start' || msg.type === 'extension_ui_request') return stop(failed)
      if (msg.type === 'auto_retry_start' || msg.type === 'summarization_retry_scheduled')
        return input?.retry?.(...retryCounts(msg.attempt, msg.maxAttempts))
      if (msg.type === 'auto_retry_end' || msg.type === 'summarization_retry_finished')
        return input?.retryEnd?.()
      if (!input) return
      if (
        msg.type === 'message_update' &&
        record(msg.assistantMessageEvent) &&
        msg.assistantMessageEvent.type === 'toolcall_start'
      )
        return stop(failed)
      if (msg.type === 'message_end' && record(msg.message) && msg.message.role === 'assistant') {
        const answer = msg.message
        if (
          answer.provider + '/' + answer.model !== input.model ||
          (input.effort && answer.thinkingLevel !== input.effort)
        )
          return stop(mismatch, 'MODEL_MISMATCH')
        // CLI 可能先报告失败的尝试，再自行重试。只在最终结算时判断是否缺少回复。
        if (answer.stopReason === 'error' && !text) return
        // 本次 run 只允许单条助手回复，不能再把更新帧或结算帧重复计入。
        if (requested && !counted && input.usage) {
          const usage = textUsage(answer.usage, 'pi')
          if (usage) {
            counted = true
            input.usage(usage)
          }
        }
        if (text || answer.stopReason !== 'stop' || !Array.isArray(answer.content)) return stop(failed)
        for (const block of answer.content) {
          if (!record(block)) return stop(failed)
          if (block.type === 'thinking') continue
          if (block.type !== 'text' || typeof block.text !== 'string') return stop(failed)
          text += block.text
        }
      }
      if (msg.type === 'agent_settled') {
        if (!accepted || msg.aborted !== false || !text.trim() || Buffer.byteLength(text) > 1024 * 1024)
          return stop(failed)
        result = text
        stop()
      }
    }
    child.on('error', () => stop(failed))
    child.stdin.on('error', () => stop(failed))
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (s: string) => {
      if (stopping) return
      bytes += Buffer.byteLength(s)
      if (bytes > 32 * 1024 * 1024) return stop(failed)
      partial += s
      let i
      try {
        while (!stopping && (i = partial.indexOf('\n')) >= 0) {
          const value = JSON.parse(partial.slice(0, i))
          partial = partial.slice(i + 1)
          if (!record(value)) return stop(failed)
          input?.activity?.()
          handle(value)
        }
      } catch {
        stop(failed)
      }
    })
    child.once('close', () => {
      clearTimeout(force)
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) return reject(new AgentError(cancelled, 'CANCELLED'))
      if (error || result === undefined) return reject(error ?? new AgentError(failed))
      resolve(result)
    })
    signal?.addEventListener('abort', abort, { once: true })
    send('get_state')
  })
}

export function createPi(environment: NodeJS.ProcessEnv, directory?: PiDirectory): TextAgent {
  return {
    id: 'pi',
    name: 'Pi',
    async models(signal) {
      const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-pi-')))
      try {
        return (await invoke(cwd, environment, directory, signal)) as ModelCatalog
      } finally {
        await rm(cwd, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
    },
    async run(input) {
      return (await invoke(input.cwd, environment, directory, input.signal, input)) as string
    },
    open: (host) => openPi(host, environment, directory)
  }
}

export const pi = createPi(process.env)
