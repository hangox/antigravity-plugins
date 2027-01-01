/**
 * 反重力 LCU 预览 MCP Server (v1.0.0)
 * - 提供 preview_lcu（aux_pane 右侧面板入口）与 app-only 工具
 * - 内置 127.0.0.1 HTTP 预览服务并写 runtime.json 供 Sidecar 透明代理共享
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
import {
  installProcessLifecycleGuard,
  isProcessAlive,
} from '../../../../shared/lifecycle-guard.ts';
import { startPreviewHttpServer, type PreviewHttpHandle } from './preview-http.ts';

const SERVER_NAME = 'lcu-preview';
const SERVER_VERSION = '1.0.0';
const APP_URI = 'ui://lcu-preview/app.html';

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
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'lcu-preview');
}

function resolveUiHtmlPath(): string {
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

export interface LcuPreviewRuntime {
  server: McpServer;
  previewHttp: PreviewHttpHandle;
  close: () => Promise<void>;
}

export async function createLcuPreviewRuntime(options: { dataDir?: string } = {}): Promise<LcuPreviewRuntime> {
  const dataDir =
    options.dataDir ??
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'lcu-preview');
  const uiHtmlPath = resolveUiHtmlPath();
  const previewHttp = await startPreviewHttpServer({ port: 0 });
  const runtimeFilePath = join(dataDir, 'runtime.json');

  const writeRuntimeFile = () => {
    try {
      mkdirSync(dataDir, { recursive: true });
      const tmp = `${runtimeFilePath}.${process.pid}.tmp`;
      writeFileSync(
        tmp,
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
        'utf8'
      );
      renameSync(tmp, runtimeFilePath);
    } catch (err) {
      console.error('[lcu-preview] 写入 runtime.json 失败:', err);
    }
  };

  const removeRuntimeFile = () => {
    try {
      if (!existsSync(runtimeFilePath)) return;
      const raw = JSON.parse(readFileSync(runtimeFilePath, 'utf8')) as { pid?: number };
      if (raw.pid === process.pid) unlinkSync(runtimeFilePath);
    } catch {
      // 忽略清理异常
    }
  };

  const ensureRuntimeFile = () => {
    try {
      if (!existsSync(runtimeFilePath)) {
        writeRuntimeFile();
        return;
      }
      const raw = JSON.parse(readFileSync(runtimeFilePath, 'utf8')) as { pid?: number };
      if (!raw.pid || !isProcessAlive(raw.pid)) writeRuntimeFile();
    } catch {
      writeRuntimeFile();
    }
  };

  writeRuntimeFile();
  const keepTimer = setInterval(ensureRuntimeFile, 5_000);
  keepTimer.unref?.();

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  registerAppResource(server, 'LCU Preview UI', APP_URI, {}, async () => {
    const html = existsSync(uiHtmlPath) ? readFileSync(uiHtmlPath, 'utf8') : '<html><body>UI missing</body></html>';
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
        },
      ],
    };
  });

  registerAppTool(
    server,
    'preview_lcu',
    {
      title: '反重力 LCU 预览',
      description: '在 Antigravity 右侧辅助面板实时预览 LCU 正在操控的桌面应用或浏览器窗口画面与操作时间线。',
      inputSchema: {
        refresh: z.boolean().optional().describe('是否立即刷新可预览窗口列表'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async () => {
      return {
        content: [
          {
            type: 'text',
            text: '已打开反重力 LCU 预览面板。',
          },
        ],
        structuredContent: {
          streamOrigin: previewHttp.origin,
          token: previewHttp.token,
          state: previewHttp.getState(),
        },
      };
    }
  );

  registerAppTool(
    server,
    'lcu_ui_get_state',
    {
      title: '获取 LCU 预览状态',
      description: '读取当前 LCU 预览状态与本地流地址。',
      inputSchema: {},
      _meta: {
        ui: { resourceUri: APP_URI, visibility: ['app'] },
      },
    },
    async () => ({
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: {
        streamOrigin: previewHttp.origin,
        token: previewHttp.token,
        state: previewHttp.getState(),
      },
    })
  );

  return {
    server,
    previewHttp,
    async close() {
      clearInterval(keepTimer);
      removeRuntimeFile();
      await previewHttp.close();
      await server.close().catch(() => {});
    },
  };
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1].endsWith('mcp-server.mjs');

if (isDirectEntry) {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  createLcuPreviewRuntime({ dataDir }).then(
    async (runtime) => {
      const transport = new StdioServerTransport();
      await runtime.server.connect(transport);
      installProcessLifecycleGuard({
        name: '[lcu-preview-mcp]',
        watchStdio: true,
        watchParent: true,
        onShutdown: () => runtime.close(),
      });
    },
    (err) => {
      console.error('[lcu-preview-mcp] 启动失败:', err);
      process.exit(1);
    }
  );
}
