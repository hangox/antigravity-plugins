/**
 * 反重力 Koda 预览主文档直出合成引擎（零主舞台 iframe）
 * - 100% 兼容 Sidecar（含 SafeContentFrame blob: 文档）、MCP App 沙箱与本地直开
 * - <video> / <img> 直接挂载于主文档 #koda-stage-canvas，按容器尺寸等比 scale
 * - 时间线 CSS @keyframes 经过 scopeTimelineCss 隔离后直接注入，运镜帧帧锁准
 * - 内置高精度字幕 DOM 渲染（flova-caption）与轻量 Canvas 粒子层（weather-particles），零跨域零报错
 * - Web Audio API 多轨混音（人声 / 音效 / 环境铺底 / BGM 音量与淡入淡出）
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  KodaClip,
  KodaProjectPayload,
  KodaProjectSummary,
  KodaValidationResult,
} from '../types.ts';
import { scopeTimelineCss } from './css-scope.ts';
import { hydrateDataIcons, renderIcon, type IconName } from './icons.ts';
import {
  clientToCanvasPoint,
  computeMenuPosition,
  formatAllAnnotationsMarkdown,
  formatAnnotationBlock,
  formatFrameContextText,
  inspectActiveClipsAt,
  type ActiveFrameContext,
  type CanvasPoint,
  type StageAnnotation,
} from './stage-interaction.ts';
import { formatTimecode, isClipActiveAt } from './timeline-math.ts';
import { TimelineView, type TimelineMarker } from './timeline-view.ts';

interface SidecarBootstrap {
  sidecar: true;
  apiOrigin: string;
  token: string;
  initialProject: string | null;
  initialTimeline: string | null;
  initialTimeSec: number;
}

interface HostSidecarConfig {
  token?: string;
}

declare global {
  interface Window {
    __KP_SIDECAR__?: SidecarBootstrap;
    __ANTIGRAVITY_SIDECAR_CONFIG__?: HostSidecarConfig;
    __ANTIGRAVITY_SIDECAR_SEARCH__?: string;
  }
}

interface AudioInstance {
  clipId: string;
  audio: HTMLAudioElement;
  gainNode: GainNode;
}

interface CaptionSlot {
  layer: HTMLDivElement;
  box: HTMLDivElement;
  activeClipId: string | null;
}

interface ParticleSeed {
  x: number;
  y: number;
  phase: number;
  speed: number;
  size: number;
}

interface ParticleSlot {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  cachedKey: string;
  seeds: ParticleSeed[];
}

const sidecarCfg = window.__KP_SIDECAR__;
const isSidecarMode = Boolean(sidecarCfg?.sidecar);

// 通信与鉴权上下文
let apiOrigin = '';
let httpToken = '';
let mcpApp: App | null = null;

// 工程与播放状态
let projects: KodaProjectSummary[] = [];
let payload: KodaProjectPayload | null = null;
let lastValidation: KodaValidationResult | null = null;
let currentTime = 0;
let playing = false;
let playbackRate = 1;
let masterVolume = 1;
let masterMuted = false;
let wasPlayingBeforeScrub = false;

// 渲染与元素缓存
let rafId: number | null = null;
let lastFrameTs = 0;
let stageGeneration = 0;
const trackLayerElements = new Map<string, HTMLDivElement>();
const videoElements = new Map<string, HTMLVideoElement>();
const imageElements = new Map<string, HTMLImageElement>();
const captionSlots = new Map<string, CaptionSlot>();
const particleSlots = new Map<string, ParticleSlot>();

// 音频上下文与实例池
let audioCtx: AudioContext | null = null;
let masterGainNode: GainNode | null = null;
const audioPool = new Map<string, AudioInstance>();

// 宿主能力与画面交互/批注状态
const hostCaps = { message: false, updateModelContext: false };
let annotating = false;
let annotations: StageAnnotation[] = [];
let nextAnnoSeq = 1;
let highlightedAnnoId: string | null = null;
let lastRenderedPinKey = '';
let stageClickTimer: number | null = null;
let hoverBarHideTimer: number | null = null;
let pendingAnno: {
  point: CanvasPoint;
  ctx: ActiveFrameContext;
  index: number;
  dataUrl: string;
  captureWarning: string | null;
} | null = null;
let ctxMenuState: {
  point: CanvasPoint;
  ctx: ActiveFrameContext;
} | null = null;

// DOM 引用
const elProjectSelect = document.getElementById('project-select') as HTMLSelectElement;
const elTimelineSelect = document.getElementById('timeline-select') as HTMLSelectElement;
const elBtnRefresh = document.getElementById('btn-refresh') as HTMLButtonElement;
const elBtnValidate = document.getElementById('btn-validate') as HTMLButtonElement;
const elValidateIcon = document.getElementById('validate-icon') as HTMLSpanElement;
const elValidateLabel = document.getElementById('validate-label') as HTMLSpanElement;
const elBtnFinder = document.getElementById('btn-finder') as HTMLButtonElement;
const elBtnOpenKoda = document.getElementById('btn-open-koda') as HTMLButtonElement;
const elBtnTheme = document.getElementById('btn-theme') as HTMLButtonElement;
const elMetaStrip = document.getElementById('meta-strip') as HTMLDivElement;
const elStageContainer = document.getElementById('stage-container') as HTMLElement;
const elStageViewport = document.getElementById('stage-viewport') as HTMLDivElement;
const elStageCanvas = document.getElementById('koda-stage-canvas') as HTMLDivElement;
const elStagePinOverlay = document.getElementById('stage-pin-overlay') as HTMLDivElement;
const elStageOsd = document.getElementById('stage-osd') as HTMLDivElement;
const elStageHoverBar = document.getElementById('stage-hover-bar') as HTMLDivElement;
const elBtnStageAnnotate = document.getElementById('btn-stage-annotate') as HTMLButtonElement;
const elBtnStageSnapshot = document.getElementById('btn-stage-snapshot') as HTMLButtonElement;
const elBtnStageImmersive = document.getElementById('btn-stage-immersive') as HTMLButtonElement;
const elAnnotateBanner = document.getElementById('annotate-banner') as HTMLDivElement;
const elBtnExitAnnotate = document.getElementById('btn-exit-annotate') as HTMLButtonElement;
const elNativeFxPill = document.getElementById('native-fx-pill') as HTMLButtonElement;
const elStageErrorBanner = document.getElementById('stage-error-banner') as HTMLDivElement;
const elStageErrorText = document.getElementById('stage-error-text') as HTMLSpanElement;
const elBtnDismissStageErr = document.getElementById('btn-dismiss-stage-err') as HTMLButtonElement;
const elStageEmpty = document.getElementById('stage-empty') as HTMLDivElement;
const elBtnPrevCut = document.getElementById('btn-prev-cut') as HTMLButtonElement;
const elBtnPrevFrame = document.getElementById('btn-prev-frame') as HTMLButtonElement;
const elBtnPlay = document.getElementById('btn-play') as HTMLButtonElement;
const elBtnNextFrame = document.getElementById('btn-next-frame') as HTMLButtonElement;
const elBtnNextCut = document.getElementById('btn-next-cut') as HTMLButtonElement;
const elTimecode = document.getElementById('timecode') as HTMLSpanElement;
const elSpeedSelect = document.getElementById('speed-select') as HTMLSelectElement;
const elBtnMute = document.getElementById('btn-mute') as HTMLButtonElement;
const elVolumeSlider = document.getElementById('volume-slider') as HTMLInputElement;
const elBtnToggleTl = document.getElementById('btn-toggle-tl') as HTMLButtonElement;
const elAnnoDock = document.getElementById('anno-dock') as HTMLDivElement;
const elAnnoChips = document.getElementById('anno-chips') as HTMLDivElement;
const elBtnAnnoCopy = document.getElementById('btn-anno-copy') as HTMLButtonElement;
const elBtnAnnoSend = document.getElementById('btn-anno-send') as HTMLButtonElement;
const elBtnAnnoClear = document.getElementById('btn-anno-clear') as HTMLButtonElement;
const elTimelineResizer = document.getElementById('timeline-resizer') as HTMLDivElement;
const elTimelineShell = document.getElementById('timeline-shell') as HTMLElement;
const elClipInspector = document.getElementById('clip-inspector') as HTMLSpanElement;
const elBtnTlZoomOut = document.getElementById('btn-tl-zoom-out') as HTMLButtonElement;
const elTlZoomLabel = document.getElementById('tl-zoom-label') as HTMLSpanElement;
const elBtnTlZoomIn = document.getElementById('btn-tl-zoom-in') as HTMLButtonElement;
const elBtnTlFit = document.getElementById('btn-tl-fit') as HTMLButtonElement;
const elBtnTlFollow = document.getElementById('btn-tl-follow') as HTMLButtonElement;
const elBtnTlLocate = document.getElementById('btn-tl-locate') as HTMLButtonElement;
const elTimelineScroll = document.getElementById('timeline-scroll') as HTMLDivElement;
const elTimelineInner = document.getElementById('timeline-inner') as HTMLDivElement;
const elDiagBackdrop = document.getElementById('diag-backdrop') as HTMLDivElement;
const elDiagBody = document.getElementById('diag-body') as HTMLDivElement;
const elBtnRunValidate = document.getElementById('btn-run-validate') as HTMLButtonElement;
const elBtnCloseDiag = document.getElementById('btn-close-diag') as HTMLButtonElement;
const elContextMenu = document.getElementById('stage-context-menu') as HTMLDivElement;
const elCtxPlayIcon = document.getElementById('ctx-play-icon') as HTMLSpanElement;
const elCtxPlayLabel = document.getElementById('ctx-play-label') as HTMLSpanElement;
const elCtxFocusVisual = document.getElementById('ctx-focus-visual') as HTMLButtonElement;
const elCtxVisualHint = document.getElementById('ctx-visual-hint') as HTMLSpanElement;
const elCtxFocusCaption = document.getElementById('ctx-focus-caption') as HTMLButtonElement;
const elCtxCaptionHint = document.getElementById('ctx-caption-hint') as HTMLSpanElement;
const elCtxJumpStart = document.getElementById('ctx-jump-start') as HTMLButtonElement;
const elCtxStartHint = document.getElementById('ctx-start-hint') as HTMLSpanElement;
const elCtxJumpEnd = document.getElementById('ctx-jump-end') as HTMLButtonElement;
const elCtxEndHint = document.getElementById('ctx-end-hint') as HTMLSpanElement;
const elAnnoModalBackdrop = document.getElementById('anno-modal-backdrop') as HTMLDivElement;
const elAnnoModalTitle = document.getElementById('anno-modal-title') as HTMLSpanElement;
const elAnnoPreviewImg = document.getElementById('anno-preview-img') as HTMLImageElement;
const elAnnoMeta = document.getElementById('anno-meta') as HTMLDivElement;
const elAnnoInput = document.getElementById('anno-input') as HTMLTextAreaElement;
const elBtnAnnoClose = document.getElementById('btn-anno-close') as HTMLButtonElement;
const elBtnAnnoCancel = document.getElementById('btn-anno-cancel') as HTMLButtonElement;
const elBtnAnnoSave = document.getElementById('btn-anno-save') as HTMLButtonElement;
const elToast = document.getElementById('toast') as HTMLDivElement;

let toastTimer: number | null = null;
let timelineView: TimelineView | null = null;

/** 轻量 Toast 提示 */
function showToast(msg: string, durationMs = 3200): void {
  elToast.textContent = msg;
  elToast.classList.add('show');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    elToast.classList.remove('show');
    toastTimer = null;
  }, durationMs);
}

