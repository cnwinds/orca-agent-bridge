import { RuntimeError, systemCode, type RuntimeDetails } from './runtime-io.ts'
import { exitLabel } from '../diagnostic-summary.ts'

// 诊断文件只存步骤、分类和经过校验的数值。启动命令、路径、原始输出都不能用于提示。
const steps = {
  windows: '检查系统兼容性',
  binary: '检查主程序',
  host: '检查执行组件',
  temp: '创建探测目录',
  execStart: '执行器运行',
  version: '读取版本',
  executor: '检查 exec-server',
  server: '检查 app-server',
  help: '检查命令参数',
  save: '保存版本设置',
  download_validate: '检查下载地址与校验值',
  download_prepare: '准备下载目录',
  download_connect: '连接下载服务',
  download_receive: '接收安装包',
  download_write: '写入安装包',
  download_verify: '校验下载内容',
  download_commit: '保存安装包',
  download_cleanup: '清理下载文件',
  package_validate: '检查安装清单',
  package_prepare: '准备安装目录',
  package_check: '检查本机安装',
  package_space: '检查磁盘空间',
  package_download: '下载安装包',
  package_extract: '解压安装包',
  package_verify: '校验程序文件',
  package_install: '安装程序',
  package_probe: '检查安装结果',
  package_cleanup: '清理安装目录'
}
export type ProbeStep = keyof typeof steps
const reasons = [
  'unsupported',
  'invalid',
  'mismatch',
  'empty',
  'output',
  'timeout',
  'busy',
  'failed',
  'tls',
  'http',
  'disk',
  'network',
  'limit',
  'target',
  'incomplete',
  'integrity',
  'cancelled',
  'cleanup',
  'platform',
  'manifest',
  'source',
  'probe',
  'offline',
  'download',
  'extract',
  'backup',
  'restore',
  'noSpace'
] as const
type Reason = (typeof reasons)[number]
const signals = new Set(['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGABRT', 'SIGSEGV', 'SIGHUP', 'SIGPIPE'])
const version = (value?: string) =>
  typeof value === 'string' && /^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(value)

export function runtimeDetails(row: RuntimeDetails): RuntimeDetails {
  const out: RuntimeDetails = {}
  if (typeof row.runtimeStep === 'string' && Object.hasOwn(steps, row.runtimeStep))
    out.runtimeStep = row.runtimeStep
  if (reasons.some((r) => r === row.runtimeReason)) out.runtimeReason = row.runtimeReason
  if (Number.isInteger(row.windowsBuild) && row.windowsBuild! > 0 && row.windowsBuild! < 1000000)
    out.windowsBuild = row.windowsBuild
  const code = systemCode({ code: row.systemCode })
  if (code || row.systemCode === 'PROBE_TIMEOUT') out.systemCode = row.systemCode
  if (row.signal && signals.has(row.signal)) out.signal = row.signal
  if (Number.isInteger(row.exit) && row.exit! >= -2147483648 && row.exit! <= 4294967295)
    out.exit = row.exit
  if (Number.isInteger(row.http) && row.http! >= 100 && row.http! <= 599) out.http = row.http
  if (version(row.target)) out.target = row.target
  if (version(row.cli)) out.cli = row.cli
  return out
}

const windowsExits: Record<number, string> = {
  0xc0000135: 'Windows 缺少程序需要的 DLL 或系统组件。请核对系统版本和依赖项。',
  0xc0000139: 'Windows 找不到所需的 DLL 入口点。请核对系统版本和组件。',
  0xc000007b: 'Windows 无法加载程序或依赖库。请核对文件格式和处理器架构。',
  0xc0000142: 'Windows 初始化 DLL 失败。',
  0xc000001d: '程序执行了无效指令。请核对处理器兼容性。',
  0xc0000005: '程序发生内存访问异常。'
}

