import { IndexCache } from '../../../../shared/collections';
import { DirectoryScan } from '../../../../shared/directory-scan.ts';
/**
 * 本地 HTML 文件扫描、安全路径校验与变更指纹计算模块
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { realpath as realpathAsync, stat as statAsync } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setBoundedMapEntry } from '../../../../shared/lifecycle-guard.ts';

const execFileAsync = promisify(execFile);

/** 扫描单个目录时的最大递归深度 */
const MAX_SCAN_DEPTH = 10;

/** 单次扫描最终返回的最大文件数量 */
const MAX_RESULT_FILES = 300;

/** 排序前最多收集的候选文件上限，避免高优先级目录靠后被过早截断 */
const MAX_COLLECT_CANDIDATES = 10000;

/** 目录级 HTML 索引与会话目录缓存 TTL（30s，同时校验根目录 mtimeMs） */
const INDEX_CACHE_TTL_MS = 30_000;

/** <title> 缓存条目上限 */
const MAX_TITLE_CACHE_ENTRIES = 2000;

/** 提取 HTML title 时读取的最大文件前缀字节数 */
const TITLE_READ_BYTES = 8192;

/** 计算目录指纹时子目录内最多检查的文件数 */
const MAX_FINGERPRINT_SUBFILES = 100;

/** 扫描时默认跳过的目录名称集合 */
export const IGNORED_DIR_NAMES = new Set<string>([
  'node_modules',
  '.git',
  '.build',
  'DerivedData',
  '.venv',
  '__pycache__',
  '.next',
  '.nuxt',
  'target',
  'build',
  '.stversions',
  'local_cache',
  '.specstory',
  '.system_generated',
  '.user_uploaded',
  'browser_sandbox',
  'tempmediaStorage',
]);

/** 禁止读取与暴露的敏感路径列表 */
function getBlockedPaths(): string[] {
  const home = homedir();
  const candidates = [
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
    join(home, '.kube'),
    join(home, '.netrc'),
    join(home, '.gemini', 'oauth_creds.json'),
    join(home, '.gemini', 'google_accounts.json'),
    '/etc/shadow',
    '/etc/master.passwd',
    '/private/etc',
    '/etc',
    '/System',
  ];
  const normalized = new Set<string>();
  for (const item of candidates) {
    const resolved = resolve(item);
    normalized.add(resolved);
    try {
      if (existsSync(resolved)) {
        normalized.add(realpathSync(resolved));
      }
    } catch {
      // 忽略无法解析的敏感路径
    }
  }
  return [...normalized];
}

const BLOCKED_PATHS = getBlockedPaths();

/** 对可能尚未完全存在的路径逐层向上消解符号链接 */
export function resolveRealPathSafely(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    if (existsSync(resolved)) {
      return realpathSync(resolved);
    }
  } catch {
    // 若无权限或坏链，继续走祖先路径回溯
  }

  const missingParts: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      if (existsSync(cursor)) {
        const realBase = realpathSync(cursor);
        return missingParts.length > 0 ? join(realBase, ...missingParts.reverse()) : realBase;
      }
    } catch {
      // 忽略当前层级检查异常
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    missingParts.push(basename(cursor));
    cursor = parent;
  }
}

/** 判断目录是否为过宽的系统或用户顶层目录（禁止自动选为站点挂载根） */
export function isOverlyBroadMountRoot(absDir: string): boolean {
  const realDir = resolveRealPathSafely(absDir);
  const blockedExact = new Set<string>([
    '/',
    '/Users',
    '/home',
    '/var',
    '/private',
    '/private/var',
    '/tmp',
    '/private/tmp',
    resolveRealPathSafely(tmpdir()),
    resolveRealPathSafely(homedir()),
    resolveRealPathSafely(join(homedir(), 'Desktop')),
    resolveRealPathSafely(join(homedir(), 'Downloads')),
    resolveRealPathSafely(join(homedir(), 'Documents')),
  ]);
  return blockedExact.has(realDir);
}

