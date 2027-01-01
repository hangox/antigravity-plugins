import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKodaPreviewRuntime } from './mcp-server.ts';
import { startPreviewHttpServer } from './preview-http.ts';
import { startKodaUiSidecarServer } from './sidecar-server.ts';
import { scopeTimelineCss } from './ui/css-scope.ts';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function createFixtureRoot(): { scanRoot: string; projectRoot: string; dataDir: string; uiHtmlPath: string } {
  const base = mkdtempSync(join(tmpdir(), 'koda-http-test-'));
  const scanRoot = join(base, 'projects');
  const projectRoot = join(scanRoot, 'demo-proj');
  const dataDir = join(base, 'data');
  const uiHtmlPath = join(base, 'ui.html');

  mkdirSync(join(projectRoot, '.flova', 'Source', 'timelines'), { recursive: true });
  mkdirSync(join(projectRoot, '.flova', 'Source', 'components', 'sample'), { recursive: true });
  mkdirSync(join(projectRoot, 'media'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  writeFileSync(uiHtmlPath, '<!doctype html><html><head></head><body>KODA UI</body></html>');
  writeFileSync(
    join(projectRoot, '.flova', 'project.json'),
    JSON.stringify({ projectId: 'prj_demo', displayName: '演示工程' })
  );
  writeFileSync(
    join(projectRoot, '.flova', 'Source', 'flova.html'),
    '<!doctype html><html><body><main><a data-fc-timeline id="s1" href="timelines/t1.html" data-fc-default>T1</a></main></body></html>'
  );
  writeFileSync(
    join(projectRoot, '.flova', 'Source', 'components', 'sample', 'index.html'),
    '<html><body><img src="@project/media/a.bin"></body></html>'
  );
  writeFileSync(join(projectRoot, 'media', 'a.bin'), Buffer.from('0123456789abcdef'));
  writeFileSync(
    join(projectRoot, '.flova', 'Source', 'timelines', 't1.html'),
    '<!doctype html><html><head><meta name="fc-fps" content="30"></head><body><main data-width="1920" data-height="1080" data-duration="5"><section id="v"><video id="v1" src="@project/media/a.bin" data-start="0" data-duration="5"></video></section></main></body></html>'
  );

  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  return { scanRoot, projectRoot, dataDir, uiHtmlPath };
}

describe('PreviewHttpServer', () => {
  test('鉴权、项目列表、Range 流、组件 @project/ 改写与越界拦截', async () => {
    const fx = createFixtureRoot();
    const srv = await startPreviewHttpServer({ extraScanRoots: [fx.scanRoot] });
    cleanups.push(() => srv.close());

    // 未带 token 被拒绝
    const unauth = await fetch(`${srv.origin}/api/projects`);
    expect(unauth.status).toBe(401);

    // 工程列表（包含隔离测试目录中的演示工程）
    const listResp = await fetch(`${srv.origin}/api/projects?token=${srv.token}`);
    expect(listResp.status).toBe(200);
    const listJson = (await listResp.json()) as { projects: Array<{ projectKey: string; displayName: string; rootPath: string }> };
    const demo = listJson.projects.find((p) => p.rootPath === fx.projectRoot);
    expect(demo?.displayName).toBe('演示工程');
    const key = demo!.projectKey;

    // 工程详情
    const projResp = await fetch(`${srv.origin}/api/project?project=${key}&token=${srv.token}`);
    expect(projResp.status).toBe(200);
    const projJson = (await projResp.json()) as { timeline: { duration: number } };
    expect(projJson.timeline.duration).toBe(5);

    // 206 Range 媒体流
    const rangeResp = await fetch(`${srv.origin}/media/${key}/media/a.bin?token=${srv.token}`, {
      headers: { Range: 'bytes=2-5' },
    });
    expect(rangeResp.status).toBe(206);
    expect(rangeResp.headers.get('content-range')).toBe('bytes 2-5/16');
    expect(await rangeResp.text()).toBe('2345');

    // 组件源码托管并改写 @project/
    const compResp = await fetch(
      `${srv.origin}/source/${key}/components/sample/index.html?token=${srv.token}`
    );
    expect(compResp.status).toBe(200);
    expect(await compResp.text()).toContain(`/media/${key}/media/a.bin`);

    // 拦截路径穿越
    const travResp = await fetch(`${srv.origin}/media/${key}/..%2F..%2Fetc%2Fpasswd?token=${srv.token}`);
    expect([400, 404]).toContain(travResp.status);

    // /favicon.ico 免鉴权返回 204，Origin: null 下 CORS 头兼容无凭据跨源
    const favResp = await fetch(`${srv.origin}/favicon.ico`, { headers: { Origin: 'null' } });
    expect(favResp.status).toBe(204);
    expect(favResp.headers.get('access-control-allow-origin')).toBe('*');
    expect(favResp.headers.get('access-control-allow-credentials')).toBeNull();
  });

  test('POST /api/snapshot 鉴权、落盘与非法格式校验', async () => {
    const fx = createFixtureRoot();
    const snapshotsDir = join(fx.dataDir, 'snapshots');
    const srv = await startPreviewHttpServer({ extraScanRoots: [fx.scanRoot], snapshotsDir });
    cleanups.push(() => srv.close());

    const tinyPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=';

    // 无 token 返回 401
    const unauth = await fetch(`${srv.origin}/api/snapshot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'demo', dataUrl: tinyPng }),
    });
    expect(unauth.status).toBe(401);

    // 非法 MIME 返回 400
    const bad = await fetch(`${srv.origin}/api/snapshot?token=${srv.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'demo', dataUrl: 'data:text/plain;base64,aGVsbG8=' }),
    });
    expect(bad.status).toBe(400);

    // 合法 PNG 正常落盘
    const okResp = await fetch(`${srv.origin}/api/snapshot?token=${srv.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'demo/../../escape', dataUrl: tinyPng }),
    });
    expect(okResp.status).toBe(200);
    const saved = (await okResp.json()) as { ok: boolean; filePath: string; bytes: number };
    expect(saved.ok).toBe(true);
    expect(saved.filePath.startsWith(snapshotsDir)).toBe(true);
    expect(saved.bytes).toBeGreaterThan(0);
    expect(existsSync(saved.filePath)).toBe(true);
    expect(readFileSync(saved.filePath).subarray(0, 4).toString('hex')).toBe('89504e47');
  });
});

describe('Sidecar & MCP Runtime', () => {
  test('Sidecar 鉴权、Cookie 下发、兜底自启与代理', async () => {
    const fx = createFixtureRoot();
    const sidecar = await startKodaUiSidecarServer({
      token: 'sidecar-secret',
      dataDir: fx.dataDir,
      uiHtmlPath: fx.uiHtmlPath,
      extraScanRoots: [fx.scanRoot],
    });
    cleanups.push(() => sidecar.close());

    // healthz 免鉴权
    expect((await fetch(`${sidecar.origin}/healthz`)).status).toBe(200);

    // 无 token 返回 401
    expect((await fetch(`${sidecar.origin}/`)).status).toBe(401);

    // query token 访问首页并下发 HttpOnly Cookie + 真实 apiOrigin（适配 SafeContentFrame blob:）
    const home = await fetch(`${sidecar.origin}/?token=sidecar-secret&project=${encodeURIComponent(fx.projectRoot)}`);
    expect(home.status).toBe(200);
    const cookie = home.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('koda_sidecar_token=sidecar-secret');
    const homeHtml = await home.text();
    expect(homeHtml).toContain('__KP_SIDECAR__');
    expect(homeHtml).toContain(sidecar.origin);

    // 免鉴权 /preload.js 与 /favicon.ico
    expect((await fetch(`${sidecar.origin}/preload.js`)).status).toBe(200);
    expect((await fetch(`${sidecar.origin}/favicon.ico`)).status).toBe(204);

    // 使用 Cookie 访问代理 API（无 MCP runtime.json 时自动兜底启动）
    const api = await fetch(`${sidecar.origin}/api/projects`, {
      headers: { Cookie: cookie.split(';')[0] },
    });
    expect(api.status).toBe(200);
    const data = (await api.json()) as { projects: Array<{ displayName: string; rootPath: string }> };
    expect(data.projects.find((p) => p.rootPath === fx.projectRoot)?.displayName).toBe('演示工程');
  });

  test('Sidecar 冷启动透明缓冲转发大体积 POST /api/snapshot（~2.5 MiB）', async () => {
    const fx = createFixtureRoot();
    const sidecar = await startKodaUiSidecarServer({
      token: 'sidecar-snap-secret',
      dataDir: fx.dataDir,
      uiHtmlPath: fx.uiHtmlPath,
      extraScanRoots: [fx.scanRoot],
    });
    cleanups.push(() => sidecar.close());

    const bigDataUrl = `data:image/png;base64,${Buffer.alloc(2_600_000, 1).toString('base64')}`;
    const snapResp = await fetch(`${sidecar.origin}/api/snapshot?token=sidecar-snap-secret`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Sidecar-Token': 'sidecar-snap-secret',
      },
      body: JSON.stringify({ project: 'demo-cold-big', dataUrl: bigDataUrl }),
    });
    expect(snapResp.status).toBe(200);
    const saved = (await snapResp.json()) as { ok: boolean; filePath: string; bytes: number };
    expect(saved.ok).toBe(true);
    expect(saved.bytes).toBe(2_600_000);
    expect(existsSync(saved.filePath)).toBe(true);
    cleanups.push(() => rmSync(saved.filePath, { force: true }));
  });

  test('scopeTimelineCss 安全隔离时间线样式并保留 keyframes', () => {
    const raw = `
      html, body { margin: 0; background: transparent; }
      main { background: black; }
      .clip { position: absolute; }
      #shot-02 { animation: cam-02 3s linear both; }
      @keyframes cam-02 { 0% { transform: scale(1); } 100% { transform: scale(1.05); } }
    `;
    const scoped = scopeTimelineCss(raw, '#koda-stage-canvas');
    expect(scoped).not.toMatch(/(?:^|\n)\s*html\b/);
    expect(scoped).not.toMatch(/(?:^|\n)\s*main\b/);
    expect(scoped).toContain('#koda-stage-canvas .clip');
    expect(scoped).toContain('#koda-stage-canvas #shot-02');
    expect(scoped).toContain('@keyframes cam-02');
  });

  test('MCP Runtime 启动并写入 runtime.json', async () => {
    const fx = createFixtureRoot();
    const rt = await createKodaPreviewRuntime({
      dataDir: fx.dataDir,
      uiHtmlPath: fx.uiHtmlPath,
      extraScanRoots: [fx.scanRoot],
    });
    cleanups.push(() => rt.close());

    const ping = await fetch(`${rt.previewHttp.origin}/api/ping?token=${rt.previewHttp.token}`);
    expect(ping.status).toBe(200);
  });
});
