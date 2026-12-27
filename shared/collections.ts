// 同一快照发给多个 SSE 客户端时复用编码结果，不延长快照的生命周期。
const encoded = new WeakMap<object, string>();
export function snapshotEvent(snapshot: object): string {
  let line = encoded.get(snapshot);
  if (!line) {
    line = 'event: snapshot\ndata: ' + JSON.stringify(snapshot) + '\n\n';
    encoded.set(snapshot, line);
  }
  return line;
}

/** 只在插入时淘汰，已有记录更新后移到末尾。 */
export function putRecent<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  limit: number,
  evict?: (key: K, value: V) => void
): void {
  if (limit < 1) return;
  map.delete(key);
  while (map.size >= limit) {
    const first = map.entries().next();
    if (first.done) break;
    map.delete(first.value[0]);
    evict?.(...first.value);
  }
  map.set(key, value);
}

export function rankOrder(order: readonly string[]) {
  const ranks = new Map<string, number>();
  order.forEach((id, rank) => { if (!ranks.has(id)) ranks.set(id, rank); });
  return (id: string) => ranks.get(id) ?? Number.POSITIVE_INFINITY;
}

export function groupByProject<T extends { projectId: string }>(items: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const bucket = groups.get(item.projectId);
    if (bucket) bucket.push(item);
    else groups.set(item.projectId, [item]);
  }
  return groups;
}

/** 面板不可见时断开事件流，可见性恢复后只重连一次。 */
export function trackVisibility(doc: Document, win: Window, connect: () => void, disconnect: () => void) {
  let suspended = false;
  let active = false;
  const sync = () => {
    const next = !suspended && !doc.hidden;
    if (next === active) return;
    active = next;
    if (next) connect();
    else disconnect();
  };
  const hide = () => { suspended = true; sync(); };
  const show = () => { suspended = false; sync(); };
  win.addEventListener('pagehide', hide);
  win.addEventListener('pageshow', show);
  doc.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    hide();
    doc.removeEventListener('visibilitychange', sync);
    win.removeEventListener('pagehide', hide);
    win.removeEventListener('pageshow', show);
  };
}

/** 索引根目录数很少，写入时按实际记录数回收最久未访问的根，无需定时巡检。 */
export class IndexCache<T> extends Map<string, T> {
  constructor(private readonly limit: number, private readonly count: (value: T) => number) {
    super();
  }

  override get(key: string): T | undefined {
    const value = super.get(key);
    if (value !== undefined) {
      super.delete(key);
      super.set(key, value);
    }
    return value;
  }

  override set(key: string, value: T): this {
    super.delete(key);
    super.set(key, value);
    let total = 0;
    for (const item of this.values()) total += this.count(item);
    for (const [root, item] of this) {
      if (total <= this.limit) break;
      super.delete(root);
      total -= this.count(item);
    }
    return this;
  }
}
