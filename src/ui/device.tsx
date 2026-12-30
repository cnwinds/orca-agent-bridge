import {
  atom,
  Badge,
  Box,
  Button,
  Checkbox,
  CodeView,
  Collapsible,
  Input,
  Progress,
  RadioGroup,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text
} from 'orca'
import {
  agentNames,
  providerIds,
  usagePeriods,
  type Device,
  type DeviceGroup,
  type DeviceUpdate,
  type ModelSummary,
  type Provider,
  type State,
  type UsagePeriod,
  type UsageSummary,
  type UsageTotals
} from '../protocol'
import { estimate, millions, partialEstimate, percent, priceLabel, tokenParts } from '../usage-format'
import { aliasField } from './aliases'
import { back, entry, guarded, note, withHelp } from './parts'
import { diagnosticsButton } from './diagnostics'
import { deviceMembership, dissolve, groupHeader } from './groups'
import { runtimeLink } from './runtimes'
import {
  access,
  act,
  busy,
  go,
  limit,
  locked,
  poolAgents,
  poolOf,
  readingModels,
  relays,
  usageExpanded,
  type AccessDraft,
  type Mode,
  type PoolAgent
} from './store'

const period = atom<UsagePeriod>('today')

// 中心为各服务准备的登录方式。
const needs: Record<Provider, string> = {
  codex: '未启用账号分配时，优先使用系统登录。系统未登录时使用 Orca 当前的本机 Codex 账号。',
  antigravity: '中心需登录 Antigravity CLI 1.6.3。',
  cursor: '使用中心自建命令，由脚本控制网络、代理和登录。',
  pi: '自动准备 Pi。请在中心登录。',
  dsh: '使用中心 Comate 的 Zulu 1.8.1。',
  opencode: '自动准备 OpenCode。请在中心登录。',
  claude: '自动准备 Claude Code。请在中心登录。',
  gemini: '中心使用 Gemini API，需 GEMINI_API_KEY。',
  kimi: '中心使用 Moonshot API，需 MOONSHOT_API_KEY。',
  kiro: '中心需登录 Kiro CLI 3.13.0。'
}

export function updatePhase(d: Device): DeviceUpdate['phase'] {
  const u = d.update
  if (!u?.version) return 'offline'
  return d.online || u.phase === 'installing' ? u.phase : 'offline'
}

const displayName = (d: Device) => d.alias || d.name
const originalName = (d: Device) => (d.alias && d.alias !== d.name ? d.name : '')

const switching = ['requesting', 'downloading', 'waiting', 'installing']

// 来源按设备保存，离线也可提前选择。旧版连接不支持由中心指定来源，仍按原流程更新。
function sourceChoice(d: Device) {
  const u = d.update
  return (
    <Stack gap="xs">
      {withHelp(
        '更新来源',
        '默认由中心发送签名包，Git 安装首次更新后转为本地目录。「沿用原来源」保持当前安装方式，已转为本地目录的工作机不会切回 Git。开启自动更新时，更改选项可能触发更新。',
        <RadioGroup
          label="更新来源"
          orientation="horizontal"
          options={[
            { label: '中心传包', value: 'center' },
            { label: '沿用原来源', value: 'original' }
          ]}
          value={d.updateSource === 'original' ? 'original' : 'center'}
          disabled={locked() || switching.includes(updatePhase(d))}
          onChange={(source) =>
            act({
              type: 'setUpdateSource',
              id: d.id,
              source: source === 'original' ? 'original' : 'center'
            })
          }
        />
      )}
      {u?.version && !u.canSwitchSource && note('当前工作机版本不支持由中心指定来源，仍按原流程更新。')}
    </Stack>
  )
}

