// 只读发现 CLI 稳定新版，并可在无凭据的独立临时环境检查候选版。
// 不修改源码、版本基线或安装，不发布，不读取或输出任何凭据和私有路径。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const REGISTRY = 'https://registry.npmjs.org/'
export const NODE_INDEX = 'https://nodejs.org/dist/index.json'
export const SERVICES = ['codex', 'pi', 'opencode', 'claude', 'node']
export const PACKAGES = {
  codex: '@openai/codex',
  pi: '@earendil-works/pi-coding-agent',
  opencode: 'opencode-ai',
  claude: '@anthropic-ai/claude-code'
}
const BASELINE_KEYS = [
  'codex',
  'pi',
  'node',
  'claude',
  'opencode',
  'kiro',
  'antigravity',
  'dsh',
  'cursor'
]
export const SPECIAL_SERVICES = [
  {
    id: 'kiro',
    baselineKey: 'kiro',
    label: 'Kiro',
    reason: '非 npm 公开稳定版检测范围；固定版本、MCP 参数和目录信任需专门核验',
    command: 'node --experimental-strip-types scripts/kiro-smoke.mjs --deny --parallel',
    requiresAccount: true
  },
  {
    id: 'antigravity',
    baselineKey: 'antigravity',
    label: 'Antigravity（agy）',
    reason: '本地安装且需要登录；模型目录与 ACP 参数需专门核验',
    command: 'ORCA_TEST_AGY=1 node --experimental-strip-types scripts/agy-smoke.mjs',
    requiresAccount: true
  },
  {
    id: 'cursor',
    baselineKey: 'cursor',
    label: 'Cursor',
    reason: '进程内工具接管依赖版本档案、文件指纹和改写位置；升级前用 hook-probe 核对',
    command: 'node --experimental-strip-types scripts/hook-probe.mjs cursor',
    requiresAccount: true,
    hookProbe: true
  },
  {
    id: 'dsh',
    baselineKey: 'dsh',
    label: 'DSH（Comate Zulu）',
    reason: '进程内工具接管依赖版本档案、文件指纹和改写位置；升级前用 hook-probe 核对',
    command: 'node --experimental-strip-types scripts/hook-probe.mjs dsh',
    requiresAccount: true,
    hookProbe: true
  }
]
// 现有离线协议、权限与中转回归，不依赖真实账号或候选 CLI。
export const OFFLINE_TESTS = [
  'tests/access.test.ts',
  'tests/device-visibility.test.ts',
  'tests/switch-access.test.ts',
  'tests/multi-center.test.ts',
  'tests/own-usage.test.ts',
  'tests/relay.test.ts',
  'tests/relay-permissions.test.ts',
  'tests/tool-negotiation.test.ts',
  'tests/work-bridge.test.ts'
]
// 适配器实际依赖的命令与参数。只核对 --help 不算兼容通过。
export const CAPABILITIES = {
  codex: {
    files: ['src/core/platform.ts', 'src/core/codex.ts'],
    required: [
      '--version',
      'app-server --listen stdio://',
      'exec-server --help 中的 --listen',
      'app-server JSON-RPC initialize'
    ],
    nonHelp: ['app-server-initialize']
  },
  pi: {
    files: ['src/agents/pi-cli.ts', 'src/agents/pi.ts', 'src/agents/pi-chat.ts'],
    required: [
      '--version',
      '--mode rpc',
      '--no-session',
      '--no-builtin-tools/--no-tools',
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
      '--no-context-files',
      '--no-approve',
      '--offline',
      'get_state / get_available_models RPC'
    ],
    nonHelp: ['rpc-get-state', 'rpc-get-available-models']
  },
  opencode: {
    files: ['src/agents/opencode.ts', 'src/agents/opencode-chat.ts'],
    required: [
      '--version',
      'models --verbose --pure',
      'run --format json --agent <name> --model <id> --pure',
      '--variant'
    ],
    nonHelp: ['models-command', 'run-flags']
  },
  claude: {
    files: ['src/agents/claude.ts', 'src/agents/claude-chat.ts'],
    required: [
      '--version',
      '-p --input-format stream-json --output-format stream-json --verbose',
      '--tools',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-session-persistence',
      '--setting-sources',
      '--settings',
      '--safe-mode',
      '--permission-mode dontAsk',
      '--permission-prompts none',
      '--no-chrome',
      '--effort',
      'list_models 控制请求'
    ],
    nonHelp: ['models-protocol']
  },
  node: {
    files: ['src/agents/dsh.ts', 'src/core/usage-store.ts', 'package.json'],
    required: [
      '--version',
      'node:module registerHooks',
      'node:sqlite DatabaseSync',
      '--experimental-strip-types'
    ],
    nonHelp: ['register-hooks', 'sqlite-builtin', 'strip-types']
  }
}
export const DEFAULT_TIMEOUTS = {
  metadata: 15000,
  install: 300000,
  version: 15000,
  probe: 30000,
  offline: 240000
}

const NODE_MAJOR = 24
const MAX_RESPONSE = 2 * 1024 * 1024
const MAX_OUTPUT = 64 * 1024
const CLAUDE_ISOLATION = [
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
const PI_RPC_FLAGS = [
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

// 与 src/core/codex.ts 的 FEATURE_OFF 保持一致。
const CODEX_FEATURE_OFF = [
  'features.hooks',
  'features.plugin_hooks',
  'features.plugins',
  'features.apps',
  'features.multi_agent',
  'features.multi_agent_v2',
  'features.js_repl',
  'features.code_mode',
  'features.code_mode_only',
  'features.computer_use',
  'features.memories',
  'orchestrator.mcp.enabled'
]

export class DiscoveryError extends Error {
  constructor(stage, code, message, detail = '') {
    super(message)
    this.name = 'DiscoveryError'
    this.stage = stage
    this.code = code
    this.detail = detail
  }
}

function stripV(value) {
  return typeof value === 'string' && /^v\d/.test(value) ? value.slice(1) : value
}

export function stableVersion(value) {
  const text = stripV(value)
  return typeof text === 'string' && /^\d+\.\d+\.\d+$/.test(text) ? text : null
}

export function compareVersions(a, b) {
  const left = stripV(a)
    .split('.')
    .map((part) => Number(part))
  const right = stripV(b)
    .split('.')
    .map((part) => Number(part))
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0)
    if (diff) return diff > 0 ? 1 : -1
  }
  return 0
}

export function nodeArchiveName(version, platform = process.platform, arch = process.arch) {
  const name = stableVersion(version)
  if (!name) throw Error('Node 版本必须是稳定版本')
  if (!['linux', 'darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch))
    throw Error('不支持当前平台')
  return platform === 'win32'
    ? 'node-v' + name + '-win-' + arch + '.zip'
    : 'node-v' + name + '-' + platform + '-' + arch + '.tar.gz'
}

export function sanitizeText(value, root = '') {
  let text = String(value ?? '')
  const paths = new Set(
    [
      root,
      homedir(),
      tmpdir(),
      process.env.HOME,
      process.env.USERPROFILE,
      process.env.TEMP,
      process.env.TMP
    ].filter((item) => typeof item === 'string' && item.length > 3)
  )
  for (const path of paths) {
    for (const variant of new Set([path, path.replaceAll('\\', '/'), path.replaceAll('/', '\\')])) {
      if (variant.length > 3) text = text.split(variant).join('<isolated>')
    }
  }
  text = text.replace(
    /\b(api[_-]?key|token|secret|password|authorization)\b\s*[:=]\s*[^\s,;]+/gi,
    '$1=<redacted>'
  )
  text = text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > 1200 ? text.slice(0, 1200) + '…' : text
}

async function requestText(
  url,
  { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUTS.metadata, maxBytes = MAX_RESPONSE } = {}
) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      accept: 'application/json,text/plain;q=0.9,*/*;q=0.1',
      'user-agent': 'orca-device-bridge-cli-discovery'
    },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!response.ok) throw Error('HTTP ' + response.status)
  const text = await response.text()
  if (Buffer.byteLength(text) > maxBytes) throw Error('响应超过大小限制')
  return text
}

async function requestJson(url, options = {}) {
  const text = await requestText(url, options)
  try {
    return JSON.parse(text)
  } catch {
    throw Error('响应不是有效 JSON')
  }
}

