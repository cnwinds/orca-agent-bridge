import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Markdown,
  plugin,
  Progress,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { Action, Message, Remember, State, Device, Provider, ExtraAgent } from './protocol'

const current = atom<State | null>(null)
const waiting = atom(false)
const failure = atom('')
const page = atom('work')
const deviceName = atom<string | null>(null)
const address = atom('')
const resumeHost = atom<boolean | null>(null)
const port = atom<string | null>(null)
const model = atom('')
const nativeWindow = atom(true)
const manualSetup = atom(false)
const extraWindow = atom<ExtraAgent | ''>('')
const showCommand = atom(false)
const remember = atom<Remember>('once')
const showUpdates = atom(false)
const fullAccess = atom(false)
const consent = atom('')
const confirm = atom('')
const revoking = atom(false)

// 配对、会话草稿和审批状态只存在当前面板内，均不存入插件或工作区偏好。
const invitation = atom('')
const revealed = atom('')
const draft = atom('')
const historyPage = atom<number | null>(null)
const inputLimit = 12000

function resetAccess() {
  set(remember, 'once')
  set(fullAccess, false)
  set(consent, '')
}

function receive(state: State, force = false) {
  const old = read(current)
  if (!force && old && state.rev < old.rev) return
  if (state.native.status !== 'idle') {
    set(nativeWindow, true)
    set(extraWindow, '')
    set(showCommand, false)
  } else if (
    state.client.status !== old?.client.status ||
    state.client.host !== old?.client.host ||
    state.client.agents?.join() !== old?.client.agents?.join() ||
    state.workspace?.id !== old?.workspace?.id
  ) {
    set(showCommand, false)
  }
  if (state.client.status !== 'online' || old?.client.host !== state.client.host) set(showUpdates, false)
  if (
    state.client.status !== 'online' ||
    old?.client.host !== state.client.host ||
    old?.client.agents?.join() !== state.client.agents?.join() ||
    old?.native.command !== state.native.command ||
    old?.nativeCommands?.codex !== state.nativeCommands?.codex ||
    old?.nativeCommands?.antigravity !== state.nativeCommands?.antigravity
  ) {
    set(manualSetup, false)
    resetAccess()
  }
  if (
    state.client.status !== 'online' ||
    old?.client.host !== state.client.host ||
    old?.client.agents?.join() !== state.client.agents?.join() ||
    old?.client.catalog?.agent !== state.client.catalog?.agent ||
    (read(model) && !state.client.catalog?.models.includes(read(model)))
  ) {
    set(model, '')
    set(consent, '')
  }
  if (
    old?.updates.status !== state.updates.status &&
    (state.updates.status === 'ready' || state.updates.status === 'error')
  )
    set(showUpdates, true)
  if (old?.host.running && !state.host.running) set(resumeHost, null)
  const edit = read(editing)
  if (edit) {
    const device = state.host.devices.find((d) => d.id === edit.id)
    const previous = old?.host.devices.find((d) => d.id === edit.id)
    if (!state.host.running || !device) set(editing, null)
    else if (JSON.stringify(previous?.access[edit.agent]) !== JSON.stringify(device.access[edit.agent]))
      editDevice(device, edit.agent)
  }
  if (
    !old &&
    (state.host.running || (state.host.autoStart && !state.client.saved)) &&
    state.client.status !== 'online'
  )
    set(page, 'host')
  if (state.chat.status !== 'idle' && state.native.status === 'idle') set(nativeWindow, false)
  if (state.client.status !== 'idle' || state.client.saved) set(invitation, '')
  if (state.host.invitation !== read(revealed) || state.host.pending.length) set(revealed, '')
  if (state.chat.status === 'idle' || state.chat.path !== old?.chat.path) {
    set(draft, '')
    set(historyPage, null)
  }
  if (
    state.native.status !== 'idle' ||
    old?.native.status !== 'idle' ||
    old?.native.command !== state.native.command ||
    old?.native.blocked !== state.native.blocked ||
    old?.nativeCommands?.codex !== state.nativeCommands?.codex ||
    old?.nativeCommands?.antigravity !== state.nativeCommands?.antigravity ||
    state.chat.status !== 'idle' ||
    old?.chat.status !== 'idle' ||
    state.client.status !== 'online' ||
    old?.client.status !== 'online' ||
    old?.workspace?.id !== state.workspace?.id ||
    old?.workspace?.path !== state.workspace?.path ||
    old?.client.host !== state.client.host
  )
    resetAccess()
  if (
    old &&
    (state.client.status !== old.client.status ||
      state.host.running !== old.host.running ||
      state.chat.path !== old.chat.path)
  )
    set(confirm, '')
  set(current, state)
}

function report(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error)
  set(failure, detail.slice(0, 800) || '暂时无法连接插件。请刷新重试。')
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('bridge.changed', receive))
  void plugin
    .request('bridge.state')
    .then((state) => {
      if (!ctx.signal.aborted) receive(state)
    })
    .catch((error: unknown) => {
      if (!ctx.signal.aborted) report(error)
    })
}

async function act(action: Action) {
  // 撤销不需要等待发送或刷新请求返回，旧请求的状态仍由 rev 过滤。
  const currentState = read(current)
  const revoke =
    action.type === 'stopChat' &&
    currentState &&
    (currentState.chat.fullAccess || currentState.native.status !== 'idle')
  if (read(revoking) || (!revoke && read(waiting))) return
  if (action.type === 'configureCommands' || action.type === 'restoreCommand') resetAccess()
  const pending = revoke ? revoking : waiting
  set(pending, true)
  set(failure, '')
  set(confirm, '')
  try {
    const before = read(current)
    const state = await plugin.request('bridge.act', action)
    // Worker 重启后序号可能从零开始，手动刷新可接受没有更新事件打断的快照。
    receive(state, action.type === 'refresh' && before === read(current))
    if (action.type === 'configureCommands') set(showCommand, !!state.error)
    if (action.type === 'restoreCommand' || action.type === 'prepareNative') set(showCommand, true)
    if (!state.error) {
      if (action.type === 'send') {
        set(historyPage, null)
        if (read(draft).trim() === action.text) set(draft, '')
      }
      if (action.type === 'invite' && state.host.invitation) set(revealed, state.host.invitation)
    }
  } catch (error) {
    report(error)
  } finally {
    if (action.type === 'armNative' || (action.type === 'startChat' && action.fullAccess)) resetAccess()
    set(pending, false)
  }
}

function confirmAction(key: string, title: string, impact: string, action: Action) {
  if (read(confirm) === key) {
    return (
      <Callout tone="warning" title={title + '？'}>
        <Text size="sm">{impact}</Text>
        <Row wrap>
          <Button size="sm" tone="danger" disabled={read(waiting)} onPress={() => act(action)}>
            {'确认' + title}
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set(confirm, '')}>
            取消
          </Button>
        </Row>
      </Callout>
    )
  }
  return (
    <Button
      size="sm"
      variant="ghost"
      tone="danger"
      disabled={read(waiting)}
      onPress={() => set(confirm, key)}
    >
      {title}
    </Button>
  )
}

function localName(s: State) {
  return read(deviceName) ?? s.name
}

function nameInput(s: State) {
  return (
    <Input
      label="本机名称"
      placeholder="便于在另一台电脑上辨认"
      maxLength={40}
      value={localName(s)}
      disabled={read(waiting)}
      onChange={(v) => set(deviceName, v)}
    />
  )
}

function downloadSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB'
}