// 仅依据设备上报和中心校验的状态发出请求，不自行推断旧版设备的版本。
function deviceInfo(s: State, d: Device) {
  const u = d.update
  const version = (status: string, error = false) => (
    <Box direction="row" gap="xs" align="center">
      <Box grow minWidth={0}>
        {note(
          u?.version
            ? '工作机插件 v' + u.version + (status ? ' · ' + status : '')
            : '工作机插件版本未知',
          error ? 'danger' : undefined
        )}
      </Box>
      <Box shrink={false}>{diagnosticsButton(d.id)}</Box>
    </Box>
  )
  if (!u?.version)
    return (
      <Stack gap="xs">
        {version('')}
        {d.online && note('请在工作机手动更新插件。', 'warning')}
        {sourceChoice(d)}
      </Stack>
    )
  const phase = updatePhase(d)
  const target = u.target && u.target !== u.version ? u.target : ''
  const allowed =
    s.host.running && d.online && u.canUpdate && !!target && (phase === 'available' || phase === 'error')
  const git = u.source === 'git'
  const legacy = u.manualFolderOnly && allowed
  const label = {
    current: '已是最新',
    available: target && '可更新到 ' + target,
    disabled: '需从原主中心或工作机本机更新',
    newer: '高于中心版本',
    unavailable: '中心没有可用的更新包',
    requesting: '已请求更新',
    downloading: git ? '正在核对版本' : '下载中 ' + percent(u.percent),
    waiting: u.needsSourceChange ? '待旧版工作机处理' : '等待工作机空闲',
    installing: d.online ? (git ? 'Orca 正在从 GitHub 安装' : '正在安装') : '等待重连',
    error: '更新失败',
    offline: ''
  }[phase]
  return (
    <Stack gap="xs">
      {version(allowed ? '' : label, !allowed && phase === 'error')}
      {allowed && (
        <Row justify="between" gap="xs" wrap>
          {note(label, phase === 'error' ? 'danger' : undefined)}
          <Button
            size="sm"
            variant="outline"
            tooltip={'工作机空闲时安装 ' + target + '，随后重载插件。'}
            disabled={locked()}
            onPress={() => act({ type: 'updateDevice', id: d.id, current: u.version, target })}
          >
            {legacy ? '从中心更新' : phase === 'error' ? '重试' : '更新'}
          </Button>
        </Row>
      )}
      {legacy &&
        note(
          '0.19.1 从中心更新时，文件夹版直接安装，Git 版需在工作机确认一次。要保留 Git 可使用下方地址升级。'
        )}
      {phase === 'waiting' && u.needsSourceChange && (
        <Stack gap="xs">
          {note(
            '请在旧版工作机点「确认切换并安装」，以后由中心传包。要保留 Git，请点「暂不更新」并用下方地址升级。',
            'warning'
          )}
        </Stack>
      )}
      {(legacy || (phase === 'waiting' && u.needsSourceChange)) && /^\d+\.\d+\.\d+$/.test(target) && (
        <Stack gap="xs">
          {note('工作机 → 设置 → 插件 → 添加插件 → Git URL。升级后沿用中心自动更新设置。')}
          <CodeView
            label="工作机 Git 升级地址"
            code={'https://github.com/cnwinds/orca-agent-bridge#v' + target}
            wrap
            maxHeight="sm"
          />
        </Stack>
      )}
      {phase === 'error' && u.failure && (
        <Stack gap="xs">
          {note(u.failure.message, 'danger')}
          {note([u.failure.code, u.failure.ref].filter(Boolean).join(' · '))}
        </Stack>
      )}
      {phase === 'downloading' && !git && (
        <Progress label={d.name + ' 插件下载进度'} labelHidden value={u.percent} />
      )}
      {sourceChoice(d)}
    </Stack>
  )
}

function grants(s: State, d: Device | DeviceGroup) {
  const opened = providerIds.filter((id) => d.access[id]?.length)
  const rest = providerIds.filter((id) => !d.access[id]?.length)
  const edit = (agent: Provider) => go({ at: 'access', id: d.id, agent, group: !('online' in d) })
  return (
    <Stack gap="xs">
      <Row justify="between" gap="xs" wrap>
        <Text size="sm" weight="semibold">
          模型权限
        </Text>
        {note(opened.length ? '已开放 ' + opened.length + ' 项服务' : '尚未开放服务')}
      </Row>
      {opened.length > 0 && (
        <Stack gap="none">
          {opened.map((id) => {
            const rule = d.access[id]
            return entry(
              id,
              agentNames[id],
              s.host.running ? () => edit(id) : undefined,
              note(rule === '*' ? '全部模型' : rule?.length + ' 个模型')
            )
          })}
        </Stack>
      )}
      {!s.host.running
        ? note('启动中心后可以调整。')
        : rest.length > 0 && (
            <Select
              label="开放其他服务"
              labelHidden
              placeholder={opened.length ? '开放其他服务…' : '选择要开放的服务…'}
              value=""
              options={rest.map((value) => ({ value, label: agentNames[value] }))}
              disabled={busy()}
              onChange={(value) => {
                const agent = rest.find((id) => id === value)
                if (agent) edit(agent)
              }}
            />
          )}
    </Stack>
  )
}

