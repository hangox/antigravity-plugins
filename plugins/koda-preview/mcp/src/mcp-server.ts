/**
 * 反重力 Koda 预览 MCP Server (v1.0.0)
 * - 提供 MCP App 工具 preview_koda（aux_pane 右侧面板入口）与 app-only 控制工具
 * - 内置 127.0.0.1 HTTP 预览服务并写入 ${dataDir}/runtime.json 供 Sidecar 透明代理共享
 * - 严禁向 stdout 写入任何非 MCP JSON-RPC 日志，所有日志统一走 console.error（stderr）
 */

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { openProjectInKoda, revealProjectInFinder } from './koda-launcher.ts';
import {
  loadKodaProjectPayload,
  resolveKodaProject,
  scanKodaProjects,
  validateKodaProject,
} from './koda-project.ts';
import { startPreviewHttpServer, type PreviewHttpHandle } from './preview-http.ts';
import {
  installProcessLifecycleGuard,
  isProcessAlive,
} from '../../../../shared/lifecycle-guard.ts';

const SERVER_NAME = 'koda-preview';
const SERVER_VERSION = '1.0.0';
const APP_URI = 'ui://koda-preview/app.html';

/** 解析命令行 --data-dir 参数 */
function parseDataDirArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-dir' && i + 1 < argv.length && argv[i + 1].trim()) {
      return resolve(argv[i + 1].trim());
    }
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) return resolve(val);
    }
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'koda-preview');
}

