import {
  Box,
  Button,
  Callout,
  Code,
  CodeView,
  IconButton,
  Input,
  List,
  ListItem,
  Progress,
  read,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  type OrcaNode
} from 'orca'
import type { Action, Session, State } from '../protocol'
import {
  act,
  approvalAccessKey,
  busy,
  confirm,
  deviceName,
  go,
  locked,
  openedHelp,
  refresh,
  type View
} from './store'

export function note(text: OrcaNode, tone?: 'warning' | 'danger') {
  return (
    <Text size="xs" muted={!tone} tone={tone}>
      {text}
    </Text>
  )
}

// 悬停和键盘聚焦由 Orca 显示原生提示，点击可在原位展开，便于阅读长说明。
export function withHelp(label: string, text: string, content: OrcaNode) {
  const expanded = read(openedHelp) === label
  return (
    <Stack gap="xs">
      <Box direction="row" align="center" gap="xs">
        <Box grow minWidth={0}>
          {content}
        </Box>
        <IconButton
          icon={expanded ? 'close' : 'info'}
          label={label + '说明'}
          tooltip={expanded ? '收起说明' : text}
          size="sm"
          variant="ghost"
          onPress={() => set(openedHelp, expanded ? '' : label)}
        />
      </Box>
      {expanded && note(text)}
    </Stack>
  )
}

export function refreshButton() {
  return (
    <IconButton
      icon="refresh"
      label="刷新状态"
      size="sm"
      variant="ghost"
      disabled={busy()}
      onPress={refresh}
    />
  )
}

export function back(title: string, to: View, extra?: OrcaNode) {
  return (
    <Row justify="between" gap="xs">
      <Row gap="xs">
        <Button size="sm" variant="ghost" onPress={() => go(to)}>
          ‹ 返回
        </Button>
        <Text weight="semibold" truncate>
          {title}
        </Text>
      </Row>
      {extra}
    </Row>
  )
}

// 可进入下一层的一行。Orca 把行内的子内容排在说明下方，所以状态放在列表外侧才能靠右。
export function entry(
  key: string,
  title: string,
  onPress: (() => unknown) | undefined,
  aside: OrcaNode,
  description?: string
) {
  return (
    <Box key={key} direction="row" align="center" gap="xs">
      <Box grow minWidth={0}>
        <List label={title}>
          <ListItem title={title} description={description || undefined} onPress={onPress} />
        </List>
      </Box>
      {aside}
    </Box>
  )
}

export const localName = (s: State) => read(deviceName) ?? s.name

export function nameInput(s: State, edited?: () => void) {
  return (
    <Input
      label="本机名称"
      maxLength={40}
      value={localName(s)}
      disabled={busy()}
      onChange={(v) => {
        set(deviceName, v)
        edited?.()
      }}
    />
  )
}

// 不可撤销或会中断任务的操作统一在原位置二次确认。
export function confirming(key: string, title: string, impact: string, run: () => unknown) {
  if (read(confirm) !== key) return null
  return (
    <Callout tone="warning" title={title + '？'}>
      <Stack gap="xs">
        <Text size="sm">{impact}</Text>
        <Row gap="xs">
          <Button size="sm" variant="solid" tone="danger" disabled={busy()} onPress={run}>
            {'确认' + title}
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set(confirm, '')}>
            取消
          </Button>
        </Row>
      </Stack>
    </Callout>
  )
}

// 平时只是一个不显眼的入口，确认后才用醒目的颜色。beside 是与它同一行的内容。
export function guarded(
  key: string,
  title: string,
  impact: string,
  action: Action,
  { beside, after }: { beside?: OrcaNode; after?: () => void } = {}
) {
  return (
    confirming(key, title, impact, async () => {
      if (await act(action)) after?.()
    }) ?? (
      <Row justify={beside ? 'between' : 'start'} gap="xs">
        {beside}
        <Button size="sm" variant="ghost" disabled={locked()} onPress={() => set(confirm, key)}>
          {title}
        </Button>
      </Row>
    )
  )
}

export function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + ' KiB'
  return (bytes / (1024 * 1024)).toFixed(2) + ' MiB'
}

const runtimeNote = '仅 Codex 及沙箱命令依赖 Codex CLI。配对、启动中心和其他服务不受影响。'

