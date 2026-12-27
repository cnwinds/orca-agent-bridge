import {
  Button,
  Callout,
  plugin,
  read,
  Row,
  Spinner,
  Stack,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import { center } from './ui/center'
import { diagOpen, diagnosticsPage } from './ui/diagnostics'
import { approvals, note, preparation } from './ui/parts'
import { runtimes } from './ui/runtimes'
import { act, busy, current, discover, failure, open, page, receive, report } from './ui/store'
import { work } from './ui/work'

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push(plugin.on('bridge.changed', receive))
  void plugin
    .request('bridge.state')
    .then((s) => {
      if (ctx.signal.aborted) return
      receive(s)
      if (read(page) === 'center') return discover(ctx)
    })
    .catch((error: unknown) => {
      if (!ctx.signal.aborted) report(error)
    })
}

export default function Panel() {
  const s = read(current)
  const at = read(page)
  const diagnostics = read(diagOpen)
  const error = read(failure) || s?.error
  // 执行器准备失败已在下方单独说明，不重复显示。
  const shown = !!error && !(s?.runtime.status === 'error' && error === s.runtime.message)
  return (
    <Stack gap="sm">
      {s?.updates.current ? <Row justify="end">{note('本机插件 v' + s.updates.current)}</Row> : null}
      {s && approvals(s)}
      {shown && (
        <Callout tone="danger" icon="error">
          <Stack gap="xs">
            <Text size="sm">{error.slice(0, 2000)}</Text>
            {s && (
              <Row>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy()}
                  onPress={() => act({ type: 'clearError' })}
                >
                  知道了
                </Button>
              </Row>
            )}
          </Stack>
        </Callout>
      )}
      {s &&
        (at !== 'runtimes' || diagnostics || !s.cli?.items.some((item) => item.id === 'codex')) &&
        preparation(s)}
      {!s ? (
        !error && <Spinner label="读取设备状态" />
      ) : diagnostics ? (
        diagnosticsPage(s)
      ) : (
        <Tabs
          label="使用方式"
          value={at}
          onChange={(v) => open(v === 'center' || v === 'runtimes' ? v : 'work')}
        >
          <Tab value="work" label="工作机">
            {at === 'work' && work(s)}
          </Tab>
          <Tab
            value="center"
            label={'中心' + (s.host.pending.length ? ' · ' + s.host.pending.length : '')}
          >
            {at === 'center' && center(s)}
          </Tab>
          {s.cli && (
            <Tab value="runtimes" label="运行环境">
              {at === 'runtimes' && runtimes(s)}
            </Tab>
          )}
        </Tabs>
      )}
    </Stack>
  )
}
