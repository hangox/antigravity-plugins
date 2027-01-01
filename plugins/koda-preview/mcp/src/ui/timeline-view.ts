/**
 * 专业 NLE 风格多轨时间线视图组件
 * - 严格分层：标尺吸顶、轨道头吸左、红线不穿透文字、红三角手柄永远吸顶可拖
 * - 精确像素坐标 + 窄片段自动隐藏文字 + 悬停预览线与时间码气泡
 * - 就地切换轨道显隐/静音（不重建 DOM、不丢滚动位置、可取消原始 hidden/muted）
 * - 支持锚点平滑缩放（按钮 / Ctrl+滚轮）、播放头自动跟随、可拖拽高度分割条
 */

import type { KodaClip, KodaTimelineData, KodaTrack } from '../types.ts';
import { renderIcon } from './icons.ts';
import {
  NARROW_CLIP_PX,
  TRACK_HEADER_WIDTH,
  clampPxPerSec,
  collectCutPoints,
  computeFitPxPerSec,
  computeRulerTicks,
  computeZoomScrollLeft,
  formatTimecode,
  isClipActiveAt,
  timeToX,
  xToTime,
} from './timeline-math.ts';

export interface TimelineMarker {
  id: string;
  index: number;
  timeSec: number;
  comment: string;
}

export interface TimelineViewCallbacks {
  onSeek: (timeSec: number) => void;
  onScrubStart: () => void;
  onScrubEnd: () => void;
  onTrackStateChange: () => void;
  onResize: () => void;
  onMarkerClick?: (marker: TimelineMarker) => void;
}

export interface TimelineViewElements {
  shell: HTMLElement;
  resizer: HTMLElement;
  inspector: HTMLElement;
  btnZoomOut: HTMLButtonElement;
  zoomLabel: HTMLElement;
  btnZoomIn: HTMLButtonElement;
  btnFit: HTMLButtonElement;
  btnFollow: HTMLButtonElement;
  btnLocate: HTMLButtonElement;
  scroll: HTMLDivElement;
  inner: HTMLDivElement;
}

/** HTML 转义 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 根据轨道特征分配柔和配色 */
function getClipClass(track: KodaTrack, clip: KodaClip): string {
  if (clip.kind === 'video') return 'kind-video';
  if (clip.kind === 'image') return 'kind-image';
  if (clip.kind === 'component') return 'kind-component';
  const low = `${track.id} ${track.name}`.toLowerCase();
  if (low.includes('voice') || low.includes('人声') || low.includes('旁白')) return 'kind-voice';
  if (low.includes('bgm') || low.includes('配乐') || low.includes('music')) return 'kind-bgm';
  return 'kind-audio';
}

export class TimelineView {
  private readonly els: TimelineViewElements;
  private readonly cb: TimelineViewCallbacks;

  private timeline: KodaTimelineData | null = null;
  private currentTime = 0;
  private pxPerSec = 0;
  private fitMode = true;
  private followPlayhead = true;
  private selectedClipId: string | null = null;
  private scrubbing = false;
  private cutPoints: number[] = [];

  private readonly hiddenTracks = new Set<string>();
  private readonly mutedTracks = new Set<string>();

  // 缓存的 DOM 引用（避免每次时间更新或切换状态重建整个时间线）
  private rulerLaneEl: HTMLDivElement | null = null;
  private markerLayerEl: HTMLDivElement | null = null;
  private playheadHeadEl: HTMLDivElement | null = null;
  private playheadStemEl: HTMLDivElement | null = null;
  private hoverLineEl: HTMLDivElement | null = null;
  private hoverBadgeEl: HTMLDivElement | null = null;
  private markers: TimelineMarker[] = [];
  private readonly flashTimers = new Map<string, number>();
  private readonly trackRowEls = new Map<string, HTMLDivElement>();
  private readonly trackHideBtnEls = new Map<string, HTMLButtonElement>();
  private readonly trackMuteBtnEls = new Map<string, HTMLButtonElement>();
  private readonly clipEls = new Map<string, HTMLDivElement>();
  private readonly clipMetaById = new Map<string, { clip: KodaClip; track: KodaTrack }>();
  private activeClipIds = new Set<string>();
  private lastInspectorKey = '';
  private resizeObserver: ResizeObserver | null = null;

