/** 同步合并探测任务，失败短暂缓存，旧探测不能在关闭或失效后回填。 */
export class UpstreamProbe<T> {
  private current: { value: T | null; until: number } | undefined;
  private pending?: Promise<T | null>;
  private generation = 0;
  private closed = false;

  constructor(
    private readonly probe: () => Promise<T | null>,
    private readonly successMs = 5000,
    private readonly failureMs = 1000,
    private readonly now = Date.now
  ) {}

  get(): Promise<T | null> {
    if (this.closed) return Promise.resolve(null);
    if (this.current && this.current.until > this.now()) return Promise.resolve(this.current.value);
    if (this.pending) return this.pending;
    const epoch = this.generation;
    const task = Promise.resolve().then(this.probe).catch(() => null).then(value => {
      if (this.closed || epoch !== this.generation) return null;
      this.current = { value, until: this.now() + (value === null ? this.failureMs : this.successMs) };
      return value;
    }).finally(() => {
      if (this.pending === task) this.pending = undefined;
    });
    this.pending = task;
    return task;
  }

  invalidate(value?: T): void {
    if (value !== undefined && this.current?.value !== value) return;
    this.generation++;
    this.current = undefined;
    this.pending = undefined;
  }

  close(): void {
    this.closed = true;
    this.invalidate();
  }
}
