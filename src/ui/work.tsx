import {
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  Heading,
  IconButton,
  Input,
  Progress,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type Tone
} from 'orca'
import { agentNames, type NativeCommand, type Session, type State } from '../protocol'
import { tokens, usagePrice } from '../usage-format'
import { aliasField } from './aliases'
import { usagePanel } from './device'
import { confirming, entry, guarded, localName, nameInput, note, refreshButton, withHelp } from './parts'
import { diagnosticsButton } from './diagnostics'
import {
  act,
  addingCenter,
  busy,
  centersOf,
  confirm,
  idleExpanded,
  installing,
  invitation,
  locked,
  revoking,
  selectedCenterId,
  sessionAccessKey,
  workMore,
  workUsage,
  type ClientState
} from './store'

const displayName = (c: ClientState) => c.title || c.alias || c.host || '中心'
const originalName = (c: ClientState) => (c.alias && c.host && c.alias !== c.host ? c.host : '')
const forgetKey = (id: string) => 'forget:' + id
const removable = (c: ClientState) =>
  !!c.id && c.saved && (c.status === 'offline' || c.status === 'connecting' || c.status === 'idle')
const forgetImpact = (c: ClientState, online: boolean) =>
  '从本机移除「' +
  displayName(c) +
  '」的配对。' +
  (online ? '' : '无需连接中心。') +
  '再次使用需要重新配对。' +
  (c.chats ? '聊天记录仍留在这台电脑上，不需要的话请先清除。' : '')

function removeButton(c: ClientState) {
  const id = c.id
  if (!id || !removable(c)) return null
  return (
    <IconButton
      icon="delete"
      size="sm"
      variant="ghost"
      label={'移除「' + displayName(c) + '」'}
      tooltip="从此电脑移除这个中心"
      disabled={locked()}
      onPress={() => set(confirm, forgetKey(id))}
    />
  )
}

function confirmRemoval(c: ClientState) {
  const centerId = c.id
  if (!centerId || !removable(c)) return null
  return confirming(forgetKey(centerId), '移除中心', forgetImpact(c, false), () =>
    act({ type: 'forget', centerId, offlineOnly: true })
  )
}

// 多中心时每个中心自己的操作带上编号；旧单中心状态没有编号时保持原动作。
function centerAction(s: State) {
  const id = selectedCenterId(s)
  return id ? { centerId: id } : {}
}

function pair(s: State) {
  const text = read(invitation).trim()
  const name = localName(s).trim()
  const ready = !!text && !!name && !busy()
  const submit = async () => {
    if (!ready) return
    if (await act({ type: 'pair', invitation: text, name })) {
      set(invitation, '')
      set(addingCenter, false)
    }
  }
  return (
    <Stack gap="sm">
      {withHelp(
        '配对',
        '在中心的「工作机」旁点「添加」，把邀请粘贴到这里。',
        <Text weight="semibold">连接你的中心</Text>
      )}
      <Input
        type="password"
        maxLength={1024}
        label="一次性邀请"
        value={read(invitation)}
        onChange={(v) => set(invitation, v)}
        onSubmit={submit}
        disabled={busy()}
      />
      {nameInput(s)}
      <Button icon="link" variant="solid" tone="accent" disabled={!ready} onPress={submit}>
        连接
      </Button>
    </Stack>
  )
}

function status(s: State): [string, Tone] {
  switch (s.client.status) {
    case 'pending':
      return ['待确认', 'warning']
    case 'connecting':
      return ['连接中', 'neutral']
    case 'online':
      break
    default:
      return ['已断开', 'neutral']
  }
  if (s.nativeCommands?.pi === 'changed') return ['未接入', 'warning']
  if (s.sessions.some((x) => x.centerId === s.client.id && (x.status !== 'ready' || x.approval)))
    return ['使用中', 'success']
  if (s.client.configuring || !s.client.agents) return ['同步中', 'neutral']
  return s.native.status === 'armed' ? ['已就绪', 'success'] : ['未接入', 'warning']
}

function linkStatus(c: ClientState): [string, Tone] {
  switch (c.status) {
    case 'pending':
      return ['待确认', 'warning']
    case 'connecting':
      return ['连接中', 'neutral']
    case 'online':
      return ['已连接', 'success']
    default:
      return ['已断开', 'neutral']
  }
}

const modelHelp = '新建 Pi Chat，选择带 🔗 的模型。'
const providers = (s: State) => (s.native.providers ?? []).map((id) => agentNames[id]).join('、')

