/**
 * 多标签页纯逻辑状态机（零 DOM 依赖，便于单元测试）
 * - 每个标签以本地绝对路径为唯一 key
 * - 上限 MAX_OPEN_TABS = 16；同时保活 iframe 上限 MAX_LIVE_IFRAMES = 8（超限按 LRU 休眠）
 */

export const MAX_OPEN_TABS = 16;
export const MAX_LIVE_IFRAMES = 8;

export type TabViewMode = 'web' | 'source';

export interface TabFileRecord {
  path: string;
  root: string;
  relPath: string;
  name: string;
  dirGroup: string;
  title: string;
  size: number;
  mtimeMs: number;
  priority: number;
  mountId: string;
  previewUrl: string;
}

export interface ScrollPosition {
  x: number;
  y: number;
}

export interface TabSourceCache {
  content: string;
  size: number;
  truncated: boolean;
  filePath: string;
}

export interface TabItem<TFrame = unknown> {
  path: string;
  file: TabFileRecord;
  previewUrl: string;
  fingerprint: string;
  viewMode: TabViewMode;
  iframeEl: TFrame | null;
  iframeLoaded: boolean;
  pendingScrollRestore: ScrollPosition | null;
  savedScrollPos: ScrollPosition | null;
  preserveScrollOnNextLoad: boolean;
  lastActiveAt: number;
  sourceCache: TabSourceCache | null;
}

export interface TabDisplayLabel {
  title: string;
  sub: string;
}

export interface OpenOrActivateResult<TFrame = unknown> {
  tab: TabItem<TFrame>;
  created: boolean;
  evictedTabs: TabItem<TFrame>[];
}

export interface CloseTabsResult<TFrame = unknown> {
  removed: TabItem<TFrame>[];
  nextActivePath: string;
}

function extractParentDirName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash <= 0) return '';
  const parent = normalized.slice(0, lastSlash);
  const prevSlash = parent.lastIndexOf('/');
  return parent.slice(prevSlash + 1);
}

/** 根据标签列表生成显示文案：同名标题自动附带父目录短名区分 */
export function computeDisplayLabels<TFrame = unknown>(
  tabs: ReadonlyArray<TabItem<TFrame>>
): Map<string, TabDisplayLabel> {
  const baseNames = tabs.map((tab) => (tab.file.title || tab.file.name || tab.path).trim());
  const counts = new Map<string, number>();
  for (const name of baseNames) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  const result = new Map<string, TabDisplayLabel>();
  tabs.forEach((tab, idx) => {
    const title = baseNames[idx];
    const isDuplicate = (counts.get(title) ?? 0) > 1;
    const sub = isDuplicate ? extractParentDirName(tab.path) : '';
    result.set(tab.path, { title, sub });
  });
  return result;
}

export class TabStore<TFrame = unknown> {
  #tabs: TabItem<TFrame>[] = [];
  #activePath = '';
  #maxOpenTabs: number;
  #maxLiveIframes: number;

  constructor(options: { maxOpenTabs?: number; maxLiveIframes?: number } = {}) {
    this.#maxOpenTabs = options.maxOpenTabs ?? MAX_OPEN_TABS;
    this.#maxLiveIframes = options.maxLiveIframes ?? MAX_LIVE_IFRAMES;
  }

