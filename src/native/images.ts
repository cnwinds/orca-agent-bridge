import { spawn } from 'node:child_process'
import { isImage, type Image } from '../core/input.ts'

// 插件进程没有图像库，由启动器解码并缩小。做不到时返回空值，由调用方决定是否原样发送。
export function shrinkImage(launcher: string, image: Image, max: number): Promise<Image | undefined> {
  return new Promise((resolve) => {
    const child = spawn(launcher, ['--orca-image', String(Math.floor(max / 4) * 3)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 30000)
    const chunks: Buffer[] = []
    const finish = (code: number | null) => {
      clearTimeout(timer)
      const output = Buffer.concat(chunks)
      const end = output.indexOf('\n')
      const next = {
        mimeType: output.toString('latin1', 0, Math.max(0, end)),
        data: output.toString('base64', end + 1)
      }
      resolve(code === 0 && end > 0 && isImage(next) ? next : undefined)
    }
    child.on('error', () => finish(null))
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.once('close', finish)
    child.stdin.end(Buffer.from(image.data, 'base64'))
  })
}
