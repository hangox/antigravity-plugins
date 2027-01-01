import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeProjectKey,
  loadKodaProjectPayload,
  parseFlovaEntryTimelines,
  parseTagAttributes,
  parseTimelineHtml,
  readKodaProjectSummary,
  resolveKodaProject,
  safeResolveWithin,
} from './koda-project.ts';

function createTempProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'koda-proj-test-'));
  mkdirSync(join(root, '.flova', 'Source', 'timelines'), { recursive: true });
  mkdirSync(join(root, '.flova', 'Source', 'components', 'flova-caption'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });

  writeFileSync(
    join(root, '.flova', 'project.json'),
    JSON.stringify({
      projectId: 'prj_test_123',
      displayName: '测试工程 A',
      createdAt: '2026-12-30T08:00:00.000Z',
    })
  );
  writeFileSync(
    join(root, '.flova', 'Source', 'flova.html'),
    `<!doctype html><html><body><main data-fc-project="prj_test_123">
      <a data-fc-timeline id="seq_1" href="timelines/main.html" data-fc-default>主时间线</a>
      <a data-fc-timeline id="seq_2" href="timelines/alt.html">备选</a>
    </main></body></html>`
  );
  writeFileSync(join(root, '.flova', 'Source', 'components', 'flova-caption', 'index.html'), '<div>cap</div>');
  writeFileSync(join(root, 'assets', 'shot-01.png'), Buffer.from('fake-png'));
  writeFileSync(join(root, 'assets', 'voice.wav'), Buffer.from('fake-wav'));
  writeFileSync(
    join(root, '.flova', 'Source', 'timelines', 'main.html'),
    `<!doctype html><html lang="zh-CN"><head>
      <meta name="fc-fps" content="30">
      <title>测试时间线</title>
      <style>
        #shot-01 { animation: cam-01 4s linear both; }
        @keyframes cam-01 { 0% { transform: scale(1); } 100% { transform: scale(1.05); } }
      </style>
    </head><body>
      <main data-width="1920" data-height="1080" data-start="0" data-duration="10">
        <section id="caps" data-fc-track-name="字幕">
          <div id="cap-1" class="clip" data-composition-src="components/flova-caption/index.html" data-fc-backend="web" data-start="0.5" data-duration="2.5" data-variable-values='{"text":"你好 \\"Koda\\""}'></div>
          <div id="rem-1" class="clip" data-composition-src="components/flova-caption/index.html" data-fc-backend="remotion" data-start="4" data-duration="2"></div>
        </section>
        <section id="video-1" data-fc-track-name="主画面">
          <img id="shot-01" class="clip" src="@project/assets/shot-01.png" data-start="0" data-duration="6" data-fc-effects='[{"id":"glow"}]' alt="">
          <img id="shot-missing" class="clip" src="@project/assets/missing.png" data-start="6" data-duration="4" alt="">
        </section>
        <section id="audio-1" data-fc-track-name="人声" data-fc-muted>
          <audio id="voice-1" class="clip" src="@project/assets/voice.wav" data-start="0" data-duration="10" data-volume="0.8" data-fade-in="0.2" data-fade-out="0.5"></audio>
        </section>
      </main>
    </body></html>`
  );
  return root;
}

describe('koda-project', () => {
  test('safeResolveWithin 拦截路径穿越', () => {
    const base = '/tmp/example-base';
    expect(safeResolveWithin(base, 'a/b.png')).toBe('/tmp/example-base/a/b.png');
    expect(safeResolveWithin(base, '../secret.txt')).toBeNull();
    expect(safeResolveWithin(base, 'a/../../secret.txt')).toBeNull();
    expect(safeResolveWithin(base, 'a\0b.png')).toBeNull();
  });

  test('parseTagAttributes 正确解析单双引号、实体与布尔属性', () => {
    const attrs = parseTagAttributes(
      `id="cap-1" data-variable-values='{"text":"A &amp; B"}' muted data-start=1.5`
    );
    expect(attrs.id).toBe('cap-1');
    expect(attrs['data-variable-values']).toBe('{"text":"A & B"}');
    expect(attrs.muted).toBe(true);
    expect(attrs['data-start']).toBe('1.5');
  });

  test('完整解析 flova.html 与时间线 HTML', () => {
    const root = createTempProject();
    try {
      const summary = readKodaProjectSummary(root);
      expect(summary.projectId).toBe('prj_test_123');
      expect(summary.displayName).toBe('测试工程 A');
      expect(summary.timelines.length).toBe(2);
      expect(summary.defaultTimelineHref).toBe('timelines/main.html');

      const tls = parseFlovaEntryTimelines(summary.sourceRoot);
      expect(tls[0].isDefault).toBe(true);

      const payload = loadKodaProjectPayload(summary);
      expect(payload.timeline.width).toBe(1920);
      expect(payload.timeline.height).toBe(1080);
      expect(payload.timeline.fps).toBe(30);
      expect(payload.timeline.duration).toBe(10);
      expect(payload.timeline.tracks.length).toBe(3);
      // 索引 0 在最顶层
      expect(payload.timeline.tracks[0].zIndex).toBe(3);
      expect(payload.timeline.tracks[2].zIndex).toBe(1);
      expect(payload.timeline.tracks[2].muted).toBe(true);

      // 组件变量与非 web backend 检测
      const capClip = payload.timeline.tracks[0].clips[0];
      expect(capClip.variables.text).toBe('你好 "Koda"');
      expect(capClip.unsupportedBackend).toBe(false);
      const remClip = payload.timeline.tracks[0].clips[1];
      expect(remClip.unsupportedBackend).toBe(true);

      // 原生特效与缺失素材统计
      const shot1 = payload.timeline.tracks[1].clips[0];
      expect(shot1.hasNativeEffects).toBe(true);
      expect(shot1.mediaUrl).toBe(`/media/${summary.projectKey}/assets/shot-01.png`);
      expect(payload.timeline.assets.totalUniqueFiles).toBe(3);
      expect(payload.timeline.assets.existingFiles).toBe(2);
      expect(payload.timeline.assets.missingFiles).toEqual(['@project/assets/missing.png']);
      expect(payload.timeline.hasNativeEffects).toBe(true);
      expect(payload.timeline.hasUnsupportedBackend).toBe(true);

      // registry 与模糊解析
      const registry = new Map<string, string>();
      const resolved = resolveKodaProject('测试工程 A', registry, [root]);
      expect(resolved?.projectKey).toBe(computeProjectKey(root));
      const direct = parseTimelineHtml(
        '<main data-width="1080" data-height="1920"><section id="v"><img id="i" src="@project/assets/shot-01.png" data-start="0" data-duration="3"></section></main>',
        { id: 't', href: 'timelines/t.html', name: 't', isDefault: true },
        summary,
        '/media/k',
        '/source/k'
      );
      expect(direct.duration).toBe(3);
      expect(direct.width).toBe(1080);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
