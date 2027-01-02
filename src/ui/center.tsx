import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  CodeView,
  Collapsible,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Text,
  type IconName,
  type Tone
} from 'orca'
import { providerIds, type Device, type DeviceGroup, type State } from '../protocol'
import { groupToday, percent, tokens, usagePrice } from '../usage-format'
import { accessPage, devicePage, groupPage, updatePhase } from './device'
import { groupOptions, modelSummary, newGroupPage } from './groups'
import { diagnosticsButton } from './diagnostics'
import { addressSelect, endpoint, interfaceLabel } from './listen'
import { localName, nameInput, note, refreshButton, withHelp } from './parts'
import { settingsPage } from './settings'
import {
  act,
  address,
  busy,
  current,
  go,
  inviteDraft,
  listening,
  locked,
  pairingGroups,
  port,
  resume,
  revealed,
  view
} from './store'

const adding = atom(false)
// 节点默认收起。本次侧栏按稳定编号记住手动展开的分组，刷新和改名不影响选择。
const expandedGroups = atom<string[]>([])

// 配对请求等着人处理，在中心的每一层都显示。
function requests(s: State) {
  return s.host.pending.map((p) => {
    const choices = read(pairingGroups)
    const selected = choices.find((c) => c.id === p.id && c.code === p.code)
    const group = s.host.groups.find((g) => g.id === selected?.groupId)
    return (
      <Callout key={p.id} title={p.name + ' 请求配对'} tone="warning" icon="link">
        <Stack gap="xs">
          <Heading>{p.code}</Heading>
          <Text size="xs">工作机显示相同号码时再允许。</Text>
          {s.host.groups.length > 0 && (
            <Select
              label="配对后加入"
              options={groupOptions(s)}
              value={group?.id ?? 'none'}
              disabled={busy()}
              onChange={(groupId) => {
                const others = choices.filter((c) => c.id !== p.id)
                set(
                  pairingGroups,
                  groupId === 'none' ? others : [...others, { id: p.id, code: p.code, groupId }]
                )
              }}
            />
          )}
          {group && note('配对后立即生效 · ' + modelSummary(group))}
          <Row gap="xs">
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              disabled={busy() || !p.code}
              onPress={async () => {
                if (
                  !(await act({
                    type: 'decide',
                    id: p.id,
                    accept: true,
                    ...(group && { groupId: group.id, code: p.code })
                  }))
                )
                  return
                // 已选组的工作机直接沿用组配置，未分组的进入设备页选择。
                if (group) return
                const known = read(current)?.host.devices.some((d) => d.id === p.id)
                if (known && read(view).at === 'home') go({ at: 'device', id: p.id })
              }}
            >
              号码一致，允许
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy()}
              onPress={() => act({ type: 'decide', id: p.id, accept: false })}
            >
              拒绝
            </Button>
          </Row>
        </Stack>
      </Callout>
    )
  })
}

function settingsButton() {
  return (
    <IconButton
      icon="settings"
      label="中心设置"
      size="sm"
      variant="ghost"
      onPress={() => go({ at: 'settings' })}
    />
  )
}

