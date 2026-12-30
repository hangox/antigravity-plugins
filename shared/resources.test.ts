import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { JsonLineReader } from './json-lines.ts';
import { terminateChild } from './terminate-child.ts';
import { sendFileStream } from './send-file-stream.ts';

test('逐字节分片的中文消息、空行与多行粘包只解析一次', () => {
  const lines: string[] = [];
  const reader = new JsonLineReader(16);
  const append = (line: string) => lines.push(line);
  for (const b of Buffer.from('{"值":"测"}')) expect(reader.push(Buffer.from([b]), append)).toBe(true);
  expect(reader.push(Buffer.from('\n\n1234567890123456\n尾\n'), append)).toBe(true);
  expect(lines).toEqual(['{"值":"测"}','1234567890123456','尾']);
  expect(reader.push(Buffer.alloc(16, 65), append)).toBe(true);
  expect(reader.push(Buffer.from('B\n'), append)).toBe(false);
  expect(reader.push(Buffer.from('恢复\n'), append)).toBe(true);
  expect(lines.at(-1)).toBe('恢复');
});

test('8 MiB 原图的 Base64 按 64 KiB 分片，仅在换行时生成完整字符串', () => {
  const reader = new JsonLineReader(16 * 1024 * 1024);
  const frame = Buffer.alloc(8 * 1024 * 1024, 123).toString('base64');
  const bytes = Buffer.from(frame);
  let count = 0;
  const append = (s: string) => { count++; expect(s === frame).toBe(true); };
  for (let i = 0; i < bytes.length; i += 65536) expect(reader.push(bytes.subarray(i, i+65536), append)).toBe(true);
  expect(count).toBe(0);
  reader.push(Buffer.from('\n'), append);
  expect(count).toBe(1);
});

test('子进程拒绝 SIGTERM 时，等待强杀完成才结束关停', async () => {
  const child = spawn('node', ['-e', `process.on('SIGTERM',()=>{}); setInterval(()=>{}, 60000); console.error('就绪')`], {stdio:['ignore','ignore','pipe']});
  try {
    await once(child.stderr, 'data');
    await terminateChild(child, 100);
    expect(child.signalCode).toBe('SIGKILL');
    await terminateChild(child);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
  }
});

test('下载中途取消后源文件流随响应结束', async () => {
  let complete!: () => void;
  const done = new Promise<void>((resolve) => { complete = resolve; });
  const server = createServer((_req, res) => {
    void sendFileStream(process.execPath, res).then(complete);
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('监听地址不可用');
    await new Promise<void>((resolve, reject) => {
      get({hostname:'127.0.0.1',port:addr.port,agent:false}, res => {
        res.once('data', () => { res.destroy(); resolve(); });
      }).once('error', reject);
    });
    await done;
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('目录扫描预算统计非目标文件，跨目录共享并在提前退出后释放', async () => {
  const { DirectoryScan } = await import('./directory-scan.ts');
  const dir = import.meta.dir;
  const scan = new DirectoryScan(2, 3);
  for (const _entry of scan.read(dir)) break;
  expect([...scan.read(dir)]).toHaveLength(2);
  expect([...scan.read(dir)]).toHaveLength(0);
  expect(scan.exhausted).toBe(true);
  let count = 0;
  for await (const _entry of new DirectoryScan(1, 3).readAsync(dir)) count++;
  expect(count).toBe(3);
});

test('清理时等待快速写入完成、回收挂起子进程、拒绝新任务', async () => {
  const { ChildTasks } = await import('./child-tasks.ts');
  const tasks = new ChildTasks();
  const short = tasks.run('node', ['-e', 'process.exitCode=0'], {timeout: 4000});
  const long = tasks.run('node', ['-e', 'setInterval(()=>{},60000)'], {timeout: 4000}).then(() => false, () => true);
  await tasks.close(500);
  expect((await short).stdout).toBe('');
  expect(await long).toBe(true);
  await expect(tasks.run('node', ['-v'], {})).rejects.toThrow('关闭');
});

test('跨根索引预算按记录数淘汰，快照只序列化一次', async () => {
  const { IndexCache, snapshotEvent } = await import('./collections.ts');
  const roots = new IndexCache<number[]>(4, list => list.length);
  roots.set('甲', [1,2]).set('乙', [3,4]);
  roots.get('甲');
  roots.set('丙', [5]);
  expect([...roots.keys()]).toEqual(['甲','丙']);
  let calls = 0;
  const snapshot = { toJSON: () => (++calls) };
  expect(snapshotEvent(snapshot)).toBe(snapshotEvent(snapshot));
  expect(calls).toBe(1);
});
