import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { cursorHook } from '../src/agents/hooked/cursor-hook.ts'
import { cursorProfile, inspectProfile } from '../src/agents/hooked/profiles.ts'
import { preload } from '../src/agents/hooked/preload.ts'
import { cursorEvents } from '../src/agents/hooked/cursor-events.ts'
import type { Details, Trace } from '../src/core/diagnostics.ts'
import type { Counts } from '../src/core/meter.ts'

// cursorEvents 离线测试：合成事件，不发请求，不依赖 CLI。
function eventsSetup() {
  const deltas: string[] = []
  const usages: Counts[] = []
  const retries: unknown[] = []
  const confirmed: unknown[][] = []
  const warnings: unknown[][] = []
  const opened: string[] = []
  let progress = 0
  const events = cursorEvents({
    input: {
      model: 'composer-2.5',
      text: '检查',
      signal: new AbortController().signal,
      delta: (part) => deltas.push(part),
      progress: () => void progress++,
      usage: (counts) => usages.push(counts),
      retry: (...counts) => retries.push(counts),
      retryEnd: () => retries.push('end')
    },
    channel: { confirm: (...call) => void confirmed.push(call) },
    trace: {
      note() {},
      step() {},
      warn: (code: string, details: Details) => warnings.push([code, details.tool])
    } as unknown as Trace,
    confirm: (model) => model === 'composer-2.5',
    opened: (id) => opened.push(id)
  })
  return {
    ...events,
    deltas,
    usages,
    retries,
    confirmed,
    warnings,
    opened,
    progress: () => progress
  }
}
const init = (session = 'session-1', model = 'composer-2.5') => ({
  type: 'system',
  subtype: 'init',
  model,
  session_id: session
})
const usage = (id: string) => ({
  type: 'usage',
  subtype: 'model_call',
  model_call_id: id,
  usage: {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 2,
    cacheWriteTokens: 1,
    totalTokens: 18
  }
})
const toolCall = (subtype: string, id: string, key: string, result: object = {}) => ({
  type: 'tool_call',
  subtype,
  call_id: id,
  tool_call: { [key]: { args: {}, result }, toolCallId: id }
})
const assistant = (...parts: string[]) => ({
  type: 'assistant',
  message: { content: parts.map((text) => ({ type: 'text', text })) }
})
const result = (overrides: object = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'final',
  ...overrides
})

test('cursorEvents：输出增量、进展、回执和总用量，会话建立时即可续聊', () => {
  const s = eventsSetup()
  s.packet(init())
  assert.deepEqual(s.opened, ['session-1'])
  s.packet({ type: 'thinking', subtype: 'delta', text: '  ' })
  s.packet({ type: 'thinking', subtype: 'delta', text: '片段' })
  s.packet({ type: 'thinking', subtype: 'completed', text: '片段' })
  s.packet(usage('mc1'))
  s.packet(toolCall('started', 'c1', 'readToolCall'))
  s.packet(toolCall('completed', 'c1', 'readToolCall'))
  s.packet(assistant('回答一 ', '回答二'))
  s.packet(result({ usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }))
  s.finish()
  assert.equal(s.progress(), 1)
  assert.deepEqual(s.confirmed, [['read', 'c1']])
  assert.deepEqual(s.deltas, ['回答一 ', '回答二'])
  assert.deepEqual(s.usages, [{ total: 7, input: 3, output: 4, cached: 0, aggregate: true }])
  assert.deepEqual(s.warnings, [])
})

test('cursorEvents：没有总用量时按模型调用去重上报，没有正文时使用最终结果', () => {
  const s = eventsSetup()
  s.packet(init())
  for (const id of ['mc1', 'mc1', 'mc2']) s.packet(usage(id))
  s.packet(result())
  s.finish()
  const one = { total: 18, input: 13, output: 5, cached: 2, write: 1 }
  assert.deepEqual(s.usages, [one, one])
  assert.deepEqual(s.deltas, ['final'])
  const empty = eventsSetup()
  empty.packet(init())
  empty.packet(result({ result: '' }))
  empty.finish()
  assert.equal(empty.deltas.join(''), '')
})

