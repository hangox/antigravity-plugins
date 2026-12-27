/**
 * mcp-server.ts 与 asset-http.ts 集成测试
 * 1. 通过 StdioClientTransport 真实启动 dist/mcp-server.mjs
 * 2. 校验 listTools 包含 view_obsidian_file (type:'file', extensions含.md) 与 preview_obsidian (aux_pane+global)
 * 3. 校验 readResource 的 _meta.ui.csp 与 ui.html < 2 MiB 体积
 * 4. 校验 app_resolve_file_by_content + app_open_document 定位示例知识库总纲
 * 5. 启动真实 asset-http 请求 /__vendor__/katex/katex.min.css、真实中文图片（含 Range 206/416）
 *    以及原始未编码 /../ 与 %2e%2e 路径穿越拒绝返回 403/404
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { startAssetHttpServer, type AssetHttpHandle } from './asset-http';
import { createMarkdownServer } from './mcp-server';
import { TARGET_UI_HTML_BYTES, UI_RESOURCE_URI, type DocumentPayload, type ListDirResult, type ResolveFileByContentResult, type SearchFilesResult, type UniversalFilePayload } from './types';

const PLUGIN_ROOT = resolve(import.meta.dir, '../..');
const DIST_SERVER = join(PLUGIN_ROOT, 'mcp/dist/mcp-server.mjs');
const DIST_UI_HTML = join(PLUGIN_ROOT, 'mcp/dist/ui.html');

const SAMPLE_ROOT = mkdtempSync(join(tmpdir(), 'ob-mcp-sample-vault-'));
const SAMPLE_VAULT_ROOT = join(SAMPLE_ROOT, '示例知识库');
const SAMPLE_DOC_REL = '09-知识笔记/调研/全集深度拆解/00-全集台账与实战学习总纲.md';
const SAMPLE_DOC = join(SAMPLE_VAULT_ROOT, SAMPLE_DOC_REL);
const SAMPLE_IMG_REL =
  '09-知识笔记/调研/全集深度拆解/00-全集台账与实战学习总纲-assets/01-主页首屏快照.jpg';
const SAMPLE_HTML_PATH = join(SAMPLE_VAULT_ROOT, '09-知识笔记/试作/样例页.html');
const SAMPLE_MP4_PATH = join(SAMPLE_VAULT_ROOT, '09-知识笔记/试作/样例视频.mp4');
const SAMPLE_MP3_PATH = join(SAMPLE_VAULT_ROOT, '09-知识笔记/试作/样例音频.mp3');

function setupMcpSampleVault(): void {
  mkdirSync(join(SAMPLE_VAULT_ROOT, '.obsidian'), { recursive: true });
  mkdirSync(join(SAMPLE_VAULT_ROOT, '09-知识笔记/调研/全集深度拆解/00-全集台账与实战学习总纲-assets'), { recursive: true });
  mkdirSync(join(SAMPLE_VAULT_ROOT, '09-知识笔记/试作'), { recursive: true });
  writeFileSync(
    SAMPLE_DOC,
    '# 示例知识库总纲\n\n这是用于端到端 MCP 集成测试的示例长文档内容。\n\n![首屏快照](./00-全集台账与实战学习总纲-assets/01-主页首屏快照.jpg)\n',
    'utf-8'
  );
  // 写入 >12KB 模拟 JPEG 以覆盖完整响应与 Range 206/416
  writeFileSync(
    join(SAMPLE_VAULT_ROOT, SAMPLE_IMG_REL),
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12800, 0x24)])
  );
  writeFileSync(SAMPLE_HTML_PATH, '<!doctype html><html><body><h1>样例预览页</h1></body></html>', 'utf-8');
  writeFileSync(SAMPLE_MP4_PATH, Buffer.alloc(1024, 0));
  writeFileSync(SAMPLE_MP3_PATH, Buffer.alloc(512, 0));
}

setupMcpSampleVault();

afterAll(() => {
  rmSync(SAMPLE_ROOT, { recursive: true, force: true });
});

/** 使用原生 http.request 发送原始路径，避免 fetch/URL 自动归一化 /../ */
function rawHttpGet(
  origin: string,
  rawPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const url = new URL(origin);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: rawPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

describe('构建产物与后端日志纪律', () => {
  test('dist/ui.html 壳化极简 (< 36 KB) 且 dist/mcp-server.mjs 与按需高亮包存在', () => {
    expect(existsSync(DIST_UI_HTML)).toBe(true);
    expect(existsSync(DIST_SERVER)).toBe(true);
    expect(existsSync(join(PLUGIN_ROOT, 'mcp/dist/vendor/hljs/hljs-bundle.js'))).toBe(true);
    const uiText = readFileSync(DIST_UI_HTML, 'utf-8');
    const uiSize = Buffer.byteLength(uiText, 'utf-8');
    expect(uiSize).toBeGreaterThan(1024);
    expect(uiSize).toBeLessThan(36 * 1024);
    expect(uiSize).toBeLessThan(TARGET_UI_HTML_BYTES);
    expect(uiText).toContain('__LMP_ASSET_ORIGIN__/__vendor__/app/app.');
  });

  test('后端源码严禁使用 console.log（防止污染 stdio MCP 协议流）', () => {
    const files = ['mcp-server.ts', 'asset-http.ts', 'vault-scanner.ts', 'clipboard-image.ts', 'external-open.ts'];
    for (const file of files) {
      const code = readFileSync(join(import.meta.dir, file), 'utf-8');
      expect(code).not.toMatch(/\bconsole\.log\s*\(/);
    }
  });
});

describe('MCP Server Stdio 集成测试', () => {
  let client: Client;
  let transport: StdioClientTransport;
  let tempDataDir = '';
  let liveAssetOrigin = '';

  beforeAll(async () => {
    tempDataDir = mkdtempSync(join(tmpdir(), 'lmp-mcp-test-'));
    transport = new StdioClientTransport({
      command: 'node',
      args: [DIST_SERVER, `--data-dir=${tempDataDir}`],
      stderr: 'pipe',
    });
    client = new Client({ name: 'lmp-verifier-test', version: '1.0.0' }, {});
    await client.connect(transport);
  });

  afterAll(async () => {
    try {
      await client?.close();
    } catch {
      // 忽略关闭异常
    }
    if (tempDataDir && existsSync(tempDataDir)) {
      rmSync(tempDataDir, { recursive: true, force: true });
    }
  });

  test('listTools 包含 view_obsidian_file、preview_obsidian 与全部 App-only 工具', async () => {
    const res = await client.listTools();
    const names = res.tools.map((t) => t.name);

    expect(names).toContain('view_obsidian_file');
    expect(names).toContain('preview_obsidian');
    expect(names).toContain('app_resolve_file_by_content');
    expect(names).toContain('app_open_document');
    expect(names).toContain('app_open_file');
    expect(names).toContain('app_resolve_link');
    expect(names).toContain('app_resolve_links');
    const batch = await client.callTool({
      name: 'app_resolve_links',
      arguments: { links: ['样例视频.mp4', '不存在.png', '样例音频.mp3'], sourceFilePath: SAMPLE_DOC, vaultRoot: SAMPLE_VAULT_ROOT },
    });
    expect(batch.isError).not.toBe(true);
    const { urls } = batch.structuredContent as { urls: Array<string | null> };
    expect(urls).toHaveLength(3);
    expect(urls[0]).toContain('.mp4');
    expect(urls[1]).toBeNull();
    expect(urls[2]).toContain('.mp3');
    expect(names).toContain('app_read_embed');
    expect(names).toContain('app_stat_document');
    expect(names).toContain('app_get_vault_tree');
    expect(names).toContain('app_list_dir');
    expect(names).toContain('app_search_files');
    expect(names).toContain('app_update_state');
    expect(names).toContain('app_copy_image');
    expect(names).toContain('app_open_external');

    const fileTool = res.tools.find((t) => t.name === 'view_obsidian_file');
    const fileEntrypoints = (
      fileTool?._meta as Record<string, { entrypoints?: Array<{ type: string; extensions?: string[] }> }>
    )?.['com.google.antigravity/ui']?.entrypoints ?? [];
    expect(fileEntrypoints.some((ep) => ep.type === 'file' && ep.extensions?.includes('.md'))).toBe(true);

    const previewTool = res.tools.find((t) => t.name === 'preview_obsidian');
    const previewEntrypoints = (
      previewTool?._meta as Record<string, { entrypoints?: Array<{ type: string }> }>
    )?.['com.google.antigravity/ui']?.entrypoints ?? [];
    expect(previewEntrypoints.some((ep) => ep.type === 'aux_pane')).toBe(true);
    expect(previewEntrypoints.some((ep) => ep.type === 'global')).toBe(true);
  });

  test('readResource 返回极简壳 HTML 且 _meta.ui.csp 放行 127.0.0.1 assetOrigin（含 immutable 静态资源与按需 hljs）', async () => {
    const res = await client.readResource({ uri: UI_RESOURCE_URI });
    const item = res.contents[0];
    expect(item).toBeDefined();
    expect(item.uri).toBe(UI_RESOURCE_URI);

    const htmlText = 'text' in item && typeof item.text === 'string' ? item.text : '';
    expect(Buffer.byteLength(htmlText, 'utf-8')).toBeLessThan(36 * 1024);
    expect(htmlText).not.toContain('<!-- __LMP_APP_CSS__ -->');
    expect(htmlText).not.toContain('<!-- __LMP_APP_SCRIPT__ -->');
    expect(htmlText).not.toContain('__LMP_ASSET_ORIGIN__');

    const csp = (
      item._meta as { ui?: { csp?: { resourceDomains?: string[]; connectDomains?: string[]; frameDomains?: string[] } } }
    )?.ui?.csp;
    expect(csp?.resourceDomains?.length).toBeGreaterThan(0);
    liveAssetOrigin = csp!.resourceDomains![0];
    expect(liveAssetOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(csp?.connectDomains).toContain(liveAssetOrigin);
    expect(csp?.frameDomains).toContain(liveAssetOrigin);

    const cssMatch = htmlText.match(/href="([^"]*\/__vendor__\/app\/app\.[a-f0-9]+\.css)"/);
    const jsMatch = htmlText.match(/src="([^"]*\/__vendor__\/app\/app\.[a-f0-9]+\.js)"/);
    expect(cssMatch?.[1]).toBeTruthy();
    expect(jsMatch?.[1]).toBeTruthy();

    const cssRes = await rawHttpGet(liveAssetOrigin, new URL(cssMatch![1]).pathname);
    expect(cssRes.status).toBe(200);
    expect(String(cssRes.headers['cache-control'] || '')).toContain('immutable');

    const jsRes = await rawHttpGet(liveAssetOrigin, new URL(jsMatch![1]).pathname);
    expect(jsRes.status).toBe(200);
    expect(String(jsRes.headers['cache-control'] || '')).toContain('immutable');

    const hljsRes = await rawHttpGet(liveAssetOrigin, '/__vendor__/hljs/hljs-bundle.js');
    expect(hljsRes.status).toBe(200);

    const bmRes = await rawHttpGet(liveAssetOrigin, '/__vendor__/mermaid/beautiful-mermaid.js');
    expect(bmRes.status).toBe(200);
    expect(String(bmRes.headers['cache-control'] || '')).toContain('immutable');
  });

  test(
    'app_resolve_file_by_content + app_open_document 定位并打开示例总纲',
    async () => {
      const rawBytes = readFileSync(SAMPLE_DOC);
      const sha256 = createHash('sha256').update(rawBytes).digest('hex');

      const resolveRes = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: {
          fileName: '00-全集台账与实战学习总纲.md',
          sha256,
          byteLength: rawBytes.byteLength,
          resourceUri: `antigravity-file://00000000-0000-0000-0000-000000000001${encodeURI(SAMPLE_DOC)}`,
          includeDocument: true,
        },
      });
      const resolved = resolveRes.structuredContent as unknown as ResolveFileByContentResult;
      expect(resolved.found).toBe(true);
      expect(resolved.filePath).toBe(SAMPLE_DOC);
      expect(resolved.hasObsidianConfig).toBe(true);
      expect(resolved.vaultRoot).toBe(SAMPLE_VAULT_ROOT);
      expect(resolved.documentPayload?.content).toContain('示例知识库总纲');
      expect(resolved.documentPayload?.vaultTreeDeferred).toBe(true);
      expect(resolved.documentPayload?.vaultTree).toEqual([]);

      const openDeferredRes = await client.callTool({
        name: 'app_open_document',
        arguments: {
          filePath: resolved.filePath!,
          vaultRoot: resolved.vaultRoot,
        },
      });
      const deferredPayload = openDeferredRes.structuredContent as unknown as DocumentPayload;
      expect(deferredPayload.vaultTreeDeferred).toBe(true);
      expect(deferredPayload.vaultTree).toEqual([]);

      const openRes = await client.callTool({
        name: 'app_open_document',
        arguments: {
          filePath: resolved.filePath!,
          vaultRoot: resolved.vaultRoot,
          includeTree: false,
        },
      });
      const payload = openRes.structuredContent as unknown as DocumentPayload;
      expect(payload.assetOrigin).toBe(liveAssetOrigin);
      expect(payload.hasObsidianConfig).toBe(true);
      expect(payload.content).toContain('示例知识库总纲');
      expect(payload.vaultTree).toEqual([]);

      // 测试 v1.1.0 懒加载目录与全库搜索工具
      const listRes = await client.callTool({
        name: 'app_list_dir',
        arguments: { vaultRoot: SAMPLE_VAULT_ROOT, relDir: '', scope: 'all' },
      });
      const listed = listRes.structuredContent as unknown as ListDirResult;
      expect(listed.entries.length).toBeGreaterThan(0);

      const searchRes = await client.callTool({
        name: 'app_search_files',
        arguments: { vaultRoot: SAMPLE_VAULT_ROOT, query: '总纲', scope: 'markdown', limit: 10 },
      });
      const searched = searchRes.structuredContent as unknown as SearchFilesResult;
      expect(searched.total).toBeGreaterThan(0);
      expect(searched.items.length).toBeGreaterThan(0);

      // 测试 v1.2.0 状态字段持久化（sidebarMode / sidebarWidth / inlineMediaPreview / mermaidStyle）
      const updRes = await client.callTool({
        name: 'app_update_state',
        arguments: {
          sidebarMode: 'docked',
          sidebarWidth: 320,
          inlineMediaPreview: false,
          mermaidStyle: 'handDrawn',
        },
      });
      const updatedState = (updRes.structuredContent as { state?: Record<string, unknown> })?.state;
      expect(updatedState?.sidebarMode).toBe('docked');
      expect(updatedState?.sidebarWidth).toBe(320);
      expect(updatedState?.inlineMediaPreview).toBe(false);
      expect(updatedState?.mermaidStyle).toBe('handDrawn');
      // 恢复默认
      await client.callTool({
        name: 'app_update_state',
        arguments: { sidebarMode: 'floating', sidebarWidth: 280, inlineMediaPreview: true, mermaidStyle: 'beautiful' },
      });

      // 测试 v1.3.0 app_open_file 全格式原地预览（HTML / MP4 / MP3 + 安全拦截）
      const tHtml = performance.now();
      const htmlRes = await client.callTool({ name: 'app_open_file', arguments: { filePath: SAMPLE_HTML_PATH, vaultRoot: SAMPLE_VAULT_ROOT } });
      const htmlMs = performance.now() - tHtml;
      const htmlPayload = htmlRes.structuredContent as unknown as UniversalFilePayload;
      expect(htmlPayload.fileKind).toBe('html');
      expect(typeof htmlPayload.textContent).toBe('string');
      expect(htmlPayload.assetUrl.startsWith(liveAssetOrigin)).toBe(true);
      expect(htmlMs).toBeLessThan(100);
      const httpHtml = await rawHttpGet(liveAssetOrigin, new URL(htmlPayload.assetUrl).pathname);
      expect(httpHtml.status).toBe(200);
      expect(httpHtml.headers['x-frame-options']).toBeUndefined();

      const tMp4 = performance.now();
      const mp4Res = await client.callTool({ name: 'app_open_file', arguments: { filePath: SAMPLE_MP4_PATH, vaultRoot: SAMPLE_VAULT_ROOT } });
      const mp4Ms = performance.now() - tMp4;
      const mp4Payload = mp4Res.structuredContent as unknown as UniversalFilePayload;
      expect(mp4Payload.fileKind).toBe('video');
      expect(mp4Payload.textContent).toBeUndefined();
      expect(mp4Payload.assetUrl.startsWith(liveAssetOrigin)).toBe(true);
      expect(mp4Ms).toBeLessThan(100);

      const tMp3 = performance.now();
      const mp3Res = await client.callTool({ name: 'app_open_file', arguments: { filePath: SAMPLE_MP3_PATH, vaultRoot: SAMPLE_VAULT_ROOT } });
      const mp3Ms = performance.now() - tMp3;
      const mp3Payload = mp3Res.structuredContent as unknown as UniversalFilePayload;
      expect(mp3Payload.fileKind).toBe('audio');
      expect(mp3Payload.textContent).toBeUndefined();
      expect(mp3Ms).toBeLessThan(100);

      const blockedRes = await client.callTool({ name: 'app_open_file', arguments: { filePath: '/etc/shadow' } });
      expect(blockedRes.isError).toBe(true);

      // 直接验证 MCP Server 内置 asset-http 可访问示例中文图片
      const imgUrl = `${payload.resolveAssetPrefixUrl}${SAMPLE_IMG_REL.split('/').map(encodeURIComponent).join('/')}`;
      const imgRes = await rawHttpGet(payload.assetOrigin, new URL(imgUrl).pathname);
      expect(imgRes.status).toBe(200);
      expect(String(imgRes.headers['content-type'] || '')).toContain('image/jpeg');
      expect(imgRes.body.byteLength).toBeGreaterThan(10000);
    }
  );
});

