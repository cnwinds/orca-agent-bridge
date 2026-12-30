// 两台真实 orca serve，独立配置与回环端口。只使用测试目录中的开发包，不访问已运行的宿主。
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Hub } from '../src/core/transport.ts'
const run = promisify(execFile)
const cli = process.env.ORCA_CLI_COMMAND
assert.ok(cli && isAbsolute(cli), '请指定 ORCA_CLI_COMMAND 绝对路径。')
const dist = join(import.meta.dirname, '..', 'dist')
const source = await realpath(join(dist, 'device-bridge'))
const entry = join(dist, 'headless.mjs')
const parent = await realpath(join(import.meta.dirname, '..', '.orca'))
const root = await mkdtemp(join(parent, 'control-'))
const pluginKey = 'cnwinds.device-bridge'
const allowed =
  /^(systemroot|username|user|logname|userdomain|allusersprofile|programdata|programfiles(\(x86\))?|programw6432|commonprogramfiles|psmodulepath|windir|systemdrive|os|processor_architecture|comspec|pathext|path|shell|lang|lc_\w+)$/i
const servers = new Set()

async function port() {
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const p = s.address().port
  await new Promise((resolve) => s.close(resolve))
  return p
}
async function stop(s) {
  if (!s?.pid || s.exitCode !== null || s.signalCode !== null) return
  const ended = once(s, 'exit', { signal: AbortSignal.timeout(15000) })
  if (process.platform === 'win32')
    await run(
      join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/F', '/T', '/PID', String(s.pid)],
      { windowsHide: true }
    ).catch(() => {})
  else s.kill('SIGTERM')
  await ended
  servers.delete(s)
}
async function until(test, label) {
  for (let i = 0; i < 45; i++) {
    const r = await test()
    if (r) return r
    await wait(200)
  }
  throw Error('等待超时 ' + label)
}
async function machine(name) {
  const profile = join(root, name)
  const home = join(root, name + '-home')
  for (const dir of [profile, home]) await mkdir(dir, { mode: 0o700 })
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => allowed.test(k)))
  Object.assign(env, {
    ORCA_USER_DATA_PATH: profile,
    ORCA_TELEMETRY_DISABLED: '1',
    DO_NOT_TRACK: '1',
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMP: home,
    TEMP: home,
    CODEX_HOME: join(home, 'codex'),
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost'
  })
  if (process.platform === 'win32') env.ORCA_SERVE_RUNTIME = 'electron'
  await writeFile(
    join(profile, 'orca-data.json'),
    JSON.stringify({ settings: { telemetryEnabled: false } }),
    { flag: 'wx', mode: 0o600 }
  )
  const options = { env, cwd: home, windowsHide: true }
  let server, runtime
  async function orca(...args) {
    const response = await run(cli, [...args, '--environment', 'local', '--json'], {
      ...options,
      timeout: 30000
    }).catch((e) => e)
    if (!response.stdout) throw Error('隔离宿主未响应')
    const r = JSON.parse(response.stdout)
    if (runtime && args[0] === 'status') assert.ok(r.result.runtime.runtimeId === runtime, '宿主不匹配')
    if (r.error?.code === 'approval_required' && args[1] === 'install' && args.length === 3)
      return r.error.data
    if (!r.ok) throw Error('Orca ' + args.slice(0, 2).join(' ') + ' ' + r.error?.code)
    return r.result
  }
  async function call(args, input = '', failure = false) {
    const p = run(process.execPath, [entry, 'orca', '--json', ...args], { ...options, timeout: 20000 })
    p.child.stdin.end(input)
    const res = await p.catch((e) => e)
    if (!res.stdout) throw Error('管理命令未响应 ' + args.slice(0, 2).join(' '))
    const r = JSON.parse(res.stdout)
    if (r.ok === failure || Boolean(res.code) !== failure)
      throw Error('管理命令状态异常 ' + args.slice(0, 2).join(' ') + ' ' + (r.error || ''))
    return r.result
  }
  const bridge = (...args) => call(args)
  async function start(install) {
    assert.equal((await orca('status')).runtime?.reachable, false)
    const listen = await port()
    server = spawn(
      cli,
      [
        'serve',
        '--bind',
        '127.0.0.1',
        '--port',
        String(listen),
        '--refuse-public',
        '--no-pairing',
        '--json'
      ],
      { ...options, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    servers.add(server)
    server.stderr.resume()
    let data = ''
    server.stdout.on('data', (chunk) => {
      if (data.length < 65536) data += chunk
    })
    await once(server, 'spawn')
    await until(() => {
      if (server.exitCode !== null) throw Error('隔离宿主提前退出')
      const line = data
        .split(/\r?\n/)
        .find((row) => row.includes('"orca_server_ready"') && row.endsWith('}'))
      if (!line) return
      const ready = JSON.parse(line)
      assert.ok(ready.boundEndpoint === 'ws://127.0.0.1:' + listen)
      return (runtime = ready.runtimeId)
    }, '启动')
    assert.ok(runtime && (await orca('status')).runtime?.reachable)
    if (install) {
      const approval = await orca('plugin', 'install', source)
      assert.equal(approval.pluginKey, pluginKey)
      assert.ok(/^ap1-/.test(approval.approvalFingerprint))
      await orca('status')
      await orca('plugin', 'install', source, '--approve', approval.approvalFingerprint)
    }
    await until(
      async () =>
        (await orca('plugin', 'list')).plugins.some(
          (p) => p.pluginKey === pluginKey && p.status === 'running' && p.source.reference === source
        ),
      '插件运行'
    )
    await until(() => bridge('status').catch(() => null), '管理通道')
  }
  await bridge('init')
  await start(true)
  return {
    bridge,
    call,
    orca,
    home,
    restart: async () => {
      await stop(server)
      runtime = undefined
      await start(false)
    }
  }
}

async function checkModel(work) {
  const memory = new Map()
  let prompted = false
  const hub = new Hub(
    {
      get: async (k) => memory.get(k) ?? null,
      set: async (k, v) => {
        memory.set(k, v)
      },
      delete: async (k) => {
        memory.delete(k)
      }
    },
    () => {},
    (peer) => {
      const timer = setTimeout(
        () => peer.send({ kind: 'nativeFeatures', version: 1, sessions: 4, chat: 1, agents: ['pi'] }),
        15
      )
      peer.onClose(() => clearTimeout(timer))
      peer.onMessage(({ kind, sid, agent, model }) => {
        if (kind === 'nativeModels')
          peer.send({ kind, sid, agent, catalog: { data: [{ model: 'lab/orca-test' }] } })
        if (kind === 'start')
          peer.send({ kind: 'event', sid, event: { type: 'ready', model, fullAccess: false } })
        if (kind === 'prompt') {
          prompted = true
          peer.send({ kind: 'event', sid, event: { type: 'complete', text: '已完成测试' } })
        }
      })
    }
  )
  await hub.start('127.0.0.1', 0, '模拟目录')
  try {
    const w = work.bridge
    const project = join(work.home, 'test-project')
    await mkdir(project)
    await work.orca('repo', 'add', '--kind', 'folder', '--path', project)
    const other = join(work.home, 'other-project')
    await mkdir(other)
    await work.orca('repo', 'add', '--kind', 'folder', '--path', other)
    const second = await until(
      async () => (await w('work', 'projects')).find((p) => p.name === 'other-project'),
      '第二个项目'
    )
    const row = await until(
      async () => (await w('work', 'projects')).find((p) => p.name === 'test-project'),
      '登记项目'
    )
    await work.call(['work', 'pair', '工作机'], hub.invite().invitation)
    const pending = await until(() => hub.pending()[0], '模拟中心收到配对')
    assert.ok((await w('work', 'code')).code === pending.code)
    await hub.decide(pending.id, true)
    const selected = await until(async () => (await w('work', 'models'))[0], '终端工作机模型')
    assert.ok(selected.displayName.includes('模拟目录'))
    const a = await w('work', 'project', row.id)
    assert.ok(a.workspace.id === row.id && a.grantId && !a.fullAccess)
    const b = await w('work', 'project', second.id)
    assert.ok(b.workspace.id === second.id && b.grantId && !b.fullAccess)
    await work.call(['work', 'full-access', 'on', a.grantId], '', true)
    const enabled = await w('work', 'full-access', 'on', b.grantId)
    assert.ok(enabled.fullAccess)
    assert.equal((await w('work', 'project', row.id)).fullAccess, false)
    const current = await w('work', 'project', second.id)
    assert.ok(current.fullAccess)
    assert.equal((await w('work', 'full-access', 'off', current.grantId)).fullAccess, false)
    console.log('通过 真实双项目切换、旧授权标识失效、完全访问只作用于选定项目')
    const ready = await until(
      async () => (await w('status')).work.commands?.pi === 'managed',
      'Pi 命令就绪'
    )
    assert.ok(ready)
    const listing = await work.orca('agent', 'models', '--agent', 'pi')
    assert.ok(
      listing.models.some((r) => r.id === selected.model),
      '终端模型与 Orca 不一致'
    )
    console.log('通过 工作机模型与真实 Orca Pi 目录一致')
    await work.orca(
      'agent',
      'launch',
      '--agent',
      'pi',
      '--surface',
      'chat',
      '--worktree',
      'path:' + project,
      '--model',
      selected.model,
      '--prompt',
      '测试'
    )
    await until(() => prompted, '模拟中心接收命令行消息')
    console.log('通过 无头 Orca Pi Chat 指定模型发起会话，模拟上游收到请求')
  } finally {
    await hub.stop()
  }
}

try {
  const host = await machine('host')
  const work = await machine('work')
  const h = host.bridge,
    w = work.bridge
  assert.equal((await h('status')).host.running, false)
  await h('host', 'start', '127.0.0.1', String(await port()), '测试中心')
  await h('host', 'usage', 'observe')
  assert.equal((await w('status')).host.running, false)
  assert.ok((await w('runtime', 'list')).items.length >= 5)
  await w('runtime', 'policy', 'pi', 'pinned')
  await w('work', 'projects')
  await w('work', 'project')
  await w('diagnostics')
  console.log('通过 双宿主独立安装、运行环境、项目和诊断')
  const { invitation } = await h('host', 'invite')
  await work.call(['work', 'pair', '测试设备'], invitation + '\n')
  const { code } = await until(() => w('work', 'code').catch(() => null), '配对码')
  const {
    pending: [device]
  } = await h('host', 'pending')
  assert.ok(device?.code === code && /^\d{6}$/.test(code))
  await host.call(['host', 'approve', device.id], code === '999999' ? '000000' : '999999', true)
  assert.equal((await h('host', 'devices')).devices.length, 0)
  const group = await h('host', 'group-create', '工作室')
  const approved = await host.call(['host', 'approve', device.id, group.id], code)
  assert.deepEqual(approved.access, {})
  assert.equal(approved.groupId, group.id)
  const id = device.id
  await until(async () => (await w('status')).work.online === 1, '工作机上线')
  await h('host', 'alias', id, '开发机')
  await w('work', 'alias', 'primary', '书房')
  await h('host', 'limit', id, 'daily=16')
  await h('host', 'relay', id, 'on')
  await host.call(['host', 'access', id, 'gemini', 'all'], '', true)
  await h('host', 'group-access', group.id, 'gemini', 'all')
  assert.equal((await h('host', 'devices')).devices[0].access.gemini, '*')
  await h('host', 'group-access', group.id, 'gemini', 'off')
  await w('work', 'usage')
  console.log('通过 配对选组、默认拒绝、双端备注、限额、整组授权及收回')
  await host.restart()
  await until(async () => (await w('status')).work.online === 1, '重启重连')
  const row = (await h('host', 'devices')).devices[0]
  assert.equal(row.alias, '开发机')
  assert.equal(row.usage.limit.daily, 16)
  assert.equal(row.canRelay, true)
  assert.equal(row.groupId, group.id)
  assert.equal((await h('host', 'groups')).groups[0].members, 1)
  assert.ok(!row.access.gemini?.length)
  await h('host', 'group-set', id, 'none')
  await h('host', 'group-delete', group.id, 'confirm')
  assert.equal((await h('host', 'groups')).groups.length, 0)
  await h('host', 'access', id, 'gemini', 'off')
  await h('host', 'revoke', id)
  await until(async () => !(await w('status')).work.online, '断开')
  await h('host', 'stop')
  await h('disable', 'confirm')
  await host.call(['status'], '', true)
  await h('init')
  await until(() => h('status').catch(() => null), '启用后重载')
  console.log('通过 重启恢复、撤权、停止及禁用管理')
  await checkModel(work)
} finally {
  for (const s of servers) await stop(s)
  const target = await realpath(root)
  assert.ok(target === root && dirname(target) === parent && basename(target).startsWith('control-'))
  await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 })
}
