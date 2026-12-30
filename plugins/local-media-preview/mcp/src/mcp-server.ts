import { ChildTasks } from '../../../../shared/child-tasks.ts';
import { Background } from '../../../../shared/background.ts';
import type { tasks } from './tasks.ts';
/**
 * Local Media Preview MCP Server
 * - 通过 stdio 提供 MCP 工具与 ui://local-media-preview/app.html MCP App 视图资源
 * - 内置只监听 127.0.0.1 的 HTTP Range 流媒体服务（/media/<fileId>，含 CORS），绕过宿主 200MB 限制
 * - 支持音视频全格式预览、按项目记忆声音/音量/倍速、ffprobe 规格探测、截帧落盘与系统剪贴板复制
 * - 严禁向 stdout 写入任何非 MCP JSON-RPC 的日志，所有日志统一走 console.error（stderr）
 */

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { copyPngToClipboard, parsePngBase64, saveFramePng } from './frame-capture.ts';
import { VideoProgressStore } from './video-progress.ts';
import { installProcessLifecycleGuard } from '../../../../shared/lifecycle-guard.ts';
import {
  FILE_VIEWER_EXTENSIONS,
  MAX_RECENT_FILES,
  MAX_RECENT_ROOTS,
  clampNumber,
  detectProjectForFile,
  isPathAllowed,
  listOpenWithApps,
  loadPersistedState,
  openInExternalPlayer,
  probeMediaMetadata,
  pushRecentUnique,
  resolveEffectiveAudioPref,
  resolveInputPath,
  savePersistedState,
  startMediaHttpServer,
  type EffectiveAudioPref,
  type MediaFileInfo,
  type MediaHttpHandle,
  type MediaMetadata,
  type OpenExternalOptions,
  type PersistedState,
  type ProjectInfo,
  type SiblingMediaItem,
} from './media-http.ts';

const SERVER_NAME = 'local-media-preview';
const SERVER_VERSION = '1.0.7';
const APP_URI = 'ui://local-media-preview/app.html';
const ALL_MEDIA_EXTENSIONS = FILE_VIEWER_EXTENSIONS;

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
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'local-media-preview');
}

/** 定位构建后的 dist/ui.html（优先环境变量 LMP_APP_HTML 便于开发热迭代） */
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

/** 将诊断记录以 JSONL 追加写入 debug.log，同时向 stderr 输出简短摘要 */
function appendDebugLog(dataDir: string, entry: Record<string, unknown>): string {
  const logPath = join(dataDir, 'debug.log');
  const record = {
    ts: new Date().toISOString(),
    ...entry,
  };
  try {
    mkdirSync(dataDir, { recursive: true });
    appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf-8');
  } catch (err) {
    console.error('[local-media-preview] 写入 debug.log 失败:', err);
  }
  console.error(
    `[local-media-preview] tool=${String(entry.tool ?? '')} strategy=${String(entry.resolvedStrategy ?? '')} path=${String(entry.resolvedPath ?? '')} candidates=${String(entry.candidateCount ?? 0)}`
  );
  return logPath;
}

export interface MediaSessionOptions {
  dataDir?: string;
  brainDir?: string;
  uiHtmlPath?: string;
  mediaPort?: number;
  mediaToken?: string;
  enableSpotlight?: boolean;
  includeFallbackRoots?: boolean;
  openExternalFn?: (absFilePath: string, options?: OpenExternalOptions) => Promise<void>;
  copyPngFn?: (pngBuffer: Buffer) => Promise<void>;
}

export interface MediaMcpRuntime {
  server: McpServer;
  mediaHttp: MediaHttpHandle;
  debugLogPath: string;
  close: () => Promise<void>;
}

interface BuiltMediaPayload {
  fileInfo: MediaFileInfo;
  mediaMeta: MediaMetadata | null;
  projectInfo: ProjectInfo;
  audioPref: EffectiveAudioPref;
  siblings: SiblingMediaItem[];
}

