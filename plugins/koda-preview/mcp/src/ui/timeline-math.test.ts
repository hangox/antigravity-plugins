import { describe, expect, test } from 'bun:test';
import {
  collectCutPoints,
  computeFitPxPerSec,
  computeRulerTicks,
  computeZoomScrollLeft,
  formatRulerLabel,
  formatTimecode,
  isClipActiveAt,
  timeToX,
  xToTime,
} from './timeline-math.ts';

describe('timeline-math', () => {
  test('computeFitPxPerSec 与双向坐标换算', () => {
    const fit = computeFitPxPerSec(300, 900);
    expect(fit).toBe(3);
    expect(timeToX(100, fit)).toBe(300);
    expect(xToTime(300, fit, 300)).toBe(100);
    expect(xToTime(-50, fit, 300)).toBe(0);
    expect(xToTime(2000, fit, 300)).toBe(300);
  });

  test('computeFitPxPerSec 对超长工程保底 0.5 px/s', () => {
    expect(computeFitPxPerSec(10000, 500)).toBe(0.5);
  });

  test('computeRulerTicks 保证主刻度不重叠且含次刻度', () => {
    const ticks = computeRulerTicks(309.8, 3, 72);
    const majors = ticks.filter((t) => t.major);
    expect(majors.length).toBeGreaterThan(3);
    for (let i = 1; i < majors.length; i += 1) {
      expect(majors[i].x - majors[i - 1].x).toBeGreaterThanOrEqual(72 - 0.1);
    }
    expect(ticks.some((t) => !t.major)).toBe(true);
    expect(majors[0].label).toBe('00:00');
  });

  test('computeRulerTicks 在高缩放倍率下使用 0.5s 小数标签', () => {
    const ticks = computeRulerTicks(10, 160, 72);
    const majors = ticks.filter((t) => t.major);
    expect(majors[1].sec).toBe(0.5);
    expect(majors[1].label).toBe('00:00.5');
    expect(formatRulerLabel(65.5, true)).toBe('01:05.5');
  });

  test('computeZoomScrollLeft 围绕锚点平滑缩放并限制边界', () => {
    // 播放头在 100s，距可视区左侧 200px，新缩放 10px/s -> 1000 - 200 = 800
    expect(
      computeZoomScrollLeft({
        anchorTime: 100,
        anchorOffsetPx: 200,
        newPxPerSec: 10,
        maxScrollLeft: 1500,
      })
    ).toBe(800);

    // 边界 clamp
    expect(
      computeZoomScrollLeft({
        anchorTime: 1,
        anchorOffsetPx: 200,
        newPxPerSec: 10,
        maxScrollLeft: 1500,
      })
    ).toBe(0);
    expect(
      computeZoomScrollLeft({
        anchorTime: 300,
        anchorOffsetPx: 200,
        newPxPerSec: 10,
        maxScrollLeft: 1500,
      })
    ).toBe(1500);
  });

  test('isClipActiveAt 支持常规半开区间与片尾防黑屏', () => {
    const clip = { start: 10, end: 20, duration: 10 };
    expect(isClipActiveAt(clip, 9.99, 20)).toBe(false);
    expect(isClipActiveAt(clip, 10, 20)).toBe(true);
    expect(isClipActiveAt(clip, 19.99, 20)).toBe(true);
    // 片尾终点保留最后一帧
    expect(isClipActiveAt(clip, 20, 20)).toBe(true);
    // 非片尾片段在 end 处关闭
    expect(isClipActiveAt(clip, 20, 40)).toBe(false);
    // 零时长片段永远不激活
    expect(isClipActiveAt({ start: 5, end: 5, duration: 0 }, 5, 20)).toBe(false);
  });

  test('collectCutPoints 汇总并去重主画面切点', () => {
    const points = collectCutPoints({
      duration: 15,
      tracks: [
        {
          id: 'video-1',
          name: '主画面',
          index: 0,
          zIndex: 1,
          hidden: false,
          muted: false,
          locked: false,
          clips: [
            {
              id: 's1',
              tag: 'video',
              kind: 'video',
              src: '',
              mediaUrl: null,
              compositionSrc: null,
              componentUrl: null,
              backend: null,
              start: 0,
              duration: 5,
              end: 5,
              mediaStart: 0,
              playbackStart: 0,
              playbackRate: 1,
              volume: 1,
              fadeIn: 0,
              fadeOut: 0,
              label: 's1',
              muted: true,
              disabled: false,
              inlineStyle: '',
              variables: {},
              hasNativeEffects: false,
              nativeEffectHints: [],
              unsupportedBackend: false,
              resolvedPath: null,
              fileExists: true,
              fileSize: 10,
            },
            {
              id: 's2',
              tag: 'img',
              kind: 'image',
              src: '',
              mediaUrl: null,
              compositionSrc: null,
              componentUrl: null,
              backend: null,
              start: 5,
              duration: 10,
              end: 15,
              mediaStart: 0,
              playbackStart: 0,
              playbackRate: 1,
              volume: 1,
              fadeIn: 0,
              fadeOut: 0,
              label: 's2',
              muted: false,
              disabled: false,
              inlineStyle: '',
              variables: {},
              hasNativeEffects: false,
              nativeEffectHints: [],
              unsupportedBackend: false,
              resolvedPath: null,
              fileExists: true,
              fileSize: 10,
            },
          ],
        },
      ],
    });
    expect(points).toEqual([0, 5, 15]);
  });

  test('formatTimecode 处理进位准确', () => {
    expect(formatTimecode(0, 30)).toBe('00:00:00');
    expect(formatTimecode(1.5, 30)).toBe('00:01:15');
    expect(formatTimecode(59.999, 30)).toBe('00:59:29');
    expect(formatTimecode(60, 30)).toBe('01:00:00');
  });
});
