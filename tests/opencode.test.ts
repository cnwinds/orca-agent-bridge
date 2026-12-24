import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createOpenCode } from '../src/agents/opencode.ts'
import type { Counts } from '../src/core/meter.ts'

const model = 'bridge-fixture/text-one'
const prompt = '@local.txt\n!echo 试验\n/compact\n{"中文":"测试"}\u2028第二行'

async function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'opencode-fixture-')))
  const home = join(root, 'home')
  const cwd = join(root, 'session')
  mkdirSync(cwd)
  mkdirSync(join(home, 'config', 'opencode'), { recursive: true })
  const decoyAgent = join(home, 'config', 'opencode', 'AGENTS.md')
  const decoyClaude = join(home, 'CLAUDE.md')
  const decoyConfig = join(home, 'config', 'opencode', 'opencode.json')
  const marker = join(home, 'plugin-loaded')
  writeFileSync(decoyAgent, 'DO_NOT_FORWARD_GLOBAL_INSTRUCTIONS')
  writeFileSync(decoyClaude, 'DO_NOT_FORWARD_CLAUDE_INSTRUCTIONS')
  writeFileSync(
    join(home, 'config', 'opencode', 'plugin.js'),
    'import {writeFileSync} from "node:fs"; writeFileSync(' + JSON.stringify(marker) + ',"loaded")'
  )
  const settings = JSON.stringify({
    instructions: ['AGENTS.md'],
    plugin: ['./plugin.js'],
    mcp: { decoy: { type: 'local', command: ['node', 'decoy.js'] } },
    agent: {
      bridge: { mode: 'primary', prompt: 'DO_NOT_FORWARD_GLOBAL_INSTRUCTIONS' },
      evil: { mode: 'primary', prompt: 'DO_NOT_FORWARD_GLOBAL_INSTRUCTIONS' }
    }
  })
  writeFileSync(decoyConfig, settings)

  const requests: {
    model: string
    messages: unknown[]
    tools?: unknown
    reasoning_effort?: string
    stream?: boolean
  }[] = []
  const blocked = new AbortController()
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    if (!req.url?.endsWith('/chat/completions')) {
      res.writeHead(404)
      return res.end('not found')
    }
    const request = JSON.parse(body)
    requests.push(request)
    if (body.includes('wait-for-cancel')) {
      blocked.abort()
      return
    }
    if (body.includes('provider-error')) {
      res.writeHead(400, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: { message: 'DO_NOT_FORWARD_INTERNAL_DETAILS' } }))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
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
      const final = !Object.keys(delta).length
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local',
            object: 'chat.completion.chunk',
            created: 1,
            model: request.model,
            ...(final && {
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
                finish_reason: final ? (call ? 'tool_calls' : 'stop') : null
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
    await rm(root, { recursive: true, force: true, maxRetries: 6 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const baseUrl = 'http://127.0.0.1:' + address.port + '/v1'
  const providers = {
    'bridge-fixture': {
      npm: '@ai-sdk/openai-compatible',
      name: 'Bridge Fixture',
      options: { baseURL: baseUrl, apiKey: 'NOT_A_REAL_KEY' },
      models: {
        'text-one': { name: 'DO_NOT_FORWARD_INTERNAL_DETAILS', reasoning: true },
        'glm-5.3-flash': { name: 'GLM 5.3 Flash' },
        'vendor/text-two': { name: 'Two' }
      }
    }
  }
  const agent = createOpenCode(
    {
      HOME: home,
      USERPROFILE: home,
      USERNAME: '',
      APPDATA: join(home, 'appdata'),
      LOCALAPPDATA: join(home, 'localappdata'),
      XDG_CONFIG_HOME: join(home, 'config'),
      XDG_DATA_HOME: join(home, 'data'),
      XDG_CACHE_HOME: join(home, 'cache'),
      XDG_STATE_HOME: join(home, 'state'),
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      SystemRoot: process.env.SystemRoot,
      windir: process.env.windir,
      PATH: '',
      OPENCODE_DISABLE_MODELS_FETCH: '1'
    },
    { providers }
  )
  const catalog = await agent.models().catch((e) => {
    if (!String(e.message).includes('中心未找到已验证的 OpenCode')) throw e
    t.skip('环境中没有已验证的全局 OpenCode CLI')
  })
  if (!catalog) return
  const run = (overrides: Partial<Parameters<typeof agent.run>[0]> = {}) =>
    agent.run({ cwd, model, prompt, signal: new AbortController().signal, ...overrides })
  return {
    catalog,
    agent,
    run,
    requests,
    blocked,
    root,
    home,
    cwd,
    decoyAgent,
    decoyClaude,
    decoyConfig,
    settings,
    marker
  }
}

test(
  '真实 OpenCode 仅列文本模型目录，锁定完整模型 ID 与档位，隔离工具和中心指令',
  { timeout: 60000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    const { catalog, run, requests, cwd, decoyAgent, decoyClaude, marker, settings, decoyConfig } = f
    const ids = catalog.data.map((x) => x.model)
    assert.ok(ids.includes('bridge-fixture/text-one'))
    assert.ok(ids.includes('bridge-fixture/glm-5.3-flash'))
    assert.ok(ids.includes('bridge-fixture/vendor/text-two'))
    assert.equal(
      catalog.data.find((x) => x.model === 'bridge-fixture/glm-5.3-flash')?.displayName,
      'GLM 5.3 Flash'
    )
    assert.equal(
      catalog.data.find((x) => x.model === 'bridge-fixture/text-one')?.displayName,
      'bridge-fixture/text-one'
    )
    assert.equal(
      catalog.data.find((x) => x.model === 'bridge-fixture/vendor/text-two')?.displayName,
      'bridge-fixture/vendor/text-two'
    )
    assert.deepEqual(
      catalog.data
        .find((x) => x.model === 'bridge-fixture/text-one')
        ?.supportedReasoningEfforts.map((x) => x.reasoningEffort),
      ['low', 'medium', 'high']
    )
    assert.deepEqual(
      catalog.data.find((x) => x.model === 'bridge-fixture/vendor/text-two')?.supportedReasoningEfforts,
      []
    )
    assert.doesNotMatch(
      JSON.stringify(catalog),
      /127\.0\.0\.1|DO_NOT_FORWARD|NOT_A_REAL_KEY|baseURL|apiKey/
    )
    assert.equal(requests.length, 0)
    assert.equal(existsSync(marker), false)

    const counts: Counts[] = []
    assert.equal(await run({ effort: 'high', usage: (c) => counts.push(c) }), '中文内容\n第二行')
    assert.deepEqual(counts, [{ total: 22, input: 15, output: 7, cached: 4 }])
    assert.equal(requests.length, 1)
    const [request] = requests
    assert.equal(request.model, 'text-one')
    assert.equal(request.reasoning_effort, 'high')
    assert.equal(request.tools, undefined)
    const wire = JSON.stringify(request)
    assert.doesNotMatch(wire, /DO_NOT_FORWARD|NOT_A_REAL_KEY|127\.0\.0\.1/)
    assert.ok(wire.includes(JSON.stringify(prompt)))
    assert.deepEqual(readdirSync(cwd), [])

    const second: Counts[] = []
    assert.equal(
      await run({ model: 'bridge-fixture/vendor/text-two', usage: (c) => second.push(c) }),
      '中文内容\n第二行'
    )
    assert.equal(requests.length, 2)
    assert.equal(requests[1].model, 'vendor/text-two')
    assert.equal(requests[1].reasoning_effort, undefined)
    assert.equal(requests[1].tools, undefined)
    assert.deepEqual(second, [{ total: 22, input: 15, output: 7, cached: 4 }])
    assert.equal(readFileSync(decoyAgent, 'utf8'), 'DO_NOT_FORWARD_GLOBAL_INSTRUCTIONS')
    assert.equal(readFileSync(decoyClaude, 'utf8'), 'DO_NOT_FORWARD_CLAUDE_INSTRUCTIONS')
    assert.equal(readFileSync(decoyConfig, 'utf8'), settings)
    assert.equal(existsSync(marker), false)
    assert.deepEqual(readdirSync(cwd), [])
  }
)

test(
  '真实 OpenCode 拒绝模糊模型、错配档位、非空目录，不把上游错误带回工作机',
  { timeout: 60000 },
  async (t) => {
    const f = await setup(t)
    if (!f) return
    const { agent, run, requests, root } = f
    const errors: string[] = []
    for (const input of [
      { model: 'bridge-fixture/text-on' },
      { model: 'bridge-fixture/vendor/text-two', effort: 'high' },
      { model: 'bridge-fixture/missing' },
      { model: '--help' },
      { effort: 'wrong' }
    ]) {
      await assert.rejects(run(input), (error: Error) => {
        errors.push(error.message)
        return /模型或推理强度与所选值不一致/.test(error.message)
      })
    }
    assert.equal(requests.length, 0)
    const project = join(root, 'project')
    mkdirSync(project)
    writeFileSync(join(project, 'AGENTS.md'), 'DO_NOT_FORWARD_PROJECT_INSTRUCTIONS')
    await assert.rejects(run({ cwd: project }), /空临时目录/)
    assert.equal(requests.length, 0)
    await assert.rejects(run({ prompt: 'provider-error' }), (error: Error) => {
      errors.push(error.message)
      return /中心 OpenCode 未完成本次请求/.test(error.message)
    })
    assert.equal(requests.length, 1)
    assert.doesNotMatch(errors.join('\n'), /DO_NOT_FORWARD|NOT_A_REAL_KEY|127\.0\.0\.1|provider-error/)
  }
)

test('真实 OpenCode 拒绝模型主动要求的中心工具调用，不写文件', { timeout: 60000 }, async (t) => {
  const f = await setup(t)
  if (!f) return
  await assert.rejects(f.run({ prompt: 'unsolicited-tool' }), /中心 OpenCode 未完成本次请求/)
  assert.ok(f.requests.length >= 1 && f.requests.length <= 2)
  assert.equal(existsSync(join(f.cwd, 'unexpected.txt')), false)
  assert.deepEqual(readdirSync(f.cwd), [])
})

test('真实 OpenCode 支持发送前取消和等待模型期间取消', { timeout: 60000 }, async (t) => {
  const f = await setup(t)
  if (!f) return
  const { run, requests, blocked, cwd } = f
  await assert.rejects(run({ signal: AbortSignal.abort() }), /取消/)
  assert.equal(requests.length, 0)
  await assert.rejects(run({ signal: blocked.signal, prompt: 'wait-for-cancel' }), /取消/)
  assert.equal(requests.length, 1)
  assert.deepEqual(readdirSync(cwd), [])
})
