import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Controller } from '../src/core/controller.ts'
import type { SecretStore } from '../src/core/transport.ts'
import {
  CommandBackups,
  disabledByOrca,
  restoreCommand,
  syncCommands
} from '../src/native/command-setup.ts'
import type { CommandSettings, Overrides } from '../src/native/orca-commands.ts'
import type { NativeCommand } from '../src/protocol.ts'

const marker = '合成私有参数-TEST'
const original = { codex: 'custom --profile ' + marker, antigravity: '' }
const command = '"' + resolve('临时 目录', 'bridge') + '" --orca-workspace'
const agyCommand = command.replace(' --orca-workspace', ' --orca-antigravity')
const managed = { codex: 'managed', antigravity: 'managed' }

const configure = (
  settings: CommandSettings,
  store: SecretStore,
  launcher: string,
  target: NativeCommand | 'both'
) => syncCommands(settings, store, launcher, target === 'both' ? ['codex', 'antigravity'] : [target])
function fixture(initial: Overrides = original) {
  const current = { ...initial }
  const writes: NativeCommand[] = []
  const settings: CommandSettings = {
    read: async () => ({ ...current }),
    write: async (agent, value) => {
      writes.push(agent)
      current[agent] = value
    }
  }
  const data = new Map<string, string>()
  let revoked = false
  let forbidden = 0
  function check() {
    if (revoked) {
      forbidden++
      throw Error(marker)
    }
  }
  const secrets: SecretStore = {
    async get(key) {
      check()
      return data.get(key) ?? null
    },
    async set(key, value) {
      check()
      data.set(key, value)
    },
    async delete(key) {
      check()
      data.delete(key)
    }
  }
  const reload = () => new CommandBackups(secrets)
  const backups = reload()
  const open = () => settings
  async function disable(active = backups) {
    writes.length = 0
    const before = new Map(data)
    revoked = true
    try {
      await active.onDisable(open)
    } finally {
      revoked = false
    }
    assert.equal(forbidden, 0, '停用时不可再调用密钥接口')
    assert.deepEqual(data, before)
  }
  return { backups, disable, current, data, open, reload, secrets, settings, writes }
}

test('停用时用缓存恢复自定义和空命令，重新启用时只清理已还原的备份', async () => {
  const { backups, settings, current, disable, data, writes, reload, open } = fixture()
  await configure(settings, backups, command, 'both')
  await configure(settings, backups, command.replace('临时', '新'), 'both')
  await disable()
  assert.deepEqual(current, original)
  assert.equal(writes.length, 2)
  assert.equal(data.size, 2)
  assert.deepEqual(await reload().load(open), {})
  assert.equal(data.size, 0)
  assert.equal(writes.length, 2)
})

test('重载插件保留已配置的入口，新的工作线程也能在停用时还原', async () => {
  const { backups, settings, current, disable, writes, reload, open } = fixture()
  await configure(settings, backups, command, 'both')
  writes.length = 0
  const next = reload()
  assert.deepEqual(await next.load(open), managed)
  assert.deepEqual(current, { codex: command, antigravity: agyCommand })
  assert.deepEqual(writes, [])
  await disable(next)
  assert.deepEqual(current, original)
})

test('手改一个入口后只恢复另一个，状态不包含私有命令，冲突备份仍能手动恢复', async () => {
  const { backups, settings, current, disable, writes, reload, open, data } = fixture()
  await configure(settings, backups, command, 'both')
  const manual = 'manual --private ' + marker
  current.codex = manual
  await disable()
  assert.deepEqual(writes, ['antigravity'])
  assert.deepEqual(current, { ...original, codex: manual })
  const next = reload()
  assert.deepEqual(await next.load(open), { codex: 'changed' })
  assert.equal(data.size, 1)
  assert.equal(current.codex, manual)
  current.codex = command
  await restoreCommand(settings, next, 'codex')
  assert.deepEqual(current, original)
  assert.equal(data.size, 0)
})

