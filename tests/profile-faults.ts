import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import type { TestContext } from 'node:test'
import { Fault, messages } from '../src/core/diagnostics.ts'

type FaultRule = {
  method: 'lstatSync' | 'readdirSync' | 'realpathSync' | 'openSync'
  match: (path: string) => boolean
  code?: string
}

// 每个测试文件使用独立进程。只对测试指定的路径模拟访问失败。
export function faults(t: TestContext, rules: FaultRule[]) {
  const restore: (() => void)[] = []
  for (const rule of rules) {
    const target = rule.method === 'realpathSync' ? fs.realpathSync : fs
    const key = rule.method === 'realpathSync' ? 'native' : rule.method
    const original = Reflect.get(target, key)
    Reflect.set(
      target,
      key,
      new Proxy(original, {
        apply(fn, self, args) {
          if (rule.match(String(args[0])))
            throw Object.assign(Error('synthetic failure'), { code: rule.code ?? 'EACCES' })
          return Reflect.apply(fn, self, args)
        }
      })
    )
    restore.push(() => Reflect.set(target, key, original))
  }
  syncBuiltinESMExports()
  const undo = () => {
    for (const fn of restore.splice(0).reverse()) fn()
    syncBuiltinESMExports()
  }
  t.after(undo)
  return undo
}

export function assertReadFailed(call: () => unknown, privatePath: string) {
  assert.throws(call, (error: unknown) => {
    assert.ok(error instanceof Fault)
    assert.equal(error.code, 'PROFILE_READ_FAILED')
    assert.equal(error.message, messages.PROFILE_READ_FAILED)
    assert.deepEqual(error.details, {})
    assert.ok(!error.message.includes(privatePath))
    return true
  })
}
