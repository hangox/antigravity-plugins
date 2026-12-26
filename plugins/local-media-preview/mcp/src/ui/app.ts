/**
 * Local Media Preview MCP App 前端脚本
 * - IINA + Frame.io 审片级全自绘播放界面，支持视频与音频（Web Audio 动态频谱）
 * - 默认跳过 readServerResource，通过 127.0.0.1 HTTP Range 服务秒开 >200MB 文件
 * - 支持按项目记忆静音/音量/倍速、逐帧进退、截帧落盘/复制以及时间码批注 pill 同步
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { VideoProgressTracker } from './video-progress.ts';

interface MediaFileInfo {
  fileId: string;
  path: string;
  name: string;
  ext: string;
  kind: 'video' | 'audio';
  contentType: string;
  size: number;
  mtimeMs: number;
  streamUrl: string;
  resumeTimeSec?: number;
}

interface MediaMetadata {
  width: number;
  height: number;
  fps: number;
  duration: number;
  videoCodec: string;
  audioCodec: string;
  hasAudio: boolean;
  bitrate: number;
  sampleRate: number;
  channels: number;
}

interface ProjectInfo {
  projectKey: string;
  projectName: string;
}

interface AudioPref {
  muted: boolean;
  volume: number;
  playbackRate: number;
  inheritedFrom?: 'project' | 'global';
}

interface ProjectAudioPref {
  projectKey: string;
  projectName: string;
  muted: boolean;
  volume: number;
  playbackRate: number;
  updatedAt: number;
}

interface OpenWithApp {
  name: string;
  path: string;
  bundleId: string;
  isDefault: boolean;
}

interface OpenWithAppsResult {
  defaultApp: OpenWithApp | null;
  apps: OpenWithApp[];
  canReveal: boolean;
}

interface SiblingMediaItem {
  path: string;
  name: string;
  kind: 'video' | 'audio';
}

interface MediaCandidate {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  source: string;
}

interface ToolStructuredResult {
  mode?: 'aux_pane' | 'file_viewer';
  mediaOrigin?: string;
  token?: string;
  incomingFile?: { name?: string; resourceUri?: string } | null;
  resolution?: { strategy?: string; candidates?: MediaCandidate[] };
  currentFile?: MediaFileInfo | null;
  mediaMeta?: MediaMetadata | null;
  projectInfo?: ProjectInfo | null;
  audioPref?: AudioPref;
  audioScope?: 'project' | 'global';
  projectPrefs?: Record<string, ProjectAudioPref>;
  siblings?: SiblingMediaItem[];
  streamUrl?: string;
  error?: string;
  debugLogPath?: string;
}

interface TimecodeAnnotation {
  id: string;
  filePath: string;
  fileName: string;
  kind: 'video' | 'audio';
  timeSec: number;
  frameNum: number | null;
  comment: string;
  framePath?: string;
  thumbDataUrl?: string;
  createdAt: number;
}

const MAX_FALLBACK_READ_BYTES = 50 * 1024 * 1024;

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少页面元素: #${id}`);
  return el as T;
}

const els = {
  kindIcon: requireEl<HTMLSpanElement>('kindIcon'),
  fileName: requireEl<HTMLSpanElement>('fileName'),
  specPill: requireEl<HTMLSpanElement>('specPill'),
  candidateSelect: requireEl<HTMLSelectElement>('candidateSelect'),
  siblingNav: requireEl<HTMLDivElement>('siblingNav'),
  prevSiblingBtn: requireEl<HTMLButtonElement>('prevSiblingBtn'),
  siblingCounter: requireEl<HTMLSpanElement>('siblingCounter'),
  nextSiblingBtn: requireEl<HTMLButtonElement>('nextSiblingBtn'),
  drawerToggleBtn: requireEl<HTMLButtonElement>('drawerToggleBtn'),
  annoCountBadge: requireEl<HTMLSpanElement>('annoCountBadge'),
  openPopoverBtn: requireEl<HTMLButtonElement>('openPopoverBtn'),
  openExternalBtn: requireEl<HTMLButtonElement>('openExternalBtn'),
  openWithBtn: requireEl<HTMLButtonElement>('openWithBtn'),
  infoPopoverBtn: requireEl<HTMLButtonElement>('infoPopoverBtn'),

  stage: requireEl<HTMLElement>('stage'),
  videoPlayer: requireEl<HTMLVideoElement>('videoPlayer'),
  audioPlayer: requireEl<HTMLAudioElement>('audioPlayer'),
  audioStage: requireEl<HTMLDivElement>('audioStage'),
  audioHeroName: requireEl<HTMLDivElement>('audioHeroName'),
  audioBigTime: requireEl<HTMLDivElement>('audioBigTime'),
  spectrumCanvas: requireEl<HTMLCanvasElement>('spectrumCanvas'),
  audioSpecRow: requireEl<HTMLDivElement>('audioSpecRow'),

  emptyCard: requireEl<HTMLDivElement>('emptyCard'),
  emptyTitle: requireEl<HTMLHeadingElement>('emptyTitle'),
  emptyDesc: requireEl<HTMLParagraphElement>('emptyDesc'),
  emptyPathInput: requireEl<HTMLInputElement>('emptyPathInput'),
  emptyLoadBtn: requireEl<HTMLButtonElement>('emptyLoadBtn'),
  emptyError: requireEl<HTMLSpanElement>('emptyError'),
  fallbackReadBtn: requireEl<HTMLButtonElement>('fallbackReadBtn'),

  osd: requireEl<HTMLDivElement>('osd'),
  stageQuickBar: requireEl<HTMLDivElement>('stageQuickBar'),
  quickAnnotateBtn: requireEl<HTMLButtonElement>('quickAnnotateBtn'),
  quickCaptureBtn: requireEl<HTMLButtonElement>('quickCaptureBtn'),

  annoDrawer: requireEl<HTMLElement>('annoDrawer'),
  closeDrawerBtn: requireEl<HTMLButtonElement>('closeDrawerBtn'),
  drawerList: requireEl<HTMLDivElement>('drawerList'),
  copyMarkdownBtn: requireEl<HTMLButtonElement>('copyMarkdownBtn'),
  clearAnnosBtn: requireEl<HTMLButtonElement>('clearAnnosBtn'),
  sendToAgyBtn: requireEl<HTMLButtonElement>('sendToAgyBtn'),

  dock: requireEl<HTMLElement>('dock'),
  timelineWrap: requireEl<HTMLDivElement>('timelineWrap'),
  timelineBuffered: requireEl<HTMLDivElement>('timelineBuffered'),
  timelinePlayed: requireEl<HTMLDivElement>('timelinePlayed'),
  timelineMarkers: requireEl<HTMLDivElement>('timelineMarkers'),
  timelineThumb: requireEl<HTMLDivElement>('timelineThumb'),
  timelineTooltip: requireEl<HTMLDivElement>('timelineTooltip'),

  playPauseBtn: requireEl<HTMLButtonElement>('playPauseBtn'),
  playIcon: requireEl<SVGSVGElement>('playIcon'),
  pauseIcon: requireEl<SVGSVGElement>('pauseIcon'),
  seekBackBtn: requireEl<HTMLButtonElement>('seekBackBtn'),
  prevFrameBtn: requireEl<HTMLButtonElement>('prevFrameBtn'),
  nextFrameBtn: requireEl<HTMLButtonElement>('nextFrameBtn'),
  seekFwdBtn: requireEl<HTMLButtonElement>('seekFwdBtn'),
  timecodeBtn: requireEl<HTMLButtonElement>('timecodeBtn'),

  muteBtn: requireEl<HTMLButtonElement>('muteBtn'),
  volOnIcon: requireEl<SVGSVGElement>('volOnIcon'),
  volOffIcon: requireEl<SVGSVGElement>('volOffIcon'),
  volumeSlider: requireEl<HTMLInputElement>('volumeSlider'),
  projectAudioPill: requireEl<HTMLButtonElement>('projectAudioPill'),
  scopeDot: requireEl<HTMLSpanElement>('scopeDot'),
  projectAudioLabel: requireEl<HTMLSpanElement>('projectAudioLabel'),

  annotateBtn: requireEl<HTMLButtonElement>('annotateBtn'),
  captureBtn: requireEl<HTMLButtonElement>('captureBtn'),
  loopBtn: requireEl<HTMLButtonElement>('loopBtn'),
  rateBtn: requireEl<HTMLButtonElement>('rateBtn'),
  ratePopover: requireEl<HTMLDivElement>('ratePopover'),
  rateOptions: Array.from(document.querySelectorAll<HTMLButtonElement>('#ratePopover .rate-option')),
  pipBtn: requireEl<HTMLButtonElement>('pipBtn'),
  fullscreenBtn: requireEl<HTMLButtonElement>('fullscreenBtn'),

  openPopover: requireEl<HTMLDivElement>('openPopover'),
  popPathInput: requireEl<HTMLInputElement>('popPathInput'),
  popLoadBtn: requireEl<HTMLButtonElement>('popLoadBtn'),

  openWithPopover: requireEl<HTMLDivElement>('openWithPopover'),
  openWithList: requireEl<HTMLDivElement>('openWithList'),
  openWithDivider: requireEl<HTMLDivElement>('openWithDivider'),
  revealInFinderBtn: requireEl<HTMLButtonElement>('revealInFinderBtn'),

  infoPopover: requireEl<HTMLDivElement>('infoPopover'),
  infoGrid: requireEl<HTMLDivElement>('infoGrid'),

  audioPrefPopover: requireEl<HTMLDivElement>('audioPrefPopover'),
  popCurrentProjectName: requireEl<HTMLSpanElement>('popCurrentProjectName'),
  scopeProjectBtn: requireEl<HTMLButtonElement>('scopeProjectBtn'),
  scopeGlobalBtn: requireEl<HTMLButtonElement>('scopeGlobalBtn'),
  popToggleMuteBtn: requireEl<HTMLButtonElement>('popToggleMuteBtn'),
  savedProjectPrefsList: requireEl<HTMLDivElement>('savedProjectPrefsList'),

  annoModalBackdrop: requireEl<HTMLDivElement>('annoModalBackdrop'),
  annoModalTitle: requireEl<HTMLSpanElement>('annoModalTitle'),
  annoModalTc: requireEl<HTMLSpanElement>('annoModalTc'),
  annoModalThumb: requireEl<HTMLImageElement>('annoModalThumb'),
  annoModalInput: requireEl<HTMLTextAreaElement>('annoModalInput'),
  attachFrameLine: requireEl<HTMLLabelElement>('attachFrameLine'),
  attachFrameCheck: requireEl<HTMLInputElement>('attachFrameCheck'),
  annoCancelBtn: requireEl<HTMLButtonElement>('annoCancelBtn'),
  annoSubmitBtn: requireEl<HTMLButtonElement>('annoSubmitBtn'),
};

const state = {
  mode: '' as string,
  mediaOrigin: '',
  token: '',
  incomingName: '',
  incomingUri: '',
  resolvedStrategy: 'none',
  debugLogPath: '',
  candidates: [] as MediaCandidate[],
  siblings: [] as SiblingMediaItem[],
  currentFile: null as MediaFileInfo | null,
  mediaMeta: null as MediaMetadata | null,
  projectInfo: null as ProjectInfo | null,
  audioScope: 'project' as 'project' | 'global',
  audioPref: { muted: false, volume: 0.85, playbackRate: 1, inheritedFrom: 'global' } as AudioPref,
  projectPrefs: {} as Record<string, ProjectAudioPref>,
  annotations: [] as TimecodeAnnotation[],
  preciseTimecode: false,
  isDraggingTimeline: false,
  isApplyingRemotePref: false,
  activeBlobUrl: '',
  modalTimeSec: 0,
  modalFrameNum: null as number | null,
  modalCaptureDataUrl: '',
  modalThumbDataUrl: '',
  editingAnnoId: null as string | null,
  hostCaps: { message: false, updateModelContext: false },
  openWithCache: new Map<string, OpenWithAppsResult>(),
};

let osdTimer: ReturnType<typeof setTimeout> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let savePrefTimer: ReturnType<typeof setTimeout> | null = null;
let videoProgress: VideoProgressTracker | null = null;

// Web Audio 单例缓存（同一 <audio> 元素一生只能 createMediaElementSource 一次）
let audioCtx: AudioContext | null = null;
let audioAnalyser: AnalyserNode | null = null;
let audioSourceNode: MediaElementAudioSourceNode | null = null;
let spectrumRafId: number | null = null;
let spectrumLastDrawTs = 0;

const app = new App({ name: 'Local Media Preview', version: '1.0.6' }, {});

function getActiveMedia(): HTMLMediaElement {
  return state.currentFile?.kind === 'audio' ? els.audioPlayer : els.videoPlayer;
}

function getEffectiveFps(): number {
  const fps = state.mediaMeta?.fps;
  return fps && fps > 0 && Number.isFinite(fps) ? fps : 30;
}

function getSafeDuration(media: HTMLMediaElement): number {
  if (Number.isFinite(media.duration) && media.duration > 0) {
    return media.duration;
  }
  if (state.mediaMeta?.duration && state.mediaMeta.duration > 0) {
    return state.mediaMeta.duration;
  }
  return 0;
}

function hasAudioTrack(): boolean {
  if (!state.currentFile) return true;
  if (state.currentFile.kind === 'audio') return true;
  if (state.mediaMeta) return state.mediaMeta.hasAudio;
  return true;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

function formatTime(seconds: number, precise = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) return precise ? '00:00.00' : '00:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const cs = Math.floor((seconds - Math.floor(seconds)) * 100);
  const base =
    h > 0
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return precise ? `${base}.${String(cs).padStart(2, '0')}` : base;
}

function formatBitrate(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '-';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function showOsd(text: string): void {
  els.osd.textContent = text;
  els.osd.classList.add('show');
  if (osdTimer) clearTimeout(osdTimer);
  osdTimer = setTimeout(() => {
    els.osd.classList.remove('show');
  }, 850);
}

function revokeActiveBlob(): void {
  if (state.activeBlobUrl) {
    URL.revokeObjectURL(state.activeBlobUrl);
    state.activeBlobUrl = '';
  }
}

function buildStreamFullUrl(origin: string, streamUrl: string, token: string, mtimeMs?: number): string {
  if (!origin || !streamUrl) return '';
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs) && mtimeMs > 0) {
    params.set('v', String(Math.trunc(mtimeMs)));
  }
  const qs = params.toString();
  if (!qs) return `${origin}${streamUrl}`;
  const sep = streamUrl.includes('?') ? '&' : '?';
  return `${origin}${streamUrl}${sep}${qs}`;
}

function updateKindAndSpecs(): void {
  const file = state.currentFile;
  const meta = state.mediaMeta;
  if (!file) {
    els.fileName.textContent = 'Local Media Preview';
    els.specPill.textContent = '未加载';
    els.specPill.className = 'spec-pill';
    els.kindIcon.classList.remove('audio');
    return;
  }

  const isAudio = file.kind === 'audio';
  els.fileName.textContent = file.name;
  els.kindIcon.classList.toggle('audio', isAudio);
  els.kindIcon.title = isAudio ? '音频' : '视频';
  els.kindIcon.innerHTML = isAudio
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`
    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="3"/><polygon points="10 9 16 12 10 15 10 9" fill="currentColor" stroke="none"/></svg>`;

  const parts: string[] = [formatBytes(file.size)];
  if (!isAudio && meta?.height) {
    parts.push(`${meta.height}p`);
  }
  if (!isAudio && meta?.fps) {
    parts.push(`${Math.round(meta.fps * 100) / 100}fps`);
  }
  if (isAudio && meta?.audioCodec) {
    parts.push(meta.audioCodec.toUpperCase());
  }
  if (isAudio && meta?.sampleRate) {
    parts.push(`${(meta.sampleRate / 1000).toFixed(1).replace(/\.0$/, '')}kHz`);
  }
  els.specPill.textContent = parts.join(' · ');
  els.specPill.className = 'spec-pill';

  // 更新音频舞台规格标签
  if (isAudio) {
    els.audioHeroName.textContent = file.name;
    const tags: string[] = [formatBytes(file.size)];
    if (meta?.audioCodec) tags.push(meta.audioCodec.toUpperCase());
    if (meta?.sampleRate) tags.push(`${meta.sampleRate} Hz`);
    if (meta?.channels) tags.push(`${meta.channels} ch`);
    if (meta?.bitrate) tags.push(formatBitrate(meta.bitrate));
    els.audioSpecRow.innerHTML = '';
    for (const tag of tags) {
      const span = document.createElement('span');
      span.className = 'audio-spec-tag';
      span.textContent = tag;
      els.audioSpecRow.appendChild(span);
    }
  }
}

function updateCandidateSelector(): void {
  const list = state.candidates;
  if (list.length <= 1) {
    els.candidateSelect.classList.add('hidden');
    els.candidateSelect.innerHTML = '';
    return;
  }
  els.candidateSelect.innerHTML = '';
  for (const item of list) {
    const opt = document.createElement('option');
    opt.value = item.path;
    opt.title = item.path;
    const tail = item.path.length > 44 ? `...${item.path.slice(-41)}` : item.path;
    opt.textContent = `${tail} (${formatBytes(item.size)})`;
    if (state.currentFile && item.path === state.currentFile.path) {
      opt.selected = true;
    }
    els.candidateSelect.appendChild(opt);
  }
  els.candidateSelect.classList.remove('hidden');
}

function getCurrentSiblingIndex(): number {
  const currentPath = state.currentFile?.path;
  if (!currentPath) return -1;
  return state.siblings.findIndex((item) => item.path === currentPath);
}

function renderSiblingNav(): void {
  const total = state.siblings.length;
  const idx = getCurrentSiblingIndex();
  if (total <= 1 || idx < 0) {
    els.siblingNav.classList.add('hidden');
    return;
  }
  els.siblingCounter.textContent = `${idx + 1}/${total}`;
  els.siblingNav.classList.remove('hidden');
}

async function switchSibling(delta: -1 | 1): Promise<void> {
  const total = state.siblings.length;
  const idx = getCurrentSiblingIndex();
  if (total <= 1 || idx < 0) return;

  const nextIdx = (idx + delta + total) % total;
  const next = state.siblings[nextIdx];
  if (!next) return;

  const media = getActiveMedia();
  const wasPlaying = !media.paused && !media.ended;
  await openMediaByPath(next.path, { autoPlay: wasPlaying });
  showOsd(`${nextIdx + 1}/${total} · ${next.name}`);
}

function updatePlayPauseUI(): void {
  const media = getActiveMedia();
  const playing = !media.paused && !media.ended;
  els.playIcon.classList.toggle('hidden', playing);
  els.pauseIcon.classList.toggle('hidden', !playing);
  if (!playing) {
    els.stage.classList.remove('idle-playing');
  }
}

function updateTimeAndProgress(): void {
  const media = getActiveMedia();
  const duration = getSafeDuration(media);
  const current = Number.isFinite(media.currentTime) ? media.currentTime : 0;

  if (!state.isDraggingTimeline) {
    const pct = duration > 0 ? Math.min(100, Math.max(0, (current / duration) * 100)) : 0;
    els.timelinePlayed.style.width = `${pct}%`;
    els.timelineThumb.style.left = `${pct}%`;
  }

  if (duration > 0 && media.buffered.length > 0) {
    const bufEnd = media.buffered.end(media.buffered.length - 1);
    const bufPct = Math.min(100, Math.max(0, (bufEnd / duration) * 100));
    els.timelineBuffered.style.width = `${bufPct}%`;
  } else {
    els.timelineBuffered.style.width = '0%';
  }

  if (state.preciseTimecode && state.currentFile?.kind !== 'audio') {
    const frame = Math.floor(current * getEffectiveFps());
    els.timecodeBtn.textContent = `${formatTime(current, true)} · #${frame}`;
  } else {
    els.timecodeBtn.textContent = `${formatTime(current)} / ${formatTime(duration)}`;
  }

  if (state.currentFile?.kind === 'audio') {
    els.audioBigTime.textContent = `${formatTime(current)} / ${formatTime(duration)}`;
  }
}

function updateVolumeSliderFill(effectiveVolume: number): void {
  const pct = Math.min(100, Math.max(0, Math.round(effectiveVolume * 100)));
  els.volumeSlider.style.background = `linear-gradient(to right, #38bdf8 ${pct}%, rgba(255, 255, 255, 0.22) ${pct}%)`;
}

function renderAudioControls(): void {
  const media = getActiveMedia();
  const muted = media.muted || media.volume === 0;
  const effectiveVol = muted ? 0 : media.volume;
  els.volOnIcon.classList.toggle('hidden', muted);
  els.volOffIcon.classList.toggle('hidden', !muted);
  els.volumeSlider.value = String(effectiveVol);
  updateVolumeSliderFill(effectiveVol);
  const currentRate = normalizeRate(media.playbackRate);
  els.rateBtn.textContent = `${currentRate}x`;
  for (const opt of els.rateOptions) {
    opt.classList.toggle('active', Number(opt.dataset.rate) === currentRate);
  }

  const noAudio = !hasAudioTrack();
  els.projectAudioPill.classList.toggle('no-audio', noAudio);
  els.projectAudioPill.classList.toggle('muted', !noAudio && state.audioPref.muted);
  els.scopeDot.classList.toggle('global', state.audioScope === 'global');

  if (noAudio) {
    els.projectAudioLabel.textContent = '无音轨';
    els.scopeDot.classList.add('hidden');
  } else {
    els.scopeDot.classList.remove('hidden');
    const name = state.audioScope === 'project' ? (state.projectInfo?.projectName || '当前项目') : '全局';
    const shortName = name.length > 16 ? `${name.slice(0, 15)}…` : name;
    els.projectAudioLabel.textContent = `${shortName} · ${state.audioPref.muted ? '静音' : '开声'}`;
  }
  els.popToggleMuteBtn.textContent = state.audioPref.muted ? '当前静音 · 点击开声' : '当前开声 · 点击静音';
}

function normalizeRate(rate: number): number {
  const allowed = [0.5, 0.75, 1, 1.25, 1.5, 2];
  let best = 1;
  let minDiff = Infinity;
  for (const val of allowed) {
    const d = Math.abs(val - rate);
    if (d < minDiff) {
      minDiff = d;
      best = val;
    }
  }
  return best;
}

/** 从服务端下发偏好同步至两个媒体元素（加锁防止反向触发持久化回写） */
function applyAudioPrefToPlayers(pref: AudioPref): void {
  state.isApplyingRemotePref = true;
  try {
    state.audioPref = { ...pref };
    const safeVol = Math.min(1, Math.max(0, pref.volume));
    const safeRate = normalizeRate(pref.playbackRate);
    for (const el of [els.videoPlayer, els.audioPlayer]) {
      el.muted = Boolean(pref.muted);
      el.volume = safeVol;
      el.playbackRate = safeRate;
    }
    renderAudioControls();
  } finally {
    state.isApplyingRemotePref = false;
  }
}