test('从未备份或已经手动恢复的入口，即使再次匹配启动器也不能在停用时覆盖', async () => {
  const { backups, settings, current, disable, writes, data } = fixture({ ...original, codex: command })
  await configure(settings, backups, command, 'both')
  await restoreCommand(settings, backups, 'antigravity')
  current.antigravity = agyCommand
  await disable()
  assert.deepEqual(writes, [])
  assert.deepEqual(current, { codex: command, antigravity: agyCommand })
  assert.equal(data.size, 0)
})

test('停用时首项写入失败仍恢复另一项，出错项可以重载后重试', async () => {
  const { backups, settings, current, disable, writes, reload, open } = fixture()
  await configure(settings, backups, command, 'both')
  const write = settings.write
  settings.write = async (agent, value) => {
    if (agent === 'codex') throw Error(marker)
    await write(agent, value)
  }
  await disable()
  assert.deepEqual(writes, ['antigravity'])
  assert.deepEqual(current, { ...original, codex: command })
  settings.write = write
  const next = reload()
  assert.deepEqual(await next.load(open), { codex: 'managed' })
  await disable(next)
  assert.deepEqual(current, original)
})

test('停用时读不到本机设置就跳过写入，保留所有备份且不暴露含私有参数的错误', async () => {
  const { backups, settings, current, disable, writes, data } = fixture()
  await configure(settings, backups, command, 'both')
  settings.read = async () => {
    throw Error(marker)
  }
  await disable()
  assert.deepEqual(writes, [])
  assert.deepEqual(current, { codex: command, antigravity: agyCommand })
  assert.equal(data.size, 2)
})

test('一条备份损坏时仍加载另一条，错误和序列化结果不带出原命令', async () => {
  const { backups, settings, current, disable, writes, reload, open, data } = fixture()
  await configure(settings, backups, command, 'both')
  const broken = '{' + marker
  data.set('bridge-command-codex', broken)
  const next = reload()
  await assert.rejects(next.load(open), (error) => {
    assert.ok(error instanceof Error && error.message && !error.message.includes(marker))
    return true
  })
  assert.ok(!JSON.stringify(next).includes(marker))
  await disable(next)
  assert.deepEqual(writes, ['antigravity'])
  assert.deepEqual(current, { ...original, codex: command })
  assert.equal(data.get('bridge-command-codex'), broken)
})

test('批量更新失败回滚后，停用时使用上一次成功配置的缓存', async () => {
  const { backups, settings, current, disable, writes } = fixture()
  await configure(settings, backups, command, 'codex')
  const write = settings.write
  settings.write = async (agent, value) => {
    if (agent === 'antigravity') throw Error(marker)
    await write(agent, value)
  }
  await assert.rejects(configure(settings, backups, command.replace('临时', '新'), 'both'))
  assert.deepEqual(current, { ...original, codex: command })
  settings.write = write
  await disable()
  assert.deepEqual(writes, ['codex'])
  assert.deepEqual(current, original)
})

test('无一键配置备份时无需打开本机设置，也不能读取其他密钥', async () => {
  const { backups, open, data } = fixture()
  let opened = 0
  const count = () => {
    opened++
    return open()
  }
  data.set('pair', marker)
  await assert.rejects(backups.get('pair'))
  await assert.rejects(backups.set('pair', ''))
  await assert.rejects(backups.delete('pair'))
  assert.deepEqual(await backups.load(count), {})
  assert.equal(backups.pending, false)
  await backups.onDisable(count)
  assert.equal(opened, 0)
  assert.equal(data.get('pair'), marker)
})

function pluginCopy(t: TestContext) {
  const base = mkdtempSync(resolve(tmpdir(), 'device-bridge-disable-'))
  const hash = 'a'.repeat(64)
  const pluginDir = resolve(base, hash)
  const pointer = resolve(base, 'current')
  mkdirSync(pluginDir)
  t.after(() => {
    rmSync(pointer, { force: true })
    rmdirSync(pluginDir)
    rmdirSync(base)
  })
  const pointTo = (id: string) => writeFileSync(pointer, id + '\n', 'utf8')
  return { hash, pluginDir, pointTo }
}

async function revoked() {
  throw Object.assign(Error(marker), { code: 'consent_required' })
}

