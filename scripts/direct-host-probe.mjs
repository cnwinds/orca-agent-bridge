import { hosted, windowFor, agentNames } from '../src/protocol.ts'
import { hostedId } from '../src/native/hosted.ts'
// Windows 联调。仅使用隔离宿主、内存配对和模拟模型，不读取实际账号。
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { Controller } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { defaultUsage } from '../src/protocol.ts'
import { localCommands } from '../src/native/orca-commands.ts'
import { probeNativeHost } from './native-host-probe.mjs'

function services() {
  const data = new Map()
  return {
    secrets: {
      get: async (k) => data.get(k) ?? null,
      set: async (k, v) => {
        data.set(k, v)
      },
      delete: async (k) => {
        data.delete(k)
      }
    },
    getPrefs: async () => ({}),
    save: async () => {},
    focus: async () => null,
    notify: () => {}
  }
}
async function act(c, type, fields = {}) {
  const state = await c.act({ type, ...fields })
  assert.equal(state.error, '', type + ' ' + state.error)
  return state
}
async function until(c, check) {
  for (let i = 0; i < 500; i++) {
    const s = c.snapshot()
    assert.equal(s.error, '')
    if (check(s)) return s
    await wait(20)
  }
  throw Error('等待工作机就绪超时')
}

const source = resolve(process.argv[2] || 'dist/device-bridge/launchers/win32-x64.exe')
const digest = createHash('sha256').update(readFileSync(source)).digest('hex')
for (const agent of process.argv.length > 3 ? process.argv.slice(3) : ['pi', 'cursor']) {
  assert.ok(Object.hasOwn(agentNames, agent) && (['pi', 'cursor'].includes(agent) || hosted(agent)))
  const entry = windowFor(agent)
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-direct-host-')))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  const model = agent === 'pi' ? 'local-probe/glm-5.3-flash' : 'grok-4.7'
  const alias = hosted(agent) ? hostedId(agent, model) : model
  const label =
    agent === 'pi'
      ? '🔗 GLM 5.3 Flash'
      : hosted(agent)
        ? '🔗 ' + agentNames[agent] + ' · Test'
        : '🔗 Grok 4.7'
  const challenge = randomUUID()
  const expected = 'ok-' + randomUUID()
  let calls = 0
  const adapter = {
    id: agent,
    name: agent,
    models: async () =>
      cleanCatalog({
        data: [
          {
            model,
            displayName: hosted(agent) ? 'Test' : agent === 'pi' ? 'GLM 5.3 Flash' : 'Grok 4.7',
            supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
            defaultReasoningEffort: 'high'
          },
          { model: agent === 'pi' ? 'hidden/glm-5.3-flash' : 'hidden' }
        ]
      }),
    async run(input) {
      assert.equal(input.model, model)
      assert.ok(input.prompt.includes(challenge))
      calls++
      input.usage({ total: 17, input: 13, output: 4 })
      return expected
    }
  }
  const host = new Controller(
    { binary: process.execPath, adapters: { [agent]: adapter } },
    { ...services(), usageFile: join(root, 'ledger', 'usage.sqlite') }
  )
  let work
  try {
    await host.init('test')
    const address = '127.0.0.1'
    const s = createServer().listen(0, address)
    await once(s, 'listening')
    const { port } = s.address()
    await new Promise((r) => s.close(r))
    await act(host, 'startHost', { address, port, name: 'test', autoStart: false })
    await act(host, 'setUsage', { settings: { ...defaultUsage(), mode: 'observe' } })
    const { version } = await probeNativeHost({
      agent: entry,
      cwd,
      prompt: challenge,
      expected,
      mode: entry === 'pi' ? 'full-access' : 'ask',
      nativeModel: alias,
      effort: 'high',
      expectedModels: [alias],
      expectedLabels: { [alias]: label },
      timeout: 16000,
      async configureHost(profile) {
        const commands = () => localCommands(profile)
        const initial = await commands().read(true)
        assert.equal(initial[entry], '')
        work = new Controller(
          { binary: process.execPath },
          {
            ...services(),
            directChat: true,
            commandSettings: commands,
            nativeInstall: { source, digest, directory: join(root, 'native') },
            focus: async () => ({ id: 'workspace', name: 'test', path: cwd })
          }
        )
        await work.init('test')
        await act(work, 'pair', {
          name: 'test-work',
          invitation: (await act(host, 'invite')).host.invitation
        })
        await until(work, (s) => s.client.status === 'pending')
        const { id } = host.snapshot().host.pending[0]
        await act(host, 'decide', { id, accept: true })
        await act(host, 'hostModels', { agent })
        await act(host, 'setAccess', { id, agent, models: [model] })
        await until(work, (s) => !s.client.configuring && s.native.status === 'armed')
        const result = await commands().read(true)
        assert.match(result[entry], new RegExp('--orca-' + entry + '$'))
        assert.equal(result.codex, initial.codex)
        assert.equal(work.snapshot().native.fullAccess, false)
        console.log(agent, '自动配置就绪')
      },
      followup: { prompt: challenge + ' second', expected },
      async beforeClose() {
        assert.equal(calls, 2)
        const usage = host.snapshot().host.devices[0].usage.today
        assert.deepEqual([usage.turns, usage.tokens, usage.models[0].model], [2, 34, model])
        assert.equal(usage.models[0].agent, agent)
        assert.equal(work.snapshot().chat.fullAccess, false)
        assert.equal(work.snapshot().native.modelLabel, hosted(agent) ? '🔗 Test' : label)
        await act(work, 'disconnect')
        assert.deepEqual(work.snapshot().nativeCommands, {})
      }
    })
    console.log('Orca', version, agent, '原生窗口通过，2 轮 34 Token')
  } finally {
    await work?.shutdown()
    await host.shutdown()
    rmSync(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 150 })
  }
}