function start(s: State) {
  const h = s.host
  const ips = h.addresses
  const selected =
    [read(address), h.address].find((x) => ips.length && (x === 'all' || ips.includes(x))) ||
    ips.find((x) => x !== '127.0.0.1') ||
    ips[0] ||
    ''
  const digits = read(port) ?? String(h.port)
  const valid = /^\d{4,5}$/.test(digits) && Number(digits) >= 1024 && Number(digits) <= 65535
  const name = localName(s).trim()
  const autoStart = read(resume) ?? h.autoStart
  // 有需要改正的内容时自动展开，避免按钮不可用却看不到原因。
  const opened = read(listening) || !valid || !name
  return (
    <Stack gap="sm">
      <Stack gap="xs">
        {withHelp(
          '启动中心',
          '工作机使用本机登录的模型和额度。' +
            (s.runtime.source === 'managed'
              ? '共享 Codex 前，在「运行环境」中打开 Codex 的登录引导。'
              : ''),
          <Row justify="between" gap="xs">
            <Text weight="semibold">共享本机模型</Text>
            <Row gap="none">
              {refreshButton()}
              {settingsButton()}
            </Row>
          </Row>
        )}
        {note('仅在可信私网内启动。', 'warning')}
      </Stack>
      {!selected ? (
        note('没有可用的内网地址。连接局域网或 Tailscale 后刷新。', 'warning')
      ) : (
        <Collapsible
          title={'监听 ' + endpoint(selected, digits)}
          open={opened}
          // 内容还不正确时保持展开。否则输入到一半变为有效，输入框会突然消失。
          onChange={(v) => set(listening, v || !valid || !name)}
        >
          {opened && (
            <Stack gap="sm">
              {nameInput(s, () => set(listening, true))}
              {addressSelect(h, selected, (v) => set(address, v))}
              <Input
                label="端口"
                value={digits}
                maxLength={5}
                invalid={!valid}
                disabled={busy()}
                onChange={(v) => set(port, v)}
              />
              {!valid && note('端口应在 1024 至 65535 之间。', 'danger')}
              <Switch
                label="随插件自动启动"
                checked={autoStart}
                disabled={busy()}
                onChange={(v) => set(resume, v)}
              />
            </Stack>
          )}
        </Collapsible>
      )}
      <Button
        variant="solid"
        tone="accent"
        icon="play"
        disabled={!valid || !selected || !name || busy()}
        onPress={() =>
          act({ type: 'startHost', address: selected, port: Number(digits), name, autoStart })
        }
      >
        启动中心
      </Button>
    </Stack>
  )
}

function running(s: State) {
  const h = s.host
  return (
    <Row justify="between" gap="xs">
      <Row gap="xs">
        <Badge tone="success">运行中</Badge>
        <Button variant="ghost" size="sm" onPress={() => go({ at: 'settings' })}>
          {endpoint(h.address, h.port)}
        </Button>
      </Row>
      <Row gap="none">
        {refreshButton()}
        {settingsButton()}
      </Row>
    </Row>
  )
}

function invite(s: State) {
  const { invitation, expires, pending, listening, inviteAddress } = s.host
  const selected = read(inviteDraft)
  if (!pending.length && listening.includes(selected)) {
    return (
      <Stack gap="xs">
        {withHelp(
          '邀请地址',
          '选择工作机可以连接的地址。生成新邀请后，上一份邀请立即失效。',
          <Select
            label="邀请地址"
            value={selected}
            disabled={busy()}
            options={listening.map((ip) => ({ value: ip, label: interfaceLabel(s.host, ip) }))}
            onChange={(v) => set(inviteDraft, v)}
          />
        )}
        {selected === '127.0.0.1' && note('仅同一台电脑可连接。', 'warning')}
        <Row gap="xs">
          <Button
            size="sm"
            variant="solid"
            tone="accent"
            disabled={locked()}
            onPress={async () => {
              if (await act({ type: 'invite', address: selected })) set(inviteDraft, '')
            }}
          >
            生成邀请
          </Button>
          <Button size="sm" variant="ghost" disabled={busy()} onPress={() => set(inviteDraft, '')}>
            取消
          </Button>
        </Row>
      </Stack>
    )
  }
  if (!invitation || pending.length || read(revealed) !== invitation) return null
  return (
    <Box background="muted" padding="sm" gap="xs" radius="sm">
      {note('一次性邀请，请勿公开。', 'warning')}
      {listening.length > 1 && inviteAddress && note(interfaceLabel(s.host, inviteAddress))}
      <CodeView label="一次性邀请" code={invitation} wrap maxHeight="sm" />
      <Row justify="between" gap="xs" wrap>
        <Text size="xs" muted>
          <RelativeTime at={expires} />
          到期
        </Text>
        <Row gap="xs">
          <Button
            size="sm"
            variant="ghost"
            disabled={busy()}
            onPress={() =>
              listening.length > 1
                ? set(inviteDraft, inviteAddress || listening[0])
                : act({ type: 'invite' })
            }
          >
            重新生成
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set(revealed, '')}>
            收起
          </Button>
        </Row>
      </Row>
    </Box>
  )
}

