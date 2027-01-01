import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, type Stats } from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, relative } from 'node:path'
import {
  cleanCatalog,
  safeEffort,
  safeModel,
  supportsEffort,
  type BridgeModel,
  type ModelCatalog
} from '../core/models.ts'
import { cleanEnv } from '../core/platform.ts'
import type { Counts } from '../core/meter.ts'
import { openClaude } from './claude-chat.ts'
import { AgentError, type TextAgent } from './types.ts'

type Input = Parameters<TextAgent['run']>[0]
type Packet = Record<string, unknown>
export type ClaudeLauncher = { binary: string; prefixArgs?: readonly string[] }
type Directory = { catalog: ModelCatalog; resolved: Map<string, string> }
type Listed = {
  value: string
  resolved?: string
  label: string
  efforts: string[]
}

import { selectedCli } from '../cli/active.ts'
import { versions } from '../cli/versions.ts'
const version = versions.claude
const unavailable = '中心未找到已验证的 Claude Code ' + version + '，请检查本机安装。'
const login = '中心没有可用 Claude 模型，请在中心核对 Claude 返回的模型列表。'
const failed = '中心 Claude 未完成本次请求，请检查登录及模型可用性。'
const mismatch = '中心 Claude 的模型或推理强度与所选值不一致，已停止请求。'
const cancelled = 'Claude 请求已取消。'
const listTimeout = '中心 Claude 模型目录查询超时。'
const timeout = '中心 Claude 请求超时。'
const dirRequired = 'Claude 需要独立的空临时目录。'
const listRequest = 'bridge-claude-models'
const record = (x: unknown): x is Packet => !!x && typeof x === 'object' && !Array.isArray(x)
const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0

// 固定隔离参数：空白工具、无 MCP、无斜杠命令、不写会话、不读用户/项目设置并禁用全部钩子，
// 安全模式同时关闭 CLAUDE.md、插件和自定义命令，权限模式保证打印运行不会等待确认。
const isolation = [
  '--tools',
  '',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--setting-sources',
  '',
  '--settings',
  JSON.stringify({ disableAllHooks: true }),
  '--safe-mode',
  '--permission-mode',
  'dontAsk',
  '--permission-prompts',
  'none',
  '--no-chrome'
]

function localPath(path: string) {
  if (
    !isAbsolute(path) ||
    /^[/\\]{2}/.test(path) ||
    /[\x00-\x1f]/.test(path) ||
    (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path))
  )
    throw new AgentError(unavailable, 'CENTER_RUNTIME_FAILED')
  return path
}

function realFile(path: string): { path: string; info: Stats } {
  const actual = realpathSync.native(localPath(path))
  const info = lstatSync(actual)
  if (!info.isFile() || (process.platform !== 'win32' && !(info.mode & 0o111)))
    throw new AgentError(unavailable, 'CENTER_RUNTIME_FAILED')
  return { path: actual, info }
}

function within(root: string, path: string) {
  const rel = relative(root, path)
  return (
    rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../'))
  )
}

export function resolveLauncher(env: NodeJS.ProcessEnv): ClaudeLauncher {
  const win = process.platform === 'win32'
  const name = win ? 'claude.exe' : 'claude'
  const home = env.USERPROFILE || env.HOME || homedir()
  const dirs = (env.PATH || env.Path || '').split(delimiter).filter(Boolean)
  if (win) {
    if (home) dirs.push(join(home, '.local', 'bin'))
    if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, 'Programs', 'claude'))
  } else {
    dirs.push(
      join(home, '.local', 'bin'),
      '/usr/local/bin',
      '/opt/homebrew/bin',
      join(home, '.npm-global', 'bin')
    )
  }
  let project = ''
  try {
    project = realpathSync.native(process.cwd())
  } catch {
    /* 路径失效时不作为排除条件。 */
  }
  const seen = new Set<string>()
  for (const raw of dirs) {
    try {
      const dir = win ? raw.replace(/^"(.+)"$/, '$1') : raw
      if (!isAbsolute(dir) || /^[/\\]{2}/.test(dir)) continue
      const candidate = join(dir, name)
      if (!existsSync(candidate)) continue
      const { path } = realFile(candidate)
      if (seen.has(path) || (project && within(project, path))) continue
      seen.add(path)
      return { binary: path }
    } catch {
      /* PATH 中可能有不完整或过期的安装。 */
    }
  }
  throw new AgentError(unavailable, 'CENTER_RUNTIME_FAILED')
}

