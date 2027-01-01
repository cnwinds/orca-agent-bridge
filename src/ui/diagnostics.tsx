import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  EmptyState,
  IconButton,
  Input,
  KeyValue,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text,
  type KeyValueItem
} from 'orca'
import {
  agentNames,
  providerIds,
  type Diagnostic,
  type DiagnosticPage,
  type DiagnosticQuery,
  type Provider,
  type State
} from '../protocol'
import {
  accessLabel,
  connectionLabel,
  exitLabel,
  phaseLabel,
  stepLines,
  summarizePage,
  summarizeRow
} from '../diagnostic-summary'
import { note, withHelp } from './parts'
import { reasonLabel } from '../diagnostic-reasons'
import { openedHelp, receive } from './store'

export type DiagRow = Diagnostic & { message: string }

type DiagFilter = {
  since: string
  agent: string
  code: string
  device: string
  ref: string
  page: number
}

const pageSize = 20
const sinceMs: Record<string, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000
}

const freshFilter = (device = ''): DiagFilter => ({
  since: '',
  agent: '',
  code: '',
  device,
  ref: '',
  page: 0
})

export const diagOpen = atom(false)
const filter = atom<DiagFilter>(freshFilter())
const data = atom<DiagnosticPage | null>(null)
const loading = atom(false)
const error = atom('')
const selected = atom('')
const notice = atom('')
const asking = atom(false)
const clearing = atom(false)

// 只保留最新一次诊断请求的结果，避免旧筛选的迟到响应覆盖当前页面。
let sequence = 0

export function queryOf(value: DiagFilter, now = Date.now()): DiagnosticQuery {
  const query: DiagnosticQuery = {}
  if (value.since && sinceMs[value.since]) query.since = now - sinceMs[value.since]
  if (value.agent && providerIds.includes(value.agent as Provider)) query.agent = value.agent as Provider
  if (value.code) query.code = value.code
  const ref = value.ref.trim()
  if (ref) query.ref = ref
  if (value.device) query.device = value.device
  if (value.page > 0) query.offset = value.page * pageSize
  return query
}

export async function loadDiagnostics(target?: DiagFilter) {
  const value = target ?? read(filter)
  const current = ++sequence
  set(loading, true)
  set(error, '')
  set(notice, '')
  try {
    const s = await plugin.request('bridge.act', { type: 'diagnostics', query: queryOf(value) })
    if (current !== sequence || !read(diagOpen)) return
    if (s.error) {
      set(error, s.error)
      set(loading, false)
      return
    }
    const { diagnostics: ignored, ...snapshot } = s
    receive(snapshot)
    if (!s.diagnostics) {
      set(error, '诊断日志暂不可用。')
      set(loading, false)
      return
    }
    set(data, s.diagnostics)
    set(loading, false)
    const picked = read(selected)
    if (picked && !s.diagnostics.rows.some((row, index) => keyOf(row, index) === picked))
      set(selected, '')
  } catch (reason) {
    if (current !== sequence || !read(diagOpen)) return
    set(error, '操作未完成，请检查本机诊断存储。')
    set(loading, false)
  }
}

export function openDiagnostics(device?: string) {
  const next = freshFilter(device)
  set(openedHelp, '')
  set(diagOpen, true)
  set(filter, next)
  set(data, null)
  set(error, '')
  set(selected, '')
  set(notice, '')
  set(asking, false)
  set(clearing, false)
  return loadDiagnostics(next)
}

export function closeDiagnostics() {
  sequence++
  set(openedHelp, '')
  set(diagOpen, false)
  set(data, null)
  set(loading, false)
  set(error, '')
  set(selected, '')
  set(notice, '')
  set(asking, false)
  set(clearing, false)
}

function changeFilter(patch: Partial<DiagFilter>) {
  const next = { ...read(filter), ...patch, page: 0 }
  set(filter, next)
  set(data, null)
  set(error, '')
  set(selected, '')
  set(notice, '')
  return loadDiagnostics(next)
}

function changePage(page: number) {
  const next = { ...read(filter), page }
  set(filter, next)
  set(data, null)
  set(error, '')
  set(selected, '')
  set(notice, '')
  return loadDiagnostics(next)
}

