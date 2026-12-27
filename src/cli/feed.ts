import { createPublicKey, sign as signBytes, verify as verifyBytes, type KeyObject } from 'node:crypto'
import { releaseKey } from '../update/release.ts'

export type CliRelease = {
  id: 'codex' | 'node' | 'pi' | 'opencode' | 'claude'
  version: string
  platform: string
  channel: 'stable' | 'beta'
  pkg: string
  integrity: string
  size: number
  files: { path: string; offset: number; size: number; sha256: string }[]
}
export type CliFeed = {
  schema: 1
  sequence: number
  expires: number
  bridge: string
  releases: CliRelease[]
}

// 签名消息带独立前缀，避免 CLI 清单签名与插件发布签名互相通用。
const SIGN_DOMAIN = 'device-bridge/cli-feed/v1\n'
const MAX_RAW = 1024 * 1024
const MAX_RELEASES = 200
const MAX_FILES = 10000
const MAX_SIZE = 1024 * 1024 * 1024
const MAX_UNPACKED = 640 * 1024 * 1024
const MAX_PATH = 1024
const MAX_SEGMENTS = 64
const MAX_PKG = 214
const MAX_VERSION = 64

const ids = new Set(['codex', 'node', 'pi', 'opencode', 'claude'])
const platforms = new Set([
  'win32-x64',
  'win32-arm64',
  'darwin-x64',
  'darwin-arm64',
  'linux-x64',
  'linux-arm64'
])
const channels = new Set(['stable', 'beta'])
const feedKeys = ['schema', 'sequence', 'expires', 'bridge', 'releases']
const envelopeKeys = [...feedKeys, 'signature']
const releaseKeys = ['id', 'version', 'platform', 'channel', 'pkg', 'integrity', 'size', 'files']
const fileKeys = ['path', 'offset', 'size', 'sha256']
const VERSION =
  /^(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const PKG_PART = /^[a-z0-9](?:[a-z0-9._~-]*[a-z0-9])?$/
const PATH_PART = /^[A-Za-z0-9._@+~-]+$/
const SHA256 = /^[a-f0-9]{64}$/
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/
const SIGNATURE = /^[A-Za-z0-9+/]{86}==$/

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  const actual = Object.keys(value)
  return (
    actual.length === keys.length &&
    actual.every((key) => keys.includes(key)) &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  )
}

function validVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_VERSION && VERSION.test(value)
}

function validPkg(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_PKG) return false
  if (value.includes('..')) return false
  if (value.startsWith('@')) {
    const slash = value.indexOf('/')
    if (slash < 2 || slash !== value.lastIndexOf('/')) return false
    return PKG_PART.test(value.slice(1, slash)) && PKG_PART.test(value.slice(slash + 1))
  }
  return PKG_PART.test(value)
}

function validIntegrity(value: unknown): value is string {
  if (typeof value !== 'string' || !INTEGRITY.test(value)) return false
  const digest = Buffer.from(value.slice(7), 'base64')
  return digest.length === 64 && 'sha512-' + digest.toString('base64') === value
}

function validSignature(value: unknown): value is string {
  if (typeof value !== 'string' || !SIGNATURE.test(value)) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 64 && bytes.toString('base64') === value
}

function validPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > MAX_PATH) return false
  if (value.startsWith('/') || value.endsWith('/') || value.includes('\\') || value.includes('//'))
    return false
  const parts = value.split('/')
  return (
    parts.length <= MAX_SEGMENTS &&
    parts.every((part) => part !== '.' && part !== '..' && PATH_PART.test(part))
  )
}

function parsePublicKey(key: string): KeyObject {
  if (typeof key !== 'string' || !key.length || key.length > 256) throw Error('CLI 清单公钥不正确。')
  const bytes = Buffer.from(key, 'base64')
  if (bytes.toString('base64') !== key) throw Error('CLI 清单公钥不正确。')
  let publicKey: KeyObject
  try {
    publicKey = createPublicKey({ key: bytes, format: 'der', type: 'spki' })
  } catch {
    throw Error('CLI 清单公钥不正确。')
  }
  if (publicKey.asymmetricKeyType !== 'ed25519') throw Error('CLI 清单公钥不正确。')
  return publicKey
}

// release.size 是压缩包字节数，文件偏移和大小位于解压流中，按独立的解压上限校验。
function parseFile(value: unknown): CliRelease['files'][number] {
  if (!isObject(value) || !exactKeys(value, fileKeys)) throw Error('CLI 清单文件字段不正确。')
  const { path, offset, size, sha256 } = value
  if (!validPath(path)) throw Error('CLI 清单文件路径不正确。')
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
    throw Error('CLI 清单文件偏移不正确。')
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > MAX_UNPACKED)
    throw Error('CLI 清单文件大小不正确。')
  const end = offset + size
  if (!Number.isSafeInteger(end) || end > MAX_UNPACKED) throw Error('CLI 清单文件偏移超出解压上限。')
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw Error('CLI 清单文件摘要不正确。')
  return { path, offset, size, sha256 }
}

