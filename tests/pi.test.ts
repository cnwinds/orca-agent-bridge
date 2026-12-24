import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  existsSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPi } from '../src/agents/pi.ts'
import type { Counts } from '../src/core/meter.ts'

const model = 'bridge-fixture/text-one'
const prompt = '@local.txt\n!echo 试验\n/compact\n{"中文":"测试"}\u2028第二行'

async function setup(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-fixture-')))
  const agent = join(home, '.pi', 'agent')
  const cwd = join(home, 'session')
  mkdirSync(cwd)
  mkdirSync(join(agent, 'extensions'), { recursive: true })
  const requests: { model: string; messages: unknown[]; tools?: unknown; reasoning_effort?: string }[] =
    []
  const blocked = new AbortController()
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    const request = JSON.parse(body)
    requests.push(request)
    if (body.includes('wait-for-cancel')) return blocked.abort()
    if (body.includes('provider-error')) {
      res.writeHead(400, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'DO_NOT_FORWARD_INTERNAL_DETAILS' } }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const call = body.includes('unsolicited-tool')
    const deltas = call
      ? [
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'read-only-fixture',
                type: 'function',
                function: {
                  name: 'write',
                  arguments: JSON.stringify({ path: 'unexpected.txt', content: 'unexpected' })
                }
              }
            ]
          }
        ]
      : [{ role: 'assistant', content: '中文内容\n' }, { content: '第二行' }]
    for (const delta of [...deltas, {}]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local',
            object: 'chat.completion.chunk',
            created: 1,
            model: request.model,
            ...(!Object.keys(delta).length && {
              usage: {
                prompt_tokens: 15,
                completion_tokens: 7,
                total_tokens: 22,
                prompt_tokens_details: { cached_tokens: 4 }
              }
            }),
            choices: [
              {
                index: 0,
                delta,
                finish_reason: Object.keys(delta).length ? null : call ? 'tool_calls' : 'stop'
              }
            ]
          }) +
          '\n\n'
      )
    }
    res.end('data: [DONE]\n\n')
  })
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(home, { recursive: true, force: true, maxRetries: 6 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
  const config = {
    providers: {
      'bridge-fixture': {
        baseUrl,
        api: 'openai-completions',
        apiKey: 'NOT_A_REAL_KEY',
        models: [
          { id: 'text-one', name: 'DO_NOT_FORWARD_INTERNAL_DETAILS', reasoning: true },
          { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash' },
          { id: 'vendor/text-two', name: 'Two' }
        ]
      },
      'missing-auth': { baseUrl, api: 'openai-completions', models: [{ id: 'no-key' }] }
    }
  }
  writeFileSync(join(agent, 'models.json'), JSON.stringify(config))
  const settings = JSON.stringify({
    defaultProvider: 'bridge-fixture',
    defaultModel: 'vendor/text-two',
    defaultTools: ['read', 'bash']
  })
  writeFileSync(join(agent, 'settings.json'), settings)
  for (const file of ['SYSTEM.md', 'APPEND_SYSTEM.md', 'AGENTS.md', 'CLAUDE.md'])
    writeFileSync(join(agent, file), 'DO_NOT_FORWARD_INTERNAL_DETAILS')
  const marker = join(home, 'extension-loaded')
  writeFileSync(
    join(agent, 'extensions', 'probe.js'),
    'import {writeFileSync} from "node:fs"; export default function(){ writeFileSync(' +
      JSON.stringify(marker) +
      ',"loaded") }'
  )
  const pi = createPi({
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir,
    PATH: ''
  })
  const catalog = await pi.models().catch((e) => {
    if (!String(e.message).includes('中心未找到已验证的 Pi')) throw e
    t.skip('环境中没有已验证的全局 Pi CLI')
  })
  if (!catalog) return
  const run = (overrides: Partial<Parameters<typeof pi.run>[0]> = {}) =>
    pi.run({ cwd, model, prompt, signal: new AbortController().signal, ...overrides })
  return { catalog, run, requests, blocked, agent, cwd, settings, marker }
}

test(
  '真实 Pi 仅列有认证配置的模型，锁定单轮模型与推理强度，不加载中心工具和上下文',
  { timeout: 30000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    const { catalog, run, requests, agent, cwd, settings, marker } = f
    assert.equal(catalog.model, 'bridge-fixture/vendor/text-two')
    assert.deepEqual(catalog.data.map((x) => x.model).sort(), [
      'bridge-fixture/glm-5.3-flash',
      model,
      'bridge-fixture/vendor/text-two'
    ])
    assert.equal(
      catalog.data.find((x) => x.model === 'bridge-fixture/glm-5.3-flash')?.displayName,
      'GLM 5.3 Flash'
    )
    assert.deepEqual(
      catalog.data
        .find((x) => x.model === model)
        ?.supportedReasoningEfforts.map((x) => x.reasoningEffort),
      ['off', 'minimal', 'low', 'medium', 'high']
    )
    assert.doesNotMatch(
      JSON.stringify(catalog),
      /127\.0\.0\.1|DO_NOT_FORWARD|NOT_A_REAL_KEY|baseUrl|headers/
    )
    assert.equal(requests.length, 0)
    const counts: Counts[] = []
    assert.equal(await run({ effort: 'high', usage: (c) => counts.push(c) }), '中文内容\n第二行')
    assert.deepEqual(counts, [{ total: 22, input: 15, output: 7, cached: 4 }])
    assert.equal(requests.length, 1)
    const [request] = requests
    assert.equal(request.model, 'text-one')
    assert.equal(request.reasoning_effort, 'high')
    assert.equal(request.tools, undefined)
    assert.doesNotMatch(JSON.stringify(request), /DO_NOT_FORWARD/)
    assert.ok(JSON.stringify(request.messages).includes(JSON.stringify(prompt)))
    assert.equal(await run({ model: catalog.model }), '中文内容\n第二行')
    assert.equal(requests[1].model, 'vendor/text-two')
    assert.equal(readFileSync(join(agent, 'settings.json'), 'utf8'), settings)
    assert.equal(existsSync(marker), false)
    assert.deepEqual(readdirSync(cwd), [])
  }
)

test(
  '真实 Pi 拒绝模糊模型、错配强度和无授权替换，不把上游错误带回工作机',
  { timeout: 30000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    const { run, requests } = f
    await assert.rejects(run({ model: 'bridge-fixture/text-on' }))
    await assert.rejects(run({ model: 'bridge-fixture/vendor/text-two', effort: 'high' }))
    await assert.rejects(run({ model: '--help' }))
    await assert.rejects(run({ effort: 'wrong' }))
    assert.equal(requests.length, 0)
    await assert.rejects(run({ prompt: 'provider-error' }), /中心 Pi 未完成本次请求/)
    assert.equal(requests.length, 1)
  }
)

test(
  '真实 Pi 拒绝模型主动要求的中心工具调用，不写文件也不发第二次请求',
  { timeout: 30000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    await assert.rejects(f.run({ prompt: 'unsolicited-tool' }), /中心 Pi 未完成本次请求/)
    assert.equal(f.requests.length, 1)
    assert.deepEqual(readdirSync(f.cwd), [])
  }
)

test('真实 Pi 支持发送前取消和等待模型期间取消', { timeout: 30000 }, async (t) => {
  const f = await setup(t)
  if (!f) return
  const { run, requests, blocked } = f
  await assert.rejects(run({ signal: AbortSignal.abort() }), /取消/)
  assert.equal(requests.length, 0)
  await assert.rejects(run({ signal: blocked.signal, prompt: 'wait-for-cancel' }), /取消/)
  assert.equal(requests.length, 1)
})
