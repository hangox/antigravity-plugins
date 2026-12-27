/**
 * 悬浮小窗播放器控制器（MiniPlayerController）
 * - 支持视频（横屏 16:9 / 竖屏 9:16 自动适配比例）与极简音频紧凑条
 * - 常驻自定义底栏：可拖拽全宽进度条 + 悬停时间预览 + 播放/暂停 + 时间码 + 显露倍速菜单 (0.75×~2×) + 音量控制
 * - 支持 S / M / L 三档尺寸、按住顶栏自由拖拽防出界、系统原生 PiP
 * - 支持定位回原文引用处、接力至「反重力影音预览」插件、调用本机播放器、影院展开
 * - 切阅读/源码或跨笔记跳转时不断流连续播放
 */

import { renderMediaIconSvg, type MediaActionIconName } from './media-icons';
import type { MediaPlaybackPref, MiniPlayerSnapshot } from '../types';

export type MiniPlayerKind = 'video' | 'audio';
export type MiniPlayerSize = 's' | 'm' | 'l';

export interface MiniPlayerOpenOptions {
  kind: MiniPlayerKind;
  src: string;
  title: string;
  rawTarget?: string;
  absPath?: string;
  startTimeSec?: number;
  playbackRate?: number;
  volume?: number;
  muted?: boolean;
  size?: MiniPlayerSize;
  customPos?: { left: number; top: number } | null;
  autoPlay?: boolean;
  anchorEl?: HTMLElement | null;
}

export interface MiniPlayerState {
  active: boolean;
  kind: MiniPlayerKind;
  src: string;
  title: string;
  rawTarget: string;
  absPath: string;
  isPortrait: boolean;
  size: MiniPlayerSize;
  anchorEl: HTMLElement | null;
}

export interface MiniPlayerCallbacks {
  onLocate: (state: MiniPlayerState) => void;
  onExpandCinema: (state: MiniPlayerState, currentTimeSec: number, playbackRate: number) => void;
  onOpenMediaPlugin: (state: MiniPlayerState, currentTimeSec: number) => void;
  onOpenLocalPlayerMenu: (state: MiniPlayerState, anchorBtn: HTMLElement) => void;
  onProgressSave?: (snapshot: {
    absPath: string;
    currentTimeSec: number;
    durationSec: number;
    immediate: boolean;
  }) => void;
  onSessionChange?: (snapshot: MiniPlayerSnapshot | null, pref: MediaPlaybackPref) => void;
  onClose?: (state: MiniPlayerState) => void;
  onNotify?: (message: string, kind?: 'info' | 'ok' | 'error') => void;
}

const SIZE_LABELS: Record<MiniPlayerSize, string> = { s: 'S', m: 'M', l: 'L' };
const SIZE_ICONS: Record<MiniPlayerSize, MediaActionIconName> = {
  s: 'sizeS',
  m: 'sizeM',
  l: 'sizeL',
};
const SIZE_ORDER: MiniPlayerSize[] = ['s', 'm', 'l'];

