import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import type { SecretStore } from '../src/core/transport.ts'
import {
  CommandBackups,
  configureCommands,
  restoreCommand,
  savedCommands,
  syncCommands
} from '../src/native/command-setup.ts'
import { localCommands, type CommandSettings } from '../src/native/orca-commands.ts'
import type { NativeCommand } from '../src/protocol.ts'

const original = { codex: 'local-codex', antigravity: '', pi: '', cursor: 'local-cursor --test' }
const launcher = '"' + resolve('合成 启动器', 'orca-bridge') + '" --orca-'
const applied = {
  codex: launcher + 'workspace',
  antigravity: launcher + 'antigravity',
  pi: launcher + 'pi',
  cursor: launcher + 'cursor'
}
const all: NativeCommand[] = ['pi', 'cursor', 'codex', 'antigravity']

function fixture() {
  const current = { ...original }
  const data = new Map<string, string>()
  const secrets: SecretStore = {
    get: async (k) => data.get(k) ?? null,
    set: async (k, v) => {
      data.set(k, v)
    },
    delete: async (k) => {
      data.delete(k)
    }
  }
  const writes: NativeCommand[] = []
  const settings: CommandSettings = {
    read: async () => ({ ...current }),
    write: async (agent, value) => {
      writes.push(agent)
      current[agent] = value
    }
  }
  const backups = new CommandBackups(secrets)
  const sync = (agents: NativeCommand[]) => syncCommands(settings, backups, applied.codex, agents)
  return { current, data, secrets, writes, settings, backups, sync }
}

test('指定列表只配置获准的入口，旧版 both 仍只含 Codex 和 Antigravity', async () => {
  const { current, writes, settings, backups } = fixture()
  const two = { pi: 'managed', cursor: 'managed' }
  assert.deepEqual(await configureCommands(settings, backups, applied.codex, ['pi', 'cursor']), two)
  assert.deepEqual(current, { ...original, pi: applied.pi, cursor: applied.cursor })
  assert.deepEqual(await configureCommands(settings, backups, applied.codex, 'cursor'), {
    cursor: 'managed'
  })
  assert.deepEqual(writes, ['pi', 'cursor'])
  await restoreCommand(settings, backups, 'cursor')
  await restoreCommand(settings, backups, 'pi')
  assert.deepEqual(current, original)
  await configureCommands(settings, backups, applied.codex, 'both')
  assert.deepEqual(current, { ...original, codex: applied.codex, antigravity: applied.antigravity })
})

test('自动同步可替换授权集合，恢复被撤销入口，尊重原来就匹配且没有备份的命令', async () => {
  const { current, writes, sync, backups, data } = fixture()
  current.pi = applied.pi
  assert.deepEqual(await sync(['pi', 'cursor']), { pi: 'existing', cursor: 'managed' })
  assert.deepEqual(await savedCommands(backups), { cursor: 'managed' })
  assert.deepEqual(await sync(['pi', 'codex']), { pi: 'existing', codex: 'managed' })
  assert.equal(current.cursor, original.cursor)
  assert.deepEqual(await sync([]), {})
  assert.deepEqual(current, { ...original, pi: applied.pi })
  assert.deepEqual(writes, ['cursor', 'cursor', 'codex', 'codex'])
  assert.equal(data.size, 0)
})

test('用户手改的入口无论是否仍获授权均保留新值和备份，不影响其他入口恢复或接入', async () => {
  const { current, settings, sync, data, backups } = fixture()
  await sync(['cursor', 'pi'])
  const saved = data.get('bridge-command-cursor')
  assert.ok(saved)
  current.cursor = 'manual --private TEST'
  assert.deepEqual(await sync(['cursor', 'antigravity']), { cursor: 'changed', antigravity: 'managed' })
  assert.equal(current.pi, original.pi)
  assert.deepEqual(await sync(['pi']), { cursor: 'changed', pi: 'managed' })
  assert.equal(await backups.onDisconnect(() => settings), false)
  assert.deepEqual(current, { ...original, cursor: 'manual --private TEST' })
  assert.deepEqual(data, new Map([['bridge-command-cursor', saved]]))
  current.cursor = applied.cursor
  await restoreCommand(settings, backups, 'cursor')
  assert.deepEqual(current, original)
})

