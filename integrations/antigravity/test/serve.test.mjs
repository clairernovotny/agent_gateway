import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here=fileURLToPath(new URL('.',import.meta.url))

// Installs serve.mjs beside a sibling ./launch that runs the mock gateway, as in the real layout.
async function server(t,scenario={},idleMs) {
  const dir=mkdtempSync(join(tmpdir(),'neon-adapter-'))
  const source=readFileSync(join(here,'..','serve.mjs'),'utf8')
  assert.match(source,/const idleMs = 45000\n/)
  // Only the test copy gets a short idle expiry.
  writeFileSync(join(dir,'serve.mjs'),idleMs?source.replace('const idleMs = 45000','const idleMs = '+idleMs):source)
  writeFileSync(join(dir,'launch'),'#!/bin/sh\nexec "'+process.execPath+'" "'+join(here,'mock-gateway.mjs')+'" "'+dir+'"\n')
  chmodSync(join(dir,'launch'),0o755)
  const set=s=>writeFileSync(join(dir,'scenario.json'),JSON.stringify(s))
  set(scenario)
  // A hostile caller environment must not redirect the launcher.
  const p=spawn(process.execPath,[join(dir,'serve.mjs')],{env:{...process.env,HOME:'/nonexistent',NEON_LAUNCH:'/bin/false'},stdio:['pipe','pipe','inherit']})
  const output=createInterface({input:p.stdout})[Symbol.asyncIterator]()
  let id=0
  const write=body=>p.stdin.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n')
  const raw=async()=>JSON.parse((await output.next()).value)
  const read=async()=>{ const msg=await raw(); assert.equal(msg.id,id); return msg.result }
  const send=(method,params={})=>{ write({id:++id,method,params}); return read() }
  const events=()=>existsSync(join(dir,'events'))?readFileSync(join(dir,'events'),'utf8').trim().split('\n'):[]
  const count=name=>events().filter(e=>e===name).length
  const stop=async()=>{ if (p.exitCode===null) { p.stdin.end(); await new Promise(r=>p.once('exit',r)) } }
  t.after(async()=>{ await stop(); rmSync(dir,{recursive:true,force:true}) })
  assert.ok((await send('initialize')).instructions)
  const tool=(name,args)=>send('tools/call',{name,arguments:args})
  const ask=args=>tool('neon_research',{effort:'medium',public:true,prompt:'hello',...args})
  return {send,write,raw,ask,set,events,count,stop,nextId:()=>++id,close:sessionId=>tool('neon_close',{sessionId})}
}
// Every result must carry identical fields in structuredContent and in the JSON text.
function fields(result) {
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent)
  return result.structuredContent
}
function rejected(result,promptSent,closed) {
  assert.equal(result.isError,true)
  const data=fields(result)
  assert.equal(data.promptSent,promptSent)
  assert.equal(data.closed,closed)
}

test('one call answers and closes its own session',async t=>{
  const s=await server(t)
  assert.deepEqual((await s.send('tools/list')).tools.map(v=>v.name),['neon_research','neon_close'])
  const result=await s.ask({effort:'high'})
  assert.equal(result.isError,undefined)
  assert.deepEqual(fields(result),{model:'gemini-4-neon',effort:'high',answer:'answer1',closed:true})
  assert.deepEqual(s.events(),['initialize','session_open','config','config','config','run:hello','wait','wait','session','cleanup'])
  // The worker is gone, so a second single request gets a fresh backend.
  assert.equal(fields(await s.ask({prompt:'again'})).closed,true)
  assert.equal(s.count('initialize'),2)
  assert.equal(s.count('session'),2)
})

test('text-only gateway replies work and close waits for slow launcher cleanup',async t=>{
  const s=await server(t,{textOnly:true,slowExitMs:400})
  assert.deepEqual(fields(await s.ask({})),{model:'gemini-4-neon',effort:'medium',answer:'answer1',closed:true})
  assert.equal(s.events().at(-1),'cleanup')
})

