import { setTimeout as delay } from 'node:timers/promises'
import type { Diagnostic } from '../protocol.ts'

export type RuntimeDetails = Pick<
  Diagnostic,
  | 'runtimeStep'
  | 'runtimeReason'
  | 'windowsBuild'
  | 'systemCode'
  | 'exit'
  | 'signal'
  | 'http'
  | 'cli'
  | 'target'
>

// 只有本机固定文案能直接送到面板。系统异常可能携带路径、命令行或代理参数。
export class RuntimeError extends Error {
  readonly details: RuntimeDetails
  constructor(message: string, details: RuntimeDetails = {}) {
    super(message)
    this.details = details
  }
}

const codes = new Set([
  'EBUSY',
  'ETXTBSY',
  'EPERM',
  'EACCES',
  'ENOENT',
  'ENOTDIR',
  'EEXIST',
  'ENOTEMPTY',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EMFILE',
  'ENFILE',
  'EIO',
  'EINVAL',
  'ENAMETOOLONG',
  'EAGAIN',
  'ENOMEM',
  'ENOEXEC',
  'EFTYPE',
  'EADDRINUSE',
  'EADDRNOTAVAIL',
  'ECONNABORTED',
  'EHOSTUNREACH',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'Z_DATA_ERROR',
  'Z_BUF_ERROR'
])
export function systemCode(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code && codes.has(code) ? code : ''
}

export function fileBusy(error: unknown) {
  const code = systemCode(error)
  return (
    code === 'EBUSY' ||
    code === 'ETXTBSY' ||
    (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES'))
  )
}

// 只重做可安全重复的文件操作。不要重放下载、追加写或整个安装过程。
export async function retryBusy<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let n = 0; ; n++) {
    signal?.throwIfAborted()
    try {
      return await run()
    } catch (error) {
      if (n >= 8 || !fileBusy(error)) throw error
      await delay((n + 1) * 100, undefined, { signal })
    }
  }
}

export function withCode(message: string, error: unknown) {
  const code = systemCode(error)
  return code ? message + '（' + code + '）' : message
}
