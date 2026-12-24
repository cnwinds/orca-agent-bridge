import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import {
  cleanCatalog,
  safeModel,
  supportsEffort,
  type BridgeModel,
  type ModelCatalog
} from '../core/models.ts'
import { cleanEnv } from '../core/platform.ts'
import { textUsage } from '../core/meter.ts'
import type { TextAgent } from './types.ts'

type Input = Parameters<TextAgent['run']>[0]
type Packet = Record<string, unknown>
type PiDirectory = { path: string; current: () => boolean }
const version = '1.8.0'
const packageName = '@earendil-works/pi-coding-agent'
const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const unavailable = '中心未找到已验证的 Pi ' + version + '，请检查全局 npm 安装和 Node.js。'
const login = '中心没有可用 Pi 模型，请在中心启动 pi 并通过 /login 登录。'
const failed = '中心 Pi 未完成本次请求，请检查登录及模型可用性。'
const mismatch = '中心 Pi 的模型或推理强度与所选值不一致，已停止请求。'
const cancelled = 'Pi 请求已取消。'
const profileChanged = '中心 Pi 配置已变化，请在中心刷新账号。'
const record = (x: unknown): x is Packet => !!x && typeof x === 'object' && !Array.isArray(x)

// 直接运行全局官方包，避免解释项目目录里的 pi.cmd、脚本包装器或工作机传来的路径。
function launcher() {
  const win = process.platform === 'win32'
  const home = homedir()
  const nodePaths = win
    ? [
        ...(process.env.PATH ?? process.env.Path ?? '')
          .split(';')
          .filter((dir) => /^[A-Z]:\\Program Files\\nodejs\\?$/i.test(dir))
          .map((dir) => join(dir, 'node.exe')),
        join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
        join(home, 'AppData/Local/Programs/nodejs/node.exe')
      ]
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']
  if (/^node(?:\.exe)?$/i.test(basename(process.execPath))) nodePaths.unshift(process.execPath)
  const roots = win
    ? [join(process.env.APPDATA || join(home, 'AppData/Roaming'), 'npm/node_modules')]
    : [
        join(home, '.npm-global/lib/node_modules'),
        join(home, '.local/lib/node_modules'),
        '/opt/homebrew/lib/node_modules',
        '/usr/local/lib/node_modules',
        '/usr/lib/node_modules',
        join(dirname(process.execPath), '../lib/node_modules')
      ]
  try {
    const node = nodePaths.find(
      (path) => isAbsolute(path) && !/^[/\\]{2}/.test(path) && existsSync(path)
    )
    if (node) {
      const binary = realpathSync.native(node)
      for (const dir of roots) {
        const root = join(dir, packageName)
        const entry = join(root, 'dist/bundle/cli.js')
        if (!isAbsolute(dir) || /^[/\\]{2}/.test(dir) || !existsSync(entry)) continue
        if (!lstatSync(entry).isFile() || relative(realpathSync.native(entry), entry) !== '') continue
        const meta = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
        if (
          meta.name === packageName &&
          meta.version === version &&
          meta.bin?.pi === 'dist/bundle/cli.js'
        )
          return { binary, entry }
      }
    }
  } catch {
    /* 不回传中心安装路径或异常原文。 */
  }
  throw Error(unavailable)
}

function identifier(value: unknown) {
  if (
    !record(value) ||
    typeof value.provider !== 'string' ||
    typeof value.id !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value.provider) ||
    !safeModel(value.id) ||
    !value.id ||
    value.api === 'pi-virtual' ||
    (value.type !== undefined && value.type !== 'chat') ||
    !Array.isArray(value.input) ||
    !value.input.includes('text')
  )
    return
  const full = value.provider + '/' + value.id
  if (safeModel(full)) return full
}

// RPC 结果含完整供应商配置，严格白名单投影。档位规则与 Pi 1.8 的 getSupportedThinkingLevels 一致。
function catalog(raw: unknown, state: Packet): ModelCatalog {
  if (!Array.isArray(raw)) throw Error()
  const selected = identifier(state.model)
  const data: BridgeModel[] = []
  for (const item of raw) {
    const model = identifier(item)
    if (!model) continue
    const map = record(item.thinkingLevelMap) ? item.thinkingLevelMap : {}
    const choices =
      item.reasoning === true
        ? levels.filter(
            (level) =>
              map[level] !== null && (!['xhigh', 'max'].includes(level) || map[level] !== undefined)
          )
        : []
    // 只接受与模型 ID 同文的大小写、空格和分隔符变化，避免转发私有配置别名。
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const compact = (s: string) => s.replace(/[-_ ]/g, '').toLowerCase()
    const friendly =
      /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,99}$/.test(name) && compact(name) === compact(item.id)
    const row: BridgeModel = {
      model,
      displayName: friendly ? name : model,
      isDefault: model === selected,
      supportedReasoningEfforts: choices.map((reasoningEffort) => ({
        reasoningEffort,
        description: reasoningEffort
      }))
    }
    if (row.isDefault && supportsEffort(row, state.thinkingLevel))
      row.defaultReasoningEffort = state.thinkingLevel
    data.push(row)
  }
  return cleanCatalog({ data, model: selected })
}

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
  if (signal?.aborted) throw Error(cancelled)
  if (directory && !directory.current()) throw Error(profileChanged)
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
      throw Error(mismatch)
    args.push('--provider', input.model.slice(0, slash), '--model', input.model.slice(slash + 1))
    if (input.effort) args.push('--thinking', input.effort)
  }
  try {
    if (!isAbsolute(cwd) || relative(realpathSync.native(cwd), cwd) !== '' || readdirSync(cwd).length)
      throw Error()
  } catch {
    throw Error('Pi 需要独立的空临时目录。')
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
    let error = ''
    let requested = false
    let counted = false
    let accepted = false
    let text = ''
    let partial = ''
    let bytes = 0
    let stopping = false
    let force: NodeJS.Timeout | undefined
    const timer = setTimeout(() => stop('中心 Pi 请求超时。'), input ? 180000 : 15000)
    const abort = () => stop(cancelled)
    function stop(why = '') {
      if (stopping) return
      stopping = true
      error = why
      clearTimeout(timer)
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
            return stop(mismatch)
          return send('get_available_models')
        }
        if (msg.id === 'get_available_models' && state && !requested) {
          // CLI 启动期间配置可能被移除或替换，发送提示前再次核对。
          if (directory && !directory.current()) return stop(profileChanged)
          let models: ModelCatalog
          try {
            models = catalog(msg.data.models, state)
          } catch {
            return stop(login)
          }
          if (!input) {
            result = models
            return stop()
          }
          const row = models.data.find((m) => m.model === input.model)
          if (!row || (input.effort && !supportsEffort(row, input.effort))) return stop(mismatch)
          requested = true
          return send('prompt', { message: input.prompt })
        }
        if (msg.id === 'prompt' && msg.data.disposition === 'started' && requested && !accepted) {
          accepted = true
          return
        }
        return stop(failed)
      }
      if (
        [
          'tool_execution_start',
          'extension_ui_request',
          'auto_retry_start',
          'auto_compaction_start'
        ].includes(String(msg.type))
      )
        return stop(failed)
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
          return stop(mismatch)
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
          handle(value)
        }
      } catch {
        stop(failed)
      }
    })
    child.once('close', () => {
      clearTimeout(force)
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) return reject(Error(cancelled))
      if (error || result === undefined) return reject(Error(error || failed))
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
    }
  }
}

export const pi = createPi(process.env)
