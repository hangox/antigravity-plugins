/**
 * Koda 工程本地 HTTP 预览服务（仅监听 127.0.0.1）
 * - API：工程列表、时间线解析、官方 flova-cli 校验、唤起 Flova Koda / Finder
 * - 媒体流：/media/<projectKey>/*（严格沙箱校验 + 206 Range 流式响应）
 * - 组件源：/source/<projectKey>/*（托管 .flova/Source 同源组件并改写 @project/ 路径）
 * - 舞台宿主页：/stage-blank（给前端提供独立同源视口承载时间线 CSS 与组件 iframe 池）
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { openProjectInKoda, revealProjectInFinder } from './koda-launcher.ts';
import {
  loadKodaProjectPayload,
  resolveKodaProject,
  safeResolveWithin,
  scanKodaProjects,
  validateKodaProject,
} from './koda-project.ts';
import {
  closeHttpServerGracefully,
} from '../../../../shared/lifecycle-guard.ts';
import { sendFileStream } from '../../../../shared/send-file-stream.ts';

const HOST = '127.0.0.1';
const PREVIEW_COOKIE = 'koda_preview_token';

const MIME_MAP: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
};

const TEXT_REWRITE_EXTS = new Set(['.html', '.htm', '.css', '.js', '.mjs']);

export interface PreviewHttpOptions {
  port?: number;
  token?: string;
  extraScanRoots?: string[];
  uiHtmlPath?: string;
  /** 合成截帧快照落盘目录（默认 ~/.gemini/antigravity/plugin_data/koda-preview/snapshots） */
  snapshotsDir?: string;
}

const DEFAULT_SNAPSHOTS_DIR = join(
  homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'koda-preview',
  'snapshots'
);
const MAX_SNAPSHOT_FILES = 100;
const SNAPSHOT_DATA_URL_RE = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=\s]+)$/;

export interface SavedSnapshotResult {
  ok: true;
  filePath: string;
  bytes: number;
  mime: string;
}

/** 将前端合成的 PNG/JPEG Data URL 安全落盘至自管快照目录并做滚动清理 */
export function saveSnapshotDataUrl(
  dataUrl: string,
  projectKey: string,
  snapshotsDir: string = DEFAULT_SNAPSHOTS_DIR
): SavedSnapshotResult {
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) {
    throw new Error('缺少截帧图像数据');
  }
  const match = SNAPSHOT_DATA_URL_RE.exec(dataUrl.trim());
  if (!match) {
    throw new Error('仅支持 PNG 或 JPEG Base64 图像数据');
  }
  const format = match[1];
  const base64Body = match[2].replace(/\s+/g, '');
  const buf = Buffer.from(base64Body, 'base64');
  if (buf.byteLength === 0) {
    throw new Error('截帧图像内容为空');
  }

  const cleanedKey = (projectKey || 'koda')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const safeKey = cleanedKey || 'koda';
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png';

  mkdirSync(snapshotsDir, { recursive: true });
  const fileName = `${safeKey}-${Date.now()}-${randomBytes(4).toString('hex')}.${ext}`;
  const filePath = join(snapshotsDir, fileName);
  writeFileSync(filePath, buf);

  // 轻量滚动清理：仅清理自管快照目录中超过上限的历史文件
  try {
    const entries = readdirSync(snapshotsDir)
      .filter((name) => /\.(png|jpg)$/i.test(name))
      .map((name) => {
        const full = join(snapshotsDir, name);
        const st = statSync(full);
        return { full, mtimeMs: st.mtimeMs, isFile: st.isFile() };
      })
      .filter((e) => e.isFile)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = MAX_SNAPSHOT_FILES; i < entries.length; i += 1) {
      unlinkSync(entries[i].full);
    }
  } catch {
    // 清理异常不影响本次截帧写入
  }

  return { ok: true, filePath, bytes: buf.byteLength, mime };
}

