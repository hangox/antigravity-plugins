import { readFile } from 'node:fs/promises';
import { sendFileStream } from '../../../../shared/send-file-stream.ts';
import { putRecent } from '../../../../shared/collections.ts';
/**
 * 本地静态预览 HTTP 服务与状态持久化模块（供 MCP App 内嵌 iframe 加载本地 HTML 及相对资源）
 * - 严格监听 127.0.0.1，依赖允许目录、挂载根目录与内部目录隔离策略保证访问边界
 * - 所有日志严格输出到 stderr（console.error），严禁写入 stdout 污染 MCP stdio 通道
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { closeHttpServerGracefully } from '../../../../shared/lifecycle-guard.ts';
import {
  injectPreviewAnnotationBridge,
  injectPreviewLayoutGuard,
} from './html-rewriter.ts';
import {
  buildHtmlFileRecord,
  computeMountId,
  isHtmlFilename,
  isOverlyBroadMountRoot,
  isPathAllowed,
  isPathInsideRoot,
  resolveInputPath,
  resolveRealPathSafely,
  type ScannedHtmlFile,
} from './scanner.ts';

const execFileAsync = promisify(execFile);
const BIND_HOST = '127.0.0.1';
export const MAX_RECENT_ROOTS = 12;
export const MAX_RECENT_FILES = 20;
export const MAX_OPEN_TABS = 16;

export type ViewportMode = 'fill' | 'desktop' | 'mobile';

export interface FindBarPosition {
  right: number;
  top: number;
}

export interface PersistedState {
  recentRoots: string[];
  recentFiles: string[];
  openTabs: string[];
  activeTab: string;
  lastFile: string;
  autoReload: boolean;
  viewportMode: ViewportMode;
  fitScale: boolean;
  findBarPos: FindBarPosition | null;
}

export interface MountEntry {
  mountId: string;
  rootPath: string;
  realRoot: string;
}

export interface EnrichedHtmlFile extends ScannedHtmlFile {
  mountId: string;
  previewUrl: string;
}

/** 静态资源 MIME 类型映射表 */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  // QuickTime .mov 与 MP4 同属 ISO BMFF，避免 Chromium 拒绝 video/quicktime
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
  // Chromium canPlayType('audio/opus') 返回空字符串，映射为 audio/ogg 可正常播放
  '.opus': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/** 创建默认持久化状态对象 */
export function createDefaultState(): PersistedState {
  return {
    recentRoots: [],
    recentFiles: [],
    openTabs: [],
    activeTab: '',
    lastFile: '',
    autoReload: true,
    viewportMode: 'fill',
    fitScale: true,
    findBarPos: null,
  };
}

const lastSavedStateJson = new Map<string, string>();

/** 从磁盘读取持久化状态，失败时回退默认状态 */
export function loadPersistedState(statePath: string): PersistedState {
  const fallback = createDefaultState();
  try {
    if (!existsSync(statePath)) {
      return fallback;
    }
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8')) as Partial<PersistedState>;
    const rawOpenTabs = Array.isArray(parsed.openTabs)
      ? parsed.openTabs.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : [];
    const openTabs = [...new Set(rawOpenTabs)].slice(0, MAX_OPEN_TABS);
    const activeTab = typeof parsed.activeTab === 'string' ? parsed.activeTab : '';
    const loaded: PersistedState = {
      recentRoots: Array.isArray(parsed.recentRoots)
        ? parsed.recentRoots.filter((r): r is string => typeof r === 'string')
        : [],
      recentFiles: Array.isArray(parsed.recentFiles)
        ? parsed.recentFiles.filter((f): f is string => typeof f === 'string')
        : [],
      openTabs,
      activeTab,
      lastFile: typeof parsed.lastFile === 'string' ? parsed.lastFile : '',
      autoReload: typeof parsed.autoReload === 'boolean' ? parsed.autoReload : true,
      viewportMode:
        parsed.viewportMode === 'desktop' || parsed.viewportMode === 'mobile' || parsed.viewportMode === 'fill'
          ? parsed.viewportMode
          : 'fill',
      fitScale: typeof parsed.fitScale === 'boolean' ? parsed.fitScale : true,
      findBarPos:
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
          : null,
    };
    lastSavedStateJson.set(statePath, JSON.stringify(loaded, null, 2));
    return loaded;
  } catch (err) {
    console.error('[local-html-preview] 读取状态文件失败，使用默认状态:', err);
    return fallback;
  }
}

