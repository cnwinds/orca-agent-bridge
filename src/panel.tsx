import { agentNames, providerIds, windowFor, hosted } from './protocol.ts'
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
  Slider,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type {
  Action,
  Remember,
  State,
  Device,
  Provider,
  UsageSettings,
  UsageGroup,
  DeviceLimit,
  UsageSummary
} from './protocol'

const current = atom<State | null>(null)
const waiting = atom(false)
const failure = atom('')
const page = atom('work')
const deviceName = atom<string | null>(null)
const address = atom('')
const resumeHost = atom<boolean | null>(null)
const poolOpen = atom(false)
const showPoolHelp = atom(false)
const poolAgents = ['codex', 'cursor', 'pi'] as const
type PoolAgent = (typeof poolAgents)[number]
const poolAgent = atom<PoolAgent>('codex')
function selection(s: State, agent: PoolAgent) {
  return agent === 'codex' ? s.host.codexPool : s.host.profilePools[agent]
}
function multiPools(s: State) {
  return poolAgents.filter((id) => (selection(s, id).accounts?.length ?? 0) > 1)
}
const poolDraft = atom<string[] | null>(null)
const port = atom<string | null>(null)
const manualSetup = atom(false)
const showCommand = atom(false)
const remember = atom<Remember>('once')
const fullAccess = atom(false)
const consent = atom('')
const confirm = atom('')
const revoking = atom(false)

// 配对和审批状态只存在当前面板内，均不存入插件或工作区偏好。
const invitation = atom('')
const revealed = atom('')

function resetAccess() {
  set(remember, 'once')
  set(fullAccess, false)
  set(consent, '')
}

function receive(state: State, force = false) {
  const old = read(current)
  if (!force && old && state.rev < old.rev) return
  if (
    state.native.status !== 'idle' ||
    state.client.status !== old?.client.status ||
    state.client.host !== old?.client.host ||
    state.client.agents?.join() !== old?.client.agents?.join() ||
    state.workspace?.id !== old?.workspace?.id
  ) {
    set(showCommand, false)
  }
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
  if (old?.host.running && !state.host.running) set(resumeHost, null)
  const available = multiPools(state)
  const agent = read(poolAgent)
  if (!available.includes(agent)) {
    set(poolAgent, available[0] ?? 'codex')
    set(poolDraft, null)
    set(showPoolHelp, false)
    if (!available.length) set(poolOpen, false)
  }
  const pool = selection(state, agent)
  const previousPool = old && selection(old, agent)
  if (
    previousPool?.enabled !== pool.enabled ||
    JSON.stringify(previousPool.ids) !== JSON.stringify(pool.ids)
  )
    set(poolDraft, null)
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
  if (state.client.status !== 'idle' || state.client.saved) set(invitation, '')
  if (state.host.invitation !== read(revealed) || state.host.pending.length) set(revealed, '')
  if (
    state.native.status !== 'idle' ||
    old?.native.status !== 'idle' ||
    old?.native.blocked !== state.native.blocked ||
    old?.client.status !== 'online' ||
    old?.workspace?.id !== state.workspace?.id ||
    old?.workspace?.path !== state.workspace?.path
  )
    resetAccess()
  if (
    old &&
    (state.client.status !== old.client.status ||
      state.host.running !== old.host.running ||
      state.chat.path !== old.chat.path)
  )
    set(confirm, '')
  syncUsage(old, state)
  set(current, state)
}

function report(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error)
  set(failure, detail.slice(0, 800) || '暂时无法连接插件。请刷新重试。')
}

// 只有打开中心页才检查本机配置。账号发现与配对、授权和停止会话互不阻塞。
async function discoverPools(ctx?: PanelContext) {
  try {
    const state = await plugin.request('bridge.discoverPools')
    if (!ctx?.signal.aborted && read(page) === 'host') receive(state)
  } catch (error) {
    if (!ctx?.signal.aborted && read(page) === 'host') report(error)
  }
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('bridge.changed', receive))
  void plugin
    .request('bridge.state')
    .then((state) => {
      if (ctx.signal.aborted) return
      receive(state)
      if (read(page) === 'host') return discoverPools(ctx)
    })
    .catch((error: unknown) => {
      if (!ctx.signal.aborted) report(error)
    })
}