test('cursorEvents：重连和重试如实上报次数，恢复时清除，不推断上限', () => {
  const s = eventsSetup()
  const connection = (subtype: string, attempt?: unknown) =>
    s.packet({ type: 'connection', subtype, attempt })
  const retry = (subtype: string, attempt?: unknown) => s.packet({ type: 'retry', subtype, attempt })
  s.packet(init())
  connection('reconnecting', 1)
  connection('reconnecting', 2)
  connection('reconnected')
  s.packet(assistant('之前'))
  s.packet(toolCall('completed', 'c1', 'shellToolCall'))
  retry('starting', 3)
  retry('resuming', 3)
  for (const unknown of [0, -1, 1.5, 'x']) retry('starting', unknown)
  s.packet(toolCall('completed', 'c1', 'shellToolCall'))
  s.packet(assistant('之后'))
  s.packet(result())
  s.finish()
  assert.deepEqual(s.retries, [[1], [2], 'end', [3], 'end', [], [], [], []])
  assert.deepEqual(s.deltas, ['之前', '之后'])
  assert.deepEqual(s.warnings, [])
})

test('cursorEvents：工具完成通知按类型核对回执，不要求开始通知和先后次序', () => {
  const s = eventsSetup()
  s.packet(init())
  const names = {
    readToolCall: 'read',
    readFileToolCall: 'read',
    writeToolCall: 'write',
    editToolCall: 'write',
    editFileToolCall: 'write',
    deleteToolCall: 'delete',
    lsToolCall: 'ls',
    grepToolCall: 'grep',
    globToolCall: 'grep',
    shellToolCall: 'shell'
  }
  for (const key of Object.keys(names)) s.packet(toolCall('completed', key, key))
  // 被拒绝的调用没有执行，不需要核对回执。
  s.packet(toolCall('completed', 'denied', 'readToolCall', { rejected: { reason: 'denied' } }))
  // 仍有开始后未完成的调用时，以最终结果为准。
  s.packet(toolCall('started', 'open', 'shellToolCall'))
  s.packet(result())
  s.finish()
  assert.deepEqual(
    s.confirmed,
    Object.entries(names).map(([key, name]) => [name, key])
  )
  assert.deepEqual(s.warnings, [])
})

test('cursorEvents：网页工具被拒绝或失败、出现未知工具时记入诊断并继续，实际执行了才结束本轮', () => {
  const s = eventsSetup()
  s.packet(init())
  const rejected = { rejected: { reason: 'User Rejected' } }
  s.packet(toolCall('completed', 'w1', 'webSearchToolCall', rejected))
  s.packet(toolCall('completed', 'w2', 'webFetchToolCall', rejected))
  s.packet(toolCall('completed', 'w3', 'webFetchToolCall', { error: { message: '失败' } }))
  s.packet(toolCall('completed', 'x1', 'futureToolCall', { success: {} }))
  s.packet(assistant('仅用已有知识'))
  s.packet(result())
  s.finish()
  assert.deepEqual(s.warnings, [
    ['WEB_DENIED', 'webSearch'],
    ['WEB_DENIED', 'webFetch'],
    ['CURSOR_TOOL_UNSUPPORTED', 'webFetch'],
    ['CURSOR_TOOL_UNSUPPORTED', 'other']
  ])
  assert.deepEqual(s.confirmed, [])
  assert.deepEqual(s.deltas, ['仅用已有知识'])
  for (const key of ['webSearchToolCall', 'webFetchToolCall'])
    assert.throws(() => s.packet(toolCall('completed', 'w4', key, { success: {} })), {
      code: 'CURSOR_TOOL_UNSUPPORTED'
    })
})