// 允许二次分享始终按设备设置。
function sharing(s: State, d: Device) {
  return (
    <Stack gap="sm">
      <Text size="sm" weight="semibold">
        二次分享与中转
      </Text>
      {withHelp(
        '二次分享',
        '允许「' + displayName(d) + '」作为中心，把本机授权给它的直连模型再分享给其他工作机。',
        <Switch
          label="允许二次分享"
          checked={!!d.canRelay}
          disabled={busy() || !s.host.running}
          onChange={(enabled) => act({ type: 'setRelay', id: d.id, enabled })}
        />
      )}
      {note('中转机可见对话与工具数据。只允许转发一次。', 'warning')}
      {!s.host.running && note('启动中心后可调整二次分享。')}
      {!d.groupId && relayGrants(s, d)}
    </Stack>
  )
}

// 只列中心已授权可二次分享的模型，已离线的保留以便移除。
function relayGrants(s: State, d: Device | DeviceGroup) {
  const listed = s.host.relayModels ?? []
  const saved = d.relays ?? []
  const draft = read(relays)
  const edit = draft?.id === d.id ? draft : { id: d.id, models: saved, query: '', page: 0 }
  const chosen = edit.models
  const query = edit.query.trim().toLowerCase()
  const missing = chosen.filter((id) => !listed.some((m) => m.id === id))
  const rows = [
    ...listed.map((m) => ({
      id: m.id,
      label: m.name || m.id,
      description: '中转编号 ' + m.id.slice(6, 12)
    })),
    ...missing.map((id) => ({
      id,
      label: '中转编号 ' + id.slice(6, 12),
      description: '上游已离线，取消勾选后保存即可移除。'
    }))
  ].filter((row) => !query || (row.label + ' ' + row.description).toLowerCase().includes(query))
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const index = Math.min(edit.page, pages - 1)
  const changed = chosen.length !== saved.length || chosen.some((id) => !saved.includes(id))
  const pending = busy() || !s.host.running
  const grouped = !('online' in d)
  const tight = saved.some((id) => !chosen.includes(id))
  const toggle = (id: string, enabled: boolean) =>
    set(relays, {
      ...edit,
      models: enabled ? [...chosen, id] : chosen.filter((x) => x !== id)
    })
  return (
    <Stack gap="xs">
      {withHelp(
        '下游授权',
        '只列中心已授权可二次分享的模型。勾选' +
          (grouped ? '整组' : '这台工作机') +
          '可用的中转模型，默认不开放。',
        <Text size="sm" weight="medium">
          下游授权模型
        </Text>
      )}
      {(listed.length + missing.length > pageSize || query) && (
        <Input
          label="搜索中转模型"
          type="search"
          maxLength={96}
          value={edit.query}
          onChange={(query) => set(relays, { ...edit, query, page: 0 })}
        />
      )}
      {rows.slice(index * pageSize, (index + 1) * pageSize).map((row) => (
        <Checkbox
          key={row.id}
          label={row.label}
          description={row.description}
          checked={chosen.includes(row.id)}
          disabled={pending || (chosen.length >= 256 && !chosen.includes(row.id))}
          onChange={(enabled) => toggle(row.id, enabled)}
        />
      ))}
      {!rows.length && note(query ? '没有匹配的模型。' : '暂无可二次分享的模型。')}
      {pages > 1 && (
        <Row gap="xs">
          <Button
            size="sm"
            variant="ghost"
            disabled={!index}
            onPress={() => set(relays, { ...edit, page: index - 1 })}
          >
            上一页
          </Button>
          {note(index + 1 + ' / ' + pages)}
          <Button
            size="sm"
            variant="ghost"
            disabled={index + 1 >= pages}
            onPress={() => set(relays, { ...edit, page: index + 1 })}
          >
            下一页
          </Button>
        </Row>
      )}
      {chosen.length > 0 && note('已选 ' + chosen.length + ' / 256')}
      {tight && note(disconnectWarning(grouped), 'warning')}
      {changed && (
        <Row gap="xs">
          <Button
            size="sm"
            variant="solid"
            tone={tight ? 'danger' : 'accent'}
            disabled={pending}
            onPress={() =>
              act({ type: grouped ? 'setGroupRelays' : 'setRelays', id: d.id, models: chosen })
            }
          >
            保存授权
          </Button>
          <Button size="sm" variant="ghost" disabled={busy()} onPress={() => set(relays, null)}>
            取消
          </Button>
        </Row>
      )}
    </Stack>
  )
}

