/**
 * 本地 127.0.0.1 HTTP 预览服务（供 MCP App 与 Sidecar 共享）：
 * - GET /api/ping: 健康检查
 * - GET /api/state: 完整预览状态
 * - GET /api/events: SSE 实时推送 state / frame 通知（按需启动/释放 ScreenCaptureKit 流）
 * - GET /api/frame: 最新 JPEG 实时帧（无流时回退 LCU 兜底 PNG）
 * - POST /api/action: setMode / stopLcu / refreshWindows / clearHistory
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { closeHttpServerGracefully } from '../../../../shared/lifecycle-guard.ts';
import {
  readLcuLiveState,
  resolveLcuStateFile,
  stopLcuControl,
  type LcuLiveState,
} from './lcu-monitor.ts';
import {
  listCapturableWindows,
  WindowStreamSession,
  type StreamTarget,
  type WindowInfo,
} from './window-capturer.ts';

const HOST = '127.0.0.1';
const IDLE_STREAM_STOP_MS = 2_000;
const STATE_POLL_MS = 400;

export type PreviewMode = 'auto' | 'manual';

export interface PreviewApiState {
  mode: PreviewMode;
  standby: boolean;
  streamStatus: 'idle' | 'connecting' | 'streaming' | 'error';
  streamError: string;
  frameSeq: number;
  hasFrame: boolean;
  hasFallbackFrame: boolean;
  selectedTarget: StreamTarget | null;
  selectedLabel: string;
  windows: WindowInfo[];
  lcu: LcuLiveState;
  viewers: number;
}

export interface PreviewHttpOptions {
  port?: number;
  token?: string;
  stateFile?: string;
  captureBinaryPath?: string;
  fps?: number;
  maxSide?: number;
  quality?: number;
}

export interface PreviewHttpHandle {
  origin: string;
  port: number;
  token: string;
  getState: () => PreviewApiState;
  close: () => Promise<void>;
}

function safeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.byteLength !== bb.byteLength) return false;
  return timingSafeEqual(ba, bb);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 128 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function extractToken(req: IncomingMessage, url: URL): string {
  const h = req.headers['x-lcu-token'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  const q = url.searchParams.get('token');
  return q ? q.trim() : '';
}

export async function startPreviewHttpServer(
  options: PreviewHttpOptions = {}
): Promise<PreviewHttpHandle> {
  const port = options.port ?? 0;
  const token = options.token ?? randomBytes(24).toString('hex');
  const stateFile = resolveLcuStateFile(options.stateFile);

  let mode: PreviewMode = 'auto';
  let manualTarget: StreamTarget | null = null;
  let manualLabel = '';
  let windows: WindowInfo[] = [];
  let lcuState: LcuLiveState = readLcuLiveState(stateFile);
  let lastStateMtime = 0;
  let clearedHistoryBefore = 0;
  let closed = false;

  const sseClients = new Set<ServerResponse>();
  let idleStopTimer: ReturnType<typeof setTimeout> | null = null;

  const broadcast = (event: string, data: unknown) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const resolveActiveTarget = (): { target: StreamTarget | null; label: string; standby: boolean } => {
    if (mode === 'manual' && manualTarget) {
      return {
        target: manualTarget,
        label: manualLabel || manualTarget.appName || '已选窗口',
        standby: false,
      };
    }
    const cur = lcuState.current;
    if (cur && (cur.bundleId || cur.appName)) {
      return {
        target: {
          bundleId: cur.bundleId || undefined,
          appName: cur.appName || undefined,
          titleHint: cur.titleHint || undefined,
        },
        label: cur.target || cur.appName || 'LCU 目标窗口',
        standby: false,
      };
    }
    // auto 待命态兜底：自动挑选一个可见的外部业务窗口（优先 Google Chrome），避免一打开黑屏
    const external = windows.filter(
      (w) => w.bundleId !== 'com.google.antigravity' && w.width >= 300 && w.height >= 200
    );
    const chromeOnScreen = external.find((w) => w.bundleId === 'com.google.Chrome' && w.isOnScreen);
    const titledOnScreen = external.find((w) => w.isOnScreen && w.title.length > 0);
    const fallbackWin = chromeOnScreen || titledOnScreen || external[0];
    if (fallbackWin) {
      return {
        target: {
          windowId: fallbackWin.windowId,
          bundleId: fallbackWin.bundleId || undefined,
          appName: fallbackWin.appName || undefined,
        },
        label: fallbackWin.appName || '待命预览',
        standby: true,
      };
    }
    return { target: null, label: '', standby: false };
  };

  const filteredLcuState = (): LcuLiveState => {
    if (clearedHistoryBefore <= 0) return lcuState;
    return {
      ...lcuState,
      history: lcuState.history.filter((h) => h.endedAtMs > clearedHistoryBefore),
    };
  };

  const buildApiState = (): PreviewApiState => {
    const { target, label, standby } = resolveActiveTarget();
    const fallbackExists = Boolean(lcuState.fallbackFramePath && existsSync(lcuState.fallbackFramePath));
    return {
      mode,
      standby,
      streamStatus: stream.streamStatus,
      streamError: stream.streamError,
      frameSeq: stream.frameSeq,
      hasFrame: Boolean(stream.latestFrame),
      hasFallbackFrame: fallbackExists,
      selectedTarget: target,
      selectedLabel: label,
      windows,
      lcu: filteredLcuState(),
      viewers: sseClients.size,
    };
  };

  const stream = new WindowStreamSession({
    binaryPath: options.captureBinaryPath,
    fps: options.fps ?? 5,
    maxSide: options.maxSide ?? 1280,
    quality: options.quality ?? 0.78,
    onFrame: (frame) => {
      broadcast('frame', { seq: frame.seq, updatedAt: frame.updatedAt });
    },
    onStatus: () => {
      if (!closed) broadcast('state', buildApiState());
    },
  });

  const syncStreamDemand = () => {
    if (closed) return;
    if (sseClients.size === 0) {
      if (!idleStopTimer && stream.currentKey) {
        idleStopTimer = setTimeout(() => {
          idleStopTimer = null;
          if (sseClients.size === 0) stream.stop();
        }, IDLE_STREAM_STOP_MS);
        idleStopTimer.unref?.();
      }
      return;
    }
    if (idleStopTimer) {
      clearTimeout(idleStopTimer);
      idleStopTimer = null;
    }
    const { target } = resolveActiveTarget();
    if (target) {
      stream.start(target);
    } else {
      stream.stop();
    }
  };

  let refreshPromise: Promise<WindowInfo[]> | null = null;
  const refreshWindows = async () => {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      try {
        windows = await listCapturableWindows(options.captureBinaryPath);
        if (mode === 'manual' && manualTarget?.windowId) {
          const matched = windows.find((w) => w.windowId === manualTarget?.windowId);
          if (matched) {
            manualLabel = `${matched.appName}${matched.title ? ` · ${matched.title.slice(0, 28)}` : ''}`;
          }
        }
        if (!closed) {
          syncStreamDemand();
          broadcast('state', buildApiState());
        }
        return windows;
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  };

  const pollStateFile = () => {
    if (closed) return;
    let mtime = 0;
    try {
      if (existsSync(stateFile)) mtime = statSync(stateFile).mtimeMs;
    } catch {
      return;
    }
    if (mtime === lastStateMtime && lastStateMtime !== 0) return;
    lastStateMtime = mtime;
    lcuState = readLcuLiveState(stateFile);
    syncStreamDemand();
    broadcast('state', buildApiState());
  };

  const pollTimer = setInterval(pollStateFile, STATE_POLL_MS);
  pollTimer.unref?.();
  // 初始化时预拉一次窗口列表
  void refreshWindows();

  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Lcu-Token, X-Sidecar-Token');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://${HOST}`);
    if (req.method === 'GET' && reqUrl.pathname === '/api/ping') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (!safeEquals(extractToken(req, reqUrl), token)) {
      sendJson(res, 401, { ok: false, error: '未授权访问' });
      return;
    }

    try {
      if (req.method === 'GET' && reqUrl.pathname === '/api/state') {
        pollStateFile();
        sendJson(res, 200, buildApiState());
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: state\ndata: ${JSON.stringify(buildApiState())}\n\n`);
        sseClients.add(res);
        syncStreamDemand();

        const keepAlive = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
        }, 15_000);
        keepAlive.unref?.();

        req.on('close', () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
          syncStreamDemand();
        });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/frame') {
        const frame = stream.latestFrame;
        if (frame) {
          res.writeHead(200, {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'no-store',
            'X-Frame-Seq': String(frame.seq),
          });
          res.end(frame.jpeg);
          return;
        }
        const fallbackPath = lcuState.fallbackFramePath;
        if (fallbackPath && existsSync(fallbackPath)) {
          const buf = readFileSync(fallbackPath);
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'no-store',
            'X-Frame-Fallback': '1',
          });
          res.end(buf);
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/action') {
        const body = await readJsonBody(req);
        const action = typeof body.action === 'string' ? body.action : '';

        if (action === 'setMode') {
          const nextMode = body.mode === 'manual' ? 'manual' : 'auto';
          mode = nextMode;
          if (nextMode === 'manual') {
            const winId = typeof body.windowId === 'number' && body.windowId > 0 ? body.windowId : undefined;
            const bundleId = typeof body.bundleId === 'string' && body.bundleId.trim() ? body.bundleId.trim() : undefined;
            const appName = typeof body.appName === 'string' && body.appName.trim() ? body.appName.trim() : undefined;
            const titleHint = typeof body.titleHint === 'string' && body.titleHint.trim() ? body.titleHint.trim() : undefined;
            const matched = winId ? windows.find((w) => w.windowId === winId) : undefined;
            manualTarget = {
              windowId: winId,
              bundleId: matched?.bundleId || bundleId,
              appName: matched?.appName || appName,
              titleHint,
            };
            manualLabel =
              (typeof body.label === 'string' && body.label.trim()) ||
              (matched ? `${matched.appName}${matched.title ? ` · ${matched.title.slice(0, 28)}` : ''}` : appName || bundleId || '已选窗口');
          } else {
            manualTarget = null;
            manualLabel = '';
          }
          syncStreamDemand();
          const state = buildApiState();
          broadcast('state', state);
          sendJson(res, 200, { ok: true, state });
          return;
        }

        if (action === 'stopLcu') {
          const stopRes = await stopLcuControl(stateFile);
          pollStateFile();
          const state = buildApiState();
          broadcast('state', state);
          sendJson(res, 200, { ...stopRes, state });
          return;
        }

        if (action === 'refreshWindows') {
          await refreshWindows();
          if (sseClients.size > 0 && (stream.isStalled || stream.streamStatus === 'error' || !stream.latestFrame)) {
            stream.restart();
          }
          sendJson(res, 200, { ok: true, state: buildApiState() });
          return;
        }

        if (action === 'restartStream') {
          syncStreamDemand();
          stream.restart();
          sendJson(res, 200, { ok: true, state: buildApiState() });
          return;
        }

        if (action === 'clearHistory') {
          clearedHistoryBefore = Date.now();
          const state = buildApiState();
          broadcast('state', state);
          sendJson(res, 200, { ok: true, state });
          return;
        }

        sendJson(res, 400, { ok: false, error: `未知操作: ${action}` });
        return;
      }

      sendJson(res, 404, { ok: false, error: '未找到路由' });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('无法获取 preview-http 监听端口');
  }
  const actualPort = addr.port;
  const origin = `http://${HOST}:${actualPort}`;

  return {
    origin,
    port: actualPort,
    token,
    getState: buildApiState,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(pollTimer);
      if (idleStopTimer) clearTimeout(idleStopTimer);
      stream.stop();
      for (const res of sseClients) {
        try {
          if (!res.destroyed && !res.writableEnded) res.end();
        } catch {
          // 忽略关闭异常
        }
      }
      sseClients.clear();
      await closeHttpServerGracefully(server, { timeoutMs: 1500 });
    },
  };
}
