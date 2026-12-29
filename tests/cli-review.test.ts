// C7 独立核对：CLI 固定包、来源绑定、签名清单协议与 stable/beta/pinned 选择逻辑。
// 全部离线：测试自生成 Ed25519 密钥，仅使用仓库内置清单和临时目录，不触网、不碰真实安装目录。
import { strict as assert } from 'node:assert'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { signFeed, verifyFeed, type CliFeed, type CliRelease } from '../src/cli/feed.ts'
import {
  builtins,
  builtin,
  entryOf,
  installRelease,
  packageURL,
  platform,
  validateRelease
} from '../src/cli/packages.ts'
import { chooseRelease, parseCatalog } from '../src/cli/catalog.ts'
import { versions } from '../src/cli/versions.ts'
import { downloadPackage, downloadVerified } from '../src/core/download.ts'
import { CODEX_VERSION } from '../src/core/releases.ts'
import { pluginVersion } from '../src/core/version.ts'

const now = 1_800_000_000_000
const keys = generateKeyPairSync('ed25519')
const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const ids = ['codex', 'node', 'pi', 'opencode', 'claude'] as const
const platforms = ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64']
const sha256 = (fill: number) => fill.toString(16).padStart(2, '0').repeat(32)
const clone = (r: CliRelease, over: Partial<CliRelease> = {}): CliRelease => ({
  ...JSON.parse(JSON.stringify(r)),
  ...over
})
const pick = (id: string) =>
  builtins.find((r) => r.id === id && (r.platform === platform || r.platform === 'any'))!

function expectedURL(r: CliRelease): string {
  switch (r.id) {
    case 'codex':
      return `https://registry.npmjs.org/@openai/codex/-/codex-${r.version}-${r.platform}.tgz`
    case 'node':
      return r.platform.startsWith('win32-')
        ? `https://nodejs.org/dist/v${r.version}/${r.platform.replace('win32-', 'win-')}/node.exe`
        : `https://nodejs.org/dist/v${r.version}/node-v${r.version}-${r.platform}.tar.gz`
    case 'pi':
      return `https://registry.npmjs.org/@earendil-works/pi-coding-agent/-/pi-coding-agent-${r.version}.tgz`
    case 'opencode': {
      const pkg =
        'opencode-' +
        r.platform.replace('win32-', 'windows-') +
        (r.platform.endsWith('x64') ? '-baseline' : '')
      return `https://registry.npmjs.org/${pkg}/-/${pkg}-${r.version}.tgz`
    }
    case 'claude': {
      const pkg = '@anthropic-ai/claude-code-' + r.platform
      return `https://registry.npmjs.org/${pkg}/-/${pkg.split('/').at(-1)}-${r.version}.tgz`
    }
  }
}

// 合成候选版本，仅用于选择逻辑；字段形态与真实清单一致。
function synthetic(id: (typeof ids)[number], version: string, channel: 'stable' | 'beta'): CliRelease {
  const os = id === 'pi' ? 'any' : platform
  const pkg =
    id === 'codex'
      ? '@openai/codex'
      : id === 'node'
        ? 'node'
        : id === 'pi'
          ? '@earendil-works/pi-coding-agent'
          : id === 'claude'
            ? '@anthropic-ai/claude-code-' + platform
            : 'opencode-' +
              platform.replace('win32-', 'windows-') +
              (platform.endsWith('x64') ? '-baseline' : '')
  return {
    id,
    version,
    platform: os,
    channel,
    pkg,
    integrity: 'sha512-' + Buffer.alloc(64, 7).toString('base64'),
    size: 4096,
    files: [
      {
        path: entryOf({ id, version, platform: os } as CliRelease),
        offset: 0,
        size: 4096,
        sha256: sha256(7)
      }
    ]
  }
}

test('内置包覆盖全部六平台，与版本表一致并逐项通过清单校验', () => {
  assert.equal(builtins.length, 25)
  for (const id of ids) {
    const group = builtins.filter((r) => r.id === id)
    if (id === 'pi')
      assert.deepEqual(
        group.map((r) => r.platform),
        ['any']
      )
    else assert.deepEqual(group.map((r) => r.platform).sort(), [...platforms].sort())
    for (const r of group) {
      assert.equal(r.version, versions[r.id as keyof typeof versions])
      assert.equal(r.channel, 'stable')
      // 六平台条目在本机都要能通过校验：执行器名必须取清单自身平台而非 process.platform。
      validateRelease(r)
    }
  }
  assert.equal(versions.codex, CODEX_VERSION)
  const seen = new Set<string>()
  for (const r of builtins) {
    const key = [r.id, r.platform, r.version].join('\0')
    assert.ok(!seen.has(key), '内置条目重复')
    seen.add(key)
    assert.ok(
      r.files.some((f) => f.path === entryOf(r)),
      '缺少入口 ' + entryOf(r)
    )
    if (r.id === 'pi') assert.ok(r.files.some((f) => f.path === 'package.json'))
  }
  // 只有五个受管服务能解析出内置包，非受管服务一律没有。
  for (const id of ['kiro', 'antigravity', 'cursor', 'dsh', 'gemini', ''])
    assert.equal(builtin(id), undefined)
  for (const id of ids) assert.equal(builtin(id), pick(id))
})

