import { get } from 'node:https'
import type { TLSSocket } from 'node:tls'
import { pluginVersion } from '../core/version.ts'
import { newer } from '../update/release.ts'
import type { CliItem } from '../protocol.ts'
import { builtin, platform, validateRelease } from './packages.ts'
import { verifyFeed, type CliRelease } from './feed.ts'

export type CliCatalog = { raw: string; sequence: number; expires: number; releases: CliRelease[] }
export function parseCatalog(raw: string, floor: number, key?: string, now = Date.now()): CliCatalog {
  const feed = verifyFeed(raw, pluginVersion, floor, key, now)
  for (const r of feed.releases) validateRelease(r)
  return {
    raw,
    sequence: feed.sequence,
    expires: feed.expires,
    releases: feed.releases.filter((r) => r.platform === platform || r.platform === 'any')
  }
}

export function chooseRelease(item: CliItem, releases: CliRelease[], exact?: string) {
  const base = builtin(item.id)
  if (!base) return
  const pinned = exact ?? (item.policy === 'pinned' ? (item.current ?? item.version) : undefined)
  if (pinned !== undefined)
    return base.version === pinned
      ? base
      : releases.find((r) => r.id === item.id && r.version === pinned)
  let best = base
  for (const r of releases) {
    if (
      r.id === item.id &&
      (r.channel === 'stable' || item.policy === 'beta') &&
      newer(r.version, best.version)
    )
      best = r
  }
  return best
}

// 固定的公开只读入口。第三方下载地址、密钥、代理及授权头不由任何配对端指定。
export function fetchFeed(signal: AbortSignal) {
  const path = '/cnwinds/orca-agent-bridge/main/cli-feeds/' + pluginVersion + '.json'
  return new Promise<string>((resolve, reject) => {
    const req = get(
      {
        hostname: 'raw.githubusercontent.com',
        path,
        agent: false,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        signal: AbortSignal.any([signal, AbortSignal.timeout(20000)])
      },
      (res) => {
        if (res.statusCode !== 200 || !(res.socket as TLSSocket).authorized) {
          res.destroy()
          reject(
            Error(
              res.statusCode === 404
                ? '当前插件尚无独立兼容清单，继续使用已核验版本。'
                : '无法获取兼容清单。'
            )
          )
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > 1024 * 1024) {
            res.destroy()
            reject(Error('兼容清单过大。'))
          } else chunks.push(chunk)
        })
        res.on('error', () => reject(Error('兼容清单下载中断。')))
        res.on('end', () =>
          res.complete
            ? resolve(Buffer.concat(chunks).toString('utf8'))
            : reject(Error('兼容清单下载不完整。'))
        )
      }
    )
    req.on('error', () => reject(Error('检查兼容更新失败，保留原有版本。')))
  })
}