async function fetchNpmLatest(id, options = {}) {
  const pkg = PACKAGES[id]
  const data = await requestJson(REGISTRY + encodeURIComponent(pkg) + '/latest', options)
  if (!data || data.name !== pkg) throw Error('包名不符')
  const version = stableVersion(data.version)
  if (!version) throw Error('最新版本不是稳定版本')
  return {
    source: 'npm',
    package: pkg,
    version,
    integrity: typeof data.dist?.integrity === 'string' ? data.dist.integrity : undefined
  }
}

async function fetchNodeLatest(options = {}) {
  const list = await requestJson(NODE_INDEX, options)
  if (!Array.isArray(list)) throw Error('Node 版本索引格式不符')
  let best = null
  for (const item of list) {
    const version = stableVersion(item?.version)
    if (!version || Number(version.split('.')[0]) !== NODE_MAJOR) continue
    if (!best || compareVersions(version, best.version) > 0)
      best = { version, lts: item.lts ?? false, date: item.date }
  }
  if (!best) throw Error('未找到 Node ' + NODE_MAJOR + ' 稳定版')
  return { source: 'nodejs.org', package: 'node', ...best }
}

export async function loadBaseline(
  path = fileURLToPath(new URL('../src/cli/versions.ts', import.meta.url))
) {
  const target = /^file:/i.test(String(path)) ? String(path) : pathToFileURL(resolve(path)).href
  const mod = await import(target)
  const versions = mod?.versions
  if (!versions || typeof versions !== 'object') throw Error('基线缺少 versions 导出')
  for (const key of BASELINE_KEYS) {
    if (typeof versions[key] !== 'string' || !versions[key].trim()) throw Error('基线缺少 ' + key)
  }
  return { ...versions }
}

export async function discover({
  baseline,
  services = SERVICES,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUTS.metadata,
  now = Date.now()
} = {}) {
  if (!baseline || typeof baseline !== 'object') throw Error('缺少版本基线')
  const report = {
    schema: 1,
    generatedAt: new Date(now).toISOString(),
    mode: 'metadata',
    baselineSource: 'src/cli/versions.ts',
    services: {},
    updates: [],
    special: [],
    errors: [],
    candidates: [],
    offline: null
  }
  for (const id of services) {
    if (!SERVICES.includes(id)) continue
    const current = baseline[id]
    const source = id === 'node' ? 'nodejs.org' : 'npm'
    const packageName = id === 'node' ? 'node' : PACKAGES[id]
    try {
      if (typeof current !== 'string' || !current) throw Error('基线缺少 ' + id)
      const meta =
        id === 'node'
          ? await fetchNodeLatest({ fetchImpl, timeoutMs })
          : await fetchNpmLatest(id, { fetchImpl, timeoutMs })
      const diff = compareVersions(meta.version, current)
      const status = diff > 0 ? 'update' : diff === 0 ? 'current' : 'behind'
      report.services[id] = {
        id,
        source: meta.source,
        package: meta.package,
        baseline: current,
        latest: meta.version,
        status,
        update: status === 'update',
        ...(meta.integrity ? { integrity: meta.integrity } : {}),
        ...(meta.lts !== undefined ? { lts: meta.lts } : {}),
        error: null
      }
      if (status === 'update') report.updates.push(id)
    } catch (error) {
      const message = sanitizeText(error?.message || error)
      report.services[id] = {
        id,
        source,
        package: packageName,
        baseline: current ?? null,
        latest: null,
        status: 'error',
        update: false,
        error: message
      }
      report.errors.push({ service: id, stage: 'metadata', message })
    }
  }
  report.special = SPECIAL_SERVICES.map((item) => ({
    id: item.id,
    label: item.label,
    baseline: baseline[item.baselineKey] ?? null,
    reason: item.reason,
    command: item.command,
    hookProbe: item.hookProbe === true,
    requiresAccount: item.requiresAccount === true
  }))
  return report
}

function within(root, path) {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill('SIGKILL')
  } catch {
    try {
      child.kill()
    } catch {
      /* 进程可能已经退出。 */
    }
  }
}

function runProcess({
  command,
  args = [],
  cwd,
  env,
  timeoutMs = 15000,
  input,
  endInput = true,
  match,
  maxOutput = MAX_OUTPUT,
  spawnImpl = spawn,
  shell = false
}) {
  return new Promise((resolvePromise) => {
    const started = Date.now()
    let stdout = '',
      stderr = '',
      timedOut = false,
      truncated = false,
      settled = false,
      child
    let timer
    const done = (extra = {}) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({
        exitCode: null,
        signalCode: null,
        stdout,
        stderr,
        timedOut,
        truncated,
        durationMs: Date.now() - started,
        ...extra
      })
    }
    try {
      child = spawnImpl(command, args, {
        cwd,
        env,
        shell,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (error) {
      resolvePromise({
        exitCode: null,
        signalCode: null,
        stdout,
        stderr,
        timedOut: false,
        truncated: false,
        durationMs: 0,
        error
      })
      return
    }
    timer = setTimeout(() => {
      timedOut = true
      killChild(child)
      done({ timedOut: true })
    }, timeoutMs)
    const append = (which, chunk) => {
      const text = chunk.toString('utf8')
      if (which === 'out') {
        stdout += text
        if (stdout.length > maxOutput) {
          stdout = stdout.slice(0, maxOutput)
          truncated = true
        }
      } else {
        stderr += text
        if (stderr.length > maxOutput) {
          stderr = stderr.slice(0, maxOutput)
          truncated = true
        }
      }
      if (match) {
        try {
          const verdict = match({ stdout, stderr, child })
          if (verdict) {
            done({ matched: true })
            killChild(child)
          }
        } catch {
          /* 匹配失败时等待超时或退出。 */
        }
      }
    }
    child.stdout?.on('data', (chunk) => append('out', chunk))
    child.stderr?.on('data', (chunk) => append('err', chunk))
    child.once('error', (error) => done({ error }))
    child.once('close', (code, signal) => done({ exitCode: code, signalCode: signal }))
    try {
      child.stdin?.on('error', () => {})
      if (input !== undefined) {
        child.stdin?.write(input)
        if (endInput) child.stdin?.end()
      } else {
        child.stdin?.end()
      }
    } catch {
      /* 标准输入可能已关闭。 */
    }
  })
}

function parseJsonLines(text) {
  const values = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const value = JSON.parse(trimmed)
      if (value && typeof value === 'object') values.push(value)
    } catch {
      /* 只忽略不完整或非 JSON 的输出行。 */
    }
  }
  return values
}

function isUnknownFlag(text) {
  return /\b(?:unknown|unrecognized|invalid|no such|unexpected)\s+(?:option|flag|argument|command)|--[a-z0-9-]+\s+is\s+not\s+(?:a\s+)?valid|unexpected argument/i.test(
    text
  )
}

function isAuthFailure(text) {
  return /\b(?:login|log in|sign in|not logged in|authentication|unauthori[sz]ed|api[_ -]?key|credential|401|403|forbidden|subscription|billing|quota)\b/i.test(
    text
  )
}

function isLoginOrConfig(text) {
  return (
    isAuthFailure(text) ||
    /\b(?:no (?:model|provider|credentials)|not configured|missing (?:model|provider|api key)|model .*not found|provider .*not found)\b/i.test(
      text
    )
  )
}

function classifyNonZero(text, root) {
  const clean = sanitizeText(text, root)
  if (isUnknownFlag(text))
    return {
      status: 'failed',
      message: '候选不接受适配器依赖的参数或命令：' + clean.slice(-400)
    }
  if (isAuthFailure(text))
    return {
      status: 'blocked',
      message: '候选在无凭据环境需要登录，未能完成协议验证：' + clean.slice(-400)
    }
  return { status: 'failed', message: '候选执行失败：' + clean.slice(-400) }
}

function versionMatches(id, output, version) {
  const text = output.trim()
  if (id === 'codex') return text === 'codex-cli ' + version
  if (id === 'node') return text === 'v' + version
  if (id === 'claude')
    return text === version || text.startsWith(version + ' ') || text.startsWith(version + '(')
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp('(?:^|\\s|v)' + escaped + '(?:$|\\s)').test(text)
}

