import { Button, Input, read, Row, set, Stack } from 'orca'
import { note, withHelp } from './parts'
import { act, aliasDraft, busy } from './store'

// 中心和设备的本地备注名共用同一份编辑控件，原名始终保留显示。
export function aliasField({
  kind,
  id,
  current,
  original,
  label = '备注名'
}: {
  kind: 'center' | 'device'
  id: string
  current?: string
  original: string
  label?: string
}) {
  const draft = read(aliasDraft)
  const editing = draft?.kind === kind && draft.id === id
  const value = editing ? draft.value : (current ?? '')
  const saved = (current ?? '').trim()
  const trimmed = value.trim()
  const dirty = trimmed !== saved
  const tooLong = trimmed.length > 40
  const save = async () => {
    if (!dirty || tooLong || busy()) return
    const ok = await act(
      kind === 'center'
        ? { type: 'renameCenter', id, alias: trimmed }
        : { type: 'renameDevice', id, alias: trimmed }
    )
    if (ok) set(aliasDraft, null)
  }
  return (
    <Stack gap="xs">
      {withHelp(
        '备注',
        '备注只在本机显示。最多 40 个字，留空保存即清除。',
        <Input
          label={label}
          labelHidden
          maxLength={40}
          placeholder={original}
          value={value}
          disabled={busy()}
          onChange={(next) => set(aliasDraft, { kind, id, value: next })}
          onSubmit={save}
        />
      )}
      {tooLong && note('备注名最长 40 个字。', 'danger')}
      {dirty && (
        <Row gap="xs">
          <Button size="sm" variant="solid" tone="accent" disabled={busy() || tooLong} onPress={save}>
            保存备注
          </Button>
          <Button size="sm" variant="ghost" disabled={busy()} onPress={() => set(aliasDraft, null)}>
            取消
          </Button>
        </Row>
      )}
    </Stack>
  )
}
