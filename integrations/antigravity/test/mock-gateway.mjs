// Fake gateway launcher backend: no network. argv[2] is a directory holding scenario.json and the events log.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const dir=process.argv[2]
const sid='sid-'+process.pid
let thought_level='low', model='gemini-4-neon', runs=0, ticks=0, open=false, cancelled=false, s={}
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params}=JSON.parse(line)
  if (id===undefined) continue
  const file=join(dir,'scenario.json')
  s=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{}
  const a=params.arguments
  const name=params.name?.replace('agent_acp_','')
  appendFileSync(join(dir,'events'),(name==='run'?'run:'+a.prompt:name||method)+'\n')
  let data={}
  const mine=()=>open && a.sessionId===sid
  switch (name) {
    case 'session':
      if (s.closeFails || !mine()) { data={ok:false}; break }
      open=false
      // Same payload as the real gateway's session close.
      data=s.noOk?{closed:sid}:{ok:true,closed:s.wrongReceipt?'other':sid}
      break
    case 'session_open':
      if (s.openFails) { data={ok:false}; break }
      if (s.badModel) model='wrong'
      open=true
      data={sessionId:sid}
      break
    case 'config':
      if (!mine()) { data={ok:false}; break }
      if (a.configId==='thought_level' && a.value!=='xhigh') thought_level=a.value
      data={configOptions:[{id:'model',currentValue:model},{id:'thought_level',currentValue:thought_level}]}
      break
    case 'run':
      if (s.crashOnRun) process.exit(1)
      data=mine()?{taskId:'task'+ ++runs}:{ok:false}
      break
    case 'cancel': cancelled=true; break
    case 'wait':
      if (cancelled) data={tasks:[{taskId:a.taskIds[0],sessionId:sid,status:'cancelled'}]}
      else if (s.hang || (!s.lateMs && ++ticks%2===1)) { await new Promise(r=>setTimeout(r,30)); data={reason:'heartbeat'} }
      else {
        // lateMs: the task completes while a cancel is already queued behind this wait.
        if (s.lateMs) await new Promise(r=>setTimeout(r,s.lateMs))
        data={tasks:[{taskId:a.taskIds[0],sessionId:s.wrongSession?'other':sid,status:'completed',outcome:{result:{text:'answer'+runs}}}]}
      }
      break
  }
  const result=s.textOnly?{content:[{type:'text',text:JSON.stringify(data)}]}:{structuredContent:data}
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
}
// Stdin EOF: the real launcher reaps its workers here before exiting.
if (s.slowExitMs) await new Promise(r=>setTimeout(r,s.slowExitMs))
appendFileSync(join(dir,'events'),'cleanup\n')
process.exit(s.exitCode ?? 0)
