// MCP stdio adapter exposing public-only Antigravity research. All sessions share one isolated sibling launcher.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { userInfo } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const launch = fileURLToPath(new URL('./launch', import.meta.url))
const sessionId = {type:'string', minLength:1}
const tools = [
  {name:'list_models', description:'List the models Antigravity offers right now. Sends no prompt. Returns {models:[{id,name}], defaultModel, model, effort, efforts}: the current effort and the effort IDs supported by the default model, or by the model you pass. effort is null and efforts is empty for a model with a fixed effort.',
   inputSchema:{type:'object',additionalProperties:false,properties:{model:{type:'string',minLength:1,description:'Model ID from models to describe instead of the default.'}}}},
  {name:'research', description:'Send self-contained public research to an Antigravity model and wait for the answer. Require explicit authorization for public content only. Never include private work, credentials, workspace or conversation context. model must be an ID from list_models. effort must be one of that model\'s efforts, and must be omitted when it has none. Both are verified before the prompt is sent, and every success reports the actual model and effort. One call is the whole job by default: the server closes its own session and returns {model, effort, answer, closed:true}. Pass keepSession:true to get a sessionId for follow-ups. A kept session stays open until close_session or until it has been idle for 45 seconds after a reply (idleExpirySeconds), then its ID is rejected. Calls on different sessions run concurrently. Errors report promptSent and closed. An error with an answer is complete: use it and do not resend. An error with truncated:true carries only an incomplete preview.',
   inputSchema:{type:'object', additionalProperties:false, required:['prompt','model','public'], properties:{
    prompt:{type:'string',minLength:1}, model:{type:'string',minLength:1}, effort:{type:'string',minLength:1}, public:{type:'boolean',enum:[true]},
    keepSession:{type:'boolean',description:'Keep the new session open for follow-ups within 45 idle seconds. Default false. Ignored with sessionId.'},
    sessionId:{...sessionId,description:'Unexpired session returned by an earlier keepSession:true call on this connection.'}}}},
  {name:'close_session',description:'Close a session kept with keepSession:true before its 45-second idle expiry. Not needed after a default research call. Returns {sessionId, closed:true}.',
   inputSchema:{type:'object',additionalProperties:false,required:['sessionId'],properties:{sessionId}}}
]
const serverInfo = {name:'antigravity',version:'1.2.0'}
// The launcher reaps its workers after stdin EOF and may need most of this before a forced kill.
const exitMs = 20000
// Kept sessions are closed here, before the gateway discards them at 60 idle seconds. The launcher retires after the same idle time with no sessions.
const idleMs = 45000
// During shutdown each cancel or close gets this long, so a silent gateway cannot use up the launcher's cleanup time.
const controlMs = 2000
// The gateway refuses larger prompts. Checking here keeps an oversized one from opening or touching any session.
const maxPromptBytes = 1000000
const openArgs = {provider:'agy',cwd:'/public',permissionPolicy:'read_only',thoughtCapture:'none'}
const sessions = new Map() // local opaque ID -> session
const jobs = new Map() // MCP request ID -> job
const closing = new Set() // session closes still awaiting their receipt
let backend, retiring, retireTimer, stopping=false, dirty=false
// An error whose message is safe and useful to show the caller.
class Refusal extends Error {}

