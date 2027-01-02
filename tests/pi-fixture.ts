// Pi Chat 与工作机控制器的公共夹具。只用隔离目录、内存命令和回环 TLS，不启动任何 CLI 或模型。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { connect } from 'node:tls'
import { Controller, type Services } from '../src/core/controller.ts'
import { Hub, type Link, type SecretStore } from '../src/core/transport.ts'
import type { Overrides } from '../src/native/orca-commands.ts'
import type { Action, Provider, State } from '../src/protocol.ts'

export type Packet = Record<string, any>
export type Route = { port: number; certificate: string; token: string }

export function memory(): SecretStore {
  const data = new Map<string, string>()
  return {
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value)
    },
    delete: async (key) => {
      data.delete(key)
    }
  }
}

export function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((ready) => (resolve = ready))
  return { promise, resolve }
}

// 使用与启动器相同的握手。不传参数时等同于 Orca 在 cwd 新建一个 Pi Chat。
export async function openPi(
  route: Route,
  args: string[] = ['--mode', 'rpc'],
  cwd = process.cwd(),
  agentDir?: string
) {
  const socket = connect({
    host: '127.0.0.1',
    port: route.port,
    ca: route.certificate,
    rejectUnauthorized: true
  })
  socket.on('error', () => {})
  await once(socket, 'secureConnect')
  const frames: Packet[] = []
  const waiting = new Set<() => void>()
  const wake = () => {
    for (const run of [...waiting]) run()
  }
  let accepted = false
  createInterface({ input: socket }).on('line', (line) => {
    if (accepted) frames.push(JSON.parse(line))
    else accepted = line === 'OK'
    wake()
  })
  socket.once('close', wake)
  const until = (ready: () => boolean) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (ready()) resolve()
        else if (socket.destroyed) reject(Error('Pi 连接已关闭'))
        else return
        waiting.delete(check)
      }
      waiting.add(check)
      check()
    })
  socket.write('pi ' + JSON.stringify({ args, cwd, agentDir }) + ' ' + route.token + '\n')
  await until(() => accepted)
  let id = 0
  async function rpc(type: string, fields: Packet = {}): Promise<Packet> {
    const key = String(++id)
    socket.write(JSON.stringify({ id: key, type, ...fields }) + '\n')
    const find = () => frames.find((f) => f.type === 'response' && f.id === key)
    await until(() => !!find())
    return find()!
  }
  // 发出消息并等这一轮结算，返回最后的回答。
  async function prompt(message: string): Promise<Packet> {
    const from = frames.length
    const reply = await rpc('prompt', { message })
    assert.equal(reply.success, true, reply.error)
    const rest = () => frames.slice(from)
    await until(() => rest().some((f) => f.type === 'agent_settled'))
    return rest().find((f) => f.type === 'message_end' && f.message.role === 'assistant')!.message
  }
  async function models(): Promise<{ provider: string; id: string; name: string }[]> {
    return (await rpc('get_available_models')).data.models
  }
  async function select(name: string) {
    const row = (await models()).find((m) => m.name === name)
    assert.ok(row, '列表中没有 ' + name)
    assert.equal((await rpc('set_model', { provider: row.provider, modelId: row.id })).success, true)
  }
  return { socket, frames, rpc, prompt, models, select, until }
}

type Options = {
  agents: Provider[]
  // 中心公布的会话上限。不填时等同于只支持一个会话的旧版中心。
  sessions?: number
  // 中心支持图片、恢复会话和子任务。
  chat?: boolean
  // 每次启动都返回新的中心会话，模拟不能恢复原会话。
  threads?: boolean
  // 返回 false 时由测试自行回复这条消息。
  onPrompt?: (packet: Packet, link: Link) => boolean
}

