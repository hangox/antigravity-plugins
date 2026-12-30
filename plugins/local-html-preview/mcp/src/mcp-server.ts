import { Background } from '../../../../shared/background.ts';
import type { tasks } from './tasks.ts';
/**
 * Local HTML Preview MCP Server
 * - 通过 stdio 提供 MCP 工具与 ui://local-html-preview/app.html MCP App 视图资源
 * - 内置只监听 127.0.0.1 的静态预览 HTTP 服务（/site/<mountId>/...），并通过 CSP frameDomains/connectDomains 授权
 * - 严禁向 stdout 写入任何非 MCP JSON-RPC 的日志，所有日志统一走 console.error（stderr）
 */

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  COPYABLE_RASTER_IMAGE_EXTS,
  MAX_CLIPBOARD_IMAGE_BYTES,
  copyImageBufferToClipboard,
  parseBase64ImageInput,
} from './clipboard-image.ts';
import { installProcessLifecycleGuard } from '../../../../shared/lifecycle-guard.ts';
import {
  MAX_INLINE_HTML_BYTES,
  MAX_OPEN_TABS,
  MAX_RECENT_FILES,
  MAX_RECENT_ROOTS,
  enrichFileWithMount,
  loadPersistedState,
  openInExternalBrowser,
  pushRecentUnique,
  resolveSiteAssetPath,
  savePersistedState,
  startPreviewHttpServer,
  validateTargetFilePath,
  type EnrichedHtmlFile,
  type PersistedState,
  type PreviewHttpHandle,
} from './preview-http.ts';
import {
  HTML_FILE_VIEWER_EXTENSIONS,
  buildHtmlFileRecord,
  findHtmlCandidatesViaSpotlight,
  inferProjectMountRoot,
  isHtmlFilename,
  isOverlyBroadMountRoot,
  isPathAllowed,
  isPathInsideRoot,
  isSameFilename,
  readHtmlSourceSafely,
  resolveInputPath,
  resolveRealPathSafely,
  toPosixRelativePath,
} from './scanner.ts';

const SERVER_NAME = 'local-html-preview';
const SERVER_VERSION = '2.5.0';
const APP_URI = 'ui://local-html-preview/app.html';
const MAX_SOURCE_BYTES = Math.floor(1.5 * 1024 * 1024);

/** 解析命令行 --data-dir 参数 */
function parseDataDirArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && i + 1 < argv.length && argv[i + 1].trim()) {
      return resolve(argv[i + 1].trim());
    }
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) {
        return resolve(val);
      }
    }
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'local-html-preview');
}