export function runtimeMessage(row: RuntimeDetails, name = 'Codex CLI') {
  const d = runtimeDetails(row)
  const step = d.runtimeStep as ProbeStep | undefined
  const title = step ? name + ' ' + steps[step] : name + ' 准备'
  const failed = title + '失败。'
  if (step === 'windows' && d.windowsBuild && d.runtimeReason === 'unsupported')
    return (
      '当前 Windows 内部版本 ' +
      d.windowsBuild +
      ' 缺少 Codex CLI ' +
      (d.target ?? '') +
      ' 所需的系统接口。请升级到 Windows 10 1809（内部版本 17763）或更高版本后重试。'
    )
  if (d.runtimeReason === 'timeout')
    return title + '超时。' + (d.systemCode ? '（' + d.systemCode + '）' : '')
  if (d.runtimeReason === 'output') return failed + '检查命令的输出超过限制。'
  if (d.runtimeReason === 'busy')
    return failed + '请检查文件占用或权限。' + (d.systemCode ? '（' + d.systemCode + '）' : '')
  const detail = d.runtimeReason && reasonHints[d.runtimeReason as Reason]
  if (detail) return failed + detail + (d.systemCode ? '（' + d.systemCode + '）' : '')
  if (d.systemCode) return failed + '（' + d.systemCode + '）'
  if (d.signal) return failed + '进程被信号 ' + d.signal + ' 终止。'
  if (d.exit !== undefined) {
    const status = d.exit >>> 0
    return failed + '进程退出码 ' + exitLabel(d.exit) + '。' + (windowsExits[status] ?? '')
  }
  if (d.http) return failed + '下载服务返回 HTTP ' + d.http + '。'
  if (d.runtimeReason === 'empty')
    return failed + '程序未返回' + (step === 'version' ? '版本信息。' : '帮助信息。')
  if (step === 'version' && d.runtimeReason === 'mismatch' && d.cli && d.target)
    return name + ' 版本不符。检测到 ' + d.cli + '，需要 ' + d.target + '。'
  if (d.runtimeReason === 'invalid') {
    if (step === 'version') return failed + '无法识别程序返回的版本信息。'
    if (step === 'executor') return failed + '帮助信息中未确认 exec-server 和 --listen 参数。'
    if (step === 'server') return failed + '帮助信息中未确认 app-server 命令。'
    if (step === 'help') return failed + '帮助信息中未确认所需参数。'
    if (step === 'binary' || step === 'host') return failed + '文件名称、类型或格式不符合要求。'
  }
  return failed
}

export function probeError(
  step: ProbeStep,
  reason: Reason,
  details: RuntimeDetails = {},
  name?: string
) {
  const safe = runtimeDetails({ ...details, runtimeStep: step, runtimeReason: reason })
  return new RuntimeError(runtimeMessage(safe, name), safe)
}

const reasonHints: Partial<Record<Reason, string>> = {
  tls: '下载服务证书验证或安全连接失败。',
  incomplete: '安装包数据不完整。',
  offline: '本机没有可用副本，未启用下载。',
  limit: '数据超过限制。',
  restore: '恢复原安装失败。',
  backup: '备份原安装失败。',
  platform: '请核对平台和版本。',
  source: '请核对安装包来源。',
  target: '保存目标已存在或发生变化。',
  network: '下载网络异常。',
  noSpace: '磁盘可用空间不足。'
}

export function processError(step: ProbeStep, error: unknown, name?: string) {
  const e = error as { code?: unknown; signal?: string; killed?: boolean } | undefined
  if (e?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return probeError(step, 'output', {}, name)
  if (e?.code === 'ETIMEDOUT' || (e?.killed && e.signal === 'SIGKILL'))
    return probeError(step, 'timeout', { systemCode: 'ETIMEDOUT' }, name)
  return probeError(
    step,
    'failed',
    {
      systemCode: systemCode(error),
      exit: typeof e?.code === 'number' ? e.code : undefined,
      signal: e?.signal
    },
    name
  )
}

// 已核实此版 Windows x64 官方包静态导入 ResizePseudoConsole。其他平台和版本独立验证。
export function checkManagedWindows(platform: string, target: string, release: string) {
  if (platform !== 'win32-x64' || target !== '0.177.4') return
  const build = /^(\d+)\.\d+\.(\d{1,6})(?:\.|$)/.exec(release)
  if (build && Number(build[1]) <= 10 && Number(build[2]) > 0 && Number(build[2]) < 17763)
    throw probeError('windows', 'unsupported', { windowsBuild: Number(build[2]), target })
}
