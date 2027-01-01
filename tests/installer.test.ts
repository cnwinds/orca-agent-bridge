import { createHash } from 'node:crypto'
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
import { upgradeCenter } from '../src/control/upgrade.ts'

// 只在内存编译测试用的安装函数，使用临时公钥与模拟 CLI，真正的安装入口和个人配置均不调用。
type Package = Map<string, Buffer>
type Command = 'list' | 'install' | 'git'
type TestInstall = (
  data: Package,
  current: string,
  idle: () => boolean,
  profile: string,
  cli: (cmd: Command, target?: string, approval?: string) => Promise<Record<string, unknown>>,
  rename?: (from: string, to: string) => void,
  git?: { version: string; hash: string; proof: Buffer },
  switchFromGit?: boolean
) => Promise<void>
const release = fixture()
type Inspect = (
  target: string,
  profile: string,
  list: Record<string, unknown>
) => Promise<{ newer: boolean; source: string }>
type Prepare = (
  directory: string,
  profile: string,
  cli: Parameters<TestInstall>[4],
  proof: (version: string, hash: string) => Promise<Buffer>
) => Promise<Parameters<typeof upgradeCenter>[0]>
async function compile(): Promise<{
  install: TestInstall
  inspectSource: Inspect
  prepareUpgrade: Prepare
}> {
  const bundle = await build({
    stdin: {
      contents:
        readFileSync(new URL('../src/update/installer.ts', import.meta.url), 'utf8') +
        '\nexport {install,inspectSource,prepareUpgrade}',
      loader: 'ts',
      resolveDir: join(import.meta.dirname, '../src/update')
    },
    platform: 'node',
    define: { __BRIDGE_VERSION__: '"0.7.0"' },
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
  return import('data:text/javascript;base64,' + code)
}
const bundle = compile()
const compiled = bundle.then((m) => m.install)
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
  const hash = installedHash(release.signed('0.6.0'))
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
      async (command, target, approval) => {
        calls.push(command)
        opts.before?.(command)
        if (command === 'list') return { plugins: [entry] }
        assert.equal(target, source)
        assert.equal(approval, undefined)
        check(source, next)
        return {
          pluginKey: entry.pluginKey,
          version: '0.7.0',
          contentHash: installedHash(next),
          approval: 'kept',
          resolvedCommit: null
        }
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
  assert.deepEqual(f.calls, ['list', 'list', 'install'])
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
        if (cmd === 'install') throw Error('批准')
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
  assert.ok(!f.calls.includes('install'))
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
  assert.ok(!f.calls.includes('install'))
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
  await assert.rejects(f.run(), { details: { updateStep: 'copies' } })
  f.entry.pluginKey = 'local.device-bridge'
  f.entry.source.contentHash = 'b'.repeat(64)
  await assert.rejects(f.run(), /来源/)
  assert.ok(!f.calls.includes('install'))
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
  assert.ok(!f.calls.includes('install'))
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
  assert.ok(!f.calls.includes('install'))
  assert.equal(f.backups().length, 0)
  check(f.source, f.old)
})
test('Orca 不允许更新时回退，保留其他程序在失败时写入的新文件', async (t) => {
  const f = await setup(t)
  await assert.rejects(
    f.run({
      before: (cmd) => {
        if (cmd === 'install') throw Error('批准')
      }
    }),
    /批准/
  )
  assert.equal(f.calls.filter((c) => c === 'install').length, 1)
  check(f.source, f.old)
  assert.equal(f.backups().length, 0)
  const extra = join(f.source, 'user.txt')
  await assert.rejects(
    f.run({
      before: (cmd) => {
        if (cmd !== 'install') return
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

// 临时发布签名每次不同，目录名按宿主计算内容摘要。
function installedHash(data: Package) {
  const hash = createHash('sha256').update('orca-plugin-tree-v1\0')
  for (const name of [...data.keys()].sort()) {
    for (const buf of [Buffer.from(name), data.get(name)!]) {
      const length = Buffer.alloc(8)
      length.writeUInt32BE(buf.length, 4)
      hash.update(length).update(buf)
    }
  }
  return hash.digest('hex')
}

async function gitSetup(t: TestContext) {
  const f = await setup(t)
  const pluginKey = 'cnwinds.device-bridge'
  const url = 'https://github.com/cnwinds/orca-agent-bridge'
  const hash = installedHash(f.old)
  const profile = join(f.base, 'profile')
  const current = join(profile, 'plugins', pluginKey, hash)
  writeRelease(current, f.old)
  const source = { kind: 'git', reference: url, url, resolvedCommit: 'd'.repeat(40), contentHash: hash }
  const entry = {
    pluginKey,
    version: '0.6.0',
    status: 'running',
    isDev: false,
    needsReconsent: false,
    source
  }
  const receipt = {
    pluginKey,
    version: '0.7.0',
    contentHash: installedHash(f.next),
    resolvedCommit: 'a'.repeat(40),
    approval: 'kept'
  }
  const calls: string[] = []
  const opts = {
    idle: true,
    plugins: [entry],
    failure: undefined as undefined | Error,
    before: (_cmd: string) => {}
  }
  const spec = { version: receipt.version, hash: receipt.contentHash, proof: release.proof(f.next) }
  const run = async (input = spec, data: Package = new Map()) =>
    (await compiled)(
      data,
      current,
      () => opts.idle,
      profile,
      async (cmd, target, approval) => {
        calls.push(cmd)
        opts.before(cmd)
        assert.equal(approval, undefined)
        if (cmd === 'list') return { plugins: opts.plugins }
        assert.equal(cmd, 'git')
        assert.equal(target, url + '#' + 'a'.repeat(40))
        if (opts.failure) throw opts.failure
        return receipt
      },
      undefined,
      input
    )
  return { ...f, run, profile, current, source, entry, receipt, opts, calls, url, spec }
}

for (const git of [true, false]) {
  test('中心升级在宿主安装前最后核对保护状态并保留来源 ' + (git ? 'Git' : '目录'), async (t) => {
    const f = git ? await gitSetup(t) : await setup(t)
    const directory = join(f.base, 'new')
    writeRelease(directory, f.next)
    const profile = join(f.base, 'profile')
    const events: string[] = []
    const prepare = (await bundle).prepareUpgrade
    const plan = await prepare(
      directory,
      profile,
      async (cmd, target) => {
        if (cmd === 'list') return { plugins: [f.entry] }
        events.push(cmd)
        assert.equal(cmd, git ? 'git' : 'install')
        assert.equal(target, git ? f.entry.source.reference + '#' + 'a'.repeat(40) : f.source)
        return {
          pluginKey: f.entry.pluginKey,
          version: '0.7.0',
          contentHash: installedHash(f.next),
          approval: 'kept',
          resolvedCommit: git ? 'a'.repeat(40) : null
        }
      },
      async () => release.proof(f.next)
    )
    const run = (allow: boolean) =>
      upgradeCenter(
        plan,
        async (args) => {
          events.push(args[1])
          if (args[1] === 'seal' && !allow) throw Error('lost')
          return { version: '0.6.0', draining: true, busy: 0, localBusy: false }
        },
        async () => {}
      )
    await assert.rejects(run(false))
    assert.deepEqual(events.slice(-2), ['seal', 'cancel'])
    assert.ok(!events.includes('git') && !events.includes('install'))
    if (typeof f.source === 'string') check(f.source, f.old)
    events.length = 0
    await run(true)
    assert.deepEqual(events, ['begin', 'begin', 'begin', 'begin', 'seal', git ? 'git' : 'install'])
    if (typeof f.source === 'string') check(f.source, f.next)
    check(f.current, f.old)
  })
}

async function migrationSetup(t: TestContext) {
  const f = await gitSetup(t)
  const { profile, current, url, entry, source, calls } = f
  const receipt = { ...f.receipt, resolvedCommit: null, approval: 'approved' }
  const opts = {
    idle: true,
    plugins: [entry],
    path: '',
    onPrompt: (_detail: Record<string, unknown>) => {},
    command: (_cmd: string) => {}
  }
  const run = async (fromCenter = false, data = f.next) =>
    (await compiled)(
      data,
      current,
      () => opts.idle,
      profile,
      async (cmd, target, approval) => {
        calls.push(approval ? 'approve' : cmd)
        opts.command(cmd)
        if (cmd === 'list') return { plugins: opts.plugins }
        assert.equal(cmd, 'install')
        assert.ok(target)
        assert.equal(dirname(target), profile)
        check(target, f.next)
        const fingerprint = 'ap1-' + '9'.repeat(64)
        if (approval) {
          assert.equal(approval, fingerprint)
          assert.equal(opts.path, target)
          return receipt
        }
        opts.path = target
        const detail = {
          pluginKey: entry.pluginKey,
          version: '0.7.0',
          action: 'install',
          contentIdentity: receipt.contentHash,
          isDev: false,
          source: { kind: 'local-path', path: target },
          approvalFingerprint: fingerprint,
          update: {
            fromVersion: entry.version,
            repositoryMoved: { from: url, to: target },
            growth: { capabilities: [], execution: null, contributions: [] }
          }
        }
        opts.onPrompt(detail)
        throw Object.assign(Error('private-test'), {
          code: 3,
          stdout: JSON.stringify({ error: { code: 'approval_required', data: detail } })
        })
      },
      undefined,
      undefined,
      fromCenter
    )
  return { ...f, run, profile, current, source, entry, receipt, opts, calls, url }
}

test('仅在中心指定时从 Git 自动迁移到本地目录，后续沿用同一目录', async (t) => {
  const f = await migrationSetup(t)
  await assert.rejects(f.run(), { details: { updateStep: 'source_changed' } })
  assert.deepEqual(f.calls, ['list'])
  assert.equal(f.opts.path, '')
  const info = await (await bundle).inspectSource('0.7.0', f.profile, { plugins: [f.entry] })
  assert.equal(info.source, 'git')
  await f.run(true)
  assert.deepEqual(f.calls, ['list', 'list', 'list', 'install', 'list', 'approve'])
  check(f.current, f.old)
  check(f.opts.path, f.next)
  const current = join(f.profile, 'plugins', f.entry.pluginKey, installedHash(f.next))
  writeRelease(current, f.next)
  const latest = release.signed('0.8.0')
  const folder = {
    pluginKey: f.entry.pluginKey,
    status: 'running',
    version: '0.7.0',
    source: { kind: 'local-path', reference: f.opts.path, contentHash: installedHash(f.next) }
  }
  const status = await (await bundle).inspectSource('0.8.0', f.profile, { plugins: [folder] })
  assert.equal(status.source, 'folder')
  let installs = 0
  await (
    await compiled
  )(
    latest,
    current,
    () => true,
    f.profile,
    async (cmd, path, approval) => {
      assert.equal(approval, undefined)
      if (cmd === 'list') return { plugins: [folder] }
      assert.equal(cmd, 'install')
      assert.equal(path, f.opts.path)
      check(f.opts.path, latest)
      installs++
      return { ...f.receipt, version: '0.8.0', approval: 'kept', contentHash: installedHash(latest) }
    }
  )
  assert.equal(installs, 1)
  check(current, f.next)
})

test('Git 切换前拒绝篡改、未签名、发布者不符和权限变化', async (t) => {
  const f = await migrationSetup(t)
  const corrupt = release.signed('0.7.0')
  corrupt.get('worker.mjs')!.fill(0)
  await assert.rejects(f.run(true, corrupt))
  await assert.rejects(f.run(true, f.old))
  assert.equal(f.calls.length, 0)
  for (const manifest of [{ publisher: 'other' }, { capabilities: [{ kind: 'workspace:read' }] }]) {
    await assert.rejects(f.run(true, release.signed('0.7.0', undefined, manifest)), {
      details: { updateStep: 'source_access' }
    })
  }
  writeFileSync(join(f.current, 'worker.mjs'), 'changed')
  await assert.rejects(f.run(true))
  assert.ok(f.calls.every((c) => c === 'list'))
})

test('切换来源审批严格核对本机内容、目录、版本、权限和工作机空闲状态', async (t) => {
  const f = await migrationSetup(t)
  for (const change of [
    { pluginKey: 'other' },
    { version: '1.2.3' },
    { approvalFingerprint: 'invalid' },
    { contentIdentity: 'b'.repeat(64) },
    { source: { kind: 'git', path: 'elsewhere' } }
  ]) {
    f.opts.onPrompt = (detail) => Object.assign(detail, change)
    await assert.rejects(f.run(true), (e: UpdateFault) => {
      assert.equal(e.details?.systemCode, 'APPROVAL_REQUIRED')
      assert.doesNotMatch(e.message, /private-test/)
      return true
    })
    assert.ok(!existsSync(f.opts.path))
  }
  for (const change of [
    { repositoryMoved: { from: 'other', to: '' } },
    { growth: { capabilities: [], contributions: [], execution: 'new' } },
    { growth: { capabilities: ['extra'], contributions: [], execution: null } },
    { growth: { capabilities: [], contributions: ['new'], execution: null } }
  ]) {
    f.opts.onPrompt = (detail) => {
      if (change.repositoryMoved) change.repositoryMoved.to = f.opts.path
      Object.assign(detail.update as object, change)
    }
    await assert.rejects(f.run(true), {
      details: { updateStep: 'orca_update', systemCode: 'APPROVAL_REQUIRED', exit: 3 }
    })
    assert.ok(!existsSync(f.opts.path))
  }
  f.opts.onPrompt = () => {
    f.opts.idle = false
  }
  await assert.rejects(f.run(true), /暂停/)
  f.opts.idle = true
  f.opts.onPrompt = () => {
    f.source.resolvedCommit = '1'.repeat(40)
  }
  await assert.rejects(f.run(true), { details: { updateStep: 'source_changed' } })
  assert.equal(f.calls.includes('approve'), false)
  check(f.current, f.old)
})

test('切换期间不覆盖外部文件，也不信任错误的宿主回执', async (t) => {
  const f = await migrationSetup(t)
  f.opts.onPrompt = () => writeFileSync(join(f.opts.path, 'extra'), 'keep')
  await assert.rejects(f.run(true), { details: { updateStep: 'staging_check' } })
  assert.equal(readFileSync(join(f.opts.path, 'extra'), 'utf8'), 'keep')
  assert.equal(f.calls.includes('approve'), false)
  f.opts.onPrompt = () => {}
  f.receipt.version = '0.8.0'
  await assert.rejects(f.run(true), { details: { updateStep: 'orca_confirm' } })
  check(f.current, f.old)
})

test('只读核对 Git 来源，按签名指定的提交调用一次宿主，保留原来源与权限', async (t) => {
  const f = await gitSetup(t)
  const info = await (await bundle).inspectSource('0.7.0', f.profile, { plugins: [f.entry] })
  assert.equal(info.source, 'git')
  await f.run()
  assert.deepEqual(f.calls, ['list', 'list', 'git'])
  assert.deepEqual(readdirSync(f.profile), ['plugins'])
  check(f.current, f.old)
})

test('不能替换仓库、提交、版本和内容摘要，拒绝其他签名者与完整包混入', async (t) => {
  const f = await gitSetup(t)
  for (const proof of [
    release.proof(f.next, 'b'.repeat(40), { version: '0.8.0' }),
    release.proof(f.next, 'b'.repeat(40), { repository: 'https://github.com/other/bridge' }),
    release.proof(f.next, 'b'.repeat(40), { contentHash: '0'.repeat(64) }),
    release.proof(f.next, 'latest'),
    release.proof(f.next, 'a'.repeat(40), { url: 'other' }),
    fixture().proof(f.next),
    Buffer.alloc(5000),
    Buffer.from(f.spec.proof.toString().replace('a'.repeat(40), 'b'.repeat(40)))
  ])
    await assert.rejects(f.run({ ...f.spec, proof }), { details: { updateStep: 'git_mismatch' } })
  await assert.rejects(f.run(f.spec, f.next))
  assert.deepEqual(f.calls, [])
  writeFileSync(join(f.current, 'worker.mjs'), 'changed')
  await assert.rejects(f.run())
  assert.deepEqual(f.calls, [])
})

test('拒绝混淆地址、未知仓库、需重新授权、重复安装项及来源切换', async (t) => {
  const f = await gitSetup(t)
  for (const url of [
    f.url + '.bad',
    f.url + '#other',
    'https://github.com/other/orca-agent-bridge',
    'file:///repo'
  ]) {
    f.source.reference = f.source.url = url
    await assert.rejects(f.run(), { details: { updateStep: 'git_source' } })
  }
  f.source.reference = f.source.url = f.url
  f.entry.needsReconsent = true
  await assert.rejects(f.run())
  f.entry.needsReconsent = false
  f.opts.plugins.push(f.entry)
  await assert.rejects(f.run(), { details: { updateStep: 'copies' } })
  await assert.rejects((await bundle).inspectSource('0.7.0', f.profile, { plugins: f.opts.plugins }), {
    details: { updateStep: 'copies' }
  })
  f.opts.plugins.pop()
  f.source.kind = 'local-path'
  await assert.rejects(f.run(), { details: { updateStep: 'source_changed' } })
  assert.ok(f.calls.every((c) => c === 'list'))
})

test('核对期间来源变化或开始工作时停止，不提交 Git 安装', async (t) => {
  const f = await gitSetup(t)
  f.opts.before = () => {
    if (f.calls.length === 2) f.source.resolvedCommit = '1'.repeat(40)
  }
  await assert.rejects(f.run(), { details: { updateStep: 'source_changed' } })
  f.opts.before = () => {
    f.opts.idle = false
  }
  await assert.rejects(f.run(), { details: { updateStep: 'idle' } })
  assert.ok(f.calls.every((c) => c === 'list'))
})

test('拒绝扩权、错误安装回执和未知超时结果，不自动重放 Git 下载或审批', async (t) => {
  const f = await gitSetup(t)
  for (const code of ['approval_required', 'git_auth_failed']) {
    f.opts.failure = Object.assign(Error('private-test'), {
      code: 3,
      stdout: JSON.stringify({ error: { code } })
    })
    await assert.rejects(f.run(), {
      details: { updateStep: 'git_install', systemCode: code.toUpperCase(), exit: 3 }
    })
  }
  f.opts.failure = Object.assign(Error('timeout'), { killed: true })
  await assert.rejects(f.run(), { details: { updateStep: 'git_install', systemCode: 'ETIMEDOUT' } })
  f.opts.failure = undefined
  for (const changes of [
    { version: '0.8.0' },
    { approval: 'approved' },
    { contentHash: 'b'.repeat(64) },
    { resolvedCommit: 'c'.repeat(40) }
  ]) {
    const before = { ...f.receipt }
    Object.assign(f.receipt, changes)
    await assert.rejects(f.run(), { details: { updateStep: 'orca_confirm' } })
    Object.assign(f.receipt, before)
  }
  assert.equal(f.calls.filter((c) => c === 'git').length, 7)
  check(f.current, f.old)
})

// 安装失败转为 Fault，只携带阶段和白名单系统码。按字段核对而不依赖内存编译后的类身份。
type UpdateFault = Error & { code?: unknown; details?: Record<string, unknown> }
const updateSteps = ['source_check', 'backup', 'replace', 'orca_update', 'orca_confirm', 'rollback']
async function expectUpdateFault(
  task: Promise<unknown>,
  expected: {
    code: 'UPDATE_INSTALL' | 'UPDATE_ROLLBACK'
    updateStep: string
    systemCode?: string
    failedStep?: string
  },
  forbidden: string[] = []
): Promise<UpdateFault> {
  let error: unknown
  try {
    await task
  } catch (e) {
    error = e
  }
  assert.ok(error instanceof Error, '安装失败应抛出异常')
  const fault = error as UpdateFault
  assert.equal(fault.code, expected.code)
  const details = fault.details
  assert.ok(details && typeof details === 'object' && !Array.isArray(details), '缺少故障详情')
  assert.ok(updateSteps.includes(details.updateStep as string))
  assert.equal(details.updateStep, expected.updateStep)
  if (expected.systemCode !== undefined) assert.equal(details.systemCode, expected.systemCode)
  if (expected.failedStep !== undefined) assert.equal(details.failedStep, expected.failedStep)
  for (const key of Object.keys(details))
    assert.ok(['updateStep', 'systemCode', 'failedStep', 'stage'].includes(key), '出现未授权字段')
  for (const value of Object.values(details)) {
    if (value === undefined) continue
    assert.equal(typeof value, 'string')
    assert.ok(/^[a-z0-9_]{1,32}$/i.test(value as string), '详情只能包含固定短码')
  }
  const serialized = JSON.stringify(details)
  for (const text of forbidden) {
    assert.ok(!serialized.includes(text))
    assert.ok(!fault.message.includes(text))
  }
  return fault
}

test('原安装原包缺失时报告 source_check，保留旧版本且不调用更新', async (t) => {
  const f = await setup(t)
  rmSync(f.source, { recursive: true, force: true })
  await expectUpdateFault(f.run(), { code: 'UPDATE_INSTALL', updateStep: 'source_check' }, [f.base])
  assert.ok(!f.calls.includes('install'))
  assert.equal(f.backups().length, 0)
  check(f.current, f.old)
})

test('原目录持续被占用时报告 backup 阶段和系统码，不泄漏路径', async (t) => {
  const f = await setup(t)
  const marker = join(f.base, '占用标记')
  await expectUpdateFault(
    f.run({
      rename() {
        throw Object.assign(Error('占用 ' + marker), { code: 'EBUSY' })
      }
    }),
    { code: 'UPDATE_INSTALL', updateStep: 'backup', systemCode: 'EBUSY' },
    [marker, f.base]
  )
  assert.ok(!f.calls.includes('install'))
  assert.equal(f.backups().length, 0)
  check(f.source, f.old)
  check(f.current, f.old)
})

test('新目录持续无法就位时报告 replace 阶段，回滚后旧原包仍在', async (t) => {
  const f = await setup(t)
  await expectUpdateFault(
    f.run({
      rename(from, to) {
        if (to === f.source && from.endsWith('new')) {
          throw Object.assign(Error('占用'), { code: 'EPERM' })
        }
        renameSync(from, to)
      }
    }),
    { code: 'UPDATE_INSTALL', updateStep: 'replace', systemCode: 'EPERM' }
  )
  assert.ok(!f.calls.includes('install'))
  assert.equal(f.backups().length, 0)
  check(f.source, f.old)
  check(f.current, f.old)
})

test('Orca 更新命令失败时报告 orca_update，非白名单系统码被丢弃并回退旧版', async (t) => {
  const f = await setup(t)
  const fault = await expectUpdateFault(
    f.run({
      before(cmd) {
        if (cmd === 'install') throw Object.assign(Error('批准'), { code: 'SECRET_CODE' })
      }
    }),
    { code: 'UPDATE_INSTALL', updateStep: 'orca_update' }
  )
  assert.equal(fault.details?.systemCode, undefined)
  assert.ok(!JSON.stringify(fault.details).includes('SECRET_CODE'))
  assert.ok(!fault.message.includes('SECRET_CODE'))
  assert.equal(f.calls.filter((c) => c === 'install').length, 1)
  assert.equal(f.backups().length, 0)
  check(f.source, f.old)
  check(f.current, f.old)
})

test('回滚前目录被占用时报告 rollback 和触发步骤，保留旧副本与外部文件', async (t) => {
  const f = await setup(t)
  await expectUpdateFault(
    f.run({
      before(cmd) {
        if (cmd !== 'install') return
        const stage = join(dirname(f.backups()[0]), 'new')
        mkdirSync(stage)
        writeFileSync(join(stage, 'other.txt'), 'keep')
        throw Error('失败')
      }
    }),
    { code: 'UPDATE_ROLLBACK', updateStep: 'rollback', failedStep: 'orca_update' }
  )
  assert.equal(f.calls.filter((c) => c === 'install').length, 1)
  assert.equal(f.backups().length, 1)
  check(f.backups()[0], f.old)
  assert.equal(readFileSync(join(dirname(f.backups()[0]), 'new', 'other.txt'), 'utf8'), 'keep')
  check(f.current, f.old)
})