export interface PreviewHttpHandle {
  origin: string;
  port: number;
  token: string;
  registry: Map<string, string>;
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

/** 从 Cookie 读取指定键值 */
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

/** 提取请求 token */
function extractToken(req: IncomingMessage, url: URL): { token: string; fromQuery: boolean } {
  const headerToken = req.headers['x-koda-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return { token: headerToken.trim(), fromQuery: false };
  }
  const queryToken = url.searchParams.get('token');
  if (queryToken && queryToken.trim()) {
    return { token: queryToken.trim(), fromQuery: true };
  }
  const cookieToken = readCookie(req.headers.cookie, PREVIEW_COOKIE);
  if (cookieToken) {
    return { token: cookieToken, fromQuery: false };
  }
  return { token: '', fromQuery: false };
}

/** 发送 JSON 响应 */
function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

/** 读取 JSON 请求体（默认限制 2 MiB，快照接口可按需放宽） */
async function readJsonBody<T>(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('请求体过大');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

/** 安全解码 URL 路径片段 */
function decodeRelPath(rawRest: string): string | null {
  try {
    const parts = rawRest
      .split('/')
      .filter(Boolean)
      .map((p) => decodeURIComponent(p));
    for (const part of parts) {
      if (part === '..' || part === '.' || part.includes('\0') || part.includes('\\')) {
        return null;
      }
    }
    return parts.join('/');
  } catch {
    return null;
  }
}

/** 校验真实路径（防范软链逃逸） */
function verifyRealPathInside(baseDir: string, targetPath: string): boolean {
  try {
    const realBase = realpathSync(baseDir);
    const realTarget = realpathSync(targetPath);
    return realTarget === realBase || realTarget.startsWith(`${realBase}/`);
  } catch {
    return false;
  }
}

/** 处理带 HTTP Range 的媒体文件响应 */
async function serveMediaFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string
): Promise<void> {
  let stat;
  try {
    stat = statSync(filePath);
    if (!stat.isFile()) {
      sendJson(res, 404, { ok: false, error: '目标不是文件' });
      return;
    }
  } catch {
    sendJson(res, 404, { ok: false, error: '文件不存在' });
    return;
  }

  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_MAP[ext] ?? 'application/octet-stream';
  const total = stat.size;
  const rangeHeader = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'private, max-age=300');

  if (req.method === 'HEAD') {
    res.writeHead(200, { 'Content-Length': String(total) });
    res.end();
    return;
  }

  if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    let start = match[1] ? Number.parseInt(match[1], 10) : 0;
    let end = match[2] ? Number.parseInt(match[2], 10) : total - 1;
    if (!match[1] && match[2]) {
      const suffix = Number.parseInt(match[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      start >= total ||
      end < start
    ) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    end = Math.min(end, total - 1);
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(end - start + 1),
    });
    await sendFileStream(filePath, res, { start, end });
    return;
  }

  res.writeHead(200, { 'Content-Length': String(total) });
  await sendFileStream(filePath, res);
}

