import { expect, test } from 'bun:test';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { UpstreamProbe } from './upstream-probe.ts';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { lookupByName } from './reverse-index.ts';
import { groupByProject, putRecent, rankOrder, trackVisibility } from './collections.ts';

async function listen(server: Server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('端口不可用');
  return addr.port;
}

test('并发画面探活共用一次 ping，命中缓存不延长过期时间', async () => {
  let requests = 0, now = 0;
  const server = createServer((req, res) => {
    if (req.url === '/api/ping') requests++;
    res.end('{}');
  });
  try {
    const port = await listen(server);
    const probe = new UpstreamProbe(async () => {
      const res = await fetch('http://127.0.0.1:' + port + '/api/ping');
      await res.text();
      return port;
    },5000,1000,()=>now);
    await Promise.all(Array.from({length:30},()=>probe.get()));
    now = 4999;
    expect(await probe.get()).toBe(port);
    expect(requests).toBe(1);
    now++;
    await probe.get();
    expect(requests).toBe(2);
    probe.close();
    expect(await probe.get()).toBeNull();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('Node 代理回收被动断开及主动切换的两类 SSE', async () => {
  await promisify(execFile)('node', ['--experimental-strip-types', 'proxy-sse.fixture.ts'], { cwd: import.meta.dir, timeout: 3000 });
});

test('五万条附件仅建立一次名称索引，二百次查询只处理同名项', () => {
  let reads = 0;
  const list = Array.from({length:50000}, (_, i) => ({
    get nameLower() { reads++; return i + '.png'; }, isMarkdown:false, stemLower:'',
  }));
  for (let i=0; i<200; i++) expect(lookupByName(list,i+'.png')[0] === list[i]).toBe(true);
  expect(reads).toBe(50000);
  const md = { nameLower:'笔记.md', stemLower:'笔记', isMarkdown:true };
  expect(lookupByName([md], '笔记')).toEqual([md]);
});

test('淘汰时同时回收反向索引，手工顺序和项目分组不使用线性查找', () => {
  const forward = new Map<number,string>(), reverse = new Map<string,number>();
  for (let i=0; i<10000; i++) {
    putRecent(forward,i,String(i),32,(_key,value)=>reverse.delete(value));
    reverse.set(String(i),i);
  }
  expect(forward.size).toBe(32);
  expect(reverse.size).toBe(32);
  const rows = Array.from({length:10000},(_,i)=>({ id:String(i),projectId:String(i%100) }));
  const rank = rankOrder(rows.map(row=>row.id).reverse());
  const groups = groupByProject(rows);
  expect(groups.size).toBe(100);
  expect(groups.get('0')?.length).toBe(100);
  expect(rows.sort((a,b)=>rank(a.id)-rank(b.id))[0].id).toBe('9999');
});

test('隐藏与页面挂起暂停订阅，恢复不重复订阅', () => {
  const doc = Object.assign(new EventTarget(),{ hidden:false });
  const win = new EventTarget();
  const log: string[] = [];
  const dispose = trackVisibility(doc as unknown as Document,win as Window,()=>log.push('开'),()=>log.push('停'));
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  win.dispatchEvent(new Event('pagehide'));
  doc.hidden = false;
  doc.dispatchEvent(new Event('visibilitychange'));
  expect(log).toEqual(['开','停']);
  win.dispatchEvent(new Event('pageshow'));
  dispose();
  win.dispatchEvent(new Event('pageshow'));
  expect(log).toEqual(['开','停','开','停']);
});
