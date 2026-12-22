/**
 * Ego Browser Preview Sidecar Web 服务
 * - 供 Antigravity 右侧辅助面板通过 sidecar://ego-browser-preview/ego_ui/ 一键直达打开
 * - 遵循 Sidecar 鉴权约定：校验 Host (127.0.0.1/localhost) 与 ANTIGRAVITY_SIDECAR_UI_TOKEN（支持 Header / Query / HttpOnly Cookie）
 * - 零依赖高可用策略：
 *   1. 优先探测 ${dataDir}/runtime.json 指向的 MCP Server 本地服务并透明代理（共享同一份 EgoBridge 与浮窗）
 *   2. 若 MCP Server 尚未启动，按需拉起内置兜底 EgoBridge + PipWindowManager + PreviewHttpServer，确保链接 100% 秒开可用
 */

import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EgoBridge, type EgoBridgeOptions } from './ego-bridge.ts';
import { PipWindowManager } from './pip-window.ts';
import { startPreviewHttpServer, type PreviewHttpHandle } from './preview-http.ts';

const SIDECAR_HOST = '127.0.0.1';
const COOKIE_NAME = 'ego_sidecar_token';

interface UpstreamInfo {
  origin: string;
  port: number;
  token: string;
  pid?: number;
}

export interface SidecarServerOptions {
  port?: number;
  token?: string;
  dataDir?: string;
  uiHtmlPath?: string;
  bridgeOptions?: EgoBridgeOptions;
  pipHelperPath?: string;
  upstreamWatchIntervalMs?: number;
}

/** 生成上游服务唯一标识（端口 + token） */
function getUpstreamKey(u: UpstreamInfo): string {
  return `${u.port}:${u.token}`;
}

export interface SidecarServerHandle {
  origin: string;
  port: number;
  token: string;
  close: () => Promise<void>;
}

/** 恒定时间比对 token */
function safeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

/** 校验 Host 头仅允许本地回环地址 */
function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const raw = hostHeader.trim();
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return false;
    return raw.slice(1, end).toLowerCase() === '::1';
  }
  const colonIdx = raw.lastIndexOf(':');
  const host = (colonIdx >= 0 ? raw.slice(0, colonIdx) : raw).toLowerCase();
  return host === '127.0.0.1' || host === 'localhost';
}

/** 从 Cookie 字符串中读取指定 key */
function readCookie(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return '';
}

/** 从 Header / Query / Cookie 中提取鉴权 token */
function extractRequestToken(req: IncomingMessage, url: URL): { token: string; fromQuery: boolean } {
  const headerVal = req.headers['x-sidecar-token'];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return { token: headerVal.trim(), fromQuery: false };
  }
  const queryVal = url.searchParams.get('token') ?? url.searchParams.get('__agy_token');
  if (queryVal && queryVal.trim()) {
    return { token: queryVal.trim(), fromQuery: true };
  }
  const cookieVal = readCookie(req.headers.cookie, COOKIE_NAME);
  if (cookieVal) {
    return { token: cookieVal, fromQuery: false };
  }
  return { token: '', fromQuery: false };
}

/** 读取并探测 MCP Server 写入的 runtime.json 是否存活 */
async function probeMcpUpstream(runtimeFilePath: string): Promise<UpstreamInfo | null> {
  if (!existsSync(runtimeFilePath)) return null;
  let info: Partial<UpstreamInfo>;
  try {
    info = JSON.parse(readFileSync(runtimeFilePath, 'utf-8')) as Partial<UpstreamInfo>;
  } catch {
    return null;
  }
  if (!info.port || !info.token || typeof info.port !== 'number' || typeof info.token !== 'string') {
    return null;
  }
  const port = info.port;
  const token = info.token;
  const alive = await new Promise<boolean>((resolvePromise) => {
    const req = httpRequest(
      {
        hostname: SIDECAR_HOST,
        port,
        path: `/api/state?token=${encodeURIComponent(token)}`,
        method: 'GET',
        timeout: 800,
      },
      (res) => {
        res.resume();
        resolvePromise((res.statusCode ?? 0) === 200);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolvePromise(false);
    });
    req.on('error', () => resolvePromise(false));
    req.end();
  });
  if (!alive) return null;
  return {
    origin: `http://${SIDECAR_HOST}:${port}`,
    port,
    token,
    pid: info.pid,
  };
}