function normalizeLauncher(launcher: ClaudeLauncher): ClaudeLauncher {
  const { path } = realFile(launcher.binary)
  return { binary: path, prefixArgs: launcher.prefixArgs?.map(String) ?? [] }
}

function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = cleanEnv(env)
  // 只额外保留登录、兼容网关和系统代理变量，不传入任意中心环境。
  for (const key of [
    'CLAUDE_CONFIG_DIR',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'ALL_PROXY',
    'https_proxy',
    'http_proxy',
    'no_proxy',
    'all_proxy'
  ]) {
    if (env[key]) out[key] = env[key]
  }
  out.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  out.DISABLE_AUTOUPDATER = '1'
  out.DISABLE_TELEMETRY = '1'
  out.DO_NOT_TRACK = '1'
  out.NO_COLOR = '1'
  out.CI = '1'
  return out
}

function ensureEmptyCwd(cwd: string) {
  try {
    if (!isAbsolute(cwd) || relative(realpathSync.native(cwd), cwd) !== '' || readdirSync(cwd).length)
      throw Error()
  } catch {
    throw new AgentError(dirRequired)
  }
}

function baseModel(id: string) {
  return id.replace(/-\d{8}(?=$|\[)/, '').replace(/\[[^\]]*\]$/, '')
}

function labelFromId(id: string) {
  const clean = baseModel(id)
    .replace(/^claude-/i, '')
    .replace(/\[[^\]]*\]$/, '')
  const parts = clean.split('-').filter(Boolean)
  if (
    parts.length > 1 &&
    /^[a-z]+$/i.test(parts[0]) &&
    parts.slice(1).every((part) => /^\d+$/.test(part))
  )
    return parts[0][0].toUpperCase() + parts[0].slice(1).toLowerCase() + ' ' + parts.slice(1).join('.')
  return clean.replace(/[-_]+/g, ' ').trim() || id
}

function cleanLabel(value: unknown, fallback: string) {
  if (typeof value !== 'string') return fallback
  const text = value.slice(0, 100).trim()
  return text && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(text) ? text : fallback
}

function listed(raw: unknown): Listed | undefined {
  if (!record(raw) || raw.disabled === true) return
  const value = typeof raw.value === 'string' ? raw.value.trim() : ''
  if (!value || !safeModel(value)) return
  const resolvedRaw = typeof raw.resolvedModel === 'string' ? raw.resolvedModel.trim() : ''
  const resolved = resolvedRaw && safeModel(resolvedRaw) ? resolvedRaw : undefined
  const label = typeof raw.displayName === 'string' ? raw.displayName.trim() : ''
  const efforts =
    raw.supportsEffort === true && Array.isArray(raw.supportedEffortLevels)
      ? Array.from(new Set(raw.supportedEffortLevels.filter(safeEffort))).slice(0, 24)
      : []
  return { value, resolved, label, efforts }
}

