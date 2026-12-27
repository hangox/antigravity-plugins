import { Background } from '../../../../shared/background';
import type { tasks } from './tasks';
/**
 * 反重力 Obsidian 预览 (Local Obsidian Preview) MCP Server
 * - 通过 stdio 提供 MCP 工具与 ui://local-obsidian-preview/app.html 视图资源
 * - 内置仅监听 127.0.0.1 的本地静态资源与离线 vendor HTTP 服务（/__vendor__/、/vault/<mountId>/、/file/<token>）
 * - 严禁向 stdout 写入任何日志，所有日志统一走 console.error（stderr）
 */

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  MAX_RECENT_FILES,
  MAX_RECENT_VAULTS,
  loadPersistedState,
  pushRecentUnique,
  savePersistedState,
  startAssetHttpServer,
  type AssetHttpHandle,
} from './asset-http';
import { copyImageFromInput } from './clipboard-image';
import { handoffToLocalMediaPreview, listOpenWithApps, performExternalOpen } from './external-open';
import {
  applyProgressPatch,
  loadMediaSession,
  loadReadingProgress,
  loadSharedMediaProgress,
} from './progress-store';
import { installProcessLifecycleGuard } from '../../../../shared/lifecycle-guard';
import {
  SUPPORTED_MARKDOWN_EXTENSIONS,
  UI_RESOURCE_URI,
  type CopyImageInput,
  type DocumentPayload,
  type FileViewerInitPayload,
  type GetVaultTreeInput,
  type GetVaultTreeResult,
  type ListDirInput,
  type ListDirResult,
  type HandoffMediaPluginInput,
  type ListOpenAppsInput,
  type OpenDocumentInput,
  type OpenExternalInput,
  type OpenExternalResult,
  type OpenFileInput,
  type PersistedState,
  type ProgressBeaconPayload,
  type ReadEmbedInput,
  type ReadEmbedResult,
  type ResolveFileByContentInput,
  type ResolveFileByContentResult,
  type ResolveLinkInput,
  type RestoredMediaSession,
  type SearchFilesInput,
  type SearchFilesResult,
  type StatDocumentInput,
  type StatDocumentResult,
  type TreeScope,
  type UniversalFilePayload,
  type UpdateStateInput,
} from './types';
import {
  buildObsidianUri,
  classifyFileKind,
  detectVaultRoot,
  extractDocumentTitle,
  findMarkdownCandidatesViaSpotlight,
  isMarkdownFilename,
  isOverlyBroadMountRoot,
  isPathAllowed,
  isPathInsideRoot,
  isSameFilename,
  resolveInputPath,
  resolveRealPathSafely,
  toPosixRelativePath,
} from './vault-scanner';

const SERVER_NAME = 'local-obsidian-preview';
const SERVER_VERSION = '1.4.0';
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_EMBED_BYTES = 512 * 1024;
const MAX_CONTENT_MATCH_BYTES = 10 * 1024 * 1024;
const MAX_UNIVERSAL_TEXT_BYTES = Math.floor(1.5 * 1024 * 1024);

/** 安全读取 UTF-8 文本预览片段（超限自动截断，避免大文件卡死） */
function readUtf8PreviewSafely(absFile: string, maxBytes: number): { text: string; truncated: boolean } {
  const st = statSync(absFile);
  if (st.size <= maxBytes) {
    return { text: readFileSync(absFile, 'utf-8'), truncated: false };
  }
  const fd = openSync(absFile, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return { text: buf.subarray(0, bytesRead).toString('utf-8'), truncated: true };
  } finally {
    closeSync(fd);
  }
}

const APP_ONLY_META = {
  ui: {
    visibility: ['app'] as Array<'app' | 'model'>,
  },
};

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
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'local-obsidian-preview');
}

