import { createHash, createPublicKey, verify } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync
} from 'node:fs'
import { join, relative, resolve } from 'node:path'

// 工作机只信任初次手动安装时随包提供的发布公钥，配对中心无权指定新的验签密钥。
export const releaseKey = 'MCowBQYDK2VwAyEA5/ZdJVbnViPDUgUFjAHKtXCqfImJVh0N5TMT6XpFyMs='
const signedFiles = [
  'orca-plugin.json',
  'worker.mjs',
  'THIRD-PARTY-NOTICES.txt',
  'src/panel.tsx',
  'src/protocol.ts',
  'launchers/win32-x64.exe',
  'launchers/win32-arm64.exe',
  'launchers/darwin-x64',
  'launchers/darwin-arm64',
  'launchers/linux-x64',
  'launchers/linux-arm64'
]
export const files = [...signedFiles, 'release.json']
Object.freeze(files)

const maxTotal = 48 * 1024 * 1024
function limit(name: string) {
  if (name === 'release.json') return 16 * 1024
  if (name === 'orca-plugin.json') return 128 * 1024
  return 8 * 1024 * 1024
}

function parts(value: unknown) {
  if (
    typeof value !== 'string' ||
    value.length > 50 ||
    !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(value)
  )
    return
  const numbers = value.split('.').map(Number)
  if (numbers.every(Number.isSafeInteger)) return numbers
}
export function newer(version: string, installed: string): boolean {
  const a = parts(version),
    b = parts(installed)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}

function parse(data: Buffer) {
  try {
    return JSON.parse(data.toString('utf8'))
  } catch {
    throw Error('插件发布清单格式不正确。')
  }
}

// 发布端和工作机都从固定顺序的文件重新计算签名原文，不使用网络端指定的路径。
export function describeRelease(data: Map<string, Buffer>) {
  let total = 0
  const entries = signedFiles.map((path) => {
    const file = data.get(path)
    if (!Buffer.isBuffer(file) || !file.length || file.length > limit(path))
      throw Error('插件发布文件缺失或大小异常。')
    total += file.length
    if (total + limit('release.json') > maxTotal) throw Error('插件发布包超出大小限制。')
    return { path, size: file.length, sha256: createHash('sha256').update(file).digest('hex') }
  })
  const manifest = parse(data.get('orca-plugin.json')!)
  if (manifest?.id !== 'device-bridge' || manifest.main !== 'worker.mjs' || !parts(manifest.version))
    throw Error('插件标识、入口或版本不正确。')
  return { format: 1, plugin: 'device-bridge', version: manifest.version as string, files: entries }
}

export function verifySignedRecord(release: Buffer, body: object) {
  const signature = parse(release)?.signature
  if (typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature))
    throw Error('插件发布签名格式不正确。')
  const raw = Buffer.from(signature, 'base64')
  if (
    raw.toString('base64') !== signature ||
    !release.equals(Buffer.from(JSON.stringify({ ...body, signature }) + '\n'))
  )
    throw Error('插件文件与发布摘要不一致。')
  const key = createPublicKey({ key: Buffer.from(releaseKey, 'base64'), format: 'der', type: 'spki' })
  if (!verify(null, Buffer.from(JSON.stringify(body)), key, raw)) throw Error('插件发布签名无效。')
}

export function verifyRelease(data: Map<string, Buffer>): string {
  const release = data.get('release.json')
  if (
    data.size !== files.length ||
    !Buffer.isBuffer(release) ||
    !release.length ||
    release.length > limit('release.json')
  )
    throw Error('插件发布包文件不完整或清单过大。')
  const body = describeRelease(data)
  verifySignedRecord(release, body)
  return body.version
}

export function readRelease(directory: string): Map<string, Buffer> {
  const root = resolve(directory)
  if (relative(realpathSync.native(root), root) !== '') throw Error('插件发布目录包含链接。')
  const result = new Map<string, Buffer>()
  let total = 0
  for (const folder of ['', 'src', 'launchers']) {
    const dir = join(root, folder)
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('插件发布目录类型不正确。')
    for (const name of readdirSync(dir)) {
      if (!folder && (name === 'src' || name === 'launchers')) continue
      const path = folder ? folder + '/' + name : name
      if (!files.includes(path)) throw Error('发布目录包含未列出的文件。')
      const file = join(dir, name)
      const before = lstatSync(file)
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1)
        throw Error('发布文件类型或链接不符合要求。')
      const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const info = fstatSync(fd)
        if (
          !info.isFile() ||
          info.nlink !== 1 ||
          info.dev !== before.dev ||
          info.ino !== before.ino ||
          !info.size ||
          info.size > limit(path)
        )
          throw Error('发布文件已改变或大小异常。')
        total += info.size
        if (total > maxTotal) throw Error('插件发布包超出大小限制。')
        const bytes = Buffer.alloc(info.size)
        let pos = 0
        while (pos < bytes.length) {
          const n = readSync(fd, bytes, pos, bytes.length - pos, null)
          if (!n) throw Error('插件文件读取未完成。')
          pos += n
        }
        if (fstatSync(fd).size !== info.size) throw Error('发布文件已改变。')
        result.set(path, bytes)
      } finally {
        closeSync(fd)
      }
    }
  }
  verifyRelease(result)
  return result
}
