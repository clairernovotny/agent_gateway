import fs from 'node:fs'
import os from 'node:os'
import {spawn} from 'node:child_process'
import net from 'node:net'
import crypto from 'node:crypto'
import readline from 'node:readline'
import assert from 'node:assert/strict'
assert.ok(Object.keys(os.networkInterfaces()).every(x=>x==='lo'))
const send=x=>process.stdout.write(JSON.stringify(x)+'\n')
const d='/tmp/demo'
fs.mkdirSync(d,{mode:0o700})
const env={HOME:d,PATH:'/usr/bin:/bin:/usr/local/bin',TMPDIR:d,ACP_GATEWAY_SOCKET:d+'/control',ACP_GATEWAY_STATE:d+'/state.json',ACP_GATEWAY_PROVIDERS:d+'/providers.json',ACP_GATEWAY_AGENT_AUTO_UPDATE:'0',ACP_GATEWAY_AGENT_UPDATE_NOTIFICATIONS:'0',ACP_GATEWAY_DISABLE_DYNAMIC_PROVIDERS:'1',ACP_GATEWAY_CONTROL_TOKEN:crypto.randomBytes(32).toString('hex'),ACP_GATEWAY_ROOT_ID:'demo',ACP_GATEWAY_THOUGHT_CAPTURE:'none',ACP_GATEWAY_GC_INTERVAL_MS:'2000'}
for (const k of ['TASK','INBOX','RESULT','SESSION'])env['ACP_GATEWAY_'+k+'_RETENTION_MS']='60000'
fs.writeFileSync(env.ACP_GATEWAY_PROVIDERS,JSON.stringify({version:1,providers:{agy:{command:process.execPath,args:['/fixture/lane.mjs'],permissionPolicy:'ask'}},disabled:['codex','grok','claude']}),{mode:0o600})
let stream
const server=net.createServer(c=>{
 if(stream){c.destroy();return}
 stream=c
 readline.createInterface({input:c}).on('line',l=>send({acp:JSON.parse(l)}))
})
server.listen(d+'/stdio')
const child=spawn(process.execPath,['/release/src/index.js'],{env,stdio:['pipe','pipe','inherit']})
child.on('exit',c=>process.exit(c??1))
readline.createInterface({input:child.stdout}).on('line',l=>send({mcp:JSON.parse(l)}))
const host=readline.createInterface({input:process.stdin})
host.on('line',l=>{
 const v=JSON.parse(l)
 if (v.mcp) child.stdin.write(JSON.stringify(v.mcp)+'\n')
 if (v.acp) stream.write(JSON.stringify(v.acp)+'\n')
})
// Success comes only from the Gateway's own exit status. A Gateway still running after 5 s is stopped and reported as failed.
host.on('close',()=>{child.stdin.end();stream?.end();server.close();setTimeout(()=>{child.kill('SIGKILL');process.exit(1)},5000).unref()})
send({ready:process.version,net:Object.keys(os.networkInterfaces())})