/** 定位构建后的 dist/ui.html（支持 LMP_APP_HTML 覆盖） */
function resolveUiHtmlPath(): string {
  const envPath = process.env.LMP_APP_HTML?.trim();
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

/** 从 Markdown 正文中按目标标题截取嵌入章节片段 */
function extractHeadingSection(content: string, targetHeading: string): string {
  const normalizedTarget = targetHeading.trim().toLowerCase();
  if (!normalizedTarget) {
    return content;
  }
  const lines = content.split(/\r?\n/);
  let inFence = false;
  let startIdx = -1;
  let startLevel = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const match = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (!match) continue;
    const level = match[1].length;
    const headingText = match[2].trim().toLowerCase();

    if (startIdx === -1) {
      if (headingText === normalizedTarget || headingText.includes(normalizedTarget)) {
        startIdx = i;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      return lines.slice(startIdx, i).join('\n').trim();
    }
  }

  if (startIdx >= 0) {
    return lines.slice(startIdx).join('\n').trim();
  }
  return content;
}

export interface MarkdownServerOptions {
  dataDir?: string;
  brainDir?: string;
  mediaPluginDataDir?: string;
  uiHtmlPath?: string;
  vendorDir?: string;
  assetPort?: number;
  enableSpotlight?: boolean;
  openExternalFn?: (input: OpenExternalInput, knownRoots: string[]) => Promise<OpenExternalResult>;
  copyImageFn?: (input: { dataUrl?: string; filePath?: string }) => Promise<{ bytes: number; mimeType: string }>;
}

export interface MarkdownMcpRuntime {
  server: McpServer;
  assetHttp: AssetHttpHandle;
  close: () => Promise<void>;
}

/** 创建 MCP Server 与内置本地静态资源 HTTP 服务（导出供单测与 CLI 复用） */
export async function createMarkdownServer(
  options: MarkdownServerOptions = {}
): Promise<MarkdownMcpRuntime> {
  const background = new Background<typeof tasks>(import.meta.url);
  const dataDir =
    options.dataDir ??
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'local-obsidian-preview');
  const brainDir =
    options.brainDir ??
    (process.env.LMP_BRAIN_DIR?.trim() || join(homedir(), '.gemini', 'antigravity', 'brain'));
  const statePath = join(dataDir, 'state.json');
  const uiHtmlPath = options.uiHtmlPath ?? resolveUiHtmlPath();
  const enableSpotlight = options.enableSpotlight ?? process.platform === 'darwin';
  const openExternal = options.openExternalFn ?? performExternalOpen;
  const copyImage = options.copyImageFn ?? copyImageFromInput;

  const standaloneRpcMap = new Map<
    string,
    {
      schema: z.ZodTypeAny;
      handler: (args: any) => Promise<{ content?: unknown[]; structuredContent?: Record<string, unknown> }>;
    }
  >();

  let cachedUiHtml: { path: string; mtimeMs: number; size: number; html: string } | null = null;

  /** 读取并缓存 dist/ui.html 模板，动态注入本地 HTTP 服务 origin 与可选独立模式启动参数 */
  function renderUiShellHtml(renderOpts?: {
    standalone?: { initialFile?: string; token: string };
  }): string {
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
    let html = cachedUiHtml.html.replaceAll('__LMP_ASSET_ORIGIN__', assetHttp.origin);
    if (renderOpts?.standalone) {
      const bootPayload = {
        origin: assetHttp.origin,
        token: renderOpts.standalone.token,
        ...(renderOpts.standalone.initialFile ? { initialFile: renderOpts.standalone.initialFile } : {}),
      };
      const safeJson = JSON.stringify(bootPayload).replace(/</g, '\\u003c');
      const bootScript = `<script>window.__LOP_STANDALONE__ = ${safeJson};</script>\n`;
      if (html.includes('</head>')) {
        html = html.replace('</head>', () => `${bootScript}</head>`);
      } else {
        html = `${bootScript}${html}`;
      }
    }
    return html;
  }

  /** 注册同时供 MCP 客户端与独立常驻窗口 /api/rpc 复用的工具（零重复实现） */
  function registerSharedTool(
    name: string,
    config: Omit<Parameters<typeof registerAppTool>[2], 'inputSchema'> & {
      inputSchema?: z.ZodTypeAny | Record<string, z.ZodTypeAny>;
    },
    handler: (args: any) => Promise<any>
  ): void {
    registerAppTool(server, name, config as Parameters<typeof registerAppTool>[2], handler);
    const rawSchema = config.inputSchema;
    const schema = rawSchema instanceof z.ZodType ? rawSchema : z.object((rawSchema ?? {}) as z.ZodRawShape);
    standaloneRpcMap.set(name, { schema, handler });
  }

  const assetHttp = await startAssetHttpServer({
    port: options.assetPort ?? 0,
    vendorDir: options.vendorDir,
    onProgressBeacon: (payload) => {
      applyProgressPatch(payload, {
        dataDir,
        mediaPluginDataDir: options.mediaPluginDataDir,
      });
    },
    renderStandaloneHtml: ({ file, token }) =>
      renderUiShellHtml({ standalone: { initialFile: file, token } }),
    onStandaloneRpc: async (name, args) => {
      const entry = standaloneRpcMap.get(name);
      if (!entry) {
        throw new Error(`工具 ${name} 不在允许的独立窗口 RPC 白名单中`);
      }
      const parsed = entry.schema.parse(args ?? {});
      return await entry.handler(parsed);
    },
  });

  const state: PersistedState = loadPersistedState(statePath);

  /** 静默调度异步双索引预热（不阻塞当前 RPC 响应） */
  function scheduleWarmIndex(vaultRoot: string): void {
    if (!vaultRoot || isOverlyBroadMountRoot(vaultRoot)) return;
    if (brainDir && isPathInsideRoot(vaultRoot, brainDir)) return;
    setImmediate(() => {
      void background.run('warmVaultIndexAsync', vaultRoot).catch(() => {});
    });
  }

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { resources: {}, tools: {} } }
  );

  /** 安全读取客户端声明的工作区根目录 */
  async function getClientRootPaths(): Promise<string[]> {
    try {
      const caps = server.server.getClientCapabilities();
      if (!caps?.roots) {
        return [];
      }
      const res = await server.server.listRoots();
      const roots = Array.isArray(res?.roots) ? res.roots : [];
      const paths: string[] = [];
      for (const item of roots) {
        const resolved = typeof item?.uri === 'string' ? resolveInputPath(item.uri) : null;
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

  /** 汇总当前已知工作区与历史 Vault 目录 */
  async function collectKnownRoots(extraDirs: string[] = []): Promise<string[]> {
    const result: string[] = [];
    const seen = new Set<string>();
    const addDir = (raw: string) => {
      const resolved = resolveInputPath(raw);
      if (!resolved || !isPathAllowed(resolved) || !existsSync(resolved) || isOverlyBroadMountRoot(resolved)) {
        return;
      }
      try {
        if (!statSync(resolved).isDirectory()) return;
        const realKey = resolveRealPathSafely(resolved);
        if (!seen.has(realKey)) {
          seen.add(realKey);
          result.push(resolved);
        }
      } catch {
        // 忽略无效目录
      }
    };

    for (const dir of extraDirs) addDir(dir);
    for (const dir of await getClientRootPaths()) addDir(dir);
    for (const dir of state.recentVaults) addDir(dir);
    for (const dir of assetHttp.registry.listRootPaths()) addDir(dir);
    return result;
  }

  /** 清理已失效的历史最近记录 */
  function pruneRecentEntries(): void {
    const validFiles = state.recentFiles.filter(
      (f) => isPathAllowed(f) && existsSync(f) && isMarkdownFilename(f)
    );
    const validVaults = state.recentVaults.filter(
      (v) => isPathAllowed(v) && existsSync(v) && !isOverlyBroadMountRoot(v)
    );
    if (validFiles.length !== state.recentFiles.length || validVaults.length !== state.recentVaults.length) {
      state.recentFiles = validFiles;
      state.recentVaults = validVaults;
      savePersistedState(statePath, state);
    }
  }

  /** 打开指定 Markdown 文档并构建完整 DocumentPayload（懒加载目录树，支持免重扫） */
  async function openDocumentPayload(params: {
    filePath: string;
    vaultRoot?: string;
    mode: DocumentPayload['mode'];
    remember?: boolean;
    includeTree?: boolean;
    scope?: TreeScope;
  }): Promise<DocumentPayload> {
    const knownRoots = await collectKnownRoots(params.vaultRoot ? [params.vaultRoot] : []);
    let absFile = resolveInputPath(params.filePath);
    if (!absFile && params.vaultRoot && !isAbsolute(params.filePath)) {
      const absBase = resolveInputPath(params.vaultRoot);
      if (absBase) {
        absFile = resolve(absBase, params.filePath);
      }
    }
    if (!absFile) {
      throw new Error('文件路径必须是有效的本地绝对路径或相对 Vault 根目录的路径');
    }
    if (!isPathAllowed(absFile)) {
      throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
    }
    if (!existsSync(absFile)) {
      throw new Error(`文件不存在：${absFile}`);
    }
    const st = statSync(absFile);
    if (!st.isFile()) {
      throw new Error('目标路径不是普通文件');
    }

    const explicitVault = params.vaultRoot ? resolveInputPath(params.vaultRoot) : null;
    const detected =
      explicitVault && isPathAllowed(explicitVault) && existsSync(explicitVault) && isPathInsideRoot(absFile, explicitVault)
        ? {
            vaultRoot: explicitVault,
            vaultName: basename(explicitVault) || explicitVault,
            hasObsidianConfig: existsSync(join(explicitVault, '.obsidian')),
          }
        : detectVaultRoot(absFile, knownRoots, brainDir);

    const mount = assetHttp.registry.mount(detected.vaultRoot);
    if (!mount) {
      throw new Error(`无法挂载 Vault 根目录：${detected.vaultRoot}`);
    }

    const { content, doc } = await background.run('openMarkdown', absFile, detected.vaultRoot, MAX_DOCUMENT_BYTES);
    if (!doc) {
      throw new Error(`无法构建文档元数据：${absFile}`);
    }

    const activeScope: TreeScope = params.scope ?? state.treeScope ?? 'all';
    const shouldLoadTree =
      params.includeTree === true ||
      (params.includeTree !== false && state.sidebarMode === 'docked' && state.sidebarOpen);
    const vaultTree = shouldLoadTree
      ? await background.run('buildInitialLazyTree', detected.vaultRoot, doc.relPath, activeScope)
      : [];
    const vaultTreeDeferred = !shouldLoadTree && params.includeTree !== false;
    const resolveAssetPrefixUrl = `${assetHttp.origin}${assetHttp.registry.buildVaultPrefixPath(mount.mountId)}`;

    if (params.remember !== false) {
      state.lastFile = absFile;
      state.recentFiles = pushRecentUnique(state.recentFiles, absFile, MAX_RECENT_FILES);
      if (!isOverlyBroadMountRoot(detected.vaultRoot) && !(brainDir && isPathInsideRoot(detected.vaultRoot, brainDir))) {
        state.recentVaults = pushRecentUnique(state.recentVaults, detected.vaultRoot, MAX_RECENT_VAULTS);
      }
      savePersistedState(statePath, state);
    }

    scheduleWarmIndex(detected.vaultRoot);

    return {
      assetOrigin: assetHttp.origin,
      vaultRoot: detected.vaultRoot,
      vaultName: detected.vaultName,
      hasObsidianConfig: detected.hasObsidianConfig,
      doc,
      content,
      vaultTree,
      vaultTreeDeferred,
      state,
      resolveAssetPrefixUrl,
      obsidianUri: doc.obsidianUri,
      mode: params.mode,
      readingProgress: loadReadingProgress(absFile, dataDir),
      mediaSession: buildRestoredMediaSession(detected.vaultRoot),
    };
  }

  /** 构建带可访问 assetUrl 的悬浮小窗与默认播放偏好恢复载荷 */
  function buildRestoredMediaSession(vaultRoot: string): RestoredMediaSession {
    const session = loadMediaSession(dataDir);
    if (!session.miniPlayer || !session.miniPlayer.active) {
      return { pref: session.pref, miniPlayer: null };
    }
    const mp = session.miniPlayer;
    if (!isPathAllowed(mp.filePath) || !existsSync(mp.filePath)) {
      return { pref: session.pref, miniPlayer: null };
    }
    const assetUrl = buildAssetHttpUrl(mp.filePath, vaultRoot);
    if (!assetUrl) {
      return { pref: session.pref, miniPlayer: null };
    }
    const sharedSec = loadSharedMediaProgress(mp.filePath, options.mediaPluginDataDir);
    const currentTimeSec = sharedSec > 0 ? sharedSec : mp.currentTimeSec;
    return {
      pref: session.pref,
      miniPlayer: {
        ...mp,
        currentTimeSec,
        assetUrl,
      },
    };
  }

  /** 按给定路径或 Vault 内查找结果构造附件可访问 HTTP URL */
  function buildAssetHttpUrl(absAssetPath: string, vaultRoot: string): string {
    const absFile = resolve(absAssetPath);
    const absVault = resolve(vaultRoot);
    if (isPathInsideRoot(absFile, absVault)) {
      const mount = assetHttp.registry.mount(absVault);
      if (mount) {
        const rel = toPosixRelativePath(absVault, absFile);
        return `${assetHttp.origin}${assetHttp.registry.buildVaultPath(mount.mountId, rel)}`;
      }
    }
    const singlePath = assetHttp.registry.registerSingleFile(absFile);
    if (singlePath) {
      return `${assetHttp.origin}${singlePath}`;
    }
    return '';
  }

  // 1. 注册 UI Resource（放行 assetHttp.origin 以加载 /__vendor__/ 与本地附件）
  const uiResourceMeta = {
    prefersBorder: false,
    permissions: {
      clipboardWrite: {},
    },
    csp: {
      resourceDomains: [assetHttp.origin],
      connectDomains: [assetHttp.origin],
      frameDomains: [assetHttp.origin],
    },
  };

  registerAppResource(
    server,
    'Local Obsidian Preview',
    UI_RESOURCE_URI,
    {
      description: '反重力 Obsidian 预览：支持 Obsidian 语法、Mermaid、KaTeX、代码高亮、灯箱与批注协同的本地 Markdown 预览器',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: uiResourceMeta },
    } as Parameters<typeof registerAppResource>[3],
    async () => {
      const shellHtml = renderUiShellHtml();
      return {
        contents: [
          {
            uri: UI_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: shellHtml,
            _meta: { ui: uiResourceMeta },
          },
        ],
      };
    }
  );

  // 2. 注册自定义 Markdown 文件查看器入口（点击 .md/.markdown 时由宿主直接接管）
  registerAppTool(
    server,
    'view_obsidian_file',
    {
      title: 'Local Obsidian Preview',
      description: '在 Antigravity 文件标签页中直接渲染预览本地 Markdown / Obsidian 文档，支持图表、公式、灯箱与划词批注',
      inputSchema: z.object({
        file: z
          .object({
            name: z.string().optional(),
            resourceUri: z.string().optional(),
          })
          .optional(),
      }),
      _meta: {
        ui: { resourceUri: UI_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'file',
              title: 'Local Obsidian Preview',
              extensions: [...SUPPORTED_MARKDOWN_EXTENSIONS],
            },
          ],
        },
      },
    },
    async (args: { file?: { name?: string; resourceUri?: string } }) => {
      const fileName = args?.file?.name || '';
      const resourceUri = args?.file?.resourceUri || '';
      const payload: FileViewerInitPayload = {
        mode: 'file_viewer',
        assetOrigin: assetHttp.origin,
        fileViewer: {
          name: fileName,
          resourceUri,
        },
        state,
      };
      return {
        content: [
          {
            type: 'text',
            text: fileName
              ? `已在反重力 Obsidian 预览打开：${fileName}`
              : '已在反重力 Obsidian 预览打开 Markdown 文档',
          },
        ],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }
  );

  // 3. 注册主入口工具 preview_obsidian（aux_pane + global，亦供独立常驻窗口无参初始化）
  registerSharedTool(
    'preview_obsidian',
    {
      title: 'Local Obsidian Preview',
      description: '打开反重力 Obsidian 预览面板，渲染本地 Markdown / Obsidian Vault 文档（无参时自动打开最近文件或工作区 README/重要文档）。',
      inputSchema: z.object({
        filePath: z.string().optional().describe('要预览的 Markdown 文件或 Vault 目录绝对路径（可选）'),
        workspaceDir: z.string().optional().describe('附加扫描的工作区目录绝对路径（可选）'),
      }),
      _meta: {
        ui: { resourceUri: UI_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Local Obsidian Preview' },
            { type: 'global', title: 'Local Obsidian Preview' },
          ],
        },
      },
    },
    async (args: { filePath?: string; workspaceDir?: string }) => {
      pruneRecentEntries();
      const extraRoots = args?.workspaceDir ? [args.workspaceDir] : [];
      const knownRoots = await collectKnownRoots(extraRoots);

      let targetFile = '';
      let explicitVaultRoot = '';

      if (args?.filePath?.trim()) {
        const resolved = resolveInputPath(args.filePath);
        if (!resolved) {
          throw new Error('filePath 必须是合法的本地绝对路径或 file:// URI');
        }
        if (!isPathAllowed(resolved)) {
          throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
        }
        if (!existsSync(resolved)) {
          throw new Error(`路径不存在：${resolved}`);
        }
        const st = statSync(resolved);
        if (st.isDirectory()) {
          explicitVaultRoot = resolved;
          const picked = await background.run('pickDefaultMarkdownFromIndex', resolved, []);
          if (!picked) {
            throw new Error(`目录中未找到 Markdown 文档：${resolved}`);
          }
          targetFile = picked;
        } else {
          targetFile = resolved;
        }
      } else {
        // 无参启动：优先工作区 README/重要文档或仍存在的最近文件
        if (state.lastFile && isPathAllowed(state.lastFile) && existsSync(state.lastFile) && isMarkdownFilename(state.lastFile)) {
          targetFile = state.lastFile;
        }
        if (!targetFile) {
          for (const root of knownRoots) {
            const picked = await background.run('pickDefaultMarkdownFromIndex', root, state.recentFiles);
            if (picked) {
              targetFile = picked;
              explicitVaultRoot = root;
              break;
            }
          }
        }
      }

      if (!targetFile) {
        const fallbackRoot = knownRoots[0] || process.cwd();
        const fallbackVault = detectVaultRoot(fallbackRoot, knownRoots, brainDir);
        const mount = assetHttp.registry.mount(fallbackVault.vaultRoot);
        const prefixUrl = mount
          ? `${assetHttp.origin}${assetHttp.registry.buildVaultPrefixPath(mount.mountId)}`
          : `${assetHttp.origin}/`;
        const emptyPayload: DocumentPayload = {
          assetOrigin: assetHttp.origin,
          vaultRoot: fallbackVault.vaultRoot,
          vaultName: fallbackVault.vaultName,
          hasObsidianConfig: fallbackVault.hasObsidianConfig,
          doc: {
            path: '',
            relPath: '',
            vaultRoot: fallbackVault.vaultRoot,
            vaultName: fallbackVault.vaultName,
            name: '欢迎使用',
            title: '反重力 Obsidian 预览',
            size: 0,
            mtimeMs: 0,
            fingerprint: 'empty',
            obsidianUri: '',
          },
          content: '',
          vaultTree: await background.run('buildInitialLazyTree', fallbackVault.vaultRoot, '', state.treeScope ?? 'all'),
          state,
          resolveAssetPrefixUrl: prefixUrl,
          obsidianUri: '',
          mode: 'aux_pane',
        };
        scheduleWarmIndex(fallbackVault.vaultRoot);
        return {
          content: [{ type: 'text', text: '已打开反重力 Obsidian 预览（当前未找到可自动打开的 Markdown 文档）' }],
          structuredContent: emptyPayload as unknown as Record<string, unknown>,
        };
      }

      const payload = await openDocumentPayload({
        filePath: targetFile,
        vaultRoot: explicitVaultRoot || undefined,
        mode: 'aux_pane',
        remember: true,
      });

      return {
        content: [{ type: 'text', text: `已在反重力 Obsidian 预览打开：${payload.doc.path}` }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }
  );

  // 4. App-only 工具集
  registerAppTool(
    server,
    'app_resolve_file_by_content',
    {
      title: 'Resolve Markdown File By Content',
      description: '按 URI、最近文件、工作区 roots、Spotlight 与 brain 目录多层精确匹配本地 Markdown 文件（校验字节数 + SHA-256）',
      inputSchema: z.object({
        fileName: z.string(),
        sha256: z.string(),
        byteLength: z.number().int().nonnegative(),
        resourceUri: z.string().optional(),
        includeDocument: z.boolean().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: ResolveFileByContentInput) => {
      const targetName = basename(args.fileName);
      const targetHash = args.sha256.toLowerCase();
      const targetSize = args.byteLength;

      const unmatched: ResolveFileByContentResult = { found: false };
      if (!targetName || targetSize > MAX_CONTENT_MATCH_BYTES || !/^[a-f0-9]{64}$/.test(targetHash)) {
        return {
          content: [{ type: 'text', text: 'unmatched' }],
          structuredContent: unmatched as unknown as Record<string, unknown>,
        };
      }

      const knownRoots = await collectKnownRoots();
      const checkedRealPaths = new Set<string>();

      const tryMatch = async (
        candidatePath: string,
        matchedBy: NonNullable<ResolveFileByContentResult['matchedBy']>
      ): Promise<ResolveFileByContentResult | null> => {
        const absCandidate = resolve(candidatePath);
        const realKey = resolveRealPathSafely(absCandidate);
        if (checkedRealPaths.has(realKey)) {
          return null;
        }
        checkedRealPaths.add(realKey);

        if (!await background.run('verifyFileContentMatches', absCandidate, targetSize, targetHash)) {
          return null;
        }
        const detected = detectVaultRoot(absCandidate, knownRoots, brainDir);
        return {
          found: true,
          filePath: absCandidate,
          vaultRoot: detected.vaultRoot,
          vaultName: detected.vaultName,
          hasObsidianConfig: detected.hasObsidianConfig,
          matchedBy,
        };
      };

      const finish = async (hit: ResolveFileByContentResult) => {
        if (args.includeDocument && hit.filePath) {
          try {
            hit.documentPayload = await openDocumentPayload({
              filePath: hit.filePath,
              vaultRoot: hit.vaultRoot,
              mode: 'file_viewer',
              remember: true,
            });
          } catch (err) {
            console.error('[local-obsidian-preview] includeDocument 构建失败:', err);
          }
        }
        return {
          content: [{ type: 'text' as const, text: `matched:${hit.filePath}` }],
          structuredContent: hit as unknown as Record<string, unknown>,
        };
      };

      // 第 0 层：若宿主传入 file:// 或 antigravity-file:// URI，直接校验路径
      if (args.resourceUri?.trim()) {
        const uriPath = resolveInputPath(args.resourceUri);
        if (uriPath && isMarkdownFilename(uriPath)) {
          const hit = await tryMatch(uriPath, 'roots');
          if (hit) return await finish(hit);
        }
      }

      // 第 1 层：工作区 knownRoots（高速独立 Markdown 索引）
      const rootCandidates = await background.run('findMarkdownCandidatesInRoots', knownRoots, targetName, targetSize);
      for (const candidate of rootCandidates) {
        const hit = await tryMatch(candidate, 'roots');
        if (hit) return await finish(hit);
      }

      // 第 2 层：最近打开文件及其同目录兄弟文件
      const recentList = [state.lastFile, ...state.recentFiles].filter(
        (item): item is string => typeof item === 'string' && item.trim().length > 0
      );
      for (const recentFile of recentList) {
        if (isSameFilename(basename(recentFile), targetName)) {
          const hit = await tryMatch(recentFile, 'recent');
          if (hit) return await finish(hit);
        }
      }
      const checkedDirs = new Set<string>();
      for (const recentFile of recentList) {
        const dir = dirname(recentFile);
        if (!dir || checkedDirs.has(dir)) continue;
        checkedDirs.add(dir);
        const hit = await tryMatch(join(dir, targetName), 'recent');
        if (hit) return await finish(hit);
      }

      // 第 3 层：macOS Spotlight (mdfind)
      if (enableSpotlight) {
        const spotlightCandidates = await findMarkdownCandidatesViaSpotlight(targetName, targetSize);
        for (const candidate of spotlightCandidates) {
          const hit = await tryMatch(candidate, 'spotlight');
          if (hit) return await finish(hit);
        }
      }

      // 第 4 层：~/.gemini/antigravity/brain 对话产物目录
      if (brainDir) {
        const brainCandidates = await background.run('findMarkdownCandidatesInBrainDir', brainDir, targetName, targetSize);
        for (const candidate of brainCandidates) {
          const hit = await tryMatch(candidate, 'brain');
          if (hit) return await finish(hit);
        }
      }

      // 第 5 层：唯一同名兜底（文件刚被其他会话编辑导致字节数/哈希与宿主快照相差时，仅在全局唯一命中 1 个同名文件时自动自愈）
      const uniqueNameMap = new Map<string, string>();
      const registerUnique = (candidatePath: string) => {
        if (!candidatePath || !isMarkdownFilename(candidatePath) || !isPathAllowed(candidatePath) || !existsSync(candidatePath)) {
          return;
        }
        try {
          if (!statSync(candidatePath).isFile()) return;
          if (!isSameFilename(basename(candidatePath), targetName)) return;
          const realKey = resolveRealPathSafely(candidatePath);
          if (!uniqueNameMap.has(realKey)) {
            uniqueNameMap.set(realKey, resolve(candidatePath));
          }
        } catch {
          // 忽略不可访问文件
        }
      };

      for (const recentFile of recentList) {
        registerUnique(recentFile);
      }
      const nameOnlyCandidates = await background.run('findMarkdownCandidatesInRoots', knownRoots, targetName);
      for (const candidate of nameOnlyCandidates) {
        registerUnique(candidate);
      }
      if (uniqueNameMap.size === 1) {
        const [onlyPath] = [...uniqueNameMap.values()];
        const detected = detectVaultRoot(onlyPath, knownRoots, brainDir);
        return await finish({
          found: true,
          filePath: onlyPath,
          vaultRoot: detected.vaultRoot,
          vaultName: detected.vaultName,
          hasObsidianConfig: detected.hasObsidianConfig,
          matchedBy: 'unique_name',
        });
      }

      return {
        content: [{ type: 'text', text: 'unmatched' }],
        structuredContent: unmatched as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_open_document',
    {
      title: 'Open Markdown Document',
      description: '按绝对路径或 Vault 内相对路径打开 Markdown 文档并返回完整 DocumentPayload',
      inputSchema: z.object({
        filePath: z.string(),
        vaultRoot: z.string().optional(),
        includeTree: z.boolean().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: OpenDocumentInput) => {
      const payload = await openDocumentPayload({
        filePath: args.filePath,
        vaultRoot: args.vaultRoot,
        mode: 'aux_pane',
        remember: true,
        includeTree: args.includeTree,
      });
      return {
        content: [{ type: 'text', text: `opened:${payload.doc.path}` }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_open_file',
    {
      title: 'Open Any Vault File',
      description: '打开 Vault 内任意非 Markdown 文件并返回原地预览载荷（HTML/视频/音频/图片/PDF/代码文本）',
      inputSchema: z.object({
        filePath: z.string(),
        vaultRoot: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: OpenFileInput) => {
      const knownRoots = await collectKnownRoots(args.vaultRoot ? [args.vaultRoot] : []);
      let absFile = resolveInputPath(args.filePath);
      if (!absFile && args.vaultRoot && !isAbsolute(args.filePath)) {
        const absBase = resolveInputPath(args.vaultRoot);
        if (absBase) {
          absFile = resolve(absBase, args.filePath);
        }
      }
      if (!absFile) {
        throw new Error('文件路径必须是有效的本地绝对路径或相对 Vault 根目录的路径');
      }
      if (!isPathAllowed(absFile)) {
        throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
      }
      if (!existsSync(absFile)) {
        throw new Error(`文件不存在：${absFile}`);
      }
      const st = statSync(absFile);
      if (!st.isFile()) {
        throw new Error('目标路径不是普通文件');
      }

      const explicitVault = args.vaultRoot ? resolveInputPath(args.vaultRoot) : null;
      const detected =
        explicitVault &&
        isPathAllowed(explicitVault) &&
        existsSync(explicitVault) &&
        isPathInsideRoot(absFile, explicitVault)
          ? {
              vaultRoot: explicitVault,
              vaultName: basename(explicitVault) || explicitVault,
              hasObsidianConfig: existsSync(join(explicitVault, '.obsidian')),
            }
          : detectVaultRoot(absFile, knownRoots, brainDir);

      // 确保所属 Vault 已挂载（若目标在 Vault 外则由 buildAssetHttpUrl 自动走 /file/<token>）
      assetHttp.registry.mount(detected.vaultRoot);
      const assetUrl = buildAssetHttpUrl(absFile, detected.vaultRoot);
      const fileUri = pathToFileURL(absFile).href;
      const fileKind = classifyFileKind(absFile);
      const relPath = isPathInsideRoot(absFile, detected.vaultRoot)
        ? toPosixRelativePath(detected.vaultRoot, absFile)
        : basename(absFile);

      let textContent: string | undefined;
      let textTruncated: boolean | undefined;
      if (fileKind === 'html' || fileKind === 'code' || fileKind === 'text') {
        try {
          const preview = readUtf8PreviewSafely(absFile, MAX_UNIVERSAL_TEXT_BYTES);
          textContent = preview.text;
          textTruncated = preview.truncated;
        } catch (err) {
          console.error('[local-obsidian-preview] 读取文本预览失败:', err);
        }
      }

      const isAv = fileKind === 'video' || fileKind === 'audio';
      const payload: UniversalFilePayload = {
        assetOrigin: assetHttp.origin,
        vaultRoot: detected.vaultRoot,
        vaultName: detected.vaultName,
        hasObsidianConfig: detected.hasObsidianConfig,
        fileKind,
        path: absFile,
        relPath,
        name: basename(absFile),
        ext: extname(absFile).toLowerCase(),
        size: st.size,
        mtimeMs: st.mtimeMs,
        assetUrl,
        fileUri,
        obsidianUri: buildObsidianUri(detected.vaultRoot, absFile),
        textContent,
        textTruncated,
        savedProgressSec: isAv ? loadSharedMediaProgress(absFile, options.mediaPluginDataDir) : undefined,
        mediaPref: isAv ? loadMediaSession(dataDir).pref : undefined,
      };
      return {
        content: [{ type: 'text', text: `file:${absFile} (${fileKind})` }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    }
  );

  async function linkContext(args: { sourceFilePath: string; vaultRoot?: string }) {
      const knownRoots = await collectKnownRoots(args.vaultRoot ? [args.vaultRoot] : []);
      const absSource = resolveInputPath(args.sourceFilePath) ?? resolve(args.sourceFilePath);
      const vaultRoot = args.vaultRoot?.trim()
        ? resolveInputPath(args.vaultRoot) ?? detectVaultRoot(absSource, knownRoots, brainDir).vaultRoot
        : detectVaultRoot(absSource, knownRoots, brainDir).vaultRoot;

    return { absSource, vaultRoot };
  }

  registerSharedTool(
    'app_resolve_links',
    {
      title: '批量解析嵌入附件',
      description: '同一篇文档的短文件名附件按输入顺序返回地址',
      inputSchema: z.object({
        links: z.array(z.string().max(4096)).min(1).max(128),
        sourceFilePath: z.string(),
        vaultRoot: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: { links: string[]; sourceFilePath: string; vaultRoot?: string }) => {
      const { absSource, vaultRoot } = await linkContext(args);
      const paths = await background.run('resolveLinks', args.links, absSource, vaultRoot);
      const urls = paths.map(path => path ? buildAssetHttpUrl(path, vaultRoot) : null);
      return { content: [{ type: 'text' as const, text: '附件解析完成' }], structuredContent: { urls } };
    }
  );

  registerSharedTool(
    'app_resolve_link',
    {
      title: 'Resolve WikiLink Or Relative Link',
      description: '解析 [[WikiLink]]、相对路径或附件引用，返回目标文档路径或可访问本地 HTTP 资源 URL',
      inputSchema: z.object({
        link: z.string(),
        sourceFilePath: z.string(),
        vaultRoot: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: ResolveLinkInput) => {
      const { absSource, vaultRoot } = await linkContext(args);

      const resolved = await background.run('resolveWikiOrRelativeLink', {
        link: args.link,
        sourceFilePath: absSource,
        vaultRoot,
      });
      if (resolved.isAsset && resolved.targetPath) resolved.assetUrl = buildAssetHttpUrl(resolved.targetPath, vaultRoot);

      return {
        content: [{ type: 'text', text: resolved.found ? `resolved:${resolved.targetPath}` : 'not_found' }],
        structuredContent: resolved as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_read_embed',
    {
      title: 'Read Embedded Note',
      description: '安全读取 ![[子笔记]] 或 ![[子笔记#章节]] 嵌入内容',
      inputSchema: z.object({
        target: z.string(),
        sourceFilePath: z.string(),
        vaultRoot: z.string().optional(),
        heading: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: ReadEmbedInput) => {
      const { absSource, vaultRoot } = await linkContext(args);

      const rawLink = args.heading ? `${args.target}#${args.heading}` : args.target;
      const resolved = await background.run('resolveWikiOrRelativeLink', {
        link: rawLink,
        sourceFilePath: absSource,
        vaultRoot,
      });

      if (!resolved.found || !resolved.targetPath || !resolved.isMarkdown) {
        const fail: ReadEmbedResult = {
          found: false,
          error: resolved.found ? '嵌入目标不是 Markdown 笔记' : `未找到嵌入笔记：${args.target}`,
        };
        return {
          content: [{ type: 'text', text: fail.error ?? 'not_found' }],
          structuredContent: fail as unknown as Record<string, unknown>,
        };
      }

      const rawContent = await background.run('readMarkdownFileSafely', resolved.targetPath, MAX_EMBED_BYTES);
      const heading = args.heading?.trim() || resolved.heading;
      const finalContent = heading ? extractHeadingSection(rawContent, heading) : rawContent;
      const result: ReadEmbedResult = {
        found: true,
        targetPath: resolved.targetPath,
        relPath: resolved.relPath,
        title: extractDocumentTitle(resolved.targetPath, rawContent),
        content: finalContent,
        heading,
        obsidianUri: buildObsidianUri(vaultRoot, resolved.targetPath),
      };
      return {
        content: [{ type: 'text', text: `embed:${resolved.targetPath}` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_stat_document',
    {
      title: 'Stat Markdown Document',
      description: '返回文档最新 fingerprint、大小与修改时间，供前端 2 秒自动热刷新',
      inputSchema: z.object({
        filePath: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: StatDocumentInput) => {
      const absFile = resolveInputPath(args.filePath);
      if (!absFile) {
        throw new Error('无效的文件路径');
      }
      if (!isPathAllowed(absFile)) {
        throw new Error('安全限制：禁止探测敏感路径');
      }
      const fp = await background.run('computeDocumentFingerprint', absFile);
      const result: StatDocumentResult = {
        exists: fp.exists,
        fingerprint: fp.fingerprint,
        size: fp.size,
        mtimeMs: fp.mtimeMs,
      };
      return {
        content: [{ type: 'text', text: fp.fingerprint }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_get_vault_tree',
    {
      title: 'Get Vault Tree',
      description: '获取或刷新指定 Vault 根目录的文件树',
      inputSchema: z.object({
        vaultRoot: z.string().optional(),
        refresh: z.boolean().optional(),
        scope: z.enum(['all', 'markdown', 'media']).optional(),
        activeFilePath: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: GetVaultTreeInput) => {
      const knownRoots = await collectKnownRoots(args.vaultRoot ? [args.vaultRoot] : []);
      const requested = args.vaultRoot?.trim() ? resolveInputPath(args.vaultRoot) : null;
      const targetRoot = requested && isPathAllowed(requested) && existsSync(requested)
        ? requested
        : knownRoots[0] || process.cwd();

      if (args.refresh) {
        await background.run('invalidateVaultIndex', targetRoot);
      }

      const detected = detectVaultRoot(targetRoot, knownRoots, brainDir);
      const activeScope: TreeScope = args.scope ?? state.treeScope ?? 'all';
      let activeRel = '';
      if (args.activeFilePath?.trim()) {
        const absActive = resolveInputPath(args.activeFilePath);
        if (absActive && isPathInsideRoot(absActive, detected.vaultRoot)) {
          activeRel = toPosixRelativePath(detected.vaultRoot, absActive);
        }
      }
      const vaultTree = await background.run('buildInitialLazyTree', detected.vaultRoot, activeRel, activeScope);
      const result: GetVaultTreeResult = {
        vaultRoot: detected.vaultRoot,
        vaultName: detected.vaultName,
        hasObsidianConfig: detected.hasObsidianConfig,
        vaultTree,
      };
      return {
        content: [{ type: 'text', text: `tree:${detected.vaultRoot}` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_list_dir',
    {
      title: 'List Vault Directory',
      description: '极速单层列出 Vault 内指定子目录的内容（供懒加载树展开）',
      inputSchema: z.object({
        vaultRoot: z.string(),
        relDir: z.string().optional(),
        scope: z.enum(['all', 'markdown', 'media']).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: ListDirInput) => {
      const absVault = resolveInputPath(args.vaultRoot);
      if (!absVault || !isPathAllowed(absVault) || !existsSync(absVault)) {
        throw new Error(`无效的 Vault 根目录：${args.vaultRoot}`);
      }
      const scope: TreeScope = args.scope ?? state.treeScope ?? 'all';
      const result: ListDirResult = await background.run('listVaultDirectory', absVault, args.relDir ?? '', scope);
      return {
        content: [{ type: 'text', text: `dir:${result.relDir || '.'} (${result.entries.length})` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_search_files',
    {
      title: 'Search Vault Files',
      description: '基于全库高速索引按关键字搜索文件名与路径（支持多词 AND）',
      inputSchema: z.object({
        vaultRoot: z.string(),
        query: z.string(),
        scope: z.enum(['all', 'markdown', 'media']).optional(),
        limit: z.number().int().min(1).max(300).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: SearchFilesInput) => {
      const absVault = resolveInputPath(args.vaultRoot);
      if (!absVault || !isPathAllowed(absVault) || !existsSync(absVault)) {
        throw new Error(`无效的 Vault 根目录：${args.vaultRoot}`);
      }
      const scope: TreeScope = args.scope ?? state.treeScope ?? 'all';
      const result: SearchFilesResult = await background.run('searchVaultFiles', absVault, args.query, scope, args.limit ?? 120);
      return {
        content: [{ type: 'text', text: `search:${result.query} (${result.total})` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_update_state',
    {
      title: 'Update Preview Preferences',
      description: '更新并持久化用户偏好设置（宽度、主题、侧栏、导览线图钉、最近文件等）',
      inputSchema: z.object({
        recentVaults: z.array(z.string()).optional(),
        recentFiles: z.array(z.string()).optional(),
        lastFile: z.string().nullable().optional(),
        autoReload: z.boolean().optional(),
        widthMode: z.enum(['comfortable', 'wide', 'full']).optional(),
        themeMode: z.enum(['light', 'dark', 'system']).optional(),
        sidebarOpen: z.boolean().optional(),
        tocPinned: z.boolean().optional(),
        treeScope: z.enum(['all', 'markdown', 'media']).optional(),
        sidebarMode: z.enum(['floating', 'docked']).optional(),
        sidebarWidth: z.number().min(200).max(520).optional(),
        inlineMediaPreview: z.boolean().optional(),
        mermaidStyle: z.enum(['beautiful', 'classic', 'handDrawn']).optional(),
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
    async (args: UpdateStateInput) => {
      if (Array.isArray(args.recentVaults)) {
        state.recentVaults = args.recentVaults.slice(0, MAX_RECENT_VAULTS);
      }
      if (Array.isArray(args.recentFiles)) {
        state.recentFiles = args.recentFiles.slice(0, MAX_RECENT_FILES);
      }
      if (args.lastFile !== undefined) {
        state.lastFile = args.lastFile;
      }
      if (typeof args.autoReload === 'boolean') {
        state.autoReload = args.autoReload;
      }
      if (args.widthMode) {
        state.widthMode = args.widthMode;
      }
      if (args.themeMode) {
        state.themeMode = args.themeMode;
      }
      if (typeof args.sidebarOpen === 'boolean') {
        state.sidebarOpen = args.sidebarOpen;
      }
      if (typeof args.tocPinned === 'boolean') {
        state.tocPinned = args.tocPinned;
      }
      if (args.treeScope) {
        state.treeScope = args.treeScope;
      }
      if (args.sidebarMode) {
        state.sidebarMode = args.sidebarMode;
      }
      if (typeof args.sidebarWidth === 'number' && Number.isFinite(args.sidebarWidth)) {
        state.sidebarWidth = Math.min(520, Math.max(200, Math.round(args.sidebarWidth)));
      }
      if (typeof args.inlineMediaPreview === 'boolean') {
        state.inlineMediaPreview = args.inlineMediaPreview;
      }
      if (args.mermaidStyle) {
        state.mermaidStyle = args.mermaidStyle;
      }
      if (args.findBarPos !== undefined) {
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

  registerSharedTool(
    'app_copy_image',
    {
      title: 'Copy Image To Clipboard',
      description: '将 base64 Data URL 或本地光栅图片写入系统原生剪贴板',
      inputSchema: z.object({
        dataUrl: z.string().optional(),
        filePath: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: CopyImageInput) => {
      const copied = await copyImage({
        dataUrl: args.dataUrl,
        filePath: args.filePath,
      });
      console.error(`[local-obsidian-preview] 已复制图片到剪贴板 (${copied.bytes} bytes, ${copied.mimeType})`);
      return {
        content: [{ type: 'text', text: `已复制图片到剪贴板 (${copied.bytes} bytes)` }],
        structuredContent: { ok: true, message: `已复制图片 (${copied.bytes} bytes)` },
      };
    }
  );

  registerSharedTool(
    'app_open_external',
    {
      title: 'Open Externally',
      description: '支持在 Obsidian 打开、在访达显示、用默认/指定本地应用打开、打开独立常驻窗口或安全外部链接',
      inputSchema: z.object({
        action: z.enum(['obsidian', 'finder', 'default', 'url', 'app', 'standalone']),
        filePath: z.string().optional(),
        url: z.string().optional(),
        vaultRoot: z.string().optional(),
        appPath: z.string().optional(),
        bundleId: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: OpenExternalInput) => {
      const knownRoots = await collectKnownRoots(args.vaultRoot ? [args.vaultRoot] : []);
      let effectiveArgs: OpenExternalInput = args;
      if (args.action === 'standalone') {
        let query = '';
        if (args.filePath?.trim()) {
          const absFile = resolveInputPath(args.filePath);
          if (!absFile) {
            throw new Error('独立窗口 filePath 必须是合法的本地绝对路径或 file:// URI');
          }
          if (!isPathAllowed(absFile)) {
            throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
          }
          query = `?file=${encodeURIComponent(absFile)}`;
        }
        effectiveArgs = {
          ...args,
          url: `${assetHttp.origin}/standalone${query}`,
        };
      }
      const result = await openExternal(effectiveArgs, knownRoots);
      return {
        content: [{ type: 'text', text: result.message || 'ok' }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_list_open_apps',
    {
      title: 'List Local Open-With Apps',
      description: '枚举本机支持打开目标音视频文件的播放器应用列表（默认应用置顶）',
      inputSchema: z.object({
        filePath: z.string(),
        vaultRoot: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: ListOpenAppsInput) => {
      const result = await listOpenWithApps(args.filePath, args.vaultRoot);
      return {
        content: [{ type: 'text', text: `apps:${result.apps.length}` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_handoff_media_plugin',
    {
      title: 'Handoff To Local Media Preview',
      description: '将目标音视频当前播放进度原子同步至反重力影音预览插件（local-media-preview）以便无缝续播',
      inputSchema: z.object({
        filePath: z.string(),
        vaultRoot: z.string().optional(),
        currentTimeSec: z.number().min(0).max(864000).optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: HandoffMediaPluginInput) => {
      const result = handoffToLocalMediaPreview(args, options.mediaPluginDataDir);
      return {
        content: [{ type: 'text', text: `handoff:${result.filePath}` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  registerSharedTool(
    'app_save_progress',
    {
      title: 'Save Cross-Session Progress',
      description: '保存音视频共享播放进度、Markdown 阅读滚动位置与悬浮小窗快照，支持跨会话自动恢复',
      inputSchema: z.object({
        media: z
          .object({
            filePath: z.string(),
            currentTimeSec: z.number().min(0).max(864000),
            durationSec: z.number().min(0).max(864000).optional(),
          })
          .optional(),
        reading: z
          .object({
            filePath: z.string(),
            scrollTop: z.number().min(0),
            scrollRatio: z.number().min(0).max(1),
            activeHeadingId: z.string().optional(),
          })
          .optional(),
        session: z
          .object({
            pref: z
              .object({
                playbackRate: z.number().min(0.5).max(4).optional(),
                volume: z.number().min(0).max(1).optional(),
                muted: z.boolean().optional(),
              })
              .optional(),
            miniPlayer: z
              .object({
                active: z.boolean(),
                filePath: z.string(),
                kind: z.enum(['video', 'audio']),
                title: z.string(),
                rawTarget: z.string().optional(),
                currentTimeSec: z.number().min(0),
                playbackRate: z.number().min(0.5).max(4),
                size: z.enum(['s', 'm', 'l']),
                customPos: z.object({ left: z.number(), top: z.number() }).nullable().optional(),
                updatedAt: z.number(),
              })
              .nullable()
              .optional(),
          })
          .optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: ProgressBeaconPayload) => {
      applyProgressPatch(args, {
        dataDir,
        mediaPluginDataDir: options.mediaPluginDataDir,
      });
      return {
        content: [{ type: 'text', text: 'saved' }],
        structuredContent: { ok: true },
      };
    }
  );

  registerSharedTool(
    'app_get_media_progress',
    {
      title: 'Get Shared Media Progress',
      description: '读取指定音视频在双插件共享账本中的断点秒数及默认播放偏好',
      inputSchema: z.object({
        filePath: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args: { filePath: string }) => {
      const seconds = loadSharedMediaProgress(args.filePath, options.mediaPluginDataDir);
      const pref = loadMediaSession(dataDir).pref;
      return {
        content: [{ type: 'text', text: `progress:${seconds}` }],
        structuredContent: { filePath: args.filePath, seconds, pref },
      };
    }
  );

  const close = async (): Promise<void> => {
    background.close();
    cachedUiHtml = null;
    try {
      await server.close();
    } catch {
      // 忽略 MCP Server 关闭异常
    }
    await assetHttp.close();
  };

  return { server, assetHttp, close };
}

// 仅作为 CLI 主入口运行时连接 StdioServerTransport
const currentEntryPath = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && resolveRealPathSafely(invokedPath) === resolveRealPathSafely(currentEntryPath)) {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  createMarkdownServer({ dataDir })
    .then(async (runtime) => {
      const transport = new StdioServerTransport();
      await runtime.server.connect(transport);
      installProcessLifecycleGuard({
        name: '[local-obsidian-preview]',
        transport,
        watchStdio: true,
        watchParent: true,
        onShutdown: () => runtime.close(),
      });
      console.error(`[local-obsidian-preview] MCP Server v${SERVER_VERSION} 已就绪 (dataDir=${dataDir})`);
    })
    .catch((err) => {
      console.error('[local-obsidian-preview] MCP Server 启动失败:', err);
      process.exit(1);
    });
}