/** 将持久化状态原子写入磁盘（内容无变化时跳过冗余 I/O） */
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
    console.error('[local-html-preview] 保存状态文件失败:', err);
  }
}

/** 推送数组最近使用项（置顶去重并截断长度） */
export function pushRecentUnique(list: string[], item: string, limit: number): string[] {
  const next = [item, ...list.filter((existing) => existing !== item)];
  return next.slice(0, limit);
}

/** 本地目录挂载注册表：将安全根目录映射为稳定短哈希 mountId */
export class MountRegistry {
  #mounts = new Map<string, MountEntry>();

  /** 挂载根目录并返回 mountId，目录不合法时返回 null */
  mount(rootDir: string): MountEntry | null {
    const absRoot = resolve(rootDir);
    if (!isPathAllowed(absRoot) || !existsSync(absRoot)) {
      return null;
    }
    try {
      const st = statSync(absRoot);
      if (!st.isDirectory()) {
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
    const entry: MountEntry = { mountId, rootPath: absRoot, realRoot };
    putRecent(this.#mounts, mountId, entry, 256);
    return entry;
  }

  get(mountId: string): MountEntry | undefined {
    return this.#mounts.get(mountId);
  }

  /** 返回当前已挂载的所有根目录路径 */
  listRootPaths(): string[] {
    return [...this.#mounts.values()].map((m) => m.rootPath);
  }

  /** 根据已知根目录集合为文件挑选最优挂载根（优先外层大根目录，确保上级相对资源可读） */
  mountForFile(absFilePath: string, candidateRoots: string[]): { entry: MountEntry; rootDir: string } | null {
    const realFile = resolveRealPathSafely(absFilePath);
    let bestRoot = '';
    let bestRealLen = -1;

    for (const rootCandidate of candidateRoots) {
      const absCandidate = resolve(rootCandidate);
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
    if (!entry) {
      return null;
    }
    return { entry, rootDir: chosenRoot };
  }

  /** 构造预览站点相对 URL 路径 */
  buildPreviewUrl(mountId: string, relPath: string): string {
    const encoded = relPath
      .split('/')
      .filter((seg) => seg.length > 0)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `/site/${mountId}/${encoded}`;
  }
}

/** 将扫描到的文件记录绑定到挂载点并附加 previewUrl */
export function enrichFileWithMount(file: ScannedHtmlFile, registry: MountRegistry): EnrichedHtmlFile | null {
  const entry = registry.mount(file.root);
  if (!entry) {
    return null;
  }
  return {
    ...file,
    mountId: entry.mountId,
    previewUrl: registry.buildPreviewUrl(entry.mountId, file.relPath),
  };
}

/** 校验传入的文件路径是否合法、非敏感、存在且符合要求 */
export function validateTargetFilePath(
  rawFilePath: string,
  options: { requireHtml?: boolean } = {}
): string {
  const absFile = resolveInputPath(rawFilePath);
  if (!absFile) {
    throw new Error('filePath 必须为合法的绝对路径或 file:// URI');
  }
  if (!isPathAllowed(absFile)) {
    throw new Error('安全限制：禁止访问系统敏感路径下的文件');
  }
  if (!existsSync(absFile)) {
    throw new Error(`文件不存在：${absFile}`);
  }
  const st = statSync(absFile);
  if (!st.isFile()) {
    throw new Error('目标路径不是普通文件');
  }
  if (options.requireHtml && !isHtmlFilename(absFile)) {
    throw new Error(`仅允许打开 HTML 文件（${basename(absFile)}）`);
  }
  return absFile;
}

/** 解析 macOS LaunchServices 默认 https 处理器对应的浏览器 Bundle ID */
async function resolveMacDefaultBrowserBundleId(): Promise<string | null> {
  const plistPath = join(
    homedir(),
    'Library',
    'Preferences',
    'com.apple.LaunchServices',
    'com.apple.launchservices.secure.plist'
  );
  if (!existsSync(plistPath)) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync('plutil', ['-convert', 'json', '-o', '-', plistPath], {
      encoding: 'utf-8',
      timeout: 3000,
    });
    const parsed = JSON.parse(stdout) as {
      LSHandlers?: Array<{ LSHandlerURLScheme?: string; LSHandlerRoleAll?: string }>;
    };
    const handlers = Array.isArray(parsed.LSHandlers) ? parsed.LSHandlers : [];
    const httpsHandler = handlers.find(
      (item) => typeof item?.LSHandlerURLScheme === 'string' && item.LSHandlerURLScheme.toLowerCase() === 'https'
    );
    const bundleId = typeof httpsHandler?.LSHandlerRoleAll === 'string' ? httpsHandler.LSHandlerRoleAll.trim() : '';
    return /^[a-zA-Z0-9._-]+$/.test(bundleId) ? bundleId : null;
  } catch {
    return null;
  }
}

/** 使用系统默认外部浏览器打开指定本地 HTML 文件（严禁通过 shell 执行） */
export async function openInExternalBrowser(absFilePath: string): Promise<void> {
  if (process.platform === 'darwin') {
    const bundleId = await resolveMacDefaultBrowserBundleId();
    if (bundleId) {
      try {
        await execFileAsync('open', ['-b', bundleId, absFilePath], { timeout: 5000 });
        return;
      } catch (err) {
        console.error(`[local-html-preview] 使用默认浏览器 ${bundleId} 打开失败，回退默认 open:`, err);
      }
    }
    await execFileAsync('open', [absFilePath], { timeout: 5000 });
    return;
  }
  if (process.platform === 'linux') {
    await execFileAsync('xdg-open', [absFilePath], { timeout: 5000 });
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'start', '', absFilePath], { timeout: 5000 });
    return;
  }
  throw new Error(`暂不支持在当前平台 (${process.platform}) 自动打开外部浏览器`);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

export const MAX_INLINE_HTML_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_HTML_SLOTS = 12;

/** 内存单文件 HTML 预览暂存池（LRU 上限 12 条，单条上限 10 MiB） */
export class InlineHtmlStore {
  #entries = new Map<string, string>();

  put(html: string): string {
    if (typeof html !== 'string') {
      throw new Error('HTML 内容必须为字符串');
    }
    if (Buffer.byteLength(html, 'utf-8') > MAX_INLINE_HTML_BYTES) {
      throw new Error('HTML 内容超过 10 MiB 上限');
    }
    const slotId = randomBytes(8).toString('hex');
    if (this.#entries.size >= MAX_INLINE_HTML_SLOTS) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.#entries.delete(oldestKey);
      }
    }
    this.#entries.set(slotId, html);
    return slotId;
  }

  get(slotId: string): string | undefined {
    const val = this.#entries.get(slotId);
    if (val === undefined) {
      return undefined;
    }
    // 命中时刷新 LRU 顺序
    this.#entries.delete(slotId);
    this.#entries.set(slotId, val);
    return val;
  }

  clear(): void {
    this.#entries.clear();
  }
}

export interface PreviewHttpOptions {
  port?: number;
  registry?: MountRegistry;
}

export interface PreviewHttpHandle {
  server: Server;
  port: number;
  origin: string;
  registry: MountRegistry;
  stageInlineHtml: (html: string) => string;
  close: () => Promise<void>;
}

export type ResolveSiteAssetResult =
  | {
      ok: true;
      realTarget: string;
      stat: Stats;
      ext: string;
      contentType: string;
    }
  | {
      ok: false;
      status: number;
      message: string;
    };

/** 安全解析 /site/<mountId>/... 对应的本地真实文件路径与 MIME 类型 */
export function resolveSiteAssetPath(
  registry: MountRegistry,
  pathname: string,
  options: { allowDirectoryIndex?: boolean } = {}
): ResolveSiteAssetResult {
  if (!pathname.startsWith('/site/')) {
    return { ok: false, status: 400, message: '路径必须以 /site/ 开头' };
  }

  const subPath = pathname.slice('/site/'.length);
  const firstSlash = subPath.indexOf('/');
  if (firstSlash <= 0) {
    return { ok: false, status: 404, message: '未找到目标站点挂载点' };
  }

  const mountId = subPath.slice(0, firstSlash);
  const rawRel = subPath.slice(firstSlash + 1);
  const mount = registry.get(mountId);
  if (!mount) {
    return { ok: false, status: 404, message: '站点挂载点不存在或已过期' };
  }

  const rawSegments = rawRel.split('/').filter((s) => s.length > 0);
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
      return { ok: false, status: 403, message: '禁止跨越挂载根目录访问路径' };
    }
    if (decoded === '.system_generated') {
      return { ok: false, status: 403, message: '禁止访问内部日志目录' };
    }
    decodedSegments.push(decoded);
  }