test('断开时清理四项，停用时仅用缓存还原，重启后清理原值备份', async () => {
  const { current, settings, sync, secrets, backups, data } = fixture()
  await sync(all)
  assert.deepEqual(current, applied)
  assert.equal(await backups.onDisconnect(() => settings), true)
  assert.deepEqual(current, original)
  assert.equal(data.size, 0)
  await sync(all)
  const reloaded = new CommandBackups(secrets)
  assert.equal(Object.keys(await reloaded.load(() => settings)).length, 4)
  await reloaded.onDisable(() => settings)
  assert.deepEqual(current, original)
  assert.equal(data.size, 4)
  assert.deepEqual(await new CommandBackups(secrets).load(() => settings), {})
  assert.equal(data.size, 0)
})

test('同步时先恢复撤销项，新增入口中途失败只回滚新增项，未下发任何未知命令', async () => {
  const { current, settings, sync, writes, data } = fixture()
  await sync(['codex'])
  for (const invalid of [['pi', 'pi'], ['__proto__'], ['pi', 'unknown'], new Array(1)]) {
    await assert.rejects(sync(invalid as NativeCommand[]), /无效/)
  }
  assert.deepEqual(writes, ['codex'])
  const write = settings.write
  settings.write = async (agent, value) => {
    if (agent === 'cursor') throw Error('TEST-PRIVATE')
    await write(agent, value)
  }
  await assert.rejects(sync(['pi', 'cursor']), /无法确认 Orca/)
  assert.deepEqual(current, original)
  assert.deepEqual(writes, ['codex', 'codex', 'pi', 'pi'])
  assert.equal(data.size, 0)
})

// 自建临时管道模拟 Orca 读写协议，命令回显只送到测试内存，绝不接触真实宿主。
test('启动设置接口读取 Pi 和 Cursor，恢复空值时接受宿主删除键，保留其他智能体', async (t) => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-ipc-')))
  const runtimeId = randomUUID()
  const authToken = randomUUID()
  const pid = process.pid
  const windows = process.platform === 'win32'
  const suffix = pid + '-' + runtimeId.slice(0, 4)
  const endpoint = windows ? '\\\\.\\pipe\\orca-' + suffix : join(profile, 'o-' + suffix + '.sock')
  const transports = [{ kind: windows ? 'named-pipe' : 'unix', endpoint }]
  writeFileSync(
    join(profile, 'orca-runtime.json'),
    JSON.stringify({ runtimeId, authToken, pid, transports }),
    { mode: 0o600 }
  )
  const values: Record<string, string> = { cursor: original.cursor, other: 'unchanged' }
  const server = createServer((peer) => {
    createInterface({ input: peer }).once('line', (line) => {
      const { id, authToken: key, method, params } = JSON.parse(line)
      assert.equal(key, authToken)
      if (method === 'settings.mutateAgentLaunch') {
        assert.equal(params.type, 'command')
        assert.ok(['pi', 'cursor'].includes(params.agent))
        if (params.value) values[params.agent] = params.value
        else delete values[params.agent]
      } else assert.equal(method, 'settings.getAgentLaunch')
      const result = { settings: { agentCmdOverrides: values } }
      peer.end(JSON.stringify({ id, ok: true, _meta: { runtimeId }, result }) + '\n')
    })
  })
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
  })
  server.listen(endpoint)
  await once(server, 'listening')
  const settings = localCommands(profile)
  await assert.rejects(settings.write('pi', applied.pi))
  assert.deepEqual(await settings.read(true), {
    codex: '',
    antigravity: '',
    pi: '',
    cursor: original.cursor
  })
  await assert.rejects(settings.write('other' as NativeCommand, 'bad'))
  const { backups } = fixture()
  await syncCommands(settings, backups, applied.codex, ['pi', 'cursor'])
  assert.deepEqual(values, { pi: applied.pi, cursor: applied.cursor, other: 'unchanged' })
  assert.equal(await backups.onDisconnect(() => settings), true)
  assert.deepEqual(values, { cursor: original.cursor, other: 'unchanged' })
})
