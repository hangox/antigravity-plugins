import { createFrameBuffer } from './frame-buffer.ts';
/**
 * Ego Browser Preview 右侧辅助面板前端逻辑
 * - 使用 @modelcontextprotocol/ext-apps 与宿主通信、适配浅色/暗色主题
 * - 通过 SSE 订阅本地 127.0.0.1 实时流，使用双缓冲 Image.decode() 实现零闪烁画面预览
 * - 支持一键弹出/收回屏幕右下角系统级置顶悬浮小窗（PiP）
 * - 支持画面点击打红点批注，落盘 PNG 并通过 updateModelContext() 挂为纠偏 pill
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface EgoSpaceInfo {
  id: number;
  name: string;
  ownership: string;
  profileName?: string;
  recentTabTitles?: string[];
}

interface EgoTabInfo {
  label: string;
  title: string;
  url: string;
  active: boolean;
}

interface EgoMonitorState {
  status: 'idle' | 'working' | 'waiting_user' | 'paused' | 'disconnected' | 'error';
  connected: boolean;
  paused: boolean;
  pipOpen: boolean;
  pipSupported: boolean;
  intervalMs: number;
  qualityPreset?: 'auto' | 'standard' | 'hd' | 'ultra';
  followMode?: 'auto' | 'pinned';
  activeSpaceId: number | null;
  activeSpaceName: string;
  activeSpaceOwnership: string;
  selectedTabLabel: string;
  url: string;
  title: string;
  spaces: EgoSpaceInfo[];
  tabs: EgoTabInfo[];
  frameSeq: number;
  frameTs: number;
  frameWidth: number;
  frameHeight: number;
  imageWidth?: number;
  imageHeight?: number;
  frameFormat?: 'jpeg' | 'png';
  fps: number;
  lastError: string;
  subscriberCount: number;
}

interface ScreenAnnotation {
  id: string;
  index: number;
  spaceName: string;
  url: string;
  xPct: number;
  yPct: number;
  xPx: number;
  yPx: number;
  comment: string;
  framePath: string;
}

declare global {
  interface Window {
    __EBP_SIDECAR__?: { token?: string };
  }
}

const els = {
  statusDot: document.getElementById('statusDot') as HTMLElement,
  statusText: document.getElementById('statusText') as HTMLElement,
  topbar: document.querySelector('.topbar') as HTMLElement,
  root: document.querySelector('.app') as HTMLElement,
  spaceStrip: document.getElementById('spaceStrip') as HTMLElement,
  spaceChips: document.getElementById('spaceChips') as HTMLElement,
  autoFollowBtn: document.getElementById('autoFollowBtn') as HTMLButtonElement,
  interactBtn: document.getElementById('interactBtn') as HTMLButtonElement,
  pipBtn: document.getElementById('pipBtn') as HTMLButtonElement,
  handOffBtn: document.getElementById('handOffBtn') as HTMLButtonElement,
  focusBtn: document.getElementById('focusBtn') as HTMLButtonElement,
  annotateBtn: document.getElementById('annotateBtn') as HTMLButtonElement,
  pauseBtn: document.getElementById('pauseBtn') as HTMLButtonElement,
  qualitySelect: document.getElementById('qualitySelect') as HTMLSelectElement,
  fpsSelect: document.getElementById('fpsSelect') as HTMLSelectElement,
  subbar: document.getElementById('subbar') as HTMLElement,
  tabStrip: document.getElementById('tabStrip') as HTMLElement,
  navBackBtn: document.getElementById('navBackBtn') as HTMLButtonElement,
  navForwardBtn: document.getElementById('navForwardBtn') as HTMLButtonElement,
  navReloadBtn: document.getElementById('navReloadBtn') as HTMLButtonElement,
  urlInput: document.getElementById('urlInput') as HTMLInputElement,
  fpsStat: document.getElementById('fpsStat') as HTMLElement,
  waitBanner: document.getElementById('waitBanner') as HTMLElement,
  takeOverBtn: document.getElementById('takeOverBtn') as HTMLButtonElement,
  waitFocusBtn: document.getElementById('waitFocusBtn') as HTMLButtonElement,
  annotateBanner: document.getElementById('annotateBanner') as HTMLElement,
  cancelAnnotateBtn: document.getElementById('cancelAnnotateBtn') as HTMLButtonElement,
  errBanner: document.getElementById('errBanner') as HTMLElement,
  errText: document.getElementById('errText') as HTMLElement,
  retryBtn: document.getElementById('retryBtn') as HTMLButtonElement,
  stageWrap: document.getElementById('stageWrap') as HTMLElement,
  frameBox: document.getElementById('frameBox') as HTMLElement,
  imgA: document.getElementById('imgA') as HTMLImageElement,
  imgB: document.getElementById('imgB') as HTMLImageElement,
  pinOverlay: document.getElementById('pinOverlay') as HTMLElement,
  imeSink: document.getElementById('imeSink') as HTMLInputElement,
  emptyState: document.getElementById('emptyState') as HTMLElement,
  emptyTitle: document.getElementById('emptyTitle') as HTMLElement,
  emptyDesc: document.getElementById('emptyDesc') as HTMLElement,
  emptyPipBtn: document.getElementById('emptyPipBtn') as HTMLButtonElement,
  emptyRefreshBtn: document.getElementById('emptyRefreshBtn') as HTMLButtonElement,
  annoDock: document.getElementById('annoDock') as HTMLElement,
  annoChips: document.getElementById('annoChips') as HTMLElement,
  sendAllBtn: document.getElementById('sendAllBtn') as HTMLButtonElement,
  clearAnnoBtn: document.getElementById('clearAnnoBtn') as HTMLButtonElement,
  annoModal: document.getElementById('annoModal') as HTMLElement,
  annoModalTitle: document.getElementById('annoModalTitle') as HTMLElement,
  annoMeta: document.getElementById('annoMeta') as HTMLElement,
  annoPreview: document.getElementById('annoPreview') as HTMLImageElement,
  annoInput: document.getElementById('annoInput') as HTMLTextAreaElement,
  annoCancelBtn: document.getElementById('annoCancelBtn') as HTMLButtonElement,
  annoSaveBtn: document.getElementById('annoSaveBtn') as HTMLButtonElement,
  toast: document.getElementById('toast') as HTMLElement,
};

const app = new App({ name: 'Ego Browser Preview', version: '1.3.0' }, {});
const CLIENT_ID = `pane-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const state = {
  mode: 'mcp' as 'mcp' | 'sidecar',
  streamOrigin: '',
  token: '',
  initialSpaceName: '',
  appliedInitialSpace: false,
  monitor: null as EgoMonitorState | null,
  eventSource: null as EventSource | null,
  interacting: true,
  annotating: false,
  urlEditing: false,
  composing: false,
  annotations: [] as ScreenAnnotation[],
  pendingAnno: null as {
    xPct: number;
    yPct: number;
    xPx: number;
    yPx: number;
    dataUrl: string;
  } | null,
  hostCaps: { message: false, updateModelContext: false },
};

let toastTimer: ReturnType<typeof setTimeout> | null = null;

function showToast(text: string): void {
  els.toast.textContent = text;
  els.toast.classList.remove('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2400);
}

function getStatusLabel(status: EgoMonitorState['status']): string {
  switch (status) {
    case 'working':
      return '预览中';
    case 'waiting_user':
      return '等你接管';
    case 'paused':
      return '已暂停';
    case 'disconnected':
      return '未连接';
    case 'error':
      return '异常';
    default:
      return '待机';
  }
}

const frames = createFrameBuffer(els.imgA, els.imgB, buildFrameUrl, () => {
  els.frameBox.classList.remove('hidden');
  els.emptyState.classList.add('hidden');
  els.annotateBtn.disabled = false;
});

function normalizeFpsOptionValue(intervalMs: number): string {
  if (intervalMs <= 50) return '42';
  if (intervalMs <= 95) return '66';
  if (intervalMs <= 200) return '125';
  return '333';
}

function updateFpsStat(m: EgoMonitorState): void {
  if (m.status !== 'working') {
    els.fpsStat.textContent = '';
    return;
  }
  const w = m.imageWidth || m.frameWidth;
  const h = m.imageHeight || m.frameHeight;
  const dim = w > 0 && h > 0 ? ` · ${w}×${h}` : '';
  const fmt = m.frameFormat === 'png' ? ' · PNG' : '';
  els.fpsStat.textContent = `${m.fps.toFixed(1)} FPS${dim}${fmt}`;
}

/** 渲染顶栏、空间列表、Tab 栏、空状态与提示条 */
function renderMonitor(m: EgoMonitorState): void {
  const prev = state.monitor;
  state.monitor = m;
  if (prev && prev.activeSpaceId !== m.activeSpaceId) frames.reset();
  els.root.classList.toggle('idle', m.activeSpaceId === null);

  els.statusDot.className = `dot ${m.status}`;
  if (prev?.status !== m.status) els.statusText.textContent = getStatusLabel(m.status);

  // 浮窗按钮
  els.pipBtn.disabled = !m.pipSupported;
  els.pipBtn.title = m.pipOpen ? '收回浮窗' : '弹出浮窗';
  els.pipBtn.setAttribute('aria-label', els.pipBtn.title);
  els.pipBtn.classList.toggle('active', m.pipOpen);
  els.emptyPipBtn.disabled = !m.pipSupported;
  els.emptyPipBtn.textContent = m.pipOpen ? '收回浮窗' : '打开浮窗';

  // 画质与帧率选择同步
  const targetQuality = m.qualityPreset ?? 'auto';
  if (els.qualitySelect.value !== targetQuality) {
    els.qualitySelect.value = targetQuality;
  }
  const targetInterval = normalizeFpsOptionValue(m.intervalMs);
  if (els.fpsSelect.value !== targetInterval) {
    els.fpsSelect.value = targetInterval;
  }

  // 多 Space 可视标签栏（仅显示 Agent / 等待接管空间，一点即切）
  const trackable = m.spaces.filter(
    (s) => s.ownership === 'agent' || s.ownership === 'agentDelegatedToUser'
  );
  els.root.classList.toggle('single', trackable.length === 1 && trackable[0].id === m.activeSpaceId);
  els.autoFollowBtn.classList.toggle('hidden', trackable.length <= 1 || m.followMode !== 'pinned');
  if (prev?.activeSpaceName !== m.activeSpaceName) els.topbar.dataset.space = m.activeSpaceName;
  els.spaceStrip.classList.toggle('hidden', trackable.length === 0);
  const spacesChanged = !prev || prev.activeSpaceId !== m.activeSpaceId || JSON.stringify(prev.spaces) !== JSON.stringify(m.spaces);
  if (spacesChanged || prev?.tabs.length !== m.tabs.length) {
    els.spaceChips.innerHTML = '';
    for (const sp of trackable) {
      const chip = document.createElement('button');
      chip.type = 'button';
      const isActive = sp.id === m.activeSpaceId;
      chip.className = `space-chip${isActive ? ' active' : ''}${sp.ownership === 'agentDelegatedToUser' ? ' waiting_user' : ''}`;
      const dot = document.createElement('span');
      dot.className = 'chip-dot';
      const label = document.createElement('span');
      label.textContent = sp.name || `任务 #${sp.id}`;
      chip.appendChild(dot);
      chip.appendChild(label);
      if (isActive && m.tabs.length > 0) {
        const cnt = document.createElement('span');
        cnt.className = 'chip-count';
        cnt.textContent = `${m.tabs.length}`;
        chip.appendChild(cnt);
      } else if (sp.ownership === 'agentDelegatedToUser') {
        const cnt = document.createElement('span');
        cnt.className = 'chip-count';
        cnt.textContent = '接管中';
        chip.appendChild(cnt);
      }
      chip.disabled = isActive;
      chip.title = `${sp.name || `任务 #${sp.id}`} (${sp.ownership})`;
      chip.addEventListener('click', () => {
        if (sp.id !== m.activeSpaceId) {
          void sendControl({ action: 'selectSpace', spaceId: sp.id });
        }
      });
      els.spaceChips.appendChild(chip);
    }
  }

  // 如果 URL query 指定了 ?space=<name>，直接交由服务端按名称切换并锁定（不依赖当前是否已出现在列表中）
  if (state.initialSpaceName && !state.appliedInitialSpace && state.streamOrigin) {
    state.appliedInitialSpace = true;
    void sendControl({ action: 'selectSpace', spaceName: state.initialSpaceName });
  }

  const hasSpace = m.activeSpaceId !== null;
  const canControl = hasSpace && m.activeSpaceOwnership === 'agent';
  els.interactBtn.disabled = !canControl;
  els.interactBtn.textContent = state.interacting && canControl ? '互动' : '只看';
  els.interactBtn.classList.toggle('interact-active', state.interacting && canControl && !state.annotating);
  els.stageWrap.classList.toggle('interacting', state.interacting && canControl && !state.annotating);
  els.navBackBtn.disabled = !canControl;
  els.navForwardBtn.disabled = !canControl;
  els.navReloadBtn.disabled = !canControl;
  els.urlInput.disabled = !canControl;
  els.handOffBtn.disabled = !hasSpace;
  els.handOffBtn.textContent = m.status === 'waiting_user' ? '去操作' : '接管';
  els.pauseBtn.disabled = !hasSpace || m.status === 'waiting_user';
  els.pauseBtn.title = m.paused ? '继续预览' : '暂停预览';
  els.pauseBtn.setAttribute('aria-label', els.pauseBtn.title);
  els.pauseBtn.classList.toggle('paused', m.paused);
  els.annotateBtn.disabled = !hasSpace || !frames.ready;

  // Tab 与地址栏
  els.subbar.classList.toggle('hidden', !hasSpace);
  if (hasSpace) {
    if (!prev || prev.activeSpaceId !== m.activeSpaceId || prev.selectedTabLabel !== m.selectedTabLabel ||
        JSON.stringify(prev.tabs) !== JSON.stringify(m.tabs)) {
      els.tabStrip.innerHTML = '';
      for (const tab of m.tabs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `tab-chip${tab.label === m.selectedTabLabel ? ' active' : ''}`;
        btn.textContent = tab.title || tab.url || tab.label;
        btn.title = `${tab.title}\n${tab.url}`;
        btn.addEventListener('click', () => void sendControl({ action: 'selectTab', tabLabel: tab.label }));
        els.tabStrip.appendChild(btn);
      }
    }
    if (!state.urlEditing) {
      els.urlInput.value = m.url || '';
      els.urlInput.title = `${m.title}\n${m.url}`;
    }
    updateFpsStat(m);
  }

  els.waitBanner.classList.toggle('hidden', m.status !== 'waiting_user');
  els.errBanner.classList.toggle('hidden', !m.lastError);
  if (m.lastError) {
    els.errText.textContent = m.lastError;
  }

  // 空状态与用户空间只读展示
  const showFrame = hasSpace && frames.ready;
  els.frameBox.classList.toggle('hidden', !showFrame);
  els.emptyState.classList.toggle('hidden', showFrame);
  if (!showFrame) {
    if (m.status === 'waiting_user' && hasSpace) {
      els.emptyTitle.textContent = '当前任务由你在 Ego 中接管';
      els.emptyDesc.textContent = '人工操作期间暂停抓帧；点击上方「切回面板」可恢复预览，或点上方标签切换其他任务。';
    } else if (hasSpace) {
      els.emptyTitle.textContent = '正在加载任务画面…';
      els.emptyDesc.textContent = `已切换到「${m.activeSpaceName || `#${m.activeSpaceId}`}」，等待首帧返回。`;
    } else {
      els.emptyTitle.textContent = '等待浏览器任务';
      els.emptyDesc.textContent = '任务开始后，画面会自动显示在这里。';
    }
  }

  if (hasSpace && m.frameSeq > 0) {
    void loadFrame(m.frameSeq);
  }
}

