// 在本机创建两套独立控制器和一个临时 Orca，连接真实 Antigravity。只允许查阅临时标记，拒绝审批。
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { probeCodex } from '../src/core/platform.ts'
import { Controller } from '../src/core/controller.ts'
import { platformLauncher } from '../src/native/install.ts'
import { probeNativeHost } from './native-host-probe.mjs'

const liveCursor = process.argv.includes('--cursor') && process.env.ORCA_TEST_CUSTOM_CURSOR === '1'
const offline = process.argv.includes('--offline-text')
if (!offline && !liveCursor && process.env.ORCA_TEST_AGY !== '1')
  console.log('跳过真实配对测试。设置 ORCA_TEST_AGY=1 可用本机登录调用一轮 Antigravity。')
else await verify()

async function verify() {
  const parent = realpathSync.native(tmpdir())
  const dir = realpathSync.native(mkdtempSync(join(parent, 'bridge-acp-test-')))
  const cwd = join(dir, 'demo')
  mkdirSync(cwd)
  const code = randomBytes(12).toString('hex')
  writeFileSync(join(cwd, 'marker.txt'), code)
  const workspace = { id: 'probe', name: 'demo', path: cwd }
  const source = join(import.meta.dirname, '../dist/device-bridge/launchers', platformLauncher)
  const binary = (await probeCodex()).binary
  const services = (focus) => {
    const data = new Map()
    let prefs
    return {
      secrets: {
        get: async (k) => data.get(k) ?? null,
        set: async (k, v) => data.set(k, v),
        delete: async (k) => data.delete(k)
      },
      getPrefs: async () => prefs || {},
      save: async (p) => {
        prefs = structuredClone(p)
      },
      focus: async () => focus,
      notify: () => {},
      nativeInstall: {
        source,
        directory: join(dir, 'launcher'),
        digest: createHash('sha256').update(readFileSync(source)).digest('hex')
      }
    }
  }
  const text = offline ? await (await import('./text-bridge.mjs')).fixture(dir, code) : undefined
  const adapters = text?.adapters ?? {}
  if (liveCursor && !offline) {
    const { cursor } = await import('../src/agents/cursor.ts')
    adapters.cursor = {
      ...cursor,
      run: async (input) => {
        console.log(
          '请求 Cursor',
          input.model,
          input.effort,
          '是否含文件结果',
          input.prompt.includes(code)
        )
        try {
          const result = await cursor.run(input)
          console.log(
            'Cursor 回执类型',
            result.includes(code)
              ? '含标记'
              : result.startsWith('{')
                ? 'JSON'
                : result.startsWith('\x60')
                  ? '代码块'
                  : '其他',
            result.length
          )
          return result
        } catch (e) {
          console.log(
            'Cursor 运行结果',
            e.message.startsWith('Cursor') || e.message.startsWith('中心')
              ? e.message.slice(0, 75)
              : '异常'
          )
          throw e
        }
      }
    }
  }
  const center = new Controller({ binary, adapters }, { ...services(null), profiles: text?.profiles })
  const workServices = services(workspace)
  const work = new Controller({ binary }, workServices)
  const act = async (c, action) => {
    const s = await c.act(action)
    assert.equal(s.error, '', action.type + ' ' + s.error)
    return s
  }
  async function until(test) {
    for (let n = 0; n < 500; n++) {
      if (test(work.snapshot())) return
      await wait(30)
    }
    throw Error(work.snapshot().error || '工作机状态超时')
  }
  try {
    const portTest = createServer()
    portTest.listen(0, '127.0.0.1')
    await once(portTest, 'listening')
    const port = portTest.address().port
    await new Promise((r) => portTest.close(r))
    await Promise.all([work.init('test'), center.init('test')])
    await act(center, { type: 'startHost', address: '127.0.0.1', port, name: '中心', autoStart: false })
    const { invitation } = (await act(center, { type: 'invite' })).host
    await act(work, { type: 'pair', name: '工作机', invitation })
    await until((s) => s.client.status === 'pending')
    const pending = center.snapshot().host.pending[0]
    assert.equal(pending.code, work.snapshot().client.code)
    await act(center, { type: 'decide', id: pending.id, accept: true })
    await until((s) => s.client.status === 'online')
    if (liveCursor && !offline) {
      const agent = 'cursor',
        model = 'grok-4.7'
      const listing = await act(center, { type: 'hostModels', agent })
      assert.ok(listing.host.catalog.models.some((r) => r.model === model))
      await act(center, { type: 'setAccess', agent, id: pending.id, models: [model] })
      await until((s) => s.client.agents?.includes(agent))
      const {
        native: { command }
      } = await act(work, { type: 'prepareNative' })
      await act(work, {
        type: 'armNative',
        agent,
        workspaceId: workspace.id,
        workspacePath: cwd,
        host: '中心',
        model: '',
        fullAccess: false
      })
      const guard = setInterval(() => {
        const a = work.snapshot().chat.approval
        if (a) void work.act({ type: 'approve', id: a.id, accept: false })
      }, 100)
      try {
        const result = await probeNativeHost({
          command,
          cwd,
          nativeModel: model,
          effort: 'medium',
          mode: 'ask',
          timeout: 240000,
          prompt:
            '通过上方工作机协议获取 marker.txt。没有结果时仅输出一条带本轮标记的 read_file JSON 请求，不要调用内置工具。有结果时仅回复文件内的随机字符串。',
          expected: code,
          beforeClose: async () => {
            const s = work.snapshot()
            assert.equal(s.native.agent, 'cursor')
            assert.equal(s.chat.model, model)
            assert.equal(s.native.effort, 'medium')
            assert.equal(s.chat.fullAccess, false)
          }
        })
        console.log(
          '隔离 Orca 原生 Chat 通过自建 Cursor 命令与 Grok 4.7 Medium 读回工作机标记',
          result.version
        )
      } finally {
        clearInterval(guard)
      }
      return
    }
    if (text)
      return await text.verify({ center, work, workServices, act, until, id: pending.id, workspace })
    await act(center, { type: 'setAccess', id: pending.id, agent: 'codex', models: '*' })
    await until((s) => s.client.agents?.includes('codex'))
    const setup = await act(work, { type: 'prepareNative' })
    const arm = {
      type: 'armNative',
      agy: true,
      model: '',
      remember: 'project',
      workspaceId: workspace.id,
      workspacePath: cwd,
      host: '中心',
      fullAccess: false
    }
    assert.match((await work.act(arm)).error, /未授权|中心.*启用 Antigravity/)
    await act(center, { type: 'setAccess', id: pending.id, agent: 'antigravity', models: '*' })
    await until((s) => s.client.agents?.includes('antigravity'))
    const both = process.argv.includes('--both')
    const ready = await act(work, { ...arm, both })
    assert.equal(Boolean(ready.native.both), both)
    assert.equal(ready.native.agy, true)
    assert.equal(ready.native.status, 'armed')
    console.log('临时中心已启用，完成配对、授权和模型查询')
    const command = setup.native.command.replace(' --orca-workspace', ' --orca-antigravity')
    const guard = setInterval(() => {
      const approval = work.snapshot().chat.approval
      if (approval) void work.act({ type: 'approve', id: approval.id, accept: false })
    }, 50)
    try {
      const { version } = await probeNativeHost({
        agent: 'antigravity',
        cwd,
        command,
        mode: 'ask',
        nativeModel: 'gemini-helium',
        effort: 'low',
        prompt:
          '只读取当前项目的 marker.txt 文件，原样返回文件里的字符串。不要运行命令，不要写入或改动文件。',
        expected: code,
        beforeClose: async () => {
          const s = work.snapshot()
          assert.equal(s.native.status, 'active')
          assert.equal(s.chat.model, 'gemini-helium')
          assert.equal(s.native.effort, 'low')
          assert.equal(s.chat.fullAccess, false)
          console.log('已核对工作机接入、模型、low 档、Ask 和原生回复标记')
        }
      })
      console.log('通过真实 Orca 原生 Antigravity Chat + 配对传输 + 本机工具', version)
    } finally {
      clearInterval(guard)
    }
    await act(work, { type: 'clearRemembered' })
    await act(center, { type: 'setAccess', id: pending.id, agent: 'antigravity', models: [] })
    assert.equal(work.snapshot().remembered.count, 0)
    await until(
      (s) =>
        s.client.status === 'online' &&
        s.client.agents?.includes('codex') &&
        !s.client.agents.includes('antigravity')
    )
    assert.match((await work.act(arm)).error, /未授权|中心.*启用 Antigravity/)
  } finally {
    text?.close()
    await work.shutdown()
    await center.shutdown()
    assert.ok(dirname(dir) === parent && basename(dir).startsWith('bridge-acp-test-'))
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
  }
}
