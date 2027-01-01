/**
 * 反重力 LCU 预览 Sidecar Web 服务
 * - 供 Antigravity 右侧辅助面板通过 sidecar://lcu-preview/lcu_ui/ 一键直达
 * - 适配 Antigravity SafeContentFrame blob: 文档（注入 apiOrigin + 无凭据 CORS + token 查询参数）
 * - 提供免鉴权 GET /healthz、GET /preload.js、GET /favicon.ico
 * - 优先透明代理 MCP Server 的 runtime.json，不可用时自动按需拉起内置兜底 PreviewHttpServer
 */

import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
} from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  closeHttpServerGracefully,
  installProcessLifecycleGuard,
} from '../../../../shared/lifecycle-guard.ts';
import { proxyHttp } from '../../../../shared/proxy-http.ts';
import { UpstreamProbe } from '../../../../shared/upstream-probe.ts';
import { startPreviewHttpServer, type PreviewHttpHandle } from './preview-http.ts';

const SIDECAR_HOST = '127.0.0.1';
const COOKIE_NAME = 'lcu_sidecar_token';

interface UpstreamInfo {
  origin: string;
  port: number;
  token: string;
  pid?: number;
}

export interface LcuSidecarOptions {
  port?: number;
  token?: string;
  dataDir?: string;
  uiHtmlPath?: string;
  stateFile?: string;
  captureBinaryPath?: string;
  upstreamWatchIntervalMs?: number;
}

export interface LcuSidecarHandle {
  origin: string;
  port: number;
  token: string;
  close: () => Promise<void>;
}

function safeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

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

function readCookie(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return '';
}

