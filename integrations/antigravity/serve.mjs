// MCP stdio adapter exposing public-only Google agy Neon research through a sibling gateway launcher.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { userInfo } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const launch = fileURLToPath(new URL('./launch', import.meta.url))
const model = 'gemini-4-neon'
const efforts = ['low','medium','high','xhigh']
const sessionId = {type:'string', minLength:1}
const tools = [
  {name:'neon_research', description:'Send self-contained public research to Google agy Neon and wait for the answer. Require explicit authorization for public content only. Never include private work, credentials, workspace or conversation context. One call is the whole job by default: the server closes its own session and returns {model, effort, answer, closed:true}. Pass keepSession:true to get a sessionId for follow-ups. A kept session stays open until neon_close or until it has been idle for 45 seconds after a reply (idleExpirySeconds), then its ID is rejected. Errors report promptSent and closed. If an error carries an answer, use it and do not resend the prompt.',
   inputSchema:{type:'object', additionalProperties:false, required:['prompt','effort','public'], properties:{
    prompt:{type:'string',minLength:1}, effort:{type:'string',enum:efforts}, public:{type:'boolean',enum:[true]},
    keepSession:{type:'boolean',description:'Keep the new session open for follow-ups within 45 idle seconds. Default false. Ignored with sessionId.'},
    sessionId:{...sessionId,description:'Unexpired session returned by an earlier keepSession:true call on this connection.'}}}},
  {name:'neon_close',description:'Close a session kept with keepSession:true before its 45-second idle expiry. Not needed after a default neon_research call. Returns {sessionId, closed:true}.',
   inputSchema:{type:'object',additionalProperties:false,required:['sessionId'],properties:{sessionId}}}
]
const serverInfo = {name:'railyard-neon',version:'1.1.0'}
// The launcher reaps its workers after stdin EOF and may need most of this before a forced kill.
const exitMs = 20000
// Kept sessions are closed here, before the gateway silently discards them at 60 idle seconds.
const idleMs = 45000
const sessions = new Set()
const pending = new Map()
let child, seq=0, active, stopping=false, idle
function send(stream,body) {
  stream.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n')
}
function rpc(method,params) {
  if (!child) return Promise.reject()
  const id=++seq
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{pending.delete(id); reject()},45000)
    pending.set(id, msg=>{
      clearTimeout(timer)
      pending.delete(id)
      if (!msg?.result || msg.result.isError) reject()
      else resolve(msg.result)
    })
    send(child.stdin,{id,method,params})
  })
}
async function start() {
  // HOME comes from the OS account database; nothing from the caller's environment reaches the launcher.
  child=spawn(launch,[],{cwd:'/',env:{HOME:userInfo().homedir,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},stdio:['pipe','pipe','ignore']})
  const backend=child
  const fail=()=>{
    if (child!==backend) return
    child=undefined
    sessions.clear()
    for (const finish of pending.values()) finish()
    if (backend.exitCode===null && !backend.signalCode) backend.kill()
  }
  child.once('error',fail)
  child.stdin.on('error',fail)
  child.once('exit',fail)
  createInterface({input:child.stdout}).on('line',line=>{
    try {
      if (child!==backend) return
      const msg=JSON.parse(line)
      if (msg.method==='ping') send(child.stdin,{id:msg.id,result:{}})
      else if (!msg.method) pending.get(msg.id)?.(msg)
    } catch { fail() }
  })
  try {
    await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:serverInfo})
  } catch { fail(); throw Error() }
  send(child.stdin,{method:'notifications/initialized'})
}
async function call(name,args) {
  const result=await rpc('tools/call',{name:'agent_acp_'+name,arguments:args})
  const data=result.structuredContent ?? JSON.parse(result.content[0].text)
  if (!data || data.ok===false) throw Error()
  return data
}
// Ends the launcher on stdin EOF and waits for its own cleanup. True only for a normal exit.
async function stopBackend() {
  const backend=child
  child=undefined
  sessions.clear()
  for (const finish of pending.values()) finish()
  if (!backend) return false
  if (backend.exitCode===null && !backend.signalCode) {
    const timer=setTimeout(()=>backend.kill('SIGKILL'),exitMs)
    backend.stdin.end()
    await once(backend,'exit')
    clearTimeout(timer)
  }
  return backend.exitCode===0
}
// Closed means the gateway acknowledged this exact session and the launcher then exited normally.
async function close(sessionId) {
  const acknowledged=await call('session',{action:'close',sessionId}).then(ack=>ack.ok===true && ack.closed===sessionId,()=>false)
  // The isolated gateway has a single agy stream per launcher, so it is torn down either way.
  return await stopBackend() && acknowledged
}
async function expire() {
  const [sessionId]=sessions
  if (active || stopping || !sessionId) return
  active={}
  try { await close(sessionId) } finally { active=undefined }
}
async function research({name,arguments:a},job) {
  const tool=tools.find(t=>t.name===name)
  if (!tool || !a || Object.keys(a).some(k=>!Object.hasOwn(tool.inputSchema.properties,k))) throw Error()
  let {sessionId,prompt,effort,keepSession}=a
  if (Object.hasOwn(a,'sessionId') && !sessions.has(sessionId)) throw Error()
  if (name==='neon_close') {
    if (!sessionId) throw Error()
    clearTimeout(idle)
    return await close(sessionId) ? {sessionId,closed:true}
      : {error:'Neon session close was not verified. The gateway was torn down.',sessionId,promptSent:false,closed:false}
  }
  if (a.public!==true || typeof prompt!=='string' || !prompt.trim() || !efforts.includes(effort)) throw Error()
  if (keepSession!==undefined && typeof keepSession!=='boolean') throw Error()
  if (!sessionId && sessions.size) throw Error()
  const keep=Boolean(sessionId || keepSession)
  job.started=true
  clearTimeout(idle)
  if (!child) await start()
  if (!sessionId) {
    const opened=await call('session_open',{provider:'agy',cwd:'/public',permissionPolicy:'read_only',thoughtCapture:'none'})
    sessionId=opened.sessionId
    if (!sessionId || typeof sessionId!=='string') throw Error()
    sessions.add(sessionId)
  }
  job.sessionId=sessionId
  const config=async(action='list',settings={})=>(await call('config',{sessionId,action,...settings})).configOptions
  let options=await config()
  const current=id=>options.find(o=>o.id===id)?.currentValue
  if (current('model')!==model) throw Error()
  if (current('thought_level')!==effort) {
    await config('set',{configId:'thought_level',value:effort})
    options=await config()
  }
  if (current('model')!==model || current('thought_level')!==effort || stopping || job.cancelled) throw Error()
  job.sent=true
  const {taskId}=await call('run',{sessionId,prompt,waitMs:0})
  if (!taskId) throw Error()
  for (let i=0;i<12 && !job.cancelled && !stopping;i++) {
    const result=await call('wait',{taskIds:[taskId],timeoutMs:20000})
    // A cancellation that raced a completed task must not hand back a kept session.
    if (job.cancelled || stopping) throw Error()
    if (result.reason==='heartbeat') continue
    const task=result.tasks.find(t=>t.taskId===taskId)
    const answer=task?.outcome?.result?.text
    if (task?.sessionId!==sessionId || task.status!=='completed' || typeof answer!=='string' || !answer.trim()) throw Error()
    if (keep) return {sessionId,model,effort,answer,closed:false,idleExpirySeconds:idleMs/1000}
    return await close(sessionId) ? {model,effort,answer,closed:true}
      : {error:'Neon answered but the session close was not verified. The gateway was torn down. Use this answer and do not resend the prompt.',model,effort,answer,promptSent:true,closed:false}
  }
  throw Error()
}
async function cancel(job) {
  job.cancelled=true
  if (job.sessionId) await call('cancel',{sessionId:job.sessionId}).catch(()=>{})
}
async function shutdown() {
  if (stopping) return
  stopping=true
  clearTimeout(idle)
  setTimeout(()=>process.exit(),exitMs+5000).unref()
  if (active) await cancel(active)
  await Promise.allSettled([...sessions].map(close))
  await stopBackend()
  process.exit()
}
async function dispatch({id,method,params}) {
  // Clients that only read one of structuredContent or text get identical fields either way.
  const reply=(data,isError)=>send(process.stdout,{id,result:{...(isError && {isError}),structuredContent:data,content:[{type:'text',text:JSON.stringify(data)}]}})
  if (id===undefined) {
    if (method==='notifications/cancelled' && active && active.id===params?.requestId) await cancel(active)
    return
  }
  if (method==='initialize') return send(process.stdout,{id,result:{protocolVersion:['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params?.protocolVersion)?params.protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo,instructions:'Use neon_research for eligible self-contained public research with explicit effort and public:true. Never send secrets or private context. One call returns the answer and closes its own session. Use keepSession:true only for planned follow-ups, then neon_close.'}})
  if (method==='ping') return send(process.stdout,{id,result:{}})
  if (method==='tools/list') return send(process.stdout,{id,result:{tools}})
  if (method!=='tools/call') return send(process.stdout,{id,error:{code:-32601,message:'Unknown method'}})
  if (active || stopping) return reply({error:'Neon is busy. Nothing was sent.',promptSent:false,closed:false},true)
  active={id}
  try {
    const data=await research(params,active)
    reply(data,'error' in data)
  } catch {
    const {started,sessionId,sent}=active
    if (!started) reply({error:'Neon request rejected before anything was sent. Check public declaration, effort and sessionId. Any kept session is unchanged.',promptSent:false,closed:false},true)
    else if (!sessionId) {
      // No session existed, so there is no close status to report.
      if (!stopping) await stopBackend()
      reply({error:'Neon gateway failed before a session was created. Nothing was sent.',promptSent:false},true)
    } else {
      if (!active.cancelled) await cancel(active)
      const closed=!stopping && await close(sessionId)
      reply({error:'Neon failed or was cancelled '+(sent?'after the prompt was sent. Do not resend the same prompt blindly.':'before the prompt was sent.')+' The gateway was torn down'+(closed?' and the session is closed.':' but the session close was not verified.'),promptSent:Boolean(sent),closed},true)
    }
  } finally {
    // Only a request that used the session restarts its idle clock. Rejected requests leave it running.
    if (active.started && sessions.size && !stopping) idle=setTimeout(expire,idleMs)
    active=undefined
  }
}
process.on('SIGTERM',shutdown)
process.on('SIGINT',shutdown)
process.stdout.on('error',shutdown)
createInterface({input:process.stdin}).on('line',line=>{
  try { const msg=JSON.parse(line); if (msg) void dispatch(msg) }
  catch { send(process.stdout,{id:null,error:{code:-32700,message:'Invalid JSON'}}) }
}).on('close',shutdown)