/** 定位构建后的 dist/ui.html（支持 KP_APP_HTML 环境变量热迭代） */
function resolveUiHtmlPath(): string {
  const envPath = process.env.KP_APP_HTML?.trim();
  if (envPath && existsSync(envPath)) return envPath;
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(currentDir, 'ui.html'),
    join(currentDir, '..', 'dist', 'ui.html'),
    join(currentDir, '..', '..', 'dist', 'ui.html'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return join(currentDir, '..', 'dist', 'ui.html');
}

export interface KodaPreviewRuntimeOptions {
  dataDir?: string;
  uiHtmlPath?: string;
  httpPort?: number;
  httpToken?: string;
  extraScanRoots?: string[];
}

export interface KodaPreviewRuntime {
  server: McpServer;
  previewHttp: PreviewHttpHandle;
  close: () => Promise<void>;
}

/** 创建 Koda 预览 MCP Server 与本地 HTTP 服务运行时 */
export async function createKodaPreviewRuntime(
  options: KodaPreviewRuntimeOptions = {}
): Promise<KodaPreviewRuntime> {
  const dataDir =
    options.dataDir ??
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'koda-preview');
  const uiHtmlPath = options.uiHtmlPath ?? resolveUiHtmlPath();
  const extraScanRoots = options.extraScanRoots ?? [];

  const previewHttp = await startPreviewHttpServer({
    port: options.httpPort ?? 0,
    token: options.httpToken,
    extraScanRoots,
    uiHtmlPath,
  });

  // 维护 runtime.json 供 Sidecar 优先代理复用
  const runtimeFilePath = join(dataDir, 'runtime.json');
  const writeRuntimeFile = () => {
    try {
      mkdirSync(dataDir, { recursive: true });
      const tmpPath = `${runtimeFilePath}.${process.pid}.tmp`;
      writeFileSync(
        tmpPath,
        `${JSON.stringify(
          {
            origin: previewHttp.origin,
            port: previewHttp.port,
            token: previewHttp.token,
            pid: process.pid,
            updatedAt: new Date().toISOString(),
          },
          null,
          2
        )}\n`,
        'utf-8'
      );
      renameSync(tmpPath, runtimeFilePath);
    } catch (err) {
      console.error('[koda-preview] 写入 runtime.json 失败:', err);
    }
  };
  const removeRuntimeFile = () => {
    try {
      if (!existsSync(runtimeFilePath)) return;
      const raw = JSON.parse(readFileSync(runtimeFilePath, 'utf-8')) as { pid?: number };
      if (raw.pid === process.pid) unlinkSync(runtimeFilePath);
    } catch {
      // 忽略清理异常
    }
  };
  const ensureRuntimeFile = (force = false) => {
    try {
      if (!existsSync(runtimeFilePath)) {
        writeRuntimeFile();
        return;
      }
      const raw = JSON.parse(readFileSync(runtimeFilePath, 'utf-8')) as {
        pid?: number;
        port?: number;
        token?: string;
      };
      if (force) {
        if (raw.pid !== process.pid || raw.port !== previewHttp.port || raw.token !== previewHttp.token) {
          writeRuntimeFile();
        }
        return;
      }
      if (!raw.pid || !isProcessAlive(raw.pid)) {
        writeRuntimeFile();
      }
    } catch {
      writeRuntimeFile();
    }
  };

  writeRuntimeFile();
  const runtimeGuardTimer = setInterval(() => ensureRuntimeFile(false), 30_000);
  runtimeGuardTimer.unref?.();

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { resources: {}, tools: {} } }
  );

  // CSP 放行本地 previewHttp origin（支持跨源视频流、音频、组件 iframe 与 API 请求）
  const uiResourceMeta = {
    prefersBorder: false,
    csp: {
      resourceDomains: [previewHttp.origin],
      connectDomains: [previewHttp.origin],
      frameDomains: [previewHttp.origin],
    },
  };

  registerAppResource(
    server,
    '反重力 Koda 预览',
    APP_URI,
    {
      description: '反重力 Koda 预览交互界面（舞台合成、时间线、校验与跳转桌面端）',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: uiResourceMeta },
    },
    async () => {
      if (!existsSync(uiHtmlPath)) {
        throw new Error(`找不到构建后的 UI 资源文件：${uiHtmlPath}`);
      }
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: readFileSync(uiHtmlPath, 'utf-8'),
            _meta: { ui: uiResourceMeta },
          },
        ],
      };
    }
  );

  // 主入口工具：preview_koda（aux_pane 右侧面板）
  registerAppTool(
    server,
    'preview_koda',
    {
      title: '反重力 Koda 预览',
      description:
        '在 Antigravity 右侧辅助面板预览本地 Flova Koda 视频工程（主画面、运镜、字幕与粒子组件、多轨音频与时间线），支持一键跳转 Flova Koda 桌面端。',
      inputSchema: z.object({
        projectPath: z.string().optional().describe('可选：Koda 工程绝对路径、工程名或 projectId'),
        timelineHref: z.string().optional().describe('可选：指定要打开的时间线 href（如 timelines/xxx.html）'),
        timeSec: z.number().optional().describe('可选：初始定位的时间码（秒）'),
      }),
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'aux_pane',
              title: '反重力 Koda 预览',
              hideFloatingComposer: true,
            },
          ],
        },
      },
    },
    async (args) => {
      ensureRuntimeFile(true);
      const projects = scanKodaProjects(extraScanRoots);
      for (const p of projects) previewHttp.registry.set(p.projectKey, p.rootPath);

      const target = resolveKodaProject(args?.projectPath, previewHttp.registry, extraScanRoots);
      const encoded = target ? encodeURIComponent(target.rootPath) : '';
      const summaryText = target
        ? `已在反重力 Koda 预览打开工程：${target.displayName}（${target.rootPath}）。直达链接：[反重力 Koda 预览 (${target.displayName})](sidecar://koda-preview/koda_ui/?project=${encoded})`
        : '已打开反重力 Koda 预览面板（当前未扫描到本地 Koda 工程）。';

      return {
        content: [{ type: 'text', text: summaryText }],
        structuredContent: {
          previewOrigin: previewHttp.origin,
          httpToken: previewHttp.token,
          initialProject: target?.projectKey ?? null,
          initialTimeline: args?.timelineHref ?? target?.defaultTimelineHref ?? null,
          initialTimeSec: typeof args?.timeSec === 'number' && Number.isFinite(args.timeSec) ? Math.max(0, args.timeSec) : 0,
          projects,
        },
      };
    }
  );

  // App-only：列出工程
  registerAppTool(
    server,
    'app_list_projects',
    {
      title: '列出 Koda 工程',
      description: '扫描并列出本地全部 Flova Koda 工程（仅限 UI 面板调用）',
      inputSchema: z.object({}),
      _meta: { ui: { visibility: ['app'] } },
    },
    async () => {
      const projects = scanKodaProjects(extraScanRoots);
      for (const p of projects) previewHttp.registry.set(p.projectKey, p.rootPath);
      return {
        content: [{ type: 'text', text: `共扫描到 ${projects.length} 个 Koda 工程` }],
        structuredContent: {
          ok: true,
          previewOrigin: previewHttp.origin,
          httpToken: previewHttp.token,
          projects,
          defaultProjectKey: projects[0]?.projectKey ?? null,
        },
      };
    }
  );

  // App-only：加载工程与时间线详情
  registerAppTool(
    server,
    'app_load_project',
    {
      title: '加载 Koda 工程时间线',
      description: '解析指定 Koda 工程与时间线（仅限 UI 面板调用）',
      inputSchema: z.object({
        project: z.string().optional(),
        timeline: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const summary = resolveKodaProject(args.project, previewHttp.registry, extraScanRoots);
      if (!summary) {
        return {
          content: [{ type: 'text', text: '未找到指定 Koda 工程' }],
          structuredContent: { ok: false, error: '未找到指定 Koda 工程' },
        };
      }
      const payload = loadKodaProjectPayload(summary, args.timeline);
      return {
        content: [{ type: 'text', text: `已加载工程：${summary.displayName}` }],
        structuredContent: {
          ok: true,
          previewOrigin: previewHttp.origin,
          httpToken: previewHttp.token,
          ...payload,
        },
      };
    }
  );

  // App-only：官方校验
  registerAppTool(
    server,
    'app_validate_project',
    {
      title: '校验 Koda 工程',
      description: '调用官方 flova-cli.mjs 对工程执行 lint 与 validate（仅限 UI 面板调用）',
      inputSchema: z.object({
        project: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const summary = resolveKodaProject(args.project, previewHttp.registry, extraScanRoots);
      if (!summary) {
        return {
          content: [{ type: 'text', text: '未找到指定 Koda 工程' }],
          structuredContent: { ok: false, error: '未找到指定 Koda 工程' },
        };
      }
      const validation = await validateKodaProject(summary);
      return {
        content: [{ type: 'text', text: validation.available ? '已完成官方校验' : validation.reason ?? '校验不可用' }],
        structuredContent: { ok: true, validation },
      };
    }
  );

  // App-only：打开桌面端或 Finder
  registerAppTool(
    server,
    'app_open_koda',
    {
      title: '在 Koda 中打开工程',
      description: '唤起本地 Flova Koda 桌面端或在 Finder 打开工程目录（仅限 UI 面板调用）',
      inputSchema: z.object({
        project: z.string().optional(),
        action: z.enum(['koda', 'finder']).optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const summary = resolveKodaProject(args.project, previewHttp.registry, extraScanRoots);
      if (!summary) {
        return {
          content: [{ type: 'text', text: '未找到指定 Koda 工程' }],
          structuredContent: { ok: false, error: '未找到指定 Koda 工程' },
        };
      }
      const result =
        args.action === 'finder'
          ? await revealProjectInFinder(summary)
          : await openProjectInKoda(summary);
      return {
        content: [{ type: 'text', text: result.message }],
        structuredContent: result,
      };
    }
  );

  const close = async () => {
    clearInterval(runtimeGuardTimer);
    removeRuntimeFile();
    await previewHttp.close();
    await server.close().catch(() => {});
  };

  return { server, previewHttp, close };
}

async function runStdioServer(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const runtime = await createKodaPreviewRuntime({ dataDir });
  const transport = new StdioServerTransport();
  await runtime.server.connect(transport);

  installProcessLifecycleGuard({
    name: '[koda-preview]',
    transport,
    watchStdio: true,
    watchParent: true,
    onShutdown: () => runtime.close(),
  });
  console.error(`[koda-preview] MCP server 已启动 (origin=${runtime.previewHttp.origin})`);
}

const isDirectEntry =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runStdioServer().catch((err) => {
    console.error('[koda-preview] 启动异常:', err);
    process.exit(1);
  });
}
