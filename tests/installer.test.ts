import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { build } from 'esbuild'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { fixture } from './release-fixture.ts'
import { files } from '../src/update/release.ts'

// 只在内存编译测试用的安装函数，使用临时公钥与模拟 CLI，真正的安装入口和个人配置均不调用。
type Package = Map<string, Buffer>
type Command = 'list' | 'update'
type TestInstall = (
  data: Package,
  current: string,
  idle: () => boolean,
  profile: string,
  cli: (cmd: Command) => Promise<Record<string, unknown>>,
  rename?: (from: string, to: string) => void
) => Promise<void>
const release = fixture()
async function compile(): Promise<TestInstall> {
  const bundle = await build({
    stdin: {
      contents:
        readFileSync(new URL('../src/update/installer.ts', import.meta.url), 'utf8') +
        '\nexport {install}',
      loader: 'ts',
      resolveDir: join(import.meta.dirname, '../src/update')
    },
    platform: 'node',
    format: 'esm',
    bundle: true,
    write: false,
    plugins: [
      {
        name: 'test-key',
        setup(b) {
          b.onResolve({ filter: /platform\.ts$/ }, () => ({
            path: new URL('../src/core/platform.ts', import.meta.url).href,
            external: true
          }))
          b.onLoad({ filter: /[\\/]update[\\/]release\.ts$/ }, ({ path }) => ({
            loader: 'ts',
            contents: readFileSync(path, 'utf8').replace(
              /const releaseKey = '[^']+'/,
              "const releaseKey = '" + release.publicKey + "'"
            )
          }))
        }
      }
    ]
  })
  const code = Buffer.from(bundle.outputFiles[0].contents).toString('base64')
  return (await import('data:text/javascript;base64,' + code)).install
}
const compiled = compile()
function writeRelease(root: string, bytes: Package) {
  for (const [name, data] of bytes) {
    const f = join(root, name)
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, data, { flag: 'wx' })
  }
}
function check(root: string, data: Package) {
  for (const file of files) assert.deepEqual(readFileSync(join(root, file)), data.get(file))
}
async function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-update-test-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }))
  const profile = join(base, 'profile')
  const hash = 'a'.repeat(64)
  const current = join(profile, 'plugins', 'local.device-bridge', hash)
  const source = join(base, '安装 来源', 'device-bridge')
  const old = release.signed('0.6.0'),
    next = release.signed('0.7.0')
  writeRelease(current, old)
  writeRelease(source, old)
  const entry = {
    pluginKey: 'local.device-bridge',
    version: '0.6.0',
    status: 'running',
    source: { kind: 'local-path', reference: source, contentHash: hash }
  }
  const calls: Command[] = []
  const update = await compiled
  const run = (
    opts: {
      before?: (command: Command) => void
      idle?: () => boolean
      bytes?: Package
      dir?: string
      rename?: (from: string, to: string) => void
    } = {}
  ) =>
    update(
      opts.bytes ?? next,
      opts.dir ?? current,
      opts.idle ?? (() => true),
      profile,
      async (command) => {
        calls.push(command)
        opts.before?.(command)
        if (command === 'list') return { plugins: [entry] }
        check(source, next)
        return { pluginKey: entry.pluginKey, version: '0.7.0', status: 'updated' }
      },
      opts.rename
    )
  const backups = () =>
    readdirSync(dirname(source))
      .filter((x) => x.startsWith('.orca-device-bridge-'))
      .map((x) => join(dirname(source), x, 'previous'))
  return { run, base, current, source, old, next, entry, calls, backups }
}

