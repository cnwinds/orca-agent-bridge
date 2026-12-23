import { build } from 'esbuild'
import { copyFile, cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await realpath(fileURLToPath(new URL('..', import.meta.url)))
const dist = join(root, 'dist')
const plugin = join(dist, 'device-bridge')
const verify = join(root, '.orca', 'verify')
const source = join(root, 'src')

// 仅重建本项目的两个生成目录。保留 dist 内其他产物以及 .orca 内的本机 SDK。
for (const dir of [plugin, verify]) {
  await mkdir(dir, { recursive: true })
  if ((await realpath(dir)) !== dir) throw new Error('生成目录存在链接，已停止构建。')
  await rm(dir, { recursive: true, force: true })
}

await build({
  absWorkingDir: root,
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
const licenses = []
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
