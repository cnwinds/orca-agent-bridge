import type { Counts } from './meter.ts'

// 2026-12-26 标准 API 参考价，美元 / 百万 Token。来源和适用范围见 docs/架构.md。
// 只匹配完整模型名。Pi、OpenCode 等会在模型名前加服务商路径。
type Rates = [input: number, cached: number, output: number, write?: number]
const prices = new Map<string, Rates>([
  ['gpt-6.3-astra', [8, 0.4, 40, 10]],
  ['gpt-6.2-astra', [8, 0.4, 40, 10]],
  ['gpt-6.2-sol', [2, 0.1, 10, 2.5]],
  ['gpt-6.1-sol', [2, 0.1, 10, 2.5]],
  ['gpt-6.1-terra', [1, 0.05, 5, 1.25]],
  ['gpt-6-astra', [10, 1, 50, 12.5]],
  ['gpt-6-sol', [2, 0.2, 10, 2.5]],
  ['gpt-6-luna', [0.1, 0.01, 0.5, 0.125]],
  ['claude-opus-5-6', [4, 0.2, 20, 5]],
  ['claude-opus-5-5', [4, 0.2, 20, 5]],
  ['claude-sonnet-5-6', [2, 0.1, 10, 2.5]],
  ['claude-sonnet-5-5', [2, 0.1, 10, 2.5]],
  ['claude-opus-4-8', [5, 0.5, 25, 6.25]],
  ['claude-opus-4-7', [5, 0.5, 25, 6.25]],
  ['claude-opus-4-6', [5, 0.5, 25, 6.25]],
  ['claude-sonnet-4-6', [3, 0.3, 15, 3.75]],
  ['glm-5.4', [1.4, 0.26, 4.4]],
  ['glm-5.3', [1.4, 0.26, 4.4]],
  ['glm-5.3-flash', [0.15, 0.03, 0.5]],
  ['glm-5.3-flashx', [0.37, 0.075, 1.25]],
  ['gemini-4-carbon', [4, 0.2, 20]],
  ['gemini-4-neon', [3, 0.15, 15]],
  ['kimi-k3.1-pro', [2, 0.2, 10]],
  ['kimi-k3', [3, 0.3, 15]]
])

function rates(id: string, at: number): Rates | undefined {
  if (['deepseek-v4.1-flash', 'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-pro'].includes(id)) {
    const time = new Date(at)
    const h = time.getUTCHours()
    const day = time.getUTCDay()
    const peak = day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10))
    if (id === 'deepseek-v4-pro') return peak ? [1.32, 0.044, 3.96] : [0.66, 0.022, 1.98]
    return peak ? [0.3, 0.006, 1.2] : [0.15, 0.003, 0.6]
  }
  return prices.get(id)
}

// 只对 DSH 的已知 DeepSeek 标识去掉 32 位十六进制后缀。保留原模型名用于分组。
function priceId(model: string, agent?: string) {
  const id = model
    .slice(model.lastIndexOf('/') + 1)
    .toLowerCase()
    .replace(/^(?:claude-)?(opus|sonnet)-(\d+)[.-](\d+)$/, 'claude-$1-$2-$3')
  return agent === 'dsh' && id.startsWith('deepseek-') ? id.replace(/_[a-f0-9]{32}$/, '') : id
}

// 先逐次计价再按轮累计。只在界面舍入，避免小额调用消失。
export function estimateCost(model: string, c: Counts, at: number, agent?: string) {
  const { input, cached, output, write = 0 } = c
  if (
    input == null ||
    cached == null ||
    output == null ||
    input + output !== c.total ||
    ![input, cached, output, write].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    cached + write > input
  )
    return
  const id = priceId(model, agent)
  const rate = rates(id, at)
  if (!rate) return
  const [normal, hit, out, create = normal] = rate
  const inputCost = (input - cached - write) * normal + cached * hit + write * create
  const outputCost = output * out
  // GPT 长上下文档不再区分，合并用量也按标准档估价。
  const nanoUsd = Math.round(inputCost * 1000 + outputCost * 1000)
  if (!Number.isSafeInteger(nanoUsd)) return
  return nanoUsd
}
