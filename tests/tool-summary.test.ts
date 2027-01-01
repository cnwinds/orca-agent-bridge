import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  accessLabel,
  connectionLabel,
  phaseLabel,
  stepLines,
  summarizePage,
  summarizeRow
} from '../src/diagnostic-summary.ts'
import type { Diagnostic } from '../src/protocol.ts'

type Row = Diagnostic & { message: string }

const marker = 'never-print-private'
const device = 'dev-0123456789abcdef'
const legacy: Row = {
  at: 1760000000000,
  ref: 'ERR-0123456789ABCDEF',
  side: 'work',
  level: 'error',
  code: 'TOOL_FAILED',
  stage: 'tool',
  version: '0.19.7',
  message: '工作机工具未能完成操作。'
}

const labels = [
  '执行权限',
  '工具阶段',
  '工具原因',
  '当轮工具序号',
  '工具耗时',
  '工具退出码',
  '连接',
  '过程'
]

test('旧数据缺少新字段时摘要不变，也不出现新标签', () => {
  const summary = summarizeRow(legacy)
  assert.equal(
    summary,
    [
      '诊断编号  ERR-0123456789ABCDEF',
      '时间  2025-10-09T08:53:20.000Z',
      '端  work',
      '级别  error',
      '错误码  TOOL_FAILED',
      '阶段  tool',
      '版本  0.19.7',
      '消息  工作机工具未能完成操作。'
    ].join('\n')
  )
  for (const label of labels) assert.ok(!summary.includes(label), label)
})

test('权限 true 完全访问，false 逐次审批，缺省不展示', () => {
  assert.equal(accessLabel(true), '完全访问')
  assert.equal(accessLabel(false), '逐次审批')
  assert.equal(accessLabel(undefined), undefined)
  assert.match(summarizeRow({ ...legacy, fullAccess: true }), /^执行权限  完全访问$/m)
  assert.match(summarizeRow({ ...legacy, fullAccess: false }), /^执行权限  逐次审批$/m)
  assert.ok(!summarizeRow(legacy).includes('执行权限'))
})

test('工具字段和零值原样保留，缺字段不展示', () => {
  const zero = summarizeRow({
    ...legacy,
    fullAccess: false,
    toolPhase: 'failed',
    toolReason: 'permission_denied',
    toolSeq: 0,
    toolMs: 0,
    toolExit: 0,
    connection: 'reconnected'
  })
  for (const line of [
    '执行权限  逐次审批',
    '工具阶段  失败',
    '工具原因  permission_denied',
    '当轮工具序号  0',
    '工具耗时  0ms',
    '工具退出码  0',
    '连接  已重连'
  ])
    assert.ok(zero.split('\n').includes(line), line)
  assert.equal(summarizeRow(legacy), summarizeRow({ ...legacy }))
  assert.ok(!summarizeRow(legacy).includes('工具阶段'))
})

test('阶段和连接使用中文标签，缺省不展示', () => {
  const phases =
    'requested sent approval approved denied running received failed started completed missing invalid timeout cancelled reconnecting reconnected retrying resuming'.split(
      ' '
    )
  for (const phase of phases) {
    const label = phaseLabel(phase)
    assert.ok(label && label !== phase && /[\u4e00-\u9fa5]/.test(label), phase)
  }
  for (const value of ['reconnecting', 'reconnected', 'retrying', 'resuming'])
    assert.equal(connectionLabel(value), phaseLabel(value))
  assert.equal(phaseLabel(undefined), undefined)
  assert.equal(phaseLabel(''), undefined)
  assert.equal(phaseLabel(marker), undefined)
  assert.equal(connectionLabel(undefined), undefined)
  assert.ok(!summarizeRow(legacy).includes('连接'))
  assert.ok(!summarizeRow({ ...legacy, toolPhase: marker, connection: marker }).includes(marker))
})

test('过程按相对时间排序，一行一步，保留零值并最多 10 条', () => {
  const input = [
    { ms: 500, phase: 'failed', tool: 'shell', seq: 2, reason: 'permission_denied', exit: 0 },
    { ms: 0, phase: 'requested', seq: 1, tool: 'readToolCall' }
  ]
  const before = JSON.stringify(input)
  assert.deepEqual(stepLines(input), [
    '+0ms · 序号 1 · readToolCall · 已请求',
    '+500ms · 序号 2 · shell · 失败 · 访问被拒绝 · 退出码 0'
  ])
  assert.equal(JSON.stringify(input), before)

  const summary = summarizeRow({ ...legacy, steps: input })
  const lines = summary.split('\n')
  const first = lines.findIndex((line) => line.includes('+0ms'))
  const second = lines.findIndex((line) => line.includes('+500ms'))
  assert.ok(first > 0 && second > first)
  assert.equal(lines[first], '过程  +0ms · 序号 1 · readToolCall · 已请求')
  assert.equal(lines[second], '  +500ms · 序号 2 · shell · 失败 · 访问被拒绝 · 退出码 0')
  assert.equal(lines.filter((line) => /^\s*(?:过程  )?\+/.test(line)).length, 2)

  const many = Array.from({ length: 12 }, (_, i) => ({ ms: i + 1, phase: 'running' }))
  const capped = summarizeRow({ ...legacy, steps: many })
  const stepRows = capped.split('\n').filter((line) => /^\s*(过程  )?\+\d+ms/.test(line))
  assert.equal(stepRows.length, 10)
  assert.ok(!stepRows.some((line) => line.includes('+1ms') || line.includes('+2ms')))
  assert.ok(stepRows.some((line) => line.includes('+12ms')))
  assert.ok(!summarizeRow({ ...legacy, steps: [] }).includes('过程'))
})

test('摘要不含额外字段、设备标识、步骤参数或 JSON 整体内容', () => {
  const row = {
    ...legacy,
    device,
    deviceName: marker,
    secret: marker,
    fullAccess: false,
    toolPhase: 'failed',
    toolReason: 'permission_denied',
    toolSeq: 1,
    toolMs: 0,
    toolExit: 0,
    connection: 'reconnecting',
    steps: [
      { ms: 0, phase: 'requested', seq: 1, tool: 'shell', args: marker, raw: marker },
      {
        ms: 110,
        phase: 'failed',
        seq: 1,
        tool: 'shell',
        reason: 'permission_denied',
        exit: 1,
        output: marker
      }
    ]
  } as unknown as Row
  const summary = summarizeRow(row)
  assert.ok(summary.includes('ERR-0123456789ABCDEF'))
  assert.ok(!summary.includes(marker))
  assert.ok(!summary.includes(device))
  assert.ok(!summary.includes('dev-'))
  assert.ok(!summary.includes('deviceName'))
  assert.ok(!summary.includes('args'))
  assert.ok(!summary.includes('output'))
  assert.ok(!summary.includes('{') && !summary.includes('}'))
  const page = summarizePage([row, legacy])
  assert.ok(page.startsWith('诊断日志摘要（本页 2 条）'))
  assert.ok(page.includes('ERR-0123456789ABCDEF'))
  assert.ok(!page.includes(marker))
  assert.ok(!page.includes(device))
  assert.equal(page.split('\n\n').length, 3)
})
