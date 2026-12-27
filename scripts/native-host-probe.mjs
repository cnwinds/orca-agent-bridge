// 仅供 Windows 隔离联调。实际启动本机 Orca 的 Electron 无窗口宿主。
// command、cwd 和提示词均须来自可信测试夹具，禁止传入日常项目或个人账户目录。
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'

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
  // 子进程先行退出时 taskkill 可能返回非零，根进程的 exit 通知也可能稍后才到。
  let failure
  await run(
    join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
    ['/F', '/T', '/PID', String(server.pid)],
    { windowsHide: true, timeout: 10000 }
  ).catch((e) => {
    failure = e
  })
  if (server.exitCode === null && server.signalCode === null)
    await once(server, 'exit', { signal: AbortSignal.timeout(10000) }).catch((e) => {
      throw failure ?? e
    })
}

export async function probeNativeHost({
  command,
  configureHost,
  agent = 'pi',
  cwd,
  prompt,
  expected,
  mode = 'full-access',
  nativeModel = '',
  // 未指定模型时，目录里必须有的默认项。
  defaultModel = '',
  effort = 'xhigh',
  expectedModels,
  expectedLabels,
  expectedProviders,
  catalogOnly = false,
  timeout,
  beforeClose,
  followup,
  // 退出并重新启动宿主后，在同一个聊天里继续。
  reopen
}) {
  assert.equal(process.platform, 'win32', '该实验使用 Windows 桌面版 Orca')
  assert.ok(['full-access', 'ask'].includes(mode))
  assert.ok(['codex', 'antigravity', 'pi', 'cursor'].includes(agent))
  assert.ok((command || configureHost) && (catalogOnly || (prompt && expected)) && isAbsolute(cwd))
  const workspace = realpathSync.native(cwd)
  const orca = (process.env.PATH || '')
    .split(delimiter)
    .filter(isAbsolute)
    .map((dir) => join(dir, 'orca.exe'))
    .find(existsSync)
  assert.ok(orca, '未找到已安装的 Orca CLI')
  await mkdir(labParent, { recursive: true })
  const parent = await realpath(labParent)
  const root = await mkdtemp(join(parent, 'host-'))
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
      // Windows 凭据管理器跨 HOME 共享，隔离夹具只许使用新目录下的文件存储。
      ...(agent === 'antigravity'
        ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', GEMINI_HOME: join(home, '.gemini') }
        : {}),
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '127.0.0.1,localhost'
    })
    await writeFile(
      join(profile, 'orca-data.json'),
      JSON.stringify({
        // 缺少此项时 Orca 会按旧版配置迁移，清掉下面的聊天方式。
        chatUiLaunchTipAudience: { version: 1, membership: 'excluded', basis: 'unreadable-record' },
        settings: {
          agentCmdOverrides: command ? { [agent]: command } : {},
          ...(nativeModel
            ? { agentLaunchChoices: { [agent]: { model: nativeModel, options: { effort } } } }
            : {}),
          nativeChatProviders: { [agent]: true },
          agentPermissionDefault: 'ask',
          agentPermissionOverrides: { [agent]: mode },
          telemetryEnabled: false
        }
      }),
      { flag: 'wx', encoding: 'utf8' }
    )
    const opts = { cwd: home, env, windowsHide: true }
    let runtime
    async function cli(...args) {
      // 启动 worker 和等待消息由 Orca 自己计时。
      const slow = args[0] === 'orchestration'
      const { stdout } = await run(orca, [...args, '--json'], {
        ...opts,
        timeout: slow ? 120000 : 20000
      }).catch((error) => {
        if (slow) return error
        if (args[1] !== 'models') throw error
        const detail = JSON.parse(error.stdout).error
        throw new Error('模型目录查询失败 ' + detail.code + ' ' + String(detail.message).slice(0, 170))
      })
      const r = JSON.parse(stdout)
      assert.equal(
        r.ok,
        true,
        args.slice(0, 2).join(' ') + ' ' + JSON.stringify(r.error ?? r.result ?? r).slice(0, 4000)
      )
      // check 的返回不带宿主标识。
      if (runtime && args[1] !== 'check')
        assert.equal(r._meta?.runtimeId, runtime, 'Orca 配置已切换，停止测试')
      return r.result
    }
    assert.equal((await cli('status')).runtime?.reachable, false, '隔离目录已存在活动宿主')
    async function serve() {
      const port = await privatePort()
      runtime = undefined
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
      return status.runtime
    }
    const { appVersion } = await serve()
    const { repo } = await cli('repo', 'add', '--kind', 'folder', '--path', workspace)
    assert.equal(realpathSync.native(repo.path), workspace)
    if (configureHost) {
      assert.equal(realpathSync.native(profile), join(root, 'profile'))
      await configureHost(profile)
    }
    const catalog = await cli('agent', 'models', '--agent', agent, '--worktree', 'path:' + workspace)
    // 隔离夹具只有一台中心，配对后才知道随机生成的来源编号。旧短写仍用于验证启动兼容。
    const source = /^bridge-[a-z]+\/([a-f0-9]{24})\./.exec(catalog.models[0]?.id)?.[1]
    const scoped = (id) => {
      if (!source || id.includes('/' + source + '.')) return id
      const provider = id.startsWith('bridge-') ? id.split('/')[0] : 'bridge-pi'
      const hash = createHash('sha256')
        .update(source + '\n' + id)
        .digest('hex')
        .slice(0, 32)
      return provider + '/' + source + '.' + hash
    }
    if (expectedModels)
      assert.deepEqual(
        catalog.models.map((m) => m.id).sort(),
        expectedModels.map(scoped).sort(),
        '原生 Chat 模型目录必须与本设备的授权一致'
      )
    if (expectedLabels)
      for (const [id, label] of Object.entries(expectedLabels))
        assert.equal(
          catalog.models.find((row) => row.id === scoped(id))?.label,
          label,
          '原生 Chat 模型名不符'
        )
    if (expectedProviders)
      for (const [id, provider] of Object.entries(expectedProviders)) {
        const option = catalog.models.find((row) => row.id === id)
        assert.ok(option?.label?.startsWith(provider + ' · '), 'Orca 未显示模型所属的智能体')
      }
    if (catalogOnly) return catalog.models
    assert.ok(
      catalog.models.some((m) => m.id === scoped(nativeModel || defaultModel)),
      '工作机未返回个人设备桥的默认模型'
    )
    const { outcome } = await cli(
      'agent',
      'launch',
      '--worktree',
      'path:' + workspace,
      '--surface',
      'chat',
      '--agent',
      agent,
      '--prompt',
      prompt
    )
    assert.equal(outcome.kind, 'structured', 'Orca 未打开原生 Chat')
    const id = outcome.sessionId
    assert.ok(id)
    async function read(text, marker) {
      const deadline = Date.now() + (timeout ?? (agent === 'antigravity' ? 90000 : 30000))
      let state = 'unknown'
      while (Date.now() < deadline) {
        const history = await cli('agent', 'read', id)
        assert.equal(history.orcaSessionId, id)
        assert.equal(history.kind, 'chat')
        assert.equal(history.agent, agent)
        state = history.state
        if (history.entries.some((e) => e.kind === 'error')) throw Error(agent + ' 隔离会话失败')
        const input = history.entries.findLastIndex((e) => e.role === 'user' && e.text === text)
        const answer = history.entries.findLast((e) => e.role === 'assistant')
        if (state === 'done' && input >= 0 && history.entries.indexOf(answer) > input) {
          if (typeof marker === 'string' ? answer.text.includes(marker) : marker.test(answer.text))
            return history
        }
        await wait(400)
      }
      throw Error('原生 Chat 未返回预期内容，最后状态 ' + state)
    }
    let history = await read(prompt, expected)
    if (followup) {
      const result = await cli('agent', 'send', id, followup.prompt)
      assert.equal(result.status, 'accepted')
      history = await read(followup.prompt, followup.expected)
    }
    if (reopen) {
      await stopHost(server)
      await serve()
      const result = await cli('agent', 'send', id, reopen.prompt)
      assert.equal(result.status, 'accepted')
      history = await read(reopen.prompt, reopen.expected)
    }
    await beforeClose?.(history, { cli, read, id, profile, home })
    return { version: appVersion, history }
  } finally {
    await stopHost(server)
    const target = await realpath(root)
    assert.ok(target === root && dirname(target) === parent && basename(target).startsWith('host-'))
    await rm(target, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 })
  }
}
