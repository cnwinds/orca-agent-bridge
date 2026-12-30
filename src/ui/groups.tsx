import { Button, Input, read, Row, Select, set, Stack, Text } from 'orca'
import {
  agentNames,
  providerIds,
  reducesModels,
  type Device,
  type DeviceGroup,
  type State
} from '../protocol'
import { back, guarded, note } from './parts'
import { act, busy, current, go, groupName, groupSource, membership } from './store'

export function modelSummary(group: DeviceGroup) {
  const services = providerIds
    .filter((agent) => group.access[agent]?.length)
    .map((agent) => {
      const models = group.access[agent]
      return agentNames[agent] + (models === '*' ? ' 全部' : ' ' + models?.length + ' 个')
    })
  if (group.relays?.length) services.push('中转 ' + group.relays.length + ' 个')
  return services.join(' · ') || '尚未开放模型'
}

export function groupOptions(s: State) {
  return [
    { value: 'none', label: '未分组 · 单独配置' },
    ...s.host.groups.map((g) => ({ value: g.id, label: g.name }))
  ]
}

function deviceOptions(s: State, devices: Device[]) {
  return devices.map((d) => {
    const name = d.alias || d.name
    const duplicate = devices.some((other) => other !== d && (other.alias || other.name) === name)
    const group = s.host.groups.find((g) => g.id === d.groupId)
    return {
      value: d.id,
      label: [name, duplicate && d.id.slice(0, 8), group?.name].filter(Boolean).join(' · ')
    }
  })
}

function nameField() {
  return (
    <Input
      label="分组名称"
      maxLength={40}
      value={read(groupName) ?? ''}
      disabled={busy()}
      onChange={(value) => set(groupName, value)}
    />
  )
}

export function newGroupPage(s: State) {
  const name = read(groupName)?.trim()
  const available = s.host.devices.filter((d) => !d.groupId)
  const source = available.find((d) => d.id === read(groupSource))
  return (
    <Stack gap="sm">
      {back('新建分组', { at: 'home' })}
      {nameField()}
      {available.length > 0 && (
        <Select
          label="模型配置"
          value={source?.id ?? 'empty'}
          disabled={busy()}
          options={[{ value: 'empty', label: '从空白开始' }, ...deviceOptions(s, available)]}
          onChange={(id) => set(groupSource, id === 'empty' ? '' : id)}
        />
      )}
      {source
        ? note('沿用这台工作机的模型配置，并将它加入分组。' + modelSummary(source))
        : note(
            available.length
              ? '新组默认关闭所有模型。也可以沿用未分组工作机的配置。'
              : '新组默认关闭所有模型。'
          )}
      <Button
        tone="accent"
        variant="solid"
        disabled={busy() || !s.host.running || !name}
        onPress={async () => {
          if (
            !name ||
            !(await act({ type: 'createGroup', name, ...(source && { deviceId: source.id }) }))
          )
            return
          const group = read(current)?.host.groups.find((g) => g.name === name)
          if (group) go({ at: 'group', id: group.id })
        }}
      >
        创建分组
      </Button>
    </Stack>
  )
}

// 选中后明确说明会替换哪些权限，只有点按钮才执行。
function applyMove(d: Device, target?: DeviceGroup) {
  const tight = target && reducesModels(d, target)
  return (
    <Stack gap="xs">
      {note(
        target
          ? '改用「' + target.name + '」的配置 · ' + modelSummary(target)
          : '退出后保留当前模型，今后单独配置。'
      )}
      {tight && note('收紧权限会断开这台工作机，正在运行的任务会停止。', 'warning')}
      <Row gap="xs">
        <Button
          size="sm"
          variant="solid"
          tone={tight ? 'danger' : 'accent'}
          disabled={busy()}
          onPress={async () => {
            if (await act({ type: 'setDeviceGroup', id: d.id, groupId: target?.id ?? null }))
              set(membership, null)
          }}
        >
          {target ? (d.groupId ? '切换分组' : '加入分组') : '退出分组'}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy()} onPress={() => set(membership, null)}>
          取消
        </Button>
      </Row>
    </Stack>
  )
}

export function deviceMembership(s: State, d: Device) {
  if (!s.host.groups.length) return null
  const draft = read(membership)
  const group = s.host.groups.find((g) => g.id === d.groupId)
  const selected = draft?.id === d.id ? draft.groupId : d.groupId
  return (
    <Stack gap="xs">
      <Select
        label="工作机分组"
        options={groupOptions(s)}
        value={selected ?? 'none'}
        disabled={!s.host.running || busy()}
        onChange={(value) => set(membership, { id: d.id, groupId: value === 'none' ? null : value })}
      />
      {(selected ?? null) !== (d.groupId ?? null)
        ? applyMove(
            d,
            s.host.groups.find((g) => g.id === selected)
          )
        : group && (
            <Row gap="xs" justify="between" wrap>
              {note(modelSummary(group))}
              <Button size="sm" variant="ghost" onPress={() => go({ at: 'group', id: group.id })}>
                编辑分组模型
              </Button>
            </Row>
          )}
    </Stack>
  )
}

export function groupHeader(s: State, group: DeviceGroup) {
  const members = s.host.devices.filter((d) => d.groupId === group.id)
  const available = s.host.devices.filter((d) => d.groupId !== group.id)
  const draft = read(membership)
  const selected = available.find((d) => d.id === draft?.id)
  const name = read(groupName)
  return (
    <Stack gap="xs">
      {back(
        group.name,
        { at: 'home' },
        name === null && s.host.running && (
          <Button size="sm" variant="ghost" onPress={() => set(groupName, group.name)}>
            改名
          </Button>
        )
      )}
      {name !== null && (
        <Stack gap="xs">
          {nameField()}
          <Row gap="xs">
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              disabled={busy() || !name.trim() || name.trim() === group.name}
              onPress={async () => {
                if (await act({ type: 'renameGroup', id: group.id, name: name.trim() }))
                  set(groupName, null)
              }}
            >
              保存名称
            </Button>
            <Button size="sm" variant="ghost" onPress={() => set(groupName, null)}>
              取消
            </Button>
          </Row>
        </Stack>
      )}
      <Text size="sm" weight="semibold">
        {'组内工作机 · ' + members.length + ' 台'}
      </Text>
      {members.length
        ? note(members.map((d) => d.alias || d.name).join('、'))
        : note('可以先配置模型，配对时直接选这个组。')}
      {s.host.running && available.length > 0 && (
        <Select
          label="添加组员"
          labelHidden
          placeholder="选择已配对的工作机…"
          value={selected?.id ?? ''}
          options={deviceOptions(s, available)}
          disabled={busy()}
          onChange={(id) => set(membership, { id, groupId: group.id })}
        />
      )}
      {s.host.running && selected && applyMove(selected, group)}
    </Stack>
  )
}

export function dissolve(group: DeviceGroup) {
  return guarded(
    'deleteGroup/' + group.id,
    '解散分组',
    '解散「' + group.name + '」后，组员保留当前模型，改为单独配置。配对和用量不变。',
    { type: 'deleteGroup', id: group.id },
    { after: () => go({ at: 'home' }) }
  )
}
