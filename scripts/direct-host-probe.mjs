// Windows 联调。真实 Orca、启动器和中心 Pi CLI，模型为回环模拟，配对只在内存。不读取实际账号。
// 用法 node --experimental-strip-types scripts/direct-host-probe.mjs [启动器]
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as httpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { createPi } from '../src/agents/pi.ts'
import { Controller } from '../src/core/controller.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { probeCodex } from '../src/core/platform.ts'
import { hostedId } from '../src/native/hosted.ts'
import { localCommands } from '../src/native/orca-commands.ts'
import { defaultUsage } from '../src/protocol.ts'
import { probeNativeHost } from './native-host-probe.mjs'

const piModel = 'local-probe/glm-5.3-flash'
const cursorModel = 'grok-4.7'
const command = 'Get-Content -Raw marker.txt'
// 部分模型会把自己的工具标记当正文输出。中心应要求重新调用，窗口里不能出现这段原文。
const leaked =
  '<｜DSML｜function_calls>\n<｜DSML｜invoke name="run_command">\n<｜DSML｜parameter name="command" string="true">' +
  command +
  '</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>'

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
  for (let i = 0; i < 750; i++) {
    const s = c.snapshot()
    assert.equal(s.error, '')
    if (check(s)) return s
    await wait(20)
  }
  throw Error('等待工作机就绪超时')
}
async function freePort() {
  const s = createServer().listen(0, '127.0.0.1')
  await once(s, 'listening')
  const { port } = s.address()
  await new Promise((r) => s.close(r))
  return port
}

// 真实 Pi CLI 连接的假模型。只有工具结果带回标记后才给出标记。
async function piFixture(root, marker) {
  const home = join(root, 'center-home')
  const agent = join(home, '.pi', 'agent')
  mkdirSync(agent, { recursive: true })
  const requests = []
  const server = httpServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const packet = JSON.parse(body)
    requests.push(packet)
    const reply =
      requests.length === 1
        ? { content: leaked }
        : body.includes(marker)
          ? { content: marker }
          : {
              tool_calls: [
                {
                  index: 0,
                  id: 'call-' + requests.length,
                  type: 'function',
                  function: { name: 'run_command', arguments: JSON.stringify({ command }) }
                }
              ]
            }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const end of [false, true])
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'probe',
            object: 'chat.completion.chunk',
            created: 1,
            model: packet.model,
            ...(end && { usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 } }),
            choices: [
              {
                index: 0,
                delta: end ? {} : { role: 'assistant', ...reply },
                finish_reason: end ? (reply.tool_calls ? 'tool_calls' : 'stop') : null
              }
            ]
          }) +
          '\n\n'
      )
    res.end('data: [DONE]\n\n')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  writeFileSync(
    join(agent, 'models.json'),
    JSON.stringify({
      providers: {
        'local-probe': {
          baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
          api: 'openai-completions',
          apiKey: 'NOT_A_REAL_KEY',
          models: [
            { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', reasoning: true },
            { id: 'hidden', name: 'Hidden' }
          ]
        }
      }
    })
  )
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({ defaultProvider: 'local-probe', defaultModel: 'glm-5.3-flash' })
  )
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMP: home,
    TEMP: home,
    TMPDIR: home,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    PATH: ''
  }
  return {
    adapter: createPi(env),
    requests,
    close() {
      server.closeAllConnections()
      server.close()
    }
  }
}

// 尚未接入原生工具的服务仍走文本协议，在同一个 Pi Chat 里使用。
function cursorFixture(marker) {
  return {
    id: 'cursor',
    name: 'Cursor',
    models: async () =>
      cleanCatalog({
        data: [
          {
            model: cursorModel,
            displayName: 'Grok 4.7',
            supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
            defaultReasoningEffort: 'high'
          },
          { model: 'hidden' }
        ]
      }),
    async run({ prompt, model, usage }) {
      assert.equal(model, cursorModel)
      usage({ total: 22, input: 15, output: 7 })
      if (prompt.includes(marker)) return marker
      const bridge = /"bridge":"([0-9a-f]{32})"/.exec(prompt)?.[1]
      return JSON.stringify({ bridge, tool: 'run_command', args: { command } })
    }
  }
}

