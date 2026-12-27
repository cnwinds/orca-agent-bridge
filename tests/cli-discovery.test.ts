import { strict as assert } from 'node:assert'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
// @ts-expect-error 脚本是纯 JavaScript，没有类型声明。
import * as discovery from '../scripts/cli-discovery.mjs'

const baseline = {
  codex: '0.177.4',
  pi: '1.8.0',
  node: '24.14.0',
  claude: '2.1.347',
  opencode: '1.19.6',
  kiro: '3.13.0',
  antigravity: '1.6.3',
  cursor: '2026.12.04-3564be9',
  dsh: '1.8.1'
}

function tempRoot(t: TestContext, prefix = 'cli-discovery-test-') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  return root
}

function npmLatestUrl(pkg: string) {
  return 'https://registry.npmjs.org/' + encodeURIComponent(pkg) + '/latest'
}

function metadataFetch(overrides: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = {
    [npmLatestUrl('@openai/codex')]: { name: '@openai/codex', version: '0.178.0' },
    [npmLatestUrl('@earendil-works/pi-coding-agent')]: {
      name: '@earendil-works/pi-coding-agent',
      version: '1.8.0'
    },
    [npmLatestUrl('opencode-ai')]: { name: 'opencode-ai', version: '1.19.5' },
    [npmLatestUrl('@anthropic-ai/claude-code')]: {
      name: '@anthropic-ai/claude-code',
      version: '2.1.348'
    },
    'https://nodejs.org/dist/index.json': [
      { version: 'v25.0.0' },
      { version: 'v24.16.0-rc.1' },
      { version: 'v24.15.0', lts: 'Krypton' },
      { version: 'v24.14.0', lts: 'Krypton' }
    ],
    ...overrides
  }
  return async (url: string) => {
    const value = data[url]
    if (value instanceof Error) throw value
    if (value === undefined) return new Response('not found', { status: 404 })
    if (value instanceof Response) return value
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }
}