function header(s: State) {
  const single = centersOf(s).length === 1
  const [label, tone] = status(s)
  const name = displayName(s.client)
  const original = originalName(s.client)
  const opened = read(addingCenter)
  const compact =
    s.sessions.length > 0 &&
    s.client.status === 'online' &&
    s.nativeCommands?.pi !== 'changed' &&
    s.native.status === 'armed' &&
    !!s.client.agents?.length
  const bar = (
    <Box direction="row" align="center" gap="xs">
      <Box grow minWidth={0} direction="row" align="center" gap="xs">
        <Text weight="semibold" truncate>
          {name}
        </Text>
        <Badge tone={tone}>{label}</Badge>
      </Box>
      <Row gap="none">
        {single && removeButton(s.client)}
        <IconButton
          size="sm"
          variant="ghost"
          icon={opened ? 'close' : 'add'}
          label={opened ? '收起添加中心' : '添加中心'}
          disabled={busy()}
          onPress={() => set(addingCenter, !opened)}
        />
        {refreshButton()}
      </Row>
    </Box>
  )
  return (
    <Stack gap="xs">
      {compact ? withHelp('模型使用', [providers(s), modelHelp].filter(Boolean).join('。'), bar) : bar}
      {original && note('原名 ' + original)}
      {single && confirmRemoval(s.client)}
    </Stack>
  )
}

function centerList(s: State) {
  const list = centersOf(s)
  if (list.length <= 1) return null
  const currentId = selectedCenterId(s)
  return (
    <Stack gap="xs">
      <Text size="sm" weight="semibold">
        我的中心
      </Text>
      <Stack gap="none">
        {list.map((c, index) => {
          const name = displayName(c)
          const original = originalName(c)
          const selected = c.id ? c.id === currentId : c === s.client
          const [label, tone] = selected ? status(s) : linkStatus(c)
          return (
            <Stack key={c.id || 'center-' + index} gap="xs">
              {entry(
                c.id || 'center-' + index,
                name,
                !selected && c.id ? () => act({ type: 'selectCenter', id: c.id! }) : undefined,
                <Row gap="xs" align="center">
                  <Badge tone={tone}>{label}</Badge>
                  {removeButton(c)}
                </Row>,
                original ? '原名 ' + original : undefined
              )}
              {confirmRemoval(c)}
            </Stack>
          )
        })}
      </Stack>
    </Stack>
  )
}

function connecting(s: State) {
  const pending = s.client.status === 'pending'
  return (
    <Stack gap="sm">
      {pending ? (
        <Stack gap="xs">
          <Heading>{s.client.code}</Heading>
          {note('中心显示相同号码时，在中心点「允许」。')}
        </Stack>
      ) : (
        <Spinner label="正在连接中心" />
      )}
      <Row>
        <Button
          size="sm"
          variant="outline"
          disabled={busy()}
          onPress={() => act({ type: 'disconnect', ...centerAction(s) })}
        >
          取消连接
        </Button>
      </Row>
    </Stack>
  )
}

// 用户改过 Pi 的命令时不擅自覆盖。其他几项是旧版本留下的，确认后不再提示。
function commands(s: State) {
  const changed = (['pi', 'codex', 'cursor', 'antigravity'] as NativeCommand[]).filter(
    (id) => s.nativeCommands?.[id] === 'changed'
  )
  return changed.map((target) => {
    const takeover = target === 'pi' && s.client.status === 'online'
    return (
      <Callout key={target} tone="warning" title={agentNames[target] + ' 的启动命令被手动改过'}>
        <Stack gap="xs">
          <Text size="xs">
            {takeover ? 'Pi Chat 正在使用本机账号，不经过中心。' : '没有自动还原，以免覆盖你的修改。'}
          </Text>
          <Row>
            <Button
              size="sm"
              variant="outline"
              disabled={locked() || installing(s)}
              onPress={() => act({ type: 'keepCommand', target })}
            >
              {takeover ? '重新接入中心' : '保留现值'}
            </Button>
          </Row>
        </Stack>
      </Callout>
    )
  })
}

function showProjectAccess(s: State) {
  return (
    s.client.status === 'online' &&
    s.nativeCommands?.pi !== 'changed' &&
    !!s.native.grantId &&
    !!s.workspace &&
    s.workspace.path === s.native.path
  )
}

