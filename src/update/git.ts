import { createHash } from 'node:crypto'
import { files, verifyRelease, verifySignedRecord } from './release.ts'

export const officialRepo = 'https://github.com/cnwinds/orca-agent-bridge'
export const proofFile = 'git-install.json'
export const proofLimit = 2048

// 与 Orca 的 plugin-content-hash.ts 一致，长度前缀使用 8 字节大端序。
export function orcaHash(data: Map<string, Buffer>) {
  const hash = createHash('sha256').update('orca-plugin-tree-v1\0')
  for (const name of [...files].sort()) {
    for (const part of [Buffer.from(name), data.get(name)!]) {
      const size = Buffer.alloc(8)
      size.writeBigUInt64BE(BigInt(part.length))
      hash.update(size).update(part)
    }
  }
  return hash.digest('hex')
}

// 安装提交包含 release.json，提交号只能在打包后另行签名。原插件及其签名格式保持不变。
function record(version: string, commit: string, contentHash: string) {
  if (
    typeof commit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    typeof contentHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(contentHash) ||
    typeof version !== 'string' ||
    !/^(0|[1-9]\d{0,7})(\.(0|[1-9]\d{0,7})){2}$/.test(version)
  )
    throw Error('Git 安装信息格式无效。')
  return {
    format: 1,
    plugin: 'cnwinds.device-bridge',
    repository: officialRepo,
    version,
    commit,
    contentHash
  }
}

export function describeGitInstall(data: Map<string, Buffer>, commit: string) {
  return record(verifyRelease(data), commit, orcaHash(data))
}

export function verifyGitInstall(proof: Buffer, version: string, expectedHash?: string) {
  if (!Buffer.isBuffer(proof) || !proof.length || proof.length > proofLimit)
    throw Error('缺少 Git 安装信息。')
  const parsed = JSON.parse(proof.toString('utf8'))
  const body = record(version, parsed.commit, parsed.contentHash)
  verifySignedRecord(proof, body)
  if (expectedHash !== undefined && expectedHash !== body.contentHash)
    throw Error('Git 安装信息与中心签名包不符。')
  return body
}