/** 防抖持久化音频/倍速偏好（无音轨或正在应用远端偏好时跳过） */
function scheduleSaveAudioPref(patch: { muted?: boolean; volume?: number; playbackRate?: number }): void {
  if (state.isApplyingRemotePref || !hasAudioTrack()) {
    return;
  }
  if (typeof patch.muted === 'boolean') state.audioPref.muted = patch.muted;
  if (typeof patch.volume === 'number') state.audioPref.volume = patch.volume;
  if (typeof patch.playbackRate === 'number') state.audioPref.playbackRate = patch.playbackRate;
  renderAudioControls();

  if (savePrefTimer) clearTimeout(savePrefTimer);
  savePrefTimer = setTimeout(() => {
    void persistAudioPrefNow(patch);
  }, 250);
}

async function persistAudioPrefNow(patch: {
  scope?: 'project' | 'global';
  muted?: boolean;
  volume?: number;
  playbackRate?: number;
  resetProjectKey?: string;
}): Promise<void> {
  try {
    const res = await app.callServerTool({
      name: 'app_save_audio_pref',
      arguments: {
        projectKey: state.projectInfo?.projectKey,
        projectName: state.projectInfo?.projectName,
        ...patch,
      },
    });
    if (res.isError) return;
    const sc = (res.structuredContent ?? {}) as {
      audioPref?: AudioPref;
      audioScope?: 'project' | 'global';
      projectPrefs?: Record<string, ProjectAudioPref>;
    };
    if (sc.audioScope) state.audioScope = sc.audioScope;
    if (sc.projectPrefs) state.projectPrefs = sc.projectPrefs;
    if (sc.audioPref) {
      applyAudioPrefToPlayers(sc.audioPref);
    }
    renderAudioPrefPopover();
  } catch (err) {
    console.error('[local-media-preview] 保存音频偏好失败:', err);
  }
}

