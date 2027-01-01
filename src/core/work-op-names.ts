// 诊断与执行共用协议名称，读取诊断无需加载工作机运行环境。
const workOpNames = new Set(['fs.read', 'fs.list', 'search', 'fs.write', 'fs.delete', 'shell'])
export function isWorkOp(name: unknown): boolean {
  return typeof name === 'string' && workOpNames.has(name)
}