/** 计算 HTML 前 512KB 内连续 ../ 相对引用的最大层级（无引用返回 0） */
export function extractMaxParentRelativeDepth(htmlBuf: Buffer, maxCap = 6): number {
  const htmlText = htmlBuf.subarray(0, 512 * 1024).toString('utf-8');
  let maxDepth = 0;
  const patterns = [
    /(?:src|href|poster)\s*=\s*["']((?:\.\.\/)+)/gi,
    /url\(\s*["']?((?:\.\.\/)+)/gi,
  ];
  for (const regex of patterns) {
    for (const match of htmlText.matchAll(regex)) {
      const prefix = match[1] ?? '';
      const depth = (prefix.match(/\.\.\//g) ?? []).length;
      if (depth > maxDepth) {
        maxDepth = depth;
      }
      if (maxDepth >= maxCap) {
        return maxCap;
      }
    }
  }
  return maxDepth;
}

/** 安全读取文件前缀字节（最多 maxBytes） */
function readFilePrefixSafely(absFilePath: string, maxBytes: number): Buffer | null {
  try {
    if (!existsSync(absFilePath)) return null;
    const st = statSync(absFilePath);
    if (!st.isFile() || st.size === 0) return null;
    const readLen = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(readLen);
    const fd = openSync(absFilePath, 'r');
    try {
      const bytesRead = readSync(fd, buf, 0, readLen, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * 推断 HTML 文件的安全挂载根目录：
 * - brain 对话产物内：有 ../ 时上提至单个 <convId> 目录，否则保持文件所在目录（绝不挂载整个 brainDir）
 * - 普通目录：结合 .git 仓库根与 HTML ../ 引用层数安全上提，绝不越过过宽系统/用户顶层目录
 */
export function inferProjectMountRoot(
  absFilePath: string,
  htmlBuf?: Buffer,
  brainDir?: string
): string {
  const fallbackDir = dirname(absFilePath);
  const realBrain = brainDir ? resolveRealPathSafely(brainDir) : '';

  if (brainDir && isPathInsideRoot(absFilePath, brainDir)) {
    const buf = htmlBuf ?? readFilePrefixSafely(absFilePath, 512 * 1024);
    if (!buf || extractMaxParentRelativeDepth(buf) === 0) {
      return fallbackDir;
    }
    const realHit = resolveRealPathSafely(absFilePath);
    const rel = relative(realBrain, realHit);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return fallbackDir;
    }
    const firstSegment = rel.split(sep).find((seg) => seg.length > 0);
    if (!firstSegment) {
      return fallbackDir;
    }
    const convRoot = join(resolve(brainDir), firstSegment);
    return isPathInsideRoot(absFilePath, convRoot) ? convRoot : fallbackDir;
  }

  const canStepInto = (dir: string): boolean => {
    if (!isPathAllowed(dir) || isOverlyBroadMountRoot(dir)) {
      return false;
    }
    if (realBrain && resolveRealPathSafely(dir) === realBrain) {
      return false;
    }
    return true;
  };

  if (!canStepInto(fallbackDir)) {
    return fallbackDir;
  }

  // 向上最多 8 层探测最近的 .git 仓库根
  let gitRoot = '';
  let cursor = fallbackDir;
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(cursor, '.git'))) {
      gitRoot = cursor;
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor || !canStepInto(parent)) {
      break;
    }
    cursor = parent;
  }

  const probeBuf = htmlBuf ?? readFilePrefixSafely(absFilePath, 512 * 1024);
  const neededDepth = probeBuf ? extractMaxParentRelativeDepth(probeBuf) : 0;

  let relNeededRoot = fallbackDir;
  for (let i = 0; i < neededDepth; i += 1) {
    const parent = dirname(relNeededRoot);
    if (parent === relNeededRoot || !canStepInto(parent)) {
      break;
    }
    relNeededRoot = parent;
  }

  if (gitRoot) {
    return isPathInsideRoot(relNeededRoot, gitRoot) ? gitRoot : relNeededRoot;
  }
  return relNeededRoot;
}

/** 校验 targetPath 是否严格位于 rootPath 内部（允许等于 rootPath 本身） */
export function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const realRoot = resolveRealPathSafely(rootPath);
  const realTarget = resolveRealPathSafely(targetPath);
  const rel = relative(realRoot, realTarget);
  if (rel === '') {
    return true;
  }
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** 仅做纯字符串前缀判断敏感路径（供热循环快速过滤非符号链接路径） */
function isPathAllowedFast(absPath: string): boolean {
  if (!absPath || absPath.includes('\0')) {
    return false;
  }
  for (const blocked of BLOCKED_PATHS) {
    if (absPath === blocked || absPath.startsWith(`${blocked}${sep}`)) {
      return false;
    }
  }
  return true;
}

/** 校验路径是否处于允许访问的安全范围内 */
export function isPathAllowed(absPath: string): boolean {
  if (!absPath || typeof absPath !== 'string' || absPath.includes('\0')) {
    return false;
  }
  const resolved = resolve(absPath);
  if (!isPathAllowedFast(resolved)) {
    return false;
  }
  const realTarget = resolveRealPathSafely(resolved);
  return isPathAllowedFast(realTarget);
}

/** 归一化单引号/双引号包裹的本地路径（剥离成对首尾引号） */
function stripOuterQuotes(input: string): string {
  if (input.length >= 2) {
    const first = input[0];
    const last = input[input.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return input.slice(1, -1).trim();
    }
  }
  return input;
}

/** 将普通路径、~ 路径、带引号/转义空格路径或 file:// URI 统一规范化为本地绝对路径 */
export function resolveInputPath(rawInput: string): string | null {
  if (typeof rawInput !== 'string') {
    return null;
  }
  const trimmed = stripOuterQuotes(rawInput.trim());
  if (!trimmed || trimmed.includes('\0')) {
    return null;
  }

  if (/^file:\/\//i.test(trimmed)) {
    try {
      const fsPath = fileURLToPath(trimmed);
      return isAbsolute(fsPath) ? resolve(fsPath) : null;
    } catch {
      return null;
    }
  }

  if (/^antigravity-file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      let decodedPath = parsed.pathname;
      try {
        decodedPath = decodeURIComponent(parsed.pathname);
      } catch {
        // 保留原始 pathname 容错
      }
      if (!decodedPath || decodedPath.includes('\0')) {
        return null;
      }
      return isAbsolute(decodedPath) ? resolve(decodedPath) : null;
    } catch {
      return null;
    }
  }

  const expandHome = (p: string): string => {
    if (p === '~') return homedir();
    if (p.startsWith('~/')) return join(homedir(), p.slice(2));
    return p;
  };

  const expanded = expandHome(trimmed);
  if (!isAbsolute(expanded)) {
    return null;
  }
  const resolved = resolve(expanded);
  if (!existsSync(resolved) && /\\[ \t'"()&;]/.test(trimmed)) {
    const unescaped = expandHome(trimmed.replace(/\\([ \t'"()&;])/g, '$1'));
    if (isAbsolute(unescaped)) {
      const resolvedUnescaped = resolve(unescaped);
      if (existsSync(resolvedUnescaped)) {
        return resolvedUnescaped;
      }
    }
  }
  return resolved;
}

/** 暴露给宿主文件查看器注册的 HTML 扩展名清单（同时覆盖小写与大写） */
export const HTML_FILE_VIEWER_EXTENSIONS: string[] = ['.html', '.htm', '.HTML', '.HTM'];

/** 比较文件名是否相等（Unicode NFC 归一化 + 忽略大小写） */
export function isSameFilename(a: string, b: string): boolean {
  return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
}

/** 判断文件名是否为 HTML 文件 */
export function isHtmlFilename(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return ext === '.html' || ext === '.htm';
}

/** 将路径片段转换为统一的 POSIX 相对路径 */
export function toPosixRelativePath(rootDir: string, filePath: string): string {
  const rel = relative(rootDir, filePath);
  return sep === '/' ? rel : rel.split(sep).join('/');
}

/** 为根目录计算稳定的 12 位短挂载 ID */
export function computeMountId(realRoot: string): string {
  return createHash('sha256').update(realRoot).digest('hex').slice(0, 12);
}

/** 解码标题中常见的 HTML 实体 */
function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    });
}

const titleCache = new Map<string, { mtimeMs: number; size: number; title: string }>();

/** 从 HTML 文件前 8KB 快速提取 <title> 文本（带 mtimeMs+size 缓存），缺失时回退为文件名 */
export function extractHtmlTitle(
  filePath: string,
  meta?: { mtimeMs: number; size: number }
): string {
  const fallback = basename(filePath);
  let mtimeMs = meta?.mtimeMs;
  let size = meta?.size;
  if (mtimeMs === undefined || size === undefined) {
    try {
      const st = statSync(filePath);
      if (!st.isFile()) return fallback;
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      return fallback;
    }
  }

  const cached = titleCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.title;
  }

  let fd: number | null = null;
  let title = fallback;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(TITLE_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, TITLE_READ_BYTES, 0);
    if (bytesRead > 0) {
      const snippet = buf.subarray(0, bytesRead).toString('utf-8');
      const match = snippet.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
      if (match) {
        const cleaned = decodeHtmlEntities(match[1]).replace(/\s+/g, ' ').trim();
        if (cleaned) {
          title = cleaned;
        }
      }
    }
  } catch {
    title = fallback;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭句柄异常
      }
    }
  }

  if (titleCache.size >= MAX_TITLE_CACHE_ENTRIES) {
    const oldestKey = titleCache.keys().next().value;
    if (oldestKey !== undefined) {
      titleCache.delete(oldestKey);
    }
  }
  titleCache.set(filePath, { mtimeMs, size, title });
  return title;
}

/** 根据相对路径与绝对路径估算 HTML 展示优先级（越高越靠前） */
export function computeHtmlPriority(absPath: string): number {
  const norm = absPath.replace(/\\/g, '/').toLowerCase();
  if (norm.includes('/output/design/') || norm.endsWith('/output/design')) {
    return 100;
  }
  if (norm.includes('/output/qa-reports/') || norm.includes('/qa-reports/') || norm.includes('/qa-report/')) {
    return 90;
  }
  if (norm.includes('/design/')) {
    return 75;
  }
  if (norm.includes('preview') || norm.includes('report')) {
    return 60;
  }
  return 10;
}

export interface ScannedHtmlFile {
  path: string;
  root: string;
  relPath: string;
  name: string;
  dirGroup: string;
  title: string;
  size: number;
  mtimeMs: number;
  priority: number;
}

export interface ScanHtmlOptions {
  maxDepth?: number;
  maxResults?: number;
}

/** 构造单条 HTML 文件元数据 */
export function buildHtmlFileRecord(absFilePath: string, rootDir: string): ScannedHtmlFile | null {
  if (!isPathAllowed(absFilePath) || !isPathInsideRoot(absFilePath, rootDir)) {
    return null;
  }
  try {
    const st = statSync(absFilePath);
    if (!st.isFile()) {
      return null;
    }
    const relPath = toPosixRelativePath(rootDir, absFilePath);
    const slashIdx = relPath.lastIndexOf('/');
    const dirGroup = slashIdx > 0 ? relPath.slice(0, slashIdx) : '.';
    return {
      path: absFilePath,
      root: rootDir,
      relPath,
      name: basename(absFilePath),
      dirGroup,
      title: extractHtmlTitle(absFilePath, { mtimeMs: st.mtimeMs, size: st.size }),
      size: st.size,
      mtimeMs: st.mtimeMs,
      priority: computeHtmlPriority(absFilePath),
    };
  } catch {
    return null;
  }
}

interface IndexedHtmlFile {
  path: string;
  realPath: string;
  root: string;
  relPath: string;
  name: string;
  dirGroup: string;
  size: number;
  mtimeMs: number;
  priority: number;
}

interface HtmlIndexCacheEntry {
  createdAt: number;
  rootMtimeMs: number;
  maxDepth: number;
  files: IndexedHtmlFile[];
}

const MAX_HTML_INDEX_ROOTS = 16;
const MAX_BRAIN_CACHE_DIRS = 8;

const htmlIndexCache = new IndexCache<HtmlIndexCacheEntry>(40_000, entry => entry.files.length);
const warmingHtmlRoots = new Set<string>();

/** 清理指定根目录（或全部）的 HTML 索引缓存 */
export function invalidateHtmlIndex(rootDir?: string): void {
  if (!rootDir) {
    htmlIndexCache.clear();
    return;
  }
  const realRoot = resolveRealPathSafely(rootDir);
  htmlIndexCache.delete(realRoot);
}

/** 构造轻量 IndexedHtmlFile（不读取 <title>，留到排序截断后懒提取） */
function buildLightHtmlRecord(
  absFilePath: string,
  realFilePath: string,
  rootDir: string,
  relPath: string,
  st: { size: number; mtimeMs: number }
): IndexedHtmlFile {
  const slashIdx = relPath.lastIndexOf('/');
  return {
    path: absFilePath,
    realPath: realFilePath,
    root: rootDir,
    relPath,
    name: basename(absFilePath),
    dirGroup: slashIdx > 0 ? relPath.slice(0, slashIdx) : '.',
    size: st.size,
    mtimeMs: st.mtimeMs,
    priority: computeHtmlPriority(absFilePath),
  };
}

/** 高速同步构建并缓存单个根目录的轻量 HTML 索引（校验 TTL 与根目录 mtimeMs） */
function getHtmlDirectoryIndex(rootDir: string, maxDepth: number): IndexedHtmlFile[] {
  const realRoot = resolveRealPathSafely(rootDir);
  let rootMtimeMs = 0;
  try {
    rootMtimeMs = statSync(realRoot).mtimeMs;
  } catch {
    return [];
  }

  const cached = htmlIndexCache.get(realRoot);
  if (
    cached &&
    Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS &&
    cached.rootMtimeMs === rootMtimeMs &&
    cached.maxDepth >= maxDepth
  ) {
    // 复用缓存时重映射 root/path 以保留调用方原始前缀
    if (cached.files.length > 0 && cached.files[0].root !== rootDir) {
      return cached.files.map((item) => ({
        ...item,
        root: rootDir,
        path: join(rootDir, ...item.relPath.split('/')),
      }));
    }
    return cached.files;
  }

  const files: IndexedHtmlFile[] = [];
  const seenFiles = new Set<string>();
  const visitedSymlinkDirs = new Set<string>([realRoot]);
  const scan = new DirectoryScan();

  const walk = (dirPath: string, relPrefix: string, depth: number): void => {
    if (depth > maxDepth || files.length >= MAX_COLLECT_CANDIDATES) {
      return;
    }
    for (const entry of scan.read(dirPath)) {
      if (files.length >= MAX_COLLECT_CANDIDATES) {
        break;
      }
      const entryPath = join(dirPath, entry.name);
      const entryRelPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
            continue;
          }
          const st = statSync(realEntry);
          if (st.isDirectory()) {
            if (!IGNORED_DIR_NAMES.has(entry.name) && !visitedSymlinkDirs.has(realEntry)) {
              visitedSymlinkDirs.add(realEntry);
              walk(realEntry, entryRelPath, depth + 1);
            }
          } else if (st.isFile() && isHtmlFilename(entry.name) && !seenFiles.has(realEntry)) {
            seenFiles.add(realEntry);
            files.push(buildLightHtmlRecord(entryPath, realEntry, rootDir, entryRelPath, st));
          }
        } catch {
          continue;
        }
        continue;
      }

      if (!isPathAllowedFast(entryPath)) {
        continue;
      }

      if (entry.isDirectory()) {
        if (!IGNORED_DIR_NAMES.has(entry.name)) {
          walk(entryPath, entryRelPath, depth + 1);
        }
      } else if (entry.isFile() && isHtmlFilename(entry.name)) {
        try {
          const st = statSync(entryPath);
          const realFile = join(realRoot, ...entryRelPath.split('/'));
          if (!seenFiles.has(realFile)) {
            seenFiles.add(realFile);
            files.push(buildLightHtmlRecord(entryPath, realFile, rootDir, entryRelPath, st));
          }
        } catch {
          // 忽略无法读取的文件
        }
      }
    }
  };

  walk(rootDir, '', 0);
  setBoundedMapEntry(
    htmlIndexCache,
    realRoot,
    {
      createdAt: Date.now(),
      rootMtimeMs,
      maxDepth,
      files,
    },
    MAX_HTML_INDEX_ROOTS
  );
  return files;
}