function renderAudioPrefPopover(): void {
  els.popCurrentProjectName.textContent = state.projectInfo?.projectName || '-';
  els.scopeProjectBtn.classList.toggle('active', state.audioScope === 'project');
  els.scopeGlobalBtn.classList.toggle('active', state.audioScope === 'global');

  const entries = Object.values(state.projectPrefs).sort((a, b) => b.updatedAt - a.updatedAt);
  els.savedProjectPrefsList.innerHTML = '';
  if (entries.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'color:#64748b;font-size:11px;padding:6px 2px;';
    empty.textContent = '暂无已记忆的项目，调整音量或静音后会自动保存。';
    els.savedProjectPrefsList.appendChild(empty);
    return;
  }
  for (const item of entries) {
    const row = document.createElement('div');
    row.className = 'pref-item';
    const left = document.createElement('div');
    left.style.minWidth = '0';
    const nameEl = document.createElement('div');
    nameEl.style.cssText = 'font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:170px;';
    nameEl.textContent = `${item.muted ? '🔇' : '🔊'} ${item.projectName}`;
    const metaEl = document.createElement('div');
    metaEl.className = 'meta';
    metaEl.textContent = `音量 ${Math.round(item.volume * 100)}% · ${item.playbackRate}x`;
    left.appendChild(nameEl);
    left.appendChild(metaEl);

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'pref-reset-btn';
    resetBtn.textContent = '重置';
    resetBtn.addEventListener('click', () => {
      void persistAudioPrefNow({ resetProjectKey: item.projectKey });
    });

    row.appendChild(left);
    row.appendChild(resetBtn);
    els.savedProjectPrefsList.appendChild(row);
  }
}

function renderInfoPopover(): void {
  const file = state.currentFile;
  const meta = state.mediaMeta;
  const rows: Array<[string, string]> = [
    ['模式', state.mode || '-'],
    ['宿主传入', state.incomingName || '-'],
    ['宿主 URI', state.incomingUri || '-'],
    ['反查策略', state.resolvedStrategy || '-'],
    ['候选数量', String(state.candidates.length)],
    ['磁盘路径', file?.path || '-'],
    ['项目归属', state.projectInfo ? `${state.projectInfo.projectName} (${state.projectInfo.projectKey})` : '-'],
    ['音频策略', `${state.audioScope === 'project' ? '按项目' : '全局'} · ${state.audioPref.muted ? '静音' : '开声'} · ${Math.round(state.audioPref.volume * 100)}% · ${state.audioPref.playbackRate}x`],
    ['编码', meta ? [meta.videoCodec, meta.audioCodec].filter(Boolean).join(' / ') || '-' : '-'],
    ['规格', meta ? `${meta.width > 0 ? `${meta.width}×${meta.height} @ ${meta.fps}fps` : '纯音频'} · ${formatBitrate(meta.bitrate)}` : '-'],
    ['音轨', meta ? (meta.hasAudio ? `${meta.sampleRate}Hz / ${meta.channels}ch` : '无音轨') : '-'],
    ['流地址', state.mediaOrigin && file ? `${state.mediaOrigin}${file.streamUrl}` : '-'],
    ['诊断日志', state.debugLogPath || '-'],
  ];

  els.infoGrid.innerHTML = '';
  for (const [k, v] of rows) {
    const keyEl = document.createElement('span');
    keyEl.className = 'info-k';
    keyEl.textContent = k;
    const valEl = document.createElement('span');
    valEl.className = 'info-v';
    valEl.textContent = v;
    els.infoGrid.appendChild(keyEl);
    els.infoGrid.appendChild(valEl);
  }
}

function closeAllPopovers(): void {
  els.openPopover.classList.add('hidden');
  els.openWithPopover.classList.add('hidden');
  els.infoPopover.classList.add('hidden');
  els.audioPrefPopover.classList.add('hidden');
  els.ratePopover.classList.add('hidden');
  els.openPopoverBtn.classList.remove('active');
  els.openWithBtn.classList.remove('active');
  els.infoPopoverBtn.classList.remove('active');
  els.rateBtn.classList.remove('active');
}