/** 在舞台底部展示可关闭的明确错误提示（绝不静默黑屏） */
function showStageError(msg: string): void {
  elStageErrorText.textContent = msg;
  elStageErrorBanner.classList.add('show');
}

function clearStageError(): void {
  elStageErrorBanner.classList.remove('show');
  elStageErrorText.textContent = '';
}

/** 解析宿主注入的查询参数（兼容 SafeContentFrame blob: 文档） */
function getEffectiveSearchParams(): URLSearchParams {
  const injected = window.__ANTIGRAVITY_SIDECAR_SEARCH__;
  const raw =
    typeof injected === 'string' && injected.trim()
      ? injected.trim()
      : window.location.search || '';
  return new URLSearchParams(raw.startsWith('?') ? raw : `?${raw}`);
}

/** 计算绝对基础 origin（免疫 blob: / Origin: null 文档） */
function resolveBaseOrigin(): string {
  if (apiOrigin && /^https?:\/\//i.test(apiOrigin)) {
    return apiOrigin.replace(/\/+$/, '');
  }
  if (window.location.origin && /^https?:\/\//i.test(window.location.origin)) {
    return window.location.origin;
  }
  return '';
}

/** 构造带鉴权 token 的绝对 URL */
function buildUrl(path: string, extraQuery?: Record<string, string | undefined | null>): string {
  const base = resolveBaseOrigin();
  const u = new URL(path, base || 'http://127.0.0.1');
  if (extraQuery) {
    for (const [k, v] of Object.entries(extraQuery)) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
    }
  }
  if (httpToken) {
    u.searchParams.set('token', httpToken);
  }
  return base ? u.toString() : `${u.pathname}${u.search}`;
}

/** 判断 URL 是否为同源 HTTP(S) */
function isSameHttpOrigin(targetUrl: string): boolean {
  try {
    return (
      /^https?:\/\//i.test(window.location.origin) &&
      new URL(targetUrl).origin === window.location.origin
    );
  } catch {
    return false;
  }
}

/** 发起 API 请求（不设 credentials: include，避免与 Origin: null + ACAO: * 冲突） */
async function apiFetch<T>(
  path: string,
  options?: {
    method?: string;
    body?: unknown;
    query?: Record<string, string | undefined | null>;
    timeoutMs?: number;
  }
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options?.body !== undefined) headers['Content-Type'] = 'application/json';
  if (httpToken) {
    headers[isSidecarMode ? 'X-Sidecar-Token' : 'X-Koda-Token'] = httpToken;
  }
  const ac = options?.timeoutMs ? new AbortController() : null;
  const timer = ac
    ? window.setTimeout(() => ac.abort(), options!.timeoutMs!)
    : null;
  try {
    const resp = await fetch(buildUrl(path, options?.query), {
      method: options?.method ?? 'GET',
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: ac?.signal,
    });
    const data = (await resp.json()) as T & { ok?: boolean; error?: string };
    if (!resp.ok) {
      throw new Error(data?.error || `请求失败 (${resp.status})`);
    }
    return data;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`请求超时（${Math.round((options?.timeoutMs ?? 0) / 1000)}s）`);
    }
    throw err;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

/** 格式化文件体积 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** HTML 转义 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 更新舞台逻辑画布与等比缩放尺寸 */
function layoutStageViewport(): void {
  if (!payload) return;
  const compW = payload.timeline.width || 1920;
  const compH = payload.timeline.height || 1080;
  const rect = elStageContainer.getBoundingClientRect();
  const availW = Math.max(120, rect.width - 16);
  const availH = Math.max(120, rect.height - 16);
  const scale = Math.min(availW / compW, availH / compH);

  elStageViewport.style.width = `${Math.floor(compW * scale)}px`;
  elStageViewport.style.height = `${Math.floor(compH * scale)}px`;
  elStageCanvas.style.width = `${compW}px`;
  elStageCanvas.style.height = `${compH}px`;
  elStageCanvas.style.transform = `scale(${scale})`;
}

/** 确保音频上下文已初始化 */
function ensureAudioContext(): AudioContext | null {
  if (!audioCtx) {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    audioCtx = new AudioCtx();
    masterGainNode = audioCtx.createGain();
    masterGainNode.gain.value = masterMuted ? 0 : masterVolume;
    masterGainNode.connect(audioCtx.destination);
  }
  return audioCtx;
}

/** 释放所有音频实例 */
function clearAudioPool(): void {
  for (const inst of audioPool.values()) {
    try {
      inst.audio.pause();
      inst.audio.src = '';
      inst.gainNode.disconnect();
    } catch {
      // 忽略释放异常
    }
  }
  audioPool.clear();
}

/** 计算 clip 实时增益（含 fade-in / fade-out） */
function computeClipGain(clip: KodaClip, localTime: number): number {
  let gain = clip.volume;
  if (clip.fadeIn > 0 && localTime < clip.fadeIn) {
    gain *= Math.max(0, Math.min(1, localTime / clip.fadeIn));
  }
  const remain = clip.duration - localTime;
  if (clip.fadeOut > 0 && remain < clip.fadeOut) {
    gain *= Math.max(0, Math.min(1, remain / clip.fadeOut));
  }
  return Math.max(0, Math.min(4, gain));
}

/** 判断组件是否为内置字幕组件 */
function isCaptionComponent(clip: KodaClip): boolean {
  const src = (clip.compositionSrc ?? '').toLowerCase();
  return src.includes('flova-caption');
}

/** 判断组件是否为内置天气粒子组件 */
function isWeatherParticleComponent(clip: KodaClip): boolean {
  const src = (clip.compositionSrc ?? '').toLowerCase();
  return src.includes('weather-particles');
}

/** 锁定元素上所有 CSS Web Animations 到精确局部时间（毫秒） */
function syncElementAnimations(el: Element, localTimeSec: number): void {
  if (typeof el.getAnimations !== 'function') return;
  const anims = el.getAnimations({ subtree: false });
  const targetMs = Math.max(0, localTimeSec * 1000);
  for (const anim of anims) {
    try {
      anim.pause();
      anim.currentTime = targetMs;
    } catch {
      // 个别只读动画忽略
    }
  }
}

/** 渲染原生高精度字幕盒（1:1 复刻 flova-caption/index.html 视觉规则） */
function updateCaptionSlot(
  slot: CaptionSlot,
  clip: KodaClip,
  localTimeSec: number,
  compHeight: number,
  compWidth: number
): void {
  const props = clip.variables ?? {};
  const box = slot.box;
  if (slot.activeClipId !== clip.id) {
    slot.activeClipId = clip.id;
    box.textContent = typeof props.text === 'string' ? props.text : '';
    box.removeAttribute('style');

    // 应用默认相对逻辑分辨率的字号与边距（替代 vh/vw，防止受外层面板高度影响）
    box.style.fontSize = `${Math.round(compHeight * 0.052)}px`;
    box.style.margin = `${Math.round(compHeight * 0.06)}px ${Math.round(compWidth * 0.08)}px`;

    const extraStyle = props.style && typeof props.style === 'object' ? (props.style as Record<string, unknown>) : null;
    if (extraStyle) {
      for (const [k, v] of Object.entries(extraStyle)) {
        if (typeof v === 'string') box.style.setProperty(k, v);
      }
    }
    const setOpt = (k: string, v: unknown) => {
      if ((typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v)) {
        box.style.setProperty(k, String(v));
      }
    };
    setOpt('color', props.color);
    if (typeof props.fontSize === 'number') setOpt('font-size', `${props.fontSize}px`);
    else if (typeof props.fontSize === 'string') setOpt('font-size', props.fontSize);
    setOpt('font-family', props.fontFamily);
    setOpt('font-weight', props.fontWeight);
    setOpt('background', props.background);
    if (props.wrap === 'nowrap') setOpt('white-space', 'nowrap');

    const pos =
      props.position === 'top' || props.position === 'center' || props.position === 'bottom' || props.position === 'free'
        ? props.position
        : 'bottom';
    slot.layer.dataset.position = pos;
    slot.layer.dataset.origin = props.origin === 'top-left' ? 'top-left' : 'center';
    if (pos === 'free') {
      const x = typeof props.x === 'number' && Number.isFinite(props.x) ? props.x : 50;
      const y = typeof props.y === 'number' && Number.isFinite(props.y) ? props.y : 80;
      setOpt('left', `${x}%`);
      setOpt('top', `${y}%`);
    }
    if (typeof props.maxWidth === 'number' && Number.isFinite(props.maxWidth) && props.maxWidth > 0) {
      setOpt('max-width', `${props.maxWidth}%`);
    }
    if (props.animation === 'fade' || props.animation === 'pop' || props.animation === 'slide') {
      setOpt('animation', `koda-cap-${props.animation} 0.3s ease-out both`);
    }
  }
  syncElementAnimations(box, localTimeSec);
}

/** 确定性伪随机（复刻 weather-particles/index.html） */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function getParticleSeeds(slot: ParticleSlot, seedRaw: unknown, countRaw: unknown): ParticleSeed[] {
  const safeCount = Math.max(1, Math.min(500, Math.round(Number(countRaw) || 85)));
  const safeSeed = Math.max(0, Math.round(Number(seedRaw) || 1)) >>> 0;
  const key = `${safeSeed}:${safeCount}`;
  if (key === slot.cachedKey) return slot.seeds;
  const next = seededRandom(safeSeed);
  const arr: ParticleSeed[] = [];
  for (let i = 0; i < safeCount; i += 1) {
    arr.push({ x: next(), y: next(), phase: next(), speed: next(), size: next() });
  }
  slot.cachedKey = key;
  slot.seeds = arr;
  return arr;
}

