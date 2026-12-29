import type { Diagnostic } from './protocol.ts'
type Row = Diagnostic & { message: string }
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
    ['退出码', row.exit],
    ['信号', row.signal],
    ['HTTP', row.http],
    ['工作机原版本', row.installed],
    ['目标', row.target],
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