/** 格式化媒体时间（MM:SS 或 H:MM:SS），无效值返回 00:00 */
export function formatMediaTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export class MiniPlayerController {
  private readonly rootEl: HTMLElement;
  private readonly headerEl: HTMLElement;
  private readonly kindIconEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly locateBtn: HTMLButtonElement;
  private readonly sizeBtn: HTMLButtonElement;
  private readonly pipBtn: HTMLButtonElement;
  private readonly pluginBtn: HTMLButtonElement;
  private readonly localBtn: HTMLButtonElement;
  private readonly expandBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly stageEl: HTMLElement;
  private readonly videoEl: HTMLVideoElement;
  private readonly stageOverlayEl: HTMLElement;
  private readonly audioEl: HTMLAudioElement;

  // 自定义常驻控制条元素
  private readonly progressEl: HTMLElement;
  private readonly bufferedEl: HTMLElement;
  private readonly playedEl: HTMLElement;
  private readonly thumbEl: HTMLElement;
  private readonly seekTipEl: HTMLElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly timeEl: HTMLElement;
  private readonly speedBtn: HTMLButtonElement;
  private readonly speedMenuEl: HTMLElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly volumeInput: HTMLInputElement;

  private readonly callbacks: MiniPlayerCallbacks;
  private current: MiniPlayerState = {
    active: false,
    kind: 'video',
    src: '',
    title: '',
    rawTarget: '',
    absPath: '',
    isPortrait: false,
    size: 'm',
    anchorEl: null,
  };
  private dismissedKeys = new Set<string>();
  private hasCustomPos = false;
  private customLeft = 0;
  private customTop = 0;
  private currentSpeed = 1;
  private lastNonZeroVolume = 0.9;
  private defaultMuted = false;
  private lastProgressEmitAt = 0;
  private dragging = false;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private scrubbing = false;
  private scrubRatio = 0;
  private clickToggleTimer: number | null = null;
  private speedMenuOpen = false;

  constructor(callbacks: MiniPlayerCallbacks) {
    this.callbacks = callbacks;
    this.rootEl = document.getElementById('mini-player') as HTMLElement;
    this.headerEl = document.getElementById('mini-player-header') as HTMLElement;
    this.kindIconEl = document.getElementById('mini-player-kind') as HTMLElement;
    this.titleEl = document.getElementById('mini-player-title') as HTMLElement;
    this.locateBtn = document.getElementById('mini-player-locate-btn') as HTMLButtonElement;
    this.sizeBtn = document.getElementById('mini-player-size-btn') as HTMLButtonElement;
    this.pipBtn = document.getElementById('mini-player-pip-btn') as HTMLButtonElement;
    this.pluginBtn = document.getElementById('mini-player-plugin-btn') as HTMLButtonElement;
    this.localBtn = document.getElementById('mini-player-local-btn') as HTMLButtonElement;
    this.expandBtn = document.getElementById('mini-player-expand-btn') as HTMLButtonElement;
    this.closeBtn = document.getElementById('mini-player-close-btn') as HTMLButtonElement;
    this.stageEl = document.getElementById('mini-player-stage') as HTMLElement;
    this.videoEl = document.getElementById('mini-player-video') as HTMLVideoElement;
    this.stageOverlayEl = document.getElementById('mini-player-stage-overlay') as HTMLElement;
    this.audioEl = document.getElementById('mini-player-audio') as HTMLAudioElement;

    this.progressEl = document.getElementById('mini-player-progress') as HTMLElement;
    this.bufferedEl = document.getElementById('mini-player-buffered') as HTMLElement;
    this.playedEl = document.getElementById('mini-player-played') as HTMLElement;
    this.thumbEl = document.getElementById('mini-player-thumb') as HTMLElement;
    this.seekTipEl = document.getElementById('mini-player-seek-tip') as HTMLElement;
    this.playBtn = document.getElementById('mini-player-play-btn') as HTMLButtonElement;
    this.timeEl = document.getElementById('mini-player-time') as HTMLElement;
    this.speedBtn = document.getElementById('mini-player-speed-btn') as HTMLButtonElement;
    this.speedMenuEl = document.getElementById('mini-player-speed-menu') as HTMLElement;
    this.muteBtn = document.getElementById('mini-player-mute-btn') as HTMLButtonElement;
    this.volumeInput = document.getElementById('mini-player-volume') as HTMLInputElement;

    this.bindEvents();
    this.syncPipSupport();
    this.syncControlsUi();
  }

  public isActive(): boolean {
    return this.current.active;
  }

  public getState(): MiniPlayerState {
    return { ...this.current };
  }

  public isDismissedKey(key: string): boolean {
    return this.dismissedKeys.has(key);
  }

  public clearDismissedKey(key: string): void {
    this.dismissedKeys.delete(key);
  }

  public getCurrentTime(): number {
    if (!this.current.active) return 0;
    const media = this.getActiveMedia();
    return Number.isFinite(media.currentTime) && media.currentTime >= 0 ? media.currentTime : 0;
  }

  public getPlaybackRate(): number {
    return this.currentSpeed;
  }

  public getPlaybackPref(): MediaPlaybackPref {
    const media = this.getActiveMedia();
    const vol = this.current.active && Number.isFinite(media.volume) ? media.volume : this.lastNonZeroVolume;
    const muted = this.current.active ? media.muted : this.defaultMuted;
    return {
      playbackRate: this.currentSpeed,
      volume: Math.min(1, Math.max(0, Math.round((vol > 0.001 ? vol : this.lastNonZeroVolume) * 100) / 100)),
      muted,
    };
  }

  public applyDefaultPref(pref: MediaPlaybackPref): void {
    if (!pref) return;
    if (typeof pref.volume === 'number' && Number.isFinite(pref.volume)) {
      this.lastNonZeroVolume = Math.min(1, Math.max(0, pref.volume));
    }
    this.defaultMuted = Boolean(pref.muted);
    if (!this.current.active && typeof pref.playbackRate === 'number' && Number.isFinite(pref.playbackRate)) {
      this.applyPlaybackRate(pref.playbackRate, false);
    }
  }

  public getSnapshot(): MiniPlayerSnapshot | null {
    if (!this.current.active || !this.current.absPath) return null;
    const media = this.getActiveMedia();
    const cur = Number.isFinite(media.currentTime) && media.currentTime >= 0 ? media.currentTime : 0;
    return {
      active: true,
      filePath: this.current.absPath,
      kind: this.current.kind,
      title: this.current.title,
      rawTarget: this.current.rawTarget || undefined,
      currentTimeSec: Math.round(cur * 1000) / 1000,
      playbackRate: this.currentSpeed,
      size: this.current.size,
      customPos: this.hasCustomPos
        ? { left: Math.round(this.customLeft), top: Math.round(this.customTop) }
        : null,
      updatedAt: Date.now(),
    };
  }

  public getDuration(): number {
    if (!this.current.active) return 0;
    return this.getValidDuration(this.getActiveMedia());
  }

  public pause(): void {
    try {
      this.videoEl.pause();
    } catch {
      // 忽略异常
    }
    try {
      this.audioEl.pause();
    } catch {
      // 忽略异常
    }
  }

  public open(opts: MiniPlayerOpenOptions): void {
    const key = opts.absPath || opts.rawTarget || opts.src;
    if (key) {
      this.dismissedKeys.delete(key);
    }

    if (this.current.anchorEl && this.current.anchorEl !== opts.anchorEl) {
      this.current.anchorEl.classList.remove('is-pip-docked');
    }

    this.setSpeedMenuOpen(false);
    this.scrubbing = false;
    this.progressEl.classList.remove('is-scrubbing');
    this.seekTipEl.classList.add('hidden');
    this.pause();

    this.current = {
      ...this.current,
      active: true,
      kind: opts.kind,
      src: opts.src,
      title: opts.title || '媒体播放',
      rawTarget: opts.rawTarget || '',
      absPath: opts.absPath || '',
      isPortrait: false,
      size: opts.size === 's' || opts.size === 'm' || opts.size === 'l' ? opts.size : this.current.size,
      anchorEl: opts.anchorEl ?? null,
    };

    if (opts.customPos && Number.isFinite(opts.customPos.left) && Number.isFinite(opts.customPos.top)) {
      this.hasCustomPos = true;
      this.customLeft = opts.customPos.left;
      this.customTop = opts.customPos.top;
    }

    if (this.current.anchorEl) {
      this.current.anchorEl.classList.add('is-pip-docked');
    }

    const rate =
      typeof opts.playbackRate === 'number' && Number.isFinite(opts.playbackRate) && opts.playbackRate >= 0.5
        ? opts.playbackRate
        : this.currentSpeed || 1;
    this.applyPlaybackRate(rate, false);
    this.renderSizeIcon();

    this.titleEl.textContent = this.current.title;
    this.titleEl.title = this.current.absPath || this.current.title;
    this.kindIconEl.innerHTML = renderMediaIconSvg(opts.kind === 'video' ? 'video' : 'audio', 13);
    this.locateBtn.classList.toggle('hidden', !this.current.anchorEl && !this.current.rawTarget);
    this.sizeBtn.classList.toggle('hidden', opts.kind !== 'video');
    this.syncPipSupport();

    this.rootEl.classList.remove('hidden', 'is-portrait');
    this.rootEl.classList.toggle('is-audio', opts.kind === 'audio');
    this.rootEl.dataset.size = this.current.size;

    const startTime =
      typeof opts.startTimeSec === 'number' && Number.isFinite(opts.startTimeSec) && opts.startTimeSec > 0
        ? opts.startTimeSec
        : 0;
    const targetVolume =
      typeof opts.volume === 'number' && Number.isFinite(opts.volume)
        ? Math.min(1, Math.max(0, opts.volume))
        : this.lastNonZeroVolume;
    if (targetVolume > 0) {
      this.lastNonZeroVolume = targetVolume;
    }
    const targetMuted = typeof opts.muted === 'boolean' ? opts.muted : this.defaultMuted;
    this.defaultMuted = targetMuted;
    const shouldPlay = opts.autoPlay !== false;

    // 先重置进度条显示，待元数据加载完成后精确刷新
    this.setProgressVisual(0, 0);
    this.timeEl.textContent = `${formatMediaTime(startTime)} / 00:00`;

    if (opts.kind === 'video') {
      this.audioEl.removeAttribute('src');
      this.audioEl.load();
      this.videoEl.classList.remove('hidden');
      this.stageEl.classList.remove('hidden', 'is-audio');

      const onMeta = () => {
        if (this.videoEl.videoWidth > 0 && this.videoEl.videoHeight > 0) {
          const isPortrait = this.videoEl.videoHeight > this.videoEl.videoWidth * 1.05;
          this.current.isPortrait = isPortrait;
          this.rootEl.classList.toggle('is-portrait', isPortrait);
          if (this.hasCustomPos) {
            this.clampPosition();
          }
        }
        if (startTime > 0 && startTime < (this.videoEl.duration || Infinity)) {
          try {
            this.videoEl.currentTime = startTime;
          } catch {
            // 忽略 seek 异常
          }
        }
        this.videoEl.playbackRate = this.currentSpeed;
        this.syncControlsUi();
      };
      this.videoEl.addEventListener('loadedmetadata', onMeta, { once: true });

      this.videoEl.src = opts.src;
      this.videoEl.volume = targetVolume;
      this.videoEl.muted = targetMuted;
      this.videoEl.playbackRate = rate;
      if (this.videoEl.readyState >= 1) {
        onMeta();
      }
      if (shouldPlay) {
        void this.videoEl.play().catch(() => {
          // 忽略自动播放被宿主静音策略拦截
          this.syncControlsUi();
        });
      }
    } else {
      this.videoEl.classList.add('hidden');
      this.stageOverlayEl.classList.add('hidden');
      this.videoEl.removeAttribute('src');
      this.videoEl.load();
      this.stageEl.classList.add('hidden', 'is-audio');

      const onMeta = () => {
        if (startTime > 0 && startTime < (this.audioEl.duration || Infinity)) {
          try {
            this.audioEl.currentTime = startTime;
          } catch {
            // 忽略 seek 异常
          }
        }
        this.audioEl.playbackRate = this.currentSpeed;
        this.syncControlsUi();
      };
      this.audioEl.addEventListener('loadedmetadata', onMeta, { once: true });

      this.audioEl.src = opts.src;
      this.audioEl.volume = targetVolume;
      this.audioEl.muted = targetMuted;
      this.audioEl.playbackRate = rate;
      if (this.audioEl.readyState >= 1) {
        onMeta();
      }
      if (shouldPlay) {
        void this.audioEl.play().catch(() => {
          // 忽略自动播放拦截
          this.syncControlsUi();
        });
      }
    }

    this.syncControlsUi();

    if (this.hasCustomPos) {
      this.applyCustomPosition();
    } else {
      this.rootEl.style.left = '';
      this.rootEl.style.top = '';
      this.rootEl.style.right = '';
      this.rootEl.style.bottom = '';
    }
    this.callbacks.onSessionChange?.(this.getSnapshot(), this.getPlaybackPref());
  }

  public close(markDismissed = false): void {
    if (!this.current.active) return;
    const prevState = this.getState();
    this.emitProgress(true);
    if (markDismissed) {
      const key = prevState.absPath || prevState.rawTarget || prevState.src;
      if (key) {
        this.dismissedKeys.add(key);
      }
    }
    if (prevState.anchorEl) {
      prevState.anchorEl.classList.remove('is-pip-docked');
    }
    if (this.clickToggleTimer !== null) {
      window.clearTimeout(this.clickToggleTimer);
      this.clickToggleTimer = null;
    }
    this.setSpeedMenuOpen(false);
    this.scrubbing = false;
    this.progressEl.classList.remove('is-scrubbing');
    this.seekTipEl.classList.add('hidden');
    this.pause();
    this.videoEl.removeAttribute('src');
    this.videoEl.load();
    this.audioEl.removeAttribute('src');
    this.audioEl.load();
    this.stageOverlayEl.classList.add('hidden');
    this.rootEl.classList.add('hidden');
    this.rootEl.classList.remove('is-portrait', 'is-audio');
    this.current.active = false;
    this.current.anchorEl = null;
    this.callbacks.onSessionChange?.(null, this.getPlaybackPref());
    this.callbacks.onClose?.(prevState);
  }

  public updateAnchorEl(el: HTMLElement | null): void {
    if (this.current.anchorEl && this.current.anchorEl !== el) {
      this.current.anchorEl.classList.remove('is-pip-docked');
    }
    this.current.anchorEl = el;
    if (el && this.current.active) {
      el.classList.add('is-pip-docked');
    }
    this.locateBtn.classList.toggle('hidden', !el && !this.current.rawTarget);
  }

  public handleResize(): void {
    if (this.current.active && this.hasCustomPos) {
      this.clampPosition();
    }
  }

  private getActiveMedia(): HTMLMediaElement {
    return this.current.kind === 'video' ? this.videoEl : this.audioEl;
  }

  private getValidDuration(media: HTMLMediaElement): number {
    return Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
  }

  private syncPipSupport(): void {
    const canPip =
      this.current.kind === 'video' &&
      typeof document !== 'undefined' &&
      Boolean((document as Document & { pictureInPictureEnabled?: boolean }).pictureInPictureEnabled) &&
      typeof this.videoEl.requestPictureInPicture === 'function';
    this.pipBtn.classList.toggle('hidden', !canPip);
  }

  private applyCustomPosition(): void {
    this.rootEl.style.right = 'auto';
    this.rootEl.style.bottom = 'auto';
    this.rootEl.style.left = `${Math.round(this.customLeft)}px`;
    this.rootEl.style.top = `${Math.round(this.customTop)}px`;
    this.clampPosition();
  }

  private clampPosition(): void {
    const rect = this.rootEl.getBoundingClientRect();
    const w = rect.width || 320;
    const h = rect.height || 200;
    const maxLeft = Math.max(8, window.innerWidth - w - 8);
    const maxTop = Math.max(46, window.innerHeight - h - 8);
    this.customLeft = Math.min(maxLeft, Math.max(8, this.customLeft));
    this.customTop = Math.min(maxTop, Math.max(46, this.customTop));
    this.rootEl.style.left = `${Math.round(this.customLeft)}px`;
    this.rootEl.style.top = `${Math.round(this.customTop)}px`;
  }

  private renderSizeIcon(): void {
    const size = this.current.size;
    this.sizeBtn.innerHTML = renderMediaIconSvg(SIZE_ICONS[size], 14);
    const label = `切换小窗尺寸（当前 ${SIZE_LABELS[size]}）`;
    this.sizeBtn.title = label;
    this.sizeBtn.setAttribute('aria-label', label);
  }

  private cycleSize(): void {
    const idx = SIZE_ORDER.indexOf(this.current.size);
    const next = SIZE_ORDER[(idx + 1) % SIZE_ORDER.length];
    this.current.size = next;
    this.rootEl.dataset.size = next;
    this.renderSizeIcon();
    if (this.hasCustomPos) {
      window.requestAnimationFrame(() => this.clampPosition());
    }
    this.callbacks.onSessionChange?.(this.getSnapshot(), this.getPlaybackPref());
  }

  private emitProgress(immediate: boolean): void {
    if (!this.current.active || !this.current.absPath) return;
    const now = Date.now();
    if (!immediate && now - this.lastProgressEmitAt < 4000) return;
    this.lastProgressEmitAt = now;
    const media = this.getActiveMedia();
    const cur = Number.isFinite(media.currentTime) && media.currentTime >= 0 ? media.currentTime : 0;
    const dur = this.getValidDuration(media);
    this.callbacks.onProgressSave?.({
      absPath: this.current.absPath,
      currentTimeSec: cur,
      durationSec: dur,
      immediate,
    });
  }

  private applyPlaybackRate(rate: number, emitChange = true): void {
    const safeRate = Number.isFinite(rate) && rate >= 0.5 && rate <= 4 ? rate : 1;
    this.currentSpeed = safeRate;
    this.videoEl.playbackRate = safeRate;
    this.audioEl.playbackRate = safeRate;
    this.speedBtn.textContent = `${safeRate}×`;
    this.speedBtn.classList.toggle('is-active', Math.abs(safeRate - 1) > 0.01);
    const opts = this.speedMenuEl.querySelectorAll<HTMLButtonElement>('[data-speed]');
    for (const opt of opts) {
      const val = Number(opt.dataset.speed);
      const selected = Math.abs(val - safeRate) < 0.01;
      opt.classList.toggle('is-selected', selected);
      opt.setAttribute('aria-checked', String(selected));
    }
    if (emitChange) {
      this.callbacks.onSessionChange?.(this.getSnapshot(), this.getPlaybackPref());
    }
  }

  private setSpeedMenuOpen(open: boolean): void {
    this.speedMenuOpen = open;
    this.speedMenuEl.classList.toggle('hidden', !open);
    this.speedBtn.setAttribute('aria-expanded', String(open));
  }

  private togglePlayPause(): void {
    if (!this.current.active) return;
    const media = this.getActiveMedia();
    if (media.paused || media.ended) {
      if (media.ended) {
        try {
          media.currentTime = 0;
        } catch {
          // 忽略异常
        }
      }
      void media.play().catch(() => {
        this.callbacks.onNotify?.('播放失败，请检查媒体文件是否可用', 'error');
      });
    } else {
      media.pause();
    }
    this.syncControlsUi();
  }

  private setProgressVisual(playedRatio: number, bufferedRatio?: number): void {
    const p = Math.min(1, Math.max(0, playedRatio));
    const pct = `${(p * 100).toFixed(2)}%`;
    this.playedEl.style.width = pct;
    this.thumbEl.style.left = pct;
    if (typeof bufferedRatio === 'number') {
      const b = Math.min(1, Math.max(0, bufferedRatio));
      this.bufferedEl.style.width = `${(b * 100).toFixed(2)}%`;
    }
  }

  private syncControlsUi(): void {
    const media = this.getActiveMedia();
    const isPlaying = this.current.active && !media.paused && !media.ended;
    this.playBtn.innerHTML = renderMediaIconSvg(isPlaying ? 'pause' : 'play', 14);
    const playLabel = isPlaying ? '暂停' : '播放';
    this.playBtn.title = playLabel;
    this.playBtn.setAttribute('aria-label', playLabel);

    // 仅在视频激活且处于暂停态时显示居中柔和播放浮层
    const showOverlay = this.current.active && this.current.kind === 'video' && !isPlaying;
    this.stageOverlayEl.classList.toggle('hidden', !showOverlay);

    const dur = this.getValidDuration(media);
    let bufferedRatio = 0;
    if (dur > 0 && media.buffered && media.buffered.length > 0) {
      try {
        const end = media.buffered.end(media.buffered.length - 1);
        bufferedRatio = end / dur;
      } catch {
        bufferedRatio = 0;
      }
    }

    if (!this.scrubbing) {
      const cur = Number.isFinite(media.currentTime) && media.currentTime >= 0 ? media.currentTime : 0;
      const ratio = dur > 0 ? cur / dur : 0;
      this.setProgressVisual(ratio, bufferedRatio);
      this.timeEl.textContent = `${formatMediaTime(cur)} / ${formatMediaTime(dur)}`;
      this.progressEl.setAttribute('aria-valuemax', String(Math.round(dur)));
      this.progressEl.setAttribute('aria-valuenow', String(Math.round(cur)));
    } else {
      this.bufferedEl.style.width = `${(Math.min(1, Math.max(0, bufferedRatio)) * 100).toFixed(2)}%`;
    }

    const effectiveMuted = media.muted || media.volume <= 0.001;
    this.muteBtn.innerHTML = renderMediaIconSvg(effectiveMuted ? 'volumeMute' : 'volume', 14);
    const muteLabel = effectiveMuted ? '取消静音' : '静音';
    this.muteBtn.title = muteLabel;
    this.muteBtn.setAttribute('aria-label', muteLabel);
    this.volumeInput.value = String(effectiveMuted ? 0 : media.volume);
  }

  private ratioFromPointerEvent(e: PointerEvent): number {
    const rect = this.progressEl.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  }

  private showSeekTip(ratio: number, duration: number): void {
    if (duration <= 0) {
      this.seekTipEl.classList.add('hidden');
      return;
    }
    const targetSec = ratio * duration;
    this.seekTipEl.textContent = formatMediaTime(targetSec);
    this.seekTipEl.classList.remove('hidden');
    const wrapW = this.progressEl.clientWidth || 100;
    const tipW = this.seekTipEl.offsetWidth || 38;
    const half = tipW / 2;
    const rawX = ratio * wrapW;
    const clampedX = Math.min(Math.max(half + 2, rawX), Math.max(half + 2, wrapW - half - 2));
    this.seekTipEl.style.left = `${clampedX.toFixed(1)}px`;
  }

  private bindMediaSyncEvents(media: HTMLMediaElement): void {
    const events: Array<keyof HTMLMediaElementEventMap> = [
      'timeupdate',
      'loadedmetadata',
      'durationchange',
      'progress',
      'play',
      'pause',
      'ended',
      'volumechange',
    ];
    for (const evt of events) {
      media.addEventListener(evt, () => {
        if (media !== this.getActiveMedia()) return;
        this.syncControlsUi();
        if (evt === 'timeupdate' && !media.paused && !this.scrubbing) {
          this.emitProgress(false);
        } else if (evt === 'pause' || evt === 'ended') {
          this.emitProgress(true);
          this.callbacks.onSessionChange?.(this.getSnapshot(), this.getPlaybackPref());
        } else if (evt === 'volumechange') {
          this.defaultMuted = media.muted;
          if (media.volume > 0.001) {
            this.lastNonZeroVolume = media.volume;
          }
          this.callbacks.onSessionChange?.(this.getSnapshot(), this.getPlaybackPref());
        }
      });
    }
    media.addEventListener('ratechange', () => {
      if (media !== this.getActiveMedia()) return;
      const r = media.playbackRate;
      if (Number.isFinite(r) && Math.abs(r - this.currentSpeed) > 0.01) {
        this.currentSpeed = r;
        this.speedBtn.textContent = `${r}×`;
        this.speedBtn.classList.toggle('is-active', Math.abs(r - 1) > 0.01);
        const opts = this.speedMenuEl.querySelectorAll<HTMLButtonElement>('[data-speed]');
        for (const opt of opts) {
          const val = Number(opt.dataset.speed);
          const selected = Math.abs(val - r) < 0.01;
          opt.classList.toggle('is-selected', selected);
          opt.setAttribute('aria-checked', String(selected));
        }
      }
    });
  }

  private bindEvents(): void {
    this.locateBtn.innerHTML = renderMediaIconSvg('locate', 13.5);
    this.pipBtn.innerHTML = renderMediaIconSvg('nativePip', 13.5);
    this.pluginBtn.innerHTML = renderMediaIconSvg('mediaPlugin', 13.5);
    this.localBtn.innerHTML = renderMediaIconSvg('localPlayer', 13.5);
    this.expandBtn.innerHTML = renderMediaIconSvg('expand', 13.5);
    this.closeBtn.innerHTML = renderMediaIconSvg('close', 13);
    this.stageOverlayEl.innerHTML = `<span class="mp-stage-overlay-btn">${renderMediaIconSvg('play', 20)}</span>`;
    this.renderSizeIcon();

    this.bindMediaSyncEvents(this.videoEl);
    this.bindMediaSyncEvents(this.audioEl);

    this.sizeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.cycleSize();
    });

    this.locateBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.callbacks.onLocate(this.getState());
    });

    this.pipBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (typeof this.videoEl.requestPictureInPicture !== 'function') return;
      const docWithPip = document as Document & {
        pictureInPictureElement?: Element | null;
        exitPictureInPicture?: () => Promise<void>;
      };
      if (docWithPip.pictureInPictureElement === this.videoEl && docWithPip.exitPictureInPicture) {
        void docWithPip.exitPictureInPicture().catch(() => {});
        return;
      }
      void this.videoEl.requestPictureInPicture().catch(() => {
        this.callbacks.onNotify?.('当前环境暂不支持系统画中画，已保留悬浮小窗', 'info');
      });
    });

    this.pluginBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.callbacks.onOpenMediaPlugin(this.getState(), this.getCurrentTime());
    });

    this.localBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.callbacks.onOpenLocalPlayerMenu(this.getState(), this.localBtn);
    });

    this.expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const t = this.getCurrentTime();
      const rate = this.getPlaybackRate();
      const snapshot = this.getState();
      this.callbacks.onExpandCinema(snapshot, t, rate);
    });

    this.closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.close(true);
    });

    // 播放 / 暂停按钮
    this.playBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePlayPause();
    });

    // 视频画面单击切换播放/暂停，双击展开影院全舞台
    this.videoEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.clickToggleTimer !== null) return;
      this.clickToggleTimer = window.setTimeout(() => {
        this.clickToggleTimer = null;
        this.togglePlayPause();
      }, 190);
    });

    this.videoEl.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (this.clickToggleTimer !== null) {
        window.clearTimeout(this.clickToggleTimer);
        this.clickToggleTimer = null;
      }
      this.callbacks.onExpandCinema(this.getState(), this.getCurrentTime(), this.getPlaybackRate());
    });

    // 进度条点击与 Pointer Capture 拖拽
    this.progressEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !this.current.active) return;
      e.preventDefault();
      e.stopPropagation();
      const media = this.getActiveMedia();
      const dur = this.getValidDuration(media);
      this.scrubbing = true;
      this.scrubRatio = this.ratioFromPointerEvent(e);
      this.progressEl.classList.add('is-scrubbing');
      try {
        this.progressEl.setPointerCapture(e.pointerId);
      } catch {
        // 忽略捕获异常
      }
      this.setProgressVisual(this.scrubRatio);
      this.timeEl.textContent = `${formatMediaTime(this.scrubRatio * dur)} / ${formatMediaTime(dur)}`;
      this.showSeekTip(this.scrubRatio, dur);
    });

    this.progressEl.addEventListener('pointermove', (e) => {
      if (!this.current.active) return;
      const media = this.getActiveMedia();
      const dur = this.getValidDuration(media);
      const ratio = this.ratioFromPointerEvent(e);
      if (this.scrubbing) {
        this.scrubRatio = ratio;
        this.setProgressVisual(ratio);
        this.timeEl.textContent = `${formatMediaTime(ratio * dur)} / ${formatMediaTime(dur)}`;
      }
      this.showSeekTip(ratio, dur);
    });

    const finishScrub = (e: PointerEvent) => {
      if (!this.scrubbing) return;
      this.scrubbing = false;
      this.progressEl.classList.remove('is-scrubbing');
      try {
        if (this.progressEl.hasPointerCapture(e.pointerId)) {
          this.progressEl.releasePointerCapture(e.pointerId);
        }
      } catch {
        // 忽略释放异常
      }
      const media = this.getActiveMedia();
      const dur = this.getValidDuration(media);
      if (dur > 0) {
        try {
          media.currentTime = Math.min(dur, Math.max(0, this.scrubRatio * dur));
        } catch {
          // 忽略 seek 异常
        }
      }
      this.seekTipEl.classList.add('hidden');
      this.syncControlsUi();
      this.emitProgress(true);
      this.callbacks.onSessionChange?.(this.getSnapshot(), this.getPlaybackPref());
    };

    this.progressEl.addEventListener('pointerup', finishScrub);
    this.progressEl.addEventListener('pointercancel', finishScrub);
    this.progressEl.addEventListener('pointerleave', () => {
      if (!this.scrubbing) {
        this.seekTipEl.classList.add('hidden');
      }
    });

    // 进度条键盘微调（左右方向键 ±5s）
    this.progressEl.addEventListener('keydown', (e) => {
      if (!this.current.active) return;
      const media = this.getActiveMedia();
      const dur = this.getValidDuration(media);
      if (dur <= 0) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        media.currentTime = Math.max(0, media.currentTime - 5);
        this.syncControlsUi();
        this.emitProgress(true);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        media.currentTime = Math.min(dur, media.currentTime + 5);
        this.syncControlsUi();
        this.emitProgress(true);
      } else if (e.key === ' ') {
        e.preventDefault();
        this.togglePlayPause();
      }
    });

    // 倍速菜单显隐与选项选择
    this.speedBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.setSpeedMenuOpen(!this.speedMenuOpen);
    });

    this.speedMenuEl.addEventListener('click', (e) => {
      const opt = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-speed]');
      if (!opt) return;
      e.stopPropagation();
      const val = Number(opt.dataset.speed);
      if (Number.isFinite(val)) {
        this.applyPlaybackRate(val);
      }
      this.setSpeedMenuOpen(false);
    });

    document.addEventListener('click', (e) => {
      if (!this.speedMenuOpen) return;
      const target = e.target as Node | null;
      if (target && (this.speedMenuEl.contains(target) || this.speedBtn.contains(target))) return;
      this.setSpeedMenuOpen(false);
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.speedMenuOpen) {
        this.setSpeedMenuOpen(false);
      }
    });

    // 静音与音量滑条
    this.muteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const media = this.getActiveMedia();
      if (media.muted || media.volume <= 0.001) {
        media.muted = false;
        media.volume = this.lastNonZeroVolume > 0.05 ? this.lastNonZeroVolume : 0.9;
      } else {
        this.lastNonZeroVolume = media.volume;
        media.muted = true;
      }
      this.syncControlsUi();
    });

    this.volumeInput.addEventListener('input', (e) => {
      e.stopPropagation();
      const val = Math.min(1, Math.max(0, Number(this.volumeInput.value) || 0));
      const media = this.getActiveMedia();
      media.volume = val;
      if (val > 0.001) {
        this.lastNonZeroVolume = val;
        media.muted = false;
      } else {
        media.muted = true;
      }
      this.syncControlsUi();
    });

    // 顶栏拖拽移动小窗
    this.headerEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement | null)?.closest('button')) return;
      const rect = this.rootEl.getBoundingClientRect();
      this.dragging = true;
      this.hasCustomPos = true;
      this.customLeft = rect.left;
      this.customTop = rect.top;
      this.dragOffsetX = e.clientX - rect.left;
      this.dragOffsetY = e.clientY - rect.top;
      this.rootEl.classList.add('is-dragging');
      this.applyCustomPosition();
    });

    window.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      this.customLeft = e.clientX - this.dragOffsetX;
      this.customTop = e.clientY - this.dragOffsetY;
      this.clampPosition();
    });

    window.addEventListener('pointerup', () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.rootEl.classList.remove('is-dragging');
      this.callbacks.onSessionChange?.(this.getSnapshot(), this.getPlaybackPref());
    });
  }
}
