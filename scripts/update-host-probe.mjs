// Windows 隔离命令设置和热更新联调，仅使用独立的本机临时宿主和临时发布密钥。
// 执行 node scripts/update-host-probe.mjs。真实账号、主配置和签名私钥均不参与。
import { generateKeyPairSync, sign } from 'node:crypto'
import { localCommands } from '../src/native/orca-commands.ts'
import { fileURLToPath } from 'node:url'
import { build, transform } from 'esbuild'
import { describeRelease, readRelease, releaseKey, newer } from '../src/update/release.ts'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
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

const pluginKey = 'local.device-bridge'
// 仅旧测试副本带此入口。按真实安装后的 import.meta.url 定位 Worker，环境和 CLI 路径完全由宿主提供。
async function trialWorker(source, key, profile) {
  const bundle = await build({
    stdin: {
      contents: `
        import activate, {deactivate} from 'test:worker'
        import {localCommands} from './src/native/orca-commands.ts'
        import {configureCommands,restoreCommand,savedCommands} from './src/native/command-setup.ts'
        import {installUpdate} from './src/update/installer.ts'
        import {readRelease} from './src/update/release.ts'
        import {dirname, join} from 'node:path'
        import {fileURLToPath} from 'node:url'
        import {realpathSync, existsSync, writeFileSync} from 'node:fs'

        export {deactivate}
        // 只读写测试宿主的两项 Command。断言和出错标记均不暴露命令、设置内容或通信参数。
        async function checkCommands(profile, marker, secrets) {
          let stage = '检查隔离目录'
          try {
            if (process.env.ORCA_USER_DATA_PATH !== profile ||
                realpathSync.native(profile) !== profile || !existsSync(marker('begin')))
              throw Error()
            const commands = localCommands(profile)
            const launcher = '"' + join(profile, '工作机 夹具', 'orca-bridge.exe') + '"'
            const codex = launcher + ' --orca-workspace'
            const agy = launcher + ' --orca-antigravity'
            const custom = launcher + ' --custom-test'
            async function verify(c, a) {
              const current = await commands.read()
              if (current.codex !== c || current.antigravity !== a) throw Error()
            }
            stage = '检查初始状态'
            await verify('', '')
            try {
              stage = '预置自定义命令'
              await commands.write('codex', custom)
              await verify(custom, '')
              stage = '写入两项命令'
              const status=await configureCommands(commands,secrets,codex,'both')
              if(status.codex!=='managed'||status.antigravity!=='managed') throw Error()
              await verify(codex, agy)
              stage = '恢复单项'
              await restoreCommand(commands,secrets,'codex')
              await verify(custom, agy)
              stage = '恢复双项'
              await configureCommands(commands,secrets,codex,'both')
              await verify(codex, agy)
              await restoreCommand(commands,secrets,'antigravity')
              await verify(codex, '')
              await restoreCommand(commands,secrets,'codex')
              await verify(custom, '')
              if(Object.keys(await savedCommands(secrets)).length) throw Error()
              stage = '清除临时命令'
            } finally {
              // 如果先前的写入超时，回读确认现状，不盲目重放请求。
              const remaining = await commands.read()
              if (remaining.antigravity === agy) await commands.write('antigravity', '')
              if (remaining.codex === custom || remaining.codex === codex)
                await commands.write('codex', '')
              await verify('', '')
            }
            stage = '为升级前后两个工作线程预置两项备份'
            await commands.write('codex', custom)
            await configureCommands(commands, secrets, codex, 'both')
            await verify(codex, agy)
            writeFileSync(marker('commands-ok'), '1', {flag: 'wx'})
          } catch {
            throw Error('隔离 Command 联调失败，阶段为' + stage)
          }
        }

        export default async function run(api) {
          const profile = ${JSON.stringify(profile)}
          const dir = dirname(fileURLToPath(import.meta.url))
          if (process.env.ORCA_USER_DATA_PATH !== profile || realpathSync.native(profile) !== profile ||
              dirname(dir) !== join(profile, 'plugins', 'local.device-bridge'))
            throw Error('隔离宿主位置不符。')
          const marker = path => join(profile, 'probe-' + path)
          await checkCommands(profile, marker, api.secrets)
          // 新旧两个版本的 Controller 都要在启动时载入真实密钥存储里的测试备份。
          await activate(api)
          writeFileSync(marker('ready'), JSON.stringify({
            pid: process.pid, resources: !!process.env.ORCA_APP_RESOURCES_PATH,
            runtime: !!process.resourcesPath
          }), {flag: 'wx'})
          const timer = setInterval(async () => {
            if (!existsSync(marker('upgrade'))) return
            clearInterval(timer)
            try {
              const release = readRelease(marker('download'))
              writeFileSync(marker('started'), '1', {flag: 'wx'})
              await installUpdate(release, dir, () => process.env.ORCA_USER_DATA_PATH === profile)
            } catch (e) {
              writeFileSync(marker('error'), String(e.message).slice(0, 240), {flag: 'wx'})
            }
          }, 100)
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
        name: 'temporary-keys',
        setup(b) {
          b.onResolve({ filter: /^test:worker$/ }, () => ({ path: 'worker', namespace: 'test' }))
          b.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: source, loader: 'js' }))
          b.onLoad({ filter: /[\\/]update[\\/]release\.ts$/ }, ({ path }) => ({
            contents: readFileSync(path, 'utf8').replace(releaseKey, key),
            loader: 'ts'
          }))
        }
      }
    ]
  })
  return Buffer.from(bundle.outputFiles[0].contents)
}

async function temporaryPackage(profile) {
  const path = join(import.meta.dirname, '../dist/device-bridge')
  const original = readRelease(path)
  const manifest = JSON.parse(original.get('orca-plugin.json'))
  assert.equal(manifest.id, 'device-bridge')
  assert.equal(manifest.execution, 'trusted-worker')
  assert.deepEqual(manifest.capabilities.map((c) => c.kind).sort(), [
    'secrets:own',
    'storage:own',
    'workspace:read'
  ])
  const oldVersion = '0.5.99'
  assert.ok(newer(manifest.version, oldVersion))
  const keys = generateKeyPairSync('ed25519')
  const key = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const worker = original.get('worker.mjs').toString().replaceAll(releaseKey, key)
  assert.ok(worker.includes(key), '签名包缺少验签公钥')
  const testWorker = await trialWorker(worker, key, profile)
  function signed(version) {
    const data = new Map(original)
    data.set('orca-plugin.json', Buffer.from(JSON.stringify({ ...manifest, version }, null, 2) + '\n'))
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
  return {
    oldVersion,
    newVersion: manifest.version,
    oldData: signed(oldVersion),
    newData: signed(manifest.version),
    verifier
  }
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
  let server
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
    for (const [directory, data] of [
      [source, bundle.oldData],
      [marker('download'), bundle.newData]
    ])
      for (const [path, value] of data) {
        await mkdir(dirname(join(directory, path)), { recursive: true })
        await writeFile(join(directory, path), value, { flag: 'wx' })
      }
    const { verifier, oldVersion, newVersion } = bundle
    assert.equal(verifier.verifyRelease(verifier.readRelease(source)), oldVersion)
    const opts = { cwd: home, env, windowsHide: true }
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
    const approval = await cli('plugin', 'install', source)
    assert.equal(approval.pluginKey, pluginKey)
    assert.equal(approval.version, oldVersion)
    assert.match(approval.approvalFingerprint, /^ap1-/)
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    await writeFile(marker('begin'), '1', { flag: 'wx' })
    await cli('plugin', 'install', source, '--approve', approval.approvalFingerprint)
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
      assert.equal(item.source.reference, source)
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
    await writeFile(marker('upgrade'), '1', { flag: 'wx' })
    assert.ok(existsSync(marker('commands-ok')), '隔离命令读写测试超时')
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    console.log('通过 隔离 Worker 已核对 Codex / Antigravity 命令写入、单项恢复、双项恢复和清理。')
    const updated = await running(newVersion)
    assert.notEqual(updated, current)
    assert.equal(readFileSync(marker('started'), 'utf8'), '1')
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    assert.equal(verifier.verifyRelease(verifier.readRelease(source)), newVersion)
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
    const applied = {
      codex: launcher + ' --orca-workspace',
      antigravity: launcher + ' --orca-antigravity'
    }
    const original = { codex: launcher + ' --custom-test', antigravity: '' }
    assert.deepEqual(await settings.read(), applied)
    assert.equal((await cli('status')).runtime.runtimeId, runtime)
    await cli('plugin', 'disable', pluginKey)
    assert.equal((await list()).status, 'disabled')
    assert.deepEqual(await settings.read(), original)
    const enable = await cli('plugin', 'enable', pluginKey)
    if (enable.approvalFingerprint) {
      assert.equal(enable.pluginKey, pluginKey)
      assert.match(enable.approvalFingerprint, /^ap1-/)
      assert.equal((await cli('status')).runtime.runtimeId, runtime)
      await cli('plugin', 'enable', pluginKey, '--approve', enable.approvalFingerprint)
    }
    await running(newVersion)
    assert.deepEqual(await settings.read(), original)
    console.log('通过 新版 Worker 已在停用时恢复自定义和空命令，再次启用未覆盖。')
  } finally {
    await stopHost(server)
    const target = await realpath(root)
    assert.ok(target === root && dirname(target) === parent && basename(target).startsWith('upgrade-'))
    await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 })
  }
}

await main()