describe('asset-http 离线 Vendor、Range 206 与路径穿越防护测试', () => {
  let assetHttp: AssetHttpHandle;

  beforeAll(async () => {
    assetHttp = await startAssetHttpServer({ port: 0 });
  });

  afterAll(async () => {
    await assetHttp?.close();
  });

  test('/__vendor__/ 离线托管 katex.min.css、mermaid.min.js 与字体且允许 CORS *', async () => {
    const cssRes = await rawHttpGet(assetHttp.origin, '/__vendor__/katex/katex.min.css');
    expect(cssRes.status).toBe(200);
    expect(String(cssRes.headers['content-type'])).toContain('text/css');
    expect(cssRes.headers['access-control-allow-origin']).toBe('*');
    expect(cssRes.body.toString('utf-8')).toContain('KaTeX_');

    const mermaidRes = await rawHttpGet(assetHttp.origin, '/__vendor__/mermaid/mermaid.min.js');
    expect(mermaidRes.status).toBe(200);
    expect(mermaidRes.body.byteLength).toBeGreaterThan(500_000);

    const hljsLight = await rawHttpGet(assetHttp.origin, '/__vendor__/hljs/github.min.css');
    expect(hljsLight.status).toBe(200);
    const hljsDark = await rawHttpGet(assetHttp.origin, '/__vendor__/hljs/github-dark.min.css');
    expect(hljsDark.status).toBe(200);
  });

  test(
    '/vault/ 支持中文图片、HTTP Range 206/416 与拦截 ../ 穿越',
    async () => {
      const mount = assetHttp.registry.mount(SAMPLE_VAULT_ROOT);
      expect(mount).not.toBeNull();
      const validPath = assetHttp.registry.buildVaultPath(mount!.mountId, SAMPLE_IMG_REL);

      const fullRes = await rawHttpGet(assetHttp.origin, validPath);
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers['accept-ranges']).toBe('bytes');

      const rangeRes = await rawHttpGet(assetHttp.origin, validPath, { Range: 'bytes=0-1023' });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.body.byteLength).toBe(1024);
      expect(String(rangeRes.headers['content-range'])).toMatch(/^bytes 0-1023\/\d+$/);

      const badRangeRes = await rawHttpGet(assetHttp.origin, validPath, { Range: 'bytes=99999999-' });
      expect(badRangeRes.status).toBe(416);

      // 原始未编码 ../ 与编码 %2e%2e 均必须拒绝（403 或 404）
      const traversal1 = await rawHttpGet(assetHttp.origin, `/vault/${mount!.mountId}/../../../../etc/passwd`);
      expect([403, 404]).toContain(traversal1.status);

      const traversal2 = await rawHttpGet(assetHttp.origin, `/vault/${mount!.mountId}/%2e%2e/%2e%2e/etc/passwd`);
      expect([403, 404]).toContain(traversal2.status);

      const traversalVendor = await rawHttpGet(assetHttp.origin, '/__vendor__/../../package.json');
      expect([403, 404]).toContain(traversalVendor.status);
    }
  );
});

