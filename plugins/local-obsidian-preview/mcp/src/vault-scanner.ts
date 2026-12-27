import { IndexCache } from '../../../../shared/collections';
import { DirectoryScan } from '../../../../shared/directory-scan';
import { lookupByName } from '../../../../shared/reverse-index';
/**
 * Obsidian Vault 识别、安全路径边界校验、高速懒加载目录树、全库搜索、WikiLink/附件解析与多层文件反查模块
 * - 严禁向 stdout 输出日志，统一使用 console.error（stderr）
 * - 热循环消除冗余 realpathSync：普通 dirent 仅用纯字符串前缀校验，symlink 才调 realpathSync
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setBoundedMapEntry } from '../../../../shared/lifecycle-guard';
import type {
  FileKind,
  ListDirResult,
  MarkdownDocRecord,
  ResolvedLinkResult,
  SearchFilesResult,
  TreeScope,
  VaultTreeNode,
} from './types';

const execFileAsync = promisify(execFile);

/** 支持的 Markdown 扩展名（小写） */
export const MARKDOWN_EXT_SET = new Set<string>(['.md', '.markdown']);

const IMAGE_EXT_SET = new Set<string>([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.avif',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
  '.ico',
  '.svg',
]);

const VIDEO_EXT_SET = new Set<string>([
  '.mp4',
  '.mov',
  '.m4v',
  '.webm',
  '.mkv',
  '.ogv',
]);

const AUDIO_EXT_SET = new Set<string>([
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.flac',
  '.ogg',
  '.opus',
]);

const HTML_EXT_SET = new Set<string>(['.html', '.htm']);

const CODE_EXT_SET = new Set<string>([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.kts',
  '.swift',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.sh',
  '.zsh',
  '.bash',
  '.sql',
  '.css',
  '.scss',
  '.less',
  '.vue',
  '.svelte',
  '.astro',
  '.lua',
  '.r',
  '.dart',
  '.scala',
]);

const TEXT_EXT_SET = new Set<string>([
  '.txt',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.conf',
  '.cfg',
  '.env',
  '.csv',
  '.tsv',
  '.xml',
  '.log',
  '.srt',
  '.vtt',
  '.ass',
]);

/** 支持的静态附件扩展名（图片/音视频/PDF） */
export const ASSET_EXT_SET = new Set<string>([
  ...IMAGE_EXT_SET,
  ...VIDEO_EXT_SET,
  ...AUDIO_EXT_SET,
  '.pdf',
]);

/** 扫描 Vault 目录树时默认跳过的噪声目录与系统目录 */
export const IGNORED_DIR_NAMES = new Set<string>([
  '.git',
  'node_modules',
  '.obsidian',
  '__pycache__',
  '.build',
  'DerivedData',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  'target',
  '.stversions',
  '.stfolder',
  '.trash',
  '.cache',
  'local_cache',
  '.specstory',
  '.system_generated',
  '.user_uploaded',
  'browser_sandbox',
  'tempmediaStorage',
]);

/** 扫描时默认忽略的噪声文件名 */
export const IGNORED_FILE_NAMES = new Set<string>([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
]);

const MAX_SCAN_DEPTH = 7;
const MAX_INDEX_DEPTH = 12;
const MAX_TREE_NODES = 3000;
const MAX_MARKDOWN_INDEX_FILES = 30_000;
const MAX_ALL_INDEX_FILES = 50_000;
const MAX_DIR_ENTRIES = 1500;
const MAX_HASH_FULL_BYTES = 4 * 1024 * 1024;
const HASH_EDGE_SAMPLE_BYTES = 64 * 1024;
const TITLE_PROBE_BYTES = 16 * 1024;
const MAX_VAULT_SEARCH_DEPTH = 10;
const INDEX_CACHE_TTL_MS = 30_000;

const zhCollator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

/** 根据文件名/路径归类 FileKind */
export function classifyFileKind(filePath: string): FileKind {
  const ext = extname(filePath).toLowerCase();
  if (MARKDOWN_EXT_SET.has(ext)) return 'markdown';
  if (IMAGE_EXT_SET.has(ext)) return 'image';
  if (VIDEO_EXT_SET.has(ext)) return 'video';
  if (AUDIO_EXT_SET.has(ext)) return 'audio';
  if (HTML_EXT_SET.has(ext)) return 'html';
  if (ext === '.pdf') return 'pdf';
  if (CODE_EXT_SET.has(ext)) return 'code';
  if (TEXT_EXT_SET.has(ext)) return 'text';
  return 'other';
}

/** 判断文件类型是否匹配目录筛选模式 */
export function matchesTreeScope(kind: FileKind, scope: TreeScope = 'all'): boolean {
  if (scope === 'markdown') return kind === 'markdown';
  if (scope === 'media') {
    return kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf';
  }
  return true;
}

/** 禁止读取与暴露的系统敏感路径列表 */
function collectBlockedPaths(): string[] {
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
  const result = new Set<string>();
  for (const item of candidates) {
    const resolved = resolve(item);
    result.add(resolved);
    try {
      if (existsSync(resolved)) {
        result.add(realpathSync(resolved));
      }
    } catch {
      // 忽略无法访问的敏感路径
    }
  }
  return [...result];
}

const BLOCKED_PATHS = collectBlockedPaths();

/** 对可能尚未完全存在的路径逐层向上消解符号链接 */
export function resolveRealPathSafely(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    if (existsSync(resolved)) {
      return realpathSync(resolved);
    }
  } catch {
    // 坏链或无权限时继续回溯父级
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
      // 忽略当前层级异常
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    missingParts.push(basename(cursor));
    cursor = parent;
  }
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

/** 校验路径是否处于允许访问的安全范围内（含符号链接穿透防护） */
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

/** 判断目录是否为过宽的系统或用户顶层目录（禁止自动选为 Vault 挂载根） */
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

/** 剥离成对首尾引号 */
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

/** 将普通路径、~ 路径、file:// 或 antigravity-file:// URI 规范化为本地绝对路径 */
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
      const decodedPath = decodeURIComponent(parsed.pathname);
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

/** 判断文件名是否为 Markdown 文件 */
export function isMarkdownFilename(filePath: string): boolean {
  return MARKDOWN_EXT_SET.has(extname(filePath).toLowerCase());
}

/** 判断文件名是否为常见静态附件 */
export function isAssetFilename(filePath: string): boolean {
  return ASSET_EXT_SET.has(extname(filePath).toLowerCase());
}

/** 比较文件名是否相等（Unicode NFC 归一化 + 忽略大小写） */
export function isSameFilename(a: string, b: string): boolean {
  return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
}

/** 统一转换为正斜杠相对路径（双方先 realpath 规范化，防止 macOS /var 与 /private/var 错位） */
export function toPosixRelativePath(rootDir: string, targetPath: string): string {
  const realRoot = resolveRealPathSafely(rootDir);
  const realTarget = resolveRealPathSafely(targetPath);
  const rel = relative(realRoot, realTarget);
  return sep === '/' ? rel : rel.split(sep).join('/');
}

/** 去除 Markdown 扩展名 */
export function stripMarkdownExt(nameOrPath: string): string {
  return nameOrPath.replace(/\.(md|markdown)$/i, '');
}

/** 为根目录计算稳定的 12 位短挂载 ID */
export function computeMountId(realRoot: string): string {
  return createHash('sha256').update(realRoot).digest('hex').slice(0, 12);
}

