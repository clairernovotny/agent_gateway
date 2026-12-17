// Fake gateway launcher backend: no network. argv[2] is a directory holding scenario.json and the events log.
// One process serves many sessions concurrently, like the real gateway. Models and efforts come from the scenario.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const dir=process.argv[2]
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
const log=event=>appendFileSync(join(dir,'events'),event+'\n')
const scenario=()=>{ const file=join(dir,'scenario.json'); return existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{} }
const sessions=new Map()
let opened=0
async function handle({id,method,params}) {
  const s=scenario(), a=params.arguments, name=params.name?.replace('agent_acp_','')
  let st=sessions.get(a?.sessionId) ?? [...sessions.values()].find(v=>v.task===a?.taskIds?.[0])
  // Like the real gateway, an idle session that is not pinned is discarded.
  if (st && !st.pinned && s.gcMs && Date.now()-st.last>s.gcMs) { sessions.delete(st.id); st=undefined }
  if (st) st.last=Date.now()
  const efforts=()=>s.models.find(m=>m.value===st.model).efforts
  // The live provider sends select options flat or grouped.
  const select=options=>s.grouped?[{group:'g1',name:'Group',options:options.slice(0,1)},{group:'g2',name:'Other',options:options.slice(1)}]:options
  // A silent gateway: control calls get no reply at all.
  if (s.muteControl && ['cancel','session'].includes(name)) return log(name)
  // stallInit: the gateway never finishes starting. holdClose: a worker session close is never answered.
  if (s.stallInit && method==='initialize') return log(method)
  if (s.holdClose && name==='session' && !st?.catalog) return log(name)
  // stallConfig: a worker session's config call is never answered.
  if (s.stallConfig && name==='config' && !st?.catalog) return log(name)
  let data={ok:false}
  switch (name) {
    case undefined: log(method); data={}; break
    case 'session_open': {
      // The adapter opens its catalog session first, before any other.
      const catalog=opened===0
      log(catalog?'session_open:catalog':a.pinned?'session_open:pinned':'session_open')
      if (s.openFails && !catalog) break
      // holdOpen: the worker session is created only once the test releases it.
      if (s.holdOpen && !catalog) while (!scenario().releaseOpen) await sleep(10)
      data={sessionId:'remote-'+ ++opened}
      const made={id:data.sessionId,catalog,pinned:a.pinned,last:Date.now(),model:s.models[0].value,effort:s.models[0].efforts[0],runs:0,ticks:0}
      made.whenCancelled=new Promise(resolve=>{ made.signal=resolve })
      made.whenCloseAnswered=new Promise(resolve=>{ made.closeAnswered=resolve })
      sessions.set(made.id,made)
      break
    }
    case 'session':
      log(st?.catalog?'session:catalog':'session')
      if (!st || a.action!=='close' || (st.catalog?s.catalogCloseFails:s.closeFails)) break
      sessions.delete(st.id)
      // Same payload as the real gateway's session close.
      data=s.noOk && !st.catalog?{closed:st.id}:{ok:true,closed:s.wrongReceipt && !st.catalog?'other':st.id}
      break
    case 'config':
      if (!st) break
      if (a.action==='set') {
        log(st.catalog?'catalog-mutated':'set:'+a.configId)
        const model=s.models.find(m=>m.value===a.value)
        if (a.configId==='model' && model && !s.stickyModel) { st.model=model.value; st.effort=model.efforts[0] }
        if (a.configId==='thought_level' && efforts().includes(a.value) && !s.stickyEffort) st.effort=a.value
      } else log('config')
      // Same option shape as the live provider. A fixed model advertises no thought_level at all.
      data={configOptions:[
        {id:'model',type:'select',currentValue:st.model,options:select(s.models.map(({value,name})=>({value,name})))},
        ...(efforts().length?[{id:'thought_level',type:'select',currentValue:st.effort,options:select(efforts().map(value=>({value,name:value.toUpperCase()})))}]:[])]}
      break
    case 'run':
      log('run:'+a.prompt)
      if (s.crashOnRun) process.exit(1)
      if (!st || st.catalog) break
      // This run is acknowledged only after a cancel has already arrived, which therefore stopped nothing.
      if (a.prompt==='cancel-during-run') await st.whenCancelled
      st.prompt=a.prompt
      st.task='task-'+st.id+'-'+ ++st.runs
      data={taskId:st.task}
      break
    case 'cancel':
      log('cancel')
      if (!st) break
      st.cancelled=Boolean(st.task)
      st.signal()
      // cancelAfterClose: the cancel is acknowledged only after this session's close has been answered.
      if (s.cancelAfterClose) await st.whenCloseAnswered
      data={ok:true}
      break
    case 'wait': {
      log('wait')
      if (!st) break
      // stall: this wait is never answered. late: the task completes at the very moment the cancel arrives.
      if (st.prompt==='stall') return
      if (st.prompt==='late') await st.whenCancelled
      const delay=/^delay=(\d+)/.exec(st.prompt)?.[1]
      if (st.cancelled && st.prompt!=='late') data={tasks:[{taskId:st.task,sessionId:st.id,status:'cancelled'}]}
      else if (st.prompt==='hang' || (!delay && ++st.ticks%2===1)) { await sleep(30); data={reason:'heartbeat'} }
      else {
        if (delay) await sleep(Number(delay))
        const partial={
          omitted:{text:'part',totalBytes:70000,omittedBytes:4464,textArtifact:{path:'/private/state/final.txt',bytes:70000,complete:true}},
          degraded:{text:'part',resultDegraded:true},
          artifact:{text:'part',artifact:{path:'/private/state/overflow.txt',bytes:70000}},
          stopped:{text:'part',stopReason:'max_tokens'}}[s.truncated]
        const result={text:st.prompt+'#'+st.runs,transcriptBytes:9,artifact:null,stopReason:'end_turn',...partial}
        data={tasks:[{taskId:st.task,sessionId:s.wrongSession?'other':st.id,status:'completed',outcome:{result}}]}
      }
      break
    }
  }
  const result=s.textOnly?{content:[{type:'text',text:JSON.stringify(data)}]}:{structuredContent:data}
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  if (name==='session') st?.closeAnswered()
}
createInterface({input:process.stdin}).on('line',line=>{
  const msg=JSON.parse(line)
  if (msg.id!==undefined) void handle(msg)
}).on('close',async()=>{
  // Stdin EOF: the real launcher reaps its workers here before exiting.
  const s=scenario()
  if (s.slowExitMs) await sleep(s.slowExitMs)
  log('cleanup')
  process.exit(s.exitCode ?? 0)
})