/** 异步分片静默预热根目录 HTML 索引（每 16 个目录让出事件循环，防并发重复预热） */
export async function warmHtmlIndexAsync(rootDir: string, maxDepth = MAX_SCAN_DEPTH): Promise<void> {
  const absRoot = resolveInputPath(rootDir) ?? (isAbsolute(rootDir) ? resolve(rootDir) : null);
  if (!absRoot || !isPathAllowed(absRoot) || !existsSync(absRoot) || isOverlyBroadMountRoot(absRoot)) {
    return;
  }
  const realRoot = resolveRealPathSafely(absRoot);
  let rootMtimeMs = 0;
  try {
    const st = await statAsync(realRoot);
    if (!st.isDirectory()) return;
    rootMtimeMs = st.mtimeMs;
  } catch {
    return;
  }

  const cached = htmlIndexCache.get(realRoot);
  if (
    cached &&
    Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS &&
    cached.rootMtimeMs === rootMtimeMs &&
    cached.maxDepth >= maxDepth
  ) {
    return;
  }
  if (warmingHtmlRoots.has(realRoot)) {
    return;
  }

  warmingHtmlRoots.add(realRoot);
  try {
    const files: IndexedHtmlFile[] = [];
    const seenFiles = new Set<string>();
    const visitedSymlinkDirs = new Set<string>([realRoot]);
    const scan = new DirectoryScan();
    const queue: Array<{ dirPath: string; relPrefix: string; depth: number }> = [
      { dirPath: absRoot, relPrefix: '', depth: 0 },
    ];
    let processedDirs = 0;

    let cursor = 0;
    while (!scan.exhausted && cursor < queue.length && files.length < MAX_COLLECT_CANDIDATES) {
      const current = queue[cursor++];
      if (cursor >= 2048 && cursor * 2 >= queue.length) {
        queue.splice(0, cursor);
        cursor = 0;
      }
      if (current.depth > maxDepth) {
        continue;
      }
      for await (const entry of scan.readAsync(current.dirPath)) {
        if (files.length >= MAX_COLLECT_CANDIDATES) break;
        const entryPath = join(current.dirPath, entry.name);
        const entryRelPath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;

        if (entry.isSymbolicLink()) {
          try {
            const realEntry = await realpathAsync(entryPath);
            if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
              continue;
            }
            const st = await statAsync(realEntry);
            if (st.isDirectory()) {
              if (!IGNORED_DIR_NAMES.has(entry.name) && !visitedSymlinkDirs.has(realEntry)) {
                visitedSymlinkDirs.add(realEntry);
                queue.push({ dirPath: realEntry, relPrefix: entryRelPath, depth: current.depth + 1 });
              }
            } else if (st.isFile() && isHtmlFilename(entry.name) && !seenFiles.has(realEntry)) {
              seenFiles.add(realEntry);
              files.push(buildLightHtmlRecord(entryPath, realEntry, absRoot, entryRelPath, st));
            }
          } catch {
            continue;
          }
          continue;
        }

        if (!isPathAllowedFast(entryPath)) {
          continue;
        }

        if (entry.isDirectory()) {
          if (!IGNORED_DIR_NAMES.has(entry.name)) {
            queue.push({ dirPath: entryPath, relPrefix: entryRelPath, depth: current.depth + 1 });
          }
        } else if (entry.isFile() && isHtmlFilename(entry.name)) {
          try {
            const st = await statAsync(entryPath);
            const realFile = join(realRoot, ...entryRelPath.split('/'));
            if (!seenFiles.has(realFile)) {
              seenFiles.add(realFile);
              files.push(buildLightHtmlRecord(entryPath, realFile, absRoot, entryRelPath, st));
            }
          } catch {
            // 忽略异常文件
          }
        }
      }

      processedDirs += 1;
      if (processedDirs % 16 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    setBoundedMapEntry(
      htmlIndexCache,
      realRoot,
      {
        createdAt: Date.now(),
        rootMtimeMs,
        maxDepth,
        files,
      },
      MAX_HTML_INDEX_ROOTS
    );
  } catch (err) {
    console.error('[local-html-preview] 异步预热 HTML 索引失败:', err);
  } finally {
    warmingHtmlRoots.delete(realRoot);
  }
}

/**
 * 扫描多个目录或单文件入口下的 HTML 文件，先按轻量元数据排序截断，再仅对最终返回项懒提取 <title>
 */
export function scanHtmlFiles(rawInputs: string[], options: ScanHtmlOptions = {}): ScannedHtmlFile[] {
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;
  const maxResults = options.maxResults ?? MAX_RESULT_FILES;
  const byRealPath = new Map<string, IndexedHtmlFile>();

  for (const rawInput of rawInputs) {
    if (byRealPath.size >= MAX_COLLECT_CANDIDATES) {
      break;
    }
    const resolved = resolveInputPath(rawInput) ?? (isAbsolute(rawInput) ? resolve(rawInput) : null);
    if (!resolved || !isPathAllowed(resolved) || !existsSync(resolved)) {
      continue;
    }
    try {
      const st = lstatSync(resolved);
      const realSt = st.isSymbolicLink() ? statSync(resolved) : st;
      if (realSt.isDirectory()) {
        const indexed = getHtmlDirectoryIndex(resolved, maxDepth);
        for (const item of indexed) {
          if (byRealPath.size >= MAX_COLLECT_CANDIDATES) break;
          if (!byRealPath.has(item.realPath)) {
            byRealPath.set(item.realPath, item);
          }
        }
      } else if (realSt.isFile() && isHtmlFilename(resolved)) {
        const realFile = resolveRealPathSafely(resolved);
        if (!byRealPath.has(realFile)) {
          byRealPath.set(
            realFile,
            buildLightHtmlRecord(resolved, realFile, dirname(resolved), basename(resolved), realSt)
          );
        }
      }
    } catch {
      // 忽略无权访问或失效的入口路径
    }
  }

  return [...byRealPath.values()]
    .sort((a, b) => {
      if (b.priority !== a.priority) {
        return b.priority - a.priority;
      }
      if (b.mtimeMs !== a.mtimeMs) {
        return b.mtimeMs - a.mtimeMs;
      }
      return a.relPath.localeCompare(b.relPath);
    })
    .slice(0, maxResults)
    .map((item) => ({
      path: item.path,
      root: item.root,
      relPath: item.relPath,
      name: item.name,
      dirGroup: item.dirGroup,
      title: extractHtmlTitle(item.path, { mtimeMs: item.mtimeMs, size: item.size }),
      size: item.size,
      mtimeMs: item.mtimeMs,
      priority: item.priority,
    }));
}

/** 校验指定本地文件是否存在、允许访问且大小与 SHA-256 指纹完全匹配 */
export function verifyFileContentMatches(filePath: string, targetSize: number, targetHash: string): Buffer | null {
  if (!isPathAllowed(filePath) || !existsSync(filePath)) {
    return null;
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size !== targetSize) {
      return null;
    }
    const buf = readFileSync(filePath);
    if (buf.byteLength !== targetSize) {
      return null;
    }
    const digest = createHash('sha256').update(buf).digest('hex');
    return digest === targetHash ? buf : null;
  } catch {
    return null;
  }
}

