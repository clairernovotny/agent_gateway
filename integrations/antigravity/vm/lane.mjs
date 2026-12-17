import net from 'node:net'
if (process.env.ACP_GATEWAY_WORKER!=='1' ||process.env.ACP_GATEWAY_CONTROL_TOKEN|| process.env.ACP_GATEWAY_SOCKET||process.env.ACP_GATEWAY_ROOT_ID) process.exit(78)
const sock=net.createConnection('/tmp/demo/stdio')
process.stdin.pipe(sock).pipe(process.stdout)
sock.on('close',()=>process.exit(0))
