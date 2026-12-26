/**
 * 本地静态资源、离线 Vendor 与状态持久化 HTTP 服务
 * - 仅监听 127.0.0.1 随机端口
 * - 路由：
 *   1. /__vendor__/<path>           → 托管 mcp/dist/vendor/（含完整 CORS *）
 *   2. /vault/<mountId>/<relPath>   → 托管 Vault 静态附件（含中文解码、防 ../ 越界、HTTP Range 206）
 *   3. /file/<token>                → 显式白名单授权的单文件散落附件（严禁任意路径直读）
 * - 严禁向 stdout 打印日志，所有日志统一走 console.error（stderr）
 */

import { randomBytes } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeHttpServerGracefully } from '../../../../shared/lifecycle-guard';
import {
  DEFAULT_PERSISTED_STATE,
  VENDOR_URL_PREFIX,
  type PersistedState,
} from './types';
import {
  computeMountId,
  isOverlyBroadMountRoot,
  isPathAllowed,
  isPathInsideRoot,
  resolveRealPathSafely,
} from './vault-scanner';

const BIND_HOST = '127.0.0.1';
export const MAX_RECENT_VAULTS = 12;
export const MAX_RECENT_FILES = 24;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
};

/** 完整静态资源与离线 Vendor MIME 映射表 */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.mov': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.conf': 'text/plain; charset=utf-8',
  '.cfg': 'text/plain; charset=utf-8',
  '.env': 'text/plain; charset=utf-8',
  '.jsonc': 'application/json; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.mts': 'text/plain; charset=utf-8',
  '.cts': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.java': 'text/plain; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.kts': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8',
  '.cc': 'text/plain; charset=utf-8',
  '.cpp': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8',
  '.cs': 'text/plain; charset=utf-8',
  '.rb': 'text/plain; charset=utf-8',
  '.php': 'text/plain; charset=utf-8',
  '.sh': 'text/plain; charset=utf-8',
  '.zsh': 'text/plain; charset=utf-8',
  '.bash': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8',
  '.scss': 'text/plain; charset=utf-8',
  '.less': 'text/plain; charset=utf-8',
  '.vue': 'text/plain; charset=utf-8',
  '.svelte': 'text/plain; charset=utf-8',
  '.astro': 'text/plain; charset=utf-8',
  '.lua': 'text/plain; charset=utf-8',
  '.r': 'text/plain; charset=utf-8',
  '.dart': 'text/plain; charset=utf-8',
  '.scala': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/plain; charset=utf-8',
  '.ass': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
};

export function getMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

/** 定位 mcp/dist/vendor 目录（兼容 dist 运行与 src 单测直接引入） */
export function resolveDefaultVendorDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(currentDir, 'vendor'),
    join(currentDir, '..', 'dist', 'vendor'),
    join(currentDir, '..', '..', 'dist', 'vendor'),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) {
      return resolveRealPathSafely(cand);
    }
  }
  return resolve(join(currentDir, '..', 'dist', 'vendor'));
}

/* ========================= 持久化状态读写 ========================= */

/** 创建默认持久化状态拷贝 */
export function createDefaultState(): PersistedState {
  return {
    ...DEFAULT_PERSISTED_STATE,
    recentVaults: [],
    recentFiles: [],
    findBarPos: null,
  };
}

const lastSavedStateJson = new Map<string, string>();

