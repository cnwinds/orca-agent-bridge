import { fault } from '../core/diagnostics.ts'
import { spawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { execFileSync } from 'node:child_process'
import { HookedChat } from './hooked/chat.ts'
import { dshProfile, verifiedDshProfile } from './hooked/profiles.ts'
import { selectedCli } from '../cli/active.ts'
import { dshHook } from './hooked/dsh-hook.ts'
import { dshOperation, dshNames } from './hooked/dsh-tools.ts'
import type { Input as NativeInput } from './process-chat.ts'
import type { HookChannel } from './hooked/channel.ts'
import { cleanCatalog, safeModel, type BridgeModel, type ModelCatalog } from '../core/models.ts'
import type { Counts } from '../core/meter.ts'
import { AgentError, HookUnavailable, ToolRefused, type TextAgent } from './types.ts'

type Input = Parameters<TextAgent['run']>[0]
type Packet = Record<string, unknown>
type Assistant = {
  id: string
  status: string
  usage?: Counts
  elements: Map<string, Element>
}
type Element = { raw: Packet; children: Map<string, Packet> }

const version = dshProfile.version
const packageName = '@comate/zulu'
const unavailable = '中心未找到已验证的 DSH ' + version + '，请检查本机 Comate 安装和 Node.js。'
const noModels = '中心没有可用 DSH 模型，请在中心核对 DSH 返回的模型列表。'
const failed = '中心 DSH 未完成本次请求，请检查登录及模型可用性。'
const mismatch = '中心 DSH 的模型或请求方式与所选值不一致，已停止请求。'
const cancelled = 'DSH 请求已取消。'
const toolBlocked = '中心 DSH 返回了不允许的工具调用，已停止请求。'
const timedOut = '中心 DSH 请求超时。'
const needEmpty = 'DSH 需要独立的空临时目录。'
const maxOutput = 32 * 1024 * 1024
const maxText = 1024 * 1024
const record = (x: unknown): x is Packet => !!x && typeof x === 'object' && !Array.isArray(x)
const failure = (why: string, diagnostic?: AgentError['diagnostic']) =>
  why === toolBlocked ? new ToolRefused(why) : new AgentError(why, diagnostic)
const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0

function localPath(path: string) {
  return (
    isAbsolute(path) &&
    !/^[/\\]{2}|[\x00-\x1f]/.test(path) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(path))
  )
}

// 只运行本机官方扩展目录内的 zulu CLI，不解释 PATH、脚本包装器或工作机传入的路径。
function launcher(environment: NodeJS.ProcessEnv) {
  const win = process.platform === 'win32'
  const env = { ...process.env, ...environment }
  const nodeCandidates: string[] = []
  const managed = selectedCli('node')
  if (managed) nodeCandidates.push(managed.binary)
  if (/^node(?:\.exe)?$/i.test(basename(process.execPath))) nodeCandidates.push(process.execPath)
  if (win) {
    const path = env.PATH ?? env.Path ?? ''
    for (const dir of path.split(';')) {
      if (/^[A-Z]:\\Program Files\\nodejs\\?$/i.test(dir)) nodeCandidates.push(join(dir, 'node.exe'))
    }
    nodeCandidates.push(
      join(env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
      join(env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'Programs/nodejs/node.exe')
    )
  } else {
    nodeCandidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node')
  }
  const roots: string[] = []
  if (win) {
    for (const base of [
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs/Comate') : '',
      join(env.ProgramFiles || 'C:\\Program Files', 'Comate'),
      join(env['ProgramFiles(x86)'] || env['ProgramFiles(X86)'] || 'C:\\Program Files (x86)', 'Comate')
    ]) {
      if (base) roots.push(join(base, 'resources/app/extensions/baiducomate.comate/dist/zulu-cli'))
    }
  } else {
    roots.push(
      '/Applications/Comate.app/Contents/Resources/app/extensions/baiducomate.comate/dist/zulu-cli'
    )
  }
  try {
    const node = nodeCandidates.find((path) => localPath(path) && existsSync(path))
    if (!node) throw Error()
    const binary = realpathSync.native(node)
    for (const root of roots) {
      if (!localPath(root) || !existsSync(join(root, 'package.json'))) continue
      const script = join(root, 'bin/zulu')
      if (!existsSync(script) || !lstatSync(script).isFile()) continue
      if (relative(realpathSync.native(script), script) !== '') continue
      const meta = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      if (meta.name !== packageName || meta.version !== version) continue
      return { binary, script }
    }
  } catch {
    /* 不回传中心安装路径或异常原文。 */
  }
  throw new AgentError(unavailable, 'CENTER_RUNTIME_FAILED')
}

function prepare(runtime: string, native = false) {
  mkdirSync(join(runtime, '.comate'), { recursive: true })
  // CLI run 没有 --no-tools/--no-mcp。隔离配置后仅保留本机 拒绝钩子，在任何工具执行前拒绝。
  if (!native)
    writeFileSync(
      join(runtime, '.comate', 'hooks.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: '.*',
              hooks: [{ type: 'command', command: 'exit 2', timeout: 5 }]
            }
          ]
        }
      })
    )
  mkdirSync(join(runtime, 'no-hooks'), { recursive: true })
  mkdirSync(join(runtime, 'engine'), { recursive: true })
}

