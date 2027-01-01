import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { probeBinary, probeCodex } from '../core/platform.ts'
import { systemPi } from '../agents/pi-cli.ts'
import { systemOpenCode } from '../agents/opencode.ts'
import { resolveLauncher } from '../agents/claude.ts'
import { agyBinary } from '../antigravity/catalog.ts'
import { cursorRoot, cursorCommand } from '../agents/cursor.ts'
import { hookSupport } from '../agents/dsh.ts'
import { cursorProfile, verified } from '../agents/hooked/profiles.ts'
import { binaryPath as kiroBinary } from '../agents/kiro.ts'
import { versions } from './versions.ts'
import { selectedCli, type Executable } from './active.ts'
import { agentNames, type CliId } from '../protocol.ts'
import { probeError, processError } from '../core/runtime-diagnostic.ts'

const run = promisify(execFile)
export const external: Partial<Record<CliId, string>> = {
  cursor: '请准备 Windows 版 Cursor CLI 和已信任的 agent-orca.cmd，再检查工具接管。',
  dsh: '请安装带匹配 Zulu 的 Comate，检查 Node.js 和工具接管。',
  antigravity: '请用官方渠道安装匹配的 agy，再检查版本。',
  kiro: '请用官方渠道安装匹配的 Kiro CLI，再检查版本。'
}
export const codexLoginHint = '系统未登录时可在 Orca 中选用已登录的 Codex 账号，或'
export const logins: Partial<Record<CliId, string>> = {
  codex: codexLoginHint + '执行 codex login',
  pi: '启动 Pi 后输入 /login',
  opencode: '执行 opencode auth login',
  claude: '执行 claude auth login',
  kiro: '执行 kiro-cli login',
  antigravity: '执行 agy login',
  cursor: '使用受信任的 Cursor 命令登录',
  dsh: '在 Comate 登录'
}

// 不使用真实家庭目录、登录、项目或代理配置。版本号相同仍须通过协议所需的参数检查。
export async function probe(id: CliId, exe: Executable, signal: AbortSignal) {
  signal.throwIfAborted()
  if (id === 'codex') {
    await probeBinary(exe.binary, signal, exe.version)
    return
  }
  const name = id === 'node' ? 'Node.js' : agentNames[id]
  const dir = await mkdtemp(join(tmpdir(), 'bridge-cli-check-')).catch((e) => {
    throw processError('temp', e, name)
  })
  const env: NodeJS.ProcessEnv = {
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    TMP: dir,
    TEMP: dir,
    TMPDIR: dir,
    XDG_CONFIG_HOME: dir,
    XDG_CACHE_HOME: dir,
    XDG_DATA_HOME: dir,
    XDG_STATE_HOME: dir,
    KIRO_HOME: dir,
    PI_CODING_AGENT_DIR: dir,
    PI_OFFLINE: '1',
    DO_NOT_TRACK: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    PATH: '',
    ...(process.platform === 'win32'
      ? { SystemRoot: process.env.SystemRoot, windir: process.env.windir }
      : {})
  }
  const invoke = async (arg: string) => {
    const r = await run(exe.binary, [...(exe.entry ? [exe.entry] : []), arg], {
      env,
      cwd: dir,
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 512 * 1024,
      signal,
      killSignal: 'SIGKILL',
      encoding: 'utf8'
    }).catch((e) => {
      signal.throwIfAborted()
      throw processError(arg === '--version' ? 'version' : 'help', e, name)
    })
    return (arg === '--help' ? r.stdout + '\n' + r.stderr : r.stdout).trim()
  }
  let failed = false
  try {
    const value = (await invoke('--version')).split(/\s+/)
    const actual =
      id === 'node'
        ? value[0].replace(/^v/, '')
        : id === 'kiro' && value[0] === 'kiro-cli'
          ? value[1]
          : value[0]
    if (actual !== exe.version) {
      if (/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(actual))
        throw probeError('version', 'mismatch', { cli: actual, target: exe.version }, name)
      throw probeError('version', !value[0] ? 'empty' : 'invalid', {}, name)
    }
    const flags: Partial<Record<CliId, string[]>> = {
      pi: ['--mode', '--no-session', '--offline'],
      claude: ['--output-format', '--strict-mcp-config'],
      opencode: ['models', 'run']
    }
    if (flags[id]) {
      const help = await invoke('--help')
      if (!flags[id]!.every((f) => help.includes(f)))
        throw probeError('help', help ? 'invalid' : 'empty', {}, name)
    }
  } catch (e) {
    failed = true
    throw e
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }).catch((e) => {
      if (!failed) throw processError('package_cleanup', e, name)
    })
  }
}

export async function localCli(id: CliId, signal: AbortSignal): Promise<Executable | undefined> {
  signal.throwIfAborted()
  if (id === 'cursor') {
    cursorCommand(process.env)
    if (!verified(join(cursorRoot(process.env), 'versions', versions.cursor), cursorProfile))
      throw Error('Cursor 工具文件与适配档案不匹配。')
    return
  }
  if (id === 'dsh') {
    if (!hookSupport(process.env)) throw Error('DSH 文件或 Node.js 不符合工具接管要求。')
    return
  }
  let file: { binary: string; entry?: string }
  if (id === 'codex') file = await probeCodex(signal)
  else if (id === 'kiro') file = { binary: kiroBinary() }
  else if (id === 'antigravity') file = { binary: agyBinary() }
  else if (id === 'node') {
    if (!/^node(?:\.exe)?$/i.test(basename(process.execPath))) throw Error('需要专用 Node.js。')
    file = { binary: process.execPath }
  } else if (id === 'opencode') file = systemOpenCode()
  else if (id === 'claude') file = resolveLauncher(process.env)
  else file = systemPi()
  const executable: Executable = {
    binary: file.binary,
    entry: file.entry,
    version: versions[id],
    source: 'system'
  }
  if (id !== 'codex') await probe(id, executable, signal)
  return executable
}

export function managedCli(id: CliId, version: string, path: string): Executable {
  if (id === 'pi') {
    const node = selectedCli('node')
    if (!node) throw Error('Pi 需要专用 Node.js。')
    const sdk = join(dirname(path), 'index.js')
    return { binary: node.binary, entry: path, sdk, version, source: 'managed' }
  }
  return { binary: path, version, source: 'managed' }
}