// 只使用 CLI 返回的模型值、解析模型、显示名与强度档位，不内置种子模型。
function parseDirectory(raw: unknown): Directory {
  if (!Array.isArray(raw)) throw Error()
  const entries = raw
    .slice(0, 2000)
    .map(listed)
    .filter((entry): entry is Listed => !!entry)
  const rows = new Map<
    string,
    { id: string; label: string; resolved: string; efforts: string[]; isDefault: boolean }
  >()
  const add = (id: string, label: string, resolved: string, efforts: string[], isDefault = false) => {
    if (!id || !safeModel(id) || rows.has(id)) return rows.get(id)
    const row = {
      id,
      label: cleanLabel(label, labelFromId(id)),
      resolved: safeModel(resolved) && resolved ? resolved : id,
      efforts,
      isDefault
    }
    rows.set(id, row)
    return row
  }
  const choices = entries.filter((entry) => entry.value !== 'default')
  for (const entry of choices) {
    const id =
      entry.resolved && baseModel(entry.resolved) !== baseModel(entry.value)
        ? entry.resolved
        : entry.value
    if (!safeModel(id) || rows.has(id)) continue
    add(
      id,
      id === entry.value ? entry.label || id : labelFromId(id),
      entry.resolved ?? id,
      entry.efforts
    )
  }
  const fallback = entries.find((entry) => entry.value === 'default')
  const defaultRuns = fallback?.resolved
  if (fallback && defaultRuns && defaultRuns !== 'default' && safeModel(defaultRuns)) {
    const existing =
      rows.get(defaultRuns) ??
      [...rows.values()].find((row) => baseModel(row.id) === baseModel(defaultRuns))
    if (existing) existing.isDefault = true
    else add(defaultRuns, labelFromId(defaultRuns), defaultRuns, fallback.efforts, true)
  }
  const taken = (label: string) => [...rows.values()].some((row) => row.label === label)
  for (const entry of choices) {
    if (rows.has(entry.value)) continue
    const label = cleanLabel(entry.label, entry.value)
    const alias = labelFromId(entry.value)
    const final = !taken(label)
      ? label
      : !taken(alias)
        ? alias
        : !taken(`${alias} (${entry.value})`)
          ? `${alias} (${entry.value})`
          : entry.value
    add(entry.value, final, entry.resolved ?? entry.value, entry.efforts)
  }
  if (!rows.size) throw Error()
  const data: BridgeModel[] = []
  const resolved = new Map<string, string>()
  for (const row of rows.values()) {
    data.push({
      model: row.id,
      displayName: row.label,
      isDefault: row.isDefault,
      images: true,
      supportedReasoningEfforts: row.efforts.map((level) => ({
        reasoningEffort: level,
        description: level
      }))
    })
    resolved.set(row.id, row.resolved)
  }
  const preferred = defaultRuns && rows.has(defaultRuns) ? defaultRuns : undefined
  const catalog = cleanCatalog({ data, ...(preferred ? { model: preferred } : {}) })
  return { catalog, resolved }
}

function usageOf(value: unknown): Counts | undefined {
  if (!record(value)) return
  const base = value.input_tokens
  const output = value.output_tokens
  const cached = value.cache_read_input_tokens ?? 0
  const write = value.cache_creation_input_tokens ?? 0
  if (!count(base) || !count(output) || !count(cached) || !count(write)) return
  const input = base + cached + write
  const total = input + output
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(total) || !total) return
  const details = record(value.output_tokens_details) ? value.output_tokens_details : {}
  const reasoning = details.thinking_tokens
  return {
    total,
    input,
    output,
    cached,
    ...(write && { write }),
    ...(count(reasoning) && reasoning > 0 && reasoning <= output && { reasoning })
  }
}

function stopChild(child: ReturnType<typeof spawn>, force: () => void) {
  try {
    child.stdin?.end()
  } catch {
    /* stdin 可能已经关闭。 */
  }
  force()
}

