// Windows 隔离命令设置和热更新联调，仅使用独立的本机临时宿主和临时发布密钥。
// 执行 node scripts/update-host-probe.mjs。真实账号、主配置和签名私钥均不参与。
import { generateKeyPairSync, sign } from 'node:crypto'
import { localCommands } from '../src/native/orca-commands.ts'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, transform } from 'esbuild'
import { describeRelease, files, readRelease, releaseKey, newer } from '../src/update/release.ts'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createServer as serveHttps } from 'node:https'
import { newIdentity } from '../src/core/transport.ts'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)
const labParent = join(import.meta.dirname, '..', '.orca', 'host-lab')
const permitted =
  /^(systemroot|username|user|logname|userdomain|allusersprofile|programdata|programfiles(\(x86\))?|programw6432|commonprogramfiles|psmodulepath|windir|systemdrive|os|processor_architecture|comspec|pathext|path|shell|lang|lc_\w+)$/i

async function privatePort() {
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const { port } = s.address()
  await new Promise((resolve) => s.close(resolve))
  return port
}

// 仅终止本次启动且尚未退出的 CLI 进程树。另一份正在运行的 Orca 不属于这个树。
async function stopHost(server) {
  if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return
  await run(
    join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
    ['/F', '/T', '/PID', String(server.pid)],
    { windowsHide: true, timeout: 10000 }
  ).catch(async (e) => {
    // 部分子进程已退出时 taskkill 可能返回非零，等待本次宿主的退出事件。
    if (server.exitCode === null && server.signalCode === null)
      await once(server, 'exit', { signal: AbortSignal.timeout(3000) }).catch(() => {
        throw e
      })
  })
  if (server.exitCode === null && server.signalCode === null)
    await once(server, 'exit', { signal: AbortSignal.timeout(10000) })
}

