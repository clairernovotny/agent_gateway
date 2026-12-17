import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here=fileURLToPath(new URL('.',import.meta.url))
const source=readFileSync(join(here,'..','serve.mjs'),'utf8')
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const until=async check=>{ while (!check()) await sleep(10) }
const tag=()=>randomUUID().slice(0,8)

// Installs serve.mjs beside a sibling ./launch that runs the mock gateway, as in the real layout.
// Every run advertises freshly invented model and effort IDs, so nothing can pass by knowing an ID in advance.
async function server(t,scenario={},{idleMs=45000,controlMs=2000}={}) {
  const dir=mkdtempSync(join(tmpdir(),'antigravity-adapter-'))
  const a={value:'model-'+tag(),name:'Name '+tag(),efforts:['a1-'+tag(),'a2-'+tag(),'a3-'+tag()]}
  const b={value:'model-'+tag(),name:'Name '+tag(),efforts:['b1-'+tag(),'b2-'+tag()]}
  const fixed={value:'model-'+tag(),name:'Name '+tag(),efforts:[]}
  const models=[a,b,fixed]
  assert.match(source,/const idleMs = 45000\n/)
  assert.match(source,/const controlMs = 2000\n/)
  // Only the test copy gets shorter timers.
  writeFileSync(join(dir,'serve.mjs'),source.replace('const idleMs = 45000','const idleMs = '+idleMs).replace('const controlMs = 2000','const controlMs = '+controlMs))
  writeFileSync(join(dir,'launch'),'#!/bin/sh\nexec "'+process.execPath+'" "'+join(here,'mock-gateway.mjs')+'" "'+dir+'"\n')
  chmodSync(join(dir,'launch'),0o755)
  const set=s=>writeFileSync(join(dir,'scenario.json'),JSON.stringify({models,...s}))
  set(scenario)
  // A hostile caller environment must not redirect the launcher.
  const p=spawn(process.execPath,[join(dir,'serve.mjs')],{env:{...process.env,HOME:'/nonexistent',ANTIGRAVITY_LAUNCH:'/bin/false'},stdio:['pipe','pipe','inherit']})
  const output=createInterface({input:p.stdout})[Symbol.asyncIterator]()
  let id=0
  const write=body=>p.stdin.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n')
  const raw=async()=>JSON.parse((await output.next()).value)
  const send=async(method,params={})=>{ write({id:++id,method,params}); const msg=await raw(); assert.equal(msg.id,id); return msg.result }
  // begin sends without waiting, so calls overlap. collect returns the next replies in arrival order.
  const begin=(name,args)=>{ write({id:++id,method:'tools/call',params:{name,arguments:args}}); return id }
  const collect=async n=>{ const replies=[]; while (replies.length<n) replies.push(await raw()); return replies }
  const events=()=>existsSync(join(dir,'events'))?readFileSync(join(dir,'events'),'utf8').trim().split('\n'):[]
  const count=name=>events().filter(e=>e===name).length
  const stop=async()=>{ if (p.exitCode===null) { p.stdin.end(); await new Promise(r=>p.once('exit',r)) } return p.exitCode }
  t.after(async()=>{ await stop(); rmSync(dir,{recursive:true,force:true}) })
  const init=await send('initialize')
  assert.deepEqual(init.serverInfo,{name:'antigravity',version:'1.2.0'})
  const base={model:a.value,effort:a.efforts[1],public:true,prompt:'hello'}
  const tool=(name,args)=>send('tools/call',{name,arguments:args})
  return {a,b,fixed,models,base,send,write,raw,begin,collect,set,events,count,stop,tool,process:p,
    ask:args=>tool('research',{...base,...args}),close:sessionId=>tool('close_session',{sessionId}),
    cancel:requestId=>write({method:'notifications/cancelled',params:{requestId}})}
}
// Every result must carry identical fields in structuredContent and in the JSON text.
function fields(result) {
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent)
  return result.structuredContent
}
function ok(result) {
  assert.equal(result.isError,undefined,JSON.stringify(result.structuredContent))
  return fields(result)
}
function rejected(result,promptSent,closed) {
  assert.equal(result.isError,true)
  const data=fields(result)
  assert.equal(typeof data.error,'string')
  assert.equal(data.promptSent,promptSent)
  assert.equal(data.closed,closed)
  return data
}
// The whole run must have used exactly one launcher and one upstream connection.
const single=s=>assert.deepEqual([s.count('initialize'),s.count('session_open:catalog'),s.count('cleanup'),s.count('catalog-mutated')],[1,1,0,0])