/** 内置零 iframe 粒子渲染（支持 rain / snow / fog / smoke） */
function renderParticles(
  slot: ParticleSlot,
  props: Record<string, unknown>,
  seconds: number,
  width: number,
  height: number
): void {
  const ctx = slot.ctx;
  const tau = Math.PI * 2;
  const pixel = height / 1080;
  const kind = typeof props.kind === 'string' ? props.kind : 'rain';
  const intensity = Math.max(0, Math.min(1, Number(props.intensity ?? 0.3)));
  const sizeScale = Math.max(0.1, Number(props.size ?? 1));
  const seeds = getParticleSeeds(slot, props.seed, props.count);

  ctx.clearRect(0, 0, width, height);
  ctx.lineJoin = 'round';

  for (let i = 0; i < seeds.length; i += 1) {
    const p = seeds[i];
    if (kind === 'fog') {
      const yCenter = props.y !== undefined ? Number(props.y) : 0.88;
      const drift = p.x + seconds * (0.012 + 0.016 * p.speed);
      const normX = (((drift % 1.5) + 1.5) % 1.5) - 0.25;
      const band = (p.y - 0.5) * 0.28;
      const fx = normX * width;
      const fy = (yCenter + band) * height + Math.sin(seconds * 0.45 + p.phase * tau) * height * 0.018;
      const fr = height * sizeScale * (0.13 + p.size * 0.09);
      const fa = (0.45 + 0.55 * (0.5 + 0.5 * Math.sin(seconds * 0.6 + p.phase * tau))) * intensity;
      ctx.save();
      ctx.translate(fx, fy);
      ctx.scale(2.6, 0.82);
      const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, fr);
      grad.addColorStop(0, `rgba(215,207,100,${fa})`);
      grad.addColorStop(0.55, `rgba(215,207,100,${fa * 0.42})`);
      grad.addColorStop(1, 'rgba(215,207,100,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, fr, 0, tau);
      ctx.fill();
      ctx.restore();
      continue;
    }

    const wrap = (n: number) => n - Math.floor(n);
    const isRain = kind === 'rain';
    const isSnow = kind === 'snow';
    const margin = 42 * pixel;
    const x =
      wrap(
        p.x +
          seconds * (isRain ? -0.09 : 0.012) +
          (isRain ? 0 : 0.012 * Math.sin(seconds + p.phase * tau))
      ) *
        (width + 2 * margin) -
      margin;
    const y =
      wrap(
        p.y +
          seconds *
            (isRain ? 0.62 + p.speed * 0.45 : isSnow ? 0.045 + p.speed * 0.055 : -0.009 - p.speed * 0.02)
      ) *
        (height + 2 * margin) -
      margin;
    const radius = (0.65 + p.size * (isSnow ? 2.5 : 1.7)) * pixel * sizeScale;
    ctx.globalAlpha = intensity * (0.25 + 0.75 * p.phase) * (0.75 + 0.25 * Math.sin(seconds * 1.2 + p.phase * tau));
    ctx.beginPath();
    if (isRain) {
      ctx.moveTo(x, y);
      ctx.lineTo(x - radius * 3, y + radius * 10);
      ctx.strokeStyle = '#d6e7ff';
      ctx.lineWidth = (0.8 + p.size) * pixel;
      ctx.stroke();
    } else {
      ctx.arc(x, y, radius, 0, tau);
      ctx.fillStyle = isSnow ? '#f3f7ff' : '#ffebcc';
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

/** 清理舞台 DOM 与缓存 */
function clearStageState(): void {
  stageGeneration += 1;
  trackLayerElements.clear();
  videoElements.clear();
  imageElements.clear();
  captionSlots.clear();
  particleSlots.clear();
  clearAudioPool();
  clearStageError();
  elStageCanvas.innerHTML = '';
}

/** 直接在主文档 #koda-stage-canvas 挂载整条时间线（零嵌套主舞台 iframe） */
function mountStage(data: KodaProjectPayload): void {
  clearStageState();
  const gen = stageGeneration;
  const { timeline } = data;

  elStageEmpty.style.display = 'none';
  elStageViewport.style.display = 'block';
  layoutStageViewport();

  // 安全作用域化并注入时间线 CSS @keyframes
  const oldStyle = document.getElementById('koda-timeline-style');
  if (oldStyle) oldStyle.remove();
  const styleEl = document.createElement('style');
  styleEl.id = 'koda-timeline-style';
  styleEl.textContent = scopeTimelineCss(timeline.styleText, '#koda-stage-canvas');
  document.head.appendChild(styleEl);

  // 找出初始时间码命中的首条视频以加速首帧解码
  const initialVideoIds = new Set<string>();
  for (const track of timeline.tracks) {
    for (const clip of track.clips) {
      if (clip.disabled || clip.kind !== 'video') continue;
      if (isClipActiveAt(clip, currentTime, timeline.duration)) {
        initialVideoIds.add(clip.id);
      }
    }
  }

  for (const track of timeline.tracks) {
    const hasVisual = track.clips.some((c) => c.kind !== 'audio');
    if (!hasVisual) continue;

    const layer = document.createElement('div');
    layer.className = 'koda-track-layer';
    layer.dataset.trackId = track.id;
    layer.style.zIndex = String(track.zIndex);
    if (timelineView?.isTrackHidden(track.id) ?? track.hidden) {
      layer.classList.add('koda-slot-hidden');
    }
    elStageCanvas.appendChild(layer);
    trackLayerElements.set(track.id, layer);

    for (const clip of track.clips) {
      if (clip.disabled) continue;

      if (clip.kind === 'video' && clip.mediaUrl) {
        const video = document.createElement('video');
        video.id = clip.id;
        video.className = 'clip koda-slot-hidden';
        if (clip.inlineStyle) video.setAttribute('style', clip.inlineStyle);
        const fullUrl = buildUrl(clip.mediaUrl);
        if (!isSameHttpOrigin(fullUrl)) video.crossOrigin = 'anonymous';
        video.muted = true; // 声音统一由 Web Audio 多轨混音驱动
        video.playsInline = true;
        video.preload = initialVideoIds.has(clip.id) ? 'auto' : 'metadata';

        video.addEventListener('loadedmetadata', () => {
          if (gen !== stageGeneration) return;
          if (isClipActiveAt(clip, currentTime, timeline.duration)) {
            const targetMedia = clip.mediaStart + (currentTime - clip.start) * clip.playbackRate;
            if (Math.abs(video.currentTime - targetMedia) > 0.04) {
              try {
                video.currentTime = targetMedia;
              } catch {
                // 忽略寻址异常
              }
            }
          }
        });
        video.addEventListener('loadeddata', () => {
          if (gen !== stageGeneration) return;
          if (isClipActiveAt(clip, currentTime, timeline.duration)) {
            renderFrame(currentTime, playing);
          }
        });
        video.addEventListener('error', () => {
          if (gen !== stageGeneration) return;
          const mediaErr = video.error;
          showStageError(
            `视频加载失败 (${clip.id}): ${mediaErr ? `code=${mediaErr.code} ${mediaErr.message || ''}` : '未知错误'} · ${fullUrl.split('?')[0]}`
          );
        });
        video.src = fullUrl;
        layer.appendChild(video);
        videoElements.set(clip.id, video);
      } else if (clip.kind === 'image' && clip.mediaUrl) {
        const img = document.createElement('img');
        img.id = clip.id;
        img.className = 'clip koda-slot-hidden';
        if (clip.inlineStyle) img.setAttribute('style', clip.inlineStyle);
        const fullUrl = buildUrl(clip.mediaUrl);
        if (!isSameHttpOrigin(fullUrl)) img.crossOrigin = 'anonymous';
        img.alt = clip.label;
        img.decoding = 'async';
        img.addEventListener('error', () => {
          if (gen !== stageGeneration) return;
          showStageError(`图片加载失败 (${clip.id}): ${fullUrl.split('?')[0]}`);
        });
        img.src = fullUrl;
        layer.appendChild(img);
        imageElements.set(clip.id, img);
      } else if (clip.kind === 'component' && !clip.unsupportedBackend) {
        if (isCaptionComponent(clip)) {
          if (!captionSlots.has(track.id)) {
            const capLayer = document.createElement('div');
            capLayer.className = 'koda-caption-layer koda-slot-hidden';
            capLayer.dataset.position = 'bottom';
            capLayer.dataset.origin = 'center';
            const box = document.createElement('div');
            box.className = 'koda-caption-box';
            capLayer.appendChild(box);
            layer.appendChild(capLayer);
            captionSlots.set(track.id, { layer: capLayer, box, activeClipId: null });
          }
        } else if (isWeatherParticleComponent(clip)) {
          if (!particleSlots.has(track.id)) {
            const canvas = document.createElement('canvas');
            canvas.className = 'koda-particle-canvas koda-slot-hidden';
            canvas.width = timeline.width || 1920;
            canvas.height = timeline.height || 1080;
            const ctx = canvas.getContext('2d');
            if (ctx) {
              layer.appendChild(canvas);
              particleSlots.set(track.id, { canvas, ctx, cachedKey: '', seeds: [] });
            }
          }
        }
      }
    }
  }

  renderFrame(currentTime, playing);
}

/** 按播放头位置同步多轨音频混音 */
function syncAudioTracks(t: number, isPlaying: boolean): void {
  if (!payload) return;
  const activeIds = new Set<string>();
  const keepIds = new Set<string>();

  for (const track of payload.timeline.tracks) {
    const trackMuted =
      (timelineView?.isTrackHidden(track.id) ?? track.hidden) ||
      (timelineView?.isTrackMuted(track.id) ?? track.muted);
    for (const clip of track.clips) {
      if (clip.disabled || !clip.mediaUrl) continue;
      const isSoundClip = clip.kind === 'audio' || (clip.kind === 'video' && !clip.muted);
      if (!isSoundClip) continue;

      const nearWindow = t >= clip.start - 2.5 && t <= clip.end + 1;
      if (nearWindow) keepIds.add(clip.id);
      if (trackMuted) continue;
      if (isClipActiveAt(clip, t, payload.timeline.duration)) {
        activeIds.add(clip.id);
        let inst = audioPool.get(clip.id);
        if (!inst && isPlaying) {
          const ctx = ensureAudioContext();
          if (ctx && masterGainNode) {
            const audio = document.createElement('audio');
            const fullUrl = buildUrl(clip.mediaUrl);
            audio.preload = 'auto';
            if (!isSameHttpOrigin(fullUrl)) audio.crossOrigin = 'anonymous';
            audio.src = fullUrl;
            const srcNode = ctx.createMediaElementSource(audio);
            const gainNode = ctx.createGain();
            gainNode.gain.value = 0;
            srcNode.connect(gainNode);
            gainNode.connect(masterGainNode);
            inst = { clipId: clip.id, audio, gainNode };
            audioPool.set(clip.id, inst);
          }
        }
        if (inst) {
          const localTime = t - clip.start;
          const targetMediaTime = clip.mediaStart + localTime * clip.playbackRate;
          inst.gainNode.gain.value = computeClipGain(clip, localTime);
          inst.audio.playbackRate = Math.max(0.25, Math.min(4, clip.playbackRate * playbackRate));

          if (isPlaying) {
            if (inst.audio.readyState >= 1 && Math.abs(inst.audio.currentTime - targetMediaTime) > 0.22) {
              try {
                inst.audio.currentTime = targetMediaTime;
              } catch {
                // 等待元数据
              }
            }
            if (inst.audio.paused) {
              void inst.audio.play().catch(() => {});
            }
          } else {
            if (!inst.audio.paused) inst.audio.pause();
            if (inst.audio.readyState >= 1 && Math.abs(inst.audio.currentTime - targetMediaTime) > 0.08) {
              try {
                inst.audio.currentTime = targetMediaTime;
              } catch {
                // 忽略寻址异常
              }
            }
          }
        }
      }
    }
  }

  for (const [id, inst] of audioPool.entries()) {
    if (!activeIds.has(id)) {
      inst.gainNode.gain.value = 0;
      if (!inst.audio.paused) inst.audio.pause();
    }
    if (!keepIds.has(id) && !activeIds.has(id)) {
      try {
        inst.audio.pause();
        inst.audio.src = '';
        inst.gainNode.disconnect();
      } catch {
        // 忽略清理异常
      }
      audioPool.delete(id);
    }
  }
}

/** 渲染单帧：视频/底图/运镜/字幕/粒子/音频/播放头 */
function renderFrame(t: number, isPlaying: boolean): void {
  if (!payload) return;
  const { timeline } = payload;
  const dur = timeline.duration;
  const fps = timeline.fps;
  const clamped = Math.max(0, Math.min(dur, t));
  currentTime = clamped;

  elTimecode.innerHTML = `${formatTimecode(clamped, fps)} <span class="muted">/ ${formatTimecode(dur, fps)}</span>`;

  const activeCaptions = new Set<string>();
  const activeParticles = new Set<string>();
  let showNativeHint = false;

  for (const track of timeline.tracks) {
    const isHidden = timelineView?.isTrackHidden(track.id) ?? track.hidden;
    const layerEl = trackLayerElements.get(track.id);
    if (layerEl) {
      layerEl.classList.toggle('koda-slot-hidden', isHidden);
    }
    if (isHidden) {
      for (const clip of track.clips) {
        if (clip.kind === 'video') {
          const v = videoElements.get(clip.id);
          if (v && !v.paused) v.pause();
        }
      }
      continue;
    }

    for (const clip of track.clips) {
      if (clip.disabled) continue;
      const active = isClipActiveAt(clip, clamped, dur);
      const localTime = clamped - clip.start;

      if (active && (clip.hasNativeEffects || clip.unsupportedBackend)) {
        showNativeHint = true;
      }

      if (clip.kind === 'video') {
        const el = videoElements.get(clip.id);
        if (!el) continue;
        if (active) {
          el.classList.remove('koda-slot-hidden');
          if (el.preload !== 'auto') el.preload = 'auto';
          const targetMedia = clip.mediaStart + localTime * clip.playbackRate;
          el.playbackRate = Math.max(0.25, Math.min(4, clip.playbackRate * playbackRate));
          if (isPlaying) {
            if (el.readyState >= 1 && Math.abs(el.currentTime - targetMedia) > 0.2) {
              try {
                el.currentTime = targetMedia;
              } catch {
                // 等待元数据
              }
            }
            if (el.paused) void el.play().catch(() => {});
          } else {
            if (!el.paused) el.pause();
            if (el.readyState >= 1 && Math.abs(el.currentTime - targetMedia) > 0.04) {
              try {
                el.currentTime = targetMedia;
              } catch {
                // 等待元数据
              }
            }
          }
          syncElementAnimations(el, localTime);
        } else {
          el.classList.add('koda-slot-hidden');
          if (!el.paused) el.pause();
          if (clip.start > clamped && clip.start - clamped <= 2.5 && el.preload !== 'auto') {
            el.preload = 'auto';
          }
        }
      } else if (clip.kind === 'image') {
        const el = imageElements.get(clip.id);
        if (!el) continue;
        if (active) {
          el.classList.remove('koda-slot-hidden');
          syncElementAnimations(el, localTime);
        } else {
          el.classList.add('koda-slot-hidden');
        }
      } else if (clip.kind === 'component' && !clip.unsupportedBackend) {
        if (active && isCaptionComponent(clip)) {
          const slot = captionSlots.get(track.id);
          if (slot) {
            activeCaptions.add(track.id);
            slot.layer.classList.remove('koda-slot-hidden');
            updateCaptionSlot(slot, clip, localTime + clip.playbackStart, timeline.height, timeline.width);
          }
        } else if (active && isWeatherParticleComponent(clip)) {
          const slot = particleSlots.get(track.id);
          if (slot) {
            activeParticles.add(track.id);
            slot.canvas.classList.remove('koda-slot-hidden');
            renderParticles(slot, clip.variables ?? {}, localTime + clip.playbackStart, timeline.width, timeline.height);
          }
        }
      }
    }
  }

  for (const [trackId, slot] of captionSlots.entries()) {
    if (!activeCaptions.has(trackId)) {
      slot.layer.classList.add('koda-slot-hidden');
    }
  }
  for (const [trackId, slot] of particleSlots.entries()) {
    if (!activeParticles.has(trackId)) {
      slot.canvas.classList.add('koda-slot-hidden');
    }
  }

  elNativeFxPill.classList.toggle('show', showNativeHint);
  renderStagePins();
  timelineView?.updatePlayhead(clamped, isPlaying);
  syncAudioTracks(clamped, isPlaying);
}

/** 动画循环 */
function tick(ts: number): void {
  if (!playing || !payload) {
    rafId = null;
    return;
  }
  const dt = lastFrameTs > 0 ? Math.min(0.1, (ts - lastFrameTs) / 1000) : 0;
  lastFrameTs = ts;
  let next = currentTime + dt * playbackRate;
  if (next >= payload.timeline.duration) {
    next = payload.timeline.duration;
    setPlaying(false);
    renderFrame(next, false);
    return;
  }
  renderFrame(next, true);
  rafId = window.requestAnimationFrame(tick);
}

function setPlaying(nextPlaying: boolean): void {
  if (!payload) return;
  if (nextPlaying) {
    if (currentTime >= payload.timeline.duration - 0.01) {
      currentTime = 0;
    }
    const ctx = ensureAudioContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    playing = true;
    lastFrameTs = performance.now();
    elBtnPlay.innerHTML = renderIcon('pause', 14);
    elBtnPlay.title = '暂停 (Space)';
    elBtnPlay.setAttribute('aria-label', '暂停');
    if (rafId === null) rafId = window.requestAnimationFrame(tick);
  } else {
    playing = false;
    elBtnPlay.innerHTML = renderIcon('play', 14);
    elBtnPlay.title = '播放 (Space)';
    elBtnPlay.setAttribute('aria-label', '播放');
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    renderFrame(currentTime, false);
  }
}

/** 渲染工程信息条与校验徽章 */
function renderMetaStrip(data: KodaProjectPayload): void {
  const { timeline, project } = data;
  const missingCount = timeline.assets.missingFiles.length;
  elMetaStrip.innerHTML = `
    <span class="meta-chip"><strong>${timeline.width}×${timeline.height}</strong></span>
    <span class="meta-chip">${timeline.fps} fps</span>
    <span class="meta-chip">时长 <strong>${formatTimecode(timeline.duration, timeline.fps)}</strong></span>
    <span class="meta-chip">素材 <strong>${timeline.assets.existingFiles}/${timeline.assets.totalUniqueFiles}</strong>（视频 ${timeline.assets.videoFiles} · 图 ${timeline.assets.imageFiles} · 音 ${timeline.assets.audioFiles}）</span>
    <span class="meta-chip">${formatBytes(timeline.assets.totalBytes)}</span>
    <span class="meta-spacer"></span>
    <span class="meta-chip" title="${escapeHtml(project.rootPath)}">${escapeHtml(project.displayName)}</span>
  `;

  elBtnValidate.classList.remove('is-warn', 'is-error');
  if (missingCount > 0) {
    elValidateIcon.innerHTML = renderIcon('alertTriangle', 13);
    elValidateLabel.textContent = `缺失 ${missingCount}`;
    elBtnValidate.classList.add('is-error');
  } else if (timeline.hasNativeEffects || timeline.hasUnsupportedBackend) {
    elValidateIcon.innerHTML = renderIcon('alertTriangle', 13);
    elValidateLabel.textContent = '原生特效';
    elBtnValidate.classList.add('is-warn');
  } else if (lastValidation?.available) {
    const lintOk = Boolean(lastValidation.lint?.ok);
    const valOk = Boolean(lastValidation.validate?.ok);
    if (lintOk && valOk) {
      elValidateIcon.innerHTML = renderIcon('shieldCheck', 13);
      elValidateLabel.textContent = '通过';
    } else {
      const count =
        (lastValidation.lint?.diagnostics?.length ?? 0) +
        (lastValidation.validate?.diagnostics?.length ?? 0);
      elValidateIcon.innerHTML = renderIcon('alertTriangle', 13);
      elValidateLabel.textContent = `${count || '异常'}`;
      elBtnValidate.classList.add('is-warn');
    }
  } else {
    elValidateIcon.innerHTML = renderIcon('shieldCheck', 13);
    elValidateLabel.textContent = `${timeline.assets.existingFiles}/${timeline.assets.totalUniqueFiles}`;
  }
}

/** 渲染校验抽屉内容 */
function renderDiagnosticsDrawer(): void {
  if (!payload) return;
  const { timeline } = payload;
  const parts: string[] = [];

  const missing = timeline.assets.missingFiles;
  parts.push(`
    <div class="diag-card">
      <h4>
        <span>本地素材完整性</span>
        <span class="${missing.length === 0 ? 'diag-ok' : 'diag-err'}">
          ${missing.length === 0 ? `✓ ${timeline.assets.existingFiles}/${timeline.assets.totalUniqueFiles} 全部就绪` : `缺失 ${missing.length} 个`}
        </span>
      </h4>
      ${missing.length > 0 ? `<ul class="diag-list">${missing.map((m) => `<li>${escapeHtml(m)}</li>`).join('')}</ul>` : `<div style="font-size:11px;color:var(--text-secondary);">视频 ${timeline.assets.videoFiles} · 图片 ${timeline.assets.imageFiles} · 音频 ${timeline.assets.audioFiles} · 组件源 ${timeline.assets.componentSources}</div>`}
    </div>
  `);

  if (timeline.warnings.length > 0) {
    parts.push(`
      <div class="diag-card">
        <h4><span>预览能力提醒</span><span class="diag-warn">${timeline.warnings.length} 条</span></h4>
        <ul class="diag-list">${timeline.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>
      </div>
    `);
  }

  if (lastValidation) {
    if (!lastValidation.available) {
      parts.push(`
        <div class="diag-card">
          <h4><span>官方 flova-cli 校验</span><span class="diag-warn">不可用</span></h4>
          <div style="font-size:11px;color:var(--text-secondary);">${escapeHtml(lastValidation.reason ?? '')}</div>
        </div>
      `);
    } else {
      for (const [label, res] of [
        ['flova-cli lint', lastValidation.lint],
        ['flova-cli validate', lastValidation.validate],
      ] as const) {
        if (!res) continue;
        parts.push(`
          <div class="diag-card">
            <h4>
              <span>${label}</span>
              <span class="${res.ok ? 'diag-ok' : 'diag-err'}">${res.ok ? '✓ 0 错误 / 0 警告' : `存在 ${res.diagnostics.length} 条诊断`}</span>
            </h4>
            ${
              res.diagnostics.length > 0
                ? `<ul class="diag-list">${res.diagnostics.map((d) => `<li>${escapeHtml(`[${d.code ?? d.severity ?? 'INFO'}] ${d.message ?? JSON.stringify(d)}`)}</li>`).join('')}</ul>`
                : res.error
                  ? `<div class="diag-err" style="font-size:11px;">${escapeHtml(res.error)}</div>`
                  : ''
            }
          </div>
        `);
      }
    }
  } else {
    parts.push(`
      <div class="diag-card">
        <h4><span>官方 flova-cli 校验</span><span style="color:var(--text-muted);font-weight:400;">尚未运行</span></h4>
        <div style="font-size:11px;color:var(--text-secondary);">点击右上角「运行 flova-cli 校验」即可调用本机 Flova Koda 内置 CLI 执行 lint 与 validate。</div>
      </div>
    `);
  }

  elDiagBody.innerHTML = parts.join('');
}

/** 填充工程下拉列表 */
function renderProjectSelect(selectedKey?: string | null): void {
  if (projects.length === 0) {
    elProjectSelect.innerHTML = '<option value="">未发现本地 Koda 工程</option>';
    return;
  }
  elProjectSelect.innerHTML = projects
    .map(
      (p) =>
        `<option value="${escapeHtml(p.projectKey)}"${p.projectKey === selectedKey ? ' selected' : ''}>${escapeHtml(p.displayName)}</option>`
    )
    .join('');
}

/** 填充时间线切换下拉列表 */
function renderTimelineSelect(summary: KodaProjectSummary, activeHref: string): void {
  if (summary.timelines.length <= 1) {
    elTimelineSelect.style.display = 'none';
    return;
  }
  elTimelineSelect.style.display = 'inline-block';
  elTimelineSelect.innerHTML = summary.timelines
    .map(
      (tl) =>
        `<option value="${escapeHtml(tl.href)}"${tl.href === activeHref ? ' selected' : ''}>${escapeHtml(tl.name)}</option>`
    )
    .join('');
}

/** 加载并切换工程 */
async function loadProject(
  projectQuery?: string | null,
  timelineHref?: string | null,
  initialTimeSec = 0
): Promise<void> {
  setPlaying(false);
  clearStageError();
  elStageEmpty.style.display = 'block';
  elStageEmpty.innerHTML = '<h3>正在加载工程…</h3><p>正在解析时间线与媒体资源…</p>';
  elStageViewport.style.display = 'none';
  elNativeFxPill.classList.remove('show');
  lastValidation = null;

  try {
    const res = await apiFetch<KodaProjectPayload & { ok: true }>('/api/project', {
      query: { project: projectQuery ?? undefined, timeline: timelineHref ?? undefined },
    });
    payload = res;
    currentTime = Math.max(0, Math.min(res.timeline.duration, initialTimeSec));
    renderProjectSelect(res.project.projectKey);
    renderTimelineSelect(res.project, res.timeline.href);
    renderMetaStrip(res);
    timelineView?.setTimeline(res.timeline, currentTime);
    renderDiagnosticsDrawer();
    syncAnnotationsUi();
    elTimecode.innerHTML = `${formatTimecode(currentTime, res.timeline.fps)} <span class="muted">/ ${formatTimecode(res.timeline.duration, res.timeline.fps)}</span>`;
    mountStage(res);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    payload = null;
    timelineView?.setTimeline(null, 0);
    syncAnnotationsUi();
    elStageEmpty.style.display = 'block';
    elStageEmpty.innerHTML = `<h3>未能加载工程</h3><p>${escapeHtml(msg)}</p>`;
    showStageError(msg);
  }
}

/** 刷新工程列表 */
async function refreshProjects(
  preferredProject?: string | null,
  preferredTimeline?: string | null,
  initialTimeSec = 0
): Promise<void> {
  try {
    const res = await apiFetch<{
      ok: boolean;
      projects: KodaProjectSummary[];
      defaultProjectKey: string | null;
    }>('/api/projects');
    projects = res.projects;
    if (projects.length === 0) {
      renderProjectSelect(null);
      elStageEmpty.style.display = 'block';
      elStageEmpty.innerHTML = '<h3>未发现 Koda 工程</h3><p>请确认 ~/Movies/Flova 下存在含 .flova/project.json 的工程。</p>';
      elStageViewport.style.display = 'none';
      return;
    }
    await loadProject(preferredProject ?? res.defaultProjectKey, preferredTimeline, initialTimeSec);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    elStageEmpty.style.display = 'block';
    elStageEmpty.innerHTML = `<h3>连接预览服务失败</h3><p>${escapeHtml(msg)}</p>`;
    showStageError(`扫描工程失败：${msg}`);
  }
}

/** 运行官方 flova-cli 校验 */
async function runOfficialValidation(): Promise<void> {
  if (!payload) return;
  elBtnRunValidate.disabled = true;
  elBtnRunValidate.textContent = '校验中…';
  try {
    const res = await apiFetch<{ ok: boolean; validation: KodaValidationResult }>('/api/validate', {
      method: 'POST',
      body: { project: payload.project.projectKey },
    });
    lastValidation = res.validation;
    renderMetaStrip(payload);
    renderDiagnosticsDrawer();
    showToast(res.validation.available ? '官方 flova-cli 校验完成' : res.validation.reason ?? '校验不可用');
  } catch (err) {
    showToast(`校验异常：${err instanceof Error ? err.message : String(err)}`, 4000);
  } finally {
    elBtnRunValidate.disabled = false;
    elBtnRunValidate.textContent = '运行 flova-cli 校验';
  }
}

/** 唤起 Flova Koda 桌面端或打开 Finder */
async function launchAction(action: 'koda' | 'finder'): Promise<void> {
  if (!payload) return;
  const btn = action === 'koda' ? elBtnOpenKoda : elBtnFinder;
  btn.disabled = true;
  try {
    const res = await apiFetch<{ ok: boolean; message: string }>('/api/open-koda', {
      method: 'POST',
      body: { project: payload.project.projectKey, action },
    });
    showToast(res.message, 4000);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 4500);
  } finally {
    btn.disabled = false;
  }
}

/** 主题切换 */
function applyThemeIcon(theme: 'light' | 'dark'): void {
  elBtnTheme.innerHTML = renderIcon(theme === 'dark' ? 'sun' : 'moon', 14);
  elBtnTheme.title = theme === 'dark' ? '切换为亮色主题' : '切换为暗色主题';
  elBtnTheme.setAttribute('aria-label', elBtnTheme.title);
}

function toggleTheme(): void {
  const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  applyThemeIcon(next);
}

/** 统一复制文本到剪贴板（兼容沙箱 iframe 回退 execCommand） */
async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 继续走兜底方案
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** Data URL 转 Blob（用于写入图片剪贴板） */
function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/.exec(dataUrl);
  if (!match) return null;
  try {
    const bin = atob(match[2]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new Blob([bytes], { type: match[1] });
  } catch {
    return null;
  }
}

/** 在舞台中央短暂淡出状态图标 OSD */
function showStageOsd(iconName: IconName): void {
  elStageOsd.innerHTML = renderIcon(iconName, 26);
  elStageOsd.classList.remove('show');
  void elStageOsd.offsetWidth;
  elStageOsd.classList.add('show');
}

/** 控制悬浮图标条显示与自动淡出 */
function showHoverBar(): void {
  if (hoverBarHideTimer !== null) {
    window.clearTimeout(hoverBarHideTimer);
    hoverBarHideTimer = null;
  }
  if (payload) {
    elStageHoverBar.classList.add('visible');
  }
}

function scheduleHideHoverBar(): void {
  if (annotating || elContextMenu.classList.contains('open')) return;
  if (hoverBarHideTimer !== null) window.clearTimeout(hoverBarHideTimer);
  hoverBarHideTimer = window.setTimeout(() => {
    if (!annotating && !elContextMenu.classList.contains('open')) {
      elStageHoverBar.classList.remove('visible');
    }
    hoverBarHideTimer = null;
  }, 1200);
}

/** 统一控制时间线收起 / 展开（大画布沉浸模式） */
function setTimelineCollapsed(collapsed: boolean): void {
  elTimelineShell.classList.toggle('collapsed', collapsed);
  elTimelineResizer.classList.toggle('collapsed', collapsed);
  elBtnToggleTl.innerHTML = renderIcon(collapsed ? 'panelBottomOpen' : 'panelBottomClose', 14);
  elBtnToggleTl.title = collapsed ? '展开时间线' : '收起时间线';
  elBtnToggleTl.setAttribute('aria-label', elBtnToggleTl.title);
  elBtnStageImmersive.innerHTML = renderIcon(collapsed ? 'minimize' : 'maximize', 14);
  elBtnStageImmersive.title = collapsed ? '退出沉浸模式（双击画面）' : '大画布沉浸模式（双击画面）';
  elBtnStageImmersive.setAttribute('aria-label', elBtnStageImmersive.title);
  window.requestAnimationFrame(() => {
    layoutStageViewport();
    if (!collapsed) timelineView?.handleResize();
  });
}

/** 切换画布打点批注模式 */
function setAnnotating(next: boolean): void {
  annotating = next && Boolean(payload);
  elStageViewport.classList.toggle('is-annotating', annotating);
  elBtnStageAnnotate.classList.toggle('is-active', annotating);
  elAnnotateBanner.classList.toggle('show', annotating);
  if (annotating) {
    showHoverBar();
  } else {
    scheduleHideHoverBar();
  }
}

/** 获取当前加载时间线所属的批注列表 */
function getCurrentTimelineAnnotations(): StageAnnotation[] {
  if (!payload) return [];
  const pk = payload.project.projectKey;
  const href = payload.timeline.href;
  return annotations.filter((a) => a.projectKey === pk && a.timelineHref === href);
}

/** 在舞台上按当前播放时间展示匹配的定位红点（按 key 防抖避免高频重建 DOM） */
function renderStagePins(): void {
  if (!payload) {
    if (lastRenderedPinKey !== '') {
      elStagePinOverlay.innerHTML = '';
      lastRenderedPinKey = '';
    }
    return;
  }
  const visible = getCurrentTimelineAnnotations().filter(
    (a) => Math.abs(a.timeSec - currentTime) <= 0.35 || a.id === highlightedAnnoId
  );
  const key = visible
    .map((a) => `${a.id}:${a.id === highlightedAnnoId ? '1' : '0'}:${a.xPct},${a.yPct}`)
    .join('|');
  if (key === lastRenderedPinKey) return;
  lastRenderedPinKey = key;

  elStagePinOverlay.innerHTML = '';
  for (const item of visible) {
    const pin = document.createElement('div');
    pin.className = `stage-pin${item.id === highlightedAnnoId ? ' is-highlighted' : ''}`;
    pin.style.left = `${item.xPct}%`;
    pin.style.top = `${item.yPct}%`;
    pin.textContent = String(item.index);
    pin.title = `#${item.index} ${formatTimecode(item.timeSec, item.fps)} · ${item.comment}`;
    elStagePinOverlay.appendChild(pin);
  }
}

/** 将批注同步到 MCP App 对话上下文 pill */
async function syncAnnotationsToHost(): Promise<void> {
  if (!mcpApp || !hostCaps.updateModelContext) return;
  const content = annotations.map((item) => {
    const snippet = item.comment.replace(/\s+/g, ' ').slice(0, 18);
    const tc = formatTimecode(item.timeSec, item.fps);
    return {
      type: 'text' as const,
      text: formatAnnotationBlock(item),
      _meta: {
        'com.google.antigravity/ui': {
          label: `Koda #${item.index} ${tc} · ${snippet}`,
          description: `${item.projectName} (${item.xPx}, ${item.yPx})`,
        },
      },
    };
  });
  try {
    await mcpApp.updateModelContext({ content });
  } catch (err) {
    console.error('[koda-preview] updateModelContext 失败:', err);
  }
}

/** 将全部批注直接发送到当前 MCP 对话 */
async function sendAnnotationsToChat(): Promise<void> {
  const list = getCurrentTimelineAnnotations();
  if (list.length === 0 || !mcpApp || !hostCaps.message) return;
  try {
    await mcpApp.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: formatAllAnnotationsMarkdown(list) }],
    });
    showToast('已发送批注到当前对话');
  } catch (err) {
    showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`, 3600);
  }
}

/** 渲染底部批注 Dock、舞台 Pin 与时间线标尺 Marker */
function syncAnnotationsUi(): void {
  const currentList = getCurrentTimelineAnnotations();
  elAnnoDock.classList.toggle('show', currentList.length > 0);
  elBtnAnnoSend.style.display = currentList.length > 0 && hostCaps.message ? 'inline-flex' : 'none';

  elAnnoChips.innerHTML = '';
  for (const item of currentList) {
    const chip = document.createElement('div');
    chip.className = 'anno-chip';
    chip.title = `${formatTimecode(item.timeSec, item.fps)} (${item.xPx}, ${item.yPx}) · ${item.comment}`;

    const idxSpan = document.createElement('span');
    idxSpan.className = 'anno-chip-idx';
    idxSpan.textContent = `#${item.index}`;
    const tcSpan = document.createElement('span');
    tcSpan.className = 'anno-chip-tc';
    tcSpan.textContent = formatTimecode(item.timeSec, item.fps);
    const textSpan = document.createElement('span');
    textSpan.textContent = item.comment.replace(/\s+/g, ' ').slice(0, 14);

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'anno-chip-rm';
    rmBtn.innerHTML = renderIcon('close', 10);
    rmBtn.title = '删除此条批注';
    rmBtn.setAttribute('aria-label', '删除此条批注');
    rmBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      annotations = annotations.filter((a) => a.id !== item.id);
      if (highlightedAnnoId === item.id) highlightedAnnoId = null;
      syncAnnotationsUi();
      void syncAnnotationsToHost();
    });

    chip.appendChild(idxSpan);
    chip.appendChild(tcSpan);
    chip.appendChild(textSpan);
    chip.appendChild(rmBtn);
    chip.addEventListener('click', () => jumpToAnnotation(item));
    elAnnoChips.appendChild(chip);
  }

  const markers: TimelineMarker[] = currentList.map((a) => ({
    id: a.id,
    index: a.index,
    timeSec: a.timeSec,
    comment: a.comment,
  }));
  timelineView?.setMarkers(markers);
  lastRenderedPinKey = '';
  renderStagePins();
}

