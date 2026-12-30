import { generateKeyPairSync, sign } from 'node:crypto'
import { describeRelease, files } from '../src/update/release.ts'
import { officialRepo, orcaHash } from '../src/update/git.ts'

// 每个用例使用临时密钥，不读取开发机的发布私钥。
export function fixture() {
  const keys = generateKeyPairSync('ed25519')
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  function signed(
    version: string,
    workerSize?: number,
    manifest: Record<string, unknown> = {}
  ): Map<string, Buffer> {
    const data = new Map(
      files.map((path) => [path, Buffer.from('test-' + version + '-' + path)] as const)
    )
    data.set(
      'orca-plugin.json',
      Buffer.from(
        JSON.stringify({
          manifestVersion: 2,
          id: 'device-bridge',
          name: '个人设备桥',
          version,
          main: 'worker.mjs',
          execution: 'trusted-worker',
          publisher: 'cnwinds',
          ...manifest
        })
      )
    )
    if (workerSize !== undefined) data.set('worker.mjs', Buffer.alloc(workerSize, 65))
    const body = describeRelease(data)
    const signature = sign(null, Buffer.from(JSON.stringify(body)), keys.privateKey).toString('base64')
    data.set('release.json', Buffer.from(JSON.stringify({ ...body, signature }) + '\n'))
    return data
  }
  function proof(
    data: Map<string, Buffer>,
    commit = 'a'.repeat(40),
    overrides: Record<string, unknown> = {}
  ) {
    const version = describeRelease(data).version
    const body = {
      format: 1,
      plugin: 'cnwinds.device-bridge',
      repository: officialRepo,
      version,
      commit,
      contentHash: orcaHash(data),
      ...overrides
    }
    const signature = sign(null, Buffer.from(JSON.stringify(body)), keys.privateKey).toString('base64')
    return Buffer.from(JSON.stringify({ ...body, signature }) + '\n')
  }
  return { signed, publicKey, proof }
}
