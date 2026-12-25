import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import type { SecretStore } from '../src/core/transport.ts'
import { keepCommand, restoreCommand, savedCommands, syncCommands } from '../src/native/command-setup.ts'
import type { CommandSettings, Overrides } from '../src/native/orca-commands.ts'
import type { NativeCommand } from '../src/protocol.ts'

// 仅使用合成数据。特殊标记用来确认错误与面板状态不会带出原命令或存储异常的内容。
const marker = '私有标记-SYNTHETIC'
const defaults: Overrides = { codex: '"custom codex" --profile ' + marker, antigravity: 'custom-agy' }
const executable = resolve('临时 测试', process.platform === 'win32' ? 'orca-bridge.exe' : 'orca-bridge')
const command = '"' + executable + '" --orca-workspace'
const agyCommand = '"' + executable + '" --orca-antigravity'

const configure = (
  settings: CommandSettings,
  store: SecretStore,
  launcher: string,
  target: NativeCommand | 'both'
) => syncCommands(settings, store, launcher, target === 'both' ? ['codex', 'antigravity'] : [target])
function fixture(initial: Partial<Overrides> = {}) {
  const current: Overrides = { ...defaults, ...initial }
  const data = new Map<string, string>()
  const writes: NativeCommand[] = []
  const secrets: SecretStore = {
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value)
    },
    delete: async (key) => {
      data.delete(key)
    }
  }
  const settings: CommandSettings = {
    read: async () => ({ ...current }),
    write: async (agent, value) => {
      writes.push(agent)
      current[agent] = value
    }
  }
  return { current, data, writes, secrets, settings }
}

function redacted(error: unknown) {
  assert.ok(error instanceof Error)
  assert.ok(error.message)
  assert.ok(!String(error).includes(marker), '错误不能包含命令或本机服务返回的机密内容')
  return true
}

test('配置单个入口只修改本机指定项，重复操作保留最初的自定义命令', async () => {
  const { settings, secrets, current, writes } = fixture()
  assert.deepEqual(await savedCommands(secrets), {})
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await configure(settings, secrets, command, 'codex'), { codex: 'managed' })
    assert.deepEqual(current, { ...defaults, codex: command })
  }
  assert.deepEqual(writes, ['codex'])
  assert.deepEqual(await savedCommands(secrets), { codex: 'managed' })
  await restoreCommand(settings, secrets, 'codex')
  assert.deepEqual(current, defaults)
  assert.deepEqual(await savedCommands(secrets), {})
})

test('单独配置 Antigravity 时转换末尾参数，恢复空命令仍为空', async () => {
  const { settings, secrets, current, writes } = fixture({ antigravity: '' })
  assert.deepEqual(await configure(settings, secrets, command, 'antigravity'), {
    antigravity: 'managed'
  })
  assert.deepEqual(current, { ...defaults, antigravity: agyCommand })
  await restoreCommand(settings, secrets, 'antigravity')
  assert.deepEqual(current, { ...defaults, antigravity: '' })
  assert.deepEqual(writes, ['antigravity', 'antigravity'])
  assert.deepEqual(await savedCommands(secrets), {})
})

test('同时配置两个入口后可分别恢复，互不覆盖备份', async () => {
  const { settings, secrets, current } = fixture()
  const status = await configure(settings, secrets, command, 'both')
  assert.deepEqual(status, { codex: 'managed', antigravity: 'managed' })
  assert.deepEqual(await savedCommands(secrets), status)
  assert.deepEqual(current, { codex: command, antigravity: agyCommand })
  await restoreCommand(settings, secrets, 'codex')
  assert.deepEqual(current, { ...defaults, antigravity: agyCommand })
  assert.deepEqual(await savedCommands(secrets), { antigravity: 'managed' })
  await restoreCommand(settings, secrets, 'antigravity')
  assert.deepEqual(current, defaults)
  assert.deepEqual(await savedCommands(secrets), {})
})

test('原本就匹配的命令不写入也不虚构备份，双项配置只改另一项', async () => {
  const { settings, secrets, current, writes } = fixture({ codex: command })
  assert.deepEqual(await configure(settings, secrets, command, 'codex'), { codex: 'existing' })
  assert.deepEqual(await savedCommands(secrets), {})
  assert.deepEqual(await configure(settings, secrets, command, 'both'), {
    codex: 'existing',
    antigravity: 'managed'
  })
  assert.deepEqual(writes, ['antigravity'])
  assert.deepEqual(await savedCommands(secrets), { antigravity: 'managed' })
  await restoreCommand(settings, secrets, 'antigravity')
  assert.deepEqual(current, { ...defaults, codex: command })
})