test('每个内置包绑定唯一的官方来源地址，下载层在联网前拒绝其余地址', async () => {
  for (const r of builtins) {
    assert.equal(packageURL(r), expectedURL(r))
    validateRelease(r)
    await assert.rejects(
      downloadPackage(packageURL(r), r.integrity, 'unused', AbortSignal.abort(), () => {}),
      /已取消/
    )
  }
  const claude = pick('claude')
  for (const url of [
    'http://registry.npmjs.org/x.tgz',
    'https://evil.example/@a/b/-/b-1.0.0.tgz',
    'https://registry.npmjs.org/@anthropic-ai/claude-code-' + platform + '/-/evil-1.0.0.tgz'
  ]) {
    await assert.rejects(
      downloadPackage(url, claude.integrity, 'unused', AbortSignal.abort(), () => {}),
      /地址不受支持/
    )
  }
  await assert.rejects(
    downloadVerified(expectedURL(claude), claude.integrity, 'unused', AbortSignal.abort(), () => {}),
    /只允许从 npm 官方地址/
  )
})

test('拒绝错误包名、平台、版本和字段边界的清单', () => {
  const rejects = (r: CliRelease, message: RegExp) => assert.throws(() => validateRelease(r), message)
  const codex = pick('codex')
  const node = pick('node')
  const claude = pick('claude')
  const opencode = pick('opencode')
  const pi = pick('pi')

  for (const pkg of ['evil', 'node', '@openai/codex@1.0.0', 'openai/codex', '@openai/CODEX', ''])
    rejects(clone(codex, { pkg }), /来源不匹配/)
  rejects(clone(node, { pkg: '@openai/codex' }), /来源不匹配/)
  rejects(clone(claude, { pkg: '@anthropic-ai/claude-code' }), /来源不匹配/)
  rejects(clone(opencode, { pkg: 'opencode-ai' }), /来源不匹配/)
  rejects(clone(pi, { pkg: '@mariozechner/pi-coding-agent' }), /来源不匹配/)
  for (const id of ['gemini', 'kiro', '', 'Codex'])
    rejects(clone(codex, { id: id as CliRelease['id'] }), /来源不匹配|平台或版本/)

  rejects(clone(pi, { platform: 'win32-x64' }), /平台或版本/)
  rejects(clone(node, { platform: 'any' }), /平台或版本/)
  rejects(clone(node, { platform: 'freebsd-x64' }), /平台或版本/)
  for (const version of ['1.2.3-beta.1', '01.2.3', '1.2', '', '1.2.3.4', 'v1.2.3'])
    rejects(clone(node, { version }), /平台或版本/)

  for (const size of [
    0,
    -1,
    1.5,
    256 * 1024 * 1024 + 1,
    Number.MAX_SAFE_INTEGER + 1,
    '100' as unknown as number
  ])
    rejects(clone(codex, { size }), /清单无效/)
  for (const integrity of [
    'sha256-' + 'A'.repeat(86) + '==',
    'sha512-abc',
    'sha512-' + Buffer.alloc(64, 1).toString('base64') + ' ',
    ''
  ])
    rejects(clone(codex, { integrity }), /清单无效/)
  rejects(clone(codex, { files: [] }), /清单无效/)
  rejects(
    clone(pi, {
      files: Array.from({ length: 257 }, (_, i) => ({ ...pi.files[0], offset: pi.files[0].offset + i }))
    }),
    /清单无效/
  )
  rejects(clone(pi, { files: [...pi.files].reverse() }), /清单无效/)
  rejects(
    clone(pi, {
      files: pi.files.map((f, i) => (i === 0 ? { ...f, offset: 640 * 1024 * 1024 - 10 } : f))
    }),
    /清单无效/
  )
  rejects(
    clone(pi, { files: pi.files.map((f, i) => (i === 0 ? { ...f, sha256: 'A'.repeat(64) } : f)) }),
    /清单无效/
  )
  rejects(clone(pi, { files: pi.files.map((f, i) => (i === 0 ? { ...f, size: 0 } : f)) }), /清单无效/)
  // 白名单外路径和缺失入口或元数据。
  const last = pi.files.at(-1)!
  rejects(
    clone(pi, {
      files: [
        ...pi.files,
        { path: 'evil.js', offset: last.offset + last.size, size: 1, sha256: sha256(8) }
      ]
    }),
    /不允许的文件/
  )
  rejects(clone(pi, { files: pi.files.filter((f) => f.path !== 'package.json') }), /缺少入口/)
  rejects(clone(pi, { files: pi.files.filter((f) => f.path !== 'dist/bundle/cli.js') }), /缺少入口/)
  rejects(clone(pi, { files: pi.files.filter((f) => f.path !== 'dist/bundle/index.js') }), /缺少入口/)
  rejects(
    clone(pi, {
      files: pi.files.map((f) =>
        f.path === 'dist/bundle/index.js' ? { ...f, path: 'dist/bundle/Index.js' } : f
      )
    }),
    /缺少入口/
  )
  rejects(
    clone(opencode, { files: [{ ...opencode.files[0], path: 'bin/other' }] }),
    /不允许的文件|清单无效/
  )
  // Codex 计划白名单：路径、执行器和包元数据缺一不可。
  rejects(
    clone(codex, {
      files: codex.files.map((f) =>
        f.path.startsWith('codex-path/rg') ? { ...f, path: 'codex-path/evil.exe' } : f
      )
    }),
    /版本清单无效/
  )
  rejects(
    clone(codex, { files: codex.files.filter((f) => f.path !== 'codex-package.json') }),
    /缺少执行器/
  )
  rejects(clone(codex, { files: codex.files.filter((f) => f.path !== entryOf(codex)) }), /缺少执行器/)
  rejects(
    clone(codex, { files: codex.files.filter((f) => !f.path.includes('codex-code-mode-host')) }),
    /缺少 .*codex-code-mode-host/
  )
  // Node Windows 单文件范围必须覆盖整个包。
  const windows = builtins.find((r) => r.id === 'node' && r.platform === 'win32-x64')!
  rejects(clone(windows, { files: [{ ...windows.files[0], offset: 1 }] }), /Node 文件范围无效/)
})