async function clearLogs() {
  set(clearing, true)
  set(error, '')
  set(notice, '')
  try {
    const s = await plugin.request('bridge.act', { type: 'clearDiagnostics' })
    if (!read(diagOpen)) return
    if (s.error) {
      set(error, s.error)
      return
    }
    const { diagnostics: ignored, ...snapshot } = s
    receive(snapshot)
    set(asking, false)
    set(data, null)
    set(selected, '')
    const next = { ...read(filter), page: 0 }
    set(filter, next)
    await loadDiagnostics(next)
  } catch (reason) {
    if (!read(diagOpen)) return
    set(error, '操作未完成，请检查本机诊断存储。')
  } finally {
    set(clearing, false)
  }
}

async function copy(rows: DiagRow[], done: string) {
  try {
    let copied = false
    if (globalThis.navigator?.clipboard?.writeText) {
      try {
        await globalThis.navigator.clipboard.writeText(
          rows.length === 1 ? summarizeRow(rows[0]) : summarizePage(rows)
        )
        copied = true
      } catch {}
    }
    if (!copied) {
      const state = await plugin.request('bridge.act', {
        type: 'copyDiagnostics',
        rows: rows.map(({ at, ref, code }) => ({ at, ref, code }))
      })
      if (state.error) throw Error()
    }
    set(notice, done)
  } catch {
    set(notice, '复制失败，请重试。')
  }
}

const keyOf = (row: DiagRow, index: number) => `${row.ref}|${row.at}|${row.code}|${row.stage}|${index}`

const sideText = (side: Diagnostic['side']) => (side === 'center' ? '中心' : '工作机')
const levelText = (level: Diagnostic['level']) => (level === 'error' ? '错误' : '警告')

function formatTime(at: number) {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    d.getFullYear() +
    '-' +
    pad(d.getMonth() + 1) +
    '-' +
    pad(d.getDate()) +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes()) +
    ':' +
    pad(d.getSeconds())
  )
}

export function diagnosticsButton(device?: string) {
  return (
    <Row justify="end">
      <Button
        size="sm"
        variant="ghost"
        icon="bug"
        onPress={() => {
          void openDiagnostics(device)
        }}
      >
        诊断日志
      </Button>
    </Row>
  )
}

const any = 'all'

function deviceOptions(s: State, page: DiagnosticPage | null, chosen: string) {
  const known = new Map<string, string>()
  if (!s.host.devices.length)
    for (const d of page?.devices ?? []) known.set(d.id, d.name || d.id.slice(0, 8))
  for (const d of s.host.devices) if (!known.has(d.id)) known.set(d.id, d.name || d.id.slice(0, 8))
  if (chosen && !known.has(chosen)) known.set(chosen, chosen.slice(0, 8))
  return [
    { value: any, label: '全部设备' },
    ...Array.from(known, ([value, label]) => ({ value, label }))
  ]
}

function detailItems(row: DiagRow): KeyValueItem[] {
  const items: KeyValueItem[] = [
    { label: '诊断编号', value: row.ref, code: true },
    { label: '时间', value: formatTime(row.at) },
    { label: '端', value: sideText(row.side) },
    { label: '级别', value: levelText(row.level), tone: row.level === 'error' ? 'danger' : 'warning' },
    { label: '错误码', value: row.code, code: true },
    { label: '阶段', value: row.stage },
    { label: '版本', value: row.version }
  ]
  const add = (
    label: string,
    value: string | number | boolean | undefined,
    extra?: Partial<KeyValueItem>
  ) => {
    if (value === undefined || value === '') return
    items.push({ label, value, ...extra })
  }
  if (row.device) items.push({ label: '设备编号', value: row.device, code: true })
  if (row.agent) items.push({ label: '服务', value: agentNames[row.agent] ?? row.agent })
  add('模型', row.model)
  add('档位', row.effort)
  add('CLI', row.cli)
  add('模式', row.mode)
  add('耗时', row.elapsed === undefined ? undefined : row.elapsed + ' ms')
  add('已交付', row.delivered === undefined ? undefined : row.delivered ? '是' : '否')
  add(
    row.toolPhase ? '收到回执' : '已确认',
    row.confirmed === undefined ? undefined : row.confirmed ? '是' : '否'
  )
  add('可继续', row.canContinue === undefined ? undefined : row.canContinue ? '是' : '否')
  add('最后事件', row.last)
  add('工具', row.tool)
  add('执行权限', accessLabel(row.fullAccess))
  add('工具阶段', phaseLabel(row.toolPhase))
  add('工具原因', reasonLabel(row.toolReason))
  add(
    '当轮工具序号',
    typeof row.toolSeq === 'number' && Number.isFinite(row.toolSeq) ? row.toolSeq : undefined
  )
  add(
    '工具耗时',
    typeof row.toolMs === 'number' && Number.isFinite(row.toolMs) ? row.toolMs + ' ms' : undefined
  )
  add(
    '工具退出码',
    typeof row.toolExit === 'number' && Number.isFinite(row.toolExit)
      ? exitLabel(row.toolExit)
      : undefined
  )
  add('连接', connectionLabel(row.connection))
  add('停止方', row.stoppedBy)
  add('退出码', exitLabel(row.exit))
  add('信号', row.signal)
  add('HTTP', row.http)
  add('工作机原版本', row.installed)
  add('目标', row.target)
  add('Windows 内部版本', row.windowsBuild)
  add('运行环境步骤', row.runtimeStep)
  add('运行环境错误', row.runtimeReason)
  add('失败步骤', row.updateStep)
  add('回滚前步骤', row.failedStep)
  add('系统错误码', row.systemCode)
  return items
}