const migrate = process.argv.includes('--migrate')
const gitInstall = migrate || process.argv.includes('--git')
const pluginKey = gitInstall ? 'cnwinds.device-bridge' : 'local.device-bridge'
const gitUrl = 'https://github.com/cnwinds/orca-agent-bridge'
// 仅旧测试副本带此入口。按真实安装后的 import.meta.url 定位 Worker，环境和 CLI 路径完全由宿主提供。
async function trialWorker(source, profile) {
  const bundle = await build({
    stdin: {
      contents: `
        import activate, {deactivate} from 'test:worker'
        import {localCommands} from './src/native/orca-commands.ts'
        import {syncCommands,restoreCommand,savedCommands} from './src/native/command-setup.ts'
        import {dirname, join} from 'node:path'
        import {fileURLToPath} from 'node:url'
        import {realpathSync, existsSync, readFileSync, renameSync, writeFileSync, unlinkSync} from 'node:fs'

        export {deactivate}
        // 只读写测试宿主的四项 Command。断言和出错标记均不暴露命令、设置内容或通信参数。
        async function checkCommands(profile, marker, secrets) {
          let stage = '检查隔离目录'
          try {
            if (process.env.ORCA_USER_DATA_PATH !== profile ||
                realpathSync.native(profile) !== profile || !existsSync(marker('begin')))
              throw Error()
            const commands = localCommands(profile)
            const launcher = '"' + join(profile, '工作机 夹具', 'orca-bridge.exe') + '"'
            const codex = launcher + ' --orca-workspace'
            const custom = launcher + ' --custom-test'
            const none = {codex: '', antigravity: '', pi: '', cursor: ''}
            const original = {...none, codex: custom}
            // 0.12.0 及更早的版本会按服务接管这四项。
            const applied = {
              codex, antigravity: launcher + ' --orca-antigravity',
              pi: launcher + ' --orca-pi', cursor: launcher + ' --orca-cursor'
            }
            const names = Object.keys(none)
            async function verify(expected) {
              const current = await commands.read(true)
              if (names.some(name => current[name] !== expected[name])) throw Error()
            }
            stage = '检查初始状态'
            await verify(none)
            try {
              stage = '预置自定义命令'
              await commands.write('codex', custom)
              await verify(original)
              stage = '写入四项命令'
              const status = await syncCommands(commands, secrets, codex, names)
              if (names.some(name => status[name] !== 'managed')) throw Error()
              await verify(applied)
              stage = '恢复单项'
              await restoreCommand(commands, secrets, 'codex')
              await verify({...applied, codex: custom})
              stage = '只保留 Pi'
              await syncCommands(commands, secrets, codex, ['pi'])
              await verify({...original, pi: applied.pi})
              await syncCommands(commands, secrets, codex, [])
              await verify(original)
              if (Object.keys(await savedCommands(secrets)).length) throw Error()
              stage = '清除临时命令'
            } finally {
              // 如果先前的写入超时，回读确认现状，不盲目重放请求。
              const remaining = await commands.read(true)
              for (const name of names)
                if (remaining[name] === applied[name] || remaining[name] === original[name] && remaining[name])
                  await commands.write(name, '')
              await verify(none)
            }
            stage = '为升级前后两个工作线程预置四项备份'
            await commands.write('codex', custom)
            await syncCommands(commands, secrets, codex, names)
            await verify(applied)
            writeFileSync(marker('commands-ok'), '1', {flag: 'wx'})
          } catch {
            throw Error('隔离 Command 联调失败，阶段为' + stage)
          }
        }

        export default async function run(api) {
          const profile = ${JSON.stringify(profile)}
          const dir = dirname(fileURLToPath(import.meta.url))
          if (process.env.ORCA_USER_DATA_PATH !== profile || realpathSync.native(profile) !== profile ||
              dirname(dir) !== join(profile, 'plugins', ${JSON.stringify(pluginKey)}))
            throw Error('隔离宿主位置不符。')
          const marker = path => join(profile, 'probe-' + path)
          await checkCommands(profile, marker, api.secrets)
          // 新旧两个版本的 Controller 都要在启动时载入真实密钥存储里的测试备份。
          // 本次临时包装器透传所有宿主请求，只留住与侧栏相同的处理函数。新版本使用原 Worker。
          const handlers = new Map()
          await activate({
            secrets: api.secrets, storage: api.storage, host: api.host, events: api.events,
            panels: {
              handle(name, fn) {
                handlers.set(name, fn)
                return api.panels.handle(name, fn)
              },
              post: (name, data) => api.panels.post(name, data)
            }
          })
          const publish = (file, value = '1') => {
            writeFileSync(marker(file + '.tmp'), value, {flag: 'wx'})
            renameSync(marker(file + '.tmp'), marker(file))
          }
          publish('ready', JSON.stringify({
            pid: process.pid, resources: !!process.env.ORCA_APP_RESOURCES_PATH,
            runtime: !!process.resourcesPath
          }))
          const act = async action => {
            const s = await handlers.get('bridge.act')(action)
            if (s.error) throw Error()
            return s
          }
          const until = async predicate => {
            for (let i = 0; i < 1100; i++) {
              const s = await handlers.get('bridge.state')()
              if (predicate(s)) return s
              if (s.runtime.status === 'error' || s.updates.status === 'error') throw Error()
              await new Promise(resolve => setTimeout(resolve, 100))
            }
            throw Error()
          }
          let stage = '等待插件初始化'
          async function verify() {
            await until(s => s.runtime.status === 'idle' || s.runtime.status === 'ready')
            stage = '等待回环中心邀请'
            await until(() => existsSync(marker('link')))
            const {invitation, port} = JSON.parse(readFileSync(marker('link'), 'utf8'))
            unlinkSync(marker('link'))
            stage = '工作机发起配对'
            const name = '隔离工作机'
            // 先让工作机忙碌，避免默认自动安装抢在测试前重载。
            await act({type: 'startHost', name, address: '127.0.0.1', port, autoStart: false})
            const busy = await act({type: 'invite'})
            if (!busy.host.invitation) throw Error()
            await act({type: 'pair', name, invitation})
            const {client} = await until(s => s.client.status === 'pending')
            publish('code', client.code)
            stage = '中心确认配对'
            await until(s=>s.client.status==='online' && s.updates.mode==='auto')
            publish('busy')
            stage = '等待签名包就绪'
            await until(s => s.updates.status === 'ready')
            publish('verified')
            if (!${migrate}) {
            stage = '等待中心关闭自动更新'
            await until(s=>s.updates.mode==='center' && s.updates.status==='idle')
            publish('paused')
            stage = '等待单台手动更新'
            await until(s=>s.updates.mode==='center' && s.updates.status==='ready')
            publish('manual')
            }
            stage = '等待工作机恢复空闲'
            await until(() => existsSync(marker('resume')))
            const free = await act({type: 'stopHost'})
            if (free.host.running || free.host.invitation) throw Error()
            publish('idle')

          }
          void verify().catch(() => publish('error', stage))
        }
      `,
      resolveDir: join(import.meta.dirname, '..'),
      loader: 'js'
    },
    write: false,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: true,
    banner: {
      js: "import {createRequire as testRequire} from 'node:module';const require=testRequire(import.meta.url);"
    },
    plugins: [
      {
        name: 'temporary-worker',
        setup(b) {
          b.onResolve({ filter: /^test:worker$/ }, () => ({ path: 'worker', namespace: 'test' }))
          b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: source, loader: 'js' }))
        }
      }
    ]
  })
  return Buffer.from(bundle.outputFiles[0].contents)
}

