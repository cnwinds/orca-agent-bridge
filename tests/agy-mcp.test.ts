import { strict as assert } from 'node:assert'
import { request } from 'node:http'
import { test } from 'node:test'
import { isWorkTool, WorkMcp, workPrompt } from '../src/antigravity/mcp.ts'

function call(name: string, args: unknown) {
  return { jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name, arguments: args } }
}

function post(url: string, data: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof data === 'string' ? data : JSON.stringify(data)
  })
}

test('工作机 MCP 只公开四个工具，按原样转交有效参数并返回文本', async (t) => {
  const calls: unknown[] = []
  let activity = 0
  const mcp = new WorkMcp(
    async (name, args) => {
      calls.push([name, args])
      return '结果'
    },
    undefined,
    () => activity++
  )
  t.after(() => mcp.close())
  const url = await mcp.listen()
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}$/)
  async function rpc(method: string, params = {}) {
    const res = await post(url, { jsonrpc: '2.0', id: 't', method, params })
    const json = await res.json()
    assert.equal(json.id, 't')
    return json.result
  }
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' })
  assert.equal(init.serverInfo.name, 'bridge')
  assert.equal(init.protocolVersion, '2025-06-18')
  assert.deepEqual(init.capabilities, { tools: {} })
  const { tools } = await rpc('tools/list')
  const cases: [string, Record<string, string>][] = [
    ['list_files', { path: '.' }],
    ['read_file', { path: 'src/a.ts' }],
    ['write_file', { path: '测试.txt', content: '' }],
    ['run_command', { command: 'echo ok' }]
  ]
  assert.equal(tools.length, cases.length)
  for (const [i, [name, args]] of cases.entries()) {
    assert.ok(isWorkTool(name) && workPrompt.includes(name))
    assert.equal(tools[i].name, name)
    assert.equal(tools[i].inputSchema.additionalProperties, false)
    assert.deepEqual(tools[i].inputSchema.required, Object.keys(args))
    const json = await (await post(url, call(name, args))).json()
    assert.equal(json.id, 0)
    assert.deepEqual(json.result.content, [{ type: 'text', text: '结果' }])
  }
  assert.deepEqual(calls, cases)
  await rpc('ping')
  assert.equal(activity, 2 + cases.length)
})

test('错误工具、通知、越界路径和异常参数均不触发工作机操作', async (t) => {
  let calls = 0
  const mcp = new WorkMcp(async () => {
    calls++
    return ''
  })
  t.after(() => mcp.close())
  const url = await mcp.listen()
  assert.equal(isWorkTool('constructor'), false)
  assert.equal(isWorkTool(['read_file']), false)
  const bad = [
    call('constructor', {}),
    call('run_command', { command: ' ' }),
    call('list_files', {}),
    call('read_file', ['file']),
    call('read_file', { path: 'abc', other: 1 }),
    call('write_file', { path: 'abc', content: 1 }),
    call('write_file', { path: 'abc', content: '文'.repeat(350000) }),
    call('run_command', { command: 'a'.repeat(32769) }),
    ...['/abs', 'C:\\file', '..\\secret', './dir/../secret', 'file\0name', '', 'a'.repeat(4097)].map(
      (path) => call('read_file', { path })
    )
  ]
  for (const entry of bad) assert.equal((await (await post(url, entry)).json()).error.code, -32602)
  assert.equal(
    (await post(url, { ...call('run_command', { command: 'echo' }), id: undefined })).status,
    202
  )
  assert.equal((await post(url, '{')).status, 400)
  assert.equal((await post(url, 'x'.repeat(2 * 1024 * 1024 + 1))).status, 413)
  assert.equal(calls, 0)
})

test('拒绝未知地址、错误 Host、浏览器跨来源和非 JSON 请求', async (t) => {
  let calls = 0
  const mcp = new WorkMcp(async () => {
    calls++
    return ''
  })
  t.after(() => mcp.close())
  const url = await mcp.listen()
  const data = call('list_files', { path: '.' })
  assert.equal((await post(url + 'x', data)).status, 404)
  assert.equal((await post(url, data, { Origin: 'https://example.org' })).status, 403)
  assert.equal((await post(url, data, { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await fetch(url)).status, 405)
  const status = await new Promise((resolve, reject) => {
    request(
      url,
      { method: 'POST', headers: { Host: 'other.example', 'Content-Type': 'application/json' } },
      (res) => {
        res.resume()
        resolve(res.statusCode)
      }
    )
      .on('error', reject)
      .end(JSON.stringify(data))
  })
  assert.equal(status, 403)
  assert.equal(calls, 0)
})

test('工作机拒绝作为工具错误返回，关闭时断开挂起的连接', { timeout: 5000 }, async (t) => {
  let started!: () => void
  const pending = new Promise<void>((resolve) => {
    started = resolve
  })
  const mcp = new WorkMcp(async (name) => {
    if (name === 'run_command') throw Error('Permission denied')
    started()
    return new Promise<string>(() => {})
  })
  t.after(() => mcp.close())
  const url = await mcp.listen()
  const err = await (await post(url, call('run_command', { command: 'echo' }))).json()
  assert.equal(err.result.isError, true)
  assert.equal(err.result.content[0].text, 'Permission denied')
  const wait = assert.rejects(post(url, call('list_files', { path: '.' })))
  await pending
  mcp.close()
  await wait
  await assert.rejects(mcp.listen())
})