function permission(s: State) {
  const { grantId, fullAccess } = s.native
  if (!grantId || !showProjectAccess(s)) return null
  const key = 'full/' + grantId
  const project = '「' + s.workspace?.name + '」'
  const change = (full: boolean) => act({ type: 'setFullAccess', grantId, fullAccess: full })
  return (
    <Stack gap="xs">
      <Switch
        label={(centersOf(s).length > 1 ? displayName(s.client) + ' · ' : '') + project + '完全访问'}
        checked={fullAccess}
        disabled={installing(s) || read(revoking) || (!fullAccess && busy())}
        onChange={(full) => {
          if (full === fullAccess) return
          // 收回权限立即生效，放开权限需要确认。
          if (!full) return change(false)
          set(confirm, key)
        }}
      />
      {confirming(
        key,
        '开启完全访问',
        '在' +
          project +
          '中，所选中心的直连模型可以用你的身份执行命令、改动项目外的文件和联网，不再询问。中转模型仍逐次审批。确认后立即生效，不打断正在运行的任务。重启后仍有效。',
        () => change(true)
      )}
    </Stack>
  )
}

function compactionText({ elapsedSeconds, timeoutSeconds }: NonNullable<Session['compaction']>) {
  if (timeoutSeconds === undefined) return '已等待 ' + elapsedSeconds + ' 秒'
  const limit = timeoutSeconds % 60 === 0 ? timeoutSeconds / 60 + ' 分钟' : timeoutSeconds + ' 秒'
  if (elapsedSeconds >= timeoutSeconds) return '已等待 ' + limit + '，等待中心确认结果'
  return '已等待 ' + elapsedSeconds + ' 秒 · 最长 ' + limit
}

function responseWaitText({
  elapsedSeconds,
  attempt,
  maxAttempts
}: NonNullable<Session['responseWait']>) {
  const parts = ['已等待 ' + elapsedSeconds + ' 秒']
  if (attempt !== undefined) {
    parts.push('第 ' + attempt + ' 次重试')
    if (maxAttempts !== undefined) parts.push('最多 ' + maxAttempts + ' 次')
  }
  return parts.join(' · ')
}

// 已由当前项目开关说明的权限不再重复。其他项目和中心必须单独标明。
function sessionPermission(s: State, session: Session) {
  const { id, access, fullAccess, centerId, approval } = session
  if (!access) return fullAccess ? note('完全访问') : null
  if (access === 'relay') return note('中转 · 逐次审批')
  if (access === 'project') {
    const here =
      centerId === s.client.id &&
      session.path === s.native.path &&
      s.native.fullAccess &&
      showProjectAccess(s)
    return here ? null : note('项目完全访问')
  }
  if (access === 'session')
    return (
      <Button
        size="xs"
        variant="ghost"
        tone="warning"
        tooltip="撤销本会话完全访问，正在以完全访问运行的任务会停止"
        disabled={installing(s) || read(revoking)}
        onPress={() => act({ type: 'setSessionAccess', id, fullAccess: false })}
      >
        撤销会话授权
      </Button>
    )
  if (fullAccess) return note('已撤销，本轮仍有完全访问权限', 'warning')
  // 正在审批时直接用顶端的卡片处理，不给同一会话提供第二个授权入口。
  if (approval) return null
  const online = centerId
    ? centersOf(s).some((c) => c.id === centerId && c.status === 'online')
    : s.client.status === 'online'
  if (!online || installing(s)) return note('逐次审批')
  return (
    <Button
      size="xs"
      variant="ghost"
      tooltip="当前逐次审批。开启完全访问，仅限本会话"
      disabled={locked()}
      onPress={() => set(confirm, sessionAccessKey(id))}
    >
      会话授权
    </Button>
  )
}

function keepVisible({ access, fullAccess }: Session) {
  return access === 'session' || (fullAccess && (!access || access === 'ask'))
}

