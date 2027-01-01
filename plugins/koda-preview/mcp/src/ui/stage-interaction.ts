/**
 * 舞台点击交互与批注纯逻辑模块（零全局 DOM 强依赖，便于单元测试）
 * - 屏幕坐标 → 工程逻辑画布像素/百分比坐标换算
 * - 按时间码反查当前命中画面、字幕、特效与音频 Clip
 * - 右键菜单视口边界自适应定位
 * - 批注与当前帧上下文结构化 Markdown 格式化
 */

import type { KodaClip, KodaProjectSummary, KodaTimelineData, KodaTrack } from '../types.ts';
import { formatTimecode, isClipActiveAt } from './timeline-math.ts';

export interface CanvasPoint {
  /** 工程逻辑分辨率下的像素坐标 */
  xPx: number;
  yPx: number;
  /** 百分比坐标（0–100，保留一位小数） */
  xPct: number;
  yPct: number;
}

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ActiveClipRef {
  track: KodaTrack;
  clip: KodaClip;
}

export interface ActiveCaptionRef extends ActiveClipRef {
  text: string;
}

export interface ActiveFrameContext {
  timeSec: number;
  fps: number;
  visual: ActiveClipRef | null;
  caption: ActiveCaptionRef | null;
  effects: ActiveClipRef[];
  audios: ActiveClipRef[];
}

export interface StageAnnotation {
  id: string;
  index: number;
  projectKey: string;
  projectName: string;
  projectPath: string;
  timelineHref: string;
  timelineName: string;
  timeSec: number;
  fps: number;
  xPx: number;
  yPx: number;
  xPct: number;
  yPct: number;
  comment: string;
  framePath: string;
  visualClipId: string | null;
  visualLabel: string | null;
  visualSrc: string | null;
  captionClipId: string | null;
  captionText: string | null;
}

/** 将鼠标视口坐标换算为工程逻辑画布像素与百分比坐标 */
export function clientToCanvasPoint(
  clientX: number,
  clientY: number,
  rect: RectLike,
  compW: number,
  compH: number
): CanvasPoint {
  const safeW = compW > 0 ? compW : 1920;
  const safeH = compH > 0 ? compH : 1080;
  if (!rect || rect.width <= 0 || rect.height <= 0) {
    return { xPx: 0, yPx: 0, xPct: 0, yPct: 0 };
  }
  const rx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const ry = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
  return {
    xPx: Math.round(rx * safeW),
    yPx: Math.round(ry * safeH),
    xPct: Math.round(rx * 1000) / 10,
    yPct: Math.round(ry * 1000) / 10,
  };
}

/** 按轨道叠层顺序（索引 0 在最顶层）反查当前时间码命中的所有活跃片段 */
export function inspectActiveClipsAt(
  timeline: KodaTimelineData,
  timeSec: number,
  isTrackHidden?: (trackId: string) => boolean
): ActiveFrameContext {
  const clamped = Math.max(0, Math.min(timeline.duration, timeSec));
  let visual: ActiveClipRef | null = null;
  let caption: ActiveCaptionRef | null = null;
  const effects: ActiveClipRef[] = [];
  const audios: ActiveClipRef[] = [];

  for (const track of timeline.tracks) {
    const hidden = isTrackHidden ? isTrackHidden(track.id) : track.hidden;
    if (hidden) continue;

    for (const clip of track.clips) {
      if (clip.disabled) continue;
      if (!isClipActiveAt(clip, clamped, timeline.duration)) continue;

      if (clip.kind === 'video' || clip.kind === 'image') {
        if (!visual) visual = { track, clip };
        if (clip.kind === 'video' && !clip.muted) {
          audios.push({ track, clip });
        }
      } else if (clip.kind === 'audio') {
        audios.push({ track, clip });
      } else if (clip.kind === 'component') {
        const srcLow = (clip.compositionSrc ?? '').toLowerCase();
        if (srcLow.includes('flova-caption')) {
          if (!caption) {
            const rawText = clip.variables?.text;
            const text = typeof rawText === 'string' ? rawText : rawText != null ? String(rawText) : '';
            caption = { track, clip, text };
          }
        } else {
          effects.push({ track, clip });
        }
      }
    }
  }

  return {
    timeSec: clamped,
    fps: timeline.fps,
    visual,
    caption,
    effects,
    audios,
  };
}

