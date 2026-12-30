import type { Diagnostic } from '../protocol.ts'
import { systemCode } from '../core/runtime-io.ts'

// 传输和落盘只用枚举。展示文案由查看记录的一端生成，不能由配对端指定。
const steps = {
  request: '工作机未确认更新请求。请检查连接后重试。',
  permit: '单次更新许可已过期。请在中心重新发起更新。',
  download: '接收更新包失败。请检查中心连接和更新包。',
  chunk: '更新分片的顺序、长度或内容无效。请重新下载。',
  signature: '更新包未通过文件或签名校验。请核对中心的正式安装包。',
  version: '更新包版本与预期不符或没有高于当前版本。',
  idle: '设备桥有任务或设置已更改，已暂停更新。请等空闲后重试。',
  profile: '无法使用本机 Orca 配置目录。请核对运行实例。',
  orca_cli: '无法启动随 Orca 提供的命令行程序。请核对 Orca 安装。',
  installed: '当前插件副本校验失败。请检查安装目录及文件完整性。',
  copies: '未找到唯一的设备桥副本。请检查本机 Orca 实例和插件列表。',
  layout: '当前插件安装目录不受支持。请从原来源手动安装正式版。',
  orca_list: '无法读取 Orca 插件列表。请检查本机宿主及插件状态。',
  source: 'Orca 记录的插件来源或版本不符。请核对原安装方式。',
  source_check: '原文件夹安装来源缺失、已更改或存在链接。请恢复原版插件目录。',
  source_changed: '安装来源已变化。请核对当前插件副本后再更新。',
  source_access: '安装包的发布者或权限发生变化，请在工作机手动核对后安装。',
  staging: '创建或写入暂存目录失败。请检查磁盘空间和父目录权限。',
  staging_check: '暂存副本校验失败。请检查文件是否缺失或被占用。',
  backup: '备份原目录失败。请检查文件占用和目录权限。',
  replace: '替换插件目录失败。请检查文件占用和目录权限。',
  replaced_check: '替换后的文件校验失败。请检查文件是否被其他程序更改。',
  orca_update: 'Orca 执行文件夹更新失败。请核对插件状态和批准要求。',
  orca_confirm: 'Orca 未确认升级。请核对实际版本和安装来源。',
  git_source: 'Git 安装来源或授权不符。请核对官方仓库、当前版本与权限。',
  git_proof: '未能获取 GitHub 正式版的签名安装信息。请检查发布附件和网络后重试。',
  git_ref: '无法核对 GitHub 版本标签。请检查网络和发布状态。',
  git_tree: '无法核对 GitHub 文件树。请检查网络和发布状态。',
  git_mismatch: 'Git 安装信息与中心签名包不一致，已停止更新。',
  git_install: 'Orca 安装指定 Git 提交失败。请核对 Git 访问和批准要求。',
  rollback: '回滚未完成。请保留原副本，核对安装目录后再操作。',
  reconnect: '安装后未在规定时间内重连。请检查工作机的插件版本和运行状态。'
}
export type UpdateStep = keyof typeof steps
export type UpdateDetails = Pick<
  Diagnostic,
  'updateStep' | 'failedStep' | 'systemCode' | 'exit' | 'http'
>

export function updateStage(code: string) {
  switch (code) {
    case 'UPDATE_INVALID':
      return 'verify'
    case 'UPDATE_INSTALL':
      return 'install'
    case 'UPDATE_ROLLBACK':
      return 'rollback'
    case 'UPDATE_RECONNECT':
      return 'reconnect'
    case 'UPDATE_DOWNLOAD':
    case 'UPDATE_TIMEOUT':
      return 'download'
    default:
      return 'update'
  }
}

function isStep(value: unknown): value is UpdateStep {
  return typeof value === 'string' && Object.hasOwn(steps, value)
}

const hostCodes = new Set(['APPROVAL_REQUIRED', 'APPROVAL_STALE', 'GIT_AUTH_FAILED', 'INVALID_RESPONSE'])

// 双端独立校验，禁止额外属性、任意字符串和用户目录进入 UI、日志或复制摘要。
export function safeUpdateDetails(code: string, raw?: UpdateDetails): UpdateDetails {
  const out: UpdateDetails = {}
  const step = raw?.updateStep
  if (!raw || !isStep(step)) return out
  const category =
    step === 'rollback'
      ? 'UPDATE_ROLLBACK'
      : step === 'reconnect'
        ? 'UPDATE_RECONNECT'
        : step === 'chunk' || step === 'signature' || step === 'version'
          ? 'UPDATE_INVALID'
          : step === 'request' || step === 'permit' || step === 'download'
            ? 'UPDATE_DOWNLOAD'
            : 'UPDATE_INSTALL'
  if (category !== code && !(category === 'UPDATE_DOWNLOAD' && code === 'UPDATE_TIMEOUT')) return out
  out.updateStep = step
  if (step === 'rollback' && isStep(raw.failedStep) && raw.failedStep !== 'rollback')
    out.failedStep = raw.failedStep
  const c = raw.systemCode
  if (c && (hostCodes.has(c) || systemCode({ code: c }))) out.systemCode = c
  if (typeof raw.http === 'number' && Number.isInteger(raw.http) && raw.http >= 100 && raw.http <= 599)
    out.http = raw.http
  if (typeof raw.exit === 'number' && Number.isInteger(raw.exit) && Math.abs(raw.exit) <= 4294967295)
    out.exit = raw.exit
  return out
}

export function updateMessage(code: string, raw: UpdateDetails, fallback: string) {
  const { updateStep, failedStep, systemCode, http, exit } = safeUpdateDetails(code, raw)
  if (!isStep(updateStep)) return fallback
  const parts = [
    systemCode,
    http === undefined ? '' : 'HTTP ' + http,
    exit === undefined ? '' : '退出码 ' + exit
  ].filter(Boolean)
  const first = isStep(failedStep) ? steps[failedStep] : ''
  if ((updateStep === 'git_ref' || updateStep === 'git_tree') && (http === 403 || http === 429)) {
    const what = updateStep === 'git_ref' ? '版本标签' : '文件树'
    const reason = http === 403 ? '访问被拒绝，可能已达到匿名请求限额' : '请求过多'
    return 'GitHub ' + what + '核对失败（HTTP ' + http + '）。' + reason + '，请稍后重试。'
  }
  const hint =
    systemCode === 'APPROVAL_REQUIRED' || systemCode === 'APPROVAL_STALE'
      ? '请在工作机手动核对并批准权限。'
      : systemCode === 'GIT_AUTH_FAILED'
        ? '请在工作机检查 Git 身份验证。'
        : systemCode === 'ENOSPC'
          ? '磁盘空间不足，请清理后再试。'
          : ''
  return first + steps[updateStep] + (parts.length ? '（' + parts.join('，') + '）' : '') + hint
}
