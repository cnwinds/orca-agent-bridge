import { createHash, timingSafeEqual } from 'node:crypto'
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises'
import https from 'node:https'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { checkServerIdentity, type TLSSocket } from 'node:tls'
import { retryBusy, RuntimeError, systemCode, withCode, type RuntimeDetails } from './runtime-io.ts'

// 只接受发布清单中的标准平台包路径。拒绝 URL 解析器可能归一化的用户名、转义和路径跳转。
const ARCHIVE =
  /^https:\/\/registry\.npmjs\.org\/@openai\/codex\/-\/codex-\d{1,8}\.\d{1,8}\.\d{1,8}-(?:win32|linux|darwin)-(?:x64|arm64)\.tgz$/
const MAX = 256 * 1024 * 1024
const LIMIT = 'CLI 安装包超过 256 MiB 限制。'
const CANCELLED = 'CLI 下载已取消。'
const TLS = new Set([
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN'
])
class DownloadError extends RuntimeError {}

function tlsFailure(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  return TLS.has(code) || /CERT|TLS|SSL/i.test(code)
}
function detailsOf(
  error: unknown,
  runtimeStep: string,
  runtimeReason: string,
  extra: RuntimeDetails = {}
): RuntimeDetails {
  const code = systemCode(error)
  return {
    runtimeStep,
    runtimeReason: tlsFailure(error) ? 'tls' : runtimeReason,
    ...(code ? { systemCode: code } : {}),
    ...extra
  }
}
function fail(
  message: string,
  runtimeStep: string,
  runtimeReason: string,
  error?: unknown,
  extra: RuntimeDetails = {}
) {
  return new DownloadError(
    error === undefined ? message : withCode(message, error),
    detailsOf(error, runtimeStep, runtimeReason, extra)
  )
}

function expectedHash(integrity: string) {
  if (typeof integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    const bytes = Buffer.from(integrity.slice(7), 'base64')
    if (bytes.length === 64 && 'sha512-' + bytes.toString('base64') === integrity) return bytes
  }
  throw fail('安装包缺少有效的 SHA-512 完整性校验值。', 'download_validate', 'integrity')
}

function sizeOf(response: IncomingMessage) {
  if ((response.socket as TLSSocket)?.authorized !== true)
    throw fail('下载服务器证书验证失败。', 'download_connect', 'tls')
  const status = response.statusCode
  const http =
    typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
      ? status
      : undefined
  if (status !== 200)
    throw new DownloadError(
      (http === undefined ? '服务器未返回完整安装包' : '服务器返回 HTTP ' + http) +
        '，已拒绝重定向或异常响应。',
      {
        runtimeStep: 'download_connect',
        runtimeReason: 'http',
        ...(http === undefined ? {} : { http })
      }
    )
  const encoding = response.headers['content-encoding']
  if (encoding && encoding.toLowerCase() !== 'identity')
    throw fail('不支持该下载响应编码。', 'download_connect', 'invalid')
  const declared = response.headers['content-length']
  if (declared === undefined) return 0
  if (!/^[1-9]\d*$/.test(declared)) throw fail('安装包长度无效。', 'download_connect', 'invalid')
  const size = Number(declared)
  if (size > MAX) throw fail(LIMIT, 'download_connect', 'limit')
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
    throw fail('只允许从 npm 官方地址下载指定平台的 Codex 安装包。', 'download_validate', 'invalid')
  return downloadPackage(url, integrity, destination, signal, progress)
}

