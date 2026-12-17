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
  const st=sessions.get(a?.sessionId) ?? [...sessions.values()].find(v=>v.task===a?.taskIds?.[0])
  const efforts=()=>s.models.find(m=>m.value===st.model).efforts
  let data={ok:false}
  switch (name) {
    case undefined: log(method); data={}; break
    case 'session_open':
      log(a.pinned?'session_open:pinned':'session_open')
      if (s.openFails && !a.pinned) break
      data={sessionId:'remote-'+ ++opened}
      sessions.set(data.sessionId,{id:data.sessionId,pinned:a.pinned,model:s.models[0].value,effort:s.models[0].efforts[0],runs:0,ticks:0})
      break
    case 'session':
      log(st?.pinned?'session:pinned':'session')
      if (!st || a.action!=='close' || (st.pinned?s.catalogCloseFails:s.closeFails)) break
      sessions.delete(st.id)
      // Same payload as the real gateway's session close.
      data=s.noOk && !st.pinned?{closed:st.id}:{ok:true,closed:s.wrongReceipt && !st.pinned?'other':st.id}
      break
    case 'config':
      if (!st) break
      if (a.action==='set') {
        log(st.pinned?'catalog-mutated':'set:'+a.configId)
        const model=s.models.find(m=>m.value===a.value)
        if (a.configId==='model' && model && !s.stickyModel) { st.model=model.value; st.effort=model.efforts[0] }
        if (a.configId==='thought_level' && efforts().includes(a.value) && !s.stickyEffort) st.effort=a.value
      } else log('config')
      // Same option shape as the live provider. A fixed model advertises no thought_level at all.
      data={configOptions:[
        {id:'model',type:'select',currentValue:st.model,options:s.models.map(({value,name})=>({value,name}))},
        ...(efforts().length?[{id:'thought_level',type:'select',currentValue:st.effort,options:efforts().map(value=>({value,name:value.toUpperCase()}))}]:[])]}
      break
    case 'run':
      log('run:'+a.prompt)
      if (s.crashOnRun) process.exit(1)
      if (!st || st.pinned) break
      st.prompt=a.prompt
      st.task='task-'+st.id+'-'+ ++st.runs
      data={taskId:st.task}
      break
    case 'cancel': log('cancel'); if (st) { st.cancelled=true; data={ok:true} } break
    case 'wait': {
      log('wait')
      if (!st) break
      const delay=/^delay=(\d+)/.exec(st.prompt)?.[1] ?? s.lateMs
      if (st.cancelled) data={tasks:[{taskId:st.task,sessionId:st.id,status:'cancelled'}]}
      else if (st.prompt==='hang' || (!delay && ++st.ticks%2===1)) { await sleep(30); data={reason:'heartbeat'} }
      else {
        // A delay completes the task even if a cancel is already queued behind this wait.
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