function prepareIsolatedRoot(root) {
  const dirs = {
    root,
    home: join(root, 'home'),
    work: join(root, 'work'),
    tmp: join(root, 'tmp'),
    prefix: join(root, 'prefix'),
    cache: join(root, 'npm-cache'),
    config: join(root, 'config')
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  mkdirSync(join(dirs.config, 'opencode'), { recursive: true })
  mkdirSync(join(dirs.home, '.codex'), { recursive: true })
  writeFileSync(join(root, 'empty-npmrc'), '')
  writeFileSync(join(root, 'empty-global-npmrc'), '')
  writeFileSync(join(root, 'empty-gitconfig'), '')
  writeFileSync(
    join(dirs.config, 'opencode', 'opencode.json'),
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      update: 'disable',
      share: 'disabled',
      plugin: [],
      mcp: {},
      instructions: [],
      agent: {
        bridge: {
          mode: 'primary',
          description: 'Discovery probe',
          prompt: 'Discovery probe',
          tools: { '*': false },
          permission: { '*': 'deny' }
        }
      }
    })
  )
  return dirs
}

function systemEnv(extra = {}) {
  const env = {
    ...(process.platform === 'win32'
      ? {
          SystemRoot: process.env.SystemRoot,
          windir: process.env.windir,
          ComSpec: process.env.ComSpec,
          PATHEXT: process.env.PATHEXT,
          OS: process.env.OS,
          PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE
        }
      : {}),
    ...extra
  }
  return Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value !== '')
  )
}

function isolatedProbeEnv(dirs, extra = {}) {
  return systemEnv({
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    APPDATA: join(dirs.home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(dirs.home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(dirs.home, '.config'),
    XDG_DATA_HOME: join(dirs.home, '.local', 'share'),
    XDG_CACHE_HOME: join(dirs.home, '.cache'),
    XDG_STATE_HOME: join(dirs.home, '.local', 'state'),
    TMP: dirs.tmp,
    TMPDIR: dirs.tmp,
    TEMP: dirs.tmp,
    PATH: dirname(process.execPath),
    NO_COLOR: '1',
    CI: '1',
    DO_NOT_TRACK: '1',
    TERM: 'dumb',
    ...extra
  })
}

function installEnv(dirs) {
  return systemEnv({
    ...isolatedProbeEnv(dirs, {
      PATH: process.env.PATH || process.env.Path || ''
    }),
    npm_config_cache: dirs.cache,
    npm_config_userconfig: join(dirs.root, 'empty-npmrc'),
    npm_config_globalconfig: join(dirs.root, 'empty-global-npmrc'),
    npm_config_registry: REGISTRY,
    npm_config_ignore_scripts: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_loglevel: 'error',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(dirs.root, 'empty-gitconfig')
  })
}

function resolveNpm() {
  const bin = dirname(process.execPath)
  const roots = process.platform === 'win32' ? [bin] : [join(bin, '..', 'lib'), bin]
  for (const root of roots) {
    const cli = join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    if (existsSync(cli)) return { command: process.execPath, prefixArgs: [cli], shell: false }
  }
  return {
    command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    prefixArgs: [],
    shell: process.platform === 'win32'
  }
}

function readPackage(prefix, pkg, expectedVersion) {
  const manifest = join(prefix, 'node_modules', ...pkg.split('/'), 'package.json')
  if (!existsSync(manifest)) return null
  try {
    const meta = JSON.parse(readFileSync(manifest, 'utf8'))
    if (meta.name !== pkg) return null
    if (expectedVersion && meta.version !== expectedVersion)
      throw new DiscoveryError('install', 'version', '安装包版本与候选不符')
    return { meta, root: dirname(manifest) }
  } catch (error) {
    if (error instanceof DiscoveryError) throw error
    return null
  }
}

function installedEntry(prefix, file) {
  try {
    if (!existsSync(file) || !statSync(file).isFile()) return null
    const real = realpathSync.native(file)
    if (!within(realpathSync.native(prefix), real)) return null
    const size = statSync(real).size
    let script = /\.(?:m?js|cjs)$/i.test(real)
    if (!script && size < 512 * 1024) {
      const buffer = Buffer.alloc(128)
      let fd
      try {
        fd = openSync(real, 'r')
        const bytes = readSync(fd, buffer, 0, buffer.length, 0)
        script = /^#!.*\bnode\b/.test(buffer.subarray(0, bytes).toString('utf8'))
      } catch {
        /* 无法读取文件头时按原生程序处理。 */
      } finally {
        if (fd !== undefined) closeSync(fd)
      }
    }
    return script
      ? { command: process.execPath, args: [real], binaryPath: real, kind: 'node-script' }
      : { command: real, args: [], binaryPath: real, kind: 'native' }
  } catch {
    return null
  }
}

function firstInstalled(prefix, candidates) {
  for (const file of candidates) {
    const found = installedEntry(prefix, file)
    if (found) return found
  }
  return null
}

export function resolveInstalledBinary(id, version, prefix) {
  const exe = process.platform === 'win32' ? '.exe' : ''
  const pkg = PACKAGES[id]
  if (!pkg) throw new DiscoveryError('install', 'resolve', '未知服务 ' + id)
  const info = readPackage(prefix, pkg, version)
  if (!info) throw new DiscoveryError('install', 'resolve', '安装后未找到包 ' + pkg)
  let found = null
  if (id === 'codex') {
    const platformPkg = '@openai/codex-' + process.platform + '-' + process.arch
    const system =
      process.platform === 'win32'
        ? 'pc-windows-msvc'
        : process.platform === 'darwin'
          ? 'apple-darwin'
          : 'unknown-linux-musl'
    const target = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-' + system
    const native = ['vendor', target, 'bin', 'codex' + exe]
    found = firstInstalled(prefix, [
      join(
        prefix,
        'node_modules',
        '@openai',
        'codex',
        'node_modules',
        ...platformPkg.split('/'),
        ...native
      ),
      join(prefix, 'node_modules', ...platformPkg.split('/'), ...native),
      join(info.root, 'bin', 'codex.js')
    ])
  } else if (id === 'pi') {
    found = firstInstalled(prefix, [join(info.root, 'dist', 'bundle', 'cli.js')])
  } else if (id === 'opencode') {
    const plat = process.platform === 'win32' ? 'windows' : process.platform
    const variants = [
      'opencode-' + plat + '-' + process.arch,
      'opencode-' + plat + '-' + process.arch + '-baseline',
      'opencode-' + plat + '-' + process.arch + '-musl',
      'opencode-' + plat + '-' + process.arch + '-baseline-musl'
    ]
    const files = []
    for (const variant of variants) {
      for (const name of ['bin/opencode', 'bin/opencode.exe'])
        files.push(join(prefix, 'node_modules', variant, name))
    }
    files.push(
      join(info.root, 'bin', 'opencode.exe'),
      join(info.root, 'bin', 'opencode'),
      join(info.root, 'opencode.exe'),
      join(info.root, 'opencode')
    )
    found = firstInstalled(prefix, files)
  } else if (id === 'claude') {
    const variants = ['@anthropic-ai/claude-code-' + process.platform + '-' + process.arch]
    if (process.platform === 'linux') variants.push(variants[0] + '-musl')
    const files = []
    for (const variant of variants) {
      for (const name of ['claude', 'claude.exe', 'bin/claude', 'bin/claude.exe'])
        files.push(join(prefix, 'node_modules', ...variant.split('/'), name))
    }
    files.push(
      join(info.root, 'bin', 'claude.exe'),
      join(info.root, 'bin', 'claude'),
      join(info.root, 'cli.js'),
      join(info.root, 'bin', 'cli.js')
    )
    found = firstInstalled(prefix, files)
  }
  if (!found) {
    const bin = typeof info.meta.bin === 'string' ? info.meta.bin : info.meta.bin?.[id]
    if (typeof bin === 'string') found = installedEntry(prefix, join(info.root, bin))
  }
  if (!found) throw new DiscoveryError('install', 'resolve', '安装完成但未找到可执行入口')
  return found
}

async function downloadFile(url, dest, { fetchImpl = fetch, timeoutMs, maxBytes }) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { 'user-agent': 'orca-device-bridge-cli-discovery' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  })
  if (!response.ok) throw Error('HTTP ' + response.status)
  if (!response.body) throw Error('下载响应没有正文')
  const hash = createHash('sha256')
  let size = 0
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length
      if (size > maxBytes) return callback(new Error('下载超过大小限制'))
      hash.update(chunk)
      callback(null, chunk)
    }
  })
  await pipeline(Readable.fromWeb(response.body), limiter, createWriteStream(dest))
  return { sha256: hash.digest('hex'), size }
}