test('an unverified close is an error that keeps the answer and never replays the prompt',async t=>{
  const s=await server(t)
  for (const scenario of [{closeFails:true},{wrongReceipt:true},{noOk:true},{exitCode:1}]) {
    s.set(scenario)
    const result=await s.ask({})
    rejected(result,true,false)
    const {error,...rest}=fields(result)
    assert.deepEqual(rest,{model:'gemini-4-neon',effort:'medium',answer:'answer1',promptSent:true,closed:false})
  }
  // Each launcher was still torn down gracefully and each prompt ran exactly once.
  assert.deepEqual([s.count('run:hello'),s.count('session'),s.count('cleanup')],[4,4,4])
  s.set({})
  const {sessionId}=fields(await s.ask({keepSession:true,prompt:'kept'}))
  s.set({wrongReceipt:true})
  const closing=await s.close(sessionId)
  rejected(closing,false,false)
  assert.equal(fields(closing).sessionId,sessionId)
  rejected(await s.close(sessionId),false,false)
  assert.deepEqual([s.count('run:kept'),s.count('session'),s.count('cleanup')],[1,5,5])
})

test('keepSession returns a structured ID for follow-up until explicit close',async t=>{
  const s=await server(t)
  const first=fields(await s.ask({keepSession:true}))
  assert.match(first.sessionId,/^sid-/)
  assert.deepEqual(first,{sessionId:first.sessionId,model:'gemini-4-neon',effort:'medium',answer:'answer1',closed:false,idleExpirySeconds:45})
  rejected(await s.ask({}),false,false)
  rejected(await s.ask({keepSession:true}),false,false)
  const followUp=fields(await s.ask({sessionId:first.sessionId,prompt:'more',effort:'high'}))
  assert.deepEqual(followUp,{...first,effort:'high',answer:'answer2'})
  // keepSession:false on a follow-up does not close the session.
  assert.equal(fields(await s.ask({sessionId:first.sessionId,keepSession:false})).closed,false)
  assert.equal(s.count('session'),0)
  assert.deepEqual(fields(await s.close(first.sessionId)),{sessionId:first.sessionId,closed:true})
  rejected(await s.close(first.sessionId),false,false)
  assert.deepEqual([s.count('initialize'),s.count('session_open'),s.count('session')],[1,1,1])
  assert.equal(fields(await s.ask({})).closed,true)
})

test('invalid, missing and foreign requests send nothing and keep the session',async t=>{
  const s=await server(t)
  for (const bad of [{public:false},{public:undefined},{effort:'auto'},{cwd:'/'},{keepSession:'yes'},{prompt:' '},{sessionId:'sid'},{sessionId:''}]) rejected(await s.ask(bad),false,false)
  rejected(await s.close('sid'),false,false)
  rejected(await s.send('tools/call',{name:'neon_close',arguments:{}}),false,false)
  rejected(await s.send('tools/call',{name:'other',arguments:{}}),false,false)
  assert.deepEqual(s.events(),[])
  const {sessionId}=fields(await s.ask({keepSession:true}))
  rejected(await s.ask({sessionId:'foreign'}),false,false)
  rejected(await s.close('foreign'),false,false)
  rejected(await s.ask({sessionId,effort:'auto'}),false,false)
  assert.equal(fields(await s.ask({sessionId})).answer,'answer2')
  assert.equal(s.count('session'),0)
})

test('unverified effort or model closes the session before any prompt',async t=>{
  const s=await server(t)
  const {sessionId}=fields(await s.ask({keepSession:true}))
  rejected(await s.ask({sessionId,effort:'xhigh',prompt:'never'}),false,true)
  rejected(await s.ask({sessionId}),false,false)
  s.set({badModel:true})
  rejected(await s.ask({prompt:'never'}),false,true)
  assert.equal(s.count('run:never'),0)
  assert.deepEqual([s.count('initialize'),s.count('session')],[2,2])
  // A failure before any session exists makes no claim about closing.
  s.set({openFails:true})
  const early=await s.ask({prompt:'never'})
  rejected(early,false,undefined)
  assert.equal('closed' in fields(early),false)
  assert.deepEqual([s.count('run:never'),s.count('session'),s.count('cleanup')],[0,2,3])
})

