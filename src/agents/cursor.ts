import { spawn, execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  writeFileSync,
  type BigIntStats
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute, relative } from 'node:path'
import { cleanCatalog, type ModelCatalog } from '../core/models.ts'
import { fault } from '../core/diagnostics.ts'
import { systemCode } from '../core/runtime-io.ts'
import { textUsage, type Counts } from '../core/meter.ts'
import { AgentError, ToolRefused, type TextAgent, type SessionActivity } from './types.ts'
import { HookedChat } from './hooked/chat.ts'
import { cursorProfile, verified } from './hooked/profiles.ts'
import { cursorHook } from './hooked/cursor-hook.ts'
import { cursorEvents, cursorRecovery } from './hooked/cursor-events.ts'

const version = cursorProfile.version
const missing =
  '中心需要 Windows 版自建命令 %LOCALAPPDATA%\\cursor-agent\\agent-orca.cmd 和 Cursor CLI ' +
  version +
  '。'
const mismatch = 'Cursor 的会话或模型与本次请求不一致，已停止。'
const failed = '中心自建 Cursor 命令返回异常，请检查代理、登录和模型。'
const interrupted = '已取消中心 Cursor 请求。'
const toolBlocked = 'Cursor 请求了中心工具，已停止。'
const changed = 'Cursor 命令已变更或不可用，请在中心重新确认。'
const defaultCommand = 'agent-orca.cmd'
const commandName = /^agent-orca(?:-[a-z0-9][a-z0-9_-]{0,31})?\.cmd$/i
type Command = Readonly<{ name: string; id: string }>
const safeID = (v: string) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(v) &&
  !/^(?:default|router|bridge-default)(?:$|[-_.])/i.test(v)

type Choice = { id: string; label: string }
type Directory = { catalog: ModelCatalog; variants: Map<string, Choice> }
function key(id: string, level = '') {
  return id + '\n' + level
}
export function cursorDirectory(text: string): Directory {
  const choices = new Map<string, Choice>()
  for (const line of text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,95}) - ([^\x00-\x1f\x7f]{1,130})$/.exec(line.trim())
    if (!match || !safeID(match[1]) || /https?:|[@\\]|\u202e/i.test(match[2])) continue
    const label = match[2].replace(/(?: \((?:current|default)\))+$/i, '').trim()
    if (label && !choices.has(match[1])) choices.set(match[1], { id: match[1], label })
  }
  // 只聚合目录里明确标出强度的变体。每档保留精确的 CLI 参数，绝不根据远端参数拼出模型名。
  const groups = new Map<string, Map<string, Choice>>()
  for (const row of choices.values()) {
    const m = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/.exec(row.id)
    const title = /^(.+?)\s+\(?(none|minimal|low|medium|high|extra high|xhigh|max)\)?$/i.exec(row.label)
    const base =
      m &&
      title &&
      safeID(m[1]) &&
      title[2].toLowerCase().replace('extra high', 'xhigh') === m[2] &&
      (!choices.has(m[1]) || choices.get(m[1])?.label === title[1])
        ? m[1]
        : row.id
    const options = groups.get(base) ?? new Map<string, Choice>()
    options.set(m && base !== row.id ? m[2] : 'default', row)
    groups.set(base, options)
  }
  const variants = new Map<string, Choice>()
  const data = []
  for (const [base, options] of groups) {
    const raw = [...options.values()][0]
    const model = options.size === 1 ? raw.id : base
    const label =
      choices.get(model)?.label ??
      raw.label.replace(/ \(?(none|minimal|low|medium|high|extra high|xhigh|max)\)?$/i, '')
    const levels = ['none', 'minimal', 'low', 'default', 'medium', 'high', 'xhigh', 'max'].filter(
      (level) => options.has(level)
    )
    const main = options.get('default') ?? options.get('medium') ?? raw
    variants.set(key(model), main)
    if (options.size > 1) for (const [level, row] of options) variants.set(key(model, level), row)
    data.push({
      model,
      displayName: label,
      supportedReasoningEfforts:
        options.size > 1
          ? levels.map((level) => ({ reasoningEffort: level, description: options.get(level)!.label }))
          : [],
      defaultReasoningEffort: levels.find((level) => options.get(level) === main)
    })
  }
  return { catalog: cleanCatalog({ data }), variants }
}

// CLI 的初始化回执可能在名称中加上上下文长度，例如 Grok 4.7 256K Medium。
// 仅允许增加上下文长度，不去掉目录本来就有的版本、速度或推理档位。
function confirmedModel(row: Choice, actual: unknown) {
  if (actual === row.id || actual === row.label) return true
  if (typeof actual !== 'string') return false
  return actual.replace(/ (?:[1-9]\d{0,3}[KM])(?= |$)/, '') === row.label
}

