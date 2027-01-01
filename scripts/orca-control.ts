import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { configureControl, requestControl } from '../src/control/channel.ts'
import { CommandError } from '../src/control/common.ts'
import { groupSelector, HOST_HELP } from '../src/control/host.ts'
import { WORK_HELP } from '../src/control/work.ts'
import { readRelease, verifyRelease } from '../src/update/release.ts'
import { pluginVersion } from '../src/core/version.ts'
import { checkUpdateSource, prepareCenterUpgrade } from '../src/update/installer.ts'
import { upgradeCenter } from '../src/control/upgrade.ts'
import { Fault } from '../src/core/diagnostics.ts'

const help = [
  '个人设备桥 · 管理本机 orca serve 中安装的插件',
  '用法  node headless.mjs orca [--json] <命令>',
  '先设置 ORCA_USER_DATA_PATH 为专用绝对目录。先 init，再在同一配置下启动 orca serve 并安装插件。',
  'verify  核验同目录插件的正式签名及版本',
  'check-update  只读核对本机已装插件与同目录正式包，无需 init，不安装或重载',
  'upgrade-center  核验正式包，暂停接收新请求，等现有任务结束后按原来源升级中心',
  'init  开启管理入口（插件下次启动时生效）    disable confirm  禁用命令行入口',
  'status  查看中心、工作机和版本    refresh  刷新状态',
  '邀请与核对码仅从标准输入读取。host invite --raw 只输出一次性邀请，勿写入日志。',
  HOST_HELP,
  WORK_HELP,
  'work models  查看可用于 Pi Chat 的模型 ID 和强度',
  'work projects  列出本地项目    work project [项目编号]  选择或查看授权项目',
  'runtime list | refresh | show <程序> | prepare|check|cancel|rollback|login <程序>',
  'runtime policy <程序> stable|pinned|beta    login 只提供本机登录引导',
  'pool codex|pi|cursor [off|登录编号,登录编号]  查看或设置中心分配',
  'diagnostics [agent=...] [device=...] [ref=...] [code=...] [since=毫秒] [offset=页起点]',
  'diagnostics clear confirm  清空诊断',
  '除帮助和 --raw 外均返回 JSON，--json 压缩为一行。执行失败时退出码非零。'
].join('\n')

// 邀请及核对码不接受位置参数，终端输入时也不回显。
async function readSecret(approval: boolean) {
  const input = process.stdin
  if (input.isTTY)
    process.stderr.write(approval ? '请输入已在工作机核对的六位码：' : '请粘贴一次性邀请：')
  const reader = createInterface({
    input,
    output: new Writable({
      write(_data, _encoding, done) {
        done()
      }
    }),
    terminal: !!input.isTTY,
    historySize: 0
  })
  const stop = () => reader.close()
  reader.once('SIGINT', stop)
  let size = 0
  const limit = (chunk: Buffer | string) => {
    size += chunk.length
    if (size > 4096) stop()
  }
  input.prependListener('data', limit)
  try {
    for await (const line of reader) {
      const value = line.trim()
      if (size > 4096 || !value || value.length > 1024) break
      return value
    }
    throw new CommandError('请从标准输入提供一行有效内容。')
  } finally {
    input.removeListener('data', limit)
    reader.close()
    if (input.isTTY) process.stderr.write('\n')
  }
}

function verify() {
  try {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'device-bridge')
    const version = verifyRelease(readRelease(dir))
    if (version === pluginVersion) return { version, verified: true }
  } catch {
    /* 不回显磁盘路径或清单内容。 */
  }
  throw new CommandError('正式插件签名或版本不匹配，请检查发布包。')
}

export async function orcaControl(argv: string[]) {
  const compact = argv.includes('--json')
  const print = (value: unknown) => console.log(JSON.stringify(value, null, compact ? 0 : 2))
  try {
    const raw = argv.includes('--raw')
    const args = argv.filter((a) => a !== '--json' && a !== '--raw')
    const [group, verb] = args
    const invite = group === 'host' && verb === 'invite' && (args.length === 2 || args.length === 3)
    if ((raw && (!invite || compact)) || argv.length - args.length > 1)
      throw new CommandError('输出参数无效。')
    if (!args.length || (args.length === 1 && ['-h', '--help', 'help'].includes(group)))
      return compact ? print({ ok: true, result: help }) : console.log(help)
    const profile = process.env.ORCA_USER_DATA_PATH || ''
    let result: unknown
    if (group === 'verify' && args.length === 1) result = verify()
    else if (group === 'upgrade-guard') throw new CommandError('请运行 upgrade-center。')
    else if ((group === 'check-update' || group === 'upgrade-center') && args.length === 1) {
      try {
        const directory = join(dirname(fileURLToPath(import.meta.url)), 'device-bridge')
        if (group === 'check-update') result = await checkUpdateSource(directory)
        else {
          if (!profile) throw new CommandError('请先指定中心的 ORCA_USER_DATA_PATH。')
          const plan = await prepareCenterUpgrade(directory, profile)
          result = await upgradeCenter(plan, (args) => requestControl(profile, { args }))
        }
      } catch (e) {
        if (!(e instanceof Fault)) throw e
        process.exitCode = 1
        return print({ ok: false, code: e.code, ...e.details, error: e.message })
      }
    } else if (group === 'init' && args.length === 1) result = configureControl(profile, true)
    else if (group === 'disable' && verb === 'confirm' && args.length === 2)
      result = configureControl(profile, false)
    else {
      const approve = group === 'host' && verb === 'approve'
      const pair = group === 'work' && verb === 'pair'
      const grouped = approve && args.length === 4 && groupSelector(args[3])
      if ((approve || pair) && args.length !== 3 && !grouped)
        throw new CommandError('请核对设备和可选分组参数，从标准输入传入邀请或六位核对码。')
      const input = approve || pair ? await readSecret(approve) : undefined
      result = await requestControl(profile, { args, input })
    }
    if (raw) {
      const invitation = (result as { invitation?: string })?.invitation
      if (!invitation) throw new CommandError('未取得邀请，请检查中心。')
      return console.log(invitation)
    }
    print({ ok: true, result })
  } catch (e) {
    print({
      ok: false,
      error: e instanceof CommandError ? e.message : '操作失败，请检查本机配置和目录权限。'
    })
    process.exitCode = 1
  }
}