function disconnectWarning(grouped: boolean) {
  return (
    '收紧后会立即断开' + (grouped ? '组内所有在线工作机' : '这台工作机') + '，正在运行的任务会停止。'
  )
}

function limits(s: State, d: Device) {
  const mode = s.host.usage.settings.mode
  if (!d.usage || (mode !== 'smart' && mode !== 'fixed')) return null
  const saved = d.usage.limit
  const form = read(limit)
  const weight = ['', '低', '普通', '高'][saved.weight]
  const title = saved.paused
    ? '已暂停'
    : weight + '优先级 · ' + (saved.daily ? '每日 ' + saved.daily + ' 轮' : '不限每日轮数')
  const invalid = !!form && (!/^(0|[1-9]\d{0,4})$/.test(form.daily) || Number(form.daily) > 10000)
  const next = form ? { ...form.limit, daily: Number(form.daily) } : saved
  const dirty = JSON.stringify(next) !== JSON.stringify(saved)
  return (
    <Collapsible
      title={'限额 · ' + title}
      open={!!form}
      onChange={(v) => set(limit, v ? { limit: saved, daily: String(saved.daily) } : null)}
    >
      {form && (
        <Stack gap="sm">
          {withHelp(
            '限额',
            '优先级决定中心繁忙时分配到的请求份额。达到每日上限后当天不再接受新请求。',
            <RadioGroup
              label="优先级"
              orientation="horizontal"
              disabled={busy()}
              options={[
                { label: '低', value: '1' },
                { label: '普通', value: '2' },
                { label: '高', value: '3' }
              ]}
              value={String(form.limit.weight)}
              onChange={(v) =>
                set(limit, {
                  ...form,
                  limit: { ...form.limit, weight: v === '3' ? 3 : v === '1' ? 1 : 2 }
                })
              }
            />
          )}
          <Input
            label="每日上限（轮，0 不限）"
            value={form.daily}
            invalid={invalid}
            maxLength={5}
            disabled={busy()}
            onChange={(daily) => set(limit, { ...form, daily })}
          />
          {invalid && note('请填 0 至 10000 的整数。', 'danger')}
          <Switch
            label="暂停新请求"
            checked={form.limit.paused}
            disabled={busy()}
            onChange={(paused) => set(limit, { ...form, limit: { ...form.limit, paused } })}
          />
          {dirty && (
            <Row>
              <Button
                size="sm"
                variant="solid"
                tone="accent"
                disabled={busy() || invalid}
                onPress={() => act({ type: 'setDeviceLimit', id: d.id, limit: next })}
              >
                保存限额
              </Button>
            </Row>
          )}
        </Stack>
      )}
    </Collapsible>
  )
}

function metric(label: string, value: string) {
  return (
    <Box gap="none" shrink={false}>
      {note(label)}
      <Text weight="semibold">{value}</Text>
    </Box>
  )
}

function overview(stats: UsageSummary) {
  const missing = stats.turns - stats.reported
  return (
    <Box background="muted" padding="sm" radius="md" gap="xs">
      {stats.turns ? (
        <Row justify="between" gap="sm" wrap>
          {metric('对话轮数', String(stats.turns))}
          {metric(
            missing && stats.reported ? '已知 Token' : 'Token',
            stats.reported ? millions(stats.tokens) : '未知'
          )}
          {metric(
            stats.priced && partialEstimate(stats) ? 'API 估算（部分）' : 'API 估算',
            priceLabel(stats)
          )}
        </Row>
      ) : (
        note('本期暂无用量')
      )}
      {(missing > 0 || stats.blocked > 0) && (
        <Row justify="between" gap="xs" wrap>
          {missing > 0 && note(missing + ' 轮未返回 Token')}
          {stats.blocked > 0 && note('拦截 ' + stats.blocked + ' 次', 'warning')}
        </Row>
      )}
      {stats.priced < stats.tokens &&
        note('已知用量中有 ' + millions(stats.tokens - stats.priced) + ' 未估价', 'warning')}
    </Box>
  )
}

