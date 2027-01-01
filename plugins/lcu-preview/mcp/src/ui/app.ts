/**
 * 反重力 LCU 预览右侧面板前端脚本（兼容 Sidecar blob: 沙箱与 MCP App 模式）。
 */

import { App } from '@modelcontextprotocol/ext-apps';

interface WindowInfo {
  windowId: number;
  bundleId: string;
  appName: string;
  title: string;
  width: number;
  height: number;
  isOnScreen: boolean;
}

interface LcuCurrentState {
  target: string;
  bundleId: string;
  appName: string;
  titleHint: string;
  title: string;
  detail: string;
  startedAtMs: number;
  canStop: boolean;
}

interface LcuHistoryItem {
  id: string;
  target: string;
  title: string;
  detail: string;
  state: 'done' | 'stopped' | 'error';
  durationMs: number;
}

interface LcuLiveState {
  status: 'idle' | 'running' | 'approval' | 'done' | 'stopped' | 'error';
  activeCalls: number;
  current: LcuCurrentState | null;
  history: LcuHistoryItem[];
}

interface ApiState {
  mode: 'auto' | 'manual';
  standby?: boolean;
  streamStatus: 'idle' | 'connecting' | 'streaming' | 'error';
  streamError: string;
  frameSeq: number;
  hasFrame: boolean;
  hasFallbackFrame: boolean;
  selectedTarget: { windowId?: number; bundleId?: string; appName?: string; titleHint?: string } | null;
  selectedLabel: string;
  windows: WindowInfo[];
  lcu: LcuLiveState;
}

interface SidecarBootstrap {
  sidecar?: boolean;
  apiOrigin?: string;
  token?: string;
}

const win = window as unknown as { __LCU_SIDECAR__?: SidecarBootstrap };
const bootstrap = win.__LCU_SIDECAR__;

const el = {
  statusDot: document.getElementById('statusDot') as HTMLSpanElement,
  windowSelect: document.getElementById('windowSelect') as HTMLSelectElement,
  refreshBtn: document.getElementById('refreshBtn') as HTMLButtonElement,
  stopBtn: document.getElementById('stopBtn') as HTMLButtonElement,
  themeBtn: document.getElementById('themeBtn') as HTMLButtonElement,
  liveImgA: document.getElementById('liveImgA') as HTMLImageElement,
  liveImgB: document.getElementById('liveImgB') as HTMLImageElement,
  stagePill: document.getElementById('stagePill') as HTMLDivElement,
  stageEmpty: document.getElementById('stageEmpty') as HTMLDivElement,
  emptyTitle: document.getElementById('emptyTitle') as HTMLDivElement,
  emptyDesc: document.getElementById('emptyDesc') as HTMLDivElement,
  quickList: document.getElementById('quickList') as HTMLDivElement,
  actionBar: document.getElementById('actionBar') as HTMLDivElement,
  actionTitle: document.getElementById('actionTitle') as HTMLDivElement,
  actionDetail: document.getElementById('actionDetail') as HTMLDivElement,
  actionElapsed: document.getElementById('actionElapsed') as HTMLDivElement,
  timelinePanel: document.getElementById('timelinePanel') as HTMLElement,
  toggleTimelineBtn: document.getElementById('toggleTimelineBtn') as HTMLButtonElement,
  timelineChevron: document.getElementById('timelineChevron') as HTMLSpanElement,
  timelineCount: document.getElementById('timelineCount') as HTMLSpanElement,
  timelineList: document.getElementById('timelineList') as HTMLDivElement,
  clearHistoryBtn: document.getElementById('clearHistoryBtn') as HTMLButtonElement,
  toast: document.getElementById('toast') as HTMLDivElement,
};

let apiOrigin = bootstrap?.apiOrigin || '';
let apiToken = bootstrap?.token || '';
let eventSource: EventSource | null = null;
let latestState: ApiState | null = null;
let lastLoadedSeq = -1;
let loadingFrame = false;
let pendingSeq = -1;
let activeImgSlot: 'A' | 'B' = 'A';
let hasPaintedImage = false;
let toastTimer: number | undefined;
let lastWindowsKey = '';

const STATUS_LABELS: Record<LcuLiveState['status'], string> = {
  idle: '待命',
  running: '运行中',
  approval: '等待授权',
  done: '已完成',
  stopped: '已停止',
  error: '出错',
};