async function temporaryPackage(profile) {
  const path = join(import.meta.dirname, '../dist/device-bridge')
  // 隔离联调允许从六平台开发构建生成临时签名包。已有正式签名时仍须先通过验签。
  const original = existsSync(join(path, 'release.json'))
    ? readRelease(path)
    : new Map(
        files
          .filter((name) => name !== 'release.json')
          .map((name) => [name, readFileSync(join(path, name))])
      )
  const manifest = JSON.parse(original.get('orca-plugin.json'))
  assert.equal(manifest.id, 'device-bridge')
  assert.equal(manifest.execution, 'trusted-worker')
  assert.deepEqual(manifest.capabilities.map((c) => c.kind).sort(), [
    'secrets:own',
    'storage:own',
    'workspace:read'
  ])
  // 用新版协议模拟低版本工作机。这里不验证未实现版本上报的历史版本。
  const oldVersion = '0.5.99'
  assert.ok(newer(manifest.version, oldVersion))
  const keys = generateKeyPairSync('ed25519')
  const key = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const worker = original.get('worker.mjs').toString().replaceAll(releaseKey, key)
  assert.ok(worker.includes(key), '签名包缺少验签公钥')
  const testWorker = await trialWorker(worker, profile)
  function signed(version) {
    const data = new Map(original)
    const local = { ...manifest, version }
    if (version === oldVersion && !gitInstall) delete local.publisher
    data.set('orca-plugin.json', Buffer.from(JSON.stringify(local, null, 2) + '\n'))
    data.set('worker.mjs', version === oldVersion ? testWorker : Buffer.from(worker))
    const body = describeRelease(data)
    const signature = sign(null, Buffer.from(JSON.stringify(body)), keys.privateKey).toString('base64')
    data.set('release.json', Buffer.from(JSON.stringify({ ...body, signature }) + '\n'))
    return data
  }
  // 只切换内存中测试模块的验签公钥，安装器本身及其 CLI 调用完全沿用发布代码。
  const compile = async (code) =>
    'data:text/javascript;base64,' +
    Buffer.from((await transform(code, { loader: 'ts', format: 'esm' })).code).toString('base64')
  const releaseModule = await compile(
    readFileSync(new URL('../src/update/release.ts', import.meta.url), 'utf8').replace(releaseKey, key)
  )
  const verifier = await import(releaseModule)
  // 用同一个临时公钥调用 CI 的签署逻辑，不读取正式密钥。
  const gitModule = await compile(
    readFileSync(new URL('../src/update/git.ts', import.meta.url), 'utf8').replace(
      './release.ts',
      releaseModule
    )
  )
  const signer = await import(
    await compile(
      readFileSync(new URL('./sign-dist.mjs', import.meta.url), 'utf8')
        .replace('../src/update/release.ts', releaseModule)
        .replace('../src/update/git.ts', gitModule)
    )
  )
  return {
    key,
    oldVersion,
    newVersion: manifest.version,
    oldData: signed(oldVersion),
    newData: signed(manifest.version),
    signed,
    proof: (data, commit) => signer.signGitInstall(data, commit, keys.privateKey),
    verifier
  }
}

// 测试中心只监听回环地址。设备凭据只进内存，使用本次临时签名对应的公钥。
async function temporaryCenter(root, pluginDir, key, mock) {
  const output = join(root, 'test-center.mjs')
  await build({
    entryPoints: [join(import.meta.dirname, '../src/core/controller.ts')],
    outfile: output,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    banner: {
      js: "import {createRequire} from 'node:module';const require = createRequire(import.meta.url);"
    },
    plugins: [
      {
        name: 'temporary-key',
        setup(b) {
          if (mock)
            b.onLoad({ filter: /[\\/]update[\\/]proof\.ts$/ }, ({ path }) => ({
              contents: readFileSync(path, 'utf8').replace(
                "import { get } from 'node:https'",
                `import {get as original} from 'node:https'
              const get=(url,opts,cb)=>original(new URL(url.pathname,${JSON.stringify(mock.endpoint)}),{...opts,ca:${JSON.stringify(mock.cert)}},cb)`
              ),
              loader: 'ts'
            }))
          b.onLoad({ filter: /[\\/]update[\\/]release\.ts$/ }, ({ path }) => ({
            contents: readFileSync(path, 'utf8').replace(releaseKey, key),
            loader: 'ts'
          }))
        }
      }
    ]
  })
  const { Controller } = await import(pathToFileURL(output).href)
  const secrets = new Map()
  const center = new Controller(
    { binary: process.execPath, pluginDir },
    {
      secrets: {
        get: async (k) => secrets.get(k) ?? null,
        set: async (k, v) => {
          secrets.set(k, v)
        },
        delete: async (k) => {
          secrets.delete(k)
        }
      },
      getPrefs: async () => ({}),
      save: async () => {},
      focus: async () => null,
      projects: async () => [],
      notify: () => {}
    }
  )
  await center.init('test')
  return center
}

