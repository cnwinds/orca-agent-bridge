import { randomBytes, randomInt, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto'
import { isIPv4, type Socket } from 'node:net'
import * as tls from 'node:tls'
import { generate } from 'selfsigned'
import { systemCode } from './runtime-io.ts'
import { fault } from './diagnostics.ts'
import {
  reducesModels,
  type Access,
  type Device,
  type DeviceGroup,
  type DeviceUpdate,
  type Pending,
  type Provider,
  type Grant
} from '../protocol.ts'
import { grant, provider, restoreAccess } from './access.ts'

export type SecretStore = {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}
export type Link = {
  access?: Access
  canRelay?: boolean
  relays?: string[]
  revoked?: boolean
  autoUpdate?: boolean
  updateSource?: 'original'
  announce?: (policyOnly?: boolean) => void
  updateStatus?: (info: DeviceUpdate) => void
  requestUpdate?: (current: string, target: string) => void
  id: string
  name: string
  send(data: unknown): void
  // 尚未送出的字节数。连续发送大块数据前据此等待，避免连接拥堵。
  backlog?(): number
  close(): void
  onMessage(callback: (data: unknown) => void): void
  onClose(callback: () => void): void
}

type Identity = { key: string; cert: string }
type Endpoint = { address: string; port: number; pin: string }
type Invite = Endpoint & { token: string; expires: number }
type RecordOfDevice = Omit<Device, 'online' | 'usage' | 'update'> & { accessVersion: 1 }
type SavedDevice = Pick<Device, 'name' | 'id'> & {
  updateSource?: unknown
  groupId?: unknown
  accessVersion?: unknown
  access?: unknown
  alias?: unknown
  canRelay?: unknown
  relays?: unknown
}
type SavedPermissions = { version: 2; devices: SavedDevice[]; groups: DeviceGroup[] }
type Packet = Record<string, unknown>
const PROTOCOL = 'device-bridge/1'
const PREFIX = 'DB1.'
const MAX_FRAME = 8 * 1024 * 1024
const PENDING_MS = 120_000
const HELLO_MS = 12_000
const KEY_DEVICE = 'bridge-host-key'
const KEY_ALLOW = 'bridge-allowed'
const KEY_PAIR = 'pair'
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u
const RELAY_ID = /^relay-[0-9a-f]{64}$/

// 解析失败时不把 JSON 异常转交给面板，运行时的错误文本可能带有凭据原文片段。
function parseSaved<T>(raw: string): T {
  try {
    return JSON.parse(raw)
  } catch {
    throw new Error('设备存储数据损坏，请检查配对信息')
  }
}

export function isPrivateAddress(address: string): boolean {
  if (!isIPv4(address)) return false
  const [a, b] = address.split('.').map(Number)
  return (
    address === '127.0.0.1' ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

function allowedPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535
}

function deviceName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 64 || INVISIBLE.test(value)) {
    throw new Error('设备名称需为 1 至 64 个可见字符')
  }
  return value.trim()
}

function deviceAlias(value: unknown): string {
  if (typeof value !== 'string' || INVISIBLE.test(value)) throw new Error('设备备注最多 40 个可见字符')
  const alias = value.trim()
  if (!alias) return ''
  if (alias.length > 40) throw new Error('设备备注最多 40 个可见字符')
  return alias
}

function savedAlias(value: unknown): string {
  if (typeof value !== 'string' || INVISIBLE.test(value)) return ''
  const alias = value.trim()
  return alias && alias.length <= 40 ? alias : ''
}

function relayModels(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > 256 ||
    value.some((item) => typeof item !== 'string' || !RELAY_ID.test(item))
  ) {
    throw new Error('中转模型授权无效，最多指定 256 个中转模型')
  }
  return [...new Set(value)]
}

function savedRelays(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const relays = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !RELAY_ID.test(item)) continue
    relays.add(item)
    if (relays.size === 256) break
  }
  return [...relays]
}

function groupName(value: unknown, groups: Map<string, DeviceGroup>, except?: string) {
  const name = savedAlias(value)
  if (!name) throw Error('分组名称需为 1 至 40 个可见字符。')
  if ([...groups.values()].some((g) => g.id !== except && g.name.toLowerCase() === name.toLowerCase()))
    throw Error('已有同名分组，请换个名称。')
  return name
}

function restoreGroups(rows: DeviceGroup[]) {
  const groups = new Map<string, DeviceGroup>()
  for (const row of rows) {
    if (
      !row ||
      typeof row.id !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(row.id) ||
      groups.has(row.id)
    )
      throw Error('分组记录无效或重复，无法启动中心。')
    const name = groupName(row.name, groups)
    const relays = savedRelays(row.relays)
    groups.set(row.id, {
      id: row.id,
      name,
      access: restoreAccess(row.access),
      ...(relays.length && { relays })
    })
  }
  return groups
}