test('cursorEvents：回显不同、会话编号异常和未知事件不影响本轮', () => {
  const s = eventsSetup()
  s.packet(init('bad session!'))
  assert.deepEqual(s.opened, [])
  for (const packet of [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '别的文本' }] } },
    { type: 'interaction_query', subtype: 'request', query_type: 'future', query: { id: 1 } },
    { type: 'assistant', message: { content: [{ type: 'tool_use' }, null] } },
    { type: 'usage', subtype: 'model_call', usage: {} },
    { type: 'tool_call', subtype: 'completed', call_id: 'c1' },
    { type: 'future' },
    {},
    init('session-2')
  ])
    s.packet(packet)
  s.packet(assistant('完成'))
  s.packet(result())
  s.finish()
  assert.deepEqual(s.opened, ['session-2'])
  assert.deepEqual(s.deltas, ['完成'])
  assert.deepEqual(s.usages, [])
})

test('cursorEvents：模型不符、结果非成功或没有最终结果时结束本轮', () => {
  assert.throws(() => eventsSetup().packet(init('session-1', 'other')), { code: 'MODEL_MISMATCH' })
  for (const bad of [{ is_error: true }, { subtype: 'error' }])
    assert.throws(() => eventsSetup().packet(result(bad)), { code: 'RESULT_MISSING' })
  const s = eventsSetup()
  s.packet(init())
  s.packet(assistant('部分'))
  assert.throws(() => s.finish(), { code: 'RESULT_MISSING' })
})
// 执行器编解码测试：需要本机已固定的 Cursor CLI。缺 CLI 时整组跳过。
const cliDir = join(process.env.LOCALAPPDATA ?? '', 'cursor-agent', 'versions', cursorProfile.version)
let pinned = false
let executors: string[] = []
try {
  if (existsSync(join(cliDir, 'index.js'))) {
    const inspected = inspectProfile(cliDir, cursorProfile)
    pinned = inspected.every((row) => row.valid)
    executors = inspected.find((row) => row.file === 'index.js')?.executors ?? []
  }
} catch {
  pinned = false
}
const cliOption = {
  skip: pinned ? false : '本机没有已固定的 Cursor CLI，跳过执行器测试',
  timeout: 120000
}

type Call = { name: string; op: string; args: Record<string, unknown> }
function respond(op: string, args: Record<string, unknown>): unknown {
  switch (op) {
    case 'fs.read':
      return args.path === 'missing.txt'
        ? { error: 'file_not_found', message: 'File does not exist: missing.txt' }
        : {
            sha256: 'a'.repeat(64),
            content: 'alpha\nbeta\ngamma',
            totalLines: 3,
            size: 17,
            truncated: false
          }
    case 'fs.write':
      return { lines: 3, size: 17 }
    case 'fs.delete':
      return { ok: true }
    case 'fs.list':
      return {
        entries: [
          { path: 'src', type: 'directory' },
          { path: 'README.md', type: 'file' },
          { path: 'src/app.ts', type: 'file' }
        ],
        truncated: false
      }
    case 'search':
      return {
        matches: [
          { path: 'src/app.ts', line: 1, text: 'alpha', context: false },
          { path: 'docs.md', line: 4, text: 'alpha beta', context: false }
        ],
        truncated: false
      }
    case 'shell':
      return String(args.command).includes('exit-3')
        ? { exitCode: 3, output: 'boom', durationMs: 7 }
        : { exitCode: 0, output: 'done', durationMs: 5 }
    default:
      return { error: 'failed', message: 'unexpected op ' + op }
  }
}
async function loopback(t: TestContext) {
  const calls: Call[] = []
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      const packet = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Call & { type: string }
      if (packet.type !== 'call') throw Error('unexpected packet')
      calls.push({ name: packet.name, op: packet.op, args: packet.args })
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(respond(packet.op, packet.args)))
    })().catch(() => {
      res.destroy()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.closeAllConnections())
  t.after(() => new Promise<void>((done) => server.close(() => done())))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('no port')
  return { calls, url: 'http://127.0.0.1:' + address.port + '/bridge' }
}

