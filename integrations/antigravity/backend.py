import os, threading, subprocess as sp, socket, socketserver, select, time, json, sys, tempfile, secrets
from pathlib import Path
root=Path(__file__).absolute().parent
pins=json.loads((root/'pins.json').read_text())
installed=json.loads((root/'install.json').read_text())
import signal, shutil, hashlib, atexit
# The protocol and policy checks below are asserts, which python -O would remove.
if not __debug__:sys.exit('Refusing to run with Python optimizations enabled')
os.umask(0o077)
live=Path(tempfile.mkdtemp(dir='/private/tmp',prefix='antigravity-mcp-'))
atexit.register(shutil.rmtree,live,ignore_errors=True)
lane=live/'lane'
worker=live/'worker'
broker=live/'controller'
A=installed['agy']
allow={'aicode.googleapis.com','oauth2.googleapis.com','daily-cloudcode-pa.googleapis.com','cloudcode-pa.googleapis.com','www.googleapis.com','openidconnect.googleapis.com'}
# TLS remains end-to-end between the signed client and its Google endpoints.
class Endpoints(socketserver.BaseRequestHandler):
 def handle(self):
  p=self.request
  p.settimeout(5)
  req=b''
  while len(req)<4096 and b'\r\n\r\n' not in req:
   chunk=p.recv(1024)
   if not chunk:return
   req+=chunk
  parts=req.split(b'\r\n')[0].split()
  if len(parts)!=3 or parts[0]!=b'CONNECT':return
  target=parts[1].decode('ascii')
  if target not in {name+':443' for name in allow}:
   p.sendall(b'HTTP/1.1 403 Forbidden\r\n\r\n')
   return
  with socket.create_connection((target[:-4],443),timeout=5) as x:
   p.sendall(b'HTTP/1.1 200 Connection Established\r\n\r\n')
   while True:
    ready=select.select([p,x],[],[],30)[0]
    if not ready:return
    for src in ready:
     blob=src.recv(65536)
     if not blob:return
     (x if src is p else p).sendall(blob)
class Server(socketserver.ThreadingTCPServer):
 daemon_threads=True
 def handle_error(self,*args):pass
gate=Server(('127.0.0.1',0),Endpoints)
port=gate.server_address[1]
threading.Thread(target=gate.serve_forever,daemon=True).start()
home=os.environ['HOME']
# Sandbox profile string literals cannot safely carry these characters.
if any(c in s for s in (home,A,str(live)) for c in '"\\\n'):sys.exit('Unsupported character in HOME or worker path')
profile=(root/'official.sb').read_text().replace('@LIVE@',str(live)).replace('@HOME@',home).replace('@AGY@',A)+f'\n(allow network-outbound (remote ip "localhost:{port}"))\n'
env={'HOME':home,'PATH':'/usr/bin:/bin','TMPDIR':str(worker/'tmp'),'AGY_CLI_DISABLE_AUTO_UPDATE':'true','NO_COLOR':'1','GODEBUG':'netdns=go','HTTPS_PROXY':f'http://127.0.0.1:{port}','NO_PROXY':'127.0.0.1,localhost'}
agent=['/usr/bin/sandbox-exec','-p',profile,A]
lane.mkdir()
for sub in ['logs','tmp','home/.gemini/config','home/.gemini/antigravity-cli']:
 (worker/sub).mkdir(parents=True)