function parseRelease(value: unknown): CliRelease {
  if (!isObject(value) || !exactKeys(value, releaseKeys)) throw Error('CLI 清单版本字段不正确。')
  const { id, version, platform, channel, pkg, integrity, size, files } = value
  if (typeof id !== 'string' || !ids.has(id)) throw Error('CLI 清单服务标识不正确。')
  if (!validVersion(version)) throw Error('CLI 清单版本号不正确。')
  if (typeof platform !== 'string' || (!platforms.has(platform) && !(id === 'pi' && platform === 'any')))
    throw Error('CLI 清单平台不正确。')
  if (typeof channel !== 'string' || !channels.has(channel)) throw Error('CLI 清单渠道不正确。')
  if (!validPkg(pkg)) throw Error('CLI 清单包名不正确。')
  if (!validIntegrity(integrity)) throw Error('CLI 清单完整性校验值不正确。')
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > MAX_SIZE)
    throw Error('CLI 清单安装包大小不正确。')
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES)
    throw Error('CLI 清单文件列表不正确。')
  const parsed = files.map((file) => parseFile(file))
  const paths = new Set<string>()
  const ranges: { offset: number; end: number }[] = []
  for (const file of parsed) {
    const name = file.path.toLowerCase()
    if (paths.has(name)) throw Error('CLI 清单文件重复。')
    paths.add(name)
    ranges.push({ offset: file.offset, end: file.offset + file.size })
  }
  ranges.sort((a, b) => a.offset - b.offset || a.end - b.end)
  for (let i = 1; i < ranges.length; i++)
    if (ranges[i].offset < ranges[i - 1].end) throw Error('CLI 清单文件偏移重叠。')
  return {
    id: id as CliRelease['id'],
    version,
    platform,
    channel: channel as CliRelease['channel'],
    pkg,
    integrity,
    size,
    files: parsed
  }
}

function parseFeed(value: unknown): CliFeed {
  if (!isObject(value) || !exactKeys(value, feedKeys)) throw Error('CLI 清单字段不正确。')
  const { schema, sequence, expires, bridge, releases } = value
  if (schema !== 1) throw Error('CLI 清单格式版本不支持。')
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0)
    throw Error('CLI 清单序号不正确。')
  if (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires < 1)
    throw Error('CLI 清单过期时间不正确。')
  if (!validVersion(bridge)) throw Error('CLI 清单插件版本不正确。')
  if (!Array.isArray(releases) || releases.length > MAX_RELEASES)
    throw Error('CLI 清单版本条目数量不正确。')
  const parsed = releases.map(parseRelease)
  const seen = new Set<string>()
  for (const release of parsed) {
    const key = [release.id, release.version, release.platform, release.channel].join('\0')
    if (seen.has(key)) throw Error('CLI 清单版本条目重复。')
    seen.add(key)
  }
  return { schema: 1, sequence, expires, bridge, releases: parsed }
}

export function signFeed(feed: CliFeed, key: KeyObject): string {
  if (!key || key.type !== 'private' || key.asymmetricKeyType !== 'ed25519')
    throw Error('CLI 清单签名密钥不正确。')
  const canonical = parseFeed(feed)
  const signature = signBytes(null, Buffer.from(SIGN_DOMAIN + JSON.stringify(canonical)), key).toString(
    'base64'
  )
  return JSON.stringify({ ...canonical, signature }) + '\n'
}

export function verifyFeed(
  raw: string,
  bridge: string,
  minimumSequence: number,
  key: string = releaseKey,
  now: number = Date.now()
): CliFeed {
  if (typeof raw !== 'string' || !raw.length || raw.length > MAX_RAW) throw Error('CLI 清单格式不正确。')
  if (Buffer.byteLength(raw, 'utf8') > MAX_RAW) throw Error('CLI 清单超出大小限制。')
  if (!validVersion(bridge)) throw Error('当前插件版本不正确。')
  if (
    typeof minimumSequence !== 'number' ||
    !Number.isSafeInteger(minimumSequence) ||
    minimumSequence < 0
  )
    throw Error('CLI 清单最低序号不正确。')
  if (typeof now !== 'number' || !Number.isFinite(now) || now < 0)
    throw Error('CLI 清单校验时间不正确。')
  const publicKey = parsePublicKey(key)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw Error('CLI 清单格式不正确。')
  }
  if (!isObject(parsed) || !exactKeys(parsed, envelopeKeys)) throw Error('CLI 清单字段不正确。')
  const { signature, ...body } = parsed
  if (!validSignature(signature)) throw Error('CLI 清单签名格式不正确。')
  const feed = parseFeed(body)
  const text = raw.endsWith('\n') ? raw.slice(0, -1) : raw
  if (text !== JSON.stringify({ ...feed, signature })) throw Error('CLI 清单格式不正确。')
  if (
    !verifyBytes(
      null,
      Buffer.from(SIGN_DOMAIN + JSON.stringify(feed)),
      publicKey,
      Buffer.from(signature, 'base64')
    )
  )
    throw Error('CLI 清单签名无效。')
  if (feed.bridge !== bridge) throw Error('CLI 清单与当前插件版本不匹配。')
  if (feed.sequence < minimumSequence) throw Error('CLI 清单序号低于已安装版本。')
  if (feed.expires <= now) throw Error('CLI 清单已过期。')
  return feed
}
