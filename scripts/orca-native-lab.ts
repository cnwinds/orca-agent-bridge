// 仅用于隔离实验。只传入可信的 Orca 源码，构建结果保留在内存中，发布包不加载此模块。
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { build } from 'esbuild'

export async function loadNativeChat(root: string) {
  const result = await build({
    stdin: {
      resolveDir: resolve(root),
      loader: 'ts',
      contents: [
        "export { structuredAgentCommandPlan, hasExplicitTuiLaunchCommand } from './src/shared/agent-launch/startup/tui-agent-launch-command-override.ts'",
        "export { resolveStructuredNativeChatSupport, nativeChatPreferenceFor } from './src/shared/agent-launch/choices/structured-native-chat-launch-route.ts'",
        "export { codexStructuredLaunchArgs } from './src/main/codex/structured/launch/codex-structured-launch-args.ts'",
        "export { openCodexThread } from './src/main/codex/structured/threads/codex-structured-thread-open.ts'",
        "export { startCodexTurn } from './src/main/codex/structured/turns/codex-structured-turn-start.ts'",
        "export { codexStructuredPermissionPolicy } from './src/shared/agent-launch/permissions/codex-permission-policy.ts'"
      ].join('\n')
    },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    write: false,
    logOverride: { 'ignored-bare-import': 'silent' },
    metafile: true,
    plugins: [
      {
        name: 'native-chat-lab',
        setup(builder) {
          // 跳过宿主启动的副作用，保留参数构造和回复解析。第三方依赖仅允许开发环境的 Zod。
          builder.onResolve({ filter: /^\./ }, async (a) => {
            if (a.pluginData) return
            const resolved = await builder.resolve(a.path, {
              kind: a.kind,
              resolveDir: a.resolveDir,
              pluginData: true
            })
            return { path: resolved.path, sideEffects: false }
          })
          builder.onResolve({ filter: /^zod$/ }, () => ({
            path: import.meta.resolve('zod'),
            external: true
          }))
          builder.onResolve({ filter: /^[a-z][a-z0-9-]*$|^@/ }, ({ path }) => ({
            path,
            external: true,
            sideEffects: false
          }))
        }
      }
    ]
  })
  assert.equal(result.outputFiles.length, 1)
  for (const entry of Object.values(result.metafile.outputs)[0].imports)
    assert.equal(entry.path, import.meta.resolve('zod'), '上游实现新增了运行时依赖')
  return import(
    'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64')
  )
}

type LabTarget = {
  cwd: string
  start: (model: string) => Promise<{ model: string; fullAccess: boolean }>
  send: (text: string) => Promise<void>
}

// 试验连接仅实现新建会话与发送文本。工作机授权在测试入口独立给出，
// threadId、turnId 由本地适配层生成，不跨设备暴露真实标识。
export async function openNativeLab(root: string, target: LabTarget) {
  const api = await loadNativeChat(root)
  const mode = 'full-access'
  const model = 'orca-probe'
  const threadId = crypto.randomUUID()
  let counter = 0
  const connection = {
    async request(
      method: string,
      p: {
        cwd?: string
        model: string
        approvalPolicy: string
        sandbox?: string
        sandboxPolicy?: { type: string }
        threadId?: string
        input?: { type: string; text: string }[]
      }
    ) {
      assert.equal(p.approvalPolicy, 'never')
      assert.equal(p.model, model)
      if (method === 'thread/start') {
        assert.equal(p.cwd, target.cwd)
        assert.equal(p.sandbox, 'danger-full-access')
        const state = await target.start(p.model)
        assert.ok(state.fullAccess)
        assert.equal(state.model, model)
        return {
          thread: { id: threadId, ephemeral: true },
          model: state.model,
          approvalPolicy: 'never',
          sandbox: { type: 'dangerFullAccess' }
        }
      }
      assert.equal(method, 'turn/start')
      assert.equal(p.sandboxPolicy?.type, 'dangerFullAccess')
      assert.equal(p.threadId, threadId)
      assert.equal(p.input?.length, 1)
      const block = p.input?.[0]
      assert.ok(block && block.type === 'text')
      await target.send(block.text)
      return { turn: { id: 'local-turn-' + ++counter } }
    }
  }
  const opened = await api.openCodexThread(
    connection,
    {
      cwd: target.cwd,
      model,
      resumeThreadId: null,
      permissionPolicy: api.codexStructuredPermissionPolicy(mode)
    },
    null
  )
  assert.equal(opened.reportedPermissionMode, mode)
  assert.equal(opened.threadId, threadId)
  assert.equal(opened.sandbox.type, 'dangerFullAccess')
  const host = {
    connection,
    threadId: opened.threadId,
    options: new Map([['model', opened.model]]),
    permissions: { acquiredMode: opened.reportedPermissionMode, launchSandboxIntact: true },
    dispatchEchoes: {
      arm: () => true,
      expect: () => {},
      answeredUnopenedTurn: () => null,
      answeredTurnLeftUnopened: () => null
    }
  }
  return async (text: string) => {
    const reply = await api.startCodexTurn(host, {
      clientMessageId: crypto.randomUUID(),
      requestedAt: Date.now(),
      body: { blocks: [{ type: 'text', text }] }
    })
    assert.equal(reply.turnId, 'local-turn-' + counter)
    assert.equal(reply.via, 'start')
  }
}
