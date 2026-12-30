/**
 * Ego Browser Preview MCP Server (v1.3.0)
 * - 通过 stdio 提供 MCP 工具与 ui://ego-browser-preview/app.html MCP App 视图资源
 * - 内置 127.0.0.1 实时流 HTTP 服务（SSE 状态/帧推送 + JPEG 抓帧 + /pip 浮窗页）
 * - 支持一键弹出/关闭 macOS 原生右下角置顶悬浮小窗（ego-pip-helper）
 * - 支持点击画面批注纠偏并落盘带红点截帧 PNG
 * - 严禁向 stdout 写入任何非 MCP JSON-RPC 的日志，所有日志统一走 console.error（stderr）
 */

import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  appendFileSync,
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
import { EgoBridge, type EgoBridgeOptions, type EgoMonitorState } from './ego-bridge.ts';
import { saveAnnotationPng } from './frame-annotation.ts';
import { PipWindowManager } from './pip-window.ts';
import { startPreviewHttpServer, type PreviewHttpHandle } from './preview-http.ts';
import {
  installProcessLifecycleGuard,
  isProcessAlive,
} from '../../../../shared/lifecycle-guard.ts';

const SERVER_NAME = 'ego-browser-preview';
const SERVER_VERSION = '1.3.0';
const APP_URI = 'ui://ego-browser-preview/app.html';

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
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'ego-browser-preview');
}

/** 定位构建后的 dist/ui.html（优先环境变量 EBP_APP_HTML 便于开发热迭代） */
function resolveUiHtmlPath(): string {
  const envPath = process.env.EBP_APP_HTML?.trim();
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

/** 追加诊断日志到 debug.log 并向 stderr 输出简短摘要 */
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
    console.error('[ego-browser-preview] 写入 debug.log 失败:', err);
  }
  console.error(
    `[ego-browser-preview] tool=${String(entry.tool ?? '')} action=${String(entry.action ?? '')} status=${String(entry.status ?? '')}`
  );
  return logPath;
}

export interface EgoPreviewRuntimeOptions {
  dataDir?: string;
  uiHtmlPath?: string;
  httpPort?: number;
  httpToken?: string;
  bridgeOptions?: EgoBridgeOptions;
  pipHelperPath?: string;
}

export interface EgoPreviewRuntime {
  server: McpServer;
  bridge: EgoBridge;
  pip: PipWindowManager;
  previewHttp: PreviewHttpHandle;
  debugLogPath: string;
  close: () => Promise<void>;
}