async function requestUpgrade(center, marker, oldVersion, newVersion, source, missing) {
  const act = async (action) => {
    const s = await center.act(action)
    assert.equal(s.error, '', '隔离中心操作失败 ' + action.type)
    return s
  }
  const until = async (name, read) => {
    // 为 Git 安装的 180 秒超时和重连留出时间，先等工作机返回具体步骤。
    for (let i = 0; i < (gitInstall ? 2100 : 1050); i++) {
      if (existsSync(marker('error')))
        throw Error('隔离工作机失败 ' + readFileSync(marker('error'), 'utf8'))
      const value = read(center.snapshot().host)
      if (value) return value
      await wait(100)
    }
    const update = center.snapshot().host.devices[0]?.update
    throw Error('隔离中心等待超时 ' + name + '，更新状态 ' + (update?.phase ?? '无'))
  }
  await act({
    type: 'startHost',
    name: '隔离中心',
    address: '127.0.0.1',
    port: await privatePort(),
    autoStart: false
  })
  const { invitation } = (await act({ type: 'invite' })).host
  await writeFile(marker('link.tmp'), JSON.stringify({ invitation, port: await privatePort() }), {
    flag: 'wx',
    mode: 0o600
  })
  await rename(marker('link.tmp'), marker('link'))
  const pending = await until('工作机配对', (h) => existsSync(marker('code')) && h.pending[0])
  assert.ok(pending.code === readFileSync(marker('code'), 'utf8'), '测试配对码不符')
  const id = pending.id
  if (gitInstall && !migrate) await act({ type: 'setAutoUpdate', enabled: false })
  await act({ type: 'decide', id, accept: true })
  if (gitInstall && !migrate) {
    await act({ type: 'setUpdateSource', id, source: 'original' })
    await act({ type: 'setAutoUpdate', enabled: true })
  }
  await act({ type: 'setAccess', id, agent: 'pi', models: '*' })
  const device = (h) => h.devices.find((d) => d.id === id)
  const request = { type: 'updateDevice', id, current: oldVersion, target: newVersion }
  assert.equal(center.snapshot().host.autoUpdate, true)
  const ready = await until('默认自动更新', (h) => {
    const d = device(h)
    if (
      existsSync(marker('busy')) &&
      existsSync(marker('verified')) &&
      d?.online &&
      d.update?.phase === 'waiting'
    )
      return d
  })
  assert.equal(ready.update.version, oldVersion)
  assert.equal(ready.update.target, newVersion)
  assert.equal(ready.update.managed, true)
  assert.equal(ready.update.canUpdate, false)
  assert.deepEqual(ready.access, { pi: '*' })
  if (!migrate) {
    await act({ type: 'setAutoUpdate', enabled: false })
    await until('取消待安装包', (h) => existsSync(marker('paused')) && device(h)?.update?.canUpdate)
    console.log('通过 首次配对默认自动更新，中心关闭策略后工作机取消待安装包。')
    await act(request)
    await until(
      '工作机验签并等待空闲',
      (h) => existsSync(marker('manual')) && device(h)?.update?.phase === 'waiting'
    )
  }
  // 跨越安装器的空闲防抖期，验证中心请求不会打断仍有任务的工作机。
  await wait(3500)
  const busy = device(center.snapshot().host)
  assert.ok(busy?.online)
  assert.equal(busy.update.phase, 'waiting')
  assert.equal(busy.update.version, oldVersion)
  assert.equal(busy.update.canUpdate, false)
  console.log('通过 中心发起设备更新，临时工作机完成 TLS 接收与验签，忙碌时未重载。')
  if (gitInstall) {
    await writeFile(marker('resume'), '1', { flag: 'wx' })
    assert.equal(busy.update.source, migrate ? 'folder' : 'git')
    assert.equal(busy.update.percent, migrate ? 100 : 0)
    assert.ok(!busy.update.needsSourceChange)
  } else {
    // 让真实安装器读不到原包，在同一条 TLS 连接上核对错误详情和恢复后的重试。
    await rename(source, missing)
    try {
      await writeFile(marker('resume'), '1', { flag: 'wx' })
      const failed = await until('中心收到安装失败详情', (h) => {
        const update = device(h)?.update
        if (update?.phase === 'error') return update
      })
      assert.equal(failed.version, oldVersion)
      assert.equal(failed.canUpdate, true)
      assert.equal(failed.failure?.code, 'UPDATE_INSTALL')
      assert.match(failed.failure.ref, /^ERR-[A-F0-9]{16}$/)
      assert.match(failed.failure.message, /ENOENT/)
      const { diagnostics } = await act({ type: 'diagnostics', query: { ref: failed.failure.ref } })
      assert.equal(diagnostics.total, 1)
      const [row] = diagnostics.rows
      assert.equal(row.updateStep, 'source_check')
      assert.equal(row.systemCode, 'ENOENT')
      assert.equal(row.installed, oldVersion)
      assert.equal(row.target, newVersion)
      assert.equal(row.message, failed.failure.message)
      assert.ok(!JSON.stringify([failed, row]).includes(JSON.stringify(source).slice(1, -1)))
    } finally {
      await rename(missing, source)
    }
    console.log('通过 真实安装失败上报步骤和系统码，设备详情与诊断编号一致。')
    await act(request)
  }
  const updated = await until('同一设备安装后重新连接并上报新版', (h) => {
    const d = device(h)
    if (d?.update?.phase === 'error') throw Error('隔离工作机更新失败 ' + d.update.failure?.message)
    if (d?.online && d.update?.phase === 'current') return d
  })
  assert.ok(existsSync(marker('idle')))
  assert.equal(updated.update.version, newVersion)
  assert.equal(updated.update.canUpdate, false)
  assert.equal(updated.update.failure, undefined)
  assert.deepEqual(updated.access, { pi: '*' })
  console.log('通过 同一配对设备空闲后已安装并重连上报新版，权限未改变。')
}

