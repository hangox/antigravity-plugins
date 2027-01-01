import { describe, expect, test } from 'bun:test';
import type { KodaClip, KodaProjectSummary, KodaTimelineData } from '../types.ts';
import {
  clientToCanvasPoint,
  computeMenuPosition,
  formatAllAnnotationsMarkdown,
  formatAnnotationBlock,
  formatFrameContextText,
  inspectActiveClipsAt,
  type StageAnnotation,
} from './stage-interaction.ts';

function makeClip(overrides: Partial<KodaClip> & { id: string; kind: KodaClip['kind'] }): KodaClip {
  return {
    tag: overrides.kind === 'video' ? 'video' : overrides.kind === 'image' ? 'img' : overrides.kind === 'audio' ? 'audio' : 'div',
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
    label: overrides.id,
    muted: false,
    disabled: false,
    inlineStyle: '',
    variables: {},
    hasNativeEffects: false,
    nativeEffectHints: [],
    unsupportedBackend: false,
    resolvedPath: null,
    fileExists: true,
    fileSize: 100,
    ...overrides,
  };
}

function makeTimeline(): KodaTimelineData {
  return {
    href: 'timelines/main.html',
    name: '主时间线',
    title: '主时间线',
    fps: 30,
    width: 1920,
    height: 1080,
    duration: 20,
    styleText: '',
    assets: {
      totalUniqueFiles: 1,
      existingFiles: 1,
      missingFiles: [],
      videoFiles: 1,
      imageFiles: 0,
      audioFiles: 0,
      componentSources: 1,
      totalBytes: 100,
    },
    warnings: [],
    hasNativeEffects: false,
    hasUnsupportedBackend: false,
    tracks: [
      {
        id: 'trk-cap',
        name: '字幕',
        index: 0,
        zIndex: 4,
        hidden: false,
        muted: false,
        locked: false,
        clips: [
          makeClip({
            id: 'cap-01',
            kind: 'component',
            compositionSrc: 'components/flova-caption/index.html',
            start: 1,
            duration: 4,
            end: 5,
            variables: { text: '零下二十度的冷库里' },
          }),
        ],
      },
      {
        id: 'trk-fx',
        name: '粒子',
        index: 1,
        zIndex: 3,
        hidden: false,
        muted: false,
        locked: false,
        clips: [
          makeClip({
            id: 'fx-snow',
            kind: 'component',
            compositionSrc: 'components/weather-particles/index.html',
            start: 0,
            duration: 10,
            end: 10,
          }),
        ],
      },
      {
        id: 'trk-top-video',
        name: '画中画',
        index: 2,
        zIndex: 2,
        hidden: false,
        muted: false,
        locked: false,
        clips: [
          makeClip({
            id: 'shot-top',
            kind: 'video',
            src: '@project/media/top.mp4',
            label: 'top.mp4',
            start: 2,
            duration: 3,
            end: 5,
            muted: true,
          }),
        ],
      },
      {
        id: 'trk-base-video',
        name: '主画面',
        index: 3,
        zIndex: 1,
        hidden: false,
        muted: false,
        locked: false,
        clips: [
          makeClip({
            id: 'shot-base',
            kind: 'image',
            src: '@project/media/base.jpg',
            label: 'base.jpg',
            start: 0,
            duration: 10,
            end: 10,
          }),
        ],
      },
      {
        id: 'trk-audio',
        name: '人声',
        index: 4,
        zIndex: 0,
        hidden: false,
        muted: false,
        locked: false,
        clips: [
          makeClip({
            id: 'vo-01',
            kind: 'audio',
            src: '@project/audio/vo.wav',
            start: 0,
            duration: 8,
            end: 8,
          }),
        ],
      },
    ],
  };
}

describe('clientToCanvasPoint', () => {
  test('居中坐标与边界外钳制', () => {
    const rect = { left: 100, top: 50, width: 960, height: 540 };
    expect(clientToCanvasPoint(580, 320, rect, 1920, 1080)).toEqual({
      xPx: 960,
      yPx: 540,
      xPct: 50,
      yPct: 50,
    });
    expect(clientToCanvasPoint(-20, 9999, rect, 1920, 1080)).toEqual({
      xPx: 0,
      yPx: 1080,
      xPct: 0,
      yPct: 100,
    });
  });

  test('0 宽高矩形安全兜底', () => {
    expect(clientToCanvasPoint(10, 20, { left: 0, top: 0, width: 0, height: 0 }, 1920, 1080)).toEqual({
      xPx: 0,
      yPx: 0,
      xPct: 0,
      yPct: 0,
    });
  });
});