function details(stats: UsageTotals) {
  const parts = tokenParts(stats)
  return (
    <Stack gap="xs">
      {parts.length ? (
        <Row justify="between" gap="sm" wrap>
          {parts.map(([label, value]) => (
            <Box key={label} gap="none" shrink={false}>
              {note(label)}
              <Text size="sm" weight="medium">
                {value}
              </Text>
            </Box>
          ))}
        </Row>
      ) : (
        note('未返回 Token 明细')
      )}
      {note(estimate(stats))}
    </Stack>
  )
}

function modelRow(m: ModelSummary, expanded: boolean) {
  const partial = m.reported > 0 && m.reported < m.turns
  const name = m.model || '默认模型'
  const provider = [agentNames[m.agent], m.effort].filter(Boolean).join(' · ')
  const amount = m.reported ? (partial ? '已知 ' : '') + millions(m.tokens) : 'Token 未知'
  const turns = m.turns + ' 轮'
  // 长模型名在明细中独占整行，避免与右侧的数字挤在同一列。
  if (expanded)
    return (
      <Stack gap="xs">
        <Text size="sm" weight="semibold">
          {name}
        </Text>
        <Row justify="between" gap="xs" wrap>
          {note(provider + ' · ' + turns)}
          <Text size="sm" weight="medium">
            {amount}
          </Text>
        </Row>
        {m.reported > 0 && details(m)}
      </Stack>
    )
  return (
    <Box direction="row" gap="sm" align="start">
      <Box grow minWidth={0} gap="none">
        <Text size="sm" weight="medium" truncate>
          {name}
        </Text>
        {note(provider)}
      </Box>
      <Box align="end" shrink={false} gap="none">
        <Text size="sm" weight="medium">
          {amount}
        </Text>
        {note(turns)}
      </Box>
    </Box>
  )
}

function usageHeading(stats: UsageSummary, expanded: boolean) {
  if (expanded) return '用量明细'
  if (!stats.models.length) return 'Token 构成与估价'
  return '模型用量'
}

// 设备用量和工作机「我的用量」共用同一份五周期统计组件。
export function usagePanel(data: Record<UsagePeriod, UsageSummary>, title = '用量概览') {
  const selected = read(period)
  const stats = data[selected]
  const expanded = read(usageExpanded)
  const listed = stats.models.reduce((n, m) => n + m.turns, 0)
  return (
    <Stack gap="sm">
      <Text size="sm" weight="semibold">
        {title}
      </Text>
      <Tabs
        label="统计周期"
        value={selected}
        onChange={(v) => {
          const next = usagePeriods.find((p) => p.value === v)
          if (next && next.value !== selected) {
            set(period, next.value)
            set(usageExpanded, false)
          }
        }}
      >
        {usagePeriods.map(({ value, label }) => (
          <Tab key={value} label={label} value={value}>
            {selected === value && overview(stats)}
          </Tab>
        ))}
      </Tabs>
      {(stats.models.length > 0 || stats.reported > 0) &&
        withHelp(
          '用量估算',
          '1M = 100 万 Token。按厂商公开的标准 API 价估算，实际费用以账单为准。无法确认单价、计价档位或用量明细的部分未计入。',
          <Row justify="between" gap="xs">
            {note(usageHeading(stats, expanded))}
            <Button size="sm" variant="ghost" onPress={() => set(usageExpanded, !expanded)}>
              {expanded ? '收起明细' : '查看明细'}
            </Button>
          </Row>
        )}
      {expanded && stats.reported > 0 && details(stats)}
      {stats.models.length > 0 && (
        <Box maxHeight={expanded ? 360 : 220} scroll="y" gap="sm">
          {stats.models.map((m, i) => (
            <Stack key={i} gap="sm">
              {expanded && <Separator />}
              {modelRow(m, expanded)}
            </Stack>
          ))}
          {listed < stats.turns && note('只列出使用最多的 ' + stats.models.length + ' 项')}
        </Box>
      )}
    </Stack>
  )
}

function usage(s: State, d: Device) {
  const mode = s.host.usage.settings.mode
  if (!d.usage || mode === 'off') return null
  return (
    <Stack gap="sm">
      {usagePanel(d.usage)}
      {(mode === 'smart' || mode === 'fixed') &&
        d.usage.status &&
        note('最近状态 · ' + d.usage.status, 'warning')}
      {limits(s, d)}
      <Separator />
    </Stack>
  )
}