async function main() {
  assert.equal(process.platform, 'win32')
  assert.equal(fileURLToPath(import.meta.url), resolve(process.argv[1]), '须独立执行此脚本')
  const orca = realpathSync.native(
    join(process.env.LOCALAPPDATA, 'Programs/orca/resources/bin/orca.exe')
  )
  await mkdir(labParent, { recursive: true })
  const parent = await realpath(labParent)
  const root = await mkdtemp(join(parent, 'upgrade-'))
  const profile = join(root, 'profile'),
    home = join(root, 'home'),
    codex = join(root, 'codex')
  let server, center, localGit
  try {
    await Promise.all([profile, home, codex].map((dir) => mkdir(dir)))
    // 使用新配置目录首次导入测试设置，不复制用户的数据库、凭据、插件、代理变量。
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => permitted.test(k)))
    Object.assign(env, {
      ORCA_USER_DATA_PATH: profile,
      ORCA_SERVE_RUNTIME: 'electron',
      ORCA_TELEMETRY_DISABLED: '1',
      DO_NOT_TRACK: '1',
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      TMP: home,
      TEMP: home,
      CODEX_HOME: codex,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      GEMINI_HOME: join(home, '.gemini'),
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost'
    })

    await writeFile(
      join(profile, 'orca-data.json'),
      JSON.stringify({ settings: { telemetryEnabled: false } }),
      { flag: 'wx' }
    )
    const bundle = await temporaryPackage(profile)
    // 目录包含空格和中文。没有 local.json、路由或真实 CLI 配置，不启动模型会话。
    const fixture = join(profile, '工作机 夹具')
    await mkdir(fixture)
    await writeFile(
      join(fixture, 'orca-bridge.exe'),
      bundle.oldData.get('launchers/win32-' + process.arch + '.exe'),
      { flag: 'wx' }
    )
    const source = join(root, '安装来源', 'device-bridge')
    const marker = (path) => join(profile, 'probe-' + path)
    const release = join(root, 'center', 'device-bridge')
    for (const [directory, data] of [
      [source, bundle.oldData],
      [release, bundle.newData]
    ])
      for (const [path, value] of data) {
        await mkdir(dirname(join(directory, path)), { recursive: true })
        await writeFile(join(directory, path), value, { flag: 'wx' })
      }
    const { verifier, oldVersion, newVersion } = bundle
    assert.equal(verifier.verifyRelease(verifier.readRelease(source)), oldVersion)
    assert.equal(verifier.verifyRelease(verifier.readRelease(release)), newVersion)
    const commits = new Map(),
      proofs = new Map()
    let mock,
      publishGit,
      proofRequests = 0
    const opts = { cwd: home, env, windowsHide: true }
    // 只在隔离宿主中把官方仓库和 Release 签名附件映射到独立的回环 HTTPS 服务。
    const origin = join(root, 'origin')
    let initial = source
    if (gitInstall) {
      Object.assign(env, {
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
        GIT_ALLOW_PROTOCOL: 'https',
        GIT_TERMINAL_PROMPT: '0'
      })
      const git = async (...args) => (await run('git', args, opts)).stdout.trim()
      await git('init', '--bare', '--template=', origin)
      const addCommit = async (path) => {
        const params = ['--git-dir=' + origin, '--work-tree=' + path, '-c', 'core.autocrlf=false']
        // 每次更换工作树时重建索引，不能复用另一目录下大小和修改时间相同的文件。
        await git(...params, 'read-tree', '--empty')
        await git(...params, 'add', '--all')
        await git(
          ...params,
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@localhost',
          'commit',
          '-m',
          'test'
        )
        const sha = await git(...params, 'rev-parse', 'HEAD')
        for (const file of files) {
          const blob = await git(...params, 'hash-object', '--no-filters', join(path, file))
          assert.equal(
            await git(...params, 'rev-parse', sha + ':' + file),
            blob,
            file + ' 的临时 Git 内容不符'
          )
        }
        return sha
      }
      const commit = await addCommit(source)
      await git('--git-dir=' + origin, 'tag', 'v' + oldVersion, commit)
      commits.set(oldVersion, commit)
      publishGit = async (version) => {
        const sha = await addCommit(release)
        await git('--git-dir=' + origin, 'tag', 'v' + version, sha)
        commits.set(version, sha)
        proofs.set(
          '/cnwinds/orca-agent-bridge/releases/download/v' + version + '/git-install.json',
          bundle.proof(verifier.readRelease(release), sha)
        )
      }
      await publishGit(newVersion)
      const identity = await newIdentity(true)
      const ca = join(home, 'test-ca.pem')
      await writeFile(ca, identity.cert, { flag: 'wx' })
      localGit = serveHttps(identity, (req, res) => {
        if (req.method === 'GET' && proofs.has(req.url)) {
          proofRequests++
          if (proofRequests === 1) res.writeHead(503).end()
          else res.writeHead(200).end(proofs.get(req.url))
          return
        }
        const refs = req.method === 'GET' && req.url === '/info/refs?service=git-upload-pack'
        if (!refs && !(req.method === 'POST' && req.url === '/git-upload-pack')) {
          res.writeHead(404).end()
          return
        }
        res.setHeader(
          'Content-Type',
          'application/x-git-upload-pack-' + (refs ? 'advertisement' : 'result')
        )
        if (refs) res.write('001e# service=git-upload-pack\n0000')
        const handle = spawn(
          'git',
          ['upload-pack', '--stateless-rpc', ...(refs ? ['--advertise-refs'] : []), origin],
          opts
        )
        handle.stderr.resume()
        handle.stdin.on('error', () => {})
        handle.on('error', () => res.destroy())
        req.pipe(handle.stdin)
        handle.stdout.pipe(res)
      })
      localGit.listen(0, '127.0.0.1')
      await once(localGit, 'listening')
      const endpoint = 'https://127.0.0.1:' + localGit.address().port
      await git('config', '--global', 'url.' + endpoint + '.insteadOf', gitUrl)
      await git('config', '--global', 'http.' + endpoint + '.sslCAInfo', ca)
      initial = gitUrl + '#' + commit
      mock = { endpoint, cert: identity.cert }
    }
    center = await temporaryCenter(root, release, bundle.key, mock)
    let runtime
    async function cli(...args) {
      const response = await run(orca, [...args, '--environment', 'local', '--json'], {
        ...opts,
        timeout: 30000
      }).catch((err) => {
        if (!err.stdout) throw Error('隔离宿主命令没有返回响应。')
        return err
      })
      const r = JSON.parse(response.stdout)
      // plugin 子命令由 printPluginResult 返回结果，不含 _meta。由同配置的 status 严格核对宿主身份。
      if (runtime && r.ok && (args[0] === 'status' || r._meta?.runtimeId))
        assert.equal(r._meta?.runtimeId, runtime, '运行时已更改')
      if (
        r.error?.code === 'approval_required' &&
        ['install', 'enable'].includes(args[1]) &&
        args.length === 3
      )
        return r.error.data
      assert.ok(
        r.ok,
        '隔离宿主 ' +
          args.slice(0, 2).join(' ') +
          ' 失败 ' +
          r.error?.code +
          ' ' +
          r.error?.message?.slice(0, 220)
      )
      return r.result
    }
    assert.equal((await cli('status')).runtime?.reachable, false, '隔离目录已存在活动宿主')
    const port = await privatePort()
    server = spawn(
      orca,
      [
        'serve',
        '--port',
        String(port),
        '--bind',
        '127.0.0.1',
        '--no-pairing',
        '--refuse-public',
        '--json'
      ],
      { ...opts, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    server.stderr.resume()
    let output = ''
    server.stdout.setEncoding('utf8')
    server.stdout.on('data', (s) => {
      if (output.length < 65536) output += s
    })
    await once(server, 'spawn')
    for (let i = 0; i < 200; i++) {
      assert.equal(server.exitCode, null, '隔离宿主提前退出')
      if (output.includes('"orca_server_ready"')) {
        const ready = output
          .trim()
          .split(/\r?\n/)
          .find((line) => line.includes('"orca_server_ready"') && line.endsWith('}'))
        if (ready) {
          const frame = JSON.parse(ready)
          assert.equal(frame.boundEndpoint, 'ws://127.0.0.1:' + port)
          runtime = frame.runtimeId
          break
        }
      }
      await wait(200)
    }
    assert.ok(runtime, '未收到隔离宿主的就绪信号')
    const status = await cli('status')
    assert.equal(status.runtime?.reachable, true)
    assert.equal(status.runtime?.runtimeId, runtime)

    const list = async () => (await cli('plugin', 'list')).plugins.find((p) => p.pluginKey === pluginKey)
    assert.equal(await list(), undefined, '隔离目录中已有插件')
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    const approval = await cli('plugin', 'install', initial)
    assert.equal(approval.pluginKey, pluginKey)
    assert.equal(approval.version, oldVersion)
    assert.match(approval.approvalFingerprint, /^ap1-/)
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    await writeFile(marker('begin'), '1', { flag: 'wx' })
    await cli('plugin', 'install', initial, '--approve', approval.approvalFingerprint)
    if (migrate) {
      localGit.close()
      console.log('通过 Git 首次安装，已停止隔离 Git 与签名附件服务。')
    }
    let migratedFolder
    async function running(version) {
      let item
      for (let i = 0; i < 20; i++) {
        if (existsSync(marker('error'))) throw Error(readFileSync(marker('error'), 'utf8'))
        item = await list()
        if (item?.version === version && item?.status === 'running') break
        await wait(300)
      }
      assert.equal(item?.version, version)
      assert.equal(item.status, 'running')
      if (!gitInstall) assert.equal(item.source.reference, source)
      else if (migrate && version !== oldVersion) {
        assert.equal(item.source.kind, 'local-path')
        const path = item.source.reference
        assert.equal(dirname(path), profile)
        assert.match(basename(path), /^device-bridge-source-/)
        migratedFolder ??= path
        assert.equal(path, migratedFolder)
        assert.equal(verifier.verifyRelease(verifier.readRelease(path)), version)
      } else {
        assert.equal(item.source.kind, 'git')
        assert.equal(item.source.reference, gitUrl)
        assert.equal(item.source.resolvedCommit, commits.get(version))
      }
      assert.match(item.source.contentHash, /^[0-9a-f]{64}$/)
      const dir = join(profile, 'plugins', pluginKey, item.source.contentHash)
      assert.equal(verifier.verifyRelease(verifier.readRelease(dir)), version)
      return dir
    }
    const current = await running(oldVersion)
    console.log('隔离宿主', status.runtime.appVersion, '已安装并启动旧版测试副本', oldVersion)
    for (let i = 0; i < 100 && !existsSync(marker('ready')); i++) await wait(100)
    const ready = JSON.parse(readFileSync(marker('ready'), 'utf8'))
    assert.ok(ready.pid && ready.pid !== process.pid)
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    console.log('隔离 Worker 已就绪，宿主资源环境变量', ready.resources, '运行时资源路径', ready.runtime)
    assert.ok(existsSync(marker('commands-ok')), '隔离命令读写测试超时')
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    console.log('通过 隔离 Worker 已核对四项命令写入、单项恢复、只保留 Pi 和清理。')
    // 用同一把临时公钥验证独立管理脚本。旧插件无需启用控制通道。
    const checkScript = join(dirname(release), 'headless.mjs')
    const code = readFileSync(new URL('../dist/headless.mjs', import.meta.url), 'utf8')
    assert.ok(code.includes(releaseKey))
    await writeFile(checkScript, code.replaceAll(releaseKey, bundle.key), { flag: 'wx' })
    async function checkUpdate() {
      const result = await run(process.execPath, [checkScript, 'orca', '--json', 'check-update'], {
        ...opts,
        env: { ...env, ORCA_CLI_COMMAND: orca },
        timeout: 30000
      }).catch((error) => ({ stdout: error.stdout || '{}' }))
      assert.ok(!result.stdout.includes(JSON.stringify(root).slice(1, -1)))
      return JSON.parse(result.stdout)
    }
    const checked = await checkUpdate()
    assert.ok(
      checked.ok && checked.result.newer && checked.result.source === (gitInstall ? 'git' : 'folder')
    )
    assert.equal(checked.result.installed, oldVersion)
    assert.equal(checked.result.target, newVersion)
    const missing = join(root, 'missing')
    if (!gitInstall) {
      await rename(source, missing)
      try {
        const failure = await checkUpdate()
        assert.equal(failure.ok, false)
        assert.equal(failure.code, 'UPDATE_INSTALL')
        assert.equal(failure.updateStep, 'source_check')
        assert.equal(failure.systemCode, 'ENOENT')
      } finally {
        await rename(missing, source)
      }
      assert.equal(await running(oldVersion), current)
      console.log('通过 check-update 只读核对原版，识别缺失来源，未改变安装。')
    }
    await requestUpgrade(center, marker, oldVersion, newVersion, source, missing)
    const updated = await running(newVersion)
    assert.notEqual(updated, current)
    const same = await checkUpdate()
    assert.ok(same.ok && same.result.newer === false && same.result.installed === newVersion)
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    assert.equal(
      verifier.verifyRelease(verifier.readRelease(source)),
      gitInstall ? oldVersion : newVersion
    )
    console.log(
      '通过 隔离 Worker 在真实 Orca 内调用插件更新',
      oldVersion,
      '→',
      newVersion,
      '运行中，已检查安装来源与副本签名。'
    )
    // 新包只换了临时验签公钥，直接走发布版 activate、Controller 和 deactivate。
    const settings = localCommands(profile)
    const launcher = '"' + join(profile, '工作机 夹具', 'orca-bridge.exe') + '"'
    const original = { codex: launcher + ' --custom-test', antigravity: '', pi: '', cursor: '' }
    const currentSettings = async (check) => {
      for (let i = 0; i < 120; i++) {
        const values = await settings.read(true)
        if (check(values)) return values
        await wait(100)
      }
      throw Error('等待隔离工作机更新启动命令超时。')
    }
    // 旧版接管过四项。新版只保留 Pi，其余三项还原为用户原来的命令，并换用新版启动器。
    const { pi, ...others } = await currentSettings(
      (v) => v.codex === original.codex && !v.antigravity && !v.cursor && v.pi.includes(newVersion)
    )
    assert.deepEqual({ ...others, pi: '' }, original)
    assert.match(pi, /^"[^"]+orca-bridge-[^"]+" --orca-pi$/)
    const id = center.snapshot().host.devices[0].id
    let finalVersion = newVersion
    if (gitInstall) {
      assert.equal(proofRequests, migrate ? 0 : 2)
      const { address, port } = center.snapshot().host
      const name = center.snapshot().name
      assert.equal((await center.act({ type: 'stopHost' })).error, '')
      finalVersion = newVersion.replace(/\d+$/, (part) => String(Number(part) + 1))
      for (const [file, bytes] of bundle.signed(finalVersion))
        await writeFile(join(release, file), bytes)
      if (!migrate) await publishGit(finalVersion)
      assert.equal((await center.act({ type: 'setAutoUpdate', enabled: true })).error, '')
      assert.equal(
        (await center.act({ type: 'startHost', address, port, name, autoStart: false })).error,
        ''
      )
      let ok = false
      for (let i = 0; i < (gitInstall ? 2100 : 1050); i++) {
        const device = center.snapshot().host.devices.find((d) => d.id === id)
        if (device?.online && device.update?.target === finalVersion) {
          assert.ok(!device.update.needsSourceChange, '同一来源不应再次要求确认')
          assert.notEqual(device.update.phase, 'error', device.update.failure?.message)
          if (device.update.phase === 'current') {
            assert.deepEqual(device.access, { pi: '*' })
            ok = true
            break
          }
        }
        await wait(100)
      }
      assert.ok(ok, '第二次中心更新未完成')
      await running(finalVersion)
      assert.equal(proofRequests, migrate ? 0 : 3)
      console.log(
        migrate
          ? '通过 Git 首装后两次自动更新，首次切到本地目录，第二次沿用同一目录，保留配对和权限。'
          : '通过 Git 连续两次升级，按签名提交安装、重试临时故障，保留原仓库、配对和权限。'
      )
    }
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    await cli('plugin', 'disable', pluginKey)
    assert.equal((await list()).status, 'disabled')
    assert.deepEqual(await settings.read(true), original)
    const revoked = await center.act({ type: 'setAccess', id, agent: 'pi', models: [] })
    assert.equal(revoked.error, '')
    const enable = await cli('plugin', 'enable', pluginKey)
    if (enable.approvalFingerprint) {
      assert.equal(enable.pluginKey, pluginKey)
      assert.match(enable.approvalFingerprint, /^ap1-/)
      assert.equal((await cli('status')).runtime.runtimeId, runtime)
      await cli('plugin', 'enable', pluginKey, '--approve', enable.approvalFingerprint)
    }
    await running(finalVersion)
    assert.deepEqual(await settings.read(true), original)
    console.log('通过 升级后只保留 Pi 入口，停用时恢复原命令，撤权后重新启用未覆盖。')
  } finally {
    if (localGit?.listening) localGit.close()
    try {
      await center?.shutdown()
    } finally {
      await stopHost(server)
    }
    const target = await realpath(root)
    assert.ok(target === root && dirname(target) === parent && basename(target).startsWith('upgrade-'))
    await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 })
  }
}

await main()