// 兼容清单不能提供 URL，地址由本地代码按服务、平台、版本拼出。这里再限制一次来源和格式。
export async function downloadPackage(
  url: string,
  integrity: string,
  destination: string,
  signal: AbortSignal,
  progress: (received: number, total: number) => void
) {
  const node =
    /^https:\/\/nodejs\.org\/dist\/v(\d{1,8}\.\d{1,8}\.\d{1,8})\/(?:win-(?:x64|arm64)\/node\.exe|node-v\1-(?:linux|darwin)-(?:arm64|x64)\.tar\.gz)$/.test(
      url
    )
  const npm =
    /^https:\/\/registry\.npmjs\.org\/(?:(?:@earendil-works\/(pi-coding-agent))|(?:@anthropic-ai\/(claude-code-(?:win32|linux|darwin)-(?:x64|arm64)))|(opencode-(?:windows|linux|darwin)-(?:x64-baseline|arm64)))\/-\/\1\2\3-\d{1,8}\.\d{1,8}\.\d{1,8}\.tgz$/.test(
      url
    )
  if (!node && !ARCHIVE.test(url) && !npm)
    throw fail('安装包地址不受支持。', 'download_validate', 'invalid')
  const expected = expectedHash(integrity)
  if (signal.aborted) throw fail(CANCELLED, 'download_prepare', 'cancelled')
  let output: FileHandle
  try {
    output = await retryBusy(() => open(destination, 'wx', 0o600), signal)
  } catch (error) {
    if (signal.aborted) throw fail(CANCELLED, 'download_prepare', 'cancelled')
    const exists = (error as NodeJS.ErrnoException).code === 'EEXIST'
    throw fail(
      exists ? '下载目标已存在，未覆盖原文件。' : '无法创建临时安装包，请检查空间和权限。',
      'download_prepare',
      exists ? 'target' : 'disk',
      error
    )
  }

  let committed = false
  let request: ClientRequest | undefined
  let response: IncomingMessage | undefined
  let deadline: NodeJS.Timeout | undefined
  let stopped: DownloadError | undefined
  let waiting: ((reason: DownloadError) => void) | undefined
  let primary: DownloadError | undefined
  let step = 'download_prepare'
  let reason = 'disk'
  let stage = '无法准备临时安装包，请检查磁盘空间和权限。'
  const stop = (message: string, details: RuntimeDetails) => {
    if (stopped) return
    stopped = new DownloadError(message, details)
    waiting?.(stopped)
    response?.destroy()
    request?.destroy()
  }
  const cancel = () => stop(CANCELLED, { runtimeStep: step, runtimeReason: 'cancelled' })
  const check = () => {
    if (stopped) throw stopped
  }
  const overall = setTimeout(
    () => stop('CLI 下载总时长超过 10 分钟。', { runtimeStep: step, runtimeReason: 'timeout' }),
    600_000
  )
  let original: { dev: bigint; ino: bigint } | undefined
  try {
    original = await output.stat({ bigint: true })
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    check()
    step = 'download_connect'
    reason = 'network'
    stage = '无法连接官方下载服务，请检查网络和 TLS 证书。'
    deadline = setTimeout(
      () =>
        stop(node ? '连接 Node.js 超时，请检查网络。' : '连接 npm 超时，请检查网络。', {
          runtimeStep: 'download_connect',
          runtimeReason: 'timeout'
        }),
      20_000
    )
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      waiting = reject
      request = https.get(
        url,
        {
          agent: false,
          rejectUnauthorized: true,
          servername: node ? 'nodejs.org' : 'registry.npmjs.org',
          checkServerIdentity,
          minVersion: 'TLSv1.2',
          headers: { 'Accept-Encoding': 'identity' }
        },
        resolve
      )
      request.on('error', (error) =>
        stop(
          withCode('安装包下载连接中断，请检查网络和 TLS 证书。', error),
          detailsOf(error, 'download_connect', 'network')
        )
      )
    })
    waiting = undefined
    check()
    clearTimeout(deadline)
    const total = sizeOf(response)
    const hash = createHash('sha512')
    let received = 0
    const reading = '安装包下载中断，请检查网络后重试。'
    step = 'download_receive'
    reason = 'network'
    stage = reading
    deadline = setTimeout(
      () =>
        stop('读取安装包超时，请检查网络。', {
          runtimeStep: 'download_receive',
          runtimeReason: 'timeout'
        }),
      30_000
    )
    progress(0, total)
    check()
    for await (const chunk of response) {
      check()
      deadline.refresh()
      if (!Buffer.isBuffer(chunk)) throw fail('安装包响应格式无效。', 'download_receive', 'invalid')
      if (received + chunk.length > MAX) throw fail(LIMIT, 'download_receive', 'limit')
      if (total && received + chunk.length > total)
        throw fail('安装包超出声明的长度。', 'download_receive', 'invalid')
      step = 'download_write'
      reason = 'disk'
      stage = '写入临时安装包失败，请检查磁盘空间和权限。'
      await output.writeFile(chunk)
      step = 'download_receive'
      reason = 'network'
      stage = reading
      check()
      hash.update(chunk)
      received += chunk.length
      progress(received, total)
      check()
    }
    check()
    clearTimeout(deadline)
    step = 'download_verify'
    reason = 'integrity'
    stage = '校验安装包失败，请重试。'
    if (!response.complete || !received || (total && total !== received))
      throw fail('安装包数据不完整。', 'download_verify', 'incomplete')
    if (!timingSafeEqual(hash.digest(), expected))
      throw fail('安装包 SHA-512 校验失败，已停止安装。', 'download_verify', 'integrity')
    step = 'download_commit'
    reason = 'disk'
    stage = '无法保存已验证的安装包。'
    await output.sync()
    await output.close()
    const current = await lstat(destination, { bigint: true })
    if (
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.size !== BigInt(received)
    ) {
      throw fail('下载目标已变更，已停止安装。', 'download_commit', 'target')
    }
    check()
    committed = true
  } catch (error) {
    // 不把下层异常的路径、代理地址、请求参数、取消原因等传到界面。
    primary = stopped ?? (error instanceof DownloadError ? error : fail(stage, step, reason, error))
    throw primary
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
        // 清理失败不能盖住已发生的下载或校验错误。
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !primary)
          throw fail('清理临时安装包失败。', 'download_cleanup', 'cleanup', error)
      }
    }
  }
}