/** 构造 Obsidian 深链（obsidian://open?vault=<name>&file=<relPath>） */
export function buildObsidianUri(vaultRoot: string, absFilePath: string): string {
  const absRoot = resolve(vaultRoot);
  const absFile = resolve(absFilePath);
  const vaultName = basename(absRoot);
  const relPath = isPathInsideRoot(absFile, absRoot)
    ? toPosixRelativePath(absRoot, absFile)
    : basename(absFile);
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(relPath)}`;
}

/** 检测路径所属的 Obsidian Vault 或工作区根目录 */
export interface DetectedVault {
  vaultRoot: string;
  vaultName: string;
  hasObsidianConfig: boolean;
}

/**
 * 向上查找 `.obsidian` 目录以识别 Obsidian Vault；
 * 若未找到则优先回退到包含该路径的最合适已知工作区 root，其次 `.git` 根，最后文件父目录。
 */
export function detectVaultRoot(
  absFileOrDir: string,
  knownRoots: string[] = [],
  brainDir?: string
): DetectedVault {
  const absTarget = resolve(absFileOrDir);
  let startDir = absTarget;
  try {
    if (existsSync(absTarget) && !statSync(absTarget).isDirectory()) {
      startDir = dirname(absTarget);
    } else if (!extname(absTarget)) {
      startDir = absTarget;
    } else {
      startDir = dirname(absTarget);
    }
  } catch {
    startDir = dirname(absTarget);
  }

  const realBrain = brainDir ? resolveRealPathSafely(brainDir) : '';
  const inBrain = Boolean(realBrain && isPathInsideRoot(startDir, realBrain));

  const canStepInto = (dir: string): boolean => {
    if (!isPathAllowed(dir) || isOverlyBroadMountRoot(dir)) {
      return false;
    }
    if (realBrain && resolveRealPathSafely(dir) === realBrain) {
      return false;
    }
    return true;
  };

  // 1. 优先向上查找 .obsidian 目录
  let cursor = startDir;
  for (let depth = 0; depth < MAX_VAULT_SEARCH_DEPTH; depth += 1) {
    if (!canStepInto(cursor)) {
      break;
    }
    const obsidianDir = join(cursor, '.obsidian');
    try {
      if (existsSync(obsidianDir) && statSync(obsidianDir).isDirectory()) {
        return {
          vaultRoot: cursor,
          vaultName: basename(cursor) || cursor,
          hasObsidianConfig: true,
        };
      }
    } catch {
      // 忽略权限异常
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  // 2. 若在 brain 目录内，最多上提到单个 <convId> 目录
  if (inBrain && realBrain) {
    const rel = relative(realBrain, resolveRealPathSafely(absTarget));
    const firstSeg = rel.split(sep).find((s) => s.length > 0 && s !== '..');
    if (firstSeg) {
      const convRoot = join(resolve(brainDir!), firstSeg);
      if (existsSync(convRoot) && isPathInsideRoot(absTarget, convRoot)) {
        return {
          vaultRoot: convRoot,
          vaultName: basename(convRoot) || convRoot,
          hasObsidianConfig: false,
        };
      }
    }
    return {
      vaultRoot: startDir,
      vaultName: basename(startDir) || startDir,
      hasObsidianConfig: false,
    };
  }

  // 3. 匹配已知工作区根目录（优先最外层项目根，确保 ../ 相对资源可访问）
  const matchedKnownRoots: Array<{ path: string; realLen: number }> = [];
  for (const rawRoot of knownRoots) {
    const absRoot = resolve(rawRoot);
    if (!canStepInto(absRoot) || !existsSync(absRoot)) {
      continue;
    }
    try {
      if (!statSync(absRoot).isDirectory()) {
        continue;
      }
      if (isPathInsideRoot(absTarget, absRoot)) {
        matchedKnownRoots.push({ path: absRoot, realLen: resolveRealPathSafely(absRoot).length });
      }
    } catch {
      // 忽略异常目录
    }
  }
  if (matchedKnownRoots.length > 0) {
    matchedKnownRoots.sort((a, b) => a.realLen - b.realLen);
    const chosen = matchedKnownRoots[0].path;
    return {
      vaultRoot: chosen,
      vaultName: basename(chosen) || chosen,
      hasObsidianConfig: false,
    };
  }

  // 4. 向上探测最近的 .git 仓库根
  cursor = startDir;
  for (let depth = 0; depth < 8; depth += 1) {
    if (!canStepInto(cursor)) {
      break;
    }
    if (existsSync(join(cursor, '.git'))) {
      return {
        vaultRoot: cursor,
        vaultName: basename(cursor) || cursor,
        hasObsidianConfig: false,
      };
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  // 5. 降级为所在目录本身
  return {
    vaultRoot: startDir,
    vaultName: basename(startDir) || startDir,
    hasObsidianConfig: false,
  };
}

/** 计算文件 fingerprint（mtimeMs + size + sha256 前 16 位） */
export interface DocumentFingerprintResult {
  exists: boolean;
  size: number;
  mtimeMs: number;
  fingerprint: string;
}

const fingerprints = new Map<string, { key: string; result: DocumentFingerprintResult }>();
export function computeDocumentFingerprint(absFilePath: string): DocumentFingerprintResult {
  if (!isPathAllowed(absFilePath)) {
    return { exists: false, size: 0, mtimeMs: 0, fingerprint: 'forbidden' };
  }
  try {
    const st = statSync(absFilePath);
    if (!st.isFile()) {
      return { exists: false, size: 0, mtimeMs: 0, fingerprint: 'missing' };
    }
    const key = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(':');
    const cached = fingerprints.get(absFilePath);
    if (cached?.key === key) return cached.result;
    const hash = createHash('sha256');
    if (st.size <= MAX_HASH_FULL_BYTES) {
      hash.update(readFileSync(absFilePath));
    } else {
      const fd = openSync(absFilePath, 'r');
      try {
        const headBuf = Buffer.allocUnsafe(Math.min(HASH_EDGE_SAMPLE_BYTES, st.size));
        const headRead = readSync(fd, headBuf, 0, headBuf.byteLength, 0);
        hash.update(headBuf.subarray(0, headRead));
        const tailStart = Math.max(0, st.size - HASH_EDGE_SAMPLE_BYTES);
        const tailBuf = Buffer.allocUnsafe(st.size - tailStart);
        const tailRead = readSync(fd, tailBuf, 0, tailBuf.byteLength, tailStart);
        hash.update(tailBuf.subarray(0, tailRead));
        hash.update(`:${st.size}:${Math.round(st.mtimeMs)}`);
      } finally {
        closeSync(fd);
      }
    }
    const shortHash = hash.digest('hex').slice(0, 16);
    const result = {
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      fingerprint: `${Math.round(st.mtimeMs)}:${st.size}:${shortHash}`,
    };
    setBoundedMapEntry(fingerprints, absFilePath, { key, result }, 256);
    return result;
  } catch {
    return { exists: false, size: 0, mtimeMs: 0, fingerprint: 'missing' };
  }
}

/** 从 Markdown 内容前段快速提取标题（优先 frontmatter.title，其次首个 H1，否则去扩展名文件名） */
export function extractDocumentTitle(absFilePath: string, content?: string): string {
  const fallback = stripMarkdownExt(basename(absFilePath));
  let snippet = '';
  if (typeof content === 'string') {
    snippet = content.slice(0, TITLE_PROBE_BYTES);
  } else if (isPathAllowed(absFilePath)) {
    try {
      const fd = openSync(absFilePath, 'r');
      try {
        const buf = Buffer.allocUnsafe(TITLE_PROBE_BYTES);
        const read = readSync(fd, buf, 0, TITLE_PROBE_BYTES, 0);
        snippet = buf.subarray(0, read).toString('utf-8');
      } finally {
        closeSync(fd);
      }
    } catch {
      return fallback;
    }
  }

  let body = snippet;
  const fmMatch = snippet.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const fmRaw = fmMatch[1];
    const titleMatch = fmRaw.match(/^title\s*:\s*(.+)$/m);
    if (titleMatch) {
      const rawTitle = stripOuterQuotes(titleMatch[1].trim());
      if (rawTitle) {
        return rawTitle;
      }
    }
    body = snippet.slice(fmMatch[0].length);
  }

  let inFence = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const h1Match = rawLine.match(/^#\s+(.+?)\s*#*$/);
    if (h1Match) {
      const text = h1Match[1].trim();
      if (text) {
        return text;
      }
    }
  }

  return fallback;
}

/** 构造 MarkdownDocRecord */
export function buildMarkdownDocRecord(
  absFilePath: string,
  vaultRoot: string,
  content?: string
): MarkdownDocRecord | null {
  const absFile = resolve(absFilePath);
  const absRoot = resolve(vaultRoot);
  if (!isPathAllowed(absFile) || !existsSync(absFile)) {
    return null;
  }
  const fp = computeDocumentFingerprint(absFile);
  if (!fp.exists) {
    return null;
  }
  const relPath = isPathInsideRoot(absFile, absRoot)
    ? toPosixRelativePath(absRoot, absFile)
    : basename(absFile);
  return {
    path: absFile,
    relPath,
    vaultRoot: absRoot,
    vaultName: basename(absRoot) || absRoot,
    name: basename(absFile),
    title: extractDocumentTitle(absFile, content),
    size: fp.size,
    mtimeMs: fp.mtimeMs,
    fingerprint: fp.fingerprint,
    obsidianUri: buildObsidianUri(absRoot, absFile),
  };
}

/** 比较树节点：文件夹在前、文件在后，按中文自然序排序 */
function compareTreeNodes(a: VaultTreeNode, b: VaultTreeNode): number {
  if (a.isDir !== b.isDir) {
    return a.isDir ? -1 : 1;
  }
  return zhCollator.compare(a.name, b.name);
}

/** 快速判断目录是否包含至少一个非噪声可见项（不递归，毫秒级） */
function normalizeSafeRelDir(relDir: string): string | null {
  const trimmed = relDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed || trimmed === '.') {
    return '';
  }
  if (trimmed.includes('\0') || isAbsolute(trimmed)) {
    return null;
  }
  const parts = trimmed.split('/').filter((p) => p.length > 0 && p !== '.');
  if (parts.some((p) => p === '..' || IGNORED_DIR_NAMES.has(p))) {
    return null;
  }
  return parts.join('/');
}

/**
 * 极速列出 Vault 内单个目录的直接子项（< 5ms，零截断，懒加载用）
 */
export function listVaultDirectory(
  vaultRoot: string,
  relDir = '',
  scope: TreeScope = 'all'
): ListDirResult {
  const absRoot = resolve(vaultRoot);
  const safeRelDir = normalizeSafeRelDir(relDir);
  if (safeRelDir === null) {
    return { vaultRoot: absRoot, relDir: '', entries: [], truncated: false };
  }

  const targetDir = safeRelDir ? join(absRoot, ...safeRelDir.split('/')) : absRoot;
  if (!isPathAllowed(targetDir) || !isPathInsideRoot(targetDir, absRoot)) {
    return { vaultRoot: absRoot, relDir: safeRelDir, entries: [], truncated: false };
  }

  let rawEntries;
  try {
    if (!statSync(targetDir).isDirectory()) {
      return { vaultRoot: absRoot, relDir: safeRelDir, entries: [], truncated: false };
    }
    rawEntries = new DirectoryScan().read(targetDir);
  } catch {
    return { vaultRoot: absRoot, relDir: safeRelDir, entries: [], truncated: false };
  }

  const realRoot = resolveRealPathSafely(absRoot);
  const nodes: VaultTreeNode[] = [];
  let truncated = false;

  for (const entry of rawEntries) {
    if (nodes.length >= MAX_DIR_ENTRIES) {
      truncated = true;
      break;
    }
    if (IGNORED_FILE_NAMES.has(entry.name)) {
      continue;
    }
    const entryPath = join(targetDir, entry.name);
    const entryRelPath = safeRelDir ? `${safeRelDir}/${entry.name}` : entry.name;

    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    let st;

    if (entry.isSymbolicLink()) {
      // 仅符号链接才调 realpathSync 校验边界
      try {
        const realEntry = realpathSync(entryPath);
        if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
          continue;
        }
        st = statSync(realEntry);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    } else if (!isPathAllowedFast(entryPath)) {
      continue;
    }

    if (isDir) {
      if (entry.name.startsWith('.') || IGNORED_DIR_NAMES.has(entry.name)) {
        continue;
      }
      nodes.push({
        name: entry.name,
        path: entryPath,
        relPath: entryRelPath,
        isDir: true,
        fileKind: undefined,
        // 首次展开才检查子项，避免为每个箭头同步枚举一层目录。
        hasChildren: true,
        loaded: false,
      });
    } else if (isFile) {
      const fileKind = classifyFileKind(entry.name);
      if (!matchesTreeScope(fileKind, scope)) {
        continue;
      }
      const ext = extname(entry.name).toLowerCase();
      try {
        st = st ?? statSync(entryPath);
      } catch {
        // 读取属性失败仍展示条目
      }
      nodes.push({
        name: entry.name,
        path: entryPath,
        relPath: entryRelPath,
        isDir: false,
        ext,
        fileKind,
        size: st?.size,
        mtimeMs: st?.mtimeMs,
      });
    }
  }

  nodes.sort(compareTreeNodes);
  return {
    vaultRoot: absRoot,
    relDir: safeRelDir,
    entries: nodes,
    truncated,
  };
}

/**
 * 构建首屏极速懒加载目录树：
 * - 仅扫描顶层目录
 * - 若传入 activeRelPath，顺着祖先目录逐段展开（< 10ms，确保当前文档首帧高亮定位）
 */
export function buildInitialLazyTree(
  vaultRoot: string,
  activeRelPath = '',
  scope: TreeScope = 'all'
): VaultTreeNode[] {
  const rootListing = listVaultDirectory(vaultRoot, '', scope);
  const topNodes = rootListing.entries;

  const cleanActive = activeRelPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanActive || cleanActive.includes('\0')) {
    return topNodes;
  }

  const parts = cleanActive.split('/').filter((p) => p.length > 0 && p !== '.');
  if (parts.length <= 1 || parts.some((p) => p === '..')) {
    return topNodes;
  }

  // 逐级展开当前文档祖先目录（不含文件自身）
  let currentLevel = topNodes;
  const ancestorParts = parts.slice(0, -1);
  let cursorRel = '';
  for (const seg of ancestorParts) {
    cursorRel = cursorRel ? `${cursorRel}/${seg}` : seg;
    const dirNode = currentLevel.find((n) => n.isDir && n.name === seg);
    if (!dirNode) {
      break;
    }
    const sub = listVaultDirectory(vaultRoot, cursorRel, scope);
    dirNode.children = sub.entries;
    dirNode.loaded = true;
    dirNode.hasChildren = sub.entries.length > 0;
    currentLevel = sub.entries;
  }

  return topNodes;
}

export interface ScanVaultTreeOptions {
  maxDepth?: number;
  maxNodes?: number;
  /** 是否包含静态附件（图片/视频/音频/PDF），默认 false 以保持向后兼容 */
  includeAssets?: boolean;
}

/**
 * 递归扫描 Vault 目录树（保留供单测与小目录兼容；热循环已移除冗余 realpathSync）
 */
export function scanVaultTree(vaultRoot: string, options: ScanVaultTreeOptions = {}): VaultTreeNode[] {
  const absRoot = resolve(vaultRoot);
  if (!isPathAllowed(absRoot) || !existsSync(absRoot)) {
    return [];
  }
  const realRoot = resolveRealPathSafely(absRoot);
  try {
    if (!statSync(realRoot).isDirectory()) {
      return [];
    }
  } catch {
    return [];
  }

  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;
  const maxNodes = options.maxNodes ?? MAX_TREE_NODES;
  const includeAssets = options.includeAssets ?? false;
  const visitedDirs = new Set<string>();
  let nodeCount = 0;

  const walk = (dirPath: string, relPrefix: string, depth: number): VaultTreeNode[] => {
    if (depth > maxDepth || nodeCount >= maxNodes) {
      return [];
    }
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return [];
    }

    const nodes: VaultTreeNode[] = [];
    for (const entry of entries) {
      if (nodeCount >= maxNodes) break;
      if (IGNORED_FILE_NAMES.has(entry.name)) continue;
      if (entry.name.startsWith('.') && entry.isDirectory()) continue;

      const entryPath = join(dirPath, entry.name);
      const entryRelPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let st;

      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
            continue;
          }
          if (visitedDirs.has(realEntry)) continue;
          st = statSync(realEntry);
          isDir = st.isDirectory();
          isFile = st.isFile();
          if (isDir) visitedDirs.add(realEntry);
        } catch {
          continue;
        }
      } else if (!isPathAllowedFast(entryPath)) {
        continue;
      }

      if (isDir) {
        if (IGNORED_DIR_NAMES.has(entry.name)) continue;
        const children = walk(entryPath, entryRelPath, depth + 1);
        if (children.length === 0) continue;
        nodeCount += 1;
        nodes.push({
          name: entry.name,
          path: entryPath,
          relPath: entryRelPath,
          isDir: true,
          children,
          hasChildren: true,
          loaded: true,
        });
      } else if (isFile) {
        const ext = extname(entry.name).toLowerCase();
        const isMd = MARKDOWN_EXT_SET.has(ext);
        const isAsset = includeAssets && ASSET_EXT_SET.has(ext);
        if (!isMd && !isAsset) continue;
        try {
          st = st ?? statSync(entryPath);
          nodeCount += 1;
          nodes.push({
            name: entry.name,
            path: entryPath,
            relPath: entryRelPath,
            isDir: false,
            ext,
            fileKind: classifyFileKind(entry.name),
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // 忽略无法读取的文件
        }
      }
    }

    nodes.sort(compareTreeNodes);
    return nodes;
  };

  visitedDirs.add(realRoot);
  return walk(absRoot, '', 0);
}

/** 扁平化 Vault 树中的所有 Markdown 文件路径 */
export function flattenMarkdownPaths(nodes: VaultTreeNode[]): VaultTreeNode[] {
  const result: VaultTreeNode[] = [];
  const walk = (list: VaultTreeNode[]): void => {
    for (const node of list) {
      if (node.isDir && node.children) {
        walk(node.children);
      } else if (!node.isDir && isMarkdownFilename(node.name)) {
        result.push(node);
      }
    }
  };
  walk(nodes);
  return result;
}

/** 无参启动时挑选默认打开的 Markdown 文档 */
export function pickDefaultMarkdownFile(
  vaultTree: VaultTreeNode[],
  recentFiles: string[] = []
): string | null {
  for (const recent of recentFiles) {
    if (recent && isPathAllowed(recent) && isMarkdownFilename(recent) && existsSync(recent)) {
      try {
        if (statSync(recent).isFile()) {
          return resolve(recent);
        }
      } catch {
        // 忽略无效最近文件
      }
    }
  }

  const allMd = flattenMarkdownPaths(vaultTree);
  if (allMd.length === 0) {
    return null;
  }

  const readmeRoot = allMd.find(
    (n) => !n.relPath.includes('/') && /^readme\.(md|markdown)$/i.test(n.name)
  );
  if (readmeRoot) return readmeRoot.path;

  const indexLike = allMd.find(
    (n) =>
      /^(00[-_]|index\.(md|markdown)$|readme\.(md|markdown)$)/i.test(n.name) ||
      n.name.includes('总纲') ||
      n.name.includes('索引')
  );
  if (indexLike) return indexLike.path;

  const sortedByMtime = [...allMd].sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0));
  return sortedByMtime[0]?.path ?? allMd[0].path;
}

/* ========================= 双分离高速文件索引 ========================= */

export interface IndexedVaultFile {
  path: string;
  relPath: string;
  relLower: string;
  name: string;
  nameLower: string;
  stemLower: string;
  ext: string;
  fileKind: FileKind;
  isMarkdown: boolean;
  isAsset: boolean;
}

interface VaultIndexCacheEntry {
  createdAt: number;
  files: IndexedVaultFile[];
}

const MAX_VAULT_INDEX_ROOTS = 16;
const markdownIndexCache = new IndexCache<VaultIndexCacheEntry>(60_000, entry => entry.files.length);
const allFileIndexCache = new IndexCache<VaultIndexCacheEntry>(100_000, entry => entry.files.length);
const warmingVaults = new Set<string>();

/** 清理指定 Vault 的全部索引缓存 */
export function invalidateVaultIndex(vaultRoot?: string): void {
  if (!vaultRoot) {
    markdownIndexCache.clear();
    allFileIndexCache.clear();
    return;
  }
  const realRoot = resolveRealPathSafely(vaultRoot);
  markdownIndexCache.delete(realRoot);
  allFileIndexCache.delete(realRoot);
}

/**
 * 异步分片静默预热双索引（markdownIndexCache + allFileIndexCache）：
 * - 单次异步遍历同时构建 Markdown 与全库索引
 * - 每处理 16 个目录主动 setImmediate 让出事件循环，不阻塞 MCP 请求
 * - 防并发重复预热，异常静默吞没仅打印 stderr
 */
export async function warmVaultIndexAsync(vaultRoot: string): Promise<void> {
  const absRoot = resolve(vaultRoot);
  if (!isPathAllowed(absRoot) || !existsSync(absRoot)) {
    return;
  }
  const realRoot = resolveRealPathSafely(absRoot);
  const now = Date.now();
  const mdCached = markdownIndexCache.get(realRoot);
  const allCached = allFileIndexCache.get(realRoot);
  if (
    mdCached &&
    now - mdCached.createdAt < INDEX_CACHE_TTL_MS &&
    allCached &&
    now - allCached.createdAt < INDEX_CACHE_TTL_MS
  ) {
    return;
  }
  if (warmingVaults.has(realRoot)) {
    return;
  }
  warmingVaults.add(realRoot);
  try {
    const mdFiles: IndexedVaultFile[] = [];
    const allFiles: IndexedVaultFile[] = [];
    const visitedSymlinkDirs = new Set<string>([realRoot]);
    const scan = new DirectoryScan();
    const queue: Array<{ dirPath: string; relPrefix: string; depth: number }> = [
      { dirPath: realRoot, relPrefix: '', depth: 0 },
    ];
    let processedDirs = 0;

    let cursor = 0;
    while (!scan.exhausted && cursor < queue.length && allFiles.length < MAX_ALL_INDEX_FILES) {
      const current = queue[cursor++];
      if (cursor >= 2048 && cursor * 2 >= queue.length) {
        queue.splice(0, cursor);
        cursor = 0;
      }
      if (current.depth > MAX_INDEX_DEPTH) {
        continue;
      }
      for await (const entry of scan.readAsync(current.dirPath)) {
        if (allFiles.length >= MAX_ALL_INDEX_FILES) {
          break;
        }
        if (IGNORED_FILE_NAMES.has(entry.name)) {
          continue;
        }

        const entryPath = join(current.dirPath, entry.name);
        const relPath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();

        if (entry.isSymbolicLink()) {
          try {
            const realEntry = await realpathAsync(entryPath);
            if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
              continue;
            }
            const st = await statAsync(realEntry);
            isDir = st.isDirectory();
            isFile = st.isFile();
            if (isDir) {
              if (visitedSymlinkDirs.has(realEntry)) continue;
              visitedSymlinkDirs.add(realEntry);
            }
          } catch {
            continue;
          }
        } else if (!isPathAllowedFast(entryPath)) {
          continue;
        }

        if (isDir) {
          if (IGNORED_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) {
            continue;
          }
          queue.push({ dirPath: entryPath, relPrefix: relPath, depth: current.depth + 1 });
        } else if (isFile) {
          const ext = extname(entry.name).toLowerCase();
          const isMarkdown = MARKDOWN_EXT_SET.has(ext);
          const fileKind = isMarkdown ? 'markdown' : classifyFileKind(entry.name);
          const nameLower = entry.name.normalize('NFC').toLowerCase();
          const stemLower = isMarkdown ? stripMarkdownExt(nameLower) : nameLower;
          const record: IndexedVaultFile = {
            path: join(realRoot, ...relPath.split('/')),
            relPath,
            relLower: relPath.normalize('NFC').toLowerCase(),
            name: entry.name,
            nameLower,
            stemLower,
            ext,
            fileKind,
            isMarkdown,
            isAsset: !isMarkdown && ASSET_EXT_SET.has(ext),
          };
          allFiles.push(record);
          if (isMarkdown && mdFiles.length < MAX_MARKDOWN_INDEX_FILES) {
            mdFiles.push(record);
          }
        }
      }

      processedDirs += 1;
      if (processedDirs % 16 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    const finishedAt = Date.now();
    // 仅在仍未被其他更新写入时填充缓存
    if (!markdownIndexCache.has(realRoot) || finishedAt - (markdownIndexCache.get(realRoot)?.createdAt ?? 0) >= INDEX_CACHE_TTL_MS) {
      setBoundedMapEntry(markdownIndexCache, realRoot, { createdAt: finishedAt, files: mdFiles }, MAX_VAULT_INDEX_ROOTS);
    }
    if (!allFileIndexCache.has(realRoot) || finishedAt - (allFileIndexCache.get(realRoot)?.createdAt ?? 0) >= INDEX_CACHE_TTL_MS) {
      setBoundedMapEntry(allFileIndexCache, realRoot, { createdAt: finishedAt, files: allFiles }, MAX_VAULT_INDEX_ROOTS);
    }
  } catch (err) {
    console.error('[local-obsidian-preview] 异步预热 Vault 索引失败:', err);
  } finally {
    warmingVaults.delete(realRoot);
  }
}

/** 通用高速目录遍历构建索引（非 symlink 不调 realpathSync/statSync） */
function buildVaultIndex(
  vaultRoot: string,
  options: { onlyMarkdown: boolean; maxFiles: number }
): IndexedVaultFile[] {
  const absRoot = resolve(vaultRoot);
  if (!isPathAllowed(absRoot) || !existsSync(absRoot)) {
    return [];
  }
  const realRoot = resolveRealPathSafely(absRoot);
  const files: IndexedVaultFile[] = [];
  const visitedSymlinkDirs = new Set<string>([realRoot]);
  const scan = new DirectoryScan();

  const walk = (dirPath: string, relPrefix: string, depth: number): void => {
    if (depth > MAX_INDEX_DEPTH || files.length >= options.maxFiles) {
      return;
    }
    for (const entry of scan.read(dirPath)) {
      if (files.length >= options.maxFiles) {
        break;
      }
      if (IGNORED_FILE_NAMES.has(entry.name)) {
        continue;
      }

      const entryPath = join(dirPath, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();

      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
            continue;
          }
          const st = statSync(realEntry);
          isDir = st.isDirectory();
          isFile = st.isFile();
          if (isDir) {
            if (visitedSymlinkDirs.has(realEntry)) continue;
            visitedSymlinkDirs.add(realEntry);
          }
        } catch {
          continue;
        }
      } else if (!isPathAllowedFast(entryPath)) {
        continue;
      }

      if (isDir) {
        if (IGNORED_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) {
          continue;
        }
        walk(entryPath, relPath, depth + 1);
      } else if (isFile) {
        const ext = extname(entry.name).toLowerCase();
        const isMarkdown = MARKDOWN_EXT_SET.has(ext);
        if (options.onlyMarkdown && !isMarkdown) {
          continue;
        }
        const fileKind = isMarkdown ? 'markdown' : classifyFileKind(entry.name);
        const nameLower = entry.name.normalize('NFC').toLowerCase();
        const stemLower = isMarkdown ? stripMarkdownExt(nameLower) : nameLower;
        files.push({
          path: join(realRoot, ...relPath.split('/')),
          relPath,
          relLower: relPath.normalize('NFC').toLowerCase(),
          name: entry.name,
          nameLower,
          stemLower,
          ext,
          fileKind,
          isMarkdown,
          isAsset: !isMarkdown && ASSET_EXT_SET.has(ext),
        });
      }
    }
  };

  walk(realRoot, '', 0);
  return files;
}

/** 独立高速 Markdown 索引（仅 .md/.markdown，上限 30,000，TTL 30s） */
export function getMarkdownFileIndex(vaultRoot: string): IndexedVaultFile[] {
  const realRoot = resolveRealPathSafely(vaultRoot);
  const cached = markdownIndexCache.get(realRoot);
  if (cached && Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS) {
    return cached.files;
  }
  const files = buildVaultIndex(realRoot, {
    onlyMarkdown: true,
    maxFiles: MAX_MARKDOWN_INDEX_FILES,
  });
  setBoundedMapEntry(markdownIndexCache, realRoot, { createdAt: Date.now(), files }, MAX_VAULT_INDEX_ROOTS);
  return files;
}

/** 全库非噪声文件索引（上限 50,000，TTL 30s，供搜索与附件反查） */
export function getAllFileIndex(vaultRoot: string): IndexedVaultFile[] {
  const realRoot = resolveRealPathSafely(vaultRoot);
  const cached = allFileIndexCache.get(realRoot);
  if (cached && Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS) {
    return cached.files;
  }
  const files = buildVaultIndex(realRoot, {
    onlyMarkdown: false,
    maxFiles: MAX_ALL_INDEX_FILES,
  });
  setBoundedMapEntry(allFileIndexCache, realRoot, { createdAt: Date.now(), files }, MAX_VAULT_INDEX_ROOTS);
  return files;
}

/** 从 Markdown 索引中快速挑选默认打开文档（无需构建整棵树） */
export function pickDefaultMarkdownFromIndex(vaultRoot: string, recentFiles: string[] = []): string | null {
  for (const recent of recentFiles) {
    if (recent && isPathAllowed(recent) && isMarkdownFilename(recent) && existsSync(recent)) {
      try {
        if (statSync(recent).isFile()) {
          return resolve(recent);
        }
      } catch {
        // 忽略无效最近文件
      }
    }
  }
  const absRoot = resolve(vaultRoot);
  const top = listVaultDirectory(absRoot, '', 'markdown').entries;
  const topReadme = top.find((n) => !n.isDir && /^readme\.(md|markdown)$/i.test(n.name));
  if (topReadme) return topReadme.path;

  const index = getMarkdownFileIndex(absRoot);
  if (index.length === 0) return null;

  const readmeRoot = index.find((n) => !n.relPath.includes('/') && /^readme\.(md|markdown)$/i.test(n.name));
  if (readmeRoot) return join(absRoot, ...readmeRoot.relPath.split('/'));

  const indexLike = index.find(
    (n) =>
      /^(00[-_]|index\.(md|markdown)$|readme\.(md|markdown)$)/i.test(n.name) ||
      n.name.includes('总纲') ||
      n.name.includes('索引')
  );
  if (indexLike) return join(absRoot, ...indexLike.relPath.split('/'));

  return join(absRoot, ...index[0].relPath.split('/'));
}

/** 全库文件名/路径高速搜索（支持空格多关键词 AND 匹配） */
export function searchVaultFiles(
  vaultRoot: string,
  query: string,
  scope: TreeScope = 'all',
  limit = 120
): SearchFilesResult {
  const absRoot = resolve(vaultRoot);
  const trimmed = query.trim();
  const safeLimit = Math.max(1, Math.min(limit, 300));
  if (!trimmed || !isPathAllowed(absRoot) || !existsSync(absRoot)) {
    return { vaultRoot: absRoot, query: trimmed, total: 0, items: [] };
  }

  const tokens = trimmed
    .normalize('NFC')
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return { vaultRoot: absRoot, query: trimmed, total: 0, items: [] };
  }

  const source = scope === 'markdown' ? getMarkdownFileIndex(absRoot) : getAllFileIndex(absRoot);
  const primary = tokens[0];
  const scored: Array<{ score: number; item: IndexedVaultFile }> = [];

  for (const item of source) {
    if (!matchesTreeScope(item.fileKind, scope)) {
      continue;
    }
    let matchedAll = true;
    for (const token of tokens) {
      if (!item.relLower.includes(token)) {
        matchedAll = false;
        break;
      }
    }
    if (!matchedAll) {
      continue;
    }

    let score = 10;
    if (item.nameLower === primary || item.stemLower === primary) {
      score = 100;
    } else if (item.nameLower.startsWith(primary)) {
      score = 80;
    } else if (item.nameLower.includes(primary)) {
      score = 50;
    }
    scored.push({ score, item });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.item.relPath.length !== b.item.relPath.length) {
      return a.item.relPath.length - b.item.relPath.length;
    }
    return zhCollator.compare(a.item.relPath, b.item.relPath);
  });

  const sliced = scored.slice(0, safeLimit);
  const items: VaultTreeNode[] = sliced.map(({ item }) => {
    const absPath = join(absRoot, ...item.relPath.split('/'));
    let size: number | undefined;
    let mtimeMs: number | undefined;
    try {
      const st = statSync(absPath);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      // 忽略瞬态文件读取异常
    }
    return {
      name: item.name,
      path: absPath,
      relPath: item.relPath,
      isDir: false,
      ext: item.ext,
      fileKind: item.fileKind,
      size,
      mtimeMs,
    };
  });

  return {
    vaultRoot: absRoot,
    query: trimmed,
    total: scored.length,
    items,
  };
}

/** 拆解 WikiLink / 相对链接中的目标路径、标题锚点与别名 */
export interface ParsedRawLink {
  target: string;
  heading?: string;
  alias?: string;
  isWikiLink: boolean;
}

export function parseRawLinkSyntax(rawLink: string): ParsedRawLink {
  let trimmed = rawLink.trim();
  let isWikiLink = false;

  if (trimmed.startsWith('![[') && trimmed.endsWith(']]')) {
    trimmed = trimmed.slice(3, -2).trim();
    isWikiLink = true;
  } else if (trimmed.startsWith('[[') && trimmed.endsWith(']]')) {
    trimmed = trimmed.slice(2, -2).trim();
    isWikiLink = true;
  }

  let alias: string | undefined;
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx >= 0) {
    alias = trimmed.slice(pipeIdx + 1).trim();
    trimmed = trimmed.slice(0, pipeIdx).trim();
  }

  let heading: string | undefined;
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    heading = trimmed.slice(hashIdx + 1).trim() || undefined;
    trimmed = trimmed.slice(0, hashIdx).trim();
  }

  const safeDecode = (val: string): string => {
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };

  return {
    target: safeDecode(trimmed),
    heading: heading ? safeDecode(heading) : undefined,
    alias: alias || undefined,
    isWikiLink,
  };
}

/**
 * 解析 WikiLink、相对路径或全库任意非敏感文件引用：
 * - 支持 `[[笔记]]`、`[[笔记|别名]]`、`[[笔记#章节]]`、`[[#本页章节]]`、`![[图.png|480]]`
 * - 支持 `./相对.md`、`../相对.md`、`.html/.pdf`/音视频/图片/代码/文本等
 * - 返回 `fileKind`、`assetUrl`、`fileUri` 供前端跨插件联动与降级播放
 * - 严格阻断越过 Vault 根目录或敏感路径的 `../` 目录穿越攻击
 */
export function openMarkdown(path: string, root: string, maxBytes: number) {
  const content = readMarkdownFileSafely(path, maxBytes);
  return { content, doc: buildMarkdownDocRecord(path, root, content) };
}

export function resolveLinks(links: string[], sourceFilePath: string, vaultRoot: string) {
  const context: { dirs?: string[] } = {};
  return links.map(link => {
    const hit = resolveWikiOrRelativeLink({ link, sourceFilePath, vaultRoot }, context);
    return hit.isAsset && hit.targetPath ? hit.targetPath : null;
  });
}

export function resolveWikiOrRelativeLink(params: {
  link: string;
  sourceFilePath: string;
  vaultRoot: string;
  buildAssetUrl?: (absPath: string) => string;
}, context: { dirs?: string[] } = {}): ResolvedLinkResult {
  const { link, sourceFilePath, vaultRoot, buildAssetUrl } = params;
  const absVaultRoot = resolve(vaultRoot);
  const absSource = resolve(sourceFilePath);
  const sourceDir = dirname(absSource);
  const realSourceDir = dirname(resolveRealPathSafely(absSource));

  const parsed = parseRawLinkSyntax(link);
  const { target, heading } = parsed;

  // 纯页内锚点 #章节 或 [[#章节]]
  if (!target && heading) {
    const fileKind = classifyFileKind(absSource);
    return {
      found: true,
      targetPath: absSource,
      relPath: isPathInsideRoot(absSource, absVaultRoot)
        ? toPosixRelativePath(absVaultRoot, absSource)
        : basename(absSource),
      heading,
      isMarkdown: fileKind === 'markdown',
      isAsset: false,
      fileKind,
      fileUri: pathToFileURL(absSource).href,
    };
  }

  if (!target || target.includes('\0')) {
    return { found: false };
  }

  // 忽略外部协议链接
  if (/^(https?|mailto|tel|data|blob|javascript|obsidian):/i.test(target)) {
    return { found: false };
  }

  const normalizeForResult = (absTarget: string, candidates?: string[]): ResolvedLinkResult => {
    const fileKind = classifyFileKind(absTarget);
    const isMd = fileKind === 'markdown';
    const isAsset = !isMd;
    const relPath = isPathInsideRoot(absTarget, absVaultRoot)
      ? toPosixRelativePath(absVaultRoot, absTarget)
      : basename(absTarget);
    return {
      found: true,
      targetPath: absTarget,
      relPath,
      heading,
      isMarkdown: isMd,
      isAsset,
      fileKind,
      fileUri: pathToFileURL(absTarget).href,
      assetUrl: isAsset && buildAssetUrl ? buildAssetUrl(absTarget) : undefined,
      candidates: candidates && candidates.length > 1 ? candidates : undefined,
    };
  };

  /** 安全校验候选文件：必须在 Vault 边界与安全路径内且是普通文件 */
  const checkSafeVaultFile = (candidate: string): string | null => {
    const absCandidate = resolve(candidate);
    if (!isPathAllowed(absCandidate) || !isPathInsideRoot(absCandidate, absVaultRoot)) {
      return null;
    }
    try {
      if (!existsSync(absCandidate)) {
        return null;
      }
      const st = statSync(absCandidate);
      if (!st.isFile()) {
        return null;
      }
      const realCandidate = resolveRealPathSafely(absCandidate);
      if (!isPathAllowed(realCandidate) || !isPathInsideRoot(realCandidate, absVaultRoot)) {
        return null;
      }
      return realCandidate;
    } catch {
      return null;
    }
  };

  if (isAbsolute(target)) {
    const safeAbs = checkSafeVaultFile(target);
    return safeAbs ? normalizeForResult(safeAbs) : { found: false };
  }

  // 1. 直接基于当前文档目录与 Vault 根目录解析相对路径
  const directCandidates: string[] = [
    join(sourceDir, target),
    join(absVaultRoot, target),
  ];
  if (!extname(target)) {
    directCandidates.push(join(sourceDir, `${target}.md`));
    directCandidates.push(join(sourceDir, `${target}.markdown`));
    directCandidates.push(join(absVaultRoot, `${target}.md`));
    directCandidates.push(join(absVaultRoot, `${target}.markdown`));
  }

  for (const cand of directCandidates) {
    const safeHit = checkSafeVaultFile(cand);
    if (safeHit) {
      return normalizeForResult(safeHit);
    }
  }

  // 2. 包含 ../ 且直接解析失败，绝不做模糊回退以免误吞越界攻击
  if (target.split('/').includes('..') || target.split('\\').includes('..')) {
    return { found: false };
  }

  // 3. 在同级常见附件子目录探测（如 assets/、images/、*-assets/）
  const targetBase = basename(target);
  try {
    const dirs = context.dirs ??= readdirSync(sourceDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !IGNORED_DIR_NAMES.has(entry.name) &&
        (['assets','images','img','media','attachments'].includes(entry.name) || entry.name.endsWith('-assets')))
      .map(entry => entry.name);
    for (const name of dirs) {
        const probe = checkSafeVaultFile(join(sourceDir, name, target));
        if (probe) {
          return normalizeForResult(probe);
        }
        if (targetBase !== target) {
          const probeBase = checkSafeVaultFile(join(sourceDir, name, targetBase));
          if (probeBase) {
            return normalizeForResult(probeBase);
          }
        }
    }
  } catch {
    // 忽略目录列举失败
  }

  // 4. 基于高速索引进行 WikiLink / 短文件名 / 后缀路径匹配
  const normTarget = target.replace(/\\/g, '/').replace(/^\.\//, '').normalize('NFC').toLowerCase();
  const normTargetNoExt = stripMarkdownExt(normTarget);
  const normBase = basename(normTarget);
  const normStem = stripMarkdownExt(normBase);
  const hasExt = extname(normBase).length > 0;

  // 若无扩展名或为 md 扩展名，优先查轻量 Markdown 索引
  const targetExt = extname(normBase).toLowerCase();
  const index =
    !hasExt || MARKDOWN_EXT_SET.has(targetExt)
      ? getMarkdownFileIndex(absVaultRoot)
      : getAllFileIndex(absVaultRoot);

  const searchInIndex = (files: IndexedVaultFile[]): ResolvedLinkResult | null => {
    const list = lookupByName(files, hasExt ? normBase : normStem);
    const exactRelMatches = list.filter((item) => {
      const relNoExt = item.isMarkdown ? stripMarkdownExt(item.relLower) : item.relLower;
      return item.relLower === normTarget || (!hasExt && item.isMarkdown && relNoExt === normTargetNoExt);
    });
    if (exactRelMatches.length > 0) {
      return normalizeForResult(
        exactRelMatches[0].path,
        exactRelMatches.map((m) => m.path)
      );
    }

    const suffixMatches = list.filter((item) => {
      const relNoExt = item.isMarkdown ? stripMarkdownExt(item.relLower) : item.relLower;
      return (
        item.relLower.endsWith(`/${normTarget}`) ||
        (!hasExt && item.isMarkdown && relNoExt.endsWith(`/${normTargetNoExt}`))
      );
    });
    if (suffixMatches.length > 0) {
      suffixMatches.sort((a, b) => sortCandidatesByProximity(a.path, b.path, realSourceDir));
      return normalizeForResult(
        suffixMatches[0].path,
        suffixMatches.map((m) => m.path)
      );
    }

    const nameMatches = list.filter((item) => {
      if (hasExt) {
        return item.nameLower === normBase;
      }
      return item.isMarkdown
        ? item.stemLower === normStem
        : item.nameLower === normBase || item.stemLower === normStem;
    });
    if (nameMatches.length > 0) {
      nameMatches.sort((a, b) => sortCandidatesByProximity(a.path, b.path, realSourceDir));
      return normalizeForResult(
        nameMatches[0].path,
        nameMatches.map((m) => m.path)
      );
    }
    return null;
  };

  const hit = searchInIndex(index);
  if (hit) return hit;

  // 若无扩展名且 Markdown 索引未命中，回退查全库索引（兼容 ![[无后缀附件]] 等）
  if (!hasExt) {
    const fallbackHit = searchInIndex(getAllFileIndex(absVaultRoot));
    if (fallbackHit) return fallbackHit;
  }

  return { found: false };
}

/** 优先排序与当前文档同目录或更短相对路径的候选 */
function sortCandidatesByProximity(aPath: string, bPath: string, realSourceDir: string): number {
  const realA = resolveRealPathSafely(aPath);
  const realB = resolveRealPathSafely(bPath);
  const aSame = dirname(realA) === realSourceDir ? 0 : 1;
  const bSame = dirname(realB) === realSourceDir ? 0 : 1;
  if (aSame !== bSame) {
    return aSame - bSame;
  }
  return relative(realSourceDir, realA).length - relative(realSourceDir, realB).length;
}

/** 校验指定本地文件是否存在、允许访问且精确匹配字节数与 SHA-256 */
export function verifyFileContentMatches(
  filePath: string,
  targetSize: number,
  targetHash: string
): boolean {
  if (!isPathAllowed(filePath) || !existsSync(filePath)) {
    return false;
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size !== targetSize) {
      return false;
    }
    const buf = readFileSync(filePath);
    if (buf.byteLength !== targetSize) {
      return false;
    }
    const digest = createHash('sha256').update(buf).digest('hex');
    return digest === targetHash.toLowerCase();
  } catch {
    return false;
  }
}

/** 在指定多个根目录中按文件名与精确字节数搜索 Markdown 候选文件（走高速独立 Markdown 索引） */
export function findMarkdownCandidatesInRoots(
  roots: string[],
  targetName: string,
  targetSize?: number
): string[] {
  const hits: string[] = [];
  const seen = new Set<string>();
  const hasSize = typeof targetSize === 'number' && Number.isFinite(targetSize) && targetSize >= 0;
  const normTarget = targetName.normalize('NFC').toLowerCase();

  for (const rawRoot of roots) {
    const absRoot = resolveInputPath(rawRoot);
    if (!absRoot || !isPathAllowed(absRoot) || !existsSync(absRoot)) {
      continue;
    }
    try {
      if (!statSync(absRoot).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    const index = getMarkdownFileIndex(absRoot);
    for (const item of index) {
      if (item.nameLower !== normTarget) {
        continue;
      }
      if (hasSize) {
        try {
          if (statSync(item.path).size !== targetSize) {
            continue;
          }
        } catch {
          continue;
        }
      }
      const realKey = resolveRealPathSafely(item.path);
      if (!seen.has(realKey)) {
        seen.add(realKey);
        hits.push(join(absRoot, ...item.relPath.split('/')));
      }
    }
  }
  return hits;
}

/** 在 Antigravity brain 目录中按文件名与可选字节数搜索 Markdown 候选 */
export function findMarkdownCandidatesInBrainDir(
  brainDir: string,
  targetName: string,
  targetSize?: number,
  maxDepth = 5
): string[] {
  const MAX_HITS = 150;
  if (!brainDir || !targetName) {
    return [];
  }
  const absBrain = resolve(brainDir);
  if (!isPathAllowed(absBrain) || !existsSync(absBrain)) {
    return [];
  }
  const hasSize = typeof targetSize === 'number' && Number.isFinite(targetSize) && targetSize >= 0;
  const isIgnoredInBrain = (dirName: string): boolean =>
    dirName !== '.user_uploaded' && IGNORED_DIR_NAMES.has(dirName);

  let topEntries;
  try {
    topEntries = readdirSync(absBrain, { withFileTypes: true });
  } catch {
    return [];
  }

  const convDirs: Array<{ path: string; mtimeMs: number }> = [];
  for (const entry of topEntries) {
    if (IGNORED_DIR_NAMES.has(entry.name)) continue;
    const convPath = join(absBrain, entry.name);
    if (!isPathAllowedFast(convPath)) continue;
    try {
      const st = statSync(convPath);
      if (st.isDirectory()) {
        convDirs.push({ path: convPath, mtimeMs: st.mtimeMs });
      }
    } catch {
      // 忽略异常目录
    }
  }
  convDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const hits: string[] = [];
  const seenFiles = new Set<string>();
  const visitedDirs = new Set<string>();

  const pushHit = (filePath: string): void => {
    if (hits.length >= MAX_HITS || !isPathAllowedFast(filePath)) return;
    try {
      const st = statSync(filePath);
      if (!st.isFile() || (hasSize && st.size !== targetSize)) return;
      const realKey = resolveRealPathSafely(filePath);
      if (!seenFiles.has(realKey)) {
        seenFiles.add(realKey);
        hits.push(filePath);
      }
    } catch {
      // 忽略
    }
  };

  const walk = (dirPath: string, convRoot: string, depth: number): void => {
    if (depth > maxDepth || hits.length >= MAX_HITS) return;

    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (hits.length >= MAX_HITS) break;
      const entryPath = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, convRoot)) {
            continue;
          }
          if (visitedDirs.has(realEntry)) continue;
          const st = statSync(realEntry);
          if (st.isDirectory() && !isIgnoredInBrain(entry.name)) {
            visitedDirs.add(realEntry);
            walk(realEntry, convRoot, depth + 1);
          } else if (st.isFile() && isSameFilename(entry.name, targetName)) {
            pushHit(realEntry);
          }
        } catch {
          continue;
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (!isIgnoredInBrain(entry.name)) {
          walk(entryPath, convRoot, depth + 1);
        }
      } else if (entry.isFile() && isSameFilename(entry.name, targetName)) {
        pushHit(entryPath);
      }
    }
  };

  for (const conv of convDirs) {
    if (hits.length >= MAX_HITS) break;
    walk(conv.path, conv.path, 0);
  }
  return hits;
}