settings=worker/'home/.gemini/antigravity-cli/settings.json'
plug=worker/'home/.gemini/config/config.json'
denies=['command(*)','read_file(*)','write_file(*)','read_url(*)','execute_url(*)','download_url(*)','mcp(*)']
settings.write_text(json.dumps({'toolPermission':'strict','permissions':{'deny':denies}}))
plug.write_text(json.dumps({'plugins':{'swarm':{'enabled':False}}}))
def digest(p):
 with open(p,'rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
if digest(A)!=pins['agy']['sha256'] or digest(root/'vmlinux')!=pins['kernel']['sha256']:sys.exit('Re-review changed worker or kernel')
img=pins['container']['image']
bin=installed['container']
assert json.loads(sp.check_output([bin,'image','inspect',img],timeout=10))[0]['id']==pins['container']['image_id']
name='antigravity-mcp-'+secrets.token_hex(6)
args=[bin,'run','--name',name,'--rm','--interactive','--init','--kernel',str(root/'vmlinux'),'--network','none','--no-dns','--read-only','--tmpfs','/tmp:size=96M,mode=1777','--user',f'{os.getuid()}:{os.getgid()}','--volume',str(root/'release')+':/release:ro','--volume',str(root/'vm')+':/fixture:ro','--volume',str(lane)+':/public:ro','--entrypoint','/usr/local/bin/node',img,'/fixture/control.mjs']
cli=agent+['acp','--sandbox','--include-default-customizations=false','--disable-telemetry','--log-file',str(worker/'logs/agy.log'),'--gemini-dir',str(worker/'home/.gemini'),'--app-data-dir','antigravity-cli']
def start(argv,env):
 return sp.Popen(argv,stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.DEVNULL,cwd=lane,env=env,bufsize=0)
def send(out,v):
 data=(json.dumps(v,separators=(',',':'))+'\n').encode()
 while data:data=data[out.write(data):]
def quit(*_):raise SystemExit(0)
# Model and thought_level values the worker advertised for each open native session, refreshed from its own replies.
offered={}
asked={}
def advertised(options):
 found={}
 for o in options or []:
  if o.get('id') in ('model','thought_level') and o.get('type')=='select':
   # Select options are either flat or grouped under {group,name,options}.
   found[o['id']]={x['value'] for g in o['options'] for x in (g['options'] if 'options' in g else [g])}
 return found
signal.signal(signal.SIGTERM,quit)
signal.signal(signal.SIGINT,quit)
m=w=None
partial={}
try:
 m=start(args,os.environ)
 w=start(cli,env)
 while True:
  ready=select.select([sys.stdin.buffer.raw,m.stdout,w.stdout],[],[],180)[0]
  if not ready:break
  for inp in ready:
   # Read what is available and keep partial frames per stream, so a child stalled mid-frame cannot block adapter EOF.
   chunk=os.read(inp.fileno(),65536)
   if not chunk:quit()
   *frames,rest=(partial.get(inp,b'')+chunk).split(b'\n')
   if len(rest)>8000000:sys.exit('Oversized frame')
   partial[inp]=rest
   for line in frames:
    if not line.strip():continue
    v=json.loads(line)
    if inp==sys.stdin.buffer.raw:
     if v.get('method')=='tools/call':
      a=v['params']['arguments']
      method=v['params']['name']
      assert method in ['agent_acp_session_open','agent_acp_config','agent_acp_run','agent_acp_wait','agent_acp_cancel','agent_acp_session']
      if method=='agent_acp_session_open':
       assert a['cwd']=='/public' and a['provider']=='agy' and a['permissionPolicy']=='read_only'
       assert not(a.get('mcpServers') or a.get('additionalDirectories'))
      if method=='agent_acp_session':assert a['action']=='close'
     else:assert v.get('method') in ('initialize','notifications/initialized','notifications/cancelled','tools/list','ping')
     send(m.stdin,{'mcp':v})
    elif inp==w.stdout:
     if v.get('method')=='session/update' and v['params']['update'].get('sessionUpdate') in ('tool_call','tool_call_update'):sys.exit('Unexpected worker tool')
     if 'method' not in v and v.get('id') in asked:
      meth,params=asked.pop(v['id'])
      res=v.get('result')
      if isinstance(res,dict) and meth=='session/new':offered[res['sessionId']]=advertised(res.get('configOptions'))
      if isinstance(res,dict) and meth=='session/set_config_option' and params['sessionId'] in offered:offered[params['sessionId']]=advertised(res.get('configOptions'))
      if 'result' in v and meth=='session/close':offered.pop(params['sessionId'],None)
     if v.get('method')=='session/update':
      sid=v['params'].get('sessionId')
      # Updates reach the Gateway only for a session that is open, so nothing is routed into a sibling or a closed session.
      if sid not in offered:continue
      if v['params']['update'].get('sessionUpdate')=='config_option_update':offered[sid]=advertised(v['params']['update'].get('configOptions'))
     send(m.stdin,{'acp':v})
    elif 'mcp' in v:send(sys.stdout.buffer,v['mcp'])
    elif 'acp' in v:
     a=v['acp']
     meth=a.get('method','')
     assert meth in ('initialize','session/new','session/set_config_option','session/prompt','session/close','session/cancel','')
     if meth=='session/new':
      assert a['params']=={'cwd':'/public','mcpServers':[]}
      a['params']['cwd']=str(lane)
     if meth=='session/set_config_option':
      p=a['params']
      assert set(p)=={'sessionId','configId','value'} and isinstance(p['value'],str)
      assert p['value'] in offered.get(p['sessionId'],{}).get(p['configId'],())
     if meth and 'id' in a:asked[a['id']]=(meth,a['params'])
     if meth=='session/prompt':
      assert a['params']['sessionId'] in offered
      assert json.loads(plug.read_text())['plugins']=={'swarm':{'enabled':False}} and not list((worker/'home/.gemini/config').rglob('hooks.json'))
      assert json.loads(settings.read_text())['permissions']['deny']==denies
     send(w.stdin,a)
finally:
 signal.signal(signal.SIGTERM,signal.SIG_IGN)
 children=[c for c in (w,m) if c]
 # End both inputs first so the children stop in parallel. Grace, stop and VM removal stay within the adapter's 20 s limit.
 for c in children:
  try:c.stdin.close()
  except OSError:pass
 clean=True
 deadline=time.monotonic()+9
 for c in children:
  try:clean=c.wait(timeout=max(0,deadline-time.monotonic()))==0 and clean
  except sp.TimeoutExpired:clean=False
 late=[c for c in children if c.poll() is None]
 for c in late:c.terminate()
 deadline=time.monotonic()+3
 for c in late:
  try:c.wait(timeout=max(0,deadline-time.monotonic()))
  except sp.TimeoutExpired:c.kill();c.wait()
 gate.shutdown()
 # A container CLI that failed or was killed may have skipped its --rm cleanup, so remove this launcher's own VM by name.
 if m and m.returncode!=0:
  try:
   sp.run([bin,'delete','--force',name],stdin=sp.DEVNULL,stdout=sp.DEVNULL,stderr=sp.DEVNULL,timeout=3)
   gone=sp.run([bin,'inspect',name],stdin=sp.DEVNULL,capture_output=True,text=True,timeout=3)
  except sp.TimeoutExpired:gone=None
  if not gone or gone.returncode==0 or 'not found' not in gone.stderr:sys.exit(f'Container {name} may still be running')
 # Only a normal exit of both children counts as a verified teardown.
 if not clean:sys.exit('Worker or controller did not exit cleanly')
