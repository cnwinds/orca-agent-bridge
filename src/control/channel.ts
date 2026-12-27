import { once } from 'node:events'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  watchFile,
  unwatchFile
} from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { connect, createServer, type TLSSocket } from 'node:tls'
import { lineReader } from '../core/lines.ts'
import { newIdentity } from '../core/transport.ts'
import { atomicWrite } from '../native/install.ts'
import { CommandError } from './common.ts'

export type Request = { args: string[]; input?: string }
export type Dispatch = (request: Request) => Promise<unknown>
type Route = { port: number; certificate: string; token: string }
const disabled = '本配置未启用命令行管理。请先执行 node headless.mjs orca init。'
const unavailable = '未连接到本机插件。请核对 ORCA_USER_DATA_PATH、宿主和插件状态。'
const unsafe = '管理目录或文件不安全，请使用当前用户私有的本机 Orca 配置目录。'
const maxRequest = 64 * 1024
const maxResponse = 8 * 1024 * 1024

// 只在显式初始化过的宿主档案上开放管理。入口、标记和凭据都独立于项目。
function location(profile: string) {
  if (!isAbsolute(profile) || dirname(profile) === profile || /^[\\/]{2}|[\x00-\x1f]/.test(profile))
    throw new CommandError('请先将 ORCA_USER_DATA_PATH 设为本机 Orca 配置目录的绝对路径。')
  const dir = join(profile, 'device-bridge-control')
  return { profile, dir, marker: join(dir, 'enabled'), route: join(dir, 'endpoint.json') }
}

function check(path: string, kind: 'profile' | 'dir' | 'file') {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return false
  if (
    (kind === 'file' ? !stat.isFile() || stat.nlink !== 1 || stat.size > 8192 : !stat.isDirectory()) ||
    stat.isSymbolicLink() ||
    relative(realpathSync.native(path), path) !== '' ||
    (process.platform !== 'win32' &&
      (stat.uid !== process.getuid?.() || (stat.mode & (kind === 'profile' ? 0o022 : 0o077)) !== 0))
  )
    throw new CommandError(unsafe)
  return true
}

function enabled(p: ReturnType<typeof location>) {
  if (!check(p.profile, 'profile') || !check(p.dir, 'dir') || !check(p.marker, 'file')) return ''
  const marker = readFileSync(p.marker, 'utf8')
  if (!/^[a-f0-9]{64}$/.test(marker)) throw new CommandError(unsafe)
  return marker
}

export function configureControl(profile: string, on: boolean) {
  const p = location(profile)
  if (on) {
    if (!check(profile, 'profile')) mkdirSync(profile, { recursive: true, mode: 0o700 })
    if (!check(profile, 'profile')) throw new CommandError(unsafe)
    if (!check(p.dir, 'dir')) mkdirSync(p.dir, { mode: 0o700 })
    if (!enabled(p))
      writeFileSync(p.marker, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
    return {
      enabled: true,
      message: '请在相同配置目录下启动 Orca 并安装插件。已运行的插件会自动接入，稍后用 status 核对。'
    }
  }
  if (enabled(p)) unlinkSync(p.marker)
  if (check(profile, 'profile') && check(p.dir, 'dir') && check(p.route, 'file')) unlinkSync(p.route)
  return { enabled: false }
}

function readRoute(profile: string): Route {
  const p = location(profile)
  if (!enabled(p)) throw new CommandError(disabled)
  if (!check(p.route, 'file')) throw new CommandError(unavailable)
  const r: Route = JSON.parse(readFileSync(p.route, 'utf8'))
  if (
    !Number.isInteger(r?.port) ||
    r.port < 1024 ||
    r.port > 65535 ||
    typeof r.certificate !== 'string' ||
    !r.certificate.startsWith('-----BEGIN CERTIFICATE-----') ||
    typeof r.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(r.token)
  )
    throw new CommandError(unsafe)
  return r
}

function readOnce(socket: TLSSocket, limit: number, handle: (line: string) => void) {
  let received = false
  const read = lineReader(limit, (line) => {
    if (received) return
    received = true
    socket.pause()
    handle(line)
  })
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    try {
      read(chunk)
    } catch {
      socket.destroy()
    }
  })
}

function parseRequest(line: string, token: string): Request {
  const packet = JSON.parse(line)
  if (
    typeof packet?.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(packet.token) ||
    !timingSafeEqual(Buffer.from(packet.token), Buffer.from(token))
  )
    throw Error()
  const { args, input } = packet
  if (
    !Array.isArray(args) ||
    !args.length ||
    args.length > 64 ||
    !args.every(
      (v: unknown) => typeof v === 'string' && v.length <= 32768 && !/[\x00-\x1f\x7f]/.test(v)
    ) ||
    (input !== undefined &&
      (typeof input !== 'string' ||
        !((args[0] === 'work' && args[1] === 'pair') || (args[0] === 'host' && args[1] === 'approve'))))
  )
    throw Error()
  return { args, input }
}