function send(stream,body) {
  stream.write(JSON.stringify({jsonrpc:'2.0',...body})+'\n')
}
function rpc(b,method,params) {
  if (b.dead) return Promise.reject()
  const id=++b.seq
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{b.pending.delete(id); reject()},stopping?controlMs:45000)
    b.pending.set(id, msg=>{
      clearTimeout(timer)
      b.pending.delete(id)
      if (!msg?.result || msg.result.isError) reject()
      else resolve(msg.result)
    })
    send(b.child.stdin,{id,method,params})
  })
}
async function call(b,name,args) {
  const result=await rpc(b,'tools/call',{name:'agent_acp_'+name,arguments:args})
  const data=result.structuredContent ?? JSON.parse(result.content[0].text)
  if (!data || data.ok===false) throw Error()
  return data
}
function drop(s) {
  clearTimeout(s.idle)
  sessions.delete(s.id)
}
// Marks a launcher unusable, rejects its calls in flight and forgets its sessions.
function abandon(b) {
  b.dead=true
  if (backend===b) backend=undefined
  for (const s of sessions.values()) if (s.backend===b) drop(s)
  for (const finish of b.pending.values()) finish()
}
function start() {
  // HOME comes from the OS account database; nothing from the caller's environment reaches the launcher.
  const child=spawn(launch,[],{cwd:'/',env:{HOME:userInfo().homedir,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},stdio:['pipe','pipe','ignore']})
  const b={child,pending:new Map(),seq:0}
  const fail=()=>{
    if (b.dead) return
    dirty=true
    abandon(b)
    if (child.exitCode===null && !child.signalCode) child.kill()
  }
  child.once('error',fail)
  child.stdin.on('error',fail)
  child.once('exit',fail)
  createInterface({input:child.stdout}).on('line',line=>{
    try {
      const msg=JSON.parse(line)
      if (msg.method==='ping') send(child.stdin,{id:msg.id,result:{}})
      else if (!msg.method) b.pending.get(msg.id)?.(msg)
    } catch { fail() }
  })
  b.ready=(async()=>{
    await rpc(b,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:serverInfo})
    send(child.stdin,{method:'notifications/initialized'})
    // One pinned session that never receives a prompt keeps the gateway's worker alive between requests and serves the default catalog.
    b.catalog=(await call(b,'session_open',{...openArgs,pinned:true})).sessionId
    if (!b.catalog || typeof b.catalog!=='string') throw Error()
  })()
  b.ready.catch(fail)
  return b
}
// Every request shares one launcher. Concurrent first requests wait on the same startup.
async function ensure() {
  await retiring
  if (stopping) throw Error()
  backend ??= start()
  const b=backend
  await b.ready
  return b
}
// Closed means the gateway acknowledged exactly this session.
const closeRemote=(b,id)=>call(b,'session',{action:'close',sessionId:id}).then(ack=>ack.ok===true && ack.closed===id,()=>false)
// Resolves false when a control step takes too long, so teardown always leaves the launcher its cleanup time.
const within=p=>Promise.race([p,new Promise(resolve=>setTimeout(resolve,controlMs,false))])
function close(s) {
  drop(s)
  // The session is forgotten at once, so shutdown follows the pending receipt here instead.
  const receipt=closeRemote(s.backend,s.remoteId).then(closed=>{
    // A close that fails during shutdown may settle before shutdown looks at the pending ones.
    if (!closed && stopping) dirty=true
    closing.delete(receipt)
    return closed
  })
  closing.add(receipt)
  return receipt
}
// Closes the catalog session, ends the launcher on stdin EOF and waits for its own cleanup. True only for an acknowledged close and a normal exit.
async function retire() {
  clearTimeout(retireTimer)
  const b=backend
  if (!b) return
  backend=undefined
  let done
  retiring=new Promise(resolve=>{ done=resolve })
  const acknowledged=await within(b.ready.then(()=>closeRemote(b,b.catalog),()=>false))
  abandon(b)
  if (b.child.exitCode===null && !b.child.signalCode) {
    const timer=setTimeout(()=>b.child.kill('SIGKILL'),exitMs)
    b.child.stdin.end()
    await once(b.child,'exit')
    clearTimeout(timer)
  }
  if (!acknowledged || b.child.exitCode!==0) dirty=true
  done()
}
// Starts the retirement clock once nothing is running and no session is kept.
function settle() {
  clearTimeout(retireTimer)
  if (backend && !jobs.size && !sessions.size && !stopping) retireTimer=setTimeout(retire,idleMs)
}
async function expire(s) {
  if (s.job || stopping || !sessions.has(s.id)) return
  // Nobody is waiting for this result, so a failed close is reported through the exit status.
  if (!await close(s)) dirty=true
  settle()
}
async function open(job,kept) {
  const b=await ensure()
  if (stopping || job.cancelled) throw Error()
  // A kept session is pinned so the gateway's own idle discard cannot end it before the advertised expiry. The adapter always closes it.
  const remoteId=(await call(b,'session_open',{...openArgs,...(kept && {pinned:true})})).sessionId
  if (!remoteId || typeof remoteId!=='string') throw Error()
  const s={id:randomUUID(),backend:b,remoteId,kept,job}
  sessions.set(s.id,s)
  job.session=s
  // A session that arrives after shutdown or cancellation began is closed by the failure path without being configured.
  if (stopping || job.cancelled) throw Error()
  return s
}
// Takes the per-session lock for a caller-supplied ID. Only a second call on the same session is refused.
function claim(a,job) {
  const s=sessions.get(a.sessionId)
  if (!s?.kept) throw new Refusal('Unknown, closed or expired sessionId. Nothing was sent.')
  if (s.job) throw new Refusal('That session is busy with another call. Nothing was sent and the session is unchanged.')
  clearTimeout(s.idle)
  s.job=job
  job.session=s
  return s
}
const list=async(b,id)=>(await call(b,'config',{sessionId:id,action:'list'})).configOptions
const option=(options,id)=>options.find(o=>o.id===id)
// Select options arrive flat or as {group,name,options} groups.
const choices=o=>(o?.options ?? []).flatMap(v=>Array.isArray(v.options)?v.options:[v])
const values=o=>choices(o).map(v=>v.value)
const unknownModel=()=>new Refusal('That model is not offered by Antigravity. Call list_models for the current IDs.')
// Selects a model on a session's own configuration and reads it back exactly.
async function selectModel(s,model) {
  let options=await list(s.backend,s.remoteId)
  if (!values(option(options,'model')).includes(model)) throw unknownModel()
  if (option(options,'model').currentValue!==model) {
    await call(s.backend,'config',{sessionId:s.remoteId,action:'set',configId:'model',value:model})
    options=await list(s.backend,s.remoteId)
  }
  if (option(options,'model')?.currentValue!==model) throw new Refusal('Antigravity did not confirm the requested model.')
  return options
}
function describe(options) {
  const efforts=values(option(options,'thought_level'))
  return {model:option(options,'model').currentValue,effort:efforts.length?option(options,'thought_level').currentValue:null,efforts}
}
// A result the caller can use even though its session close was not acknowledged.
const finish=async(s,data,promptSent,closed={})=>await close(s) ? {...data,...closed}
  : {error:'Antigravity answered but did not acknowledge the session close. This result is complete. Do not resend.',...data,promptSent,closed:false}