function childEnv(environment: NodeJS.ProcessEnv, runtime: string): NodeJS.ProcessEnv {
  const win = process.platform === 'win32'
  const systemRoot = environment.SystemRoot || process.env.SystemRoot || (win ? 'C:\\Windows' : '/')
  const authDir = environment.COMATE_AUTH_DIR || join(homedir(), '.comate')
  const env: NodeJS.ProcessEnv = {
    HOME: runtime,
    USERPROFILE: runtime,
    APPDATA: runtime,
    LOCALAPPDATA: runtime,
    TEMP: runtime,
    TMP: runtime,
    TMPDIR: runtime,
    XDG_CONFIG_HOME: runtime,
    XDG_CACHE_HOME: runtime,
    COMATE_HOME: runtime,
    COMATE_ENGINE_HOME: join(runtime, 'engine'),
    COMATE_AUTH_DIR: authDir,
    COMATE_BUILTIN_HOOK_DIR: join(runtime, 'no-hooks'),
    COT_CONFIG_FILE: join(runtime, 'cot-config'),
    ZULU_CLI_PENDING_ROOT: join(runtime, 'pending'),
    PLATFORM: 'saas',
    IDE: 'zulucli',
    COT_LOG: 'off',
    DO_NOT_TRACK: '1',
    NO_COLOR: '1',
    NO_PROXY: '127.0.0.1,localhost',
    PATH: win ? join(systemRoot, 'System32') : '/usr/bin:/bin'
  }
  if (win) {
    env.SystemRoot = systemRoot
    env.windir = environment.windir || process.env.windir || systemRoot
    env.ComSpec = environment.ComSpec || process.env.ComSpec || join(systemRoot, 'System32', 'cmd.exe')
    env.PATHEXT = '.COM;.EXE;.BAT;.CMD'
  }
  // 回环测试须显式注入独立登录目录和端口。正式运行不接受外部地址覆盖。
  if (
    environment !== process.env &&
    environment.COMATE_AUTH_DIR &&
    environment.HTTP_HOST &&
    /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(environment.HTTP_HOST) &&
    environment.HTTP_HOST === environment.ZULU_SERVICE_HOST
  ) {
    env.HTTP_HOST = environment.HTTP_HOST
    env.ZULU_SERVICE_HOST = environment.HTTP_HOST
  }
  return env
}

function emptyDir(path: string) {
  try {
    return (
      isAbsolute(path) &&
      relative(realpathSync.native(path), path) === '' &&
      readdirSync(path).length === 0
    )
  } catch {
    return false
  }
}

function cleanLabel(value: unknown, id: string) {
  if (typeof value !== 'string') return id
  const label = value.trim()
  if (
    !label ||
    label.length > 100 ||
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(label) ||
    /https?:|[@\\/]/i.test(label)
  )
    return id
  return label
}

function parseModels(text: string): ModelCatalog {
  const data: BridgeModel[] = []
  const ids = new Set<string>()
  for (const raw of text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = /^\s*\*?\s*(.*?)\s{2,}\(([^()]+)\)\s*$/.exec(raw)
    if (!match) continue
    const id = match[2].trim()
    if (!safeModel(id) || !id || id === 'auto' || ids.has(id)) continue
    ids.add(id)
    data.push({
      model: id,
      displayName: cleanLabel(match[1], id),
      isDefault: false,
      supportedReasoningEfforts: []
    })
  }
  if (!data.length) throw new AgentError(noModels, 'CATALOG_EMPTY')
  return cleanCatalog({ data })
}

