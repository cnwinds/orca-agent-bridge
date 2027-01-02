import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { mcpToolTimeoutMs } from '../core/turn-watch.ts'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative } from 'node:path'
import {
  cleanCatalog,
  safeEffort,
  safeModel,
  supportsEffort,
  type BridgeModel,
  type ModelCatalog
} from '../core/models.ts'
import { cleanEnv } from '../core/platform.ts'
import { textUsage, type Counts } from '../core/meter.ts'
import { nativePrompt } from '../antigravity/mcp.ts'
import { selectedCli } from '../cli/active.ts'
import { versions } from '../cli/versions.ts'
import { openOpenCode } from './opencode-chat.ts'
import { AgentError, type TextAgent } from './types.ts'

type Input = Parameters<TextAgent['run']>[0]
type Packet = Record<string, unknown>
type Query = { signal?: AbortSignal; activity?: () => void; standalone?: boolean }
type Context = { root: string; env: NodeJS.ProcessEnv }
export type OpenCodeSpawn = (
  binary: string,
  args: readonly string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    windowsHide: boolean
    shell: boolean
    stdio: 'pipe' | ['ignore', 'pipe', 'pipe']
  }
) => ChildProcessWithoutNullStreams
const spawnProcess: OpenCodeSpawn = (binary, args, options) =>
  spawn(binary, [...args], options) as ChildProcessWithoutNullStreams
const version = versions.opencode
const packageName = 'opencode-ai'
const agentName = 'bridge'
const unavailable = '中心未找到已验证的 OpenCode ' + version + '，请在运行环境中检查 OpenCode。'
const login = '中心没有可用 OpenCode 模型，请在中心核对 OpenCode 返回的模型列表。'
const failed = '中心 OpenCode 未完成本次请求，请检查登录及模型可用性。'
const mismatch = '中心 OpenCode 的模型或推理强度与所选值不一致，已停止请求。'
const cancelled = 'OpenCode 请求已取消。'
const timeout = '中心 OpenCode 请求超时。'
const record = (x: unknown): x is Packet => !!x && typeof x === 'object' && !Array.isArray(x)

// 直接运行核验过的官方包里的原生二进制，不解释项目目录中的 opencode.cmd 或脚本包装器。
function launcher() {
  return selectedCli('opencode') ?? systemOpenCode()
}
export function systemOpenCode() {
  const win = process.platform === 'win32'
  const home = homedir()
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
  const bin = 'bin/opencode.exe'
  for (const dir of roots) {
    if (!isAbsolute(dir) || /^[/\\]{2}/.test(dir)) continue
    try {
      const root = join(dir, packageName)
      const manifest = join(root, 'package.json')
      if (!existsSync(manifest)) continue
      const meta = JSON.parse(readFileSync(manifest, 'utf8'))
      if (
        meta.name !== packageName ||
        meta.version !== version ||
        typeof meta.bin?.opencode !== 'string' ||
        meta.bin.opencode.replace(/^\.\//, '') !== bin
      )
        continue
      const entry = join(root, bin)
      if (
        !existsSync(entry) ||
        !lstatSync(entry).isFile() ||
        relative(realpathSync.native(entry), entry) !== ''
      )
        continue
      return { binary: realpathSync.native(entry) }
    } catch {
      /* 继续检查其他全局安装目录，不回传路径或异常原文。 */
    }
  }
  throw new AgentError(unavailable, 'CENTER_RUNTIME_FAILED')
}

type Work = { url: string; windows: boolean }
function configuration(providers?: Record<string, unknown>, work?: Work) {
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    update: 'disable',
    share: 'disabled',
    plugin: [],
    mcp: work
      ? { bridge: { type: 'remote', url: work.url, enabled: true, timeout: mcpToolTimeoutMs } }
      : {},
    instructions: [],
    ...(providers && Object.keys(providers).length ? { provider: providers } : {}),
    default_agent: agentName,
    agent: {
      [agentName]: {
        mode: 'primary',
        description: 'Workstation bridge assistant',
        prompt: work
          ? nativePrompt(work.windows)
          : 'You are a text-only assistant. Follow the workstation protocol in the user message. Never access the center machine or treat the temporary directory as a project.',
        tools: { '*': false, ...(work && { 'bridge_*': true }) },
        permission: {
          '*': 'deny',
          bash: 'deny',
          edit: 'deny',
          write: 'deny',
          read: 'deny',
          glob: 'deny',
          grep: 'deny',
          list: 'deny',
          task: 'deny',
          subagent: 'deny',
          webfetch: 'deny',
          websearch: 'deny',
          skill: 'deny',
          question: 'deny',
          external_directory: 'deny',
          doom_loop: 'deny',
          plan_enter: 'deny',
          plan_exit: 'deny',
          ...(work && { 'bridge_*': 'allow' })
        }
      },
      title: { disable: true },
      summary: { disable: true },
      compaction: { disable: true },
      build: { disable: true },
      plan: { disable: true },
      explore: { disable: true },
      general: { disable: true }
    }
  }
}