  constructor(els: TimelineViewElements, cb: TimelineViewCallbacks) {
    this.els = els;
    this.cb = cb;
    this.bindStaticEvents();
  }

  /** 是否隐藏了指定轨道 */
  public isTrackHidden(trackId: string): boolean {
    return this.hiddenTracks.has(trackId);
  }

  /** 是否静音了指定轨道 */
  public isTrackMuted(trackId: string): boolean {
    return this.mutedTracks.has(trackId);
  }

  /** 是否正在拖拽 scrub */
  public isScrubbing(): boolean {
    return this.scrubbing;
  }

  /** 设置标尺批注标记点（就地刷新标记层，不重建整条时间线） */
  public setMarkers(markers: TimelineMarker[]): void {
    this.markers = [...markers];
    this.renderMarkers();
  }

  /** 选中并滚动定位到指定 Clip，附带一次性脉冲高亮反馈 */
  public focusClip(clipId: string): boolean {
    if (!this.timeline) return false;
    const meta = this.clipMetaById.get(clipId);
    if (!meta) return false;
    this.selectClip(clipId);

    const { clip, track } = meta;
    const viewportLaneWidth = this.getViewportLaneWidth();
    const clipCenterX = timeToX(clip.start + clip.duration * 0.5, this.pxPerSec);
    if (!this.fitMode) {
      this.els.scroll.scrollLeft = Math.max(0, clipCenterX - viewportLaneWidth * 0.5);
    }

    const rowEl = this.trackRowEls.get(track.id);
    rowEl?.scrollIntoView({ block: 'nearest' });

    const clipEl = this.clipEls.get(clipId);
    if (clipEl) {
      const oldTimer = this.flashTimers.get(clipId);
      if (oldTimer !== undefined) window.clearTimeout(oldTimer);
      clipEl.classList.remove('is-flash');
      void clipEl.offsetWidth;
      clipEl.classList.add('is-flash');
      const timer = window.setTimeout(() => {
        clipEl.classList.remove('is-flash');
        this.flashTimers.delete(clipId);
      }, 950);
      this.flashTimers.set(clipId, timer);
    }
    return true;
  }