// 子进程驱动：覆盖 __bridgeStart，CLI 主流程与 connect 都不进入；post 走测试回环。
const driver = String.raw`
const FORWARD=['read','redacted-read','write','delete','ls','grep','shell','shell-stream','request-context','mcp-state']
const localCalls=Object.create(null)
const localStub={execute(){localCalls['ran']=(localCalls['ran']||0)+1;return 'LOCAL'}}
const fail=(name,e)=>{console.log(JSON.stringify({t:'fail',name,error:e&&e.message||String(e),stack:e&&e.stack||''}));process.exit(1)}
const deep=(a,b,name)=>{
 const same=(x,y)=>{
  if(x===y)return true
  if((typeof x==='number'||typeof x==='string')&&(typeof y==='number'||typeof y==='string'))return String(x)===String(y)
  if(typeof x!=='object'||!x||typeof y!=='object'||!y)return false
  if(Array.isArray(x)!==Array.isArray(y))return false
  const kx=Object.keys(x).sort(),ky=Object.keys(y).sort()
  if(kx.length!==ky.length||kx.some((k,i)=>k!==ky[i]))return false
  return kx.every(k=>same(x[k],y[k]))
 }
 if(!same(a,b))throw Error(name+' mismatch: '+safe(a)+' vs '+safe(b))
}
const safe=v=>JSON.stringify(v,(k,x)=>typeof x==='bigint'?String(x):x)
const roundtrip=(msg,type,name)=>{
 const bytes=msg.toBinary()
 const back=T[type].fromBinary(bytes)
 if(!back||!back.toBinary().length)throw Error(name+' not decodable')
 return back
}
const expect=(msg,type,name,expected)=>{
 const back=roundtrip(msg,type,name)
 deep(JSON.parse(safe(msg)),expected,name)
 deep(JSON.parse(safe(back)),expected,name+' decoded')
}
const take=(name)=>globalThis.__bridgeTake(name+'-executor',localStub)
const invoke=async(name,args)=>{const h=take(name);if(!h)throw Error('no handler '+name);return await h.execute(null,args)}
const ws=process.env.BRIDGE_FAKE_WS
async function main(){
 const names=JSON.parse(process.env.BRIDGE_EXECUTORS)
 if(names.length!==35)throw Error('executor count '+names.length)
 if(globalThis.__bridgeTake('read-executor',undefined)!==undefined)throw Error('optional take returned a handler')
 for(const full of names){
  const base=full.replace(/-executor$/,'')
  const handler=globalThis.__bridgeTake(full,localStub)
  if(!handler||typeof handler.execute!=='function')throw Error('no handler for '+full)
  if(!FORWARD.includes(base)){
   let threw=false
   try{await handler.execute(null,{})}catch{threw=true}
   if(!threw)throw Error('deny handler did not reject: '+full)
  }
 }
 if(Object.keys(localCalls).length)throw Error('local implementations ran: '+JSON.stringify(localCalls))
 console.log(JSON.stringify({t:'ok',name:'deny-set',count:names.length}))
 const ctx=await invoke('request-context',{})
 deep(JSON.parse(JSON.stringify(ctx)),{success:{requestContext:{rules:[],env:{osVersion:'win32',workspacePaths:[ws],shell:'powershell',sandboxEnabled:false,
  terminalsFolder:'',agentSharedNotesFolder:'',agentConversationNotesFolder:'',timeZone:'UTC',projectFolder:ws,agentTranscriptsFolder:'',
  sandboxNetworkExplicitAllowlist:[],processWorkingDirectory:ws,mountedAgentStores:[]},repositoryInfo:[],tools:[],gitRepos:[],projectLayouts:[],
  mcpInstructions:[],fileContents:{},customSubagents:[],agentSkills:[],precomputedHumanChanges:[],gitRepoInfoComplete:true,mcpInfoComplete:true,
  nonFileRules:[],rulesInfoComplete:true,envInfoComplete:true,repositoryInfoComplete:true,customSubagentsInfoComplete:true,
  agentSkillsInfoComplete:true,mcpFileSystemInfoComplete:true,gitStatusInfoComplete:true,disabledTeamRules:[],adminCommandDenylist:[]}}},'request-context')
 console.log(JSON.stringify({t:'ok',name:'request-context'}))
 const read=await invoke('read',{toolCallId:'c1',path:'file.txt'})
 expect(read,'ReadResult','read',{success:{path:'file.txt',content:'alpha\nbeta\ngamma',totalLines:3,fileSize:'17',truncated:false,rangeApplied:false,sha256:'a'.repeat(64)}})
 console.log(JSON.stringify({t:'ok',name:'read'}))
 const digest=await invoke('redacted-read',{toolCallId:'c2',path:'file.txt',digestOnly:true})
 expect(digest,'ReadResult','read-digest',{success:{path:'file.txt',content:'',totalLines:3,fileSize:'17',truncated:true,rangeApplied:false,sha256:'a'.repeat(64)}})
 console.log(JSON.stringify({t:'ok',name:'read-digest'}))
 const missing=await invoke('read',{toolCallId:'c3',path:'missing.txt'})
 const kind=Object.keys(JSON.parse(safe(missing)))[0]
 if(kind!=='fileNotFound'&&kind!=='error')throw Error('read failure case '+kind)
 expect(missing,'ReadResult','read-missing',{[kind]:{path:'missing.txt'}})
 console.log(JSON.stringify({t:'ok',name:'read-missing',case:kind}))
 const written=await invoke('write',{toolCallId:'w1',path:'new.txt',fileText:'x\ny\nz',returnFileContentAfterWrite:true})
 expect(written,'WriteResult','write',{success:{path:'new.txt',linesCreated:3,fileSize:'17',fileContentAfterWrite:'x\ny\nz'}})
 console.log(JSON.stringify({t:'ok',name:'write'}))
 let planThrew=false
 try{await invoke('write',{toolCallId:'w2',path:'p',planMode:true})}catch{planThrew=true}
 if(!planThrew)throw Error('plan-mode write did not throw')
 console.log(JSON.stringify({t:'ok',name:'write-plan'}))
 const removed=await invoke('delete',{toolCallId:'d1',path:'old.txt'})
 expect(removed,'DeleteResult','delete',{success:{path:'old.txt',deletedFile:'old.txt',fileSize:'0',prevContent:''}})
 console.log(JSON.stringify({t:'ok',name:'delete'}))
 let lsError=''
 try{
  const listed=await invoke('ls',{toolCallId:'l1',path:'.'})
  const lsBack=roundtrip(listed,'LsResult','ls')
  const top=lsBack.result.value.directoryTreeRoot
  const srcNode=top.childrenDirs[0]
  if(top.absPath!==require('node:path').win32.resolve(ws,'.')||!srcNode||
   srcNode.absPath!==require('node:path').win32.resolve(ws,'src')||top.numFiles!==1||
   top.childrenFiles[0].name!=='README.md'||srcNode.childrenFiles[0].name!=='app.ts')throw Error('ls fields '+safe(listed))
  console.log(JSON.stringify({t:'ok',name:'ls'}))
 }catch(e){throw Error('ls 编解码失败（cursor-hook 把普通对象推入 childrenFiles，序列化抛错，待主控修正）：'+e.message)}
 const grepped=await invoke('grep',{toolCallId:'g1',path:'.',pattern:'alpha'})
 const grepJson=JSON.parse(JSON.stringify(grepped))
 const file='./src/app.ts',other='./docs.md'
 deep(grepJson,{success:{pattern:'alpha',path:'.',outputMode:'content',workspaceResults:{[ws]:{content:{
  matches:[{file,matches:[{lineNumber:1,content:'alpha',contentTruncated:false,isContextLine:false}]},{file:other,matches:[{lineNumber:4,content:'alpha beta',contentTruncated:false,isContextLine:false}]}],
  totalLines:2,totalMatchedLines:2,clientTruncated:false,ripgrepTruncated:false}}}}},'grep content')
 roundtrip(grepped,'GrepResult','grep')
 console.log(JSON.stringify({t:'ok',name:'grep-content'}))
 const files=await invoke('grep',{toolCallId:'g2',outputMode:'files_with_matches',pattern:'alpha'})
 const filesJson=JSON.parse(JSON.stringify(files))
 const union=filesJson.success&&filesJson.success.workspaceResults[ws].files
 if(!union||union.totalFiles!==2||JSON.stringify(union.files)!==JSON.stringify([file,other]))throw Error('grep files fields')
 console.log(JSON.stringify({t:'ok',name:'grep-files'}))
 const counted=await invoke('grep',{toolCallId:'g3',outputMode:'count',pattern:'alpha'})
 const countJson=JSON.parse(JSON.stringify(counted))
 const cunion=countJson.success&&countJson.success.workspaceResults[ws].count
 if(!cunion||cunion.totalMatches!==2||cunion.totalFiles!==2||
  JSON.stringify(cunion.counts)!==JSON.stringify([{file,count:1},{file:other,count:1}]))throw Error('grep count fields')
 console.log(JSON.stringify({t:'ok',name:'grep-count'}))
 const shelled=await invoke('shell',{toolCallId:'s1',command:'echo done',workingDirectory:'sub'})
 const shellJson=JSON.parse(safe(shelled))
 if(!shellJson.success||shellJson.success.exitCode!==0||shellJson.success.stdout!=='done'||
  shellJson.success.executionTime!==5||shellJson.success.command!=='echo done'||shellJson.success.workingDirectory!=='sub')throw Error('shell fields '+safe(shelled))
 roundtrip(shelled,'ShellResult','shell')
 console.log(JSON.stringify({t:'ok',name:'shell'}))
 const failed=await invoke('shell',{toolCallId:'s2',command:'exit-3'})
 const failedJson=JSON.parse(safe(failed))
 if(!failedJson.failure||failedJson.failure.exitCode!==3||failedJson.failure.stdout!=='boom')throw Error('shell failure fields '+safe(failed))
 roundtrip(failed,'ShellResult','shell-fail')
 console.log(JSON.stringify({t:'ok',name:'shell-fail'}))
 const rejected=await invoke('shell',{toolCallId:'s3',command:'bg',isBackground:true})
 const rejectedJson=JSON.parse(safe(rejected))
 const rejectKey=Object.keys(rejectedJson)[0]
 if(rejectKey!=='rejected'&&rejectKey!=='spawnError')throw Error('shell reject case '+rejectKey)
 if(!rejectedJson[rejectKey].reason)throw Error('shell reject reason')
 roundtrip(rejected,'ShellResult','shell-rejected')
 console.log(JSON.stringify({t:'ok',name:'shell-rejected',case:rejectKey}))
 const stream=take('shell-stream')
 const chunks=[]
 for await(const ev of stream.execute(null,{toolCallId:'ss1',command:'echo done'}))chunks.push(ev)
 const kinds=chunks.map((ev)=>roundtrip(ev,'ShellStream','shell-stream').event.case)
 if(JSON.stringify(kinds)!==JSON.stringify(['start','stdout','exit']))throw Error('stream kinds '+kinds)
 if(chunks[0].event.value.command!=='echo done'||chunks[1].event.value.data!=='done'||
  chunks[2].event.value.code!==0||chunks[2].event.value.localExecutionTimeMs!==5)throw Error('stream fields')
 console.log(JSON.stringify({t:'ok',name:'shell-stream'}))
 const rejectedStream=take('shell-stream')
 const rejectedChunks=[]
 for await(const ev of rejectedStream.execute(null,{toolCallId:'ss2',command:'bg',isBackground:true}))rejectedChunks.push(ev)
 const rejectedKinds=rejectedChunks.map((ev)=>roundtrip(ev,'ShellStream','shell-stream').event.case)
 if(JSON.stringify(rejectedKinds)!==JSON.stringify(['start','rejected']))throw Error('rejected stream kinds '+rejectedKinds)
 if(!rejectedChunks[1].event.value.reason)throw Error('rejected stream reason')
 console.log(JSON.stringify({t:'ok',name:'shell-stream-rejected'}))
 const mcp=await invoke('mcp-state',{})
 const mcpJson=JSON.parse(JSON.stringify(mcp))
 deep(mcpJson,{success:{servers:[]}},'mcp-state')
 roundtrip(mcp,'McpStateExecResult','mcp-state')
 console.log(JSON.stringify({t:'ok',name:'mcp-state'}))
 if(Object.keys(localCalls).length)throw Error('local implementations ran: '+JSON.stringify(localCalls))
 console.log(JSON.stringify({t:'ok',name:'all'}))
 process.exit(0)
}
globalThis.__bridgeStart=(wr,start)=>{
 void start
 for(const id of Object.keys(wr.m).filter(id=>id.includes('proto/dist/generated/agent/v1/')))
  for(const v of Object.values(wr(id)))
   if(typeof v==='function'&&v.typeName)T[v.typeName.split('.').pop()]??=v
 if(!T.WriteResult||!T.RequestContext||!T.ShellStream)return fail('setup','proto types missing')
 root=process.env.BRIDGE_FAKE_WS
 windows=true
 void main().catch((e)=>fail('driver',e))
}
`

