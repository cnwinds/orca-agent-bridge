import { percent } from '../usage-format'
import {
  atom,
  Badge,
  Box,
  Button,
  Checkbox,
  CodeView,
  Collapsible,
  Input,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Slider,
  Stack,
  Switch,
  Text
} from 'orca'
import { agentNames, type State, type UsageGroup, type UsageSettings } from '../protocol'
import { back, guarded, note, withHelp } from './parts'
import { networkSettings } from './listen'
import {
  act,
  busy,
  go,
  installing,
  locked,
  myName,
  pool,
  poolOf,
  pooled,
  usage,
  type PoolAgent
} from './store'

const advanced = atom(false)
const quotaOpen = atom(false)
const modes = { off: '关闭', observe: '仅统计', smart: '智能限速', fixed: '固定限速' }

function title(text: string) {
  return (
    <Text size="sm" weight="semibold">
      {text}
    </Text>
  )
}

// 在窄侧栏给长文件名和域名留出折行位置。选择和保存始终使用未经处理的标识。
function breakable(value: string) {
  return value.replace(/[^\s-]{17,}/gu, (word) => word.match(/.{1,12}/gu)!.join('\u200b'))
}

type Account = NonNullable<State['host']['codexPool']['accounts']>[number]
function accountStatus(agent: PoolAgent, a: Account) {
  const sessions = a.busy ? a.busy + ' 个会话' : ''
  if (a.unavailable) return ['上次读取模型失败', sessions].filter(Boolean).join(' · ')
  if (agent !== 'codex') return sessions || '空闲'
  const known = a.session !== undefined || a.weekly !== undefined
  const usable = !a.limited && known && a.session !== 0 && a.weekly !== 0
  const quota = a.limited
    ? '额度受限'
    : [
        a.session !== undefined && '5 小时剩余 ' + percent(a.session),
        a.weekly !== undefined && '周剩余 ' + percent(a.weekly)
      ]
        .filter(Boolean)
        .join(' · ') || '额度未知'
  return [quota, !usable && '暂不可用', sessions || (usable && '空闲')].filter(Boolean).join(' · ')
}