  /** 在标尺层就地重绘批注标记点 */
  private renderMarkers(): void {
    const layer = this.markerLayerEl;
    if (!layer) return;
    layer.innerHTML = '';
    if (!this.timeline || this.markers.length === 0) return;

    const fps = this.timeline.fps;
    const dur = this.timeline.duration;
    for (const m of this.markers) {
      const clamped = Math.max(0, Math.min(dur, m.timeSec));
      const x = timeToX(clamped, this.pxPerSec);
      const pin = document.createElement('button');
      pin.type = 'button';
      pin.className = 'tl-marker-pin';
      pin.style.left = `${x}px`;
      pin.dataset.markerId = m.id;
      pin.title = `#${m.index} ${formatTimecode(clamped, fps)} · ${m.comment}`;
      pin.setAttribute('aria-label', pin.title);
      pin.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
      });
      pin.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (this.cb.onMarkerClick) {
          this.cb.onMarkerClick(m);
        } else {
          this.cb.onSeek(clamped);
        }
      });
      layer.appendChild(pin);
    }
  }

  /** 设置时间线（切换工程/时间线时彻底重置状态） */
  public setTimeline(timeline: KodaTimelineData | null, initialTime = 0): void {
    this.timeline = timeline;
    this.currentTime = initialTime;
    this.selectedClipId = null;
    this.fitMode = true;
    this.hiddenTracks.clear();
    this.mutedTracks.clear();
    this.activeClipIds.clear();
    this.lastInspectorKey = '';
    this.cutPoints = timeline ? collectCutPoints(timeline) : [];

    if (timeline) {
      for (const track of timeline.tracks) {
        if (track.hidden) this.hiddenTracks.add(track.id);
        if (track.muted) this.mutedTracks.add(track.id);
      }
      this.pxPerSec = this.getFitPxPerSec();
      this.els.scroll.scrollLeft = 0;
      this.els.scroll.scrollTop = 0;
    }

    this.render();
    this.updatePlayhead(initialTime, false);
  }

  /** 跳至上一镜 / 下一镜切点 */
  public stepCut(direction: -1 | 1): void {
    if (!this.timeline || this.cutPoints.length === 0) return;
    const t = this.currentTime;
    let target = t;
    if (direction > 0) {
      const next = this.cutPoints.find((p) => p > t + 0.03);
      target = next !== undefined ? next : this.timeline.duration;
    } else {
      for (let i = this.cutPoints.length - 1; i >= 0; i -= 1) {
        if (this.cutPoints[i] < t - 0.03) {
          target = this.cutPoints[i];
          break;
        }
      }
    }
    this.cb.onSeek(target);
  }

  /** 适配全片 */
  public zoomFit(): void {
    if (!this.timeline) return;
    this.fitMode = true;
    this.pxPerSec = this.getFitPxPerSec();
    this.render();
    this.els.scroll.scrollLeft = 0;
    this.updatePlayhead(this.currentTime, false);
  }

  /** 按倍率缩放（围绕播放头或指定锚点） */
  public zoomBy(factor: number, anchorOffsetPx?: number): void {
    if (!this.timeline) return;
    const fitPx = this.getFitPxPerSec();
    const curPx = this.fitMode ? fitPx : this.pxPerSec || fitPx;
    const nextPx = clampPxPerSec(curPx * factor, fitPx);
    if (Math.abs(nextPx - curPx) < 1e-4 && this.fitMode === (nextPx <= fitPx * 1.001)) {
      return;
    }

    const viewportLaneWidth = this.getViewportLaneWidth();
    const curScroll = this.els.scroll.scrollLeft;
    const defaultOffset = Math.max(
      0,
      Math.min(viewportLaneWidth, timeToX(this.currentTime, curPx) - curScroll)
    );
    const offset =
      anchorOffsetPx !== undefined
        ? Math.max(0, Math.min(viewportLaneWidth, anchorOffsetPx))
        : defaultOffset > 0 && defaultOffset < viewportLaneWidth
          ? defaultOffset
          : viewportLaneWidth * 0.5;
    const anchorTime = xToTime(curScroll + offset, curPx, this.timeline.duration);

    this.fitMode = nextPx <= fitPx * 1.001;
    this.pxPerSec = this.fitMode ? fitPx : nextPx;
    this.render();

    const newLaneWidth = Math.max(viewportLaneWidth, timeToX(this.timeline.duration, this.pxPerSec));
    const maxScrollLeft = Math.max(0, newLaneWidth - viewportLaneWidth);
    this.els.scroll.scrollLeft = this.fitMode
      ? 0
      : computeZoomScrollLeft({
          anchorTime,
          anchorOffsetPx: offset,
          newPxPerSec: this.pxPerSec,
          maxScrollLeft,
        });
    this.updatePlayhead(this.currentTime, false);
  }

  /** 将播放头平滑滚入可视区 */
  public locatePlayhead(): void {
    if (!this.timeline) return;
    const viewportLaneWidth = this.getViewportLaneWidth();
    const x = timeToX(this.currentTime, this.pxPerSec);
    const target = Math.max(0, x - viewportLaneWidth * 0.3);
    this.els.scroll.scrollLeft = target;
  }

  /** 仅原地更新播放头、当前命中 Clip 高亮与实时检视栏（高频零抖动） */
  public updatePlayhead(timeSec: number, isPlaying: boolean): void {
    if (!this.timeline) return;
    const dur = this.timeline.duration;
    this.currentTime = Math.max(0, Math.min(dur, timeSec));
    const x = timeToX(this.currentTime, this.pxPerSec);

    if (this.playheadHeadEl) {
      this.playheadHeadEl.style.transform = `translateX(${x}px)`;
    }
    if (this.playheadStemEl) {
      this.playheadStemEl.style.transform = `translateX(${x}px)`;
    }

    // 播放态自动跟随播放头
    if (isPlaying && this.followPlayhead && !this.fitMode && !this.scrubbing) {
      const viewportLaneWidth = this.getViewportLaneWidth();
      const scrollLeft = this.els.scroll.scrollLeft;
      const rightEdge = scrollLeft + viewportLaneWidth;
      if (x > rightEdge - 40) {
        this.els.scroll.scrollLeft = Math.max(0, x - viewportLaneWidth * 0.2);
      } else if (x < scrollLeft) {
        this.els.scroll.scrollLeft = Math.max(0, x - 24);
      }
    }

    // 更新 .is-active 播放中片段高亮
    const nextActive = new Set<string>();
    let activeVisualLabel = '';
    let activeCaptionText = '';

    for (const track of this.timeline.tracks) {
      const hidden = this.hiddenTracks.has(track.id);
      for (const clip of track.clips) {
        if (clip.disabled) continue;
        if (isClipActiveAt(clip, this.currentTime, dur)) {
          nextActive.add(clip.id);
          if (!hidden) {
            if ((clip.kind === 'video' || clip.kind === 'image') && !activeVisualLabel) {
              activeVisualLabel = clip.label || clip.id;
            } else if (
              clip.kind === 'component' &&
              (clip.compositionSrc ?? '').toLowerCase().includes('flova-caption') &&
              typeof clip.variables?.text === 'string' &&
              !activeCaptionText
            ) {
              activeCaptionText = clip.variables.text;
            }
          }
        }
      }
    }

    for (const oldId of this.activeClipIds) {
      if (!nextActive.has(oldId)) {
        this.clipEls.get(oldId)?.classList.remove('is-active');
      }
    }
    for (const id of nextActive) {
      if (!this.activeClipIds.has(id)) {
        this.clipEls.get(id)?.classList.add('is-active');
      }
    }
    this.activeClipIds = nextActive;

    // 若未手动选中 Clip，则实时刷新当前播放位置检视条
    if (!this.selectedClipId) {
      const key = `live:${activeVisualLabel}|${activeCaptionText}`;
      if (key !== this.lastInspectorKey) {
        this.lastInspectorKey = key;
        if (activeVisualLabel || activeCaptionText) {
          const segs: string[] = [];
          if (activeVisualLabel) {
            segs.push(`<span>画面 <strong>${escapeHtml(activeVisualLabel)}</strong></span>`);
          }
          if (activeCaptionText) {
            segs.push(`<span>字幕 <strong>${escapeHtml(activeCaptionText)}</strong></span>`);
          }
          this.els.inspector.innerHTML = segs.join('<span class="inspector-sep">·</span>');
        } else {
          this.els.inspector.textContent = '点击时间线任意片段可快速跳转并查看详情';
        }
      }
    }
  }

  /** 刷新缩放按钮文案与跟随状态 */
  private updateToolbarStatus(): void {
    const fitPx = this.getFitPxPerSec();
    const ratio = fitPx > 0 ? this.pxPerSec / fitPx : 1;
    this.els.zoomLabel.textContent = this.fitMode
      ? '适配'
      : `${ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1)}×`;
    this.els.btnFit.classList.toggle('is-active-toggle', this.fitMode);
    this.els.btnFollow.classList.toggle('is-active-toggle', this.followPlayhead);
  }

  /** 容器尺寸变化时重算适配缩放 */
  public handleResize(): void {
    if (!this.timeline) return;
    if (this.fitMode) {
      const nextFit = this.getFitPxPerSec();
      if (Math.abs(nextFit - this.pxPerSec) > 0.05) {
        this.pxPerSec = nextFit;
        this.render();
        this.updatePlayhead(this.currentTime, false);
      }
    }
  }

  /** 销毁监听 */
  public destroy(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
  }

  private getViewportLaneWidth(): number {
    return Math.max(180, this.els.scroll.clientWidth - TRACK_HEADER_WIDTH);
  }

  private getFitPxPerSec(): number {
    if (!this.timeline) return 1;
    return computeFitPxPerSec(this.timeline.duration, this.getViewportLaneWidth());
  }

  /** 完整重建时间线网格（仅在加载时间线、缩放或容器宽度变化时触发） */
  private render(): void {
    const timeline = this.timeline;
    this.trackRowEls.clear();
    this.trackHideBtnEls.clear();
    this.trackMuteBtnEls.clear();
    this.clipEls.clear();
    this.clipMetaById.clear();
    this.activeClipIds.clear();

    if (!timeline) {
      this.els.inner.innerHTML = '';
      this.updateToolbarStatus();
      return;
    }

    const dur = Math.max(0.1, timeline.duration);
    const viewportLaneWidth = this.getViewportLaneWidth();
    const laneWidth = this.fitMode
      ? viewportLaneWidth
      : Math.max(viewportLaneWidth, timeToX(dur, this.pxPerSec));

    this.els.inner.style.width = `${TRACK_HEADER_WIDTH + laneWidth}px`;
    this.updateToolbarStatus();

    const frag = document.createDocumentFragment();

    // ── 吸顶标尺行 ──
    const rulerRow = document.createElement('div');
    rulerRow.className = 'timeline-row ruler-row';

    const rulerHeader = document.createElement('div');
    rulerHeader.className = 'track-header corner-header';
    rulerHeader.textContent = '轨道';

    const rulerLane = document.createElement('div');
    rulerLane.className = 'track-lane ruler-lane';
    rulerLane.style.width = `${laneWidth}px`;
    this.rulerLaneEl = rulerLane;

    const ticks = computeRulerTicks(dur, this.pxPerSec, 72);
    for (const tick of ticks) {
      const tickEl = document.createElement('div');
      if (tick.major) {
        const alignRight = tick.x > laneWidth - 40;
        tickEl.className = alignRight ? 'ruler-tick major align-right' : 'ruler-tick major';
        tickEl.textContent = tick.label;
      } else {
        tickEl.className = 'ruler-tick minor';
      }
      tickEl.style.left = `${tick.x}px`;
      rulerLane.appendChild(tickEl);
    }

    // 标尺批注标记层（位于刻度线上层、红三角播放头手柄下层）
    const markerLayer = document.createElement('div');
    markerLayer.className = 'ruler-marker-layer';
    this.markerLayerEl = markerLayer;
    rulerLane.appendChild(markerLayer);

    // 吸顶红色播放头三角手柄（随标尺永远可见）
    const playheadHead = document.createElement('div');
    playheadHead.className = 'playhead-head';
    playheadHead.style.transform = `translateX(${timeToX(this.currentTime, this.pxPerSec)}px)`;
    this.playheadHeadEl = playheadHead;
    rulerLane.appendChild(playheadHead);

    // 悬停时间码气泡
    const hoverBadge = document.createElement('div');
    hoverBadge.className = 'hover-badge';
    this.hoverBadgeEl = hoverBadge;
    rulerLane.appendChild(hoverBadge);

    this.attachScrubHandlers(rulerLane);
    this.attachHoverHandlers(rulerLane);
    this.renderMarkers();

    rulerRow.appendChild(rulerHeader);
    rulerRow.appendChild(rulerLane);
    frag.appendChild(rulerRow);

    // ── 各轨道行 ──
    for (const track of timeline.tracks) {
      const row = document.createElement('div');
      row.className = 'timeline-row';
      if (this.hiddenTracks.has(track.id)) row.classList.add('is-track-hidden');
      if (this.mutedTracks.has(track.id)) row.classList.add('is-track-muted');
      this.trackRowEls.set(track.id, row);

      const header = document.createElement('div');
      header.className = 'track-header';

      const nameSpan = document.createElement('span');
      nameSpan.className = 'track-name';
      nameSpan.textContent = track.name;
      nameSpan.title = `${track.name} (${track.id})`;
      header.appendChild(nameSpan);

      const controls = document.createElement('div');
      controls.className = 'track-controls';

      if (track.locked) {
        const lockSpan = document.createElement('span');
        lockSpan.className = 'track-lock';
        lockSpan.innerHTML = renderIcon('lock', 11);
        lockSpan.title = '锁定轨道';
        controls.appendChild(lockSpan);
      }

      const hasVisual = track.clips.some((c) => c.kind !== 'audio');
      if (hasVisual) {
        const hideBtn = document.createElement('button');
        hideBtn.type = 'button';
        const isHidden = this.hiddenTracks.has(track.id);
        hideBtn.className = `track-btn${isHidden ? ' is-off' : ''}`;
        hideBtn.innerHTML = renderIcon(isHidden ? 'eyeOff' : 'eye', 12);
        hideBtn.title = isHidden ? '显示此轨道' : '隐藏此轨道';
        hideBtn.setAttribute('aria-label', hideBtn.title);
        hideBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.toggleTrackHidden(track.id);
        });
        this.trackHideBtnEls.set(track.id, hideBtn);
        controls.appendChild(hideBtn);
      }

      const hasSound = track.clips.some(
        (c) => c.kind === 'audio' || (c.kind === 'video' && !c.muted)
      );
      if (hasSound) {
        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        const isMuted = this.mutedTracks.has(track.id);
        muteBtn.className = `track-btn${isMuted ? ' is-muted' : ''}`;
        muteBtn.innerHTML = renderIcon(isMuted ? 'volumeOff' : 'volumeOn', 12);
        muteBtn.title = isMuted ? '取消轨道静音' : '静音此轨道';
        muteBtn.setAttribute('aria-label', muteBtn.title);
        muteBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.toggleTrackMuted(track.id);
        });
        this.trackMuteBtnEls.set(track.id, muteBtn);
        controls.appendChild(muteBtn);
      }

      header.appendChild(controls);

      const lane = document.createElement('div');
      lane.className = 'track-lane';
      lane.style.width = `${laneWidth}px`;
      this.attachScrubHandlers(lane, true);
      this.attachHoverHandlers(lane);

      for (const clip of track.clips) {
        const el = document.createElement('div');
        const leftPx = timeToX(clip.start, this.pxPerSec);
        const widthPx = Math.max(3, timeToX(clip.duration, this.pxPerSec));
        const isNarrow = widthPx < NARROW_CLIP_PX;

        const classes = [
          'tl-clip',
          getClipClass(track, clip),
          clip.hasNativeEffects || clip.unsupportedBackend ? 'has-native' : '',
          clip.disabled ? 'is-disabled' : '',
          isNarrow ? 'is-narrow' : '',
          this.selectedClipId === clip.id ? 'is-selected' : '',
        ].filter(Boolean);
        el.className = classes.join(' ');
        el.style.left = `${leftPx}px`;
        el.style.width = `${widthPx}px`;
        el.dataset.clipId = clip.id;
        if (!isNarrow) el.textContent = clip.label;
        el.title = `${clip.id} · ${clip.label}\n${formatTimecode(clip.start, timeline.fps)} – ${formatTimecode(clip.end, timeline.fps)} (${clip.duration.toFixed(2)}s)`;

        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.selectClip(clip.id);
          this.cb.onSeek(clip.start + 0.001);
        });

        lane.appendChild(el);
        this.clipEls.set(clip.id, el);
        this.clipMetaById.set(clip.id, { clip, track });
      }

      row.appendChild(header);
      row.appendChild(lane);
      frag.appendChild(row);
    }

    // ── 贯穿轨道区的播放头竖线与悬停线（位于 track-header 下层，永不遮挡左侧文字）──
    const lanesOverlay = document.createElement('div');
    lanesOverlay.className = 'timeline-lanes-overlay';
    lanesOverlay.style.left = `${TRACK_HEADER_WIDTH}px`;
    lanesOverlay.style.width = `${laneWidth}px`;

    const playheadStem = document.createElement('div');
    playheadStem.className = 'playhead-stem';
    playheadStem.style.transform = `translateX(${timeToX(this.currentTime, this.pxPerSec)}px)`;
    this.playheadStemEl = playheadStem;

    const hoverLine = document.createElement('div');
    hoverLine.className = 'hover-line';
    this.hoverLineEl = hoverLine;

    lanesOverlay.appendChild(hoverLine);
    lanesOverlay.appendChild(playheadStem);

    this.els.inner.innerHTML = '';
    this.els.inner.appendChild(frag);
    this.els.inner.appendChild(lanesOverlay);
  }

  /** 就地切换轨道显隐（不重建 DOM、不丢滚动位置） */
  private toggleTrackHidden(trackId: string): void {
    const nextHidden = !this.hiddenTracks.has(trackId);
    if (nextHidden) this.hiddenTracks.add(trackId);
    else this.hiddenTracks.delete(trackId);

    this.trackRowEls.get(trackId)?.classList.toggle('is-track-hidden', nextHidden);
    const btn = this.trackHideBtnEls.get(trackId);
    if (btn) {
      btn.classList.toggle('is-off', nextHidden);
      btn.innerHTML = renderIcon(nextHidden ? 'eyeOff' : 'eye', 12);
      btn.title = nextHidden ? '显示此轨道' : '隐藏此轨道';
      btn.setAttribute('aria-label', btn.title);
    }
    this.lastInspectorKey = '';
    this.cb.onTrackStateChange();
  }

  /** 就地切换轨道静音（不重建 DOM、不丢滚动位置） */
  private toggleTrackMuted(trackId: string): void {
    const nextMuted = !this.mutedTracks.has(trackId);
    if (nextMuted) this.mutedTracks.add(trackId);
    else this.mutedTracks.delete(trackId);

    this.trackRowEls.get(trackId)?.classList.toggle('is-track-muted', nextMuted);
    const btn = this.trackMuteBtnEls.get(trackId);
    if (btn) {
      btn.classList.toggle('is-muted', nextMuted);
      btn.innerHTML = renderIcon(nextMuted ? 'volumeOff' : 'volumeOn', 12);
      btn.title = nextMuted ? '取消轨道静音' : '静音此轨道';
      btn.setAttribute('aria-label', btn.title);
    }
    this.cb.onTrackStateChange();
  }

  /** 选中某个 Clip 并更新检视栏 */
  private selectClip(clipId: string | null): void {
    if (this.selectedClipId) {
      this.clipEls.get(this.selectedClipId)?.classList.remove('is-selected');
    }
    this.selectedClipId = clipId;
    this.lastInspectorKey = '';

    if (!clipId || !this.timeline) {
      this.updatePlayhead(this.currentTime, false);
      return;
    }
    const meta = this.clipMetaById.get(clipId);
    if (!meta) return;
    this.clipEls.get(clipId)?.classList.add('is-selected');

    const { clip, track } = meta;
    const flags: string[] = [];
    if (clip.kind === 'audio' || (clip.kind === 'video' && !clip.muted)) {
      flags.push(`音量 ${Math.round(clip.volume * 100)}%`);
    }
    if (clip.fadeIn > 0) flags.push(`淡入 ${clip.fadeIn}s`);
    if (clip.fadeOut > 0) flags.push(`淡出 ${clip.fadeOut}s`);
    if (clip.hasNativeEffects) flags.push('⚠ 原生特效');
    if (clip.unsupportedBackend) flags.push('⚠ 非 web 组件');

    this.els.inspector.innerHTML = `
      <strong>${escapeHtml(clip.id)}</strong>
      <span class="inspector-sep">·</span>
      <span>${escapeHtml(track.name)}</span>
      <span class="inspector-sep">·</span>
      <span>${formatTimecode(clip.start, this.timeline.fps)}–${formatTimecode(clip.end, this.timeline.fps)} (${clip.duration.toFixed(2)}s)</span>
      <span class="inspector-sep">·</span>
      <span>${escapeHtml(clip.label)}</span>
      ${flags.length ? `<span class="inspector-sep">·</span><span>${escapeHtml(flags.join(' / '))}</span>` : ''}
      <button type="button" class="inspector-clear" title="取消选中" aria-label="取消选中">${renderIcon('close', 10)}</button>
    `;
    const clearBtn = this.els.inspector.querySelector('.inspector-clear');
    clearBtn?.addEventListener('click', () => this.selectClip(null));
  }

  /** 绑定拖拽 scrub 事件 */
  private attachScrubHandlers(lane: HTMLDivElement, ignoreClipTarget = false): void {
    const seekAt = (ev: PointerEvent) => {
      if (!this.timeline) return;
      const rect = lane.getBoundingClientRect();
      if (rect.width <= 0) return;
      const localX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      const sec = xToTime(localX, this.pxPerSec, this.timeline.duration);
      this.cb.onSeek(sec);
    };

    lane.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0) return;
      if (ignoreClipTarget && (ev.target as HTMLElement).closest('.tl-clip')) return;
      this.scrubbing = true;
      lane.setPointerCapture(ev.pointerId);
      this.cb.onScrubStart();
      seekAt(ev);
    });
    lane.addEventListener('pointermove', (ev) => {
      if (this.scrubbing) seekAt(ev);
    });
    const finish = () => {
      if (!this.scrubbing) return;
      this.scrubbing = false;
      this.cb.onScrubEnd();
    };
    lane.addEventListener('pointerup', finish);
    lane.addEventListener('pointercancel', finish);
  }

  /** 绑定悬停预览线与时间码气泡 */
  private attachHoverHandlers(lane: HTMLDivElement): void {
    lane.addEventListener('pointermove', (ev) => {
      if (!this.timeline || !this.hoverLineEl || !this.hoverBadgeEl) return;
      const rect = lane.getBoundingClientRect();
      const localX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      const sec = xToTime(localX, this.pxPerSec, this.timeline.duration);
      this.hoverLineEl.style.transform = `translateX(${localX}px)`;
      this.hoverLineEl.classList.add('show');
      this.hoverBadgeEl.style.transform = `translateX(${localX}px)`;
      this.hoverBadgeEl.textContent = formatTimecode(sec, this.timeline.fps);
      this.hoverBadgeEl.classList.add('show');
    });
    lane.addEventListener('pointerleave', () => {
      this.hoverLineEl?.classList.remove('show');
      this.hoverBadgeEl?.classList.remove('show');
    });
  }

  /** 绑定工具栏按钮、滚轮缩放与高度分割条 */
  private bindStaticEvents(): void {
    this.els.btnZoomOut.addEventListener('click', () => this.zoomBy(1 / 1.5));
    this.els.btnZoomIn.addEventListener('click', () => this.zoomBy(1.5));
    this.els.btnFit.addEventListener('click', () => this.zoomFit());
    this.els.btnFollow.addEventListener('click', () => {
      this.followPlayhead = !this.followPlayhead;
      this.updateToolbarStatus();
      if (this.followPlayhead) this.locatePlayhead();
    });
    this.els.btnLocate.addEventListener('click', () => this.locatePlayhead());

    // Ctrl / Cmd + 滚轮围绕鼠标所在位置平滑缩放
    this.els.scroll.addEventListener(
      'wheel',
      (ev) => {
        if (!ev.ctrlKey && !ev.metaKey) return;
        if (!this.timeline) return;
        ev.preventDefault();
        const rect = this.els.scroll.getBoundingClientRect();
        const anchorOffsetPx = Math.max(0, ev.clientX - rect.left - TRACK_HEADER_WIDTH);
        const factor = ev.deltaY < 0 ? 1.25 : 1 / 1.25;
        this.zoomBy(factor, anchorOffsetPx);
      },
      { passive: false }
    );

    // 可拖拽高度分割条
    let resizing = false;
    let startY = 0;
    let startHeight = 250;
    this.els.resizer.addEventListener('pointerdown', (ev) => {
      resizing = true;
      startY = ev.clientY;
      startHeight = this.els.shell.getBoundingClientRect().height;
      this.els.resizer.setPointerCapture(ev.pointerId);
      document.body.style.cursor = 'row-resize';
      this.els.resizer.classList.add('is-dragging');
    });
    this.els.resizer.addEventListener('pointermove', (ev) => {
      if (!resizing) return;
      const dy = startY - ev.clientY;
      const maxH = Math.max(180, Math.floor(window.innerHeight * 0.62));
      const nextH = Math.max(120, Math.min(maxH, Math.round(startHeight + dy)));
      this.els.shell.style.height = `${nextH}px`;
      this.cb.onResize();
    });
    const endResize = () => {
      if (!resizing) return;
      resizing = false;
      document.body.style.cursor = '';
      this.els.resizer.classList.remove('is-dragging');
      this.cb.onResize();
    };
    this.els.resizer.addEventListener('pointerup', endResize);
    this.els.resizer.addEventListener('pointercancel', endResize);

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.els.scroll);
  }
}