async function act(action: Action) {
  // 撤销不需要等待其他请求返回，旧请求的状态仍由 rev 过滤。
  const revoke = action.type === 'stopChat' || (action.type === 'setFullAccess' && !action.fullAccess)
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
    if (!state.error && action.type === 'invite' && state.host.invitation)
      set(revealed, state.host.invitation)
  } catch (error) {
    report(error)
  } finally {
    if (action.type === 'armNative') resetAccess()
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

function pair(s: State) {
  const text = read(invitation).trim()
  const name = localName(s).trim()
  return (
    <Stack gap="md">
      <Card title="连接个人中心">
        <Stack gap="sm">
          <Text size="sm" muted>
            在中心生成邀请，粘贴到下方。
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
        {s.client.direct ? '连接后，新建对话使用中心模型。断开后恢复本机设置。' : '仅连接你自己的设备。'}
      </Text>
    </Stack>
  )
}

function localOnly(s: State) {
  return (
    s.native.status === 'armed' &&
    !!s.native.providers?.length &&
    s.native.providers.every((id) => s.nativeCommands?.[windowFor(id)] === 'changed')
  )
}

function connected(s: State) {
  const online = s.client.status === 'online'
  const direct = online && s.client.direct
  const preparing = direct && (s.client.configuring || !s.client.agents)
  const active = s.native.status === 'active'
  const changed = localOnly(s)
  const status = preparing
    ? '准备中'
    : s.native.status === 'idle' || changed
      ? '未接入'
      : active
        ? '中心会话'
        : '中心就绪'
  const pending = s.client.status === 'pending'
  const connecting = s.client.status === 'connecting'
  return (
    <Stack gap="xs">
      <Row justify="between" wrap gap="xs">
        <Text weight="semibold">{s.client.host || '个人中心'}</Text>
        <Badge
          tone={
            preparing
              ? 'neutral'
              : direct && (s.native.status === 'idle' || changed)
                ? 'warning'
                : online
                  ? 'success'
                  : pending
                    ? 'warning'
                    : 'neutral'
          }
        >
          {direct ? status : online ? '已连接' : pending ? '待确认' : connecting ? '连接中' : '已断开'}
        </Badge>
        {online || pending || connecting ? (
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
        )}
      </Row>
      {pending && (
        <Callout title="核对两台设备上的号码" tone="accent" icon="link">
          <Heading>{s.client.code}</Heading>
          <Text size="sm">请在中心确认设备名和号码。</Text>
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
  if (!commands?.codex && !commands?.antigravity && !commands?.pi && !commands?.cursor) return null
  return (
    <Stack gap="xs">
      {(['codex', 'antigravity', 'pi', 'cursor'] as const).map((target) => {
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
  const target = s.workspace && s.client.status === 'online' ? targetFor(s.client.agents) : undefined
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
          {s.updates.current && (
            <Text muted size="xs">
              {'插件 ' + s.updates.current}
            </Text>
          )}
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

function nativeAuthorization(s: State) {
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
  const ready = !!target && configured(s, target)
  const choice = read(remember)
  const keeps = choice !== 'once'
  const blockedElsewhere = !!s.native.blocked && s.native.blocked !== w.path
  const scope = JSON.stringify([host, w.id, w.path, full, s.native.command, choice, providers])
  const confirmation = full || keeps
  const agreed = !confirmation || read(consent) === scope
  const canStart = ready && s.runtime.status === 'ready' && agreed && !!host.trim() && !blockedElsewhere
  return (
    <Stack gap="sm">
      <Box background="muted" radius="sm" padding="sm" gap="xs">
        <Text size="sm" weight="medium">
          {w.name}
        </Text>
        <Text size="xs" muted>
          {w.path}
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
      {target && !ready && (
        <Stack gap="xs">
          {setupButton(s, target, true)}
          <Text size="xs" muted>
            {target === 'codex' ? '原生配置对所有项目生效。' : '配置对所有项目和 Antigravity 生效。'}
            断开或停用后自动恢复。
          </Text>
        </Stack>
      )}
      {ready && (
        <Stack gap="sm">
          <Text size="xs" muted>
            {routeHint(providers)}
          </Text>
          <Select
            label="授权范围"
            value={choice}
            options={[
              { value: 'once', label: '仅下一次会话' },
              { value: 'project', label: '记住此项目' },
              { value: 'all', label: '所有本机项目' }
            ]}
            disabled={read(waiting)}
            onChange={(value) => {
              if (value !== 'once' && value !== 'project' && value !== 'all') return
              set(consent, '')
              set(remember, value)
            }}
          />
          <RadioGroup
            label="执行权限"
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
          {!full && (
            <Text size="xs" muted>
              中心会收到对话和必要的文件片段。
            </Text>
          )}
          {full && (
            <Text size="xs" tone="warning">
              中心可用你的身份执行命令、读写或删除项目外文件、联网，无需审批。
            </Text>
          )}
          {confirmation && (
            <Checkbox
              key={choice + (full ? 'full' : 'review')}
              label={
                keeps
                  ? full
                    ? '我同意自动授予完全访问'
                    : '我同意自动接入并逐次审批'
                  : '我同意本次会话完全访问本机'
              }
              description={
                keeps
                  ? (choice === 'all' ? '包括以后新建的项目。' : '') + '重启后仍有效，可随时关闭。'
                  : '切换项目、结束会话或断开后失效。'
              }
              checked={agreed}
              disabled={read(waiting) || blockedElsewhere}
              onChange={(v) => set(consent, v ? scope : '')}
            />
          )}
          <Button
            tone={full ? 'danger' : 'accent'}
            disabled={!canStart || read(waiting)}
            onPress={() => {
              if (!canStart || (confirmation && read(consent) !== scope)) return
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
            }}
          >
            {keeps ? '开启自动授权' : '授权下一次原生会话'}
          </Button>
        </Stack>
      )}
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
function grantControls(s: State) {
  const g = s.native
  const { grantId, fullAccess: full } = g
  if (!grantId) return null
  const waitingForChat = g.status === 'armed'
  const scope = g.automatic ? (s.remembered.all ? '所有本机项目' : '此项目') : '本次会话'
  const id = 'grant/' + grantId + '/' + (waitingForChat ? 'armed' : 'active') + '/' + scope
  const confirming = read(confirm) === id
  const blocked =
    read(revoking) ||
    (!full && read(waiting)) ||
    s.client.status !== 'online' ||
    s.workspace?.path !== g.path
  const change = () => act({ type: 'setFullAccess', grantId, fullAccess: !full })
  return (
    <Stack gap="xs">
      <RadioGroup
        label="执行权限"
        orientation="horizontal"
        value={full ? 'full' : 'review'}
        disabled={blocked}
        options={[
          { value: 'review', label: '逐次审批' },
          { value: 'full', label: '完全访问' }
        ]}
        onChange={(value) => {
          if (blocked || (value !== 'full' && value !== 'review')) return
          if ((value === 'full') === full) return set(confirm, '')
          if (full && waitingForChat) return change()
          set(confirm, id)
        }}
      />
      {confirming && (
        <Callout title={full ? '切换为逐次审批？' : '切换为完全访问？'} tone="warning">
          {!full && <Text size="sm">{scope + '将允许中心直接执行命令、读写项目外文件和联网。'}</Text>}
          {!waitingForChat && <Text size="sm">将停止当前任务并结束对话。请新建 Chat。</Text>}
          <Row gap="xs" wrap>
            <Button size="sm" tone={full ? 'accent' : 'danger'} disabled={blocked} onPress={change}>
              确认切换
            </Button>
            <Button size="sm" variant="ghost" onPress={() => set(confirm, '')}>
              取消
            </Button>
          </Row>
        </Callout>
      )}
    </Stack>
  )
}

function nativeNotice(s: State) {
  if (s.client.direct) return connected(s)
  const { fullAccess, status, automatic } = s.native
  const armed = status === 'armed'
  const connecting = !armed && (s.chat.status === 'starting' || s.chat.status === 'idle')
  return (
    <Stack gap="xs">
      <Row wrap justify="between" gap="xs">
        <Text weight="semibold" size="sm">
          {s.client.host}
        </Text>
        <Badge tone={armed ? 'accent' : 'success'}>
          {armed ? '等待原生 Chat' : connecting ? '正在连接原生 Chat' : '原生 Chat 已接入'}
        </Badge>
      </Row>
      <Row wrap justify="between" gap="xs">
        <Text size="xs" tone={fullAccess ? 'warning' : 'neutral'}>
          {(automatic ? (s.remembered.all ? '所有本机项目' : '此项目') : '仅本次') +
            (read(page) === 'host' || !s.native.grantId
              ? ' · ' + (fullAccess ? '完全访问' : '逐次审批')
              : automatic
                ? ' · 自动授权'
                : '')}
        </Text>
        <Button
          size="sm"
          variant="ghost"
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
    </Stack>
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
  const model = c.model || n.model
  const modelLabel = model === n.model ? n.modelLabel || model : model
  return (
    <Stack gap="sm">
      {!s.client.direct && nativeNotice(s)}
      <Box background="muted" padding="sm" radius="sm" gap="xs">
        <Text size="sm" weight="medium">
          {(s.workspace?.path === n.path ? s.workspace.name : '本机项目') +
            (s.client.direct && n.status === 'active'
              ? ' · ' + agentNames[n.agy ? 'antigravity' : n.agent || 'codex']
              : '')}
        </Text>
        {!s.client.direct && (
          <Text size="xs" muted>
            {n.path}
          </Text>
        )}
        {s.client.direct && n.status === 'armed' && (
          <Row wrap gap="xs">
            {available.map((id) => (
              <Badge
                key={id}
                tone={s.nativeCommands?.[windowFor(id)] === 'changed' ? 'warning' : 'success'}
              >
                {agentNames[id] + (s.nativeCommands?.[windowFor(id)] === 'changed' ? ' · 本机' : '')}
              </Badge>
            ))}
          </Row>
        )}
        {modelLabel && <Text size="xs">{modelLabel + (n.effort ? ' · ' + n.effort : '')}</Text>}
      </Box>
      {!localOnly(s) && grantControls(s)}
      {s.client.direct && n.status === 'active' && n.fullAccess && !c.fullAccess && (
        <Text size="xs" muted>
          当前 Chat 仍按原生设置逐次审批。
        </Text>
      )}
      {n.status === 'armed' && missing && missing.length > 0 && (
        <Text size="xs" tone="warning">
          {missing.map((a) => agentNames[a]).join('、') + ' 暂不可用。'}
          {n.automatic && !s.client.direct && '如需接入新增服务，请关闭自动授权后重新授权。'}
        </Text>
      )}
      {n.status === 'armed' && s.client.direct ? (
        <Text size="xs" muted>
          {localOnly(s)
            ? '当前使用本机命令，用量不计入中心。'
            : available.some(hosted)
              ? available
                  .filter(hosted)
                  .map((id) => agentNames[id])
                  .join('、') + ' 在 Pi Chat 中选择 🔗 模型。'
              : '新建对应智能体的 Chat 即可使用中心模型。'}
        </Text>
      ) : n.status === 'armed' ? (
        <Stack gap="xs">
          <Text size="sm">
            {'新建 ' +
              (route === 'both'
                ? 'Codex 或 Antigravity'
                : route === 'antigravity'
                  ? 'Antigravity'
                  : 'Codex') +
              ' Chat，选择 ' +
              (n.fullAccess ? 'Full Access' : 'Ask') +
              '。'}
          </Text>
          {merged?.some((a) => a !== 'codex' && a !== 'antigravity') && (
            <Text size="xs" muted>
              {'Codex Chat 可选 ' +
                merged
                  .filter((a) => a !== 'antigravity')
                  .map((a) => agentNames[a])
                  .join('、')}
            </Text>
          )}
          {!n.automatic && n.expires > 0 && (
            <Text size="xs" muted>
              <RelativeTime at={n.expires} />
              到期，超时会暂停本地接入。
            </Text>
          )}
        </Stack>
      ) : (
        <Stack gap="sm">
          {s.workspace?.path !== n.path && (
            <Callout tone="warning" title="当前工作区已切换">
              <Text size="sm">请切回上方项目，或结束会话后重新授权。</Text>
            </Callout>
          )}
          {approval(s)}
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
                    c.waitSeconds
                      ? '排队中 · ' + c.waitSeconds + ' 秒'
                      : n.agy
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
                {c.waitSeconds && !c.approval ? '取消排队' : '停止本轮'}
              </Button>
            </Row>
          ) : !n.fullAccess ? (
            <Text size="xs" muted>
              本机操作在这里审批。
            </Text>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}

function workSession(s: State) {
  if (s.client.direct && s.client.status === 'online') {
    return (
      <Stack gap="sm">
        {connected(s)}
        {s.client.configuring || !s.client.agents ? (
          <Spinner label="正在同步中心模型" />
        ) : !s.client.agents.length ? (
          <Text size="sm" muted>
            等待中心为这台工作机授权智能体。
          </Text>
        ) : !s.workspace ? (
          <Text size="sm" muted>
            打开本机项目后自动接入。
          </Text>
        ) : s.native.status === 'idle' ? (
          <Text size="sm" muted>
            中心模型暂不可用，正在自动重试。
          </Text>
        ) : (
          nativeChat(s)
        )}
      </Stack>
    )
  }
  if (s.native.status !== 'idle') return nativeChat(s)
  const unpaired = !s.client.saved && (s.client.status === 'idle' || s.client.status === 'offline')
  return (
    <Stack gap="md">
      {unpaired ? pair(s) : connected(s)}
      {s.client.status === 'online' && nativeAuthorization(s)}
      {commandDetails(s)}
    </Stack>
  )
}

// 更新策略只在中心配置。工作机仅在有进度或需要处理时显示。
function updating(s: State) {
  const u = s.updates
  if (u.status === 'idle' || s.client.status !== 'online') return null
  if (u.status === 'downloading')
    return <Progress label={'正在下载插件 ' + u.offered} value={u.percent} />
  if (u.status === 'installing') return <Spinner label="正在更新插件" />
  if (u.status === 'ready')
    return (
      <Text size="xs" muted>
        {'插件 ' + u.offered + ' 将在空闲时安装'}
      </Text>
    )
  return (
    <Callout title="插件更新失败" tone="warning">
      <Text size="xs">{u.message || '请在中心重试。'}</Text>
    </Callout>
  )
}

function work(s: State) {
  const rules = s.remembered
  return (
    <Stack gap="sm">
      {workSession(s)}
      {!s.client.direct && rules.count > (s.native.automatic ? 1 : 0) && (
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
      {updating(s)}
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
            ? '提供 Codex 前，按插件说明在终端登录专用 CLI。'
            : '请先登录要提供的智能体。'}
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
  const show = !!h.invitation && read(revealed) === h.invitation
  if (!h.invitation)
    return (
      <Button
        size="sm"
        icon="link"
        variant="outline"
        disabled={read(waiting)}
        onPress={() => act({ type: 'invite' })}
      >
        生成邀请
      </Button>
    )
  return (
    <Box background="muted" padding="sm" gap="xs" radius="sm">
      <Text size="sm">
        邀请 <RelativeTime at={h.expires} />
        到期
      </Text>
      {show && (
        <Stack gap="xs">
          <CodeView label="一次性邀请" code={h.invitation} wrap maxHeight="sm" />
          <Text size="xs" tone="warning">
            复制到工作机配对，请勿公开。
          </Text>
        </Stack>
      )}
      <Row wrap gap="xs">
        <Button size="sm" variant="outline" onPress={() => set(revealed, show ? '' : h.invitation)}>
          {show ? '隐藏邀请' : '显示邀请'}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          disabled={read(waiting)}
          onPress={() => act({ type: 'invite' })}
        >
          重新生成
        </Button>
      </Row>
    </Box>
  )
}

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
  const allowed = providerIds
    .filter((id) => d.access[id]?.length)
    .map((id) => {
      const rule = d.access[id]
      return agentNames[id] + (rule && rule !== '*' ? ' (' + rule.length + ')' : '')
    })
  if (!edit || edit.id !== d.id)
    return (
      <Stack gap="xs">
        <Text size="sm" muted>
          {allowed.join(' · ') || '尚未授权智能体'}
        </Text>
        <Row wrap justify="between" gap="xs">
          <Button
            size="sm"
            variant="outline"
            disabled={!h.running || read(waiting)}
            onPress={() => editDevice(d, 'codex')}
          >
            设备权限
          </Button>
          {confirmAction(
            'revoke/' + d.id,
            '撤销授权',
            '将断开「' + d.name + '」，再次使用需重新配对。',
            { type: 'revoke', id: d.id }
          )}
        </Row>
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
      <Separator />
      <Text size="xs" muted>
        {'设备 ' + d.id.slice(0, 8)}
      </Text>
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
      {(agent === 'codex' || agent === 'cursor' || agent === 'pi') && recoverPool(h, agent)}
      {hosted(agent) && (
        <Text size="xs" muted>
          工作机在 Pi Chat 选择带 🔗 的 {agentNames[agent]} 模型。
        </Text>
      )}
      {agent === 'dsh' && (
        <Text size="xs" muted>
          使用中心 Comate 的 Zulu 1.8.1。
        </Text>
      )}
      {agent === 'opencode' && (
        <Text size="xs" muted>
          需全局安装 OpenCode 1.19.6。
        </Text>
      )}
      {agent === 'claude' && (
        <Text size="xs" muted>
          需登录 Claude Code 2.1.347。
        </Text>
      )}
      {agent === 'gemini' && (
        <Text size="xs" muted>
          中心使用 Gemini API，需 GEMINI_API_KEY。
        </Text>
      )}
      {agent === 'kimi' && (
        <Text size="xs" muted>
          中心使用 Moonshot API，需 MOONSHOT_API_KEY。
        </Text>
      )}
      {agent === 'kiro' && (
        <Text size="xs" muted>
          中心需登录 Kiro CLI 3.13.0。先读取模型核对。
        </Text>
      )}
      {agent === 'antigravity' && (
        <Text size="xs" muted>
          使用中心登录的 Antigravity CLI 1.6.3。可先读取模型，确认登录可用。
        </Text>
      )}
      {agent === 'cursor' && (
        <Text size="xs" muted>
          使用中心自建命令，脚本控制网络、代理和登录。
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
        {d.online ? '未上报插件版本，请升级工作机至 0.9.2' : '插件版本待连接后确认'}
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
    disabled: '旧版需先在工作机升级',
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

// 在窄侧栏给长文件名和域名留出折行位置。选择和持久化始终使用未经处理的标识。
function poolLabel(value: string) {
  return value.replace(/[^\s-]{17,}/gu, (word) => word.match(/.{1,12}/gu)!.join('\u200b'))
}

// 原先选中的配置已全部失效时，不自动改用其他登录。仅在用户排查设备权限时提供恢复操作。
function recoverPool(h: State['host'], agent: PoolAgent) {
  const pool = agent === 'codex' ? h.codexPool : h.profilePools[agent]
  if (
    !pool.enabled ||
    (!pool.error &&
      (!pool.accounts ||
        pool.accounts.length > 1 ||
        pool.accounts.some((row) => pool.ids.includes(row.id))))
  )
    return null
  return (
    <Stack gap="xs">
      <Text size="xs" tone="warning">
        {pool.error || '中心已选的登录不可用。'}
      </Text>
      {confirmAction(
        'default/' + agent,
        '恢复 ' + agentNames[agent] + ' 默认登录',
        '所有获准使用该智能体的工作机，新会话将使用中心默认登录。',
        agent === 'codex'
          ? { type: 'setCodexPool', enabled: false, ids: [] }
          : { type: 'setProfilePool', agent, enabled: false, ids: [] }
      )}
    </Stack>
  )
}

function accountSettings(s: State) {
  const available = multiPools(s)
  if (!available.length) return null
  const agent = available.includes(read(poolAgent)) ? read(poolAgent) : available[0]
  const codex = agent === 'codex'
  const { enabled, ids, accounts } = selection(s, agent)
  const summary = available
    .map((id) => {
      const pool = selection(s, id)
      const count = pool.accounts!.filter((row) => pool.ids.includes(row.id)).length
      return agentNames[id] + (pool.enabled ? ' ' + count : '')
    })
    .join(' · ')
  const load = (id: PoolAgent) =>
    act(id === 'codex' ? { type: 'loadCodexAccounts' } : { type: 'loadProfiles', agent: id })
  const save = (enabled: boolean, ids: string[]) =>
    act(
      agent === 'codex'
        ? { type: 'setCodexPool', enabled, ids }
        : { type: 'setProfilePool', agent, enabled, ids }
    )
  const open = read(poolOpen)
  const pending = read(waiting) || read(revoking) || s.updates.status === 'installing'
  const listed = (accounts ?? []).map((a) => a.id)
  const selected = read(poolDraft) ?? (enabled ? ids : codex ? listed : [])
  const chosen = listed.filter((id) => selected.includes(id))
  const missing = ids.filter((id) => !listed.includes(id)).length
  const tooMany = chosen.length > 32
  const changed = !enabled || chosen.length !== ids.length || chosen.some((id) => !ids.includes(id))
  return (
    <Collapsible
      title={'账号分配 · ' + summary}
      open={open}
      disabled={!open && pending}
      onChange={(v) => {
        set(poolOpen, v)
        set(showPoolHelp, false)
        set(poolDraft, null)
        if (v) return load(agent)
      }}
    >
      {open && (
        <Stack gap="sm">
          {available.length > 1 && (
            <RadioGroup
              label="分配设置"
              orientation="horizontal"
              value={agent}
              disabled={pending}
              options={available.map((value) => ({ value, label: agentNames[value] }))}
              onChange={(id) => {
                const next = available.find((value) => value === id)
                if (!next || next === agent) return
                set(poolAgent, next)
                set(showPoolHelp, false)
                set(poolDraft, null)
                return load(next)
              }}
            />
          )}
          <Row justify="between" wrap gap="xs">
            <Text size="xs" muted>
              {codex ? '仅对新会话生效' : '新会话优先选空闲项'}
            </Text>
            <Button
              size="sm"
              variant="ghost"
              icon="refresh"
              disabled={pending}
              onPress={() => load(agent)}
            >
              {codex ? '刷新账号' : '刷新'}
            </Button>
          </Row>
          {!codex && (
            <Text size="xs" muted>
              {agent === 'cursor'
                ? '只勾选可信命令，每条使用不同登录。'
                : '每个配置目录应使用不同登录。'}
            </Text>
          )}
          {accounts?.map(({ id, label, plan, session, weekly, busy, limited, unavailable: failed }) => {
            const limits = [
              session !== undefined && '5 小时剩余 ' + session + '%',
              weekly !== undefined && '周剩余 ' + weekly + '%'
            ]
              .filter(Boolean)
              .join(' · ')
            const quota = limited ? '额度受限' : limits || '额度未知'
            const unavailable = limited || !limits || session === 0 || weekly === 0
            const usage = busy ? ' · ' + busy + ' 个会话' : unavailable ? '' : ' · 空闲'
            return (
              <Checkbox
                key={id}
                label={poolLabel(label + (plan ? ' · ' + plan : ''))}
                description={
                  failed
                    ? '上次读取模型失败' + (busy ? ' · ' + busy + ' 个会话' : '')
                    : codex
                      ? quota + (unavailable ? ' · 暂不可用' : '') + usage
                      : busy
                        ? busy + ' 个会话'
                        : '空闲'
                }
                checked={chosen.includes(id)}
                disabled={pending}
                onChange={(v) => set(poolDraft, v ? [...chosen, id] : chosen.filter((x) => x !== id))}
              />
            )
          })}
          {enabled && accounts && missing > 0 && (
            <Text size="xs" tone="warning">
              {codex
                ? missing + ' 个已选账号不可用，保存后将移除。'
                : missing + ' 项已变更或移除，请重新选择。'}
            </Text>
          )}
          {tooMany && (
            <Text size="xs" tone="warning">
              最多选择 32 个账号
            </Text>
          )}
          <Row wrap gap="xs">
            <Button
              size="sm"
              tone="accent"
              disabled={pending || !chosen.length || tooMany || !changed}
              onPress={() => save(true, chosen)}
            >
              {enabled ? '保存调整' : codex ? '启用智能分配' : '启用均衡分配'}
            </Button>
            {enabled && (
              <Button size="sm" variant="ghost" disabled={pending} onPress={() => save(false, [])}>
                恢复系统默认
              </Button>
            )}
          </Row>
          {!codex && (
            <Collapsible
              title={agent === 'cursor' ? '如何添加命令' : '如何添加配置'}
              open={read(showPoolHelp)}
              onChange={(v) => set(showPoolHelp, v)}
            >
              {read(showPoolHelp) &&
                (agent === 'cursor' ? (
                  <Stack gap="xs">
                    <Text size="xs" muted>
                      在原命令旁添加使用独立登录的脚本，再点「刷新」。
                    </Text>
                    <CodeView
                      code={'%LOCALAPPDATA%\\cursor-agent\\agent-orca-work.cmd'}
                      wrap
                      maxHeight="sm"
                    />
                  </Stack>
                ) : (
                  <Stack gap="xs">
                    <Text size="xs" muted>
                      在中心终端运行下面的命令，用 /login 登录后点「刷新」。
                    </Text>
                    <CodeView code="pi --agent-dir ~/.pi/profiles/work" wrap maxHeight="sm" />
                  </Stack>
                ))}
            </Collapsible>
          )}
        </Stack>
      )}
    </Collapsible>
  )
}

// 以工作机 ID 绑定编辑中的设置。用量持续刷新时保留草稿，切换设备时重新读取。
type Period = 'today' | 'seven' | 'month'
const usageForm = atom<{ settings: UsageSettings; hourly: string } | null>(null)
const usageAdvanced = atom(false)
const quotaOpen = atom(false)
const deviceForm = atom<{
  id: string
  period: Period
  limit: DeviceLimit
  daily: string
  expanded: boolean
} | null>(null)
const modeNames = { off: '关闭', observe: '仅统计', smart: '智能限速', fixed: '固定限速' }
const periods = [
  { value: 'today', label: '今日' },
  { value: 'seven', label: '近 7 天' },
  { value: 'month', label: '本月' }
] as const

function limited(mode: UsageSettings['mode']) {
  return mode === 'smart' || mode === 'fixed'
}
function resetUsage(edit?: UsageSettings) {
  set(usageForm, edit ? { settings: edit, hourly: String(edit.hourly) } : null)
  set(usageAdvanced, false)
  set(quotaOpen, false)
}
function syncUsage(old: State | null, next: State) {
  const previous = old?.host.usage.settings
  const settings = next.host.usage.settings
  if (read(usageForm) && JSON.stringify(previous) !== JSON.stringify(settings)) resetUsage(settings)
  const edit = read(deviceForm)
  if (!edit) return
  const limit = next.host.devices.find((d) => d.id === edit.id)?.usage?.limit
  const before = old?.host.devices.find((d) => d.id === edit.id)?.usage?.limit
  if (!limit || previous?.mode !== settings.mode) set(deviceForm, null)
  else if (JSON.stringify(limit) !== JSON.stringify(before))
    set(deviceForm, { ...edit, limit, daily: String(limit.daily) })
}

function quotas(groups: UsageGroup[], settings: UsageSettings) {
  const smart = settings.mode === 'smart'
  if (!groups.length)
    return (
      smart && (
        <Text muted size="xs">
          使用 Codex 后显示额度和限速原因。
        </Text>
      )
    )
  const open = read(quotaOpen)
  const slowed = smart && groups.some((g) => g.rate < settings.hourly)
  return (
    <Collapsible
      title={'Codex 额度' + (slowed ? ' · 查看限速原因' : '')}
      open={open}
      onChange={(v) => set(quotaOpen, v)}
    >
      {open && (
        <Box maxHeight={260} scroll="y" gap="sm">
          {groups.map((g, i) => {
            const pct = (n: number) => Math.round(n * 100) / 100 + '%'
            const info = [
              g.short !== undefined && '5 小时剩 ' + pct(g.short),
              g.week !== undefined && '周剩 ' + pct(g.week),
              g.weekend !== undefined && '周末需求 ' + pct(g.weekend)
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <Stack key={i} gap="xs">
                <Row justify="between" gap="xs" wrap>
                  <Text size="sm" weight="semibold">
                    {g.label}
                  </Text>
                  {smart && (
                    <Badge tone={g.rate ? 'neutral' : 'warning'}>
                      {g.rate ? g.rate + ' 轮/小时' : '已暂停'}
                    </Badge>
                  )}
                </Row>
                {info && (
                  <Text size="xs" muted>
                    {info}
                  </Text>
                )}
                {g.target !== undefined && g.left !== undefined && (
                  <Text size="xs" muted>
                    {'今日分配 ' + pct(g.target) + ' · 还可用 ' + pct(g.left) + ' 周额度'}
                  </Text>
                )}
                {smart && g.rate < settings.hourly && g.reason && (
                  <Text size="xs" tone="warning">
                    {g.reason}
                  </Text>
                )}
                {g.at > 0 && (
                  <Text size="xs" muted>
                    更新于 <RelativeTime at={g.at} />
                  </Text>
                )}
              </Stack>
            )
          })}
        </Box>
      )}
    </Collapsible>
  )
}

function usageControls(s: State) {
  const { settings, groups, error } = s.host.usage
  const form = read(usageForm)
  const value = form?.settings ?? settings
  const smart = value.mode === 'smart'
  const active = limited(value.mode)
  const busy = read(waiting) || read(revoking) || s.updates.status === 'installing'
  const advanced = read(usageAdvanced)
  const hourly = form?.hourly ?? String(settings.hourly)
  const invalid = active && (!/^[1-9]\d{0,2}$/.test(hourly) || Number(hourly) > 600)
  // 切换到固定模式时保留已保存的周末和保留比例，避免提交已被收起的编辑值。
  const next = {
    ...(smart ? value : settings),
    mode: value.mode,
    steps: value.steps,
    hourly: active ? Number(hourly) : settings.hourly
  }
  const dirty = JSON.stringify(settings) !== JSON.stringify(next)
  const patch = (values: Partial<UsageSettings>) =>
    set(usageForm, { settings: { ...value, ...values }, hourly })
  return (
    <Collapsible
      title={'用量管理 · ' + (error ? '需要处理' : modeNames[settings.mode])}
      open={!!form}
      onChange={(v) => resetUsage(v ? settings : undefined)}
    >
      {form && (
        <Stack gap="sm">
          {error && (
            <Text size="sm" tone="danger">
              {error}
            </Text>
          )}
          <Select
            label="用量模式"
            value={value.mode}
            disabled={busy}
            options={Object.entries(modeNames).map(([value, label]) => ({ value, label }))}
            onChange={(mode) => {
              if (mode === 'off' || mode === 'observe' || mode === 'smart' || mode === 'fixed') {
                set(usageAdvanced, false)
                set(quotaOpen, false)
                if (!limited(mode)) resetUsage({ ...settings, mode })
                else patch({ mode })
              }
            }}
          />
          <Text size="xs" muted>
            {smart
              ? 'Codex 随余额调速，其他智能体用固定上限。'
              : value.mode === 'fixed'
                ? '按固定速度分配，各工作机可另设日限。'
                : value.mode === 'observe'
                  ? '只统计用量，暂停和限额均不生效。'
                  : settings.mode === 'off'
                    ? '开启后只在中心记录用量，不保存对话。'
                    : '关闭后停止统计并解除限速和暂停。'}
          </Text>
          {smart && (
            <Slider
              label="本人保留（%）"
              min={0}
              max={40}
              value={value.reserve}
              showValue
              disabled={busy}
              onChange={(reserve) => patch({ reserve })}
            />
          )}
          {active && (
            <Collapsible title="限速设置" open={advanced} onChange={(v) => set(usageAdvanced, v)}>
              {advanced && (
                <Stack gap="sm">
                  {smart && (
                    <Switch
                      label="自动学习周末用量"
                      checked={value.auto}
                      disabled={busy}
                      onChange={(auto) => patch({ auto })}
                    />
                  )}
                  {smart && (
                    <Slider
                      label={value.auto ? '学习前的周末比例（%）' : '周末用量占工作日（%）'}
                      min={10}
                      max={100}
                      value={value.weekend}
                      showValue
                      disabled={busy}
                      onChange={(weekend) => patch({ weekend })}
                    />
                  )}
                  <Input
                    label="每小时上限（轮）"
                    maxLength={3}
                    value={hourly}
                    invalid={invalid}
                    disabled={busy}
                    onChange={(v) => set(usageForm, { ...form, hourly: v })}
                  />
                  <Slider
                    label="Pi 和 Cursor 每轮调用上限"
                    min={1}
                    max={13}
                    value={value.steps}
                    showValue
                    disabled={busy}
                    onChange={(steps) => patch({ steps })}
                  />
                </Stack>
              )}
            </Collapsible>
          )}
          {invalid && (
            <Text size="xs" tone="warning">
              每小时上限需填 1 至 600 的整数。
            </Text>
          )}
          {dirty && (
            <Row gap="xs">
              <Button
                size="sm"
                tone="accent"
                disabled={busy || invalid}
                onPress={() => act({ type: 'setUsage', settings: next })}
              >
                保存用量设置
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onPress={() => resetUsage(settings)}>
                取消
              </Button>
            </Row>
          )}
          {!dirty && (smart || value.mode === 'observe') && quotas(groups, settings)}
        </Stack>
      )}
    </Collapsible>
  )
}

function tokenCount(stat: Pick<UsageSummary, 'reported' | 'turns' | 'tokens'>, rounded = false) {
  if (!stat.reported) return 'Token 未知'
  const n = stat.tokens
  const amount = rounded && n >= 10000 ? Math.round(n / 1000) / 10 + ' 万' : String(n)
  return (stat.reported < stat.turns ? '已知 ' : '') + amount + ' Token'
}
function deviceUsage(h: State['host'], d: Device) {
  const mode = h.usage.settings.mode
  if (!d.usage || mode === 'off') return null
  const usage = d.usage
  const { limit, today } = usage
  const active = limited(mode)
  const count = String(today.turns) + (active && limit.daily ? '/' + limit.daily : '') + ' 轮'
  const note =
    active && limit.paused
      ? '已暂停'
      : active && limit.daily && today.turns >= limit.daily
        ? '已达日限'
        : today.turns
          ? tokenCount(today, true)
          : ''
  const selected = read(deviceForm)
  const form = selected?.id === d.id ? selected : null
  const stats = usage[form?.period ?? 'today']
  const busy = read(waiting) || read(revoking)
  const invalid = !!form && (!/^(0|[1-9]\d{0,4})$/.test(form.daily) || Number(form.daily) > 10000)
  const next = form ? { ...form.limit, daily: Number(form.daily) } : limit
  const dirty = JSON.stringify(next) !== JSON.stringify(limit)
  return (
    <Collapsible
      title={'用量 · 今日 ' + count + (note ? ' · ' + note : '')}
      open={!!form}
      onChange={(v) =>
        set(
          deviceForm,
          v ? { id: d.id, period: 'today', limit, daily: String(limit.daily), expanded: false } : null
        )
      }
    >
      {form && (
        <Stack gap="sm">
          {active && usage.status && (
            <Text size="xs" tone="warning">
              {'最近状态 · ' + usage.status}
            </Text>
          )}
          <RadioGroup
            label="统计周期"
            labelHidden
            orientation="horizontal"
            options={periods}
            value={form.period}
            onChange={(period) => {
              if (period === 'today' || period === 'seven' || period === 'month')
                set(deviceForm, { ...form, period })
            }}
          />
          <Text size="sm" weight="semibold">
            {(stats.turns ? stats.turns + ' 轮 · ' + tokenCount(stats) : '暂无用量') +
              (stats.blocked ? ' · 拦截 ' + stats.blocked + ' 次' : '')}
          </Text>
          {stats.reported < stats.turns && (
            <Text size="xs" muted>
              {stats.turns - stats.reported + ' 轮未返回 Token'}
            </Text>
          )}
          {!!stats.models.length && (
            <Box maxHeight={200} scroll="y" gap="sm">
              {stats.models.reduce((n, m) => n + m.turns, 0) < stats.turns && (
                <Text size="xs" muted>
                  {'仅显示使用最多的 ' + stats.models.length + ' 项'}
                </Text>
              )}
              {stats.models.map((m, i) => (
                <Stack key={i} gap="xs">
                  <Text size="sm">
                    {agentNames[m.agent] +
                      ' · ' +
                      (m.model || '默认模型') +
                      (m.effort ? ' · ' + m.effort : '')}
                  </Text>
                  <Text size="xs" muted>
                    {m.turns + ' 轮 · ' + tokenCount(m)}
                  </Text>
                </Stack>
              ))}
            </Box>
          )}
          {active && (
            <Collapsible
              title="设备限额"
              open={form.expanded}
              onChange={(expanded) => set(deviceForm, { ...form, expanded })}
            >
              {form.expanded && (
                <Stack gap="sm">
                  <RadioGroup
                    label="优先级"
                    orientation="horizontal"
                    disabled={busy}
                    options={[
                      { label: '低', value: '1' },
                      { label: '普通', value: '2' },
                      { label: '高', value: '3' }
                    ]}
                    value={String(form.limit.weight)}
                    onChange={(v) =>
                      set(deviceForm, {
                        ...form,
                        limit: { ...form.limit, weight: v === '3' ? 3 : v === '1' ? 1 : 2 }
                      })
                    }
                  />
                  <Input
                    label="每日上限（轮，0 不限）"
                    value={form.daily}
                    invalid={invalid}
                    maxLength={5}
                    disabled={busy}
                    onChange={(daily) => set(deviceForm, { ...form, daily })}
                  />
                  {invalid && (
                    <Text size="xs" tone="warning">
                      每日上限需填 0 至 10000 的整数。
                    </Text>
                  )}
                  <Switch
                    label="暂停新请求"
                    checked={form.limit.paused}
                    disabled={busy}
                    onChange={(paused) => set(deviceForm, { ...form, limit: { ...form.limit, paused } })}
                  />
                  {dirty && (
                    <Button
                      size="sm"
                      tone="accent"
                      disabled={busy || invalid}
                      onPress={() => act({ type: 'setDeviceLimit', id: d.id, limit: next })}
                    >
                      保存设备限额
                    </Button>
                  )}
                </Stack>
              )}
            </Collapsible>
          )}
        </Stack>
      )}
    </Collapsible>
  )
}

function hostPanel(s: State) {
  const h = s.host
  const count = h.devices.length
  const online = h.devices.filter((d) => d.online).length
  const pairing = !!h.invitation || h.pending.length > 0
  return (
    <Stack gap="sm">
      {h.running ? (
        <Stack gap="xs">
          <Row justify="between" wrap gap="xs">
            <Badge tone="success">中心已启动</Badge>
            {confirmAction('stop', '停止中心', '将断开所有工作机，正在运行的任务会停止。', {
              type: 'stopHost'
            })}
          </Row>
          <Text size="xs" muted>
            {h.address + ':' + h.port + (h.autoStart ? ' · 自动启动' : '')}
          </Text>
          {pairing && invites(h)}
        </Stack>
      ) : (
        startHost(s)
      )}
      <Switch
        label="自动更新工作机"
        checked={h.autoUpdate}
        disabled={read(waiting) || s.updates.status === 'installing'}
        onChange={(enabled) => act({ type: 'setAutoUpdate', enabled })}
      />
      {accountSettings(s)}
      {usageControls(s)}
      <Separator />
      <Row justify="between" wrap gap="xs">
        <Text size="sm" weight="semibold">
          {'工作机  ' + online + '/' + count + ' 在线'}
        </Text>
        {h.running && !pairing && invites(h)}
      </Row>
      {!count && (
        <Text muted size="sm">
          {h.running ? '将邀请粘贴到工作机，在这里确认配对。' : '还没有配对的工作机。'}
        </Text>
      )}
      {h.devices.map((d) => (
        <Box key={d.id} padding="sm" gap="xs" border radius="sm">
          <Row justify="between" wrap gap="xs">
            <Text weight="semibold" size="sm">
              {d.name}
            </Text>
            <Badge tone={d.online ? 'success' : 'neutral'}>{d.online ? '在线' : '离线'}</Badge>
          </Row>
          {h.devices.some((other) => other.id !== d.id && other.name === d.name) &&
            read(editing)?.id !== d.id && (
              <Text muted size="xs">
                {'设备 ' + d.id.slice(0, 8)}
              </Text>
            )}
          {deviceUpdate(d, h.running)}
          {deviceUsage(h, d)}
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
            onPress={async () => {
              await act({ type: 'refresh' })
              if (read(page) === 'host') await discoverPools()
            }}
          />
        </Row>
      </Row>
      {s && s.native.status !== 'idle' && active === 'host' && nativeNotice(s)}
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
            resetUsage()
            set(deviceForm, null)
            set(confirm, '')
            set(revealed, '')
            set(poolOpen, false)
            set(poolAgent, multiPools(s)[0] ?? 'codex')
            set(poolDraft, null)
            set(showPoolHelp, false)
            if (v === 'host') return discoverPools()
          }}
        >
          <Tab value="work" label={s.chat.approval ? '本机工作 · 待批' : '本机工作'} icon="terminal">
            {active === 'work' &&
              (!s.client.direct || s.client.status !== 'online') &&
              nativeProtection(s)}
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
    </Stack>
  )
}