function preparation(s: State) {
  const { status, received, total, message } = s.runtime
  if (status === 'error') {
    return (
      <Callout tone="danger" title="Codex CLI 准备失败" icon="error">
        <Text size="sm">{message.slice(0, 800) || '请检查网络连接后重试。'}</Text>
        <Button
          size="sm"
          icon="refresh"
          disabled={read(waiting)}
          onPress={() => act({ type: 'retryRuntime' })}
        >
          重试
        </Button>
      </Callout>
    )
  }
  if (status === 'downloading') {
    // 服务端未提供总长度时，只展示已接收的大小，让进度条保持不定状态。
    const percent = total > 0 ? Math.min(100, Math.floor((received / total) * 100)) : undefined
    return (
      <Box background="muted" radius="sm" padding="sm" gap="xs">
        <Row justify="between" wrap>
          <Text size="sm" weight="medium">
            正在下载 Codex CLI
          </Text>
          {percent !== undefined && <Text size="sm">{percent + '%'}</Text>}
        </Row>
        <Progress label="Codex CLI 下载进度" labelHidden value={percent} />
        <Text muted size="xs">
          {'已下载 ' + downloadSize(received) + (total > 0 ? ' / ' + downloadSize(total) : '')}
        </Text>
      </Box>
    )
  }
  return (
    <Spinner label={message || (status === 'verifying' ? '正在校验 Codex CLI' : '正在检查 Codex CLI')} />
  )
}

function runtimeVersion(s: State) {
  const source =
    s.runtime.source === 'managed' ? '插件专用' : s.runtime.source === 'system' ? '系统安装' : ''
  const version = s.version.replace(/^codex[- ]cli\s+/i, '')
  return (
    <Row gap="xs" wrap>
      <Badge tone="success">已就绪</Badge>
      <Text size="xs" muted>
        {'Codex CLI ' + version + (source ? ' · ' + source : '')}
      </Text>
    </Row>
  )
}

function pair(s: State) {
  const text = read(invitation).trim()
  const name = localName(s).trim()
  return (
    <Stack gap="md">
      <Card title="连接个人中心">
        <Stack gap="sm">
          <Text size="sm" muted>
            先在已登录 Codex 的电脑上打开「作为中心」，或从服务器终端生成邀请，再粘贴到这里。
          </Text>
          {nameInput(s)}
          <Input
            type="password"
            maxLength={1024}
            label="一次性邀请"
            placeholder="粘贴中心生成的完整邀请"
            value={read(invitation)}
            onChange={(v) => set(invitation, v)}
            disabled={read(waiting)}
          />
          <Button
            icon="link"
            tone="accent"
            disabled={s.runtime.status !== 'ready' || !text || !name || read(waiting)}
            onPress={() => act({ type: 'pair', invitation: text, name })}
          >
            申请配对
          </Button>
        </Stack>
      </Card>
      <Text size="xs" muted>
        工作电脑无需登录 Codex。请只与本人控制的设备配对。
      </Text>
    </Stack>
  )
}

function connected(s: State) {
  const online = s.client.status === 'online'
  const pending = s.client.status === 'pending'
  const connecting = s.client.status === 'connecting'
  return (
    <Stack gap="xs">
      <Row justify="between" wrap gap="xs">
        <Text weight="semibold">{s.client.host || '个人中心'}</Text>
        <Badge tone={online ? 'success' : pending ? 'warning' : 'neutral'}>
          {online ? '已连接' : pending ? '待确认' : connecting ? '连接中' : '已断开'}
        </Badge>
        {!(online && s.chat.status !== 'idle') &&
          (online || pending || connecting ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={read(waiting)}
              onPress={() => act({ type: 'disconnect' })}
            >
              {online ? '断开连接' : '取消连接'}
            </Button>
          ) : (
            <Button
              icon="link"
              size="sm"
              tone="accent"
              disabled={s.runtime.status !== 'ready' || read(waiting)}
              onPress={() => act({ type: 'reconnect' })}
            >
              重新连接
            </Button>
          ))}
      </Row>
      {pending && (
        <Callout title="核对两台设备上的号码" tone="accent" icon="link">
          <Heading>{s.client.code}</Heading>
          <Text size="sm">请在中心核对本机名称和号码，完全一致后再批准。</Text>
        </Callout>
      )}
      {connecting && <Spinner label="正在连接中心" />}
    </Stack>
  )
}

function nativeProtection(s: State) {
  const path = s.native.blocked
  if (!path) return null
  return (
    <Callout tone="warning" icon="warning" title="已暂停此项目的本地 Codex">
      <Stack gap="xs">
        <Text size="sm">
          <Code>{path}</Code>
        </Text>
        <Text size="sm">会话异常断开或授权超时。此项目的新原生 Chat 暂不使用本地 Codex。</Text>
        <Text size="sm">
          连接中心后可在原项目重新授权。为其他项目授权前，请先恢复此项目的本地 Codex。
        </Text>
        <Button
          variant="outline"
          disabled={read(waiting) || read(revoking)}
          onPress={() => act({ type: 'restoreNativeLocal' })}
        >
          恢复此项目的本地 Codex
        </Button>
      </Stack>
    </Callout>
  )
}

// 启动命令属于这台工作机。即使移除中心或失去服务授权，也能单独还原。
function nativeCommandStatus(s: State) {
  const commands = s.nativeCommands
  if (!commands?.codex && !commands?.antigravity) return null
  return (
    <Stack gap="xs">
      {(['codex', 'antigravity'] as const).map((target) => {
        const status = commands[target]
        if (!status) return null
        const label = agentNames[target] + ' Command'
        return (
          <Row key={target} wrap justify="between" gap="xs">
            <Text size="xs" muted>
              {label +
                (status === 'managed'
                  ? ' · 已备份原值'
                  : status === 'changed'
                    ? ' · 已手动更改，保留备份'
                    : ' · 已配置，无原值备份')}
            </Text>
            {status !== 'existing' && (
              <Button
                size="sm"
                variant="outline"
                disabled={read(waiting) || read(revoking) || s.updates.status === 'installing'}
                onPress={() => act({ type: 'restoreCommand', target })}
              >
                {'恢复 ' + label}
              </Button>
            )}
          </Row>
        )
      })}
    </Stack>
  )
}

type Target = 'codex' | 'antigravity' | 'both'

function targetFor(agents?: Provider[]): Target | undefined {
  if (!agents?.length) return
  if (!agents.includes('antigravity')) return 'codex'
  return agents.length === 1 ? 'antigravity' : 'both'
}

function configured(s: State, target: Target) {
  const matches = (agent: 'codex' | 'antigravity') =>
    s.nativeCommands?.[agent] === 'managed' || s.nativeCommands?.[agent] === 'existing'
  return (
    !!s.native.command &&
    (read(manualSetup) ||
      (target === 'both' ? matches('codex') && matches('antigravity') : matches(target)))
  )
}

function setupButton(s: State, target: Target, primary: boolean) {
  return (
    <Button
      icon="settings"
      size={primary ? 'md' : 'sm'}
      tone={primary ? 'accent' : 'neutral'}
      disabled={read(waiting) || s.runtime.status !== 'ready' || s.updates.status === 'installing'}
      onPress={() => act({ type: 'configureCommands', target })}
    >
      一键配置
    </Button>
  )
}

