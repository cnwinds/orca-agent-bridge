import type { Diagnostic } from './protocol.ts'
type Row = Diagnostic & { message: string }

// Windows 进程退出状态可能以有符号或无符号的 32 位值返回。
export function exitLabel(exit?: number) {
  if (exit === undefined) return
  const status = exit >>> 0
  return exit >= 0x80000000 || status >>> 28 === 0xc
    ? '0x' + status.toString(16).toUpperCase()
    : String(exit)
}
// 只输出对定位有用的脱敏字段，不包含设备名、设备伪名与任何额外属性。
export function summarizeRow(row: Row) {
  const fields: [string, unknown][] = [
    ['诊断编号', row.ref],
    ['时间', new Date(row.at).toISOString()],
    ['端', row.side],
    ['级别', row.level],
    ['错误码', row.code],
    ['阶段', row.stage],
    ['版本', row.version],
    ['服务', row.agent],
    ['模型', row.model],
    ['档位', row.effort],
    ['CLI', row.cli],
    ['模式', row.mode],
    ['耗时', row.elapsed === undefined ? undefined : row.elapsed + 'ms'],
    ['已交付', row.delivered],
    ['已确认', row.confirmed],
    ['可继续', row.canContinue],
    ['最后事件', row.last],
    ['工具', row.tool],
    ['停止方', row.stoppedBy],
    ['退出码', exitLabel(row.exit)],
    ['信号', row.signal],
    ['HTTP', row.http],
    ['工作机原版本', row.installed],
    ['目标', row.target],
    ['Windows 内部版本', row.windowsBuild],
    ['运行环境步骤', row.runtimeStep],
    ['运行环境错误', row.runtimeReason],
    ['失败步骤', row.updateStep],
    ['回滚前步骤', row.failedStep],
    ['系统错误码', row.systemCode],
    ['消息', row.message]
  ]
  return fields
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => k + '  ' + String(v))
    .join('\n')
}
export function summarizePage(rows: Row[]) {
  return ['诊断日志摘要（本页 ' + rows.length + ' 条）', ...rows.map(summarizeRow)].join('\n\n')
}
