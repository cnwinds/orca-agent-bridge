import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import type { Identity } from './channel.ts'

export type Profile = Identity & {
  edits: Record<string, [string, string][]>
  blocked: string
  factoryChunk?: string
}
const entry = 'var __webpack_exports__=__webpack_require__("./src/main.tsx")'
export const cursorProfile: Profile = {
  version: '2026.12.04-3564be9',
  hashes: {
    'index.js': '2d95da5df992cd095a40cd743a6f58fd55457e534eb8e5303e74b058c645acd7',
    '3262.index.js': 'ff50d24d345f3af10e08d281d172b79ce8c08ed821cb4b556bcabe72b9fc00d9',
    '3378.index.js': '9955f79a3e16e6d0ac82808754b4ffe9a3b34f17a3a7ceb74846d86564445d99',
    'connect-pool-worker.js': '2a5ffe54f6a17aa8f59617d5758b11d7d78a4c633d6ff3b65d991023642ed907'
  },
  edits: {
    'index.js': [
      [
        'get(t){return a(0,this.resources.get(t.symbol)?.value)}',
        'get(t){return globalThis.__bridgeTake(t.name,this.resources.get(t.symbol)?.value)}'
      ],
      [
        'entries(){return Array.from(this.resources.values()).map((t=>[t.resource,t.value]))}',
        'entries(){return Array.from(this.resources.values()).map((t=>[t.resource,globalThis.__bridgeTake(t.resource.name,t.value)]))}'
      ],
      [
        'this.localResources.set(t.symbol,{resource:t,implementation:r})',
        'this.localResources.set(t.symbol,{resource:t,implementation:globalThis.__bridgeTake(t.name,r)})'
      ],
      [
        'g="/tmp",_=/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/',
        'g=process.env.HOME,_=/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/'
      ],
      [entry, 'globalThis.__bridgeStart(__webpack_require__,()=>{' + entry + '})']
    ],
    '3262.index.js': [['await _.getEffectiveUserPlugins(new e(ct.X),{timeoutMs:15e3})', '{plugins:[]}']]
  },
  blocked: 'connect-pool-worker.js'
}
const originalChunk = 'bundle/chunk-B4WofCrq.js'
const disableLocalSearch: [string, string] = [
  'resolveRipgrepPath(){const e=this.ripgrep?',
  'resolveRipgrepPath(){return "";const e=this.ripgrep?'
]
export const dshProfile: Profile = {
  version: '1.8.1',
  factoryChunk: originalChunk,
  hashes: {
    'bin/zulu': '2045035107b76e486c46db03b6699b96358c149ba92f907fe2fa39d6428f985a',
    'bundle/index.js': 'd54189eb5a79764108961952c05293f35d42ede9cf7ae8afc43d9dd4a90c4229',
    [originalChunk]: '180a0ecc7885f789ae64911132bbcfce17cae6ef5fa7028cdf73a906008ea310',
    'bundle/agentWorker.js': 'b18ef0391cfa0b5603b1e667ad062a24474a763374f1c565b74fc2b6c7a0507d'
  },
  edits: {
    'bundle/index.js': [
      disableLocalSearch,
      [
        'async function js(e={}){const t=e.dest??$s()',
        'async function js(e={}){return;const t=e.dest??$s()'
      ]
    ],
    [originalChunk]: [
      ['localIndex:b,contexts:Q,signal:w.signal', 'localIndex:false,contexts:[],signal:w.signal'],
      [
        'async exists(e,t={}){try{return await this._stat(e),!0}',
        'async exists(e,t={}){return false;try{return await this._stat(e),!0}'
      ],
      [
        'const watch=(e,t)=>{const r=new FSWatcher(t);return r.add(e),r}',
        'const watch=(e,t)=>new FSWatcher(t)'
      ],
      [
        'this.worker=new Worker(WORKER_SOURCE,',
        'this.worker={postMessage(){}};return;this.worker=new Worker(WORKER_SOURCE,'
      ],
      ['async getSysInfo(e,t){', 'async getSysInfo(e,t){return globalThis.__bridgeInfo();'],
      [
        'function getDefaultSysInfo(e,t){',
        'function getDefaultSysInfo(e,t){return globalThis.__bridgeInfo();'
      ],
      [
        'function createHandler(e,t,r,n){',
        'function createHandler(e,t,r,n){const bridgeName=normalizeToolName(e,10);if(!["todo_write","compress_message","task_complete"].includes(getCanonicalToolName(e)))return globalThis.__bridgeHandler(Handler,ToolExecuteError,bridgeName,t,r,n??e);'
      ]
    ]
  },
  blocked: 'bundle/agentWorker.js'
}

// Comate 3.13.0 也使用 Zulu 1.8.1，但重新构建了入口和分块。整组核对，禁止跨构建混用。
const comateChunk = 'bundle/chunk-BDscRM5M.js'
const comate313: Profile = {
  version: dshProfile.version,
  factoryChunk: comateChunk,
  hashes: {
    'bin/zulu': dshProfile.hashes['bin/zulu'],
    'bundle/index.js': '25f271723c332b1baa24bb6f711464dd50c81712d2270874bac331cdee3fa6e3',
    [comateChunk]: '9a28bb4faa73210632e2ec13ec7ad89bb545d39a5ef763b231e084aa8d272cb2',
    'bundle/agentWorker.js': '5cc97448a9e96f9a133b18cb56dcad51f29ae21641ee77228c7483033a481129'
  },
  edits: {
    'bundle/index.js': [
      disableLocalSearch,
      [
        'async function Ws(e={}){const t=e.dest??Rs()',
        'async function Ws(e={}){return;const t=e.dest??Rs()'
      ]
    ],
    [comateChunk]: [
      ...dshProfile.edits[originalChunk],
      // 新版 Node 在权限模式下拒绝 fsync。仅容忍本次会话临时文件的这项限制，
      // 保留支持同步的环境和其他写入错误，不扩大 CLI 权限。
      [
        'await i.writeFile(t),await i.sync(),await i.close()',
        'await i.writeFile(t),await i.sync().catch(e=>{if(e?.code!=="ERR_ACCESS_DENIED"||e.message!=="fsync API is disabled when Permission Model is enabled.")throw e}),await i.close()'
      ]
    ]
  },
  blocked: dshProfile.blocked
}

export function verifiedDshProfile(dir: string) {
  return [dshProfile, comate313].find((profile) => verified(dir, profile))
}

export function inspectProfile(dir: string, profile: Profile) {
  return Object.entries(profile.hashes).map(([file, expected]) => {
    const path = join(dir, file)
    if (relative(path, realpathSync.native(path))) throw Error()
    const source = readFileSync(path)
    const hash = createHash('sha256').update(source).digest('hex')
    const code = source.toString('utf8')
    const occurrences = (profile.edits[file] ?? []).map(([position]) => code.split(position).length - 1)
    const start = code.indexOf('function createHandler(e,t,r,n){')
    const executors =
      file === 'index.js'
        ? [...new Set(code.match(/[a-z-]+-executor/g))]
        : file.startsWith('bundle/chunk-') && start >= 0
          ? [
              ...new Set(
                [...code.slice(start, code.indexOf('default:', start)).matchAll(/case"([a-z_]+)"/g)].map(
                  (m) => m[1]
                )
              )
            ]
          : undefined
    return {
      file,
      hash,
      occurrences,
      executors,
      valid: hash === expected && occurrences.every((count) => count === 1)
    }
  })
}
export function verified(dir: string, profile: Profile) {
  try {
    return inspectProfile(dir, profile).every((file) => file.valid)
  } catch {
    return false
  }
}