async function installNodeCandidate(version, { dirs, timeoutMs, spawnImpl, fetchImpl }) {
  const name = nodeArchiveName(version)
  const base = 'https://nodejs.org/dist/v' + version + '/'
  const sums = await requestText(base + 'SHASUMS256.txt', { fetchImpl, timeoutMs, maxBytes: 65536 })
  const expected = sums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find((parts) => parts[1] === name)?.[0]
  if (!/^[a-f0-9]{64}$/i.test(expected || ''))
    throw new DiscoveryError('install', 'checksum', 'Node 发布包缺少 SHA-256')
  const archive = join(dirs.prefix, name)
  let downloaded
  try {
    downloaded = await downloadFile(base + name, archive, {
      fetchImpl,
      timeoutMs,
      maxBytes: 200 * 1024 * 1024
    })
  } catch (error) {
    throw new DiscoveryError(
      'install',
      'download',
      'Node 候选下载失败：' + sanitizeText(error.message, dirs.root)
    )
  }
  if (downloaded.sha256.toLowerCase() !== expected.toLowerCase())
    throw new DiscoveryError('install', 'checksum', 'Node 候选摘要不符')
  const extract = await runProcess({
    command: 'tar',
    args: [name.endsWith('.zip') ? '-xf' : '-xzf', archive, '-C', dirs.prefix],
    cwd: dirs.work,
    env: installEnv(dirs),
    timeoutMs,
    spawnImpl
  })
  if (extract.timedOut || extract.exitCode !== 0)
    throw new DiscoveryError(
      'install',
      extract.timedOut ? 'timeout' : 'extract',
      'Node 候选解包失败：' + sanitizeText((extract.stderr || extract.stdout).slice(-400), dirs.root)
    )
  const folder = name.replace(/\.(?:tar\.gz|zip)$/, '')
  const binary =
    process.platform === 'win32'
      ? join(dirs.prefix, folder, 'node.exe')
      : join(dirs.prefix, folder, 'bin', 'node')
  const found = installedEntry(dirs.prefix, binary)
  if (!found) throw new DiscoveryError('install', 'resolve', 'Node 候选解包后未找到 node 可执行文件')
  return found
}

async function installNpmCandidate(id, version, { dirs, timeoutMs, spawnImpl }) {
  const pkg = PACKAGES[id]
  const npm = resolveNpm()
  const args = [
    ...npm.prefixArgs,
    'install',
    '--no-save',
    '--no-package-lock',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--loglevel=error',
    '--save-exact',
    pkg + '@' + version
  ]
  const result = await runProcess({
    command: npm.command,
    args,
    cwd: dirs.prefix,
    env: installEnv(dirs),
    timeoutMs,
    spawnImpl,
    shell: npm.shell
  })
  if (result.timedOut)
    throw new DiscoveryError('install', 'timeout', '安装 ' + pkg + '@' + version + ' 超时')
  if (result.error)
    throw new DiscoveryError(
      'install',
      'spawn',
      '无法启动 npm：' + sanitizeText(result.error.message, dirs.root)
    )
  if (result.exitCode !== 0)
    throw new DiscoveryError(
      'install',
      'exit',
      'npm 安装 ' +
        pkg +
        '@' +
        version +
        ' 失败（退出码 ' +
        result.exitCode +
        '）：' +
        sanitizeText((result.stderr || result.stdout).slice(-800), dirs.root)
    )
  return resolveInstalledBinary(id, version, dirs.prefix)
}

async function defaultInstallCandidate(id, version, context) {
  return id === 'node'
    ? await installNodeCandidate(version, context)
    : await installNpmCandidate(id, version, context)
}

function probeFailure(name, kind, result, dirs, message) {
  return {
    name,
    kind,
    status: 'failed',
    durationMs: result?.durationMs ?? 0,
    timedOut: result?.timedOut === true,
    exitCode: result?.exitCode ?? null,
    error: sanitizeText(message, dirs.root),
    evidence: ''
  }
}

async function probeVersion(id, base, version, context) {
  const { dirs, env, timeouts, spawnImpl } = context
  const result = await runProcess({
    command: base.command,
    args: [...base.args, '--version'],
    cwd: dirs.work,
    env,
    timeoutMs: timeouts.version,
    spawnImpl
  })
  if (result.timedOut) return probeFailure('version', 'version', result, dirs, '版本探测超时')
  if (result.error)
    return probeFailure(
      'version',
      'version',
      result,
      dirs,
      '无法启动候选：' + sanitizeText(result.error.message, dirs.root)
    )
  const output = result.stdout.trim()
  if (result.exitCode !== 0)
    return {
      ...probeFailure(
        'version',
        'version',
        result,
        dirs,
        '版本命令失败：' + sanitizeText((result.stderr || result.stdout).slice(-300), dirs.root)
      ),
      output: sanitizeText(output, dirs.root)
    }
  const ok = versionMatches(id, output, version)
  return {
    name: 'version',
    kind: 'version',
    status: ok ? 'passed' : 'failed',
    durationMs: result.durationMs,
    timedOut: false,
    exitCode: result.exitCode,
    error: ok
      ? null
      : '版本输出与候选 ' + version + ' 不符：' + sanitizeText(output.slice(0, 200), dirs.root),
    evidence: ok ? '版本输出匹配候选 ' + version : '',
    output: sanitizeText(output, dirs.root)
  }
}

async function simpleProbe({
  name,
  base,
  args,
  context,
  env = context.env,
  evaluate,
  supplemental = false,
  input
}) {
  const { dirs, timeouts, spawnImpl } = context
  const result = await runProcess({
    command: base.command,
    args: [...base.args, ...args],
    cwd: dirs.work,
    env,
    timeoutMs: timeouts.probe,
    input,
    spawnImpl
  })
  const text = (result.stderr + '\n' + result.stdout).trim()
  if (result.timedOut) return probeFailure(name, 'capability', result, dirs, '能力探测超时')
  if (result.error)
    return probeFailure(
      name,
      'capability',
      result,
      dirs,
      '无法启动候选：' + sanitizeText(result.error.message, dirs.root)
    )
  let verdict
  try {
    verdict = evaluate({ ...result, text })
  } catch (error) {
    verdict = {
      status: 'failed',
      message: '探测结果解析失败：' + sanitizeText(error.message, dirs.root)
    }
  }
  return {
    name,
    kind: 'capability',
    status: verdict.status,
    durationMs: result.durationMs,
    timedOut: false,
    exitCode: result.exitCode,
    supplemental,
    error:
      verdict.status === 'passed' ? null : sanitizeText(verdict.message || '能力检查未通过', dirs.root),
    evidence: verdict.status === 'passed' ? sanitizeText(verdict.evidence || '', dirs.root) : '',
    output: sanitizeText(text.slice(-800), dirs.root)
  }
}

async function interactiveProbe({ name, base, args, context, env = context.env, inputLines, evaluate }) {
  const { dirs, timeouts, spawnImpl } = context
  let verdict = null
  const result = await runProcess({
    command: base.command,
    args: [...base.args, ...args],
    cwd: dirs.work,
    env,
    timeoutMs: timeouts.probe,
    input: inputLines.join('\n') + '\n',
    endInput: false,
    spawnImpl,
    match: ({ stdout, stderr }) => {
      const values = parseJsonLines(stdout)
      const next = evaluate({ values, stdout, stderr })
      if (next) {
        verdict = next
        return next
      }
      return null
    }
  })
  if (verdict) {
    return {
      name,
      kind: 'capability',
      status: verdict.status,
      durationMs: result.durationMs,
      timedOut: false,
      exitCode: result.exitCode,
      error:
        verdict.status === 'passed'
          ? null
          : sanitizeText(verdict.message || '协议检查未通过', dirs.root),
      evidence: verdict.status === 'passed' ? sanitizeText(verdict.evidence || '', dirs.root) : '',
      output: sanitizeText(result.stdout.slice(-800), dirs.root)
    }
  }
  if (result.timedOut) return probeFailure(name, 'capability', result, dirs, '协议探测超时')
  if (result.error)
    return probeFailure(
      name,
      'capability',
      result,
      dirs,
      '无法启动候选：' + sanitizeText(result.error.message, dirs.root)
    )
  const text = (result.stderr + '\n' + result.stdout).trim()
  const classified = classifyNonZero(text || '进程提前退出', dirs.root)
  return {
    name,
    kind: 'capability',
    status: classified.status,
    durationMs: result.durationMs,
    timedOut: false,
    exitCode: result.exitCode,
    error: sanitizeText(classified.message, dirs.root),
    evidence: '',
    output: sanitizeText(text.slice(-800), dirs.root)
  }
}

