import { randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { CommandError } from './common.ts'
import type { prepareCenterUpgrade } from '../update/installer.ts'

type Plan = Awaited<ReturnType<typeof prepareCenterUpgrade>>
type Request = (args: string[]) => Promise<unknown>

// 暂停接单与核对空闲由同一运行实例完成。旧版本或重连到另一个实例都不能放行安装。
export async function upgradeCenter(plan: Plan, request: Request, wait = () => sleep(1000)) {
  const owner = randomBytes(16).toString('hex')
  let deadline = 0
  let sealed = false
  const guard = async (action: 'begin' | 'seal') => {
    const started = Date.now()
    const result = (await request(['upgrade-guard', action, owner])) as Record<string, unknown>
    if (
      !result ||
      result.version !== plan.installed ||
      result.draining !== true ||
      typeof result.busy !== 'number' ||
      !Number.isSafeInteger(result.busy) ||
      result.busy < 0 ||
      typeof result.localBusy !== 'boolean' ||
      Date.now() - started >= 25_000
    )
      throw new CommandError('中心未确认升级保护，已停止安装。')
    deadline = started + 25_000
    return result.busy === 0 && !result.localBusy
  }
  try {
    let idle = 0
    // 预留三秒让命令回执和工作机最后一轮消息结算。只等自然完成，超时直接放弃升级。
    for (let i = 0; ; i++) {
      if (i >= 1800) throw new CommandError('等待中心空闲超时，已取消升级，原任务继续执行。')
      idle = (await guard('begin')) ? idle + 1 : 0
      if (idle >= 4) break
      await wait()
    }
    await plan.apply(
      async () => {
        if (sealed || Date.now() >= deadline || !(await guard('seal')))
          throw new CommandError('中心状态已变化，停止安装。')
        sealed = true
      },
      () => Date.now() < deadline
    )
    return { previousVersion: plan.installed, version: plan.version }
  } finally {
    // 安装调用可能丢失回执。交给宿主后不主动解锁旧进程，由重载或保护到期恢复。
    if (!sealed) await request(['upgrade-guard', 'cancel', owner]).catch(() => {})
  }
}
