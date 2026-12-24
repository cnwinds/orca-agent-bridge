import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { dirname, join, isAbsolute, relative } from 'node:path'
import type { NativeCommand } from '../protocol.ts'

export const nativeCommandNames: readonly NativeCommand[] = ['codex', 'antigravity', 'pi', 'cursor']
export type Overrides = { codex: string; antigravity: string; pi?: string; cursor?: string }
export interface CommandSettings {
  // 旧适配器只返回两个入口。写入前必须能明确读到目标，即使原值是空字符串。
  read(includeEmpty?: boolean): Promise<Overrides>
  write(agent: NativeCommand, value: string): Promise<void>
}

const unavailable = () => Error('当前 Orca 无法确认本机启动命令。请检查版本或使用手动配置。')
export function validCommand(value: unknown): value is string {
  return (
    typeof value === 'string' && value.length <= 8192 && !value.includes('\0') && value.trim() === value
  )
}

// 仅使用宿主给本机 Worker 的配置目录。禁止根据项目、面板参数、配对中心或活动远端来选实例。
function instance(profile: string) {
  if (
    !isAbsolute(profile) ||
    /^[\\/]{2}/.test(profile) ||
    dirname(profile) === profile ||
    relative(realpathSync.native(profile), profile) !== ''
  )
    throw unavailable()
  const path = join(profile, 'orca-runtime.json')
  const info = lstatSync(path)
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > 65536 ||
    (process.platform !== 'win32' && (info.uid !== process.getuid?.() || info.mode & 0o022))
  )
    throw unavailable()
  const { runtimeId, pid, transports, authToken } = JSON.parse(readFileSync(path, 'utf8'))
  if (
    typeof runtimeId !== 'string' ||
    !runtimeId ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof authToken !== 'string' ||
    !authToken ||
    !Array.isArray(transports)
  )
    throw unavailable()
  const suffix = runtimeId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 4) || 'rt'
  const windows = process.platform === 'win32'
  const endpoint = transports.find((t) => t?.kind === (windows ? 'named-pipe' : 'unix'))?.endpoint
  if (typeof endpoint !== 'string') throw unavailable()
  if (windows) {
    if (endpoint !== '\\\\.\\pipe\\orca-' + pid + '-' + suffix) throw unavailable()
  } else {
    const name = 'o-' + pid + '-' + suffix + '.sock'
    const uid = process.getuid?.()
    if (endpoint !== join(profile, name)) {
      const base = '/tmp/.orca-daemon-' + uid
      const short = join(base, createHash('sha256').update(profile).digest('hex').slice(0, 12))
      if (endpoint !== join(short, name)) throw unavailable()
      for (const dir of [base, short]) {
        const stat = lstatSync(dir)
        if (!stat.isDirectory() || stat.uid !== uid || stat.mode & 0o077) throw unavailable()
      }
    }
    const socket = lstatSync(endpoint)
    if (!socket.isSocket() || socket.uid !== uid) throw unavailable()
  }
  return { runtimeId, endpoint, authToken }
}

// Orca 的启动设置协议是内部接口。只允许读取启动项和单项修改 Command，不提供通用 RPC。
export function localCommands(profile: string, timeoutMs = 5000): CommandSettings {
  let pinned: string | undefined
  async function call(mutation?: {
    type: 'command'
    agent: NativeCommand
    value: string
  }): Promise<Overrides> {
    try {
      const { runtimeId, endpoint, authToken } = instance(profile)
      if (pinned && runtimeId !== pinned) throw unavailable()
      pinned = runtimeId
      const id = randomUUID()
      const method = mutation ? 'settings.mutateAgentLaunch' : 'settings.getAgentLaunch'
      return await new Promise<Overrides>((resolve, reject) => {
        const socket = createConnection({ path: endpoint })
        const timer = setTimeout(() => finish(), timeoutMs)
        let done = false
        let pending = ''
        let bytes = 0
        function finish(value?: Overrides) {
          if (done) return
          done = true
          clearTimeout(timer)
          socket.destroy()
          if (value) resolve(value)
          else reject(unavailable())
        }
        socket.once('error', () => finish())
        socket.once('close', () => finish())
        socket.once('connect', () =>
          socket.write(JSON.stringify({ id, authToken, method, params: mutation }) + '\n')
        )
        socket.setEncoding('utf8')
        socket.on('data', (chunk: string) => {
          bytes += Buffer.byteLength(chunk)
          if (bytes > 1024 * 1024) return finish()
          pending += chunk
          try {
            for (let n = pending.indexOf('\n'); n >= 0; n = pending.indexOf('\n')) {
              const line = pending.slice(0, n).trim()
              pending = pending.slice(n + 1)
              if (!line) continue
              const frame = JSON.parse(line)
              if (frame?._keepalive === true) continue
              if (frame?.id !== id || frame.ok !== true || frame._meta?.runtimeId !== runtimeId)
                return finish()
              const values = frame.result?.settings?.agentCmdOverrides
              if (!values || typeof values !== 'object' || Array.isArray(values)) return finish()
              const { codex = '', antigravity = '', pi = '', cursor = '' } = values
              if (![codex, antigravity, pi, cursor].every(validCommand)) return finish()
              return finish({ codex, antigravity, pi, cursor })
            }
          } catch {
            finish()
          }
        })
      })
    } catch {
      throw unavailable()
    }
  }
  return {
    async read(includeEmpty = false) {
      const values = await call()
      if (!includeEmpty) {
        if (!values.pi) delete values.pi
        if (!values.cursor) delete values.cursor
      }
      return values
    },
    async write(agent, value) {
      if (!nativeCommandNames.includes(agent) || !validCommand(value) || !pinned) throw unavailable()
      const next = await call({ type: 'command', agent, value })
      if (next[agent] !== value) throw unavailable()
    }
  }
}