export function preparation(s: State) {
  const { status, received, total, message } = s.runtime
  if (status === 'ready' || status === 'idle') return null
  if (status === 'error')
    return (
      <Callout tone="danger" title="Codex CLI 准备失败" icon="error">
        <Stack gap="xs">
          <Text size="sm">{message.slice(0, 800) || '请检查网络连接后重试。'}</Text>
          {withHelp(
            'Codex CLI',
            runtimeNote,
            <Row>
              <Button size="sm" disabled={busy()} onPress={() => act({ type: 'retryRuntime' })}>
                重试
              </Button>
            </Row>
          )}
        </Stack>
      </Callout>
    )
  if (status !== 'downloading')
    return withHelp(
      'Codex CLI',
      runtimeNote,
      <Spinner
        label={message || (status === 'verifying' ? '正在校验 Codex CLI' : '正在检查 Codex CLI')}
      />
    )
  // 服务端未提供总长度时只显示已接收的大小，进度条保持不定状态。
  const known = total > 0
  return withHelp(
    'Codex CLI',
    runtimeNote,
    <Stack gap="xs">
      <Progress
        label="正在下载 Codex CLI"
        value={known ? Math.min(100, Math.floor((received / total) * 100)) : undefined}
      />
      {note('已下载 ' + size(received) + (known ? ' / ' + size(total) : ''))}
    </Stack>
  )
}

// 单个文本节点不能超过 Orca 限制。按段切分长内容，避免截断待审批的操作。
function parts(text: string): string[] {
  const out: string[] = []
  while (text.length > 4000) {
    const nl = text.lastIndexOf('\n', 3999)
    const cut = nl > 2500 ? nl + 1 : /[\ud800-\udbff]/.test(text[3999]) ? 3999 : 4000
    out.push(text.slice(0, cut))
    text = text.slice(cut)
  }
  return [...out, text]
}

// 审批始终显示在最上方，不受当前所在页面影响。
export const approvals = (s: State) => s.sessions.map((session) => approval(s, session))

function approval(s: State, { approval: a, project, center, centerId, access }: Session) {
  if (!a) return null
  const edit = a.kind === 'edit'
  const safe =
    !!a.command.trim() &&
    !!a.cwd.trim() &&
    !/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(
      a.command.replace(/\r\n/g, '\n') + a.cwd
    )
  const online = centerId
    ? s.centers.some((c) => c.id === centerId && c.status === 'online')
    : s.client.status === 'online'
  const answer = (accept: boolean) => act({ type: 'approve', id: a.id, accept })
  const escalateKey = approvalAccessKey(a.id)
  const escalate = () => act({ type: 'approve', id: a.id, accept: true, scope: 'session' })
  return (
    <Callout
      key={a.id}
      tone="warning"
      title={edit ? '允许修改本机文件？' : '允许在本机执行此命令？'}
      icon={edit ? 'edit' : 'terminal'}
    >
      <Stack gap="sm">
        {parts(a.command).map((code, i) => (
          <CodeView key={i} code={code} wrap maxHeight="none" />
        ))}
        <Text size="xs">
          {center && center + ' · '}
          {project} · 目录 <Code>{a.cwd}</Code>
        </Text>
        {a.reason && <Text size="sm">{a.reason.slice(0, 2000)}</Text>}
        {!safe
          ? note('内容或路径为空，或包含不可见字符，只能拒绝。', 'danger')
          : note(edit ? '超时自动拒绝。' : '输出会发往中心。超时自动拒绝。')}
        {access === 'relay' && note('中转模型始终逐次审批，不能开启本会话完全访问。')}
        {confirming(
          escalateKey,
          '开启本会话完全访问',
          '仅本次按旧权限执行，后续轮次生效。本会话中该中心的直连模型可以用你的身份执行命令、改动项目外的文件和联网，不再询问。仅对本次会话有效，中转模型仍逐次审批。',
          escalate
        ) ?? (
          <Row gap="xs">
            <Button
              variant="solid"
              tone="accent"
              size="sm"
              disabled={!safe || !online || busy()}
              onPress={() => answer(true)}
            >
              仅允许这一次
            </Button>
            {access === 'ask' && (
              <Button
                variant="outline"
                size="sm"
                disabled={!safe || !online || busy()}
                onPress={() => set(confirm, escalateKey)}
              >
                本会话完全访问
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={busy()} onPress={() => answer(false)}>
              拒绝
            </Button>
          </Row>
        )}
      </Stack>
    </Callout>
  )
}