function opencodeEnv(dirs) {
  const config = JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    update: 'disable',
    share: 'disabled',
    plugin: [],
    mcp: {},
    instructions: [],
    agent: {
      bridge: {
        mode: 'primary',
        description: 'Discovery probe',
        prompt: 'Discovery probe',
        tools: { '*': false },
        permission: { '*': 'deny' }
      }
    }
  })
  return isolatedProbeEnv(dirs, {
    XDG_CONFIG_HOME: dirs.config,
    OPENCODE_CONFIG_CONTENT: config,
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_SHARE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_CLAUDE_CODE: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1',
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    OPENCODE_PURE: '1'
  })
}

function claudeEnv(dirs) {
  return isolatedProbeEnv(dirs, {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    MCP_TOOL_TIMEOUT: '1000',
    MAX_MCP_OUTPUT_TOKENS: '1000'
  })
}

export async function runCapabilityProbes(id, { base, version, dirs, timeouts, spawnImpl }) {
  const context = {
    dirs,
    timeouts,
    spawnImpl,
    env:
      id === 'opencode'
        ? opencodeEnv(dirs)
        : id === 'claude'
          ? claudeEnv(dirs)
          : id === 'codex'
            ? isolatedProbeEnv(dirs, {
                CODEX_HOME: join(dirs.home, '.codex'),
                CODEX_EXEC_SERVER_URL: 'none'
              })
            : id === 'pi'
              ? isolatedProbeEnv(dirs, { PI_OFFLINE: '1' })
              : isolatedProbeEnv(dirs)
  }
  const probes = [await probeVersion(id, base, version, context)]
  if (id === 'codex') {
    probes.push(
      await interactiveProbe({
        name: 'app-server-initialize',
        base,
        args: [
          'app-server',
          '--listen',
          'stdio://',
          '-c',
          'notify=[]',
          ...CODEX_FEATURE_OFF.flatMap((key) => ['-c', key + '=false'])
        ],
        context,
        inputLines: [
          JSON.stringify({
            id: 1,
            method: 'initialize',
            params: {
              clientInfo: {
                name: 'orca_device_bridge_discovery',
                title: '个人设备桥',
                version: 'discovery'
              },
              capabilities: { experimentalApi: true }
            }
          })
        ],
        evaluate({ values }) {
          const response = values.find((item) => item.id === 1)
          if (!response) return null
          if (response.error) {
            const detail = JSON.stringify(response.error)
            return isLoginOrConfig(detail)
              ? {
                  status: 'blocked',
                  message: 'app-server initialize 需要登录配置：' + detail.slice(0, 240)
                }
              : {
                  status: 'failed',
                  message: 'app-server initialize 返回错误：' + detail.slice(0, 240)
                }
          }
          if (response.result && typeof response.result === 'object')
            return { status: 'passed', evidence: 'app-server initialize 返回 JSON-RPC 结果' }
          return { status: 'failed', message: 'app-server initialize 响应格式不符' }
        }
      })
    )
    probes.push(
      await simpleProbe({
        name: 'exec-server-flags',
        base,
        args: ['exec-server', '--help'],
        context,
        supplemental: true,
        evaluate(result) {
          if (result.exitCode !== 0) return classifyNonZero(result.text, dirs.root)
          const ok =
            /\bcodex exec-server\b/.test(result.text) && /(?:^|\s)--listen(?:\s|=|$)/.test(result.text)
          return ok
            ? { status: 'passed', evidence: 'exec-server 帮助包含 --listen' }
            : { status: 'failed', message: 'exec-server 缺少适配器依赖的 --listen 参数' }
        }
      })
    )
    probes.push(
      await simpleProbe({
        name: 'app-server-flags',
        base,
        args: ['app-server', '--help'],
        context,
        supplemental: true,
        evaluate(result) {
          if (result.exitCode !== 0) return classifyNonZero(result.text, dirs.root)
          return /\bcodex app-server\b/.test(result.text)
            ? { status: 'passed', evidence: 'app-server 帮助可用' }
            : { status: 'failed', message: 'app-server 子命令缺失' }
        }
      })
    )
  } else if (id === 'pi') {
    probes.push(
      await interactiveProbe({
        name: 'rpc-get-state',
        base,
        args: PI_RPC_FLAGS,
        context,
        inputLines: [JSON.stringify({ id: 'bridge-discovery-state', type: 'get_state' })],
        evaluate({ values, stdout, stderr }) {
          const response = values.find((item) => item.id === 'bridge-discovery-state')
          if (!response) return null
          if (response.success === true && response.command === 'get_state')
            return { status: 'passed', evidence: 'Pi RPC get_state 返回成功' }
          const text = JSON.stringify(response) + ' ' + stdout + ' ' + stderr
          return isLoginOrConfig(text)
            ? { status: 'blocked', message: 'Pi RPC get_state 需要登录或模型配置' }
            : { status: 'failed', message: 'Pi RPC get_state 响应不符：' + text.slice(0, 240) }
        }
      })
    )
    probes.push(
      await interactiveProbe({
        name: 'rpc-get-available-models',
        base,
        args: PI_RPC_FLAGS,
        context,
        inputLines: [JSON.stringify({ id: 'bridge-discovery-models', type: 'get_available_models' })],
        evaluate({ values, stdout, stderr }) {
          const response = values.find((item) => item.id === 'bridge-discovery-models')
          if (!response) return null
          if (
            response.success === true &&
            response.command === 'get_available_models' &&
            Array.isArray(response.data?.models)
          )
            return { status: 'passed', evidence: 'Pi RPC get_available_models 返回模型数组' }
          const text = JSON.stringify(response) + ' ' + stdout + ' ' + stderr
          return isLoginOrConfig(text)
            ? { status: 'blocked', message: 'Pi RPC get_available_models 需要登录或模型配置' }
            : {
                status: 'failed',
                message: 'Pi RPC get_available_models 响应不符：' + text.slice(0, 240)
              }
        }
      })
    )
  } else if (id === 'opencode') {
    const env = opencodeEnv(dirs)
    probes.push(
      await simpleProbe({
        name: 'models-command',
        base,
        args: ['models', '--verbose', '--pure'],
        context,
        env,
        evaluate(result) {
          if (result.exitCode !== 0) {
            if (isUnknownFlag(result.text)) return classifyNonZero(result.text, dirs.root)
            if (isLoginOrConfig(result.text))
              return {
                status: 'blocked',
                message:
                  'models --verbose --pure 需要登录或模型配置：' +
                  sanitizeText(result.text.slice(-300), dirs.root)
              }
            return classifyNonZero(result.text, dirs.root)
          }
          const lines = result.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
          for (const line of lines) {
            if (line.startsWith('{')) {
              try {
                JSON.parse(line)
              } catch {
                return { status: 'failed', message: 'models --verbose 输出不是有效 JSON 元数据' }
              }
            }
          }
          return {
            status: 'passed',
            evidence: lines.length
              ? 'models --verbose --pure 返回可解析输出'
              : 'models --verbose --pure 在空配置下正常退出'
          }
        }
      })
    )
    probes.push(
      await simpleProbe({
        name: 'run-flags',
        base,
        args: [
          'run',
          '--format',
          'json',
          '--agent',
          'bridge',
          '--model',
          'bridge-discovery/missing',
          '--pure',
          '--variant',
          'high'
        ],
        context,
        env,
        input: 'ping',
        evaluate(result) {
          if (isUnknownFlag(result.text)) return classifyNonZero(result.text, dirs.root)
          if (result.exitCode === 0)
            return { status: 'passed', evidence: 'run --format json --pure 参数被接受并正常退出' }
          if (isAuthFailure(result.text))
            return {
              status: 'blocked',
              message:
                'run 参数已被接受，但无凭据环境无法完成模型调用：' +
                sanitizeText(result.text.slice(-300), dirs.root)
            }
          if (/model|provider|not found|no such/i.test(result.text))
            return {
              status: 'blocked',
              message:
                'run 参数已被接受，但无凭据环境没有可用模型：' +
                sanitizeText(result.text.slice(-300), dirs.root)
            }
          return classifyNonZero(result.text, dirs.root)
        }
      })
    )
  } else if (id === 'claude') {
    probes.push(
      await interactiveProbe({
        name: 'models-protocol',
        base,
        args: [
          '-p',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          ...CLAUDE_ISOLATION
        ],
        context,
        inputLines: [
          JSON.stringify({
            type: 'control_request',
            request_id: 'bridge-claude-models',
            request: { subtype: 'list_models' }
          })
        ],
        evaluate({ values, stdout, stderr }) {
          const response = values.find((item) => item.type === 'control_response')
          if (!response) return null
          const inner =
            response.response && typeof response.response === 'object' ? response.response : {}
          if (inner.subtype === 'success' && inner.response && Array.isArray(inner.response.models))
            return {
              status: 'passed',
              evidence: 'Claude stream-json list_models 返回模型数组'
            }
          const text = JSON.stringify(response) + ' ' + stdout + ' ' + stderr
          return isAuthFailure(text) || inner.subtype === 'error'
            ? {
                status: 'blocked',
                message:
                  'Claude 模型目录控制请求在无凭据环境被拒绝：' +
                  sanitizeText(text.slice(0, 300), dirs.root)
              }
            : { status: 'failed', message: 'Claude 控制响应格式不符：' + text.slice(0, 240) }
        }
      })
    )
  } else if (id === 'node') {
    probes.push(
      await simpleProbe({
        name: 'register-hooks',
        base,
        args: ['-e', "if (typeof require('node:module').registerHooks !== 'function') process.exit(1)"],
        context,
        evaluate(result) {
          return result.exitCode === 0
            ? { status: 'passed', evidence: 'node:module.registerHooks 可用' }
            : { status: 'failed', message: 'node:module.registerHooks 不可用' }
        }
      })
    )
    probes.push(
      await simpleProbe({
        name: 'sqlite-builtin',
        base,
        args: [
          '-e',
          "const s = process.getBuiltinModule('node:sqlite'); if (!s || typeof s.DatabaseSync !== 'function') process.exit(1)"
        ],
        context,
        evaluate(result) {
          return result.exitCode === 0
            ? { status: 'passed', evidence: 'node:sqlite DatabaseSync 可用' }
            : { status: 'failed', message: 'node:sqlite DatabaseSync 不可用' }
        }
      })
    )
    const tsFile = join(dirs.tmp, 'strip-types-probe.ts')
    writeFileSync(tsFile, "const value: number = 40 + 2\nconsole.log('strip-types-ok-' + value)\n")
    probes.push(
      await simpleProbe({
        name: 'strip-types',
        base,
        args: ['--experimental-strip-types', tsFile],
        context,
        evaluate(result) {
          return result.exitCode === 0 && result.stdout.includes('strip-types-ok-42')
            ? { status: 'passed', evidence: '--experimental-strip-types 可执行 TypeScript 探针' }
            : { status: 'failed', message: '--experimental-strip-types 未返回预期输出' }
        }
      })
    )
  }
  return probes
}

