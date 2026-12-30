import type { PipWindowManager } from './pip-window.ts';
import { createFrameBuffer } from './ui/frame-buffer.ts';
/**
 * Ego Browser Preview 本地实时流 HTTP 服务
 * - 仅监听 127.0.0.1 随机端口，强制 token 鉴权（query ?token= 或 header x-ego-token）
 * - 提供 SSE 实时事件流 (/api/events)、最新帧 JPEG (/api/frame)、状态 (/api/state)、动作控制 (/api/action)
 * - 提供右下角原生浮窗专属紧凑页面 (/pip)，内置双缓冲零闪烁渲染与 WKWebView 原生控制桥接
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { closeHttpServerGracefully } from '../../../../shared/lifecycle-guard.ts';
import type {
  ClientSurface,
  EgoBridge,
  EgoFrameMeta,
  EgoMonitorState,
  QualityPreset,
} from './ego-bridge.ts';

const MAX_SSE_CLIENTS = 8;
const MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;

export interface PreviewActionPayload {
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
    | 'refreshSpaces'
    | 'mouseInput'
    | 'keyInput'
    | 'navigate';
  spaceId?: number;
  spaceName?: string;
  tabLabel?: string;
  intervalMs?: number;
  quality?: QualityPreset;
  clientId?: string;
  surface?: ClientSurface;
  visible?: boolean;
  physicalWidth?: number;
  physicalHeight?: number;
  kind?: 'click' | 'down' | 'move' | 'up' | 'wheel';
  xRatio?: number;
  yRatio?: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  text?: string;
  chord?: string;
  op?: 'back' | 'forward' | 'reload' | 'goto';
  url?: string;
}

export interface PreviewActionResult {
  ok: boolean;
  error?: string;
  state: EgoMonitorState;
}

export interface PreviewHttpOptions {
  port?: number;
  token?: string;
  bridge: EgoBridge;
  onPipAction: PipWindowManager['action'];
}

export interface PreviewHttpHandle {
  origin: string;
  port: number;
  token: string;
  pipUrl: string;
  close: () => Promise<void>;
}

/** 恒定时间字符串比对，防止时序泄露 token */
function safeTokenEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