// 组员只保存分组引用，避免撤权后仍有一份旧设备授权可以生效。
function joinGroup(device: RecordOfDevice, groupId: string): RecordOfDevice {
  const next = { ...device, groupId, access: {} }
  delete next.relays
  return next
}

function leaveGroup(device: RecordOfDevice, group: DeviceGroup): RecordOfDevice {
  const next = { ...device, access: group.access, ...(group.relays && { relays: group.relays }) }
  delete next.groupId
  return next
}

function checkEndpoint(item: Endpoint) {
  if (
    !item ||
    !isPrivateAddress(item.address) ||
    !allowedPort(item.port) ||
    typeof item.pin !== 'string' ||
    !/^[a-f0-9]{64}$/.test(item.pin)
  ) {
    throw new Error('中心地址或设备身份无效')
  }
}

function parseInvitation(text: string): Invite {
  const raw = text.trim()
  if (raw.length > 1024 || !raw.startsWith(PREFIX) || !/^[\w-]+$/.test(raw.slice(PREFIX.length))) {
    throw new Error('请粘贴完整的设备邀请')
  }
  let info: Invite
  try {
    info = JSON.parse(Buffer.from(raw.slice(PREFIX.length), 'base64url').toString('utf8'))
  } catch {
    throw new Error('邀请格式不正确')
  }
  checkEndpoint(info)
  if (typeof info.token !== 'string' || !/^[\w-]{43}$/.test(info.token))
    throw new Error('邀请缺少有效凭据')
  if (!Number.isSafeInteger(info.expires) || Date.now() >= info.expires)
    throw new Error('邀请已过期，请在中心重新生成')
  return info
}

export function invitationPin(text: string): string {
  return parseInvitation(text).pin
}

