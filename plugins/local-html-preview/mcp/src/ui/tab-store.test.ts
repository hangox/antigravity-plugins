import { describe, expect, test } from 'bun:test';
import {
  MAX_LIVE_IFRAMES,
  MAX_OPEN_TABS,
  TabStore,
  computeDisplayLabels,
  type TabFileRecord,
} from './tab-store.ts';

function makeFile(path: string, title = '', name?: string): TabFileRecord {
  const fileName = name ?? path.split('/').pop() ?? 'index.html';
  return {
    path,
    root: '/proj',
    relPath: path.replace('/proj/', ''),
    name: fileName,
    dirGroup: '.',
    title: title || fileName,
    size: 100,
    mtimeMs: 1000,
    priority: 10,
    mountId: 'abc123def456',
    previewUrl: `/site/abc123def456/${fileName}`,
  };
}

describe('TabStore 纯逻辑单元测试', () => {
  test('openOrActivate 支持新增、去重与元数据更新并激活', () => {
    const store = new TabStore<string>();
    const r1 = store.openOrActivate(makeFile('/proj/a.html', '页面 A'), {
      now: 100,
      fingerprint: 'fp1',
    });
    expect(r1.created).toBe(true);
    expect(r1.evictedTabs).toEqual([]);
    expect(store.getActivePath()).toBe('/proj/a.html');

    const r2 = store.openOrActivate(makeFile('/proj/b.html', '页面 B'), { now: 200 });
    expect(r2.created).toBe(true);
    expect(store.size()).toBe(2);
    expect(store.getActivePath()).toBe('/proj/b.html');

    const r3 = store.openOrActivate(makeFile('/proj/a.html', '页面 A 新标题'), {
      now: 300,
      fingerprint: 'fp2',
    });
    expect(r3.created).toBe(false);
    expect(store.size()).toBe(2);
    expect(store.getActivePath()).toBe('/proj/a.html');
    expect(store.get('/proj/a.html')?.file.title).toBe('页面 A 新标题');
    expect(store.get('/proj/a.html')?.fingerprint).toBe('fp2');
    expect(store.get('/proj/a.html')?.lastActiveAt).toBe(300);
  });

  test('超过 MAX_OPEN_TABS (16) 时淘汰最久未访问的非激活标签', () => {
    const store = new TabStore<string>();
    for (let i = 0; i < MAX_OPEN_TABS; i += 1) {
      store.openOrActivate(makeFile(`/proj/p${i}.html`, `P${i}`), { now: 1000 + i });
    }
    // 重新访问 p0，使 p1 成为最久未访问标签
    store.openOrActivate(makeFile('/proj/p0.html', 'P0'), { now: 5000 });

    const extra = store.openOrActivate(makeFile('/proj/extra.html', 'Extra'), { now: 6000 });
    expect(store.size()).toBe(MAX_OPEN_TABS);
    expect(extra.evictedTabs.map((t) => t.path)).toEqual(['/proj/p1.html']);
    expect(store.has('/proj/p0.html')).toBe(true);
    expect(store.has('/proj/p1.html')).toBe(false);
    expect(store.getActivePath()).toBe('/proj/extra.html');
  });

  test('selectIframeToSleep 超过 MAX_LIVE_IFRAMES (8) 时按 LRU 返回应休眠标签且跳过 keepPath', () => {
    const store = new TabStore<{ id: number }>();
    for (let i = 0; i < MAX_LIVE_IFRAMES + 2; i += 1) {
      const { tab } = store.openOrActivate(makeFile(`/proj/t${i}.html`, `T${i}`), {
        now: 100 + i * 10,
      });
      tab.iframeEl = { id: i };
    }
    // keepPath 设为最旧的 t0，应跳过 t0 选择 t1、t2 休眠
    const toSleep = store.selectIframeToSleep('/proj/t0.html');
    expect(toSleep.map((t) => t.path)).toEqual(['/proj/t1.html', '/proj/t2.html']);
  });

  test('seedLazyTabs 仅填充不存在的惰性标签且不改变当前激活态', () => {
    const store = new TabStore<string>();
    const { tab } = store.openOrActivate(makeFile('/proj/active.html', '当前'), { now: 500 });
    tab.iframeEl = 'live-frame';

    const added = store.seedLazyTabs(
      [
        makeFile('/proj/active.html', '不应覆盖'),
        makeFile('/proj/lazy1.html', '惰性 1'),
        makeFile('/proj/lazy2.html', '惰性 2'),
      ],
      600
    );
    expect(added).toBe(2);
    expect(store.size()).toBe(3);
    expect(store.getActivePath()).toBe('/proj/active.html');
    expect(store.get('/proj/active.html')?.file.title).toBe('当前');
    expect(store.get('/proj/active.html')?.iframeEl).toBe('live-frame');
    expect(store.get('/proj/lazy1.html')?.iframeEl).toBeNull();
  });

  test('close / closeOthers / closeToRight / closeAll 行为与激活回退顺序正确', () => {
    const store = new TabStore<string>();
    for (const name of ['a', 'b', 'c', 'd']) {
      store.openOrActivate(makeFile(`/proj/${name}.html`, name.toUpperCase()));
    }
    store.openOrActivate(makeFile('/proj/b.html', 'B'));
    expect(store.getActivePath()).toBe('/proj/b.html');

    // 关闭 b（中间激活标签）应切到右侧 c
    const res1 = store.close('/proj/b.html');
    expect(res1.removed.map((t) => t.path)).toEqual(['/proj/b.html']);
    expect(res1.nextActivePath).toBe('/proj/c.html');

    // 关闭最右侧 d（先激活 d）应切到左侧 c
    store.openOrActivate(makeFile('/proj/d.html', 'D'));
    const res2 = store.close('/proj/d.html');
    expect(res2.nextActivePath).toBe('/proj/c.html');

    // 重新补齐并测试 closeToRight / closeOthers / closeAll
    store.openOrActivate(makeFile('/proj/d.html', 'D'));
    store.openOrActivate(makeFile('/proj/e.html', 'E'));
    // 当前顺序：a, c, d, e，激活 e
    const resRight = store.closeToRight('/proj/c.html');
    expect(resRight.removed.map((t) => t.path)).toEqual(['/proj/d.html', '/proj/e.html']);
    expect(resRight.nextActivePath).toBe('/proj/c.html');

    const resOthers = store.closeOthers('/proj/c.html');
    expect(resOthers.removed.map((t) => t.path)).toEqual(['/proj/a.html']);
    expect(store.size()).toBe(1);

    const resAll = store.closeAll();
    expect(resAll.removed.map((t) => t.path)).toEqual(['/proj/c.html']);
    expect(resAll.nextActivePath).toBe('');
    expect(store.size()).toBe(0);
  });

  test('stepActive 循环切换标签且 computeDisplayLabels 为重名标题附加父目录短名', () => {
    const store = new TabStore<string>();
    store.openOrActivate(makeFile('/proj/design/index.html', '设计稿'));
    store.openOrActivate(makeFile('/proj/report/index.html', '设计稿'));
    store.openOrActivate(makeFile('/proj/other/detail.html', '详情页'));

    expect(store.getActivePath()).toBe('/proj/other/detail.html');
    expect(store.stepActive(1)).toBe('/proj/design/index.html');
    expect(store.stepActive(-1)).toBe('/proj/other/detail.html');

    const labels = computeDisplayLabels(store.list());
    expect(labels.get('/proj/design/index.html')).toEqual({ title: '设计稿', sub: 'design' });
    expect(labels.get('/proj/report/index.html')).toEqual({ title: '设计稿', sub: 'report' });
    expect(labels.get('/proj/other/detail.html')).toEqual({ title: '详情页', sub: '' });

    expect(store.serializeState()).toEqual({
      openTabs: [
        '/proj/design/index.html',
        '/proj/report/index.html',
        '/proj/other/detail.html',
      ],
      activeTab: '/proj/other/detail.html',
    });
  });
});
