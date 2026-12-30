import { once } from 'node:events';
import { createServer, get, type Server, type ServerResponse } from 'node:http';
import { proxyHttp } from './proxy-http.ts';
import { test } from 'node:test';

async function listen(server: Server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('端口不可用');
  return addr.port;
}

for (const proactive of [false, true]) {
  test(proactive ? '切换上游时主动结束响应会关闭旧 SSE' : '代理下游断开会关闭上游 SSE', async () => {
    let release!: ()=>void;
    let downstream!: ServerResponse;
    const closed = new Promise<void>(r => { release = r; });
    const source = createServer((_req, res) => {
      res.once('close', release);
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write(': ping\n\n');
    });
    const port = await listen(source);
    const proxy = createServer((req, res) => {
      downstream = res;
      proxyHttp(req,res,{hostname:'127.0.0.1',port,path:'/api/events',agent:false},35000,()=>{});
    });
    try {
      const listenPort = await listen(proxy);
      const client = get({hostname:'127.0.0.1',port:listenPort,agent:false});
      const [response] = await once(client,'response');
      await once(response,'data');
      if (proactive) downstream.end();
      else response.destroy();
      await closed;
      client.destroy();
    } finally {
      for (const server of [source,proxy]) { server.closeAllConnections(); server.close(); }
    }
  });
}
