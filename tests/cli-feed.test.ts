import { strict as assert } from 'node:assert'
import { generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { signFeed, verifyFeed, type CliFeed, type CliRelease } from '../src/cli/feed.ts'

const bridge = '0.17.0'
const now = 1_800_000_000_000
const keys = generateKeyPairSync('ed25519')
const privateKey = keys.privateKey
const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const dummySignature = Buffer.alloc(64, 1).toString('base64')
const integrity = (fill: number) => 'sha512-' + Buffer.alloc(64, fill).toString('base64')
const sha256 = (fill: number) => fill.toString(16).padStart(2, '0').repeat(32)

function makeRelease(overrides: Partial<CliRelease> = {}): CliRelease {
  return {
    id: 'codex',
    version: '0.177.4',
    platform: 'win32-x64',
    channel: 'stable',
    pkg: '@openai/codex',
    integrity: integrity(1),
    size: 1000,
    files: [
      { path: 'package/package.json', offset: 0, size: 200, sha256: sha256(1) },
      { path: 'package/bin/codex.js', offset: 200, size: 300, sha256: sha256(2) }
    ],
    ...overrides
  }
}

function makeFeed(overrides: Partial<CliFeed> = {}): CliFeed {
  return {
    schema: 1,
    sequence: 5,
    expires: now + 60_000,
    bridge,
    releases: [
      makeRelease(),
      makeRelease({
        id: 'node',
        version: '24.14.0',
        platform: 'linux-arm64',
        pkg: 'node',
        integrity: integrity(2),
        files: [{ path: 'bin/node', offset: 0, size: 500, sha256: sha256(3) }]
      }),
      makeRelease({
        id: 'pi',
        version: '1.8.0',
        platform: 'any',
        channel: 'beta',
        pkg: '@mariozechner/pi-coding-agent',
        integrity: integrity(3),
        files: [{ path: 'dist/index.js', offset: 0, size: 400, sha256: sha256(4) }]
      }),
      makeRelease({
        id: 'opencode',
        version: '1.19.6',
        platform: 'darwin-x64',
        pkg: 'opencode-ai',
        integrity: integrity(4),
        files: [{ path: 'bin/opencode', offset: 0, size: 300, sha256: sha256(5) }]
      }),
      makeRelease({
        id: 'claude',
        version: '2.1.347',
        platform: 'linux-x64',
        pkg: '@anthropic-ai/claude-code',
        integrity: integrity(5),
        files: [{ path: 'cli.js', offset: 0, size: 600, sha256: sha256(6) }]
      })
    ],
    ...overrides
  }
}

function raw(value: unknown, signature = dummySignature) {
  const body = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return JSON.stringify({ ...body, signature })
}

function badFeed(mutator: (feed: Record<string, any>) => void) {
  const feed = JSON.parse(JSON.stringify(makeFeed())) as Record<string, any>
  mutator(feed)
  return feed
}

function reject(mutator: (feed: Record<string, any>) => void, message: RegExp) {
  assert.throws(() => verifyFeed(raw(badFeed(mutator)), bridge, 0, publicKey, now), message)
}

test('使用独立域签名并验证完整清单，支持测试公钥和相等序号', () => {
  const feed = makeFeed()
  const signed = signFeed(feed, privateKey)
  assert.ok(signed.endsWith('\n'))
  assert.deepEqual(verifyFeed(signed, bridge, 5, publicKey, now), feed)
  assert.deepEqual(verifyFeed(signed.slice(0, -1), bridge, 5, publicKey, now), feed)
  assert.deepEqual(verifyFeed(signed, bridge, 4, publicKey, now), feed)
  for (const platform of [
    'win32-x64',
    'win32-arm64',
    'darwin-x64',
    'darwin-arm64',
    'linux-x64',
    'linux-arm64'
  ]) {
    const one = makeFeed({ releases: [makeRelease({ platform })] })
    assert.deepEqual(verifyFeed(signFeed(one, privateKey), bridge, 5, publicKey, now), one)
  }
  for (const version of ['1.0.0', '1.0.0-beta.1', '1.0.0+build.5', '0.0.0']) {
    const one = makeFeed({ releases: [makeRelease({ version })] })
    assert.deepEqual(verifyFeed(signFeed(one, privateKey), bridge, 5, publicKey, now), one)
  }
  const compressed = makeFeed({
    releases: [
      makeRelease({
        size: 100,
        files: [
          { path: 'bin/big', offset: 0, size: 1000, sha256: sha256(7) },
          { path: 'lib/big', offset: 5000, size: 2000, sha256: sha256(8) }
        ]
      })
    ]
  })
  assert.deepEqual(verifyFeed(signFeed(compressed, privateKey), bridge, 5, publicKey, now), compressed)
  assert.throws(() => verifyFeed(signed, bridge, 5, undefined, now), /签名无效/)
  const other = generateKeyPairSync('ed25519')
  const otherPublic = other.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  assert.throws(() => verifyFeed(signed, bridge, 5, otherPublic, now), /签名无效/)
})

test('拒绝伪造、插件域签名和篡改内容', () => {
  const feed = makeFeed()
  const signed = signFeed(feed, privateKey)
  const parsed = JSON.parse(signed) as Record<string, any>
  const signature = parsed.signature as string
  assert.equal(typeof signature, 'string')
  const pluginBody = { format: 1, plugin: 'device-bridge', version: bridge, files: [] }
  const pluginSignature = sign(null, Buffer.from(JSON.stringify(pluginBody)), privateKey).toString(
    'base64'
  )
  assert.throws(
    () => verifyFeed(JSON.stringify({ ...feed, signature: pluginSignature }), bridge, 5, publicKey, now),
    /签名无效/
  )
  assert.equal(
    verify(
      null,
      Buffer.from(JSON.stringify(pluginBody)),
      keys.publicKey,
      Buffer.from(signature, 'base64')
    ),
    false
  )
  const changes: ((doc: Record<string, any>) => void)[] = [
    (doc) => {
      doc.sequence = 6
    },
    (doc) => {
      doc.expires += 1
    },
    (doc) => {
      doc.bridge = '0.17.1'
    },
    (doc) => {
      doc.releases[0].version = '9.9.9'
    },
    (doc) => {
      doc.releases[0].platform = 'linux-x64'
    },
    (doc) => {
      doc.releases[0].channel = 'beta'
    },
    (doc) => {
      doc.releases[0].pkg = 'evil'
    },
    (doc) => {
      doc.releases[0].integrity = integrity(9)
    },
    (doc) => {
      doc.releases[0].size = 1001
    },
    (doc) => {
      doc.releases[0].files[0].path = 'package/other.json'
    },
    (doc) => {
      doc.releases[0].files[1].offset = 500
    },
    (doc) => {
      doc.releases[0].files[0].size = 199
    },
    (doc) => {
      doc.releases[0].files[0].sha256 = sha256(9)
    }
  ]
  for (const change of changes) {
    const changed = JSON.parse(signed) as Record<string, any>
    change(changed)
    assert.throws(() => verifyFeed(JSON.stringify(changed), bridge, 5, publicKey, now), /签名无效/)
  }
  for (const invalid of [
    '',
    'null',
    '[]',
    '{}',
    '{',
    'true',
    '1',
    JSON.stringify({ ...feed, signature: 'abc' }),
    JSON.stringify({ ...feed, signature: dummySignature })
  ])
    assert.throws(() => verifyFeed(invalid, bridge, 5, publicKey, now))
  assert.throws(
    () => verifyFeed(raw({ ...feed, command: 'rm -rf /' }), bridge, 5, publicKey, now),
    /字段/
  )
  assert.throws(
    () => verifyFeed(raw({ ...feed, url: 'https://example.com/a.tgz' }), bridge, 5, publicKey, now),
    /字段/
  )
  assert.throws(() => verifyFeed(' ' + signed, bridge, 5, publicKey, now), /格式/)
  const duplicateKey = signed.replace('"schema":1', '"schema":1,"schema":1')
  assert.throws(() => verifyFeed(duplicateKey, bridge, 5, publicKey, now), /格式/)
  assert.throws(() => verifyFeed('x'.repeat(1024 * 1024 + 1), bridge, 5, publicKey, now), /格式/)
})

test('拒绝过期、降序和插件版本不匹配的清单', () => {
  const at = (feed: CliFeed) => signFeed(feed, privateKey)
  assert.throws(() => verifyFeed(at(makeFeed({ expires: now })), bridge, 5, publicKey, now), /过期/)
  assert.throws(() => verifyFeed(at(makeFeed({ expires: now - 1 })), bridge, 5, publicKey, now), /过期/)
  assert.equal(
    verifyFeed(at(makeFeed({ expires: now + 1 })), bridge, 5, publicKey, now).expires,
    now + 1
  )
  assert.throws(() => verifyFeed(at(makeFeed({ sequence: 4 })), bridge, 5, publicKey, now), /序号/)
  assert.equal(verifyFeed(at(makeFeed({ sequence: 5 })), bridge, 5, publicKey, now).sequence, 5)
  assert.equal(verifyFeed(at(makeFeed({ sequence: 6 })), bridge, 5, publicKey, now).sequence, 6)
  assert.throws(() => verifyFeed(at(makeFeed()), '0.17.1', 5, publicKey, now), /不匹配/)
  assert.throws(() => verifyFeed(at(makeFeed()), 'v0.17.0', 5, publicKey, now), /当前插件版本/)
  assert.throws(() => verifyFeed(at(makeFeed()), bridge, -1, publicKey, now), /最低序号/)
  assert.throws(() => verifyFeed(at(makeFeed()), bridge, 1.5, publicKey, now), /最低序号/)
  assert.throws(() => verifyFeed(at(makeFeed()), bridge, 5, publicKey, Number.NaN), /校验时间/)
})

test('拒绝畸形字段、额外命令网址字段和重复或超限条目', () => {
  reject((feed) => {
    delete feed.schema
  }, /字段/)
  reject((feed) => {
    feed.schema = 2
  }, /格式版本/)
  reject((feed) => {
    feed.schema = '1'
  }, /格式版本/)
  for (const value of [-1, 1.5, 2 ** 53, '1', null])
    reject((feed) => {
      feed.sequence = value
    }, /序号/)
  for (const value of [0, -1, 1.5, 2 ** 53, '1'])
    reject((feed) => {
      feed.expires = value
    }, /过期时间/)
  for (const value of ['', 'v0.17.0', '0.17', '0.17.0\n', 'https://example.com', 1])
    reject((feed) => {
      feed.bridge = value
    }, /插件版本/)
  reject((feed) => {
    feed.releases = {}
  }, /版本条目数量/)
  reject((feed) => {
    feed.releases = Array.from({ length: 201 }, (_, index) => makeRelease({ version: '1.0.' + index }))
  }, /版本条目数量/)

  for (const field of ['id', 'version', 'platform', 'channel', 'pkg', 'integrity', 'size', 'files'])
    reject((feed) => {
      delete feed.releases[0][field]
    }, /版本字段/)
  reject((feed) => {
    feed.releases[0].command = 'rm -rf /'
  }, /版本字段/)
  reject((feed) => {
    feed.releases[0].url = 'https://example.com/a.tgz'
  }, /版本字段/)
  for (const id of ['', 'kiro', 'Codex', 1])
    reject((feed) => {
      feed.releases[0].id = id
    }, /服务标识/)
  for (const version of [
    '',
    '1.2',
    'v1.2.3',
    '1.2.3\n',
    'https://example.com',
    '1.2.3;rm',
    '01.2.3',
    '1.2.3.4',
    '1.2.3-',
    1
  ])
    reject((feed) => {
      feed.releases[0].version = version
    }, /版本号/)
  for (const platform of ['', 'win32', 'linux', 'darwin-arm64-x', 'any', 'freebsd-x64', 'WIN32-X64', 1])
    reject((feed) => {
      feed.releases[0].platform = platform
    }, /平台/)
  for (const channel of ['', 'nightly', 'STABLE', 1])
    reject((feed) => {
      feed.releases[0].channel = channel
    }, /渠道/)
  for (const pkg of [
    '',
    '@openai/codex@1.0.0',
    'codex@1.0.0',
    '../evil',
    '@scope/../evil',
    '@scope/evil/extra',
    'https://evil/x',
    'a b',
    'A',
    '.hidden',
    '@scope/',
    '@/name',
    'a//b',
    'a\\b',
    'x'.repeat(215),
    1
  ])
    reject((feed) => {
      feed.releases[0].pkg = pkg
    }, /包名/)
  for (const value of [
    '',
    'sha512-abc',
    'sha256-' + 'A'.repeat(86) + '==',
    'sha512-' + 'A'.repeat(85) + 'B==',
    integrity(1).slice(0, -1) + ' ',
    1
  ])
    reject((feed) => {
      feed.releases[0].integrity = value
    }, /完整性/)
  for (const value of [0, -1, 1.5, 2 ** 53, 1024 * 1024 * 1024 + 1, '1000', null])
    reject((feed) => {
      feed.releases[0].size = value
    }, /安装包大小/)
  for (const value of [{}, []])
    reject((feed) => {
      feed.releases[0].files = value
    }, /文件列表/)
  assert.throws(() =>
    verifyFeed(
      raw(
        badFeed((feed) => {
          feed.releases[0].files = Array.from({ length: 10001 }, () => makeRelease().files[0])
        })
      ),
      bridge,
      0,
      publicKey,
      now
    )
  )

  for (const field of ['path', 'offset', 'size', 'sha256'])
    reject((feed) => {
      delete feed.releases[0].files[0][field]
    }, /文件字段/)
  reject((feed) => {
    feed.releases[0].files[0].command = 'sh'
  }, /文件字段/)
  reject((feed) => {
    feed.releases[0].files[0].url = 'https://example.com/x'
  }, /文件字段/)
  for (const path of [
    '',
    '/etc/passwd',
    'C:/x',
    'C:\\x',
    '../x',
    'a/../b',
    'a/./b',
    'a//b',
    './a',
    'a/',
    'a\\b',
    'https://evil/x',
    'a b',
    'a:b',
    'a\u0000b',
    'x'.repeat(1025),
    Array.from({ length: 65 }, () => 'a').join('/'),
    1
  ])
    reject((feed) => {
      feed.releases[0].files[0].path = path
    }, /文件路径/)
  for (const value of [-1, 1.5, 2 ** 53, '0', null])
    reject((feed) => {
      feed.releases[0].files[0].offset = value
    }, /偏移/)
  reject((feed) => {
    feed.releases[0].files[0].offset = 640 * 1024 * 1024 - 100
    feed.releases[0].files[0].size = 200
  }, /偏移超出/)
  reject((feed) => {
    feed.releases[0].files[0].offset = Number.MAX_SAFE_INTEGER
  }, /偏移超出/)
  for (const value of [0, -1, 1.5, 2 ** 53, 640 * 1024 * 1024 + 1, '1'])
    reject((feed) => {
      feed.releases[0].files[0].size = value
    }, /文件大小/)
  for (const value of ['', 'A'.repeat(64), '0'.repeat(63), 'g'.repeat(64), 1])
    reject((feed) => {
      feed.releases[0].files[0].sha256 = value
    }, /文件摘要/)

  reject((feed) => {
    feed.releases.push(feed.releases[0])
  }, /版本条目重复/)
  reject((feed) => {
    feed.releases[0].files.push({ ...feed.releases[0].files[0], offset: 500 })
  }, /文件重复/)
  reject((feed) => {
    feed.releases[0].files.push({
      ...feed.releases[0].files[0],
      path: feed.releases[0].files[0].path.toUpperCase(),
      offset: 500
    })
  }, /文件重复/)
  reject((feed) => {
    feed.releases[0].files[1].offset = 199
  }, /偏移重叠/)
})

test('校验签名密钥和验证公钥格式', () => {
  const feed = makeFeed()
  assert.throws(() => signFeed(feed, keys.publicKey), /签名密钥/)
  const other = generateKeyPairSync('ed25519')
  assert.throws(
    () => verifyFeed(signFeed(feed, other.privateKey), bridge, 5, publicKey, now),
    /签名无效/
  )
  for (const key of [
    '',
    'abc',
    publicKey.slice(0, -1),
    publicKey + '=',
    Buffer.from('x').toString('base64'),
    'A'.repeat(60)
  ])
    assert.throws(() => verifyFeed(signFeed(feed, privateKey), bridge, 5, key, now), /公钥不正确/)
})

test('维护者脚本仅在显式调用时读取密钥，使用临时密钥签名并拒绝错误密钥', async (t) => {
  const scriptUrl = new URL('../scripts/sign-cli-feed.mjs', import.meta.url)
  const module = (await import(scriptUrl.href)) as {
    signFeedFile(input: string, output: string, key: KeyObject): Promise<string>
  }
  assert.equal(typeof module.signFeedFile, 'function')
  const root = mkdtempSync(join(tmpdir(), 'cli-feed-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const input = join(root, 'feed.json')
  const output = join(root, 'signed.json')
  const feed = makeFeed({ expires: 4_102_444_800_000 })
  writeFileSync(input, JSON.stringify(feed))
  const signed = await module.signFeedFile(input, output, privateKey)
  assert.equal(readFileSync(output, 'utf8'), signed)
  assert.deepEqual(verifyFeed(signed, bridge, 5, publicKey, now), feed)
  assert.equal(JSON.parse(readFileSync(input, 'utf8')).schema, 1)

  const env = { ...process.env }
  delete env.ORCA_RELEASE_KEY
  const run = (envValue: NodeJS.ProcessEnv, target: string) =>
    spawnSync(
      process.execPath,
      ['--experimental-strip-types', fileURLToPath(scriptUrl), input, target],
      { cwd: resolve(import.meta.dirname, '..'), env: envValue, encoding: 'utf8', windowsHide: true }
    )
  const missing = join(root, 'missing.json')
  const noKey = run(env, missing)
  assert.notEqual(noKey.status, 0)
  assert.match(String(noKey.stderr), /缺少 ORCA_RELEASE_KEY/)
  assert.equal(existsSync(missing), false)
  const wrong = join(root, 'wrong.json')
  const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const rejected = run({ ...env, ORCA_RELEASE_KEY: pem }, wrong)
  assert.notEqual(rejected.status, 0)
  assert.match(String(rejected.stderr), /发布密钥与插件公钥不匹配/)
  assert.equal(existsSync(wrong), false)
})
