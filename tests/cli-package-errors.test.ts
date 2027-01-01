import { test, type TestContext } from 'node:test'
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { chmod, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import {
  entryOf,
  installRelease,
  packageURL,
  platform,
  validateRelease,
  type InstallOptions
} from '../src/cli/packages.ts'
import type { CliRelease } from '../src/cli/feed.ts'
import { RuntimeError } from '../src/core/runtime-io.ts'

const payload = Buffer.from('package-payload')
const archive = gzipSync(payload)
const pkgOf = (os: string) =>
  'opencode-' + os.replace('win32-', 'windows-') + (os.endsWith('x64') ? '-baseline' : '')
const entry = 'bin/opencode' + (platform.startsWith('win32-') ? '.exe' : '')
function makeRelease(over: Partial<CliRelease> = {}): CliRelease {
  return {
    id: 'opencode',
    channel: 'stable',
    version: '9.9.9',
    platform,
    pkg: pkgOf(platform),
    integrity: 'sha512-' + createHash('sha512').update(archive).digest('base64'),
    size: archive.length,
    files: [
      {
        path: entry,
        offset: 0,
        size: payload.length,
        sha256: createHash('sha256').update(payload).digest('hex')
      }
    ],
    ...over
  }
}
async function tempRoot(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'cli-package-errors-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }))
  return dir
}
function options(root: string, over: Partial<InstallOptions> = {}): InstallOptions {
  return {
    root,
    signal: new AbortController().signal,
    report: () => {},
    probe: async () => {},
    download: async (_url, _integrity, destination, _signal, progress) => {
      await writeFile(destination, archive, { flag: 'wx' })
      progress(archive.length, archive.length)
    },
    ...over
  }
}

test('安装包完整流程成功且不残留临时目录', async (t) => {
  const root = await tempRoot(t)
  const release = makeRelease()
  const binary = join(
    root,
    release.id + '-' + release.version + '-' + release.platform,
    entryOf(release)
  )
  let url = ''
  const result = await installRelease(release, {
    ...options(root),
    download: async (target, integrity, destination, _signal, progress) => {
      url = target
      assert.equal(integrity, release.integrity)
      await writeFile(destination, archive, { flag: 'wx' })
      progress(archive.length, archive.length)
    },
    probe: async (file) => assert.equal(file, binary)
  })
  assert.equal(result, binary)
  assert.equal(url, packageURL(release))
  assert.deepEqual(await readFile(binary), payload)
  assert.ok(!(await readdir(root)).some((name) => name.startsWith('.install-')))
})

test('清单、平台与离线检查错误带固定阶段和原因', async (t) => {
  const root = await tempRoot(t)
  const release = makeRelease()
  assert.throws(
    () => validateRelease({ ...release, pkg: 'opencode-ai' }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.deepEqual(error.details, {
        runtimeStep: 'package_validate',
        runtimeReason: 'source'
      })
      assert.match(error.message, /来源不匹配/)
      return true
    }
  )
  const foreignPlatform = platform === 'linux-x64' ? 'linux-arm64' : 'linux-x64'
  const foreign = makeRelease({
    platform: foreignPlatform,
    pkg: pkgOf(foreignPlatform),
    files: [{ ...release.files[0], path: 'bin/opencode' }]
  })
  await assert.rejects(installRelease(foreign, options(root)), (error: unknown) => {
    assert.ok(error instanceof RuntimeError)
    assert.deepEqual(error.details, {
      runtimeStep: 'package_validate',
      runtimeReason: 'platform'
    })
    assert.match(error.message, /系统架构与 CLI 不符/)
    return true
  })
  await assert.rejects(
    installRelease(release, { ...options(root), offline: true }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.deepEqual(error.details, {
        runtimeStep: 'package_check',
        runtimeReason: 'offline'
      })
      assert.match(error.message, /尚未安装兼容版本/)
      return true
    }
  )
})

test('安装阶段错误带固定文案、阶段和安全系统码，不泄露底层文本', async (t) => {
  const root = await tempRoot(t)
  const release = makeRelease()
  await assert.rejects(
    installRelease(release, {
      ...options(root),
      download: async () => {
        throw Object.assign(new Error('DO_NOT_LEAK /private/path'), { code: 'ENOSPC' })
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.deepEqual(error.details, {
        runtimeStep: 'package_download',
        runtimeReason: 'download',
        systemCode: 'ENOSPC'
      })
      assert.match(error.message, /下载 CLI 安装包失败.*ENOSPC/)
      assert.ok(!error.message.includes('DO_NOT_LEAK'))
      assert.ok(!error.message.includes('private'))
      return true
    }
  )
  await assert.rejects(
    installRelease(release, {
      ...options(root),
      download: async () => {
        throw Object.assign(new Error('DO_NOT_LEAK'), { code: 'EUNKNOWN_PRIVATE' })
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.deepEqual(error.details, {
        runtimeStep: 'package_download',
        runtimeReason: 'download'
      })
      assert.ok(!error.message.includes('EUNKNOWN_PRIVATE'))
      assert.ok(!error.message.includes('DO_NOT_LEAK'))
      return true
    }
  )
  await assert.rejects(
    installRelease(release, {
      ...options(root),
      download: async () => {
        throw new RuntimeError('安装包下载中断，请检查网络后重试。', {
          runtimeStep: 'download_receive',
          runtimeReason: 'network',
          systemCode: 'ECONNRESET'
        })
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.deepEqual(error.details, {
        runtimeStep: 'download_receive',
        runtimeReason: 'network',
        systemCode: 'ECONNRESET'
      })
      assert.match(error.message, /下载中断/)
      return true
    }
  )
  await assert.rejects(
    installRelease(release, {
      ...options(root),
      download: async (_url, _integrity, destination, _signal, progress) => {
        await writeFile(destination, Buffer.alloc(archive.length), { flag: 'wx' })
        progress(archive.length, archive.length)
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.equal(error.details.runtimeStep, 'package_extract')
      assert.equal(error.details.runtimeReason, 'extract')
      assert.equal(error.details.systemCode, 'Z_DATA_ERROR')
      assert.match(error.message, /解压 CLI 安装包失败.*Z_DATA_ERROR/)
      return true
    }
  )
})

test('探测失败保留安全固定文案和系统码，不透传私有文本', async (t) => {
  const root = await tempRoot(t)
  const release = makeRelease()
  await assert.rejects(
    installRelease(release, {
      ...options(root),
      probe: async () => {
        throw new RuntimeError('启动自检失败。')
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.deepEqual(error.details, {
        runtimeStep: 'package_probe',
        runtimeReason: 'probe'
      })
      assert.equal(error.message, '启动自检失败。')
      return true
    }
  )
  await assert.rejects(
    installRelease(release, {
      ...options(root),
      probe: async () => {
        throw Error('中文私有数据 DO_NOT_LEAK')
      }
    }),
    { message: 'CLI 启动自检失败。' }
  )
  await assert.rejects(
    installRelease(release, {
      ...options(root),
      probe: async () => {
        throw Object.assign(new Error('DO_NOT_LEAK /private/path'), { code: 'EACCES' })
      }
    }),
    (error: unknown) => {
      assert.ok(error instanceof RuntimeError)
      assert.deepEqual(error.details, {
        runtimeStep: 'package_probe',
        runtimeReason: 'probe',
        systemCode: 'EACCES'
      })
      assert.match(error.message, /CLI 启动自检失败.*EACCES/)
      assert.ok(!error.message.includes('DO_NOT_LEAK'))
      assert.ok(!error.message.includes('private'))
      return true
    }
  )
})

test(
  '安装临时目录清理失败不会盖住首个错误',
  { skip: process.platform !== 'win32' && process.getuid?.() === 0 },
  async (t) => {
    const root = await tempRoot(t)
    const release = makeRelease()
    let child: ChildProcess | undefined
    try {
      await assert.rejects(
        installRelease(release, {
          ...options(root),
          download: async (_url, _integrity, destination) => {
            const dir = dirname(destination)
            if (process.platform === 'win32') {
              child = spawn(process.execPath, ['-e', 'console.log("READY");setTimeout(()=>{},30000)'], {
                cwd: dir,
                stdio: ['ignore', 'pipe', 'ignore']
              })
              await new Promise<void>((resolve, reject) => {
                let out = ''
                child!.stdout?.on('data', (chunk) => {
                  out += chunk
                  if (out.includes('READY')) resolve()
                })
                child!.on('error', reject)
                child!.on('exit', () => reject(Error('锁定目录的进程提前退出。')))
              })
            } else {
              await chmod(root, 0o500)
            }
            throw Object.assign(new Error('DO_NOT_LEAK'), { code: 'ENOSPC' })
          }
        }),
        (error: unknown) => {
          assert.ok(error instanceof RuntimeError)
          assert.deepEqual(error.details, {
            runtimeStep: 'package_download',
            runtimeReason: 'download',
            systemCode: 'ENOSPC'
          })
          assert.match(error.message, /下载 CLI 安装包失败.*ENOSPC/)
          assert.ok(!error.message.includes('清理安装临时目录失败'))
          assert.ok(!error.message.includes('DO_NOT_LEAK'))
          return true
        }
      )
    } finally {
      if (child) {
        const exited = once(child, 'exit')
        child.kill()
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))])
      }
      if (process.platform !== 'win32') await chmod(root, 0o700)
    }
  }
)