export function devicePage(s: State, d: Device) {
  const shown = displayName(d)
  const original = originalName(d)
  return (
    <Stack gap="sm">
      <Stack gap="xs">
        {back(
          shown,
          { at: 'home' },
          <Badge tone={d.online ? 'success' : 'neutral'}>{d.online ? '在线' : '离线'}</Badge>
        )}
        {original && note('原名 ' + original)}
        {deviceInfo(s, d)}
      </Stack>
      <Separator />
      <Stack gap="xs">
        <Text size="sm" weight="semibold">
          设备备注
        </Text>
        {aliasField({
          kind: 'device',
          id: d.id,
          current: d.alias,
          original: d.name
        })}
      </Stack>
      {deviceMembership(s, d)}
      <Separator />
      {usage(s, d)}
      {!d.groupId && grants(s, d)}
      {sharing(s, d)}
      <Separator />
      {guarded(
        'revoke/' + d.id,
        '移除设备',
        '「' +
          shown +
          '」' +
          (original ? '（原名 ' + original + '）' : '') +
          '会立即断开，再次使用需要重新配对。',
        { type: 'revoke', id: d.id },
        { beside: note('设备编号 ' + d.id.slice(0, 8)) }
      )}
    </Stack>
  )
}

export function groupPage(s: State, group: DeviceGroup) {
  return (
    <Stack gap="sm">
      {groupHeader(s, group)}
      <Separator />
      {note('模型配置对整组生效。用量限额与二次分享仍按工作机设置。')}
      {grants(s, group)}
      {s.host.relayModels?.length || group.relays?.length ? relayGrants(s, group) : null}
      {s.host.running && <Separator />}
      {s.host.running && dissolve(group)}
    </Stack>
  )
}

// 选中的登录全部失效时不自动改用其他登录，只在排查设备权限时提供恢复操作。
function recoverLogin(s: State, agent: PoolAgent) {
  const { enabled, error, accounts, ids } = poolOf(s, agent)
  if (
    !enabled ||
    (!error && (!accounts || accounts.length > 1 || accounts.some((a) => ids.includes(a.id))))
  )
    return null
  return (
    <Stack gap="xs">
      {note(error || '中心选用的登录已失效。', 'warning')}
      {guarded(
        'default/' + agent,
        '恢复默认登录',
        '所有工作机的 ' + agentNames[agent] + ' 新会话都会改用中心的默认登录。',
        agent === 'codex'
          ? { type: 'setCodexPool', enabled: false, ids: [] }
          : { type: 'setProfilePool', agent, enabled: false, ids: [] }
      )}
    </Stack>
  )
}

const pageSize = 10
function picker(edit: AccessDraft, listed?: { model: string; displayName: string }[]) {
  const missing = edit.selected.filter((id) => !listed?.some((m) => m.model === id))
  const query = edit.query.trim().toLowerCase()
  const rows = [
    ...missing.map((model) => ({ model, displayName: listed ? '中心当前没有此模型' : '已开放' })),
    ...(listed ?? [])
  ].filter((m) => (m.model + ' ' + m.displayName).toLowerCase().includes(query))
  const pages = Math.max(1, Math.ceil(rows.length / pageSize))
  const index = Math.min(edit.page, pages - 1)
  return (
    <Stack gap="xs">
      {(query || (listed?.length ?? 0) > pageSize) && (
        <Input
          label="搜索模型"
          type="search"
          value={edit.query}
          maxLength={96}
          onChange={(query) => set(access, { ...edit, query, page: 0 })}
        />
      )}
      {rows.slice(index * pageSize, (index + 1) * pageSize).map((row) => (
        <Checkbox
          key={row.model}
          label={row.model}
          description={row.displayName !== row.model ? row.displayName : undefined}
          checked={edit.selected.includes(row.model)}
          disabled={busy()}
          onChange={(v) =>
            set(access, {
              ...edit,
              selected: v
                ? [...edit.selected, row.model]
                : edit.selected.filter((id) => id !== row.model)
            })
          }
        />
      ))}
      {!rows.length && query && note('没有匹配的模型。')}
      {pages > 1 && (
        <Row gap="xs">
          <Button
            size="sm"
            variant="ghost"
            disabled={!index}
            onPress={() => set(access, { ...edit, page: index - 1 })}
          >
            上一页
          </Button>
          {note(index + 1 + ' / ' + pages)}
          <Button
            size="sm"
            variant="ghost"
            disabled={index + 1 >= pages}
            onPress={() => set(access, { ...edit, page: index + 1 })}
          >
            下一页
          </Button>
        </Row>
      )}
    </Stack>
  )
}