function renderOpenWithResult(result: OpenWithAppsResult): void {
  if (result.defaultApp?.name) {
    els.openExternalBtn.title = `用默认应用打开 (${result.defaultApp.name})`;
  } else {
    els.openExternalBtn.title = '用系统默认应用打开';
  }

  els.openWithList.innerHTML = '';
  if (result.apps.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'open-with-empty';
    empty.textContent = '未找到其他可用应用';
    els.openWithList.appendChild(empty);
  } else {
    for (const item of result.apps) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'open-with-item';
      btn.title = item.path;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'open-with-name';
      nameSpan.textContent = item.name;
      btn.appendChild(nameSpan);

      if (item.isDefault) {
        const badge = document.createElement('span');
        badge.className = 'open-with-default';
        badge.textContent = '默认';
        btn.appendChild(badge);
      }

      btn.addEventListener('click', () => {
        void openExternalWith({ appPath: item.path, label: item.name });
      });
      els.openWithList.appendChild(btn);
    }
  }

  els.openWithDivider.classList.toggle('hidden', !result.canReveal);
  els.revealInFinderBtn.classList.toggle('hidden', !result.canReveal);
}

async function ensureOpenWithLoaded(filePath: string, ext: string): Promise<void> {
  const key = ext.toLowerCase();
  const cached = state.openWithCache.get(key);
  if (cached) {
    renderOpenWithResult(cached);
    return;
  }
  els.openWithList.innerHTML = '<div class="open-with-empty">正在读取可用应用...</div>';
  els.openWithDivider.classList.add('hidden');
  els.revealInFinderBtn.classList.add('hidden');
  try {
    const res = await app.callServerTool({
      name: 'app_list_open_apps',
      arguments: { filePath },
    });
    if (res.isError) {
      throw new Error(res.content?.find((c) => c.type === 'text')?.text || '读取应用列表失败');
    }
    const sc = (res.structuredContent ?? {}) as Partial<OpenWithAppsResult>;
    const normalized: OpenWithAppsResult = {
      defaultApp: sc.defaultApp ?? null,
      apps: Array.isArray(sc.apps) ? sc.apps : [],
      canReveal: Boolean(sc.canReveal),
    };
    if (key) state.openWithCache.set(key, normalized);
    renderOpenWithResult(normalized);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    els.openWithList.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'open-with-empty';
    empty.textContent = msg;
    els.openWithList.appendChild(empty);
  }
}

async function openExternalWith(options: {
  appPath?: string;
  reveal?: boolean;
  label?: string;
}): Promise<void> {
  if (!state.currentFile) return;
  closeAllPopovers();
  try {
    const res = await app.callServerTool({
      name: 'app_open_external',
      arguments: {
        filePath: state.currentFile.path,
        appPath: options.appPath,
        reveal: options.reveal,
      },
    });
    if (res.isError) {
      throw new Error(res.content?.find((c) => c.type === 'text')?.text || '打开失败');
    }
    if (options.reveal) {
      showOsd('已在访达中显示');
    } else if (options.label) {
      showOsd(`已用 ${options.label} 打开`);
    } else {
      showOsd('已在默认应用打开');
    }
  } catch (err) {
    showOsd(err instanceof Error ? err.message : '打开失败');
  }
}

function togglePopover(pop: HTMLDivElement, anchor: HTMLElement, btn?: HTMLButtonElement, above = false): void {
  const wasOpen = !pop.classList.contains('hidden');
  closeAllPopovers();
  if (wasOpen) return;

  pop.classList.remove('hidden');
  if (btn) btn.classList.add('active');
  const rect = anchor.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  let left = rect.right - popRect.width;
  if (above) {
    left = rect.left + rect.width / 2 - popRect.width / 2;
  }
  left = Math.max(10, Math.min(window.innerWidth - popRect.width - 10, left));
  const top = above
    ? Math.max(10, rect.top - popRect.height - 8)
    : Math.min(window.innerHeight - popRect.height - 10, rect.bottom + 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

// ══ Web Audio 实时动态频谱 ══
function ensureAudioAnalyser(): void {
  if (audioSourceNode) {
    if (audioCtx?.state === 'suspended') {
      void audioCtx.resume().catch(() => {});
    }
    return;
  }
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    audioCtx = new Ctx();
    audioAnalyser = audioCtx.createAnalyser();
    audioAnalyser.fftSize = 128;
    audioSourceNode = audioCtx.createMediaElementSource(els.audioPlayer);
    audioSourceNode.connect(audioAnalyser);
    audioAnalyser.connect(audioCtx.destination);
  } catch (err) {
    console.error('[local-media-preview] 初始化音频频谱失败:', err);
  }
}

function renderSpectrumFrame(isPlaying: boolean, freqData?: Uint8Array, phase = 0): void {
  const canvas = els.spectrumCanvas;
  const ctx2d = canvas.getContext('2d');
  if (!ctx2d) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx2d.clearRect(0, 0, w, h);

  const bars = 40;
  const gap = 5;
  const barW = (w - gap * (bars - 1)) / bars;
  for (let i = 0; i < bars; i += 1) {
    let amp = 0.1 + 0.06 * Math.sin(phase + i * 0.35);
    if (isPlaying && freqData) {
      const val = freqData[i % freqData.length] ?? 0;
      amp = Math.max(0.06, val / 255);
    }
    const barH = Math.max(6, amp * (h - 14));
    const x = i * (barW + gap);
    const y = (h - barH) / 2;
    const grad = ctx2d.createLinearGradient(0, y, 0, y + barH);
    grad.addColorStop(0, '#38bdf8');
    grad.addColorStop(1, '#818cf8');
    ctx2d.fillStyle = grad;
    ctx2d.beginPath();
    ctx2d.roundRect(x, y, barW, barH, 3);
    ctx2d.fill();
  }
}

function drawStaticSpectrum(): void {
  renderSpectrumFrame(false, undefined, 0.4);
}

function stopSpectrumLoop(): void {
  if (spectrumRafId !== null) {
    cancelAnimationFrame(spectrumRafId);
    spectrumRafId = null;
  }
  if (state.currentFile?.kind === 'audio') {
    drawStaticSpectrum();
  }
}

function startSpectrumLoop(): void {
  if (state.currentFile?.kind !== 'audio') return;
  if (els.audioPlayer.paused || els.audioPlayer.ended) {
    stopSpectrumLoop();
    return;
  }
  if (spectrumRafId !== null) return;
  const freqData = new Uint8Array(64);
  let phase = 0;
  spectrumLastDrawTs = 0;

  const draw = (ts: number) => {
    if (state.currentFile?.kind !== 'audio' || els.audioPlayer.paused || els.audioPlayer.ended) {
      stopSpectrumLoop();
      return;
    }
    // 播放期按 ~30fps（33ms）节流重绘，降低持续 GPU/CPU 占用
    if (ts - spectrumLastDrawTs >= 33) {
      spectrumLastDrawTs = ts;
      if (audioAnalyser) {
        audioAnalyser.getByteFrequencyData(freqData);
      }
      phase += 0.14;
      renderSpectrumFrame(true, audioAnalyser ? freqData : undefined, phase);
    }
    spectrumRafId = requestAnimationFrame(draw);
  };
  spectrumRafId = requestAnimationFrame(draw);
}

// ══ 截帧工具 ══
function captureCurrentFrameDataUrl(
  maxWidth = 1280,
  format: 'image/png' | 'image/jpeg' = 'image/png',
  quality = 0.85
): string {
  if (state.currentFile?.kind !== 'video') return '';
  const video = els.videoPlayer;
  if (video.videoWidth <= 0 || video.videoHeight <= 0) return '';
  try {
    const scale = video.videoWidth > maxWidth ? maxWidth / video.videoWidth : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const ctx2d = canvas.getContext('2d');
    if (!ctx2d) return '';
    ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height);
    return format === 'image/jpeg'
      ? canvas.toDataURL('image/jpeg', quality)
      : canvas.toDataURL('image/png');
  } catch (err) {
    console.error('[local-media-preview] 截帧失败（检查 CORS）:', err);
    return '';
  }
}

async function copyCurrentFrame(): Promise<void> {
  if (state.currentFile?.kind !== 'video') {
    showOsd('仅视频支持截帧');
    return;
  }
  const dataUrl = captureCurrentFrameDataUrl(1920);
  if (!dataUrl) {
    showOsd('截帧失败');
    return;
  }
  try {
    const res = await app.callServerTool({
      name: 'app_copy_frame',
      arguments: { imageBase64: dataUrl },
    });
    if (res.isError) throw new Error('剪贴板写入失败');
    showOsd('已复制当前帧');
  } catch (err) {
    showOsd(err instanceof Error ? err.message : '复制失败');
  }
}

// ══ 时间码批注与 AGY pill 同步 ══
function getCurrentFileAnnotations(): TimecodeAnnotation[] {
  const path = state.currentFile?.path || '';
  return state.annotations
    .filter((item) => item.filePath === path)
    .sort((a, b) => a.timeSec - b.timeSec);
}

function formatAnnotationBlock(item: TimecodeAnnotation, index: number): string {
  const icon = item.kind === 'audio' ? '音频批注' : '视频批注';
  const tc = formatTime(item.timeSec, true);
  const frameLine = item.frameNum !== null ? `（#${item.frameNum} 帧）` : '';
  const lines = [
    `[${icon} #${index}]`,
    `文件: ${item.filePath}`,
    `时间点: ${tc}${frameLine}`,
  ];
  if (item.framePath) {
    lines.push(`截帧图片: ${item.framePath}`);
  }
  lines.push(`批注意见: ${item.comment}`);
  return lines.join('\n');
}