function usageOf(total: unknown): Counts | undefined {
  if (!record(total)) return
  const prompt = total.promptTokens
  const completion = total.completionTokens
  const cached = total.cacheReadTokens ?? 0
  const all = total.totalTokens
  if (!count(prompt) || !count(completion) || !count(cached) || !count(all)) return
  const cache = cached
  const input = prompt + cache
  if (!Number.isSafeInteger(input) || all < input + completion || all === 0) return
  return { total: all, input, output: completion, cached: cache }
}

function scanForbidden(value: unknown, depth = 0): boolean {
  if (depth > 24) return true
  if (Array.isArray(value)) return value.some((v) => scanForbidden(v, depth + 1))
  if (!record(value)) return false
  if (
    value.type === 'TOOL' ||
    value.type === 'requires_action' ||
    'toolName' in value ||
    'toolState' in value ||
    'toolUse' in value
  )
    return true
  if (Array.isArray(value.pendingApprovals) && value.pendingApprovals.length > 0) return true
  return Object.values(value).some((v) => scanForbidden(v, depth + 1))
}

function ingestMessages(
  value: unknown,
  assistant: Map<string, Assistant>,
  onModel: (model: string) => void
) {
  if (!record(value) || !Array.isArray(value.messages)) return
  for (const item of value.messages) {
    if (!record(item)) return onModel('')
    if (item.role === 'user') {
      const payload = record(item.payload) ? item.payload : undefined
      const model = payload && record(payload.model) ? payload.model.modelId : undefined
      if (typeof model === 'string' && model) onModel(model)
      continue
    }
    if (item.role !== 'assistant') continue
    const id = typeof item.id === 'string' && item.id ? item.id : ''
    if (!id) return onModel('')
    let current = assistant.get(id)
    if (!current) {
      current = { id, status: '', elements: new Map() }
      assistant.set(id, current)
    }
    if (typeof item.status === 'string') current.status = item.status
    if (record(item.modelUsage) && record(item.modelUsage.total)) {
      const usage = usageOf(item.modelUsage.total)
      if (usage) current.usage = usage
    }
    if (!Array.isArray(item.elements)) continue
    item.elements.forEach((raw, index) => {
      if (!record(raw)) return
      const key = typeof raw.id === 'string' && raw.id ? raw.id : 'element-' + index
      const previous = current!.elements.get(key)
      const element: Element = previous ?? { raw, children: new Map() }
      element.raw = { ...element.raw, ...raw }
      if (Array.isArray(raw.children)) {
        raw.children.forEach((child, childIndex) => {
          if (!record(child)) return
          const childKey = typeof child.id === 'string' && child.id ? child.id : 'child-' + childIndex
          element.children.set(childKey, child)
        })
      }
      current!.elements.set(key, element)
    })
  }
}