export async function startPreviewHttpServer(
  options: PreviewHttpOptions = {}
): Promise<PreviewHttpHandle> {
  const port = options.port ?? 0;
  const token = options.token ?? randomBytes(24).toString('hex');
  const extraScanRoots = options.extraScanRoots ?? [];
  const registry = new Map<string, string>();

  // 启动时预扫一次填充 registry
  for (const p of scanKodaProjects(extraScanRoots)) {
    registry.set(p.projectKey, p.rootPath);
  }

  const server = createServer(async (req, res) => {
    // 仅允许本地回环 Host
    if (!isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: '拒绝非本地 Host 访问' });
      return;
    }

    // 支持 MCP App 沙箱 iframe（含 Origin: null / localhost）无凭据跨源访问本地 previewHttp
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token, X-Koda-Token, Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${HOST}`);
    const pathname = reqUrl.pathname;

    // 浏览器默认图标请求免鉴权直接返回 204，消除控制台 404 噪音
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    // 鉴权校验
    const { token: reqToken, fromQuery } = extractToken(req, reqUrl);
    if (!safeEquals(reqToken, token)) {
      sendJson(res, 401, { ok: false, error: '未授权访问 Koda 预览服务' });
      return;
    }

    const extraHeaders: Record<string, string> = {};
    if (fromQuery) {
      extraHeaders['Set-Cookie'] = `${PREVIEW_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`;
    }

    try {
      // 1. 存活探针
      if (req.method === 'GET' && pathname === '/api/ping') {
        sendJson(res, 200, { ok: true }, extraHeaders);
        return;
      }

      // 2. 工程列表
      if (req.method === 'GET' && pathname === '/api/projects') {
        const projects = scanKodaProjects(extraScanRoots);
        for (const p of projects) registry.set(p.projectKey, p.rootPath);
        sendJson(
          res,
          200,
          {
            ok: true,
            projects,
            defaultProjectKey: projects[0]?.projectKey ?? null,
          },
          extraHeaders
        );
        return;
      }

      // 4. 加载指定工程与时间线详情
      if (req.method === 'GET' && pathname === '/api/project') {
        const projectQuery = reqUrl.searchParams.get('project');
        const timelineHref = reqUrl.searchParams.get('timeline');
        const summary = resolveKodaProject(projectQuery, registry, extraScanRoots);
        if (!summary) {
          sendJson(
            res,
            404,
            {
              ok: false,
              error: projectQuery
                ? `未找到 Koda 工程：${projectQuery}`
                : '本地未扫描到任何 Koda 工程',
            },
            extraHeaders
          );
          return;
        }
        const payload = loadKodaProjectPayload(summary, timelineHref);
        sendJson(res, 200, { ok: true, ...payload }, extraHeaders);
        return;
      }

      // 5. 调用官方 flova-cli.mjs 执行 lint 与 validate
      if (req.method === 'POST' && pathname === '/api/validate') {
        const body = await readJsonBody<{ project?: string }>(req);
        const summary = resolveKodaProject(body.project, registry, extraScanRoots);
        if (!summary) {
          sendJson(res, 404, { ok: false, error: '未找到指定 Koda 工程' }, extraHeaders);
          return;
        }
        const result = await validateKodaProject(summary);
        sendJson(res, 200, { ok: true, validation: result }, extraHeaders);
        return;
      }

      // 6. 一键唤起 Flova Koda 桌面端或打开 Finder
      if (req.method === 'POST' && pathname === '/api/open-koda') {
        const body = await readJsonBody<{ project?: string; action?: 'koda' | 'finder' }>(req);
        const summary = resolveKodaProject(body.project, registry, extraScanRoots);
        if (!summary) {
          sendJson(res, 404, { ok: false, error: '未找到指定 Koda 工程' }, extraHeaders);
          return;
        }
        const result =
          body.action === 'finder'
            ? await revealProjectInFinder(summary)
            : await openProjectInKoda(summary);
        sendJson(res, result.ok ? 200 : 500, result, extraHeaders);
        return;
      }

      // 6.5 保存前端离屏合成截帧 PNG/JPEG 至插件自管快照目录
      if (req.method === 'POST' && pathname === '/api/snapshot') {
        let body: { project?: string; dataUrl?: string };
        try {
          body = await readJsonBody<{ project?: string; dataUrl?: string }>(req, 12 * 1024 * 1024);
        } catch (err) {
          sendJson(
            res,
            400,
            { ok: false, error: err instanceof Error ? err.message : '无效的请求体' },
            extraHeaders
          );
          return;
        }
        try {
          const saved = saveSnapshotDataUrl(
            body.dataUrl ?? '',
            body.project ?? 'koda',
            options.snapshotsDir ?? DEFAULT_SNAPSHOTS_DIR
          );
          sendJson(
            res,
            200,
            { ok: true, filePath: saved.filePath, bytes: saved.bytes, mime: saved.mime },
            extraHeaders
          );
        } catch (err) {
          sendJson(
            res,
            400,
            { ok: false, error: err instanceof Error ? err.message : '保存截帧失败' },
            extraHeaders
          );
        }
        return;
      }

      // 7. 媒体流 /media/<projectKey>/<relPath>
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/media/')) {
        const rest = pathname.slice('/media/'.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0) {
          sendJson(res, 400, { ok: false, error: '无效的媒体路径' }, extraHeaders);
          return;
        }
        const projectKey = rest.slice(0, slashIdx);
        const relPath = decodeRelPath(rest.slice(slashIdx + 1));
        const projectRoot = registry.get(projectKey);
        if (!projectRoot || !relPath) {
          sendJson(res, 404, { ok: false, error: '工程未注册或路径非法' }, extraHeaders);
          return;
        }
        const absPath = safeResolveWithin(projectRoot, relPath);
        if (!absPath || !existsSync(absPath) || !verifyRealPathInside(projectRoot, absPath)) {
          sendJson(res, 404, { ok: false, error: '媒体文件不存在或越界' }, extraHeaders);
          return;
        }
        if (extraHeaders['Set-Cookie']) {
          res.setHeader('Set-Cookie', extraHeaders['Set-Cookie']);
        }
        await serveMediaFile(req, res, absPath);
        return;
      }

      // 8. 组件源码托管 /source/<projectKey>/<relPath>（自动改写 @project/ 前缀）
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/source/')) {
        const rest = pathname.slice('/source/'.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx <= 0) {
          sendJson(res, 400, { ok: false, error: '无效的组件路径' }, extraHeaders);
          return;
        }
        const projectKey = rest.slice(0, slashIdx);
        const relPath = decodeRelPath(rest.slice(slashIdx + 1));
        const projectRoot = registry.get(projectKey);
        if (!projectRoot || !relPath) {
          sendJson(res, 404, { ok: false, error: '工程未注册或路径非法' }, extraHeaders);
          return;
        }
        const sourceRoot = join(projectRoot, '.flova', 'Source');
        const absPath = safeResolveWithin(sourceRoot, relPath);
        if (!absPath || !existsSync(absPath) || !verifyRealPathInside(sourceRoot, absPath)) {
          sendJson(res, 404, { ok: false, error: '组件文件不存在或越界' }, extraHeaders);
          return;
        }
        const ext = extname(absPath).toLowerCase();
        if (extraHeaders['Set-Cookie']) {
          res.setHeader('Set-Cookie', extraHeaders['Set-Cookie']);
        }
        if (TEXT_REWRITE_EXTS.has(ext) && req.method === 'GET') {
          let content = readFileSync(absPath, 'utf-8');
          if (content.includes('@project/')) {
            content = content.replaceAll('@project/', `/media/${projectKey}/`);
          }
          res.writeHead(200, {
            'Content-Type': MIME_MAP[ext] ?? 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(content);
          return;
        }
        await serveMediaFile(req, res, absPath);
        return;
      }

      // 9. 可选直开前端页（调试时使用）
      if (req.method === 'GET' && pathname === '/' && options.uiHtmlPath && existsSync(options.uiHtmlPath)) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          ...extraHeaders,
        });
        res.end(readFileSync(options.uiHtmlPath, 'utf-8'));
        return;
      }

      sendJson(res, 404, { ok: false, error: '未找到路由' }, extraHeaders);
    } catch (err) {
      console.error('[koda-preview-http] 请求处理异常:', err);
      sendJson(
        res,
        500,
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        extraHeaders
      );
    }
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, HOST, () => {
      server.off('error', rejectPromise);
      resolvePromise();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('无法获取 Koda 预览服务监听端口');
  }
  const actualPort = addr.port;
  const origin = `http://${HOST}:${actualPort}`;

  return {
    origin,
    port: actualPort,
    token,
    registry,
    async close() {
      await closeHttpServerGracefully(server);
    },
  };
}