test('签名清单装入全部真实内置包并按平台过滤，篡改或错误来源一律拒绝', () => {
  const feed: CliFeed = {
    schema: 1,
    sequence: 1,
    expires: now + 3_600_000,
    bridge: pluginVersion,
    releases: builtins
  }
  const signed = signFeed(feed, keys.privateKey)
  assert.deepEqual(verifyFeed(signed, pluginVersion, 1, publicKey, now), feed)
  const catalog = parseCatalog(signed, 1, publicKey, now)
  assert.equal(catalog.sequence, 1)
  const expectedCount = 1 + builtins.filter((r) => r.platform === platform).length
  assert.equal(catalog.releases.length, expectedCount)
  assert.ok(catalog.releases.every((r) => r.platform === 'any' || r.platform === platform))
  assert.ok(catalog.releases.some((r) => r.id === 'pi'))
  assert.ok(catalog.releases.some((r) => r.id === 'codex'))
  // 序号低于已安装版本时整体拒绝。
  assert.throws(() => parseCatalog(signed, 2, publicKey, now), /序号/)
  // 任何字节改动都破坏规范序列化和签名。
  const marker = builtins[0].files[0].sha256
  const tampered = signed.replace(
    marker.slice(0, 8),
    marker.slice(0, 7) + (marker[7] === '0' ? '1' : '0')
  )
  assert.notEqual(tampered, signed)
  assert.throws(() => parseCatalog(tampered, 1, publicKey, now), /格式|签名/)
  // 签名合法但包名不符合本地来源绑定的条目，仍被目录校验拒绝。
  const wrong: CliFeed = structuredClone(feed)
  wrong.releases[0].pkg = 'evil'
  assert.throws(() => parseCatalog(signFeed(wrong, keys.privateKey), 1, publicKey, now), /来源不匹配/)
})