const source = resolve(process.argv[2] || 'dist/device-bridge/launchers/win32-x64.exe')
const digest = createHash('sha256').update(readFileSync(source)).digest('hex')
const { binary } = await probeCodex()
for (const agent of ['pi', 'cursor']) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-direct-host-')))
  const cwd = join(root, 'project')
  mkdirSync(cwd)
  const marker = randomUUID()
  writeFileSync(join(cwd, 'marker.txt'), marker)
  const model = agent === 'pi' ? piModel : cursorModel
  const labels = {
    [piModel]: '🔗 GLM 5.3 Flash',
    [hostedId('cursor', cursorModel)]: '🔗 Cursor · Grok 4.7'
  }
  const pi = await piFixture(root, marker)
  const host = new Controller(
    { binary, adapters: { pi: pi.adapter, cursor: cursorFixture(marker) } },
    { ...services(), usageFile: join(root, 'ledger', 'usage.sqlite') }
  )
  let work, approvals
  let approved = 0
  try {
    await host.init('test')
    const address = '127.0.0.1'
    await act(host, 'startHost', { address, port: await freePort(), name: 'test', autoStart: false })
    await act(host, 'setUsage', { settings: { ...defaultUsage(), mode: 'observe' } })
    const { version } = await probeNativeHost({
      cwd,
      prompt: '读取随机标记',
      expected: marker,
      mode: 'ask',
      nativeModel: agent === 'pi' ? piModel : hostedId('cursor', cursorModel),
      effort: 'high',
      expectedModels: Object.keys(labels),
      expectedLabels: labels,
      timeout: 60000,
      async configureHost(profile) {
        const commands = () => localCommands(profile)
        const initial = await commands().read(true)
        assert.equal(initial.pi, '')
        work = new Controller(
          { binary },
          {
            ...services(),
            commandSettings: commands,
            nativeInstall: { source, digest, directory: join(root, 'native') },
            focus: async () => ({ id: 'workspace', name: 'test', path: cwd })
          }
        )
        await work.init('test')
        const { invitation } = (await act(host, 'invite')).host
        await act(work, 'pair', { name: 'test-work', invitation })
        await until(work, (s) => s.client.status === 'pending')
        const { id } = host.snapshot().host.pending[0]
        await act(host, 'decide', { id, accept: true })
        for (const [service, granted] of [
          ['pi', piModel],
          ['cursor', cursorModel]
        ]) {
          await act(host, 'hostModels', { agent: service })
          await act(host, 'setAccess', { id, agent: service, models: [granted] })
        }
        await until(
          work,
          (s) => !s.client.configuring && s.native.status === 'armed' && s.native.providers.length === 2
        )
        const { pi: applied, ...others } = await commands().read(true)
        assert.match(applied, /^"[^"]+" --orca-pi$/)
        assert.deepEqual({ pi: '', ...others }, initial, '只能接管 Pi 入口')
        assert.equal(work.snapshot().native.fullAccess, false)
        approvals = setInterval(() => {
          const { approval } = work.snapshot().chat
          if (!approval) return
          assert.ok(approval.command.includes(command))
          approved++
          void work.act({ type: 'approve', id: approval.id, accept: true })
        }, 100)
        console.log(agent, '仅接管 Pi 入口，两项服务已在同一目录')
      },
      followup: { prompt: '再说一次', expected: marker },
      async beforeClose(history) {
        assert.doesNotMatch(JSON.stringify(history.entries), /DSML|"bridge"/)
        assert.deepEqual(
          history.entries.filter((e) => e.kind === 'tool').map((e) => [e.name, e.state]),
          // 逐次审批时另有一条提示，引导用户到侧栏确认。
          [
            ['bash', 'completed'],
            ['工作机', 'completed']
          ]
        )
        assert.ok(approved > 0)
        const usage = host.snapshot().host.devices[0].usage.today
        // Pi 四次请求依次为漏出标记、重新调用、答复和第二轮。文本协议没有第一步。
        assert.deepEqual(
          [usage.turns, usage.tokens, usage.models[0].agent, usage.models[0].model],
          [2, agent === 'pi' ? 88 : 66, agent, model]
        )
        if (agent === 'pi') {
          assert.equal(pi.requests.length, 4)
          assert.ok(pi.requests.every((r) => r.tools.length === 4 && r.reasoning_effort === 'high'))
        }
        const s = work.snapshot()
        assert.equal(s.chat.fullAccess, false)
        assert.equal(s.native.agent, agent)
        assert.equal(s.native.modelLabel, agent === 'pi' ? 'GLM 5.3 Flash' : 'Grok 4.7')
        await act(work, 'disconnect')
        assert.deepEqual(work.snapshot().nativeCommands, {})
      }
    })
    console.log('Orca', version, agent, 'Pi Chat 两轮通过，命令在工作机执行并显示为工具卡片')
  } finally {
    clearInterval(approvals)
    await work?.shutdown()
    await host.shutdown()
    pi.close()
    await wait(500)
    rmSync(root, { force: true, recursive: true, maxRetries: 8, retryDelay: 200 })
  }
}