function extractRequestToken(
  req: IncomingMessage,
  url: URL
): { token: string; fromQuery: boolean } {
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

async function probeMcpUpstream(runtimeFilePath: string): Promise<UpstreamInfo | null> {
  if (!existsSync(runtimeFilePath)) return null;
  let info: Partial<UpstreamInfo>;
  try {
    info = JSON.parse(readFileSync(runtimeFilePath, 'utf8')) as Partial<UpstreamInfo>;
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
        path: `/api/ping?token=${encodeURIComponent(token)}`,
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
  return { origin: `http://${SIDECAR_HOST}:${port}`, port, token, pid: info.pid };
}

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

function injectSidecarBootstrap(html: string, token: string, actualOrigin: string): string {
  const bootstrap = {
    sidecar: true,
    apiOrigin: actualOrigin,
    token,
  };
  const snippet = `<script>window.__LCU_SIDECAR__ = ${JSON.stringify(bootstrap).replace(/</g, '\\u003c')};</script>`;
  if (html.includes('</head>')) {
    return html.replace('</head>', () => `${snippet}\n</head>`);
  }
  return `${snippet}\n${html}`;
}

export async function startLcuUiSidecarServer(
  options: LcuSidecarOptions = {}
): Promise<LcuSidecarHandle> {
  const port =
    options.port ??
    Number(
      process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ||
        process.env.ANTIGRAVITY_SIDECAR_UI_PORT ||
        process.env.PORT ||
        0
    );
  const expectedToken = options.token ?? (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '');
  const dataDir =
    options.dataDir ??
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'lcu-preview');
  const runtimeFilePath = join(dataDir, 'runtime.json');
  const uiHtmlPath = resolveUiHtmlPath(options.uiHtmlPath);

  let fallback: PreviewHttpHandle | null = null;
  let fallbackInitPromise: Promise<UpstreamInfo> | null = null;
  let fallbackWatchTimer: ReturnType<typeof setInterval> | null = null;
  const watchIntervalMs = options.upstreamWatchIntervalMs ?? 3_000;
  let closed = false;
  let actualOrigin = '';

  const probe = new UpstreamProbe(
    () => probeMcpUpstream(runtimeFilePath),
    5_000,
    Math.min(watchIntervalMs, 1_000)
  );

  const stopFallbackWatcher = () => {
    if (fallbackWatchTimer) {
      clearInterval(fallbackWatchTimer);
      fallbackWatchTimer = null;
    }
  };

  const releaseFallbackIfUpstreamLive = () => {
    if (fallback) {
      const old = fallback;
      fallback = null;
      stopFallbackWatcher();
      void old.close().catch(() => {});
    }
  };

  const ensureFallbackWatcher = () => {
    if (!fallback || fallbackWatchTimer !== null) return;
    fallbackWatchTimer = setInterval(() => {
      if (!fallback) {
        stopFallbackWatcher();
        return;
      }
      void probe.get().then((live) => {
        if (!closed && live) releaseFallbackIfUpstreamLive();
      });
    }, watchIntervalMs);
    fallbackWatchTimer.unref?.();
  };

  const ensureUpstream = async (): Promise<UpstreamInfo> => {
    const live = await probe.get();
    if (closed) throw new Error('LCU 预览服务已停止');
    if (live) {
      releaseFallbackIfUpstreamLive();
      return live;
    }
    if (fallback) {
      ensureFallbackWatcher();
      return { origin: fallback.origin, port: fallback.port, token: fallback.token };
    }
    if (fallbackInitPromise) return fallbackInitPromise;

    fallbackInitPromise = (async () => {
      const http = await startPreviewHttpServer({
        port: 0,
        stateFile: options.stateFile,
        captureBinaryPath: options.captureBinaryPath,
      });
      if (closed) {
        await http.close().catch(() => {});
        throw new Error('LCU 预览服务已停止');
      }
      fallback = http;
      ensureFallbackWatcher();
      return { origin: http.origin, port: http.port, token: http.token };
    })();

    try {
      return await fallbackInitPromise;
    } finally {
      fallbackInitPromise = null;
    }
  };

  const server = createServer(async (req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '拒绝非本地 Host 访问' }));
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token, X-Lcu-Token');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${SIDECAR_HOST}`);

    // 免鉴权健康探针与宿主静态占位
    if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('// lcu-preview sidecar preload\n');
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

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
        const rawHtml = readFileSync(uiHtmlPath, 'utf8');
        const html = injectSidecarBootstrap(rawHtml, expectedToken, actualOrigin);
        const outHeaders: Record<string, string> = {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        };
        if (setCookieHeader) outHeaders['Set-Cookie'] = setCookieHeader;
        res.writeHead(200, outHeaders);
        res.end(html);
        return;
      }

      if (reqUrl.pathname.startsWith('/api/')) {
        const upstream = await ensureUpstream();
        if (setCookieHeader) res.setHeader('Set-Cookie', setCookieHeader);
        const forwardUrl = new URL(`${reqUrl.pathname}${reqUrl.search}`, upstream.origin);
        forwardUrl.searchParams.set('token', upstream.token);
        const isEvents = reqUrl.pathname === '/api/events';
        proxyHttp(
          req,
          res,
          {
            hostname: SIDECAR_HOST,
            port: upstream.port,
            method: req.method,
            path: `${forwardUrl.pathname}${forwardUrl.search}`,
            headers: {
              ...req.headers,
              host: `${SIDECAR_HOST}:${upstream.port}`,
              'x-lcu-token': upstream.token,
            },
          },
          isEvents ? 0 : 15_000,
          () => { probe.invalidate(); }
        );
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未找到路由' }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })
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
  actualOrigin = `http://${SIDECAR_HOST}:${actualPort}`;

  return {
    origin: actualOrigin,
    port: actualPort,
    token: expectedToken,
    async close() {
      closed = true;
      stopFallbackWatcher();
      if (fallback) {
        const old = fallback;
        fallback = null;
        await old.close().catch(() => {});
      }
      await closeHttpServerGracefully(server, { timeoutMs: 1500 });
    },
  };
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1] !== '' &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  startLcuUiSidecarServer().then(
    (handle) => {
      installProcessLifecycleGuard({
        name: '[lcu-ui-sidecar]',
        watchStdio: false,
        watchParent: true,
        onShutdown: () => handle.close(),
      });
      process.stdout.write(`[lcu-ui-sidecar] listening on ${handle.origin}\n`);
    },
    (err) => {
      process.stderr.write(
        `[lcu-ui-sidecar] 启动失败: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    }
  );
}
