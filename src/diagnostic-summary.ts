import type { Diagnostic, DiagnosticStep } from './protocol.ts'
import { reasonLabel } from './diagnostic-reasons.ts'
type Row = Diagnostic & { message: string }

// Windows 进程退出状态可能以有符号或无符号的 32 位值返回。
export function exitLabel(exit?: number) {
  if (exit === undefined) return
  const status = exit >>> 0
  return exit >= 0x80000000 || status >>> 28 === 0xc
    ? '0x' + status.toString(16).toUpperCase()
    : String(exit)
}
const phaseNames: Record<string, string> = {
  requested: '已请求',
  sent: '已发送',
  approval: '待审批',
  approved: '已批准',
  denied: '已拒绝',
  running: '运行中',
  received: '已收到',
  failed: '失败',
  started: '已开始',
  completed: '已完成',
  missing: '缺少回执',
  invalid: '无效',
  timeout: '超时',
  cancelled: '已取消',
  reconnecting: '重连中',
  reconnected: '已重连',
  retrying: '重试中',
  resuming: '恢复中'
}
// 只翻译白名单里的固定阶段，其他值不展示。
export function phaseLabel(phase?: string) {
  if (typeof phase !== 'string' || !Object.hasOwn(phaseNames, phase)) return
  return phaseNames[phase]
}
export function connectionLabel(connection?: string) {
  return phaseLabel(connection)
}
export function accessLabel(fullAccess?: boolean) {
  if (fullAccess === true) return '完全访问'
  if (fullAccess === false) return '逐次审批'
  return
}
const stepTime = (ms: unknown) =>
  typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : 0
// 过程按相对时间排序，最多展示最近 10 步，每一步一行。只读取固定字段，不复制参数或额外属性。
export function stepLines(steps?: DiagnosticStep[]) {
  if (!Array.isArray(steps)) return []
  return steps
    .filter((step): step is DiagnosticStep => !!step && typeof step === 'object')
    .map((step, index) => ({ step, index, ms: stepTime(step.ms) }))
    .sort((a, b) => a.ms - b.ms || a.index - b.index)
    .slice(-10)
    .map(({ step }) => stepLine(step))
}
export function stepLine(step: DiagnosticStep) {
  const parts = ['+' + stepTime(step.ms) + 'ms']
  if (typeof step.seq === 'number' && Number.isFinite(step.seq)) {
    const seq = Math.trunc(step.seq)
    parts.push('序号 ' + seq)
  }
  if (typeof step.tool === 'string' && step.tool) parts.push(step.tool)
  const phase = phaseLabel(step.phase)
  if (phase) parts.push(phase)
  if (reasonLabel(step.reason)) parts.push(reasonLabel(step.reason)!)
  if (typeof step.exit === 'number' && Number.isFinite(step.exit)) {
    const exit = exitLabel(step.exit)
    if (exit !== undefined) parts.push('退出码 ' + exit)
  }
  return parts.join(' · ')
}
function stepsText(steps?: DiagnosticStep[]) {
  const lines = stepLines(steps)
  return lines.length ? lines.join('\n  ') : undefined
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
    [row.toolPhase ? '收到回执' : '已确认', row.confirmed],
    ['可继续', row.canContinue],
    ['最后事件', row.last],
    ['工具', row.tool],
    ['执行权限', accessLabel(row.fullAccess)],
    ['工具阶段', phaseLabel(row.toolPhase)],
    ['工具原因', reasonLabel(row.toolReason) ? row.toolReason : undefined],
    [
      '当轮工具序号',
      typeof row.toolSeq === 'number' && Number.isFinite(row.toolSeq) ? row.toolSeq : undefined
    ],
    [
      '工具耗时',
      typeof row.toolMs === 'number' && Number.isFinite(row.toolMs) ? row.toolMs + 'ms' : undefined
    ],
    [
      '工具退出码',
      typeof row.toolExit === 'number' && Number.isFinite(row.toolExit)
        ? exitLabel(row.toolExit)
        : undefined
    ],
    ['连接', connectionLabel(row.connection)],
    ['过程', stepsText(row.steps)],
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
