import { get } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { systemCode } from '../core/runtime-io.ts'
import { fault } from '../core/diagnostics.ts'
import { officialRepo, proofFile, proofLimit, verifyGitInstall } from './git.ts'

// GitHub 公开 Release 附件。只允许 GitHub 的附件域名，绝不转发本机凭据或记录临时地址。
function request(url: URL, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    const req = get(
      url,
      {
        agent: false,
        signal,
        minVersion: 'TLSv1.2',
        rejectUnauthorized: true,
        headers: { 'User-Agent': 'Orca-Device-Bridge', 'Accept-Encoding': 'identity' }
      },
      resolve
    )
    req.on('error', reject)
  })
}

async function download(version: string, read = request) {
  const signal = AbortSignal.timeout(8500)
  let url = new URL(officialRepo + '/releases/download/v' + version + '/' + proofFile)
  for (let redirects = 0; ; redirects++) {
    const response = await read(url, signal)
    const status = response.statusCode
    if (status !== 200) {
      response.destroy()
      const location = response.headers.location
      if (status && [301, 302, 303, 307, 308].includes(status) && location && !redirects) {
        url = new URL(location)
        if (
          url.protocol === 'https:' &&
          !url.port &&
          !url.username &&
          !url.password &&
          ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(
            url.hostname
          )
        )
          continue
      }
      throw Object.assign(Error('GitHub 安装信息不可用。'), { statusCode: status })
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response) {
      if (!Buffer.isBuffer(chunk) || (size += chunk.length) > proofLimit) throw Error('安装信息过大。')
      chunks.push(chunk)
    }
    if (!response.complete || !size) throw Object.assign(Error('读取中断。'), { code: 'ECONNRESET' })
    return Buffer.concat(chunks)
  }
}

async function load(version: string, hash: string, fetch = download) {
  if (!/^(0|[1-9]\d{0,7})(\.(0|[1-9]\d{0,7})){2}$/.test(version) || !/^[a-f0-9]{64}$/.test(hash))
    throw fault('UPDATE_INVALID', { updateStep: 'version' })
  for (let attempt = 0; ; attempt++) {
    let bytes: Buffer
    try {
      bytes = await fetch(version)
    } catch (error) {
      const http = (error as { statusCode?: number })?.statusCode
      const code =
        error instanceof Error && error.name === 'AbortError' ? 'ETIMEDOUT' : systemCode(error)
      if (
        !attempt &&
        ((http && [408, 500, 502, 503, 504].includes(http)) ||
          ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ECONNREFUSED'].includes(code))
      ) {
        await delay(500)
        continue
      }
      throw fault('UPDATE_INSTALL', {
        updateStep: 'git_proof',
        ...(http && { http }),
        ...(code && { systemCode: code })
      })
    }
    try {
      verifyGitInstall(bytes, version, hash)
    } catch {
      throw fault('UPDATE_INSTALL', { updateStep: 'git_mismatch' })
    }
    return bytes
  }
}

// 同一中心的工作机共用一次签名信息请求。失败不缓存，手动重试可立即恢复。
let cache: { hash: string; version: string; pending: Promise<Buffer> } | undefined
export function gitProof(version: string, hash: string) {
  if (cache?.hash === hash && cache.version === version) return cache.pending
  const pending = load(version, hash)
  cache = { hash, version, pending }
  void pending.catch(() => {
    if (cache?.pending === pending) cache = undefined
  })
  return pending
}