/** 从磁盘读取持久化状态，失败时回退默认值 */
export function loadPersistedState(statePath: string): PersistedState {
  const fallback = createDefaultState();
  try {
    if (!existsSync(statePath)) {
      return fallback;
    }
    const rawText = readFileSync(statePath, 'utf-8');
    const parsed = JSON.parse(rawText) as Partial<PersistedState>;
    const validWidth =
      parsed.widthMode === 'comfortable' || parsed.widthMode === 'wide' || parsed.widthMode === 'full'
        ? parsed.widthMode
        : fallback.widthMode;
    const validTheme =
      parsed.themeMode === 'light' || parsed.themeMode === 'dark' || parsed.themeMode === 'system'
        ? parsed.themeMode
        : fallback.themeMode;
    const validTreeScope =
      parsed.treeScope === 'all' || parsed.treeScope === 'markdown' || parsed.treeScope === 'media'
        ? parsed.treeScope
        : fallback.treeScope;
    const validSidebarMode =
      parsed.sidebarMode === 'floating' || parsed.sidebarMode === 'docked'
        ? parsed.sidebarMode
        : fallback.sidebarMode;
    const validSidebarWidth =
      typeof parsed.sidebarWidth === 'number' && Number.isFinite(parsed.sidebarWidth)
        ? Math.min(520, Math.max(200, Math.round(parsed.sidebarWidth)))
        : fallback.sidebarWidth;
    const validInlineMediaPreview =
      typeof parsed.inlineMediaPreview === 'boolean'
        ? parsed.inlineMediaPreview
        : fallback.inlineMediaPreview;
    const validFindBarPos =
      parsed.findBarPos &&
      typeof parsed.findBarPos === 'object' &&
      typeof parsed.findBarPos.right === 'number' &&
      Number.isFinite(parsed.findBarPos.right) &&
      parsed.findBarPos.right >= 0 &&
      typeof parsed.findBarPos.top === 'number' &&
      Number.isFinite(parsed.findBarPos.top) &&
      parsed.findBarPos.top >= 0
        ? {
            right: Math.round(parsed.findBarPos.right),
            top: Math.round(parsed.findBarPos.top),
          }
        : null;

    const loaded: PersistedState = {
      recentVaults: Array.isArray(parsed.recentVaults)
        ? parsed.recentVaults.filter((item): item is string => typeof item === 'string')
        : [],
      recentFiles: Array.isArray(parsed.recentFiles)
        ? parsed.recentFiles.filter((item): item is string => typeof item === 'string')
        : [],
      lastFile: typeof parsed.lastFile === 'string' ? parsed.lastFile : null,
      autoReload: typeof parsed.autoReload === 'boolean' ? parsed.autoReload : fallback.autoReload,
      widthMode: validWidth,
      themeMode: validTheme,
      sidebarOpen: typeof parsed.sidebarOpen === 'boolean' ? parsed.sidebarOpen : fallback.sidebarOpen,
      tocPinned: typeof parsed.tocPinned === 'boolean' ? parsed.tocPinned : fallback.tocPinned,
      treeScope: validTreeScope,
      sidebarMode: validSidebarMode,
      sidebarWidth: validSidebarWidth,
      inlineMediaPreview: validInlineMediaPreview,
      findBarPos: validFindBarPos,
    };
    lastSavedStateJson.set(statePath, JSON.stringify(loaded, null, 2));
    return loaded;
  } catch (err) {
    console.error('[local-obsidian-preview] 读取状态文件失败，回退默认配置:', err);
    return fallback;
  }
}

/** 将持久化状态原子写入磁盘（内容无变化时直接跳过，减少冗余 I/O） */
export function savePersistedState(statePath: string, state: PersistedState): void {
  try {
    const serialized = JSON.stringify(state, null, 2);
    if (lastSavedStateJson.get(statePath) === serialized) {
      return;
    }
    mkdirSync(dirname(statePath), { recursive: true });
    const tempPath = `${statePath}.${process.pid}.tmp`;
    writeFileSync(tempPath, serialized, 'utf-8');
    renameSync(tempPath, statePath);
    lastSavedStateJson.set(statePath, serialized);
  } catch (err) {
    console.error('[local-obsidian-preview] 写入状态文件失败:', err);
  }
}

/** 置顶去重并截断最近列表 */
export function pushRecentUnique(list: string[], item: string, limit: number): string[] {
  return [item, ...list.filter((existing) => existing !== item)].slice(0, limit);
}

/* ========================= Vault 挂载与单文件白名单 ========================= */

export interface VaultMountEntry {
  mountId: string;
  rootPath: string;
  realRoot: string;
}

/** 管理 Vault 目录挂载与散落单文件白名单授权 */
export class VaultMountRegistry {
  #mounts = new Map<string, VaultMountEntry>();
  #singleFiles = new Map<string, string>();
  #singleFileTokens = new Map<string, string>();

  /** 挂载合法 Vault 根目录 */
  mount(rootDir: string): VaultMountEntry | null {
    const absRoot = resolve(rootDir);
    if (!isPathAllowed(absRoot) || !existsSync(absRoot)) {
      return null;
    }
    try {
      if (!statSync(absRoot).isDirectory()) {
        return null;
      }
    } catch {
      return null;
    }
    const realRoot = resolveRealPathSafely(absRoot);
    const mountId = computeMountId(realRoot);
    const existing = this.#mounts.get(mountId);
    if (existing) {
      return existing;
    }
    const entry: VaultMountEntry = { mountId, rootPath: absRoot, realRoot };
    this.#mounts.set(mountId, entry);
    return entry;
  }