/** 定位打包好的 ui.html */
function resolveUiHtmlPath(override?: string): string {
  if (override && existsSync(override)) return override;
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(currentDir, 'ui.html'),
    join(currentDir, '..', 'dist', 'ui.html'),
    join(currentDir, '..', '..', '..', 'mcp', 'dist', 'ui.html'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return join(currentDir, 'ui.html');
}

/** 给 ui.html 注入 Sidecar 模式启动标识，让前端自动走同源 HTTP/SSE */
function injectSidecarBootstrap(html: string, token: string): string {
  const snippet = `<script>window.__EBP_SIDECAR__ = ${JSON.stringify({ token })};</script>`;
  if (html.includes('</head>')) {
    return html.replace('</head>', () => `${snippet}\n</head>`);
  }
  return `${snippet}\n${html}`;
}

/** 启动 Sidecar Web 服务 */
export async function startEgoUiSidecarServer(
  options: SidecarServerOptions = {}
): Promise<SidecarServerHandle> {
  const port = options.port ?? Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const expectedToken = options.token ?? (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');
  const dataDir =
    options.dataDir ??
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'ego-browser-preview');
  const runtimeFilePath = join(dataDir, 'runtime.json');
  const uiHtmlPath = resolveUiHtmlPath(options.uiHtmlPath);

  // 兜底内置运行时（仅当 MCP runtime.json 不可达时按需创建）
  let fallback: {
    bridge: EgoBridge;
    pip: PipWindowManager;
    http: PreviewHttpHandle;
  } | null = null;
  let fallbackInitPromise: Promise<UpstreamInfo> | null = null;
  let fallbackWatchTimer: ReturnType<typeof setInterval> | null = null;
  const activeSse = new Set<{ res: ServerResponse; upstreamKey: string }>();
  const watchIntervalMs = options.upstreamWatchIntervalMs ?? 3000;

  const stopFallbackWatcher = () => {
    if (fallbackWatchTimer) {
      clearInterval(fallbackWatchTimer);
      fallbackWatchTimer = null;
    }
  };

  /** 上游 MCP 恢复后断开指向旧上游的 SSE 并按需释放兜底运行时 */
  const reconcileUpstream = (live: UpstreamInfo) => {
    const liveKey = getUpstreamKey(live);
    for (const entry of activeSse) {
      if (entry.upstreamKey !== liveKey) {
        activeSse.delete(entry);
        try {
          if (!entry.res.destroyed && !entry.res.writableEnded) {
            entry.res.end();
          }
        } catch {
          // 忽略关闭异常
        }
      }
    }
    if (fallback && !fallback.pip.isOpen()) {
      const old = fallback;
      fallback = null;
      stopFallbackWatcher();
      void old.http.close().catch(() => {});
      void old.bridge.destroy().catch(() => {});
    }
  };

  /** 兜底运行期间低频探测 MCP 上游，恢复后自动切换回去 */
  const ensureFallbackWatcher = () => {
    if (!fallback || fallbackWatchTimer !== null) return;
    fallbackWatchTimer = setInterval(() => {
      if (!fallback) {
        stopFallbackWatcher();
        return;
      }
      void probeMcpUpstream(runtimeFilePath).then((live) => {
        if (live) {
          reconcileUpstream(live);
        }
      });
    }, watchIntervalMs);
    fallbackWatchTimer.unref?.();
  };

  const ensureUpstream = async (): Promise<UpstreamInfo> => {
    const live = await probeMcpUpstream(runtimeFilePath);
    if (live) {
      const liveKey = getUpstreamKey(live);
      const hasStaleSse = [...activeSse].some((entry) => entry.upstreamKey !== liveKey);
      if (fallback || hasStaleSse) {
        reconcileUpstream(live);
      }
      return live;
    }
    if (fallback) {
      ensureFallbackWatcher();
      return {
        origin: fallback.http.origin,
        port: fallback.http.port,
        token: fallback.http.token,
      };
    }
    if (fallbackInitPromise) return fallbackInitPromise;

    fallbackInitPromise = (async () => {
      const bridge = new EgoBridge(options.bridgeOptions);
      const pip = new PipWindowManager({
        dataDir,
        helperBinaryPath: options.pipHelperPath,
        onStatusChange: (open) => bridge.setPipOpen(open),
      });
      const http = await startPreviewHttpServer({
        port: 0,
        bridge,
        onPipAction: (cmd, pipUrl) => {
          if (cmd === 'open') return pip.open(pipUrl);
          if (cmd === 'close') return pip.close();
          return pip.toggle(pipUrl);
        },
      });
      fallback = { bridge, pip, http };
      ensureFallbackWatcher();
      return { origin: http.origin, port: http.port, token: http.token };
    })();

    try {
      return await fallbackInitPromise;
    } finally {
      fallbackInitPromise = null;
    }
  };

  /** 将 /api/* 或 /pip 请求透明代理到上游 MCP / 兜底 PreviewHttpServer */
  const proxyToUpstream = (
    req: IncomingMessage,
    res: ServerResponse,
    reqUrl: URL,
    upstream: UpstreamInfo
  ) => {
    const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, upstream.origin);
    upstreamUrl.searchParams.set('token', upstream.token);

    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    headers.host = `${SIDECAR_HOST}:${upstream.port}`;
    headers['x-ego-token'] = upstream.token;
    delete headers['x-sidecar-token'];
    delete headers.cookie;

    const isSse = reqUrl.pathname === '/api/events';
    let sseEntry: { res: ServerResponse; upstreamKey: string } | null = null;
    if (isSse) {
      sseEntry = { res, upstreamKey: getUpstreamKey(upstream) };
      activeSse.add(sseEntry);
      const removeSse = () => {
        if (sseEntry) {
          activeSse.delete(sseEntry);
          sseEntry = null;
        }
      };
      res.once('close', removeSse);
      res.once('finish', removeSse);
    }

    const proxyReq = httpRequest(
      {
        hostname: SIDECAR_HOST,
        port: upstream.port,
        path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: `上游预览服务异常: ${err.message}` }));
      } else {
        res.destroy();
      }
    });

    // 仅在响应连接被客户端提前断开时取消上游请求（勿监听 req 'close'，POST 读完请求体就会触发）
    res.on('close', () => {
      if (!res.writableEnded) {
        proxyReq.destroy();
      }
    });
    req.pipe(proxyReq);
  };

  const server = createServer(async (req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非本地 Host 访问' }));
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${SIDECAR_HOST}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 健康探针免鉴权
    if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // 若配置了 Sidecar token，强制校验
    let setCookieHeader: string | null = null;
    if (expectedToken) {
      const { token, fromQuery } = extractRequestToken(req, reqUrl);
      if (!safeEquals(token, expectedToken)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Sidecar 未授权访问' }));
        return;
      }
      if (fromQuery) {
        setCookieHeader = `${COOKIE_NAME}=${encodeURIComponent(expectedToken)}; HttpOnly; SameSite=Strict; Path=/`;
      }
    }

    try {
      if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html' || reqUrl.pathname === '/ui.html')) {
        if (!existsSync(uiHtmlPath)) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`找不到 UI 文件: ${uiHtmlPath}`);
          return;
        }
        const rawHtml = readFileSync(uiHtmlPath, 'utf-8');
        const html = injectSidecarBootstrap(rawHtml, expectedToken);
        const outHeaders: Record<string, string> = {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        };
        if (setCookieHeader) outHeaders['Set-Cookie'] = setCookieHeader;
        res.writeHead(200, outHeaders);
        res.end(html);
        return;
      }

      if (reqUrl.pathname.startsWith('/api/') || reqUrl.pathname === '/pip') {
        const upstream = await ensureUpstream();
        if (setCookieHeader) {
          res.setHeader('Set-Cookie', setCookieHeader);
        }
        proxyToUpstream(req, res, reqUrl, upstream);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未找到路由' }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, SIDECAR_HOST, () => {
      server.off('error', rejectPromise);
      resolvePromise();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('无法获取 Sidecar 监听端口');
  }
  const actualPort = addr.port;
  const origin = `http://${SIDECAR_HOST}:${actualPort}`;

  return {
    origin,
    port: actualPort,
    token: expectedToken,
    async close() {
      stopFallbackWatcher();
      for (const entry of activeSse) {
        try {
          if (!entry.res.destroyed && !entry.res.writableEnded) {
            entry.res.end();
          }
        } catch {
          // 忽略关闭异常
        }
      }
      activeSse.clear();
      if (fallback) {
        const old = fallback;
        fallback = null;
        old.pip.close();
        await old.http.close().catch(() => {});
        await old.bridge.destroy().catch(() => {});
      }
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      });
    },
  };
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1] !== '' &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  startEgoUiSidecarServer().then(
    (handle) => {
      const shutdown = async () => {
        await handle.close().catch(() => {});
        process.exit(0);
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
      process.stdout.write(`[ego-ui-sidecar] listening on ${handle.origin}\n`);
    },
    (err) => {
      process.stderr.write(
        `[ego-ui-sidecar] 启动失败: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    }
  );
}