// 命令与设备绑定。离线、中心撤权和移除配对后仍可手动恢复。
function commandDetails(s: State) {
  const removable = s.client.saved && (s.client.status === 'online' || s.client.status === 'offline')
  const target =
    (read(nativeWindow) || s.client.agents?.every((a) => a === 'antigravity')) &&
    s.workspace &&
    s.client.status === 'online'
      ? targetFor(s.client.agents)
      : undefined
  const both = target === 'both'
  const agy = both || target === 'antigravity'
  const provider = agy ? 'Antigravity' : 'Codex'
  const open = read(showCommand)
  return (
    <Collapsible title="高级设置" open={open} onChange={(v) => set(showCommand, v)}>
      {open && (
        <Stack gap="xs">
          {target && configured(s, target) && setupButton(s, target, false)}
          {nativeCommandStatus(s)}
          {(target || s.nativeCommands?.codex || s.nativeCommands?.antigravity) && (
            <Text size="xs" muted>
              停用插件或手动断开中心时自动恢复已备份的设置。手动改过的命令会保留。手动配置前请记下原值。
            </Text>
          )}
          {target &&
            (!s.native.command ? (
              <Button
                size="sm"
                variant="outline"
                disabled={
                  read(waiting) || s.runtime.status !== 'ready' || s.updates.status === 'installing'
                }
                onPress={() => act({ type: 'prepareNative' })}
              >
                准备启动器
              </Button>
            ) : (
              <Stack gap="xs">
                <Text size="sm">
                  {both
                    ? '在「设置 → Agents」中分别填写两个服务的 Command。'
                    : '将下方整行命令复制到「设置 → Agents → ' + provider + ' → Command」。'}
                </Text>
                {both && <Input label="Codex Command" value={s.native.command} />}
                <Input
                  label={provider + ' Command'}
                  value={
                    agy
                      ? s.native.command.replace(/ --orca-workspace$/, ' --orca-antigravity')
                      : s.native.command
                  }
                />
                {(!agy || both) && (
                  <Text size="xs" muted>
                    从 0.4.0 升级需重新复制，保留末尾的 --orca-workspace 参数。
                  </Text>
                )}
                {agy && (
                  <Text size="xs" muted>
                    保留末尾的 --orca-antigravity，登录方式选个人 Google 账号。使用本机 Antigravity
                    前请恢复原值。
                  </Text>
                )}
                {!configured(s, target) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onPress={() => {
                      resetAccess()
                      set(manualSetup, true)
                      set(showCommand, false)
                    }}
                  >
                    已手动配置，继续
                  </Button>
                )}
              </Stack>
            ))}
          {s.runtime.status === 'ready' && runtimeVersion(s)}
          {removable && confirmAction('forget', '移除中心', '移除后需重新配对。', { type: 'forget' })}
        </Stack>
      )}
    </Collapsible>
  )
}

function routeHint(agents: Provider[]) {
  const shared = agents.filter((a) => a !== 'antigravity')
  const agy = agents.includes('antigravity')
  const labels = shared.map((a) => agentNames[a]).join('、')
  if (!shared.length) return '在 Antigravity Chat 中选择模型。'
  if (labels === 'Codex')
    return agy ? '在 Codex 或 Antigravity Chat 中选择模型。' : '在 Codex Chat 中选择模型。'
  return '在 Codex Chat 中选 ' + labels + (agy ? '，或在 Antigravity Chat 中选模型。' : ' 的模型。')
}

function switchWindow(native: boolean) {
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled={read(waiting)}
      onPress={() => {
        resetAccess()
        set(model, '')
        set(nativeWindow, !native)
        set(showCommand, false)
      }}
    >
      {native ? '使用侧栏对话' : '返回原生 Chat'}
    </Button>
  )
}

function newChat(s: State) {
  const w = s.workspace
  if (!w)
    return (
      <EmptyState
        icon="folder"
        title="还没有可用的本机工作区"
        description="请在 Orca 打开本机项目，再刷新此面板。"
      />
    )
  const full = read(fullAccess)
  const host = s.client.host
  const offered = s.client.agents
  const providers = [...(offered ?? [])]
  const target = targetFor(offered)
  const options = providers
    .filter((a) => a !== 'antigravity')
    .map((value) => ({ value, label: agentNames[value] }))
  const native = read(nativeWindow) || !options.length
  const selected = read(extraWindow) || 'codex'
  const value = options.find((o) => o.value === selected)?.value ?? options[0]?.value
  const agent = value === 'cursor' || value === 'pi' ? value : undefined
  const source = agent ?? 'codex'
  const list = !native && s.client.catalog?.agent === source ? s.client.catalog.models : undefined
  const ready = native ? !!target && configured(s, target) : !!value
  const choice = native ? read(remember) : 'once'
  const keeps = choice !== 'once'
  const blockedElsewhere = native && !!s.native.blocked && s.native.blocked !== w.path
  const chosen = list?.includes(read(model)) ? read(model) : ''
  // 原生会话由稍后启动的进程接入。切换窗口、模型或启动命令时需要重新确认。
  const scope = JSON.stringify([
    host,
    w.id,
    w.path,
    full,
    value,
    chosen,
    native ? [s.native.command, choice, providers] : null
  ])
  const confirmation = !native || full || keeps
  const agreed = !confirmation || read(consent) === scope
  const canStart =
    ready &&
    s.runtime.status === 'ready' &&
    agreed &&
    (!(full || native) || !!host.trim()) &&
    !blockedElsewhere &&
    (!native || !!s.native.command)
  return (
    <Stack gap="sm">
      <Box background="muted" radius="sm" padding="sm" gap="xs">
        <Text weight="medium">{'本机项目 · ' + w.name}</Text>
        <Text size="sm">
          <Code>{w.path}</Code>
        </Text>
      </Box>
      {!offered && (
        <Text size="sm" muted>
          正在获取中心授权…
        </Text>
      )}
      {offered && !target && (
        <Callout title="暂无可用智能体">
          <Text size="sm">请在中心的「设备权限」里为这台工作机授权。</Text>
        </Callout>
      )}
      {native && target && !ready && (
        <Stack gap="xs">
          {setupButton(s, target, true)}
          <Text size="xs" muted>
            {target === 'codex'
              ? '配置原生 Chat 会影响本机其他项目。'
              : '配置会影响其他项目和本机 Antigravity。'}
            停用插件或手动断开时恢复已备份的设置。
          </Text>
        </Stack>
      )}
      {ready && (
        <Stack gap="sm">
          {native ? (
            <Text size="sm">{routeHint(providers)}</Text>
          ) : (
            <Stack gap="xs">
              <Select
                label="智能体"
                value={value}
                options={options}
                disabled={read(waiting)}
                onChange={(v) => {
                  resetAccess()
                  set(model, '')
                  set(extraWindow, v === 'cursor' || v === 'pi' ? v : '')
                }}
              />
              <Button
                size="sm"
                disabled={read(waiting)}
                onPress={() => act({ type: 'workModels', agent: source })}
              >
                {list ? '刷新可用模型' : '从中心选择模型'}
              </Button>
              {list && (
                <Select
                  label="获准模型"
                  value={chosen || 'bridge-default'}
                  options={[
                    { value: 'bridge-default', label: '使用获准的默认模型' },
                    ...list.map((id) => ({ value: id, label: id }))
                  ]}
                  disabled={read(waiting)}
                  onChange={(v) => {
                    set(consent, '')
                    set(model, v === 'bridge-default' ? '' : v)
                  }}
                />
              )}
            </Stack>
          )}
          {native && (
            <Select
              label="授权范围"
              value={choice}
              options={[
                { value: 'once', label: '仅下一次会话' },
                { value: 'project', label: '记住此项目' },
                { value: 'all', label: '此中心的所有本机项目' }
              ]}
              disabled={read(waiting)}
              onChange={(value) => {
                if (value !== 'once' && value !== 'project' && value !== 'all') return
                set(consent, '')
                set(remember, value)
              }}
            />
          )}
          <RadioGroup
            label={keeps ? '自动接入权限' : '本次会话权限'}
            orientation="horizontal"
            value={full ? 'full' : 'review'}
            options={[
              { value: 'review', label: '逐次审批' },
              { value: 'full', label: '完全访问', disabled: !host.trim() }
            ]}
            disabled={read(waiting)}
            onChange={(value) => {
              set(consent, '')
              set(fullAccess, value === 'full')
            }}
          />
          {native && !confirmation && (
            <Text size="xs" muted>
              中心会收到对话和必要的文件片段。本机操作需逐次审批。
            </Text>
          )}
          {full && (
            <Callout title={'授权给「' + host + '」'} tone="warning" icon="terminal">
              <Text size="sm">
                中心会收到会话内容，可用你当前的系统用户权限执行命令、读写或删除项目外的文件、联网传输数据，无需逐次审批。
              </Text>
            </Callout>
          )}
          {confirmation && (
            <Checkbox
              key={choice + (full ? 'full' : 'review')}
              label={
                keeps
                  ? full
                    ? '我同意自动授予完全访问'
                    : '我同意自动接入并逐次审批'
                  : full
                    ? '我同意本次会话完全访问本机'
                    : '允许此会话使用上方目录'
              }
              description={
                keeps
                  ? '「' +
                    host +
                    '」将自动接入' +
                    (choice === 'all' ? '所有本机项目，包括以后新建的项目。' : '此项目的新会话。') +
                    '重连或重启后仍有效，直到手动关闭。' +
                    (full ? '' : '中心会收到会话内容和必要的文件片段。')
                  : full
                    ? '仅本次有效。结束会话、切换项目或断线后自动失效。'
                    : '已连接的中心会收到会话内容和必要的文件片段。本机命令逐次审批。'
              }
              checked={agreed}
              disabled={read(waiting) || blockedElsewhere}
              onChange={(v) => set(consent, v ? scope : '')}
            />
          )}
          <Button
            tone={full ? 'danger' : 'accent'}
            icon="add"
            disabled={!canStart || read(waiting)}
            onPress={() => {
              if (!canStart || (confirmation && read(consent) !== scope)) return
              if (native)
                return act({
                  type: 'armNative',
                  providers,
                  workspaceId: w.id,
                  workspacePath: w.path,
                  model: '',
                  fullAccess: full,
                  ...(keeps ? { remember: choice } : {}),
                  host
                })
              return act({
                type: 'startChat',
                ...(agent ? { agent } : {}),
                workspaceId: w.id,
                workspacePath: w.path,
                model: chosen,
                ...(full ? { fullAccess: true, host } : {})
              })
            }}
          >
            {keeps
              ? '开启自动授权'
              : native
                ? '授权下一次原生会话'
                : full
                  ? '以完全访问新建会话'
                  : '新建会话'}
          </Button>
        </Stack>
      )}
      {!!options.length && switchWindow(native)}
    </Stack>
  )
}