function activity(s: State, session: Session) {
  const { id, agent, model, label, effort, project, center, centerId } = session
  const { status, approval, waitSeconds, compaction, responseWait } = session
  const running = status === 'busy'
  const idle = status === 'ready' && !approval
  const showCenter = centersOf(s).length > 1 || centerId !== s.client.id
  const place = [project, showCenter && center].filter(Boolean).join(' · ')
  const pinned = idle && keepVisible(session)
  const waiting = running && !approval && !compaction && !waitSeconds && responseWait
  const queued = running && !approval && !compaction && !!waitSeconds
  const access = sessionPermission(s, session)
  return (
    <Box
      key={id}
      background={idle ? 'none' : 'muted'}
      padding={idle ? 'none' : 'sm'}
      radius="md"
      gap="xs"
    >
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="sm" weight="semibold">
          {pinned ? place + ' · 空闲' : place}
        </Text>
        {idle ? (
          access
        ) : (
          <Row gap="xs" align="center">
            {approval ? (
              <Text size="sm" tone="warning">
                等你确认
              </Text>
            ) : (
              <Spinner
                label={
                  !running
                    ? '正在接入'
                    : compaction
                      ? '正在压缩上下文'
                      : queued
                        ? '排队中 · ' + waitSeconds + ' 秒'
                        : waiting
                          ? waiting.phase === 'retrying'
                            ? '正在重试'
                            : '正在等待模型响应'
                          : '正在处理'
                }
              />
            )}
            {running && (
              <Button
                icon="stop"
                variant="outline"
                size="sm"
                disabled={locked()}
                onPress={() => act({ type: 'cancel', id })}
              >
                {queued ? '取消排队' : '停止'}
              </Button>
            )}
          </Row>
        )}
      </Row>
      <Row justify="between" align="center" gap="xs" wrap>
        {note([agentNames[agent], label || model, effort].filter(Boolean).join(' · '))}
        {!idle && access}
      </Row>
      {running && compaction && !approval && note(compactionText(compaction))}
      {waiting && note(responseWaitText(waiting))}
      {session.access === 'ask' &&
        !approval &&
        confirming(
          sessionAccessKey(id),
          '开启本会话完全访问',
          '仅限「' +
            place +
            '」的这次会话。直连模型可以用你的身份执行命令、改动项目外的文件和联网，不再询问。确认后立即生效，不打断正在运行的任务。关闭或断开后失效。',
          () => act({ type: 'setSessionAccess', id, fullAccess: true })
        )}
    </Box>
  )
}

function sessions(s: State) {
  if (!s.sessions.length) return null
  const active: Session[] = []
  const granted: Session[] = []
  const idle: Session[] = []
  for (const session of s.sessions) {
    if (session.status !== 'ready' || session.approval) active.push(session)
    // 即便会话空闲，也不能把临时授权的撤销入口和撤权过渡提示折起来。
    else if (keepVisible(session)) granted.push(session)
    else idle.push(session)
  }
  const expanded = read(idleExpanded)
  return (
    <Stack gap="sm">
      {active.map((x) => activity(s, x))}
      {granted.map((x) => activity(s, x))}
      {idle.length > 0 && (
        <Collapsible
          title={(granted.length ? '其他空闲会话 · ' : '空闲会话 · ') + idle.length}
          open={expanded}
          onChange={(open) => {
            if (!open && idle.some((x) => read(confirm) === sessionAccessKey(x.id))) set(confirm, '')
            set(idleExpanded, open)
          }}
        >
          {expanded && <Stack gap="sm">{idle.map((x) => activity(s, x))}</Stack>}
        </Collapsible>
      )}
    </Stack>
  )
}

function ready(s: State) {
  const available = s.native.providers ?? []
  const missing =
    s.client.agents?.filter((id) => !available.includes(id) || s.client.catalogErrors?.[id]) ?? []
  if (s.sessions.length && !s.client.hasRelays && !s.client.canRelay && !missing.length) return null
  return (
    <Stack gap="xs">
      {!s.sessions.length && withHelp('模型使用', modelHelp, note(providers(s)))}
      {s.client.hasRelays &&
        note(
          '标为「中转」的模型会经另一台中心处理。两台中心均可见对话和工具数据，命令和修改始终在本机逐次审批。',
          'warning'
        )}
      {s.client.canRelay &&
        withHelp('二次分享', '可在「中心」页给其他工作机勾选直连模型。', note('此中心已允许二次分享。'))}
      {missing.map((id) =>
        note(
          agentNames[id] +
            (available.includes(id) ? ' 本次同步失败，暂用原目录。' : ' 暂不可用。') +
            (s.client.catalogErrors?.[id] ?? '请稍后刷新模型。'),
          'warning'
        )
      )}
    </Stack>
  )
}

function session(s: State) {
  if (s.nativeCommands?.pi === 'changed') return null
  if (!s.client.agents) return <Spinner label="正在读取设备权限" />
  if (!s.client.agents.length) return note('中心还没有为这台电脑开放模型，请在中心的设备页里选择。')
  if (s.native.status === 'armed') return ready(s)
  return s.client.configuring ? (
    <Spinner label="正在同步中心模型" />
  ) : (
    note('中心模型暂不可用，会自动重试。')
  )
}

// 更新策略只在中心配置。这里仅在有进度或需要处理时显示。
function updating(s: State) {
  const u = s.updates
  if (u.status === 'idle') return null
  const git = u.source === 'git'
  if (u.status === 'downloading')
    return git ? (
      note('正在核对插件 ' + u.offered + ' 的版本。')
    ) : (
      <Progress label={'正在下载插件 ' + u.offered} value={u.percent} />
    )
  if (u.status === 'installing')
    return <Spinner label={git ? 'Orca 正在从 GitHub 更新插件' : '正在更新插件'} />
  if (u.status === 'ready') return note('插件 ' + u.offered + ' 会在空闲时安装。')
  return note('插件更新失败。' + (u.message || '请在中心重试。'), 'warning')
}