export function accessPage(s: State, d: Device | DeviceGroup, agent: Provider) {
  const edit = read(access) ?? { mode: 'off' as Mode, selected: [], query: '', page: 0 }
  const runtime = s.cli?.items.find((item) => item.id === agent)
  const reading = readingModels(agent)
  const preparing =
    !!runtime && !runtime.current && ['checking', 'downloading', 'verifying'].includes(runtime.status)
  const catalog = s.host.catalog
  const listed = catalog?.agent === agent ? catalog.models : undefined
  const pooling = poolAgents.find((id) => id === agent)
  const models = edit.mode === 'all' ? '*' : edit.mode === 'off' ? [] : edit.selected
  const previous = d.access[agent]
  const tight = models !== '*' && (previous === '*' || !!previous?.some((id) => !models.includes(id)))
  const changed =
    models === '*'
      ? previous !== '*'
      : previous === '*' ||
        (previous?.length || 0) !== models.length ||
        models.some((id) => !previous?.includes(id))
  const grouped = !('online' in d)
  const done = { at: grouped ? 'group' : 'device', id: d.id } as const
  const original = grouped ? '' : originalName(d)
  return (
    <Stack gap="sm">
      {withHelp(
        '授权',
        needs[agent] +
          (catalog?.agent === agent && catalog.toolMode === 'native'
            ? '旧版工作机和首次握手失败的会话使用文本约定。'
            : ''),
        back(agentNames[agent], done)
      )}
      {note(
        grouped
          ? '分组「' + d.name + '」· 对整组生效'
          : '授权对象　' + displayName(d) + (original ? '（原名 ' + original + '）' : '')
      )}
      {catalog?.agent === agent &&
        catalog.toolMode &&
        note(
          catalog.toolMode === 'text'
            ? '中心预检未通过，使用文本约定。'
            : catalog.toolMode === 'mixed'
              ? '部分登录支持原生工具，其余使用文本约定。'
              : '中心已支持原生工具。'
        )}
      {pooling && recoverLogin(s, pooling)}
      <RadioGroup
        label="开放范围"
        labelHidden
        value={edit.mode}
        options={[
          { value: 'off', label: '关闭' },
          { value: 'all', label: '全部模型', description: '包括以后新增的模型' },
          {
            value: 'selected',
            label: '指定模型' + (edit.mode === 'selected' ? ' · 已选 ' + edit.selected.length : '')
          }
        ]}
        disabled={busy()}
        onChange={(mode) => {
          if (mode !== 'all' && mode !== 'selected' && mode !== 'off') return
          set(access, { ...edit, mode, page: 0, query: '' })
          if (mode === 'selected' && !listed) return act({ type: 'hostModels', agent })
        }}
      />
      {preparing && (
        <Progress
          label={'正在准备 ' + agentNames[agent] + '，完成后自动读取模型'}
          value={
            runtime?.total ? Math.floor((100 * (runtime.received ?? 0)) / runtime.total) : undefined
          }
        />
      )}
      {runtime?.status === 'error' && (
        <Stack gap="xs">
          {note(runtime.message || '运行环境异常', 'danger')}
          {runtimeLink(runtime.id)}
        </Stack>
      )}
      {runtime?.status === 'login' && !reading && !listed && (
        <Stack gap="xs">
          {note('需登录后才能读取模型。', 'warning')}
          {runtimeLink(runtime.id)}
        </Stack>
      )}
      {edit.mode === 'selected' && picker(edit, listed)}
      <Row justify="between" gap="xs">
        {listed && note(listed.length + ' 个可用模型')}
        <Button
          size="sm"
          variant="ghost"
          disabled={busy() || preparing}
          onPress={() => act({ type: 'hostModels', agent })}
        >
          {reading ? '正在读取模型…' : listed ? '重新读取' : '读取模型'}
        </Button>
      </Row>
      {tight && note(disconnectWarning(grouped), 'warning')}
      <Button
        variant="solid"
        tone={tight ? 'danger' : 'accent'}
        disabled={
          !s.host.running || busy() || !changed || (edit.mode === 'selected' && !edit.selected.length)
        }
        onPress={async () => {
          if (await act({ type: grouped ? 'setGroupAccess' : 'setAccess', id: d.id, agent, models }))
            go(done)
        }}
      >
        保存
      </Button>
    </Stack>
  )
}
