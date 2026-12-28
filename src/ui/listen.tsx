import { Button, read, Row, Select, set, Stack } from 'orca'
import type { State } from '../protocol'
import { note, withHelp } from './parts'
import { act, busy, installing, listenDraft } from './store'

type Host = State['host']

export function endpoint(address: string, port: number | string) {
  if (!address) return '监听设置'
  return address === 'all' ? '全部私网 · ' + port : address + ':' + port
}

export function interfaceLabel(h: Host, ip: string) {
  if (ip === '127.0.0.1') return '仅本机 · ' + ip
  const name = h.interfaces.find((row) => row.address === ip)?.name
  return name ? name + ' · ' + ip : ip
}

export function addressSelect(h: Host, selected: string, onChange: (ip: string) => void) {
  return withHelp(
    '监听网卡',
    '按网卡的 IPv4 地址监听。全部私网包括局域网、Tailscale 和本机回环，不含公网。网卡变化后点刷新。' +
      (h.listening.length
        ? '\n正在监听\n' + h.listening.map((ip) => interfaceLabel(h, ip)).join('\n')
        : ''),
    <Select
      label="监听网卡"
      value={selected}
      disabled={busy() || !h.addresses.length}
      options={[
        { value: 'all', label: '全部私网网卡' },
        ...h.addresses.map((ip) => ({ value: ip, label: interfaceLabel(h, ip) })),
        ...(selected !== 'all' && !h.addresses.includes(selected)
          ? [{ value: selected, label: selected + ' · 不可用' }]
          : [])
      ]}
      onChange={onChange}
    />
  )
}

export function networkSettings(s: State) {
  const h = s.host
  if (!h.address) return note('未取得监听地址，请刷新。', 'warning')
  const draft = read(listenDraft)
  const selected = draft === 'all' || h.addresses.includes(draft) ? draft : h.address
  const disabled = busy() || installing(s)
  return (
    <Stack gap="xs">
      {addressSelect(h, selected, (v) => set(listenDraft, v))}
      {selected !== h.address && (
        <Stack gap="xs">
          {selected === 'all'
            ? note('请确认所有接入的私网都可信。', 'warning')
            : note('其他地址将停止监听。仍在使用的地址不能移除。', 'warning')}
          <Row gap="xs">
            <Button
              size="sm"
              tone="accent"
              variant="solid"
              disabled={disabled || !h.addresses.length}
              onPress={async () => {
                if (await act({ type: 'listenHost', address: selected })) set(listenDraft, '')
              }}
            >
              应用监听
            </Button>
            <Button size="sm" variant="ghost" disabled={disabled} onPress={() => set(listenDraft, '')}>
              取消
            </Button>
          </Row>
        </Stack>
      )}
    </Stack>
  )
}
