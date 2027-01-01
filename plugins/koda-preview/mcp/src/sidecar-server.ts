/**
 * 反重力 Koda 预览 Sidecar Web 服务
 * - 供 Antigravity 右侧辅助面板通过 sidecar://koda-preview/koda_ui/?project=... 一键直达
 * - 完整兼容 Antigravity SafeContentFrame blob: 文档（注入真实 apiOrigin + 开放无凭据 CORS + token 查询参数）
 * - 校验 Loopback Host 与 ANTIGRAVITY_SIDECAR_UI_TOKEN（支持 Header / Query / HttpOnly Cookie）
 * - 提供免鉴权 GET /healthz、GET /preload.js、GET /favicon.ico
 * - 优先透明代理 MCP Server 的 runtime.json，不可用时自动按需拉起内置兜底 PreviewHttpServer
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
import { startPreviewHttpServer, type PreviewHttpHandle } from './preview-http.ts';
import {
  closeHttpServerGracefully,
  installProcessLifecycleGuard,
} from '../../../../shared/lifecycle-guard.ts';
import { proxyHttp } from '../../../../shared/proxy-http.ts';
import { UpstreamProbe } from '../../../../shared/upstream-probe.ts';

const SIDECAR_HOST = '127.0.0.1';
const COOKIE_NAME = 'koda_sidecar_token';

interface UpstreamInfo {
  origin: string;
  port: number;
  token: string;
  pid?: number;
}

export interface KodaSidecarOptions {
  port?: number;
  token?: string;
  dataDir?: string;
  uiHtmlPath?: string;
  extraScanRoots?: string[];
  upstreamWatchIntervalMs?: number;
}

export interface KodaSidecarHandle {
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

/** 校验 Host 仅允许本地回环 */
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

/** 从 Cookie 读取指定键值 */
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

/** 从 Header / Query / Cookie 中提取 Sidecar token */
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

/** 读取并探测 MCP Server runtime.json 是否存活 */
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
  return {
    origin: `http://${SIDECAR_HOST}:${port}`,
    port,
    token,
    pid: info.pid,
  };
}

/** 定位打包后的 ui.html */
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

/** 给 ui.html 注入 Sidecar 启动配置（含真实 apiOrigin 适配 SafeContentFrame blob: 文档） */
function injectSidecarBootstrap(
  html: string,
  reqUrl: URL,
  token: string,
  actualOrigin: string
): string {
  const bootstrap = {
    sidecar: true,
    apiOrigin: actualOrigin,
    token,
    initialProject: reqUrl.searchParams.get('project') || reqUrl.searchParams.get('projectPath') || null,
    initialTimeline: reqUrl.searchParams.get('timeline') || null,
    initialTimeSec: (() => {
      const raw = reqUrl.searchParams.get('t') || reqUrl.searchParams.get('timeSec');
      if (!raw) return 0;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    })(),
  };
  const snippet = `<script>window.__KP_SIDECAR__ = ${JSON.stringify(bootstrap).replace(/</g, '\\u003c')};</script>`;
  if (html.includes('</head>')) {
    return html.replace('</head>', () => `${snippet}\n</head>`);
  }
  return `${snippet}\n${html}`;
}

/** 判断路径是否需要代理至上游 PreviewHttpServer */
function isProxiedPath(pathname: string): boolean {
  return (
    pathname.startsWith('/api/') ||
    pathname.startsWith('/media/') ||
    pathname.startsWith('/source/')
  );
}