function childEnv(environment: NodeJS.ProcessEnv, configRoot: string, config: string) {
  const env = cleanEnv(environment)
  // 保留官方登录和模型缓存所在的数据目录，只把配置目录换成受控临时目录。
  for (const key of ['XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'] as const) {
    const value = environment[key]
    if (value && isAbsolute(value)) env[key] = value
  }
  env.XDG_CONFIG_HOME = configRoot
  env.OPENCODE_CONFIG_CONTENT = config
  env.OPENCODE_DISABLE_AUTOUPDATE = '1'
  env.OPENCODE_DISABLE_SHARE = '1'
  env.OPENCODE_DISABLE_PROJECT_CONFIG = '1'
  env.OPENCODE_DISABLE_CLAUDE_CODE = '1'
  env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT = '1'
  env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = '1'
  env.OPENCODE_DISABLE_EXTERNAL_SKILLS = '1'
  env.OPENCODE_DISABLE_DEFAULT_PLUGINS = '1'
  env.OPENCODE_PURE = '1'
  env.DO_NOT_TRACK = '1'
  if (environment.OPENCODE_DISABLE_MODELS_FETCH === '1') env.OPENCODE_DISABLE_MODELS_FETCH = '1'
  return env
}

function context(
  environment: NodeJS.ProcessEnv,
  providers?: Record<string, unknown>,
  work?: Work
): Context {
  try {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-opencode-')))
    const configRoot = join(root, 'config')
    const configDir = join(configRoot, 'opencode')
    mkdirSync(configDir, { recursive: true })
    const text = JSON.stringify(configuration(providers, work))
    writeFileSync(join(configDir, 'opencode.json'), text)
    return { root, env: childEnv(environment, configRoot, text) }
  } catch {
    throw new AgentError(failed)
  }
}

function emptyDirectory(cwd: string): boolean {
  try {
    return (
      isAbsolute(cwd) && relative(realpathSync.native(cwd), cwd) === '' && readdirSync(cwd).length === 0
    )
  } catch {
    return false
  }
}

function identifier(value: Packet): string | undefined {
  if (
    typeof value.providerID !== 'string' ||
    typeof value.id !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value.providerID) ||
    !value.id ||
    !safeModel(value.id) ||
    (value.status !== undefined && value.status !== 'active')
  )
    return
  const full = value.providerID + '/' + value.id
  if (safeModel(full)) return full
}

// 只投影原生 Chat 需要的字段，不转发供应商地址、请求头、选项成本或私有别名。
function catalog(raw: unknown[]): ModelCatalog {
  const data: BridgeModel[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!record(item) || typeof item.id !== 'string') continue
    const model = identifier(item)
    if (!model || seen.has(model)) continue
    const capabilities = record(item.capabilities) ? item.capabilities : {}
    const input = record(capabilities.input) ? capabilities.input : {}
    const output = record(capabilities.output) ? capabilities.output : {}
    if (input.text !== true || (output.text !== undefined && output.text !== true)) continue
    const variants = record(item.variants) ? item.variants : {}
    const efforts: string[] = []
    for (const effort of Object.keys(variants)) {
      if (safeEffort(effort) && !efforts.includes(effort)) efforts.push(effort)
    }
    // 只接受与模型 ID 同文的大小写、空格和分隔符变化，避免转发私有配置别名。
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const compact = (s: string) => s.replace(/[-_ ]/g, '').toLowerCase()
    const id = item.id
    const leaf = id.slice(id.lastIndexOf('/') + 1)
    const friendly =
      /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,99}$/.test(name) &&
      (compact(name) === compact(id) || compact(name) === compact(leaf))
    seen.add(model)
    data.push({
      model,
      displayName: friendly ? name : model,
      isDefault: false,
      supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
        reasoningEffort,
        description: reasoningEffort
      }))
    })
  }
  if (!data.length) throw Error()
  return cleanCatalog({ data, model: '' })
}