function showToast(msg: string): void {
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.toast.classList.remove('show'), 2200);
}

function buildUrl(path: string, extra?: Record<string, string>): string {
  const base = apiOrigin || window.location.origin;
  const u = new URL(path, base);
  if (apiToken) u.searchParams.set('token', apiToken);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
  }
  return u.toString();
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function renderWindows(state: ApiState): void {
  const key = state.windows.map((w) => `${w.windowId}:${w.appName}:${w.title}`).join('|');
  if (key !== lastWindowsKey) {
    lastWindowsKey = key;
    const prev = el.windowSelect.value;
    el.windowSelect.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = '自动跟随 LCU';
    el.windowSelect.appendChild(autoOpt);

    for (const w of state.windows) {
      const opt = document.createElement('option');
      opt.value = `win:${w.windowId}`;
      const label = w.title ? `${w.appName} · ${w.title.slice(0, 26)}` : w.appName;
      opt.textContent = label;
      el.windowSelect.appendChild(opt);
    }

    if (state.mode === 'manual' && state.selectedTarget?.windowId) {
      el.windowSelect.value = `win:${state.selectedTarget.windowId}`;
    } else if (prev && el.windowSelect.querySelector(`option[value="${CSS.escape(prev)}"]`)) {
      el.windowSelect.value = state.mode === 'auto' ? 'auto' : prev;
    }
  } else {
    el.windowSelect.value =
      state.mode === 'manual' && state.selectedTarget?.windowId
        ? `win:${state.selectedTarget.windowId}`
        : 'auto';
  }

  // 快捷预览窗口标签（空闲未选中时展示前 6 个）
  el.quickList.innerHTML = '';
  for (const w of state.windows.slice(0, 6)) {
    const chip = document.createElement('button');
    chip.className = 'quick-chip';
    chip.textContent = w.appName + (w.title ? ` · ${w.title.slice(0, 12)}` : '');
    chip.title = w.title || w.appName;
    chip.addEventListener('click', () => {
      void sendAction({ action: 'setMode', mode: 'manual', windowId: w.windowId });
    });
    el.quickList.appendChild(chip);
  }
}

function renderTimeline(history: LcuHistoryItem[]): void {
  el.timelineCount.textContent = String(history.length);
  el.timelineList.innerHTML = '';
  if (history.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'timeline-empty';
    empty.textContent = '尚无操作记录';
    el.timelineList.appendChild(empty);
    return;
  }

  for (const item of history) {
    const row = document.createElement('div');
    row.className = 'tl-item';

    const left = document.createElement('div');
    left.className = 'tl-left';
    const topRow = document.createElement('div');
    topRow.className = 'tl-row';
    const target = document.createElement('span');
    target.className = 'tl-target';
    target.textContent = item.target || 'LCU';
    const title = document.createElement('span');
    title.className = 'tl-title';
    title.textContent = item.title || '执行操作';
    topRow.append(target, title);
    left.appendChild(topRow);
    if (item.detail) {
      const detail = document.createElement('div');
      detail.className = 'tl-detail';
      detail.textContent = item.detail;
      left.appendChild(detail);
    }

    const right = document.createElement('div');
    right.className = 'tl-right';
    const badge = document.createElement('span');
    badge.className = `tl-badge ${item.state}`;
    badge.textContent = item.state === 'done' ? '完成' : item.state === 'stopped' ? '已停止' : '出错';
    const dur = document.createElement('span');
    dur.className = 'tl-dur';
    dur.textContent = formatDuration(item.durationMs);
    right.append(badge, dur);

    row.append(left, right);
    el.timelineList.appendChild(row);
  }
}

