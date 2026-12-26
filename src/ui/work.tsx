import {
  atom,
  Badge,
  Button,
  Callout,
  Collapsible,
  Heading,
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
import { confirming, guarded, localName, nameInput, note, refreshButton } from './parts'
import { diagnosticsButton } from './diagnostics'
import { act, busy, confirm, installing, invitation, locked } from './store'

const more = atom(false)

function pair(s: State) {
  const text = read(invitation).trim()
  const name = localName(s).trim()
  const ready = s.runtime.status === 'ready' && !!text && !!name && !busy()
  const submit = () => ready && act({ type: 'pair', invitation: text, name })
  return (
    <Stack gap="sm">
      <Stack gap="xs">
        <Text weight="semibold">连接你的中心</Text>
        {note('在中心的「工作机」旁点「添加」，把邀请粘贴到这里。')}
      </Stack>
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
  if (s.sessions.length) return ['使用中', 'success']
  if (s.client.configuring || !s.client.agents) return ['同步中', 'neutral']
  return s.native.status === 'armed' ? ['已就绪', 'success'] : ['未接入', 'warning']
}

function header(s: State) {
  const [label, tone] = status(s)
  return (
    <Row justify="between" gap="xs">
      <Row gap="xs">
        <Text weight="semibold" truncate>
          {s.client.host || '中心'}
        </Text>
        <Badge tone={tone}>{label}</Badge>
      </Row>
      {refreshButton()}
    </Row>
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
          onPress={() => act({ type: 'disconnect' })}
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

function permission(s: State) {
  const { grantId, fullAccess, path } = s.native
  if (!grantId) return null
  const key = 'full/' + grantId
  const project = '「' + s.workspace?.name + '」'
  const here = s.client.status === 'online' && s.workspace?.path === path && !installing(s)
  const change = (full: boolean) => act({ type: 'setFullAccess', grantId, fullAccess: full })
  return (
    <Stack gap="xs">
      <Switch
        label="完全访问"
        checked={fullAccess}
        disabled={!here || (fullAccess ? locked() : busy())}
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
          '中，全部中心模型可以用你的身份执行命令、改动项目外的文件和联网，不再询问。' +
          (s.sessions.some((session) => session.path === path)
            ? '这个项目里正在运行的任务会停止，需要重新发送。'
            : ''),
        () => change(true)
      ) ??
        note(
          fullAccess
            ? '仅限' + project + '。命令和文件修改不再询问。'
            : project + '执行命令和修改文件前先问你。',
          fullAccess ? 'warning' : undefined
        )}
    </Stack>
  )
}

function activity({ id, agent, model, label, effort, project, ...session }: Session) {
  const { status, approval, waitSeconds, fullAccess } = session
  const running = status === 'busy'
  return (
    <Stack key={id} gap="xs">
      <Text size="sm" weight="medium">
        {[agentNames[agent], label || model, effort].filter(Boolean).join(' · ')}
      </Text>
      {note(project + (fullAccess ? ' · 完全访问' : ''))}
      {(running || status === 'starting') && (
        <Row justify="between" gap="xs">
          {approval ? (
            <Text size="sm" tone="warning">
              等你确认
            </Text>
          ) : (
            <Spinner
              label={
                !running ? '正在接入' : waitSeconds ? '排队中 · ' + waitSeconds + ' 秒' : '正在处理'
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
              {waitSeconds && !approval ? '取消排队' : '停止'}
            </Button>
          )}
        </Row>
      )}
    </Stack>
  )
}

function ready(s: State) {
  const available = s.native.providers ?? []
  const missing = s.client.agents?.filter((id) => !available.includes(id)) ?? []
  const names = (ids: typeof available) => ids.map((id) => agentNames[id]).join('、')
  return (
    <Stack gap="xs">
      <Text size="sm">新建 Pi Chat，选择带 🔗 的模型。</Text>
      {note(names(available))}
      {missing.length > 0 && note(names(missing) + ' 暂不可用，请检查中心的登录。', 'warning')}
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
  if (u.status === 'idle' || s.client.status !== 'online') return null
  if (u.status === 'downloading')
    return <Progress label={'正在下载插件 ' + u.offered} value={u.percent} />
  if (u.status === 'installing') return <Spinner label="正在更新插件" />
  if (u.status === 'ready') return note('插件 ' + u.offered + ' 会在空闲时安装。')
  return note('插件更新失败。' + (u.message || '请在中心重试。'), 'warning')
}

function options(s: State) {
  const online = s.client.status === 'online'
  const opened = read(more)
  return (
    <Collapsible title="更多" open={opened} onChange={(v) => set(more, v)}>
      {opened && (
        <Stack gap="xs">
          {!!s.client.chats && (
            <Stack gap="xs">
              {note('保存了 ' + s.client.chats + ' 份聊天记录，可在 Pi 的历史会话里继续。')}
              {guarded(
                'clearHistory',
                '清除聊天记录',
                '删除这台电脑上的聊天记录，以及中心为它保存的 Codex 会话。清除后不能恢复。',
                { type: 'clearHistory' }
              )}
            </Stack>
          )}
          {note('断开或停用插件后，Pi 恢复本机设置。')}
          {guarded(
            'forget',
            '移除中心',
            s.client.chats
              ? '再次使用需要重新配对。聊天记录仍留在这台电脑上，不需要的话请先清除。'
              : '再次使用需要重新配对。',
            { type: 'forget' },
            {
              beside: online && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy()}
                  onPress={() => act({ type: 'disconnect' })}
                >
                  断开连接
                </Button>
              )
            }
          )}
          {note(s.name)}
        </Stack>
      )}
    </Collapsible>
  )
}

export function work(s: State) {
  const { status: link, saved } = s.client
  if (!saved && (link === 'idle' || link === 'offline'))
    return (
      <Stack gap="sm">
        {commands(s)}
        {pair(s)}
        {diagnosticsButton()}
      </Stack>
    )
  const online = link === 'online'
  return (
    <Stack gap="sm">
      {header(s)}
      {(link === 'pending' || link === 'connecting') && connecting(s)}
      {(link === 'offline' || link === 'idle') && (
        <Button
          icon="link"
          variant="solid"
          tone="accent"
          disabled={s.runtime.status !== 'ready' || busy()}
          onPress={() => act({ type: 'reconnect' })}
        >
          重新连接
        </Button>
      )}
      {commands(s)}
      {online && s.sessions.map(activity)}
      {online && s.sessions.length > 0 && <Separator />}
      {online && session(s)}
      {online && s.nativeCommands?.pi !== 'changed' && permission(s)}
      {updating(s)}
      {saved && (online || link === 'offline') && (
        <Stack gap="xs">
          <Separator />
          {options(s)}
        </Stack>
      )}
      {diagnosticsButton()}
    </Stack>
  )
}
