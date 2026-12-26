// Windows 联调。在隔离的真实 Orca 里，一个 Pi Chat 与两个命令行启动的 worker 同时工作。
// 模型为回环模拟，不读取实际账号，也不连接日常使用的 Orca。
// 用法 node --experimental-strip-types scripts/worker-host-probe.mjs [启动器]
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Controller } from '../src/core/controller.ts'
import { probeCodex } from '../src/core/platform.ts'
import { localCommands } from '../src/native/orca-commands.ts'
import { defaultUsage } from '../src/protocol.ts'
import { probeNativeHost } from './native-host-probe.mjs'
import { act, freePort, piFixture, piModel, services, textFixture, until } from './probe-fixture.mjs'

const source = resolve(process.argv[2] || 'dist/device-bridge/launchers/win32-x64.exe')
const digest = createHash('sha256').update(readFileSync(source)).digest('hex')
const { binary } = await probeCodex()
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-worker-host-')))
const project = (id) => {
  const path = join(root, id)
  mkdirSync(path)
  const marker = randomUUID()
  writeFileSync(join(path, 'marker.txt'), marker)
  return { marker, workspace: { id, name: id, path } }
}
const first = project('first')
const second = project('second')
// 其他服务的模型用「服务/模型 ID」指定。
const dshModel = 'deepseek-v4.1-flash_0123456789abcdef'
const tasks = [
  { title: 'T9001 第一项', key: 'PROBE_TASK_ONE', project: first, model: piModel, turns: 0 },
  { title: 'T9002 第二项', key: 'PROBE_TASK_TWO', project: second, model: 'dsh/' + dshModel, turns: 0 }
]
const together = '与两个任务同时进行'

// 三个会话的第一次请求都到达后才放行，任何一个会话被排队都会超时。
const arrived = new Set()
let release
const all = new Promise((ready) => (release = ready))
async function meet(name) {
  arrived.add(name)
  if (arrived.size === 3) release()
  await all
}

const read = 'Get-Content -Raw marker.txt'
// worker 先读取所在项目的标记，再照任务说明里的命令上报。
async function perform(task, text) {
  const turn = task.turns++
  if (turn === 0) {
    await meet(task.key)
    return { command: read }
  }
  if (turn === 1) {
    assert.ok(text.includes(task.project.marker), task.title + ' 没有在所选项目里执行')
    const line = text.split(/\r?\n|\\n/).find((l) => /orchestration send .*--type worker_done/.test(l))
    assert.ok(line, '任务说明里没有上报命令')
    return {
      command: line
        .trim()
        // 测试宿主使用独立配置目录，部分版本在任务说明里把 CLI 称为 orca-dev。
        // 此处使用启动该宿主的正式 CLI，ORCA_USER_DATA_PATH 仍指向隔离配置。
        .replace(/^orca-dev(?= orchestration )/, 'orca')
        .replace(/--subject '[^']*'/, "--subject '" + task.key + "'")
        .replace(/--body '[^']*'/, "--body '" + task.project.marker + "'")
    }
  }
  task.result = text
  return { content: '已上报 ' + task.key }
}

async function respond({ messages }) {
  const text = messages
    .map(({ content }) =>
      typeof content === 'string' ? content : (content ?? []).map((p) => p.text ?? '').join('\n')
    )
    .join('\n')
  if (text.includes(tasks[0].key)) return perform(tasks[0], text)
  if (!text.includes(together)) return { content: 'READY' }
  if (messages.some((m) => m.role === 'tool'))
    return { content: text.includes(first.marker) ? first.marker : '没有读到标记' }
  await meet('chat')
  return { command: read }
}