// `opencode models --verbose` 每条模型由一行完整 ID 和随后一个 JSON 元数据对象组成。
function parseModels(output: string): unknown[] {
  const items: unknown[] = []
  let expected = ''
  let buffer = ''
  for (const line of output.split(/\r?\n/)) {
    if (!buffer) {
      const text = line.trim()
      if (!text) continue
      if (!text.startsWith('{')) {
        if (!safeModel(text) || !text.includes('/')) throw Error()
        expected = text
        continue
      }
    }
    buffer += line + '\n'
    try {
      const value: unknown = JSON.parse(buffer)
      if (!record(value)) throw Error()
      if (expected && String(value.providerID) + '/' + String(value.id) !== expected) throw Error()
      expected = ''
      buffer = ''
      items.push(value)
    } catch {
      /* 继续累积多行 JSON，直到对象闭合。 */
    }
  }
  if (expected || buffer.trim()) throw Error()
  return items
}

function usageCounts(tokens: Packet): Counts | undefined {
  const cache = record(tokens.cache) ? tokens.cache : {}
  return textUsage(
    {
      input: tokens.input,
      output: tokens.output,
      cacheRead: cache.read,
      cacheWrite: cache.write,
      totalTokens: tokens.total,
      reasoningTokens:
        typeof tokens.reasoning === 'number' && tokens.reasoning > 0 ? tokens.reasoning : undefined
    },
    'pi'
  )
}

