import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { diagnosticSummary } from '../src/core/diagnostic-copy.ts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { DiagnosticStore } from '../src/core/diagnostic-store.ts'
import { Diagnostics, deviceKey, messages, sanitize, validRef } from '../src/core/diagnostics.ts'
import { deviceUpdates } from '../src/update/device.ts'
import type { Diagnostic, DeviceUpdate } from '../src/protocol.ts'
import type { Link } from '../src/core/transport.ts'

const target = '1.0.1'
const current = '1.0.0'
// 注入样本均为合成内容：路径、控制字符和伪命令不允许出现在存储、查询或回显文案里。
const injected = 'C:\\users\\secret\\backup\nrm -rf /'
const forgedSystem = 'EBUSY && del C:\\users\\secret'
const forgedStep = 'backup"; DROP TABLE diagnostics;--'
const refs = {
  detail: 'ERR-A1B2C3D4E5F60718',
  verify: 'ERR-0F1E2D3C4B5A6978',
  coerce: 'ERR-1122334455667788',
  legacy: 'ERR-9988776655443322',
  direct: 'ERR-ABCDEF0123456789'
}

const local = () => new Diagnostics(new DiagnosticStore(undefined, sanitize))

function rig(diagnostics: Diagnostics) {
  const seen: DeviceUpdate[] = []
  const link: Link = {
    id: randomUUID(),
    name: '复核工作机',
    send() {},
    onMessage() {},
    onClose() {},
    close() {},
    updateStatus: (info) => seen.push(info)
  }
  const updates = deviceUpdates(link, target, () => {}, diagnostics)
  const report = (patch: Record<string, unknown> = {}) =>
    updates.report({
      kind: 'deviceStatus',
      sid: randomUUID(),
      version: current,
      enabled: true,
      managed: true,
      status: 'idle',
      percent: 0,
      ...patch
    })
  return { diagnostics, link, seen, report }
}

test('合法错误详情贯通：白名单字段入库，failure 文案由中心生成并含系统码', async () => {
  const center = local()
  const { link, seen, report } = rig(center)
  report({
    status: 'error',
    diagnostic: {
      ref: refs.detail,
      code: 'UPDATE_INSTALL',
      updateStep: 'backup',
      systemCode: 'EBUSY',
      http: 500,
      exit: 1
    }
  })
  assert.equal(seen.length, 1)
  const latest = seen[0]
  assert.equal(latest.phase, 'error')
  assert.equal(latest.canUpdate, true)
  const failure = latest?.failure
  assert.ok(failure, 'DeviceUpdate.failure 缺失')
  assert.equal(failure.code, 'UPDATE_INSTALL')
  assert.equal(failure.ref, refs.detail)
  assert.match(failure.message, /[\u4e00-\u9fff]/)
  // 文案按具体步骤生成：含备份步骤说明和系统码，不是设备原文，也不是无详情时的兜底句。
  assert.ok(failure.message.includes('EBUSY'))
  assert.ok(failure.message.includes('备份'))
  assert.ok(!failure.message.includes('未提供具体步骤'))
  assert.ok(!failure.message.includes(injected))
  const page = await center.query({ ref: refs.detail }, [])
  assert.equal(page.total, 1)
  const row = page.rows[0]
  assert.equal(row.code, 'UPDATE_INSTALL')
  assert.equal(row.ref, refs.detail)
  assert.equal(row.stage, 'install')
  assert.equal(row.side, 'center')
  assert.equal(row.device, deviceKey(link.id))
  assert.equal(row.installed, current)
  assert.equal(row.updateStep, 'backup')
  assert.equal(row.systemCode, 'EBUSY')
  assert.equal(row.http, 500)
  assert.equal(row.exit, 1)
  assert.equal(row.message, failure.message)
  assert.ok(!JSON.stringify(page).includes(link.id))
  await center.close()
})