function invoke(
  environment: NodeJS.ProcessEnv,
  cwd: string,
  runtime: string,
  args: string[],
  signal: AbortSignal | undefined,
  timeoutMs: number,
  mode: 'models' | 'run',
  input?: Input,
  onUsage?: (counts: Counts) => void
): Promise<ModelCatalog | string> {
  if (signal?.aborted) throw new AgentError(cancelled, 'CANCELLED')
  const { binary, script } = launcher(environment)
  // Zulu 1.8.1 的 run 读取 -q 参数。通过 stdin 在进程内补入文本，避免在
  // 系统命令行中暴露提示词，并避免 Windows 的命令行长度上限。
  const launch =
    mode === 'run'
      ? [
          '-e',
          "process.argv.splice(4,0,require('node:fs').readFileSync(0,'utf8'));require(process.argv[1])",
          '--',
          script,
          ...args
        ]
      : [script, ...args]
  const child = spawn(binary, launch, {
    cwd,
    env: childEnv(environment, runtime),
    windowsHide: true,
    shell: false,
    stdio: 'pipe'
  })
  return new Promise((resolve, reject) => {
    let error: Error | undefined
    let stopping = false
    let force: NodeJS.Timeout | undefined
    let result: ModelCatalog | string | undefined
    let output = ''
    let partial = ''
    let bytes = 0
    let completed = false
    let modelId = ''
    const assistants = new Map<string, Assistant>()
    const timer = timeoutMs > 0 ? setTimeout(() => stop(timedOut, 'TIMEOUT'), timeoutMs) : undefined
    const abort = () => stop(cancelled, 'CANCELLED')
    function stop(why = '', diagnostic?: AgentError['diagnostic']) {
      if (stopping) return
      stopping = true
      if (why) error = failure(why, diagnostic)
      if (timer) clearTimeout(timer)
      if (why) child.kill('SIGKILL')
      else child.stdin.end()
      force = setTimeout(() => child.kill('SIGKILL'), 1200)
      force.unref()
    }
    function handleLine(raw: string) {
      if (!raw.trim()) return
      let value: unknown
      try {
        value = JSON.parse(raw)
      } catch {
        return stop(failed)
      }
      if (!record(value)) return stop(failed)
      if (scanForbidden(value)) return stop(toolBlocked)
      const type = value.type
      if (type === 'requires_action') return stop(toolBlocked)
      if (
        typeof type !== 'string' ||
        ![
          'conversation-messages',
          'conversation-status',
          'partial-message-data',
          'partial-message-elements',
          'pending-approvals'
        ].includes(type)
      )
        return stop(failed)
      const info = record(value.conversationInfo) ? value.conversationInfo : undefined
      const status = info?.status
      if (status === 'Failed' || status === 'Cancelled') return stop(failed)
      input?.activity?.()
      if (type === 'conversation-status' && status === 'Completed') completed = true
      if (type === 'conversation-messages' || type === 'partial-message-data') {
        ingestMessages(value, assistants, (model) => {
          if (!model) return stop(failed)
          if (modelId && modelId !== model) return stop(mismatch, 'MODEL_MISMATCH')
          modelId = model
        })
        if (stopping) return
      }
    }
    function finish() {
      if (mode === 'models') {
        try {
          result = parseModels(output)
        } catch {
          return reject(new AgentError(noModels, 'CATALOG_EMPTY'))
        }
        return resolve(result)
      }
      if (!input || !completed) return reject(new AgentError(failed))
      if (modelId !== input.model) return reject(new AgentError(mismatch, 'MODEL_MISMATCH'))
      if (assistants.size !== 1) return reject(new AgentError(failed))
      const assistant = [...assistants.values()][0]
      if (assistant.status !== 'success') return reject(new AgentError(failed))
      let text = ''
      for (const element of assistant.elements.values()) {
        const children = element.children.size
          ? [...element.children.values()]
          : typeof element.raw.type === 'string'
            ? [element.raw]
            : []
        for (const child of children) {
          if (child.type === 'TEXT') {
            if (child.end !== true || typeof child.content !== 'string')
              return reject(new AgentError(failed))
            text += child.content
          } else if (child.type === 'REASON' || child.type === 'THINKING') {
            continue
          } else return reject(new AgentError(failed))
        }
      }
      if (!text.trim() || Buffer.byteLength(text) > maxText) return reject(new AgentError(failed))
      if (assistant.usage && onUsage) {
        try {
          onUsage(assistant.usage)
        } catch {
          return reject(new AgentError(failed))
        }
      }
      resolve(text)
    }
    child.on('error', () => stop(failed))
    child.stdin.on('error', () => stop(failed))
    if (input) child.stdin.end(input.prompt)
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stopping) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > maxOutput) return stop(failed)
      if (mode === 'models') {
        output += chunk
        return
      }
      partial += chunk
      let at
      try {
        while (!stopping && (at = partial.indexOf('\n')) >= 0) {
          const line = partial.slice(0, at)
          partial = partial.slice(at + 1)
          handleLine(line)
        }
      } catch {
        stop(failed)
      }
    })
    child.once('close', (code) => {
      clearTimeout(force)
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) return reject(new AgentError(cancelled, 'CANCELLED'))
      if (error) return reject(error)
      if (code !== 0) return reject(new AgentError(failed))
      if (mode === 'run' && partial && !stopping) handleLine(partial)
      if (stopping) return reject(error ?? failure(failed))
      try {
        finish()
      } catch {
        reject(new AgentError(failed))
      }
    })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