// 每次激活都更换证书和令牌。只绑定回环，客户端核对本次证书后才发送任何参数。
export async function listenControl(profile: string, dispatch: Dispatch) {
  if (!profile) return
  const p = location(profile)
  const marker = enabled(p)
  if (!marker) return
  const identity = await newIdentity(true)
  const token = randomBytes(32).toString('hex')
  const sockets = new Set<TLSSocket>()
  let closed = false
  const server = createServer(
    { ...identity, minVersion: 'TLSv1.3', handshakeTimeout: 4000 },
    (socket) => {
      if (closed) return socket.destroy()
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => socket.destroy())
      socket.setTimeout(5000, () => socket.destroy())
      readOnce(socket, maxRequest, (line) => {
        const request = parseRequest(line, token)
        if (closed || enabled(p) !== marker || readRoute(profile).token !== token)
          return socket.destroy()
        socket.setTimeout(125000)
        const finish = (value: unknown) => {
          if (socket.destroyed) return
          const result = JSON.stringify(value)
          socket.end(
            (result.length > maxResponse
              ? JSON.stringify({ ok: false, error: '返回数据过大，请缩小查询范围。' })
              : result) + '\n'
          )
        }
        void dispatch(request)
          .then((result) => finish({ ok: true, result }))
          .catch((e) =>
            finish({
              ok: false,
              error: e instanceof CommandError ? e.message : '命令执行失败，请检查插件状态。'
            })
          )
      })
    }
  )
  const close = () => {
    if (closed) return
    closed = true
    server.close()
    for (const s of sockets) s.destroy()
    try {
      if (readRoute(profile).token === token) unlinkSync(p.route)
    } catch {
      /* 已禁用或被替换。 */
    }
  }
  server.maxConnections = 16
  try {
    const ready = once(server, 'listening')
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true })
    await ready
    server.on('error', close)
    const addr = server.address()
    if (!addr || typeof addr === 'string' || addr.address !== '127.0.0.1' || enabled(p) !== marker)
      throw new CommandError(unavailable)
    check(p.route, 'file')
    atomicWrite(p.route, JSON.stringify({ port: addr.port, certificate: identity.cert, token }))
    return close
  } catch (e) {
    close()
    throw e
  }
}

// 只监测开关文件，未启用时没有管理监听端口。无窗口宿主不用靠打开面板唤醒插件。
export async function attachControl(profile: string, dispatch: Dispatch) {
  const p = location(profile)
  let close: (() => void) | undefined
  let stopped = false
  let pending = Promise.resolve()
  const reload = () => {
    pending = pending
      .then(async () => {
        if (stopped) return
        close?.()
        close = undefined
        if (!check(p.marker, 'file')) return
        const next = await listenControl(profile, dispatch)
        if (stopped) next?.()
        else close = next
      })
      .catch(() => {
        console.warn('命令行管理未启用，请检查配置目录权限。')
      })
    return pending
  }
  watchFile(p.marker, { interval: 1000, persistent: false }, reload)
  await reload()
  return () => {
    stopped = true
    unwatchFile(p.marker, reload)
    close?.()
  }
}

export async function requestControl(profile: string, request: Request): Promise<unknown> {
  try {
    const endpoint = readRoute(profile)
    const frame = JSON.stringify({ ...request, token: endpoint.token })
    if (frame.length > maxRequest) throw new CommandError('命令过长。')
    return await new Promise((resolve, reject) => {
      const socket = connect({
        host: '127.0.0.1',
        port: endpoint.port,
        ca: endpoint.certificate,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.3'
      })
      const fail = () => reject(new CommandError(unavailable))
      socket.on('error', fail)
      socket.on('close', fail)
      socket.setTimeout(5000, () => {
        reject(new CommandError('连接或操作超时，请核对状态后再试。'))
        socket.destroy()
      })
      socket.once('secureConnect', () => {
        if (!socket.authorized) return socket.destroy()
        socket.setTimeout(120000)
        socket.write(frame + '\n')
      })
      readOnce(socket, maxResponse, (line) => {
        const response = JSON.parse(line)
        socket.destroy()
        if (response?.ok === true) resolve(response.result)
        else reject(new CommandError(typeof response?.error === 'string' ? response.error : unavailable))
      })
    })
  } catch (e) {
    if (e instanceof CommandError) throw e
    throw new CommandError(unavailable)
  }
}
