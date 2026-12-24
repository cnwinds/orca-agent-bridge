import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { cleanCatalog, safeModel } from '../src/core/models.ts'
import { combineModels, type ChatProvider } from '../src/native/combined.ts'

function source(provider: ChatProvider, ...ids: string[]) {
  return {
    provider,
    catalog: cleanCatalog({ data: ids.map((model) => ({ model })), model: ids.at(-1) })
  }
}

test('同名模型按智能体路由，保留 Codex 原名，默认值与目录顺序无关', () => {
  const input = [
    source('pi', 'shared'),
    source('codex', 'shared', 'default'),
    source('cursor', 'shared')
  ]
  const original = structuredClone(input)
  const result = combineModels(input)
  assert.deepEqual(input, original)
  assert.equal(result.catalog.model, 'default')
  assert.equal(result.catalog.data.filter((row) => row.isDefault).length, 1)
  assert.equal(result.alias('codex', 'shared'), 'shared')
  for (const id of ['', 'bridge-default', 'default'])
    assert.deepEqual(result.resolve(id), { provider: 'codex', model: 'default' })
  const reordered = combineModels([...input].reverse())
  for (const { provider } of input) {
    const id = result.alias(provider, 'shared')
    assert.equal(reordered.alias(provider, 'shared'), id)
    assert.deepEqual(result.resolve(id), { provider, model: 'shared' })
    const row = result.catalog.data.find((r) => r.model === id)
    assert.equal(row?.displayName.toLowerCase(), provider + ' · shared')
  }
})

test('仅 Pi 时仍使用相同别名，保留模型的可用推理强度和服务偏好', () => {
  const catalog = cleanCatalog({
    model: 'local/test',
    effort: 'high',
    data: [
      {
        model: 'local/test',
        displayName: '示例',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }]
      }
    ]
  })
  const pi = { provider: 'pi' as const, catalog }
  const only = combineModels([pi])
  const many = combineModels([source('codex', 'local/test'), pi])
  const id = 'bridge-pi/local/test'
  assert.equal(only.catalog.model, id)
  assert.equal(only.catalog.effort, 'high')
  assert.deepEqual(only.resolve(''), { provider: 'pi', model: 'local/test' })
  for (const result of [only, many]) {
    const row = result.catalog.data.find((r) => r.model === id)
    assert.equal(row?.displayName, 'Pi · 示例')
    assert.equal(row?.defaultReasoningEffort, 'high')
    assert.deepEqual(row?.supportedReasoningEfforts, catalog.data[0].supportedReasoningEfforts)
  }
  assert.throws(() => only.resolve('local/test'))
  assert.throws(() => only.resolve('bridge-cursor/local/test'))
  assert.throws(() => only.alias('codex', 'local/test'))
  assert.throws(() => only.alias('pi', 'unknown'))
  assert.throws(() => only.alias('pi', ''))
})

test('Codex 中撞上保留前缀的原名不会伪装成另一服务，撤权后旧标识也不可用', () => {
  const codex = source('codex', 'bridge-pi/x', 'bridge-cursor/x', 'bridge-codex/bridge-pi/x')
  const all = combineModels([codex, source('pi', 'x'), source('cursor', 'x')])
  const only = combineModels([codex])
  for (const { model } of codex.catalog.data) {
    const id = only.alias('codex', model)
    assert.notEqual(id, model)
    assert.deepEqual(all.resolve(id), { provider: 'codex', model })
    assert.equal(id, all.alias('codex', model))
  }
  for (const provider of ['cursor', 'pi'] as const) {
    const id = all.alias(provider, 'x')
    assert.throws(() => only.resolve(id))
    assert.deepEqual(all.resolve(id), { provider, model: 'x' })
  }
})

test('超长模型别名稳定、安全且能精确恢复原名', () => {
  const base = 'x'.repeat(95)
  const sources = [source('cursor', base + '1', base + '2'), source('pi', base + '1')]
  const a = combineModels(sources)
  const b = combineModels([...sources].reverse())
  for (const { model: id } of a.catalog.data) {
    assert.ok(safeModel(id) && id.length <= 96)
    const { provider, model } = a.resolve(id)
    assert.equal(model.length, 96)
    assert.equal(b.alias(provider, model), id)
  }
  assert.equal(new Set(a.catalog.data.map((r) => r.model)).size, 3)
  assert.throws(() => a.alias('pi', base + '2'))
})

test('目录总数不超 2000，公平分配空余名额，保留各自的默认项，不转发截断项', () => {
  const ids = Array.from({ length: 1600 }, (_, i) => 'm-' + i)
  const result = combineModels([
    source('cursor', ...ids),
    source('codex', ...ids),
    source('pi', 'small')
  ])
  assert.equal(result.catalog.data.length, 2000)
  assert.equal(result.catalog.model, ids.at(-1))
  const counts: Record<string, number> = { codex: 0, pi: 0, cursor: 0 }
  for (const { model } of result.catalog.data) counts[result.resolve(model).provider]++
  assert.equal(counts.pi, 1)
  assert.ok(Math.abs(counts.codex - counts.cursor) <= 1)
  for (const provider of ['cursor', 'codex'] as const) {
    assert.ok(result.alias(provider, 'm-1599'))
    assert.throws(() => result.alias(provider, 'm-1598'))
  }
})

test('拒绝空目录、重复智能体或意外混入的独立入口', () => {
  assert.throws(() => combineModels([]))
  assert.throws(() => combineModels([source('pi', 'x'), source('pi', 'y')]))
  assert.throws(() => combineModels([source('antigravity' as ChatProvider, 'x')]))
})