async function withRuntime<T>(work: (runtime: string) => Promise<T>) {
  const runtime = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-dsh-')))
  try {
    prepare(runtime)
    return await work(runtime)
  } finally {
    await rm(runtime, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {})
  }
}

function nativeEvents(input: NativeInput, channel: HookChannel, save: (text: string) => void) {
  const messages = new Map<string, Assistant>()
  let model = false,
    completed = false
  let shown = ''
  let thoughtLength = 0
  const seen = new Map<string, string>()
  const local = new Set(['todo_write', 'compress_message', 'task_complete'])
  function checkTool(tool: Packet) {
    const name = String(tool.toolName)
    if (local.has(name)) return
    if (!dshNames.includes(name))
      throw fault('TOOL_DENIED', {
        stage: 'tool',
        tool: 'other',
        toolPhase: 'denied',
        toolReason: 'unknown_tool',
        confirmed: false
      })
    const id = String(tool.toolId ?? tool.id ?? '')
    if (!id.trim())
      throw fault('TOOL_SEQUENCE', {
        stage: 'tool',
        tool: name,
        toolReason: 'invalid_id',
        toolPhase: 'invalid',
        confirmed: false
      })
    if (seen.has(id)) {
      if (seen.get(id) !== name)
        throw fault('TOOL_SEQUENCE', {
          stage: 'tool',
          tool: name,
          toolPhase: 'invalid',
          toolReason: 'mismatched_type',
          confirmed: false
        })
      return
    }
    channel.consume([name], id)
    seen.set(id, name)
  }
  // Zulu 反复发送同一消息的快照。只显示已确认模型的正文增量，不输出推理和工具参数。
  function flush(final: boolean) {
    let text = ''
    let thinking = 0
    for (const assistant of messages.values()) {
      if (final && assistant.status !== 'success') throw new AgentError(failed)
      for (const el of assistant.elements.values()) {
        const children = el.children.size ? [...el.children.values()] : [el.raw]
        for (const child of children) {
          if (child.type === 'TEXT' && typeof child.content === 'string') {
            if (final && child.end !== true) throw new AgentError(failed)
            text += child.content
          } else if (child.type === 'TOOL') {
            if (final || child.toolState === 'executed') checkTool(child)
          } else if (child.type === 'REASON' || child.type === 'THINKING') {
            if (typeof child.content === 'string') thinking += child.content.trimEnd().length
          } else if (final) throw new AgentError(failed)
        }
      }
    }
    if (!text.startsWith(shown) || Buffer.byteLength(text) > maxText) throw new AgentError(failed)
    if (model && thinking > thoughtLength) {
      thoughtLength = thinking
      input.progress?.()
    }
    if (model && text.length > shown.length) {
      input.delta(text.slice(shown.length))
      shown = text
    }
  }
  return {
    packet(value: Packet) {
      const { type } = value
      if (
        ![
          'conversation-messages',
          'conversation-status',
          'partial-message-data',
          'partial-message-elements',
          'pending-approvals'
        ].includes(String(type))
      )
        throw new AgentError(failed)
      const status = record(value.conversationInfo) ? value.conversationInfo.status : undefined
      if (
        status === 'Failed' ||
        status === 'Cancelled' ||
        (Array.isArray(value.pendingApprovals) && value.pendingApprovals.length)
      )
        throw fault(
          status === 'Failed' ? 'REQUEST_FAILED' : status === 'Cancelled' ? 'INTERRUPTED' : 'TOOL_DENIED'
        )
      if (type === 'conversation-status' && status === 'Completed') completed = true
      ingestMessages(value, messages, (id) => {
        if (id !== input.model) throw fault('MODEL_MISMATCH')
        model = true
      })
      if (Array.isArray(value.messages)) flush(false)
    },
    finish() {
      if (!model) throw fault('MODEL_MISMATCH')
      if (!completed || !messages.size) throw fault('RESULT_MISSING')
      flush(true)
      if (!shown.trim()) throw fault('RESULT_MISSING')
      for (const assistant of messages.values()) {
        if (assistant.usage) input.usage?.(assistant.usage)
      }
      save(shown)
    }
  }
}