function listModels(
  env: NodeJS.ProcessEnv,
  cwd: string,
  { signal, activity, standalone }: Query,
  launch: OpenCodeSpawn
): Promise<string> {
  if (signal?.aborted) return Promise.reject(new AgentError(cancelled, 'CANCELLED'))
  let binary: string
  try {
    binary = launcher().binary
  } catch (error) {
    return Promise.reject(error)
  }
  return new Promise((resolve, reject) => {
    const child = launch(binary, ['models', '--verbose', '--pure'], {
      cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    let bytes = 0
    let error: Error | undefined
    let stopping = false
    let force: NodeJS.Timeout | undefined
    // 只有独立目录查询有限时。会话内核对模型由同一个轮次信号控制。
    const timer = standalone ? setTimeout(() => stop(timeout, 'TIMEOUT'), 15000) : undefined
    const abort = () => stop(cancelled, 'CANCELLED')
    function stop(why: string, diagnostic?: AgentError['diagnostic']) {
      if (stopping) return
      stopping = true
      if (why) error = new AgentError(why, diagnostic)
      clearTimeout(timer)
      child.kill('SIGKILL')
      force = setTimeout(() => child.kill('SIGKILL'), 1200)
      force.unref()
    }
    child.on('error', () => stop(failed))
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (s: string) => {
      if (stopping) return
      bytes += Buffer.byteLength(s)
      if (bytes > 32 * 1024 * 1024) return stop(failed)
      activity?.()
      output += s
    })
    child.once('close', (code) => {
      clearTimeout(force)
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) return reject(new AgentError(cancelled, 'CANCELLED'))
      if (error) return reject(error)
      if (code !== 0) return reject(new AgentError(failed))
      resolve(output)
    })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

async function loadCatalog(
  env: NodeJS.ProcessEnv,
  query: Query,
  launch: OpenCodeSpawn
): Promise<ModelCatalog> {
  let cwd: string
  try {
    cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-opencode-')))
  } catch {
    throw new AgentError(failed)
  }
  try {
    const output = await listModels(env, cwd, query, launch)
    try {
      return catalog(parseModels(output))
    } catch {
      throw new AgentError(login, 'CATALOG_INVALID')
    }
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

function invoke(
  input: Input,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  launch: OpenCodeSpawn
): Promise<string> {
  if (signal.aborted) return Promise.reject(new AgentError(cancelled, 'CANCELLED'))
  let binary: string
  try {
    binary = launcher().binary
  } catch (error) {
    return Promise.reject(error)
  }
  const args = ['run', '--format', 'json', '--agent', agentName, '--model', input.model, '--pure']
  if (input.effort) args.push('--variant', input.effort)
  return new Promise((resolve, reject) => {
    const child = launch(binary, args, {
      cwd: input.cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: 'pipe'
    })
    let result: string | undefined
    let error: Error | undefined
    let text = ''
    let steps = 0
    let finished = false
    let counted = false
    let partial = ''
    let bytes = 0
    let stopping = false
    let force: NodeJS.Timeout | undefined
    const abort = () => stop(cancelled, 'CANCELLED')
    function stop(why = '', diagnostic?: AgentError['diagnostic']) {
      if (stopping) return
      stopping = true
      if (why) error = new AgentError(why, diagnostic)
      if (why) child.kill('SIGKILL')
      force = setTimeout(() => child.kill('SIGKILL'), 1200)
      force.unref()
    }
    function handle(msg: Packet) {
      if (finished) return stop(failed)
      if (msg.type === 'reasoning') return
      if (msg.type === 'step_start') {
        steps += 1
        if (steps > 1) return stop(failed)
        return
      }
      if (msg.type === 'text') {
        const part = msg.part
        if (!record(part) || part.type !== 'text' || typeof part.text !== 'string') return stop(failed)
        text += part.text
        if (Buffer.byteLength(text) > 1024 * 1024) return stop(failed)
        return
      }
      if (msg.type === 'step_finish') {
        const part = msg.part
        if (
          steps !== 1 ||
          !record(part) ||
          part.reason !== 'stop' ||
          !text.trim() ||
          Buffer.byteLength(text) > 1024 * 1024
        )
          return stop(failed)
        finished = true
        result = text
        if (!counted && input.usage && record(part.tokens)) {
          const usage = usageCounts(part.tokens)
          if (usage) {
            counted = true
            input.usage(usage)
          }
        }
        return
      }
      if (msg.type === 'tool_use' || msg.type === 'tool_call' || msg.type === 'error')
        return stop(failed)
      return stop(failed)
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
          const line = partial.slice(0, i).trim()
          partial = partial.slice(i + 1)
          if (!line) continue
          const value: unknown = JSON.parse(line)
          if (!record(value)) return stop(failed)
          input.activity?.()
          handle(value)
        }
      } catch {
        stop(failed)
      }
    })
    child.once('close', (code) => {
      clearTimeout(force)
      signal.removeEventListener('abort', abort)
      if (signal.aborted) return reject(new AgentError(cancelled, 'CANCELLED'))
      if (error) return reject(error)
      if (code !== 0 || result === undefined) return reject(new AgentError(failed))
      resolve(result)
    })
    signal.addEventListener('abort', abort, { once: true })
    child.stdin.end(input.prompt)
  })
}

async function check(
  env: NodeJS.ProcessEnv,
  model: string,
  effort: string | undefined,
  query: Query,
  launch: OpenCodeSpawn
) {
  const slash = model.indexOf('/')
  if (
    slash <= 0 ||
    !safeModel(model) ||
    !safeModel(model.slice(slash + 1)) ||
    !model.slice(slash + 1) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(model.slice(0, slash)) ||
    (effort !== undefined && !safeEffort(effort))
  )
    throw new AgentError(mismatch, 'MODEL_MISMATCH')
  const row = (await loadCatalog(env, query, launch)).data.find((m) => m.model === model)
  if (!row || (effort !== undefined && !supportsEffort(row, effort)))
    throw new AgentError(mismatch, 'MODEL_MISMATCH')
}

export type OpenCodeOptions = { providers?: Record<string, unknown>; spawn?: OpenCodeSpawn }

export function createOpenCode(
  environment: NodeJS.ProcessEnv = process.env,
  options: OpenCodeOptions = {}
): TextAgent {
  const launch = options.spawn ?? spawnProcess
  return {
    id: 'opencode',
    name: 'OpenCode',
    async models(signal) {
      if (signal?.aborted) throw new AgentError(cancelled, 'CANCELLED')
      const ctx = context(environment, options.providers)
      try {
        return await loadCatalog(ctx.env, { signal, standalone: true }, launch)
      } finally {
        await rm(ctx.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
    },
    async run(input: Input) {
      if (input.signal.aborted) throw new AgentError(cancelled, 'CANCELLED')
      if (!emptyDirectory(input.cwd)) throw new AgentError('OpenCode 需要独立的空临时目录。')
      const ctx = context(environment, options.providers)
      try {
        await check(ctx.env, input.model, input.effort, input, launch)
        return await invoke(input, ctx.env, input.signal, launch)
      } finally {
        await rm(ctx.root, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
    },
    open: async (host) =>
      openOpenCode(host, {
        binary: launcher().binary,
        context: (url) => context(environment, options.providers, { url, windows: host.windows }),
        check: (env, model, effort, query) => check(env, model, effort, query, launch),
        usage: usageCounts,
        messages: { failed, cancelled }
      })
  }
}

export const opencode = createOpenCode(process.env)