// 选中中心上报的本机五周期用量，复用设备详情里的统计组件。
function ownUsage(s: State) {
  const data = s.client.usage
  if (data === undefined)
    return s.client.id && s.client.status === 'online' && s.client.agents
      ? note('尚未收到本机用量。请确认中心支持用量同步。')
      : null
  if (data === 'off') return null
  if (data === 'error') return note('暂时无法读取本机用量。', 'warning')
  const opened = read(workUsage)
  const { today } = data
  return (
    <Stack gap="none">
      <Collapsible title="我的用量" open={opened} onChange={(v) => set(workUsage, v)}>
        {opened && usagePanel(data, null)}
      </Collapsible>
      {/* 折叠标题的 description 只显示一行。按项换行，避免窄栏截掉估价或拦截次数。 */}
      {!opened && (
        <Row justify="between" gap="xs" wrap>
          {note(today.turns ? '今日 ' + today.turns + ' 轮' : '今日未使用')}
          {today.turns > 0 && note(tokens(today))}
          {today.turns > 0 && note(usagePrice(today))}
          {today.blocked > 0 && note('拦截 ' + today.blocked + ' 次', 'warning')}
        </Row>
      )}
    </Stack>
  )
}

function options(s: State) {
  const online = s.client.status === 'online'
  const opened = read(workMore)
  const id = selectedCenterId(s)
  return (
    <Collapsible title="更多" open={opened} onChange={(v) => set(workMore, v)}>
      {opened && (
        <Stack gap="sm">
          {s.client.usage === 'off' && note('中心已关闭用量统计。')}
          {id && (
            <Stack gap="xs">
              <Text size="sm" weight="medium">
                中心备注
              </Text>
              {aliasField({
                kind: 'center',
                id,
                current: s.client.alias,
                original: s.client.host || '中心'
              })}
            </Stack>
          )}
          {!!s.client.chats && (
            <Stack gap="xs">
              {withHelp(
                '聊天记录',
                '可在 Pi 的历史会话里继续。',
                note('保存了 ' + s.client.chats + ' 份聊天记录。')
              )}
              {guarded(
                'clearHistory',
                '清除聊天记录',
                '删除这台电脑上的聊天记录，以及所有已配对中心为它保存的 Codex 会话。清除后不能恢复。',
                { type: 'clearHistory' }
              )}
            </Stack>
          )}
          {guarded(
            'forget',
            '移除中心',
            forgetImpact(s.client, online),
            { type: 'forget', ...centerAction(s) },
            {
              beside: online && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy()}
                  onPress={() => act({ type: 'disconnect', ...centerAction(s) })}
                >
                  断开连接
                </Button>
              )
            }
          )}
          {withHelp('本机设置', '手动断开最后一个中心或停用插件后，Pi 恢复本机设置。', note(s.name))}
        </Stack>
      )}
    </Collapsible>
  )
}

export function work(s: State) {
  const list = centersOf(s)
  const { status: link, saved } = s.client
  if (!list.length && !saved && (link === 'idle' || link === 'offline'))
    return (
      <Stack gap="sm">
        {commands(s)}
        {pair(s)}
        {diagnosticsButton()}
      </Stack>
    )
  const online = link === 'online'
  const adding = read(addingCenter)
  return (
    <Stack gap="sm">
      {header(s)}
      {adding && (
        <Box background="muted" padding="sm" radius="md" gap="xs">
          {pair(s)}
          <Row>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy()}
              onPress={() => {
                set(addingCenter, false)
                set(invitation, '')
              }}
            >
              取消
            </Button>
          </Row>
        </Box>
      )}
      {(link === 'pending' || link === 'connecting') && connecting(s)}
      {(link === 'offline' || link === 'idle') && (
        <Button
          icon="link"
          variant="solid"
          tone="accent"
          disabled={busy()}
          onPress={() => act({ type: 'reconnect', ...centerAction(s) })}
        >
          重新连接
        </Button>
      )}
      {commands(s)}
      {sessions(s)}
      {s.sessions.length > 0 && <Separator />}
      {permission(s)}
      {online && session(s)}
      {centerList(s)}
      {ownUsage(s)}
      {updating(s)}
      {saved && link !== 'pending' && (
        <Stack gap="xs">
          <Separator />
          {options(s)}
        </Stack>
      )}
      {diagnosticsButton()}
    </Stack>
  )
}