function buildFrameUrl(seq: number): string {
  const qp = state.token ? `token=${encodeURIComponent(state.token)}&` : '';
  return `${state.streamOrigin}/api/frame?${qp}seq=${seq}`;
}

function buildEventsUrl(): string {
  const params = new URLSearchParams();
  if (state.token) params.set('token', state.token);
  params.set('clientId', CLIENT_ID);
  return `${state.streamOrigin}/api/events?${params.toString()}`;
}

/** 上报主面板当前可见性与物理像素尺寸（用于 Retina 分桶与多端可见性仲裁） */
async function reportClientView(visibleOverride?: boolean, keepalive = false): Promise<void> {
  if (!state.streamOrigin) return;
  if (state.mode === 'mcp' && !state.token) return;
  const visible = typeof visibleOverride === 'boolean' ? visibleOverride : !document.hidden;
  const dpr = window.devicePixelRatio || 1;
  const box = els.stageWrap.getBoundingClientRect();
  const physicalWidth = Math.round((box.width || window.innerWidth || 0) * dpr);
  const physicalHeight = Math.round((box.height || window.innerHeight || 0) * dpr);
  try {
    const qp = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
    await fetch(`${state.streamOrigin}/api/action${qp}`, {
      method: 'POST',
      headers: buildApiHeaders(),
      credentials: state.mode === 'sidecar' ? 'same-origin' : 'omit',
      keepalive,
      body: JSON.stringify({
        action: 'reportClientView',
        clientId: CLIENT_ID,
        surface: 'pane',
        visible,
        physicalWidth,
        physicalHeight,
      }),
    });
  } catch {
    // 静默忽略网络波动
  }
}

function buildApiHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (state.token) {
    if (state.mode === 'sidecar') {
      headers['X-Sidecar-Token'] = state.token;
    } else {
      headers['X-Ego-Token'] = state.token;
    }
  }
  return headers;
}

/** 高频交互直连本地 HTTP /api/action（低延迟，不占 MCP 24 并发槽位） */
async function sendFastAction(payload: Record<string, unknown>): Promise<boolean> {
  if (!state.streamOrigin) return false;
  try {
    const qp = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
    const res = await fetch(`${state.streamOrigin}/api/action${qp}`, {
      method: 'POST',
      headers: buildApiHeaders(),
      credentials: state.mode === 'sidecar' ? 'same-origin' : 'omit',
      body: JSON.stringify(payload),
    });
    const json = (await res.json()) as { ok?: boolean; error?: string; state?: EgoMonitorState };
    if (json?.state) renderMonitor(json.state);
    if (json?.ok === false && json?.error) {
      showToast(json.error);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function loadFrame(seq: number) {
  if (!state.streamOrigin || (state.mode === 'mcp' && !state.token)) return;
  if (state.monitor?.activeSpaceId === null) return;
  return frames.load(seq);
}

/** 连接到本地 SSE 实时事件流 */
function connectStream(): void {
  if (!state.streamOrigin) return;
  if (state.mode === 'mcp' && !state.token) return;
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
  frames.reset();
  const url = buildEventsUrl();
  const es = new EventSource(url);
  state.eventSource = es;

  es.addEventListener('open', () => {
    void reportClientView();
  });

  es.addEventListener('state', (ev) => {
    try {
      const m = JSON.parse((ev as MessageEvent).data) as EgoMonitorState;
      renderMonitor(m);
    } catch {
      // 忽略异常消息
    }
  });

  es.addEventListener('frame', (ev) => {
    try {
      const f = JSON.parse((ev as MessageEvent).data) as {
        seq?: number;
        width?: number;
        height?: number;
        imageWidth?: number;
        imageHeight?: number;
        format?: 'jpeg' | 'png';
        fps?: number;
      };
      if (state.monitor) {
        if (typeof f.width === 'number' && f.width > 0) state.monitor.frameWidth = f.width;
        if (typeof f.height === 'number' && f.height > 0) state.monitor.frameHeight = f.height;
        if (typeof f.imageWidth === 'number' && f.imageWidth > 0) state.monitor.imageWidth = f.imageWidth;
        if (typeof f.imageHeight === 'number' && f.imageHeight > 0) state.monitor.imageHeight = f.imageHeight;
        if (f.format === 'png' || f.format === 'jpeg') state.monitor.frameFormat = f.format;
        if (typeof f.fps === 'number') state.monitor.fps = f.fps;
        updateFpsStat(state.monitor);
      }
      if (typeof f?.seq === 'number') {
        void loadFrame(f.seq);
      }
    } catch {
      // 忽略异常消息
    }
  });

  es.onerror = () => {
    // EventSource 会自动重连，这里仅兜底刷新一次
    if (state.mode === 'sidecar') {
      void fetchStateViaHttp();
    } else {
      void fetchStateViaMcp(false);
    }
  };
}

async function fetchStateViaHttp(): Promise<void> {
  if (!state.streamOrigin) return;
  try {
    const qp = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
    const res = await fetch(`${state.streamOrigin}/api/state${qp}`, {
      headers: buildApiHeaders(),
      credentials: 'same-origin',
    });
    if (res.ok) {
      renderMonitor((await res.json()) as EgoMonitorState);
    }
  } catch {
    // 忽略短暂断连
  }
}

/** 通过本地 HTTP API（Sidecar 模式）或 MCP app-only 工具发送控制命令 */
async function sendControl(payload: {
  action:
    | 'selectSpace'
    | 'autoFollow'
    | 'selectTab'
    | 'pause'
    | 'resume'
    | 'setInterval'
    | 'setQuality'
    | 'reportClientView'
    | 'handOff'
    | 'takeOver'
    | 'focusEgo'
    | 'togglePip'
    | 'openPip'
    | 'closePip'
    | 'captureNow'
    | 'refreshSpaces';
  spaceId?: number;
  spaceName?: string;
  tabLabel?: string;
  intervalMs?: number;
  quality?: 'auto' | 'standard' | 'hd' | 'ultra';
  clientId?: string;
  surface?: 'pane' | 'pip';
  visible?: boolean;
  physicalWidth?: number;
  physicalHeight?: number;
}): Promise<void> {
  if (state.mode === 'sidecar') {
    try {
      const qp = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
      const res = await fetch(`${state.streamOrigin}/api/action${qp}`, {
        method: 'POST',
        headers: buildApiHeaders(),
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as { ok?: boolean; error?: string; state?: EgoMonitorState };
      if (json?.state) renderMonitor(json.state);
      if (json?.ok === false && json?.error) showToast(json.error);
    } catch (err) {
      showToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }

  try {
    const res = await app.callServerTool({
      name: 'ego_control',
      arguments: payload,
    });
    const sc = res?.structuredContent as {
      ok?: boolean;
      error?: string;
      state?: EgoMonitorState;
      streamOrigin?: string;
      token?: string;
    } | undefined;
    if (sc?.streamOrigin && sc?.token && (state.token !== sc.token || state.streamOrigin !== sc.streamOrigin)) {
      state.streamOrigin = sc.streamOrigin;
      state.token = sc.token;
      connectStream();
    }
    if (sc?.state) {
      renderMonitor(sc.state);
    }
    if (sc?.ok === false && sc?.error) {
      showToast(sc.error);
    }
  } catch (err) {
    showToast(`操作失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function fetchStateViaMcp(refresh = true): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: 'ego_get_state',
      arguments: { refresh },
    });
    const sc = res?.structuredContent as {
      streamOrigin?: string;
      token?: string;
      state?: EgoMonitorState;
    } | undefined;
    if (sc?.streamOrigin && sc?.token) {
      const changed = sc.streamOrigin !== state.streamOrigin || sc.token !== state.token;
      state.streamOrigin = sc.streamOrigin;
      state.token = sc.token;
      if (changed) connectStream();
    }
    if (sc?.state) renderMonitor(sc.state);
  } catch {
    // 忽略初次连接时的短暂失败
  }
}

function setAnnotating(next: boolean): void {
  state.annotating = next;
  els.stageWrap.classList.toggle('annotating', next);
  els.annotateBtn.classList.toggle('annotate-active', next);
  els.annotateBanner.classList.toggle('hidden', !next);
  const canControl = Boolean(state.monitor && state.monitor.activeSpaceOwnership === 'agent');
  els.interactBtn.classList.toggle('interact-active', state.interacting && canControl && !next);
  els.stageWrap.classList.toggle('interacting', state.interacting && canControl && !next);
}

function isInteractiveActive(): boolean {
  return (
    state.interacting &&
    !state.annotating &&
    Boolean(state.monitor && state.monitor.activeSpaceOwnership === 'agent') &&
    frames.ready
  );
}

function showClickRipple(clientX: number, clientY: number): void {
  const box = els.frameBox.getBoundingClientRect();
  const el = document.createElement('span');
  el.className = 'click-ripple';
  el.style.left = `${clientX - box.left}px`;
  el.style.top = `${clientY - box.top}px`;
  els.frameBox.appendChild(el);
  setTimeout(() => el.remove(), 320);
}

function toNormalizedCoords(clientX: number, clientY: number): { xRatio: number; yRatio: number } | null {
  const rect = getRenderedImageRect(frames.image);
  if (!rect) return null;
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    return null;
  }
  return {
    xRatio: Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)),
    yRatio: Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)),
  };
}

/** 计算 object-fit: contain 下图像真实渲染矩形 */
function getRenderedImageRect(img: HTMLImageElement): DOMRect | null {
  if (!img.naturalWidth || !img.naturalHeight) return null;
  const box = img.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;
  const imgRatio = img.naturalWidth / img.naturalHeight;
  const boxRatio = box.width / box.height;
  let w = box.width;
  let h = box.height;
  let left = box.left;
  let top = box.top;
  if (boxRatio > imgRatio) {
    w = box.height * imgRatio;
    left = box.left + (box.width - w) / 2;
  } else {
    h = box.width / imgRatio;
    top = box.top + (box.height - h) / 2;
  }
  return new DOMRect(left, top, w, h);
}

/** 将当前帧与红点标注合成 PNG Data URL */
function composeAnnotatedPng(
  img: HTMLImageElement,
  xPct: number,
  yPct: number,
  index: number
): string {
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建 Canvas 上下文');
  ctx.drawImage(img, 0, 0, w, h);

  const cx = (xPct / 100) * w;
  const cy = (yPct / 100) * h;
  const r = Math.max(14, Math.round(Math.min(w, h) * 0.024));

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r + 4, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(239, 68, 68, 0.28)';
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = '#ef4444';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();

  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${Math.round(r * 1.1)}px -apple-system, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(index), cx, cy + 1);
  ctx.restore();

  return canvas.toDataURL('image/png');
}

function formatAnnotationBlock(item: ScreenAnnotation): string {
  const lines = [
    `### Ego 浏览器批注纠偏 #${item.index}`,
    `- 任务空间: \`${item.spaceName || '-'}\``,
    `- 页面 URL: ${item.url || '-'}`,
    `- 标注位置: (${item.xPct.toFixed(1)}%, ${item.yPct.toFixed(1)}%) ≈ (${item.xPx}, ${item.yPx}) px`,
  ];
  if (item.framePath) lines.push(`- 截帧: \`${item.framePath}\``);
  lines.push(`- 纠偏意见: ${item.comment}`);
  return lines.join('\n');
}

async function syncPillsToHost(): Promise<void> {
  if (!state.hostCaps.updateModelContext) return;
  const content = state.annotations.map((item) => {
    const snippet = item.comment.replace(/\s+/g, ' ').slice(0, 18);
    return {
      type: 'text' as const,
      text: formatAnnotationBlock(item),
      _meta: {
        'com.google.antigravity/ui': {
          label: `🎯 Ego #${item.index} · ${snippet}`,
          description: `${item.spaceName || 'ego'} (${item.xPct.toFixed(0)}%, ${item.yPct.toFixed(0)}%)`,
        },
      },
    };
  });
  try {
    await app.updateModelContext({ content });
  } catch (err) {
    console.error('[ego-browser-preview] updateModelContext 失败:', err);
  }
}

function renderAnnotationDock(): void {
  const has = state.annotations.length > 0;
  els.annoDock.classList.toggle('hidden', !has);
  els.sendAllBtn.classList.toggle('hidden', !has || !state.hostCaps.message);
  els.annoChips.innerHTML = '';
  for (const item of state.annotations) {
    const chip = document.createElement('span');
    chip.className = 'anno-chip';
    const label = document.createElement('span');
    label.textContent = `#${item.index} ${item.comment.slice(0, 16)}`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.textContent = '×';
    rm.title = '移除此条批注';
    rm.addEventListener('click', () => {
      state.annotations = state.annotations.filter((a) => a.id !== item.id);
      renderAnnotationDock();
      void syncPillsToHost();
    });
    chip.appendChild(label);
    chip.appendChild(rm);
    els.annoChips.appendChild(chip);
  }
}

function handleStageClick(ev: MouseEvent): void {
  if (!state.annotating) return;
  const img = frames.image;
  const rect = getRenderedImageRect(img);
  if (!rect) return;
  if (ev.clientX < rect.left || ev.clientX > rect.right || ev.clientY < rect.top || ev.clientY > rect.bottom) {
    return;
  }
  const xPct = ((ev.clientX - rect.left) / rect.width) * 100;
  const yPct = ((ev.clientY - rect.top) / rect.height) * 100;
  const m = state.monitor;
  const xPx = Math.round(((xPct / 100) * (m?.frameWidth || img.naturalWidth)) || 0);
  const yPx = Math.round(((yPct / 100) * (m?.frameHeight || img.naturalHeight)) || 0);
  const nextIndex = state.annotations.length + 1;

  try {
    const dataUrl = composeAnnotatedPng(img, xPct, yPct, nextIndex);
    state.pendingAnno = { xPct, yPct, xPx, yPx, dataUrl };
    els.annoModalTitle.textContent = `添加画面批注纠偏 #${nextIndex}`;
    els.annoMeta.textContent = `位置 (${xPct.toFixed(1)}%, ${yPct.toFixed(1)}%) · ${xPx}×${yPx}px`;
    els.annoPreview.src = dataUrl;
    els.annoInput.value = '';
    els.annoModal.classList.remove('hidden');
    els.annoInput.focus();
  } catch (err) {
    showToast(`截图失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function savePendingAnnotation(): Promise<void> {
  const pending = state.pendingAnno;
  if (!pending) return;
  const comment = els.annoInput.value.trim();
  if (!comment) {
    showToast('请输入纠偏意见');
    return;
  }
  els.annoSaveBtn.disabled = true;
  let framePath = '';
  try {
    const res = await app.callServerTool({
      name: 'ego_save_annotation',
      arguments: { pngBase64: pending.dataUrl },
    });
    const sc = res?.structuredContent as { ok?: boolean; path?: string; error?: string } | undefined;
    if (sc?.ok && sc.path) {
      framePath = sc.path;
    } else if (sc?.error) {
      showToast(`截帧保存失败（已保留文本批注）: ${sc.error}`);
    }
  } catch {
    // 忽略落盘失败，仍允许挂文字 pill
  } finally {
    els.annoSaveBtn.disabled = false;
  }

  const item: ScreenAnnotation = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    index: state.annotations.length + 1,
    spaceName: state.monitor?.activeSpaceName ?? '',
    url: state.monitor?.url ?? '',
    xPct: pending.xPct,
    yPct: pending.yPct,
    xPx: pending.xPx,
    yPx: pending.yPx,
    comment,
    framePath,
  };
  state.annotations.push(item);
  state.pendingAnno = null;
  els.annoModal.classList.add('hidden');
  setAnnotating(false);
  renderAnnotationDock();
  await syncPillsToHost();
  showToast(state.hostCaps.updateModelContext ? '已添加到对话上下文' : '已添加到本面板');
}

// ── 事件绑定 ──
els.interactBtn.addEventListener('click', () => {
  state.interacting = !state.interacting;
  if (state.interacting && state.annotating) {
    setAnnotating(false);
  }
  if (state.monitor) renderMonitor(state.monitor);
  showToast(state.interacting ? '已开启互动模式：可直接点击/滚动/输入' : '已切换为只看模式（防误触）');
});
els.pipBtn.addEventListener('click', () => void sendControl({ action: 'togglePip' }));
els.autoFollowBtn.addEventListener('click', () => void sendControl({ action: 'autoFollow' }));
els.emptyPipBtn.addEventListener('click', () => void sendControl({ action: 'togglePip' }));
els.emptyRefreshBtn.addEventListener('click', () => void sendControl({ action: 'refreshSpaces' }));
els.handOffBtn.addEventListener('click', () => void sendControl({ action: 'handOff' }));
els.takeOverBtn.addEventListener('click', () => void sendControl({ action: 'takeOver' }));
els.focusBtn.addEventListener('click', () => void sendControl({ action: 'focusEgo' }));
els.waitFocusBtn.addEventListener('click', () => void sendControl({ action: 'focusEgo' }));
els.retryBtn.addEventListener('click', () => void sendControl({ action: 'captureNow' }));
els.navBackBtn.addEventListener('click', () => void sendFastAction({ action: 'navigate', op: 'back' }));
els.navForwardBtn.addEventListener('click', () => void sendFastAction({ action: 'navigate', op: 'forward' }));
els.navReloadBtn.addEventListener('click', () => void sendFastAction({ action: 'navigate', op: 'reload' }));
els.urlInput.addEventListener('focus', () => {
  state.urlEditing = true;
  els.urlInput.select();
});
els.urlInput.addEventListener('blur', () => {
  state.urlEditing = false;
  if (state.monitor) els.urlInput.value = state.monitor.url || '';
});
els.urlInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const target = els.urlInput.value.trim();
    if (target) {
      void sendFastAction({ action: 'navigate', op: 'goto', url: target });
    }
    state.urlEditing = false;
    els.urlInput.blur();
  } else if (e.key === 'Escape') {
    state.urlEditing = false;
    if (state.monitor) els.urlInput.value = state.monitor.url || '';
    els.urlInput.blur();
  }
});
els.pauseBtn.addEventListener('click', () => {
  const paused = state.monitor?.paused ?? false;
  void sendControl({ action: paused ? 'resume' : 'pause' });
});
els.qualitySelect.addEventListener('change', () => {
  const val = els.qualitySelect.value;
  if (val === 'auto' || val === 'standard' || val === 'hd' || val === 'ultra') {
    void sendControl({ action: 'setQuality', quality: val });
  }
});
els.fpsSelect.addEventListener('change', () => {
  const ms = Number(els.fpsSelect.value);
  if (Number.isFinite(ms)) void sendControl({ action: 'setInterval', intervalMs: ms });
});

// 监听舞台尺寸变化（300ms 防抖）与页面可见性变化，上报服务端仲裁清晰度与待机策略
let resizeReportTimer: ReturnType<typeof setTimeout> | null = null;
if (typeof ResizeObserver === 'function') {
  const ro = new ResizeObserver(() => {
    if (resizeReportTimer) clearTimeout(resizeReportTimer);
    resizeReportTimer = setTimeout(() => {
      resizeReportTimer = null;
      void reportClientView();
    }, 300);
  });
  ro.observe(els.stageWrap);
}
document.addEventListener('visibilitychange', () => {
  void reportClientView();
});
window.addEventListener('pagehide', () => {
  void reportClientView(false, true);
});
els.annotateBtn.addEventListener('click', () => setAnnotating(!state.annotating));
els.cancelAnnotateBtn.addEventListener('click', () => setAnnotating(false));
els.frameBox.addEventListener('click', handleStageClick);

// ── 预览画面远程鼠标交互（单击/双击/右键/拖拽/滚轮） ──
let dragState: {
  startX: number;
  startY: number;
  button: 'left' | 'right' | 'middle';
  dragging: boolean;
  lastMoveTs: number;
  startRatio: { xRatio: number; yRatio: number };
} | null = null;
let wheelTimer: ReturnType<typeof setTimeout> | null = null;
let wheelAccX = 0;
let wheelAccY = 0;
let wheelRatio = { xRatio: 0.5, yRatio: 0.5 };

els.frameBox.addEventListener('mousedown', (e) => {
  if (!isInteractiveActive()) return;
  const ratio = toNormalizedCoords(e.clientX, e.clientY);
  if (!ratio) return;
  e.preventDefault();
  const button: 'left' | 'right' | 'middle' =
    e.button === 2 ? 'right' : e.button === 1 ? 'middle' : 'left';
  dragState = {
    startX: e.clientX,
    startY: e.clientY,
    button,
    dragging: false,
    lastMoveTs: 0,
    startRatio: ratio,
  };
  els.imeSink.focus({ preventScroll: true });
});

window.addEventListener('mousemove', (e) => {
  if (!dragState || !isInteractiveActive()) return;
  const dist = Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY);
  const ratio = toNormalizedCoords(e.clientX, e.clientY);
  if (!ratio) return;
  if (!dragState.dragging && dist > 6 && dragState.button === 'left') {
    dragState.dragging = true;
    void sendFastAction({
      action: 'mouseInput',
      kind: 'down',
      xRatio: dragState.startRatio.xRatio,
      yRatio: dragState.startRatio.yRatio,
      button: 'left',
    });
  }
  if (dragState.dragging) {
    const now = Date.now();
    if (now - dragState.lastMoveTs >= 50) {
      dragState.lastMoveTs = now;
      void sendFastAction({
        action: 'mouseInput',
        kind: 'move',
        xRatio: ratio.xRatio,
        yRatio: ratio.yRatio,
        button: 'left',
      });
    }
  }
});

window.addEventListener('mouseup', (e) => {
  if (!dragState) return;
  const current = dragState;
  dragState = null;
  if (!isInteractiveActive()) return;
  const ratio = toNormalizedCoords(e.clientX, e.clientY) ?? current.startRatio;
  if (current.dragging) {
    void sendFastAction({
      action: 'mouseInput',
      kind: 'up',
      xRatio: ratio.xRatio,
      yRatio: ratio.yRatio,
      button: current.button,
    });
  } else {
    showClickRipple(e.clientX, e.clientY);
    void sendFastAction({
      action: 'mouseInput',
      kind: 'click',
      xRatio: ratio.xRatio,
      yRatio: ratio.yRatio,
      button: current.button,
      clickCount: 1,
    });
  }
});

els.frameBox.addEventListener('dblclick', (e) => {
  if (!isInteractiveActive()) return;
  const ratio = toNormalizedCoords(e.clientX, e.clientY);
  if (!ratio) return;
  e.preventDefault();
  showClickRipple(e.clientX, e.clientY);
  void sendFastAction({
    action: 'mouseInput',
    kind: 'click',
    xRatio: ratio.xRatio,
    yRatio: ratio.yRatio,
    button: 'left',
    clickCount: 2,
  });
});

els.frameBox.addEventListener('contextmenu', (e) => {
  if (!isInteractiveActive()) return;
  const ratio = toNormalizedCoords(e.clientX, e.clientY);
  if (!ratio) return;
  e.preventDefault();
});

els.frameBox.addEventListener(
  'wheel',
  (e) => {
    if (!isInteractiveActive()) return;
    const ratio = toNormalizedCoords(e.clientX, e.clientY);
    if (!ratio) return;
    e.preventDefault();
    wheelAccX += e.deltaX;
    wheelAccY += e.deltaY;
    wheelRatio = ratio;
    if (!wheelTimer) {
      wheelTimer = setTimeout(() => {
        const dx = wheelAccX;
        const dy = wheelAccY;
        wheelAccX = 0;
        wheelAccY = 0;
        wheelTimer = null;
        void sendFastAction({
          action: 'mouseInput',
          kind: 'wheel',
          xRatio: wheelRatio.xRatio,
          yRatio: wheelRatio.yRatio,
          deltaX: dx,
          deltaY: dy,
        });
      }, 60);
    }
  },
  { passive: false }
);

// ── 预览画面远程键盘 & 中文输入（IME） ──
const SPECIAL_KEYS = new Set([
  'Enter',
  'Backspace',
  'Tab',
  'Escape',
  'Delete',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);

els.imeSink.addEventListener('compositionstart', () => {
  state.composing = true;
});
els.imeSink.addEventListener('compositionend', () => {
  state.composing = false;
  const text = els.imeSink.value;
  els.imeSink.value = '';
  if (text && isInteractiveActive()) {
    void sendFastAction({ action: 'keyInput', text });
  }
});
els.imeSink.addEventListener('input', () => {
  if (state.composing) return;
  const text = els.imeSink.value;
  els.imeSink.value = '';
  if (text && isInteractiveActive()) {
    void sendFastAction({ action: 'keyInput', text });
  }
});
els.imeSink.addEventListener('paste', (e) => {
  const pasted = e.clipboardData?.getData('text/plain');
  if (pasted && isInteractiveActive()) {
    e.preventDefault();
    void sendFastAction({ action: 'keyInput', text: pasted });
  }
});
els.imeSink.addEventListener('keydown', (e) => {
  if (!isInteractiveActive() || state.composing || e.isComposing) return;
  if ((e.metaKey || e.ctrlKey) && !e.altKey) {
    const k = e.key.toLowerCase();
    if (['a', 'c', 'x', 'z', 'y'].includes(k)) {
      e.preventDefault();
      void sendFastAction({ action: 'keyInput', chord: `ControlOrMeta+${k}` });
      return;
    }
  }
  if (SPECIAL_KEYS.has(e.key)) {
    e.preventDefault();
    void sendFastAction({ action: 'keyInput', chord: e.key });
  }
});
els.annoCancelBtn.addEventListener('click', () => {
  state.pendingAnno = null;
  els.annoModal.classList.add('hidden');
});
els.annoSaveBtn.addEventListener('click', () => void savePendingAnnotation());
els.annoInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void savePendingAnnotation();
  }
});
els.clearAnnoBtn.addEventListener('click', () => {
  state.annotations = [];
  renderAnnotationDock();
  void syncPillsToHost();
});
els.sendAllBtn.addEventListener('click', async () => {
  if (!state.hostCaps.message || state.annotations.length === 0) return;
  const text = state.annotations.map(formatAnnotationBlock).join('\n\n');
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: `请根据以下 Ego 浏览器画面批注调整操作：\n\n${text}` }],
    });
    state.annotations = [];
    renderAnnotationDock();
    await syncPillsToHost();
    showToast('已发送纠偏意见给 AI');
  } catch (err) {
    showToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
  }
});

window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement | null;
  const inInput = target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.tagName === 'SELECT');
  if (e.key === 'Escape') {
    if (!els.annoModal.classList.contains('hidden')) {
      state.pendingAnno = null;
      els.annoModal.classList.add('hidden');
    } else if (state.annotating) {
      setAnnotating(false);
    }
    return;
  }
  if (!inInput && !isInteractiveActive() && (e.key === 'c' || e.key === 'C') && !els.annotateBtn.disabled) {
    e.preventDefault();
    setAnnotating(!state.annotating);
  }
});

// ── 双模式启动：优先检测 Sidecar 直连模式，否则走 MCP App ──
const pageParams = new URLSearchParams(window.location.search);
state.initialSpaceName = pageParams.get('space')?.trim() ?? '';

function applyInitialSpaceFromUrl(): void {
  if (!state.initialSpaceName || state.appliedInitialSpace || !state.streamOrigin) return;
  state.appliedInitialSpace = true;
  void sendControl({ action: 'selectSpace', spaceName: state.initialSpaceName });
}

function syncSpaceQueryFromLocation(): void {
  const nextSpace = new URLSearchParams(window.location.search).get('space')?.trim() ?? '';
  if (!nextSpace || nextSpace === state.initialSpaceName) return;
  state.initialSpaceName = nextSpace;
  state.appliedInitialSpace = false;
  applyInitialSpaceFromUrl();
}
window.addEventListener('popstate', syncSpaceQueryFromLocation);
window.addEventListener('hashchange', syncSpaceQueryFromLocation);

async function startSidecarMode(tokenFromBootstrap?: string): Promise<void> {
  state.mode = 'sidecar';
  state.streamOrigin = window.location.origin;
  state.token =
    tokenFromBootstrap ??
    pageParams.get('token') ??
    pageParams.get('__agy_token') ??
    '';
  // Sidecar 模式下批注按钮仅在 MCP 会话可用，保留查看与浮窗/接管等核心能力
  els.annotateBtn.title = '点击画面添加本地批注';
  connectStream();
  await fetchStateViaHttp();
  applyInitialSpaceFromUrl();
}

if (window.__EBP_SIDECAR__) {
  await startSidecarMode(window.__EBP_SIDECAR__.token ?? '');
} else {
  // ── 注册宿主回调（必须在 connect() 前注册） ──
  app.ontoolresult = (result) => {
    const sc = result?.structuredContent as {
      streamOrigin?: string;
      token?: string;
      state?: EgoMonitorState;
      pipError?: string;
    } | undefined;
    if (sc?.streamOrigin && sc?.token && (sc.streamOrigin !== state.streamOrigin || sc.token !== state.token)) {
      state.streamOrigin = sc.streamOrigin;
      state.token = sc.token;
      connectStream();
    }
    if (sc?.state) {
      renderMonitor(sc.state);
    }
    if (sc?.pipError) {
      showToast(`浮窗提示: ${sc.pipError}`);
    }
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  try {
    await Promise.race([
      app.connect(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('mcp connect timeout')), 2500)),
    ]);
    const ctx = app.getHostContext();
    if (ctx?.theme) applyDocumentTheme(ctx.theme);
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

    const caps = app.getHostCapabilities();
    state.hostCaps.message = Boolean(caps?.message);
    state.hostCaps.updateModelContext = Boolean(caps?.updateModelContext);

    if (!state.streamOrigin) {
      await fetchStateViaMcp(true);
    }
    applyInitialSpaceFromUrl();
  } catch {
    // 非 MCP 宿主环境下自动降级为 Sidecar / 同源 HTTP 模式
    await startSidecarMode();
  }
}