/** 统一设置本地服务 CORS 响应头（供 Antigravity 沙箱 iframe 访问） */
function applyCorsHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Ego-Token');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'X-Frame-Seq, X-Frame-Ts, X-Frame-Width, X-Frame-Height, X-Frame-Format, X-Image-Width, X-Image-Height'
  );
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  applyCorsHeaders(res);
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 读取并限制 JSON 请求体（最大 64 KiB） */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 64 * 1024) {
      throw new Error('请求体过大');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

/** 生成专供右下角悬浮小窗使用的自包含紧凑 HTML 页面 */
function renderPipHtml(token: string): string {
  const safeToken = JSON.stringify(token);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Ego Browser PiP</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    background: #0f172a;
    color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    user-select: none;
    -webkit-user-select: none;
  }
  .shell {
    position: relative;
    width: 100%; height: 100%;
    display: flex; flex-direction: column;
    border-radius: 12px;
    overflow: hidden;
  }
  .bar {
    height: 32px;
    padding: 0 8px 0 10px;
    display: flex; align-items: center; gap: 6px;
    background: rgba(15, 23, 42, 0.92);
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    cursor: grab;
    flex-shrink: 0;
  }
  .bar:active { cursor: grabbing; }
  .dot {
    width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
    background: #64748b;
  }
  .dot.working {
    background: #3b82f6;
    box-shadow: 0 0 0 0 rgba(59, 130, 246, 0.7);
  }
  .dot.waiting_user { background: #f59e0b; box-shadow: 0 0 6px rgba(245, 158, 11, 0.7); }
  .dot.paused { background: #94a3b8; }
  .dot.error, .dot.disconnected { background: #ef4444; }

  .meta {
    flex: 1; min-width: 0;
    display: flex; align-items: center; gap: 6px;
    overflow: hidden;
    font-size: 11px;
  }
  .space-name {
    font-weight: 600; color: #e2e8f0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    max-width: 48%;
  }
  .host {
    color: #94a3b8;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .actions {
    display: flex; align-items: center; gap: 3px; flex-shrink: 0;
  }
  .btn {
    height: 22px; min-width: 22px; padding: 0 6px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.08);
    color: #e2e8f0;
    font-size: 10.5px; line-height: 20px;
    cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    transition: background 120ms, border-color 120ms;
  }
  .btn:hover { background: rgba(255, 255, 255, 0.2); border-color: rgba(255, 255, 255, 0.28); }
  .btn.primary {
    background: rgba(245, 158, 11, 0.22);
    border-color: rgba(245, 158, 11, 0.55);
    color: #fde68a;
  }
  .btn.primary:hover { background: rgba(245, 158, 11, 0.36); }
  .btn.close:hover { background: rgba(239, 68, 68, 0.7); border-color: rgba(239, 68, 68, 0.9); color: #fff; }
  .btn.interact-on {
    background: rgba(37, 99, 235, 0.45);
    border-color: rgba(96, 165, 250, 0.8);
    color: #ffffff;
  }
  .stage {
    position: relative;
    flex: 1; min-height: 0;
    display: flex; align-items: center; justify-content: center;
    background: #020617;
    overflow: hidden;
  }
  .stage.interacting { cursor: pointer; }
  .ripple {
    position: absolute;
    width: 24px; height: 24px;
    border-radius: 50%;
    border: 2px solid #38bdf8;
    background: rgba(56, 189, 248, 0.25);
    transform: translate(-50%, -50%) scale(0.35);
    opacity: 0.95;
    pointer-events: none;
    animation: ripple-out 280ms ease-out forwards;
    z-index: 5;
  }
  @keyframes ripple-out {
    to { transform: translate(-50%, -50%) scale(1.7); opacity: 0; }
  }
  .frame {
    position: absolute; inset: 0;
    width: 100%; height: 100%;
    object-fit: contain;
    visibility: hidden;
    pointer-events: none;
  }
  .frame.visible { visibility: visible; }
  .empty {
    padding: 16px; text-align: center;
    color: #94a3b8; font-size: 12px; line-height: 1.5;
  }
  .empty strong { display: block; color: #e2e8f0; font-size: 12.5px; margin-bottom: 4px; }
  .badge-wait {
    position: absolute; left: 8px; bottom: 8px;
    padding: 3px 8px; border-radius: 999px;
    background: rgba(245, 158, 11, 0.92); color: #0f172a;
    font-size: 11px; font-weight: 600;
    display: none;
  }
  .badge-wait.show { display: inline-block; }
  .fps-pill {
    position: absolute; right: 8px; bottom: 8px;
    padding: 2px 6px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.72); color: #cbd5e1;
    font-size: 10px; font-variant-numeric: tabular-nums;
    display: none;
  }
  .fps-pill.show { display: inline-block; }
</style>
</head>
<body>
<div class="shell">
  <div class="bar" id="bar">
    <span class="dot" id="dot"></span>
    <div class="meta">
      <span class="space-name" id="spaceName">Ego 待机中</span>
      <span class="host" id="hostText"></span>
    </div>
    <div class="actions" id="actions">
      <button class="btn" id="btnInteract" title="开启后可在小窗内直接点击和滚动画面（默认关闭防误触）">互动</button>
      <button class="btn" id="btnDock" title="复位到右下角">↘</button>
      <button class="btn" id="btnSize" title="放大/缩小小窗">⤢</button>
      <button class="btn" id="btnOpacity" title="切换半透明">◐</button>
      <button class="btn primary" id="btnHandOff" title="接管控制权并切到 ego lite" style="display:none">接管</button>
      <button class="btn" id="btnFocus" title="切到 ego lite 窗口">↗</button>
      <button class="btn close" id="btnClose" title="关闭悬浮小窗">×</button>
    </div>
  </div>
  <div class="stage" id="stage">
    <img class="frame" id="imgA" alt="" />
    <img class="frame" id="imgB" alt="" />
    <div class="empty" id="emptyState">
      <strong>等待浏览器任务</strong>
      任务开始后会自动显示画面
    </div>
    <div class="badge-wait" id="waitBadge">等你人工接管中</div>
    <div class="fps-pill" id="fpsPill"></div>
  </div>
</div>
<script>
(() => {
  const TOKEN = ${safeToken};
  const dot = document.getElementById('dot');
  const spaceName = document.getElementById('spaceName');
  const hostText = document.getElementById('hostText');
  const emptyState = document.getElementById('emptyState');
  const waitBadge = document.getElementById('waitBadge');
  const fpsPill = document.getElementById('fpsPill');
  const btnHandOff = document.getElementById('btnHandOff');
  const btnInteract = document.getElementById('btnInteract');
  const btnSize = document.getElementById('btnSize');
  const btnOpacity = document.getElementById('btnOpacity');
  const stage = document.getElementById('stage');
  const imgA = document.getElementById('imgA');
  const imgB = document.getElementById('imgB');

  const CLIENT_ID = 'pip-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const frames = (${createFrameBuffer.toString()})(imgA, imgB,
    seq => '/api/frame?token=' + encodeURIComponent(TOKEN) + '&seq=' + seq,
    () => { emptyState.style.display = 'none'; });
  let hasSpace = false;
  let lastSpaceId = null;
  let trackableSpaces = [];
  let expanded = false;
  let translucent = false;
  let interacting = false;
  let wheelTimer = null;
  let wheelDx = 0;
  let wheelDy = 0;
  let lastWheelRatio = { x: 0.5, y: 0.5 };
  let lastFrameLoadAt = 0;
  let pendingFrameSeq = 0;
  let frameGateTimer = null;
  let resizeReportTimer = null;

  function clearFrameGate() {
    pendingFrameSeq = 0;
    if (frameGateTimer) {
      clearTimeout(frameGateTimer);
      frameGateTimer = null;
    }
  }

  // 客户端侧帧率门控：compact 封顶 12 FPS (>=85ms)，expanded 封顶 15 FPS (>=66ms)，并保留尾帧补偿
  function schedulePipFrameLoad(seq) {
    if (!hasSpace || !seq) return;
    const minInterval = expanded ? 66 : 85;
    const now = Date.now();
    const elapsed = now - lastFrameLoadAt;
    if (elapsed >= minInterval) {
      clearFrameGate();
      lastFrameLoadAt = now;
      frames.load(seq);
      return;
    }
    if (seq > pendingFrameSeq) pendingFrameSeq = seq;
    if (!frameGateTimer) {
      frameGateTimer = setTimeout(() => {
        frameGateTimer = null;
        const nextSeq = pendingFrameSeq;
        pendingFrameSeq = 0;
        if (hasSpace && nextSeq) {
          lastFrameLoadAt = Date.now();
          frames.load(nextSeq);
        }
      }, Math.max(1, minInterval - elapsed));
    }
  }

  function reportPipView(visibleOverride, keepalive) {
    const visible = typeof visibleOverride === 'boolean' ? visibleOverride : !document.hidden;
    const dpr = window.devicePixelRatio || 1;
    const box = stage.getBoundingClientRect();
    const physicalWidth = Math.round((box.width || window.innerWidth || 0) * dpr);
    const physicalHeight = Math.round((box.height || window.innerHeight || 0) * dpr);
    sendAction({
      action: 'reportClientView',
      clientId: CLIENT_ID,
      surface: 'pip',
      visible,
      physicalWidth,
      physicalHeight,
    }, Boolean(keepalive));
  }

  function postNative(msg) {
    try {
      window.webkit?.messageHandlers?.pipControl?.postMessage(msg);
    } catch {}
  }

  function extractHost(url) {
    try {
      return new URL(url).host;
    } catch {
      return '';
    }
  }

  function applyState(st) {
    dot.className = 'dot ' + (st.status || 'idle');
    if (st.activeSpaceId !== lastSpaceId) {
      lastSpaceId = st.activeSpaceId;
      clearFrameGate();
      lastFrameLoadAt = 0;
      frames.reset();
    }
    trackableSpaces = (st.spaces || []).filter(
      (s) => s.ownership === 'agent' || s.ownership === 'agentDelegatedToUser'
    );
    if (st.activeSpaceId !== null) {
      const baseName = st.activeSpaceName || ('任务 #' + st.activeSpaceId);
      if (trackableSpaces.length > 1) {
        const idx = trackableSpaces.findIndex((s) => s.id === st.activeSpaceId);
        const pos = idx >= 0 ? idx + 1 : 1;
        spaceName.textContent = baseName + ' (' + pos + '/' + trackableSpaces.length + ')';
        spaceName.style.cursor = 'pointer';
        spaceName.style.textDecoration = 'underline dotted rgba(226,232,240,0.45)';
        spaceName.title = '点击切换下一个任务空间';
      } else {
        spaceName.textContent = baseName;
        spaceName.style.cursor = '';
        spaceName.style.textDecoration = '';
        spaceName.title = '';
      }
      hostText.textContent = extractHost(st.url) || st.title || '';
      btnHandOff.style.display = st.status === 'working' || st.status === 'waiting_user' ? 'inline-flex' : 'none';
      btnHandOff.textContent = st.status === 'waiting_user' ? '去操作' : '接管';
    } else {
      spaceName.textContent = 'Ego 待机中';
      spaceName.style.cursor = '';
      spaceName.style.textDecoration = '';
      spaceName.title = '';
      hostText.textContent = st.status === 'disconnected' ? '未连接' : '';
      btnHandOff.style.display = 'none';
    }
    waitBadge.classList.toggle('show', st.status === 'waiting_user');
    hasSpace = st.activeSpaceId !== null;
    if (!hasSpace) {
      clearFrameGate();
      lastFrameLoadAt = 0;
      frames.reset();
    }
    const hasFrame = hasSpace && frames.ready;
    emptyState.style.display = hasFrame ? 'none' : 'block';
    if (st.status === 'working' && st.fps > 0) {
      fpsPill.textContent = st.fps.toFixed(1) + ' FPS';
      fpsPill.classList.add('show');
    } else {
      fpsPill.classList.remove('show');
    }
    if (hasSpace && st.frameSeq > 0) schedulePipFrameLoad(st.frameSeq);
  }

  async function sendAction(payload, keepalive) {
    await fetch('/api/action?token=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ego-Token': TOKEN },
      body: JSON.stringify(payload),
      keepalive: Boolean(keepalive),
    }).catch(() => {});
  }

  function getRenderedRect() {
    if (!frames.ready) return null;
    const img = frames.image;
    if (!img.naturalWidth || !img.naturalHeight) return null;
    const box = stage.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return null;
    const ir = img.naturalWidth / img.naturalHeight;
    const br = box.width / box.height;
    let w = box.width, h = box.height, left = box.left, top = box.top;
    if (br > ir) { w = box.height * ir; left = box.left + (box.width - w) / 2; }
    else { h = box.width / ir; top = box.top + (box.height - h) / 2; }
    return { left, top, width: w, height: h };
  }

  function showRipple(clientX, clientY) {
    const box = stage.getBoundingClientRect();
    const el = document.createElement('span');
    el.className = 'ripple';
    el.style.left = (clientX - box.left) + 'px';
    el.style.top = (clientY - box.top) + 'px';
    stage.appendChild(el);
    setTimeout(() => el.remove(), 320);
  }

  // 阻止按钮与可点击空间名区域触发背景拖动
  document.getElementById('actions').addEventListener('mousedown', (e) => e.stopPropagation());
  spaceName.addEventListener('mousedown', (e) => {
    if (trackableSpaces.length > 1) e.stopPropagation();
  });
  spaceName.addEventListener('click', () => {
    if (trackableSpaces.length <= 1) return;
    const idx = trackableSpaces.findIndex((s) => s.id === lastSpaceId);
    const next = trackableSpaces[(idx + 1) % trackableSpaces.length];
    if (next) sendAction({ action: 'selectSpace', spaceId: next.id });
  });
  btnInteract.addEventListener('click', () => {
    interacting = !interacting;
    btnInteract.classList.toggle('interact-on', interacting);
    stage.classList.toggle('interacting', interacting);
    btnInteract.title = interacting ? '互动模式已开启（点击画面可操作）' : '开启后可在小窗内直接点击和滚动画面（默认关闭防误触）';
  });
  stage.addEventListener('mousedown', (e) => {
    if (!interacting) return;
    e.stopPropagation();
  });
  stage.addEventListener('click', (e) => {
    if (!interacting) return;
    const rect = getRenderedRect();
    if (!rect) return;
    if (e.clientX < rect.left || e.clientX > rect.left + rect.width || e.clientY < rect.top || e.clientY > rect.top + rect.height) return;
    showRipple(e.clientX, e.clientY);
    const xRatio = (e.clientX - rect.left) / rect.width;
    const yRatio = (e.clientY - rect.top) / rect.height;
    sendAction({ action: 'mouseInput', kind: 'click', xRatio, yRatio, button: 'left', clickCount: 1 });
  });
  stage.addEventListener('wheel', (e) => {
    if (!interacting) return;
    const rect = getRenderedRect();
    if (!rect) return;
    e.preventDefault();
    wheelDx += e.deltaX;
    wheelDy += e.deltaY;
    lastWheelRatio = {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
    if (!wheelTimer) {
      wheelTimer = setTimeout(() => {
        const dx = wheelDx, dy = wheelDy;
        wheelDx = 0; wheelDy = 0; wheelTimer = null;
        sendAction({ action: 'mouseInput', kind: 'wheel', xRatio: lastWheelRatio.x, yRatio: lastWheelRatio.y, deltaX: dx, deltaY: dy });
      }, 60);
    }
  }, { passive: false });
  document.getElementById('btnDock').addEventListener('click', () => postNative({ action: 'dockBottomRight' }));
  btnSize.addEventListener('click', () => {
    expanded = !expanded;
    btnSize.textContent = expanded ? '⤡' : '⤢';
    postNative({ action: 'setSize', mode: expanded ? 'expanded' : 'compact' });
    setTimeout(() => reportPipView(), 320);
  });
  btnOpacity.addEventListener('click', () => {
    translucent = !translucent;
    postNative({ action: 'setOpacity', value: translucent ? 0.78 : 1.0 });
  });
  btnHandOff.addEventListener('click', () => sendAction({ action: 'handOff' }));
  document.getElementById('btnFocus').addEventListener('click', () => sendAction({ action: 'focusEgo' }));
  document.getElementById('btnClose').addEventListener('click', () => {
    sendAction({ action: 'closePip' });
    postNative({ action: 'close' });
  });

  // 上报 PiP 可见性与物理渲染尺寸
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (resizeReportTimer) clearTimeout(resizeReportTimer);
      resizeReportTimer = setTimeout(() => {
        resizeReportTimer = null;
        reportPipView();
      }, 300);
    });
    ro.observe(stage);
  }
  document.addEventListener('visibilitychange', () => reportPipView());
  window.addEventListener('beforeunload', () => reportPipView(false, true));

  // 启动 SSE 实时订阅（附 clientId 便于断开时服务端立即清理记录）
  const es = new EventSource(
    '/api/events?token=' + encodeURIComponent(TOKEN) + '&clientId=' + encodeURIComponent(CLIENT_ID)
  );
  es.addEventListener('open', () => reportPipView());
  es.addEventListener('state', (ev) => {
    try { applyState(JSON.parse(ev.data)); } catch {}
  });
  es.addEventListener('frame', (ev) => {
    try {
      const f = JSON.parse(ev.data);
      if (f && typeof f.fps === 'number' && f.fps > 0) {
        fpsPill.textContent = f.fps.toFixed(1) + ' FPS';
        fpsPill.classList.add('show');
      }
      if (hasSpace && f && f.seq) schedulePipFrameLoad(f.seq);
    } catch {}
  });
  reportPipView();
})();
</script>
</body>
</html>`;
}

/** 启动本地实时流与浮窗页面 HTTP 服务 */
export async function startPreviewHttpServer(
  options: PreviewHttpOptions
): Promise<PreviewHttpHandle> {
  const token = options.token?.trim() || randomBytes(18).toString('hex');
  const { bridge, onPipAction } = options;

  const sseClients = new Map<ServerResponse, () => void>();
  let origin = '';
  let pipUrl = '';

  const dropSseClient = (res: ServerResponse, destroySocket = false) => {
    const cleanup = sseClients.get(res);
    cleanup?.();
    try {
      if (destroySocket) {
        res.destroy();
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch {
      // 忽略关闭异常
    }
  };

  const broadcastEvent = (event: string, data: unknown) => {
    if (sseClients.size === 0) return;
    const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of Array.from(sseClients.keys())) {
      if (
        res.destroyed ||
        res.writableEnded ||
        res.writableNeedDrain ||
        res.writableLength > MAX_SSE_BACKPRESSURE_BYTES
      ) {
        // 僵尸/阻塞 SSE 连接立即回收，避免 Socket 写缓冲无限堆积与 subscribers 永不归零
        dropSseClient(res, true);
        continue;
      }
      try {
        res.write(line);
      } catch {
        dropSseClient(res, true);
      }
    }
  };

  const onState = (state: EgoMonitorState) => broadcastEvent('state', state);
  const onFrame = (meta: EgoFrameMeta) => broadcastEvent('frame', meta);
  bridge.on('state', onState);
  bridge.on('frame', onFrame);

  const checkAuth = (req: IncomingMessage, url: URL): boolean => {
    const headerToken = typeof req.headers['x-ego-token'] === 'string' ? req.headers['x-ego-token'].trim() : '';
    const queryToken = url.searchParams.get('token')?.trim() ?? '';
    return safeTokenEquals(headerToken || queryToken, token);
  };

  const executeAction = async (payload: PreviewActionPayload): Promise<PreviewActionResult> => {
    switch (payload.action) {
      case 'selectSpace':
        if (typeof payload.spaceId === 'number') {
          bridge.selectSpace(payload.spaceId);
        } else if (typeof payload.spaceName === 'string' && payload.spaceName.trim()) {
          bridge.selectSpaceByName(payload.spaceName.trim());
        }
        return { ok: true, state: bridge.getState() };
      case 'autoFollow': {
        bridge.setAutoFollow();
        const st = await bridge.refreshSpaces().catch(() => bridge.getState());
        return { ok: true, state: st };
      }
      case 'selectTab':
        if (typeof payload.tabLabel === 'string') bridge.selectTab(payload.tabLabel);
        return { ok: true, state: bridge.getState() };
      case 'pause':
        bridge.setPaused(true);
        return { ok: true, state: bridge.getState() };
      case 'resume':
        bridge.setPaused(false);
        return { ok: true, state: bridge.getState() };
      case 'setInterval':
        if (typeof payload.intervalMs === 'number') bridge.setIntervalMs(payload.intervalMs);
        return { ok: true, state: bridge.getState() };
      case 'setQuality':
        if (
          payload.quality === 'auto' ||
          payload.quality === 'standard' ||
          payload.quality === 'hd' ||
          payload.quality === 'ultra'
        ) {
          bridge.setQualityPreset(payload.quality);
        }
        return { ok: true, state: bridge.getState() };
      case 'reportClientView':
        if (typeof payload.clientId === 'string' && payload.clientId.trim()) {
          bridge.reportClientView({
            clientId: payload.clientId.trim(),
            surface: payload.surface === 'pip' ? 'pip' : 'pane',
            visible: Boolean(payload.visible),
            physicalWidth:
              typeof payload.physicalWidth === 'number' ? payload.physicalWidth : undefined,
            physicalHeight:
              typeof payload.physicalHeight === 'number' ? payload.physicalHeight : undefined,
          });
        }
        return { ok: true, state: bridge.getState() };
      case 'captureNow': {
        const ok = await bridge.captureNow();
        return { ok, error: ok ? undefined : bridge.getState().lastError || '抓帧失败', state: bridge.getState() };
      }
      case 'refreshSpaces': {
        const st = await bridge.refreshSpaces();
        return { ok: true, state: st };
      }
      case 'handOff': {
        const res = await bridge.handOffActiveSpace(payload.spaceId);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case 'takeOver': {
        const res = await bridge.takeOverActiveSpace(payload.spaceId);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case 'mouseInput': {
        const res = await bridge.sendMouseInput({
          spaceId: payload.spaceId,
          tabLabel: payload.tabLabel,
          kind: payload.kind ?? 'click',
          xRatio: Number(payload.xRatio ?? 0.5),
          yRatio: Number(payload.yRatio ?? 0.5),
          button: payload.button,
          clickCount: payload.clickCount,
          deltaX: payload.deltaX,
          deltaY: payload.deltaY,
        });
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case 'keyInput': {
        const res = await bridge.sendKeyInput({
          spaceId: payload.spaceId,
          tabLabel: payload.tabLabel,
          text: payload.text,
          chord: payload.chord,
        });
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case 'navigate': {
        const res = await bridge.navigatePage({
          spaceId: payload.spaceId,
          tabLabel: payload.tabLabel,
          op: payload.op ?? 'reload',
          url: payload.url,
        });
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case 'focusEgo': {
        const res = await bridge.focusEgoApp();
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case 'openPip': {
        const res = await onPipAction('open', pipUrl);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case 'closePip': {
        const res = await onPipAction('close', pipUrl);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case 'togglePip': {
        const res = await onPipAction('toggle', pipUrl);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      default:
        return { ok: false, error: `未知操作: ${String(payload.action)}`, state: bridge.getState() };
    }
  };

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'OPTIONS') {
      applyCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (!checkAuth(req, reqUrl)) {
      sendJson(res, 401, { ok: false, error: '未授权访问（缺少或无效的 token）' });
      return;
    }

    try {
      if (req.method === 'GET' && reqUrl.pathname === '/pip') {
        applyCorsHeaders(res);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(renderPipHtml(token));
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/ping') {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/state') {
        bridge.touchDemand();
        sendJson(res, 200, bridge.getState());
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/frame') {
        bridge.touchDemand();
        const latest = bridge.getLatestFrame();
        if (!latest) {
          applyCorsHeaders(res);
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        applyCorsHeaders(res);
        res.writeHead(200, {
          'Content-Type': latest.meta.format === 'png' ? 'image/png' : 'image/jpeg',
          'Content-Length': String(latest.buffer.byteLength),
          'Cache-Control': 'no-store',
          'X-Frame-Seq': String(latest.meta.seq),
          'X-Frame-Ts': String(latest.meta.ts),
          'X-Frame-Width': String(latest.meta.width),
          'X-Frame-Height': String(latest.meta.height),
          'X-Frame-Format': latest.meta.format,
          'X-Image-Width': String(latest.meta.imageWidth),
          'X-Image-Height': String(latest.meta.imageHeight),
        });
        res.end(latest.buffer);
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/events') {
        const clientId = reqUrl.searchParams.get('clientId')?.trim() || undefined;
        // 限制最大并发 SSE 连接数，自动淘汰最旧僵尸连接防止内存与连接池泄漏
        while (sseClients.size >= MAX_SSE_CLIENTS) {
          const oldest = sseClients.keys().next().value;
          if (!oldest) break;
          dropSseClient(oldest, true);
        }

        applyCorsHeaders(res);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.flushHeaders?.();

        let cleaned = false;
        let heartbeat: ReturnType<typeof setInterval> | null = null;
        const cleanupClient = () => {
          if (cleaned) return;
          cleaned = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          if (sseClients.delete(res)) {
            bridge.removeSubscriber(clientId);
          }
        };

        sseClients.set(res, cleanupClient);
        bridge.addSubscriber(clientId);

        // 立即下发当前状态
        try {
          res.write(`event: state\ndata: ${JSON.stringify(bridge.getState())}\n\n`);
        } catch {
          dropSseClient(res, true);
          return;
        }

        heartbeat = setInterval(() => {
          if (
            res.destroyed ||
            res.writableEnded ||
            res.writableNeedDrain ||
            res.writableLength > MAX_SSE_BACKPRESSURE_BYTES
          ) {
            dropSseClient(res, true);
            return;
          }
          try {
            res.write(': ping\n\n');
          } catch {
            dropSseClient(res, true);
          }
        }, 15_000);
        heartbeat.unref?.();

        req.once('close', cleanupClient);
        res.once('close', cleanupClient);
        res.once('finish', cleanupClient);
        res.once('error', cleanupClient);
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/action') {
        const body = await readJsonBody(req);
        const result = await executeAction(body as unknown as PreviewActionPayload);
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      sendJson(res, 404, { ok: false, error: '未找到路由' });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('无法获取本地预览服务监听地址');
  }

  origin = `http://127.0.0.1:${addr.port}`;
  pipUrl = `${origin}/pip?token=${encodeURIComponent(token)}`;

  return {
    origin,
    port: addr.port,
    token,
    pipUrl,
    async close() {
      bridge.off('state', onState);
      bridge.off('frame', onFrame);
      for (const res of Array.from(sseClients.keys())) {
        dropSseClient(res, true);
      }
      sseClients.clear();
      await closeHttpServerGracefully(server, { timeoutMs: 1500 });
    },
  };
}