/** 跳转到某条批注对应帧并高亮定位标 */
function jumpToAnnotation(item: StageAnnotation): void {
  setPlaying(false);
  highlightedAnnoId = item.id;
  lastRenderedPinKey = '';
  renderFrame(item.timeSec, false);
  window.setTimeout(() => {
    if (highlightedAnnoId === item.id) {
      highlightedAnnoId = null;
      lastRenderedPinKey = '';
      renderStagePins();
    }
  }, 1600);
}

/** 按 object-fit 计算媒体源裁切与目标绘制矩形 */
function drawMediaWithObjectFit(
  ctx: CanvasRenderingContext2D,
  source: HTMLVideoElement | HTMLImageElement,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  objectFit: string
): void {
  if (srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0) return;
  if (objectFit === 'fill') {
    ctx.drawImage(source, 0, 0, srcW, srcH, 0, 0, dstW, dstH);
    return;
  }
  const srcRatio = srcW / srcH;
  const dstRatio = dstW / dstH;
  if (objectFit === 'contain') {
    let drawW = dstW;
    let drawH = dstH;
    if (srcRatio > dstRatio) {
      drawH = dstW / srcRatio;
    } else {
      drawW = dstH * srcRatio;
    }
    ctx.drawImage(source, 0, 0, srcW, srcH, (dstW - drawW) / 2, (dstH - drawH) / 2, drawW, drawH);
    return;
  }
  // 默认 cover
  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;
  if (srcRatio > dstRatio) {
    sw = srcH * dstRatio;
    sx = (srcW - sw) / 2;
  } else {
    sh = srcW / dstRatio;
    sy = (srcH - sh) / 2;
  }
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dstW, dstH);
}