function detail(row: DiagRow) {
  const steps = stepLines(row.steps)
  return (
    <Card title="诊断详情">
      <Stack gap="sm">
        <KeyValue items={detailItems(row)} />
        {steps.length > 0 && (
          <Stack gap="none">
            <Text size="xs" muted>
              过程
            </Text>
            {steps.map((line, index) => (
              <Text key={index} size="sm">
                {line}
              </Text>
            ))}
          </Stack>
        )}
        <Stack gap="none">
          <Text size="xs" muted>
            消息
          </Text>
          <Text size="sm">{row.message}</Text>
        </Stack>
        <Row justify="end">
          <Button size="sm" variant="outline" icon="copy" onPress={() => copy([row], '已复制单条摘要')}>
            复制本条摘要
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function rowEntry(row: DiagRow, index: number, picked: boolean) {
  const key = keyOf(row, index)
  const tone = row.level === 'error' ? 'danger' : 'warning'
  const description =
    formatTime(row.at) +
    ' · ' +
    sideText(row.side) +
    ' · ' +
    row.stage +
    ' · ' +
    row.ref +
    (row.message ? ' · ' + row.message : '')
  return (
    <Box key={key} direction="row" align="center" gap="xs">
      <Box grow minWidth={0}>
        <List label={row.code || '诊断'}>
          <ListItem
            title={row.code || '未知错误'}
            description={description}
            current={picked}
            onPress={() => set(selected, read(selected) === key ? '' : key)}
          />
        </List>
      </Box>
      <Row gap="xs" align="center">
        <Badge tone={tone}>{levelText(row.level)}</Badge>
        <IconButton
          icon="copy"
          label="复制单条摘要"
          size="sm"
          variant="ghost"
          onPress={() => copy([row], '已复制单条摘要')}
        />
      </Row>
    </Box>
  )
}

export function diagnosticsPage(s: State) {
  const current = read(filter)
  const page = read(data)
  const busy = read(loading)
  const failure = read(error)
  const picked = read(selected)
  const copied = read(notice)
  const confirmClear = read(asking)
  const removing = read(clearing)
  const rows = page?.rows ?? []
  const pages = Math.max(1, Math.ceil((page?.total ?? 0) / pageSize))
  const index = Math.min(current.page, pages - 1)
  const pickedRow = rows.find((row, i) => keyOf(row, i) === picked)
  const filtered = !!(
    current.since ||
    current.agent ||
    current.code ||
    current.device ||
    current.ref.trim()
  )
  const codeOptions = [
    { value: any, label: '全部错误码' },
    ...Array.from(new Set([...(page?.codes ?? []), ...(current.code ? [current.code] : [])])).map(
      (value) => ({ value, label: value })
    )
  ]
  return (
    <Stack gap="sm">
      {withHelp(
        '诊断日志',
        '仅在本机保存，最多 7 天或 10 MiB。不含聊天内容。',
        <Row justify="between" gap="xs">
          <Row gap="xs">
            <Button size="sm" variant="ghost" onPress={closeDiagnostics}>
              ‹ 返回
            </Button>
            <Text weight="semibold" truncate>
              诊断日志
            </Text>
          </Row>
          <Button
            size="sm"
            variant="ghost"
            icon="refresh"
            disabled={busy}
            onPress={() => loadDiagnostics()}
          >
            刷新
          </Button>
        </Row>
      )}
      <Stack gap="sm">
        <Select
          label="时间"
          value={current.since || any}
          options={[
            { value: any, label: '全部时间' },
            { value: '1h', label: '近 1 小时' },
            { value: '24h', label: '近 24 小时' },
            { value: '7d', label: '近 7 天' }
          ]}
          onChange={(since) => changeFilter({ since: since === any ? '' : since })}
        />
        <Select
          label="服务"
          value={current.agent || any}
          options={[
            { value: any, label: '全部服务' },
            ...providerIds.map((id) => ({ value: id, label: agentNames[id] }))
          ]}
          onChange={(agent) => changeFilter({ agent: agent === any ? '' : agent })}
        />
        <Select
          label="设备"
          value={current.device || any}
          options={deviceOptions(s, page, current.device)}
          onChange={(device) => changeFilter({ device: device === any ? '' : device })}
        />
        <Select
          label="错误码"
          value={current.code || any}
          options={codeOptions}
          onChange={(code) => changeFilter({ code: code === any ? '' : code })}
        />
        <Input
          label="诊断编号"
          type="search"
          placeholder="搜索诊断编号"
          maxLength={128}
          value={current.ref}
          onChange={(ref) => changeFilter({ ref })}
        />
      </Stack>
      {copied && note(copied)}
      {failure && (
        <Callout tone="danger" title="读取诊断日志失败" icon="error">
          <Stack gap="xs">
            <Text size="sm">{failure.slice(0, 800)}</Text>
            <Row>
              <Button size="sm" variant="outline" disabled={busy} onPress={() => loadDiagnostics()}>
                重试
              </Button>
            </Row>
          </Stack>
        </Callout>
      )}
      {busy && <Spinner label="正在读取诊断日志" />}
      {page?.volatile && note('当前日志仅保存在内存中，重启后不保留。', 'warning')}
      {!!page?.dropped && note('已清理 ' + page.dropped + ' 条较早日志。')}
      {pickedRow && detail(pickedRow)}
      {page && !rows.length && !busy && (
        <EmptyState
          title="暂无诊断日志"
          description={filtered ? '当前筛选条件下没有记录。' : '出现错误或警告后会显示在这里。'}
          icon="bug"
        />
      )}
      {rows.length > 0 && (
        <Stack gap="xs">
          <Row justify="between" gap="xs" wrap>
            <Text size="sm" weight="semibold">
              日志 · 共 {page?.total ?? rows.length} 条
            </Text>
            <Button size="sm" variant="outline" icon="copy" onPress={() => copy(rows, '已复制本页摘要')}>
              复制本页摘要
            </Button>
          </Row>
          {rows.map((row, i) => rowEntry(row, i, keyOf(row, i) === picked))}
        </Stack>
      )}
      {!!page && page.total > pageSize && (
        <Row gap="xs" justify="between" align="center">
          <Button
            size="sm"
            variant="ghost"
            disabled={index <= 0 || busy}
            onPress={() => changePage(Math.max(0, index - 1))}
          >
            上一页
          </Button>
          {note(index + 1 + ' / ' + pages)}
          <Button
            size="sm"
            variant="ghost"
            disabled={index + 1 >= pages || busy}
            onPress={() => changePage(index + 1)}
          >
            下一页
          </Button>
        </Row>
      )}
      <Stack gap="xs">
        {confirmClear ? (
          <Callout tone="warning" title="清空诊断日志？">
            <Stack gap="xs">
              <Text size="sm">清空本机保存的诊断日志，清空后不能恢复。</Text>
              <Row gap="xs">
                <Button
                  size="sm"
                  variant="solid"
                  tone="danger"
                  disabled={removing || busy}
                  onPress={() => clearLogs()}
                >
                  确认清空诊断日志
                </Button>
                <Button size="sm" variant="ghost" disabled={removing} onPress={() => set(asking, false)}>
                  取消
                </Button>
              </Row>
            </Stack>
          </Callout>
        ) : (
          <Row justify="end">
            <Button
              size="sm"
              variant="ghost"
              icon="delete"
              disabled={removing || busy || !page}
              onPress={() => set(asking, true)}
            >
              清空日志
            </Button>
          </Row>
        )}
      </Stack>
    </Stack>
  )
}