const handlers = {
  async list_models(a,job) {
    job.started=true
    const b=await ensure()
    const catalog=await list(b,b.catalog)
    const models=choices(option(catalog,'model')).map(({value,name})=>({id:value,name}))
    if (!models.length) throw Error()
    const defaultModel=option(catalog,'model').currentValue
    if (a.model===undefined || a.model===defaultModel) return {models,defaultModel,...describe(catalog)}
    if (!models.some(m=>m.id===a.model)) throw unknownModel()
    // The catalog session keeps its defaults. Another model is inspected on a session of its own.
    const s=await open(job,false)
    return finish(s,{models,defaultModel,...describe(await selectModel(s,a.model))},false)
  },
  async research(a,job) {
    const {prompt,keepSession}=a
    if (a.public!==true || typeof prompt!=='string' || !prompt.trim() || typeof a.model!=='string' || !a.model) throw Error()
    if ((a.effort!==undefined && (typeof a.effort!=='string' || !a.effort)) || (keepSession!==undefined && typeof keepSession!=='boolean')) throw Error()
    if (Buffer.byteLength(prompt)>maxPromptBytes) throw new Refusal('The prompt is larger than '+maxPromptBytes+' UTF-8 bytes. Nothing was sent and any kept session is unchanged.')
    const s=Object.hasOwn(a,'sessionId') ? claim(a,job) : undefined
    job.started=true
    const {backend:b,remoteId}=s ?? await open(job,Boolean(keepSession))
    const live=job.session
    let options=await selectModel(live,a.model)
    const efforts=values(option(options,'thought_level'))
    if (efforts.length) {
      if (a.effort===undefined) throw new Refusal('This model needs an effort. Call list_models with the model for its current effort IDs.')
      if (!efforts.includes(a.effort)) throw new Refusal('That effort is not offered for this model. Call list_models with the model for its current effort IDs.')
      if (option(options,'thought_level').currentValue!==a.effort) {
        await call(b,'config',{sessionId:remoteId,action:'set',configId:'thought_level',value:a.effort})
        options=await list(b,remoteId)
      }
    } else if (a.effort!==undefined) throw new Refusal('This model has a fixed effort. Omit effort.')
    const {model,effort}=describe(options)
    if (model!==a.model || effort!==(a.effort ?? null)) throw new Refusal('Antigravity did not confirm the requested model and effort.')
    if (stopping || job.cancelled) throw Error()
    job.sent=true
    const {taskId}=await call(b,'run',{sessionId:remoteId,prompt,waitMs:0})
    if (!taskId) throw Error()
    job.running=true
    if (stopping || job.cancelled) throw Error()
    for (let i=0;i<12;i++) {
      // Cancellation ends this wait at once, whatever the gateway answers and whenever.
      const result=await Promise.race([call(b,'wait',{taskIds:[taskId],timeoutMs:20000}),job.aborted])
      // A cancellation that raced a completed task must not hand back a kept session.
      if (job.cancelled || stopping) throw Error()
      if (result.reason==='heartbeat') continue
      const task=result.tasks.find(t=>t.taskId===taskId)
      const out=task?.outcome?.result, answer=out?.text
      if (task?.sessionId!==remoteId || task.status!=='completed' || typeof answer!=='string') throw Error()
      // The gateway caps inline text and then delivers only a head. A head is never an answer.
      if (out.omittedBytes>0 || out.resultDegraded || out.artifact || out.textArtifact || ['max_tokens','max_turn_requests'].includes(out.stopReason)) {
        job.partial={truncated:true,preview:answer,model,effort}
        throw new Refusal('Antigravity returned only part of the answer. The preview is incomplete and the rest is not available.')
      }
      if (!answer.trim() || (out.stopReason!==undefined && out.stopReason!=='end_turn')) throw Error()
      if (live.kept) return {sessionId:live.id,model,effort,answer,closed:false,idleExpirySeconds:idleMs/1000}
      return finish(live,{model,effort,answer},true,{closed:true})
    }
    throw Error()
  },
  async close_session(a,job) {
    const s=claim(a,job)
    return await close(s) ? {sessionId:s.id,closed:true}
      : {error:'Antigravity did not acknowledge the session close. The session ID is no longer usable.',sessionId:s.id,promptSent:false,closed:false}
  }
}
const cancelRemote=s=>call(s.backend,'cancel',{sessionId:s.remoteId}).catch(()=>{})
// Cancels one request on its own session. Other sessions are untouched.
async function cancel(job) {
  job.cancelled=true
  job.abort()
  // A cancel that reaches the gateway before the task exists stops nothing, so the failure path sends it again.
  job.stopped=job.running
  if (job.session) await cancelRemote(job.session)
}
// EOF, a signal and a broken pipe can all ask for shutdown. They share one run of it.
let stopped
let drained
const shutdown=()=>stopped ??= stop()
async function stop() {
  stopping=true
  setTimeout(()=>process.exit(1),3*controlMs+exitMs+1000).unref()
  // Each request closes its own session once cancelled. One still running after this, such as a pending open, is reported through the exit status.
  const requests=jobs.size ? new Promise(resolve=>{ drained=resolve }) : true
  void Promise.allSettled([...jobs.values()].map(cancel))
  if (!await within(requests)) dirty=true
  for (const s of [...sessions.values()]) void close(s)
  // Includes closes that were already in flight when shutdown began.
  const closed=await within(Promise.all(closing).then(receipts=>!receipts.includes(false)))
  await retiring
  await retire()
  // A launcher that crashed or failed its teardown, or an unacknowledged close, is reported through the exit status.
  process.exit(dirty || !closed ? 1 : 0)
}
async function dispatch({id,method,params}) {
  // Clients that only read one of structuredContent or text get identical fields either way.
  const reply=(data,isError)=>send(process.stdout,{id,result:{...(isError && {isError}),structuredContent:data,content:[{type:'text',text:JSON.stringify(data)}]}})
  if (id===undefined) {
    const job=method==='notifications/cancelled' && jobs.get(params?.requestId)
    if (job) await cancel(job)
    return
  }
  if (method==='initialize') return send(process.stdout,{id,result:{protocolVersion:['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(params?.protocolVersion)?params.protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo,instructions:'Use list_models to see current Antigravity models and efforts, then research with public:true for eligible self-contained public research. Never send secrets or private context. One research call returns the answer and closes its own session. Use keepSession:true only for planned follow-ups, then close_session.'}})
  if (method==='ping') return send(process.stdout,{id,result:{}})
  if (method==='tools/list') return send(process.stdout,{id,result:{tools}})
  if (method!=='tools/call') return send(process.stdout,{id,error:{code:-32601,message:'Unknown method'}})
  if (stopping || jobs.has(id)) return reply({error:'Antigravity is shutting down or the request ID is already in use. Nothing was sent.',promptSent:false,closed:false},true)
  const job={}
  job.aborted=new Promise((_,reject)=>{ job.abort=reject })
  job.aborted.catch(()=>{})
  jobs.set(id,job)
  clearTimeout(retireTimer)
  try {
    const tool=tools.find(t=>t.name===params?.name), a=params?.arguments ?? {}
    if (!tool || !a || typeof a!=='object' || Object.keys(a).some(k=>!Object.hasOwn(tool.inputSchema.properties,k))) throw Error()
    if (a.model!==undefined && (typeof a.model!=='string' || !a.model)) throw Error()
    const data=await handlers[tool.name](a,job)
    reply(data,'error' in data)
  } catch (e) {
    const said=e instanceof Refusal && e.message, s=job.session
    if (!job.started) reply({error:said || 'Antigravity request rejected before anything was sent. Check public declaration, model, effort and sessionId. Any kept session is unchanged.',promptSent:false,closed:false},true)
    // No session existed, so there is no close status to report.
    else if (!s) reply({error:said || 'Antigravity gateway failed before a session was created. Nothing was sent.',promptSent:false},true)
    else {
      if (job.sent && !job.stopped) await cancelRemote(s)
      // Shutdown closes the sessions it finds. One opened after that is still closed here.
      const closed=sessions.has(s.id) && await close(s)
      reply({error:(said || 'Antigravity failed or was cancelled.')+(job.sent?' The prompt was sent. Do not resend it blindly.':' The prompt was not sent.')+(closed?' The session is closed.':' The session close was not acknowledged.'),...job.partial,promptSent:Boolean(job.sent),closed},true)
    }
  } finally {
    jobs.delete(id)
    if (!jobs.size) drained?.(true)
    const s=job.session
    if (s) s.job=undefined
    // Only a request that used the session restarts its idle clock. Rejected requests leave it running.
    if (s && sessions.has(s.id) && !stopping) s.idle=setTimeout(()=>expire(s),idleMs)
    settle()
  }
}
process.on('SIGTERM',shutdown)
process.on('SIGINT',shutdown)
process.stdout.on('error',shutdown)
createInterface({input:process.stdin}).on('line',line=>{
  try { const msg=JSON.parse(line); if (msg) void dispatch(msg) }
  catch { send(process.stdout,{id:null,error:{code:-32700,message:'Invalid JSON'}}) }
}).on('close',shutdown)