function formatAnnotationsMarkdown(items: TimecodeAnnotation[]): string {
  return items
    .map((item, idx) => {
      const tc = formatTime(item.timeSec, true);
      const frameTag = item.frameNum !== null ? ` (#${item.frameNum}帧)` : '';
      const lines = [
        `### 批注 #${idx + 1} · ${tc}${frameTag}`,
        `- 文件: \`${item.filePath}\``,
      ];
      if (item.framePath) lines.push(`- 截帧: \`${item.framePath}\``);
      lines.push(`- 意见: ${item.comment}`);
      return lines.join('\n');
    })
    .join('\n\n');
}

async function syncPillsToHost(): Promise<void> {
  if (!state.hostCaps.updateModelContext) return;
  const content = state.annotations.map((item, idx) => {
    const emoji = item.kind === 'audio' ? '🎵' : '🎬';
    const snippet = item.comment.replace(/\s+/g, ' ').slice(0, 18);
    const label = `${emoji} ${formatTime(item.timeSec)} · ${snippet}`;
    return {
      type: 'text' as const,
      text: formatAnnotationBlock(item, idx + 1),
      _meta: {
        'com.google.antigravity/ui': {
          label,
          description: `${item.fileName} @ ${formatTime(item.timeSec, true)}`,
        },
      },
    };
  });
  try {
    await app.updateModelContext({ content });
  } catch (err) {
    console.error('[local-media-preview] updateModelContext 失败:', err);
  }
}

function renderTimelineMarkers(): void {
  const list = getCurrentFileAnnotations();
  const duration = getSafeDuration(getActiveMedia());
  els.timelineMarkers.innerHTML = '';
  if (duration <= 0) return;

  for (const item of list) {
    const pct = Math.min(100, Math.max(0, (item.timeSec / duration) * 100));
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'marker-pin';
    pin.style.left = `${pct}%`;
    pin.title = `${formatTime(item.timeSec, true)} · ${item.comment}`;
    pin.addEventListener('click', (event) => {
      event.stopPropagation();
      const media = getActiveMedia();
      media.pause();
      media.currentTime = item.timeSec;
      updateTimeAndProgress();
      showOsd(`跳转 ${formatTime(item.timeSec, true)}`);
    });
    els.timelineMarkers.appendChild(pin);
  }
}

function renderAnnotationsUI(): void {
  const list = getCurrentFileAnnotations();
  const totalCount = state.annotations.length;
  els.annoCountBadge.textContent = String(totalCount);
  els.annoCountBadge.classList.toggle('hidden', totalCount === 0);
  renderTimelineMarkers();

  els.drawerList.innerHTML = '';
  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'drawer-empty';
    empty.innerHTML = '暂无批注。播放或暂停时按 <b>C</b> 即可在当前时间点添加批注与截帧。';
    els.drawerList.appendChild(empty);
    return;
  }

  for (const item of list) {
    const card = document.createElement('div');
    card.className = 'anno-card';

    const top = document.createElement('div');
    top.className = 'anno-card-top';

    const tcBtn = document.createElement('button');
    tcBtn.type = 'button';
    tcBtn.className = 'anno-tc-btn';
    tcBtn.textContent = item.frameNum !== null
      ? `${formatTime(item.timeSec, true)} · #${item.frameNum}`
      : formatTime(item.timeSec, true);
    tcBtn.addEventListener('click', () => {
      const media = getActiveMedia();
      media.pause();
      media.currentTime = item.timeSec;
      updateTimeAndProgress();
    });

    const actions = document.createElement('div');
    actions.className = 'anno-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.textContent = '编辑';
    editBtn.addEventListener('click', () => openAnnotationModal(item));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.textContent = '删除';
    delBtn.addEventListener('click', () => {
      state.annotations = state.annotations.filter((a) => a.id !== item.id);
      renderAnnotationsUI();
      void syncPillsToHost();
    });

    actions.appendChild(editBtn);
    actions.appendChild(delBtn);
    top.appendChild(tcBtn);
    top.appendChild(actions);
    card.appendChild(top);

    if (item.thumbDataUrl) {
      const img = document.createElement('img');
      img.className = 'anno-thumb';
      img.src = item.thumbDataUrl;
      img.alt = '批注截帧';
      img.addEventListener('click', () => {
        const media = getActiveMedia();
        media.pause();
        media.currentTime = item.timeSec;
        updateTimeAndProgress();
      });
      card.appendChild(img);
    }

    const textEl = document.createElement('div');
    textEl.className = 'anno-text';
    textEl.textContent = item.comment;
    card.appendChild(textEl);

    els.drawerList.appendChild(card);
  }
}

function openAnnotationModal(editTarget?: TimecodeAnnotation): void {
  if (!state.currentFile) {
    showOsd('请先加载媒体文件');
    return;
  }
  const media = getActiveMedia();
  media.pause();

  if (editTarget) {
    state.editingAnnoId = editTarget.id;
    state.modalTimeSec = editTarget.timeSec;
    state.modalFrameNum = editTarget.frameNum;
    state.modalCaptureDataUrl = '';
    state.modalThumbDataUrl = editTarget.thumbDataUrl || '';
    els.annoModalTitle.textContent = '编辑时间码批注';
    els.annoModalInput.value = editTarget.comment;
    els.annoSubmitBtn.textContent = '保存修改';
    els.attachFrameLine.classList.add('hidden');
  } else {
    state.editingAnnoId = null;
    state.modalTimeSec = Number.isFinite(media.currentTime) ? media.currentTime : 0;
    const isVideo = state.currentFile.kind === 'video';
    state.modalFrameNum = isVideo ? Math.floor(state.modalTimeSec * getEffectiveFps()) : null;
    // 落盘给 AGY 看图用高清 PNG；抽屉预览用轻量 320px JPEG，避免多条批注常驻内存膨胀
    state.modalCaptureDataUrl = isVideo ? captureCurrentFrameDataUrl(1280, 'image/png') : '';
    state.modalThumbDataUrl = isVideo ? captureCurrentFrameDataUrl(320, 'image/jpeg', 0.78) : '';
    els.annoModalTitle.textContent = '添加时间码批注';
    els.annoModalInput.value = '';
    els.annoSubmitBtn.textContent = '添加批注';
    els.attachFrameLine.classList.toggle('hidden', !isVideo || !state.modalCaptureDataUrl);
    els.attachFrameCheck.checked = isVideo && Boolean(state.modalCaptureDataUrl);
  }

  els.annoModalTc.textContent = state.modalFrameNum !== null
    ? `${formatTime(state.modalTimeSec, true)} · #${state.modalFrameNum} 帧`
    : formatTime(state.modalTimeSec, true);

  const previewUrl = state.modalThumbDataUrl || state.modalCaptureDataUrl;
  if (previewUrl) {
    els.annoModalThumb.src = previewUrl;
    els.annoModalThumb.classList.remove('hidden');
  } else {
    els.annoModalThumb.classList.add('hidden');
  }

  els.annoModalBackdrop.classList.remove('hidden');
  setTimeout(() => els.annoModalInput.focus(), 20);
}

function closeAnnotationModal(): void {
  els.annoModalBackdrop.classList.add('hidden');
  state.editingAnnoId = null;
  state.modalCaptureDataUrl = '';
  state.modalThumbDataUrl = '';
}