/** 创建 MCP Server、EgoBridge、原生浮窗管理器与本地实时流服务 */
export async function createEgoPreviewRuntime(
  options: EgoPreviewRuntimeOptions = {}
): Promise<EgoPreviewRuntime> {
  const dataDir =
    options.dataDir ??
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'ego-browser-preview');
  const debugLogPath = join(dataDir, 'debug.log');
  const uiHtmlPath = options.uiHtmlPath ?? resolveUiHtmlPath();

  const bridge = new EgoBridge(options.bridgeOptions);
  const pip = new PipWindowManager({
    dataDir,
    helperBinaryPath: options.pipHelperPath,
    onStatusChange: (open) => {
      bridge.setPipOpen(open);
    },
  });

  const previewHttp = await startPreviewHttpServer({
    port: options.httpPort ?? 0,
    token: options.httpToken,
    bridge,
    onPipAction: pip.action.bind(pip),
  });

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
      console.error('[ego-browser-preview] 写入 runtime.json 失败:', err);
    }
  };
  const removeRuntimeFile = () => {
    try {
      if (!existsSync(runtimeFilePath)) return;
      const raw = JSON.parse(readFileSync(runtimeFilePath, 'utf-8')) as { pid?: number };
      if (raw.pid === process.pid) {
        unlinkSync(runtimeFilePath);
      }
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

  // 1. 注册 MCP App 单文件 HTML UI 资源（CSP 放行本地 HTTP 实时流服务）
  const uiResourceMeta = {
    prefersBorder: false,
    csp: {
      resourceDomains: [previewHttp.origin],
      connectDomains: [previewHttp.origin],
    },
  };

  registerAppResource(
    server,
    'Ego Browser Preview',
    APP_URI,
    {
      description: 'Ego Browser Preview interactive live monitor & PiP launcher UI',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: uiResourceMeta },
    },
    async () => {
      if (!existsSync(uiHtmlPath)) {
        throw new Error(`找不到构建后的 UI 资源文件：${uiHtmlPath}`);
      }
      const html = readFileSync(uiHtmlPath, 'utf-8');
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

  const buildPayload = (state: EgoMonitorState, extra?: Record<string, unknown>) => ({
    streamOrigin: previewHttp.origin,
    token: previewHttp.token,
    state,
    ...extra,
  });

  // 2. 注册主入口工具 preview_ego（模型与右侧辅助面板 "+" 菜单均可调用）
  registerAppTool(
    server,
    'preview_ego',
    {
      title: 'Ego Browser Preview',
      description:
        '在 Antigravity 右侧辅助面板实时预览 ego-browser 的 Agent 任务空间画面与状态，可选同时在屏幕右下角弹出系统级置顶悬浮小窗（PiP）。',
      inputSchema: z.object({
        spaceName: z.string().optional().describe('可选：优先关注的 ego-browser 任务空间名称'),
        openFloating: z.boolean().optional().describe('可选：是否同时弹出屏幕右下角置顶悬浮小窗'),
      }),
      _meta: {
        ui: { resourceUri: APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Ego Browser Preview' }],
        },
      },
    },
    async (args) => {
      ensureRuntimeFile(true);
      if (args?.spaceName?.trim()) {
        bridge.setPreferredSpaceName(args.spaceName.trim());
      } else {
        bridge.touchDemand();
      }

      let pipError = '';
      if (args?.openFloating) {
        const res = await pip.open(previewHttp.pipUrl);
        if (!res.ok) {
          pipError = res.error ?? '弹出悬浮小窗失败';
        }
      }

      // 快速轮询一次空间列表让首屏立即可见当前状态（不阻塞过久）
      const state = await bridge.refreshSpaces().catch(() => bridge.getState());

      appendDebugLog(dataDir, {
        tool: 'preview_ego',
        action: args?.openFloating ? 'open_with_pip' : 'open_pane',
        status: state.status,
        space: state.activeSpaceName,
        pipOpen: state.pipOpen,
        pipError: pipError || undefined,
      });

      const parts = ['已打开 Ego Browser Preview 实时预览面板'];
      if (state.activeSpaceId !== null) {
        parts.push(`当前跟踪任务空间：${state.activeSpaceName || `#${state.activeSpaceId}`}（${state.status}）`);
      } else {
        parts.push('当前暂无运行中的 Agent 任务空间（待机监听中）');
      }
      if (args?.openFloating) {
        parts.push(pipError ? `浮窗启动失败：${pipError}` : '已弹出右下角置顶悬浮小窗');
      }

      return {
        content: [{ type: 'text', text: parts.join('；') }],
        structuredContent: buildPayload(state, {
          pipError: pipError || undefined,
        }),
      };
    }
  );

  // 3. App-only：读取最新状态与本地流鉴权信息
  registerAppTool(
    server,
    'ego_get_state',
    {
      title: '读取 Ego 预览状态',
      description: '读取当前 ego-browser 预览状态（仅限 UI 面板调用）',
      inputSchema: z.object({
        refresh: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const state = args?.refresh
        ? await bridge.refreshSpaces().catch(() => bridge.getState())
        : bridge.getState();
      return {
        content: [{ type: 'text', text: `status=${state.status}` }],
        structuredContent: buildPayload(state),
      };
    }
  );

  // 4. App-only：控制面板动作（切换空间/Tab、暂停恢复、帧率、接管、浮窗开关）
  registerAppTool(
    server,
    'ego_control',
    {
      title: '控制 Ego 预览',
      description: '执行 Ego Browser Preview 控制动作（仅限 UI 面板调用）',
      inputSchema: z.object({
        action: z.enum([
          'selectSpace',
          'autoFollow',
          'selectTab',
          'pause',
          'resume',
          'setInterval',
          'setQuality',
          'reportClientView',
          'handOff',
          'takeOver',
          'focusEgo',
          'togglePip',
          'openPip',
          'closePip',
          'captureNow',
          'refreshSpaces',
          'mouseInput',
          'keyInput',
          'navigate',
        ]),
        spaceId: z.number().optional(),
        spaceName: z.string().optional(),
        tabLabel: z.string().optional(),
        intervalMs: z.number().optional(),
        quality: z.enum(['auto', 'standard', 'hd', 'ultra']).optional(),
        clientId: z.string().optional(),
        surface: z.enum(['pane', 'pip']).optional(),
        visible: z.boolean().optional(),
        physicalWidth: z.number().optional(),
        physicalHeight: z.number().optional(),
        kind: z.enum(['click', 'down', 'move', 'up', 'wheel']).optional(),
        xRatio: z.number().optional(),
        yRatio: z.number().optional(),
        button: z.enum(['left', 'right', 'middle']).optional(),
        clickCount: z.number().optional(),
        deltaX: z.number().optional(),
        deltaY: z.number().optional(),
        text: z.string().optional(),
        chord: z.string().optional(),
        op: z.enum(['back', 'forward', 'reload', 'goto']).optional(),
        url: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      let ok = true;
      let error = '';

      switch (args.action) {
        case 'selectSpace':
          if (typeof args.spaceId === 'number') {
            bridge.selectSpace(args.spaceId);
          } else if (args.spaceName?.trim()) {
            bridge.selectSpaceByName(args.spaceName.trim());
          }
          break;
        case 'autoFollow':
          bridge.setAutoFollow();
          await bridge.refreshSpaces().catch(() => {});
          break;
        case 'selectTab':
          if (typeof args.tabLabel === 'string') bridge.selectTab(args.tabLabel);
          break;
        case 'pause':
          bridge.setPaused(true);
          break;
        case 'resume':
          bridge.setPaused(false);
          break;
        case 'setInterval':
          if (typeof args.intervalMs === 'number') bridge.setIntervalMs(args.intervalMs);
          break;
        case 'setQuality':
          if (args.quality) bridge.setQualityPreset(args.quality);
          break;
        case 'reportClientView':
          if (args.clientId?.trim()) {
            bridge.reportClientView({
              clientId: args.clientId.trim(),
              surface: args.surface === 'pip' ? 'pip' : 'pane',
              visible: Boolean(args.visible),
              physicalWidth: args.physicalWidth,
              physicalHeight: args.physicalHeight,
            });
          }
          break;
        case 'captureNow':
          ok = await bridge.captureNow();
          if (!ok) error = bridge.getState().lastError || '抓帧失败';
          break;
        case 'refreshSpaces':
          await bridge.refreshSpaces();
          break;
        case 'handOff': {
          const res = await bridge.handOffActiveSpace(args.spaceId);
          ok = res.ok;
          error = res.error ?? '';
          break;
        }
        case 'takeOver': {
          const res = await bridge.takeOverActiveSpace(args.spaceId);
          ok = res.ok;
          error = res.error ?? '';
          break;
        }
        case 'mouseInput': {
          const res = await bridge.sendMouseInput({
            spaceId: args.spaceId,
            tabLabel: args.tabLabel,
            kind: args.kind ?? 'click',
            xRatio: args.xRatio ?? 0.5,
            yRatio: args.yRatio ?? 0.5,
            button: args.button,
            clickCount: args.clickCount,
            deltaX: args.deltaX,
            deltaY: args.deltaY,
          });
          ok = res.ok;
          error = res.error ?? '';
          break;
        }
        case 'keyInput': {
          const res = await bridge.sendKeyInput({
            spaceId: args.spaceId,
            tabLabel: args.tabLabel,
            text: args.text,
            chord: args.chord,
          });
          ok = res.ok;
          error = res.error ?? '';
          break;
        }
        case 'navigate': {
          const res = await bridge.navigatePage({
            spaceId: args.spaceId,
            tabLabel: args.tabLabel,
            op: args.op ?? 'reload',
            url: args.url,
          });
          ok = res.ok;
          error = res.error ?? '';
          break;
        }
        case 'focusEgo': {
          const res = await bridge.focusEgoApp();
          ok = res.ok;
          error = res.error ?? '';
          break;
        }
        case 'openPip': {
          const res = await pip.open(previewHttp.pipUrl);
          ok = res.ok;
          error = res.error ?? '';
          break;
        }
        case 'closePip':
          pip.close();
          break;
        case 'togglePip': {
          const res = await pip.toggle(previewHttp.pipUrl);
          ok = res.ok;
          error = res.error ?? '';
          break;
        }
      }

      const state = bridge.getState();
      if (args.action !== 'reportClientView' || !ok) {
        appendDebugLog(dataDir, {
          tool: 'ego_control',
          action: args.action,
          status: ok ? 'ok' : `error:${error}`,
        });
      }

      return {
        content: [{ type: 'text', text: ok ? `已执行 ${args.action}` : `执行失败：${error}` }],
        structuredContent: buildPayload(state, { ok, error: error || undefined }),
      };
    }
  );

  // 5. App-only：保存带红点批注的截帧 PNG 至 ${dataDir}/captures/
  registerAppTool(
    server,
    'ego_save_annotation',
    {
      title: '保存画面批注截帧',
      description: '保存叠加标注红点后的画面 PNG 并返回本地路径（仅限 UI 面板调用）',
      inputSchema: z.object({
        pngBase64: z.string().min(1).max(16 * 1024 * 1024 + 64),
      }),
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      try {
        const saved = saveAnnotationPng(dataDir, args.pngBase64);
        appendDebugLog(dataDir, {
          tool: 'ego_save_annotation',
          action: 'save',
          status: 'ok',
          path: saved.path,
          bytes: saved.size,
        });
        return {
          content: [{ type: 'text', text: `已保存批注截帧：${saved.path}` }],
          structuredContent: { ok: true, path: saved.path, size: saved.size },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text', text: `保存批注截帧失败：${msg}` }],
          structuredContent: { ok: false, error: msg },
        };
      }
    }
  );

  const close = async () => {
    clearInterval(runtimeGuardTimer);
    removeRuntimeFile();
    await Promise.allSettled([pip.shutdown(), previewHttp.close(), bridge.destroy()]);
    await server.close().catch(() => {});
  };

  return {
    server,
    bridge,
    pip,
    previewHttp,
    debugLogPath,
    close,
  };
}

async function runStdioServer(): Promise<void> {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const runtime = await createEgoPreviewRuntime({ dataDir });

  const transport = new StdioServerTransport();
  await runtime.server.connect(transport);
  installProcessLifecycleGuard({
    name: '[ego-browser-preview]',
    transport,
    watchStdio: true,
    watchParent: true,
    onShutdown: () => runtime.close(),
  });
  console.error(`[ego-browser-preview] MCP server 已启动 (origin=${runtime.previewHttp.origin})`);
}

const isDirectEntry =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runStdioServer().catch((err) => {
    console.error('[ego-browser-preview] 启动异常:', err);
    process.exit(1);
  });
}