/** 在离屏 Canvas 上按 flova-caption 规则绘制自动换行字幕 */
function drawCaptionOnCanvas(
  ctx: CanvasRenderingContext2D,
  clip: KodaClip,
  outW: number,
  outH: number,
  outScale: number
): void {
  const props = clip.variables ?? {};
  const rawText = typeof props.text === 'string' ? props.text : props.text != null ? String(props.text) : '';
  const text = rawText.trim();
  if (!text) return;

  const fontSize =
    typeof props.fontSize === 'number' && Number.isFinite(props.fontSize)
      ? Math.max(12, props.fontSize * outScale)
      : Math.round(outH * 0.052);
  const fontFamily =
    typeof props.fontFamily === 'string' && props.fontFamily
      ? props.fontFamily
      : '"PingFang SC", "Noto Sans SC", system-ui, sans-serif';
  const fontWeight = props.fontWeight !== undefined ? String(props.fontWeight) : '600';
  const color = typeof props.color === 'string' && props.color ? props.color : '#ffffff';
  const maxWidthPct =
    typeof props.maxWidth === 'number' && Number.isFinite(props.maxWidth) && props.maxWidth > 0
      ? props.maxWidth
      : props.position === 'free'
        ? 92
        : 84;
  const maxLineW = outW * (maxWidthPct / 100);
  const lineHeight = fontSize * 1.35;

  ctx.save();
  ctx.font = `${fontWeight} ${fontSize}px ${fontFamily}`;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';

  // 按换行符与字符宽度逐行折行
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let cur = '';
    for (const ch of para) {
      const next = cur + ch;
      if (cur && ctx.measureText(next).width > maxLineW) {
        lines.push(cur);
        cur = ch;
      } else {
        cur = next;
      }
    }
    if (cur) lines.push(cur);
  }
  if (lines.length === 0) {
    ctx.restore();
    return;
  }

  const totalH = lines.length * lineHeight;
  const pos =
    props.position === 'top' || props.position === 'center' || props.position === 'bottom' || props.position === 'free'
      ? props.position
      : 'bottom';
  let centerX = outW / 2;
  let startY = outH - outH * 0.06 - totalH + lineHeight / 2;
  if (pos === 'top') {
    startY = outH * 0.06 + lineHeight / 2;
  } else if (pos === 'center') {
    startY = (outH - totalH) / 2 + lineHeight / 2;
  } else if (pos === 'free') {
    const px = typeof props.x === 'number' && Number.isFinite(props.x) ? props.x : 50;
    const py = typeof props.y === 'number' && Number.isFinite(props.y) ? props.y : 80;
    centerX = (px / 100) * outW;
    startY =
      props.origin === 'top-left'
        ? (py / 100) * outH + lineHeight / 2
        : (py / 100) * outH - totalH / 2 + lineHeight / 2;
  }

  // 可选字幕底衬
  if (typeof props.background === 'string' && props.background && props.background !== 'transparent') {
    const widest = Math.max(...lines.map((l) => ctx.measureText(l).width));
    const padX = fontSize * 0.55;
    const padY = fontSize * 0.25;
    ctx.fillStyle = props.background;
    ctx.fillRect(
      centerX - widest / 2 - padX,
      startY - lineHeight / 2 - padY,
      widest + padX * 2,
      totalH + padY * 2
    );
  }

  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(2, fontSize * 0.14);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.88)';
  ctx.fillStyle = color;

  for (let i = 0; i < lines.length; i += 1) {
    const y = startY + i * lineHeight;
    ctx.strokeText(lines[i], centerX, y);
    ctx.fillText(lines[i], centerX, y);
  }
  ctx.restore();
}

