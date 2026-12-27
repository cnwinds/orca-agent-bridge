// 仅在维护者显式运行时读取签名私钥，普通导入不会接触环境变量或密钥文件。
import { createPublicKey } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { signFeed, verifyFeed } from '../src/cli/feed.ts'
import { checkedKey } from './sign-dist.mjs'

const maxFeed = 1024 * 1024

export async function signFeedFile(input, output, key, validate) {
  const source = await readFile(input, 'utf8')
  if (!source.length || source.length > maxFeed) throw Error('CLI 清单格式不正确。')
  let feed
  try {
    feed = JSON.parse(source)
  } catch {
    throw Error('CLI 清单格式不正确。')
  }
  validate?.(feed)
  const signed = signFeed(feed, key)
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
  verifyFeed(signed, feed.bridge, feed.sequence, publicKey)
  await writeFile(output, signed, { flag: 'wx' })
  return signed
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const pem = process.env.ORCA_RELEASE_KEY
  delete process.env.ORCA_RELEASE_KEY
  if (!pem) throw Error('缺少 ORCA_RELEASE_KEY')
  const key = checkedKey(pem)
  const [input, output] = process.argv.slice(2)
  if (!input || !output) throw Error('用法：node scripts/sign-cli-feed.mjs <输入清单> <输出文件>')
  const { validateRelease } = await import('../src/cli/packages.ts')
  const { pluginVersion } = await import('../src/core/version.ts')
  await signFeedFile(resolve(input), resolve(output), key, (feed) => {
    if (feed.bridge !== pluginVersion) throw Error('插件版本不匹配。')
    for (const release of feed.releases) validateRelease(release)
  })
  console.log('已签名并核验 CLI 兼容清单')
}