test('git_ref 阶段与 http 码入库，阶段与错误码类别不符时整体丢弃', async () => {
  const center = local()
  const ok = rig(center)
  ok.report({
    status: 'error',
    diagnostic: { ref: refs.verify, code: 'UPDATE_INSTALL', updateStep: 'git_ref', http: 403 }
  })
  const pass = ok.seen[0]?.failure
  assert.ok(pass, 'DeviceUpdate.failure 缺失')
  assert.equal(pass.code, 'UPDATE_INSTALL')
  assert.equal(pass.ref, refs.verify)
  assert.notEqual(pass.message, messages.UPDATE_INSTALL)
  assert.match(pass.message, /版本标签.*HTTP 403.*可能.*限额/)
  assert.ok(!pass.message.includes('未提供具体步骤'))
  const kept = (await center.query({ ref: refs.verify }, [])).rows[0]
  assert.equal(kept.stage, 'install')
  assert.equal(kept.updateStep, 'git_ref')
  assert.equal(kept.http, 403)
  assert.equal(kept.systemCode, undefined)
  assert.equal(kept.exit, undefined)
  assert.equal(kept.message, pass.message)
  // git_ref 属于安装类别，与 UPDATE_INVALID 同报时不放行任何详情。
  const bad = rig(center)
  bad.report({
    status: 'error',
    diagnostic: { ref: refs.coerce, code: 'UPDATE_INVALID', updateStep: 'git_ref', http: 403 }
  })
  const mixed = (await center.query({ ref: refs.coerce }, [])).rows[0]
  assert.equal(mixed.code, 'UPDATE_INVALID')
  assert.equal(mixed.updateStep, undefined)
  assert.equal(mixed.http, undefined)
  const fail = bad.seen[0]?.failure
  assert.ok(fail)
  assert.equal(fail.code, 'UPDATE_INVALID')
  assert.equal(fail.message, messages.UPDATE_INVALID)
  await center.close()
})

test('回滚步骤保留触发步骤，系统码接受宿主与系统白名单', async () => {
  const center = local()
  const first = rig(center)
  first.report({
    status: 'error',
    diagnostic: {
      ref: refs.verify,
      code: 'UPDATE_ROLLBACK',
      updateStep: 'rollback',
      failedStep: 'backup',
      systemCode: 'ENOSPC'
    }
  })
  const rollback = first.seen[0]?.failure
  assert.ok(rollback, 'DeviceUpdate.failure 缺失')
  assert.equal(rollback.code, 'UPDATE_ROLLBACK')
  assert.ok(rollback.message.includes('ENOSPC'))
  assert.notEqual(rollback.message, messages.UPDATE_ROLLBACK)
  const row = (await center.query({ ref: refs.verify }, [])).rows[0]
  assert.equal(row.stage, 'rollback')
  assert.equal(row.updateStep, 'rollback')
  assert.equal(row.failedStep, 'backup')
  assert.equal(row.systemCode, 'ENOSPC')
  // 非 rollback 步骤不保留 failedStep，宿主错误码按白名单放行。
  const second = rig(center)
  second.report({
    status: 'error',
    diagnostic: {
      ref: refs.coerce,
      code: 'UPDATE_INSTALL',
      updateStep: 'backup',
      failedStep: 'replace'
    }
  })
  const plain = (await center.query({ ref: refs.coerce }, [])).rows[0]
  assert.equal(plain.updateStep, 'backup')
  assert.equal(plain.failedStep, undefined)
  const third = rig(center)
  third.report({
    status: 'error',
    diagnostic: {
      ref: refs.legacy,
      code: 'UPDATE_INSTALL',
      updateStep: 'orca_update',
      systemCode: 'APPROVAL_REQUIRED'
    }
  })
  const host = (await center.query({ ref: refs.legacy }, [])).rows[0]
  assert.equal(host.updateStep, 'orca_update')
  assert.equal(host.systemCode, 'APPROVAL_REQUIRED')
  await center.close()
})

test('伪造编号、注入路径与多余字段不落盘不回显', async () => {
  const center = local()
  const { link, seen, report } = rig(center)
  report({
    status: 'error',
    diagnostic: {
      ref: 'err-not-a-number',
      code: 'UPDATE_INSTALL',
      updateStep: injected,
      systemCode: forgedSystem,
      message: '设备伪造的失败说明',
      raw: injected,
      stack: injected,
      path: injected,
      cwd: injected,
      exit: 1.5,
      http: 99999
    }
  })
  const failure = seen[0]?.failure
  assert.ok(failure, '错误上报必须发布 failure')
  assert.equal(failure.code, 'UPDATE_INSTALL')
  assert.ok(validRef(failure.ref))
  assert.notEqual(failure.ref, 'err-not-a-number')
  // 无可识别步骤时回退为固定说明，不回显任何设备字段。
  assert.equal(failure.message, messages.UPDATE_INSTALL)
  assert.ok(!failure.message.includes(forgedSystem))
  assert.ok(!failure.message.includes(injected))
  const page = await center.query({}, [])
  assert.equal(page.total, 1)
  const row = page.rows[0]
  assert.equal(row.code, 'UPDATE_INSTALL')
  assert.equal(row.ref, failure.ref)
  assert.equal(row.updateStep, undefined)
  assert.equal(row.systemCode, undefined)
  assert.equal(row.http, undefined)
  assert.equal(row.exit, undefined)
  assert.equal((row as Record<string, unknown>).raw, undefined)
  assert.equal((row as Record<string, unknown>).path, undefined)
  const text = JSON.stringify(page)
  assert.ok(!text.includes(injected))
  assert.ok(!text.includes(forgedSystem))
  assert.ok(!text.includes('设备伪造的失败说明'))
  assert.ok(!text.includes(link.id))
  await center.close()
})