/** 计算右键菜单在视口内安全展开位置（超出右边或底边时自动翻转并钳制） */
export function computeMenuPosition(
  clientX: number,
  clientY: number,
  menuW: number,
  menuH: number,
  viewW: number,
  viewH: number,
  margin = 8
): { left: number; top: number } {
  let left = clientX;
  let top = clientY;

  if (left + menuW + margin > viewW) {
    left = clientX - menuW;
  }
  if (top + menuH + margin > viewH) {
    top = clientY - menuH;
  }

  const maxLeft = Math.max(margin, viewW - menuW - margin);
  const maxTop = Math.max(margin, viewH - menuH - margin);
  left = Math.max(margin, Math.min(maxLeft, left));
  top = Math.max(margin, Math.min(maxTop, top));

  return { left: Math.round(left), top: Math.round(top) };
}

/** 格式化「复制当前帧上下文」精简文本 */
export function formatFrameContextText(
  project: KodaProjectSummary,
  timeline: KodaTimelineData,
  ctx: ActiveFrameContext,
  point?: CanvasPoint
): string {
  const tc = formatTimecode(ctx.timeSec, ctx.fps);
  const lines = [
    `Koda 帧上下文 · ${project.displayName} / ${timeline.name}`,
    `- 工程: \`${project.rootPath}\``,
    `- 时间线: \`${timeline.href}\``,
    `- 时间码: ${tc} (${ctx.timeSec.toFixed(2)}s)`,
  ];
  if (point) {
    lines.push(
      `- 坐标: (${point.xPx}, ${point.yPx}) / (${point.xPct.toFixed(1)}%, ${point.yPct.toFixed(1)}%)`
    );
  }
  if (ctx.visual) {
    const src = ctx.visual.clip.src ? ` · ${ctx.visual.clip.src}` : '';
    lines.push(`- 画面片段: \`${ctx.visual.clip.id}\` (${ctx.visual.clip.label}${src})`);
  }
  if (ctx.caption) {
    const capPreview = ctx.caption.text ? ` · "${ctx.caption.text.replace(/\s+/g, ' ').trim()}"` : '';
    lines.push(`- 字幕片段: \`${ctx.caption.clip.id}\`${capPreview}`);
  }
  if (ctx.effects.length > 0) {
    lines.push(`- 特效/组件: ${ctx.effects.map((e) => `\`${e.clip.id}\``).join(', ')}`);
  }
  return lines.join('\n');
}

/** 格式化单条批注为结构化 Markdown 块 */
export function formatAnnotationBlock(item: StageAnnotation): string {
  const tc = formatTimecode(item.timeSec, item.fps);
  const lines = [
    `### Koda 画面批注 #${item.index}`,
    `- 工程: ${item.projectName} (\`${item.projectPath}\`)`,
    `- 时间线: ${item.timelineName} (\`${item.timelineHref}\`)`,
    `- 时间码: ${tc} (${item.timeSec.toFixed(2)}s)`,
    `- 坐标: (${item.xPx}, ${item.yPx}) / (${item.xPct.toFixed(1)}%, ${item.yPct.toFixed(1)}%)`,
  ];
  if (item.visualClipId) {
    const detail = [item.visualLabel, item.visualSrc].filter(Boolean).join(' · ');
    lines.push(`- 画面片段: \`${item.visualClipId}\`${detail ? ` (${detail})` : ''}`);
  }
  if (item.captionClipId) {
    const preview = item.captionText ? ` · "${item.captionText.replace(/\s+/g, ' ').trim()}"` : '';
    lines.push(`- 字幕片段: \`${item.captionClipId}\`${preview}`);
  }
  if (item.framePath) {
    lines.push(`- 截帧: \`${item.framePath}\``);
  }
  lines.push(`- 修改意见: ${item.comment}`);
  return lines.join('\n');
}

/** 格式化全部批注为可直接发给 Agent 的 Markdown 文档 */
export function formatAllAnnotationsMarkdown(items: StageAnnotation[]): string {
  if (items.length === 0) return '';
  return items.map((item) => formatAnnotationBlock(item)).join('\n\n');
}
