import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { describeRelease, files, readRelease, releaseKey, verifyRelease } from '../src/update/release.ts'
import { copyFile, cp, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)))
const dist = join(root, 'dist')
const plugin = join(dist, 'device-bridge')
const verify = join(root, '.orca', 'verify')
const source = join(root, 'src')

// 正式构建开始前检查本机已有的签名密钥，避免缺失密钥时覆盖上一次发布包。
async function signingKey() {
  const path = join(root, '.orca', 'signing', 'release.pem')
  const info = await lstat(path).catch(() => null)
  if (
    !info?.isFile() ||
    info.nlink !== 1 ||
    info.size > 4096 ||
    (await realpath(path)) !== path ||
    (process.platform !== 'win32' && (info.mode & 0o077) !== 0)
  )
    throw Error('本机发布密钥缺失或权限不符合要求。')
  const key = createPrivateKey(await readFile(path))
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64') !== releaseKey
  )
    throw Error('发布密钥与插件公钥不匹配。')
  return key
}
const signing = process.env.ORCA_SIGN_RELEASE === '1' ? await signingKey() : undefined

// 仅重建本项目的两个生成目录。保留 dist 内其他产物以及 .orca 内的本机 SDK。
for (const dir of [plugin, verify]) {
  await mkdir(dir, { recursive: true })
  if ((await realpath(dir)) !== dir) throw new Error('生成目录存在链接，已停止构建。')
  await rm(dir, { recursive: true, force: true })
}

// 启动器只依赖 Go 标准库。开发构建默认只带本机版本，跨平台发布时生成全部目标。
const allPlatforms = !!signing || process.env.ORCA_ALL_PLATFORMS === '1'
const platforms = allPlatforms ? ['win32', 'darwin', 'linux'] : [process.platform]
const architectures = allPlatforms ? ['x64', 'arm64'] : [process.arch]
const hashes = {}
await mkdir(join(plugin, 'launchers'), { recursive: true })
for (const os of platforms)
  for (const arch of architectures) {
    const name = os + '-' + arch + (os === 'win32' ? '.exe' : '')
    const dest = join(plugin, 'launchers', name)
    execFileSync(
      'go',
      ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', dest, './launcher/main.go'],
      {
        cwd: root,
        windowsHide: true,
        stdio: 'inherit',
        env: {
          ...process.env,
          GOOS: os === 'win32' ? 'windows' : os,
          GOARCH: arch === 'x64' ? 'amd64' : arch,
          CGO_ENABLED: '0',
          GOTOOLCHAIN: 'local'
        }
      }
    )
    hashes[name] = createHash('sha256')
      .update(await readFile(dest))
      .digest('hex')
  }
await build({
  absWorkingDir: root,
  define: { __BRIDGE_LAUNCHER_HASHES__: JSON.stringify(hashes) },
  entryPoints: { 'device-bridge/worker': 'src/worker.ts', headless: 'scripts/headless.ts' },
  outdir: dist,
  outExtension: { '.js': '.mjs' },
  platform: 'node',
  target: 'node22',
  bundle: true,
  format: 'esm',
  minify: true,
  // 依赖中的 CommonJS 模块需要加载 Node 内置模块。
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
  }
})

const manifest = JSON.parse(await readFile(join(root, 'orca-plugin.json'), 'utf8'))
manifest.main = 'worker.mjs'
await writeFile(join(plugin, 'orca-plugin.json'), JSON.stringify(manifest, null, 2) + '\n')
await mkdir(join(plugin, 'src'), { recursive: true })
for (const file of ['panel.tsx', 'protocol.ts']) {
  await copyFile(join(source, file), join(plugin, 'src', file))
}

// Node 依赖已打包进两个发布入口，将相应许可文本一并提供。
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'))
const goRoot = execFileSync('go', ['env', 'GOROOT'], { encoding: 'utf8', windowsHide: true }).trim()
const licenses = [
  'Go runtime and standard library\n' + (await readFile(join(goRoot, 'LICENSE'), 'utf8'))
]
for (const [path, info] of Object.entries(lock.packages)) {
  if (!path || info.dev) continue
  if (!path.startsWith('node_modules/') || path.includes('..')) throw Error('无法确定依赖目录')
  const name = path.split('node_modules/').pop()
  const file = join(root, path, name === 'tslib' ? 'LICENSE.txt' : 'LICENSE')
  licenses.push(
    name + ' ' + info.version + ' · ' + info.license + '\n' + (await readFile(file, 'utf8')).trim()
  )
}
await writeFile(join(plugin, 'THIRD-PARTY-NOTICES.txt'), licenses.join('\n\n') + '\n')
await copyFile(join(root, 'README.md'), join(dist, 'README.md'))

if (signing) {
  const data = new Map()
  for (const path of files)
    if (path !== 'release.json') data.set(path, await readFile(join(plugin, path)))
  const body = describeRelease(data)
  const signature = sign(null, Buffer.from(JSON.stringify(body)), signing).toString('base64')
  const record = Buffer.from(JSON.stringify({ ...body, signature }) + '\n')
  data.set('release.json', record)
  verifyRelease(data)
  await writeFile(join(plugin, 'release.json'), record, { flag: 'wx' })
  readRelease(plugin)
  console.log('已签名并核验个人设备桥正式包', body.version)
}

// 验收使用同一份发布文件。场景与测试不随插件分发。
await cp(plugin, verify, { recursive: true })
for (const file of ['panel.check.ts', 'panel.test.tsx']) {
  await copyFile(join(source, file), join(verify, 'src', file))
}
const workerTest = await readFile(join(source, 'worker.test.ts'), 'utf8')
await writeFile(
  join(verify, 'worker.test.ts'),
  workerTest.replace("from './worker'", "from './worker.mjs'")
)