describe('v1.4.0 本机播放器枚举与影音预览插件进度接力单元测试', () => {
  test('listOpenWithApps 返回结构正确且拦截敏感路径；handoffToLocalMediaPreview 原子写入兼容进度与最近文件', async () => {
    const { handoffToLocalMediaPreview, listOpenWithApps } = await import('./external-open');
    const mockMediaDataDir = mkdtempSync(join(tmpdir(), 'ob-handoff-media-'));
    try {
      const resApps = await listOpenWithApps(SAMPLE_MP4_PATH, SAMPLE_VAULT_ROOT);
      expect(resApps.filePath).toBe(SAMPLE_MP4_PATH);
      expect(Array.isArray(resApps.apps)).toBe(true);
      expect(resApps.canReveal).toBe(true);

      await expect(listOpenWithApps('/etc/shadow')).rejects.toThrow();

      // 先预置既有 state.json，确保 handoff 不覆盖音频/倍速/项目偏好
      writeFileSync(
        join(mockMediaDataDir, 'state.json'),
        JSON.stringify({
          recentFiles: ['/old/a.mp4'],
          recentRoots: ['/old'],
          lastFile: '/old/a.mp4',
          audioScope: 'global',
          globalAudioPref: { muted: false, volume: 0.62, playbackRate: 1.5 },
          projectPrefs: { '/old': { muted: true, volume: 0.5, playbackRate: 1 } },
        }),
        'utf-8'
      );

      const handed = handoffToLocalMediaPreview(
        { filePath: SAMPLE_MP4_PATH, vaultRoot: SAMPLE_VAULT_ROOT, currentTimeSec: 42.375 },
        mockMediaDataDir
      );
      expect(handed.ok).toBe(true);
      expect(handed.syncedSeconds).toBe(42.375);
      expect(handed.fileUri.startsWith('file://')).toBe(true);

      const progressArr = JSON.parse(readFileSync(join(mockMediaDataDir, 'video-progress.json'), 'utf-8')) as Array<{
        fileId: string;
        size: number;
        seconds: number;
      }>;
      expect(progressArr.length).toBe(1);
      expect(progressArr[0].fileId).toMatch(/^[a-f0-9]{16}$/);
      expect(progressArr[0].seconds).toBe(42.375);
      expect(progressArr[0].size).toBe(1024);

      const nextState = JSON.parse(readFileSync(join(mockMediaDataDir, 'state.json'), 'utf-8')) as {
        lastFile: string;
        recentFiles: string[];
        audioScope: string;
        globalAudioPref: { volume: number; playbackRate: number };
      };
      expect(nextState.lastFile).toBe(handed.filePath);
      expect(nextState.recentFiles[0]).toBe(handed.filePath);
      expect(nextState.audioScope).toBe('global');
      expect(nextState.globalAudioPref.volume).toBe(0.62);
      expect(nextState.globalAudioPref.playbackRate).toBe(1.5);
    } finally {
      rmSync(mockMediaDataDir, { recursive: true, force: true });
    }
  });
});

