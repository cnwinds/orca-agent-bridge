// 显式联网验收。安装到临时目录，只运行版本和协议检查，不使用真实登录。
import assert from 'node:assert/strict'
import { createReadStream } from 'node:fs'
import { copyFile, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { builtin, installRelease } from '../src/cli/packages.ts'
import { probe, managedCli } from '../src/cli/probe.ts'
import { useCli } from '../src/cli/active.ts'

const {
  values: { cache }
} = parseArgs({ options: { cache: { type: 'string' } } })
const root = await realpath(await mkdtemp(join(tmpdir(), 'bridge-cli-smoke-')))
const signal = AbortSignal.timeout(15 * 60 * 1000)
const ids = ['node', 'pi', 'claude', 'opencode']
try {
  for (const id of ids) {
    const r = builtin(id)
    assert.ok(r, '当前平台缺少内置清单')
    const options = {
      root,
      signal,
      report: () => {},
      download: cache
        ? async (_url, integrity, target) => {
            await copyFile(join(cache, [id, r.version, r.platform].join('-') + '.bin'), target)
            const hash = createHash('sha512')
            for await (const data of createReadStream(target, { signal })) hash.update(data)
            assert.equal('sha512-' + hash.digest('base64'), integrity)
          }
        : undefined,
      probe: (path) => probe(id, managedCli(id, r.version, path), signal)
    }
    const file = await installRelease(r, options)
    const cli = managedCli(id, r.version, file)
    useCli(id, cli)
    assert.equal(await installRelease(r, { ...options, offline: true }), file)
    if (id === 'pi') {
      const home = await mkdtemp(join(root, 'home-'))
      const env = {
        HOME: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        USERPROFILE: home,
        TMP: home,
        TEMP: home,
        TMPDIR: home,
        PI_CODING_AGENT_DIR: home,
        PI_OFFLINE: '1',
        DO_NOT_TRACK: '1',
        SystemRoot: process.env.SystemRoot,
        PATH: ''
      }
      const result = spawnSync(
        cli.binary,
        [
          cli.entry,
          '--mode',
          'rpc',
          '--no-session',
          '--no-extensions',
          '--no-mcp',
          '--no-tools',
          '--offline'
        ],
        {
          env,
          cwd: home,
          windowsHide: true,
          timeout: 15000,
          encoding: 'utf8',
          input: JSON.stringify({ type: 'get_state' }) + '\n'
        }
      )
      assert.equal(result.status, 0)
      assert.ok(
        result.stdout
          .trim()
          .split(/\r?\n/)
          .some((line) => {
            try {
              const packet = JSON.parse(line)
              return (
                packet.type === 'response' && packet.command === 'get_state' && packet.success === true
              )
            } catch {
              return false
            }
          }),
        '未收到 Pi RPC 状态'
      )
    }
    console.log(id, r.version, '通过安装、自检与离线复用')
  }
} finally {
  for (const id of ids) useCli(id)
  await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 })
}
