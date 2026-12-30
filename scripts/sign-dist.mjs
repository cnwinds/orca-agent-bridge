// CI 只在独立 Node 进程里接收私钥。这里不运行依赖脚本、Git 或构建工具。
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { describeRelease, files, readRelease, releaseKey, verifyRelease } from '../src/update/release.ts'
import { describeGitInstall, proofFile, verifyGitInstall } from '../src/update/git.ts'

export function checkedKey(pem) {
  const key = createPrivateKey(pem)
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64') !== releaseKey
  )
    throw Error('发布密钥与插件公钥不匹配。')
  return key
}

export async function signDist(plugin, key) {
  const data = new Map()
  for (const path of files)
    if (path !== 'release.json') data.set(path, await readFile(join(plugin, path)))
  const body = describeRelease(data)
  const signature = sign(null, Buffer.from(JSON.stringify(body)), key).toString('base64')
  const record = Buffer.from(JSON.stringify({ ...body, signature }) + '\n')
  data.set('release.json', record)
  verifyRelease(data)
  await writeFile(join(plugin, 'release.json'), record, { flag: 'wx' })
  readRelease(plugin)
  console.log('已签名并核验个人设备桥正式包', body.version)
}

export function signGitInstall(data, commit, key) {
  const body = describeGitInstall(data, commit)
  const signature = sign(null, Buffer.from(JSON.stringify(body)), key).toString('base64')
  const bytes = Buffer.from(JSON.stringify({ ...body, signature }) + '\n')
  verifyGitInstall(bytes, body.version, body.contentHash)
  return bytes
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const pem = process.env.ORCA_RELEASE_KEY
  delete process.env.ORCA_RELEASE_KEY
  if (!pem) throw Error('缺少 ORCA_RELEASE_KEY')
  const key = checkedKey(pem)
  const plugin = resolve(import.meta.dirname, '../dist/device-bridge')
  if (process.argv[2] === '--git-install') {
    const proof = signGitInstall(readRelease(plugin), process.env.INSTALL_COMMIT, key)
    await writeFile(join(plugin, '..', proofFile), proof, { flag: 'wx' })
  } else if (process.argv[2] === '--verify-existing') verifyRelease(readRelease(plugin))
  else await signDist(plugin, key)
}