  let targetPath = decodedSegments.length > 0 ? join(mount.realRoot, ...decodedSegments) : mount.realRoot;
  if (!isPathAllowed(targetPath) || !isPathInsideRoot(targetPath, mount.realRoot)) {
    return { ok: false, status: 403, message: '禁止访问挂载边界外的路径' };
  }

  if (!existsSync(targetPath)) {
    return { ok: false, status: 404, message: '目标文件不存在' };
  }

  try {
    let st = statSync(targetPath);
    if (st.isDirectory()) {
      if (!options.allowDirectoryIndex) {
        return { ok: false, status: 404, message: '目标不是可读文件' };
      }
      const indexCandidate = join(targetPath, 'index.html');
      if (!existsSync(indexCandidate)) {
        return { ok: false, status: 404, message: '目录下不存在 index.html' };
      }
      targetPath = indexCandidate;
      st = statSync(targetPath);
    }
    if (!st.isFile()) {
      return { ok: false, status: 404, message: '目标不是可读文件' };
    }

    const realTarget = resolveRealPathSafely(targetPath);
    if (!isPathAllowed(realTarget) || !isPathInsideRoot(realTarget, mount.realRoot)) {
      return { ok: false, status: 403, message: '目标符号链接超出允许目录' };
    }

    const ext = extname(realTarget).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    return { ok: true, realTarget, stat: st, ext, contentType };
  } catch (err) {
    console.error('[local-html-preview] 解析静态资源路径失败:', err);
    return { ok: false, status: 500, message: '读取本地资源失败' };
  }
}

