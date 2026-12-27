import {
  atom,
  Badge,
  Box,
  Button,
  Collapsible,
  Progress,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Text,
  type Tone
} from 'orca'
import { agentNames, type CliId, type CliItem, type CliPolicy, type State } from '../protocol'
import { note, size as byteSize } from './parts'
import { act, busy } from './store'

const opened = atom(false)

const names: Record<CliId, string> = {
  codex: agentNames.codex,
  antigravity: agentNames.antigravity,
  cursor: agentNames.cursor,
  pi: agentNames.pi,
  dsh: agentNames.dsh,
  opencode: agentNames.opencode,
  claude: agentNames.claude,
  kiro: agentNames.kiro,
  node: 'Node'
}

const statusLabels: Record<CliItem['status'], string> = {
  idle: '空闲',
  checking: '检查中',
  downloading: '下载中',
  verifying: '校验中',
  ready: '就绪',
  error: '失败',
  pending: '等待中',
  login: '需登录'
}

const statusTones: Record<CliItem['status'], Tone> = {
  idle: 'neutral',
  checking: 'neutral',
  downloading: 'neutral',
  verifying: 'neutral',
  ready: 'success',
  error: 'danger',
  pending: 'warning',
  login: 'warning'
}

const policies: readonly { value: CliPolicy; label: string }[] = [
  { value: 'stable', label: '稳定版' },
  { value: 'pinned', label: '固定版本' },
  { value: 'beta', label: '测试版' }
]

const working = new Set<CliItem['status']>(['checking', 'downloading', 'verifying', 'pending'])

function versionText(item: CliItem) {
  const parts: string[] = []
  if (item.current) {
    parts.push(
      item.version && item.version !== item.current
        ? '当前 v' + item.current + ' → 目标 v' + item.version
        : '版本 v' + item.current
    )
  } else if (item.version) parts.push('版本 v' + item.version)
  else parts.push('版本未知')
  if (item.source === 'system') parts.push('系统')
  else if (item.source === 'managed') parts.push('托管')
  if (item.manual) parts.push('手动安装')
  return parts.join(' · ')
}

function percentOf(item: CliItem) {
  if (!item.total || item.total <= 0) return undefined
  return Math.min(100, Math.floor(((item.received ?? 0) / item.total) * 100))
}

function runtimeItem(item: CliItem) {
  const name = names[item.id]
  const pending = busy()
  const active = working.has(item.status)
  const locked = pending || active
  const run = (op: 'prepare' | 'cancel' | 'rollback' | 'login' | 'check') =>
    act({ type: 'cliAction', id: item.id, op })
  const mismatch = !!item.version && !!item.current && item.version !== item.current
  const install =
    !item.manual && !active && ((item.status !== 'ready' && item.status !== 'login') || mismatch)
  const rollback = !item.manual && !!item.previous && !active
  const cancel = !item.manual && active
  return (
    <Box key={item.id} background="muted" padding="sm" radius="sm" gap="xs">
      <Row justify="between" gap="xs" wrap>
        <Text size="sm" weight="semibold">
          {name}
        </Text>
        <Badge tone={statusTones[item.status]}>{statusLabels[item.status]}</Badge>
      </Row>
      {note(versionText(item))}
      {item.status === 'downloading' && (
        <Stack gap="xs">
          <Progress label={'正在下载 ' + name} value={percentOf(item)} />
          {item.received !== undefined &&
            note('已下载 ' + byteSize(item.received) + (item.total ? ' / ' + byteSize(item.total) : ''))}
        </Stack>
      )}
      {item.status === 'checking' && <Spinner label={name + ' 正在检查'} />}
      {item.status === 'verifying' && <Spinner label={name + ' 正在校验'} />}
      {item.status === 'pending' && <Spinner label={name + ' 等待中'} />}
      {item.message && note(item.message, item.status === 'error' ? 'danger' : undefined)}
      {item.status === 'login' &&
        !item.login &&
        !item.message &&
        note('需要登录后才能使用。', 'warning')}
      {item.login && note('登录引导：' + item.login)}
      {item.manual ? (
        note('手动安装，仅支持检查修复与登录引导。')
      ) : (
        <Select
          label={name + ' 更新策略'}
          value={item.policy}
          disabled={locked}
          options={policies}
          onChange={(value) => act({ type: 'cliPolicy', id: item.id, policy: value as CliPolicy })}
        />
      )}
      <Row gap="xs" wrap>
        {install && (
          <Button
            size="sm"
            variant="outline"
            icon="download"
            disabled={pending}
            onPress={() => run('prepare')}
          >
            安装
          </Button>
        )}
        {cancel && (
          <Button
            size="sm"
            variant="outline"
            icon="stop"
            disabled={pending}
            onPress={() => run('cancel')}
          >
            取消
          </Button>
        )}
        <Button size="sm" variant="ghost" icon="check" disabled={locked} onPress={() => run('check')}>
          检查修复
        </Button>
        {rollback && (
          <Button size="sm" variant="ghost" disabled={pending} onPress={() => run('rollback')}>
            回滚到 {item.previous}
          </Button>
        )}
        {item.login && (
          <Button size="sm" variant="ghost" disabled={pending} onPress={() => run('login')}>
            登录引导
          </Button>
        )}
      </Row>
    </Box>
  )
}

export function runtimes(s: State) {
  const cli = s.cli
  if (!cli) return null
  const open = read(opened)
  const pending = busy()
  return (
    <Collapsible title="运行环境" open={open} onChange={(v) => set(opened, v)}>
      {open && (
        <Stack gap="sm">
          <Row justify="between" gap="xs" wrap>
            {note('检查兼容更新只采用签名清单中与当前插件版本兼容的版本。')}
            <Button
              size="sm"
              variant="outline"
              icon="refresh"
              disabled={pending || cli.checking}
              onPress={() => act({ type: 'cliRefresh' })}
            >
              检查兼容更新
            </Button>
          </Row>
          {cli.checking && <Spinner label="正在检查兼容更新" />}
          {cli.message && note(cli.message)}
          {!cli.items.length && note('没有需要管理的运行环境。')}
          {cli.items.map(runtimeItem)}
        </Stack>
      )}
    </Collapsible>
  )
}
