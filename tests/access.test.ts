import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Link } from '../src/core/transport.ts'
import type { Access } from '../src/protocol.ts'
import { serveConnection } from '../src/core/center.ts'
import { cleanCatalog } from '../src/core/models.ts'
import { restrict } from '../src/core/access.ts'
import { restoreAutomation } from '../src/core/automatic.ts'
import type { TextAgent } from '../src/agents/types.ts'

const catalog = cleanCatalog({
  data: [{ model: 'team/default', isDefault: true }, { model: 'team/allowed' }, { model: 'team/other' }]
})
function setup(access: Access) {
  const out: any[] = []
  const calls: string[] = []
  let receive!: (v: unknown) => void
  let end!: () => void
  let closed = false
  const link: Link = {
    id: 'demo',
    name: '工作机',
    access,
    send: (data) => {
      out.push(data)
    },
    close: () => {
      closed = true
      end()
    },
    onMessage: (fn) => {
      receive = fn
    },
    onClose: (fn) => {
      end = fn
    }
  }
  const fixture = (id: string): TextAgent => ({
    id,
    name: id,
    models: async () => {
      calls.push('catalog ' + id)
      return catalog
    },
    run: async ({ model }) => {
      calls.push(id + ' ' + model)
      return 'done'
    }
  })
  serveConnection(link, {
    binary: 'unused',
    antigravity: true,
    adapters: { pi: fixture('pi'), cursor: fixture('cursor') }
  })
  const sid = randomUUID()
  function packet(kind: string, fields: Record<string, unknown> = {}) {
    receive({ kind, sid, ...fields })
  }
  const start = (f: Record<string, unknown>) =>
    packet('start', { model: '', workspace: process.cwd(), ...f })
  return { packet, start, link, calls, out, closed: () => closed }
}
test('空授权仅能获得版本信息，不能探测模型、通过旧版报文或伪造权限启动', () => {
  const { out, packet, start, calls } = setup({})
  assert.deepEqual(out[0].agents, [])
  for (const flags of [{}, { agy: true }, { agent: 'pi' }, { agent: 'cursor' }]) {
    packet('nativeModels', flags)
    assert.ok(out.at(-1).error)
    assert.equal(out.at(-1).catalog, undefined)
    start({ ...flags, access: { codex: '*' }, nativeControls: true, fullAccess: true })
    assert.equal(out.at(-1).event.type, 'closed')
  }
  assert.deepEqual(calls, [])
})
test('未知或冲突的服务不能回落到 Codex', () => {
  for (const item of [
    { agent: 'other' },
    { agent: 'pi', agy: true },
    { agent: '__proto__' },
    { agent: null },
    { agy: 'false' }
  ]) {
    const srv = setup({ codex: '*', pi: '*' })
    srv.start(item)
    assert.ok(srv.closed())
    assert.deepEqual(srv.calls, [])
  }
})
test('旧客户端直接请求未授权的 Codex 模型被中心拒绝', () => {
  const { start, out } = setup({ codex: ['allowed'] })
  for (const model of ['other', 'bridge-default']) {
    start({ model })
    assert.equal(out.at(-1).event.type, 'closed')
    assert.match(out.at(-1).event.text, /未授权/)
  }
  assert.throws(() => restrict(catalog, ['missing']))
})
for (const agent of ['cursor', 'pi'] as const)
  test(agent + ' 过滤默认模型，校验启动和后续换模，不能从另一服务借用同名模型', async () => {
    const { link, calls, out, packet, start } = setup({ [agent]: ['team/allowed', 'team/other'] })
    try {
      assert.deepEqual(out[0].agents, [agent])
      const flags = { nativeControls: true, agent }
      packet('nativeModels', { agent })
      await sleep(2)
      assert.equal(out.at(-1).catalog.model, 'team/allowed')
      assert.deepEqual(
        out.at(-1).catalog.data.map((m: any) => m.model),
        ['team/allowed', 'team/other']
      )
      assert.ok(!JSON.stringify(out).includes('team/default'))
      for (const bad of [
        { ...flags, model: 'team/default' },
        { ...flags, agent: agent === 'pi' ? 'cursor' : 'pi', model: 'team/allowed' }
      ]) {
        start(bad)
        assert.equal(out.at(-1).event.type, 'closed')
      }
      start(flags)
      assert.equal(out.at(-1).event.model, 'team/allowed')
      packet('prompt', { text: 'first', turn: randomUUID() })
      for (let i = 0; i < 100 && out.at(-1)?.event.type !== 'complete'; i++) await sleep(5)
      assert.equal(out.at(-1).event.type, 'complete')
      out.length = 0
      packet('prompt', { text: 'second', model: 'team/other', turn: randomUUID() })
      for (let i = 0; i < 100 && out.at(-1)?.event.type !== 'complete'; i++) await sleep(5)
      assert.equal(out.at(-1).event.type, 'complete')
      packet('prompt', { text: 'third', model: 'team/default', turn: randomUUID() })
      assert.equal(out.at(-1).event.type, 'closed')
      assert.deepEqual(calls, ['catalog ' + agent, agent + ' team/allowed', agent + ' team/other'])
    } finally {
      link.close()
    }
  })
test('记住的授权还原正确的服务，丢弃冲突与未知组合', () => {
  const r = { id: '', path: '', model: '', fullAccess: true, agent: 'pi' as const }
  const clean = restoreAutomation({
    pin: '1'.repeat(64),
    updates: 'off',
    rules: [r, { ...r, agy: true }, { ...r, agent: 'invalid' as 'pi' }]
  })
  assert.deepEqual(clean.rules, [r])
})