test('同一安装包仅在 Orca 明确收回授权时判为停用，正常重载保留设置', async (t) => {
  const { pluginDir, hash, pointTo } = pluginCopy(t)
  pointTo(hash)
  assert.equal(await disabledByOrca(async () => null, pluginDir), false)
  assert.equal(await disabledByOrca(revoked, pluginDir), true)
})

test('升级已切换 current 时，旧工作线程被收回授权也不能判为停用', async (t) => {
  const { pluginDir, pointTo } = pluginCopy(t)
  pointTo('b'.repeat(64))
  assert.equal(await disabledByOrca(revoked, pluginDir), false)
})

test('缺失、异常或不可信的安装标记不能触发恢复', async (t) => {
  const { pluginDir, hash, pointTo } = pluginCopy(t)
  assert.equal(await disabledByOrca(revoked, pluginDir), false)
  pointTo(hash + ' '.repeat(128))
  assert.equal(await disabledByOrca(revoked, pluginDir), false)
  pointTo('dev')
  assert.equal(await disabledByOrca(revoked, resolve(pluginDir, '..', 'dev')), false)
})

test('授权查询报错或无响应时及时跳过恢复', { timeout: 1800 }, async (t) => {
  const { pluginDir, hash, pointTo } = pluginCopy(t)
  pointTo(hash)
  const failure = async () => {
    throw Object.assign(Error('consent_required'), { code: 'unavailable' })
  }
  assert.equal(await disabledByOrca(failure, pluginDir), false)
  assert.equal(await disabledByOrca(() => new Promise(() => {}), pluginDir), false)
})

async function workClient(t: TestContext, auto = false) {
  const memory = fixture()
  const { data, settings, secrets, open, writes } = memory
  await configure(settings, secrets, command, 'both')
  writes.length = 0
  // 合成配对标记不含地址或凭据。开启自动重连时会在本地解析阶段失败，不建立网络连接。
  data.set('pair', marker)
  const savedAuto: boolean[] = []
  const work = new Controller(
    { binary: process.execPath, pluginDir: process.cwd() },
    {
      secrets,
      commandSettings: open,
      getPrefs: async () => ({ auto }),
      save: async (prefs) => {
        savedAuto.push(prefs.auto)
        assert.ok(!JSON.stringify(prefs).includes(marker))
      },
      projects: async () => [],
      focus: async () => null,
      notify: () => {}
    }
  )
  t.after(() => work.shutdown())
  await work.init('test')
  if (auto) {
    await new Promise<void>((done) => setImmediate(done))
    assert.equal(work.snapshot().client.status, 'offline')
    assert.deepEqual(writes, [], '临时离线不恢复任何命令')
  }
  assert.deepEqual(work.snapshot().nativeCommands, managed)
  return { ...memory, work, savedAuto }
}

for (const action of ['disconnect', 'forget'] as const) {
  const keep = action === 'disconnect'
  test((keep ? '手动断开保留配对' : '移除中心清除配对') + '，恢复两个命令并清理备份', async (t) => {
    const { work, current, data, savedAuto } = await workClient(t)
    const state = await work.act({ type: action })
    assert.equal(state.error, '')
    assert.equal(state.client.saved, keep)
    assert.deepEqual(state.nativeCommands ?? {}, {})
    assert.deepEqual(current, original)
    assert.deepEqual(data, keep ? new Map([['pair', marker]]) : new Map())
    assert.equal(savedAuto.at(-1), false)
  })
}

test('断开时发生手改冲突仍关闭自动重连、恢复其他入口并保留冲突备份', async (t) => {
  const { work, current, data, writes, savedAuto } = await workClient(t, true)
  const manual = 'manual --private ' + marker
  current.codex = manual
  const backup = data.get('bridge-command-codex')
  assert.ok(backup)
  const state = await work.act({ type: 'disconnect' })
  assert.ok(state.error)
  assert.ok(!JSON.stringify(state).includes(marker))
  assert.equal(savedAuto.at(-1), false)
  assert.deepEqual(writes, ['antigravity'])
  assert.deepEqual(current, { ...original, codex: manual })
  assert.deepEqual(state.nativeCommands, { codex: 'changed' })
  assert.deepEqual(
    data,
    new Map([
      ['bridge-command-codex', backup],
      ['pair', marker]
    ])
  )
})