test('用户后来修改了 Command，重新配置和恢复都不能覆盖该值或原备份', async () => {
  const { settings, secrets, current, writes, data } = fixture()
  await configure(settings, secrets, command, 'codex')
  const backup = new Map(data)
  current.codex = 'another-command --profile ' + marker
  assert.deepEqual(await configure(settings, secrets, command, 'codex'), { codex: 'changed' })
  await assert.rejects(restoreCommand(settings, secrets, 'codex'), redacted)
  assert.equal(current.codex, 'another-command --profile ' + marker)
  assert.deepEqual(writes, ['codex'])
  assert.deepEqual(data, backup)
  current.codex = command
  await restoreCommand(settings, secrets, 'codex')
  assert.deepEqual(current, defaults)
})

test('保存原命令失败时不改任何入口，界面错误不泄露存储异常', async () => {
  const { settings, secrets, current, writes } = fixture()
  secrets.set = async () => {
    throw Error('模拟保存失败 ' + marker)
  }
  await assert.rejects(configure(settings, secrets, command, 'both'), redacted)
  assert.deepEqual(writes, [])
  assert.deepEqual(current, defaults)
})

test('第二个入口写入失败会回滚第一个，错误不泄露原命令', async () => {
  const { settings, secrets, current } = fixture()
  const write = settings.write
  let attempts = 0
  settings.write = async (agent, value) => {
    if (++attempts === 2) throw Error('模拟写入失败 ' + marker)
    await write(agent, value)
  }
  await assert.rejects(configure(settings, secrets, command, 'both'), redacted)
  assert.ok(attempts >= 2)
  assert.deepEqual(current, defaults)
  assert.deepEqual(await savedCommands(secrets), {})
})

test('恢复写入失败保留可重试的原值，重试成功后清理', async () => {
  const { settings, secrets, current } = fixture()
  await configure(settings, secrets, command, 'codex')
  const write = settings.write
  settings.write = async () => {
    throw Error('模拟恢复失败 ' + marker)
  }
  await assert.rejects(restoreCommand(settings, secrets, 'codex'), redacted)
  assert.equal(current.codex, command)
  assert.deepEqual(await savedCommands(secrets), { codex: 'managed' })
  settings.write = write
  await restoreCommand(settings, secrets, 'codex')
  assert.deepEqual(current, defaults)
  assert.deepEqual(await savedCommands(secrets), {})
})

test('备份损坏时禁止恢复或用新内容替换备份', async () => {
  for (const bad of ['{' + marker, JSON.stringify({ bogus: marker })]) {
    const { settings, secrets, current, data, writes } = fixture()
    await configure(settings, secrets, command, 'codex')
    assert.ok(data.size)
    for (const key of data.keys()) data.set(key, bad)
    const damaged = new Map(data)
    await assert.rejects(restoreCommand(settings, secrets, 'codex'), redacted)
    await assert.rejects(configure(settings, secrets, command, 'codex'), redacted)
    assert.deepEqual(data, damaged)
    assert.deepEqual(writes, ['codex'])
    assert.equal(current.codex, command)
  }
})

test('未知服务和可疑的启动命令不会改动任何设置', async () => {
  const { settings, secrets, current, writes } = fixture()
  for (const value of ['unknown', '__proto__']) {
    const agent = value as NativeCommand
    await assert.rejects(configure(settings, secrets, command, agent), redacted)
    await assert.rejects(restoreCommand(settings, secrets, agent), redacted)
    await assert.rejects(keepCommand(settings, secrets, agent), redacted)
  }
  for (const bad of ['', command + '\0' + marker, command + ' --extra'])
    await assert.rejects(configure(settings, secrets, bad, 'codex'), redacted)
  assert.deepEqual(writes, [])
  assert.deepEqual(current, defaults)
  assert.deepEqual(await savedCommands(secrets), {})
})

