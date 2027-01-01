/**
 * 时间线纯函数几何与时间计算模块
 * - 所有时间单位均为秒，像素单位均为 CSS px
 * - 无 DOM 依赖，便于单元测试直接验证
 */

import type { KodaClip, KodaTimelineData } from '../types.ts';

/** 左侧固定轨道头宽度（px） */
export const TRACK_HEADER_WIDTH = 112;

/** 默认最小像素每秒（确保极长工程也有可用操作密度） */
export const MIN_PX_PER_SEC = 0.5;

/** 最大像素每秒（支持逐帧级精细查看） */
export const MAX_PX_PER_SEC = 180;

/** 窄片段隐藏文字阈值（px） */
export const NARROW_CLIP_PX = 28;

/** 主刻度可选步长（秒） */
const MAJOR_STEP_CANDIDATES = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

export interface RulerTick {
  sec: number;
  x: number;
  major: boolean;
  label: string;
}

/** 格式化时间码 MM:SS:FF */
export function formatTimecode(sec: number, fps: number): string {
  const safeFps = Math.max(1, Math.round(Number.isFinite(fps) && fps > 0 ? fps : 30));
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalFrames = Math.floor(safe * safeFps + 1e-6);
  const ff = totalFrames % safeFps;
  const totalSeconds = Math.floor(totalFrames / safeFps);
  const ss = totalSeconds % 60;
  const mm = Math.floor(totalSeconds / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(mm)}:${pad(ss)}:${pad(ff)}`;
}

/** 格式化标尺短标签（MM:SS，若步长小于 1 秒则带小数） */
export function formatRulerLabel(sec: number, showDecimal: boolean): string {
  const safe = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const mm = Math.floor(safe / 60);
  const ss = Math.floor(safe % 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (showDecimal) {
    const tenths = Math.round((safe - Math.floor(safe)) * 10);
    if (tenths >= 10) {
      const next = Math.floor(safe) + 1;
      return `${pad(Math.floor(next / 60))}:${pad(next % 60)}.0`;
    }
    return `${pad(mm)}:${pad(ss)}.${tenths}`;
  }
  return `${pad(mm)}:${pad(ss)}`;
}

/** 计算适配全片可视区所需的 px/sec */
export function computeFitPxPerSec(duration: number, viewportLaneWidth: number): number {
  const safeDur = Math.max(0.1, Number.isFinite(duration) ? duration : 0.1);
  const safeWidth = Math.max(120, Number.isFinite(viewportLaneWidth) ? viewportLaneWidth : 120);
  return Math.max(MIN_PX_PER_SEC, safeWidth / safeDur);
}

/** 限制缩放 px/sec 在合法区间内 */
export function clampPxPerSec(pxPerSec: number, fitPxPerSec: number): number {
  const minPx = Math.max(MIN_PX_PER_SEC, fitPxPerSec * 0.9999);
  const maxPx = Math.max(minPx, MAX_PX_PER_SEC);
  if (!Number.isFinite(pxPerSec)) return minPx;
  return Math.max(minPx, Math.min(maxPx, pxPerSec));
}

/** 时间（秒）转轨道区横坐标（px） */
export function timeToX(sec: number, pxPerSec: number): number {
  const safeSec = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const safePx = Math.max(0, Number.isFinite(pxPerSec) ? pxPerSec : 0);
  return safeSec * safePx;
}

/** 轨道区横坐标（px）转时间（秒），并夹紧到 [0, duration] */
export function xToTime(x: number, pxPerSec: number, duration: number): number {
  const safeDur = Math.max(0, Number.isFinite(duration) ? duration : 0);
  const safePx = Math.max(0.0001, Number.isFinite(pxPerSec) ? pxPerSec : 1);
  const safeX = Number.isFinite(x) ? x : 0;
  return Math.max(0, Math.min(safeDur, safeX / safePx));
}

/**
 * 动态生成标尺主/次刻度
 * - 主刻度相邻间距保证 ≥ 72px，文字绝不重叠
 * - 主刻度之间自动生成 4 或 5 等分次刻度
 */
export function computeRulerTicks(
  duration: number,
  pxPerSec: number,
  minMajorSpacingPx = 72
): RulerTick[] {
  const safeDur = Math.max(0, Number.isFinite(duration) ? duration : 0);
  const safePx = Math.max(MIN_PX_PER_SEC, Number.isFinite(pxPerSec) ? pxPerSec : MIN_PX_PER_SEC);
  if (safeDur <= 0) return [];

  let majorStep = MAJOR_STEP_CANDIDATES[MAJOR_STEP_CANDIDATES.length - 1];
  for (const candidate of MAJOR_STEP_CANDIDATES) {
    if (candidate * safePx >= minMajorSpacingPx) {
      majorStep = candidate;
      break;
    }
  }

  // 次刻度细分：保证次刻度间距 ≥ 10px
  let subdivisions = majorStep === 0.5 || majorStep === 1 || majorStep === 15 || majorStep === 30 ? 5 : 4;
  if (majorStep === 2) subdivisions = 4;
  if (majorStep === 5) subdivisions = 5;
  if (majorStep === 10) subdivisions = 5;
  if (majorStep === 60 || majorStep === 120 || majorStep === 300 || majorStep === 600) subdivisions = 4;

  const minorStep = majorStep / subdivisions;
  const useMinor = minorStep * safePx >= 10;
  const step = useMinor ? minorStep : majorStep;
  const showDecimal = majorStep < 1;

  const ticks: RulerTick[] = [];
  const totalSteps = Math.floor((safeDur + 1e-6) / step);
  for (let i = 0; i <= totalSteps; i += 1) {
    const sec = Number((i * step).toFixed(4));
    if (sec > safeDur + 1e-4) break;
    const isMajor = useMinor ? i % subdivisions === 0 : true;
    ticks.push({
      sec,
      x: timeToX(sec, safePx),
      major: isMajor,
      label: isMajor ? formatRulerLabel(sec, showDecimal) : '',
    });
  }
  return ticks;
}

/** 缩放时计算保持锚点位置不动的新 scrollLeft */
export function computeZoomScrollLeft(params: {
  anchorTime: number;
  anchorOffsetPx: number;
  newPxPerSec: number;
  maxScrollLeft: number;
}): number {
  const { anchorTime, anchorOffsetPx, newPxPerSec, maxScrollLeft } = params;
  const target = timeToX(anchorTime, newPxPerSec) - anchorOffsetPx;
  const maxScroll = Math.max(0, Number.isFinite(maxScrollLeft) ? maxScrollLeft : 0);
  if (!Number.isFinite(target)) return 0;
  return Math.max(0, Math.min(maxScroll, target));
}

/**
 * 判断某个 Clip 在指定时间点是否处于激活态
 * - 常规区间为 [start, end)
 * - 处于片尾最后一帧时保留贴近片尾的最后一个片段，避免播到终点瞬间黑屏
 */
export function isClipActiveAt(
  clip: Pick<KodaClip, 'start' | 'end' | 'duration'>,
  timeSec: number,
  totalDuration: number
): boolean {
  if (clip.duration <= 0) return false;
  if (timeSec >= clip.start && timeSec < clip.end) return true;
  if (
    totalDuration > 0 &&
    timeSec >= totalDuration - 1e-4 &&
    clip.end >= totalDuration - 0.05 &&
    timeSec >= clip.start
  ) {
    return true;
  }
  return false;
}

/** 收集主画面切点列表（用于 [ / ] 上一镜 / 下一镜快速跳转） */
export function collectCutPoints(timeline: Pick<KodaTimelineData, 'tracks' | 'duration'>): number[] {
  const primaryVisualTrack =
    timeline.tracks.find(
      (t) => !t.hidden && t.clips.some((c) => !c.disabled && (c.kind === 'video' || c.kind === 'image'))
    ) ?? timeline.tracks.find((t) => t.clips.some((c) => !c.disabled && (c.kind === 'video' || c.kind === 'image')));

  const rawPoints: number[] = [0];
  const sourceTracks = primaryVisualTrack ? [primaryVisualTrack] : timeline.tracks;
  for (const track of sourceTracks) {
    for (const clip of track.clips) {
      if (clip.disabled) continue;
      if (clip.kind === 'video' || clip.kind === 'image') {
        rawPoints.push(clip.start);
        rawPoints.push(clip.end);
      }
    }
  }
  if (timeline.duration > 0) rawPoints.push(timeline.duration);

  const sorted = rawPoints
    .filter((n) => Number.isFinite(n) && n >= 0 && n <= timeline.duration + 1e-3)
    .sort((a, b) => a - b);

  // 去重（合并 0.02s 内的相邻切点）
  const dedup: number[] = [];
  for (const p of sorted) {
    const clamped = Math.min(timeline.duration, Math.max(0, p));
    if (dedup.length === 0 || clamped - dedup[dedup.length - 1] > 0.02) {
      dedup.push(clamped);
    }
  }
  return dedup;
}