function probeVersion(
  launcher: ClaudeLauncher,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<void> {
  if (signal?.aborted) return Promise.reject(new AgentError(cancelled, 'CANCELLED'))
  return new Promise((resolve, reject) => {
    const child = spawn(launcher.binary, [...(launcher.prefixArgs ?? []), '--version'], {
      cwd,
      env: childEnv(env),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let out = ''
    let error: Error | undefined
    let finished = false
    const timer = setTimeout(() => stop('中心 Claude 版本检查超时。', 'TIMEOUT'), 5000)
    const abort = () => stop(cancelled, 'CANCELLED')
    function stop(why: string, diagnostic?: AgentError['diagnostic']) {
      if (finished) return
      finished = true
      if (why) error = new AgentError(why, diagnostic)
      clearTimeout(timer)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    child.on('error', () => stop(unavailable, 'CENTER_RUNTIME_FAILED'))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (finished) return
      out += chunk
      if (Buffer.byteLength(out) > 4096) stop(unavailable, 'CENTER_RUNTIME_FAILED')
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) return reject(new AgentError(cancelled, 'CANCELLED'))
      if (error) return reject(error)
      const text = out.trim()
      const expected = selectedCli('claude')?.version ?? version
      if (
        code !== 0 ||
        !(text === expected || text.startsWith(expected + ' ') || text.startsWith(expected + '('))
      )
        return reject(new AgentError(unavailable, 'CENTER_RUNTIME_FAILED'))
      resolve()
    })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function listModels(
  launcher: ClaudeLauncher,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
): Promise<Directory> {
  if (signal?.aborted) return Promise.reject(new AgentError(cancelled, 'CANCELLED'))
  return new Promise((resolve, reject) => {
    const child = spawn(
      launcher.binary,
      [
        ...(launcher.prefixArgs ?? []),
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        ...isolation
      ],
      {
        cwd,
        env: childEnv(env),
        windowsHide: true,
        shell: false,
        stdio: 'pipe'
      }
    )
    let partial = ''
    let bytes = 0
    let error: Error | undefined
    let stopping = false
    let directory: Directory | undefined
    let force: NodeJS.Timeout | undefined
    const timer = setTimeout(() => stop(listTimeout, 'TIMEOUT'), 15000)
    const abort = () => stop(cancelled, 'CANCELLED')
    function stop(why = '', diagnostic?: AgentError['diagnostic']) {
      if (stopping) return
      stopping = true
      if (why) error = new AgentError(why, diagnostic)
      clearTimeout(timer)
      if (why) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } else {
        stopChild(child, () => {
          force = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          }, 1200)
          force.unref()
        })
      }
    }
    function line(raw: string) {
      const text = raw.trim()
      if (!text || !text.startsWith('{')) return
      let value: unknown
      try {
        value = JSON.parse(text)
      } catch {
        return stop(failed)
      }
      if (!record(value) || value.type !== 'control_response') return
      const response = record(value.response) ? value.response : undefined
      if (!response) return stop(failed)
      if (response.request_id !== undefined && response.request_id !== listRequest) return
      if (response.subtype !== 'success') return stop(login, 'CATALOG_INVALID')
      const inner = record(response.response) ? response.response : undefined
      if (!inner || !Array.isArray(inner.models)) return stop(login, 'CATALOG_INVALID')
      try {
        directory = parseDirectory(inner.models)
      } catch {
        return stop(login, 'CATALOG_INVALID')
      }
      stop()
    }
    child.on('error', () => stop(failed))
    child.stdin.on('error', () => stop(failed))
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stopping) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > 4 * 1024 * 1024) return stop(failed)
      partial += chunk
      let index
      while (!stopping && (index = partial.indexOf('\n')) >= 0) {
        line(partial.slice(0, index))
        partial = partial.slice(index + 1)
      }
    })
    child.once('close', (code) => {
      clearTimeout(force)
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (signal?.aborted) return reject(new AgentError(cancelled, 'CANCELLED'))
      if (error) return reject(error)
      if (!directory) return reject(new AgentError(code === 0 ? login : failed))
      resolve(directory)
    })
    signal?.addEventListener('abort', abort, { once: true })
    child.stdin.write(
      JSON.stringify({
        type: 'control_request',
        request_id: listRequest,
        request: { subtype: 'list_models' }
      }) + '\n'
    )
  })
}

function matchesModel(value: Packet, expected: string, requested: string) {
  const models = record(value.modelUsage) ? value.modelUsage : undefined
  if (!models) return false
  const keys = Object.keys(models)
  return (
    keys.length > 0 &&
    keys.includes(expected) &&
    keys.every((key) => key === expected || key === requested)
  )
}