function accounts(s: State, agent: PoolAgent) {
  const { enabled, ids, accounts = [], error } = poolOf(s, agent)
  const codex = agent === 'codex'
  const editing = read(pool)
  const opened = editing?.agent === agent
  const pending = locked() || installing(s)
  const load = () => act(codex ? { type: 'loadCodexAccounts' } : { type: 'loadProfiles', agent })
  const save = (enabled: boolean, ids: string[]) =>
    act(codex ? { type: 'setCodexPool', enabled, ids } : { type: 'setProfilePool', agent, enabled, ids })
  const listed = accounts.map((a) => a.id)
  const selected = (opened && editing.ids) || (enabled ? ids : codex ? listed : [])
  const chosen = listed.filter((id) => selected.includes(id))
  const missing = ids.filter((id) => !listed.includes(id)).length
  const tooMany = chosen.length > 32
  const changed = !enabled || chosen.length !== ids.length || chosen.some((id) => !ids.includes(id))
  const used = ids.filter((id) => listed.includes(id)).length
  return (
    <Collapsible
      key={agent}
      title={
        agentNames[agent] +
        (error ? ' · 读取失败' : enabled ? ' · 使用 ' + used + ' 个登录' : ' · 默认登录')
      }
      open={opened}
      disabled={!opened && pending}
      onChange={(v) => {
        set(pool, v ? { agent, ids: null } : null)
        if (v) return load()
      }}
    >
      {opened && (
        <Stack gap="sm">
          {accounts.map((a) => (
            <Checkbox
              key={a.id}
              label={breakable(a.label + (a.plan ? ' · ' + a.plan : ''))}
              description={accountStatus(agent, a)}
              checked={chosen.includes(a.id)}
              disabled={pending}
              onChange={(v) =>
                set(pool, { agent, ids: v ? [...chosen, a.id] : chosen.filter((x) => x !== a.id) })
              }
            />
          ))}
          {error && note(error, 'warning')}
          {!error &&
            enabled &&
            missing > 0 &&
            note(missing + ' 个选中的登录已失效，保存后移除。', 'warning')}
          {tooMany && note('最多选择 32 个。', 'danger')}
          <Row wrap gap="xs">
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              disabled={pending || !!error || !chosen.length || tooMany || !changed}
              onPress={() => save(true, chosen)}
            >
              {enabled ? '保存' : '启用分配'}
            </Button>
            {enabled && (
              <Button size="sm" variant="ghost" disabled={pending} onPress={() => save(false, [])}>
                恢复默认登录
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={pending} onPress={load}>
              重新读取
            </Button>
          </Row>
          {agent === 'cursor' && (
            <Stack gap="xs">
              {withHelp(
                'Cursor 登录',
                '增加登录时在原命令旁放一个独立登录的脚本。',
                note('只勾选可信命令。')
              )}
              <CodeView code={'%LOCALAPPDATA%\\cursor-agent\\agent-orca-work.cmd'} wrap maxHeight="sm" />
            </Stack>
          )}
          {agent === 'pi' && (
            <Stack gap="xs">
              {withHelp(
                'Pi 登录',
                '要增加登录，在中心终端运行下面的命令，再用 /login 登录。',
                note('新增登录命令')
              )}
              <CodeView code="pi --agent-dir ~/.pi/profiles/work" wrap maxHeight="sm" />
            </Stack>
          )}
        </Stack>
      )}
    </Collapsible>
  )
}

function quotas(groups: UsageGroup[], settings: UsageSettings) {
  const smart = settings.mode === 'smart'
  if (!groups.length) return null
  const opened = read(quotaOpen)
  const slowed = smart && groups.some((g) => g.rate < settings.hourly)
  return (
    <Collapsible
      title={'Codex 额度' + (slowed ? ' · 正在限速' : '')}
      open={opened}
      onChange={(v) => set(quotaOpen, v)}
    >
      {opened && (
        <Box maxHeight={260} scroll="y" gap="sm">
          {groups.map((g, i) => {
            const info = [
              g.short !== undefined && '5 小时剩 ' + percent(g.short),
              g.week !== undefined && '周剩 ' + percent(g.week),
              g.weekend !== undefined && '周末需求 ' + percent(g.weekend)
            ].filter(Boolean)
            return (
              <Stack key={i} gap="xs">
                <Row justify="between" gap="xs" wrap>
                  <Text size="sm" weight="medium">
                    {g.label}
                  </Text>
                  {smart && (
                    <Badge tone={g.rate ? 'neutral' : 'warning'}>
                      {g.rate ? g.rate + ' 轮/小时' : '已暂停'}
                    </Badge>
                  )}
                </Row>
                {info.length > 0 && note(info.join(' · '))}
                {g.target !== undefined &&
                  g.left !== undefined &&
                  note('今日分配 ' + percent(g.target) + ' · 还可用 ' + percent(g.left) + ' 周额度')}
                {smart && g.rate < settings.hourly && g.reason && note(g.reason, 'warning')}
                {g.at > 0 &&
                  note(
                    <>
                      更新于 <RelativeTime at={g.at} />
                    </>
                  )}
              </Stack>
            )
          })}
        </Box>
      )}
    </Collapsible>
  )
}

function metering(s: State) {
  const { settings, groups, error } = s.host.usage
  const form = read(usage)
  const value = form?.settings ?? settings
  const hourly = form?.hourly ?? String(settings.hourly)
  const smart = value.mode === 'smart'
  const active = smart || value.mode === 'fixed'
  const pending = locked() || installing(s)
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
    set(usage, { settings: { ...value, ...values }, hourly })
  const opened = read(advanced) || invalid
  const modeHelp = {
    off: '开启后只在中心记录用量，不保存对话。',
    observe: '只统计用量，不限速。',
    smart: 'Codex 随余额调速，其他服务按固定上限。使用 Codex 后显示额度和限速原因。',
    fixed: '按固定速度分配，可给每台工作机另设日限。'
  }[value.mode]
  // 会停止统计或解除限速的切换直接说明影响。
  const impact =
    value.mode === 'off' && settings.mode !== 'off'
      ? settings.mode === 'observe'
        ? '保存后停止统计。'
        : '保存后停止统计，并解除限速和暂停。'
      : value.mode === 'observe' && (settings.mode === 'smart' || settings.mode === 'fixed')
        ? '保存后解除限速和暂停。'
        : ''
  return (
    <Stack gap="sm">
      {title('用量')}
      {error && note(error, 'danger')}
      {withHelp(
        '用量模式',
        modeHelp,
        <Select
          label="用量模式"
          labelHidden
          value={value.mode}
          disabled={pending}
          options={Object.entries(modes).map(([value, label]) => ({ value, label }))}
          onChange={(mode) => {
            if (mode === 'smart' || mode === 'fixed') patch({ mode })
            // 不限速时没有其他参数，放弃尚未保存的编辑。
            else if (mode === 'off' || mode === 'observe')
              set(usage, { settings: { ...settings, mode }, hourly: String(settings.hourly) })
          }}
        />
      )}
      {impact && note(impact, 'warning')}
      {smart && (
        <Slider
          label="本人保留（%）"
          min={0}
          max={40}
          value={value.reserve}
          showValue
          disabled={pending}
          onChange={(reserve) => patch({ reserve })}
        />
      )}
      {active && (
        <Collapsible title="限速设置" open={opened} onChange={(v) => set(advanced, v || invalid)}>
          {opened && (
            <Stack gap="sm">
              <Input
                label="每小时上限（轮）"
                maxLength={3}
                value={hourly}
                invalid={invalid}
                disabled={pending}
                onChange={(v) => set(usage, { settings: value, hourly: v })}
              />
              {invalid && note('请填 1 至 600 的整数。', 'danger')}
              <Slider
                label="Pi 和 Cursor 每轮调用上限"
                min={1}
                max={13}
                value={value.steps}
                showValue
                disabled={pending}
                onChange={(steps) => patch({ steps })}
              />
              {smart && (
                <Switch
                  label="自动学习周末用量"
                  checked={value.auto}
                  disabled={pending}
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
                  disabled={pending}
                  onChange={(weekend) => patch({ weekend })}
                />
              )}
            </Stack>
          )}
        </Collapsible>
      )}
      {dirty ? (
        <Row gap="xs">
          <Button
            size="sm"
            variant="solid"
            tone="accent"
            disabled={pending || invalid}
            onPress={() => act({ type: 'setUsage', settings: next })}
          >
            保存用量设置
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onPress={() => set(usage, null)}>
            取消
          </Button>
        </Row>
      ) : (
        (smart || value.mode === 'observe') && quotas(groups, settings)
      )}
    </Stack>
  )
}

function myNameField(s: State) {
  const draft = read(myName)
  const value = draft ?? s.name
  const trimmed = value.trim()
  const dirty = value !== s.name
  const invalid = !trimmed || trimmed.length > 40
  const pending = busy() || installing(s)
  const save = async () => {
    if (!dirty || invalid || pending) return
    if (await act({ type: 'setName', name: trimmed })) set(myName, null)
  }
  return (
    <Stack gap="xs">
      {title('我的名称')}
      {withHelp(
        '我的名称',
        '工作机上显示的中心名称，也用于新配对。保存无需重启。工作机已有备注时，优先显示备注。',
        <Input
          label="我的名称"
          labelHidden
          maxLength={40}
          value={value}
          invalid={dirty && invalid}
          disabled={pending}
          onChange={(v) => set(myName, v)}
          onSubmit={save}
        />
      )}
      {dirty && invalid && note('请填 1 到 40 个字。', 'danger')}
      {dirty && (
        <Row gap="xs">
          <Button size="sm" variant="solid" tone="accent" disabled={pending || invalid} onPress={save}>
            保存名称
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onPress={() => set(myName, null)}>
            取消
          </Button>
        </Row>
      )}
    </Stack>
  )
}

export function settingsPage(s: State) {
  const available = pooled(s)
  return (
    <Stack gap="md">
      {back('中心设置', { at: 'home' })}
      {myNameField(s)}
      {s.host.running && networkSettings(s)}
      {withHelp(
        '自动更新工作机',
        '只控制本中心。支持的工作机默认在空闲时接收中心签名包，首次更新后沿用本地目录。可在设备详情中改为沿用原来源。旧版过渡请查看设备详情。',
        <Switch
          label="自动更新工作机"
          checked={s.host.autoUpdate}
          disabled={busy() || installing(s)}
          onChange={(enabled) => act({ type: 'setAutoUpdate', enabled })}
        />
      )}
      {available.length > 0 && (
        <Stack gap="xs">
          {withHelp('账号分配', '有多个登录时，新会话优先选空闲的。', title('账号分配'))}
          {available.map((agent) => accounts(s, agent))}
        </Stack>
      )}
      {metering(s)}
      {s.host.running &&
        guarded(
          'stop',
          '停止中心',
          '所有工作机会断开，正在运行的任务会停止。',
          { type: 'stopHost' },
          { beside: note('停止后工作机不能使用中心模型'), after: () => go({ at: 'home' }) }
        )}
    </Stack>
  )
}