const expectedChecks = [
  'deny-set',
  'request-context',
  'read',
  'read-digest',
  'read-missing',
  'write',
  'write-plan',
  'delete',
  'ls',
  'grep-content',
  'grep-files',
  'grep-count',
  'shell',
  'shell-fail',
  'shell-rejected',
  'shell-stream',
  'shell-stream-rejected',
  'mcp-state',
  'all'
]

async function drive(t: TestContext, url: string) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bridge-cursor-test-')))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }))
  const script = join(dir, 'bridge.cjs')
  writeFileSync(script, preload(cliDir, cursorProfile, cursorHook + driver), { flag: 'wx', mode: 0o600 })
  const child = spawn(process.execPath, [join(cliDir, 'index.js')], {
    cwd: dir,
    stdio: 'pipe',
    windowsHide: true,
    shell: false,
    env: {
      SystemRoot: process.env.SystemRoot,
      NODE_OPTIONS:
        '--permission "--allow-fs-read=' +
        cliDir.replaceAll('\\', '/') +
        '" "--allow-fs-read=' +
        dir.replaceAll('\\', '/') +
        '" "--require=' +
        script.replaceAll('\\', '/') +
        '"',
      BRIDGE_CHANNEL: JSON.stringify({ url, challenge: 'challenge' }),
      BRIDGE_FAKE_WS: 'D:\\bridge-fake-ws',
      BRIDGE_EXECUTORS: JSON.stringify(executors)
    }
  })
  let out = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (part: string) => {
    out += part
  })
  child.stderr.resume()
  const timer = setTimeout(() => child.kill('SIGKILL'), 90000)
  const code = await once(child, 'close').then(([code]) => code)
  clearTimeout(timer)
  const lines = out
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        return { t: 'noise', line }
      }
    })
  return { code, lines }
}