export async function newIdentity(loopback = false): Promise<Identity> {
  const result = await generate([{ name: 'commonName', value: 'Device Bridge' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    notBeforeDate: new Date(Date.now() - 300_000),
    notAfterDate: new Date(Date.now() + 5 * 365 * 86_400_000),
    extensions: [
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
      ...(loopback
        ? [{ name: 'subjectAltName' as const, altNames: [{ type: 7 as const, ip: '127.0.0.1' }] }]
        : [])
    ]
  })
  return { key: result.private, cert: result.cert }
}

// 双端自签名证书不使用系统 CA。TLS 证明私钥所有权，应用层在发送业务数据前核对证书、期限和配对记录。
function fingerprint(x: X509Certificate | undefined) {
  if (!x || Date.now() < Date.parse(x.validFrom) || Date.now() >= Date.parse(x.validTo)) {
    throw new Error('设备证书缺失或超出有效期')
  }
  return x.fingerprint256.replaceAll(':', '').toLowerCase()
}

function peer(socket: tls.TLSSocket): string {
  if (socket.alpnProtocol !== PROTOCOL || socket.isSessionReused()) throw new Error('设备连接协议不匹配')
  return fingerprint(socket.getPeerX509Certificate())
}

// 每条消息为 4 字节大端长度与一个 JSON 对象。认证前限制至 4 KiB，避免把未核对的连接当作数据通道。
class Channel implements Link {
  access?: Access
  canRelay?: boolean
  relays?: string[]
  revoked?: boolean
  autoUpdate?: boolean
  updateSource?: 'original'
  announce?: (policyOnly?: boolean) => void
  updateStatus?: (info: DeviceUpdate) => void
  requestUpdate?: (current: string, target: string) => void
  readonly socket: tls.TLSSocket
  id = ''
  name = ''
  private closed = false
  private active = false
  private header = Buffer.alloc(4)
  private body: Buffer | null = null
  private index = 0
  private early: unknown[] = []
  private receiver?: (data: unknown) => void
  private listeners: Array<() => void> = []
  private heartbeat?: ReturnType<typeof setInterval>
  private deadline?: ReturnType<typeof setTimeout>
  handshake?: (packet: Packet) => void

  constructor(socket: tls.TLSSocket) {
    this.socket = socket
    socket.setNoDelay(true)
    socket.on('data', (chunk: Buffer) => {
      try {
        this.consume(chunk)
      } catch {
        this.close()
      }
    })
    socket.on('error', () => this.close())
    socket.once('close', () => this.close())
    this.limit(HELLO_MS)
  }

  get ended() {
    return this.closed || this.socket.destroyed
  }

  limit(ms: number, expired?: () => void) {
    clearTimeout(this.deadline)
    this.deadline = setTimeout(() => {
      expired?.()
      this.close()
    }, ms)
    this.deadline.unref()
  }

  open(id: string, name: string) {
    this.id = id
    this.name = name
    this.active = true
    this.handshake = undefined
    this.limit(55_000)
    this.heartbeat = setInterval(() => {
      try {
        this.write({ kind: 'pulse' })
      } catch {
        this.close()
      }
    }, 18_000)
    this.heartbeat.unref()
  }

  write(packet: Packet) {
    if (this.ended) throw new Error('设备连接已断开')
    const body = Buffer.from(JSON.stringify(packet))
    if (body.length > (this.active ? MAX_FRAME : 4096) || this.socket.writableLength > MAX_FRAME * 2) {
      this.close()
      throw new Error('单条数据过长或设备连接拥堵')
    }
    const head = Buffer.alloc(4)
    head.writeUInt32BE(body.length)
    this.socket.write(Buffer.concat([head, body]))
  }

  private consume(data: Buffer) {
    // 慢速网络传一张图片可能超过心跳时限，收到任何数据都说明对方仍在线。
    if (this.active) this.deadline?.refresh()
    let pos = 0
    while (pos < data.length && !this.ended) {
      const target = this.body ?? this.header
      const copied = data.copy(target, this.index, pos, pos + target.length - this.index)
      this.index += copied
      pos += copied
      if (this.index < target.length) return
      this.index = 0
      if (!this.body) {
        const size = this.header.readUInt32BE()
        if (size < 2 || size > (this.active ? MAX_FRAME : 4096)) return this.close()
        this.body = Buffer.allocUnsafe(size)
        continue
      }
      const packet: Packet = JSON.parse(this.body.toString('utf8'))
      this.body = null
      if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return this.close()
      if (!this.active) {
        if (!this.handshake) return this.close()
        this.handshake(packet)
        continue
      }
      if (packet.kind === 'pulse') continue
      if (packet.kind !== 'data') return this.close()
      if (this.receiver) this.receiver(packet.data)
      else if (this.early.length < 4) this.early.push(packet.data)
      else return this.close()
    }
  }

  backlog() {
    return this.socket.writableLength
  }

  send(data: unknown) {
    if (!this.active) throw new Error('设备尚未通过验证')
    this.write({ kind: 'data', data })
  }

  onMessage(callback: (data: unknown) => void) {
    this.receiver = callback
    for (const data of this.early.splice(0)) {
      if (this.ended) break
      callback(data)
    }
  }

  onClose(callback: () => void) {
    if (this.closed) callback()
    else this.listeners.push(callback)
  }

  close() {
    if (this.closed) return
    this.closed = true
    clearInterval(this.heartbeat)
    clearTimeout(this.deadline)
    this.socket.destroy()
    this.early = []
    for (const cb of this.listeners.splice(0)) {
      try {
        cb()
      } catch {
        /* 不能让单个会话清理失败阻止其他监听器。 */
      }
    }
  }
}

type Approval = { pending: Pending; channel: Channel }

export class Hub {
  private readonly store: SecretStore
  private readonly changed: () => void
  private readonly connected: (link: Link) => void
  private servers = new Map<string, tls.Server>()
  private retiring = new Set<string>()
  private identity?: Identity
  private endpoint?: Endpoint
  private name = ''
  private sockets = new Set<Socket>()
  private waiting = new Map<string, Approval>()
  private approved = new Map<string, RecordOfDevice>()
  private deviceGroups = new Map<string, DeviceGroup>()
  private autoUpdate = true
  private online = new Map<string, Channel>()
  private versions = new Map<string, DeviceUpdate>()
  private revoked = new Set<string>()
  private request?: Invite
  private timer?: ReturnType<typeof setTimeout>
  private writes: Promise<void> = Promise.resolve()
  private revision = 0
  private starting = false

  constructor(store: SecretStore, changed: () => void, connected: (link: Link) => void) {
    this.store = store
    this.changed = changed
    this.connected = connected
  }

  private async migrateAccess(legacyAgy: boolean, stored: boolean) {
    const saved = parseSaved<SavedDevice[] | SavedPermissions>((await this.store.get(KEY_ALLOW)) ?? '[]')
    const legacy = Array.isArray(saved)
    if (!legacy && (saved?.version !== 2 || !Array.isArray(saved.groups) || !stored))
      throw Error('中心授权存储不一致或版本不兼容，无法启动中心。')
    const devices = legacy ? saved : saved.devices
    const groups = restoreGroups(legacy ? [] : saved.groups)
    if (
      !Array.isArray(devices) ||
      (!stored && devices.length) ||
      devices.some((row) => !row || typeof row.id !== 'string' || !/^[a-f0-9]{64}$/.test(row.id))
    ) {
      throw new Error('中心身份与已授权设备存储不一致')
    }
    const approved = new Map<string, RecordOfDevice>()
    let migrated = false
    for (const row of devices) {
      if (approved.has(row.id) || (row.accessVersion !== undefined && row.accessVersion !== 1))
        throw Error('设备授权记录重复或版本不兼容，无法启动中心。')
      if (
        (!legacy && row.accessVersion !== 1) ||
        (row.groupId !== undefined && (typeof row.groupId !== 'string' || !groups.has(row.groupId)))
      )
        throw Error('设备分组记录无效，无法启动中心。')
      const access = restoreAccess(row.access)
      if (row.accessVersion === undefined) {
        migrated = true
        // 0.7 仅按总开关授权。0.8 的设备权限与总开关取交集，不能激活此前被关闭的授权。
        if (row.access === undefined) {
          access.codex = '*'
          if (legacyAgy) access.antigravity = '*'
        } else if (!legacyAgy) delete access.antigravity
      }
      const alias = savedAlias(row.alias)
      const canRelay = row.canRelay === true
      const relays = savedRelays(row.relays)
      approved.set(row.id, {
        id: row.id,
        name: deviceName(row.name),
        access: row.groupId ? {} : access,
        accessVersion: 1,
        ...(row.groupId && { groupId: row.groupId }),
        ...(row.updateSource === 'original' && { updateSource: 'original' }),
        ...(alias ? { alias } : {}),
        ...(canRelay ? { canRelay: true } : {}),
        ...(!row.groupId && relays.length ? { relays } : {})
      })
    }
    if (migrated) await this.store.set(KEY_ALLOW, JSON.stringify([...approved.values()]))

    this.approved = approved
    this.deviceGroups = groups
  }

  get listening() {
    return [...this.servers.keys()]
  }

  get inviteAddress() {
    return this.request?.address ?? ''
  }

  async start(address: string | string[], port: number, name: string, legacyAgy = false) {
    if (this.endpoint || this.starting) throw new Error('中心已启动')
    const targets = this.targets(address)
    if (port !== 0 && !allowedPort(port)) throw new Error('端口范围为 1024–65535')
    this.name = deviceName(name)
    this.starting = true
    const current = ++this.revision
    try {
      await this.writes
      const stored = await this.store.get(KEY_DEVICE)
      const identity = stored ? parseSaved<Identity>(stored) : await newIdentity()
      const pin = fingerprint(new X509Certificate(identity.cert))
      await this.migrateAccess(legacyAgy, !!stored)
      if (!stored) await this.store.set(KEY_DEVICE, JSON.stringify(identity))
      this.revoked.clear()
      if (this.revision !== current) throw new Error('已取消启动')
      await this.bind(targets, port, identity, pin, current)
    } finally {
      this.starting = false
    }
  }

  private targets(address: string | string[]) {
    const targets = [...new Set(Array.isArray(address) ? address : [address])]
    if (!targets.length || targets.some((ip) => !isPrivateAddress(ip)))
      throw new Error('仅支持私网 IPv4 或 127.0.0.1')
    return targets
  }

  async listen(address: string[], save?: () => Promise<void>) {
    if (!this.endpoint || !this.identity || this.starting) throw Error('请先启动中心。')
    this.starting = true
    try {
      await this.bind(
        this.targets(address),
        this.endpoint.port,
        this.identity,
        this.endpoint.pin,
        this.revision,
        save
      )
    } finally {
      this.starting = false
    }
  }

  // 先尝试打开新增的地址。全部成功且配置写入后才接入新连接，原网卡上的会话不重启。
  private async bind(
    targets: string[],
    port: number,
    identity: Identity,
    pin: string,
    revision: number,
    save?: () => Promise<void>
  ) {
    const next = new Map<string, tls.Server>()
    const added: tls.Server[] = []
    const removed = [...this.servers].filter(([ip]) => !targets.includes(ip))
    try {
      for (const ip of targets) {
        const existing = this.servers.get(ip)
        const server = existing ?? this.createListener(ip, identity)
        if (!existing) {
          added.push(server)
          await new Promise<void>((resolve, reject) => {
            server.once('error', (e) => reject(fault('LISTEN_FAILED', { systemCode: systemCode(e) })))
            server.once('close', () => reject(Error('中心已关闭')))
            server.listen({ host: ip, port, exclusive: true }, resolve)
          })
          const bound = server.address()
          if (revision !== this.revision || !bound || typeof bound === 'string')
            throw Error('中心启动失败')
          port = bound.port
        }
        next.set(ip, server)
      }
      // 禁止在检查连接与保存偏好之间接收已移除地址的新连接。
      for (const [ip] of removed) this.retiring.add(ip)
      for (const socket of this.sockets) {
        if (!socket.destroyed && this.retiring.has(socket.localAddress ?? ''))
          throw Error('该网卡仍有工作机连接。请先断开对应工作机，或选择全部私网网卡。')
      }
      await save?.()
      if (revision !== this.revision || added.some((server) => !server.listening))
        throw Error('中心已关闭')
      this.servers = next
      this.identity = identity
      this.endpoint = { address: targets[0], port, pin }
      if (this.request && !next.has(this.request.address)) {
        clearTimeout(this.timer)
        this.request = undefined
      }
      for (const [, server] of removed) server.close()
    } catch (e) {
      for (const server of added) server.close()
      throw e
    } finally {
      this.retiring.clear()
    }
  }

  private createListener(address: string, identity: Identity) {
    const server = tls.createServer(
      {
        cert: identity.cert,
        key: identity.key,
        minVersion: 'TLSv1.3',
        requestCert: true,
        rejectUnauthorized: false,
        ALPNProtocols: [PROTOCOL],
        handshakeTimeout: HELLO_MS
      },
      (socket) => {
        try {
          if (this.servers.get(address) !== server || !this.endpoint) return socket.destroy()
          const id = peer(socket)
          const channel = new Channel(socket)
          channel.handshake = (packet) => this.hello(id, channel, packet)
        } catch {
          socket.destroy()
        }
      }
    )
    server.maxConnections = 32
    server.on('connection', (socket) => {
      if (
        this.servers.get(address) !== server ||
        this.retiring.has(address) ||
        this.sockets.size >= 32 ||
        !socket.remoteAddress ||
        !isPrivateAddress(socket.remoteAddress)
      )
        return socket.destroy()
      this.sockets.add(socket)
      socket.once('close', () => this.sockets.delete(socket))
    })
    server.on('error', () => {
      if (this.servers.get(address) === server) void this.stop()
    })
    return server
  }

  async stop() {
    this.revision++
    const servers = [...this.servers.values()]
    this.servers.clear()
    this.identity = undefined
    this.endpoint = undefined
    this.request = undefined
    clearTimeout(this.timer)
    for (const { channel } of this.waiting.values()) channel.close()
    for (const link of this.online.values()) link.close()
    for (const socket of this.sockets) socket.destroy()
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
    )
    await this.writes
    this.changed()
  }

  currentInvite(): { invitation: string; expires: number } | null {
    if (!this.request || this.request.expires <= Date.now()) return null
    return {
      invitation: PREFIX + Buffer.from(JSON.stringify(this.request)).toString('base64url'),
      expires: this.request.expires
    }
  }

  invite(address?: string) {
    if (!this.endpoint) throw new Error('请先启动中心')
    if (address === undefined) {
      const external = this.listening.filter((ip) => ip !== '127.0.0.1')
      if (external.length > 1) throw Error('有多张网卡可用，请指定工作机能访问的邀请地址。')
      address = external[0] ?? this.endpoint.address
    }
    if (!address || !this.servers.has(address)) throw Error('请选择中心正在监听的私网地址。')
    clearTimeout(this.timer)
    this.request = {
      ...this.endpoint,
      address,
      token: randomBytes(32).toString('base64url'),
      expires: Date.now() + 300_000
    }
    this.timer = setTimeout(() => {
      this.request = undefined
      this.changed()
    }, 300_000)
    this.timer.unref()
    return this.currentInvite()!
  }

  pending() {
    return Array.from(this.waiting.values(), ({ pending }) => ({ ...pending }))
  }

  groups(): DeviceGroup[] {
    return structuredClone([...this.deviceGroups.values()])
  }

  private permissions(device: RecordOfDevice): DeviceGroup {
    return device.groupId ? this.group(device.groupId) : device
  }

  devices(): Device[] {
    return Array.from(this.approved.values(), (device) => {
      const { id, name, alias, canRelay, groupId } = device
      const { access, relays } = this.permissions(device)
      return {
        id,
        access: restoreAccess(access),
        name,
        online: this.online.has(id),
        ...(device.updateSource && { updateSource: device.updateSource }),
        ...(groupId && { groupId }),
        ...(alias ? { alias } : {}),
        ...(canRelay ? { canRelay: true } : {}),
        ...(relays?.length ? { relays: [...relays] } : {}),
        ...(this.versions.has(id) ? { update: { ...this.versions.get(id)! } } : {})
      }
    })
  }

  get autoUpdateEnabled() {
    return this.autoUpdate
  }

  get pin(): string | undefined {
    return this.endpoint?.pin
  }

  // 名称只影响展示。已认证的连接保留身份和会话，旧版工作机在下次握手时读取新名称。
  setName(name: string) {
    const next = deviceName(name)
    if (next === this.name) return
    this.name = next
    for (const channel of this.online.values()) {
      try {
        channel.send({ kind: 'hostName', name: next })
      } catch {
        channel.close()
      }
    }
  }

  setAutoUpdate(enabled: boolean) {
    if (typeof enabled !== 'boolean') throw Error('更新设置无效。')
    if (this.autoUpdate === enabled) return
    this.autoUpdate = enabled
    for (const channel of this.online.values()) {
      channel.autoUpdate = enabled
      try {
        channel.announce?.(true)
      } catch {
        channel.close()
      }
    }
  }

  updateDevice(id: string, current: string, target: string) {
    const link = this.online.get(id)
    if (!this.endpoint || !link || link.ended || this.revoked.has(id) || !this.approved.has(id))
      throw Error('工作机未连接，请在设备上线后重试。')
    if (!link.requestUpdate) throw Error('该工作机还不支持中心更新。')
    link.requestUpdate(current, target)
  }

  setUpdateSource(id: string, source: 'center' | 'original') {
    return this.update(async () => {
      if (source !== 'center' && source !== 'original') throw Error('更新来源无效。')
      const device = this.device(id)
      if ((device.updateSource ?? 'center') === source) return
      const phase = this.versions.get(id)?.phase
      if (phase && ['requesting', 'downloading', 'waiting', 'installing'].includes(phase))
        throw Error('更新进行中，请稍后再修改来源。')
      const next = { ...device }
      if (source === 'original') next.updateSource = source
      else delete next.updateSource
      await this.commit(new Map(this.approved).set(id, next))
    })
  }

  private hello(id: string, channel: Channel, packet: Packet) {
    channel.handshake = undefined
    if (!this.endpoint || this.revoked.has(id) || this.waiting.has(id)) return channel.close()
    const known = this.approved.get(id)
    if (packet.kind === 'resume' && known) {
      this.admit(known, channel)
      return
    }
    if (
      packet.kind !== 'pair' ||
      known ||
      typeof packet.token !== 'string' ||
      !this.request ||
      Date.now() >= this.request.expires ||
      this.approved.size + this.waiting.size >= 16 ||
      !/^[\w-]{43}$/.test(packet.token) ||
      !timingSafeEqual(Buffer.from(packet.token), Buffer.from(this.request.token))
    )
      return channel.close()
    const pending = {
      id,
      name: deviceName(packet.name),
      code: String(randomInt(1_000_000)).padStart(6, '0')
    }
    this.request = undefined
    clearTimeout(this.timer)
    this.waiting.set(id, { pending, channel })
    channel.onClose(() => {
      if (this.waiting.get(id)?.channel === channel) {
        this.waiting.delete(id)
        this.changed()
      }
    })
    channel.limit(PENDING_MS)
    channel.write({ kind: 'check', code: pending.code, host: this.name })
    this.changed()
  }

  private admit(device: RecordOfDevice, channel: Channel) {
    const { id, name } = device
    const { access, relays } = this.permissions(device)
    if (channel.ended || !this.endpoint || this.revoked.has(id)) return channel.close()
    this.online.get(id)?.close()
    this.online.set(id, channel)
    this.versions.delete(id)
    channel.updateStatus = (info) => {
      if (this.online.get(id) !== channel || this.revoked.has(id)) return
      this.versions.set(id, info)
      this.changed()
    }
    channel.onClose(() => {
      if (this.online.get(id) === channel) {
        this.online.delete(id)
        const last = this.versions.get(id)
        if (last) {
          const offline: DeviceUpdate = { ...last, phase: 'offline', canUpdate: false }
          // 安装会使插件重载。等待重新上报，绝不把断线当作成功。
          if (last.phase === 'installing' && this.endpoint) {
            const waiting = { ...last, canUpdate: false }
            this.versions.set(id, waiting)
            setTimeout(() => {
              if (this.versions.get(id) !== waiting) return
              this.versions.set(id, offline)
              this.changed()
            }, 90000).unref()
          } else this.versions.set(id, offline)
        }
        this.changed()
      }
    })
    try {
      channel.write({ kind: 'accepted', host: this.name })
      channel.access = restoreAccess(access)
      channel.canRelay = device.canRelay === true
      channel.relays = [...(relays ?? [])]
      channel.autoUpdate = this.autoUpdate
      channel.updateSource = device.updateSource
      channel.open(id, name)
      this.connected(channel)
      this.changed()
    } catch {
      channel.close()
    }
  }

  // 顺序提交设备清单，避免同时批准和撤销时由较晚完成的写入覆盖较新决定。
  private update<T>(task: () => Promise<T>): Promise<T> {
    const result = this.writes.then(task)
    this.writes = result.then(
      () => {},
      () => {}
    )
    return result
  }

  // 配对、分组和授权一次写入。成功后才同步在线权限，包括写入期间刚重连的设备。
  private async commit(devices: Map<string, RecordOfDevice>, groups = this.deviceGroups) {
    const rows = [...devices.values()]
    const saved = groups.size ? { version: 2, devices: rows, groups: [...groups.values()] } : rows
    await this.store.set(KEY_ALLOW, JSON.stringify(saved))
    this.approved = devices
    this.deviceGroups = groups
    for (const [id, link] of this.online) {
      const device = devices.get(id)
      if (!device || this.revoked.has(id)) continue
      const next = this.permissions(device)
      const old = { access: link.access ?? {}, relays: link.relays }
      const enabled = device.canRelay === true
      const tightened = (link.canRelay && !enabled) || reducesModels(old, next)
      const policyOnly = !tightened && link.canRelay === enabled && !reducesModels(next, old)
      if (policyOnly && link.updateSource === device.updateSource) continue
      link.updateSource = device.updateSource
      link.access = restoreAccess(next.access)
      link.relays = [...(next.relays ?? [])]
      link.canRelay = enabled
      // 收紧使已有会话、待处理请求和旧模型目录同时失效。放宽只刷新公告。
      if (tightened) {
        link.revoked = true
        link.close()
      } else {
        try {
          link.announce?.(policyOnly)
        } catch {
          link.close()
        }
      }
    }
    this.changed()
  }

  private group(id: string) {
    const group = this.deviceGroups.get(id)
    if (!group) throw Error('分组不存在，请刷新后重试。')
    return group
  }

  private device(id: string) {
    const device = this.approved.get(id)
    if (!device || this.revoked.has(id)) throw Error('设备不存在或未配对。')
    return device
  }

  private independent(id: string) {
    const device = this.device(id)
    if (device.groupId) throw Error('此工作机已加入分组，请在分组中调整模型。')
    return device
  }

  async createGroup(value: string, deviceId?: string) {
    return this.update(async () => {
      if (!this.endpoint) throw Error('请先启动中心。')
      const name = groupName(value, this.deviceGroups)
      const id = randomUUID()
      const source = deviceId === undefined ? undefined : this.independent(deviceId)
      const group = {
        id,
        name,
        access: source?.access ?? {},
        ...(source?.relays && { relays: source.relays })
      }
      const devices = new Map(this.approved)
      if (source) devices.set(source.id, joinGroup(source, id))
      await this.commit(devices, new Map(this.deviceGroups).set(id, group))
      return id
    })
  }

  async renameGroup(id: string, value: string) {
    return this.update(async () => {
      const group = this.group(id)
      const name = groupName(value, this.deviceGroups, id)
      await this.commit(this.approved, new Map(this.deviceGroups).set(id, { ...group, name }))
    })
  }

  async deleteGroup(id: string) {
    return this.update(async () => {
      const group = this.group(id)
      const groups = new Map(this.deviceGroups)
      groups.delete(id)
      const devices = new Map(this.approved)
      for (const d of devices.values()) {
        if (d.groupId === id) devices.set(d.id, leaveGroup(d, group))
      }
      await this.commit(devices, groups)
    })
  }

  async setDeviceGroup(id: string, groupId: string | null) {
    return this.update(async () => {
      if (!this.endpoint) throw Error('请先启动中心。')
      const device = this.device(id)
      if ((device.groupId ?? null) === groupId) return
      const next =
        groupId === null
          ? leaveGroup(device, this.group(device.groupId!))
          : joinGroup(device, this.group(groupId).id)
      await this.commit(new Map(this.approved).set(id, next))
    })
  }

  async decide(id: string, accept: boolean, groupId?: string) {
    const entry = this.waiting.get(id)
    if (!entry) throw new Error('申请已过期或已处理')
    this.waiting.delete(id)
    const { channel, pending } = entry
    this.changed()
    if (!accept) return channel.close()
    const revision = this.revision
    try {
      await this.update(async () => {
        if (channel.ended || this.revision !== revision) throw new Error('申请设备已离线')
        const device: RecordOfDevice = {
          id,
          name: pending.name,
          access: {},
          accessVersion: 1,
          ...(groupId !== undefined && { groupId: this.group(groupId).id })
        }
        await this.commit(new Map(this.approved).set(id, device))
        if (this.revision === revision) this.admit(device, channel)
      })
    } catch (error) {
      channel.close()
      throw error
    }
  }

  private changeModels(id: string, grouped: boolean, edit: (next: DeviceGroup) => boolean) {
    return this.update(async () => {
      if (grouped) {
        if (!this.endpoint) throw Error('请先启动中心。')
        const next = { ...this.group(id) }
        if (!edit(next)) return
        await this.commit(this.approved, new Map(this.deviceGroups).set(id, next))
      } else {
        const next = { ...this.independent(id) }
        if (!edit(next)) return
        await this.commit(new Map(this.approved).set(id, next))
      }
    })
  }

  private async changeAccess(id: string, grouped: boolean, agent: Provider, models: Grant) {
    if (!provider(agent)) throw Error('未知智能体。')
    const rule = grant(models)
    return this.changeModels(id, grouped, (next) => {
      if (!this.endpoint) throw Error('设备未配对或中心已关闭。')
      next.access = { ...next.access }
      if (rule.length) next.access[agent] = rule
      else delete next.access[agent]
      return true
    })
  }

  setAccess(id: string, agent: Provider, models: Grant) {
    return this.changeAccess(id, false, agent, models)
  }

  setGroupAccess(id: string, agent: Provider, models: Grant) {
    return this.changeAccess(id, true, agent, models)
  }

  async renameDevice(id: string, alias: string) {
    const nextAlias = deviceAlias(alias)
    await this.update(async () => {
      const device = this.device(id)
      if ((device.alias ?? '') === nextAlias) return
      const next = { ...device }
      if (nextAlias) next.alias = nextAlias
      else delete next.alias
      await this.commit(new Map(this.approved).set(id, next))
    })
  }

  async setRelay(id: string, enabled: boolean) {
    if (typeof enabled !== 'boolean') throw new Error('二次共享设置无效')
    await this.update(async () => {
      const device = this.device(id)
      if ((device.canRelay === true) === enabled) return
      const next = { ...device }
      if (enabled) next.canRelay = true
      else delete next.canRelay
      await this.commit(new Map(this.approved).set(id, next))
    })
  }

  private async changeRelays(id: string, grouped: boolean, models: string[]) {
    const relays = relayModels(models)
    return this.changeModels(id, grouped, (next) => {
      const saved = next.relays ?? []
      if (saved.length === relays.length && saved.every((id) => relays.includes(id))) return false
      if (relays.length) next.relays = relays
      else delete next.relays
      return true
    })
  }

  setRelays(id: string, models: string[]) {
    return this.changeRelays(id, false, models)
  }

  setGroupRelays(id: string, models: string[]) {
    return this.changeRelays(id, true, models)
  }

  refreshRelays() {
    for (const [id, link] of this.online) {
      const device = this.approved.get(id)
      const relays = device && this.permissions(device).relays
      if (!relays?.length) continue
      link.relays = [...relays]
      try {
        link.announce?.()
      } catch {
        link.close()
      }
    }
  }

  async revoke(id: string) {
    if (!this.approved.has(id)) throw new Error('设备不存在')
    this.revoked.add(id)
    const link = this.online.get(id)
    if (link) {
      link.revoked = true
      link.close()
    }
    await this.update(async () => {
      const remaining = new Map(this.approved)
      remaining.delete(id)
      await this.commit(remaining)
      this.versions.delete(id)
    })
  }
}