export interface PreviewFingerprint {
  exists: boolean;
  mtimeMs: number;
  fingerprint: string;
}

/** 常用静态资源子目录名，热刷新时一并纳入变更探测 */
const WATCH_SUBDIRS = ['images', 'img', 'screenshots', 'qa-shots', 'assets', 'css', 'js', 'media', 'static'];

/**
 * 计算 HTML 文件及其同目录和常用资源子目录的变更指纹，用于前端热刷新判定
 */
const previewCache = new Map<string, { signature: string; expires: number; result: PreviewFingerprint }>();
export function computePreviewFingerprint(htmlPath: string): PreviewFingerprint {
  if (!isPathAllowed(htmlPath)) {
    return { exists: false, mtimeMs: 0, fingerprint: 'forbidden' };
  }
  try {
    const st = statSync(htmlPath);
    if (!st.isFile()) {
      return { exists: false, mtimeMs: 0, fingerprint: 'missing' };
    }

    let maxMtime = st.mtimeMs;
    let fileCount = 1;
    let totalSize = st.size;

    const parentDir = dirname(htmlPath);
    const dirs = [parentDir, ...WATCH_SUBDIRS.map(sub => join(parentDir, sub))];
    const signature = [st.ino, st.mtimeMs, st.ctimeMs, st.size, ...dirs.map(dir => {
      try {
        const meta = statSync(dir, { bigint: true, throwIfNoEntry: false });
        return meta ? [meta.ino, meta.mtimeNs, meta.ctimeNs, meta.size].join('/') : '';
      } catch {
        return '';
      }
    })].join(':');
    const cached = previewCache.get(htmlPath);
    // 原地改写资源未必改变目录时间，定期复核文件元数据。
    if (cached?.signature === signature && Date.now() < cached.expires) return cached.result;
    const collectDir = (dir: string, limit: number): void => {
      let checked = 0;
      try {
        const entries = new DirectoryScan().read(dir);
        for (const entry of entries) {
          if (checked >= limit) {
            break;
          }
          if (entry.isFile() || entry.isSymbolicLink()) {
            const p = join(dir, entry.name);
            if (!isPathAllowed(p)) {
              continue;
            }
            try {
              const est = statSync(p);
              if (est.isFile()) {
                fileCount += 1;
                totalSize += est.size;
                if (est.mtimeMs > maxMtime) {
                  maxMtime = est.mtimeMs;
                }
                checked += 1;
              }
            } catch {
              // 忽略单个损坏或无权读取的子项
            }
          }
        }
      } catch {
        // 忽略目录列举失败
      }
    };

    collectDir(parentDir, MAX_FINGERPRINT_SUBFILES);
    for (const sub of WATCH_SUBDIRS) {
      const subPath = join(parentDir, sub);
      if (existsSync(subPath)) {
        collectDir(subPath, MAX_FINGERPRINT_SUBFILES);
      }
    }

    const result = {
      exists: true,
      mtimeMs: st.mtimeMs,
      fingerprint: `${fileCount}:${maxMtime}:${totalSize}:${st.mtimeMs}:${st.ctimeMs}`,
    };
    setBoundedMapEntry(previewCache, htmlPath, { signature, expires: Date.now() + 10000, result }, 128);
    return result;
  } catch {
    return { exists: false, mtimeMs: 0, fingerprint: 'missing' };
  }
}