  list(): TabItem<TFrame>[] {
    return [...this.#tabs];
  }

  size(): number {
    return this.#tabs.length;
  }

  has(path: string): boolean {
    return this.#tabs.some((tab) => tab.path === path);
  }

  get(path: string): TabItem<TFrame> | undefined {
    return this.#tabs.find((tab) => tab.path === path);
  }

  getActivePath(): string {
    return this.#activePath;
  }

  getActive(): TabItem<TFrame> | undefined {
    if (!this.#activePath) return undefined;
    return this.get(this.#activePath);
  }

  /** 打开新标签或激活已有标签；超过上限时按 LRU 淘汰最久未访问的非激活标签 */
  openOrActivate(
    file: TabFileRecord,
    opts: { previewUrl?: string; fingerprint?: string; now?: number } = {}
  ): OpenOrActivateResult<TFrame> {
    const now = opts.now ?? Date.now();
    const existing = this.get(file.path);
    if (existing) {
      existing.file = { ...existing.file, ...file };
      if (opts.previewUrl !== undefined && opts.previewUrl !== '') {
        existing.previewUrl = opts.previewUrl;
      } else if (file.previewUrl) {
        existing.previewUrl = file.previewUrl;
      }
      if (opts.fingerprint !== undefined && opts.fingerprint !== '') {
        existing.fingerprint = opts.fingerprint;
      }
      existing.lastActiveAt = now;
      this.#activePath = existing.path;
      return { tab: existing, created: false, evictedTabs: [] };
    }

    const tab: TabItem<TFrame> = {
      path: file.path,
      file: { ...file },
      previewUrl: opts.previewUrl || file.previewUrl || '',
      fingerprint: opts.fingerprint || '',
      viewMode: 'web',
      iframeEl: null,
      iframeLoaded: false,
      pendingScrollRestore: null,
      savedScrollPos: null,
      preserveScrollOnNextLoad: false,
      lastActiveAt: now,
      sourceCache: null,
    };

    this.#tabs.push(tab);
    this.#activePath = tab.path;

    const evictedTabs: TabItem<TFrame>[] = [];
    while (this.#tabs.length > this.#maxOpenTabs) {
      const candidate = this.#findLruTab(tab.path, false);
      if (!candidate) break;
      const idx = this.#tabs.indexOf(candidate);
      if (idx >= 0) {
        this.#tabs.splice(idx, 1);
        evictedTabs.push(candidate);
      }
    }

    return { tab, created: true, evictedTabs };
  }

  /**
   * 仅用服务端返回的历史标签填充惰性占位项（iframeEl = null）
   * - 不覆盖已存在的标签
   * - 不改变当前激活标签
   */
  seedLazyTabs(files: ReadonlyArray<TabFileRecord>, now = Date.now()): number {
    let added = 0;
    for (let i = 0; i < files.length; i += 1) {
      if (this.#tabs.length >= this.#maxOpenTabs) break;
      const file = files[i];
      if (!file?.path || this.has(file.path)) continue;
      this.#tabs.push({
        path: file.path,
        file: { ...file },
        previewUrl: file.previewUrl || '',
        fingerprint: '',
        viewMode: 'web',
        iframeEl: null,
        iframeLoaded: false,
        pendingScrollRestore: null,
        savedScrollPos: null,
        preserveScrollOnNextLoad: false,
        lastActiveAt: Math.max(0, now - (files.length - i)),
        sourceCache: null,
      });
      added += 1;
    }
    return added;
  }

  /** 返回超出存活上限时应被休眠的旧 iframe 标签（按最久未访问排序） */
  selectIframeToSleep(keepPath: string): TabItem<TFrame>[] {
    const liveTabs = this.#tabs.filter((tab) => tab.iframeEl !== null);
    const overflow = liveTabs.length - this.#maxLiveIframes;
    if (overflow <= 0) {
      return [];
    }
    const candidates = liveTabs
      .filter((tab) => tab.path !== keepPath)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    return candidates.slice(0, overflow);
  }

  /** 关闭单个标签：若关闭的是激活标签，优先切到原索引右侧，否则切到左侧 */
  close(path: string): CloseTabsResult<TFrame> {
    const idx = this.#tabs.findIndex((tab) => tab.path === path);
    if (idx < 0) {
      return { removed: [], nextActivePath: this.#activePath };
    }
    const [removed] = this.#tabs.splice(idx, 1);
    if (this.#activePath === path) {
      if (this.#tabs.length === 0) {
        this.#activePath = '';
      } else if (idx < this.#tabs.length) {
        this.#activePath = this.#tabs[idx].path;
      } else {
        this.#activePath = this.#tabs[this.#tabs.length - 1].path;
      }
    }
    return { removed: [removed], nextActivePath: this.#activePath };
  }

  /** 关闭除指定标签外的全部标签 */
  closeOthers(keepPath: string): CloseTabsResult<TFrame> {
    const target = this.get(keepPath);
    if (!target) {
      return { removed: [], nextActivePath: this.#activePath };
    }
    const removed = this.#tabs.filter((tab) => tab.path !== keepPath);
    this.#tabs = [target];
    this.#activePath = target.path;
    return { removed, nextActivePath: this.#activePath };
  }

  /** 关闭指定标签右侧的全部标签 */
  closeToRight(path: string): CloseTabsResult<TFrame> {
    const idx = this.#tabs.findIndex((tab) => tab.path === path);
    if (idx < 0 || idx === this.#tabs.length - 1) {
      return { removed: [], nextActivePath: this.#activePath };
    }
    const removed = this.#tabs.splice(idx + 1);
    if (removed.some((tab) => tab.path === this.#activePath)) {
      this.#activePath = this.#tabs[idx].path;
    }
    return { removed, nextActivePath: this.#activePath };
  }

  /** 关闭全部标签 */
  closeAll(): CloseTabsResult<TFrame> {
    const removed = this.#tabs;
    this.#tabs = [];
    this.#activePath = '';
    return { removed, nextActivePath: '' };
  }

  /** 循环切换到上一个/下一个标签页 */
  stepActive(delta: -1 | 1): string {
    if (this.#tabs.length === 0) {
      return '';
    }
    const curIdx = this.#tabs.findIndex((tab) => tab.path === this.#activePath);
    if (curIdx < 0) {
      this.#activePath = this.#tabs[0].path;
      return this.#activePath;
    }
    const nextIdx = (curIdx + delta + this.#tabs.length) % this.#tabs.length;
    this.#activePath = this.#tabs[nextIdx].path;
    return this.#activePath;
  }

  /** 计算显示文案映射 */
  computeDisplayLabels(): Map<string, TabDisplayLabel> {
    return computeDisplayLabels(this.#tabs);
  }

  /** 序列化用于后端持久化的标签状态 */
  serializeState(): { openTabs: string[]; activeTab: string } {
    return {
      openTabs: this.#tabs.map((tab) => tab.path),
      activeTab: this.#activePath,
    };
  }

  #findLruTab(excludePath: string, requireLiveIframe: boolean): TabItem<TFrame> | undefined {
    let chosen: TabItem<TFrame> | undefined;
    for (const tab of this.#tabs) {
      if (tab.path === excludePath) continue;
      if (requireLiveIframe && tab.iframeEl === null) continue;
      if (!chosen || tab.lastActiveAt < chosen.lastActiveAt) {
        chosen = tab;
      }
    }
    return chosen;
  }
}