type Indicator = { icon: IconName; text: string; tone: Tone }

function updateIndicator(d: Device): Indicator | undefined {
  const u = d.update
  if (!u?.version) return
  switch (updatePhase(d)) {
    case 'available':
      if (u.canUpdate) return { icon: 'download', text: '可更新', tone: 'accent' }
      return
    case 'requesting':
      return { icon: 'refresh', text: '已请求更新', tone: 'accent' }
    case 'downloading':
      return u.source === 'git'
        ? { icon: 'refresh', text: '核对版本', tone: 'accent' }
        : { icon: 'download', text: '下载 ' + percent(u.percent), tone: 'accent' }
    case 'waiting':
      return u.needsSourceChange
        ? { icon: 'warning', text: '待工作机确认', tone: 'warning' }
        : { icon: 'pause', text: '等待空闲', tone: 'neutral' }
    case 'installing':
      return { icon: 'refresh', text: d.online ? '安装中' : '等待重连', tone: 'accent' }
    case 'error':
      return { icon: 'error', text: '更新失败', tone: 'danger' }
  }
}

function accessIndicator(s: State, d: Device): Indicator | undefined {
  if (!d.relays?.length && !providerIds.some((id) => d.access[id]?.length))
    return { icon: 'bot', text: '未开放模型', tone: 'neutral' }
  const { mode } = s.host.usage.settings
  if (!d.usage || (mode !== 'smart' && mode !== 'fixed')) return
  const { limit, today } = d.usage
  if (limit.paused) return { icon: 'pause', text: '已暂停', tone: 'warning' }
  if (limit.daily && today.turns >= limit.daily)
    return { icon: 'gauge', text: '已达日限', tone: 'warning' }
}

function deviceRow(s: State, d: Device) {
  const today = s.host.usage.settings.mode === 'off' ? undefined : d.usage?.today
  const name = d.alias || d.name
  const original = name === d.name ? '' : '（' + d.name + '）'
  const duplicate = s.host.devices.some((other) => other.id !== d.id && other.name === d.name)
  const connection = d.online ? '在线' : '离线'
  const version = d.update?.version ? 'v' + d.update.version : ''
  const update = updateIndicator(d)
  const access = accessIndicator(s, d)
  return (
    <List key={d.id} label={[name + original, connection, version].filter(Boolean).join(' · ')}>
      <ListItem
        icon={update?.icon ?? access?.icon ?? 'terminal'}
        onPress={() => go({ at: 'device', id: d.id })}
      >
        <Row justify="between" align="start" gap="xs">
          <Box grow minWidth={0} gap="xs">
            <Row gap="none" wrap>
              <Text weight="medium" size="sm">
                {name}
              </Text>
              {original && note(original)}
            </Row>
            {(duplicate || update || access) && (
              <Row gap="sm" wrap>
                {duplicate && note('#' + d.id.slice(0, 8))}
                {[update, access].map(
                  (item) =>
                    item && (
                      <Text key={item.text} size="xs" tone={item.tone} muted={item.tone === 'neutral'}>
                        {item.text}
                      </Text>
                    )
                )}
              </Row>
            )}
          </Box>
          <Box shrink={false}>
            <Badge tone={d.online ? 'success' : 'neutral'}>
              {version ? (d.online ? version : '离线 · ' + version) : connection}
            </Badge>
          </Box>
        </Row>
        {today && (
          <Row justify="between" gap="xs" wrap>
            {note(today.turns ? '今日 ' + tokens(today) : '今日未使用')}
            {today.turns > 0 && note(usagePrice(today))}
          </Row>
        )}
      </ListItem>
    </List>
  )
}