// 单个文本节点不能超过 Orca 限制。按段切分长输出，避免截断审批内容。
function parts(text: string): string[] {
  const lines: string[] = []
  while (text.length > 4000) {
    const nl = text.lastIndexOf('\n', 3999)
    const cut = nl > 2500 ? nl + 1 : /[\ud800-\udbff]/.test(text[3999]) ? 3999 : 4000
    lines.push(text.slice(0, cut))
    text = text.slice(cut)
  }
  lines.push(text)
  return lines
}

function message(m: Message, index: number) {
  if (m.role === 'tool')
    return (
      <Collapsible key={index} title="工具记录">
        <CodeView code={m.text} wrap maxHeight="sm" />
      </Collapsible>
    )
  if (m.role === 'info')
    return (
      <Text key={index} muted size="xs">
        {m.text}
      </Text>
    )
  const user = m.role === 'user'
  return (
    <Box
      key={index}
      radius="md"
      padding={user ? 'sm' : 'xs'}
      gap="xs"
      background={user ? 'muted' : 'none'}
    >
      <Text weight="semibold" tone={user ? 'neutral' : 'accent'} size="xs">
        {user ? '你' : 'Codex'}
      </Text>
      {user ? <Text size="sm">{m.text}</Text> : <Markdown content={m.text} />}
    </Box>
  )
}

// 翻页查看长会话。默认跟随最后一页，手动翻到旧消息后保持阅读位置。
function transcript(messages: Message[]) {
  if (!messages.length) return null
  const pages: Message[][] = [[]]
  let size = 0
  for (const m of messages) {
    for (const text of parts(m.text)) {
      if (size + text.length > 8000 || pages[pages.length - 1].length >= 12) {
        pages.push([])
        size = 0
      }
      pages[pages.length - 1].push({ role: m.role, text })
      size += text.length
    }
  }
  const last = pages.length - 1
  const n = Math.min(last, read(historyPage) ?? last)
  return (
    <Stack gap="xs">
      {last > 0 && (
        <Row justify="between" wrap>
          <Button size="sm" variant="ghost" disabled={n === 0} onPress={() => set(historyPage, n - 1)}>
            上一页
          </Button>
          <Text size="xs" muted>
            {n + 1} / {last + 1}
          </Text>
          <Button
            size="sm"
            variant="ghost"
            disabled={n === last}
            onPress={() => set(historyPage, n + 1 === last ? null : n + 1)}
          >
            下一页
          </Button>
          {n < last - 1 && (
            <Button size="sm" variant="outline" onPress={() => set(historyPage, null)}>
              回到最新
            </Button>
          )}
        </Row>
      )}
      <Box key={n} gap="sm" maxHeight={380} scroll="y">
        {pages[n].map(message)}
      </Box>
    </Stack>
  )
}