function renderState(state: ApiState): void {
  latestState = state;
  const st = state.lcu.status;
  el.statusDot.className = `status-dot ${st}`;

  const canStop = (st === 'running' || st === 'approval') && Boolean(state.lcu.current?.canStop);
  el.stopBtn.classList.toggle('hidden', !canStop);

  // 状态胶囊文案（附带实时帧序号与待命说明，方便肉眼判断画面是否在流动）
  if (state.streamStatus === 'streaming') {
    const seqTag = state.frameSeq > 0 ? ` (#${state.frameSeq})` : '';
    const standbyTag = state.standby ? ' · 待命' : '';
    el.stagePill.textContent = `LIVE · ${state.selectedLabel || state.lcu.current?.target || '窗口'}${standbyTag}${seqTag}`;
  } else if (state.streamStatus === 'connecting') {
    el.stagePill.textContent = `连接画面 · ${state.selectedLabel || '目标窗口'}`;
  } else if (st === 'running' || st === 'approval') {
    el.stagePill.textContent = `${STATUS_LABELS[st]} · ${state.lcu.current?.target || '桌面'}`;
  } else if (state.mode === 'manual' && state.selectedLabel) {
    el.stagePill.textContent = `预览 · ${state.selectedLabel}`;
  } else {
    el.stagePill.textContent = `等待 LCU 操作`;
  }

  // 主视口占位与画面切换（已绘制任意有效帧后不再闪烁回空态）
  const showImage = hasPaintedImage && (state.hasFrame || state.hasFallbackFrame);
  el.stageEmpty.classList.toggle('hidden', showImage);

  if (!showImage) {
    if (state.streamStatus === 'error' && state.streamError) {
      el.emptyTitle.textContent = '无法捕获窗口画面';
      el.emptyDesc.textContent = state.streamError;
    } else if (state.streamStatus === 'connecting') {
      el.emptyTitle.textContent = '正在连接窗口画面…';
      el.emptyDesc.textContent = state.selectedLabel || '请稍候';
    } else {
      el.emptyTitle.textContent = '等待 LCU 操作画面';
      el.emptyDesc.textContent = '发起 LCU 操作时会自动直播对应窗口；也可以直接点选下方任意运行中窗口实时预览。';
    }
  }

  // 底部当前动作条
  const cur = state.lcu.current;
  if (cur && (st === 'running' || st === 'approval' || st === 'done' || st === 'stopped' || st === 'error')) {
    el.actionBar.classList.remove('hidden');
    el.actionTitle.textContent = `${cur.target} · ${cur.title}`;
    el.actionDetail.textContent = cur.detail || '';
    updateElapsed();
  } else {
    el.actionBar.classList.add('hidden');
  }

  renderWindows(state);
  renderTimeline(state.lcu.history);

  if (state.hasFrame && state.frameSeq > lastLoadedSeq) {
    void loadLatestFrame(state.frameSeq);
  } else if (!state.hasFrame && state.hasFallbackFrame && lastLoadedSeq < 0) {
    void loadLatestFrame(0);
  }
}

function updateElapsed(): void {
  const cur = latestState?.lcu.current;
  if (!cur || latestState?.lcu.status !== 'running') {
    el.actionElapsed.textContent = '';
    return;
  }
  const sec = Math.max(0, (Date.now() - cur.startedAtMs) / 1000);
  el.actionElapsed.textContent = `${sec.toFixed(1)}s`;
}

/** 双缓冲直链 <img> 加载最新帧（100% 兼容 Antigravity SafeContentFrame CSP，不用 blob: URL） */
function loadLatestFrame(seq: number): void {
  if (loadingFrame) {
    pendingSeq = seq;
    return;
  }
  loadingFrame = true;
  const frontImg = activeImgSlot === 'A' ? el.liveImgA : el.liveImgB;
  const backImg = activeImgSlot === 'A' ? el.liveImgB : el.liveImgA;
  const nextSlot: 'A' | 'B' = activeImgSlot === 'A' ? 'B' : 'A';
  const url = buildUrl('/api/frame', { seq: String(seq), ts: String(Date.now()) });

  const done = (ok: boolean) => {
    backImg.onload = null;
    backImg.onerror = null;
    if (ok) {
      backImg.classList.add('visible');
      frontImg.classList.remove('visible');
      activeImgSlot = nextSlot;
      hasPaintedImage = true;
      lastLoadedSeq = seq;
      el.stageEmpty.classList.add('hidden');
    }
    loadingFrame = false;
    if (pendingSeq > lastLoadedSeq) {
      const next = pendingSeq;
      pendingSeq = -1;
      loadLatestFrame(next);
    }
  };

  backImg.onload = () => done(true);
  backImg.onerror = () => done(false);
  backImg.src = url;
}