const brainConvDirsCache = new Map<
  string,
  { createdAt: number; brainMtimeMs: number; dirs: Array<{ path: string; mtimeMs: number }> }
>();

/** 缓存获取按 mtime 降序排列的 brain 一级会话目录列表（30s TTL + mtimeMs 校验） */
function getSortedBrainConvDirs(absBrainDir: string): Array<{ path: string; mtimeMs: number }> {
  let brainMtimeMs = 0;
  try {
    const st = statSync(absBrainDir);
    if (!st.isDirectory()) return [];
    brainMtimeMs = st.mtimeMs;
  } catch {
    return [];
  }

  const cached = brainConvDirsCache.get(absBrainDir);
  if (
    cached &&
    Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS &&
    cached.brainMtimeMs === brainMtimeMs
  ) {
    return cached.dirs;
  }

  let topEntries;
  try {
    topEntries = readdirSync(absBrainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const convDirs: Array<{ path: string; mtimeMs: number }> = [];
  for (const entry of topEntries) {
    if (IGNORED_DIR_NAMES.has(entry.name)) {
      continue;
    }
    const convPath = join(absBrainDir, entry.name);
    if (!isPathAllowedFast(convPath)) {
      continue;
    }
    try {
      if (entry.isSymbolicLink()) {
        if (!isPathAllowed(convPath) || !isPathInsideRoot(convPath, absBrainDir)) {
          continue;
        }
        const st = statSync(convPath);
        if (st.isDirectory()) {
          convDirs.push({ path: convPath, mtimeMs: st.mtimeMs });
        }
      } else if (entry.isDirectory()) {
        const st = statSync(convPath);
        convDirs.push({ path: convPath, mtimeMs: st.mtimeMs });
      }
    } catch {
      // 忽略无法访问的一级会话目录
    }
  }

  convDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  setBoundedMapEntry(
    brainConvDirsCache,
    absBrainDir,
    {
      createdAt: Date.now(),
      brainMtimeMs,
      dirs: convDirs,
    },
    MAX_BRAIN_CACHE_DIRS
  );
  return convDirs;
}

/**
 * 在 Antigravity 对话产物目录（brain）中按文件名与可选字节大小快速查找候选 HTML 文件。
 * 一级会话目录按 mtime 降序排列（30s TTL 缓存），并优先直查每个会话的 .user_uploaded 目录。
 */
export function findHtmlCandidatesInBrainDir(
  brainDir: string,
  targetName: string,
  targetSize?: number,
  maxDepth = 5
): string[] {
  const MAX_HITS = 200;
  if (!brainDir || !targetName || (targetSize !== undefined && targetSize < 0)) {
    return [];
  }
  const hasTargetSize = typeof targetSize === 'number' && Number.isFinite(targetSize) && targetSize >= 0;
  const isIgnoredInBrain = (dirName: string): boolean =>
    dirName !== '.user_uploaded' && IGNORED_DIR_NAMES.has(dirName);

  const absBrainDir = resolve(brainDir);
  if (!isPathAllowed(absBrainDir) || !existsSync(absBrainDir)) {
    return [];
  }

  const convDirs = getSortedBrainConvDirs(absBrainDir);
  const hits: string[] = [];
  const seenFiles = new Set<string>();
  const visitedSymlinkDirs = new Set<string>();

  const pushMatchedFile = (filePath: string): void => {
    if (hits.length >= MAX_HITS || !isPathAllowedFast(filePath)) {
      return;
    }
    try {
      const st = statSync(filePath);
      if (!st.isFile() || (hasTargetSize && st.size !== targetSize)) {
        return;
      }
      const realFile = resolveRealPathSafely(filePath);
      if (!seenFiles.has(realFile)) {
        seenFiles.add(realFile);
        hits.push(filePath);
      }
    } catch {
      // 忽略无法 stat 的文件
    }
  };

  const walkConvDir = (dirPath: string, convRoot: string, depth: number): void => {
    if (depth > maxDepth || hits.length >= MAX_HITS) {
      return;
    }

    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (hits.length >= MAX_HITS) {
        break;
      }
      const entryPath = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, convRoot)) {
            continue;
          }
          const st = statSync(realEntry);
          if (st.isDirectory()) {
            if (!isIgnoredInBrain(entry.name) && !visitedSymlinkDirs.has(realEntry)) {
              visitedSymlinkDirs.add(realEntry);
              walkConvDir(realEntry, convRoot, depth + 1);
            }
          } else if (st.isFile() && isSameFilename(entry.name, targetName)) {
            pushMatchedFile(entryPath);
          }
        } catch {
          // 忽略损坏的符号链接
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (!isIgnoredInBrain(entry.name)) {
          walkConvDir(entryPath, convRoot, depth + 1);
        }
      } else if (entry.isFile() && isSameFilename(entry.name, targetName)) {
        pushMatchedFile(entryPath);
      }
    }
  };

  for (const conv of convDirs) {
    if (hits.length >= MAX_HITS) {
      break;
    }
    // 优先直查该会话的 .user_uploaded 目录（读取目录项以保留磁盘真实大小写文件名）
    const uploadedDir = join(conv.path, '.user_uploaded');
    if (existsSync(uploadedDir)) {
      try {
        for (const entry of readdirSync(uploadedDir, { withFileTypes: true })) {
          if (entry.isFile() && isSameFilename(entry.name, targetName)) {
            pushMatchedFile(join(uploadedDir, entry.name));
          }
        }
      } catch {
        // 忽略无权访问的 .user_uploaded 目录
      }
    }
    walkConvDir(conv.path, conv.path, 0);
  }

  return hits;
}