/** 离屏 Canvas 所见即所得合成当前完整画面（视频/底图 + 运镜 + 粒子 + 字幕 + 可选红点标记） */
function captureStageSnapshot(pin?: {
  xPct: number;
  yPct: number;
  index: number;
}): { dataUrl: string; width: number; height: number; warning: string | null } {
  const compW = payload?.timeline.width || 1920;
  const compH = payload?.timeline.height || 1080;
  const outScale = Math.min(1, 1920 / compW);
  const outW = Math.max(1, Math.round(compW * outScale));
  const outH = Math.max(1, Math.round(compH * outScale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { dataUrl: '', width: outW, height: outH, warning: '浏览器不支持离屏 Canvas 截帧' };
  }

  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, outW, outH);

  let warning: string | null = null;
  if (payload) {
    const dur = payload.timeline.duration;
    // 从底到顶按 zIndex 排序
    const sortedTracks = [...payload.timeline.tracks].sort((a, b) => a.zIndex - b.zIndex);

    for (const track of sortedTracks) {
      if (timelineView?.isTrackHidden(track.id) ?? track.hidden) continue;

      for (const clip of track.clips) {
        if (clip.disabled || !isClipActiveAt(clip, currentTime, dur)) continue;

        if (clip.kind === 'video' || clip.kind === 'image') {
          const el =
            clip.kind === 'video' ? videoElements.get(clip.id) : imageElements.get(clip.id);
          if (!el) continue;

          const srcW =
            el instanceof HTMLVideoElement ? el.videoWidth : el.naturalWidth;
          const srcH =
            el instanceof HTMLVideoElement ? el.videoHeight : el.naturalHeight;
          const ready =
            el instanceof HTMLVideoElement
              ? el.readyState >= 2 && srcW > 0 && srcH > 0
              : el.complete && srcW > 0 && srcH > 0;
          if (!ready) continue;

          const cs = window.getComputedStyle(el);
          const opacity = Number.parseFloat(cs.opacity);
          if (Number.isFinite(opacity) && opacity <= 0.001) continue;

          ctx.save();
          ctx.globalAlpha = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1;

          // 还原 CSS @keyframes 运镜缩放与平移（按 outScale 映射到离屏画布）
          const transform = cs.transform;
          if (transform && transform !== 'none') {
            try {
              const matrix = new DOMMatrix(transform);
              const originParts = (cs.transformOrigin || '').split(/\s+/);
              const ox = (Number.parseFloat(originParts[0]) || compW / 2) * outScale;
              const oy = (Number.parseFloat(originParts[1]) || compH / 2) * outScale;
              ctx.translate(ox, oy);
              ctx.transform(
                matrix.a,
                matrix.b,
                matrix.c,
                matrix.d,
                matrix.e * outScale,
                matrix.f * outScale
              );
              ctx.translate(-ox, -oy);
            } catch {
              // 忽略无法解析的 transform
            }
          }

          drawMediaWithObjectFit(ctx, el, srcW, srcH, outW, outH, cs.objectFit || 'cover');
          ctx.restore();
        } else if (clip.kind === 'component' && !clip.unsupportedBackend) {
          if (isWeatherParticleComponent(clip)) {
            const slot = particleSlots.get(track.id);
            if (slot) {
              ctx.drawImage(slot.canvas, 0, 0, outW, outH);
            }
          } else if (isCaptionComponent(clip)) {
            drawCaptionOnCanvas(ctx, clip, outW, outH, outScale);
          }
        }
      }
    }
  }

  // 在目标位置绘制红点序号标记
  const drawPin = () => {
    if (!pin) return;
    const px = (pin.xPct / 100) * outW;
    const py = (pin.yPct / 100) * outH;
    const r = Math.max(12, Math.round(outH * 0.022));
    ctx.save();
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = '#ef4444';
    ctx.fill();
    ctx.lineWidth = Math.max(2, Math.round(r * 0.16));
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.font = `700 ${Math.round(r * 1.08)}px -apple-system, BlinkMacSystemFont, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(pin.index), px, py + 1);
    ctx.restore();
  };

  drawPin();

  try {
    return { dataUrl: canvas.toDataURL('image/png'), width: outW, height: outH, warning };
  } catch (err) {
    warning = `当前画面含跨域受限媒体，截帧已降级为标记底图（${err instanceof Error ? err.message : String(err)}）`;
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, outW, outH);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '600 28px "PingFang SC", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('截帧受跨域策略限制（批注坐标与上下文已完整保留）', outW / 2, outH / 2);
    drawPin();
    return { dataUrl: canvas.toDataURL('image/png'), width: outW, height: outH, warning };
  }
}

/** 调用后端 /api/snapshot 将合成帧 PNG 落盘 */
async function persistSnapshot(dataUrl: string): Promise<string> {
  if (!dataUrl || !payload) return '';
  const res = await apiFetch<{ ok: boolean; filePath: string; bytes: number }>('/api/snapshot', {
    method: 'POST',
    body: {
      project: payload.project.projectKey,
      dataUrl,
    },
    timeoutMs: 15_000,
  });
  return res.filePath || '';
}

/** 快捷截帧：合成 PNG → 落盘保存 + 尽量写入系统剪贴板 */
async function handleQuickSnapshot(): Promise<void> {
  if (!payload) return;
  const shot = captureStageSnapshot();
  if (!shot.dataUrl) {
    showToast(shot.warning || '截帧失败');
    return;
  }

  let savedPath = '';
  let saveError = '';
  try {
    savedPath = await persistSnapshot(shot.dataUrl);
  } catch (err) {
    saveError = err instanceof Error ? err.message : String(err);
  }

  let copiedImg = false;
  const blob = dataUrlToBlob(shot.dataUrl);
  if (
    blob &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function' &&
    typeof ClipboardItem !== 'undefined'
  ) {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      copiedImg = true;
    } catch {
      copiedImg = false;
    }
  }

  if (copiedImg && savedPath) {
    const fileName = savedPath.split('/').pop() || savedPath;
    showToast(`截帧已复制并保存：${fileName}`, 3600);
  } else if (savedPath) {
    await copyTextToClipboard(savedPath);
    const fileName = savedPath.split('/').pop() || savedPath;
    showToast(`截帧已保存并复制路径：${fileName}`, 3800);
  } else if (copiedImg) {
    showToast('截帧已复制到剪贴板');
  } else {
    showToast(`截帧保存失败：${saveError || shot.warning || '未知错误'}`, 4000);
  }
}

/** 关闭右键上下文菜单 */
function closeContextMenu(): void {
  elContextMenu.classList.remove('open');
  ctxMenuState = null;
}

/** 在指定位置打开右键上下文菜单 */
function openContextMenu(ev: MouseEvent): void {
  if (!payload) return;
  ev.preventDefault();
  if (stageClickTimer !== null) {
    window.clearTimeout(stageClickTimer);
    stageClickTimer = null;
  }

  const rect = elStageViewport.getBoundingClientRect();
  const point = clientToCanvasPoint(
    ev.clientX,
    ev.clientY,
    rect,
    payload.timeline.width,
    payload.timeline.height
  );
  const ctx = inspectActiveClipsAt(payload.timeline, currentTime, (id) =>
    timelineView?.isTrackHidden(id) ?? false
  );
  ctxMenuState = { point, ctx };

  elCtxPlayIcon.innerHTML = renderIcon(playing ? 'pause' : 'play', 13);
  elCtxPlayLabel.textContent = playing ? '暂停' : '播放';

  const hasVisual = Boolean(ctx.visual);
  elCtxFocusVisual.disabled = !hasVisual;
  elCtxVisualHint.textContent = ctx.visual?.clip.id || '无';

  const hasCaption = Boolean(ctx.caption);
  elCtxFocusCaption.disabled = !hasCaption;
  elCtxCaptionHint.textContent = ctx.caption?.clip.id || '无';

  const anchorClip = ctx.visual?.clip ?? ctx.caption?.clip ?? null;
  elCtxJumpStart.disabled = !anchorClip;
  elCtxJumpEnd.disabled = !anchorClip;
  elCtxStartHint.textContent = anchorClip ? formatTimecode(anchorClip.start, payload.timeline.fps) : '';
  elCtxEndHint.textContent = anchorClip ? formatTimecode(anchorClip.end, payload.timeline.fps) : '';

  elContextMenu.classList.add('open');
  // 测量实际尺寸并做视口边界翻转钳制
  const menuW = elContextMenu.offsetWidth || 230;
  const menuH = elContextMenu.offsetHeight || 280;
  const pos = computeMenuPosition(
    ev.clientX,
    ev.clientY,
    menuW,
    menuH,
    window.innerWidth,
    window.innerHeight
  );
  elContextMenu.style.left = `${pos.left}px`;
  elContextMenu.style.top = `${pos.top}px`;
  showHoverBar();
}

/** 打开画面打点批注弹窗 */
function openAnnotationAtPoint(point: CanvasPoint): void {
  if (!payload) return;
  setPlaying(false);
  const ctx = inspectActiveClipsAt(payload.timeline, currentTime, (id) =>
    timelineView?.isTrackHidden(id) ?? false
  );
  const index = nextAnnoSeq;
  const shot = captureStageSnapshot({ xPct: point.xPct, yPct: point.yPct, index });

  pendingAnno = {
    point,
    ctx,
    index,
    dataUrl: shot.dataUrl,
    captureWarning: shot.warning,
  };

  elAnnoModalTitle.textContent = `添加画面批注 #${index}`;
  elAnnoPreviewImg.src = shot.dataUrl;
  const metaParts: string[] = [
    `<span>时间码 <strong>${formatTimecode(ctx.timeSec, ctx.fps)}</strong> (${ctx.timeSec.toFixed(2)}s)</span>`,
    `<span>坐标 <strong>${point.xPx}, ${point.yPx}</strong> (${point.xPct.toFixed(1)}%, ${point.yPct.toFixed(1)}%)</span>`,
  ];
  if (ctx.visual) {
    metaParts.push(
      `<span class="anno-meta-wide">画面 <strong>${escapeHtml(ctx.visual.clip.id)}</strong> · ${escapeHtml(ctx.visual.clip.label)}</span>`
    );
  }
  if (ctx.caption) {
    const capText = ctx.caption.text.replace(/\s+/g, ' ').trim();
    metaParts.push(
      `<span class="anno-meta-wide">字幕 <strong>${escapeHtml(ctx.caption.clip.id)}</strong>${capText ? ` · "${escapeHtml(capText)}"` : ''}</span>`
    );
  }
  if (shot.warning) {
    metaParts.push(`<span class="anno-meta-wide" style="color:var(--warn);">${escapeHtml(shot.warning)}</span>`);
  }
  elAnnoMeta.innerHTML = metaParts.join('');
  elAnnoInput.value = '';
  elBtnAnnoSave.disabled = false;
  elBtnAnnoSave.textContent = '保存批注';
  elAnnoModalBackdrop.classList.add('open');
  window.requestAnimationFrame(() => elAnnoInput.focus());
}

/** 关闭批注弹窗 */
function closeAnnotationModal(): void {
  elAnnoModalBackdrop.classList.remove('open');
  pendingAnno = null;
}

/** 提交保存批注：落盘快照 → 更新 Dock/Pin/Marker → 同步 MCP pill */
async function submitPendingAnnotation(): Promise<void> {
  if (!payload || !pendingAnno) return;
  const comment = elAnnoInput.value.trim();
  if (!comment) {
    showToast('请输入修改意见');
    elAnnoInput.focus();
    return;
  }

  elBtnAnnoSave.disabled = true;
  elBtnAnnoSave.textContent = '保存中…';
  let framePath = '';
  try {
    if (pendingAnno.dataUrl) {
      framePath = await persistSnapshot(pendingAnno.dataUrl);
    }
  } catch (err) {
    showToast(`截帧落盘失败，已仅保留批注文本：${err instanceof Error ? err.message : String(err)}`, 4000);
  } finally {
    elBtnAnnoSave.disabled = false;
    elBtnAnnoSave.textContent = '保存批注';
  }

  const item: StageAnnotation = {
    id: `anno-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    index: pendingAnno.index,
    projectKey: payload.project.projectKey,
    projectName: payload.project.displayName,
    projectPath: payload.project.rootPath,
    timelineHref: payload.timeline.href,
    timelineName: payload.timeline.name,
    timeSec: pendingAnno.ctx.timeSec,
    fps: pendingAnno.ctx.fps,
    xPx: pendingAnno.point.xPx,
    yPx: pendingAnno.point.yPx,
    xPct: pendingAnno.point.xPct,
    yPct: pendingAnno.point.yPct,
    comment,
    framePath,
    visualClipId: pendingAnno.ctx.visual?.clip.id ?? null,
    visualLabel: pendingAnno.ctx.visual?.clip.label ?? null,
    visualSrc: pendingAnno.ctx.visual?.clip.src || null,
    captionClipId: pendingAnno.ctx.caption?.clip.id ?? null,
    captionText: pendingAnno.ctx.caption?.text ?? null,
  };

  nextAnnoSeq += 1;
  annotations.push(item);
  closeAnnotationModal();
  setAnnotating(false);
  highlightedAnnoId = item.id;
  syncAnnotationsUi();
  void syncAnnotationsToHost();
  showToast(
    hostCaps.updateModelContext
      ? `已添加批注 #${item.index} 并挂载到对话上下文`
      : `已添加批注 #${item.index}，可点「复制反馈」粘贴给 AI`
  );
  window.setTimeout(() => {
    if (highlightedAnnoId === item.id) {
      highlightedAnnoId = null;
      lastRenderedPinKey = '';
      renderStagePins();
    }
  }, 1500);
}

/** 绑定 UI 交互 */
function bindEvents(): void {
  elProjectSelect.addEventListener('change', () => {
    const key = elProjectSelect.value;
    if (key) void loadProject(key, null, 0);
  });

  elTimelineSelect.addEventListener('change', () => {
    if (payload && elTimelineSelect.value) {
      void loadProject(payload.project.projectKey, elTimelineSelect.value, 0);
    }
  });

  elBtnRefresh.addEventListener('click', () => {
    void refreshProjects(payload?.project.projectKey ?? null, payload?.timeline.href ?? null, currentTime);
  });

  elBtnValidate.addEventListener('click', () => {
    renderDiagnosticsDrawer();
    elDiagBackdrop.classList.add('open');
  });
  elBtnCloseDiag.addEventListener('click', () => elDiagBackdrop.classList.remove('open'));
  elDiagBackdrop.addEventListener('click', (ev) => {
    if (ev.target === elDiagBackdrop) elDiagBackdrop.classList.remove('open');
  });
  elBtnRunValidate.addEventListener('click', () => void runOfficialValidation());

  elBtnOpenKoda.addEventListener('click', () => void launchAction('koda'));
  elNativeFxPill.addEventListener('click', () => void launchAction('koda'));
  elBtnFinder.addEventListener('click', () => void launchAction('finder'));
  elBtnTheme.addEventListener('click', toggleTheme);
  elBtnDismissStageErr.addEventListener('click', clearStageError);

  elBtnPrevCut.addEventListener('click', () => {
    if (!payload) return;
    timelineView?.stepCut(-1);
  });
  elBtnNextCut.addEventListener('click', () => {
    if (!payload) return;
    timelineView?.stepCut(1);
  });
  elBtnPlay.addEventListener('click', () => setPlaying(!playing));
  elBtnPrevFrame.addEventListener('click', () => {
    if (!payload) return;
    setPlaying(false);
    renderFrame(currentTime - 1 / payload.timeline.fps, false);
  });
  elBtnNextFrame.addEventListener('click', () => {
    if (!payload) return;
    setPlaying(false);
    renderFrame(currentTime + 1 / payload.timeline.fps, false);
  });

  elSpeedSelect.addEventListener('change', () => {
    playbackRate = Number(elSpeedSelect.value) || 1;
    renderFrame(currentTime, playing);
  });

  elBtnMute.addEventListener('click', () => {
    masterMuted = !masterMuted;
    elBtnMute.innerHTML = renderIcon(masterMuted ? 'volumeOff' : 'volumeOn', 14);
    elBtnMute.title = masterMuted ? '取消静音' : '静音';
    elBtnMute.setAttribute('aria-label', elBtnMute.title);
    if (masterGainNode) masterGainNode.gain.value = masterMuted ? 0 : masterVolume;
  });

  elVolumeSlider.addEventListener('input', () => {
    masterVolume = Number(elVolumeSlider.value);
    if (masterVolume > 0 && masterMuted) {
      masterMuted = false;
      elBtnMute.innerHTML = renderIcon('volumeOn', 14);
      elBtnMute.title = '静音';
      elBtnMute.setAttribute('aria-label', '静音');
    }
    if (masterGainNode) masterGainNode.gain.value = masterMuted ? 0 : masterVolume;
  });

  timelineView = new TimelineView(
    {
      shell: elTimelineShell,
      resizer: elTimelineResizer,
      inspector: elClipInspector,
      btnZoomOut: elBtnTlZoomOut,
      zoomLabel: elTlZoomLabel,
      btnZoomIn: elBtnTlZoomIn,
      btnFit: elBtnTlFit,
      btnFollow: elBtnTlFollow,
      btnLocate: elBtnTlLocate,
      scroll: elTimelineScroll,
      inner: elTimelineInner,
    },
    {
      onSeek: (sec) => renderFrame(sec, playing),
      onScrubStart: () => {
        wasPlayingBeforeScrub = playing;
        if (playing) setPlaying(false);
      },
      onScrubEnd: () => {
        if (wasPlayingBeforeScrub) {
          wasPlayingBeforeScrub = false;
          setPlaying(true);
        }
      },
      onTrackStateChange: () => {
        if (payload) renderFrame(currentTime, playing);
      },
      onResize: () => layoutStageViewport(),
      onMarkerClick: (marker) => {
        const target = annotations.find((a) => a.id === marker.id);
        if (target) jumpToAnnotation(target);
        else renderFrame(marker.timeSec, false);
      },
    }
  );

  elBtnToggleTl.addEventListener('click', () => {
    setTimelineCollapsed(!elTimelineShell.classList.contains('collapsed'));
  });

  // ── 舞台悬浮图标条显隐 ──
  elStageContainer.addEventListener('pointerenter', showHoverBar);
  elStageContainer.addEventListener('pointermove', showHoverBar);
  elStageContainer.addEventListener('pointerleave', scheduleHideHoverBar);

  elBtnStageAnnotate.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setAnnotating(!annotating);
  });
  elBtnExitAnnotate.addEventListener('click', (ev) => {
    ev.stopPropagation();
    setAnnotating(false);
  });
  elBtnStageSnapshot.addEventListener('click', (ev) => {
    ev.stopPropagation();
    void handleQuickSnapshot();
  });
  elBtnStageImmersive.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const nextCollapsed = !elTimelineShell.classList.contains('collapsed');
    setTimelineCollapsed(nextCollapsed);
    showStageOsd(nextCollapsed ? 'maximize' : 'minimize');
  });

  // ── 舞台单击播放/暂停（Alt+点击 或批注模式打点）、双击大画布沉浸、右键菜单 ──
  elStageViewport.addEventListener('click', (ev) => {
    if (!payload) return;
    closeContextMenu();
    if (ev.altKey || annotating) {
      if (stageClickTimer !== null) {
        window.clearTimeout(stageClickTimer);
        stageClickTimer = null;
      }
      const rect = elStageViewport.getBoundingClientRect();
      const point = clientToCanvasPoint(
        ev.clientX,
        ev.clientY,
        rect,
        payload.timeline.width,
        payload.timeline.height
      );
      openAnnotationAtPoint(point);
      return;
    }
    if (stageClickTimer !== null) {
      window.clearTimeout(stageClickTimer);
      stageClickTimer = null;
    }
    stageClickTimer = window.setTimeout(() => {
      stageClickTimer = null;
      const next = !playing;
      setPlaying(next);
      showStageOsd(next ? 'play' : 'pause');
    }, 210);
  });

  elStageViewport.addEventListener('dblclick', (ev) => {
    if (!payload || annotating || ev.altKey) return;
    if (stageClickTimer !== null) {
      window.clearTimeout(stageClickTimer);
      stageClickTimer = null;
    }
    const nextCollapsed = !elTimelineShell.classList.contains('collapsed');
    setTimelineCollapsed(nextCollapsed);
    showStageOsd(nextCollapsed ? 'maximize' : 'minimize');
  });

  elStageViewport.addEventListener('contextmenu', openContextMenu);

  // 点击空白处关闭右键菜单
  window.addEventListener('pointerdown', (ev) => {
    if (
      elContextMenu.classList.contains('open') &&
      !elContextMenu.contains(ev.target as Node)
    ) {
      closeContextMenu();
    }
  });
  window.addEventListener('resize', closeContextMenu);

  // 右键菜单项动作分发
  elContextMenu.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-ctx-action]');
    if (!btn || btn.disabled || !payload || !ctxMenuState) return;
    const action = btn.dataset.ctxAction;
    const { point, ctx } = ctxMenuState;
    closeContextMenu();

    if (action === 'toggle-play') {
      const next = !playing;
      setPlaying(next);
      showStageOsd(next ? 'play' : 'pause');
    } else if (action === 'annotate-here') {
      openAnnotationAtPoint(point);
    } else if (action === 'focus-visual' && ctx.visual) {
      if (elTimelineShell.classList.contains('collapsed')) setTimelineCollapsed(false);
      window.requestAnimationFrame(() => timelineView?.focusClip(ctx.visual!.clip.id));
    } else if (action === 'focus-caption' && ctx.caption) {
      if (elTimelineShell.classList.contains('collapsed')) setTimelineCollapsed(false);
      window.requestAnimationFrame(() => timelineView?.focusClip(ctx.caption!.clip.id));
    } else if (action === 'jump-clip-start') {
      const target = ctx.visual?.clip ?? ctx.caption?.clip;
      if (target) {
        setPlaying(false);
        renderFrame(target.start + 0.001, false);
      }
    } else if (action === 'jump-clip-end') {
      const target = ctx.visual?.clip ?? ctx.caption?.clip;
      if (target) {
        setPlaying(false);
        renderFrame(Math.max(target.start, target.end - 1 / payload.timeline.fps), false);
      }
    } else if (action === 'copy-context') {
      const text = formatFrameContextText(payload.project, payload.timeline, ctx, point);
      void copyTextToClipboard(text).then((ok) =>
        showToast(ok ? '已复制当前帧上下文' : '复制失败，请手动重试')
      );
    } else if (action === 'snapshot') {
      void handleQuickSnapshot();
    } else if (action === 'open-koda') {
      void launchAction('koda');
    }
  });

  // ── 批注弹窗事件 ──
  elBtnAnnoClose.addEventListener('click', closeAnnotationModal);
  elBtnAnnoCancel.addEventListener('click', closeAnnotationModal);
  elAnnoModalBackdrop.addEventListener('click', (ev) => {
    if (ev.target === elAnnoModalBackdrop) closeAnnotationModal();
  });
  elBtnAnnoSave.addEventListener('click', () => void submitPendingAnnotation());
  elAnnoInput.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
      ev.preventDefault();
      void submitPendingAnnotation();
    } else if (ev.code === 'Escape') {
      ev.preventDefault();
      closeAnnotationModal();
    }
  });

  // ── 底部批注 Dock 事件 ──
  elBtnAnnoCopy.addEventListener('click', () => {
    const md = formatAllAnnotationsMarkdown(getCurrentTimelineAnnotations());
    if (!md) return;
    void copyTextToClipboard(md).then((ok) =>
      showToast(ok ? '已复制批注 Markdown，可直接粘贴给 AI' : '复制失败')
    );
  });
  elBtnAnnoSend.addEventListener('click', () => void sendAnnotationsToChat());
  elBtnAnnoClear.addEventListener('click', () => {
    if (!payload) return;
    const pk = payload.project.projectKey;
    const href = payload.timeline.href;
    annotations = annotations.filter((a) => !(a.projectKey === pk && a.timelineHref === href));
    highlightedAnnoId = null;
    syncAnnotationsUi();
    void syncAnnotationsToHost();
    showToast('已清空当前时间线批注');
  });

  window.addEventListener('keydown', (ev) => {
    if (
      ev.target instanceof HTMLInputElement ||
      ev.target instanceof HTMLSelectElement ||
      ev.target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    if (ev.code === 'Space') {
      ev.preventDefault();
      setPlaying(!playing);
    } else if (ev.code === 'ArrowLeft' && payload) {
      ev.preventDefault();
      setPlaying(false);
      const step = ev.shiftKey ? 1 : 1 / payload.timeline.fps;
      renderFrame(currentTime - step, false);
    } else if (ev.code === 'ArrowRight' && payload) {
      ev.preventDefault();
      setPlaying(false);
      const step = ev.shiftKey ? 1 : 1 / payload.timeline.fps;
      renderFrame(currentTime + step, false);
    } else if (ev.key === '[' && payload) {
      ev.preventDefault();
      timelineView?.stepCut(-1);
    } else if (ev.key === ']' && payload) {
      ev.preventDefault();
      timelineView?.stepCut(1);
    } else if ((ev.key === '=' || ev.key === '+') && payload) {
      ev.preventDefault();
      timelineView?.zoomBy(1.5);
    } else if ((ev.key === '-' || ev.key === '_') && payload) {
      ev.preventDefault();
      timelineView?.zoomBy(1 / 1.5);
    } else if (ev.key === '0' && payload) {
      ev.preventDefault();
      timelineView?.zoomFit();
    } else if (
      (ev.key === 'c' || ev.key === 'C') &&
      !ev.metaKey &&
      !ev.ctrlKey &&
      !ev.altKey &&
      payload
    ) {
      ev.preventDefault();
      setAnnotating(!annotating);
    } else if (ev.code === 'Escape') {
      if (elContextMenu.classList.contains('open')) {
        closeContextMenu();
      } else if (elAnnoModalBackdrop.classList.contains('open')) {
        closeAnnotationModal();
      } else if (annotating) {
        setAnnotating(false);
      } else {
        elDiagBackdrop.classList.remove('open');
      }
    }
  });

  const ro = new ResizeObserver(() => layoutStageViewport());
  ro.observe(elStageContainer);
}

