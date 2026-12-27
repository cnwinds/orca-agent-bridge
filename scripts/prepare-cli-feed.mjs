// 组装已审核的候选文件。无需发布密钥，不会发布清单或改动内置版本。
import { generateKeyPairSync } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { parseCatalog } from '../src/cli/catalog.ts'
import { signFeed } from '../src/cli/feed.ts'
import { pluginVersion } from '../src/core/version.ts'

export async function assemble(args, now = Date.now()) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      sequence: { type: 'string' },
      days: { type: 'string', default: '30' },
      output: { type: 'string' },
      channel: { type: 'string', default: 'stable' }
    }
  })
  const sequence = Number(values.sequence)
  const days = Number(values.days)
  if (
    !values.output ||
    !positionals.length ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    !Number.isSafeInteger(days) ||
    days < 1 ||
    !['beta', 'stable'].includes(values.channel)
  )
    throw Error(
      '需要 --sequence 正整数 --output 新文件 [--days 天数] [--channel stable|beta] 和已审核的候选包列表。'
    )
  const releases = []
  for (const input of positionals) {
    const group = JSON.parse(await readFile(input, 'utf8'))
    if (!Array.isArray(group) || !group.length) throw Error('候选包列表为空。')
    for (const release of group) releases.push({ ...release, channel: values.channel })
  }
  const feed = { schema: 1, bridge: pluginVersion, sequence, expires: now + days * 86400000, releases }
  // 用临时密钥走一遍客户端完整解析，提前发现跨平台字段、来源、大小及文件表问题。
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  parseCatalog(
    signFeed(feed, privateKey),
    sequence,
    publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    now
  )
  await writeFile(values.output, JSON.stringify(feed, null, 2) + '\n', { flag: 'wx' })
  return feed
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const feed = await assemble(process.argv.slice(2))
  console.log('已输出未签名兼容清单，插件版本', feed.bridge, '候选包数量', feed.releases.length)
}