/** 通过 macOS Spotlight (mdfind) 按纯文件名（可选精确字节数）快速查找本地同名 HTML 文件 */
export async function findHtmlCandidatesViaSpotlight(
  targetName: string,
  targetSize?: number
): Promise<string[]> {
  if (
    process.platform !== 'darwin' ||
    !targetName ||
    targetName.includes('/') ||
    targetName.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(targetName) ||
    !isHtmlFilename(targetName)
  ) {
    return [];
  }
  const escaped = targetName.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const query = `kMDItemFSName == "${escaped}"c`;
  try {
    const { stdout } = await execFileAsync('mdfind', [query], {
      encoding: 'utf-8',
      timeout: 3000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const seen = new Set<string>();
    const matches: Array<{ path: string; mtimeMs: number }> = [];
    for (const rawLine of stdout.split('\n')) {
      const candidate = rawLine.trim();
      if (!candidate || !isHtmlFilename(candidate) || !isPathAllowed(candidate)) {
        continue;
      }
      if (!isSameFilename(basename(candidate), targetName)) {
        continue;
      }
      try {
        if (!existsSync(candidate)) {
          continue;
        }
        const st = statSync(candidate);
        if (!st.isFile()) {
          continue;
        }
        if (typeof targetSize === 'number' && targetSize >= 0 && st.size !== targetSize) {
          continue;
        }
        const realKey = resolveRealPathSafely(candidate);
        if (seen.has(realKey)) {
          continue;
        }
        seen.add(realKey);
        matches.push({ path: candidate, mtimeMs: st.mtimeMs });
      } catch {
        // 忽略无权限或瞬态消失的候选文件
      }
    }
    matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return matches.map((item) => item.path);
  } catch {
    return [];
  }
}

/** 构造安全的 UTF-8 源码读取结果 */
export function readHtmlSourceSafely(
  filePath: string,
  maxBytes = 2 * 1024 * 1024
): { content: string; size: number; mtimeMs: number; truncated: boolean } | null {
  if (!isPathAllowed(filePath)) {
    return null;
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return null;
    }
    if (st.size <= maxBytes) {
      return {
        content: readFileSync(filePath, 'utf-8'),
        size: st.size,
        mtimeMs: st.mtimeMs,
        truncated: false,
      };
    }
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
      return {
        content: buf.subarray(0, bytesRead).toString('utf-8'),
        size: st.size,
        mtimeMs: st.mtimeMs,
        truncated: true,
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