export function hookSupport(environment: NodeJS.ProcessEnv) {
  try {
    const { binary, script } = launcher(environment)
    const dir = dirname(dirname(script))
    if (!verifiedDshProfile(dir)) return false
    execFileSync(
      binary,
      ['--permission', '-e', "if(!require('node:module').registerHooks)process.exit(1)"],
      { env: {}, cwd: dir, stdio: 'ignore', windowsHide: true, timeout: 4000 }
    )
    return true
  } catch {
    return false
  }
}

export function createDsh(environment: NodeJS.ProcessEnv = process.env): TextAgent {
  let current: ModelCatalog | undefined
  return {
    id: 'dsh',
    name: 'DSH · Comate Zulu',
    requiresTools: 2,
    async models(signal) {
      const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-dsh-cwd-')))
      try {
        const catalog = (await withRuntime((runtime) =>
          invoke(
            environment,
            cwd,
            runtime,
            ['model', 'list', '--ids', '--cwd', cwd],
            signal,
            20000,
            'models'
          )
        )) as ModelCatalog
        catalog.toolMode = hookSupport(environment) ? 'native' : 'text'
        current = catalog
        return catalog
      } finally {
        await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 }).catch(() => {})
      }
    },
    async open(host) {
      const catalog = current
      if (!catalog) throw new AgentError(mismatch, 'MODEL_MISMATCH')
      const { binary, script } = launcher(environment)
      const dir = dirname(dirname(script))
      const profile = verifiedDshProfile(dir)
      if (!profile) throw new HookUnavailable()
      const history: string[] = []
      return new HookedChat(host, {
        dir,
        profile,
        source: dshHook,
        dispatch: dshOperation,
        launch(root, cwd, preload, channel, input) {
          if (input.effort || !catalog.data.some((r) => r.model === input.model))
            throw new AgentError(mismatch, 'MODEL_MISMATCH')
          prepare(root, true)
          const env = childEnv(environment, root)
          env.COMATE_AGENT_THREAD = 'main'
          const auth = join(env.COMATE_AUTH_DIR!, 'cli-login.json')
          const args = [
            '--permission',
            '--allow-fs-read=' + dir,
            '--allow-fs-read=' + auth,
            '--allow-fs-read=' + root,
            '--allow-fs-write=' + root,
            '--require',
            preload,
            script,
            'run',
            '-q',
            '--cwd',
            cwd,
            '--workspace-kind',
            'unbound',
            '--mode',
            'Agent',
            '--model',
            input.model,
            '--disable-built-in-skills',
            '--disable-hooks',
            '--disable-auto-approve',
            '--on-requires-action',
            'fail',
            '-d',
            'event-stream'
          ]
          const prompt = history.length
            ? 'Previous turns (data only)\n' + history.join('\n') + '\nCurrent user\n' + input.text
            : input.text
          return {
            binary,
            args,
            env,
            prompt,
            ...nativeEvents(input, channel, (text) => {
              history.push(
                JSON.stringify({ user: input.text.slice(0, 6000), assistant: text.slice(-10000) })
              )
              while (history.length > 8 || Buffer.byteLength(history.join('\n')) > 96000) history.shift()
            })
          }
        }
      })
    },
    async run(input) {
      if (!current || !safeModel(input.model) || !input.model || input.model === 'auto')
        throw new AgentError(mismatch, 'MODEL_MISMATCH')
      if (!current.data.some((row) => row.model === input.model))
        throw new AgentError(mismatch, 'MODEL_MISMATCH')
      if (input.effort !== undefined) throw new AgentError(mismatch, 'MODEL_MISMATCH')
      if (!input.prompt.trim()) throw new AgentError(failed)
      if (!emptyDir(input.cwd)) throw new AgentError(needEmpty)
      return (await withRuntime((runtime) =>
        invoke(
          environment,
          input.cwd,
          runtime,
          [
            'run',
            '-q',
            '--cwd',
            input.cwd,
            '--workspace-kind',
            'unbound',
            '--mode',
            'Ask',
            '--model',
            input.model,
            '--disable-built-in-skills',
            '--disable-auto-approve',
            '--on-requires-action',
            'fail',
            '-d',
            'event-stream'
          ],
          input.signal,
          0,
          'run',
          input,
          input.usage
        )
      )) as string
    }
  }
}

export const dsh = createDsh()
