import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseBase64ImageInput,
} from './clipboard-image.ts';
import {
  injectPreviewAnnotationBridge,
  injectPreviewLayoutGuard,
} from './html-rewriter.ts';
import {
  computeHtmlPriority,
  computePreviewFingerprint,
  extractMaxParentRelativeDepth,
  findHtmlCandidatesInBrainDir,
  inferProjectMountRoot,
  isOverlyBroadMountRoot,
  isPathAllowed,
  isPathInsideRoot,
  resolveInputPath,
  scanHtmlFiles,
} from './scanner.ts';
import { MountRegistry, resolveSiteAssetPath } from './preview-http.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(__dirname, '..');
const DIST_MCP_SERVER = join(MCP_ROOT, 'dist', 'mcp-server.mjs');
const DIST_UI_HTML = join(MCP_ROOT, 'dist', 'ui.html');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
});

describe('HTML 桥接注入单元测试', () => {
  test('injectPreviewLayoutGuard 与 injectPreviewAnnotationBridge 保留原始 URL 和 SVG 锚点并注入跨源滚动与快捷键脚本', () => {
    const sample = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="./s.css" />
  <style>.svg{filter:url(#glow2)} .bg{background:url(../bg.png)}</style>
</head>
<body>
  <svg><filter id="glow2"></filter></svg>
  <img src="images/a.png" />
  <script>const tpl = '<div data-lhp-annotate="1"></div>';</script>
</body>
</html>`;

    const out = injectPreviewAnnotationBridge(injectPreviewLayoutGuard(sample));
    expect(out).toContain('href="./s.css"');
    expect(out).toContain('url(../bg.png)');
    expect(out).toContain('filter:url(#glow2)');
    expect(out).toContain('src="images/a.png"');
    expect(out).not.toContain('?token=');
    expect(out).not.toContain('<script data-lhp-bridge="1">');
    expect(out).toContain(`const tpl = '<div data-lhp-annotate="1"></div>';`);
    expect(out).toContain('<script data-lhp-layout-guard="1">');
    expect(out).toContain('<script data-lhp-annotate="1">');
    expect(out).toContain('lhp:get-scroll');
    expect(out).toContain('lhp:scroll-state');
    expect(out).toContain('lhp:scroll-to');
    expect(out).toContain('lhp:shortcut');
    expect(out).toContain('lhp:copy-image');
    expect(out).toContain('lhp:image-contextmenu');
    expect(out).toContain('lhp:extract-image');
    expect(out).toContain('contextmenu');
    expect(out).toContain('data-lhp-copy-btn');
    expect(out).toContain('data-lhp-zoom-btn');
    expect(out).toContain('lhp:lightbox-open');
    expect(out).toContain('lhp:open-image-lightbox');
    expect(out).toContain('lhp:lightbox-navigate');
    expect(out).toContain('data-lhp-svg-vars');
    expect(out).toContain('url(#$1)');
    expect(out).toContain('lhp:find-query');
    expect(out).toContain('lhp:find-step');
    expect(out).toContain('lhp:find-clear');
    expect(out).toContain('lhp:find-open');
    expect(out).toContain('lhp:find-nav');
    expect(out).toContain('lhp:find-result');
    expect(out).toContain('lhp-find-match');
    expect(out).toContain('lhp-find-current');
    expect(out).toContain('CSS.highlights');
    expect(out).toContain('createTreeWalker');
    expect(out).toContain("ev.key === '/'");
    expect(injectPreviewAnnotationBridge(out).match(/<script data-lhp-annotate="1">/g)?.length).toBe(1);
  });

  test('injectPreviewAnnotationBridge 注入脚本语法合法且转义正确', () => {
    const injected = injectPreviewAnnotationBridge('<!doctype html><html><head></head><body></body></html>');
    const match = /<script data-lhp-annotate="1">([\s\S]*?)<\/script>/.exec(injected);
    expect(match).not.toBeNull();
    const scriptBody = match![1];
    expect(() => new Function(scriptBody)).not.toThrow();

    // 验证 buildSearchRegex 的转义正则在运行时可正确转义元字符
    const escapedMatch = /var escaped = query\.replace\((\/[^/]+\/g), ('[^']+')\);/.exec(scriptBody);
    expect(escapedMatch).not.toBeNull();
    const escapeFn = new Function('query', `return query.replace(${escapedMatch![1]}, ${escapedMatch![2]});`) as (
      q: string
    ) => string;
    const escapedResult = escapeFn('a.b+c(d)[e]{f}^g$h|i\\j*?');
    expect(new RegExp(escapedResult).test('a.b+c(d)[e]{f}^g$h|i\\j*?')).toBe(true);
    expect(new RegExp(escapedResult).test('axb+c(d)[e]{f}^g$h|i\\j*?')).toBe(false);
  });

  test('parseBase64ImageInput 校验与拒绝非法或未栅格化的 SVG 输入', () => {
    const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const parsed = parseBase64ImageInput(`data:image/png;base64,${validPng.toString('base64')}`);
    expect(parsed.mimeType).toBe('image/png');
    expect(parsed.buffer.equals(validPng)).toBe(true);

    expect(() => parseBase64ImageInput('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toThrow();
    expect(() => parseBase64ImageInput('data:text/plain;base64,SGVsbG8=')).toThrow();
    expect(() => parseBase64ImageInput('not-valid-base64!!!')).toThrow();
    expect(() => parseBase64ImageInput('')).toThrow();
  });

  test('目录扫描按设计稿优先级排序并跳过敏感路径和路径穿越', () => {
    const root = createTempDir('lhp-scan-');
    mkdirSync(join(root, 'output', 'design'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'index.html'), '<title>Home</title>');
    writeFileSync(join(root, 'output', 'design', 'hero.html'), '<title>Hero 设计稿</title>');
    writeFileSync(join(root, 'node_modules', 'pkg', 'ignored.html'), '<title>Ignored</title>');

    const files = scanHtmlFiles([root]);
    expect(files.length).toBe(2);
    expect(files[0].name).toBe('hero.html');
    expect(files[0].title).toBe('Hero 设计稿');
    expect(files[0].priority).toBe(100);
    expect(files.some((f) => f.name === 'ignored.html')).toBe(false);

    expect(isPathAllowed(join(homedir(), '.ssh', 'id_rsa'))).toBe(false);
    expect(isPathAllowed(join(homedir(), '.gemini', 'oauth_creds.json'))).toBe(false);
    expect(isPathInsideRoot('/tmp/root/../../etc/passwd', '/tmp/root')).toBe(false);
    expect(isPathInsideRoot('/tmp/root/sub/a.html', '/tmp/root')).toBe(true);
  });

  test('computePreviewFingerprint 检测 screenshots 子目录变更且优先级识别 /qa-report/', () => {
    const dir = createTempDir('lhp-fp-');
    const reportDir = join(dir, 'qa-report');
    const shotsDir = join(reportDir, 'screenshots');
    mkdirSync(shotsDir, { recursive: true });
    const htmlPath = join(reportDir, 'index.html');
    writeFileSync(htmlPath, '<title>QA</title><img src="screenshots/a.png" />');
    writeFileSync(join(shotsDir, 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    expect(computeHtmlPriority(htmlPath)).toBe(90);
    const fp1 = computePreviewFingerprint(htmlPath);
    expect(fp1.exists).toBe(true);
    expect(computePreviewFingerprint(htmlPath)).toBe(fp1);

    writeFileSync(join(shotsDir, 'b.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    const fp2 = computePreviewFingerprint(htmlPath);
    expect(fp2.exists).toBe(true);
    expect(fp2.fingerprint).not.toBe(fp1.fingerprint);
  });

  test('MountRegistry.mountForFile 优先外层工作区大根目录且忽略过宽系统目录', () => {
    const projDir = createTempDir('lhp-mount-root-');
    const outputDir = join(projDir, 'work', 'output');
    mkdirSync(outputDir, { recursive: true });
    const htmlPath = join(outputDir, 'replace-report.html');
    writeFileSync(htmlPath, '<title>Report</title><img src="../assets/zh.png" />');

    const registry = new MountRegistry();
    const mounted = registry.mountForFile(htmlPath, [tmpdir(), homedir(), outputDir, projDir]);
    expect(mounted).not.toBeNull();
    expect(mounted!.rootDir).toBe(resolve(projDir));
    expect(registry.listRootPaths()).toContain(resolve(projDir));
    expect(isOverlyBroadMountRoot(tmpdir())).toBe(true);
    expect(isOverlyBroadMountRoot(homedir())).toBe(true);
    expect(isOverlyBroadMountRoot(projDir)).toBe(false);
  });

  test('inferProjectMountRoot 支持 .git 仓库根与无 .git 上级相对路径安全上提', () => {
    // 含 .git 的项目子目录
    const gitProj = createTempDir('lhp-git-root-');
    mkdirSync(join(gitProj, '.git'), { recursive: true });
    mkdirSync(join(gitProj, 'work', 'output'), { recursive: true });
    const gitHtml = join(gitProj, 'work', 'output', 'report.html');
    writeFileSync(gitHtml, '<title>Git Report</title><img src="../assets/zh.png" />');
    expect(inferProjectMountRoot(gitHtml)).toBe(gitProj);

    // 无 .git 但含 ../../ 相对引用的普通目录
    const plainProj = createTempDir('lhp-plain-root-');
    mkdirSync(join(plainProj, 'work', 'output'), { recursive: true });
    const plainHtml = join(plainProj, 'work', 'output', 'report.html');
    const plainBuf = Buffer.from('<title>Plain</title><img src="../../assets/zh.png" />');
    writeFileSync(plainHtml, plainBuf);
    expect(extractMaxParentRelativeDepth(plainBuf)).toBe(2);
    expect(inferProjectMountRoot(plainHtml, plainBuf)).toBe(plainProj);

    // 即使引用 ../../../../../ 也绝不上提到 tmpdir()
    const deepHtml = join(plainProj, 'work', 'output', 'deep.html');
    const deepBuf = Buffer.from('<title>Deep</title><img src="../../../../../x.png" />');
    writeFileSync(deepHtml, deepBuf);
    const inferredDeep = inferProjectMountRoot(deepHtml, deepBuf);
    expect(isOverlyBroadMountRoot(inferredDeep)).toBe(false);
    expect(inferredDeep).toBe(plainProj);
  });

  test('resolveInputPath 支持首尾引号与转义空格', () => {
    const dir = createTempDir('lhp-quote-');
    const spacedFile = join(dir, 'my report file.html');
    writeFileSync(spacedFile, '<title>Spaced</title>');

    expect(resolveInputPath(`"${spacedFile}"`)).toBe(resolve(spacedFile));
    expect(resolveInputPath(`'${spacedFile}'`)).toBe(resolve(spacedFile));
    expect(resolveInputPath(spacedFile.replace(/ /g, '\\ '))).toBe(resolve(spacedFile));
  });

  test('findHtmlCandidatesInBrainDir 支持无 targetSize 且大小写不敏感命中最新 .user_uploaded', () => {
    const brain = createTempDir('lhp-brain-');
    const oldConv = join(brain, 'old-conv');
    const newConv = join(brain, 'new-conv');
    mkdirSync(join(oldConv, '.user_uploaded'), { recursive: true });
    mkdirSync(join(newConv, '.user_uploaded'), { recursive: true });

    const oldTime = new Date(Date.now() - 120_000);
    const newTime = new Date();
    const target = join(newConv, '.user_uploaded', 'REPORT.HTML');
    writeFileSync(target, '<h1>uploaded</h1>');
    utimesSync(oldConv, oldTime, oldTime);
    utimesSync(target, newTime, newTime);
    utimesSync(newConv, newTime, newTime);

    const hits = findHtmlCandidatesInBrainDir(brain, 'report.html');
    expect(hits).toEqual([target]);
  });

  test('resolveSiteAssetPath 为 .mov 返回 video/mp4、为 .opus 返回 audio/ogg', () => {
    const root = createTempDir('lhp-mime-');
    const movFile = join(root, 'clip.mov');
    const opusFile = join(root, 'voice.opus');
    writeFileSync(movFile, 'mov');
    writeFileSync(opusFile, 'opus');

    const registry = new MountRegistry();
    const mounted = registry.mount(root);
    expect(mounted).not.toBeNull();

    const movRes = resolveSiteAssetPath(registry, `/site/${mounted!.mountId}/clip.mov`);
    expect(movRes.ok).toBe(true);
    if (movRes.ok) {
      expect(movRes.contentType).toBe('video/mp4');
    }

    const opusRes = resolveSiteAssetPath(registry, `/site/${mounted!.mountId}/voice.opus`);
    expect(opusRes.ok).toBe(true);
    if (opusRes.ok) {
      expect(opusRes.contentType).toBe('audio/ogg');
    }
  });
});

describe('dist/mcp-server.mjs 真实 stdio MCP 协议端到端测试', () => {
  test('stdout 严格只输出合法 JSON-RPC，无任何杂散日志', async () => {
    expect(existsSync(DIST_MCP_SERVER)).toBe(true);
    const dataDir = createTempDir('lhp-stdio-raw-');
    const proc = spawn('node', [DIST_MCP_SERVER, `--data-dir=${dataDir}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    try {
      const stdoutLines: string[] = [];
      let buffer = '';
      const firstResponse = await new Promise<Record<string, unknown>>((resolveRes, rejectRes) => {
        const timer = setTimeout(() => rejectRes(new Error('MCP initialize 超时')), 8000);
        proc.stdout.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf-8');
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            stdoutLines.push(trimmed);
            try {
              const parsed = JSON.parse(trimmed) as Record<string, unknown>;
              if (parsed.id === 1) {
                clearTimeout(timer);
                resolveRes(parsed);
              }
            } catch (err) {
              clearTimeout(timer);
              rejectRes(new Error(`stdout 包含非 JSON 行: ${trimmed} (${err})`));
            }
          }
        });
        proc.once('exit', (code) => {
          clearTimeout(timer);
          rejectRes(new Error(`子进程提前退出 code=${code}`));
        });

        const initReq = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        });
        proc.stdin.write(`${initReq}\n`);
      });

      expect(firstResponse.id).toBe(1);
      expect(firstResponse.result).toBeDefined();
      expect(stdoutLines.length).toBeGreaterThanOrEqual(1);
      for (const line of stdoutLines) {
        const obj = JSON.parse(line) as { jsonrpc?: string };
        expect(obj.jsonrpc).toBe('2.0');
      }
    } finally {
      if (!proc.killed) {
        proc.kill('SIGTERM');
      }
    }
  });

  test('完整 MCP App 资源、工具元数据、静态站点预览与安全边界闭环', async () => {
    expect(existsSync(DIST_MCP_SERVER)).toBe(true);
    expect(existsSync(DIST_UI_HTML)).toBe(true);

    const siteRoot = createTempDir('lhp-e2e-site-');
    mkdirSync(join(siteRoot, 'output', 'design'), { recursive: true });
    mkdirSync(join(siteRoot, 'output', 'design', 'images'), { recursive: true });

    const targetHtml = join(siteRoot, 'output', 'design', 'demo.html');
    writeFileSync(
      targetHtml,
      `<!doctype html>
<html>
<head>
  <title>E2E 设计稿</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <h1>核心标题</h1>
  <p>这是一段用于划词 Comment 与 Quote 的正文内容。</p>
  <img src="images/pixel.png" />
</body>
</html>`
    );
    writeFileSync(join(siteRoot, 'output', 'design', 'style.css'), 'body { font-family: sans-serif; }');
    writeFileSync(
      join(siteRoot, 'output', 'design', 'images', 'pixel.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );

    const dataDir = createTempDir('lhp-e2e-data-');
    const transport = new StdioClientTransport({
      command: 'node',
      args: [DIST_MCP_SERVER, `--data-dir=${dataDir}`],
      stderr: 'pipe',
    });

    const client = new Client(
      { name: 'lhp-e2e-client', version: '1.0.0' },
      { capabilities: {} }
    );

    await client.connect(transport);
    try {
      // 1. 验证服务端能力声明
      const serverCaps = client.getServerCapabilities();
      expect(serverCaps?.tools).toBeDefined();
      expect(serverCaps?.resources).toBeDefined();

      // 2. 验证 tools/list 元数据
      const toolsList = await client.listTools();
      const previewTool = toolsList.tools.find((t) => t.name === 'preview_html');
      expect(previewTool).toBeDefined();
      const previewMeta = previewTool?._meta as Record<string, unknown> | undefined;
      expect((previewMeta?.ui as { resourceUri?: string } | undefined)?.resourceUri).toBe(
        'ui://local-html-preview/app.html'
      );
      expect(
        (previewMeta?.['com.google.antigravity/ui'] as { entrypoints?: Array<{ type: string }> } | undefined)
          ?.entrypoints?.[0]?.type
      ).toBe('aux_pane');

      for (const appToolName of [
        'app_scan_html',
        'app_open_html',
        'app_get_source',
        'app_stat_html',
        'app_update_state',
        'app_open_external',
        'app_copy_image',
        'app_resolve_file_by_content',
        'app_stage_inline_html',
      ]) {
        const t = toolsList.tools.find((item) => item.name === appToolName);
        expect(t).toBeDefined();
        const meta = t?._meta as { ui?: { visibility?: string[] } } | undefined;
        expect(meta?.ui?.visibility).toEqual(['app']);
      }

      // 2.5 验证自定义文件查看器工具 view_html_file 元数据
      const fileViewerTool = toolsList.tools.find((t) => t.name === 'view_html_file');
      expect(fileViewerTool).toBeDefined();
      const fvMeta = fileViewerTool?._meta as Record<string, unknown> | undefined;
      expect((fvMeta?.ui as { resourceUri?: string } | undefined)?.resourceUri).toBe(
        'ui://local-html-preview/app.html'
      );
      const fvEntry = (
        fvMeta?.['com.google.antigravity/ui'] as {
          entrypoints?: Array<{ type: string; title?: string; extensions?: string[] }>;
        } | undefined
      )?.entrypoints?.[0];
      expect(fvEntry).toEqual({
        type: 'file',
        title: 'Local HTML Preview',
        extensions: ['.html', '.htm', '.HTML', '.HTM'],
      });

      // 3. 验证 resources/list 与 resources/read
      const resourcesList = await client.listResources();
      const uiRes = resourcesList.resources.find((r) => r.uri === 'ui://local-html-preview/app.html');
      expect(uiRes).toBeDefined();
      expect(uiRes?.mimeType).toBe('text/html;profile=mcp-app');

      const readRes = await client.readResource({ uri: 'ui://local-html-preview/app.html' });
      expect(readRes.contents.length).toBe(1);
      const uiContent = readRes.contents[0];
      expect(uiContent.mimeType).toBe('text/html;profile=mcp-app');
      expect('text' in uiContent && uiContent.text).toBeTruthy();
      const uiText = 'text' in uiContent ? uiContent.text : '';
      expect(Buffer.byteLength(uiText, 'utf-8')).toBeLessThan(10 * 1024 * 1024);
      expect(uiText).toContain('updateModelContext');
      expect(uiText).toContain('readServerResource');
      expect(uiText).toContain('app_resolve_file_by_content');
      expect(uiText).toContain('app_stage_inline_html');
      expect(uiText).toContain('source-editor-host');
      expect(uiText).toContain('source-search-btn');
      expect(uiText).toContain('source-wrap-checkbox');
      expect(uiText).toContain('source-copy-btn');
      expect(uiText).toContain('cm-lhp-annotated-line');
      expect(uiText).toContain('cm-lhp-comment-gutter');
      expect(uiText).toContain('Comment');
      expect(uiText).toContain('Quote');
      expect(uiText).toContain('allow="clipboard-write"');
      expect(uiText).toContain('image-context-menu');
      expect(uiText).toContain('ctx-zoom-image-btn');
      expect(uiText).toContain('image-lightbox');
      expect(uiText).toContain('app_copy_image');
      expect(uiText).toContain('lhp:copy-image');
      expect(uiText).toContain('lhp:lightbox-open');
      expect(uiText).toContain('find-toggle-btn');
      expect(uiText).toContain('find-bar');
      expect(uiText).toContain('find-drag-handle');
      expect(uiText).toContain('find-input');
      expect(uiText).toContain('find-count');
      expect(uiText).toContain('find-case-btn');
      expect(uiText).toContain('find-regex-btn');
      expect(uiText).toContain('find-prev-btn');
      expect(uiText).toContain('find-next-btn');
      expect(uiText).toContain('find-close-btn');
      expect(uiText).toContain('lhp:find-query');
      expect(uiText).toContain('tab-bar');
      expect(uiText).toContain('tab-list');
      expect(uiText).toContain('open-host-tab-btn');
      expect(uiText).toContain('tab-context-menu');
      expect(uiText).toContain('com.google.antigravity/toggle-aux-pane');

      const uiContentMeta = (
        uiContent as {
          _meta?: {
            ui?: {
              permissions?: { clipboardWrite?: Record<string, never> };
              csp?: { frameDomains?: string[]; connectDomains?: string[]; resourceDomains?: string[] };
            };
          };
        }
      )._meta?.ui;
      expect(uiContentMeta?.permissions?.clipboardWrite).toEqual({});
      expect(uiContentMeta?.csp?.frameDomains?.[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(uiContentMeta?.csp?.connectDomains?.[0]).toBe(uiContentMeta?.csp?.frameDomains?.[0]);
      expect(uiContentMeta?.csp?.resourceDomains?.[0]).toBe(uiContentMeta?.csp?.frameDomains?.[0]);

      // 4. 空参数调用 preview_html({})
      const emptyCall = await client.callTool({ name: 'preview_html', arguments: {} });
      expect(emptyCall.isError).not.toBe(true);
      const emptySc = emptyCall.structuredContent as { previewOrigin: string; files: unknown[] };
      expect(emptySc.previewOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect('token' in emptySc).toBe(false);
      expect(Array.isArray(emptySc.files)).toBe(true);

      // 5. 指定文件路径调用 preview_html({ filePath }) 并通过内置 HTTP 服务验证 HTML + 静态资源
      const fileCall = await client.callTool({
        name: 'preview_html',
        arguments: { filePath: targetHtml, workspaceDir: siteRoot },
      });
      expect(fileCall.isError).not.toBe(true);
      const sc = fileCall.structuredContent as {
        previewOrigin: string;
        currentFile: { path: string; mountId: string; previewUrl: string };
        currentPreviewUrl: string;
        currentFingerprint: string;
      };
      expect(sc.currentFile.path).toBe(targetHtml);
      expect((fileCall.structuredContent as { deferredList: boolean }).deferredList).toBe(true);
      const listing = await client.callTool({ name: 'app_scan_html', arguments: { listOnly: true } });
      expect((listing.structuredContent as { files: Array<{path:string}> }).files.some(f => f.path === targetHtml)).toBe(true);
      expect(sc.currentPreviewUrl).toMatch(/^\/site\/[a-f0-9]{12}\//);

      // 无需 token 即可直接访问预览页并包含布局保护/标注注入脚本，静态资源 URL 保持原样
      const siteRes = await fetch(`${sc.previewOrigin}${sc.currentPreviewUrl}`);
      expect(siteRes.status).toBe(200);
      expect(siteRes.headers.get('content-type')).toContain('text/html');
      const siteHtml = await siteRes.text();
      expect(siteHtml).not.toContain('data-lhp-bridge="1"');
      expect(siteHtml).toContain('data-lhp-layout-guard="1"');
      expect(siteHtml).toContain('data-lhp-annotate="1"');
      expect(siteHtml).toContain('lhp:get-scroll');
      expect(siteHtml).toContain('lhp:shortcut');
      expect(siteHtml).toContain('href="style.css"');
      expect(siteHtml).toContain('src="images/pixel.png"');
      expect(siteHtml).not.toContain('?token=');

      // 验证关联静态资源无需 token 直接加载（兼容 innerHTML 动态插入 <img> 场景）
      const cssRes = await fetch(`${sc.previewOrigin}/site/${sc.currentFile.mountId}/output/design/style.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toContain('text/css');

      const pngRes = await fetch(`${sc.previewOrigin}/site/${sc.currentFile.mountId}/output/design/images/pixel.png`);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-type')).toContain('image/png');

      // 验证路径穿越拦截
      const traversalStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const u = new URL(sc.previewOrigin);
        const req = httpRequest(
          {
            hostname: u.hostname,
            port: Number(u.port),
            path: `/site/${sc.currentFile.mountId}/../../etc/passwd`,
            method: 'GET',
          },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          }
        );
        req.on('error', rejectStatus);
        req.end();
      });
      expect([403, 404]).toContain(traversalStatus);

      // 6. 验证 app_get_source 与 app_stat_html 及敏感路径拦截
      const srcCall = await client.callTool({ name: 'app_get_source', arguments: { filePath: targetHtml } });
      expect(srcCall.isError).not.toBe(true);
      expect((srcCall.structuredContent as { content: string }).content).toContain('核心标题');

      const statCall = await client.callTool({ name: 'app_stat_html', arguments: { filePath: targetHtml } });
      expect(statCall.isError).not.toBe(true);
      expect((statCall.structuredContent as { exists: boolean; fingerprint: string }).exists).toBe(true);

      // 验证 app_update_state 持久化与复位 findBarPos
      const posSetCall = await client.callTool({
        name: 'app_update_state',
        arguments: { findBarPos: { right: 120, top: 88 } },
      });
      expect(posSetCall.isError).not.toBe(true);
      expect(
        (posSetCall.structuredContent as { state?: { findBarPos?: { right: number; top: number } | null } }).state
          ?.findBarPos
      ).toEqual({ right: 120, top: 88 });

      const posResetCall = await client.callTool({
        name: 'app_update_state',
        arguments: { findBarPos: null },
      });
      expect(posResetCall.isError).not.toBe(true);
      expect(
        (posResetCall.structuredContent as { state?: { findBarPos?: { right: number; top: number } | null } }).state
          ?.findBarPos
      ).toBeNull();

      const forbiddenCall = await client.callTool({
        name: 'app_get_source',
        arguments: { filePath: join(homedir(), '.ssh', 'id_rsa') },
      });
      expect(forbiddenCall.isError).toBe(true);

      // 7. 验证 v2.1.0 file_viewer 工具与内容解析 / 内联暂存链路
      const fvCall = await client.callTool({
        name: 'view_html_file',
        arguments: { file: { name: 'demo.html', resourceUri: 'antigravity-file://uuid/demo.html' } },
      });
      expect(fvCall.isError).not.toBe(true);
      const fvSc = fvCall.structuredContent as {
        mode: string;
        previewOrigin: string;
        fileViewer: { name: string; resourceUri: string };
      };
      expect(fvSc.mode).toBe('file_viewer');
      expect(fvSc.fileViewer).toEqual({
        name: 'demo.html',
        resourceUri: 'antigravity-file://uuid/demo.html',
      });

      // 先让工作区目录被记住，再按 SHA-256 + 字节长度精准匹配工作区文件
      await client.callTool({
        name: 'app_scan_html',
        arguments: { customPath: siteRoot, rememberCustom: true },
      });
      const rawBytes = readFileSync(targetHtml);
      const realSha = createHash('sha256').update(rawBytes).digest('hex');

      const matchedCall = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: { fileName: 'demo.html', sha256: realSha, byteLength: rawBytes.byteLength },
      });
      expect(matchedCall.isError).not.toBe(true);
      const matchedSc = matchedCall.structuredContent as {
        matched: boolean;
        file?: { path: string };
        previewUrl?: string;
      };
      expect(matchedSc.matched).toBe(true);
      expect(matchedSc.file?.path).toBe(targetHtml);
      expect(matchedSc.previewUrl).toMatch(/^\/site\/[a-f0-9]{12}\//);

      const unmatchedCall = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: {
          fileName: 'demo.html',
          sha256: '0'.repeat(64),
          byteLength: rawBytes.byteLength,
        },
      });
      expect((unmatchedCall.structuredContent as { matched: boolean }).matched).toBe(false);

      const inlineHtmlSample = '<!doctype html><html><head><title>Inline</title></head><body><p>单文件内联内容</p></body></html>';
      const stageCall = await client.callTool({
        name: 'app_stage_inline_html',
        arguments: { html: inlineHtmlSample, fileName: 'inline.html' },
      });
      expect(stageCall.isError).not.toBe(true);
      const stageSc = stageCall.structuredContent as {
        previewOrigin: string;
        previewUrl: string;
      };
      expect(stageSc.previewUrl).toMatch(/^\/inline\/[a-f0-9]{16}$/);

      const inlineRes = await fetch(`${stageSc.previewOrigin}${stageSc.previewUrl}`);
      expect(inlineRes.status).toBe(200);
      expect(inlineRes.headers.get('content-type')).toContain('text/html');
      const inlineBody = await inlineRes.text();
      expect(inlineBody).toContain('单文件内联内容');
      expect(inlineBody).toContain('data-lhp-layout-guard="1"');
      expect(inlineBody).toContain('data-lhp-annotate="1"');
    } finally {
      await client.close();
    }
  });

  test('非工作区 HTML（brain 对话产物、recentFiles 与 file:// URI）通过 app_resolve_file_by_content 挂载完整相对资源站点', async () => {
    expect(existsSync(DIST_MCP_SERVER)).toBe(true);

    const fakeBrainDir = createTempDir('lhp-brain-');
    const dataDir = createTempDir('lhp-brain-data-');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // 场景 1：brain/<conv-1>/qa-report/index.html 引用同级 screenshots/shot.png
    const conv1ReportDir = join(fakeBrainDir, 'conv-1111', 'qa-report');
    mkdirSync(join(conv1ReportDir, 'screenshots'), { recursive: true });
    const conv1HtmlPath = join(conv1ReportDir, 'index.html');
    writeFileSync(
      conv1HtmlPath,
      '<!doctype html><html><head><title>QA 1</title></head><body><img src="screenshots/shot.png" /></body></html>'
    );
    writeFileSync(join(conv1ReportDir, 'screenshots', 'shot.png'), pngBytes);

    // 场景 2：brain/<conv-2>/qa-report/index.html 引用 ../qa-shots/shot.png，并存在 .system_generated/secret.txt
    const conv2Dir = join(fakeBrainDir, 'conv-2222');
    mkdirSync(join(conv2Dir, 'qa-report'), { recursive: true });
    mkdirSync(join(conv2Dir, 'qa-shots'), { recursive: true });
    mkdirSync(join(conv2Dir, '.system_generated'), { recursive: true });
    const conv2HtmlPath = join(conv2Dir, 'qa-report', 'index.html');
    writeFileSync(
      conv2HtmlPath,
      '<!doctype html><html><head><title>QA 2</title></head><body><img src="../qa-shots/shot.png" /></body></html>'
    );
    writeFileSync(join(conv2Dir, 'qa-shots', 'shot.png'), pngBytes);
    writeFileSync(join(conv2Dir, '.system_generated', 'secret.txt'), 'TOP_SECRET');

    // 场景 3：非工作区、非 brainDir 的任意目录文件，曾通过 preview_html({ filePath }) 打开
    const externalDir = createTempDir('lhp-ext-');
    mkdirSync(join(externalDir, 'assets'), { recursive: true });
    const extHtmlPath = join(externalDir, 'report.html');
    writeFileSync(
      extHtmlPath,
      '<!doctype html><html><head><title>Ext Report</title></head><body><img src="assets/demo.png" /></body></html>'
    );
    writeFileSync(join(externalDir, 'assets', 'demo.png'), pngBytes);

    // 场景 4：未扫描、非 brainDir 的文件通过 resourceUri (file://) 直接命中
    const uriDir = createTempDir('lhp-uri-');
    mkdirSync(join(uriDir, 'assets'), { recursive: true });
    const uriHtmlPath = join(uriDir, 'uri-page.html');
    writeFileSync(
      uriHtmlPath,
      '<!doctype html><html><head><title>URI Page</title></head><body><img src="assets/pic.png" /></body></html>'
    );
    writeFileSync(join(uriDir, 'assets', 'pic.png'), pngBytes);

    const transport = new StdioClientTransport({
      command: 'node',
      args: [DIST_MCP_SERVER, `--data-dir=${dataDir}`],
      env: {
        ...process.env,
        LHP_BRAIN_DIR: fakeBrainDir,
      },
      stderr: 'pipe',
    });

    const client = new Client(
      { name: 'lhp-brain-e2e-client', version: '1.0.0' },
      { capabilities: {} }
    );

    await client.connect(transport);
    try {
      // 验证场景 1：brain 同级相对路径
      const buf1 = readFileSync(conv1HtmlPath);
      const sha1 = createHash('sha256').update(buf1).digest('hex');
      const res1 = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: { fileName: 'index.html', sha256: sha1, byteLength: buf1.byteLength },
      });
      expect(res1.isError).not.toBe(true);
      const sc1 = res1.structuredContent as {
        matched: boolean;
        previewOrigin: string;
        file?: { path: string; mountId: string };
        previewUrl?: string;
        state?: { recentRoots: string[] };
      };
      expect(sc1.matched).toBe(true);
      expect(sc1.file?.path).toBe(conv1HtmlPath);
      expect(sc1.previewUrl).toMatch(/^\/site\/[a-f0-9]{12}\/index\.html$/);
      expect(sc1.state?.recentRoots ?? []).not.toContain(fakeBrainDir);

      const shot1Res = await fetch(
        `${sc1.previewOrigin}/site/${sc1.file!.mountId}/screenshots/shot.png`
      );
      expect(shot1Res.status).toBe(200);
      expect(shot1Res.headers.get('content-type')).toContain('image/png');

      // 验证场景 2：brain 上级相对路径 ../qa-shots/ 并校验 .system_generated 403 防护
      const buf2 = readFileSync(conv2HtmlPath);
      const sha2 = createHash('sha256').update(buf2).digest('hex');
      const res2 = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: { fileName: 'index.html', sha256: sha2, byteLength: buf2.byteLength },
      });
      expect(res2.isError).not.toBe(true);
      const sc2 = res2.structuredContent as {
        matched: boolean;
        previewOrigin: string;
        file?: { path: string; mountId: string };
        previewUrl?: string;
      };
      expect(sc2.matched).toBe(true);
      expect(sc2.file?.path).toBe(conv2HtmlPath);
      expect(sc2.previewUrl).toMatch(/^\/site\/[a-f0-9]{12}\/qa-report\/index\.html$/);

      const shot2Res = await fetch(
        `${sc2.previewOrigin}/site/${sc2.file!.mountId}/qa-shots/shot.png`
      );
      expect(shot2Res.status).toBe(200);

      const secretRes = await fetch(
        `${sc2.previewOrigin}/site/${sc2.file!.mountId}/.system_generated/secret.txt`
      );
      expect(secretRes.status).toBe(403);

      // 验证场景 3：通过 preview_html({ filePath }) 记入 recentFiles 后再次命中
      await client.callTool({
        name: 'preview_html',
        arguments: { filePath: extHtmlPath },
      });
      const buf3 = readFileSync(extHtmlPath);
      const sha3 = createHash('sha256').update(buf3).digest('hex');
      const res3 = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: { fileName: 'report.html', sha256: sha3, byteLength: buf3.byteLength },
      });
      const sc3 = res3.structuredContent as {
        matched: boolean;
        previewOrigin: string;
        file?: { path: string; mountId: string };
      };
      expect(sc3.matched).toBe(true);
      expect(sc3.file?.path).toBe(extHtmlPath);
      const asset3Res = await fetch(
        `${sc3.previewOrigin}/site/${sc3.file!.mountId}/assets/demo.png`
      );
      expect(asset3Res.status).toBe(200);

      // 验证场景 4：传入 file:// resourceUri 直接命中
      const buf4 = readFileSync(uriHtmlPath);
      const sha4 = createHash('sha256').update(buf4).digest('hex');
      const res4 = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: {
          fileName: 'uri-page.html',
          sha256: sha4,
          byteLength: buf4.byteLength,
          resourceUri: pathToFileURL(uriHtmlPath).href,
        },
      });
      const sc4 = res4.structuredContent as {
        matched: boolean;
        previewOrigin: string;
        file?: { path: string; mountId: string };
      };
      expect(sc4.matched).toBe(true);
      expect(sc4.file?.path).toBe(uriHtmlPath);
      const asset4Res = await fetch(
        `${sc4.previewOrigin}/site/${sc4.file!.mountId}/assets/pic.png`
      );
      expect(asset4Res.status).toBe(200);
    } finally {
      await client.close();
    }
  });

  test('app_copy_image 端到端复制本地站点图片、Base64 图片并拦截越权与非图片路径', async () => {
    expect(existsSync(DIST_MCP_SERVER)).toBe(true);

    const siteRoot = createTempDir('lhp-copy-site-');
    mkdirSync(join(siteRoot, 'output', 'design', 'images'), { recursive: true });
    mkdirSync(join(siteRoot, '.system_generated'), { recursive: true });

    const htmlPath = join(siteRoot, 'output', 'design', 'gallery.html');
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const pngPath = join(siteRoot, 'output', 'design', 'images', 'pixel.png');
    const cssPath = join(siteRoot, 'output', 'design', 'style.css');
    const secretPngPath = join(siteRoot, '.system_generated', 'secret.png');

    writeFileSync(htmlPath, '<!doctype html><html><head><title>Gallery</title></head><body><img src="images/pixel.png" /></body></html>');
    writeFileSync(pngPath, pngBytes);
    writeFileSync(cssPath, 'body { color: #111; }');
    writeFileSync(secretPngPath, pngBytes);

    const dataDir = createTempDir('lhp-copy-data-');
    const clipOutDir = createTempDir('lhp-copy-out-');
    const clipOutFile = join(clipOutDir, 'clipboard.bin');

    const transport = new StdioClientTransport({
      command: 'node',
      args: [DIST_MCP_SERVER, `--data-dir=${dataDir}`],
      env: {
        ...process.env,
        LHP_TEST_CLIPBOARD_OUT: clipOutFile,
      },
      stderr: 'pipe',
    });

    const client = new Client(
      { name: 'lhp-copy-e2e-client', version: '1.0.0' },
      { capabilities: {} }
    );

    await client.connect(transport);
    try {
      const openCall = await client.callTool({
        name: 'preview_html',
        arguments: { filePath: htmlPath, workspaceDir: siteRoot },
      });
      expect(openCall.isError).not.toBe(true);
      const openSc = openCall.structuredContent as {
        currentFile: { mountId: string };
      };
      const mountId = openSc.currentFile.mountId;

      // 1. 通过 sitePath 复制本地磁盘光栅图片
      const copySiteRes = await client.callTool({
        name: 'app_copy_image',
        arguments: {
          sitePath: `/site/${mountId}/output/design/images/pixel.png`,
        },
      });
      expect(copySiteRes.isError).not.toBe(true);
      const copySiteSc = copySiteRes.structuredContent as { ok: boolean; bytes: number; mimeType: string };
      expect(copySiteSc.ok).toBe(true);
      expect(copySiteSc.bytes).toBe(pngBytes.byteLength);
      expect(copySiteSc.mimeType).toBe('image/png');
      expect(readFileSync(clipOutFile).equals(pngBytes)).toBe(true);

      // 2. 通过 dataBase64 复制前端栅格化图片
      const altPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9QzwAEjDAGNzYAAIoaB/5yJ0gAAAAASUVORK5CYII=',
        'base64'
      );
      const copyB64Res = await client.callTool({
        name: 'app_copy_image',
        arguments: {
          dataBase64: `data:image/png;base64,${altPng.toString('base64')}`,
        },
      });
      expect(copyB64Res.isError).not.toBe(true);
      expect(readFileSync(clipOutFile).equals(altPng)).toBe(true);

      // 3. 安全边界拦截：路径穿越、.system_generated、非图片文件、SVG 与非法输入均应失败
      for (const badArgs of [
        {},
        { sitePath: `/site/${mountId}/../../etc/passwd` },
        { sitePath: `/site/${mountId}/.system_generated/secret.png` },
        { sitePath: `/site/${mountId}/output/design/style.css` },
        { sitePath: `/site/${mountId}/output/design/gallery.html` },
        { dataBase64: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' },
        { dataBase64: 'not-valid-base64!!!' },
      ]) {
        const badRes = await client.callTool({
          name: 'app_copy_image',
          arguments: badArgs,
        });
        expect(badRes.isError).toBe(true);
      }
    } finally {
      await client.close();
    }
  });

  test('非 brain 工作区 ../ 相对图片在空 recentRoots 与 workspaceDir 持久化下均可 200 加载', async () => {
    expect(existsSync(DIST_MCP_SERVER)).toBe(true);

    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );

    const projRoot = createTempDir('lhp-parent-rel-');
    mkdirSync(join(projRoot, 'work', 'assets'), { recursive: true });
    mkdirSync(join(projRoot, 'work', 'output'), { recursive: true });
    const htmlPath = join(projRoot, 'work', 'output', 'replace-report.html');
    writeFileSync(
      htmlPath,
      '<!doctype html><html><head><title>Replace Report</title></head><body><img src="../assets/zh.png" /></body></html>'
    );
    writeFileSync(join(projRoot, 'work', 'assets', 'zh.png'), pngBytes);

    const dataDir = createTempDir('lhp-parent-rel-data-');
    const transport = new StdioClientTransport({
      command: 'node',
      args: [DIST_MCP_SERVER, `--data-dir=${dataDir}`],
      stderr: 'pipe',
    });

    const client = new Client(
      { name: 'lhp-parent-rel-e2e-client', version: '1.0.0' },
      { capabilities: {} }
    );

    await client.connect(transport);
    try {
      // 场景 A：从未调过 preview_html（recentRoots 为空），直接通过 file:// resourceUri 解析打开
      const buf = readFileSync(htmlPath);
      const sha = createHash('sha256').update(buf).digest('hex');
      const resolveRes = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: {
          fileName: 'replace-report.html',
          sha256: sha,
          byteLength: buf.byteLength,
          resourceUri: pathToFileURL(htmlPath).href,
        },
      });
      expect(resolveRes.isError).not.toBe(true);
      const resolveSc = resolveRes.structuredContent as {
        matched: boolean;
        previewOrigin: string;
        file?: { mountId: string; root: string };
        previewUrl?: string;
      };
      expect(resolveSc.matched).toBe(true);
      expect(resolveSc.previewUrl).toContain('output/replace-report.html');
      const assetResA = await fetch(
        `${resolveSc.previewOrigin}/site/${resolveSc.file!.mountId}/assets/zh.png`
      );
      expect(assetResA.status).toBe(200);

      // 场景 B：调用 preview_html({ filePath, workspaceDir }) 持久化 recentRoots，随后 app_open_html 保持外层根
      const previewRes = await client.callTool({
        name: 'preview_html',
        arguments: { filePath: htmlPath, workspaceDir: projRoot },
      });
      expect(previewRes.isError).not.toBe(true);
      const previewSc = previewRes.structuredContent as {
        state: { recentRoots: string[] };
      };
      expect(previewSc.state.recentRoots).toContain(projRoot);

      const reopenRes = await client.callTool({
        name: 'app_open_html',
        arguments: { filePath: htmlPath },
      });
      expect(reopenRes.isError).not.toBe(true);
      const reopenSc = reopenRes.structuredContent as {
        previewOrigin: string;
        file?: { mountId: string; root: string };
        previewUrl?: string;
      };
      expect(reopenSc.file?.root).toBe(projRoot);
      expect(reopenSc.previewUrl).toContain('/work/output/replace-report.html');
      const assetResB = await fetch(
        `${reopenSc.previewOrigin}/site/${reopenSc.file!.mountId}/work/assets/zh.png`
      );
      expect(assetResB.status).toBe(200);
    } finally {
      await client.close();
    }
  });

  test('app_resolve_file_by_name 可绕过 10 MiB 限制直接挂载超大 HTML 并通过 HTTP 读回', async () => {
    expect(existsSync(DIST_MCP_SERVER)).toBe(true);
    const caseRoot = createTempDir('lhp-large-report-');
    const outDir = join(caseRoot, 'output');
    const assetsDir = join(outDir, 'big-report-assets');
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, 'sample.txt'), 'ok-asset', 'utf-8');

    const largeHtmlPath = join(outDir, 'big-report.html');
    const padSize = 10 * 1024 * 1024 + 512 * 1024;
    const htmlContent = `<!doctype html><html><body><h1>Huge Report</h1><!--${'A'.repeat(padSize)}--></body></html>`;
    writeFileSync(largeHtmlPath, htmlContent, 'utf-8');
    const byteLength = Buffer.byteLength(htmlContent, 'utf-8');
    expect(byteLength).toBeGreaterThan(10 * 1024 * 1024);

    const dataDir = createTempDir('lhp-large-report-data-');
    const transport = new StdioClientTransport({
      command: 'node',
      args: [DIST_MCP_SERVER, `--data-dir=${dataDir}`],
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'lhp-large-file-client', version: '1.0.0' },
      { capabilities: {} }
    );
    await client.connect(transport);
    try {
      const res = await client.callTool({
        name: 'app_resolve_file_by_name',
        arguments: {
          fileName: 'big-report.html',
          resourceUri: pathToFileURL(largeHtmlPath).href,
          byteLength,
        },
      });
      expect(res.isError).not.toBe(true);
      const sc = res.structuredContent as {
        matched: boolean;
        previewOrigin: string;
        file?: { path: string; mountId: string };
        previewUrl?: string;
      };
      expect(sc.matched).toBe(true);
      expect(sc.file?.path).toBe(largeHtmlPath);
      expect(sc.previewUrl).toContain('big-report.html');

      const httpRes = await fetch(
        `${sc.previewOrigin}${sc.previewUrl}`
      );
      expect(httpRes.status).toBe(200);
      const body = await httpRes.text();
      expect(body).toContain('Huge Report');

      const assetRes = await fetch(
        `${sc.previewOrigin}/site/${sc.file!.mountId}/big-report-assets/sample.txt`
      );
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toBe('ok-asset');
    } finally {
      await client.close();
    }
  });

  test('openTabs 与 activeTab 持久化、敏感路径过滤及 preview_html 恢复与增量切换', async () => {
    const siteRoot = createTempDir('lhp-tabs-site-');
    mkdirSync(join(siteRoot, 'pages'), { recursive: true });
    const firstHtml = join(siteRoot, 'pages', 'first.html');
    const secondHtml = join(siteRoot, 'pages', 'second.html');
    const thirdHtml = join(siteRoot, 'pages', 'third.html');
    writeFileSync(firstHtml, '<title>First Tab</title><h1>First</h1>');
    writeFileSync(secondHtml, '<title>Second Tab</title><h1>Second</h1>');
    writeFileSync(thirdHtml, '<title>Third Tab</title><h1>Third</h1>');

    const dataDir = createTempDir('lhp-tabs-data-');
    const transport = new StdioClientTransport({
      command: 'node',
      args: [DIST_MCP_SERVER, `--data-dir=${dataDir}`],
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'lhp-tabs-client', version: '1.0.0' },
      { capabilities: {} }
    );
    await client.connect(transport);
    try {
      const forbiddenPath = join(homedir(), '.ssh', 'id_rsa');
      const missingHtml = join(siteRoot, 'pages', 'deleted.html');

      const updateRes = await client.callTool({
        name: 'app_update_state',
        arguments: {
          openTabs: [firstHtml, secondHtml, forbiddenPath, missingHtml, firstHtml],
          activeTab: secondHtml,
        },
      });
      expect(updateRes.isError).not.toBe(true);
      const updatedState = (
        updateRes.structuredContent as {
          state?: { openTabs?: string[]; activeTab?: string };
        }
      ).state;
      // 敏感路径被过滤且去重
      expect(updatedState?.openTabs).toEqual([firstHtml, secondHtml, missingHtml]);
      expect(updatedState?.activeTab).toBe(secondHtml);

      // 无参打开 preview_html：恢复 activeTab 并过滤已不存在文件
      const restoreRes = await client.callTool({
        name: 'preview_html',
        arguments: {},
      });
      expect(restoreRes.isError).not.toBe(true);
      const restoreSc = restoreRes.structuredContent as {
        currentFile?: { path: string };
        openTabFiles?: Array<{ path: string; previewUrl: string }>;
        state?: { openTabs?: string[]; activeTab?: string };
      };
      expect(restoreSc.currentFile?.path).toBe(secondHtml);
      expect(restoreSc.openTabFiles?.map((t) => t.path)).toEqual([firstHtml, secondHtml]);
      expect(restoreSc.state?.openTabs).toEqual([firstHtml, secondHtml]);
      expect(restoreSc.openTabFiles?.every((t) => t.previewUrl.startsWith('/site/'))).toBe(true);

      // 显式指定第三个文件：currentFile 切到 thirdHtml，同时仍返回原有 openTabFiles
      const switchRes = await client.callTool({
        name: 'preview_html',
        arguments: { filePath: thirdHtml },
      });
      expect(switchRes.isError).not.toBe(true);
      const switchSc = switchRes.structuredContent as {
        currentFile?: { path: string };
        openTabFiles?: Array<{ path: string }>;
      };
      expect(switchSc.currentFile?.path).toBe(thirdHtml);
      expect(switchSc.openTabFiles?.map((t) => t.path)).toEqual([firstHtml, secondHtml]);

      // 显式传入目录：优先打开目录扫描结果而非旧 activeTab
      const dirRes = await client.callTool({
        name: 'preview_html',
        arguments: { filePath: join(siteRoot, 'pages') },
      });
      expect(dirRes.isError).not.toBe(true);
      const dirSc = dirRes.structuredContent as {
        currentFile?: { path: string };
        openTabFiles?: Array<{ path: string }>;
      };
      expect([firstHtml, secondHtml, thirdHtml]).toContain(dirSc.currentFile?.path);
      expect(dirSc.openTabFiles?.map((t) => t.path)).toEqual([firstHtml, secondHtml]);
    } finally {
      await client.close();
    }
  });
});