test('cancellation stops the run, closes the session and reports the prompt as sent',async t=>{
  const s=await server(t,{hang:true})
  const id=s.nextId()
  s.nextId()
  s.write({id,method:'tools/call',params:{name:'neon_research',arguments:{effort:'low',public:true,prompt:'slow',keepSession:true}}})
  while (!s.count('wait')) await new Promise(r=>setTimeout(r,20))
  // A second call while busy is refused without touching the running one.
  s.write({id:id+1,method:'tools/call',params:{name:'neon_research',arguments:{effort:'low',public:true,prompt:'second'}}})
  s.write({method:'notifications/cancelled',params:{requestId:id}})
  const byId=Object.fromEntries([await s.raw(),await s.raw()].map(m=>[m.id,m.result]))
  rejected(byId[id+1],false,false)
  rejected(byId[id],true,true)
  s.set({})
  const next=fields(await s.ask({prompt:'fresh'}))
  assert.equal(next.closed,true)
  assert.deepEqual([s.count('cancel'),s.count('run:slow'),s.count('run:second'),s.count('run:fresh'),s.count('cleanup')],[1,1,0,1,2])
})

test('wrong-session results and a crashed gateway fail closed without a repeat prompt',async t=>{
  const s=await server(t,{wrongSession:true})
  rejected(await s.ask({prompt:'once',keepSession:true}),true,true)
  s.set({crashOnRun:true})
  rejected(await s.ask({prompt:'crash'}),true,false)
  s.set({})
  assert.equal(fields(await s.ask({prompt:'ok'})).answer,'answer1')
  assert.deepEqual([s.count('run:once'),s.count('run:crash'),s.count('initialize')],[1,1,3])
})

test('a kept session expires when idle and rejected requests do not postpone it',async t=>{
  const s=await server(t,{},600)
  const sleep=ms=>new Promise(r=>setTimeout(r,ms))
  const {sessionId,idleExpirySeconds}=fields(await s.ask({keepSession:true}))
  assert.equal(idleExpirySeconds,0.6)
  await sleep(350)
  // A valid follow-up restarts the clock from its reply.
  assert.equal(fields(await s.ask({sessionId})).answer,'answer2')
  await sleep(350)
  assert.equal(s.count('session'),0)
  // Wrong IDs and rejected requests leave the running clock alone.
  rejected(await s.ask({sessionId:'foreign'}),false,false)
  rejected(await s.ask({sessionId,effort:'auto'}),false,false)
  await sleep(500)
  assert.deepEqual([s.count('session'),s.count('cleanup')],[1,1])
  // The stale ID is not revived, and nothing reaches a gateway.
  rejected(await s.ask({sessionId}),false,false)
  rejected(await s.close(sessionId),false,false)
  assert.deepEqual([s.count('initialize'),s.count('run:hello')],[1,2])
  assert.equal(fields(await s.ask({})).closed,true)
})

test('cancellation racing a completed task closes the kept session',async t=>{
  const s=await server(t,{lateMs:300})
  const id=s.nextId()
  s.write({id,method:'tools/call',params:{name:'neon_research',arguments:{effort:'low',public:true,prompt:'late',keepSession:true}}})
  while (!s.count('wait')) await new Promise(r=>setTimeout(r,20))
  s.write({method:'notifications/cancelled',params:{requestId:id}})
  const reply=await s.raw()
  assert.equal(reply.id,id)
  rejected(reply.result,true,true)
  assert.deepEqual([s.count('run:late'),s.count('session'),s.count('cleanup')],[1,1,1])
})

test('closing the connection closes a kept session',async t=>{
  const s=await server(t)
  await s.ask({keepSession:true})
  await s.stop()
  assert.deepEqual([s.count('session'),s.count('cleanup')],[1,1])
})