export async function connect(
  store: SecretStore,
  name: string,
  invitation: string | null,
  pending: (code: string, host: string) => void,
  signal: AbortSignal
): Promise<Link> {
  signal.throwIfAborted()
  const invite = invitation === null ? null : parseInvitation(invitation)
  const stored = invite ? null : await store.get(KEY_PAIR)
  if (!invite && !stored) throw new Error('未保存配对，请先使用中心邀请')
  const saved = stored ? parseSaved<Endpoint & Identity>(stored) : null
  const { address, port, pin } = invite ?? saved!
  checkEndpoint({ address, port, pin })
  const { key, cert } = saved ?? (await newIdentity())
  const localName = deviceName(name)
  signal.throwIfAborted()
  return new Promise<Link>((resolve, reject) => {
    const socket = tls.connect({
      host: address,
      port,
      cert,
      key,
      ALPNProtocols: [PROTOCOL],
      minVersion: 'TLSv1.3',
      rejectUnauthorized: false
    })
    let status = '无法连接中心，请检查设备地址和网络'
    let socketCode = ''
    socket.once('error', (e) => {
      socketCode = systemCode(e)
    })
    const channel = new Channel(socket)
    channel.limit(HELLO_MS, () => {
      status = '等待中心完成连接握手超时。'
    })
    const abort = () => {
      status = '已取消连接'
      channel.close()
    }
    signal.addEventListener('abort', abort, { once: true })
    channel.onClose(() => {
      signal.removeEventListener('abort', abort)
      reject(socketCode ? fault('CONNECT_FAILED', { systemCode: socketCode }) : new Error(status))
    })
    socket.once('secureConnect', () => {
      try {
        status =
          socket.alpnProtocol !== PROTOCOL || socket.isSessionReused()
            ? '中心设备连接协议不匹配'
            : '中心证书缺失或超出有效期，请检查证书和系统时间。'
        if (peer(socket) !== pin) {
          status = '中心证书指纹不匹配，请重新核对设备'
          return channel.close()
        }
        let checked = false
        channel.handshake = (packet) => {
          const host = deviceName(packet.host)
          if (
            invite &&
            !checked &&
            packet.kind === 'check' &&
            typeof packet.code === 'string' &&
            /^\d{6}$/.test(packet.code)
          ) {
            checked = true
            status = '中心拒绝、申请超时或连接中断'
            channel.limit(PENDING_MS + HELLO_MS, () => {
              status = '等待中心确认配对超时。'
            })
            pending(packet.code, host)
            return
          }
          if (packet.kind !== 'accepted' || (invite && !checked)) return channel.close()
          channel.open(pin, host)
          if (!invite) {
            resolve(channel)
            return
          }
          // 只有确认成功才替换旧配对。设备身份保存在本机，续连不需要原邀请。
          const value = JSON.stringify({ address, port, pin, key, cert })
          void store
            .set(KEY_PAIR, value)
            .then(async () => {
              if (channel.ended) {
                if (signal.aborted && (await store.get(KEY_PAIR)) === value) await store.delete(KEY_PAIR)
                return
              }
              resolve(channel)
            })
            .catch(() => {
              status = '无法保存本机配对，请检查系统密钥存储'
              channel.close()
            })
        }
        status = invite ? '邀请无效、已用或已过期' : '中心拒绝续连，请确认授权仍然有效'
        channel.write(
          invite ? { kind: 'pair', token: invite.token, name: localName } : { kind: 'resume' }
        )
      } catch {
        channel.close()
      }
    })
  })
}