describe('inspectActiveClipsAt', () => {
  test('按顶层优先命中主画面、字幕、特效与音频', () => {
    const tl = makeTimeline();
    const ctx = inspectActiveClipsAt(tl, 3);
    expect(ctx.visual?.clip.id).toBe('shot-top');
    expect(ctx.caption?.clip.id).toBe('cap-01');
    expect(ctx.caption?.text).toBe('零下二十度的冷库里');
    expect(ctx.effects.map((e) => e.clip.id)).toEqual(['fx-snow']);
    expect(ctx.audios.map((a) => a.clip.id)).toEqual(['vo-01']);
  });

  test('隐藏顶层轨道后自动回落至底层轨道', () => {
    const tl = makeTimeline();
    const ctx = inspectActiveClipsAt(tl, 3, (id) => id === 'trk-top-video' || id === 'trk-cap');
    expect(ctx.visual?.clip.id).toBe('shot-base');
    expect(ctx.caption).toBeNull();
  });

  test('无命中时段返回空引用', () => {
    const tl = makeTimeline();
    const ctx = inspectActiveClipsAt(tl, 18);
    expect(ctx.visual).toBeNull();
    expect(ctx.caption).toBeNull();
    expect(ctx.effects).toEqual([]);
    expect(ctx.audios).toEqual([]);
  });
});

describe('computeMenuPosition', () => {
  test('视口内正常展开，四边溢出自动翻转或钳制', () => {
    expect(computeMenuPosition(100, 120, 200, 240, 1200, 800)).toEqual({ left: 100, top: 120 });
    expect(computeMenuPosition(1150, 760, 200, 240, 1200, 800)).toEqual({ left: 950, top: 520 });
    expect(computeMenuPosition(4, 3, 200, 240, 300, 260, 8)).toEqual({ left: 8, top: 8 });
  });
});

describe('上下文与批注格式化', () => {
  test('输出包含工程、时间码、坐标、命中 Clip 与截帧路径', () => {
    const project: KodaProjectSummary = {
      projectKey: 'demo',
      projectId: 'p1',
      displayName: '测试工程',
      rootPath: '/tmp/demo',
      sourceRoot: '/tmp/demo/.flova/Source',
      createdAt: null,
      updatedAt: '2027-01-01T00:00:00Z',
      timelines: [],
      defaultTimelineHref: 'timelines/main.html',
    };
    const tl = makeTimeline();
    const ctx = inspectActiveClipsAt(tl, 3.2);
    const frameText = formatFrameContextText(project, tl, ctx, {
      xPx: 960,
      yPx: 880,
      xPct: 50,
      yPct: 81.5,
    });
    expect(frameText).toContain('shot-top');
    expect(frameText).toContain('cap-01');
    expect(frameText).toContain('(960, 880)');

    const anno: StageAnnotation = {
      id: 'a1',
      index: 1,
      projectKey: 'demo',
      projectName: '测试工程',
      projectPath: '/tmp/demo',
      timelineHref: 'timelines/main.html',
      timelineName: '主时间线',
      timeSec: 3.2,
      fps: 30,
      xPx: 960,
      yPx: 880,
      xPct: 50,
      yPct: 81.5,
      comment: '这句字幕太靠下',
      framePath: '/tmp/snap-1.png',
      visualClipId: 'shot-top',
      visualLabel: 'top.mp4',
      visualSrc: '@project/media/top.mp4',
      captionClipId: 'cap-01',
      captionText: '零下二十度的冷库里',
    };
    const md = formatAllAnnotationsMarkdown([anno, { ...anno, id: 'a2', index: 2, comment: '画面略暗' }]);
    expect(formatAnnotationBlock(anno)).toContain('### Koda 画面批注 #1');
    expect(md).toContain('`/tmp/snap-1.png`');
    expect(md).toContain('### Koda 画面批注 #2');
    expect(md).toContain('修改意见: 画面略暗');
  });
});