/** 通过 macOS Spotlight (mdfind) 按纯文件名搜索本地 Markdown 候选 */
export async function findMarkdownCandidatesViaSpotlight(
  targetName: string,
  targetSize?: number
): Promise<string[]> {
  if (
    process.platform !== 'darwin' ||
    !targetName ||
    targetName.includes('/') ||
    targetName.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(targetName) ||
    !isMarkdownFilename(targetName)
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
      if (!candidate || !isMarkdownFilename(candidate) || !isPathAllowed(candidate)) {
        continue;
      }
      if (!isSameFilename(basename(candidate), targetName)) {
        continue;
      }
      try {
        if (!existsSync(candidate)) continue;
        const st = statSync(candidate);
        if (!st.isFile()) continue;
        if (typeof targetSize === 'number' && targetSize >= 0 && st.size !== targetSize) {
          continue;
        }
        const realKey = resolveRealPathSafely(candidate);
        if (seen.has(realKey)) continue;
        seen.add(realKey);
        matches.push({ path: candidate, mtimeMs: st.mtimeMs });
      } catch {
        // 忽略无效候选
      }
    }
    matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return matches.map((m) => m.path);
  } catch {
    return [];
  }
}

/** 安全读取 UTF-8 Markdown 文档正文 */
export function readMarkdownFileSafely(
  absFilePath: string,
  maxBytes = 10 * 1024 * 1024
): string {
  const absFile = resolve(absFilePath);
  if (!isPathAllowed(absFile)) {
    throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
  }
  if (!existsSync(absFile)) {
    throw new Error(`文件不存在：${absFile}`);
  }
  const st = statSync(absFile);
  if (!st.isFile()) {
    throw new Error('目标路径不是普通文件');
  }
  if (st.size > maxBytes) {
    throw new Error(`文档体积超过上限（${Math.round(maxBytes / (1024 * 1024))} MiB）`);
  }
  return readFileSync(absFile, 'utf-8');
}