/** 创建 MCP Server 与内置 HTTP Range 流媒体服务 */
export async function createMediaMcpRuntime(
  options: MediaSessionOptions = {}
): Promise<MediaMcpRuntime> {
  const probes = new ChildTasks();
  const background = new Background<typeof tasks>(import.meta.url);
  const dataDir =
    options.dataDir ??
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'local-media-preview');
  const brainDir =
    options.brainDir ??
    (process.env.LMP_BRAIN_DIR?.trim() || join(homedir(), '.gemini', 'antigravity', 'brain'));
  const statePath = join(dataDir, 'state.json');
  const debugLogPath = join(dataDir, 'debug.log');
  const uiHtmlPath = options.uiHtmlPath ?? resolveUiHtmlPath();
  const openExternal = options.openExternalFn ?? openInExternalPlayer;
  const copyPng = options.copyPngFn ?? copyPngToClipboard;
  const enableSpotlight = options.enableSpotlight ?? true;
  const includeFallbackRoots = options.includeFallbackRoots ?? true;

  const videoProgress = new VideoProgressStore(join(dataDir, 'video-progress.json'));
  const mediaHttp = await startMediaHttpServer({
    videoProgress,
    port: options.mediaPort ?? 0,
    token: options.mediaToken,
  });

  let state: PersistedState = loadPersistedState(statePath);
  let cachedUiHtml: { path: string; mtimeMs: number; size: number; html: string } | null = null;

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

  /** 注册媒体文件、探测元数据、识别项目与生效音频偏好并更新持久化记录 */
  async function buildMediaPayload(
    filePath: string,
    knownRoots: string[] = []
  ): Promise<BuiltMediaPayload> {
    const fileInfo = mediaHttp.registry.register(filePath);
    const projectInfo = detectProjectForFile(fileInfo.path, knownRoots);
    const mediaMeta = await probeMediaMetadata(fileInfo.path, probes);
    const siblings = await background.run('listSiblingMediaFiles', fileInfo.path);

    const stateChanged =
      state.lastFile !== fileInfo.path ||
      state.recentFiles[0] !== fileInfo.path ||
      state.recentRoots[0] !== projectInfo.projectKey;
    if (stateChanged) {
      state.lastFile = fileInfo.path;
      state.recentFiles = pushRecentUnique(state.recentFiles, fileInfo.path, MAX_RECENT_FILES);
      state.recentRoots = pushRecentUnique(state.recentRoots, projectInfo.projectKey, MAX_RECENT_ROOTS);
      savePersistedState(statePath, state);
    }

    const audioPref = resolveEffectiveAudioPref(state, projectInfo);
    if (fileInfo.kind === 'video') fileInfo.resumeTimeSec = videoProgress.read(fileInfo);
    if (projectInfo.projectKey) {
      setImmediate(() => {
        void background.run('warmMediaIndexAsync', projectInfo.projectKey).catch(() => {});
      });
    }
    return { fileInfo, mediaMeta, projectInfo, audioPref, siblings };
  }

  // 1. 注册 MCP App 单文件 HTML UI 资源（CSP 放行本地 HTTP Range 服务并申请剪贴板权限）
  const uiResourceMeta = {
    prefersBorder: false,
    permissions: {
      clipboardWrite: {},
    },
    csp: {
      resourceDomains: [mediaHttp.origin],
      connectDomains: [mediaHttp.origin],
      frameDomains: [mediaHttp.origin],
    },
  };

  registerAppResource(
    server,
    'Local Media Preview',
    APP_URI,
    {
      description: 'Local Media Preview interactive player UI backed by local HTTP Range streaming',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: uiResourceMeta },
    },
    async () => {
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
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: cachedUiHtml.html,
            _meta: { ui: uiResourceMeta },
          },
        ],
      };
    }
  );

  // 2. 注册 aux_pane 入口工具 preview_media（模型与辅助面板 "+" 菜单均可调用）
  registerAppTool(
    server,
    'preview_media',
    {
      title: 'Local Media Preview',
      description:
        '在 Antigravity 右侧辅助面板以专业播放器与 HTTP Range 流式播放本地音视频文件（支持 >200MB 视频、按项目记忆声音与时间码批注）。',
      inputSchema: z.object({
        filePath: z.string().optional().describe('要预览的本地音视频文件绝对路径或 file:// URI（可选）'),
      }),
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Local Media Preview' }],
        },
      },
    },
    async (args) => {
      const rawPath = args?.filePath?.trim() || '';
      const roots = await getClientRootPaths();
      let payload: BuiltMediaPayload | null = null;
      let resolvedStrategy = 'none';
      let errorMessage = '';

      if (rawPath) {
        try {
          payload = await buildMediaPayload(rawPath, roots);
          resolvedStrategy = 'direct';
        } catch (err) {
          errorMessage = err instanceof Error ? err.message : String(err);
        }
      } else if (state.lastFile && existsSync(state.lastFile)) {
        try {
          payload = await buildMediaPayload(state.lastFile, roots);
          resolvedStrategy = 'recent';
        } catch {
          payload = null;
        }
      }

      appendDebugLog(dataDir, {
        tool: 'preview_media',
        args: args ?? {},
        resolvedStrategy,
        resolvedPath: payload?.fileInfo.path ?? '',
        candidateCount: payload ? 1 : 0,
        error: errorMessage || undefined,
      });

      const summary = payload
        ? `已在 Local Media Preview 打开：${payload.fileInfo.path}（${(payload.fileInfo.size / 1024 / 1024).toFixed(1)} MiB）`
        : errorMessage
          ? `打开媒体失败：${errorMessage}`
          : '已打开 Local Media Preview（点击顶部打开按钮或粘贴本地音视频路径）';

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: {
          mode: 'aux_pane',
          mediaOrigin: mediaHttp.origin,
          token: mediaHttp.token,
          incomingFile: rawPath ? { name: basename(rawPath), resourceUri: rawPath } : null,
          resolution: {
            strategy: resolvedStrategy,
            candidates: payload
              ? [
                  {
                    path: payload.fileInfo.path,
                    name: payload.fileInfo.name,
                    size: payload.fileInfo.size,
                    mtimeMs: payload.fileInfo.mtimeMs,
                    source: resolvedStrategy === 'recent' ? 'recent' : 'uri',
                  },
                ]
              : [],
          },
          currentFile: payload?.fileInfo ?? null,
          mediaMeta: payload?.mediaMeta ?? null,
          projectInfo: payload?.projectInfo ?? null,
          audioPref: payload?.audioPref ?? { ...state.globalAudioPref, inheritedFrom: 'global' },
          audioScope: state.audioScope,
          projectPrefs: state.projectPrefs,
          siblings: payload?.siblings ?? [],
          streamUrl: payload?.fileInfo.streamUrl ?? '',
          error: errorMessage || undefined,
          debugLogPath,
          state,
        },
      };
    }
  );

  // 3. 注册自定义音视频文件查看器入口 view_media_file（点击链接时由宿主调用）
  registerAppTool(
    server,
    'view_media_file',
    {
      title: 'Local Media Preview',
      description: '接管本地音视频文件标签页，跳过全量 readServerResource，直接走本地 HTTP Range 流式播放',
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
              title: 'Local Media Preview',
              extensions: ALL_MEDIA_EXTENSIONS,
            },
          ],
        },
      },
    },
    async (args) => {
      const incomingName = args?.file?.name || '';
      const incomingUri = args?.file?.resourceUri || '';
      const roots = await getClientRootPaths();

      // 关键：严禁读取媒体内容字节，仅按 URI/最近记录/工作区/回退目录/brain/Spotlight 反查本地路径
      const resolution = await background.run('resolveMediaCandidates', {
        fileName: incomingName,
        resourceUri: incomingUri,
        roots,
        recentRoots: state.recentRoots,
        recentFiles: state.recentFiles,
        brainDir,
        enableSpotlight,
        includeFallbackRoots,
      });

      let payload: BuiltMediaPayload | null = null;
      if (resolution.bestPath) {
        try {
          payload = await buildMediaPayload(resolution.bestPath, roots);
        } catch (err) {
          console.error('[local-media-preview] 注册命中媒体失败:', err);
        }
      }

      appendDebugLog(dataDir, {
        tool: 'view_media_file',
        args: args ?? {},
        resolvedStrategy: resolution.strategy,
        resolvedPath: payload?.fileInfo.path ?? '',
        candidateCount: resolution.candidates.length,
      });

      const textSummary = payload
        ? `已接管媒体查看器：${payload.fileInfo.path}（strategy=${resolution.strategy}, ${(payload.fileInfo.size / 1024 / 1024).toFixed(1)} MiB）`
        : `已进入媒体查看器，但未自动定位到本地文件：${incomingName || incomingUri || '未知文件'}`;

      return {
        content: [{ type: 'text', text: textSummary }],
        structuredContent: {
          mode: 'file_viewer',
          mediaOrigin: mediaHttp.origin,
          token: mediaHttp.token,
          incomingFile: {
            name: incomingName,
            resourceUri: incomingUri,
          },
          resolution: {
            strategy: resolution.strategy,
            candidates: resolution.candidates,
          },
          currentFile: payload?.fileInfo ?? null,
          mediaMeta: payload?.mediaMeta ?? null,
          projectInfo: payload?.projectInfo ?? null,
          audioPref: payload?.audioPref ?? { ...state.globalAudioPref, inheritedFrom: 'global' },
          audioScope: state.audioScope,
          projectPrefs: state.projectPrefs,
          siblings: payload?.siblings ?? [],
          streamUrl: payload?.fileInfo.streamUrl ?? '',
          debugLogPath,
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

  // 4. App-only 工具：按路径挂载并切换当前播放媒体
  registerAppTool(
    server,
    'app_open_media',
    {
      title: 'Open Local Media File',
      description: '挂载并切换指定本地音视频文件为 HTTP Range 流地址，并返回规格与项目音频偏好',
      inputSchema: z.object({
        filePath: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const roots = await getClientRootPaths();
      const payload = await buildMediaPayload(args.filePath, roots);
      appendDebugLog(dataDir, {
        tool: 'app_open_media',
        args: { filePath: args.filePath },
        resolvedStrategy: 'manual',
        resolvedPath: payload.fileInfo.path,
        candidateCount: 1,
      });
      return {
        content: [{ type: 'text', text: payload.fileInfo.path }],
        structuredContent: {
          mediaOrigin: mediaHttp.origin,
          token: mediaHttp.token,
          fileInfo: payload.fileInfo,
          mediaMeta: payload.mediaMeta,
          projectInfo: payload.projectInfo,
          audioPref: payload.audioPref,
          audioScope: state.audioScope,
          projectPrefs: state.projectPrefs,
          siblings: payload.siblings,
          streamUrl: payload.fileInfo.streamUrl,
          state,
        },
      };
    }
  );

  // 5. App-only 工具：保存或重置按项目/全局音频与倍速偏好
  registerAppTool(
    server,
    'app_save_audio_pref',
    {
      title: 'Save Audio Preference',
      description: '持久化按项目或全局的静音状态、音量与播放倍速',
      inputSchema: z.object({
        projectKey: z.string().optional(),
        projectName: z.string().optional(),
        scope: z.enum(['project', 'global']).optional(),
        muted: z.boolean().optional(),
        volume: z.number().optional(),
        playbackRate: z.number().optional(),
        resetProjectKey: z.string().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.scope === 'project' || args.scope === 'global') {
        state.audioScope = args.scope;
      }

      if (args.resetProjectKey) {
        delete state.projectPrefs[args.resetProjectKey];
      }

      const hasPrefFields =
        typeof args.muted === 'boolean' ||
        typeof args.volume === 'number' ||
        typeof args.playbackRate === 'number';

      if (hasPrefFields) {
        if (state.audioScope === 'project' && args.projectKey) {
          const existing = state.projectPrefs[args.projectKey];
          const base = existing ?? state.globalAudioPref;
          state.projectPrefs[args.projectKey] = {
            projectKey: args.projectKey,
            projectName: args.projectName || existing?.projectName || basename(args.projectKey),
            muted: typeof args.muted === 'boolean' ? args.muted : base.muted,
            volume: clampNumber(args.volume, 0, 1, base.volume),
            playbackRate: clampNumber(args.playbackRate, 0.5, 2, base.playbackRate),
            updatedAt: Date.now(),
          };
        } else {
          state.globalAudioPref = {
            muted: typeof args.muted === 'boolean' ? args.muted : state.globalAudioPref.muted,
            volume: clampNumber(args.volume, 0, 1, state.globalAudioPref.volume),
            playbackRate: clampNumber(args.playbackRate, 0.5, 2, state.globalAudioPref.playbackRate),
          };
        }
      }

      savePersistedState(statePath, state);

      const effectiveProject: ProjectInfo = {
        projectKey: args.projectKey || '',
        projectName: args.projectName || (args.projectKey ? basename(args.projectKey) : ''),
      };
      const audioPref = resolveEffectiveAudioPref(state, effectiveProject);

      return {
        content: [{ type: 'text', text: `已更新音频偏好（scope=${state.audioScope}）` }],
        structuredContent: {
          audioPref,
          audioScope: state.audioScope,
          globalAudioPref: state.globalAudioPref,
          projectPrefs: state.projectPrefs,
        },
      };
    }
  );

  // 6. App-only 工具：将视频截帧 PNG 落盘保存并返回本地路径
  registerAppTool(
    server,
    'app_save_frame',
    {
      title: 'Save Video Frame',
      description: '将当前视频画面截帧 PNG 落盘到插件数据目录 frames/ 并返回路径',
      inputSchema: z.object({
        imageBase64: z.string(),
        fileName: z.string(),
        timeSec: z.number(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const pngBuffer = parsePngBase64(args.imageBase64);
      const framePath = saveFramePng(dataDir, pngBuffer, args.fileName, args.timeSec);
      return {
        content: [{ type: 'text', text: framePath }],
        structuredContent: { framePath, byteLength: pngBuffer.byteLength },
      };
    }
  );

  // 7. App-only 工具：将视频截帧 PNG 写入系统剪贴板
  registerAppTool(
    server,
    'app_copy_frame',
    {
      title: 'Copy Video Frame',
      description: '将视频截帧 PNG 写入系统剪贴板',
      inputSchema: z.object({
        imageBase64: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const pngBuffer = parsePngBase64(args.imageBase64);
      await copyPng(pngBuffer);
      return {
        content: [{ type: 'text', text: '已复制截帧到系统剪贴板' }],
        structuredContent: { ok: true, byteLength: pngBuffer.byteLength },
      };
    }
  );

  // 8. App-only 工具：枚举当前文件可用的外部打开应用列表
  registerAppTool(
    server,
    'app_list_open_apps',
    {
      title: 'List Open-With Applications',
      description: '枚举本机支持打开目标音视频文件的已安装应用列表（默认应用置顶）',
      inputSchema: z.object({
        filePath: z.string(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const result = await listOpenWithApps(args.filePath);
      return {
        content: [{ type: 'text', text: `找到 ${result.apps.length} 个可用应用` }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    }
  );

  // 9. App-only 工具：使用系统默认或指定播放器打开媒体，或在访达中显示
  registerAppTool(
    server,
    'app_open_external',
    {
      title: 'Open Media Externally',
      description: '使用系统默认或指定播放器打开当前本地音视频文件，或在访达中显示',
      inputSchema: z.object({
        filePath: z.string(),
        appPath: z.string().optional(),
        bundleId: z.string().optional(),
        reveal: z.boolean().optional(),
      }),
      _meta: APP_ONLY_META,
    },
    async (args) => {
      await openExternal(args.filePath, {
        appPath: args.appPath,
        bundleId: args.bundleId,
        reveal: args.reveal,
      });
      const text = args.reveal
        ? `已在访达中显示：${args.filePath}`
        : args.appPath
          ? `已用指定应用打开：${args.appPath}`
          : `已在外部播放器打开：${args.filePath}`;
      return {
        content: [{ type: 'text', text }],
        structuredContent: { ok: true },
      };
    }
  );

  const close = async (): Promise<void> => {
    background.close();
    cachedUiHtml = null;
    await Promise.all([server.close().catch(() => {}), mediaHttp.close(), probes.close(0)]);
  };

  return { server, mediaHttp, debugLogPath, close };
}

/** 作为独立 stdio MCP Server 启动入口 */
async function main(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const runtime = await createMediaMcpRuntime({ dataDir });
  const transport = new StdioServerTransport();

  await runtime.server.connect(transport);
  installProcessLifecycleGuard({
    name: '[local-media-preview]',
    transport,
    watchStdio: true,
    watchParent: true,
    onShutdown: () => runtime.close(),
  });
  console.error(`[local-media-preview] MCP stdio server v${SERVER_VERSION} 已就绪 (dataDir=${dataDir})`);
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectEntry) {
  main().catch((err) => {
    console.error('[local-media-preview] 启动失败:', err);
    process.exit(1);
  });
}