async function submitAnnotationModal(): Promise<void> {
  const comment = els.annoModalInput.value.trim();
  if (!comment) {
    els.annoModalInput.focus();
    return;
  }
  const file = state.currentFile;
  if (!file) return;

  els.annoSubmitBtn.disabled = true;
  try {
    if (state.editingAnnoId) {
      const target = state.annotations.find((item) => item.id === state.editingAnnoId);
      if (target) target.comment = comment;
    } else {
      let framePath: string | undefined;
      let thumbDataUrl: string | undefined;
      if (file.kind === 'video' && els.attachFrameCheck.checked && state.modalCaptureDataUrl) {
        // 抽屉仅保留轻量 320px JPEG 缩略图，高清 PNG 落盘后由 closeAnnotationModal 立即释放
        thumbDataUrl = state.modalThumbDataUrl || undefined;
        try {
          const saved = await app.callServerTool({
            name: 'app_save_frame',
            arguments: {
              imageBase64: state.modalCaptureDataUrl,
              fileName: file.name,
              timeSec: state.modalTimeSec,
            },
          });
          const sc = (saved.structuredContent ?? {}) as { framePath?: string };
          if (sc.framePath) framePath = sc.framePath;
        } catch (err) {
          console.error('[local-media-preview] 保存截帧失败，继续保存文字批注:', err);
        }
      }

      state.annotations.push({
        id: `anno-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        filePath: file.path,
        fileName: file.name,
        kind: file.kind,
        timeSec: state.modalTimeSec,
        frameNum: state.modalFrameNum,
        comment,
        framePath,
        thumbDataUrl,
        createdAt: Date.now(),
      });
    }

    closeAnnotationModal();
    renderAnnotationsUI();
    els.annoDrawer.classList.remove('hidden');
    els.drawerToggleBtn.classList.add('active');
    await syncPillsToHost();
    showOsd(state.editingAnnoId ? '批注已更新' : '已添加并同步批注');
  } finally {
    els.annoSubmitBtn.disabled = false;
  }
}

// ══ 媒体加载与切换 ══
function applyLoadedMedia(fileInfo: MediaFileInfo | null, srcUrl: string): void {
  void videoProgress?.save();
  // 同一面板重新打开当前视频时，服务端返回的快照可能早于最后一次保存。
  if (videoProgress && fileInfo && els.videoPlayer.readyState >= 1 &&
      srcUrl === els.videoPlayer.src && state.currentFile?.size === fileInfo.size &&
      state.currentFile?.mtimeMs === fileInfo.mtimeMs) {
    fileInfo.resumeTimeSec = els.videoPlayer.ended ? 0 : els.videoPlayer.currentTime;
  }
  videoProgress = null;
  revokeActiveBlob();
  state.currentFile = fileInfo;

  // 暂停两个元素并停止频谱空转
  els.videoPlayer.pause();
  els.audioPlayer.pause();
  stopSpectrumLoop();

  if (!fileInfo || !srcUrl) {
    els.videoPlayer.classList.add('hidden');
    els.videoPlayer.removeAttribute('src');
    els.audioPlayer.classList.add('hidden');
    els.audioPlayer.removeAttribute('src');
    els.audioStage.classList.add('hidden');
    els.stageQuickBar.classList.add('hidden');
    els.emptyCard.classList.remove('hidden');
    els.openExternalBtn.disabled = true;
    els.openWithBtn.disabled = true;
    els.openExternalBtn.title = '用系统默认应用打开';
    els.prevFrameBtn.disabled = true;
    els.nextFrameBtn.disabled = true;
    els.captureBtn.disabled = true;
    els.pipBtn.disabled = true;
    els.fallbackReadBtn.classList.toggle('hidden', !(state.mode === 'file_viewer' && state.incomingUri));
    updateKindAndSpecs();
    renderAudioControls();
    renderAnnotationsUI();
    updateTimeAndProgress();
    return;
  }

  const isAudio = fileInfo.kind === 'audio';
  els.emptyCard.classList.add('hidden');
  els.emptyError.textContent = '';
  els.openExternalBtn.disabled = false;
  els.openWithBtn.disabled = false;
  const cachedApps = state.openWithCache.get(fileInfo.ext.toLowerCase());
  els.openExternalBtn.title = cachedApps?.defaultApp?.name
    ? `用默认应用打开 (${cachedApps.defaultApp.name})`
    : '用系统默认应用打开';
  els.prevFrameBtn.disabled = isAudio;
  els.nextFrameBtn.disabled = isAudio;
  els.captureBtn.disabled = isAudio;
  els.pipBtn.disabled = isAudio;

  els.videoPlayer.classList.toggle('hidden', isAudio);
  els.stageQuickBar.classList.toggle('hidden', isAudio);
  els.audioStage.classList.toggle('hidden', !isAudio);
  els.audioPlayer.classList.add('hidden');

  const target = isAudio ? els.audioPlayer : els.videoPlayer;
  const other = isAudio ? els.videoPlayer : els.audioPlayer;
  other.removeAttribute('src');
  if (!isAudio && fileInfo.resumeTimeSec !== undefined) {
    videoProgress = new VideoProgressTracker(els.videoPlayer, srcUrl, fileInfo);
  }
  target.src = srcUrl;
  target.load();

  applyAudioPrefToPlayers(state.audioPref);
  updateKindAndSpecs();
  renderAnnotationsUI();
  updatePlayPauseUI();
  updateTimeAndProgress();

  if (isAudio) {
    drawStaticSpectrum();
  } else {
    stopSpectrumLoop();
  }
}

function applyToolResult(data: ToolStructuredResult): void {
  if (data.mode) state.mode = data.mode;
  if (data.mediaOrigin) state.mediaOrigin = data.mediaOrigin;
  if (data.token) state.token = data.token;
  if (data.debugLogPath) state.debugLogPath = data.debugLogPath;
  if (data.incomingFile) {
    state.incomingName = data.incomingFile.name || '';
    state.incomingUri = data.incomingFile.resourceUri || '';
  }
  state.resolvedStrategy = data.resolution?.strategy || 'none';
  state.candidates = Array.isArray(data.resolution?.candidates) ? data.resolution!.candidates! : [];
  state.siblings = Array.isArray(data.siblings) ? data.siblings : [];
  state.mediaMeta = data.mediaMeta ?? null;
  state.projectInfo = data.projectInfo ?? null;
  if (data.audioScope) state.audioScope = data.audioScope;
  if (data.projectPrefs) state.projectPrefs = data.projectPrefs;
  if (data.audioPref) state.audioPref = data.audioPref;

  updateCandidateSelector();

  if (data.currentFile && data.streamUrl) {
    const fullUrl = buildStreamFullUrl(state.mediaOrigin, data.streamUrl, state.token, data.currentFile.mtimeMs);
    applyLoadedMedia(data.currentFile, fullUrl);
  } else {
    applyLoadedMedia(null, '');
    if (data.error) {
      els.emptyError.textContent = data.error;
    } else if (state.mode === 'file_viewer') {
      els.emptyTitle.textContent = `未自动定位到：${state.incomingName || '媒体文件'}`;
      els.emptyDesc.textContent = '宿主只传递了虚拟 URI，且文件可能位于未索引目录。请粘贴本地绝对路径，或对 <50MB 小文件尝试直接读取。';
    }
  }
  renderSiblingNav();
}

async function openMediaByPath(filePath: string, options: { autoPlay?: boolean } = {}): Promise<void> {
  const trimmed = filePath.trim();
  if (!trimmed) return;
  els.emptyLoadBtn.disabled = true;
  els.popLoadBtn.disabled = true;
  els.emptyError.textContent = '';
  try {
    const res = await app.callServerTool({
      name: 'app_open_media',
      arguments: { filePath: trimmed },
    });
    if (res.isError) {
      const msg = res.content?.find((c) => c.type === 'text')?.text || '打开失败';
      els.emptyError.textContent = msg;
      showOsd(msg);
      return;
    }
    const sc = (res.structuredContent ?? {}) as {
      mediaOrigin?: string;
      token?: string;
      fileInfo?: MediaFileInfo;
      mediaMeta?: MediaMetadata | null;
      projectInfo?: ProjectInfo | null;
      audioPref?: AudioPref;
      audioScope?: 'project' | 'global';
      projectPrefs?: Record<string, ProjectAudioPref>;
      siblings?: SiblingMediaItem[];
      streamUrl?: string;
    };
    if (sc.mediaOrigin) state.mediaOrigin = sc.mediaOrigin;
    if (sc.token) state.token = sc.token;
    state.mediaMeta = sc.mediaMeta ?? null;
    state.projectInfo = sc.projectInfo ?? null;
    if (sc.audioScope) state.audioScope = sc.audioScope;
    if (sc.projectPrefs) state.projectPrefs = sc.projectPrefs;
    if (sc.audioPref) state.audioPref = sc.audioPref;
    if (Array.isArray(sc.siblings)) state.siblings = sc.siblings;
    state.resolvedStrategy = 'manual';
    closeAllPopovers();
    if (sc.fileInfo && sc.streamUrl) {
      applyLoadedMedia(
        sc.fileInfo,
        buildStreamFullUrl(state.mediaOrigin, sc.streamUrl, state.token, sc.fileInfo.mtimeMs)
      );
      if (options.autoPlay) {
        const media = getActiveMedia();
        if (sc.fileInfo.kind === 'audio') ensureAudioAnalyser();
        void media.play().catch((err) => {
          showOsd(err instanceof Error ? err.message : '播放失败');
        });
      }
    }
    renderSiblingNav();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    els.emptyError.textContent = msg;
    showOsd(msg);
  } finally {
    els.emptyLoadBtn.disabled = false;
    els.popLoadBtn.disabled = false;
  }
}

/** 仅在用户主动点击时尝试直接读取 <50MB 小文件（绝不自动触发） */
async function tryFallbackReadSmallFile(): Promise<void> {
  if (!state.incomingUri) return;
  els.fallbackReadBtn.disabled = true;
  els.emptyError.textContent = '';
  try {
    const res = await app.readServerResource({ uri: state.incomingUri });
    const first = res.contents?.[0];
    if (!first) throw new Error('宿主未返回文件内容');

    let bytes: Uint8Array;
    let mime = first.mimeType || 'video/mp4';
    if ('blob' in first && typeof first.blob === 'string') {
      const estimated = Math.floor((first.blob.length * 3) / 4);
      if (estimated > MAX_FALLBACK_READ_BYTES) {
        throw new Error('文件超过 50MB 安全上限，请粘贴本地绝对路径走 HTTP Range 播放');
      }
      const bin = atob(first.blob);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    } else {
      throw new Error('不支持的二进制内容格式');
    }
    if (bytes.byteLength > MAX_FALLBACK_READ_BYTES) {
      throw new Error('文件超过 50MB 安全上限，请粘贴本地绝对路径走 HTTP Range 播放');
    }

    const name = state.incomingName || 'media.mp4';
    const isAudio = /\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i.test(name);
    // 将宿主返回的空 MIME、application/octet-stream 或 Chromium 兼容性差的 MIME 按扩展名规范化
    const fallbackMimeMap: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.mov': 'video/mp4',
      '.webm': 'video/webm',
      '.mkv': 'video/x-matroska',
      '.ogv': 'video/ogg',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
      '.flac': 'audio/flac',
      '.ogg': 'audio/ogg',
      '.opus': 'audio/ogg',
    };
    if (
      !mime ||
      mime === 'application/octet-stream' ||
      mime === 'video/quicktime' ||
      mime === 'audio/opus'
    ) {
      const extMatch = /\.([a-z0-9]+)$/i.exec(name);
      const extKey = extMatch ? `.${extMatch[1].toLowerCase()}` : '';
      mime = fallbackMimeMap[extKey] ?? (mime === 'video/quicktime' ? 'video/mp4' : mime === 'audio/opus' ? 'audio/ogg' : 'video/mp4');
    }
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mime }));
    applyLoadedMedia(
      {
        fileId: 'inline-fallback',
        path: name,
        name,
        ext: '',
        kind: isAudio ? 'audio' : 'video',
        contentType: mime,
        size: bytes.byteLength,
        mtimeMs: Date.now(),
        streamUrl: '',
      },
      blobUrl
    );
    state.activeBlobUrl = blobUrl;
    showOsd('已通过小文件兜底加载');
  } catch (err) {
    els.emptyError.textContent = err instanceof Error ? err.message : String(err);
  } finally {
    els.fallbackReadBtn.disabled = false;
  }
}

// ══ 播控操作 ══
function togglePlayPause(): void {
  if (!state.currentFile) return;
  const media = getActiveMedia();
  if (state.currentFile.kind === 'audio') ensureAudioAnalyser();
  if (media.paused || media.ended) {
    void media.play().catch((err) => {
      showOsd(err instanceof Error ? err.message : '播放失败');
    });
    showOsd('▶ 播放');
  } else {
    media.pause();
    showOsd('❚❚ 暂停');
  }
}

function seekRelative(deltaSec: number): void {
  if (!state.currentFile) return;
  const media = getActiveMedia();
  const dur = getSafeDuration(media);
  const next = Math.max(0, Math.min(dur || Infinity, media.currentTime + deltaSec));
  media.currentTime = next;
  updateTimeAndProgress();
  showOsd(`${deltaSec > 0 ? '+' : ''}${deltaSec}s`);
}

function stepFrame(dir: -1 | 1): void {
  if (!state.currentFile || state.currentFile.kind !== 'video') return;
  const media = els.videoPlayer;
  media.pause();
  const fps = getEffectiveFps();
  const dur = getSafeDuration(media);
  const delta = dir * (1 / fps) + (dir > 0 ? 0.0005 : -0.0005);
  media.currentTime = Math.max(0, Math.min(dur || Infinity, media.currentTime + delta));
  updateTimeAndProgress();
  const frame = Math.floor(media.currentTime * fps);
  showOsd(`${dir > 0 ? '下一帧' : '上一帧'} #${frame}`);
}

function toggleMute(): void {
  if (!hasAudioTrack()) {
    showOsd('当前文件无音轨');
    return;
  }
  const nextMuted = !state.audioPref.muted;
  for (const el of [els.videoPlayer, els.audioPlayer]) el.muted = nextMuted;
  scheduleSaveAudioPref({ muted: nextMuted });
  showOsd(nextMuted ? '🔇 已静音' : `🔊 ${Math.round(state.audioPref.volume * 100)}%`);
}

function adjustVolume(delta: number): void {
  if (!hasAudioTrack()) return;
  const nextVol = Math.round(Math.min(1, Math.max(0, state.audioPref.volume + delta)) * 100) / 100;
  for (const el of [els.videoPlayer, els.audioPlayer]) {
    el.volume = nextVol;
    if (nextVol > 0 && el.muted) el.muted = false;
  }
  scheduleSaveAudioPref({ volume: nextVol, muted: nextVol === 0 });
  showOsd(`音量 ${Math.round(nextVol * 100)}%`);
}

function toggleFullscreen(): void {
  if (document.fullscreenElement) {
    void document.exitFullscreen();
  } else {
    void els.stage.requestFullscreen?.().catch(() => {});
  }
}

function togglePip(): void {
  if (state.currentFile?.kind !== 'video') return;
  if (document.pictureInPictureElement) {
    void document.exitPictureInPicture();
  } else {
    void els.videoPlayer.requestPictureInPicture?.().catch(() => {
      showOsd('当前环境不支持画中画');
    });
  }
}

function bumpIdleTimer(): void {
  els.stage.classList.remove('idle-playing');
  if (idleTimer) clearTimeout(idleTimer);
  const media = getActiveMedia();
  if (!media.paused && state.currentFile?.kind === 'video') {
    idleTimer = setTimeout(() => {
      if (!els.videoPlayer.paused) {
        els.stage.classList.add('idle-playing');
      }
    }, 2500);
  }
}

// ══ 注册 MCP App 生命周期（必须先注册再 connect） ══
app.ontoolinput = ({ arguments: args }) => {
  const input = args as { file?: { name?: string; resourceUri?: string }; filePath?: string } | undefined;
  if (input?.file?.name || input?.file?.resourceUri) {
    state.incomingName = input.file.name || '';
    state.incomingUri = input.file.resourceUri || '';
    els.fileName.textContent = state.incomingName || '正在定位...';
    els.specPill.textContent = '定位中';
  } else if (input?.filePath) {
    els.fileName.textContent = input.filePath.split('/').pop() || '正在加载...';
    els.specPill.textContent = '加载中';
  }
};

app.ontoolresult = (result) => {
  if (result.isError) {
    const msg = result.content?.find((c) => c.type === 'text')?.text || '工具调用错误';
    els.emptyError.textContent = msg;
    els.specPill.textContent = '失败';
    els.specPill.className = 'spec-pill err';
    return;
  }
  applyToolResult((result.structuredContent ?? {}) as ToolStructuredResult);
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

app.onteardown = async () => {
  await videoProgress?.save();
  return {};
};

function flushVideoProgress(): void {
  void videoProgress?.save();
}

window.addEventListener('pagehide', flushVideoProgress);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushVideoProgress();
});

// ══ 绑定媒体事件 ══
els.videoPlayer.addEventListener('loadedmetadata', () => {
  const restored = videoProgress?.restore();
  if (restored) showOsd(`已回到上次播放位置 ${formatTime(restored)}`);
});
els.videoPlayer.addEventListener('timeupdate', () => {
  if (!state.isDraggingTimeline) void videoProgress?.save(false);
});
els.videoPlayer.addEventListener('seeked', () => {
  if (!state.isDraggingTimeline) flushVideoProgress();
});
els.videoPlayer.addEventListener('pause', flushVideoProgress);
els.videoPlayer.addEventListener('ended', flushVideoProgress);

for (const media of [els.videoPlayer, els.audioPlayer]) {
  media.addEventListener('loadedmetadata', () => {
    updateTimeAndProgress();
    renderTimelineMarkers();
    renderAudioControls();
  });
  media.addEventListener('timeupdate', updateTimeAndProgress);
  media.addEventListener('progress', updateTimeAndProgress);
  media.addEventListener('play', () => {
    updatePlayPauseUI();
    bumpIdleTimer();
    if (media === els.audioPlayer) {
      startSpectrumLoop();
    }
  });
  media.addEventListener('pause', () => {
    updatePlayPauseUI();
    if (media === els.audioPlayer) {
      stopSpectrumLoop();
    }
  });
  media.addEventListener('ended', () => {
    updatePlayPauseUI();
    if (media === els.audioPlayer) {
      stopSpectrumLoop();
    }
  });
  media.addEventListener('error', () => {
    const code = media.error?.code;
    els.specPill.textContent = `错误 ${String(code ?? '')}`;
    els.specPill.className = 'spec-pill err';
    showOsd(`媒体加载错误 (code=${String(code ?? 'none')})`);
  });
}

// 视频画布交互
els.videoPlayer.addEventListener('click', togglePlayPause);
els.videoPlayer.addEventListener('dblclick', toggleFullscreen);
els.stage.addEventListener('mousemove', bumpIdleTimer);

// 时间轴拖动与悬停气泡
function ratioFromPointer(clientX: number): number {
  const rect = els.timelineWrap.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
}

els.timelineWrap.addEventListener('pointerdown', (e) => {
  if (!state.currentFile) return;
  state.isDraggingTimeline = true;
  els.timelineWrap.classList.add('dragging');
  els.timelineWrap.setPointerCapture(e.pointerId);
  const ratio = ratioFromPointer(e.clientX);
  const dur = getSafeDuration(getActiveMedia());
  els.timelinePlayed.style.width = `${ratio * 100}%`;
  els.timelineThumb.style.left = `${ratio * 100}%`;
  if (dur > 0) getActiveMedia().currentTime = ratio * dur;
});

els.timelineWrap.addEventListener('pointermove', (e) => {
  const ratio = ratioFromPointer(e.clientX);
  const dur = getSafeDuration(getActiveMedia());
  if (dur > 0) {
    const hoverTime = ratio * dur;
    const hitAnno = getCurrentFileAnnotations().find(
      (a) => Math.abs(a.timeSec - hoverTime) <= Math.max(1, dur * 0.015)
    );
    els.timelineTooltip.textContent = hitAnno
      ? `${formatTime(hoverTime, true)} · ${hitAnno.comment}`
      : formatTime(hoverTime, true);
    els.timelineTooltip.style.left = `${Math.min(96, Math.max(4, ratio * 100))}%`;
    els.timelineTooltip.classList.add('show');
  }
  if (state.isDraggingTimeline && dur > 0) {
    els.timelinePlayed.style.width = `${ratio * 100}%`;
    els.timelineThumb.style.left = `${ratio * 100}%`;
    getActiveMedia().currentTime = ratio * dur;
    updateTimeAndProgress();
  }
});

els.timelineWrap.addEventListener('pointerup', (e) => {
  if (!state.isDraggingTimeline) return;
  state.isDraggingTimeline = false;
  els.timelineWrap.classList.remove('dragging');
  els.timelineWrap.releasePointerCapture(e.pointerId);
  flushVideoProgress();
  updateTimeAndProgress();
});

els.timelineWrap.addEventListener('pointerleave', () => {
  els.timelineTooltip.classList.remove('show');
});

// 顶栏与控件绑定
els.candidateSelect.addEventListener('change', () => {
  if (els.candidateSelect.value) void openMediaByPath(els.candidateSelect.value);
});
els.prevSiblingBtn.addEventListener('click', () => {
  void switchSibling(-1);
});
els.nextSiblingBtn.addEventListener('click', () => {
  void switchSibling(1);
});

els.drawerToggleBtn.addEventListener('click', () => {
  const willOpen = els.annoDrawer.classList.contains('hidden');
  els.annoDrawer.classList.toggle('hidden', !willOpen);
  els.drawerToggleBtn.classList.toggle('active', willOpen);
});
els.closeDrawerBtn.addEventListener('click', () => {
  els.annoDrawer.classList.add('hidden');
  els.drawerToggleBtn.classList.remove('active');
});

els.openPopoverBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  els.popPathInput.value = state.currentFile?.path || '';
  togglePopover(els.openPopover, els.openPopoverBtn, els.openPopoverBtn, false);
  setTimeout(() => els.popPathInput.focus(), 20);
});
els.popLoadBtn.addEventListener('click', () => void openMediaByPath(els.popPathInput.value));
els.popPathInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') void openMediaByPath(els.popPathInput.value);
});