async function sendAction(payload: Record<string, unknown>): Promise<void> {
  try {
    const resp = await fetch(buildUrl('/api/action'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiToken ? { 'X-Sidecar-Token': apiToken, 'X-Lcu-Token': apiToken } : {}),
      },
      body: JSON.stringify(payload),
    });
    const data = (await resp.json()) as { ok?: boolean; error?: string; state?: ApiState };
    if (data.state) renderState(data.state);
    if (data.ok === false && data.error) showToast(data.error);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '操作失败');
  }
}

function connectEvents(): void {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  const es = new EventSource(buildUrl('/api/events'));
  eventSource = es;

  es.addEventListener('open', () => {
    void fetch(buildUrl('/api/state'), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((st) => {
        if (st) renderState(st as ApiState);
      })
      .catch(() => {});
  });

  es.addEventListener('state', (evt) => {
    try {
      const state = JSON.parse((evt as MessageEvent).data) as ApiState;
      renderState(state);
    } catch {
      // 忽略异常事件
    }
  });

  es.addEventListener('frame', (evt) => {
    try {
      const info = JSON.parse((evt as MessageEvent).data) as { seq?: number };
      if (typeof info.seq === 'number') {
        void loadLatestFrame(info.seq);
      }
    } catch {
      // 忽略异常帧事件
    }
  });
}

function initEvents(): void {
  el.windowSelect.addEventListener('change', () => {
    const val = el.windowSelect.value;
    if (val === 'auto') {
      void sendAction({ action: 'setMode', mode: 'auto' });
    } else if (val.startsWith('win:')) {
      const windowId = Number(val.slice(4));
      if (Number.isFinite(windowId) && windowId > 0) {
        void sendAction({ action: 'setMode', mode: 'manual', windowId });
      }
    }
  });

  el.refreshBtn.addEventListener('click', () => {
    lastLoadedSeq = -1;
    void sendAction({ action: 'refreshWindows' });
    void sendAction({ action: 'restartStream' });
    showToast('已刷新窗口并重连画面流');
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void fetch(buildUrl('/api/state'), { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((st) => {
          if (st) {
            const parsed = st as ApiState;
            renderState(parsed);
            if (parsed.hasFrame) void loadLatestFrame(parsed.frameSeq);
          }
        })
        .catch(() => {});
    }
  });

  el.stopBtn.addEventListener('click', () => {
    void sendAction({ action: 'stopLcu' });
    showToast('已发送停止控制指令');
  });

  el.clearHistoryBtn.addEventListener('click', () => {
    void sendAction({ action: 'clearHistory' });
  });

  el.toggleTimelineBtn.addEventListener('click', () => {
    const collapsed = el.timelinePanel.classList.toggle('collapsed');
    el.timelineChevron.textContent = collapsed ? '▸' : '▾';
  });

  el.themeBtn.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem('lcu_preview_theme', next);
    } catch {
      // 忽略存储限制
    }
  });

  try {
    const saved = localStorage.getItem('lcu_preview_theme');
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
  } catch {
    // 忽略
  }

  window.setInterval(updateElapsed, 200);
  // 兜底轮询：SSE 异常断开时每 2s 同步一次状态和画面
  window.setInterval(() => {
    if (!eventSource || eventSource.readyState !== EventSource.OPEN) {
      void fetch(buildUrl('/api/state'), { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((st) => {
          if (st) renderState(st as ApiState);
        })
        .catch(() => {});
    }
  }, 2000);
}

async function main(): Promise<void> {
  initEvents();
  if (bootstrap?.sidecar) {
    // 首屏立即拉一次状态水合，避免等待 SSE 建立
    void fetch(buildUrl('/api/state'), { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((st) => {
        if (st) renderState(st as ApiState);
      })
      .catch(() => {});
    connectEvents();
    return;
  }

  // MCP App 模式兜底：通过 ext-apps 获取本地 streamOrigin 与 token
  try {
    const app = new App({ name: 'lcu-preview', version: '1.0.0' });
    await app.connect();
    const res = await app.callServerTool({ name: 'lcu_ui_get_state', arguments: {} });
    const sc = res?.structuredContent as { streamOrigin?: string; token?: string; state?: ApiState } | undefined;
    if (sc?.streamOrigin && sc?.token) {
      apiOrigin = sc.streamOrigin;
      apiToken = sc.token;
    }
    if (sc?.state) renderState(sc.state);
    connectEvents();
  } catch {
    connectEvents();
  }
}

void main();