function summarizeCandidate(id, version, probes, install) {
  const failed = probes.find((probe) => probe.status === 'failed')
  const blocked = probes.find((probe) => probe.status === 'blocked')
  let status = 'passed'
  let failure = null
  if (failed) {
    status = 'failed'
    const stage = failed.kind === 'version' ? 'version' : failed.timedOut ? 'timeout' : 'capability'
    failure = {
      stage,
      probe: failed.name,
      code: failed.timedOut ? 'timeout' : 'probe-failed',
      message: failed.error || '探测失败'
    }
  } else if (blocked) {
    status = 'blocked'
    failure = {
      stage: 'login',
      probe: blocked.name,
      code: 'login-required',
      message: blocked.error || '需要登录'
    }
  }
  return {
    id,
    version,
    status,
    install: {
      status: 'installed',
      durationMs: install.durationMs,
      kind: install.kind || 'unknown'
    },
    probes,
    failure,
    needsReview: status !== 'passed'
  }
}

export async function runOfflineTests({
  cwd = fileURLToPath(new URL('..', import.meta.url)),
  timeoutMs = DEFAULT_TIMEOUTS.offline,
  spawnImpl
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'bridge-cli-offline-'))
  try {
    const env = systemEnv({
      HOME: home,
      USERPROFILE: home,
      TMP: home,
      TEMP: home,
      TMPDIR: home,
      PATH: process.env.PATH || process.env.Path || '',
      NO_COLOR: '1',
      CI: '1',
      DO_NOT_TRACK: '1'
    })
    const result = await runProcess({
      command: process.execPath,
      args: ['--experimental-strip-types', '--test', ...OFFLINE_TESTS],
      cwd,
      env,
      timeoutMs,
      maxOutput: 128 * 1024,
      spawnImpl
    })
    const failed = result.timedOut || !!result.error || result.exitCode !== 0
    const text = (result.stderr + '\n' + result.stdout).trim()
    return {
      status: failed ? 'failed' : 'passed',
      command: 'node --experimental-strip-types --test ' + OFFLINE_TESTS.join(' '),
      files: OFFLINE_TESTS,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: result.durationMs,
      error: failed
        ? sanitizeText(
            result.timedOut
              ? '离线回归测试超时'
              : result.error
                ? '无法启动离线回归测试：' + result.error.message
                : '离线回归测试失败（退出码 ' + result.exitCode + '）：' + text.slice(-1200),
            home
          )
        : null
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
}

export async function runCandidateChecks({
  report,
  services = report.updates,
  workRoot = tmpdir(),
  timeouts = DEFAULT_TIMEOUTS,
  skipOfflineTests = false,
  installCandidate = defaultInstallCandidate,
  runProbes = runCapabilityProbes,
  runOffline = runOfflineTests,
  spawnImpl = spawn,
  fetchImpl = fetch
} = {}) {
  if (!report || typeof report !== 'object') throw Error('缺少发现报告')
  const candidates = []
  await mkdir(workRoot, { recursive: true })
  for (const id of services) {
    const meta = report.services?.[id]
    if (!meta || meta.status !== 'update' || !meta.latest) {
      candidates.push({ id, status: 'skipped', reason: '没有可用的候选更新' })
      continue
    }
    const version = meta.latest
    const root = await mkdtemp(join(workRoot, 'bridge-cli-candidate-'))
    const dirs = prepareIsolatedRoot(root)
    const installStarted = Date.now()
    try {
      let installed
      try {
        installed = await installCandidate(id, version, {
          dirs,
          timeoutMs: timeouts.install,
          spawnImpl,
          fetchImpl
        })
      } catch (error) {
        const stage = error instanceof DiscoveryError ? error.stage : 'install'
        const code = error instanceof DiscoveryError ? error.code : 'failed'
        const message = sanitizeText(error?.message || error, root)
        candidates.push({
          id,
          version,
          status: 'failed',
          install: {
            status: 'failed',
            durationMs: Date.now() - installStarted,
            kind: 'unknown',
            error: { stage, code, message }
          },
          probes: [],
          failure: { stage, code, message },
          needsReview: true
        })
        continue
      }
      const installDuration = Date.now() - installStarted
      const base = {
        command: installed.command,
        args: Array.isArray(installed.args) ? installed.args : []
      }
      const probes = await runProbes(id, {
        base,
        version,
        dirs,
        timeouts,
        spawnImpl
      })
      candidates.push(
        summarizeCandidate(id, version, probes, {
          durationMs: installDuration,
          kind: installed.kind
        })
      )
    } catch (error) {
      const message = sanitizeText(error?.message || error, root)
      candidates.push({
        id,
        version,
        status: 'failed',
        install: {
          status: 'failed',
          durationMs: Date.now() - installStarted,
          kind: 'unknown',
          error: { stage: 'unexpected', code: 'failed', message }
        },
        probes: [],
        failure: { stage: 'unexpected', code: 'failed', message },
        needsReview: true
      })
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
    }
  }
  const offline = skipOfflineTests
    ? {
        status: 'skipped',
        command: '',
        files: OFFLINE_TESTS,
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        error: null
      }
    : await runOffline({
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        timeoutMs: timeouts.offline,
        spawnImpl
      })
  return { candidates, offline }
}

const statusLabel = {
  update: '有更新',
  current: '已是最新',
  behind: '基线领先',
  error: '读取失败',
  passed: '通过',
  failed: '失败',
  blocked: '需要人工复核（登录隔离）',
  skipped: '跳过'
}

function candidateLabel(candidate) {
  return statusLabel[candidate.status] || candidate.status
}

export function renderSummary(report) {
  const lines = []
  lines.push('# CLI 兼容性发现报告', '')
  lines.push('- 生成时间：' + report.generatedAt)
  lines.push(
    '- 模式：' + (report.mode === 'metadata+candidates' ? '元数据 + 隔离候选检查' : '只读元数据')
  )
  lines.push('- 基线：`src/cli/versions.ts`')
  const updates = report.updates || []
  lines.push(
    '- 有更新：' +
      (updates.length
        ? updates
            .map((id) => {
              const row = report.services[id]
              return id + ' ' + row.baseline + ' → ' + row.latest
            })
            .join('、')
        : '无')
  )
  lines.push('')
  lines.push('## 版本发现', '')
  lines.push('| 服务 | 基线 | 最新稳定版 | 状态 | 来源 | 说明 |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const id of SERVICES) {
    const row = report.services?.[id]
    if (!row) continue
    lines.push(
      '| ' +
        id +
        ' | `' +
        (row.baseline ?? '未知') +
        '` | ' +
        (row.latest ? '`' + row.latest + '`' : '未知') +
        ' | ' +
        (statusLabel[row.status] || row.status) +
        ' | ' +
        row.source +
        ' | ' +
        (row.error ? row.error.replaceAll('|', '\\|') : row.package || '') +
        ' |'
    )
  }
  lines.push('')
  lines.push('## 隔离候选检查', '')
  const candidates = report.candidates || []
  if (!candidates.length) {
    lines.push(
      '未运行候选检查。默认只读取公开元数据；追加 `--check-candidates` 才安装并探测候选固定版。',
      ''
    )
  } else {
    lines.push('| 服务 | 候选版本 | 结果 | 安装 | 探测 | 失败定位 |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const item of candidates) {
      const probes = (item.probes || [])
        .map((probe) => probe.name + '=' + (statusLabel[probe.status] || probe.status))
        .join('；')
      const failure = item.failure
        ? [item.failure.stage, item.failure.probe, item.failure.message].filter(Boolean).join(' / ')
        : ''
      lines.push(
        '| ' +
          item.id +
          ' | ' +
          (item.version ? '`' + item.version + '`' : '') +
          ' | ' +
          candidateLabel(item) +
          ' | ' +
          (item.install?.status === 'installed'
            ? '已安装（' + item.install.kind + '）'
            : item.install?.status === 'failed'
              ? '失败：' + (item.install.error?.message || '')
              : '—') +
          ' | ' +
          (probes || '—') +
          ' | ' +
          (failure ? failure.replaceAll('|', '\\|') : '—') +
          ' |'
      )
    }
    lines.push('')
    lines.push(
      '> 只有实际执行版本、协议/命令探测并全部通过才记为「通过」。仅 `--help` 检查不作为兼容通过；无凭据环境被登录拦截记为「需要人工复核（登录隔离）」。',
      ''
    )
  }
  lines.push('## 离线协议/权限/中转回归', '')
  if (report.offline) {
    lines.push(
      '- 结果：' +
        (statusLabel[report.offline.status] || report.offline.status) +
        (report.offline.error ? '：' + report.offline.error.replaceAll('|', '\\|') : '') +
        '（' +
        (report.offline.files || OFFLINE_TESTS).length +
        ' 个测试文件）'
    )
  } else {
    lines.push(
      '- 未运行。追加 `--check-candidates` 时执行：`node --experimental-strip-types --test ' +
        OFFLINE_TESTS.join(' ') +
        '`'
    )
  }
  lines.push('')
  lines.push('## 需要专门核验的外部服务', '')
  lines.push('| 服务 | 基线 | 原因 | 复核命令 |')
  lines.push('| --- | --- | --- | --- |')
  for (const item of report.special || []) {
    lines.push(
      '| ' +
        item.label +
        ' | `' +
        (item.baseline ?? '未知') +
        '` | ' +
        item.reason +
        ' | `' +
        item.command +
        '` |'
    )
  }
  lines.push('')
  lines.push(
    'Cursor 和 DSH 用 `scripts/hook-probe.mjs` 核对固定文件指纹、改写位置次数和执行器名单；Kiro、agy 由主控安排独立环境的真实账号联调。',
    ''
  )
  lines.push('## 复核任务草案（摘要）', '')
  if (!updates.length) lines.push('本次没有需要复核的新版本。')
  for (const id of updates) {
    const row = report.services[id]
    const candidate = candidates.find((item) => item.id === id)
    lines.push(
      '- ' +
        id +
        ' `' +
        row.baseline +
        '` → `' +
        row.latest +
        '`：' +
        (candidate ? candidateLabel(candidate) : '待运行隔离候选检查') +
        '；复核时核对 `' +
        CAPABILITIES[id]?.files.join('`, `') +
        '` 依赖的能力参数，并运行离线回归。'
    )
  }
  if (report.errors?.length) {
    lines.push('', '## 读取错误', '')
    for (const error of report.errors) lines.push('- ' + error.service + '：' + error.message)
  }
  lines.push('')
  lines.push('> 本报告只读生成，不修改源码、版本基线或发布。完整复核任务草案见 `cli-review-draft.md`。')
  return lines.join('\n')
}

export function buildReviewDraft(report, candidateRun = null) {
  const candidates = candidateRun?.candidates ?? report.candidates ?? []
  const lines = []
  lines.push('# CLI 兼容性复核任务草案（自动生成）', '')
  lines.push(
    '> 由 `scripts/cli-discovery.mjs` 生成。仅用于主控派发子智能体复核，不自动修改源码、版本基线或发布。'
  )
  lines.push('')
  lines.push('## 背景', '')
  lines.push('- 生成时间：' + report.generatedAt)
  lines.push('- 版本基线：`src/cli/versions.ts`')
  lines.push(
    '- 检测模式：' +
      (report.mode === 'metadata+candidates' ? '公开元数据 + 隔离候选检查' : '只读公开元数据')
  )
  const updates = report.updates || []
  lines.push(
    '- 有更新：' +
      (updates.length
        ? updates
            .map(
              (id) =>
                id + '（' + report.services[id].baseline + ' → ' + report.services[id].latest + '）'
            )
            .join('、')
        : '无')
  )
  lines.push('')
  lines.push('## 一、候选版复核', '')
  if (!candidates.length) {
    lines.push(
      '本次未运行隔离候选检查。若需要复核更新版本，请由主控在无凭据的独立环境运行 `node scripts/cli-discovery.mjs --check-candidates --out-dir reports`。',
      ''
    )
  }
  for (const item of candidates) {
    const meta = report.services?.[item.id]
    lines.push(
      '### ' + item.id + (meta ? ' ' + meta.baseline + ' → ' + meta.latest : ' ' + (item.version || ''))
    )
    lines.push('')
    lines.push('- 状态：' + candidateLabel(item))
    if (item.install?.status === 'installed') {
      lines.push(
        '- 安装：已在独立临时目录安装候选固定版（`' + item.install.kind + '`），未使用登录或凭据。'
      )
    } else if (item.install?.status === 'failed') {
      lines.push(
        '- 安装：失败，阶段 `' +
          (item.install.error?.stage || 'install') +
          '`，' +
          (item.install.error?.message || '未知错误')
      )
    } else {
      lines.push('- 安装：跳过（' + (item.reason || '无候选更新') + '）')
    }
    if (item.probes?.length) {
      lines.push(
        '- 探测结果：' +
          item.probes
            .map((probe) => '`' + probe.name + '`=' + (statusLabel[probe.status] || probe.status))
            .join('；')
      )
      const evidence = item.probes
        .filter((probe) => probe.evidence)
        .map((probe) => probe.name + '：' + probe.evidence)
      if (evidence.length) lines.push('- 已验证证据：' + evidence.join('；'))
    }
    if (item.failure) {
      lines.push(
        '- 失败/待复核定位：阶段 `' +
          item.failure.stage +
          '`' +
          (item.failure.probe ? '，探测 `' + item.failure.probe + '`' : '') +
          '，' +
          (item.failure.message || '')
      )
    }
    const capability = CAPABILITIES[item.id]
    if (capability) {
      lines.push(
        '- 适配器依赖的能力参数：' + capability.required.map((flag) => '`' + flag + '`').join('、')
      )
      lines.push('- 相关实现：' + capability.files.map((file) => '`' + file + '`').join('、'))
      lines.push('- 非 --help 验证项：' + capability.nonHelp.map((name) => '`' + name + '`').join('、'))
    }
    lines.push('- 建议复核步骤：')
    lines.push('  1. 在独立临时目录和空登录目录复现候选固定版的版本、协议与参数探测，核对失败定位。')
    lines.push('  2. 对照相关适配器源码确认参数、协议字段、隔离与权限边界未变化。')
    lines.push(
      '  3. 运行离线协议/权限/中转回归：`node --experimental-strip-types --test ' +
        OFFLINE_TESTS.join(' ') +
        '`。'
    )
    lines.push('  4. 需要真实账号或双机联调的部分由主控单独安排，不在自动发现中执行。')
    lines.push('')
  }
  lines.push('## 二、离线协议/权限/中转回归', '')
  const offline = candidateRun?.offline ?? report.offline
  if (offline) {
    lines.push(
      '- 状态：' +
        (statusLabel[offline.status] || offline.status) +
        '；文件：' +
        (offline.files || OFFLINE_TESTS).map((file) => '`' + file + '`').join('、')
    )
    if (offline.error) lines.push('- 失败信息：' + offline.error)
  } else {
    lines.push(
      '- 未运行。建议命令：`node --experimental-strip-types --test ' + OFFLINE_TESTS.join(' ') + '`'
    )
  }
  lines.push('')
  lines.push('## 三、需要专门核验的外部服务', '')
  lines.push('| 服务 | 基线 | 原因 | 复核命令 |')
  lines.push('| --- | --- | --- | --- |')
  for (const item of report.special || []) {
    lines.push(
      '| ' +
        item.label +
        ' | `' +
        (item.baseline ?? '未知') +
        '` | ' +
        item.reason +
        ' | `' +
        item.command +
        '` |'
    )
  }
  lines.push('')
  lines.push(
    'Cursor 和 DSH 使用 `scripts/hook-probe.mjs` 离线核对固定文件指纹、改写位置次数和执行器名单；Kiro 和 agy 需在独立环境由主控安排真实账号联调。',
    ''
  )
  lines.push('## 四、复核要求', '')
  lines.push('- 复核只在独立临时目录、回环端口和测试登录下进行，不读取生产账号、凭据或真实用户内容。')
  lines.push(
    '- 不得把仅 `--help` 通过当作兼容结论；必须核对适配器依赖的命令、参数、协议响应和离线回归。'
  )
  lines.push(
    '- 不自动修改 `src/cli/versions.ts`、适配器源码、安装或发布；任何修复由主控按写入范围另行派发。'
  )
  lines.push('')
  return lines.join('\n')
}

export function parseArgs(argv) {
  const options = {
    outDir: '',
    json: false,
    checkCandidates: false,
    services: [...SERVICES],
    baseline: '',
    timeoutMs: DEFAULT_TIMEOUTS.metadata,
    installTimeoutMs: DEFAULT_TIMEOUTS.install,
    probeTimeoutMs: DEFAULT_TIMEOUTS.probe,
    offlineTimeoutMs: DEFAULT_TIMEOUTS.offline,
    skipOfflineTests: false,
    help: false
  }
  const number = (value, flag) => {
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed <= 0) throw Error(flag + ' 需要正整数毫秒')
    return parsed
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const value = () => {
      if (i + 1 >= argv.length) throw Error(arg + ' 需要参数')
      return argv[++i]
    }
    if (arg === '--out-dir') options.outDir = value()
    else if (arg === '--json') options.json = true
    else if (arg === '--check-candidates') options.checkCandidates = true
    else if (arg === '--services') {
      const list = value()
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
      if (!list.length || list.some((item) => !SERVICES.includes(item)))
        throw Error('--services 仅支持 ' + SERVICES.join('、'))
      options.services = [...new Set(list)]
    } else if (arg === '--baseline') options.baseline = value()
    else if (arg === '--timeout-ms') options.timeoutMs = number(value(), arg)
    else if (arg === '--install-timeout-ms') options.installTimeoutMs = number(value(), arg)
    else if (arg === '--probe-timeout-ms') options.probeTimeoutMs = number(value(), arg)
    else if (arg === '--offline-timeout-ms') options.offlineTimeoutMs = number(value(), arg)
    else if (arg === '--skip-offline-tests') options.skipOfflineTests = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw Error('未知参数：' + arg)
  }
  return options
}