els.emptyLoadBtn.addEventListener('click', () => void openMediaByPath(els.emptyPathInput.value));
els.emptyPathInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') void openMediaByPath(els.emptyPathInput.value);
});
els.fallbackReadBtn.addEventListener('click', () => void tryFallbackReadSmallFile());

els.infoPopoverBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  renderInfoPopover();
  togglePopover(els.infoPopover, els.infoPopoverBtn, els.infoPopoverBtn, false);
});

els.openExternalBtn.addEventListener('click', () => {
  void openExternalWith({});
});

els.openWithBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!state.currentFile) return;
  const wasOpen = !els.openWithPopover.classList.contains('hidden');
  togglePopover(els.openWithPopover, els.openWithBtn, els.openWithBtn, false);
  if (!wasOpen) {
    void ensureOpenWithLoaded(state.currentFile.path, state.currentFile.ext);
  }
});

els.revealInFinderBtn.addEventListener('click', () => {
  void openExternalWith({ reveal: true });
});

// 播控坞按钮
els.playPauseBtn.addEventListener('click', togglePlayPause);
els.seekBackBtn.addEventListener('click', () => seekRelative(-5));
els.seekFwdBtn.addEventListener('click', () => seekRelative(5));
els.prevFrameBtn.addEventListener('click', () => stepFrame(-1));
els.nextFrameBtn.addEventListener('click', () => stepFrame(1));
els.timecodeBtn.addEventListener('click', () => {
  state.preciseTimecode = !state.preciseTimecode;
  updateTimeAndProgress();
});