function approval(s: State) {
  const a = s.chat.approval
  if (!a) return null
  const safe =
    a.command.trim() &&
    a.cwd.trim() &&
    !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(
      a.command.replace(/\r\n/g, '\n') + a.cwd
    )
  return (
    <Callout
      tone="warning"
      title={a.kind === 'edit' ? '允许修改本机文件？' : '允许在本机执行此命令？'}
      icon={a.kind === 'edit' ? 'edit' : 'terminal'}
    >
      <Stack gap="sm">
        <Text size="sm">
          目录 <Code>{a.cwd}</Code>
        </Text>
        {parts(a.command).map((v, i) => (
          <CodeView key={i} code={v} wrap maxHeight="none" />
        ))}
        {a.reason && <Text size="sm">{a.reason.slice(0, 2000)}</Text>}
        {!safe ? (
          <Text tone="danger" size="sm">
            操作内容或路径为空或包含不可见控制字符，请拒绝此操作。
          </Text>
        ) : (
          <Text size="xs" muted>
            {a.kind === 'edit'
              ? '请核对完整改动。'
              : '命令可能读取项目外的文件，输出会发往中心。请核对完整命令。'}
            超时将自动拒绝。
          </Text>
        )}
        <Row wrap>
          <Button
            variant="outline"
            disabled={read(waiting)}
            onPress={() => act({ type: 'approve', id: a.id, accept: false })}
          >
            拒绝
          </Button>
          <Button
            tone="accent"
            disabled={
              !safe || read(waiting) || s.workspace?.path !== s.chat.path || s.client.status !== 'online'
            }
            onPress={() => act({ type: 'approve', id: a.id, accept: true })}
          >
            仅允许这一次
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

// 等待接入与使用中都保留跨页撤销入口，避免把尚未使用的一次授权误认为已开始执行。
function nativeNotice(s: State) {
  const { fullAccess, status, automatic } = s.native
  const armed = status === 'armed'
  const connecting = !armed && (s.chat.status === 'starting' || s.chat.status === 'idle')
  return (
    <Box border={fullAccess ? 'warning' : true} padding="sm" gap="xs" radius="md">
      <Row wrap justify="between">
        <Badge tone={fullAccess ? 'warning' : armed ? 'accent' : 'success'}>
          {armed ? '等待原生 Chat' : connecting ? '正在连接原生 Chat' : '原生 Chat 已接入'}
        </Badge>
        <Button
          size="sm"
          tone="danger"
          icon="stop"
          disabled={read(revoking)}
          onPress={() => act({ type: 'stopChat' })}
        >
          {read(revoking)
            ? '正在撤销…'
            : automatic
              ? '关闭自动授权'
              : armed
                ? '撤销原生授权'
                : fullAccess
                  ? '撤销完全访问'
                  : '结束原生会话'}
        </Button>
      </Row>
      <Text size="sm">
        {s.client.host +
          (s.native.providers && armed
            ? ''
            : s.native.both && armed
              ? ' · Codex / Antigravity'
              : s.native.agy
                ? ' · Antigravity'
                : s.native.agent
                  ? ' · ' + agentNames[s.native.agent]
                  : '') +
          ' · ' +
          (fullAccess ? '完全访问' : '逐次审批')}
      </Text>
      {armed && !automatic && s.native.expires > 0 && (
        <Text size="xs">
          授权到期时间 <RelativeTime at={s.native.expires} />
        </Text>
      )}
      <Text size="xs" muted>
        {automatic
          ? (s.remembered.all ? '所有本机项目' : '此项目') +
            '已开启自动授权。' +
            (armed ? '关闭后新会话将使用本地 Codex。' : '关闭会结束当前会话。')
          : '主动撤销授权或正常结束会话后，新会话将使用本地 Codex。'}
      </Text>
      {fullAccess && (
        <Text size="xs">
          {armed
            ? '接入后中心即可执行命令、写入文件和联网，无需逐次审批。'
            : '中心可以执行命令、写入文件和联网。撤销会结束本次会话，已完成操作不会回滚。'}
        </Text>
      )}
    </Box>
  )
}

function nativeChat(s: State) {
  const n = s.native
  const c = s.chat
  const merged = n.providers
  const route = merged ? targetFor(merged) : n.both ? 'both' : n.agy ? 'antigravity' : 'codex'
  const available: Provider[] =
    merged ?? (n.both ? ['codex', 'antigravity'] : [n.agy ? 'antigravity' : (n.agent ?? 'codex')])
  const missing = s.client.agents?.filter((a) => !available.includes(a))
  return (
    <Stack gap="sm">
      <Text size="sm">
        本机执行 · <Code>{n.path}</Code>
      </Text>
      {merged && n.status === 'armed' ? (
        <Text size="sm">{routeHint(merged)}</Text>
      ) : (
        <Text size="sm" muted>
          {c.model || n.model || (n.status === 'armed' ? '跟随原生 Chat 的模型选择' : '中心默认模型')}
        </Text>
      )}
      {n.status === 'armed' && missing && missing.length > 0 && (
        <Text size="xs" tone="warning">
          {missing.map((a) => agentNames[a]).join('、') + ' 暂不可用。'}
          {n.automatic && '如需接入新增服务，请关闭自动授权后重新授权。'}
        </Text>
      )}
      {n.effort && (
        <Text size="xs" muted>
          {'本轮推理强度 · ' + n.effort}
        </Text>
      )}
      {n.automatic && (
        <Text size="xs" muted>
          同时只能接入一个 Chat。新窗口可接替空闲会话，旧窗口无法续聊。
        </Text>
      )}
      {n.status === 'armed' ? (
        <Callout title="下一步" icon="agent">
          <Text size="sm">
            {(n.automatic ? '为上方项目新建 ' : '请在 5 分钟内为上方项目新建 ') +
              (route === 'both'
                ? 'Codex 或 Antigravity'
                : route === 'antigravity'
                  ? 'Antigravity'
                  : 'Codex') +
              ' Chat，权限选 ' +
              (n.fullAccess ? 'Full Access（完全访问）' : 'Ask（询问）') +
              '。'}
          </Text>
          {!n.automatic && <Text size="xs">请新建对话。授权超时后，此项目会暂停使用本地 Codex。</Text>}
        </Callout>
      ) : (
        <Stack gap="sm">
          {s.workspace?.path !== n.path && (
            <Callout tone="warning" title="当前工作区已切换">
              <Text size="sm">请切回上方项目，或结束会话后重新授权。</Text>
            </Callout>
          )}
          {approval(s)}
          {c.status === 'busy' && (
            <Text muted size="xs">
              {n.automatic
                ? '停止本轮后仍可继续对话，自动授权仍有效。'
                : '停止本轮后仍可继续对话，本次授权保留。'}
            </Text>
          )}
          {c.status === 'starting' || c.status === 'idle' ? (
            <Spinner label="正在启动原生会话" />
          ) : c.status === 'busy' ? (
            <Row wrap justify="between">
              {c.approval ? (
                <Text size="sm" tone="warning">
                  等待本机确认
                </Text>
              ) : (
                <Spinner
                  label={
                    n.agy
                      ? 'Antigravity 正在处理'
                      : n.agent
                        ? agentNames[n.agent] + ' 正在处理'
                        : 'Codex 正在处理'
                  }
                />
              )}
              <Button
                icon="stop"
                variant="outline"
                size="sm"
                disabled={read(waiting) || read(revoking)}
                onPress={() => act({ type: 'cancel' })}
              >
                停止本轮
              </Button>
            </Row>
          ) : (
            <Text size="sm">
              {n.fullAccess
                ? '请在 Orca 原生会话窗继续对话。'
                : '请在 Orca 原生会话窗继续对话，在这里审批操作。'}
            </Text>
          )}
        </Stack>
      )}
    </Stack>
  )
}

// 在两页都保留撤销入口，忙碌中也可立即结束本次授权。
function accessNotice(s: State) {
  return (
    <Box border="warning" padding="sm" gap="xs" radius="md">
      <Row wrap justify="between">
        <Badge tone="warning">完全访问已开启</Badge>
        <Button
          size="sm"
          tone="danger"
          icon="stop"
          disabled={read(revoking)}
          onPress={() => act({ type: 'stopChat' })}
        >
          {read(revoking) ? '正在撤销…' : '撤销完全访问'}
        </Button>
      </Row>
      <Text size="xs">
        {'「' +
          s.client.host +
          '」可直接执行命令、写入文件及联网。撤销会结束本次会话，已执行的操作不会回滚。'}
      </Text>
    </Box>
  )
}

function chat(s: State) {
  const c = s.chat
  const switched = s.workspace?.path !== c.path
  const canSend =
    c.status === 'ready' && !c.approval && !switched && s.client.status === 'online' && !read(revoking)
  const send = (v: string) => {
    if (canSend && v.trim() && v.length <= inputLimit) return act({ type: 'send', text: v.trim() })
  }
  return (
    <Stack gap="sm">
      <Row wrap justify="between">
        <Text size="sm" weight="semibold">
          {(c.agent ? agentNames[c.agent] + ' · ' : '') + (c.model || '中心默认模型')}
        </Text>
        {c.fullAccess ? (
          <Badge tone="warning">完全访问</Badge>
        ) : (
          confirmAction('close', '结束会话', '当前对话和未发送的草稿将从本面板移除。', {
            type: 'stopChat'
          })
        )}
      </Row>
      <Text muted size="xs">
        本机执行 · <Code>{c.path}</Code>
      </Text>
      {switched && (
        <Callout tone="warning" title="当前工作区已切换">
          <Text size="sm">
            {c.fullAccess
              ? '切换项目后不能继续本次会话。请在新项目中重新授权。'
              : '请切回上方目录继续，或结束此会话后新建。'}
          </Text>
        </Callout>
      )}
      {approval(s)}
      {c.status === 'starting' ? <Spinner label="正在准备本机工具" /> : null}
      {transcript(c.messages)}
      <Textarea
        label="发送消息"
        labelHidden
        rows={3}
        maxLength={inputLimit}
        placeholder={
          c.status === 'busy'
            ? '可以先写下一条消息…'
            : '告诉 ' + (c.agent ? agentNames[c.agent] : 'Codex') + ' 你要做什么…'
        }
        value={read(draft)}
        disabled={c.status === 'starting' || switched || read(revoking)}
        onChange={(v) => set(draft, v)}
        onSubmit={send}
      />
      <Row justify="between" wrap>
        {c.status === 'busy' ? (
          c.approval ? (
            <Text size="sm" tone="warning">
              等待本机确认
            </Text>
          ) : (
            <Spinner label={c.agent ? agentNames[c.agent] + ' 正在处理' : 'Codex 正在处理'} />
          )
        ) : (
          read(draft).length < 10000 && (
            <Text muted size="xs">
              Ctrl / ⌘ + Enter 发送
            </Text>
          )
        )}
        {read(draft).length >= 10000 && (
          <Text muted size="xs">
            {read(draft).length + ' / ' + inputLimit}
          </Text>
        )}
        <Row gap="sm" wrap>
          {c.status === 'busy' && (
            <Button
              size="sm"
              icon="stop"
              variant="outline"
              disabled={read(waiting) || read(revoking)}
              onPress={() => act({ type: 'cancel' })}
            >
              停止本轮
            </Button>
          )}
          <Button
            tone="accent"
            icon="upload"
            disabled={read(waiting) || !canSend || !read(draft).trim()}
            onPress={() => send(read(draft))}
          >
            发送
          </Button>
        </Row>
      </Row>
    </Stack>
  )
}

function workSession(s: State) {
  if (s.native.status !== 'idle') return nativeChat(s)
  const unpaired = !s.client.saved && (s.client.status === 'idle' || s.client.status === 'offline')
  return (
    <Stack gap="md">
      {s.chat.fullAccess && s.chat.status !== 'idle' ? null : unpaired ? pair(s) : connected(s)}
      {s.chat.status !== 'idle' ? chat(s) : s.client.status === 'online' && newChat(s)}
      {s.chat.status === 'idle' && commandDetails(s)}
    </Stack>
  )
}

function updateSettings(s: State) {
  const u = s.updates
  const connection = u.connection
  const pending = read(waiting) || read(revoking)
  const busy =
    s.chat.status !== 'idle' ||
    s.native.status === 'active' ||
    (s.native.status === 'armed' && !s.native.automatic) ||
    !!s.host.pending.length ||
    !!s.host.invitation ||
    s.host.devices.some((device) => device.online)
  return (
    <Collapsible title="从中心更新" open={read(showUpdates)} onChange={(v) => set(showUpdates, v)}>
      <Stack gap="xs">
        {u.current && (
          <Text size="xs" muted>
            {'本机插件 ' + u.current + (u.offered ? ' · 中心 ' + u.offered : '')}
          </Text>
        )}
        <Text size="xs">仅信任自己的中心。安装会重载插件，新增权限需按 Orca 提示批准。</Text>
        <Select
          label="更新方式"
          value={u.mode}
          options={[
            { value: 'off', label: '关闭' },
            { value: 'center', label: '允许中心更新' },
            { value: 'download', label: '自动下载，手动安装' },
            { value: 'auto', label: '自动下载，空闲时安装' }
          ]}
          disabled={pending || u.status === 'installing'}
          onChange={(mode) => {
            if (
              mode !== u.mode &&
              (mode === 'off' || mode === 'center' || mode === 'download' || mode === 'auto')
            )
              return act({ type: 'setUpdates', connection, mode })
          }}
        />
        {u.mode === 'center' || u.mode === 'auto' ? (
          u.remote ? (
            <Text size="xs" muted>
              中心可发起更新，工作机空闲时安装。
            </Text>
          ) : (
            s.client.agents && (
              <Text size="xs" tone="warning">
                {u.mode === 'center'
                  ? '此中心尚不支持一键更新，请将中心升级到 0.9.1 或更高版本。'
                  : '此中心尚不支持一键更新，工作机仍可自动跟随更新。'}
              </Text>
            )
          )
        ) : (
          <Text size="xs" muted>
            当前设置不允许中心发起更新。
          </Text>
        )}
        {u.status === 'downloading' && <Progress label="插件下载进度" value={u.percent} />}
        {u.message && (
          <Text size="sm" tone={u.status === 'error' ? 'danger' : undefined}>
            {u.message}
          </Text>
        )}
        {u.status === 'ready' && (
          <Stack gap="xs">
            {busy && (
              <Text size="xs" muted>
                请等设备桥空闲后安装。关闭原生 Chat 可释放会话。
              </Text>
            )}
            <Button
              size="sm"
              disabled={pending || busy}
              onPress={() => act({ type: 'installUpdate', connection })}
            >
              安装更新
            </Button>
          </Stack>
        )}
        {u.status === 'error' && (
          <Button size="sm" disabled={pending} onPress={() => act({ type: 'retryUpdate', connection })}>
            重试更新
          </Button>
        )}
        {u.status === 'installing' && <Spinner label="正在安装更新" />}
      </Stack>
    </Collapsible>
  )
}

function work(s: State) {
  const rules = s.remembered
  return (
    <Stack gap="sm">
      {workSession(s)}
      {rules.count > (s.native.automatic ? 1 : 0) && (
        <Row justify="between" wrap>
          <Text size="xs">
            {rules.all ? '所有本机项目已自动授权' : '已记住 ' + rules.count + ' 个项目的授权'}
          </Text>
          <Button
            size="sm"
            tone="danger"
            variant="ghost"
            disabled={read(waiting) || read(revoking)}
            onPress={() => act({ type: 'clearRemembered' })}
          >
            清除全部自动授权
          </Button>
        </Row>
      )}
      {s.client.status === 'online' && updateSettings(s)}
    </Stack>
  )
}

function startHost(s: State) {
  const h = s.host
  const ips = h.addresses
  const selected =
    [read(address), h.address].find((x) => ips.includes(x)) ||
    ips.find((x) => x !== '127.0.0.1') ||
    ips[0] ||
    ''
  const digits = read(port) ?? String(h.port)
  const valid = /^\d{4,5}$/.test(digits) && Number(digits) >= 1024 && Number(digits) <= 65535
  const name = localName(s).trim()
  return (
    <Card title="用这台电脑提供智能体">
      <Stack gap="sm">
        <Text size="sm" muted>
          {s.runtime.source === 'managed'
            ? '提供 Codex 时，请按插件说明在终端用本人账号登录插件专用的 Codex CLI。'
            : '提供 Codex 时，请在这台电脑上用本人账号登录 Codex CLI。'}
          只提供其他智能体时，登录对应的服务即可。使用期间保持电脑在线。
        </Text>
        {nameInput(s)}
        {ips.length === 0 ? (
          <Callout tone="warning" title="没有可用的内网地址">
            请连接局域网或 Tailscale 后刷新。
          </Callout>
        ) : (
          <Select
            label="监听地址"
            value={selected}
            disabled={read(waiting)}
            options={ips.map((ip) => ({ value: ip, label: ip === '127.0.0.1' ? ip + ' · 仅本机' : ip }))}
            onChange={(v) => set(address, v)}
          />
        )}
        <Input
          label="端口"
          value={digits}
          maxLength={5}
          invalid={!valid}
          disabled={read(waiting)}
          onChange={(v) => set(port, v)}
        />
        {!valid && (
          <Text size="xs" tone="danger">
            请输入 1024 至 65535 的端口号。
          </Text>
        )}
        <Text size="xs" muted>
          {selected === '127.0.0.1'
            ? '仅供本机测试。其他电脑需要可达的局域网或 Tailscale 地址。'
            : '仅在受信的私网内使用。已授权设备的对话将消耗本人的订阅额度。'}
        </Text>
        <Checkbox
          label="插件启动时恢复中心"
          description="只使用本次选定的地址和端口。手动停止中心后取消自动启动。"
          checked={read(resumeHost) ?? h.autoStart}
          onChange={(v) => set(resumeHost, v)}
          disabled={read(waiting)}
        />
        <Button
          tone="accent"
          icon="play"
          disabled={s.runtime.status !== 'ready' || !valid || !selected || !name || read(waiting)}
          onPress={() =>
            act({
              type: 'startHost',
              address: selected,
              port: Number(digits),
              name,
              autoStart: read(resumeHost) ?? h.autoStart
            })
          }
        >
          启动中心
        </Button>
      </Stack>
    </Card>
  )
}

function invites(h: State['host']) {
  if (h.pending.length) {
    return (
      <Stack gap="sm">
        {h.pending.map((p) => (
          <Callout key={p.id} title={p.name + ' 请求配对'} tone="warning" icon="link">
            <Stack gap="sm">
              <Heading>{p.code}</Heading>
              <Text size="sm">请核对另一端显示的号码。仅允许本人使用的设备。</Text>
              <Row wrap>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={read(waiting)}
                  onPress={() => act({ type: 'decide', id: p.id, accept: false })}
                >
                  拒绝
                </Button>
                <Button
                  size="sm"
                  tone="accent"
                  disabled={read(waiting) || !p.code}
                  onPress={() => act({ type: 'decide', id: p.id, accept: true })}
                >
                  号码一致，允许配对
                </Button>
              </Row>
            </Stack>
          </Callout>
        ))}
      </Stack>
    )
  }
  const show = h.invitation && read(revealed) === h.invitation
  return (
    <Card title="连接另一台电脑">
      <Stack gap="sm">
        {h.invitation ? (
          <Text size="sm" muted>
            邀请到期时间 <RelativeTime at={h.expires} />
          </Text>
        ) : (
          <Text size="sm" muted>
            在工作电脑的「本机工作」里粘贴一次性邀请，然后在这里核对号码。
          </Text>
        )}
        {show && (
          <Stack gap="xs">
            <CodeView label="一次性邀请" code={h.invitation} wrap maxHeight="sm" />
            <Text size="xs" tone="warning">
              完整复制到本人的工作电脑，请勿公开或截图。
            </Text>
          </Stack>
        )}
        <Row wrap>
          {h.invitation && (
            <Button size="sm" variant="outline" onPress={() => set(revealed, show ? '' : h.invitation)}>
              {show ? '隐藏邀请' : '显示邀请'}
            </Button>
          )}
          <Button
            size="sm"
            icon={h.invitation ? 'refresh' : 'link'}
            tone="accent"
            disabled={read(waiting)}
            onPress={() => act({ type: 'invite' })}
          >
            {h.invitation ? '重新生成' : '生成邀请'}
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

const agentNames: Record<Provider, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  pi: 'Pi'
}
const providerIds: Provider[] = ['codex', 'antigravity', 'cursor', 'pi']
type Edit = {
  id: string
  agent: Provider
  mode: 'off' | 'all' | 'selected'
  selected: string[]
  query: string
  page: number
}
const editing = atom<Edit | null>(null)
function editDevice(device: Device, agent: Provider) {
  const rule = device.access[agent]
  set(editing, {
    id: device.id,
    agent,
    mode: rule === '*' ? 'all' : rule?.length ? 'selected' : 'off',
    selected: Array.isArray(rule) ? rule : [],
    query: '',
    page: 0
  })
}
function deviceAccess(h: State['host'], d: Device) {
  const edit = read(editing)
  const summary = (
    <Row wrap>
      {providerIds.map((id) => {
        const rule = d.access[id]
        const label = rule === '*' ? '全部模型' : rule?.length ? rule.length + ' 个模型' : '关闭'
        return (
          <Badge key={id} tone={rule?.length ? 'success' : 'neutral'}>
            {agentNames[id] + ' · ' + label}
          </Badge>
        )
      })}
    </Row>
  )
  if (!edit || edit.id !== d.id)
    return (
      <Stack gap="xs">
        {summary}
        <Button size="sm" disabled={!h.running || read(waiting)} onPress={() => editDevice(d, 'codex')}>
          设备权限
        </Button>
      </Stack>
    )
  const agent = edit.agent
  const listed = h.catalog?.agent === agent ? h.catalog.models : undefined
  const missing = edit.selected.filter((id) => !listed?.some((m) => m.model === id))
  const rows = [...missing.map((model) => ({ model, displayName: '已授权' })), ...(listed ?? [])].filter(
    (m) => (m.model + ' ' + m.displayName).toLowerCase().includes(edit.query.trim().toLowerCase())
  )
  const size = 10
  const pageIndex = Math.min(edit.page, Math.max(0, Math.ceil(rows.length / size) - 1))
  const models = edit.mode === 'all' ? '*' : edit.mode === 'off' ? [] : edit.selected
  const previous = d.access[agent]
  const tight = models !== '*' && (previous === '*' || previous?.some((id) => !models.includes(id)))
  const changed =
    models === '*'
      ? previous !== '*'
      : previous === '*' ||
        (previous?.length || 0) !== models.length ||
        models.some((id) => !previous?.includes(id))
  const pending = read(waiting)
  return (
    <Stack gap="sm">
      <Text weight="medium">{'设备权限 · ' + d.name}</Text>
      {summary}
      <Select
        label="智能体"
        value={agent}
        options={providerIds.map((value) => ({ value, label: agentNames[value] }))}
        disabled={pending}
        onChange={(id) => {
          const choice = providerIds.find((p) => p === id)
          if (choice) editDevice(d, choice)
        }}
      />
      {agent === 'antigravity' && (
        <Text size="xs" muted>
          使用中心登录的 Antigravity CLI 1.6.3。可先读取模型，确认登录可用。
        </Text>
      )}
      {agent === 'cursor' && (
        <Text size="xs" muted>
          使用中心自建的 agent-orca.cmd。该脚本控制网络、代理和登录，请仅在信任时授权。
        </Text>
      )}
      {agent === 'pi' && (
        <Text size="xs" muted>
          需在中心安装并登录 Pi 1.8.0。
        </Text>
      )}
      <Select
        label="允许使用"
        value={edit.mode}
        options={[
          { value: 'off', label: '关闭' },
          { value: 'selected', label: '指定模型' },
          { value: 'all', label: '全部模型（含未来新增）' }
        ]}
        disabled={pending}
        onChange={(mode) => {
          if (mode === 'all' || mode === 'selected' || mode === 'off') {
            set(editing, { ...edit, mode, page: 0, query: '' })
            if (mode === 'selected' && !listed) return act({ type: 'hostModels', agent })
          }
        }}
      />
      <Button size="sm" disabled={pending} onPress={() => act({ type: 'hostModels', agent })}>
        {listed ? '刷新模型（' + listed.length + '）' : '读取中心模型'}
      </Button>
      {edit.mode === 'selected' && (
        <Stack gap="xs">
          <Input
            label="搜索模型"
            value={edit.query}
            maxLength={96}
            onChange={(query) => set(editing, { ...edit, query, page: 0 })}
          />
          <Text size="xs" muted>
            {'已选 ' + edit.selected.length + ' 个，匹配 ' + rows.length + ' 个'}
          </Text>
          {rows.slice(pageIndex * size, pageIndex * size + size).map((row) => (
            <Checkbox
              key={row.model}
              label={row.model}
              description={row.displayName !== row.model ? row.displayName : undefined}
              checked={edit.selected.includes(row.model)}
              disabled={pending}
              onChange={(v) =>
                set(editing, {
                  ...edit,
                  selected: v
                    ? [...edit.selected, row.model]
                    : edit.selected.filter((id) => id !== row.model)
                })
              }
            />
          ))}
          {rows.length > size && (
            <Row wrap>
              <Button
                size="sm"
                disabled={pageIndex === 0}
                onPress={() => set(editing, { ...edit, page: pageIndex - 1 })}
              >
                上一页
              </Button>
              <Text size="xs">
                {pageIndex + 1} / {Math.ceil(rows.length / size)}
              </Text>
              <Button
                size="sm"
                disabled={(pageIndex + 1) * size >= rows.length}
                onPress={() => set(editing, { ...edit, page: pageIndex + 1 })}
              >
                下一页
              </Button>
            </Row>
          )}
        </Stack>
      )}
      {tight && (
        <Text size="xs" tone="warning">
          收紧权限会立即断开这台工作机并结束它的会话。
        </Text>
      )}
      <Row wrap>
        <Button
          size="sm"
          tone={tight ? 'danger' : 'accent'}
          disabled={pending || !changed || (edit.mode === 'selected' && !edit.selected.length)}
          onPress={() => act({ type: 'setAccess', id: d.id, agent, models })}
        >
          {'保存 ' + agentNames[agent] + ' 权限'}
        </Button>
        <Button size="sm" disabled={pending} onPress={() => set(editing, null)}>
          收起
        </Button>
      </Row>
    </Stack>
  )
}

// 仅依据当前设备上报和中心校验的状态发出请求，不自行推断旧版设备的版本。
function deviceUpdate(d: Device, running: boolean) {
  const u = d.update
  if (!u?.version)
    return (
      <Text size="xs" muted>
        {d.online ? '未上报插件版本。请先在工作机升级到 0.9.1 或更高版本。' : '插件版本待连接后确认'}
      </Text>
    )
  const phase = d.online || u.phase === 'installing' ? u.phase : 'offline'
  if (phase === 'offline')
    return (
      <Text size="xs" muted>
        {'上次上报插件版本 ' + u.version}
      </Text>
    )
  const target =
    u.target &&
    u.target !== u.version &&
    phase !== 'newer' &&
    phase !== 'unavailable' &&
    phase !== 'current'
  const allowed =
    running && d.online && u.canUpdate && target && (phase === 'available' || phase === 'error')
  const label = {
    current: '已是最新',
    available: '',
    disabled: '请在工作机允许中心更新',
    newer: '高于中心版本',
    unavailable: '中心暂无可用更新包',
    requesting: '已请求更新',
    downloading: '下载中 ' + u.percent + '%',
    waiting: '等待工作机空闲',
    installing: d.online ? '正在安装' : '等待重连',
    error: '更新失败'
  }[phase]
  return (
    <Stack gap="xs">
      <Row justify="between" wrap gap="xs">
        <Text size="xs" muted>
          {'插件 ' + u.version + (target ? ' → ' + u.target : '')}
        </Text>
        {label && (
          <Text
            size="xs"
            tone={phase === 'error' ? 'danger' : phase === 'current' ? 'success' : 'neutral'}
          >
            {label}
          </Text>
        )}
        {allowed && (
          <Button
            key={'update-' + d.id}
            size="sm"
            tone="accent"
            tooltip={'工作机空闲时安装 ' + u.target + '，安装后将重载插件。'}
            disabled={read(waiting) || read(revoking)}
            onPress={() => act({ type: 'updateDevice', id: d.id, current: u.version, target: u.target })}
          >
            {phase === 'error' ? '重试更新' : '更新'}
          </Button>
        )}
      </Row>
      {phase === 'downloading' && (
        <Progress label={d.name + ' 插件下载进度'} labelHidden value={u.percent} />
      )}
    </Stack>
  )
}

function hostPanel(s: State) {
  const h = s.host
  return (
    <Stack gap="md">
      {h.running ? (
        <Stack gap="sm">
          <Row justify="between" wrap>
            <Badge tone="success">中心已启动</Badge>
            {confirmAction('stop', '停止中心', '连接中的设备将断开，正在运行的会话可能中止。', {
              type: 'stopHost'
            })}
          </Row>
          <Text size="sm">
            <Code>{h.address + ':' + h.port}</Code>
            {h.autoStart && (
              <Text size="xs" muted>
                插件启动时将在此地址恢复中心。
              </Text>
            )}
          </Text>
          {invites(h)}
        </Stack>
      ) : (
        startHost(s)
      )}
      <Separator />
      <Row justify="between">
        <Heading level={3}>已授权设备</Heading>
        <Text size="xs" muted>
          {h.devices.filter((d) => d.online).length} / {h.devices.length} 在线
        </Text>
      </Row>
      <Text size="xs" muted>
        每台设备单独授权。新设备默认全部关闭，工作机只显示获准的智能体和模型。
      </Text>
      {h.devices.length === 0 && (
        <Text muted size="sm">
          配对成功的电脑会显示在这里。
        </Text>
      )}
      {h.devices.map((d) => (
        <Box key={d.id} padding="sm" gap="xs" border radius="sm">
          <Row justify="between" wrap>
            <Text weight="semibold" size="sm">
              {d.name}
            </Text>
            <Badge tone={d.online ? 'success' : 'neutral'}>{d.online ? '在线' : '离线'}</Badge>
          </Row>
          <Row justify="between" wrap>
            <Text muted size="xs">
              设备 {d.id.slice(0, 8)}
            </Text>
            {confirmAction(
              'revoke/' + d.id,
              '撤销授权',
              '将断开「' + d.name + '」，再次使用需重新配对。',
              { type: 'revoke', id: d.id }
            )}
          </Row>
          {deviceUpdate(d, h.running)}
          {deviceAccess(h, d)}
        </Box>
      ))}
    </Stack>
  )
}

export default function Panel() {
  const s = read(current)
  const error = read(failure) || s?.error
  const active = read(page)
  return (
    <Stack gap="sm">
      <Row justify="between" wrap>
        <Text size="sm" weight="semibold">
          {s?.name || '个人设备桥'}
        </Text>
        <Row gap="xs">
          {read(waiting) && <Spinner label="处理中" labelHidden />}
          <IconButton
            icon="refresh"
            label="刷新状态"
            size="sm"
            variant="ghost"
            disabled={read(waiting)}
            onPress={() => act({ type: 'refresh' })}
          />
        </Row>
      </Row>
      {s &&
        (s.native.status !== 'idle'
          ? nativeNotice(s)
          : s.chat.fullAccess && s.chat.status !== 'idle' && accessNotice(s))}
      {s && s.runtime.status !== 'ready' && preparation(s)}
      {error && !(s?.runtime.status === 'error' && error === s.runtime.message) && (
        <Callout tone="danger" title="需要处理" icon="error">
          <Text size="sm">{error.slice(0, 2000)}</Text>
          {s && (
            <Button
              variant="ghost"
              size="sm"
              disabled={read(waiting)}
              onPress={() => act({ type: 'clearError' })}
            >
              关闭提示
            </Button>
          )}
        </Callout>
      )}
      {!s ? (
        !error && <Spinner label="读取设备状态" />
      ) : (
        <Tabs
          label="使用方式"
          value={active}
          onChange={(v) => {
            set(page, v)
            set(confirm, '')
            set(revealed, '')
          }}
        >
          <Tab value="work" label={s.chat.approval ? '本机工作 · 待批' : '本机工作'} icon="terminal">
            {active === 'work' && nativeProtection(s)}
            {active === 'work' && work(s)}
          </Tab>
          <Tab
            value="host"
            label={s.host.pending.length ? '作为中心 · ' + s.host.pending.length : '作为中心'}
            icon="cloud"
          >
            {active === 'host' && hostPanel(s)}
          </Tab>
        </Tabs>
      )}
      {active === 'host' && s?.runtime.status === 'ready' && runtimeVersion(s)}
    </Stack>
  )
}
