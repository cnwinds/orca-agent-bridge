import { createHash, timingSafeEqual } from 'node:crypto'
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises'
import https from 'node:https'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { checkServerIdentity, type TLSSocket } from 'node:tls'

// 只接受发布清单中的标准平台包路径。拒绝 URL 解析器可能归一化的用户名、转义和路径跳转。
const ARCHIVE =
  /^https:\/\/registry\.npmjs\.org\/@openai\/codex\/-\/codex-\d{1,8}\.\d{1,8}\.\d{1,8}-(?:win32|linux|darwin)-(?:x64|arm64)\.tgz$/
const MAX = 256 * 1024 * 1024
const LIMIT = 'Codex 安装包超过 256 MiB 限制。'
const CANCELLED = 'Codex 下载已取消。'
class DownloadError extends Error {}

function expectedHash(integrity: string) {
  if (typeof integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    const bytes = Buffer.from(integrity.slice(7), 'base64')
    if (bytes.length === 64 && 'sha512-' + bytes.toString('base64') === integrity) return bytes
  }
  throw new DownloadError('安装包缺少有效的 SHA-512 完整性校验值。')
}

function sizeOf(response: IncomingMessage) {
  if ((response.socket as TLSSocket)?.authorized !== true) throw new DownloadError('npm 证书验证失败。')
  if (response.statusCode !== 200)
    throw new DownloadError('npm 未返回完整安装包，已拒绝重定向或异常响应。')
  const encoding = response.headers['content-encoding']
  if (encoding && encoding.toLowerCase() !== 'identity')
    throw new DownloadError('不支持该下载响应编码。')
  const declared = response.headers['content-length']
  if (declared === undefined) return 0
  if (!/^[1-9]\d*$/.test(declared)) throw new DownloadError('安装包长度无效。')
  const size = Number(declared)
  if (size > MAX) throw new DownloadError(LIMIT)
  return size
}

export async function downloadVerified(
  url: string,
  integrity: string,
  destination: string,
  signal: AbortSignal,
  progress: (received: number, total: number) => void
): Promise<void> {
  if (typeof url !== 'string' || !ARCHIVE.test(url))
    throw new DownloadError('只允许从 npm 官方地址下载指定平台的 Codex 安装包。')
  const expected = expectedHash(integrity)
  if (signal.aborted) throw new DownloadError(CANCELLED)
  let output: FileHandle
  try {
    output = await open(destination, 'wx', 0o600)
  } catch (error) {
    throw new DownloadError(
      (error as NodeJS.ErrnoException).code === 'EEXIST'
        ? '下载目标已存在，未覆盖原文件。'
        : '无法创建临时安装包，请检查目录权限。'
    )
  }

  let committed = false
  let request: ClientRequest | undefined
  let response: IncomingMessage | undefined
  let deadline: NodeJS.Timeout | undefined
  let stopped: DownloadError | undefined
  let waiting: ((reason: DownloadError) => void) | undefined
  const stop = (reason: string) => {
    if (stopped) return
    stopped = new DownloadError(reason)
    waiting?.(stopped)
    response?.destroy()
    request?.destroy()
  }
  const cancel = () => stop(CANCELLED)
  const check = () => {
    if (stopped) throw stopped
  }
  const overall = setTimeout(() => stop('Codex 下载总时长超过 10 分钟。'), 600_000)
  let stage = '无法连接 npm 官方服务，请检查网络和 TLS 证书。'
  let original: { dev: bigint; ino: bigint } | undefined
  try {
    original = await output.stat({ bigint: true })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    check()
    deadline = setTimeout(() => stop('连接 npm 超时，请检查网络。'), 20_000)
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      waiting = reject
      request = https.get(
        url,
        {
          agent: false,
          rejectUnauthorized: true,
          servername: 'registry.npmjs.org',
          checkServerIdentity,
          minVersion: 'TLSv1.2',
          headers: { 'Accept-Encoding': 'identity' }
        },
        resolve
      )
      request.on('error', () => stop('npm 下载连接中断，请检查网络和 TLS 证书。'))
    })
    waiting = undefined
    check()
    clearTimeout(deadline)
    const total = sizeOf(response)
    const hash = createHash('sha512')
    let received = 0
    const reading = '安装包下载中断，请检查网络后重试。'
    stage = reading
    deadline = setTimeout(() => stop('读取安装包超时，请检查网络。'), 30_000)
    progress(0, total)
    check()
    for await (const chunk of response) {
      check()
      deadline.refresh()
      if (!Buffer.isBuffer(chunk)) throw new DownloadError('安装包响应格式无效。')
      if (received + chunk.length > MAX) throw new DownloadError(LIMIT)
      if (total && received + chunk.length > total) throw new DownloadError('安装包超出声明的长度。')
      stage = '写入临时安装包失败，请检查磁盘空间和权限。'
      await output.writeFile(chunk)
      check()
      hash.update(chunk)
      received += chunk.length
      stage = reading
      progress(received, total)
      check()
    }
    check()
    clearTimeout(deadline)
    if (!response.complete || !received || (total && total !== received))
      throw new DownloadError('安装包数据不完整。')
    if (!timingSafeEqual(hash.digest(), expected))
      throw new DownloadError('安装包 SHA-512 校验失败，已停止安装。')
    stage = '无法保存已验证的安装包。'
    await output.sync()
    await output.close()
    const current = await lstat(destination, { bigint: true })
    if (
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.size !== BigInt(received)
    ) {
      throw new DownloadError('下载目标已变更，已停止安装。')
    }
    check()
    committed = true
  } catch (error) {
    // 不把下层异常的路径、代理地址、请求参数、取消原因等传到界面。
    throw stopped ?? (error instanceof DownloadError ? error : new DownloadError(stage))
  } finally {
    clearTimeout(deadline)
    clearTimeout(overall)
    signal.removeEventListener('abort', cancel)
    response?.destroy()
    request?.destroy()
    if (!committed) {
      await output.close().catch(() => {})
      try {
        const entry = await lstat(destination, { bigint: true })
        if (original && entry.dev === original.dev && entry.ino === original.ino)
          await unlink(destination)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw new DownloadError('清理临时安装包失败。')
      }
    }
  }
}