// 模拟中心的目录和模型响应，配对、执行器、工作区校验和 Pi 握手都使用实际实现。
export async function workstation(t: TestContext, options: Options) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-work-')))
  const project = (id: string) => {
    const path = join(root, id)
    mkdirSync(path)
    return { id, path, name: id }
  }
  const first = project('first')
  const second = project('second')
  const source = join(root, 'launcher')
  const directory = join(root, 'native')
  writeFileSync(source, 'fixture')
  const sockets: { destroy(): void }[] = []
  const received: Packet[] = []
  const failing = new Set<Provider>()
  let agents = options.agents
  const { sessions } = options
  const chat = options.chat ? 1 : undefined
  let forgets = true
  let pause: ((reply: () => void) => void) | undefined
  let pending = 0
  let maxPending = 0
  let link!: Link
  const hub = new Hub(
    memory(),
    () => {},
    (peer) => {
      link = peer
      const announce = () =>
        peer.send({
          kind: 'nativeFeatures',
          version: 1,
          sessions,
          chat,
          agents,
          agy: agents.includes('antigravity')
        })
      const timer = setTimeout(announce, 20)
      peer.onClose(() => {
        clearTimeout(timer)
        pending = 0
      })
      peer.onMessage((data) => {
        const packet = data as Packet
        const { kind, sid, model, fullAccess } = packet
        received.push(packet)
        if (kind === 'nativeModels') {
          const agent: Provider = packet.agy ? 'antigravity' : (packet.agent ?? 'codex')
          maxPending = Math.max(maxPending, ++pending)
          const reply = () => {
            pending--
            peer.send({
              kind,
              sid,
              ...(packet.agy ? { agy: true, version: '1.6.3' } : { agent: packet.agent }),
              ...(failing.has(agent)
                ? { error: '目录暂不可用' }
                : {
                    catalog: {
                      data: (agent === 'pi' ? ['team/same', 'team/next'] : ['same', 'next']).map(
                        (id) => ({
                          model: id
                        })
                      )
                    }
                  })
            })
          }
          if (pause) pause(reply)
          else setTimeout(reply, 5)
        }
        if (kind === 'forget') peer.send({ kind: 'forgotten', sid, done: forgets })
        const event = (value: Packet) => peer.send({ kind: 'event', sid, event: value })
        if (kind === 'start')
          event({
            type: 'ready',
            model,
            fullAccess,
            ...(options.threads && { thread: 'thread-' + received.length, resumed: false })
          })
        if (kind === 'prompt' && options.onPrompt?.(packet, peer) !== false)
          event({ type: 'complete', text: '合成响应' })
      })
    }
  )
  const original = { codex: 'my-codex --custom', antigravity: '', pi: '', cursor: 'my-cursor' }
  const commands: Overrides = { ...original }
  let stored: Parameters<Services['save']>[0] | undefined
  let focus: State['workspace'] = first
  let listed = [first, second]
  const secrets = memory()
  const services: Services = {
    secrets,
    getPrefs: async () => structuredClone(stored ?? {}),
    save: async (prefs) => {
      stored = structuredClone(prefs)
    },
    focus: async () => focus,
    projects: async () => listed,
    notify: () => {},
    commandSettings: () => ({
      read: async () => ({ ...commands }),
      write: async (agent, value) => {
        commands[agent] = value
      }
    }),
    nativeInstall: { directory, source, digest: createHash('sha256').update('fixture').digest('hex') }
  }
  const create = () => new Controller({ binary: process.execPath, pluginDir: root }, services)
  let work = create()
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await work.shutdown()
    await hub.stop()
    // 执行器退出前仍占用项目目录。
    await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 60 })
  })
  async function until(ready: (s: State) => boolean) {
    for (let i = 0; i < 600; i++) {
      const s = work.snapshot()
      if (ready(s)) return s
      await wait(10)
    }
    const { client, native, error } = work.snapshot()
    assert.fail(['等待超时', client.status, native.status, error].join(' '))
  }
  async function act(action: Action) {
    const s = await work.act(action)
    assert.equal(s.error, '', action.type + ' ' + s.error)
    return s
  }
  const armed = (...providers: Provider[]) =>
    until(
      (s) =>
        s.native.status === 'armed' &&
        !s.client.configuring &&
        (!providers.length ||
          (s.native.providers?.length === providers.length &&
            providers.every((id) => s.native.providers!.includes(id))))
    )
  const route = () => JSON.parse(readFileSync(join(directory, 'route.json'), 'utf8'))
  await hub.start('127.0.0.1', 0, '中心')
  await work.init('test')
  await act({ type: 'pair', name: '工作机', invitation: hub.invite().invitation })
  await until((s) => s.client.status === 'pending')
  await hub.decide(hub.pending()[0].id, true)
  await until((s) => s.client.agents?.length === agents.length && !s.client.configuring)
  return {
    get work() {
      return work
    },
    first,
    second,
    services,
    secrets,
    original,
    commands,
    received,
    failing,
    act,
    armed,
    until,
    route,
    link: () => link,
    stored: () => stored,
    prefs: (next: typeof stored) => {
      stored = next
    },
    of: (kind: string) => received.filter((p) => p.kind === kind),
    serial: () => assert.equal(maxPending, 1, '同一连接只能有一个目录请求'),
    // 中心能否删除保存的会话。
    forgetting(done: boolean) {
      forgets = done
    },
    // 改变 Orca 中的项目列表。
    list: (...next: typeof listed) => {
      listed = next
    },
    async pi({ launch, cwd = first.path }: { launch?: string[]; cwd?: string } = {}) {
      const chat = await openPi(route(), launch, cwd)
      sockets.push(chat.socket)
      return chat
    },
    // 权限改变时中心会重新公告，工作机据此重新同步。
    offer(...next: Provider[]) {
      agents = next
      link.send({
        kind: 'nativeFeatures',
        version: 1,
        sessions,
        agents,
        agy: agents.includes('antigravity')
      })
    },
    hold: () =>
      new Promise<() => void>((resolve) => {
        pause = (reply) => {
          pause = undefined
          resolve(reply)
        }
      }),
    async switchTo(next: State['workspace']) {
      focus = next
      await work.workspaceChanged(next?.id)
    },
    // 只改变宿主当前项目，不发送事件。
    focusOn(next: State['workspace']) {
      focus = next
    },
    async restart() {
      await work.shutdown()
      work = create()
      await work.init('test')
    }
  }
}
export type Workstation = Awaited<ReturnType<typeof workstation>>