  get(mountId: string): VaultMountEntry | undefined {
    return this.#mounts.get(mountId);
  }

  listRootPaths(): string[] {
    return [...this.#mounts.values()].map((item) => item.rootPath);
  }

  /** 按候选根集合为文件选择最优挂载根 */
  mountForFile(
    absFilePath: string,
    candidateRoots: string[]
  ): { entry: VaultMountEntry; rootDir: string } | null {
    const realFile = resolveRealPathSafely(absFilePath);
    let bestRoot = '';
    let bestRealLen = -1;

    for (const candidate of candidateRoots) {
      const absCandidate = resolve(candidate);
      if (!isPathAllowed(absCandidate) || !existsSync(absCandidate) || isOverlyBroadMountRoot(absCandidate)) {
        continue;
      }
      if (isPathInsideRoot(realFile, absCandidate)) {
        const realCandidate = resolveRealPathSafely(absCandidate);
        if (bestRealLen === -1 || realCandidate.length < bestRealLen) {
          bestRealLen = realCandidate.length;
          bestRoot = absCandidate;
        }
      }
    }

    const chosenRoot = bestRoot || dirname(absFilePath);
    const entry = this.mount(chosenRoot);
    return entry ? { entry, rootDir: chosenRoot } : null;
  }

  /** 构造 Vault 静态资源相对 URL 路径 */
  buildVaultPath(mountId: string, relPath: string): string {
    const encoded = relPath
      .split('/')
      .filter((seg) => seg.length > 0)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `/vault/${mountId}/${encoded}`;
  }

  /** 构造 Vault 附件前缀路径（含末尾斜杠） */
  buildVaultPrefixPath(mountId: string): string {
    return `/vault/${mountId}/`;
  }

  /** 将不在 Vault 内的合法单文件加入白名单，返回 `/file/<token>` 路径 */
  registerSingleFile(absFilePath: string): string | null {
    const absFile = resolve(absFilePath);
    if (!isPathAllowed(absFile) || !existsSync(absFile)) {
      return null;
    }
    try {
      if (!statSync(absFile).isFile()) {
        return null;
      }
    } catch {
      return null;
    }
    const realFile = resolveRealPathSafely(absFile);
    const existingToken = this.#singleFileTokens.get(realFile);
    if (existingToken) {
      return `/file/${existingToken}`;
    }
    const token = randomBytes(16).toString('hex');
    this.#singleFiles.set(token, realFile);
    this.#singleFileTokens.set(realFile, token);
    return `/file/${token}`;
  }

  getSingleFile(token: string): string | undefined {
    return this.#singleFiles.get(token);
  }
}

/* ========================= HTTP Range 解析与安全路径检查 ========================= */

export type ParsedRangeResult =
  | { ok: true; start: number; end: number }
  | { ok: false };

/** 解析单段 HTTP Range 头（bytes=start-end / bytes=start- / bytes=-suffix） */
export function parseByteRange(rangeHeader: string, fileSize: number): ParsedRangeResult {
  if (fileSize <= 0) {
    return { ok: false };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) {
    return { ok: false };
  }
  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) {
    return { ok: false };
  }
  if (!startStr && endStr) {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { ok: false };
    }
    return { ok: true, start: Math.max(0, fileSize - suffix), end: fileSize - 1 };
  }
  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start < 0 || start >= fileSize) {
    return { ok: false };
  }
  if (!endStr) {
    return { ok: true, start, end: fileSize - 1 };
  }
  const parsedEnd = Number.parseInt(endStr, 10);
  if (!Number.isFinite(parsedEnd) || parsedEnd < start) {
    return { ok: false };
  }
  return { ok: true, start, end: Math.min(parsedEnd, fileSize - 1) };
}

export type ResolvedAssetResult =
  | { ok: true; realTarget: string; stat: Stats; contentType: string }
  | { ok: false; status: number; message: string };