export function usage() {
  return [
    '用法: node scripts/cli-discovery.mjs [选项]',
    '',
    '默认只读取公开元数据（npm 稳定新版与 Node 24），不安装、不运行候选、不修改源码。',
    '',
    '选项:',
    '  --out-dir <目录>           写出 cli-discovery.json、cli-discovery.md 和 cli-review-draft.md',
    '  --json                     向标准输出打印完整 JSON 报告',
    '  --check-candidates         对发现更新的服务安装候选固定版并做隔离探测，同时运行离线回归',
    '  --services <列表>          只检查指定服务（codex,pi,opencode,claude,node）',
    '  --baseline <文件>          指定版本基线文件（默认 src/cli/versions.ts）',
    '  --timeout-ms <毫秒>        元数据请求超时（默认 15000）',
    '  --install-timeout-ms <毫秒> 候选安装超时（默认 300000）',
    '  --probe-timeout-ms <毫秒>  单项能力探测超时（默认 30000）',
    '  --offline-timeout-ms <毫秒> 离线回归超时（默认 240000）',
    '  --skip-offline-tests       候选模式下跳过离线回归测试',
    '  --help                     显示帮助',
    '',
    '隔离说明：候选安装与探测使用独立临时目录、空登录目录和清理后的环境，不传入任何凭据，',
    '也不读取生产账号或修改真实配置；仅 --help 检查不会记为兼容通过。'
  ].join('\n')
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv)
  if (options.help) {
    console.log(usage())
    return { report: null, reviewDraft: '', summary: '', exitCode: 0 }
  }
  const baseline = options.baseline
    ? await loadBaseline(options.baseline)
    : await (deps.loadBaseline ?? loadBaseline)()
  const report = await discover({
    baseline,
    services: options.services,
    fetchImpl: deps.fetchImpl,
    timeoutMs: options.timeoutMs,
    now: deps.now
  })
  let candidateRun = null
  if (options.checkCandidates) {
    const targets = options.services.filter((id) => report.services[id]?.status === 'update')
    candidateRun = await runCandidateChecks({
      report,
      services: targets,
      workRoot: deps.workRoot,
      timeouts: {
        metadata: options.timeoutMs,
        install: options.installTimeoutMs,
        version: options.probeTimeoutMs,
        probe: options.probeTimeoutMs,
        offline: options.offlineTimeoutMs
      },
      skipOfflineTests: options.skipOfflineTests,
      installCandidate: deps.installCandidate,
      runProbes: deps.runProbes,
      runOffline: deps.runOffline,
      spawnImpl: deps.spawnImpl,
      fetchImpl: deps.fetchImpl
    })
  }
  report.mode = options.checkCandidates ? 'metadata+candidates' : 'metadata'
  report.candidates = candidateRun?.candidates ?? []
  report.offline = candidateRun?.offline ?? null
  const reviewDraft = buildReviewDraft(report, candidateRun)
  report.reviewDraft = reviewDraft
  const summary = renderSummary(report)
  if (options.outDir) {
    await mkdir(options.outDir, { recursive: true })
    await writeFile(join(options.outDir, 'cli-discovery.json'), JSON.stringify(report, null, 2) + '\n')
    await writeFile(join(options.outDir, 'cli-discovery.md'), summary + '\n')
    await writeFile(join(options.outDir, 'cli-review-draft.md'), reviewDraft + '\n')
  }
  if (options.json) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(summary)
    if (!options.outDir) console.log('\n' + reviewDraft)
  }
  const failed =
    report.errors.length > 0 ||
    report.candidates.some((item) => item.status === 'failed') ||
    report.offline?.status === 'failed'
  return { report, reviewDraft, summary, exitCode: failed ? 1 : 0 }
}

const entry = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (entry === import.meta.url) {
  main()
    .then(({ exitCode }) => {
      process.exitCode = exitCode
    })
    .catch((error) => {
      console.error(
        'cli-discovery 失败：' +
          sanitizeText(error?.message || error, fileURLToPath(new URL('..', import.meta.url)))
      )
      process.exitCode = 1
    })
}