/** 启动 Koda UI Sidecar Web 服务 */
export async function startKodaUiSidecarServer(
  options: KodaSidecarOptions = {}
): Promise<KodaSidecarHandle> {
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
    join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'koda-preview');
  const runtimeFilePath = join(dataDir, 'runtime.json');
  const uiHtmlPath = resolveUiHtmlPath(options.uiHtmlPath);
  const extraScanRoots = options.extraScanRoots ?? [];

  let fallback: PreviewHttpHandle | null = null;
  let fallbackInitPromise: Promise<UpstreamInfo> | null = null;
  let fallbackWatchTimer: ReturnType<typeof setInterval> | null = null;
  const watchIntervalMs = options.upstreamWatchIntervalMs ?? 3000;
  let closed = false;
  let actualOrigin = '';

  const probe = new UpstreamProbe(
    () => probeMcpUpstream(runtimeFilePath),
    5000,
    Math.min(watchIntervalMs, 1000)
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
        if (!closed && live) {
          releaseFallbackIfUpstreamLive();
        }
      });
    }, watchIntervalMs);
    fallbackWatchTimer.unref?.();
  };

  const ensureUpstream = async (): Promise<UpstreamInfo> => {
    const live = await probe.get();
    if (closed) throw new Error('Koda 预览服务已停止');
    if (live) {
      releaseFallbackIfUpstreamLive();
      return live;
    }
    if (fallback) {
      ensureFallbackWatcher();
      return {
        origin: fallback.origin,
        port: fallback.port,
        token: fallback.token,
      };
    }
    if (fallbackInitPromise) return fallbackInitPromise;

    fallbackInitPromise = (async () => {
      const http = await startPreviewHttpServer({
        port: 0,
        extraScanRoots,
      });
      if (closed) {
        await http.close().catch(() => {});
        throw new Error('Koda 预览服务已停止');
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

    // 统一开放无凭据 CORS，适配 SafeContentFrame blob: 文档直连回环地址
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token, X-Koda-Token, Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');

    const reqUrl = new URL(req.url ?? '/', `http://${SIDECAR_HOST}`);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 免鉴权健康探针、preload.js 兜底与 favicon.ico 消除 404
    if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('/* 独立模式预加载占位 */\n');
      return;
    }
    if (req.method === 'GET' && reqUrl.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 鉴权校验（支持 Header / Query / Cookie）
    let setCookieHeader: string | null = null;
    if (expectedToken) {
      const { token, fromQuery } = extractRequestToken(req, reqUrl);
      if (!safeEquals(token, expectedToken)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Sidecar 未授权访问' }));
        return;
      }
      if (fromQuery) {
        setCookieHeader = `${COOKIE_NAME}=${encodeURIComponent(expectedToken)}; HttpOnly; SameSite=Lax; Path=/`;
      }
    }

    try {
      if (
        req.method === 'GET' &&
        (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html' || reqUrl.pathname === '/ui.html')
      ) {
        if (!existsSync(uiHtmlPath)) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`找不到 UI 文件: ${uiHtmlPath}`);
          return;
        }
        const rawHtml = readFileSync(uiHtmlPath, 'utf-8');
        const html = injectSidecarBootstrap(rawHtml, reqUrl, expectedToken, actualOrigin);
        const outHeaders: Record<string, string> = {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        };
        if (setCookieHeader) outHeaders['Set-Cookie'] = setCookieHeader;
        res.writeHead(200, outHeaders);
        res.end(html);
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/snapshot') {
        // 先同步收集完整请求体（限制 12 MiB），避免等待上游初始化期间丢流或在 Bun 下 req.pipe 挂死
        const MAX_SNAPSHOT_BODY = 12 * 1024 * 1024;
        let bodyBuf: Buffer;
        try {
          const chunks: Buffer[] = [];
          let total = 0;
          for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > MAX_SNAPSHOT_BODY) {
              throw new Error('请求体过大');
            }
            chunks.push(buf);
          }
          bodyBuf = Buffer.concat(chunks);
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              ok: false,
              error: err instanceof Error ? err.message : '读取请求体失败',
            })
          );
          return;
        }

        const upstream = await ensureUpstream();
        if (closed || res.destroyed || req.aborted) return;

        const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, upstream.origin);
        upstreamUrl.searchParams.set('token', upstream.token);
        if (setCookieHeader) {
          res.setHeader('Set-Cookie', setCookieHeader);
        }

        await new Promise<void>((resolveForward) => {
          const upReq = httpRequest(
            {
              hostname: SIDECAR_HOST,
              port: upstream.port,
              method: 'POST',
              path: upstreamUrl.pathname + upstreamUrl.search,
              headers: {
                host: `${SIDECAR_HOST}:${upstream.port}`,
                'content-type': req.headers['content-type'] || 'application/json',
                'content-length': String(bodyBuf.byteLength),
                'x-koda-token': upstream.token,
              },
              timeout: 30_000,
            },
            (upRes) => {
              if (upRes.statusCode === 401 || upRes.statusCode === 403) {
                probe.invalidate(upstream);
              }
              const outHeaders: Record<string, string | string[] | undefined> = { ...upRes.headers };
              delete outHeaders['set-cookie'];
              delete outHeaders['access-control-allow-origin'];
              delete outHeaders['access-control-allow-credentials'];
              if (!res.headersSent && !res.destroyed) {
                res.writeHead(upRes.statusCode ?? 502, outHeaders);
              }
              upRes.pipe(res);
              upRes.once('end', resolveForward);
              upRes.once('error', () => {
                if (!res.destroyed) res.destroy();
                resolveForward();
              });
            }
          );
          upReq.once('timeout', () => {
            upReq.destroy();
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '保存截帧超时' }));
            }
            resolveForward();
          });
          upReq.once('error', (err) => {
            probe.invalidate(upstream);
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(
                JSON.stringify({ ok: false, error: `上游服务异常：${err.message}` })
              );
            }
            resolveForward();
          });
          upReq.end(bodyBuf);
        });
        return;
      }

      if (isProxiedPath(reqUrl.pathname)) {
        const upstream = await ensureUpstream();
        if (closed || res.destroyed || req.aborted) return;

        const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, upstream.origin);
        upstreamUrl.searchParams.set('token', upstream.token);

        const headers: Record<string, string | string[] | undefined> = { ...req.headers };
        headers.host = `${SIDECAR_HOST}:${upstream.port}`;
        headers['x-koda-token'] = upstream.token;
        delete headers['x-sidecar-token'];
        delete headers.cookie;

        if (setCookieHeader) {
          res.setHeader('Set-Cookie', setCookieHeader);
        }

        // 过滤上游重复 CORS/Cookie 头，统一由 Sidecar 层控制
        proxyHttp(
          req,
          res,
          {
            hostname: SIDECAR_HOST,
            port: upstream.port,
            method: req.method,
            path: upstreamUrl.pathname + upstreamUrl.search,
            headers,
          },
          60_000,
          () => probe.invalidate(upstream),
          (incomingHeaders) => {
            const next = { ...incomingHeaders };
            delete next['set-cookie'];
            delete next['access-control-allow-origin'];
            delete next['access-control-allow-credentials'];
            delete next['access-control-allow-methods'];
            delete next['access-control-allow-headers'];
            delete next['access-control-expose-headers'];
            return next;
          }
        );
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
  actualOrigin = `http://${SIDECAR_HOST}:${actualPort}`;

  return {
    origin: actualOrigin,
    port: actualPort,
    token: expectedToken,
    async close() {
      closed = true;
      probe.close();
      stopFallbackWatcher();
      const drain = closeHttpServerGracefully(server);
      await fallbackInitPromise?.catch(() => {});
      if (fallback) {
        const old = fallback;
        fallback = null;
        await old.close().catch(() => {});
      }
      await drain;
    },
  };
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1] !== '' &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  startKodaUiSidecarServer().then(
    (handle) => {
      installProcessLifecycleGuard({
        name: '[koda-ui-sidecar]',
        watchStdio: false,
        watchParent: true,
        onShutdown: () => handle.close(),
      });
      process.stdout.write(`[koda-ui-sidecar] listening on ${handle.origin}\n`);
    },
    (err) => {
      process.stderr.write(
        `[koda-ui-sidecar] 启动失败: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    }
  );
}