/** 安全解析并校验相对根目录的静态文件路径 */
function resolveSafeSubpath(rootRealDir: string, rawRel: string, checkSensitive = true): ResolvedAssetResult {
  if (!rawRel) {
    return { ok: false, status: 404, message: '缺少目标文件路径' };
  }
  const rawSegments = rawRel.split('/').filter((s) => s.length > 0);
  if (rawSegments.length === 0) {
    return { ok: false, status: 404, message: '缺少目标文件路径' };
  }

  const decodedSegments: string[] = [];
  for (const seg of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return { ok: false, status: 400, message: 'URL 路径编码非法' };
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return { ok: false, status: 403, message: '禁止跨越根目录访问路径' };
    }
    if (checkSensitive && decoded === '.system_generated') {
      return { ok: false, status: 403, message: '禁止访问内部日志目录' };
    }
    decodedSegments.push(decoded);
  }

  const candidatePath = join(rootRealDir, ...decodedSegments);
  if (!isPathInsideRoot(candidatePath, rootRealDir)) {
    return { ok: false, status: 403, message: '禁止访问根目录边界外的路径' };
  }
  if (checkSensitive && !isPathAllowed(candidatePath)) {
    return { ok: false, status: 403, message: '禁止访问系统敏感路径' };
  }
  if (!existsSync(candidatePath)) {
    return { ok: false, status: 404, message: '目标资源不存在' };
  }

  try {
    const st = statSync(candidatePath);
    if (!st.isFile()) {
      return { ok: false, status: 404, message: '目标不是普通文件' };
    }
    const realTarget = resolveRealPathSafely(candidatePath);
    if (!isPathInsideRoot(realTarget, rootRealDir)) {
      return { ok: false, status: 403, message: '目标符号链接超出允许目录' };
    }
    if (checkSensitive && !isPathAllowed(realTarget)) {
      return { ok: false, status: 403, message: '目标符号链接指向敏感路径' };
    }
    return {
      ok: true,
      realTarget,
      stat: st,
      contentType: getMimeType(realTarget),
    };
  } catch (err) {
    console.error('[local-obsidian-preview] 解析静态资源失败:', err);
    return { ok: false, status: 500, message: '读取本地资源失败' };
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...CORS_HEADERS,
  });
  res.end(JSON.stringify(payload));
}

function sendText(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...CORS_HEADERS,
  });
  res.end(message);
}