describe('跨会话进度持久化、sendBeacon 与降级态唯一同名自愈测试', () => {
  test('progress-store：共享音视频进度读写/播完归零/文件改动失效 + 阅读进度 + 小窗快照 24h 过滤与关闭清空', async () => {
    const {
      applyProgressPatch,
      loadMediaSession,
      loadReadingProgress,
      loadSharedMediaProgress,
      saveMediaSession,
      saveReadingProgress,
      saveSharedMediaProgress,
    } = await import('./progress-store');
    const tmpData = mkdtempSync(join(tmpdir(), 'ob-progress-data-'));
    const tmpMedia = mkdtempSync(join(tmpdir(), 'ob-progress-media-'));
    const tmpFileDir = mkdtempSync(join(tmpdir(), 'ob-progress-files-'));
    try {
      const dummyVideo = join(tmpFileDir, 'demo.mp4');
      writeFileSync(dummyVideo, Buffer.from('fake-mp4-bytes-123456'));

      saveSharedMediaProgress({ filePath: dummyVideo, currentTimeSec: 23.456, durationSec: 120 }, tmpMedia);
      expect(loadSharedMediaProgress(dummyVideo, tmpMedia)).toBe(23.456);

      saveSharedMediaProgress({ filePath: dummyVideo, currentTimeSec: 118, durationSec: 120 }, tmpMedia);
      expect(loadSharedMediaProgress(dummyVideo, tmpMedia)).toBe(0);

      saveSharedMediaProgress({ filePath: dummyVideo, currentTimeSec: 1.2, durationSec: 120 }, tmpMedia);
      expect(loadSharedMediaProgress(dummyVideo, tmpMedia)).toBe(0);

      saveSharedMediaProgress({ filePath: dummyVideo, currentTimeSec: 30, durationSec: 120 }, tmpMedia);
      expect(loadSharedMediaProgress(dummyVideo, tmpMedia)).toBe(30);
      writeFileSync(dummyVideo, Buffer.from('fake-mp4-bytes-changed-size-999999'));
      expect(loadSharedMediaProgress(dummyVideo, tmpMedia)).toBe(0);

      saveReadingProgress(
        { filePath: SAMPLE_DOC, scrollTop: 640, scrollRatio: 0.425, activeHeadingId: '第-2-节' },
        tmpData
      );
      const rp = loadReadingProgress(SAMPLE_DOC, tmpData);
      expect(rp).not.toBeNull();
      expect(rp?.scrollTop).toBe(640);
      expect(rp?.scrollRatio).toBe(0.425);
      expect(rp?.activeHeadingId).toBe('第-2-节');

      saveMediaSession(
        {
          pref: { playbackRate: 1.5, volume: 0.72, muted: false },
          miniPlayer: {
            active: true,
            filePath: SAMPLE_MP4_PATH,
            kind: 'video',
            title: '示例视频',
            currentTimeSec: 18.5,
            playbackRate: 1.5,
            size: 'l',
            customPos: { left: 100, top: 200 },
            updatedAt: Date.now(),
          },
        },
        tmpData
      );
      const loaded = loadMediaSession(tmpData);
      expect(loaded.pref.playbackRate).toBe(1.5);
      expect(loaded.pref.volume).toBe(0.72);
      expect(loaded.miniPlayer?.active).toBe(true);
      expect(loaded.miniPlayer?.size).toBe('l');

      saveMediaSession(
        {
          miniPlayer: {
            active: true,
            filePath: SAMPLE_MP4_PATH,
            kind: 'video',
            title: '过期视频',
            currentTimeSec: 9,
            playbackRate: 1,
            size: 'm',
            updatedAt: Date.now() - 25 * 60 * 60 * 1000,
          },
        },
        tmpData
      );
      expect(loadMediaSession(tmpData).miniPlayer).toBeNull();

      applyProgressPatch(
        {
          media: { filePath: '/etc/shadow', currentTimeSec: 10 },
          reading: { filePath: '/etc/passwd', scrollTop: 10, scrollRatio: 0.5 },
          session: { pref: { playbackRate: 1.25 }, miniPlayer: null },
        },
        { dataDir: tmpData, mediaPluginDataDir: tmpMedia }
      );
      expect(loadMediaSession(tmpData).pref.playbackRate).toBe(1.25);
      expect(loadMediaSession(tmpData).miniPlayer).toBeNull();
    } finally {
      rmSync(tmpData, { recursive: true, force: true });
      rmSync(tmpMedia, { recursive: true, force: true });
      rmSync(tmpFileDir, { recursive: true, force: true });
    }
  });

  test('asset-http POST /api/progress-beacon 支持 text/plain 与 application/json，拒绝非法 JSON', async () => {
    const received: unknown[] = [];
    const srv = await startAssetHttpServer({
      port: 0,
      onProgressBeacon: (payload) => received.push(payload),
    });
    try {
      const r1 = await fetch(`${srv.origin}/api/progress-beacon`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify({ reading: { filePath: '/tmp/a.md', scrollTop: 120, scrollRatio: 0.3 } }),
      });
      expect(r1.status).toBe(204);

      const r2 = await fetch(`${srv.origin}/api/progress-beacon`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ media: { filePath: '/tmp/b.mp4', currentTimeSec: 9.5 } }),
      });
      expect(r2.status).toBe(204);

      const rBad = await fetch(`${srv.origin}/api/progress-beacon`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{bad json',
      });
      expect(rBad.status).toBe(400);
      expect(received.length).toBe(2);
    } finally {
      await srv.close();
    }
  });

  test('app_resolve_file_by_content 在 SHA-256 失配但同名唯一时自愈命中 unique_name', async () => {
    const tmpData = mkdtempSync(join(tmpdir(), 'ob-unique-data-'));
    const tmpMedia = mkdtempSync(join(tmpdir(), 'ob-unique-media-'));
    const runtime = await createMarkdownServer({
      dataDir: tmpData,
      mediaPluginDataDir: tmpMedia,
      enableSpotlight: false,
    });
    const client = new Client({ name: 'test-unique', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([runtime.server.connect(st), client.connect(ct)]);
      // 先打开一次让服务器记住工作区
      await client.callTool({
        name: 'app_open_document',
        arguments: { filePath: SAMPLE_DOC, vaultRoot: SAMPLE_VAULT_ROOT },
      });
      // 用虚假 SHA-256 + 差异字节数模拟文件被编辑后宿主快照过期
      const res = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: {
          fileName: basename(SAMPLE_DOC),
          sha256: '0'.repeat(64),
          byteLength: 123,
          includeDocument: true,
        },
      });
      const sc = res.structuredContent as {
        found?: boolean;
        matchedBy?: string;
        filePath?: string;
        documentPayload?: { doc?: { path?: string } };
      };
      expect(sc.found).toBe(true);
      expect(sc.matchedBy).toBe('unique_name');
      expect(sc.filePath).toBe(SAMPLE_DOC);
      expect(sc.documentPayload?.doc?.path).toBe(SAMPLE_DOC);
    } finally {
      await client.close();
      await runtime.close();
      rmSync(tmpData, { recursive: true, force: true });
      rmSync(tmpMedia, { recursive: true, force: true });
    }
  });

  test('方向 B：/standalone 入口、/api/rpc 严格同源 Token 鉴权、白名单拦截与 standalone 启动 URL 生成', async () => {
    const tmpData = mkdtempSync(join(tmpdir(), 'ob-standalone-data-'));
    const tmpMedia = mkdtempSync(join(tmpdir(), 'ob-standalone-media-'));
    const capturedOpenCalls: Array<{ action: string; url?: string }> = [];
    const runtime = await createMarkdownServer({
      dataDir: tmpData,
      mediaPluginDataDir: tmpMedia,
      enableSpotlight: false,
      openExternalFn: async (input) => {
        capturedOpenCalls.push({ action: input.action, url: input.url });
        return { ok: true, message: '已在独立常驻窗口打开' };
      },
    });
    const client = new Client({ name: 'test-standalone', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([runtime.server.connect(st), client.connect(ct)]);
      const origin = runtime.assetHttp.origin;
      const token = runtime.assetHttp.rpcToken;

      // 1. GET /standalone 返回注入了启动参数的 HTML 且绝不含 CORS *
      const pageRes = await rawHttpGet(origin, `/standalone?file=${encodeURIComponent(SAMPLE_DOC)}`);
      expect(pageRes.status).toBe(200);
      expect(String(pageRes.headers['content-type'] || '')).toContain('text/html');
      expect(String(pageRes.headers['cache-control'] || '')).toContain('no-store');
      expect(pageRes.headers['access-control-allow-origin']).toBeUndefined();
      const pageHtml = pageRes.body.toString('utf-8');
      expect(pageHtml).toContain('window.__LOP_STANDALONE__');
      expect(pageHtml).toContain(origin);
      expect(pageHtml).toContain(token);
      expect(pageHtml).not.toContain('__LMP_ASSET_ORIGIN__');

      // 2. 无 Token / 错误 Token / 伪造外部 Origin 均被 403 拒绝且不返回 CORS *
      const rNoToken = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'app_open_document', arguments: { filePath: SAMPLE_DOC } }),
      });
      expect(rNoToken.status).toBe(403);
      expect(rNoToken.headers.get('access-control-allow-origin')).toBeNull();

      const rBadToken = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-LOP-Token': '0'.repeat(64) },
        body: JSON.stringify({ name: 'app_open_document', arguments: { filePath: SAMPLE_DOC } }),
      });
      expect(rBadToken.status).toBe(403);

      const rBadOrigin = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
          'X-LOP-Token': token,
        },
        body: JSON.stringify({ name: 'app_open_document', arguments: { filePath: SAMPLE_DOC } }),
      });
      expect(rBadOrigin.status).toBe(403);

      // 3. 合法 Token 可调用白名单工具
      const rOpen = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          'X-LOP-Token': token,
        },
        body: JSON.stringify({
          name: 'app_open_document',
          arguments: { filePath: SAMPLE_DOC, vaultRoot: SAMPLE_VAULT_ROOT },
        }),
      });
      expect(rOpen.status).toBe(200);
      expect(rOpen.headers.get('access-control-allow-origin')).toBeNull();
      const openData = (await rOpen.json()) as {
        ok?: boolean;
        structuredContent?: DocumentPayload;
      };
      expect(openData.ok).toBe(true);
      expect(openData.structuredContent?.content).toContain('示例知识库总纲');
      expect(openData.structuredContent?.vaultTreeDeferred).toBe(true);

      const rTree = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-LOP-Token': token },
        body: JSON.stringify({
          name: 'app_get_vault_tree',
          arguments: { vaultRoot: SAMPLE_VAULT_ROOT, scope: 'all' },
        }),
      });
      expect(rTree.status).toBe(200);
      const treeData = (await rTree.json()) as {
        ok?: boolean;
        structuredContent?: { vaultTree?: unknown[] };
      };
      expect(treeData.ok).toBe(true);
      expect((treeData.structuredContent?.vaultTree ?? []).length).toBeGreaterThan(0);

      const rSearch = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-LOP-Token': token },
        body: JSON.stringify({
          name: 'app_search_files',
          arguments: { vaultRoot: SAMPLE_VAULT_ROOT, query: '总纲', scope: 'markdown' },
        }),
      });
      expect(rSearch.status).toBe(200);

      // 4. 非白名单工具名（如 view_obsidian_file 或未知工具）被拒绝
      const rForbiddenTool = await fetch(`${origin}/api/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-LOP-Token': token },
        body: JSON.stringify({ name: 'view_obsidian_file', arguments: {} }),
      });
      expect(rForbiddenTool.status).toBe(400);

      // 5. app_open_external({ action: 'standalone' }) 正确拼接本机 /standalone?file=...
      const extRes = await client.callTool({
        name: 'app_open_external',
        arguments: { action: 'standalone', filePath: SAMPLE_DOC },
      });
      expect(extRes.isError).not.toBe(true);
      expect(capturedOpenCalls.length).toBe(1);
      expect(capturedOpenCalls[0].action).toBe('standalone');
      expect(capturedOpenCalls[0].url).toBe(`${origin}/standalone?file=${encodeURIComponent(SAMPLE_DOC)}`);
    } finally {
      await client.close();
      await runtime.close();
      rmSync(tmpData, { recursive: true, force: true });
      rmSync(tmpMedia, { recursive: true, force: true });
    }
  });
});