test('同来源签名升级仅替换对应文件夹，保留原副本，不改已装目录', async (t) => {
  const f = await setup(t)
  await f.run()
  assert.deepEqual(f.calls, ['list', 'list', 'update'])
  check(f.current, f.old)
  check(f.source, f.next)
  assert.equal(f.backups().length, 1)
  check(f.backups()[0], f.old)
})
test('暂时占用时重试正向和回滚换名，保留原副本', async (t) => {
  const f = await setup(t)
  const seen = new Set<string>()
  await assert.rejects(
    f.run({
      rename(from, to) {
        const direction = from + ' => ' + to
        if (!seen.has(direction)) {
          seen.add(direction)
          throw Object.assign(Error('locked'), {
            code: seen.size === 2 ? 'EPERM' : seen.size === 3 ? 'EBUSY' : 'EACCES'
          })
        }
        renameSync(from, to)
      },
      before(cmd) {
        if (cmd === 'update') throw Error('批准')
      }
    }),
    /批准/
  )
  assert.equal(seen.size, 4)
  check(f.source, f.old)
  assert.equal(f.backups().length, 0)
})
test('重试换名时若出现新目录，拒绝覆盖并提示原副本位置', async (t) => {
  const f = await setup(t)
  const added = join(f.source, 'other.txt')
  await assert.rejects(
    f.run({
      rename(from, to) {
        if (to === f.source) {
          mkdirSync(f.source)
          writeFileSync(added, 'keep')
          throw Object.assign(Error('locked'), { code: 'EPERM' })
        }
        renameSync(from, to)
      }
    }),
    /原副本/
  )
  assert.equal(readFileSync(added, 'utf8'), 'keep')
  check(f.backups()[0], f.old)
  assert.ok(!f.calls.includes('update'))
})
test('等待宿主查询时外部覆盖输入，仍以验签时的快照为准', async (t) => {
  const f = await setup(t)
  const submitted = release.signed('0.7.0')
  await f.run({
    bytes: submitted,
    before: () => {
      submitted.get('worker.mjs')!.fill(0)
    }
  })
  check(f.source, f.next)
})
test('拒绝同版、回退、篡改、新旧副本不一致和未知目录', async (t) => {
  const f = await setup(t)
  const corrupt = release.signed('0.8.0')
  corrupt.set('worker.mjs', Buffer.from('changed'))
  for (const bytes of [f.old, release.signed('0.5.1'), corrupt]) await assert.rejects(f.run({ bytes }))
  await assert.rejects(f.run({ dir: f.source }))
  assert.equal(f.calls.length, 0)
  writeFileSync(join(f.source, 'worker.mjs'), '用户修改')
  await assert.rejects(f.run(), /来源/)
  assert.equal(readFileSync(join(f.source, 'worker.mjs'), 'utf8'), '用户修改')
  assert.ok(!f.calls.includes('update'))
  assert.equal(f.backups().length, 0)
})
test('拒绝缺失来源、其他插件、非本机安装和宿主目录内的来源', async (t) => {
  const f = await setup(t)
  for (const reference of [join(f.base, '不存在'), f.current]) {
    f.entry.source.reference = reference
    await assert.rejects(f.run(), /来源/)
  }
  f.entry.source.reference = f.source
  f.entry.status = 'disabled'
  await assert.rejects(f.run(), /来源/)
  f.entry.status = 'running'
  f.entry.source.kind = 'git'
  await assert.rejects(f.run(), /来源/)
  f.entry.source.kind = 'local-path'
  f.entry.pluginKey = 'local.other'
  await assert.rejects(f.run(), /来源/)
  f.entry.pluginKey = 'local.device-bridge'
  f.entry.source.contentHash = 'b'.repeat(64)
  await assert.rejects(f.run(), /来源/)
  assert.ok(!f.calls.includes('update'))
  check(f.source, f.old)
})
test('原目录有额外文件、文件硬链接或目录链接时拒绝替换', async (t) => {
  const f = await setup(t)
  const link = join(f.base, '外部链接')
  symlinkSync(f.source, link, 'junction')
  f.entry.source.reference = link
  await assert.rejects(f.run(), /来源/)
  f.entry.source.reference = f.source
  const other = join(f.source, 'extra.txt')
  writeFileSync(other, 'other')
  await assert.rejects(f.run(), /来源/)
  assert.equal(readFileSync(other, 'utf8'), 'other')
  rmSync(other)
  linkSync(join(f.source, 'worker.mjs'), join(f.base, 'other-copy'))
  await assert.rejects(f.run(), /来源/)
  assert.ok(!f.calls.includes('update'))
  check(f.source, f.old)
})
test('CLI 重新检查来源时发生变化或临近更新开始工作会暂停，原目录不变', async (t) => {
  const f = await setup(t)
  await assert.rejects(
    f.run({
      before: () => {
        if (f.calls.length === 2) f.entry.source.reference = f.current
      }
    }),
    /来源/
  )
  f.entry.source.reference = f.source
  let idleChecks = 0
  await assert.rejects(f.run({ idle: () => ++idleChecks < 4 }), /暂停/)
  assert.ok(!f.calls.includes('update'))
  assert.equal(f.backups().length, 0)
  check(f.source, f.old)
})
test('Orca 不允许更新时回退，保留其他程序在失败时写入的新文件', async (t) => {
  const f = await setup(t)
  await assert.rejects(
    f.run({
      before: (cmd) => {
        if (cmd === 'update') throw Error('批准')
      }
    }),
    /批准/
  )
  assert.equal(f.calls.filter((c) => c === 'update').length, 1)
  check(f.source, f.old)
  assert.equal(f.backups().length, 0)
  const extra = join(f.source, 'user.txt')
  await assert.rejects(
    f.run({
      before: (cmd) => {
        if (cmd !== 'update') return
        writeFileSync(extra, 'other')
        throw Error('失败')
      }
    }),
    /原副本/
  )
  assert.ok(existsSync(extra))
  check(f.backups()[0], f.old)
  check(f.source, f.next)
})