/** 通用文件流发送（支持 GET / HEAD、Range 206、416 与 CORS *） */
function streamFileResponse(
  req: IncomingMessage,
  res: ServerResponse,
  resolved: Extract<ResolvedAssetResult, { ok: true }>,
  options: { method: string; cacheControl: string; supportRange: boolean }
): void {
  const { realTarget, stat: st, contentType } = resolved;
  const fileSize = st.size;
  const rangeHeader = req.headers.range;

  if (options.supportRange && typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
    const parsed = parseByteRange(rangeHeader, fileSize);
    if (!parsed.ok) {
      res.writeHead(416, {
        'Content-Range': `bytes */${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        ...CORS_HEADERS,
      });
      res.end();
      return;
    }

    const { start, end } = parsed;
    const chunkLength = end - start + 1;
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Length': chunkLength,
      'Accept-Ranges': 'bytes',
      'Cache-Control': options.cacheControl,
      ...CORS_HEADERS,
    });
    if (options.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(realTarget, { start, end });
    res.on('close', () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
    stream.on('error', (err) => {
      console.error('[local-obsidian-preview] Range 分片流读取失败:', err);
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
    stream.pipe(res);
    return;
  }

  const headers: Record<string, string | number> = {
    'Content-Type': contentType,
    'Content-Length': fileSize,
    'Cache-Control': options.cacheControl,
    ...CORS_HEADERS,
  };
  if (options.supportRange) {
    headers['Accept-Ranges'] = 'bytes';
  }
  res.writeHead(200, headers);
  if (options.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = createReadStream(realTarget);
  res.on('close', () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  });
  stream.on('error', (err) => {
    console.error('[local-obsidian-preview] 静态资源流读取失败:', err);
    if (!res.headersSent) {
      res.writeHead(500);
    }
    res.end();
  });
  stream.pipe(res);
}

/* ========================= HTTP 服务启动 ========================= */

export interface AssetHttpOptions {
  port?: number;
  vendorDir?: string;
  registry?: VaultMountRegistry;
}

export interface AssetHttpHandle {
  server: Server;
  port: number;
  origin: string;
  vendorDir: string;
  registry: VaultMountRegistry;
  close: () => Promise<void>;
}

/** 启动仅监听 127.0.0.1 的本地静态资源与离线 Vendor HTTP 服务 */
export async function startAssetHttpServer(options: AssetHttpOptions = {}): Promise<AssetHttpHandle> {
  const port = options.port ?? 0;
  const vendorDir = resolveRealPathSafely(options.vendorDir ?? resolveDefaultVendorDir());
  const registry = options.registry ?? new VaultMountRegistry();
  let listeningPort = port;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method || 'GET').toUpperCase();
    const rawReqUrl = req.url || '/';

    if (method === 'OPTIONS') {
      res.writeHead(204, { ...CORS_HEADERS });
      res.end();
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: '不支持的 HTTP 方法' });
      return;
    }

    // 在 new URL 归一化前先提取原始 path，拦截未编码的 /../ 路径穿越请求
    const rawPathOnly = rawReqUrl.split('?')[0].split('#')[0];
    if (
      (rawPathOnly.startsWith('/vault/') || rawPathOnly.startsWith(VENDOR_URL_PREFIX)) &&
      /(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(rawPathOnly)
    ) {
      sendText(res, 403, '禁止路径穿越访问');
      return;
    }

    let pathname = '/';
    try {
      const parsedUrl = new URL(rawReqUrl, `http://${BIND_HOST}:${listeningPort || 80}`);
      pathname = parsedUrl.pathname;
    } catch {
      sendText(res, 400, '非法请求 URL');
      return;
    }

    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'Content-Type': 'image/x-icon' });
      res.end();
      return;
    }

    if (pathname === '/health') {
      sendJson(res, 200, { ok: true, port: listeningPort });
      return;
    }

    // 1. /__vendor__/<path> → 托管 mcp/dist/vendor/
    if (pathname.startsWith(VENDOR_URL_PREFIX)) {
      const rawRel = pathname.slice(VENDOR_URL_PREFIX.length);
      const resolved = resolveSafeSubpath(vendorDir, rawRel, false);
      if (!resolved.ok) {
        sendText(res, resolved.status, resolved.message);
        return;
      }
      streamFileResponse(req, res, resolved, {
        method,
        cacheControl: 'public, max-age=31536000, immutable',
        supportRange: false,
      });
      return;
    }

    // 2. /vault/<mountId>/<relPath> → 托管 Vault 静态附件（支持 Range 206）
    if (pathname.startsWith('/vault/')) {
      const subPath = pathname.slice('/vault/'.length);
      const slashIdx = subPath.indexOf('/');
      if (slashIdx <= 0) {
        sendText(res, 404, '未找到目标 Vault 挂载点');
        return;
      }
      const mountId = subPath.slice(0, slashIdx);
      const rawRel = subPath.slice(slashIdx + 1);
      const mount = registry.get(mountId);
      if (!mount) {
        sendText(res, 404, 'Vault 挂载点不存在或已过期');
        return;
      }
      const resolved = resolveSafeSubpath(mount.realRoot, rawRel, true);
      if (!resolved.ok) {
        sendText(res, resolved.status, resolved.message);
        return;
      }
      streamFileResponse(req, res, resolved, {
        method,
        cacheControl: 'no-cache',
        supportRange: true,
      });
      return;
    }

    // 3. /file/<token> → 白名单授权单文件散落附件（支持 Range 206）
    if (pathname.startsWith('/file/')) {
      const token = pathname.slice('/file/'.length);
      if (!/^[a-f0-9]{32}$/.test(token)) {
        sendText(res, 404, '非法的文件访问令牌');
        return;
      }
      const realPath = registry.getSingleFile(token);
      if (!realPath || !isPathAllowed(realPath) || !existsSync(realPath)) {
        sendText(res, 404, '目标文件未授权或不存在');
        return;
      }
      try {
        const st = statSync(realPath);
        if (!st.isFile()) {
          sendText(res, 404, '目标不是普通文件');
          return;
        }
        streamFileResponse(
          req,
          res,
          { ok: true, realTarget: realPath, stat: st, contentType: getMimeType(realPath) },
          {
            method,
            cacheControl: 'no-cache',
            supportRange: true,
          }
        );
      } catch (err) {
        console.error('[local-obsidian-preview] 读取授权单文件失败:', err);
        sendText(res, 500, '读取本地文件失败');
      }
      return;
    }

    sendJson(res, 404, { error: '未找到请求的路由' });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, BIND_HOST, () => {
      server.off('error', rejectListen);
      const addr = server.address();
      listeningPort = typeof addr === 'object' && addr ? addr.port : port;
      console.error(`[local-obsidian-preview] 本地静态资源 HTTP 服务已启动: http://${BIND_HOST}:${listeningPort}`);
      resolveListen();
    });
  });

  const close = (): Promise<void> =>
    closeHttpServerGracefully(server, { timeoutMs: 1500, forceImmediately: true });

  return {
    server,
    port: listeningPort,
    origin: `http://${BIND_HOST}:${listeningPort}`,
    vendorDir,
    registry,
    close,
  };
}