function runClaude(
  launcher: ClaudeLauncher,
  env: NodeJS.ProcessEnv,
  input: Input,
  expected: string
): Promise<string> {
  if (input.signal.aborted) return Promise.reject(new AgentError(cancelled, 'CANCELLED'))
  ensureEmptyCwd(input.cwd)
  return new Promise((resolve, reject) => {
    const child = spawn(
      launcher.binary,
      [
        ...(launcher.prefixArgs ?? []),
        '-p',
        '--input-format',
        'text',
        '--output-format',
        'json',
        '--model',
        input.model,
        ...(input.effort ? ['--effort', input.effort] : []),
        ...isolation
      ],
      {
        cwd: input.cwd,
        env: childEnv(env),
        windowsHide: true,
        shell: false,
        stdio: 'pipe'
      }
    )
    let out = ''
    let bytes = 0
    let error: Error | undefined
    let finished = false
    let force: NodeJS.Timeout | undefined
    const timer = setTimeout(() => stop(timeout, 'TIMEOUT'), 180000)
    const abort = () => stop(cancelled, 'CANCELLED')
    function stop(why = '', diagnostic?: AgentError['diagnostic']) {
      if (finished) return
      finished = true
      if (why) error = new AgentError(why, diagnostic)
      clearTimeout(timer)
      if (why) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      } else {
        stopChild(child, () => {
          force = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          }, 1200)
          force.unref()
        })
      }
    }
    child.on('error', () => stop(failed))
    child.stdin.on('error', () => stop(failed))
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (finished) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > 32 * 1024 * 1024) return stop(failed)
      out += chunk
    })
    child.once('close', (code) => {
      clearTimeout(force)
      clearTimeout(timer)
      input.signal.removeEventListener('abort', abort)
      if (input.signal.aborted) return reject(new AgentError(cancelled, 'CANCELLED'))
      if (error) return reject(error)
      if (code !== 0) return reject(new AgentError(failed))
      let value: unknown
      try {
        value = JSON.parse(out.trim())
      } catch {
        return reject(new AgentError(failed))
      }
      if (!record(value) || value.type !== 'result') return reject(new AgentError(failed))
      if (!matchesModel(value, expected, input.model))
        return reject(new AgentError(mismatch, 'MODEL_MISMATCH'))
      if (
        value.subtype !== 'success' ||
        value.is_error !== false ||
        typeof value.result !== 'string' ||
        !value.result.trim() ||
        Buffer.byteLength(value.result) > 1024 * 1024
      )
        return reject(new AgentError(failed))
      if (value.num_turns !== undefined && value.num_turns !== 1) return reject(new AgentError(failed))
      if (Array.isArray(value.permission_denials) && value.permission_denials.length)
        return reject(new AgentError(failed))
      const stats = record(value.subagent_stats) ? value.subagent_stats : undefined
      if (stats && stats.spawned !== undefined && stats.spawned !== 0)
        return reject(new AgentError(failed))
      if (input.usage) {
        const counts = usageOf(value.usage)
        if (counts) {
          try {
            input.usage(counts)
          } catch {
            return reject(new AgentError(failed))
          }
        }
      }
      resolve(value.result)
    })
    input.signal.addEventListener('abort', abort, { once: true })
    child.stdin.end(input.prompt)
  })
}

export function createClaude(
  environment: NodeJS.ProcessEnv = process.env,
  launcher?: ClaudeLauncher
): TextAgent {
  let current: Directory | undefined
  const select = () =>
    launcher ? normalizeLauncher(launcher) : (selectedCli('claude') ?? resolveLauncher(environment))
  function resolve(model: string, effort?: string) {
    const row = safeModel(model) && current?.catalog.data.find((item) => item.model === model)
    if (!current || !row || (effort !== undefined && !supportsEffort(row, effort)))
      throw new AgentError(mismatch, 'MODEL_MISMATCH')
    return current.resolved.get(model) ?? model
  }
  return {
    id: 'claude',
    name: 'Claude',
    async models(signal) {
      if (signal?.aborted) throw new AgentError(cancelled, 'CANCELLED')
      // 目录可以在会话进行中刷新。拿到新目录之前沿用旧目录，不影响正在使用的会话。
      const resolved = select()
      const cwd = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'bridge-claude-')))
      try {
        await probeVersion(resolved, cwd, environment, signal)
        const directory = await listModels(resolved, cwd, environment, signal)
        current = directory
        return directory.catalog
      } finally {
        await rm(cwd, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
    },
    async run(input) {
      if (input.signal.aborted) throw new AgentError(cancelled, 'CANCELLED')
      if (!input.prompt.trim()) throw new AgentError(mismatch, 'MODEL_MISMATCH')
      const expected = resolve(input.model, input.effort)
      return await runClaude(select(), environment, input, expected)
    },
    async open(host) {
      return openClaude(host, {
        ...select(),
        env: childEnv(environment),
        messages: { failed, cancelled, mismatch },
        resolve,
        same: (a, b) => baseModel(a) === baseModel(b),
        usage: usageOf
      })
    }
  }
}

export const claude = createClaude(process.env)