/** 启动只服务静态本地站点（/site/<mountId>/...、/inline/<slotId>）与健康检查（/health）的 HTTP 服务 */
export async function startPreviewHttpServer(options: PreviewHttpOptions = {}): Promise<PreviewHttpHandle> {
  const port = options.port ?? 0;
  const registry = options.registry ?? new MountRegistry();
  const inlineStore = new InlineHtmlStore();
  let listeningPort = port;

  const handleSiteRequest = async (reqUrl: URL, res: ServerResponse): Promise<void> => {
    const resolved = resolveSiteAssetPath(registry, reqUrl.pathname, { allowDirectoryIndex: true });
    if (!resolved.ok) {
      res.writeHead(resolved.status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(resolved.message);
      return;
    }

    try {
      const { realTarget, stat: st, contentType } = resolved;

      if (isHtmlFilename(realTarget)) {
        const rawHtml = await readFile(realTarget, 'utf-8');
        if (res.destroyed) return;
        const outputHtml = injectPreviewAnnotationBridge(injectPreviewLayoutGuard(rawHtml));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        });
        res.end(outputHtml);
        return;
      }

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': st.size,
        'Cache-Control': 'no-store',
      });
      void sendFileStream(realTarget, res);
    } catch (err) {
      console.error('[local-html-preview] 处理静态资源失败:', err);
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('读取本地资源失败');
    }
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url || '/', `http://${BIND_HOST}:${listeningPort || 80}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204, { 'Content-Type': 'image/x-icon' });
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, port: listeningPort });
      return;
    }

    if (method === 'GET' && pathname.startsWith('/site/')) {
      void handleSiteRequest(reqUrl, res);
      return;
    }

    if (method === 'GET' && pathname.startsWith('/inline/')) {
      const slotId = pathname.slice('/inline/'.length);
      if (!/^[a-f0-9]{16}$/.test(slotId)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('未找到目标内联预览槽位');
        return;
      }
      const rawHtml = inlineStore.get(slotId);
      if (rawHtml === undefined) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('内联预览内容不存在或已过期');
        return;
      }
      const outputHtml = injectPreviewAnnotationBridge(injectPreviewLayoutGuard(rawHtml));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(outputHtml);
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
      console.error(`[local-html-preview] 静态预览 HTTP 服务已启动: http://${BIND_HOST}:${listeningPort}`);
      resolveListen();
    });
  });

  const stageInlineHtml = (html: string): string => {
    const slotId = inlineStore.put(html);
    return `/inline/${slotId}`;
  };

  const close = async (): Promise<void> => {
    inlineStore.clear();
    await closeHttpServerGracefully(server, { timeoutMs: 1500, forceImmediately: true });
  };

  return {
    server,
    port: listeningPort,
    origin: `http://${BIND_HOST}:${listeningPort}`,
    registry,
    stageInlineHtml,
    close,
  };
}
