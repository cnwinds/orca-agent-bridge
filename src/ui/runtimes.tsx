import {
  Badge,
  Box,
  Button,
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
import { entry, note, size as byteSize, withHelp } from './parts'
import { act, busy, inspectRuntime, open, openedHelp, runtimeDetail, view } from './store'

const names: Record<CliId, string> = {
  codex: agentNames.codex,
  antigravity: agentNames.antigravity,
  cursor: agentNames.cursor,
  pi: agentNames.pi,
  dsh: agentNames.dsh,
  opencode: agentNames.opencode,
  claude: agentNames.claude,
  kiro: agentNames.kiro,
  node: 'Node.js'
}

const statusLabels: Record<CliItem['status'], string> = {
  idle: '未检查',
  checking: '检查中',
  downloading: '下载中',
  verifying: '校验中',
  ready: '就绪',
  error: '失败',
  pending: '等待空闲',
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
        : 'v' + item.current
    )
  } else if (item.version) parts.push((item.manual ? '要求 v' : '目标 v') + item.version)
  else parts.push('版本未知')
  if (item.source === 'system') parts.push('系统')
  else if (item.source === 'managed') parts.push('托管')
  return parts.join(' · ')
}

function percentOf(item: CliItem) {
  if (!item.total || item.total <= 0) return undefined
  return Math.min(100, Math.floor(((item.received ?? 0) / item.total) * 100))
}

export function runtimeLink(id: CliId) {
  return (
    <Button size="sm" variant="ghost" icon="wrench" onPress={() => inspectRuntime(id)}>
      {'查看 ' + names[id] + ' 运行环境'}
    </Button>
  )
}

function runtimeItem(item: CliItem) {
  const name = names[item.id]
  const expanded = read(runtimeDetail) === item.id
  const pending = busy()
  const active = working.has(item.status)
  const locked = pending || active
  const run = (op: 'prepare' | 'cancel' | 'rollback' | 'login' | 'check') =>
    act({ type: 'cliAction', id: item.id, op })
  const mismatch = !!item.version && !!item.current && item.version !== item.current
  const install =
    !item.manual && !active && ((item.status !== 'ready' && item.status !== 'login') || mismatch)
  const status = item.status
  const toggle = () => {
    set(openedHelp, '')
    set(runtimeDetail, expanded ? null : item.id)
  }
  const showMessage = status === 'error' || (status === 'ready' && mismatch)
  return (
    <Stack key={item.id} gap="xs">
      {entry(
        item.id,
        name,
        toggle,
        <Badge tone={statusTones[status]}>{statusLabels[status]}</Badge>,
        versionText(item)
      )}
      {status === 'downloading' && (
        <Stack gap="xs">
          <Progress label={'正在下载 ' + name} labelHidden value={percentOf(item)} />
          {item.received !== undefined &&
            note('已下载 ' + byteSize(item.received) + (item.total ? ' / ' + byteSize(item.total) : ''))}
        </Stack>
      )}
      {status === 'error'
        ? note(item.message.trim() || '请展开程序，检查安装后重试。', 'danger')
        : showMessage && item.message && note(item.message, 'warning')}
      {active && !item.manual && (
        <Row justify="end">
          <Button
            size="sm"
            variant="outline"
            icon="stop"
            disabled={pending}
            onPress={() => run('cancel')}
          >
            取消
          </Button>
        </Row>
      )}
      {expanded && (
        <Box background="muted" padding="sm" radius="sm" gap="xs">
          {item.loginHelp && note(item.loginHelp)}
          {!showMessage &&
            !active &&
            (status !== 'idle' || item.message === item.login) &&
            item.message &&
            note(item.message)}
          {item.manual
            ? status === 'idle' &&
              item.message &&
              item.message !== item.login &&
              withHelp(name + ' 安装', item.message, note('需要本机安装'))
            : withHelp(
                name + ' 更新策略',
                '稳定版自动跟进已验证版本。固定版本保留当前版本。测试版还会接收通过兼容检查的测试版本。回滚后自动固定。',
                <Select
                  label={name + ' 更新策略'}
                  value={item.policy}
                  disabled={locked}
                  options={policies}
                  onChange={(value) =>
                    act({ type: 'cliPolicy', id: item.id, policy: value as CliPolicy })
                  }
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
                {mismatch ? '更新' : '安装'}
              </Button>
            )}
            {!install && !active && (
              <Button
                size="sm"
                variant="ghost"
                icon="check"
                disabled={pending}
                onPress={() => run('check')}
              >
                {item.manual ? '检查版本' : '检查修复'}
              </Button>
            )}
            {!item.manual && item.previous && !active && (
              <Button size="sm" variant="ghost" disabled={pending} onPress={() => run('rollback')}>
                回滚到 {item.previous}
              </Button>
            )}
            {item.login && !active && (
              <Button size="sm" variant="ghost" disabled={pending} onPress={() => run('login')}>
                登录引导
              </Button>
            )}
          </Row>
        </Box>
      )}
    </Stack>
  )
}

export function runtimes(s: State) {
  const cli = s.cli
  if (!cli) return null
  const managed = cli.items.filter((item) => !item.manual)
  const manual = cli.items.filter((item) => item.manual)
  return (
    <Stack gap="sm">
      {read(view).at === 'access' && (
        <Row>
          <Button size="sm" variant="ghost" onPress={() => open('center')}>
            ‹ 返回授权
          </Button>
        </Row>
      )}
      {withHelp(
        '本机程序',
        '这里管理本机程序。工作机用 Codex 执行沙箱命令，中心按需准备各项服务。点程序名管理版本或查看登录引导。更新只接受与本插件兼容的签名清单，已有任务结束后再切换。',
        <Row justify="between" gap="xs" wrap>
          <Text size="sm" weight="semibold">
            本机程序
          </Text>
          <Button
            size="sm"
            variant="ghost"
            icon="refresh"
            disabled={busy() || cli.checking}
            onPress={() => act({ type: 'cliRefresh' })}
          >
            检查兼容更新
          </Button>
        </Row>
      )}
      {cli.checking ? <Spinner label="正在检查兼容更新" /> : cli.message && note(cli.message)}
      {!cli.items.length && note('没有需要管理的运行环境。')}
      {!!managed.length && <Stack gap="xs">{managed.map(runtimeItem)}</Stack>}
      {!!manual.length && (
        <Stack gap="xs">
          {withHelp(
            '手动安装',
            '这些程序需要自行安装。插件可以检查版本和提供登录引导。',
            <Text size="sm" weight="semibold">
              手动安装
            </Text>
          )}
          {manual.map(runtimeItem)}
        </Stack>
      )}
    </Stack>
  )
}
