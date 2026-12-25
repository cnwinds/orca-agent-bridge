// 隔离宿主联调的公共夹具。凭据只在内存，模型为回环模拟，不读取实际账号。
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer as httpServer } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { createPi } from '../src/agents/pi.ts'
import { cleanCatalog } from '../src/core/models.ts'

export const piModel = 'local-probe/glm-5.3-flash'

export function services() {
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
    projects: async () => [],
    notify: () => {}
  }
}

export async function act(c, type, fields = {}) {
  const state = await c.act({ type, ...fields })
  assert.equal(state.error, '', type + ' ' + state.error)
  return state
}

export async function until(c, check) {
  for (let i = 0; i < 750; i++) {
    const s = c.snapshot()
    assert.equal(s.error, '')
    if (check(s)) return s
    await wait(20)
  }
  throw Error('等待工作机就绪超时')
}

export async function freePort() {
  const s = createServer().listen(0, '127.0.0.1')
  await once(s, 'listening')
  const { port } = s.address()
  await new Promise((r) => s.close(r))
  return port
}

// 尚未接入原生工具的服务仍走文本协议，在同一个 Pi Chat 里使用。
export function textFixture({ id, name, model, displayName }, respond) {
  return {
    id,
    name,
    models: async () =>
      cleanCatalog({
        data: [
          {
            model,
            displayName,
            supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
            defaultReasoningEffort: 'high'
          },
          { model: 'hidden' }
        ]
      }),
    async run(input) {
      assert.equal(input.model, model)
      input.usage({ total: 22, input: 15, output: 7 })
      const { command, content } = await respond(input.prompt)
      const bridge = /"bridge":"([0-9a-f]{32})"/.exec(input.prompt)?.[1]
      return command ? JSON.stringify({ bridge, tool: 'run_command', args: { command } }) : content
    }
  }
}

// 真实 Pi CLI 连接的假模型。respond 收到请求和它的序号，返回 { content } 或 { command }。
export async function piFixture(root, respond) {
  const home = join(root, 'center-home')
  const agent = join(home, '.pi', 'agent')
  mkdirSync(agent, { recursive: true })
  const requests = []
  const server = httpServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const packet = JSON.parse(body)
    const count = requests.push(packet)
    const { command, content } = await respond(packet, count)
    const reply = command
      ? {
          tool_calls: [
            {
              index: 0,
              id: 'call-' + count,
              type: 'function',
              function: { name: 'run_command', arguments: JSON.stringify({ command }) }
            }
          ]
        }
      : { content }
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
                finish_reason: end ? (command ? 'tool_calls' : 'stop') : null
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