function prepareDirs(root: string) {
  const dirs = {
    root,
    home: join(root, 'home'),
    work: join(root, 'work'),
    tmp: join(root, 'tmp'),
    prefix: join(root, 'prefix'),
    cache: join(root, 'npm-cache'),
    config: join(root, 'config')
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  return dirs
}

test('只读发现区分更新、最新、基线领先和读取失败', async () => {
  const report = await discovery.discover({
    baseline,
    fetchImpl: metadataFetch(),
    now: Date.UTC(2026, 11, 27, 3, 17)
  })
  assert.equal(report.generatedAt, '2026-12-27T03:17:00.000Z')
  assert.equal(report.mode, 'metadata')
  assert.deepEqual(report.updates, ['codex', 'claude', 'node'])
  assert.equal(report.services.codex.status, 'update')
  assert.equal(report.services.pi.status, 'current')
  assert.equal(report.services.opencode.status, 'behind')
  assert.equal(report.services.claude.status, 'update')
  assert.equal(report.services.node.latest, '24.15.0')
  assert.equal(report.services.node.lts, 'Krypton')
  assert.equal(report.errors.length, 0)
  assert.deepEqual(
    report.special.map((item: { id: string }) => item.id),
    ['kiro', 'antigravity', 'cursor', 'dsh']
  )
  assert.ok(
    report.special
      .filter((item: { hookProbe: boolean }) => item.hookProbe)
      .every((item: { command: string }) => item.command.includes('scripts/hook-probe.mjs'))
  )
  const summary = discovery.renderSummary(report)
  assert.match(summary, /codex 0\.177\.4 → 0\.178\.0/)
  assert.match(summary, /node 24\.14\.0 → 24\.15\.0/)
  assert.match(summary, /需要专门核验的外部服务/)
  assert.match(summary, /scripts\/hook-probe\.mjs cursor/)
  const draft = discovery.buildReviewDraft(report)
  assert.match(draft, /codex/)
  assert.match(draft, /claude/)
  assert.match(draft, /node/)
  assert.match(draft, /hook-probe/)
  assert.match(draft, /不自动修改/)
  assert.doesNotThrow(() => JSON.stringify(report))
})

test('元数据失败与不稳定版本能定位且不影响其他服务', async () => {
  const report = await discovery.discover({
    baseline,
    fetchImpl: metadataFetch({
      [npmLatestUrl('@openai/codex')]: new Error('网络不可用'),
      [npmLatestUrl('@earendil-works/pi-coding-agent')]: new Response('boom', { status: 500 }),
      [npmLatestUrl('opencode-ai')]: { name: 'opencode-ai', version: '1.20.0-beta.1' },
      'https://nodejs.org/dist/index.json': [{ version: 'v24.16.0-rc.1' }]
    }),
    services: ['codex', 'pi', 'opencode', 'node'],
    now: 1
  })
  for (const id of ['codex', 'pi', 'opencode', 'node']) {
    assert.equal(report.services[id].status, 'error')
    assert.equal(report.services[id].latest, null)
    assert.ok(report.services[id].error)
  }
  assert.match(report.services.codex.error, /网络不可用/)
  assert.match(report.services.pi.error, /HTTP 500/)
  assert.match(report.services.opencode.error, /稳定版本/)
  assert.match(report.services.node.error, /未找到 Node 24 稳定版/)
  assert.deepEqual(
    report.errors.map((item: { service: string }) => item.service),
    ['codex', 'pi', 'opencode', 'node']
  )
})

test('隔离候选检查只在有更新时安装固定版，并清理临时目录', async (t) => {
  const workRoot = tempRoot(t)
  const report = await discovery.discover({ baseline, fetchImpl: metadataFetch(), now: 1 })
  const installs: { id: string; version: string; root: string; home: string }[] = []
  const offlineCalls: unknown[] = []
  const result = await discovery.runCandidateChecks({
    report,
    services: ['codex', 'pi'],
    workRoot,
    timeouts: { ...discovery.DEFAULT_TIMEOUTS, offline: 1000 },
    installCandidate: async (
      id: string,
      version: string,
      context: { dirs: { root: string; home: string } }
    ) => {
      installs.push({ id, version, root: context.dirs.root, home: context.dirs.home })
      assert.equal(context.dirs.home, join(context.dirs.root, 'home'))
      return { command: process.execPath, args: [], kind: 'node-script' }
    },
    runProbes: async (_id: string, context: { version: string }) => [
      {
        name: 'version',
        kind: 'version',
        status: 'passed',
        durationMs: 1,
        timedOut: false,
        exitCode: 0,
        error: null,
        evidence: 'ok ' + context.version
      }
    ],
    runOffline: async (options: unknown) => {
      offlineCalls.push(options)
      return {
        status: 'passed',
        command: 'offline',
        files: discovery.OFFLINE_TESTS,
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        error: null
      }
    }
  })
  assert.deepEqual(
    installs.map((item) => [item.id, item.version]),
    [['codex', '0.178.0']]
  )
  assert.equal(offlineCalls.length, 1)
  assert.equal(result.candidates.length, 2)
  assert.equal(result.candidates[0].status, 'passed')
  assert.equal(result.candidates[0].install.status, 'installed')
  assert.equal(result.candidates[1].status, 'skipped')
  assert.equal(result.offline.status, 'passed')
  assert.equal(existsSync(installs[0].root), false)
})

test('候选安装失败、探测失败、登录拦截和超时分别定位', async (t) => {
  const workRoot = tempRoot(t)
  const report = await discovery.discover({ baseline, fetchImpl: metadataFetch(), now: 1 })
  const offline = async () => ({
    status: 'passed',
    command: 'offline',
    files: discovery.OFFLINE_TESTS,
    exitCode: 0,
    timedOut: false,
    durationMs: 1,
    error: null
  })
  const install = async () => ({ command: process.execPath, args: [], kind: 'node-script' })
  const failedInstall = await discovery.runCandidateChecks({
    report,
    services: ['codex'],
    workRoot,
    installCandidate: async () => {
      throw new discovery.DiscoveryError('install', 'timeout', '安装候选超时')
    },
    runProbes: async () => {
      throw Error('不应执行探测')
    },
    runOffline: offline
  })
  assert.equal(failedInstall.candidates[0].status, 'failed')
  assert.equal(failedInstall.candidates[0].failure.stage, 'install')
  assert.equal(failedInstall.candidates[0].failure.code, 'timeout')
  assert.equal(failedInstall.candidates[0].probes.length, 0)

  const probeFailure = await discovery.runCandidateChecks({
    report,
    services: ['codex'],
    workRoot,
    installCandidate: install,
    runProbes: async () => [
      {
        name: 'version',
        kind: 'version',
        status: 'passed',
        durationMs: 1,
        timedOut: false,
        exitCode: 0,
        error: null,
        evidence: ''
      },
      {
        name: 'app-server-initialize',
        kind: 'capability',
        status: 'failed',
        durationMs: 1,
        timedOut: false,
        exitCode: 1,
        error: 'app-server 响应不符',
        evidence: ''
      }
    ],
    runOffline: offline
  })
  assert.equal(probeFailure.candidates[0].status, 'failed')
  assert.equal(probeFailure.candidates[0].failure.stage, 'capability')
  assert.equal(probeFailure.candidates[0].failure.probe, 'app-server-initialize')

  const timeoutFailure = await discovery.runCandidateChecks({
    report,
    services: ['codex'],
    workRoot,
    installCandidate: install,
    runProbes: async () => [
      {
        name: 'version',
        kind: 'version',
        status: 'passed',
        durationMs: 1,
        timedOut: false,
        exitCode: 0,
        error: null,
        evidence: ''
      },
      {
        name: 'app-server-initialize',
        kind: 'capability',
        status: 'failed',
        durationMs: 100,
        timedOut: true,
        exitCode: null,
        error: '协议探测超时',
        evidence: ''
      }
    ],
    runOffline: offline
  })
  assert.equal(timeoutFailure.candidates[0].failure.stage, 'timeout')
  assert.equal(timeoutFailure.candidates[0].failure.code, 'timeout')

  const loginBlocked = await discovery.runCandidateChecks({
    report,
    services: ['codex'],
    workRoot,
    installCandidate: install,
    runProbes: async () => [
      {
        name: 'version',
        kind: 'version',
        status: 'passed',
        durationMs: 1,
        timedOut: false,
        exitCode: 0,
        error: null,
        evidence: ''
      },
      {
        name: 'app-server-initialize',
        kind: 'capability',
        status: 'blocked',
        durationMs: 1,
        timedOut: false,
        exitCode: 1,
        error: '需要登录',
        evidence: ''
      }
    ],
    runOffline: offline
  })
  assert.equal(loginBlocked.candidates[0].status, 'blocked')
  assert.equal(loginBlocked.candidates[0].failure.stage, 'login')
  assert.equal(loginBlocked.candidates[0].needsReview, true)

  const offlineFailed = await discovery.runCandidateChecks({
    report,
    services: [],
    workRoot,
    runOffline: async () => ({
      status: 'failed',
      command: 'offline',
      files: discovery.OFFLINE_TESTS,
      exitCode: 1,
      timedOut: false,
      durationMs: 1,
      error: '协议测试失败'
    })
  })
  assert.equal(offlineFailed.offline.status, 'failed')
})

test('真实探测走协议响应而不是仅 --help，并隔离登录环境', async (t) => {
  const root = tempRoot(t)
  const dirs = prepareDirs(root)
  const envFile = join(dirs.tmp, 'probe-env.json')
  const script = join(root, 'fake-codex.mjs')
  writeFileSync(
    script,
    [
      "import { writeFileSync } from 'node:fs'",
      'writeFileSync(' + JSON.stringify(envFile) + ', JSON.stringify(process.env))',
      'const args = process.argv.slice(2)',
      "if (args.includes('--version')) { console.log('codex-cli 9.9.9'); process.exit(0) }",
      "if (args[0] === 'exec-server') { console.log('Usage: codex exec-server [OPTIONS]\\n   --listen <URL>'); process.exit(0) }",
      "if (args[0] === 'app-server' && args.includes('--help')) { console.log('Usage: codex app-server [OPTIONS]'); process.exit(0) }",
      "if (args[0] === 'app-server') {",
      "  process.stdin.setEncoding('utf8')",
      '  process.stdin.on("data", (chunk) => {',
      '    for (const line of chunk.split("\\n")) {',
      '      if (!line.trim()) continue',
      '      const message = JSON.parse(line)',
      "      if (message.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true } }))",
      '    }',
      '  })',
      '  setInterval(() => {}, 1000)',
      '}'
    ].join('\n')
  )
  const original = process.env.OPENAI_API_KEY
  process.env.OPENAI_API_KEY = 'test-secret-should-not-leak'
  t.after(() => {
    if (original === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = original
  })
  const probes = await discovery.runCapabilityProbes('codex', {
    base: { command: process.execPath, args: [script] },
    version: '9.9.9',
    dirs,
    timeouts: { ...discovery.DEFAULT_TIMEOUTS, probe: 5000 },
    spawnImpl: (await import('node:child_process')).spawn
  })
  assert.deepEqual(
    probes.map((probe: { name: string; status: string }) => [probe.name, probe.status]),
    [
      ['version', 'passed'],
      ['app-server-initialize', 'passed'],
      ['exec-server-flags', 'passed'],
      ['app-server-flags', 'passed']
    ]
  )
  const probeEnv = JSON.parse(readFileSync(envFile, 'utf8'))
  assert.equal(probeEnv.HOME, dirs.home)
  assert.equal(probeEnv.USERPROFILE, dirs.home)
  assert.equal(probeEnv.CODEX_HOME, join(dirs.home, '.codex'))
  assert.equal(probeEnv.OPENAI_API_KEY, undefined)
  assert.equal(probeEnv.NODE_OPTIONS, undefined)
  assert.equal(JSON.stringify(probes).includes('test-secret-should-not-leak'), false)
})

test('仅 --help 可用的候选不会被记为兼容通过', async (t) => {
  const root = tempRoot(t)
  const script = join(root, 'help-only.mjs')
  writeFileSync(
    script,
    [
      'const args = process.argv.slice(2)',
      "if (args.includes('--version')) { console.log('codex-cli 0.178.0'); process.exit(0) }",
      "console.log('Usage: codex app-server [OPTIONS] --listen <URL>')",
      'process.exit(0)'
    ].join('\n')
  )
  const workRoot = join(root, 'work')
  const report = await discovery.discover({ baseline, fetchImpl: metadataFetch(), now: 1 })
  const result = await discovery.runCandidateChecks({
    report,
    services: ['codex'],
    workRoot,
    installCandidate: async () => ({ command: process.execPath, args: [script], kind: 'node-script' }),
    runOffline: async () => ({
      status: 'passed',
      command: 'offline',
      files: discovery.OFFLINE_TESTS,
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      error: null
    }),
    timeouts: { ...discovery.DEFAULT_TIMEOUTS, probe: 5000 }
  })
  assert.equal(result.candidates[0].status, 'failed')
  assert.equal(result.candidates[0].failure.probe, 'app-server-initialize')
  assert.equal(result.candidates[0].failure.stage, 'capability')
})

test('候选探测超时会终止进程并定位到 timeout', async (t) => {
  const root = tempRoot(t)
  const script = join(root, 'hang.mjs')
  writeFileSync(
    script,
    [
      'const args = process.argv.slice(2)',
      "if (args.includes('--version')) { console.log('codex-cli 0.178.0'); process.exit(0) }",
      'process.stdin.resume()',
      'setInterval(() => {}, 1000)'
    ].join('\n')
  )
  const workRoot = join(root, 'work')
  const report = await discovery.discover({ baseline, fetchImpl: metadataFetch(), now: 1 })
  const started = Date.now()
  const result = await discovery.runCandidateChecks({
    report,
    services: ['codex'],
    workRoot,
    installCandidate: async () => ({ command: process.execPath, args: [script], kind: 'node-script' }),
    runOffline: async () => ({
      status: 'passed',
      command: 'offline',
      files: discovery.OFFLINE_TESTS,
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      error: null
    }),
    timeouts: { ...discovery.DEFAULT_TIMEOUTS, probe: 250 }
  })
  assert.ok(Date.now() - started < 5000)
  assert.equal(result.candidates[0].status, 'failed')
  assert.equal(result.candidates[0].failure.stage, 'timeout')
  assert.equal(result.candidates[0].failure.probe, 'app-server-initialize')
  const probe = result.candidates[0].probes.find(
    (item: { name: string }) => item.name === 'app-server-initialize'
  )
  assert.equal(probe.timedOut, true)
})

test('Node 24 能力探测检查 registerHooks、sqlite 和类型剥离', async (t) => {
  const root = tempRoot(t)
  const dirs = prepareDirs(root)
  const version = process.version.slice(1)
  const probes = await discovery.runCapabilityProbes('node', {
    base: { command: process.execPath, args: [] },
    version,
    dirs,
    timeouts: { ...discovery.DEFAULT_TIMEOUTS, probe: 5000 },
    spawnImpl: (await import('node:child_process')).spawn
  })
  assert.deepEqual(
    probes.map((probe: { name: string; status: string }) => [probe.name, probe.status]),
    [
      ['version', 'passed'],
      ['register-hooks', 'passed'],
      ['sqlite-builtin', 'passed'],
      ['strip-types', 'passed']
    ]
  )
  const wrong = await discovery.runCapabilityProbes('node', {
    base: { command: process.execPath, args: [] },
    version: '99.0.0',
    dirs,
    timeouts: { ...discovery.DEFAULT_TIMEOUTS, probe: 5000 },
    spawnImpl: (await import('node:child_process')).spawn
  })
  assert.equal(wrong[0].status, 'failed')
  assert.equal(wrong[0].name, 'version')
})

test('安装入口解析覆盖 Codex、Pi、OpenCode 和 Claude 的候选布局', (t) => {
  const root = tempRoot(t)
  const version = '9.9.9'
  const codex = join(root, 'codex')
  const codexRoot = join(codex, 'node_modules', '@openai', 'codex')
  mkdirSync(join(codexRoot, 'bin'), { recursive: true })
  writeFileSync(join(codexRoot, 'package.json'), JSON.stringify({ name: '@openai/codex', version }))
  writeFileSync(join(codexRoot, 'bin', 'codex.js'), '#!/usr/bin/env node\n')
  const codexEntry = discovery.resolveInstalledBinary('codex', version, codex)
  assert.equal(codexEntry.kind, 'node-script')
  assert.equal(codexEntry.command, process.execPath)
  assert.equal(codexEntry.args[0], join(codexRoot, 'bin', 'codex.js'))

  const pi = join(root, 'pi')
  const piRoot = join(pi, 'node_modules', '@earendil-works', 'pi-coding-agent')
  mkdirSync(join(piRoot, 'dist', 'bundle'), { recursive: true })
  writeFileSync(
    join(piRoot, 'package.json'),
    JSON.stringify({ name: '@earendil-works/pi-coding-agent', version })
  )
  writeFileSync(join(piRoot, 'dist', 'bundle', 'cli.js'), '#!/usr/bin/env node\n')
  const piEntry = discovery.resolveInstalledBinary('pi', version, pi)
  assert.equal(piEntry.args[0], join(piRoot, 'dist', 'bundle', 'cli.js'))

  const opencode = join(root, 'opencode')
  const opencodeRoot = join(opencode, 'node_modules', 'opencode-ai')
  const plat = process.platform === 'win32' ? 'windows' : process.platform
  const opencodePlatform = join(opencode, 'node_modules', 'opencode-' + plat + '-' + process.arch, 'bin')
  mkdirSync(opencodeRoot, { recursive: true })
  mkdirSync(opencodePlatform, { recursive: true })
  writeFileSync(join(opencodeRoot, 'package.json'), JSON.stringify({ name: 'opencode-ai', version }))
  const opencodeBin = join(opencodePlatform, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
  writeFileSync(opencodeBin, 'binary')
  const opencodeEntry = discovery.resolveInstalledBinary('opencode', version, opencode)
  assert.equal(opencodeEntry.kind, 'native')
  assert.equal(opencodeEntry.binaryPath, opencodeBin)

  const claude = join(root, 'claude')
  const claudeRoot = join(claude, 'node_modules', '@anthropic-ai', 'claude-code')
  const claudePlatform = join(
    claude,
    'node_modules',
    '@anthropic-ai',
    'claude-code-' + process.platform + '-' + process.arch
  )
  mkdirSync(claudeRoot, { recursive: true })
  mkdirSync(claudePlatform, { recursive: true })
  writeFileSync(
    join(claudeRoot, 'package.json'),
    JSON.stringify({ name: '@anthropic-ai/claude-code', version })
  )
  const claudeBin = join(claudePlatform, process.platform === 'win32' ? 'claude.exe' : 'claude')
  writeFileSync(claudeBin, 'binary')
  const claudeEntry = discovery.resolveInstalledBinary('claude', version, claude)
  assert.equal(claudeEntry.kind, 'native')
  assert.equal(claudeEntry.binaryPath, claudeBin)

  writeFileSync(
    join(codexRoot, 'package.json'),
    JSON.stringify({ name: '@openai/codex', version: '1.0.0' })
  )
  assert.throws(
    () => discovery.resolveInstalledBinary('codex', version, codex),
    (error: { code?: string }) => error.code === 'version'
  )
})

test('Node 发布包命名、参数解析与基线加载', async () => {
  assert.equal(discovery.nodeArchiveName('24.24.0', 'linux', 'x64'), 'node-v24.24.0-linux-x64.tar.gz')
  assert.equal(
    discovery.nodeArchiveName('24.24.0', 'darwin', 'arm64'),
    'node-v24.24.0-darwin-arm64.tar.gz'
  )
  assert.equal(discovery.nodeArchiveName('24.24.0', 'win32', 'x64'), 'node-v24.24.0-win-x64.zip')
  assert.throws(() => discovery.nodeArchiveName('24.24.0-beta.1', 'linux', 'x64'))
  const options = discovery.parseArgs([
    '--services',
    'codex,node',
    '--check-candidates',
    '--probe-timeout-ms',
    '900'
  ])
  assert.deepEqual(options.services, ['codex', 'node'])
  assert.equal(options.checkCandidates, true)
  assert.equal(options.probeTimeoutMs, 900)
  assert.throws(() => discovery.parseArgs(['--services', 'unknown']))
  assert.throws(() => discovery.parseArgs(['--timeout-ms', '0']))
  const loaded = await discovery.loadBaseline()
  assert.deepEqual(Object.keys(loaded).sort(), [
    'antigravity',
    'claude',
    'codex',
    'cursor',
    'dsh',
    'kiro',
    'node',
    'opencode',
    'pi'
  ])
})

test('正式入口写出 JSON、摘要和复核草案，且不泄露临时路径', async (t) => {
  const root = tempRoot(t)
  const out = join(root, 'reports')
  const workRoot = join(root, 'work')
  t.mock.method(console, 'log', () => {})
  const result = await discovery.main(['--out-dir', out, '--check-candidates', '--services', 'codex'], {
    loadBaseline: async () => baseline,
    fetchImpl: metadataFetch(),
    now: Date.UTC(2026, 11, 27, 3, 17),
    workRoot,
    installCandidate: async () => ({ command: process.execPath, args: [], kind: 'node-script' }),
    runProbes: async () => [
      {
        name: 'version',
        kind: 'version',
        status: 'passed',
        durationMs: 1,
        timedOut: false,
        exitCode: 0,
        error: null,
        evidence: '版本匹配'
      }
    ],
    runOffline: async () => ({
      status: 'passed',
      command: 'node --experimental-strip-types --test tests/access.test.ts',
      files: discovery.OFFLINE_TESTS,
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      error: null
    })
  })
  assert.equal(result.exitCode, 0)
  const jsonText = readFileSync(join(out, 'cli-discovery.json'), 'utf8')
  const report = JSON.parse(jsonText)
  assert.equal(report.mode, 'metadata+candidates')
  assert.equal(report.candidates[0].status, 'passed')
  assert.equal(report.offline.status, 'passed')
  assert.match(report.reviewDraft, /hook-probe/)
  const summary = readFileSync(join(out, 'cli-discovery.md'), 'utf8')
  assert.match(summary, /codex 0\.177\.4 → 0\.178\.0/)
  const draft = readFileSync(join(out, 'cli-review-draft.md'), 'utf8')
  assert.match(draft, /候选版复核/)
  assert.match(draft, /scripts\/hook-probe\.mjs cursor/)
  for (const text of [jsonText, summary, draft]) assert.equal(text.includes(root), false)
})

test('正式入口元数据模式不安装候选，失败时返回非零退出码', async (t) => {
  const root = tempRoot(t)
  const out = join(root, 'reports')
  t.mock.method(console, 'log', () => {})
  let installed = false
  const ok = await discovery.main(['--out-dir', out], {
    loadBaseline: async () => baseline,
    fetchImpl: metadataFetch(),
    now: 1,
    installCandidate: async () => {
      installed = true
      throw Error('不应安装')
    }
  })
  assert.equal(ok.exitCode, 0)
  assert.equal(installed, false)
  assert.deepEqual(ok.report.candidates, [])
  assert.equal(ok.report.offline, null)
  assert.match(ok.reviewDraft, /未运行隔离候选检查/)

  const failed = await discovery.main(['--out-dir', join(root, 'failed')], {
    loadBaseline: async () => baseline,
    fetchImpl: metadataFetch({
      [npmLatestUrl('@openai/codex')]: new Error('网络不可用')
    }),
    now: 1
  })
  assert.equal(failed.exitCode, 1)
  assert.match(failed.summary, /读取失败/)
})