function localPath(path: string) {
  if (
    !isAbsolute(path) ||
    !/^[a-z]:\\/i.test(path) ||
    /[:%"!&|^<>\r\n]/.test(path.slice(2)) ||
    relative(path, realpathSync.native(path))
  )
    throw new AgentError(missing, 'CURSOR_COMMAND')
  return path
}

export function cursorRoot(env: NodeJS.ProcessEnv) {
  if (process.platform !== 'win32' || !env.LOCALAPPDATA) throw new AgentError(missing, 'CURSOR_COMMAND')
  const base = localPath(join(env.LOCALAPPDATA, 'cursor-agent'))
  if (!lstatSync(base).isDirectory()) throw new AgentError(missing, 'CURSOR_COMMAND')
  return base
}

// 指纹只在中心使用。绑定路径、文件身份和内容；同名替换或原地改写都需重新选择。
function stamp(info: BigIntStats) {
  if (!info.isFile() || info.nlink !== 1n || info.size < 1n || info.size > 1024n * 1024n)
    throw new AgentError(changed, 'PROFILE_CHANGED')
  return [info.dev, info.ino, info.birthtimeNs, info.mtimeNs, info.size].join(':')
}
export function cursorCommand(env: NodeJS.ProcessEnv, name = defaultCommand): Command {
  try {
    if (!commandName.test(name)) throw Error()
    const path = localPath(join(cursorRoot(env), name))
    const original = stamp(lstatSync(path, { bigint: true }))
    const fd = openSync(path, 'r')
    try {
      const info = fstatSync(fd, { bigint: true })
      if (stamp(info) !== original) throw Error()
      const data = Buffer.alloc(Number(info.size))
      try {
        if (readSync(fd, data) !== data.length) throw Error()
        if (stamp(lstatSync(localPath(path), { bigint: true })) !== original) throw Error()
        const id = createHash('sha256')
          .update(path.toLowerCase() + '\0' + original + '\0')
          .update(data)
          .digest('hex')
        return { name, id }
      } finally {
        data.fill(0)
      }
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    const code = systemCode(error)
    if (code && code !== 'ENOENT' && code !== 'ENOTDIR') throw fault('PROFILE_READ_FAILED')
    throw new AgentError(missing, 'CURSOR_COMMAND')
  }
}

function paths(env: NodeJS.ProcessEnv, selected: Command) {
  try {
    if (!env.SystemRoot) throw Error()
    const base = cursorRoot(env)
    const runtime = join(base, 'versions', version)
    const node = lstatSync(localPath(join(runtime, 'node.exe')))
    if (!node.isFile() || node.nlink !== 1) throw Error()
    if (cursorCommand(env, selected.name).id !== selected.id) throw Error()
    return {
      launcher: join(base, selected.name),
      runtime,
      sys: join(env.SystemRoot, 'System32')
    }
  } catch {
    throw new AgentError(changed, 'PROFILE_CHANGED')
  }
}
type Query = SessionActivity & { prompt: string; row: Choice; usage?: (counts: Counts) => void }
type Input = Parameters<TextAgent['run']>[0]
function prepare(env: NodeJS.ProcessEnv, selected: Command, root: string, script?: string) {
  if (
    !isAbsolute(root) ||
    relative(root, realpathSync.native(root)) ||
    (!script && readdirSync(root).length) ||
    /["\r\n*]/.test(root)
  )
    throw new AgentError(failed)
  const cwd = join(root, 'empty')
  const cfg = join(root, '.cursor')
  if (!script) mkdirSync(cwd)
  mkdirSync(cfg, { recursive: true })
  writeFileSync(
    join(cfg, 'cli-config.json'),
    JSON.stringify({
      version: 1,
      permissions: { allow: [], deny: ['Read(**)', 'Write(**)', 'Shell(*)', 'Mcp(*)', 'WebFetch(*)'] }
    })
  )
  if (!script)
    writeFileSync(
      join(cfg, 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { preToolUse: [{ command: 'exit 2', failClosed: true }] } })
    )
  // 版本查询、模型目录和每次请求均在启动前复核，不把上次验证结果当作下一次的凭据。
  const { launcher, runtime, sys } = paths(env, selected)
  const powershell = join(sys, 'WindowsPowerShell', 'v1.0')
  // 脚本负责本机代理和登录。仅允许读取固定运行时、空目录和 PowerShell 文件，不给 Node 子进程权限。
  // CLI 自带原生模块，Node 权限不能替代系统级隔离。目录及工具协议均与中心工程隔开。
  const childEnv: NodeJS.ProcessEnv = {
    TEMP: root,
    TMP: root,
    USERPROFILE: root,
    HOME: root,
    LOCALAPPDATA: root,
    APPDATA: root,
    CURSOR_CONFIG_DIR: cfg,
    CURSOR_AGENT_DISABLE_DEBUG_LOG: '1',
    NO_COLOR: '1',
    CI: '1',
    NO_OPEN_BROWSER: '1',
    NO_PROXY: '127.0.0.1,localhost',
    PATH: sys + ';' + powershell,
    NODE_OPTIONS: (
      '--permission "--allow-fs-read=' +
      powershell +
      '/powershell.exe" --allow-addons "--allow-fs-read=' +
      runtime +
      '" "--allow-fs-read=' +
      root +
      '" "--allow-fs-write=' +
      root +
      '"'
    ).replaceAll('\\', '/')
  }
  for (const k of ['SystemRoot', 'SystemDrive', 'ComSpec', 'windir', 'PATHEXT'])
    if (env[k]) childEnv[k] = env[k]
  if (script) childEnv.NODE_OPTIONS += ' "--require=' + script.replaceAll('\\', '/') + '"'
  return { launcher, sys, cwd, childEnv }
}
function invoke(
  env: NodeJS.ProcessEnv,
  selected: Command,
  root: string,
  what: 'version' | 'list' | Query,
  signal?: AbortSignal
): Promise<string> {
  if (signal?.aborted) throw new AgentError(interrupted, 'CANCELLED')
  const { launcher, sys, cwd, childEnv } = prepare(env, selected, root)
  const query = typeof what === 'object' ? what : undefined
  if (query && !safeID(query.row.id)) throw new AgentError(mismatch, 'MODEL_MISMATCH')
  const flags = query
    ? '--print --trust --mode ask --single-turn --output-format stream-json --model ' + query.row.id
    : what === 'version'
      ? '--version'
      : '--list-models'
  const command = '""' + launcher + '" --disable-auto-update ' + flags + '"'
  return new Promise((resolve, reject) => {
    const calls = new Map<string, Counts>()
    let summary: Counts | undefined
    const child = spawn(join(sys, 'cmd.exe'), ['/d', '/s', '/v:off', '/c', command], {
      cwd,
      env: childEnv,
      windowsHide: true,
      windowsVerbatimArguments: true,
      shell: false,
      stdio: 'pipe'
    })
    let partial = '',
      error: Error | undefined,
      size = 0,
      init = false,
      session = '',
      user = false,
      result = ''
    const recovery = cursorRecovery(query ?? {})
    const timer = query ? undefined : setTimeout(() => stop('中心 Cursor 命令超时。', 'TIMEOUT'), 14500)
    const abort = () => stop(interrupted, 'CANCELLED')
    function stop(why: string, diagnostic?: AgentError['diagnostic']) {
      if (error) return
      error = why === toolBlocked ? new ToolRefused(why) : new AgentError(why, diagnostic)
      if (child.pid && child.exitCode === null && child.signalCode === null)
        execFile(
          join(sys, 'taskkill.exe'),
          ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 4500 },
          () => {
            if (child.exitCode === null) child.kill()
          }
        )
    }
    function line(raw: string) {
      if (!raw.trim() || !query) return
      try {
        const p = JSON.parse(raw)
        if (!p || typeof p.type !== 'string') return stop(failed)
        if (init && session && p.session_id !== undefined && p.session_id !== session)
          return stop(mismatch, 'SESSION_MISMATCH')
        query.activity?.()
        if (p.type === 'system' && p.subtype === 'init' && !init && confirmedModel(query.row, p.model)) {
          init = true
          if (typeof p.session_id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(p.session_id))
            session = p.session_id
          return
        }
        if (!init || result) return stop(mismatch, 'MODEL_MISMATCH')
        // 文本协议不执行工具、不流式交付正文，可以让原进程重试。
        if (user && recovery.notice(p, session, false)) return
        if (user && p.type === 'thinking') return
        if (user && p.type === 'usage' && p.subtype === 'model_call') {
          const key = p.model_call_id
          if (typeof key !== 'string' || !key || key.length > 256)
            return stop(mismatch, 'MODEL_MISMATCH')
          const counts = textUsage(p.usage ?? p, 'cursor')
          if (counts) calls.set(key, counts)
          return
        }
        if (
          p.type === 'user' &&
          !user &&
          p.message?.role === 'user' &&
          p.message.content?.length === 1 &&
          p.message.content[0].type === 'text' &&
          p.message.content[0].text.trim() === query.prompt.trim()
        ) {
          user = true
          return
        }
        if (
          p.type === 'assistant' &&
          user &&
          Array.isArray(p.message?.content) &&
          p.message.content.every((c: { type: string }) => c.type === 'text')
        ) {
          return
        }
        if (
          p.type === 'result' &&
          user &&
          p.subtype === 'success' &&
          p.is_error === false &&
          typeof p.result === 'string' &&
          p.result.trim()
        ) {
          result = p.result
          summary = textUsage(p.usage, 'cursor')
          return
        }
        if (p.type === 'tool_call') return stop(toolBlocked)
        stop(mismatch, 'MODEL_MISMATCH')
      } catch {
        stop(failed)
      }
    }
    child.on('error', () => stop(failed))
    child.stderr.resume()
    child.stdin.on('error', () => stop(failed))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (error) return
      size += Buffer.byteLength(chunk)
      if (size > 2 * 1024 * 1024) return stop(failed)
      partial += chunk
      if (!query) return
      let i = 0
      while (!error && (i = partial.indexOf('\n')) !== -1) {
        line(partial.slice(0, i))
        partial = partial.slice(i + 1)
      }
    })
    child.once('close', (code) => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (query && !error) line(partial)
      // 同一命令可能同时回报每次调用和总计。仅在缺总计时使用已去重的明细。
      if (query?.usage) {
        try {
          if (summary) query.usage({ ...summary, aggregate: true })
          else for (const counts of calls.values()) query.usage(counts)
        } catch {
          return reject(new AgentError(failed))
        }
      }
      if (signal?.aborted) return reject(new AgentError(interrupted, 'CANCELLED'))
      if (error || code !== 0 || (query && !result)) return reject(error ?? new AgentError(failed))
      resolve(query ? result : partial)
    })
    signal?.addEventListener('abort', abort, { once: true })
    child.stdin.end(query ? query.prompt.trim() + '\n' : '')
  })
}