test('非更新码与未知码归一为 UPDATE_FAILED，文案由中心生成', async () => {
  for (const diagnostic of [
    { ref: refs.coerce, code: 'API_FAILED' },
    { ref: refs.coerce, code: 'UPDATE_HACK' },
    {}
  ]) {
    const center = local()
    const { link, seen, report } = rig(center)
    report({ status: 'error', diagnostic })
    const failure = seen[0]?.failure
    assert.ok(failure, 'DeviceUpdate.failure 缺失')
    assert.equal(failure.code, 'UPDATE_FAILED')
    assert.equal(failure.message, messages.UPDATE_FAILED)
    const page = await center.query({ device: link.id }, [])
    assert.equal(page.total, 1)
    assert.equal(page.rows[0].code, 'UPDATE_FAILED')
    await center.close()
  }
})

test('旧版无详情仍保留原错误码，沿用已有编号或由中心补编号', async () => {
  const center = local()
  // 完全无 diagnostic 的旧工作机。
  const silent = rig(center)
  silent.report({ status: 'error' })
  const legacy = silent.seen[0]?.failure
  assert.ok(legacy, 'DeviceUpdate.failure 缺失')
  assert.equal(legacy.code, 'UPDATE_FAILED')
  assert.ok(legacy.message.includes(messages.UPDATE_FAILED))
  if (legacy.ref !== undefined) {
    const page = await center.query({ ref: legacy.ref }, [])
    assert.equal(page.total, 1)
    assert.equal(page.rows[0].code, 'UPDATE_FAILED')
  }
  const silentRow = (await center.query({ device: silent.link.id }, [])).rows[0]
  assert.ok(validRef(silentRow.ref))
  assert.equal(silentRow.updateStep, undefined)
  assert.equal(silentRow.systemCode, undefined)
  assert.equal(silentRow.http, undefined)
  assert.equal(silentRow.exit, undefined)
  // 只带 ref 的旧版回执：沿用编号，码保持原错误码。
  const onlyRef = rig(center)
  onlyRef.report({ status: 'error', diagnostic: { ref: refs.legacy } })
  const refRow = (await center.query({ ref: refs.legacy }, [])).rows[0]
  assert.equal(refRow.code, 'UPDATE_FAILED')
  assert.equal(refRow.ref, refs.legacy)
  // 有效更新码但无编号：沿用码，由中心补编号。
  const noRef = rig(center)
  noRef.report({ status: 'error', diagnostic: { code: 'UPDATE_TIMEOUT' } })
  const codeRow = (await center.query({ device: noRef.link.id }, [])).rows[0]
  assert.equal(codeRow.code, 'UPDATE_TIMEOUT')
  assert.ok(validRef(codeRow.ref))
  const timed = noRef.seen[0]?.failure
  assert.ok(timed)
  assert.equal(timed.code, 'UPDATE_TIMEOUT')
  if (timed.ref !== undefined) assert.equal(timed.ref, codeRow.ref)
  await center.close()
})

test('错误后状态刷新清空 failure，重复上报不重复记日志', async () => {
  const center = local()
  const { seen, report } = rig(center)
  const detail = {
    ref: refs.detail,
    code: 'UPDATE_INSTALL',
    updateStep: 'replace',
    systemCode: 'EBUSY'
  }
  report({ status: 'error', diagnostic: detail })
  assert.ok(seen[0]?.failure, 'DeviceUpdate.failure 缺失')
  // 相位不变时重复上报同一错误，不新增记录。
  report({ status: 'error', percent: 3, diagnostic: detail })
  assert.equal(seen.length, 2)
  assert.equal((await center.query({ ref: refs.detail }, [])).total, 1)
  const repeated = seen[1]?.failure
  assert.ok(repeated)
  assert.equal(repeated.code, 'UPDATE_INSTALL')
  assert.equal(repeated.ref, refs.detail)
  // 刷新到安装中：不再携带失败说明。
  report({ status: 'installing', percent: 40 })
  const installing = seen[2]
  assert.equal(installing.phase, 'installing')
  assert.equal(installing.canUpdate, false)
  assert.equal(installing?.failure, undefined)
  // 重复的 installing 上报同样不产生新日志。
  report({ status: 'installing', percent: 60 })
  assert.equal((await center.query({ ref: refs.detail }, [])).total, 1)
  // 同一连接不能改版本上报，升级完成由重连模拟：新连接上报目标版本后无 failure。
  const reconnected = rig(center)
  reconnected.report({ version: target, status: 'idle', percent: 100 })
  const done = reconnected.seen[0]
  assert.equal(done.phase, 'current')
  assert.equal(done.canUpdate, false)
  assert.equal(done?.failure, undefined)
  // 历史记录仍可查。
  assert.equal((await center.query({ ref: refs.detail }, [])).total, 1)
  await center.close()
})