/** 初始化启动：区分 Sidecar（含 SafeContentFrame blob:）与 MCP App 双模式 */
async function bootstrap(): Promise<void> {
  hydrateDataIcons(document);
  bindEvents();

  if (isSidecarMode && sidecarCfg) {
    const params = getEffectiveSearchParams();
    apiOrigin =
      sidecarCfg.apiOrigin ||
      (/^https?:\/\//i.test(window.location.origin) ? window.location.origin : '');
    httpToken =
      window.__ANTIGRAVITY_SIDECAR_CONFIG__?.token ||
      sidecarCfg.token ||
      params.get('token') ||
      params.get('__agy_token') ||
      '';
    const initProj =
      params.get('project') ||
      params.get('projectPath') ||
      sidecarCfg.initialProject;
    const initTl = params.get('timeline') || sidecarCfg.initialTimeline;
    const rawT = params.get('t') || params.get('timeSec');
    const parsedT = rawT ? Number(rawT) : NaN;
    const initTime =
      Number.isFinite(parsedT) && parsedT >= 0 ? parsedT : sidecarCfg.initialTimeSec;
    await refreshProjects(initProj, initTl, initTime);
    return;
  }

  // MCP App 模式
  mcpApp = new App({ name: '反重力 Koda 预览', version: '1.0.0' }, {});

  mcpApp.ontoolresult = (result) => {
    const sc = (result as { structuredContent?: Record<string, unknown> })?.structuredContent;
    if (!sc) return;
    if (typeof sc.previewOrigin === 'string') apiOrigin = sc.previewOrigin;
    if (typeof sc.httpToken === 'string') httpToken = sc.httpToken;
    if (Array.isArray(sc.projects)) {
      projects = sc.projects as KodaProjectSummary[];
    }
    const initProj = typeof sc.initialProject === 'string' ? sc.initialProject : null;
    const initTl = typeof sc.initialTimeline === 'string' ? sc.initialTimeline : null;
    const initTime = typeof sc.initialTimeSec === 'number' ? sc.initialTimeSec : 0;
    void refreshProjects(initProj, initTl, initTime);
  };

  mcpApp.onhostcontextchanged = (ctx) => {
    if (ctx.theme) {
      applyDocumentTheme(ctx.theme);
      document.documentElement.setAttribute('data-theme', ctx.theme);
      applyThemeIcon(ctx.theme === 'dark' ? 'dark' : 'light');
    }
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  await mcpApp.connect();
  const caps = mcpApp.getHostCapabilities();
  hostCaps.message = Boolean(caps?.message);
  hostCaps.updateModelContext = Boolean(caps?.updateModelContext);
  syncAnnotationsUi();
  const ctx = mcpApp.getHostContext();
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
    applyThemeIcon(ctx.theme === 'dark' ? 'dark' : 'light');
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

void bootstrap();