/** 定位构建后的 dist/ui.html（优先环境变量 LHP_APP_HTML 便于开发热迭代） */
function resolveUiHtmlPath(): string {
  const envPath = process.env.LHP_APP_HTML?.trim();
  if (envPath && existsSync(envPath)) {
    return envPath;
  }
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(currentDir, 'ui.html'),
    join(currentDir, '..', 'dist', 'ui.html'),
    join(currentDir, '..', '..', 'dist', 'ui.html'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return join(currentDir, '..', 'dist', 'ui.html');
}

export interface PreviewSessionOptions {
  dataDir?: string;
  brainDir?: string;
  uiHtmlPath?: string;
  previewPort?: number;
  enableSpotlight?: boolean;
  openExternalFn?: (absFilePath: string) => Promise<void>;
  copyImageFn?: (buffer: Buffer, mimeType: string) => Promise<void>;
}

export interface PreviewMcpRuntime {
  server: McpServer;
  previewHttp: PreviewHttpHandle;
  close: () => Promise<void>;
}

/** 创建 MCP Server 与内置静态预览服务 */
export async function createPreviewMcpRuntime(
  options: PreviewSessionOptions = {}
): Promise<PreviewMcpRuntime> {
  const background = new Background<typeof tasks>(import.meta.url);
  const dataDir =
    options.dataDir ??
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'local-html-preview');
  const brainDir =
    options.brainDir ??
    (process.env.LHP_BRAIN_DIR?.trim() || join(homedir(), '.gemini', 'antigravity', 'brain'));
  const statePath = join(dataDir, 'state.json');
  const uiHtmlPath = options.uiHtmlPath ?? resolveUiHtmlPath();
  const openExternal = options.openExternalFn ?? openInExternalBrowser;
  const copyImage = options.copyImageFn ?? copyImageBufferToClipboard;
  const enableSpotlight = options.enableSpotlight ?? process.platform === 'darwin';

  const previewHttp = await startPreviewHttpServer({
    port: options.previewPort ?? 0,
  });

  let state: PersistedState = loadPersistedState(statePath);
  let cachedUiHtml: { path: string; mtimeMs: number; size: number; html: string } | null = null;

  /** 按 mtimeMs+size 缓存读取 ui.html */
  const loadUiHtml = (): string => {
    if (!existsSync(uiHtmlPath)) {
      throw new Error(`找不到构建后的 UI 资源文件：${uiHtmlPath}`);
    }
    const st = statSync(uiHtmlPath);
    if (
      !cachedUiHtml ||
      cachedUiHtml.path !== uiHtmlPath ||
      cachedUiHtml.mtimeMs !== st.mtimeMs ||
      cachedUiHtml.size !== st.size
    ) {
      cachedUiHtml = {
        path: uiHtmlPath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        html: readFileSync(uiHtmlPath, 'utf-8'),
      };
    }
    return cachedUiHtml.html;
  };

  /** 后台静默分片预热根目录 HTML 索引（不阻塞当前 RPC） */
  const scheduleWarmRoots = (roots: string[]): void => {
    const targets = roots.filter(
      (r) => r && !isOverlyBroadMountRoot(r) && !(brainDir && isPathInsideRoot(r, brainDir))
    );
    if (targets.length === 0) return;
    void (async () => {
      for (const root of targets.slice(0, 4)) {
        await background.run('warmHtmlIndexAsync', root);
      }
    })().catch(() => {});
  };

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { resources: {}, tools: {} } }
  );

  /** 安全读取客户端声明的工作区根目录（不支持或失败时回退空数组） */
  async function getClientRootPaths(): Promise<string[]> {
    try {
      const caps = server.server.getClientCapabilities();
      if (!caps?.roots) {
        return [];
      }
      const res = await server.server.listRoots();
      const roots = Array.isArray(res?.roots) ? res.roots : [];
      const paths: string[] = [];
      for (const r of roots) {
        const resolved = typeof r?.uri === 'string' ? resolveInputPath(r.uri) : null;
        if (resolved && isPathAllowed(resolved) && existsSync(resolved)) {
          try {
            if (statSync(resolved).isDirectory() && !paths.includes(resolved)) {
              paths.push(resolved);
            }
          } catch {
            // 忽略不可访问根目录
          }
        }
      }
      return paths;
    } catch {
      return [];
    }
  }

  /** 汇总客户端工作区根目录与历史记住目录 */
  async function collectKnownRoots(extraDirs: string[] = []): Promise<string[]> {
    const rootSet = new Set<string>();
    const pushDir = (raw: string) => {
      const resolved = resolveInputPath(raw);
      if (!resolved || !isPathAllowed(resolved) || !existsSync(resolved)) {
        return;
      }
      try {
        if (statSync(resolved).isDirectory()) {
          rootSet.add(resolved);
        }
      } catch {
        // 忽略无效目录
      }
    };

    for (const dir of extraDirs) {
      pushDir(dir);
    }
    const clientRoots = await getClientRootPaths();
    for (const dir of clientRoots) {
      pushDir(dir);
    }
    for (const saved of state.recentRoots) {
      pushDir(saved);
    }
    return [...rootSet];
  }

  /** 清理已失效的历史最近文件记录 */
  function pruneRecentFiles(): void {
    const valid = state.recentFiles.filter(
      (f) => isPathAllowed(f) && existsSync(f) && isHtmlFilename(f)
    );
    if (valid.length !== state.recentFiles.length) {
      state.recentFiles = valid;
      savePersistedState(statePath, state);
    }
  }

  /** 解析并挂载持久化保存的已打开标签列表（跳过指纹计算以保证启动速度） */
  function resolveOpenTabFiles(knownRoots: string[]): EnrichedHtmlFile[] {
    const validPaths: string[] = [];
    const seen = new Set<string>();
    const mountedRoots = previewHttp.registry
      .listRootPaths()
      .filter((r) => !(brainDir && isPathInsideRoot(r, brainDir)));

    for (const raw of state.openTabs) {
      const resolved = resolveInputPath(raw);
      if (!resolved || seen.has(resolved) || !isPathAllowed(resolved) || !isHtmlFilename(resolved)) {
        continue;
      }
      if (!existsSync(resolved)) {
        continue;
      }
      try {
        if (!statSync(resolved).isFile()) {
          continue;
        }
      } catch {
        continue;
      }
      seen.add(resolved);
      validPaths.push(resolved);
      if (validPaths.length >= MAX_OPEN_TABS) {
        break;
      }
    }

    let nextActiveTab = state.activeTab;
    if (nextActiveTab) {
      const resolvedActive = resolveInputPath(nextActiveTab);
      if (
        !resolvedActive ||
        !isPathAllowed(resolvedActive) ||
        !isHtmlFilename(resolvedActive) ||
        !existsSync(resolvedActive)
      ) {
        nextActiveTab = '';
      } else {
        try {
          nextActiveTab = statSync(resolvedActive).isFile() ? resolvedActive : '';
        } catch {
          nextActiveTab = '';
        }
      }
    }

    const tabsChanged =
      validPaths.length !== state.openTabs.length ||
      validPaths.some((p, i) => p !== state.openTabs[i]) ||
      nextActiveTab !== state.activeTab;
    if (tabsChanged) {
      state.openTabs = validPaths;
      state.activeTab = nextActiveTab;
      savePersistedState(statePath, state);
    }

    const tabFiles: EnrichedHtmlFile[] = [];
    for (const absFile of validPaths) {
      const inBrain = Boolean(brainDir && isPathInsideRoot(absFile, brainDir));
      const inferredRoot = inferProjectMountRoot(absFile, undefined, brainDir);
      const candidateRoots = inBrain
        ? [inferredRoot]
        : [...knownRoots, ...mountedRoots, inferredRoot];
      const mounted = previewHttp.registry.mountForFile(absFile, candidateRoots);
      if (!mounted) {
        continue;
      }
      const record = buildHtmlFileRecord(absFile, mounted.rootDir);
      if (record) {
        tabFiles.push({
          ...record,
          mountId: mounted.entry.mountId,
          previewUrl: previewHttp.registry.buildPreviewUrl(mounted.entry.mountId, record.relPath),
        });
      }
    }

    return tabFiles;
  }

  /** 扫描并（可选）打开指定目录/文件，构造完整前端负载 */
  async function listFiles(scanInputs: string[]): Promise<EnrichedHtmlFile[]> {
    const scanned = await background.run('scanHtmlFiles', scanInputs);
    const enrichedFiles: EnrichedHtmlFile[] = [];
    for (const item of scanned) {
      const enriched = enrichFileWithMount(item, previewHttp.registry);
      if (enriched) {
        enrichedFiles.push(enriched);
      }
    }

    return enrichedFiles;
  }

  async function scanAndBuildPayload(params: {
    deferList?: boolean;
    customPath?: string;
    workspaceDir?: string;
    rememberCustom?: boolean;
  }): Promise<{
    files: EnrichedHtmlFile[];
    openTabFiles: EnrichedHtmlFile[];
    roots: string[];
    directFile: EnrichedHtmlFile | null;
    currentFile: EnrichedHtmlFile | null;
    currentPreviewUrl: string;
    currentFingerprint: string;
  }> {
    const extraDirs: string[] = [];
    if (params.workspaceDir) {
      const resolvedWs = resolveInputPath(params.workspaceDir);
      if (
        resolvedWs &&
        isPathAllowed(resolvedWs) &&
        existsSync(resolvedWs) &&
        !isOverlyBroadMountRoot(resolvedWs) &&
        !(brainDir && isPathInsideRoot(resolvedWs, brainDir))
      ) {
        try {
          if (statSync(resolvedWs).isDirectory()) {
            extraDirs.push(resolvedWs);
            if (params.rememberCustom !== false) {
              state.recentRoots = pushRecentUnique(state.recentRoots, resolvedWs, MAX_RECENT_ROOTS);
              savePersistedState(statePath, state);
            }
          }
        } catch {
          // 忽略不可访问的 workspaceDir
        }
      }
    }
    const scanInputs = await collectKnownRoots(extraDirs);
    let directFile: EnrichedHtmlFile | null = null;

    const customPathRaw = params.customPath?.trim() || '';
    if (customPathRaw) {
      const resolvedCustom = resolveInputPath(customPathRaw);
      if (!resolvedCustom) {
        throw new Error('路径必须是有效的本地绝对路径（如 /path/to/file.html 或 file:// URI）');
      }
      if (!isPathAllowed(resolvedCustom)) {
        throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
      }
      if (!existsSync(resolvedCustom)) {
        throw new Error(`路径不存在：${resolvedCustom}`);
      }
      const st = statSync(resolvedCustom);
      if (st.isDirectory()) {
        if (!scanInputs.includes(resolvedCustom)) {
          scanInputs.unshift(resolvedCustom);
        }
        if (params.rememberCustom !== false) {
          state.recentRoots = pushRecentUnique(state.recentRoots, resolvedCustom, MAX_RECENT_ROOTS);
          savePersistedState(statePath, state);
        }
      } else if (st.isFile()) {
        if (!isHtmlFilename(resolvedCustom)) {
          throw new Error(`暂不支持非 HTML 文件：${basename(resolvedCustom)}`);
        }
        const inBrain = Boolean(brainDir && isPathInsideRoot(resolvedCustom, brainDir));
        const inferredRoot = inferProjectMountRoot(resolvedCustom, undefined, brainDir);
        const fileCandidateRoots = inBrain ? [inferredRoot] : [...scanInputs, inferredRoot];
        const mounted = previewHttp.registry.mountForFile(resolvedCustom, fileCandidateRoots);
        if (!mounted) {
          throw new Error('无法挂载该文件所在目录');
        }
        const record = buildHtmlFileRecord(resolvedCustom, mounted.rootDir);
        if (record) {
          directFile = {
            ...record,
            mountId: mounted.entry.mountId,
            previewUrl: previewHttp.registry.buildPreviewUrl(mounted.entry.mountId, record.relPath),
          };
        }
        if (!inBrain && !scanInputs.includes(mounted.rootDir)) {
          scanInputs.push(mounted.rootDir);
        }
      } else {
        throw new Error('目标路径既不是目录也不是普通文件');
      }
    }

    for (const rootDir of scanInputs) {
      previewHttp.registry.mount(rootDir);
    }

    const enrichedFiles: EnrichedHtmlFile[] = directFile && params.deferList ? [] : await listFiles(scanInputs);

    if (directFile && !enrichedFiles.some((f) => f.path === directFile!.path)) {
      enrichedFiles.unshift(directFile);
    }

    pruneRecentFiles();
    const openTabFiles = resolveOpenTabFiles(scanInputs);

    // 按优先级挑选当前文件：
    // - 显式传入文件：directFile
    // - 显式传入目录：enrichedFiles[0]（保持打开目录扫描结果语义）
    // - 无 customPath：activeTab > openTabFiles[0] > enrichedFiles[0] > lastFile
    let targetPath = directFile?.path || '';
    if (!targetPath && !customPathRaw) {
      if (
        state.activeTab &&
        isPathAllowed(state.activeTab) &&
        existsSync(state.activeTab) &&
        isHtmlFilename(state.activeTab)
      ) {
        targetPath = state.activeTab;
      } else if (openTabFiles.length > 0) {
        targetPath = openTabFiles[0].path;
      }
    }
    if (!targetPath && enrichedFiles.length > 0) {
      targetPath = enrichedFiles[0].path;
    } else if (
      !targetPath &&
      state.lastFile &&
      isPathAllowed(state.lastFile) &&
      existsSync(state.lastFile) &&
      isHtmlFilename(state.lastFile)
    ) {
      targetPath = state.lastFile;
    }

    let currentFile: EnrichedHtmlFile | null = null;
    let currentPreviewUrl = '';
    let currentFingerprint = '';

    if (targetPath) {
      const opened = await openHtmlRecord(targetPath, scanInputs);
      currentFile = opened.file;
      currentPreviewUrl = opened.previewUrl;
      currentFingerprint = opened.fingerprint;
      if (currentFile && !enrichedFiles.some((f) => f.path === currentFile!.path)) {
        enrichedFiles.unshift(currentFile);
      }
    }

    return {
      files: enrichedFiles,
      openTabFiles,
      roots: scanInputs,
      directFile,
      currentFile,
      currentPreviewUrl,
      currentFingerprint,
    };
  }

  /** 挂载并记录打开单个 HTML 文件 */
  async function openHtmlRecord(
    rawFilePath: string,
    knownRoots?: string[],
    htmlBuf?: Buffer
  ): Promise<{
    file: EnrichedHtmlFile | null;
    previewUrl: string;
    mtimeMs: number;
    fingerprint: string;
  }> {
    const absFile = validateTargetFilePath(rawFilePath, { requireHtml: true });
    const inBrain = Boolean(brainDir && isPathInsideRoot(absFile, brainDir));
    const inferredRoot = inferProjectMountRoot(absFile, htmlBuf, brainDir);
    const candidateRoots = inBrain
      ? [inferredRoot]
      : [
          ...(knownRoots ?? (await collectKnownRoots())),
          ...previewHttp.registry
            .listRootPaths()
            .filter((r) => !(brainDir && isPathInsideRoot(r, brainDir))),
          inferredRoot,
        ];
    const mounted = previewHttp.registry.mountForFile(absFile, candidateRoots);
    if (!mounted) {
      throw new Error('无法挂载文件所在目录');
    }
    const relPath = toPosixRelativePath(mounted.rootDir, absFile);
    const previewUrl = previewHttp.registry.buildPreviewUrl(mounted.entry.mountId, relPath);
    const record = buildHtmlFileRecord(absFile, mounted.rootDir);
    const fp = await background.run('computePreviewFingerprint', absFile);

    state.lastFile = absFile;
    state.recentFiles = pushRecentUnique(state.recentFiles, absFile, MAX_RECENT_FILES);
    savePersistedState(statePath, state);

    const file: EnrichedHtmlFile | null = record
      ? {
          ...record,
          mountId: mounted.entry.mountId,
          previewUrl,
        }
      : null;

    scheduleWarmRoots([mounted.rootDir]);

    return {
      file,
      previewUrl,
      mtimeMs: fp.mtimeMs,
      fingerprint: fp.fingerprint,
    };
  }

  // 1. 注册 MCP App 单文件 HTML UI 资源
  const uiResourceMeta = {
    prefersBorder: false,
    permissions: {
      clipboardWrite: {},
    },
    csp: {
      frameDomains: [previewHttp.origin],
      connectDomains: [previewHttp.origin],
      resourceDomains: [previewHttp.origin],
    },
  };

  registerAppResource(
    server,
    'Local HTML Preview',
    APP_URI,
    {
      description: 'Local HTML Preview interactive UI with Comment/Quote annotation sync',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: uiResourceMeta },
    },
    async () => {
      const html = loadUiHtml();
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: uiResourceMeta },
          },
        ],
      };
    }
  );

  // 2. 注册主入口工具 preview_html（模型与辅助面板入口均可调用）
  registerAppTool(
    server,
    'preview_html',
    {
      title: 'Local HTML Preview',
      description:
        '在 Antigravity 右侧辅助面板预览本地 HTML 文件或扫描工作区 HTML 设计稿/QA 报告，并支持通过 Comment (C) / Quote (⌘L) 将页面批注挂起至聊天输入框。',
      inputSchema: z.object({
        filePath: z.string().optional().describe('要预览的本地 .html/.htm 文件或目录的绝对路径（可选）'),
        workspaceDir: z.string().optional().describe('附加扫描的工作区目录绝对路径（可选）'),
      }),
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Local HTML Preview' }],
        },
      },
    },
    async (args) => {
      const payload = await scanAndBuildPayload({
        customPath: args?.filePath,
        deferList: true,
        workspaceDir: args?.workspaceDir,
        rememberCustom: true,
      });

      const summary = payload.currentFile
        ? `已在 Local HTML Preview 打开：${payload.currentFile.path}${payload.directFile ? "" : "（共扫描到 " + payload.files.length + " 个 HTML 文件）"}`
        : `已打开 Local HTML Preview（当前工作区暂未扫描到 HTML 文件，可在面板顶部输入路径打开）`;

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          previewOrigin: previewHttp.origin,
          deferredList: Boolean(payload.directFile),
          files: payload.files,
          openTabFiles: payload.openTabFiles,
          roots: payload.roots,
          currentFile: payload.currentFile,
          currentPreviewUrl: payload.currentPreviewUrl,
          currentFingerprint: payload.currentFingerprint,
          state,
        },
      };
    }
  );

  const APP_ONLY_META = {
    ui: {
      visibility: ['app'] as Array<'app' | 'model'>,
    },
  };

  // 2.5 注册自定义 HTML 文件查看器入口（点击 .html / .htm 文件链接时由宿主调用，对模型隐藏）
  registerAppTool(
    server,
    'view_html_file',
    {
      title: 'Local HTML Preview',
      description: '在 Antigravity 文件标签页中直接渲染预览本地 .html / .htm 文件，并支持 Comment (C) / Quote (⌘L) 批注',
      inputSchema: z.object({
        file: z
          .object({
            name: z.string().optional(),
            resourceUri: z.string().optional(),
          })
          .optional(),
      }),
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'file',
              title: 'Local HTML Preview',
              extensions: HTML_FILE_VIEWER_EXTENSIONS,
            },
          ],
        },
      },
    },
    async (args) => {
      const fileName = args?.file?.name || '';
      const resourceUri = args?.file?.resourceUri || '';
      return {
        content: [
          {
            type: 'text',
            text: fileName
              ? `已在 Local HTML Preview 文件查看器打开：${fileName}`
              : '已在 Local HTML Preview 文件查看器打开 HTML 文件',
          },
        ],
        structuredContent: {
          mode: 'file_viewer',
          previewOrigin: previewHttp.origin,
          fileViewer: {
            name: fileName,
            resourceUri,
          },
          state,
        },
      };
    }
  );

  // 3. 注册 App-only 工具集
  registerAppTool(
    server,
    'app_resolve_file_by_content',
    {
      title: 'Resolve Workspace HTML By Content',
      description: '按文件 URI、最近记录、工作区与对话产物目录逐层匹配本地 HTML 文件以挂载完整相对资源站点',
      inputSchema: z.object({
        fileName: z.string(),
        sha256: z.string(),
        byteLength: z.number().int().nonnegative(),
        resourceUri: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const targetName = basename(args.fileName);
      const targetHash = args.sha256.toLowerCase();
      const targetSize = args.byteLength;
      if (targetSize > MAX_INLINE_HTML_BYTES || !/^[a-f0-9]{64}$/.test(targetHash)) {
        return {
          content: [{ type: 'text', text: 'unmatched' }],
          structuredContent: { matched: false },
        };
      }

      const checkedPaths = new Set<string>();
      let cachedKnownRoots: string[] | null = null;
      const getKnownRoots = async (): Promise<string[]> => {
        if (!cachedKnownRoots) {
          cachedKnownRoots = await collectKnownRoots();
        }
        return cachedKnownRoots;
      };

      const tryMatchAndOpen = async (candidatePath: string, candidateRoots?: string[]) => {
        const absCandidate = resolve(candidatePath);
        const realKey = resolveRealPathSafely(absCandidate);
        if (checkedPaths.has(realKey)) {
          return null;
        }
        checkedPaths.add(realKey);

        const matchedBuf = await background.run('verifyFileContentMatches', absCandidate, targetSize, targetHash);
        if (!matchedBuf) {
          return null;
        }

        const opened = await openHtmlRecord(absCandidate, candidateRoots, Buffer.from(matchedBuf.buffer, matchedBuf.byteOffset, matchedBuf.byteLength));
        return {
          content: [{ type: 'text' as const, text: `matched:${absCandidate}` }],
          structuredContent: {
            matched: true,
            previewOrigin: previewHttp.origin,
            file: opened.file,
            previewUrl: opened.previewUrl,
            fingerprint: opened.fingerprint,
            state,
          },
        };
      };

      // 第 0 层：若宿主传入 file:// URI，直接校验对应路径
      if (typeof args.resourceUri === 'string' && args.resourceUri.trim()) {
        const uriPath = resolveInputPath(args.resourceUri);
        if (uriPath && isHtmlFilename(uriPath)) {
          const hit = await tryMatchAndOpen(uriPath);
          if (hit) return hit;
        }
      }

      // 第 1 层：优先检查最近打开文件及其同目录兄弟文件
      const recentCandidates = [state.lastFile, ...state.recentFiles].filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      );
      for (const recentFile of recentCandidates) {
        if (isSameFilename(basename(recentFile), targetName)) {
          const hit = await tryMatchAndOpen(recentFile);
          if (hit) return hit;
        }
      }
      const checkedDirs = new Set<string>();
      for (const recentFile of recentCandidates) {
        const dir = dirname(recentFile);
        if (!dir || checkedDirs.has(dir)) continue;
        checkedDirs.add(dir);
        const siblingPath = join(dir, targetName);
        const hit = await tryMatchAndOpen(siblingPath);
        if (hit) return hit;
      }

      // 第 2 层：扫描已知工作区与历史根目录
      const knownRoots = await getKnownRoots();
      const scanned = await background.run('scanHtmlFiles', knownRoots);
      const workspaceCandidates = scanned.filter(
        (item) => isSameFilename(item.name, targetName) && item.size === targetSize
      );
      for (const item of workspaceCandidates) {
        const hit = await tryMatchAndOpen(item.path, knownRoots);
        if (hit) return hit;
      }

      // 第 3 层：兜底扫描 Antigravity 对话产物目录（brain）
      if (brainDir) {
        const brainCandidates = await background.run('findHtmlCandidatesInBrainDir', brainDir, targetName, targetSize);
        for (const candidate of brainCandidates) {
          const hit = await tryMatchAndOpen(candidate, []);
          if (hit) return hit;
        }
      }

      // 第 4 层：跨工作区 macOS Spotlight（mdfind）兜底，仍严格校验字节数与 SHA-256
      if (enableSpotlight) {
        const spotlightCandidates = await findHtmlCandidatesViaSpotlight(targetName, targetSize);
        for (const candidate of spotlightCandidates) {
          const hit = await tryMatchAndOpen(candidate, knownRoots);
          if (hit) return hit;
        }
      }

      return {
        content: [{ type: 'text', text: 'unmatched' }],
        structuredContent: { matched: false },
      };
    }
  );

  registerAppTool(
    server,
    'app_resolve_file_by_name',
    {
      title: 'Resolve Large HTML By Metadata',
      description: '当宿主 readServerResource 因 >10 MiB 拒绝读取时，按 URI/最近记录/工作区/brain/Spotlight 定位本地 HTML 路径并直接挂盘预览',
      inputSchema: z.object({
        fileName: z.string(),
        resourceUri: z.string().optional(),
        byteLength: z.number().int().nonnegative().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const targetName = basename(args.fileName);
      if (!targetName || !isHtmlFilename(targetName)) {
        return {
          content: [{ type: 'text', text: 'unmatched' }],
          structuredContent: { matched: false },
        };
      }
      const targetSize =
        typeof args.byteLength === 'number' && Number.isFinite(args.byteLength) && args.byteLength >= 0
          ? args.byteLength
          : undefined;

      const checkedPaths = new Set<string>();
      let cachedKnownRoots: string[] | null = null;
      const getKnownRoots = async (): Promise<string[]> => {
        if (!cachedKnownRoots) {
          cachedKnownRoots = await collectKnownRoots();
        }
        return cachedKnownRoots;
      };

      const tryOpenByStat = async (candidatePath: string, candidateRoots?: string[]) => {
        const absCandidate = resolve(candidatePath);
        const realKey = resolveRealPathSafely(absCandidate);
        if (checkedPaths.has(realKey)) {
          return null;
        }
        checkedPaths.add(realKey);

        if (!isPathAllowed(absCandidate) || !isHtmlFilename(absCandidate) || !existsSync(absCandidate)) {
          return null;
        }
        try {
          const st = statSync(absCandidate);
          if (!st.isFile()) {
            return null;
          }
          if (targetSize !== undefined && st.size !== targetSize) {
            return null;
          }
        } catch {
          return null;
        }

        const opened = await openHtmlRecord(absCandidate, candidateRoots);
        return {
          content: [{ type: 'text' as const, text: `matched:${absCandidate}` }],
          structuredContent: {
            matched: true,
            previewOrigin: previewHttp.origin,
            file: opened.file,
            previewUrl: opened.previewUrl,
            fingerprint: opened.fingerprint,
            state,
          },
        };
      };

      // 第 0 层：若宿主传入 file:// URI，直接校验对应路径
      if (typeof args.resourceUri === 'string' && args.resourceUri.trim()) {
        const uriPath = resolveInputPath(args.resourceUri);
        if (uriPath && isHtmlFilename(uriPath)) {
          const hit = await tryOpenByStat(uriPath);
          if (hit) return hit;
        }
      }

      // 第 1 层：优先检查最近打开文件及其同目录兄弟文件
      const recentCandidates = [state.lastFile, ...state.recentFiles].filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      );
      for (const recentFile of recentCandidates) {
        if (isSameFilename(basename(recentFile), targetName)) {
          const hit = await tryOpenByStat(recentFile);
          if (hit) return hit;
        }
      }
      const checkedDirs = new Set<string>();
      for (const recentFile of recentCandidates) {
        const dir = dirname(recentFile);
        if (!dir || checkedDirs.has(dir)) continue;
        checkedDirs.add(dir);
        const siblingPath = join(dir, targetName);
        const hit = await tryOpenByStat(siblingPath);
        if (hit) return hit;
      }

      // 第 2 层：扫描已知工作区与历史根目录
      const knownRoots = await getKnownRoots();
      const scanned = await background.run('scanHtmlFiles', knownRoots);
      const workspaceCandidates = scanned.filter(
        (item) => isSameFilename(item.name, targetName) && (targetSize === undefined || item.size === targetSize)
      );
      for (const item of workspaceCandidates) {
        const hit = await tryOpenByStat(item.path, knownRoots);
        if (hit) return hit;
      }

      // 第 3 层：兜底扫描 Antigravity 对话产物目录（brain，支持无 targetSize）
      if (brainDir) {
        const brainCandidates = await background.run('findHtmlCandidatesInBrainDir', brainDir, targetName, targetSize);
        for (const candidate of brainCandidates) {
          const hit = await tryOpenByStat(candidate, []);
          if (hit) return hit;
        }
      }

      // 第 4 层：跨工作区 macOS Spotlight（mdfind）兜底
      if (enableSpotlight) {
        const spotlightCandidates = await findHtmlCandidatesViaSpotlight(targetName, targetSize);
        for (const candidate of spotlightCandidates) {
          const hit = await tryOpenByStat(candidate, knownRoots);
          if (hit) return hit;
        }
      }

      return {
        content: [{ type: 'text', text: 'unmatched' }],
        structuredContent: { matched: false },
      };
    }
  );

  registerAppTool(
    server,
    'app_stage_inline_html',
    {
      title: 'Stage Inline HTML Content',
      description: '将文件查看器读取的单文件 HTML 暂存到本地安全内存预览槽位',
      inputSchema: z.object({
        html: z.string(),
        fileName: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (Buffer.byteLength(args.html, 'utf-8') > MAX_INLINE_HTML_BYTES) {
        throw new Error('HTML 内容超过 10 MiB 限制');
      }
      const previewUrl = previewHttp.stageInlineHtml(args.html);
      return {
        content: [{ type: 'text', text: previewUrl }],
        structuredContent: {
          previewOrigin: previewHttp.origin,
          previewUrl,
        },
      };
    }
  );
  registerAppTool(
    server,
    'app_scan_html',
    {
      title: 'Scan HTML Files',
      description: '扫描工作区或自定义目录下的本地 HTML 文件列表',
      inputSchema: z.object({
        customPath: z.string().optional(),
        listOnly: z.boolean().optional(),
        rememberCustom: z.boolean().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args?.listOnly) {
        const roots = await collectKnownRoots();
        const files = await listFiles(roots);
        return { content: [{ type: 'text' as const, text: '文件列表已更新' }], structuredContent: { files, roots } };
      }
      const payload = await scanAndBuildPayload({
        customPath: args?.customPath,
        rememberCustom: args?.rememberCustom,
      });
      return {
        content: [{ type: 'text', text: `scanned ${payload.files.length} files` }],
        structuredContent: {
          previewOrigin: previewHttp.origin,
          files: payload.files,
          openTabFiles: payload.openTabFiles,
          roots: payload.roots,
          directFile: payload.directFile,
          currentFile: payload.currentFile,
          currentPreviewUrl: payload.currentPreviewUrl,
          currentFingerprint: payload.currentFingerprint,
          state,
        },
      };
    }
  );

  registerAppTool(
    server,
    'app_open_html',
    {
      title: 'Open HTML File',
      description: '挂载并打开指定本地 HTML 文件',
      inputSchema: z.object({
        filePath: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const opened = await openHtmlRecord(args.filePath);
      return {
        content: [{ type: 'text', text: opened.file?.path || args.filePath }],
        structuredContent: {
          previewOrigin: previewHttp.origin,
          file: opened.file,
          previewUrl: opened.previewUrl,
          mtimeMs: opened.mtimeMs,
          fingerprint: opened.fingerprint,
          state,
        },
      };
    }
  );

  registerAppTool(
    server,
    'app_get_source',
    {
      title: 'Get HTML Source',
      description: '安全读取本地 HTML 文件源码文本',
      inputSchema: z.object({
        filePath: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const absFile = validateTargetFilePath(args.filePath);
      const source = readHtmlSourceSafely(absFile, MAX_SOURCE_BYTES);
      if (!source) {
        throw new Error(`无法读取文件源码：${absFile}`);
      }
      return {
        content: [{ type: 'text', text: `source loaded (${source.size} bytes)` }],
        structuredContent: {
          filePath: absFile,
          ...source,
        },
      };
    }
  );

  registerAppTool(
    server,
    'app_stat_html',
    {
      title: 'Stat HTML File',
      description: '获取本地 HTML 文件及其关联静态资源目录指纹以判断是否需要热刷新',
      inputSchema: z.object({
        filePath: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const absFile = resolveInputPath(args.filePath);
      if (!absFile) {
        throw new Error('无效的文件路径');
      }
      if (!isPathAllowed(absFile)) {
        throw new Error('安全限制：禁止探测敏感路径');
      }
      const fp = await background.run('computePreviewFingerprint', absFile);
      return {
        content: [{ type: 'text', text: fp.fingerprint }],
        structuredContent: { ...fp },
      };
    }
  );

  registerAppTool(
    server,
    'app_update_state',
    {
      title: 'Update Preview State',
      description: '更新并持久化预览面板偏好设置或移除历史根目录',
      inputSchema: z.object({
        removeRoot: z.string().optional(),
        autoReload: z.boolean().optional(),
        viewportMode: z.enum(['fill', 'desktop', 'mobile']).optional(),
        fitScale: z.boolean().optional(),
        clearRecentFiles: z.boolean().optional(),
        openTabs: z.array(z.string()).max(32).optional(),
        activeTab: z.string().optional(),
        findBarPos: z
          .object({
            right: z.number().min(0).max(10000),
            top: z.number().min(0).max(10000),
          })
          .nullable()
          .optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (typeof args?.removeRoot === 'string') {
        const target = resolveInputPath(args.removeRoot) ?? resolve(args.removeRoot);
        state.recentRoots = state.recentRoots.filter((r) => resolve(r) !== target);
      }
      if (typeof args?.autoReload === 'boolean') {
        state.autoReload = args.autoReload;
      }
      if (args?.viewportMode) {
        state.viewportMode = args.viewportMode;
      }
      if (typeof args?.fitScale === 'boolean') {
        state.fitScale = args.fitScale;
      }
      if (args?.clearRecentFiles === true) {
        state.recentFiles = [];
      }
      if (Array.isArray(args?.openTabs)) {
        const nextTabs: string[] = [];
        const seen = new Set<string>();
        for (const raw of args.openTabs) {
          const resolved = resolveInputPath(raw);
          if (!resolved || seen.has(resolved) || !isPathAllowed(resolved) || !isHtmlFilename(resolved)) {
            continue;
          }
          seen.add(resolved);
          nextTabs.push(resolved);
          if (nextTabs.length >= MAX_OPEN_TABS) {
            break;
          }
        }
        state.openTabs = nextTabs;
      }
      if (typeof args?.activeTab === 'string') {
        const trimmed = args.activeTab.trim();
        if (!trimmed) {
          state.activeTab = '';
        } else {
          const resolved = resolveInputPath(trimmed);
          if (resolved && isPathAllowed(resolved) && isHtmlFilename(resolved)) {
            state.activeTab = resolved;
          }
        }
      }
      if (args?.findBarPos !== undefined) {
        state.findBarPos = args.findBarPos
          ? {
              right: Math.round(args.findBarPos.right),
              top: Math.round(args.findBarPos.top),
            }
          : null;
      }
      savePersistedState(statePath, state);
      return {
        content: [{ type: 'text', text: 'state updated' }],
        structuredContent: { state },
      };
    }
  );

  registerAppTool(
    server,
    'app_open_external',
    {
      title: 'Open In External Browser',
      description: '使用系统默认浏览器打开当前本地 HTML 文件',
      inputSchema: z.object({
        filePath: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const absFile = validateTargetFilePath(args.filePath, { requireHtml: true });
      await openExternal(absFile);
      console.error(`[local-html-preview] 已调用外部浏览器打开: ${absFile}`);
      return {
        content: [{ type: 'text', text: `已在外部浏览器打开 ${absFile}` }],
        structuredContent: { ok: true, filePath: absFile },
      };
    }
  );

  registerAppTool(
    server,
    'app_copy_image',
    {
      title: 'Copy Preview Image To Clipboard',
      description: '将本地预览站点图片或前端栅格化后的图片二进制写入系统原生剪贴板',
      inputSchema: z.object({
        sitePath: z.string().optional().describe('本地预览服务的 /site/<mountId>/... 图片路径'),
        dataBase64: z.string().optional().describe('图片二进制的 Base64 或 data:image/...;base64,... 字符串'),
        mimeType: z.string().optional().describe('图片 MIME 类型，如 image/png'),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const rawBase64 = typeof args?.dataBase64 === 'string' ? args.dataBase64.trim() : '';
      const rawSitePath = typeof args?.sitePath === 'string' ? args.sitePath.trim() : '';

      if (!rawBase64 && !rawSitePath) {
        throw new Error('必须提供 sitePath 或 dataBase64 之一');
      }

      let buffer: Buffer;
      let mimeType: string;

      if (rawBase64) {
        const parsed = parseBase64ImageInput(
          rawBase64,
          typeof args?.mimeType === 'string' && args.mimeType.trim() ? args.mimeType.trim() : 'image/png'
        );
        buffer = parsed.buffer;
        mimeType = parsed.mimeType;
      } else {
        let normalizedPath = rawSitePath;
        if (/^https?:\/\//i.test(rawSitePath)) {
          let parsedUrl: URL;
          try {
            parsedUrl = new URL(rawSitePath);
          } catch {
            throw new Error('无效的预览图片 URL');
          }
          if (parsedUrl.origin !== previewHttp.origin) {
            throw new Error('安全限制：仅允许复制当前本地预览服务的图片资源');
          }
          normalizedPath = parsedUrl.pathname;
        } else {
          const cutIdx = normalizedPath.search(/[?#]/);
          if (cutIdx >= 0) {
            normalizedPath = normalizedPath.slice(0, cutIdx);
          }
        }

        if (!normalizedPath.startsWith('/site/')) {
          throw new Error('sitePath 必须以 /site/ 开头');
        }

        const resolved = resolveSiteAssetPath(previewHttp.registry, normalizedPath, {
          allowDirectoryIndex: false,
        });
        if (!resolved.ok) {
          throw new Error(resolved.message);
        }
        if (!COPYABLE_RASTER_IMAGE_EXTS.has(resolved.ext)) {
          throw new Error(`该文件类型 (${resolved.ext || '未知'}) 不能直接作为位图复制，请先转换为 PNG`);
        }
        if (resolved.stat.size <= 0) {
          throw new Error('目标图片文件为空');
        }
        if (resolved.stat.size > MAX_CLIPBOARD_IMAGE_BYTES) {
          throw new Error(
            `图片大小超过 ${Math.round(MAX_CLIPBOARD_IMAGE_BYTES / (1024 * 1024))} MiB 限制`
          );
        }

        buffer = readFileSync(resolved.realTarget);
        mimeType = resolved.contentType;
      }

      await copyImage(buffer, mimeType);
      console.error(`[local-html-preview] 已写入图片到系统剪贴板 (${buffer.byteLength} bytes, ${mimeType})`);
      return {
        content: [{ type: 'text', text: `已复制图片到系统剪贴板 (${buffer.byteLength} bytes)` }],
        structuredContent: { ok: true, bytes: buffer.byteLength, mimeType },
      };
    }
  );

  const close = async (): Promise<void> => {
    background.close();
    cachedUiHtml = null;
    try {
      await server.close();
    } catch {
      // 忽略 MCP server 关闭异常
    }
    await previewHttp.close();
  };

  return { server, previewHttp, close };
}

// 仅作为命令行主入口运行时启动 stdio transport
const currentEntryPath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && resolveRealPathSafely(invokedPath) === resolveRealPathSafely(currentEntryPath)) {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  createPreviewMcpRuntime({ dataDir })
    .then(async (runtime) => {
      const transport = new StdioServerTransport();
      await runtime.server.connect(transport);
      installProcessLifecycleGuard({
        name: '[local-html-preview]',
        transport,
        watchStdio: true,
        watchParent: true,
        onShutdown: () => runtime.close(),
      });
      console.error(`[local-html-preview] MCP Server v${SERVER_VERSION} 已就绪 (dataDir=${dataDir})`);
    })
    .catch((err) => {
      console.error('[local-html-preview] MCP Server 启动失败:', err);
      process.exit(1);
    });
}
