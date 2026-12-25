import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import { createKiro } from '../src/agents/kiro.ts'
import { createTextApi } from '../src/agents/text-api.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { piDirectory, hostedId } from '../src/native/hosted.ts'
import { createPiServer } from '../src/native/pi-server.ts'

const extras = ['dsh', 'opencode', 'claude', 'gemini', 'kimi', 'kiro'] as const

const input = {
  model: 'example',
  prompt: 'synthetic',
  cwd: process.cwd(),
  signal: new AbortController().signal
}

test('共享服务的同名模型可区分，原始 Pi 供应商无法占用保留标识', async () => {
  const same = cleanCatalog({
    data: [
      { model: 'same', displayName: 'Example', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }
    ]
  })
  const alias = hostedId('dsh', 'same')
  const pi = cleanCatalog({ data: [{ model: alias }, { model: 'vendor/value' }] })
  const directory = piDirectory({
    pi,
    ...Object.fromEntries(extras.map((agent) => [agent, same]))
  })
  assert.equal(directory.catalog.data.length, 8)
  assert.equal(
    directory.catalog.data.find((row) => row.model === alias)?.displayName,
    '🔗 DSH · Example'
  )
  assert.equal(directory.resolve(alias)?.agent, 'dsh')
  assert.equal(directory.resolve(hostedId('pi', alias))?.agent, 'pi')
  assert.equal(piDirectory({ pi }).resolve(alias), undefined)
  assert.equal(directory.resolve('vendor/value')?.agent, 'pi')
  assert.equal(directory.resolve('bridge-dsh/forged'), undefined)
  const calls: unknown[] = []
  const replies: unknown[] = []
  const rpc = createPiServer(
    {
      extended: false,
      catalog: directory.catalog,
      find: directory.find,
      route: directory.resolve,
      open: async (model, agent) => {
        calls.push([agent, model])
        return { model }
      },
      send: async (text, effort, model) => {
        calls.push([text, effort, model])
      },
      cancel() {},
      stop() {}
    },
    (packet) => replies.push(packet),
    []
  )
  function select(id: string) {
    const [provider, modelId] = id.split('/')
    rpc.receive({ type: 'set_model', provider, modelId })
  }
  select(alias)
  rpc.receive({ type: 'set_thinking_level', level: 'high' })
  rpc.receive({ type: 'prompt', message: 'synthetic' })
  await flush()
  rpc.event({ type: 'complete', text: 'reply' })
  select('bridge-dsh/forged')
  assert.match(JSON.stringify(replies.at(-1)), /重新选择/)
  select(hostedId('opencode', 'same'))
  rpc.receive({ type: 'prompt', message: 'next' })
  await flush()
  assert.deepEqual(calls.slice(0, 3), [
    ['dsh', 'same'],
    ['synthetic', 'high', 'same'],
    ['opencode', 'same']
  ])
  assert.match(JSON.stringify(calls[3]), /reply[^]*Current message[^]*next/)
  rpc.close()
})

for (const service of ['gemini', 'kimi'] as const) {
  test(service + ' 只发送文本，拒绝重定向路径、工具响应和畸形目录，按返回记录用量', async () => {
    const g = service === 'gemini'
    const model = g ? 'gemini-example' : 'kimi-example'
    const env = { GEMINI_API_KEY: 'test-google', MOONSHOT_API_KEY: 'test-moonshot' }
    const usage: number[] = []
    let calls = 0
    const agent = createTextApi(service, env, async (url, headers, signal, body) => {
      calls++
      assert.equal(url.hostname, g ? 'generativelanguage.googleapis.com' : 'api.moonshot.ai')
      assert.ok(!url.href.includes('test-'))
      assert.deepEqual(
        headers,
        g
          ? { 'x-goog-api-key': env.GEMINI_API_KEY }
          : { Authorization: 'Bearer ' + env.MOONSHOT_API_KEY }
      )
      if (!body)
        return g
          ? {
              models: [
                { name: 'models/' + model, supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-music' },
                { name: 'models/../other', supportedGenerationMethods: ['generateContent'] }
              ]
            }
          : { data: [{ id: model }, { id: 'kimi-../other' }] }
      assert.ok(!('tools' in body))
      assert.equal(signal.aborted, false)
      if (calls === 3)
        return g
          ? { candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: {} }] } }] }
          : { choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [] } }] }
      if (calls === 4) throw Error('test-moonshot test-google')
      return g
        ? {
            candidates: [
              {
                finishReason: 'STOP',
                content: { parts: [{ text: 'hidden', thought: true }, { text: 'ok' }] }
              }
            ],
            usageMetadata: { totalTokenCount: 19 }
          }
        : {
            choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
            usage: { total_tokens: 19 }
          }
    })
    assert.deepEqual(
      (await agent.models()).data.map((row) => row.model),
      [model]
    )
    assert.equal(await agent.run({ ...input, model, usage: (c) => usage.push(c.total) }), 'ok')
    assert.deepEqual(usage, [19])
    await assert.rejects(agent.run({ ...input, model }), /纯文本/)
    await assert.rejects(
      agent.run({ ...input, model }),
      (e) => e instanceof Error && !e.message.includes('test-')
    )
    await assert.rejects(agent.run({ ...input, model: 'other/../../host' }))
    await assert.rejects(agent.models(AbortSignal.abort()))
    assert.equal(calls, 4)
    await assert.rejects(createTextApi(service, {}).models(), /API_KEY/)
  })
}

test('Kiro 要求具体模型、关闭信任并使用一次性无工具档案，结束后清理', async () => {
  let home = ''
  const agent = createKiro(async (args, cwd, env, signal, stdin) => {
    if (args[0] === '--version') return 'kiro-cli 3.13.0'
    if (args.includes('--list-models'))
      return JSON.stringify({ models: [{ model_id: 'auto' }, { model_id: 'example' }] })
    assert.ok(args.includes('--trust-tools=') && args.includes('untrusted'))
    assert.equal(args[args.indexOf('--model') + 1], 'example')
    assert.equal(stdin, input.prompt)
    assert.ok(!args.includes(input.prompt))
    home = env.KIRO_HOME!
    const config = JSON.parse(
      readFileSync(join(home, 'agents', args[args.indexOf('--agent') + 1] + '.json'), 'utf8')
    )
    assert.deepEqual(config.tools, [])
    assert.deepEqual(config.excludedTools, ['*'])
    assert.deepEqual(config.mcpServers, {})
    assert.equal(config.includeMcpJson, false)
    assert.equal(config.includePowers, false)
    return 'ok'
  })
  assert.deepEqual(
    (await agent.models()).data.map((r) => r.model),
    ['example']
  )
  assert.equal(await agent.run(input), 'ok')
  assert.ok(home && !existsSync(home))
  await assert.rejects(agent.run({ ...input, model: 'auto' }))
  await assert.rejects(
    createKiro(async () => {
      throw Error('private')
    }).models(),
    (e) => e instanceof Error && !e.message.includes('private')
  )
})
