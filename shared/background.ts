import { Worker, parentPort } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

type Tasks = Record<string, (...args: any[]) => unknown>;
interface Reply { id: number; value?: unknown; error?: string }

/** 仅接受构建时登记的本地任务。串行执行，避免同时为相同目录构建多份索引。 */
export function serveTasks(tasks: Tasks): void {
  const port = parentPort;
  if (!port) return;
  let tail = Promise.resolve();
  port.on('message', ({ id, name, args }) => {
    tail = tail.then(async () => {
      try {
        if (!Object.hasOwn(tasks, name)) throw new Error('未知后台任务');
        const value = await tasks[name](...args);
        port.postMessage({ id, value });
      } catch (err) {
        port.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
}

/** 每个运行时按需创建一个线程，空闲后连同索引一起释放。超时销毁整个队列，避免连续重试堆积。 */
export class Background<T extends Tasks> {
  private worker?: Worker;
  private next = 0;
  private closed = false;
  private idle?: ReturnType<typeof setTimeout>;
  private pending = new Map<number, (reply: Reply) => void>();
  private readonly path: string;

  constructor(url: string, private readonly timeout = 15000) {
    this.path = fileURLToPath(new URL(url.endsWith('.ts') ? './tasks.ts' : './tasks.mjs', url));
  }

  private start(): Worker {
    const worker = new Worker(this.path);
    this.worker = worker;
    worker.on('message', (reply: Reply) => {
      if (this.worker !== worker) return;
      this.pending.get(reply.id)?.(reply);
      if (!this.pending.size) {
        worker.unref();
        this.idle = setTimeout(() => this.stop(worker, '后台线程空闲'), 60000);
        this.idle.unref?.();
      }
    });
    worker.on('error', err => this.stop(worker, String(err)));
    worker.on('exit', () => this.stop(worker, '后台线程已退出'));
    return worker;
  }

  private stop(worker: Worker, error: string): void {
    if (worker !== this.worker) return;
    this.worker = undefined;
    clearTimeout(this.idle);
    for (const [id, finish] of this.pending) finish({ id, error });
    void worker.terminate();
  }

  async run<K extends keyof T & string>(name: K, ...args: Parameters<T[K]>): Promise<Awaited<ReturnType<T[K]>>> {
    if (this.closed) throw new Error('后台任务服务已关闭');
    if (this.pending.size >= 64) throw new Error('后台任务过多，请稍后重试');
    clearTimeout(this.idle);
    const worker = this.worker ?? this.start();
    worker.ref();
    const id = ++this.next;
    return new Promise<Awaited<ReturnType<T[K]>>>((resolve, reject) => {
      const timer = setTimeout(() => this.stop(worker, '后台任务超时'), this.timeout);
      this.pending.set(id, ({ value, error }) => {
        this.pending.delete(id);
        clearTimeout(timer);
        if (error !== undefined) reject(new Error(error));
        else resolve(value as Awaited<ReturnType<T[K]>>);
      });
      try { worker.postMessage({ id, name, args }); }
      catch (err) { this.pending.get(id)?.({ id, error: String(err) }); }
    });
  }

  close(): void {
    this.closed = true;
    if (this.worker) this.stop(this.worker, '后台任务服务已关闭');
  }
}