els.muteBtn.addEventListener('click', toggleMute);
els.volumeSlider.addEventListener('input', () => {
  if (!hasAudioTrack()) return;
  const vol = Number(els.volumeSlider.value);
  for (const el of [els.videoPlayer, els.audioPlayer]) {
    el.volume = vol;
    el.muted = vol === 0;
  }
  updateVolumeSliderFill(vol);
  scheduleSaveAudioPref({ volume: vol, muted: vol === 0 });
});

els.projectAudioPill.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!hasAudioTrack()) return;
  renderAudioPrefPopover();
  togglePopover(els.audioPrefPopover, els.projectAudioPill, undefined, true);
});
els.scopeProjectBtn.addEventListener('click', () => void persistAudioPrefNow({ scope: 'project' }));
els.scopeGlobalBtn.addEventListener('click', () => void persistAudioPrefNow({ scope: 'global' }));
els.popToggleMuteBtn.addEventListener('click', () => {
  toggleMute();
  renderAudioPrefPopover();
});

els.annotateBtn.addEventListener('click', () => openAnnotationModal());
els.quickAnnotateBtn.addEventListener('click', () => openAnnotationModal());
els.captureBtn.addEventListener('click', () => void copyCurrentFrame());
els.quickCaptureBtn.addEventListener('click', () => void copyCurrentFrame());

els.loopBtn.addEventListener('click', () => {
  const next = !els.videoPlayer.loop;
  els.videoPlayer.loop = next;
  els.audioPlayer.loop = next;
  els.loopBtn.classList.toggle('active', next);
  showOsd(next ? '循环播放已开启' : '循环播放已关闭');
});

els.rateBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  togglePopover(els.ratePopover, els.rateBtn, els.rateBtn, true);
});
for (const opt of els.rateOptions) {
  opt.addEventListener('click', () => {
    const rate = Number(opt.dataset.rate);
    if (!Number.isFinite(rate) || rate <= 0) return;
    for (const el of [els.videoPlayer, els.audioPlayer]) el.playbackRate = rate;
    scheduleSaveAudioPref({ playbackRate: rate });
    closeAllPopovers();
    showOsd(`倍速 ${rate}x`);
  });
}

els.pipBtn.addEventListener('click', togglePip);
els.fullscreenBtn.addEventListener('click', toggleFullscreen);

// 批注弹窗与抽屉按钮
els.annoCancelBtn.addEventListener('click', closeAnnotationModal);
els.annoSubmitBtn.addEventListener('click', () => void submitAnnotationModal());
els.annoModalInput.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitAnnotationModal();
  }
});
els.annoModalBackdrop.addEventListener('click', (e) => {
  if (e.target === els.annoModalBackdrop) closeAnnotationModal();
});

els.copyMarkdownBtn.addEventListener('click', async () => {
  const items = getCurrentFileAnnotations();
  if (items.length === 0) return;
  try {
    await navigator.clipboard.writeText(formatAnnotationsMarkdown(items));
    showOsd('已复制 Markdown');
  } catch {
    showOsd('剪贴板受限');
  }
});

els.clearAnnosBtn.addEventListener('click', () => {
  const path = state.currentFile?.path;
  if (!path) return;
  state.annotations = state.annotations.filter((a) => a.filePath !== path);
  renderAnnotationsUI();
  void syncPillsToHost();
  showOsd('已清空当前文件批注');
});

els.sendToAgyBtn.addEventListener('click', async () => {
  const items = getCurrentFileAnnotations();
  if (items.length === 0 || !state.hostCaps.message) return;
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: formatAnnotationsMarkdown(items) }],
    });
    showOsd('已发送给 AGY');
  } catch (err) {
    showOsd(err instanceof Error ? err.message : '发送失败');
  }
});

// 点击空白处收起 Popover
document.addEventListener('click', (e) => {
  const target = e.target as Node;
  if (
    !els.openPopover.contains(target) &&
    !els.openWithPopover.contains(target) &&
    !els.infoPopover.contains(target) &&
    !els.audioPrefPopover.contains(target) &&
    !els.ratePopover.contains(target) &&
    !els.openPopoverBtn.contains(target) &&
    !els.openWithBtn.contains(target) &&
    !els.infoPopoverBtn.contains(target) &&
    !els.projectAudioPill.contains(target) &&
    !els.rateBtn.contains(target)
  ) {
    closeAllPopovers();
  }
});

// 全局快捷键（输入框聚焦时自动屏蔽）
document.addEventListener('keydown', (e) => {
  const active = document.activeElement;
  const isTyping =
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement ||
    (active instanceof HTMLElement && active.isContentEditable);

  if (e.key === 'Escape') {
    if (!els.annoModalBackdrop.classList.contains('hidden')) {
      closeAnnotationModal();
    } else if (
      !els.openPopover.classList.contains('hidden') ||
      !els.openWithPopover.classList.contains('hidden') ||
      !els.infoPopover.classList.contains('hidden') ||
      !els.audioPrefPopover.classList.contains('hidden') ||
      !els.ratePopover.classList.contains('hidden')
    ) {
      closeAllPopovers();
    } else if (!els.annoDrawer.classList.contains('hidden')) {
      els.annoDrawer.classList.add('hidden');
      els.drawerToggleBtn.classList.remove('active');
    }
    return;
  }

  if (isTyping || e.metaKey || e.ctrlKey || e.altKey) return;

  switch (e.key) {
    case ' ':
    case 'k':
    case 'K':
      e.preventDefault();
      togglePlayPause();
      break;
    case 'ArrowLeft':
      e.preventDefault();
      seekRelative(-5);
      break;
    case 'ArrowRight':
      e.preventDefault();
      seekRelative(5);
      break;
    case ',':
      e.preventDefault();
      stepFrame(-1);
      break;
    case '.':
      e.preventDefault();
      stepFrame(1);
      break;
    case 'm':
    case 'M':
      e.preventDefault();
      toggleMute();
      break;
    case 'ArrowUp':
      e.preventDefault();
      adjustVolume(0.05);
      break;
    case 'ArrowDown':
      e.preventDefault();
      adjustVolume(-0.05);
      break;
    case 'c':
    case 'C':
      e.preventDefault();
      openAnnotationModal();
      break;
    case 's':
    case 'S':
      e.preventDefault();
      void copyCurrentFrame();
      break;
    case 'l':
    case 'L':
      e.preventDefault();
      els.loopBtn.click();
      break;
    case 'p':
    case 'P':
      e.preventDefault();
      togglePip();
      break;
    case 'f':
    case 'F':
      e.preventDefault();
      toggleFullscreen();
      break;
    case '[':
      e.preventDefault();
      void switchSibling(-1);
      break;
    case ']':
      e.preventDefault();
      void switchSibling(1);
      break;
    default:
      break;
  }
});

// ══ 建立连接 ══
await app.connect();
const ctx = app.getHostContext();
if (ctx?.theme) applyDocumentTheme(ctx.theme);
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

const caps = app.getHostCapabilities();
state.hostCaps.message = Boolean(caps?.message);
state.hostCaps.updateModelContext = Boolean(caps?.updateModelContext);
els.sendToAgyBtn.classList.toggle('hidden', !state.hostCaps.message);
