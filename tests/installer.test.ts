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

// 只在内存编译测试用的安装函数，使用临时公钥与模拟 CLI，真正的安装入口和个人配置均不调用。
type Package = Map<string, Buffer>
type Command = 'list' | 'update' | 'install'
type TestInstall = (
  data: Package,
  current: string,
  idle: () => boolean,
  profile: string,
  cli: (cmd: Command, target?: string) => Promise<Record<string, unknown>>,
  rename?: (from: string, to: string) => void,
  lookup?: (url: string) => Promise<unknown>
) => Promise<void>
const release = fixture()
type Inspect = (
  data: Package,
  target: string,
  profile: string,
  list: Record<string, unknown>,
  lookup: (url: string) => Promise<unknown>
) => Promise<{ newer: boolean; source: string }>
async function compile(): Promise<{ install: TestInstall; inspectSource: Inspect }> {
  const bundle = await build({
    stdin: {
      contents:
        readFileSync(new URL('../src/update/installer.ts', import.meta.url), 'utf8') +
        '\nexport {install,inspectSource}',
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

// 模拟 GitHub 标签和 Git 树。临时发布签名每次不同，目录名按宿主计算内容摘要。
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
  const key = 'cnwinds.device-bridge'
  const url = 'https://github.com/cnwinds/orca-agent-bridge'
  const api = 'https://api.github.com/repos/cnwinds/orca-agent-bridge/git/'
  const commit = 'c'.repeat(40)
  const hash = installedHash(f.old)
  const profile = join(f.base, 'profile')
  const current = join(profile, 'plugins', key, hash)
  writeRelease(current, f.old)
  const source = { kind: 'git', reference: url, url, resolvedCommit: 'd'.repeat(40), contentHash: hash }
  const entry = {
    pluginKey: key,
    version: '0.6.0',
    status: 'running',
    isDev: false,
    needsReconsent: false,
    source
  }
  const result = {
    pluginKey: key,
    version: '0.7.0',
    contentHash: installedHash(f.next),
    resolvedCommit: commit,
    approval: 'kept'
  }
  const tag = { ref: 'refs/tags/v0.7.0', object: { type: 'commit', sha: commit } }
  const blobs = [...f.next].map(([path, b]) => ({
    path,
    type: 'blob',
    size: b.length,
    sha: createHash('sha1')
      .update(Buffer.concat([Buffer.from('blob ' + b.length + '\0'), b]))
      .digest('hex'),
    mode: path.startsWith('launchers/') && !path.endsWith('.exe') ? '100755' : '100644'
  }))
  const tree = {
    sha: commit,
    truncated: false,
    tree: [...blobs, ...['src', 'launchers'].map((path) => ({ type: 'tree', path, mode: '040000' }))]
  }
  const calls: string[] = []
  const opts = {
    idle: true,
    before: (_: string) => {},
    plugins: [entry],
    run: async (data = f.next) =>
      (await compiled)(
        data,
        current,
        () => opts.idle,
        profile,
        async (command, target) => {
          calls.push(target ? command + ' ' + target : command)
          opts.before(command)
          if (command === 'list') return { plugins: opts.plugins }
          assert.equal(command, 'install')
          return result
        },
        () => assert.fail('Git 来源不得更改任何文件夹'),
        async (request) => {
          calls.push(request)
          opts.before(request)
          if (request === api + 'ref/tags/v0.7.0') return tag
          assert.equal(request, api + 'trees/' + commit + '?recursive=1')
          return tree
        }
      )
  }
  return {
    ...f,
    sourceFolder: f.source,
    current,
    opts,
    source,
    entry,
    result,
    tag,
    tree,
    blobs,
    calls,
    commit,
    api,
    url
  }
}

test('仅从原 Git 仓库安装已签名目标的精确提交，不跟随最新版本，不传审批标志', async (t) => {
  const f = await gitSetup(t)
  for (const url of [f.url, f.url + '.git']) {
    f.calls.length = 0
    f.source.reference = f.source.url = url
    await f.opts.run()
    assert.deepEqual(f.calls, [
      'list',
      f.api + 'ref/tags/v0.7.0',
      f.api + 'trees/' + f.commit + '?recursive=1',
      'list',
      'install ' + url + '#' + f.commit
    ])
  }
  check(f.current, f.old)
  check(f.sourceFolder, f.old)
  assert.equal(f.backups().length, 0)
})

test('Git 安装拒绝混淆地址、未知发布者、需重新授权的插件和无效安装信息', async (t) => {
  const f = await gitSetup(t)
  for (const url of [
    f.url + '.bad',
    f.url + '?owner=other',
    f.url + '#bad',
    'https://github.com/other/orca-agent-bridge',
    'https://github.com@example.org/cnwinds/orca-agent-bridge',
    'file:///workspace/bridge',
    f.url.toLowerCase().replace('https:', 'http:')
  ]) {
    f.source.reference = f.source.url = url
    await assert.rejects(f.opts.run(), /官方/)
  }
  f.source.reference = f.url
  await assert.rejects(f.opts.run(), /官方/)
  f.source.url = f.url
  f.entry.needsReconsent = true
  await assert.rejects(f.opts.run(), /官方/)
  f.entry.needsReconsent = false
  f.opts.plugins.push(f.entry)
  await assert.rejects(f.opts.run(), /官方/)
  f.opts.plugins.pop()
  f.source.resolvedCommit = 'bad'
  await assert.rejects(f.opts.run(), /官方/)
  f.source.resolvedCommit = 'd'.repeat(40)
  f.entry.pluginKey = 'other.device-bridge'
  await assert.rejects(f.opts.run(), /官方/)
  assert.ok(f.calls.every((c) => c === 'list'))
})

test('Git 安装在请求仓库前拒绝损坏的签名和已被替换的安装副本', async (t) => {
  const f = await gitSetup(t)
  const corrupt = release.signed('0.7.0')
  corrupt.get('worker.mjs')!.fill(0)
  await assert.rejects(f.opts.run(corrupt))
  await assert.rejects(f.opts.run(f.old))
  const altered = release.signed('0.6.0', 8)
  for (const [path, data] of altered) writeFileSync(join(f.current, path), data)
  await assert.rejects(f.opts.run(), /副本/)
  assert.equal(f.calls.length, 0)
})

test('Git 更新在标签错误、API 不可用、文件缺失或多余、内容变动、链接或重复时停止', async (t) => {
  const f = await gitSetup(t)
  f.opts.before = (cmd) => {
    if (cmd.includes('api.github.com')) throw Error('network')
  }
  await assert.rejects(f.opts.run(), /无法核对/)
  f.opts.before = () => {}
  f.tag.object.sha = '../../other'
  await assert.rejects(f.opts.run(), /无法核对/)
  f.tag.object.sha = f.commit
  f.tag.ref = 'refs/tags/v0.8.0'
  await assert.rejects(f.opts.run(), /无法核对/)
  f.tag.ref = 'refs/tags/v0.7.0'
  f.tree.truncated = true
  await assert.rejects(f.opts.run(), /不一致/)
  f.tree.truncated = false
  f.tree.sha = 'd'.repeat(40)
  await assert.rejects(f.opts.run(), /不一致/)
  f.tree.sha = f.commit
  const items = f.tree.tree
  for (const changed of [
    items.slice(1),
    [...items, f.blobs[0]],
    [...items, { ...f.blobs[0], path: '.git/config' }],
    [{ ...f.blobs[0], mode: '120000' }, ...items.slice(1)],
    [{ ...f.blobs[0], sha: '0'.repeat(40) }, ...items.slice(1)]
  ]) {
    f.tree.tree = changed
    await assert.rejects(f.opts.run(), /不一致/)
  }
  assert.ok(!f.calls.some((c) => c.startsWith('install')))
})

test('检查 Git 期间工作机开始工作或安装来源变化时不调用安装，宿主若需审批也不重试', async (t) => {
  const f = await gitSetup(t)
  f.opts.before = (cmd) => {
    if (cmd.includes('trees/')) f.opts.idle = false
  }
  await assert.rejects(f.opts.run(), /暂停/)
  f.opts.idle = true
  f.opts.before = (cmd) => {
    if (cmd.includes('trees/')) f.source.resolvedCommit = 'a'.repeat(40)
  }
  await assert.rejects(f.opts.run(), /来源/)
  assert.ok(!f.calls.some((c) => c.startsWith('install')))
  f.opts.before = (cmd) => {
    if (cmd === 'install') throw Error('需要重新批准')
  }
  await assert.rejects(f.opts.run(), /批准/)
  assert.equal(f.calls.filter((c) => c.startsWith('install')).length, 1)
  f.opts.before = () => {}
  f.result.contentHash = 'a'.repeat(64)
  await assert.rejects(f.opts.run(), /未确认/)
  check(f.current, f.old)
})

// 安装失败转为 Fault，只携带阶段和白名单系统码。按字段核对而不依赖内存编译后的类身份。
type UpdateFault = Error & { code?: unknown; details?: Record<string, unknown> }
const updateSteps = [
  'source_check',
  'backup',
  'replace',
  'orca_update',
  'git_ref',
  'git_tree',
  'git_install',
  'git_mismatch',
  'orca_confirm',
  'rollback'
]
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
  assert.ok(!f.calls.includes('update'))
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
  assert.ok(!f.calls.includes('update'))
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
  assert.ok(!f.calls.includes('update'))
  assert.equal(f.backups().length, 0)
  check(f.source, f.old)
  check(f.current, f.old)
})

test('Orca 更新命令失败时报告 orca_update，非白名单系统码被丢弃并回退旧版', async (t) => {
  const f = await setup(t)
  const fault = await expectUpdateFault(
    f.run({
      before(cmd) {
        if (cmd === 'update') throw Object.assign(Error('批准'), { code: 'SECRET_CODE' })
      }
    }),
    { code: 'UPDATE_INSTALL', updateStep: 'orca_update' }
  )
  assert.equal(fault.details?.systemCode, undefined)
  assert.ok(!JSON.stringify(fault.details).includes('SECRET_CODE'))
  assert.ok(!fault.message.includes('SECRET_CODE'))
  assert.equal(f.calls.filter((c) => c === 'update').length, 1)
  assert.equal(f.backups().length, 0)
  check(f.source, f.old)
  check(f.current, f.old)
})

test('回滚前目录被占用时报告 rollback 和触发步骤，保留旧副本与外部文件', async (t) => {
  const f = await setup(t)
  await expectUpdateFault(
    f.run({
      before(cmd) {
        if (cmd !== 'update') return
        const stage = join(dirname(f.backups()[0]), 'new')
        mkdirSync(stage)
        writeFileSync(join(stage, 'other.txt'), 'keep')
        throw Error('失败')
      }
    }),
    { code: 'UPDATE_ROLLBACK', updateStep: 'rollback', failedStep: 'orca_update' }
  )
  assert.equal(f.calls.filter((c) => c === 'update').length, 1)
  assert.equal(f.backups().length, 1)
  check(f.backups()[0], f.old)
  assert.equal(readFileSync(join(dirname(f.backups()[0]), 'new', 'other.txt'), 'utf8'), 'keep')
  check(f.current, f.old)
})

test('Git 标签和文件树查询失败时分别报告 git_ref、git_tree，不调用安装', async (t) => {
  const f = await gitSetup(t)
  const marker = join(f.base, 'Git 查询')
  f.opts.before = (cmd) => {
    if (cmd === f.api + 'ref/tags/v0.7.0') throw Error('查询失败 ' + marker)
  }
  await expectUpdateFault(f.opts.run(), { code: 'UPDATE_INSTALL', updateStep: 'git_ref' }, [
    marker,
    f.base
  ])
  f.opts.before = (cmd) => {
    if (cmd.includes('trees/')) throw Error('树查询失败')
  }
  await expectUpdateFault(f.opts.run(), { code: 'UPDATE_INSTALL', updateStep: 'git_tree' })
  f.opts.before = () => {}
  f.tree.truncated = true
  await expectUpdateFault(f.opts.run(), { code: 'UPDATE_INSTALL', updateStep: 'git_mismatch' })
  f.tree.truncated = false
  f.tree.sha = 'd'.repeat(40)
  await expectUpdateFault(f.opts.run(), { code: 'UPDATE_INSTALL', updateStep: 'git_mismatch' })
  assert.ok(!f.calls.some((c) => c.startsWith('install')))
  check(f.current, f.old)
  check(f.sourceFolder, f.old)
})

test('Git 安装命令失败或未确认时报告 git_install，已安装版本不变', async (t) => {
  const f = await gitSetup(t)
  f.opts.before = (cmd) => {
    if (cmd === 'install') throw Error('需要重新批准')
  }
  await expectUpdateFault(f.opts.run(), { code: 'UPDATE_INSTALL', updateStep: 'git_install' })
  assert.equal(f.calls.filter((c) => c.startsWith('install')).length, 1)
  f.opts.before = () => {}
  f.result.contentHash = 'a'.repeat(64)
  await expectUpdateFault(f.opts.run(), { code: 'UPDATE_INSTALL', updateStep: 'orca_confirm' })
  check(f.current, f.old)
  check(f.sourceFolder, f.old)
})

test('只读检查使用 Git 原来源和签名包对应的目标提交，不发起安装', async (t) => {
  const f = await gitSetup(t)
  const { inspectSource } = await bundle
  const checkSource = () =>
    inspectSource(f.next, '0.7.0', join(f.base, 'profile'), { plugins: f.opts.plugins }, async (url) =>
      url.includes('trees/') ? f.tree : f.tag
    )
  const result = await checkSource()
  assert.equal(result.source, 'git')
  assert.equal(result.newer, true)
  f.source.resolvedCommit = f.commit
  await assert.rejects(checkSource(), { details: { updateStep: 'source_changed' } })
  f.opts.plugins.push(f.entry)
  await assert.rejects(checkSource(), { details: { updateStep: 'copies' } })
  check(f.current, f.old)
  assert.deepEqual(f.calls, [])
})

test('Git 和 Orca 只传 HTTP、系统码和退出码，不带原始 CLI 输出', async (t) => {
  const f = await gitSetup(t)
  for (const [match, error, details] of [
    ['ref/tags', { statusCode: 429 }, { updateStep: 'git_ref', http: 429 }],
    ['trees/', { name: 'AbortError' }, { updateStep: 'git_tree', systemCode: 'ETIMEDOUT' }],
    ['list', { code: 'EACCES' }, { updateStep: 'orca_list', systemCode: 'EACCES' }],
    [
      'install',
      {
        code: 1,
        stdout: JSON.stringify({ error: { code: 'git_auth_failed', message: 'private-test' } })
      },
      { updateStep: 'git_install', exit: 1, systemCode: 'GIT_AUTH_FAILED' }
    ],
    [
      'install',
      { code: 3, stdout: JSON.stringify({ error: { code: 'approval_stale' } }) },
      { updateStep: 'git_install', exit: 3, systemCode: 'APPROVAL_STALE' }
    ],
    ['install', { code: 1, stdout: 'private-test' }, { updateStep: 'git_install', exit: 1 }]
  ] as const) {
    f.opts.before = (cmd) => {
      if (cmd.includes(match)) throw Object.assign(Error('private-test'), error)
    }
    await assert.rejects(f.opts.run(), (e: UpdateFault) => {
      assert.equal(e.code, 'UPDATE_INSTALL')
      assert.deepEqual(e.details, details)
      assert.doesNotMatch(e.message, /private-test/)
      return true
    })
  }
  check(f.current, f.old)
})
