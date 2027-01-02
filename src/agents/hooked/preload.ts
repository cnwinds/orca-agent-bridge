import type { Profile } from './profiles.ts'

// 脚本作为文本随单文件插件打包。仅含固定适配代码，地址和挑战只通过进程环境交接。
export function preload(dir: string, profile: Profile, source: string) {
  return (
    "'use strict'\nconst dir=" +
    JSON.stringify(dir) +
    ', profile=' +
    JSON.stringify(profile) +
    '\n' +
    common +
    source
  )
}
const common = String.raw`
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
// 客户端启动后可能安装全局代理。回环通道始终直接连接本机。
const request = http.request.bind(http)
const direct = new http.Agent({ keepAlive: false })
direct.createConnection = require('node:net').createConnection
const path = require('node:path')
const config = JSON.parse(process.env.BRIDGE_CHANNEL)
delete process.env.BRIDGE_CHANNEL
function stop() {
  process.exit(86)
}
if (!process.permission || process.permission.has('child') || process.permission.has('worker')) stop()
const pinned = new Map()
function verify(file, source) {
  const hash = crypto.createHash('sha256').update(source).digest('hex')
  if (hash !== profile.hashes[file]) stop()
  let code = source.toString('utf8')
  for (const [from, to] of profile.edits[file] || []) {
    if (code.split(from).length !== 2) stop()
    code = code.replace(from, () => to)
  }
  return code
}
for (const file of Object.keys(profile.hashes)) {
  const target = path.join(dir, file)
  if (path.relative(target, fs.realpathSync.native(target))) stop()
  verify(file, fs.readFileSync(target))
  pinned.set(target, file)
}
function patch(filename, source) {
  const file = pinned.get(filename)
  if (!file) return source
  if (file === profile.blocked) stop()
  return verify(file, source)
}
function post(packet) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(packet)
    const req = request(
      config.url,
      {
        method: 'POST',
        agent: direct,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('error', reject)
        res.on('data', (part) => {
          text += part
        })
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) throw Error()
            resolve(JSON.parse(text))
          } catch (e) {
            reject(e)
          }
        })
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}
let root, windows
// 握手失败时消息还没有交付，直接退出。之后单个请求出错只作为该工具的错误返回。
async function connect() {
  await handshake().catch(stop)
}
async function handshake() {
  const reply = await post({
    type: 'hello',
    challenge: config.challenge,
    version: profile.version,
    hashes: profile.hashes
  })
  if (
    typeof reply.workspace !== 'string' ||
    !reply.workspace ||
    typeof reply.windows !== 'boolean' ||
    !reply.ready
  )
    stop()
  root = reply.workspace
  windows = reply.windows
  if (!(await post({ type: 'ready', ready: reply.ready })).ok) stop()
}
const call = (name, id, op, args) =>
  post({ type: 'call', name, id: id || '', op, args }).catch(() => ({
    error: 'failed',
    message: 'Workstation channel failed.'
  }))
`