export function createCursor(env: NodeJS.ProcessEnv, command?: Command): TextAgent {
  let current: { selected: Command; directory: Directory } | undefined
  async function probe(selected: Command, what: 'version' | 'list', signal?: AbortSignal) {
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-cursor-')))
    try {
      return await invoke(env, selected, cwd, what, signal)
    } finally {
      void rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 180 }).catch(() => {})
    }
  }
  return {
    id: 'cursor',
    name: 'Cursor',
    requiresTools: 2,
    async models(signal) {
      const selected = command ?? cursorCommand(env)
      if ((await probe(selected, 'version', signal)).trim() !== version)
        throw new AgentError(missing, 'CURSOR_COMMAND')
      const directory = cursorDirectory(await probe(selected, 'list', signal))
      directory.catalog.toolMode = verified(paths(env, selected).runtime, cursorProfile)
        ? 'native'
        : 'text'
      current = { selected, directory }
      return directory.catalog
    },
    async open(host) {
      const bound = current
      if (!bound) throw new AgentError(mismatch, 'MODEL_MISMATCH')
      const { selected, directory } = bound
      let resume = ''
      return new HookedChat(host, {
        dir: paths(env, selected).runtime,
        profile: cursorProfile,
        source: cursorHook,
        launch(root, _cwd, script, channel, input) {
          const row = directory.variants.get(key(input.model, input.effort))
          if (!row || !safeID(row.id)) throw new AgentError(mismatch, 'MODEL_MISMATCH')
          const { launcher, sys, childEnv } = prepare(env, selected, root, script)
          const flags =
            '--disable-auto-update --disable-indexing --print --trust --output-format stream-json --model ' +
            row.id +
            (resume ? ' --resume ' + resume : '')
          const command = '""' + launcher + '" ' + flags + '"'
          return {
            binary: join(sys, 'cmd.exe'),
            args: ['/d', '/s', '/v:off', '/c', command],
            verbatim: true,
            env: childEnv,
            prompt: input.text.trim() + '\n',
            ...cursorEvents(
              input,
              channel,
              (model) => confirmedModel(row, model),
              (id) => {
                resume = id
              },
              resume
            )
          }
        }
      })
    },
    async run(input: Input) {
      const row = current?.directory.variants.get(key(input.model, input.effort))
      if (!current || !row || !safeID(input.model) || !input.prompt.trim())
        throw new AgentError(mismatch, 'MODEL_MISMATCH')
      return await invoke(
        env,
        current.selected,
        input.cwd,
        {
          row,
          prompt: input.prompt,
          usage: input.usage,
          activity: input.activity,
          retry: input.retry,
          retryEnd: input.retryEnd
        },
        input.signal
      )
    }
  }
}
export const cursor = createCursor(process.env)