test('非法上报整包忽略，不产生状态或日志', async () => {
  const center = local()
  const { seen, report } = rig(center)
  for (const patch of [
    { version: 'beta' },
    { version: 1 },
    { percent: 101 },
    { percent: 0.5 },
    { status: 'exploded' },
    { enabled: 'yes' }
  ])
    report(patch)
  assert.equal(seen.length, 0)
  assert.equal((await center.query({}, [])).total, 0)
  await center.close()
})

test('存储层白名单：直写的行同样按消毒函数过滤未知字段', async () => {
  const center = local()
  const row = {
    at: Date.now(),
    ref: refs.detail,
    side: 'center',
    level: 'error',
    code: 'UPDATE_INSTALL',
    stage: 'install',
    version: target,
    device: deviceKey('detail-device'),
    updateStep: 'backup',
    systemCode: 'EBUSY',
    http: 500,
    exit: 1,
    raw: injected,
    path: injected
  }
  center.store.record(row as unknown as Diagnostic)
  const page = await center.query({ ref: refs.detail }, [])
  assert.equal(page.total, 1)
  const clean = page.rows[0]
  assert.equal(clean.updateStep, 'backup')
  assert.equal(clean.systemCode, 'EBUSY')
  assert.equal(clean.http, 500)
  assert.equal(clean.exit, 1)
  assert.ok(!JSON.stringify(page).includes(injected))
  // 非法取值直写同样不保留。
  center.store.record({
    ...row,
    ref: refs.direct,
    updateStep: injected,
    systemCode: forgedSystem,
    http: 60,
    exit: 2.5
  } as unknown as Diagnostic)
  const forged = (await center.query({ ref: refs.direct }, [])).rows[0]
  assert.equal(forged.updateStep, undefined)
  assert.equal(forged.systemCode, undefined)
  assert.equal(forged.http, undefined)
  assert.equal(forged.exit, undefined)
  assert.ok(!JSON.stringify(await center.query({}, [])).includes(forgedSystem))
  await center.close()
})

test('诊断重新打开和复制时保留版本、回滚前步骤及系统码，只使用本地模板', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'update-summary-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const file = join(dir, 'diagnostics.jsonl')
  const open = () => new Diagnostics(new DiagnosticStore(file, sanitize))
  const first = open()
  rig(first).report({
    status: 'error',
    diagnostic: {
      ref: refs.detail,
      code: 'UPDATE_ROLLBACK',
      updateStep: 'rollback',
      failedStep: 'orca_update',
      systemCode: 'EACCES',
      message: injected
    }
  })
  await first.close()
  const second = open()
  t.after(() => second.close())
  const rows = (await second.query({}, [])).rows
  assert.equal(rows.length, 1)
  const summary = await diagnosticSummary(second, rows)
  for (const text of ['回滚', 'orca_update', 'EACCES', target, current, rows[0].message])
    assert.ok(summary.includes(text))
  assert.doesNotMatch(readFileSync(file, 'utf8') + summary, /secret|rm -rf/)
})

test('手动重试清除旧故障，不把 undefined 发往面板，发送失败仍恢复原故障', async () => {
  const center = local()
  const { link, seen, report } = rig(center)
  report({
    status: 'error',
    diagnostic: { ref: refs.detail, code: 'UPDATE_INSTALL', updateStep: 'git_ref', http: 403 }
  })
  const previous = seen[0]
  link.send = () => {
    throw Error()
  }
  assert.throws(() => link.requestUpdate!(current, target), /无法发送/)
  assert.equal(seen.at(-1), previous)
  assert.equal(previous.failure?.ref, refs.detail)
  link.send = () => {}
  link.requestUpdate!(current, target)
  const pending = seen.at(-1)!
  assert.equal(pending.phase, 'requesting')
  assert.equal(Object.hasOwn(pending, 'failure'), false)
  assert.deepEqual(pending, JSON.parse(JSON.stringify(pending)))
  report()
  await center.close()
})

test('前次失败后先空闲再收到无编号的错误，中心重新分配编号', async () => {
  const center = local()
  const { report, seen } = rig(center)
  report({ status: 'error', diagnostic: { code: 'UPDATE_INSTALL' } })
  report()
  report({ status: 'error', diagnostic: { code: 'UPDATE_INVALID' } })
  assert.notEqual(seen[0].failure?.ref, seen[2].failure?.ref)
  assert.equal((await center.query({}, [])).total, 2)
  await center.close()
})
