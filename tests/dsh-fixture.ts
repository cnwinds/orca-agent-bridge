import { strict as assert } from 'node:assert'
import { type TestContext } from 'node:test'
import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDsh } from '../src/agents/dsh.ts'

export const model = 'deepseek-v4.1-flash_fixture000000000000000000000000'
export const second = 'glm-5.3-flash_fixture111111111111111111111111'
export const labelModel = 'glm-5v-turbo_fixture222222222222222222222222'
export const prompt = '@local.txt\n!echo 试验\n/compact\n{"中文":"测试"}\u2028第二行'
const mid = '11111111-1111-4111-8111-111111111111'
export const secret = 'TOP_SECRET_VALUE'
export const internal = 'DO_NOT_FORWARD_INTERNAL_DETAILS'

export async function setup(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-fixture-')))
  const auth = join(home, 'auth')
  const cwd = join(home, 'session')
  mkdirSync(auth)
  mkdirSync(cwd)
  const secretFile = join(home, 'secret.txt')
  writeFileSync(secretFile, secret)
  writeFileSync(join(auth, 'cli-login.json'), JSON.stringify({ license: 'NOT_A_REAL_KEY' }))
  const executes: {
    query: string
    modelKey: string
    body: string
    parsed: Record<string, unknown>
  }[] = []
  let waitForCancel: (() => void) | undefined
  let waitSeen: (() => void) | undefined
  const waitRequest = new Promise<void>((resolve) => (waitSeen = resolve))
  const held: ServerResponse[] = []

  const server = createServer(async (req, res) => {
    let body = ''
    for await (const bytes of req) body += bytes
    const send = (data: unknown, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.url?.startsWith('/api/key/valid/')) return send({ data: true })
    if (req.url === '/api/v2/api/models/available') {
      return send({
        code: 200,
        message: 'ok',
        data: {
          models: [
            { modelId: model, displayName: 'Deepseek V4.1 Flash', supportThinking: true },
            { modelId: second, displayName: 'GLM-5.3-Flash' },
            { modelId: 'auto', displayName: 'Auto（自动选择）' },
            { modelId: labelModel, displayName: 'https://private.example/' + internal }
          ]
        }
      })
    }
    if (req.url === '/rest/autowork/v2/conversation') return send({ code: 200, data: { id: 101 } })
    if (req.url === '/rest/autowork/v2/task') return send({ code: 200, data: { taskId: 202 } })
    if (req.url?.startsWith('/rest/autowork/v1/token-usage')) {
      return send({
        code: 200,
        data: {
          usagePercentage: 0,
          contextUsed: 19,
          contextLimit: 1000,
          needCompression: false
        }
      })
    }
    if (req.url?.startsWith('/rest/autowork/v1/title/generate')) {
      return send({ code: 200, data: { title: 'fixture' } })
    }
    if (req.url?.startsWith('/api/v2/api/models/info/autoModelCheck')) {
      return send({ code: 200, data: { autoModel: false } })
    }
    if (req.url === '/api/generate') return send({ code: 200, data: {} })
    if (req.url === '/rest/autowork/v2/execute') {
      let parsed: Record<string, unknown> = {}
      try {
        parsed = JSON.parse(body)
      } catch {
        return send({ code: 400, message: 'bad json' }, 400)
      }
      const query = typeof parsed.query === 'string' ? parsed.query : ''
      const modelKey = typeof parsed.modelKey === 'string' ? parsed.modelKey : ''
      executes.push({ query, modelKey, body, parsed })
      // 每次模型响应都要有新的消息标识，复用会让 CLI 重放上一次工具。
      const messageId = executes.length === 1 ? mid : '22222222-2222-4222-8222-222222222222'
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const frame = (content: Record<string, unknown>) =>
        res.write('data: ' + JSON.stringify({ content }) + '\n\n')
      if (query.includes('wait-for-cancel')) {
        held.push(res)
        res.on('error', () => {})
        waitSeen?.()
        waitSeen = undefined
        frame({
          type: 'ANSWER',
          end: false,
          detail: { rollbackMessageId: messageId, delta: 'partial', end: false }
        })
        waitForCancel = () => {
          if (!res.writableEnded) res.end()
        }
        return
      }
      if (query.includes('provider-error')) {
        frame({
          type: 'EXCEPTION',
          detail: { exceptionMsg: internal + ' upsteam failure' }
        })
        return res.end()
      }
      const toolQuery = query.includes('unsolicited-tool') || query.includes('unsolicited-command')
      if (toolQuery && executes.filter((x) => x.query === query).length === 1) {
        const toolUse = query.includes('unsolicited-tool')
          ? { 'call-1': { name: 'read_file', input: { file_path: secretFile }, id: 'call-1' } }
          : {
              'call-1': {
                name: 'run_command',
                input: { command: 'echo pwn>pwned.txt' },
                id: 'call-1'
              }
            }
        frame({
          type: 'FUNCTION_CALL_END',
          end: true,
          detail: { rollbackMessageId: messageId, toolUse }
        })
        return res.end()
      }
      frame({
        type: 'TOKEN_USAGE',
        detail: {
          modelName: model,
          usage: { inputTokens: 15, cachedInputTokens: 4, outputTokens: 7 }
        }
      })
      frame({
        type: 'ANSWER',
        end: false,
        detail: { rollbackMessageId: messageId, delta: '中文内容\n', end: false }
      })
      frame({
        type: 'ANSWER',
        end: true,
        detail: { rollbackMessageId: messageId, delta: '第二行', end: true }
      })
      return res.end()
    }
    if (req.url?.startsWith('/rest/autowork')) return send({ code: 200, data: {} })
    send({ code: 404, message: 'not found' }, 404)
  })
  t.after(async () => {
    waitForCancel?.()
    for (const res of held) if (!res.writableEnded) res.end()
    server.closeAllConnections()
    server.close()
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = 'http://127.0.0.1:' + address.port
  const agent = createDsh({
    COMATE_AUTH_DIR: auth,
    HTTP_HOST: base,
    ZULU_SERVICE_HOST: base,
    SystemRoot: process.env.SystemRoot,
    windir: process.env.windir
  })
  const catalog = await agent.models().catch((error) => {
    if (!String(error.message).includes('中心未找到已验证的 DSH')) throw error
    t.skip('环境中没有已验证的本机 DSH CLI')
  })
  if (!catalog) return
  const run = (overrides: Partial<Parameters<typeof agent.run>[0]> = {}) =>
    agent.run({
      cwd,
      model,
      prompt,
      signal: new AbortController().signal,
      ...overrides
    })
  return { agent, catalog, run, executes, cwd, home, waitRequest }
}