test('保留手改的命令后以现值为新的原值，没有手改时不能丢弃备份', async () => {
  const { settings, secrets, current, writes } = fixture()
  await assert.rejects(keepCommand(settings, secrets, 'codex'), redacted)
  await configure(settings, secrets, command, 'codex')
  await assert.rejects(keepCommand(settings, secrets, 'codex'), redacted)
  assert.deepEqual(await savedCommands(secrets), { codex: 'managed' })
  const manual = 'manual --profile ' + marker
  current.codex = manual
  await keepCommand(settings, secrets, 'codex')
  assert.deepEqual(writes, ['codex'])
  assert.deepEqual(await savedCommands(secrets), {})
  assert.deepEqual(await configure(settings, secrets, command, 'codex'), { codex: 'managed' })
  await restoreCommand(settings, secrets, 'codex')
  assert.equal(current.codex, manual)
})
test('写入已经生效但应答丢失，原命令仍可找回', async () => {
  const { settings, secrets, current } = fixture()
  const write = settings.write
  let first = true
  settings.write = async (agent, value) => {
    await write(agent, value)
    if (first) {
      first = false
      throw Error('模拟应答丢失 ' + marker)
    }
  }
  const completed = await configure(settings, secrets, command, 'codex').catch((error) => {
    redacted(error)
    return null
  })
  if (completed) {
    assert.deepEqual(completed, { codex: 'managed' })
    assert.equal(current.codex, command)
  }
  settings.write = write
  if (current.codex === command) {
    assert.deepEqual(await savedCommands(secrets), { codex: 'managed' })
    await restoreCommand(settings, secrets, 'codex')
  }
  assert.deepEqual(current, defaults)
})

test('读不到当前设置时不覆盖原命令，也不向面板返回错误细节', async () => {
  const { settings, secrets, current, writes } = fixture()
  settings.read = async () => {
    throw Error('本地接口错误 ' + marker)
  }
  await assert.rejects(configure(settings, secrets, command, 'both'), redacted)
  assert.deepEqual(writes, [])
  assert.deepEqual(current, defaults)
  assert.deepEqual(await savedCommands(secrets), {})
})

test('批量配置失败时保留之前成功配置项的备份', async () => {
  const { settings, secrets, current } = fixture()
  await configure(settings, secrets, command, 'codex')
  const write = settings.write
  settings.write = async (agent, value) => {
    if (agent === 'antigravity') throw Error('模拟写入失败 ' + marker)
    await write(agent, value)
  }
  await assert.rejects(configure(settings, secrets, command, 'both'), redacted)
  assert.deepEqual(current, { ...defaults, codex: command })
  assert.deepEqual(await savedCommands(secrets), { codex: 'managed' })
  await restoreCommand(settings, secrets, 'codex')
  assert.deepEqual(current, defaults)
})

test('启动器路径发生变化时仍恢复为首次接入前的值', async () => {
  const { settings, secrets, current } = fixture()
  const newer = command.replace('临时 测试', '另一 安装位置')
  assert.notEqual(command, newer)
  await configure(settings, secrets, command, 'codex')
  await configure(settings, secrets, newer, 'codex')
  assert.equal(current.codex, newer)
  await restoreCommand(settings, secrets, 'codex')
  assert.deepEqual(current, defaults)
})

test('备份期间命令已从别处变更，写前复核会中止并清理暂存备份', async () => {
  const { settings, secrets, current, writes } = fixture()
  const store = secrets.set
  secrets.set = async (key, value) => {
    await store(key, value)
    current.codex = 'manual-change'
  }
  await assert.rejects(configure(settings, secrets, command, 'both'), redacted)
  assert.deepEqual(current, { ...defaults, codex: 'manual-change' })
  assert.deepEqual(writes, [])
  assert.deepEqual(await savedCommands(secrets), {})
})

test('回滚也失败时保留可恢复的备份，允许再次手工恢复', async () => {
  const { settings, secrets, current, writes } = fixture()
  const write = settings.write
  settings.write = async (agent, value) => {
    if (writes.length) throw Error('模拟故障 ' + marker)
    await write(agent, value)
  }
  await assert.rejects(configure(settings, secrets, command, 'both'), redacted)
  const first = writes[0]
  assert.ok(first)
  assert.notEqual(current[first], defaults[first])
  assert.equal((await savedCommands(secrets))[first], 'managed')
  settings.write = write
  await restoreCommand(settings, secrets, first)
  assert.deepEqual(current, defaults)
  assert.deepEqual(await savedCommands(secrets), {})
})