test('stable、beta 与 pinned 策略及明确版本回退', () => {
  const item = (id: string, policy: 'stable' | 'beta' | 'pinned', current?: string) =>
    ({
      id,
      version: current ?? pick(id)?.version ?? '',
      current,
      policy,
      status: 'idle',
      message: ''
    }) as Parameters<typeof chooseRelease>[0]
  const base = pick('opencode')
  assert.equal(base.version, versions.opencode)

  // stable：只升不降，忽略 beta。
  assert.equal(chooseRelease(item('opencode', 'stable'), [])!, base)
  assert.equal(
    chooseRelease(item('opencode', 'stable'), [synthetic('opencode', '1.0.0', 'stable')])!,
    base
  )
  assert.equal(
    chooseRelease(item('opencode', 'stable'), [synthetic('opencode', '2.0.0', 'beta')])!,
    base
  )
  assert.equal(
    chooseRelease(item('opencode', 'stable'), [synthetic('opencode', '2.0.0', 'stable')])!.version,
    '2.0.0'
  )
  // 预发布版本号永不参与自动升级。
  assert.equal(
    chooseRelease(item('opencode', 'stable'), [synthetic('opencode', '2.0.0-beta.1', 'stable')])!,
    base
  )
  assert.equal(
    chooseRelease(item('opencode', 'stable'), [synthetic('opencode', '2.0.0-beta.1', 'beta')])!,
    base
  )

  // beta：stable 与 beta 中取最高。
  assert.equal(
    chooseRelease(item('opencode', 'beta'), [synthetic('opencode', '2.1.0', 'beta')])!.version,
    '2.1.0'
  )
  assert.equal(
    chooseRelease(item('opencode', 'beta'), [
      synthetic('opencode', '2.1.0', 'beta'),
      synthetic('opencode', '2.0.0', 'stable')
    ])!.version,
    '2.1.0'
  )
  assert.equal(
    chooseRelease(item('opencode', 'beta'), [
      synthetic('opencode', '2.1.0', 'beta'),
      synthetic('opencode', '3.0.0', 'stable')
    ])!.version,
    '3.0.0'
  )

  // pinned：跟随 current，可明确回退到清单中的旧版；未知版本不产生任何安装来源。
  assert.equal(chooseRelease(item('opencode', 'pinned', base.version), [])!, base)
  assert.equal(
    chooseRelease(item('opencode', 'pinned', '2.0.0'), [synthetic('opencode', '2.0.0', 'stable')])!
      .version,
    '2.0.0'
  )
  assert.equal(
    chooseRelease(item('opencode', 'pinned', base.version), [synthetic('opencode', '9.9.9', 'stable')])!,
    base
  )
  assert.equal(
    chooseRelease(item('opencode', 'pinned', '0.0.1'), [synthetic('opencode', '2.0.0', 'stable')]),
    undefined
  )
  assert.equal(chooseRelease(item('opencode', 'pinned', '2.0.0'), []), undefined)
  // 精确参数优先于策略，同样只认清单中存在的版本。
  assert.equal(
    chooseRelease(item('opencode', 'stable'), [synthetic('opencode', '2.0.0', 'stable')], base.version)!,
    base
  )
  assert.equal(
    chooseRelease(item('opencode', 'stable'), [synthetic('opencode', '2.0.0', 'stable')], '2.0.0')!
      .version,
    '2.0.0'
  )
  assert.equal(
    chooseRelease(item('opencode', 'stable'), [synthetic('opencode', '2.0.0', 'stable')], '0.9.0'),
    undefined
  )
  // 不解析出其他服务的包，无内置基线的服务一律不选择。
  const other = [synthetic('claude', '9.9.9', 'stable'), synthetic('codex', '9.9.9', 'stable')]
  assert.equal(chooseRelease(item('opencode', 'stable'), other)!, base)
  assert.equal(chooseRelease(item('kiro', 'stable'), other), undefined)
  // 空的固定版本应停止选版。
  const empty = chooseRelease(item('opencode', 'pinned', ''), [synthetic('opencode', '2.0.0', 'stable')])
  assert.equal(empty, undefined)
})

test('离线复用已核验的版本目录，损坏或来源不符时拒绝且不下载', async (t: TestContext) => {
  const root = await tempRoot(t)
  const release = synthetic('opencode', '9.9.9', 'stable')
  const content = Buffer.alloc(4096, 6)
  release.files[0].sha256 = createHash('sha256').update(content).digest('hex')
  const target = join(root, release.id + '-' + release.version + '-' + release.platform)
  const binary = join(target, entryOf(release))
  const options = {
    root,
    signal: new AbortController().signal,
    report: () => {},
    probe: async () => {},
    offline: true
  }
  await assert.rejects(installRelease(release, options), /尚未安装兼容版本/)
  await mkdir(join(target, 'bin'), { recursive: true, mode: 0o700 })
  await writeFile(binary, content, { mode: 0o700 })
  await chmod(join(target, 'bin'), 0o700)
  assert.equal(
    await installRelease(release, { ...options, probe: async (file) => assert.equal(file, binary) }),
    binary
  )
  await writeFile(binary, Buffer.alloc(4096, 7))
  await assert.rejects(installRelease(release, options), /尚未安装兼容版本/)
  // 平台不符与来源不符都在触碰目录或网络前拒绝。
  const foreign = builtins.find((r) => r.id === 'opencode' && r.platform !== platform)!
  await assert.rejects(installRelease(foreign, options), /系统架构与 CLI 不符/)
  await assert.rejects(installRelease(clone(release, { pkg: 'opencode-ai' }), options), /来源不匹配/)
})

async function tempRoot(t: TestContext) {
  const unique = await mkdtemp(join(tmpdir(), 'cli-review-'))
  // privateFolder 要求真实绝对路径，macOS 临时目录可能有符号链接前缀。
  const root = realpathSync.native(unique)
  t.after(() => rm(unique, { recursive: true, force: true, maxRetries: 3 }))
  return root
}
