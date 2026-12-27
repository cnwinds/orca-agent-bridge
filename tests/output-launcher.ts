import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

// 源码测试没有构建时嵌入的哈希，独立构建本次测试使用的启动器。
let built: { source: string; digest: string } | undefined
let folder: string | undefined
after(async () => {
  if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})
export function outputLauncher() {
  if (process.platform !== 'win32') return
  if (!built) {
    folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-capture-test-')))
    const source = join(folder, 'bridge.exe')
    execFileSync(
      'go',
      [
        'build',
        '-trimpath',
        '-buildvcs=false',
        '-ldflags=-s -w',
        '-o',
        source,
        './launcher/main.go',
        './launcher/capture.go',
        './launcher/image.go'
      ],
      { windowsHide: true, env: { ...process.env, CGO_ENABLED: '0', GOTOOLCHAIN: 'local' } }
    )
    built = { source, digest: createHash('sha256').update(readFileSync(source)).digest('hex') }
  }
  return built
}
