import { randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import { agentNames, approvalTimeoutSeconds, type Approval } from '../protocol.ts'
import type { NativeWindow, WindowAccess } from './types.ts'

type Packet = Record<string, unknown>
type Dialog = {
  id: string
  respond: (p: Packet) => void
}
const once = '允许本次'
const session = '本会话完全访问'
const project = '本项目完全访问'
const revoke = '撤销本会话完全访问'
const revokeProject = '撤销本项目完全访问'
const deny = '拒绝'
const done = '关闭'
const inspectElsewhere = '在工作机核对'
const hiddenDetails = '内容过长或可能含敏感信息，请在工作机侧栏或用 work approval 查看完整操作并决定。'
const risk = '允许以你的身份执行命令、联网和修改项目外的文件。'
const manager =
  '项目权限需要工作机管理端确认。请在「个人设备桥」工作机页核对中心和项目，或使用 work select、work project 和 work full-access。'
const scopeText = { ask: '逐次审批', session, project, relay: '中转 · 始终逐次审批' }
const expiry = '从首次请求起 ' + approvalTimeoutSeconds + ' 秒内未处理自动拒绝。'

function status(info: WindowAccess) {
  const { scope, fullAccess } = info
  const pending = !fullAccess && (scope === 'session' || scope === 'project')
  return scopeText[scope] + (pending ? '（下一轮生效）' : '')
}

// Orca 的问题正文可由 agent read 读取。只发完整、可核对的短预览，不能在截断或遮盖后批准。
const hidden = /[\x00-\x09\x0b-\x1f\x7f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/
const sensitive =
  /(?:password|passwd|secret|token|credential|authorization|bearer|cookie|private[ _-]?key|api[ _-]?key|access[ _-]?key|\.env\b|\.ssh\b|\.npmrc\b|\.netrc\b|id_rsa|口令|密码|密钥|配对串|邀请码|sk-[\w-]{10}|[\w+/-]{40,}|https?:\/\/|[a-z]:[\\/]|\\\\|(?:^|[^\w.])\/(?:home|users|root|private|var|mnt|tmp)\/|[^\s@]+@[^\s@]+\.[\w-]+)/i
function unsafe(text: string) {
  return (
    hidden.test(text) ||
    sensitive.test(text) ||
    text.includes(String.fromCharCode(96).repeat(3)) ||
    text.includes('~~~')
  )
}
function label(text: string) {
  return text && text.length <= 100 && !unsafe(text) && !/[\n\\/]/.test(text) ? text : '（名称已隐藏）'
}
function where(info: WindowAccess) {
  return [agentNames[info.agent], '中心 ' + label(info.center), '项目 ' + label(info.project)].join(
    ' · '
  )
}
function preview(a: Approval, root: string) {
  const cmd = a.command.replace(/\r\n/g, '\n')
  // Codex 会把参数逐个 JSON 转义再拼接。仅在敏感信息检查时排除明确的系统外壳前缀，
  // 后续参数仍需检查，卡片始终展示与执行器一致的完整命令。
  const inspect =
    a.kind === 'edit'
      ? cmd
      : cmd
          .replace(
            /^"([a-z]:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1\.0\\\\powershell\.exe|[a-z]:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh\.exe)"(?= )/i,
            ''
          )
          .replace(/([\w.])\\\\(?=[\w.])/g, '$1\\')
  const dir = relative(root, a.cwd) || '.'
  if (
    !isAbsolute(a.cwd) ||
    isAbsolute(dir) ||
    /^\.\.(?:[\\/]|$)/.test(dir) ||
    !cmd.trim() ||
    cmd.length + dir.length > 2400 ||
    unsafe(inspect) ||
    unsafe(dir) ||
    dir.includes('\n')
  )
    return
  const fence = String.fromCharCode(96).repeat(3)
  return '工作目录 ' + dir + '\n' + fence + '\n' + cmd + '\n' + fence
}

// 对话框编号独立于审批编号。Pi 返回的是所选标签或 confirmed，普通聊天输入不走此入口。
export function permissionDialogs(
  target: NativeWindow,
  write: (p: Packet) => void,
  notice: (text: string) => void
) {
  let dialog: Dialog | undefined
  let active: { approval?: string } | undefined
  let timer: NodeJS.Timeout | undefined
  const clear = () => {
    clearTimeout(timer)
    active = dialog = undefined
  }
  function send(fields: Packet, respond: Dialog['respond']) {
    const id = randomUUID()
    dialog = { id, respond }
    write({ type: 'extension_ui_request', id, ...fields })
  }
  function receive(p: Packet) {
    if (!dialog || p.id !== dialog.id) return
    const { respond } = dialog
    dialog = undefined
    respond(p)
  }
  function display(
    info: WindowAccess,
    ask?: Approval,
    detail?: string,
    finish?: (message: string) => void
  ) {
    clear()
    const current = (active = { approval: ask?.id })
    const end = (message: string) => {
      if (active !== current) return
      clear()
      if (finish) finish(message)
      else if (message) notice(message)
    }
    const failed = () =>
      end(ask ? '未能确认操作，请核对工作机的待审批记录。' : '权限已变化或操作失败，请重新查看。')
    const answer = (allow: boolean, grant?: WindowAccess) => {
      if (!ask || !target.decide) return failed()
      void target.decide(ask.id, allow, grant).catch(failed)
    }
    const title = ask
      ? ask.kind === 'edit'
        ? '工作机请求修改文件'
        : '工作机请求执行命令'
      : '工作机权限'
    const latest = () => {
      const value = target.access?.()
      return value?.id === info.id ? value : undefined
    }
    const show = (warning = '') => {
      const offered = latest()
      if (!offered) return failed()
      const { scope } = offered
      const options: string[] = ask ? [once] : []
      if (scope === 'ask' && target.sessionAccess) options.push(session)
      if (!ask && scope === 'session') options.push(revoke)
      if (scope !== 'relay' && scope !== 'project') options.push(project)
      if (!ask && scope === 'project') options.push(revokeProject)
      options.push(ask ? deny : done)
      if (ask && !detail) options.splice(0, options.length, inspectElsewhere, deny)
      send(
        {
          method: 'select',
          title,
          options,
          message: [
            where(offered),
            status(offered),
            warning,
            ask && (detail || hiddenDetails),
            ask && expiry
          ]
            .filter(Boolean)
            .join('\n\n')
        },
        (p) => {
          if (
            (p.cancelled !== undefined && p.cancelled !== false) ||
            typeof p.value !== 'string' ||
            p.confirmed !== undefined ||
            !options.includes(p.value)
          )
            return end(ask ? '请在工作机侧栏或用 work approval 处理待审批操作。' : '已关闭权限管理。')
          if (p.value === done) {
            const now = latest()
            return now ? end('当前权限为' + status(now) + '。') : failed()
          }
          if (p.value === inspectElsewhere) return end(hiddenDetails)
          if (p.value === deny || p.value === once) return answer(p.value === once)
          const choice = p.value
          const persistent = choice === project || choice === revokeProject
          const enable = choice === session || choice === project
          const explain = persistent
            ? manager +
              (enable
                ? ' 开启后对该中心已授权的直连服务长期有效。' + risk
                : ' 关闭后该项目的完全访问立即失效。') +
              '\n请在管理端完成后再确认。'
            : enable
              ? risk + ' 只限当前会话，关闭或断开后失效。'
              : '立即关闭当前会话的完全访问。'
          send(
            {
              method: 'confirm',
              title: choice + '？',
              message:
                where(offered) +
                '\n' +
                explain +
                (ask ? '\n确认后仅本次操作按原有权限执行，完全访问从下一轮生效。' : '')
            },
            (p) => {
              if (
                (p.cancelled !== undefined && p.cancelled !== false) ||
                p.value !== undefined ||
                typeof p.confirmed !== 'boolean'
              )
                return failed()
              if (!p.confirmed) return show()
              if (persistent) {
                // 原生回执没有管理员身份，不能据此写入长期信任。只认管理端已经生效的实际状态。
                const now = latest()
                if (!now) return failed()
                if ((now.scope === 'project') !== enable) {
                  if (ask) return show('管理端尚未确认项目授权，请选择本次操作的处理方式。')
                  return end('尚未核实项目权限变更。' + manager)
                }
                if (ask) return answer(true)
                return end('当前权限为' + status(now) + '。')
              }
              if (ask) return answer(true, offered)
              if (!target.sessionAccess) return failed()
              void target
                .sessionAccess(offered, enable, () => active === current)
                .then(
                  () => end(enable ? '已授权本会话，下一轮启用完全访问。' : '已撤销本会话完全访问。'),
                  failed
                )
            }
          )
        }
      )
    }
    if (!ask) {
      timer = setTimeout(() => end('权限管理已过期，未更改权限。'), approvalTimeoutSeconds * 1000)
      timer.unref()
    }
    show()
  }
  return {
    clear,
    receive,
    approval(ask: Approval, root: string) {
      const info = target.access?.()
      const detail = preview(ask, root)
      if (!info || !target.decide) {
        notice('请在工作机侧栏或用 work approval 查看完整操作并批准或拒绝。' + expiry)
        return
      }
      notice('等待工作机确认。可在本会话、工作机侧栏或通过管理命令处理。')
      display(info, ask, detail)
    },
    settled(id: string, result: string) {
      if (active?.approval === id) {
        if (dialog && result !== 'expired')
          notice(
            result === 'allowed'
              ? '已从工作机批准，原审批卡已失效。'
              : '已从工作机拒绝，原审批卡已失效。'
          )
        clear()
      }
      if (result === 'expired') notice('工作机审批已超时，本次操作未获批准。')
    },
    manage(finish: (text: string) => void) {
      const info = target.access?.()
      if (!info) return finish('当前会话暂不支持权限管理。')
      display(info, undefined, undefined, finish)
    }
  }
}