test('the adapter source names no model or effort',()=>{
  assert.doesNotMatch(source,/gemini|neon|flash|claude|gpt|xhigh|['"](low|medium|high|minimal)['"]/i)
})

test('back-to-back one-shot calls share one launcher and close their own sessions',async t=>{
  const s=await server(t)
  assert.deepEqual((await s.send('tools/list')).tools.map(v=>v.name),['list_models','research','close_session'])
  assert.deepEqual(ok(await s.ask({})),{model:s.a.value,effort:s.a.efforts[1],answer:'hello#1',closed:true})
  assert.deepEqual(s.events(),['initialize','session_open:catalog','session_open','config','set:thought_level','config','run:hello','wait','wait','session'])
  for (const prompt of ['two','three']) assert.equal(ok(await s.ask({prompt})).answer,prompt+'#1')
  assert.deepEqual([s.count('session_open'),s.count('session')],[3,3])
  single(s)
  // Shutdown closes the catalog session, lets the launcher clean up and reports its normal exit.
  assert.equal(await s.stop(),0)
  assert.deepEqual(s.events().slice(-2),['session:catalog','cleanup'])
})

test('text-only gateway replies work and shutdown waits for slow launcher cleanup',async t=>{
  const s=await server(t,{textOnly:true,slowExitMs:400})
  assert.equal(ok(await s.ask({})).closed,true)
  assert.equal(await s.stop(),0)
  assert.equal(s.events().at(-1),'cleanup')
})

test('an unacknowledged close is an error that keeps the answer and the shared launcher',async t=>{
  const s=await server(t)
  for (const scenario of [{closeFails:true},{wrongReceipt:true},{noOk:true}]) {
    s.set(scenario)
    const {error,...rest}=rejected(await s.ask({}),true,false)
    assert.deepEqual(rest,{model:s.a.value,effort:s.a.efforts[1],answer:'hello#1',promptSent:true,closed:false})
  }
  s.set({})
  const {sessionId}=ok(await s.ask({keepSession:true,prompt:'kept'}))
  s.set({wrongReceipt:true})
  assert.equal(rejected(await s.close(sessionId),false,false).sessionId,sessionId)
  rejected(await s.close(sessionId),false,false)
  s.set({})
  assert.equal(ok(await s.ask({prompt:'after'})).closed,true)
  // Each prompt ran exactly once and no failure restarted the launcher.
  assert.deepEqual([s.count('run:hello'),s.count('run:kept'),s.count('run:after')],[3,1,1])
  single(s)
})

test('launcher failure at teardown is reported through the exit status',async t=>{
  for (const scenario of [{exitCode:1},{catalogCloseFails:true}]) {
    const s=await server(t,scenario)
    assert.equal(ok(await s.ask({})).closed,true)
    assert.equal(await s.stop(),1)
    assert.equal(s.count('cleanup'),1)
  }
})

test('keepSession returns an opaque ID for follow-ups that can change model and effort',async t=>{
  const s=await server(t)
  const first=ok(await s.ask({keepSession:true}))
  assert.match(first.sessionId,/^[0-9a-f-]{36}$/)
  assert.deepEqual(first,{sessionId:first.sessionId,model:s.a.value,effort:s.a.efforts[1],answer:'hello#1',closed:false,idleExpirySeconds:45})
  const followUp=ok(await s.ask({sessionId:first.sessionId,prompt:'more',model:s.b.value,effort:s.b.efforts[1]}))
  assert.deepEqual(followUp,{...first,model:s.b.value,effort:s.b.efforts[1],answer:'more#2'})
  assert.equal(ok(await s.ask({sessionId:first.sessionId,model:s.fixed.value,effort:undefined})).effort,null)
  // keepSession:false on a follow-up does not close the session, and the gateway's own ID is not accepted.
  assert.equal(ok(await s.ask({sessionId:first.sessionId,keepSession:false})).closed,false)
  rejected(await s.ask({sessionId:'remote-2'}),false,false)
  assert.equal(s.count('session'),0)
  assert.deepEqual(ok(await s.close(first.sessionId)),{sessionId:first.sessionId,closed:true})
  rejected(await s.close(first.sessionId),false,false)
  rejected(await s.ask({sessionId:first.sessionId}),false,false)
  assert.deepEqual([s.count('session_open:pinned'),s.count('session_open'),s.count('session'),s.count('set:model')],[1,0,1,3])
  single(s)
})

test('invalid, missing and foreign requests send nothing and keep the session',async t=>{
  const s=await server(t)
  for (const bad of [{public:false},{public:undefined},{effort:''},{model:undefined},{model:7},{cwd:'/'},{provider:'other'},{keepSession:'yes'},{prompt:' '},{sessionId:'sid'},{sessionId:''}]) rejected(await s.ask(bad),false,false)
  rejected(await s.close('sid'),false,false)
  rejected(await s.tool('close_session',{}),false,false)
  rejected(await s.tool('list_models',{prompt:'hello'}),false,false)
  rejected(await s.tool('agent_acp_run',{prompt:'hello'}),false,false)
  // Nothing above even started a launcher.
  assert.deepEqual(s.events(),[])
  const {sessionId}=ok(await s.ask({keepSession:true}))
  rejected(await s.ask({sessionId:'foreign'}),false,false)
  rejected(await s.close('foreign'),false,false)
  rejected(await s.ask({sessionId,public:false}),false,false)
  assert.equal(ok(await s.ask({sessionId})).answer,'hello#2')
  assert.equal(s.count('session'),0)
  single(s)
})

test('list_models reports live models and per-model efforts without a prompt',async t=>{
  const s=await server(t)
  const models=s.models.map(({value,name})=>({id:value,name}))
  const defaults={models,defaultModel:s.a.value,model:s.a.value,effort:s.a.efforts[0],efforts:s.a.efforts}
  assert.deepEqual(ok(await s.tool('list_models',{})),defaults)
  assert.deepEqual(ok(await s.tool('list_models',{model:s.a.value})),defaults)
  // The default catalog needs no session beyond the pinned one.
  assert.deepEqual(s.events(),['initialize','session_open:catalog','config','config'])
  assert.deepEqual(ok(await s.tool('list_models',{model:s.b.value})),{...defaults,model:s.b.value,effort:s.b.efforts[0],efforts:s.b.efforts})
  assert.deepEqual(ok(await s.tool('list_models',{model:s.fixed.value})),{...defaults,model:s.fixed.value,effort:null,efforts:[]})
  // Another model is inspected on its own session, which is closed again. The catalog keeps its defaults.
  assert.deepEqual([s.count('session_open'),s.count('set:model'),s.count('session')],[2,2,2])
  assert.equal('closed' in rejected(await s.tool('list_models',{model:'model-'+tag()}),false,undefined),false)
  assert.deepEqual(ok(await s.tool('list_models',{})),defaults)
  assert.equal(s.events().some(e=>e.startsWith('run')),false)
  assert.equal(s.count('session_open'),2)
  single(s)
})

test('grouped select options and a call without arguments are understood',async t=>{
  const s=await server(t,{grouped:true})
  const listed=ok(await s.send('tools/call',{name:'list_models'}))
  assert.deepEqual(listed.models,s.models.map(({value,name})=>({id:value,name})))
  assert.deepEqual([listed.model,listed.effort,listed.efforts],[s.a.value,s.a.efforts[0],s.a.efforts])
  assert.deepEqual(ok(await s.tool('list_models',{model:s.b.value})).efforts,s.b.efforts)
  // The second model and the last effort sit in the second group.
  assert.deepEqual(ok(await s.ask({model:s.b.value,effort:s.b.efforts[1]})),{model:s.b.value,effort:s.b.efforts[1],answer:'hello#1',closed:true})
  rejected(await s.send('tools/call',{name:'research'}),false,false)
  single(s)
})

test('model and effort must be advertised and read back exactly before any prompt',async t=>{
  const s=await server(t)
  const never=args=>s.ask({prompt:'never',...args})
  // An effort from another model, a missing effort, an effort for a fixed model and an unknown model are refused.
  rejected(await never({model:s.b.value}),false,true)
  rejected(await never({effort:undefined}),false,true)
  rejected(await never({effort:'e-'+tag()}),false,true)
  rejected(await never({model:s.fixed.value}),false,true)
  rejected(await never({model:'model-'+tag()}),false,true)
  assert.deepEqual(ok(await s.ask({model:s.b.value,effort:s.b.efforts[1]})),{model:s.b.value,effort:s.b.efforts[1],answer:'hello#1',closed:true})
  assert.deepEqual(ok(await s.ask({model:s.fixed.value,effort:undefined})),{model:s.fixed.value,effort:null,answer:'hello#1',closed:true})
  // A provider that keeps another model or effort than requested is never prompted.
  s.set({stickyModel:true})
  rejected(await never({model:s.b.value,effort:s.b.efforts[0]}),false,true)
  s.set({stickyEffort:true})
  rejected(await never({}),false,true)
  // A failure before any session exists makes no claim about closing.
  s.set({openFails:true})
  assert.equal('closed' in rejected(await never({}),false,undefined),false)
  assert.deepEqual([s.count('run:never'),s.count('run:hello'),s.count('session_open'),s.count('session')],[0,2,10,9])
  single(s)
})

test('a variable fan-out of overlapping sessions completes out of order on one launcher',async t=>{
  const s=await server(t)
  const n=5+Math.floor(Math.random()*4)
  const started=Date.now()
  // The first request gets the longest delay, so replies must arrive in reverse order.
  const delays=Array.from({length:n},(_,i)=>200+(n-1-i)*120)
  const ids=delays.map((delay,i)=>s.begin('research',{...s.base,prompt:'delay='+delay,...(i%2?{model:s.b.value,effort:s.b.efforts[i%4===1?0:1]}:{})}))
  await until(()=>s.count('wait')===n)
  // Every session was open and running before any finished, and discovery answers while they run.
  assert.deepEqual([s.count('session_open'),s.count('session')],[n,0])
  const listed=s.begin('list_models',{})
  const replies=await s.collect(n+1)
  assert.deepEqual(replies.map(r=>r.id),[listed,...ids.toReversed()])
  for (const [i,id] of ids.entries()) {
    const data=ok(replies.find(r=>r.id===id).result)
    assert.deepEqual(data,{model:i%2?s.b.value:s.a.value,effort:i%2?s.b.efforts[i%4===1?0:1]:s.a.efforts[1],answer:'delay='+delays[i]+'#1',closed:true})
  }
  assert.ok(Date.now()-started<delays.reduce((sum,d)=>sum+d,0),'requests were serialized')
  assert.equal(s.count('session'),n)
  single(s)
})

test('cancelling one request leaves an overlapping session untouched',async t=>{
  const s=await server(t)
  const kept=ok(await s.ask({keepSession:true})).sessionId
  const hung=s.begin('research',{...s.base,prompt:'hang',keepSession:true})
  const other=s.begin('research',{...s.base,prompt:'delay=300'})
  await until(()=>s.count('wait')>=4)
  s.cancel(hung)
  const [first,second]=await s.collect(2)
  assert.deepEqual([first.id,second.id],[hung,other])
  rejected(first.result,true,true)
  assert.equal(ok(second.result).answer,'delay=300#1')
  assert.equal(ok(await s.ask({sessionId:kept})).answer,'hello#2')
  assert.deepEqual([s.count('cancel'),s.count('run:hang'),s.count('run:delay=300')],[1,1,1])
  single(s)
})

test('only a second call on the same session is refused as busy',async t=>{
  const s=await server(t)
  const {sessionId}=ok(await s.ask({keepSession:true}))
  const slow=s.begin('research',{...s.base,sessionId,prompt:'delay=300'})
  await until(()=>s.count('run:delay=300'))
  rejected(await s.ask({sessionId,prompt:'never'}),false,false)
  rejected(await s.close(sessionId),false,false)
  // Another session is not blocked by the busy one.
  assert.equal(ok(await s.ask({prompt:'sibling'})).answer,'sibling#1')
  const [reply]=await s.collect(1)
  assert.equal(reply.id,slow)
  assert.equal(ok(reply.result).answer,'delay=300#2')
  // The refused calls neither closed nor consumed the session.
  assert.equal(ok(await s.ask({sessionId})).answer,'hello#3')
  assert.equal(s.count('run:never'),0)
  single(s)
})

test('a partial answer is an error with a labeled preview and no artifact path',async t=>{
  const s=await server(t)
  const {sessionId}=ok(await s.ask({keepSession:true}))
  for (const truncated of ['omitted','degraded','artifact','stopped']) {
    s.set({truncated})
    const result=await s.ask({keepSession:truncated==='omitted'})
    const {error,...rest}=rejected(result,true,true)
    assert.deepEqual(rest,{truncated:true,preview:'part',model:s.a.value,effort:s.a.efforts[1],promptSent:true,closed:true})
    assert.doesNotMatch(JSON.stringify(result),/private|\.txt|Artifact|"answer"/)
  }
  s.set({})
  // The sibling session and the launcher are unaffected.
  assert.equal(ok(await s.ask({sessionId})).answer,'hello#2')
  assert.equal(s.count('run:hello'),6)
  single(s)
})

test('a kept session is pinned against the gateway idle discard, and only kept sessions are',async t=>{
  // The mock gateway discards unpinned sessions idle for 150 ms, well inside the adapter's advertised expiry.
  const s=await server(t,{gcMs:150},{idleMs:1500})
  const {sessionId}=ok(await s.ask({keepSession:true}))
  await sleep(400)
  assert.equal(ok(await s.ask({sessionId})).answer,'hello#2')
  assert.equal(ok(await s.ask({prompt:'one-shot'})).closed,true)
  assert.equal(ok(await s.close(sessionId)).closed,true)
  assert.deepEqual([s.count('session_open:pinned'),s.count('session_open'),s.count('session')],[1,1,2])
  single(s)
})

test('idle sessions expire, then the idle launcher retires and a later call starts a new one',async t=>{
  const s=await server(t,{},{idleMs:600})
  const {sessionId,idleExpirySeconds}=ok(await s.ask({keepSession:true}))
  assert.equal(idleExpirySeconds,0.6)
  await sleep(350)
  // A valid follow-up restarts the clock from its reply.
  assert.equal(ok(await s.ask({sessionId})).answer,'hello#2')
  await sleep(350)
  assert.equal(s.count('session'),0)
  // Wrong IDs and rejected requests leave the running clock alone.
  rejected(await s.ask({sessionId:'foreign'}),false,false)
  rejected(await s.ask({sessionId,public:false}),false,false)
  await sleep(450)
  assert.deepEqual([s.count('session'),s.count('session:catalog'),s.count('cleanup')],[1,0,0])
  // The stale ID is not revived, and nothing reaches the gateway.
  rejected(await s.ask({sessionId}),false,false)
  rejected(await s.close(sessionId),false,false)
  assert.equal(s.count('run:hello'),2)
  // With no session left the launcher retires cleanly after the same idle time.
  await until(()=>s.count('cleanup')===1)
  assert.deepEqual([s.count('initialize'),s.count('session:catalog')],[1,1])
  assert.equal(ok(await s.ask({})).closed,true)
  assert.deepEqual([s.count('initialize'),s.count('session_open:catalog')],[2,2])
  assert.equal(await s.stop(),0)
})

// These three need no timing: the mock decides the order of events, not a delay.
test('cancellation ends a request whose wait the gateway never answers',async t=>{
  const s=await server(t)
  const id=s.begin('research',{...s.base,prompt:'stall',keepSession:true})
  await until(()=>s.count('wait'))
  s.cancel(id)
  const [reply]=await s.collect(1)
  assert.equal(reply.id,id)
  rejected(reply.result,true,true)
  assert.deepEqual([s.count('run:stall'),s.count('cancel'),s.count('session')],[1,1,1])
  single(s)
})

test('a task that completes exactly when it is cancelled still closes the kept session',async t=>{
  const s=await server(t)
  const id=s.begin('research',{...s.base,prompt:'late',keepSession:true})
  await until(()=>s.count('wait'))
  s.cancel(id)
  const [reply]=await s.collect(1)
  assert.equal(reply.id,id)
  assert.equal('answer' in rejected(reply.result,true,true),false)
  assert.deepEqual([s.count('run:late'),s.count('cancel'),s.count('session')],[1,1,1])
  single(s)
})

test('a cancel that arrives before the run is acknowledged is sent again and nothing is awaited',async t=>{
  const s=await server(t)
  const id=s.begin('research',{...s.base,prompt:'cancel-during-run'})
  await until(()=>s.count('run:cancel-during-run'))
  s.cancel(id)
  const [reply]=await s.collect(1)
  assert.equal(reply.id,id)
  rejected(reply.result,true,true)
  assert.deepEqual([s.count('cancel'),s.count('wait'),s.count('session')],[2,0,1])
  single(s)
})

test('a prompt over the gateway limit is refused before any launcher or session is touched',async t=>{
  const s=await server(t)
  // 500,001 two-byte characters are under the limit by length but over it in UTF-8 bytes.
  const tooLong=['x'.repeat(1000001),'é'.repeat(500001)]
  for (const prompt of tooLong) assert.match(rejected(await s.ask({prompt}),false,false).error,/1000000 UTF-8 bytes/)
  assert.deepEqual(s.events(),[])
  const {sessionId}=ok(await s.ask({keepSession:true}))
  for (const prompt of tooLong) rejected(await s.ask({sessionId,prompt}),false,false)
  // Exactly the limit in multi-byte characters is accepted, and the kept session is intact.
  const exact='é'.repeat(500000)
  assert.equal(ok(await s.ask({sessionId,prompt:exact})).answer,exact+'#2')
  assert.deepEqual([s.count('session_open:pinned'),s.count('session_open'),s.count('session')],[1,0,0])
  assert.equal(s.events().filter(e=>e.startsWith('run:')).length,2)
  single(s)
})

test('shutdown is bounded when the gateway never finishes starting',async t=>{
  const s=await server(t,{stallInit:true},{controlMs:200})
  s.begin('research',s.base)
  await until(()=>s.count('initialize'))
  const started=Date.now()
  assert.equal(await s.stop(),1)
  // The launcher still got its stdin EOF and cleaned up, and no second launcher was started.
  assert.ok(Date.now()-started<3000)
  assert.deepEqual([s.count('initialize'),s.count('cleanup')],[1,1])
})

test('shutdown is bounded when an idle retirement is already waiting on the catalog close',async t=>{
  const s=await server(t,{},{idleMs:300,controlMs:200})
  assert.equal(ok(await s.ask({})).closed,true)
  s.set({muteControl:true})
  await until(()=>s.count('session')===2)
  const started=Date.now()
  assert.equal(await s.stop(),1)
  assert.ok(Date.now()-started<3000)
  assert.deepEqual([s.count('initialize'),s.count('cleanup')],[1,1])
})

test('a worker close lost in the background fails the exit status even when the launcher exits cleanly',async t=>{
  // EOF arrives while a finished request is still waiting for its session close receipt.
  const racing=await server(t,{holdClose:true},{controlMs:200})
  racing.begin('research',racing.base)
  await until(()=>racing.count('session')===1)
  assert.equal(await racing.stop(),1)
  assert.deepEqual([racing.count('run:hello'),racing.count('session:catalog'),racing.count('cleanup')],[1,1,1])
  // An idle expiry whose close is refused has no caller to tell.
  const idle=await server(t,{},{idleMs:300})
  ok(await idle.ask({keepSession:true}))
  idle.set({closeFails:true})
  await until(()=>idle.count('session')===1)
  idle.set({})
  assert.equal(await idle.stop(),1)
  assert.deepEqual([idle.count('session:catalog'),idle.count('cleanup')],[1,1])
})

test('a session close refused during shutdown fails the exit status even if it settles before the cancel',async t=>{
  // EOF during a wait. The request's own close is answered before the cancel acknowledgement, so shutdown never sees it pending.
  for (const [closeFails,status] of [[true,1],[false,0]]) {
    const s=await server(t)
    s.begin('research',{...s.base,prompt:'hang'})
    await until(()=>s.count('run:hang'))
    s.set({closeFails,cancelAfterClose:true})
    assert.equal(await s.stop(),status)
    // The catalog close succeeded and the launcher exited cleanly either way.
    assert.deepEqual([s.count('cancel'),s.count('session'),s.count('session:catalog'),s.count('cleanup')],[1,1,1,1])
  }
})

test('a session that opens after EOF is closed at once and never configured',async t=>{
  for (const [closeFails,status] of [[false,0],[true,1]]) {
    const s=await server(t,{holdOpen:true,stallConfig:true,closeFails})
    s.begin('research',s.base)
    await until(()=>s.count('session_open'))
    s.process.stdin.end()
    // Shutdown has begun before the gateway hands over the new session.
    await sleep(100)
    s.set({holdOpen:true,stallConfig:true,closeFails,releaseOpen:true})
    assert.equal(await s.stop(),status)
    assert.deepEqual([s.count('config'),s.count('run:hello'),s.count('session'),s.count('session:catalog'),s.count('cleanup')],[0,0,1,1,1])
  }
})

test('an open still unanswered at shutdown fails the exit status within the control budget',async t=>{
  const s=await server(t,{holdOpen:true},{controlMs:200})
  s.begin('research',s.base)
  await until(()=>s.count('session_open'))
  const started=Date.now()
  assert.equal(await s.stop(),1)
  assert.ok(Date.now()-started<3000)
  // The catalog close was acknowledged and the launcher exited cleanly, yet the lost open is reported.
  assert.deepEqual([s.count('session'),s.count('session:catalog'),s.count('cleanup')],[0,1,1])
})

test('EOF and SIGTERM together run one shutdown',async t=>{
  const s=await server(t,{slowExitMs:300})
  await s.ask({keepSession:true})
  s.process.kill('SIGTERM')
  s.process.kill('SIGTERM')
  assert.equal(await s.stop(),0)
  assert.deepEqual([s.count('session'),s.count('session:catalog'),s.count('cleanup')],[1,1,1])
})

test('a gateway that ignores cancel and close cannot hold up shutdown or launcher cleanup',async t=>{
  const s=await server(t,{},{controlMs:200})
  await s.ask({keepSession:true})
  s.begin('research',{...s.base,prompt:'hang'})
  await until(()=>s.count('run:hang'))
  s.set({muteControl:true})
  const started=Date.now()
  // Unacknowledged closes are reported, and the launcher still got its stdin EOF and cleaned up.
  assert.equal(await s.stop(),1)
  assert.ok(Date.now()-started<3000)
  assert.deepEqual([s.count('cancel'),s.count('session'),s.count('cleanup')],[1,3,1])
})

test('a wrong-session result fails closed, and a crashed launcher loses its sessions without a repeat prompt',async t=>{
  const s=await server(t,{wrongSession:true})
  rejected(await s.ask({prompt:'once',keepSession:true}),true,true)
  s.set({})
  const {sessionId}=ok(await s.ask({keepSession:true}))
  s.set({crashOnRun:true})
  rejected(await s.ask({prompt:'crash'}),true,false)
  s.set({})
  // The kept session died with the launcher. Its ID is rejected and the next call starts a fresh launcher.
  rejected(await s.ask({sessionId}),false,false)
  assert.equal(ok(await s.ask({prompt:'fresh'})).answer,'fresh#1')
  assert.deepEqual([s.count('run:once'),s.count('run:crash'),s.count('initialize')],[1,1,2])
  // The earlier crash is still reported at shutdown.
  assert.equal(await s.stop(),1)
})

test('closing the connection closes every kept session and the launcher',async t=>{
  const s=await server(t)
  await s.ask({keepSession:true})
  await s.ask({keepSession:true,model:s.b.value,effort:s.b.efforts[0]})
  assert.equal(await s.stop(),0)
  assert.deepEqual([s.count('session'),s.count('session:catalog'),s.count('cleanup')],[2,1,1])
  assert.equal(s.count('initialize'),1)
})
