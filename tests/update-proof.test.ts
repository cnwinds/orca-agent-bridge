import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { build } from 'esbuild'
import { orcaHash, proofLimit } from '../src/update/git.ts'
import { releaseKey } from '../src/update/release.ts'
import { fixture } from './release-fixture.ts'

// 内存构建替换测试公钥和 HTTPS 传输层。超时、状态码、跳转、签名及缓存均用正式逻辑。
const key = fixture()
const version = '0.19.3'
const data = key.signed(version)
const hash = orcaHash(data)
const bytes = key.proof(data)
function result(statusCode: number, body: Buffer = Buffer.alloc(0), location?: string) {
  return Object.assign(Readable.from([body]), { statusCode, headers: { location }, complete: true })
}
type Read = (url: URL, signal: AbortSignal) => Promise<ReturnType<typeof result>>
let instance = 0
async function setup() {
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, '../src/update/proof.ts')],
    bundle: true,
    platform: 'node',
    write: false,
    format: 'esm',
    plugins: [
      {
        name: 'mock-asset',
        setup(b) {
          b.onLoad({ filter: /[\\/]update[\\/]release\.ts$/ }, ({ path }) => ({
            contents: readFileSync(path, 'utf8').replace(releaseKey, key.publicKey),
            loader: 'ts'
          }))
          b.onLoad({ filter: /[\\/]update[\\/]proof\.ts$/ }, ({ path }) => ({
            contents: readFileSync(path, 'utf8').replace(
              'async function download(version: string, read = request)',
              `
          let serve
          export function route(handler){serve=handler}
          async function download(version, read=serve)`
            ),
            loader: 'ts'
          }))
        }
      }
    ]
  })
  const code = Buffer.from(bundle.outputFiles[0].contents).toString('base64')
  return (await import(
    'data:text/javascript;base64,' + code + '#' + ++instance
  )) as typeof import('../src/update/proof.ts') & { route: (fn: Read) => void }
}

test('只取签名附件，暂时故障有界重试，多台工作机共用一次请求', async () => {
  const { route, gitProof } = await setup()
  const urls: string[] = []
  route(async (url, signal) => {
    assert.ok(!signal.aborted)
    urls.push(url.href)
    if (urls.length === 1) return result(503)
    if (urls.length === 2)
      return result(302, undefined, 'https://release-assets.githubusercontent.com/asset')
    return result(200, bytes)
  })
  const one = gitProof(version, hash)
  assert.equal(gitProof(version, hash), one)
  assert.deepEqual(await one, bytes)
  assert.deepEqual(await gitProof(version, hash), bytes)
  const asset = 'https://github.com/cnwinds/orca-agent-bridge/releases/download/v0.19.3/git-install.json'
  assert.deepEqual(urls, [asset, asset, 'https://release-assets.githubusercontent.com/asset'])
})

test('拒绝越界跳转、拒绝访问、错误签名和过大附件，不缓存失败或重复请求', async () => {
  const { route, gitProof } = await setup()
  for (const row of [
    result(403),
    result(429),
    result(404),
    result(302, undefined, 'https://example.org/asset'),
    result(302, undefined, 'https://a@objects.githubusercontent.com/asset'),
    result(302, undefined, 'http://release-assets.githubusercontent.com/asset'),
    result(200, Buffer.alloc(proofLimit + 1)),
    result(200, fixture().proof(data))
  ]) {
    let calls = 0
    route(async () => {
      calls++
      return row
    })
    await assert.rejects(gitProof(version, hash))
    assert.equal(calls, 1)
  }
  route(async () => result(200, bytes))
  await assert.rejects(gitProof('../main', hash))
  await assert.rejects(gitProof('0.19.4', hash))
  await assert.rejects(gitProof(version, 'a'.repeat(64)))
  assert.deepEqual(await gitProof(version, hash), bytes)
})