const dsh = textFixture(
  { id: 'dsh', name: 'DSH', model: dshModel, displayName: 'DeepSeek V4.1 Flash' },
  (prompt) => perform(tasks[1], prompt)
)
const pi = await piFixture(root, respond)
const host = new Controller(
  { binary, adapters: { pi: pi.adapter, dsh } },
  { ...services(), usageFile: join(root, 'ledger', 'usage.sqlite') }
)
const previous = process.env.ORCA_USER_DATA_PATH
let work
let most = 0
let watch
try {
  await host.init('test')
  await act(host, 'startHost', {
    address: '127.0.0.1',
    port: await freePort(),
    name: 'test',
    autoStart: false
  })
  await act(host, 'setUsage', { settings: { ...defaultUsage(), mode: 'observe' } })
  const { version } = await probeNativeHost({
    cwd: first.workspace.path,
    prompt: '准备',
    expected: 'READY',
    nativeModel: piModel,
    effort: 'high',
    timeout: 90000,
    async configureHost(profile) {
      // 工作机与本脚本同进程，工具里的 orca 命令必须指向隔离宿主。
      process.env.ORCA_USER_DATA_PATH = profile
      let focus = first.workspace
      work = new Controller(
        { binary },
        {
          ...services(),
          commandSettings: () => localCommands(profile),
          nativeInstall: { source, digest, directory: join(root, 'native') },
          focus: async () => focus,
          projects: async () => [first.workspace, second.workspace]
        }
      )
      await work.init('test')
      const { invitation } = (await act(host, 'invite')).host
      await act(work, 'pair', { name: 'test-work', invitation })
      await until(work, (s) => s.client.status === 'pending')
      const { id } = host.snapshot().host.pending[0]
      await act(host, 'decide', { id, accept: true })
      for (const [agent, model] of [
        ['pi', piModel],
        ['dsh', dshModel]
      ]) {
        await act(host, 'hostModels', { agent })
        await act(host, 'setAccess', { id, agent, models: [model] })
      }
      for (const { workspace } of [second, first]) {
        focus = workspace
        await work.workspaceChanged(workspace.id)
        const { native } = await until(
          work,
          (s) =>
            !s.client.configuring &&
            s.native.status === 'armed' &&
            s.native.providers.length === 2 &&
            s.native.path === workspace.path
        )
        await act(work, 'setFullAccess', { fullAccess: true, grantId: native.grantId })
      }
      watch = setInterval(() => {
        const busy = work.snapshot().sessions.filter((s) => s.status === 'busy')
        most = Math.max(most, busy.length)
      }, 50)
    },
    async beforeClose(_history, { cli, read, id }) {
      await cli('repo', 'add', '--kind', 'folder', '--path', second.workspace.path)
      const { terminal } = await cli(
        'terminal',
        'create',
        '--worktree',
        'path:' + first.workspace.path,
        '--title',
        '主控'
      )
      for (const task of tasks) {
        const file = join(root, task.key + '.md')
        writeFileSync(file, '# ' + task.title + '\n\n' + task.key + '\n\n读取 marker.txt 并上报。\n')
        const started = await cli(
          'orchestration',
          'worker-start',
          '--environment',
          'local',
          '--worktree',
          'path:' + task.project.workspace.path,
          '--agent',
          'pi',
          '--model',
          task.model,
          '--task-title',
          task.title,
          '--spec-file',
          file,
          '--from',
          terminal.handle,
          '--full'
        )
        assert.equal(started.state, 'ready')
        assert.equal(started.mode.mode, 'structured', 'worker 没有以聊天方式启动')
        assert.equal(started.launch.effective.model, task.model)
        task.dispatch = started.dispatchId
      }
      const sent = await cli('agent', 'send', id, together)
      assert.equal(sent.status, 'accepted')
      await read(together, first.marker)
      for (let i = 0; i < 240 && !tasks.every((t) => t.result); i++) await wait(250)
      assert.equal(most, 3, '三个会话没有同时执行')
      const { messages } = await cli('orchestration', 'check', '--terminal', terminal.handle, '--all')
      for (const task of tasks) {
        assert.ok(task.result && !/退出码 [1-9]/.test(task.result), task.title + ' 命令执行或上报失败')
        const done = messages.find((m) => m.type === 'worker_done' && m.subject === task.key)
        assert.ok(done, '主控没有收到 ' + task.title)
        assert.equal(done.body, task.project.marker)
        const { dispatch } = await cli(
          'orchestration',
          'worker-show',
          '--dispatch',
          task.dispatch,
          '--full'
        )
        assert.equal(dispatch.status, 'completed')
      }
      assert.deepEqual(
        work
          .snapshot()
          .sessions.map((s) => [s.agent, s.path, s.fullAccess])
          .sort(),
        [
          ['dsh', second.workspace.path, true],
          ['pi', first.workspace.path, true],
          ['pi', first.workspace.path, true]
        ]
      )
    }
  })
  console.log('Orca', version, '一个 Pi Chat 与两个命令行 worker 同时完成，主控收到两份结果')
} finally {
  clearInterval(watch)
  if (previous === undefined) delete process.env.ORCA_USER_DATA_PATH
  else process.env.ORCA_USER_DATA_PATH = previous
  release()
  await work?.shutdown()
  await host.shutdown()
  pi.close()
  await wait(500)
  rmSync(root, { force: true, recursive: true, maxRetries: 8, retryDelay: 200 })
}