function branch(s: State, group: DeviceGroup | null, members: Device[]) {
  const id = group ? 'group:' + group.id : 'ungrouped'
  const name = group?.name ?? '未分组'
  const open = members.length > 0 && read(expandedGroups).includes(id)
  const online = members.filter((d) => d.online).length
  const total = s.host.usage.settings.mode === 'off' ? null : groupToday(members)
  return (
    <Stack key={id} gap="xs">
      <Box background="muted" radius="sm" paddingX="sm" paddingY="xs">
        <Row justify="between" gap="xs" align="center">
          <Box grow minWidth={0}>
            <Collapsible
              title={name}
              open={open}
              disabled={!members.length}
              onChange={(expanded) => {
                const rest = read(expandedGroups).filter((key) => key !== id)
                set(expandedGroups, expanded ? [...rest, id] : rest)
              }}
            />
          </Box>
          <Box direction="row" gap="xs" align="center" shrink={false}>
            {note(online + '/' + members.length)}
            {group && (
              <Button
                size="sm"
                variant="ghost"
                tooltip={name + ' · ' + modelSummary(group)}
                onPress={() => go({ at: 'group', id: group.id })}
              >
                {s.host.running ? '配置' : '查看'}
              </Button>
            )}
          </Box>
        </Row>
        {total && (
          <Row justify="between" gap="xs" wrap>
            {note(total.tokens)}
            {total.price && note(total.price)}
          </Row>
        )}
      </Box>
      {open && (
        <Box direction="row" gap="xs">
          <Box width={8} shrink={false} />
          <Box grow minWidth={0} gap="xs">
            {members.map((d) => deviceRow(s, d))}
          </Box>
        </Box>
      )}
    </Stack>
  )
}

function devices(s: State) {
  const { devices, groups, invitation, listening } = s.host
  const members = new Map(groups.map((g) => [g.id, [] as Device[]]))
  const ungrouped: Device[] = []
  for (const device of devices) {
    const list = (device.groupId ? members.get(device.groupId) : undefined) ?? ungrouped
    list.push(device)
  }
  return (
    <Stack gap="xs">
      {withHelp(
        '添加工作机',
        '点「添加」生成一次性邀请，粘贴到工作机的「连接你的中心」。两端号码一致后再允许配对。新建分组后，配对时可直接选组，共用组内模型。',
        <Row justify="between" gap="xs">
          <Text size="sm" weight="semibold">
            工作机
          </Text>
          {s.host.running && (
            <Row gap="none">
              <Button
                size="sm"
                variant="ghost"
                disabled={locked()}
                onPress={() => go({ at: 'newGroup' })}
              >
                新建分组
              </Button>
              <Button
                size="sm"
                icon="add"
                variant="ghost"
                disabled={locked() || read(adding) || !!read(inviteDraft) || !!s.host.pending.length}
                onPress={async () => {
                  if (invitation) return set(revealed, invitation)
                  if (listening.length > 1) return set(inviteDraft, listening[0])
                  set(adding, true)
                  await act({ type: 'invite' })
                  set(adding, false)
                }}
              >
                添加
              </Button>
            </Row>
          )}
        </Row>
      )}
      {invite(s)}
      {!devices.length &&
        !groups.length &&
        !read(revealed) &&
        !read(inviteDraft) &&
        note(s.host.running ? '尚未配对工作机' : '启动中心后可以添加。')}
      {groups.map((g) => branch(s, g, members.get(g.id)!))}
      {groups.length
        ? ungrouped.length > 0 && branch(s, null, ungrouped)
        : ungrouped.map((d) => deviceRow(s, d))}
    </Stack>
  )
}

function content(s: State) {
  const at = read(view)
  if (at.at === 'settings') return settingsPage(s)
  if (at.at === 'newGroup') return newGroupPage(s)
  if (at.at === 'group' || (at.at === 'access' && at.group)) {
    const group = s.host.groups.find((g) => g.id === at.id)
    if (group) return at.at === 'group' ? groupPage(s, group) : accessPage(s, group, at.agent)
  }
  const device = at.at === 'home' ? undefined : s.host.devices.find((d) => d.id === at.id)
  if (device && at.at === 'device') return devicePage(s, device)
  if (device && at.at === 'access') return accessPage(s, device, at.agent)
  return (
    <Stack gap="md">
      {s.host.running ? running(s) : start(s)}
      {(s.host.running || s.host.devices.length > 0 || s.host.groups.length > 0) && devices(s)}
      {diagnosticsButton()}
    </Stack>
  )
}

export function center(s: State) {
  return (
    <Stack gap="md">
      {requests(s)}
      {content(s)}
    </Stack>
  )
}