test('执行器逐一接管：拒绝集不运行本机实现，转发结果可原生编解码', cliOption, async (t) => {
  assert.equal(executors.length, 35)
  const { url } = await loopback(t)
  const { code, lines } = await drive(t, url)
  assert.equal(code, 0)
  const ok = lines.filter((line) => line.t === 'ok')
  const names = ok.map((line) => line.name)
  for (const name of expectedChecks)
    assert.ok(names.includes(name), '缺少检查项 ' + name + ': ' + JSON.stringify(names))
  assert.ok(!lines.some((line) => line.t === 'fail'))
  const deny = ok.find((line) => line.name === 'deny-set')
  assert.equal(deny?.count, 35)
})
test('执行器请求只包含工作机操作，request-context 不含回环外的值', cliOption, async (t) => {
  const { url, calls } = await loopback(t)
  const { code } = await drive(t, url)
  assert.equal(code, 0)
  const ops = new Set(calls.map((call) => call.op))
  for (const op of ops)
    assert.ok(
      ['fs.read', 'fs.write', 'fs.delete', 'fs.list', 'search', 'shell', 'deny-background'].includes(op),
      '未知操作 ' + op
    )
  for (const call of calls) {
    assert.ok(typeof call.name === 'string' && call.name.length <= 80)
    assert.ok(Object.keys(call.args).every((key) => !/username|token|cookie/i.test(key)))
  }
  const shell = calls.find((call) => call.op === 'shell' && call.args.command === 'echo done')
  assert.ok(shell && shell.args.timeoutMs === 120000)
  assert.deepEqual(
    calls.filter((c) => c.op === 'deny-background').map((c) => c.args),
    [{}, {}]
  )
  assert.ok(!calls.some((c) => c.args.command === 'bg'))
})
