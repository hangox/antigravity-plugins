import { ChildTasks } from '../../../../shared/child-tasks.ts';
import { DirectoryScan } from '../../../../shared/directory-scan.ts';
import { sendFileStream } from '../../../../shared/send-file-stream.ts';
import { IndexCache, putRecent } from '../../../../shared/collections.ts';
/**
 * 本地 HTTP Range 流媒体服务、项目音频偏好记忆、ffprobe 元数据探测与文件路径反查模块
 * - 仅监听 127.0.0.1 随机端口，通过 32 位 hex token 鉴权，并完整返回 CORS 头以支持 canvas 截帧与 Web Audio 频谱
 * - 以单文件 sha256(realPath) 映射 /media/<fileId>，不暴露目录结构，天然防目录穿越
 * - 支持 HTTP 206 Partial Content / 416 Range Not Satisfiable，满足超大视频秒开与拖动进度条
 * - 所有日志严格输出到 stderr（console.error），严禁污染 MCP stdio 通道
 */

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { realpath as realpathAsync } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  closeHttpServerGracefully,
  setBoundedMapEntry,
} from '../../../../shared/lifecycle-guard.ts';
import type { VideoProgressStore } from './video-progress.ts';

const MAX_MEDIA_INDEX_ROOTS = 16;
const MAX_BRAIN_CONV_CACHE_ENTRIES = 8;

const execFileAsync = promisify(execFile);
const BIND_HOST = '127.0.0.1';
const MAX_SCAN_DEPTH = 6;
const MAX_INDEX_DEPTH = 10;
const MAX_INDEX_FILES = 40_000;
const MAX_TRACKED_DIRS = 64;
const MEDIA_INDEX_TTL_MS = 30_000;
const BRAIN_CACHE_TTL_MS = 30_000;
const MAX_CANDIDATES = 20;
export const MAX_RECENT_FILES = 20;
export const MAX_RECENT_ROOTS = 16;
const MAX_METADATA_CACHE_ENTRIES = 256;
const MAX_SIBLING_FILES = 200;
const MEDIA_CACHE_CONTROL = 'private, max-age=300';

const metadataCache = new Map<string, MediaMetadata>();
const lastSavedStateJsonByPath = new Map<string, string>();

interface IndexedMediaEntry {
  path: string;
  name: string;
  depth: number;
}

interface MediaIndexCacheEntry {
  rootReal: string;
  rootMtimeMs: number;
  /** 记录浅层（或小仓库全量）目录 mtime，确保子目录新建作品/产物时立即感知失效 */
  dirMtimes: Array<{ dir: string; mtimeMs: number }>;
  builtAt: number;
  maxDepth: number;
  byBaseName: Map<string, IndexedMediaEntry[]>;
  totalFiles: number;
}

interface BrainConvEntry {
  dir: string;
  mtimeMs: number;
  uploadedDir: string | null;
  transcriptPath: string | null;
}

interface BrainConvCacheEntry {
  brainReal: string;
  rootMtimeMs: number;
  builtAt: number;
  convDirs: BrainConvEntry[];
}

const mediaIndexCache = new IndexCache<MediaIndexCacheEntry>(100_000, entry => entry.totalFiles);
const warmingMediaRoots = new Set<string>();
const brainConvCache = new Map<string, BrainConvCacheEntry>();

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.worktrees',
  '.specstory',
  '.stversions',
  '.stfolder',
  '.trash',
  'dist',
  'build',
  '.cache',
  'local_cache',
  'browser_sandbox',
  '.next',
  '.venv',
  'venv',
  'Pods',
  'DerivedData',
  '.system_generated',
]);

/** 常见通用产物子目录名，用作无 .git 仓库时的项目根目录向上归属判断 */
const GENERIC_ARTIFACT_DIRS = new Set([
  'output',
  'outputs',
  'dist',
  'build',
  'out',
  '.tmp',
  'tmp',
  'videos',
  'video',
  'audio',
  'media',
  'assets',
  'exports',
  'renders',
]);

export const VIDEO_EXTS = ['.mp4', '.mov', '.webm', '.m4v', '.mkv', '.ogv'] as const;
export const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus'] as const;
export const SUPPORTED_MEDIA_EXTS = new Set<string>([...VIDEO_EXTS, ...AUDIO_EXTS]);
/** 暴露给宿主文件查看器注册的扩展名清单（同时覆盖小写与大写后缀） */
export const FILE_VIEWER_EXTENSIONS: string[] = [
  ...VIDEO_EXTS,
  ...AUDIO_EXTS,
  ...VIDEO_EXTS.map((ext) => ext.toUpperCase()),
  ...AUDIO_EXTS.map((ext) => ext.toUpperCase()),
];

const VIDEO_EXT_SET = new Set<string>(VIDEO_EXTS);

const MEDIA_MIME_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  // QuickTime .mov 与 MP4 同属 ISO BMFF 容器，Chromium 对 video/quicktime 兼容性差，改为 video/mp4 可避免 <video> 拒播
  '.mov': 'video/mp4',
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
};

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, x-sidecar-token',
  'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
};

export type MediaKind = 'video' | 'audio';

export interface AudioPref {
  muted: boolean;
  volume: number; // 0 ~ 1
  playbackRate: number; // 0.5 ~ 2
}

export interface ProjectAudioPref extends AudioPref {
  projectKey: string;
  projectName: string;
  updatedAt: number;
}

export interface EffectiveAudioPref extends AudioPref {
  inheritedFrom: 'project' | 'global';
}

export interface ProjectInfo {
  projectKey: string;
  projectName: string;
}

export interface MediaMetadata {
  width: number;
  height: number;
  fps: number;
  duration: number;
  videoCodec: string;
  audioCodec: string;
  hasAudio: boolean;
  bitrate: number;
  sampleRate: number;
  channels: number;
}

export interface PersistedState {
  recentFiles: string[];
  recentRoots: string[];
  lastFile: string;
  audioScope: 'project' | 'global';
  globalAudioPref: AudioPref;
  projectPrefs: Record<string, ProjectAudioPref>;
}

export interface MediaFileInfo {
  fileId: string;
  path: string;
  name: string;
  ext: string;
  kind: MediaKind;
  contentType: string;
  size: number;
  mtimeMs: number;
  streamUrl: string;
  resumeTimeSec?: number;
}

export interface SiblingMediaItem {
  path: string;
  name: string;
  kind: MediaKind;
}

export interface MediaCandidate {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  source: 'uri' | 'transcript' | 'recent' | 'roots' | 'brain' | 'spotlight';
}

export interface ResolveMediaResult {
  strategy: 'uri' | 'transcript' | 'recent' | 'roots' | 'brain' | 'spotlight' | 'none';
  bestPath: string;
  candidates: MediaCandidate[];
}

export interface MediaHttpHandle {
  server: Server;
  port: number;
  origin: string;
  token: string;
  registry: MediaRegistry;
  close: () => Promise<void>;
}

export interface RootScanSpec {
  dir: string;
  maxDepth: number;
}

/** 限制数值范围并兜底默认值 */
export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

/** 创建默认全局音频偏好（默认开启声音，解决原版每次默认静音痛点） */
export function createDefaultAudioPref(): AudioPref {
  return {
    muted: false,
    volume: 0.85,
    playbackRate: 1,
  };
}

/** 创建默认持久化状态 */
export function createDefaultState(): PersistedState {
  return {
    recentFiles: [],
    recentRoots: [],
    lastFile: '',
    audioScope: 'project',
    globalAudioPref: createDefaultAudioPref(),
    projectPrefs: {},
  };
}

/** 读取持久化状态（兼容旧版字段缺失），失败时回退默认值 */
export function loadPersistedState(statePath: string): PersistedState {
  const defaults = createDefaultState();
  try {
    if (!existsSync(statePath)) {
      return defaults;
    }
    const parsed = JSON.parse(readFileSync(statePath, 'utf-8')) as Partial<PersistedState>;
    const rawGlobal = parsed.globalAudioPref;
    const globalAudioPref: AudioPref = {
      muted: typeof rawGlobal?.muted === 'boolean' ? rawGlobal.muted : defaults.globalAudioPref.muted,
      volume: clampNumber(rawGlobal?.volume, 0, 1, defaults.globalAudioPref.volume),
      playbackRate: clampNumber(rawGlobal?.playbackRate, 0.5, 2, defaults.globalAudioPref.playbackRate),
    };

    const projectPrefs: Record<string, ProjectAudioPref> = {};
    if (parsed.projectPrefs && typeof parsed.projectPrefs === 'object') {
      for (const [key, entry] of Object.entries(parsed.projectPrefs)) {
        if (!entry || typeof entry !== 'object') continue;
        projectPrefs[key] = {
          projectKey: typeof entry.projectKey === 'string' && entry.projectKey ? entry.projectKey : key,
          projectName: typeof entry.projectName === 'string' && entry.projectName ? entry.projectName : basename(key),
          muted: typeof entry.muted === 'boolean' ? entry.muted : globalAudioPref.muted,
          volume: clampNumber(entry.volume, 0, 1, globalAudioPref.volume),
          playbackRate: clampNumber(entry.playbackRate, 0.5, 2, globalAudioPref.playbackRate),
          updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
        };
      }
    }

    return {
      recentFiles: Array.isArray(parsed.recentFiles)
        ? parsed.recentFiles.filter((item): item is string => typeof item === 'string')
        : [],
      recentRoots: Array.isArray(parsed.recentRoots)
        ? parsed.recentRoots.filter((item): item is string => typeof item === 'string')
        : [],
      lastFile: typeof parsed.lastFile === 'string' ? parsed.lastFile : '',
      audioScope: parsed.audioScope === 'global' ? 'global' : 'project',
      globalAudioPref,
      projectPrefs,
    };
  } catch (err) {
    console.error('[local-media-preview] 读取状态文件失败，使用默认状态:', err);
    return defaults;
  }
}

/** 保存持久化状态（内容去重跳过无变化写盘 + 临时文件原子替换） */
export function savePersistedState(statePath: string, state: PersistedState): void {
  let tmpPath = '';
  try {
    const serialized = JSON.stringify(state, null, 2);
    if (lastSavedStateJsonByPath.get(statePath) === serialized && existsSync(statePath)) {
      return;
    }
    mkdirSync(dirname(statePath), { recursive: true });
    tmpPath = `${statePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmpPath, serialized, 'utf-8');
    renameSync(tmpPath, statePath);
    lastSavedStateJsonByPath.set(statePath, serialized);
  } catch (err) {
    if (tmpPath) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // 忽略临时文件清理失败
      }
    }
    console.error('[local-media-preview] 保存状态文件失败:', err);
  }
}

/** 置顶去重并截断列表 */
export function pushRecentUnique(list: string[], item: string, limit: number): string[] {
  return [item, ...list.filter((existing) => existing !== item)].slice(0, limit);
}

/** 判断是否为支持的音视频文件名 */
export function isMediaFilename(filePath: string): boolean {
  return SUPPORTED_MEDIA_EXTS.has(extname(filePath).toLowerCase());
}

/** 判断媒体类型（视频 / 音频） */
export function getMediaKind(filePath: string): MediaKind {
  return VIDEO_EXT_SET.has(extname(filePath).toLowerCase()) ? 'video' : 'audio';
}

/** 获取音视频 MIME 类型 */
export function getMediaMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MEDIA_MIME_TYPES[ext] ?? 'application/octet-stream';
}

/** 安全解析 realpath，失败时回退 resolve */
export function resolveRealPathSafely(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/** 剥离成对首尾单引号或双引号 */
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

/** 将 file:// URI 或本地绝对路径（支持 ~ 展开、首尾引号与 shell 转义空格）解析为规范绝对路径 */
export function resolveInputPath(rawInput: string): string | null {
  const trimmed = stripOuterQuotes(rawInput.trim());
  if (!trimmed) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return resolve(fileURLToPath(trimmed));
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

/** 判断路径是否位于目标目录内部 */
export function isPathInsideRoot(candidatePath: string, rootDir: string): boolean {
  const absCandidate = resolve(candidatePath);
  const absRoot = resolve(rootDir);
  if (absCandidate === absRoot) {
    return true;
  }
  const prefix = absRoot.endsWith(sep) ? absRoot : `${absRoot}${sep}`;
  return absCandidate.startsWith(prefix);
}

/** 获取拒绝访问的敏感目录黑名单 */
function getBlockedPrefixes(): string[] {
  const home = homedir();
  return [
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.gnupg'),
    join(home, 'Library', 'Keychains'),
    '/etc',
    '/private/etc',
    '/System',
    '/Library/Keychains',
    '/private/var/db',
  ];
}

/** 校验路径是否允许访问（拦截系统敏感目录与凭据目录） */
export function isPathAllowed(rawPath: string): boolean {
  const absPath = resolve(rawPath);
  const realPath = resolveRealPathSafely(absPath);
  const blocked = getBlockedPrefixes();

  for (const prefix of blocked) {
    if (isPathInsideRoot(absPath, prefix) || isPathInsideRoot(realPath, prefix)) {
      return false;
    }
  }

  const segments = realPath.split(sep);
  if (segments.includes('.system_generated')) {
    return false;
  }
  return true;
}

/** 校验纯文件名是否安全（禁止路径分隔符与控制字符） */
export function isSafeFilename(name: string): boolean {
  if (!name || name === '.' || name === '..') {
    return false;
  }
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
    return false;
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    return false;
  }
  return true;
}

/** 将媒体绝对路径校验为合法可读本地音视频文件 */
export function validateMediaFilePath(rawFilePath: string): string {
  const absFile = resolveInputPath(rawFilePath);
  if (!absFile) {
    throw new Error('媒体路径必须是有效的本地绝对路径或 file:// URI');
  }
  if (!isPathAllowed(absFile)) {
    throw new Error('安全限制：禁止访问系统敏感目录或凭据路径');
  }
  if (!existsSync(absFile)) {
    throw new Error(`媒体文件不存在：${absFile}`);
  }
  const st = statSync(absFile);
  if (!st.isFile()) {
    throw new Error(`目标路径不是普通文件：${absFile}`);
  }
  if (!isMediaFilename(absFile)) {
    throw new Error(`不支持的媒体格式：${basename(absFile)}`);
  }
  const realFile = resolveRealPathSafely(absFile);
  if (!isPathAllowed(realFile)) {
    throw new Error('安全限制：符号链接目标位于禁止访问目录');
  }
  return realFile;
}

/** 计算稳定单文件 ID（sha256(realPath).slice(0, 16)） */
export function computeFileId(realPath: string): string {
  return createHash('sha256').update(realPath).digest('hex').slice(0, 16);
}

/** 读取用户可选配置的 LMP_SCAN_ROOTS 环境变量目录列表 */
function getConfiguredScanRoots(): string[] {
  const raw = process.env.LMP_SCAN_ROOTS ?? '';
  if (!raw.trim()) {
    return [];
  }
  return raw
    .split(delimiter)
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && isAbsolute(item));
}

/**
 * 识别媒体文件所属项目，用于按项目隔离声音/音量/倍速记忆
 * 规则：
 * 1. 从父目录向上查找最近的 .git（目录或文件，兼容 git worktree）；
 * 2. 若无 .git，检查是否落在 knownRoots 或 LMP_SCAN_ROOTS 环境变量目录下的第一层子目录；
 * 3. 否则取父目录；若父目录属于常见产物目录（output/.tmp/dist 等），再向上取一级（不越过 ~）。
 */
export function detectProjectForFile(realFilePath: string, knownRoots: string[] = []): ProjectInfo {
  const realFile = resolveRealPathSafely(realFilePath);
  const homeReal = resolveRealPathSafely(homedir());
  const startDir = dirname(realFile);

  // 1. 向上查找 .git 标记（停在用户主目录或磁盘根目录）
  let cursor = startDir;
  while (cursor && cursor !== dirname(cursor)) {
    try {
      if (existsSync(join(cursor, '.git'))) {
        return {
          projectKey: cursor,
          projectName: basename(cursor) || cursor,
        };
      }
    } catch {
      // 忽略权限异常
    }
    if (cursor === homeReal) {
      break;
    }
    cursor = dirname(cursor);
  }

  // 2. 检查已知根容器与 LMP_SCAN_ROOTS 环境变量下的第一层子目录
  const containerRoots = [...knownRoots, ...getConfiguredScanRoots()]
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && isAbsolute(item));

  let bestRoot = '';
  let bestChildDir = '';
  for (const rawContainer of containerRoots) {
    const realContainer = resolveRealPathSafely(rawContainer);
    if (!isPathInsideRoot(startDir, realContainer)) {
      continue;
    }
    if (realContainer.length <= bestRoot.length) {
      continue;
    }
    const rel = startDir.slice(realContainer.length).replace(/^[\\/]+/, '');
    const firstSegment = rel.split(sep).find((seg) => seg.length > 0);
    if (firstSegment) {
      bestRoot = realContainer;
      bestChildDir = join(realContainer, firstSegment);
    }
  }
  if (bestChildDir) {
    return {
      projectKey: bestChildDir,
      projectName: basename(bestChildDir) || bestChildDir,
    };
  }

  // 3. 兜底取父目录，通用产物目录向上提一级（不越过 ~）
  let fallbackDir = startDir;
  const dirNameLower = basename(fallbackDir).toLowerCase();
  const parentDir = dirname(fallbackDir);
  if (
    GENERIC_ARTIFACT_DIRS.has(dirNameLower) &&
    parentDir &&
    parentDir !== fallbackDir &&
    parentDir !== dirname(parentDir) &&
    (isPathInsideRoot(parentDir, homeReal) || !isPathInsideRoot(fallbackDir, homeReal))
  ) {
    fallbackDir = parentDir;
  }

  return {
    projectKey: fallbackDir,
    projectName: basename(fallbackDir) || fallbackDir,
  };
}

/** 计算当前文件生效的音频偏好（按项目优先或全局统一） */
export function resolveEffectiveAudioPref(
  state: PersistedState,
  projectInfo: ProjectInfo
): EffectiveAudioPref {
  if (state.audioScope === 'project') {
    const proj = state.projectPrefs[projectInfo.projectKey];
    if (proj) {
      return {
        muted: proj.muted,
        volume: clampNumber(proj.volume, 0, 1, state.globalAudioPref.volume),
        playbackRate: clampNumber(proj.playbackRate, 0.5, 2, state.globalAudioPref.playbackRate),
        inheritedFrom: 'project',
      };
    }
  }
  return {
    muted: state.globalAudioPref.muted,
    volume: clampNumber(state.globalAudioPref.volume, 0, 1, 0.85),
    playbackRate: clampNumber(state.globalAudioPref.playbackRate, 0.5, 2, 1),
    inheritedFrom: 'global',
  };
}

/** 解析 ffprobe 分数字符串（如 "30/1"、"30000/1001"）为浮点数 */
function parseFraction(raw: unknown): number {
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0/0') return 0;
  const parts = trimmed.split('/');
  if (parts.length === 2) {
    const num = Number.parseFloat(parts[0]);
    const den = Number.parseFloat(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 1000) / 1000;
    }
    return 0;
  }
  const val = Number.parseFloat(trimmed);
  return Number.isFinite(val) ? val : 0;
}

/** 使用 ffprobe 快速探测音视频流元数据（按路径+大小+修改时间内存缓存，失败静默返回 null） */
const defaultProbes = new ChildTasks();
const probes = new WeakMap<ChildTasks, Map<string, Promise<MediaMetadata | null>>>();
export async function probeMediaMetadata(realPath: string, group = defaultProbes): Promise<MediaMetadata | null> {
  try {
    const st = statSync(realPath);
    const cacheKey = [realPath, st.size, st.mtimeMs, st.ctimeMs].join('|');
    const cached = metadataCache.get(cacheKey);
    if (cached) return cached;
    const probing = probes.get(group) ?? new Map<string, Promise<MediaMetadata | null>>();
    probes.set(group, probing);
    const current = probing.get(cacheKey);
    if (current) return current;
    if (probing.size >= 4) return null;
    const pending = probeOnce(realPath, cacheKey, group).finally(() => probing.delete(cacheKey));
    probing.set(cacheKey, pending);
    return pending;
  } catch {
    return null;
  }
}

async function probeOnce(realPath: string, cacheKey: string, group: ChildTasks): Promise<MediaMetadata | null> {
  try {
    const { stdout } = await group.run(
      'ffprobe',
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', realPath],
      {
        encoding: 'utf-8',
        timeout: 2500,
        maxBuffer: 2 * 1024 * 1024,
      }
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<Record<string, unknown>>;
      format?: Record<string, unknown>;
    };
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const format = parsed.format ?? {};

    const durationRaw =
      (typeof format.duration === 'string' && format.duration) ||
      (typeof videoStream?.duration === 'string' && videoStream.duration) ||
      (typeof audioStream?.duration === 'string' && audioStream.duration) ||
      '0';
    const duration = Number.parseFloat(durationRaw);
    const bitrateRaw = typeof format.bit_rate === 'string' ? Number.parseInt(format.bit_rate, 10) : 0;
    const sampleRateRaw =
      typeof audioStream?.sample_rate === 'string' ? Number.parseInt(audioStream.sample_rate, 10) : 0;
    const fpsAvg = parseFraction(videoStream?.avg_frame_rate);
    const fpsNominal = parseFraction(videoStream?.r_frame_rate);

    const metadata: MediaMetadata = {
      width: typeof videoStream?.width === 'number' ? videoStream.width : 0,
      height: typeof videoStream?.height === 'number' ? videoStream.height : 0,
      fps: fpsAvg > 0 ? fpsAvg : fpsNominal,
      duration: Number.isFinite(duration) ? duration : 0,
      videoCodec: typeof videoStream?.codec_name === 'string' ? videoStream.codec_name : '',
      audioCodec: typeof audioStream?.codec_name === 'string' ? audioStream.codec_name : '',
      hasAudio: Boolean(audioStream),
      bitrate: Number.isFinite(bitrateRaw) ? bitrateRaw : 0,
      sampleRate: Number.isFinite(sampleRateRaw) ? sampleRateRaw : 0,
      channels: typeof audioStream?.channels === 'number' ? audioStream.channels : 0,
    };

    if (cacheKey) {
      if (metadataCache.size >= MAX_METADATA_CACHE_ENTRIES) {
        const oldestKey = metadataCache.keys().next().value;
        if (oldestKey !== undefined) {
          metadataCache.delete(oldestKey);
        }
      }
      metadataCache.set(cacheKey, metadata);
    }

    return metadata;
  } catch {
    return null;
  }
}

/** 列出目标媒体文件同目录下的所有允许访问的音视频文件（单层非递归、自然序、最多 200 条） */
export function listSiblingMediaFiles(realFilePath: string): SiblingMediaItem[] {
  const dir = dirname(realFilePath);
  if (!dir || !existsSync(dir) || !isPathAllowed(dir)) {
    return [];
  }

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const items: SiblingMediaItem[] = [];
  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
  entries = entries.filter(entry => isMediaFilename(entry.name)).sort((a,b) => collator.compare(a.name,b.name));
  for (const entry of entries) {
    if (items.length === MAX_SIBLING_FILES) break;
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      continue;
    }
    if (!isMediaFilename(entry.name)) {
      continue;
    }
    const candidatePath = join(dir, entry.name);
    if (!isPathAllowed(candidatePath)) {
      continue;
    }
    try {
      const st = statSync(candidatePath);
      if (!st.isFile()) {
        continue;
      }
      const realPath = resolveRealPathSafely(candidatePath);
      if (!isPathAllowed(realPath) || seen.has(realPath)) {
        continue;
      }
      seen.add(realPath);
      items.push({
        path: realPath,
        name: basename(realPath),
        kind: getMediaKind(realPath),
      });
    } catch {
      // 忽略损坏符号链接或无权读取文件
    }
  }

  return items.sort((a, b) => collator.compare(a.name, b.name));
}

/** 单文件媒体注册表：仅暴露显式注册的单个音视频文件 */
export class MediaRegistry {
  #entries = new Map<string, MediaFileInfo>();

  register(rawFilePath: string): MediaFileInfo {
    const realPath = validateMediaFilePath(rawFilePath);
    const st = statSync(realPath);
    const fileId = computeFileId(realPath);
    const info: MediaFileInfo = {
      fileId,
      path: realPath,
      name: basename(realPath),
      ext: extname(realPath).toLowerCase(),
      kind: getMediaKind(realPath),
      contentType: getMediaMimeType(realPath),
      size: st.size,
      mtimeMs: st.mtimeMs,
      streamUrl: `/media/${fileId}`,
    };
    putRecent(this.#entries, fileId, info, 1024);
    return info;
  }

  getInfo(fileId: string): MediaFileInfo | undefined {
    return this.#entries.get(fileId);
  }

  getPath(fileId: string): string | undefined {
    return this.getInfo(fileId)?.path;
  }
}

export type ParsedRangeResult =
  | { ok: true; start: number; end: number }
  | { ok: false };

/**
 * 解析 HTTP Range 请求头（支持 bytes=start-end、bytes=start-、bytes=-suffix）
 * 仅处理单个字节范围，多范围或越界返回 ok: false（触发 416）
 */
export function parseByteRange(rangeHeader: string, fileSize: number): ParsedRangeResult {
  if (fileSize <= 0) {
    return { ok: false };
  }
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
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
    const start = Math.max(0, fileSize - suffix);
    return { ok: true, start, end: fileSize - 1 };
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
  const end = Math.min(parsedEnd, fileSize - 1);
  return { ok: true, start, end };
}

/** 从请求头或查询参数提取 token */
function extractRequestToken(req: IncomingMessage, url: URL): string {
  const headerVal = req.headers['x-sidecar-token'];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return headerVal.trim();
  }
  const queryVal = url.searchParams.get('token');
  return queryVal ? queryVal.trim() : '';
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...CORS_HEADERS,
  });
  res.end(JSON.stringify(payload));
}

/** 处理 /media/<fileId> 的 GET / HEAD 流式请求（含 CORS 与 Range 206） */
function handleMediaRequest(
  req: IncomingMessage,
  res: ServerResponse,
  registry: MediaRegistry,
  fileId: string,
  method: string
): void {
  if (!/^[a-f0-9]{16}$/.test(fileId)) {
    sendJson(res, 404, { error: '非法的媒体文件标识' });
    return;
  }
  const realPath = registry.getPath(fileId);
  if (!realPath || !isPathAllowed(realPath) || !existsSync(realPath)) {
    sendJson(res, 404, { error: '目标媒体文件未注册或不存在' });
    return;
  }

  let st;
  try {
    st = statSync(realPath);
    if (!st.isFile()) {
      sendJson(res, 404, { error: '目标不是普通文件' });
      return;
    }
  } catch (err) {
    console.error('[local-media-preview] 读取媒体文件状态失败:', err);
    sendJson(res, 500, { error: '读取媒体文件状态失败' });
    return;
  }

  const fileSize = st.size;
  const contentType = getMediaMimeType(realPath);
  const etag = `"${fileId}-${fileSize}-${Math.trunc(st.mtimeMs)}"`;
  const rangeHeader = req.headers.range;

  if (typeof rangeHeader === 'string' && rangeHeader.trim().length > 0) {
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
      'Cache-Control': MEDIA_CACHE_CONTROL,
      ETag: etag,
      ...CORS_HEADERS,
    });

    if (method === 'HEAD') {
      res.end();
      return;
    }

    void sendFileStream(realPath, res, { start, end });
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': fileSize,
    'Accept-Ranges': 'bytes',
    'Cache-Control': MEDIA_CACHE_CONTROL,
    ETag: etag,
    ...CORS_HEADERS,
  });

  if (method === 'HEAD') {
    res.end();
    return;
  }

  void sendFileStream(realPath, res);
}

/** 仅接受已注册视频当前版本的进度，避免旧面板覆盖重新导出的文件。 */
function saveVideoProgress(
  res: ServerResponse,
  file: MediaFileInfo | undefined,
  params: URLSearchParams,
  store: VideoProgressStore
): void {
  if (file?.kind !== 'video') {
    sendJson(res, 404, { error: '未注册的视频' });
    return;
  }
  if (params.get('v') !== String(file.mtimeMs) || params.get('size') !== String(file.size)) {
    sendJson(res, 409, { error: '视频版本已变化' });
    return;
  }
  const seconds = Number(params.get('seconds')?.trim() || NaN);
  const updatedAt = Number(params.get('updatedAt') || NaN);
  if (!Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(updatedAt) ||
      updatedAt <= 0 || updatedAt > Date.now() + 60_000) {
    sendJson(res, 400, { error: '播放进度无效' });
    return;
  }
  try {
    store.save(file, seconds, updatedAt);
    sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error('[local-media-preview] 保存视频播放进度失败:', err);
    sendJson(res, 500, { error: '无法保存视频进度' });
  }
}

/** 启动仅监听 127.0.0.1 的 HTTP Range 媒体服务（支持 CORS 预检） */
export async function startMediaHttpServer(options: {
  port?: number;
  token?: string;
  registry?: MediaRegistry;
  videoProgress?: VideoProgressStore;
} = {}): Promise<MediaHttpHandle> {
  const port = options.port ?? 0;
  const token = options.token ?? randomBytes(16).toString('hex');
  const registry = options.registry ?? new MediaRegistry();
  let listeningPort = port;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url || '/', `http://${BIND_HOST}:${listeningPort || 80}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS' && pathname.startsWith('/media/')) {
      res.writeHead(204, {
        ...CORS_HEADERS,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, port: listeningPort });
      return;
    }

    if (pathname.startsWith('/media/')) {
      const requestToken = extractRequestToken(req, reqUrl);
      if (token && requestToken !== token) {
        sendJson(res, 401, { error: '未授权访问，缺少或无效的令牌' });
        return;
      }
      if (method === 'GET' || method === 'HEAD') {
        handleMediaRequest(req, res, registry, pathname.slice('/media/'.length), method);
        return;
      }
      const match = /^\/media\/([a-f0-9]{16})\/progress$/.exec(pathname);
      if (method === 'POST' && match && options.videoProgress) {
        saveVideoProgress(res, registry.getInfo(match[1]), reqUrl.searchParams, options.videoProgress);
        return;
      }
    }

    sendJson(res, 404, { error: '未找到请求的路由' });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, BIND_HOST, () => {
      server.off('error', rejectListen);
      const addr = server.address();
      listeningPort = typeof addr === 'object' && addr ? addr.port : port;
      console.error(`[local-media-preview] HTTP Range 媒体服务已启动: http://${BIND_HOST}:${listeningPort}`);
      resolveListen();
    });
  });

  const close = (): Promise<void> =>
    closeHttpServerGracefully(server, { timeoutMs: 1500, forceImmediately: true });

  return {
    server,
    port: listeningPort,
    origin: `http://${BIND_HOST}:${listeningPort}`,
    token,
    registry,
    close,
  };
}

/** 构造合法候选媒体记录，无效或无权限则返回 null */
function toMediaCandidate(
  rawPath: string,
  source: MediaCandidate['source']
): MediaCandidate | null {
  try {
    const absPath = resolve(rawPath);
    if (!isPathAllowed(absPath) || !isMediaFilename(absPath) || !existsSync(absPath)) {
      return null;
    }
    const st = statSync(absPath);
    if (!st.isFile()) {
      return null;
    }
    const realPath = resolveRealPathSafely(absPath);
    if (!isPathAllowed(realPath)) {
      return null;
    }
    return {
      path: realPath,
      name: basename(realPath),
      size: st.size,
      mtimeMs: st.mtimeMs,
      source,
    };
  } catch {
    return null;
  }
}

/** 收集常用本地回退扫描根目录及各自深度上限（解决隐藏目录与无 roots 会话漏定位问题） */
export function getDefaultFallbackRoots(): RootScanSpec[] {
  const home = homedir();
  const configured: RootScanSpec[] = getConfiguredScanRoots().map((dir) => ({
    dir,
    maxDepth: 5,
  }));
  const candidates: RootScanSpec[] = [
    ...configured,
    { dir: join(home, 'Desktop'), maxDepth: 3 },
    { dir: join(home, 'Documents'), maxDepth: 3 },
    { dir: join(home, 'Downloads'), maxDepth: 2 },
    { dir: join(home, 'Movies'), maxDepth: 2 },
    { dir: join(home, 'Music'), maxDepth: 2 },
  ];

  const seen = new Set<string>();
  const result: RootScanSpec[] = [];
  for (const item of candidates) {
    const raw = item.dir.trim();
    if (!raw || !isAbsolute(raw)) continue;
    const realDir = resolveRealPathSafely(raw);
    if (seen.has(realDir) || !isPathAllowed(realDir) || !existsSync(realDir)) continue;
    try {
      if (statSync(realDir).isDirectory()) {
        seen.add(realDir);
        result.push({ dir: realDir, maxDepth: item.maxDepth });
      }
    } catch {
      // 忽略不可访问目录
    }
  }
  return result;
}

/** 比较文件名是否相等（Unicode NFC 归一化 + 忽略大小写） */
function isSameFilename(a: string, b: string): boolean {
  return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
}

function normalizeBaseNameKey(fileName: string): string {
  return fileName.normalize('NFC').toLowerCase();
}

/** 轻量路径敏感前缀检查（热循环零 realpathSync） */
function isPathAllowedFast(absPath: string): boolean {
  const blocked = getBlockedPrefixes();
  for (const prefix of blocked) {
    if (isPathInsideRoot(absPath, prefix)) {
      return false;
    }
  }
  if (absPath.split(sep).includes('.system_generated')) {
    return false;
  }
  return true;
}

/** 显式失效指定根目录或全部根目录的媒体索引缓存 */
export function invalidateMediaIndex(rootDir?: string): void {
  if (!rootDir) {
    mediaIndexCache.clear();
    return;
  }
  const realRoot = resolveRealPathSafely(resolve(rootDir));
  mediaIndexCache.delete(realRoot);
  mediaIndexCache.delete(resolve(rootDir));
}

function getFreshMediaIndex(rootReal: string, requiredDepth: number): MediaIndexCacheEntry | null {
  const cached = mediaIndexCache.get(rootReal);
  if (!cached) return null;
  if (Date.now() - cached.builtAt > MEDIA_INDEX_TTL_MS) {
    mediaIndexCache.delete(rootReal);
    return null;
  }
  if (cached.maxDepth < requiredDepth) {
    return null;
  }
  try {
    const st = statSync(rootReal);
    if (!st.isDirectory() || st.mtimeMs !== cached.rootMtimeMs) {
      mediaIndexCache.delete(rootReal);
      return null;
    }
    for (const item of cached.dirMtimes) {
      const dst = statSync(item.dir);
      if (dst.mtimeMs !== item.mtimeMs) {
        mediaIndexCache.delete(rootReal);
        return null;
      }
    }
  } catch {
    mediaIndexCache.delete(rootReal);
    return null;
  }
  return cached;
}

function pushIndexEntry(
  byBaseName: Map<string, IndexedMediaEntry[]>,
  entry: IndexedMediaEntry
): void {
  const key = normalizeBaseNameKey(entry.name);
  let bucket = byBaseName.get(key);
  if (!bucket) {
    bucket = [];
    byBaseName.set(key, bucket);
  }
  bucket.push(entry);
}

/** 同步构建指定根目录的媒体索引（仅在 symlink 时调用 realpathSync；超预算返回 null 不落脏缓存） */
function buildMediaIndexSync(
  rootReal: string,
  maxDepth = MAX_INDEX_DEPTH,
  deadlineMs?: number
): MediaIndexCacheEntry | null {
  if (!isPathAllowedFast(rootReal)) return null;
  let rootMtimeMs = 0;
  try {
    const st = statSync(rootReal);
    if (!st.isDirectory()) return null;
    rootMtimeMs = st.mtimeMs;
  } catch {
    return null;
  }

  const byBaseName = new Map<string, IndexedMediaEntry[]>();
  const dirMtimes: Array<{ dir: string; mtimeMs: number }> = [];
  const visitedDirs = new Set<string>([rootReal]);
  const scan = new DirectoryScan();
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootReal, depth: 0 }];
  let totalFiles = 0;
  let completed = true;

  while (stack.length > 0 && totalFiles < MAX_INDEX_FILES) {
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      completed = false;
      break;
    }
    if (scan.exhausted) break;
    const current = stack.pop();
    if (!current) continue;
    if (
      current.dir !== rootReal &&
      dirMtimes.length < MAX_TRACKED_DIRS &&
      (current.depth <= 1 || visitedDirs.size <= MAX_TRACKED_DIRS)
    ) {
      try {
        dirMtimes.push({ dir: current.dir, mtimeMs: statSync(current.dir).mtimeMs });
      } catch {
        // 忽略目录 stat 异常
      }
    }
    for (const entry of scan.read(current.dir)) {
      if (totalFiles >= MAX_INDEX_FILES) {
        completed = false;
        break;
      }
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        completed = false;
        break;
      }
      const name = entry.name;
      const fullPath = join(current.dir, name);

      if (entry.isSymbolicLink()) {
        // 仅对符号链接做 realpath 越界与安全校验
        const resolvedLink = resolveRealPathSafely(fullPath);
        if (!isPathInsideRoot(resolvedLink, rootReal) || !isPathAllowed(resolvedLink)) {
          continue;
        }
        try {
          const linkStat = statSync(resolvedLink);
          if (linkStat.isDirectory()) {
            if (current.depth < maxDepth && !SKIP_DIRS.has(name) && !visitedDirs.has(resolvedLink)) {
              visitedDirs.add(resolvedLink);
              stack.push({ dir: resolvedLink, depth: current.depth + 1 });
            }
          } else if (linkStat.isFile() && isMediaFilename(name)) {
            totalFiles += 1;
            pushIndexEntry(byBaseName, { path: resolvedLink, name, depth: current.depth });
          }
        } catch {
          // 忽略坏软链
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (current.depth < maxDepth && !SKIP_DIRS.has(name) && isPathAllowedFast(fullPath)) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }

      if (entry.isFile() && isMediaFilename(name)) {
        totalFiles += 1;
        pushIndexEntry(byBaseName, { path: fullPath, name, depth: current.depth });
      }
    }
  }

  if (!completed) {
    return null;
  }

  const record: MediaIndexCacheEntry = {
    rootReal,
    rootMtimeMs,
    dirMtimes,
    builtAt: Date.now(),
    maxDepth,
    byBaseName,
    totalFiles,
  };
  setBoundedMapEntry(mediaIndexCache, rootReal, record, MAX_MEDIA_INDEX_ROOTS);
  return record;
}

/** 异步分片预热指定根目录的媒体索引（防并发重复，每 16 目录让出事件循环） */
export async function warmMediaIndexAsync(
  rootDir: string,
  maxDepth = MAX_INDEX_DEPTH
): Promise<void> {
  const trimmed = rootDir.trim();
  if (!trimmed || !isAbsolute(trimmed)) return;
  let rootReal: string;
  try {
    rootReal = await realpathAsync(resolve(trimmed));
  } catch {
    return;
  }
  if (!isPathAllowedFast(rootReal)) return;
  if (isBroadSystemDir(rootReal) || warmingMediaRoots.has(rootReal)) return;
  if (getFreshMediaIndex(rootReal, maxDepth)) return;

  warmingMediaRoots.add(rootReal);
  try {
    let rootMtimeMs = 0;
    try {
      const st = statSync(rootReal);
      if (!st.isDirectory()) return;
      rootMtimeMs = st.mtimeMs;
    } catch {
      return;
    }

    const byBaseName = new Map<string, IndexedMediaEntry[]>();
    const dirMtimes: Array<{ dir: string; mtimeMs: number }> = [];
    const visitedDirs = new Set<string>([rootReal]);
    const scan = new DirectoryScan();
    const stack: Array<{ dir: string; depth: number }> = [{ dir: rootReal, depth: 0 }];
    let totalFiles = 0;
    let dirCount = 0;

    while (!scan.exhausted && stack.length > 0 && totalFiles < MAX_INDEX_FILES) {
      const current = stack.pop();
      if (!current) continue;
      dirCount += 1;
      if (dirCount % 16 === 0) {
        await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      }
      if (
        current.dir !== rootReal &&
        dirMtimes.length < MAX_TRACKED_DIRS &&
        (current.depth <= 1 || visitedDirs.size <= MAX_TRACKED_DIRS)
      ) {
        try {
          dirMtimes.push({ dir: current.dir, mtimeMs: statSync(current.dir).mtimeMs });
        } catch {
          // 忽略目录 stat 异常
        }
      }

      for await (const entry of scan.readAsync(current.dir)) {
        if (totalFiles >= MAX_INDEX_FILES) break;
        const name = entry.name;
        const fullPath = join(current.dir, name);

        if (entry.isSymbolicLink()) {
          let resolvedLink: string;
          try {
            resolvedLink = await realpathAsync(fullPath);
          } catch {
            continue;
          }
          if (!isPathInsideRoot(resolvedLink, rootReal) || !isPathAllowed(resolvedLink)) {
            continue;
          }
          try {
            const linkStat = statSync(resolvedLink);
            if (linkStat.isDirectory()) {
              if (current.depth < maxDepth && !SKIP_DIRS.has(name) && !visitedDirs.has(resolvedLink)) {
                visitedDirs.add(resolvedLink);
                stack.push({ dir: resolvedLink, depth: current.depth + 1 });
              }
            } else if (linkStat.isFile() && isMediaFilename(name)) {
              totalFiles += 1;
              pushIndexEntry(byBaseName, { path: resolvedLink, name, depth: current.depth });
            }
          } catch {
            // 忽略坏软链
          }
          continue;
        }

        if (entry.isDirectory()) {
          if (current.depth < maxDepth && !SKIP_DIRS.has(name) && isPathAllowedFast(fullPath)) {
            stack.push({ dir: fullPath, depth: current.depth + 1 });
          }
          continue;
        }

        if (entry.isFile() && isMediaFilename(name)) {
          totalFiles += 1;
          pushIndexEntry(byBaseName, { path: fullPath, name, depth: current.depth });
        }
      }
    }

    setBoundedMapEntry(
      mediaIndexCache,
      rootReal,
      {
        rootReal,
        rootMtimeMs,
        dirMtimes,
        builtAt: Date.now(),
        maxDepth,
        byBaseName,
        totalFiles,
      },
      MAX_MEDIA_INDEX_ROOTS
    );
  } finally {
    warmingMediaRoots.delete(rootReal);
  }
}

/** 从 O(1) 目录媒体索引中查找同名候选（未缓存则有界构建并尝试写入缓存） */
function lookupMediaInDir(
  rootDir: string,
  targetName: string,
  source: MediaCandidate['source'],
  maxDepth = MAX_SCAN_DEPTH,
  deadlineMs?: number
): MediaCandidate[] {
  const rootAbs = resolve(rootDir);
  if (!isPathAllowedFast(rootAbs) || !existsSync(rootAbs)) {
    return [];
  }
  const rootReal = resolveRealPathSafely(rootAbs);
  if (!isPathAllowed(rootReal)) {
    return [];
  }

  const cached = getFreshMediaIndex(rootReal, maxDepth);
  if (cached) {
    const key = normalizeBaseNameKey(targetName);
    const bucket = cached.byBaseName.get(key);
    if (!bucket || bucket.length === 0) return [];
    const hits: MediaCandidate[] = [];
    for (const entry of bucket) {
      if (hits.length >= MAX_CANDIDATES) break;
      if (entry.depth > maxDepth) continue;
      const candidate = toMediaCandidate(entry.path, source);
      if (candidate) hits.push(candidate);
    }
    return hits;
  }

  // 缓存未命中：尝试在时间预算内完成同步构建以供后续 O(1) 命中；若超时则回退有界直扫
  const built = buildMediaIndexSync(rootReal, Math.max(maxDepth, MAX_INDEX_DEPTH), deadlineMs);
  if (built) {
    const key = normalizeBaseNameKey(targetName);
    const bucket = built.byBaseName.get(key);
    if (!bucket || bucket.length === 0) return [];
    const hits: MediaCandidate[] = [];
    for (const entry of bucket) {
      if (hits.length >= MAX_CANDIDATES) break;
      if (entry.depth > maxDepth) continue;
      const candidate = toMediaCandidate(entry.path, source);
      if (candidate) hits.push(candidate);
    }
    return hits;
  }

  return scanMatchingMediaInDir(rootReal, targetName, source, maxDepth, deadlineMs);
}

/** 获取 30s TTL 缓存的 brainDir 会话目录列表（按 mtimeMs 降序） */
function getBrainConvIndex(brainDir: string): BrainConvEntry[] {
  const rootAbs = resolve(brainDir);
  if (!isPathAllowedFast(rootAbs) || !existsSync(rootAbs)) {
    return [];
  }
  const brainReal = resolveRealPathSafely(rootAbs);
  if (!isPathAllowed(brainReal)) {
    return [];
  }

  let rootMtimeMs = 0;
  try {
    const st = statSync(brainReal);
    if (!st.isDirectory()) return [];
    rootMtimeMs = st.mtimeMs;
  } catch {
    return [];
  }

  const cached = brainConvCache.get(brainReal);
  if (
    cached &&
    Date.now() - cached.builtAt <= BRAIN_CACHE_TTL_MS &&
    cached.rootMtimeMs === rootMtimeMs
  ) {
    return cached.convDirs;
  }

  let entries;
  try {
    entries = readdirSync(brainReal, { withFileTypes: true });
  } catch {
    return [];
  }

  const convDirs: BrainConvEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name) || entry.name === 'tempmediaStorage') continue;
    const convDir = join(brainReal, entry.name);
    if (!isPathAllowedFast(convDir)) continue;
    try {
      const convStat = statSync(convDir);
      const uploadedDir = join(convDir, '.user_uploaded');
      const hasUploaded = existsSync(uploadedDir);
      const tp = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      const hasTranscript = existsSync(tp);
      convDirs.push({
        dir: convDir,
        mtimeMs: convStat.mtimeMs,
        uploadedDir: hasUploaded ? uploadedDir : null,
        transcriptPath: hasTranscript ? tp : null,
      });
    } catch {
      // 忽略不可访问会话目录
    }
  }

  convDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  setBoundedMapEntry(
    brainConvCache,
    brainReal,
    {
      brainReal,
      rootMtimeMs,
      builtAt: Date.now(),
      convDirs,
    },
    MAX_BRAIN_CONV_CACHE_ENTRIES
  );
  return convDirs;
}

/** 在指定根目录内有界深度扫描同名音视频文件（支持时间预算 deadlineMs，不跳过 .tmp 等临时工作目录） */
function scanMatchingMediaInDir(
  rootDir: string,
  targetName: string,
  source: MediaCandidate['source'],
  maxDepth = MAX_SCAN_DEPTH,
  deadlineMs?: number
): MediaCandidate[] {
  const hits: MediaCandidate[] = [];
  const rootAbs = resolve(rootDir);
  if (!isPathAllowedFast(rootAbs) || !existsSync(rootAbs)) {
    return hits;
  }

  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootAbs, depth: 0 }];
  while (stack.length > 0 && hits.length < MAX_CANDIDATES) {
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      break;
    }
    const current = stack.pop();
    if (!current) continue;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (hits.length >= MAX_CANDIDATES) break;
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) break;
      const fullPath = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && !SKIP_DIRS.has(entry.name) && isPathAllowedFast(fullPath)) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (entry.isFile() && isSameFilename(entry.name, targetName)) {
        const candidate = toMediaCandidate(fullPath, source);
        if (candidate) {
          hits.push(candidate);
        }
      }
    }
  }
  return hits;
}

/** 按会话目录最近修改时间降序扫描 brainDir，优先直查 .user_uploaded/<targetName>（复用 30s TTL 会话缓存） */
function scanBrainMediaCandidates(
  brainDir: string,
  targetName: string,
  deadlineMs: number
): MediaCandidate[] {
  const hits: MediaCandidate[] = [];
  const convDirs = getBrainConvIndex(brainDir);
  if (convDirs.length === 0) {
    return hits;
  }

  const seenPaths = new Set<string>();
  const pushHit = (candidate: MediaCandidate | null): void => {
    if (candidate && !seenPaths.has(candidate.path)) {
      seenPaths.add(candidate.path);
      hits.push(candidate);
    }
  };

  // 1. 优先直查全部会话的 .user_uploaded 目录；命中即返回，避免继续递归扫描数百个历史会话
  for (const { uploadedDir } of convDirs) {
    if (hits.length >= MAX_CANDIDATES || Date.now() >= deadlineMs) {
      break;
    }
    if (!uploadedDir) continue;
    try {
      for (const entry of readdirSync(uploadedDir, { withFileTypes: true })) {
        if (entry.isFile() && isSameFilename(entry.name, targetName)) {
          pushHit(toMediaCandidate(join(uploadedDir, entry.name), 'brain'));
        }
      }
    } catch {
      // 忽略无权访问的 .user_uploaded 目录
    }
  }
  if (hits.length > 0) {
    return hits;
  }

  // 2. .user_uploaded 未命中时，再按修改时间降序有界扫描各会话子目录
  for (const { dir: convDir } of convDirs) {
    if (hits.length >= MAX_CANDIDATES || Date.now() >= deadlineMs) {
      break;
    }
    const subHits = scanMatchingMediaInDir(convDir, targetName, 'brain', 4, deadlineMs);
    for (const subHit of subHits) {
      pushHit(subHit);
      if (hits.length >= MAX_CANDIDATES) break;
    }
  }

  return hits;
}

/** 通过 macOS Spotlight (mdfind) 按纯文件名快速查找本地同名音视频 */
async function findViaSpotlight(targetName: string): Promise<MediaCandidate[]> {
  if (process.platform !== 'darwin' || !isSafeFilename(targetName)) {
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
    const lines = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const hits: MediaCandidate[] = [];
    for (const line of lines) {
      const candidate = toMediaCandidate(line, 'spotlight');
      if (candidate) {
        hits.push(candidate);
      }
    }
    return hits;
  } catch (err) {
    console.error('[local-media-preview] Spotlight 查询失败:', err);
    return [];
  }
}

/** 判断目录是否为宽泛个人根目录或位于 brainDir 内部（区分活跃项目根与宽泛回退目录） */
function isBroadSystemDir(dirPath: string, brainDir?: string): boolean {
  const realDir = resolveRealPathSafely(dirPath);
  const home = homedir();
  const broadRoots = [
    home,
    join(home, 'Desktop'),
    join(home, 'Documents'),
    join(home, 'Downloads'),
    join(home, 'Movies'),
    join(home, 'Music'),
  ].map((d) => resolveRealPathSafely(d));
  if (broadRoots.includes(realDir)) {
    return true;
  }
  if (brainDir) {
    const realBrain = resolveRealPathSafely(brainDir);
    if (realDir === realBrain || realDir.startsWith(`${realBrain}${sep}`)) {
      return true;
    }
  }
  return false;
}

/** 仅直查 brainDir/<convId>/.user_uploaded/<targetName>（复用 30s TTL 会话缓存，按修改时间降序毫秒级返回） */
function scanBrainUploadedCandidates(
  brainDir: string,
  targetName: string,
  deadlineMs: number
): MediaCandidate[] {
  const hits: MediaCandidate[] = [];
  const convDirs = getBrainConvIndex(brainDir);
  if (convDirs.length === 0) {
    return hits;
  }

  const seenPaths = new Set<string>();
  for (const { uploadedDir } of convDirs) {
    if (hits.length >= MAX_CANDIDATES || Date.now() >= deadlineMs) break;
    if (!uploadedDir) continue;
    try {
      for (const entry of readdirSync(uploadedDir, { withFileTypes: true })) {
        if (entry.isFile() && isSameFilename(entry.name, targetName)) {
          const candidate = toMediaCandidate(join(uploadedDir, entry.name), 'brain');
          if (candidate && !seenPaths.has(candidate.path)) {
            seenPaths.add(candidate.path);
            hits.push(candidate);
          }
        }
      }
    } catch {
      // 忽略无权访问的 .user_uploaded 目录
    }
  }
  return hits;
}

/** 从最近活跃会话 transcript.jsonl 末尾精确提取聊天里引用的 file:// 同名媒体链接（复用 30s TTL 会话列表缓存） */
function scanTranscriptMediaReferences(
  brainDir: string,
  targetName: string
): {
  preferred: { candidate: MediaCandidate; transcriptMtimeMs: number } | null;
  hits: MediaCandidate[];
} {
  const hits: MediaCandidate[] = [];
  const convDirs = getBrainConvIndex(brainDir);
  if (convDirs.length === 0) {
    return { preferred: null, hits };
  }

  // 仅对最近活跃的前 30 个会话实时 statSync transcript.jsonl，避免扫描上千历史会话
  const transcripts: Array<{ path: string; mtimeMs: number; size: number }> = [];
  for (const entry of convDirs.slice(0, 30)) {
    const tp = entry.transcriptPath;
    if (!tp) continue;
    try {
      const st = statSync(tp);
      if (st.isFile() && st.size > 0) {
        transcripts.push({ path: tp, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch {
      // 忽略不存在或不可访问的日志文件
    }
  }

  transcripts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topTranscripts = transcripts.slice(0, 10);
  const seenPaths = new Set<string>();
  let preferred: { candidate: MediaCandidate; transcriptMtimeMs: number } | null = null;
  const maxTailBytes = 128 * 1024;
  // 先在字符集层面保留合法路径字符，再由 resolveInputPath 去除成对/尾部引号与括号
  const fileUriRe = /file:\/\/\/[^\s"'<>\\\]]+/g;

  for (const item of topTranscripts) {
    if (hits.length >= MAX_CANDIDATES) break;
    const readLen = Math.min(item.size, maxTailBytes);
    const startOffset = item.size - readLen;
    let tailText = '';
    let fd: number | null = null;
    try {
      fd = openSync(item.path, 'r');
      const buf = Buffer.alloc(readLen);
      readSync(fd, buf, 0, readLen, startOffset);
      tailText = buf.toString('utf-8');
    } catch {
      continue;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // 忽略关闭异常
        }
      }
    }

    const matches = tailText.match(fileUriRe);
    if (!matches || matches.length === 0) continue;
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      if (hits.length >= MAX_CANDIDATES) break;
      const rawMatch = matches[i].replace(/\)+$/, '');
      const decodedPath = resolveInputPath(rawMatch);
      if (!decodedPath || !isSameFilename(basename(decodedPath), targetName)) continue;
      const candidate = toMediaCandidate(decodedPath, 'transcript');
      if (!candidate) continue;
      if (!preferred) {
        preferred = { candidate, transcriptMtimeMs: item.mtimeMs };
      }
      if (!seenPaths.has(candidate.path)) {
        seenPaths.add(candidate.path);
        hits.push(candidate);
      }
    }
  }

  return { preferred, hits };
}

/** 按优先级去重反查音视频文件路径（绝不依赖 readServerResource 读取文件字节） */
export async function resolveMediaCandidates(params: {
  fileName?: string;
  resourceUri?: string;
  roots?: string[];
  recentRoots?: string[];
  recentFiles?: string[];
  brainDir?: string;
  enableSpotlight?: boolean;
  includeFallbackRoots?: boolean;
}): Promise<ResolveMediaResult> {
  const deduped = new Map<string, MediaCandidate>();
  const addCandidate = (candidate: MediaCandidate | null): boolean => {
    if (!candidate) return false;
    if (!deduped.has(candidate.path)) {
      deduped.set(candidate.path, candidate);
      return true;
    }
    return false;
  };

  const rawUri = params.resourceUri?.trim() || '';
  const rawName = params.fileName?.trim() || '';

  // 1. 直接解析 file:// URI 或本地绝对路径
  if (rawUri) {
    const uriPath = resolveInputPath(rawUri);
    if (uriPath) {
      const hit = toMediaCandidate(uriPath, 'uri');
      if (addCandidate(hit)) {
        const sorted = [...deduped.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
        return {
          strategy: 'uri',
          bestPath: sorted[0]?.path || '',
          candidates: sorted.slice(0, MAX_CANDIDATES),
        };
      }
    }
  }

  // 从 fileName 或 resourceUri 末尾提取安全纯文件名（先剥离查询参数与锚点）
  let targetName = rawName ? basename(rawName) : '';
  if (!targetName && rawUri) {
    const cleanUri = rawUri.split(/[?#]/)[0] || '';
    const tail = cleanUri.split('/').pop() || '';
    try {
      targetName = decodeURIComponent(tail);
    } catch {
      targetName = tail;
    }
  }

  if (!targetName || !isSafeFilename(targetName) || !isMediaFilename(targetName)) {
    return { strategy: 'none', bestPath: '', candidates: [] };
  }

  // 2. 多源收集活跃上下文候选（废除盲目单源短路，避免同名旧 recent 遮蔽新文件）
  // 2a. 从活跃会话 transcript.jsonl 末尾精确反查聊天里引用的 file:// 链接
  let preferredTranscript: { candidate: MediaCandidate; transcriptMtimeMs: number } | null = null;
  if (params.brainDir && existsSync(params.brainDir)) {
    const transcriptRes = scanTranscriptMediaReferences(params.brainDir, targetName);
    preferredTranscript = transcriptRes.preferred;
    for (const hit of transcriptRes.hits) {
      addCandidate(hit);
    }
  }

  // 2b. 检查最近打开文件及其同目录兄弟文件（仅纳入候选集合，不提前短路）
  const recentFiles = params.recentFiles ?? [];
  const checkedDirs = new Set<string>();
  for (const recent of recentFiles) {
    if (isSameFilename(basename(recent), targetName)) {
      addCandidate(toMediaCandidate(recent, 'recent'));
    }
    const dir = dirname(recent);
    if (dir && !checkedDirs.has(dir)) {
      checkedDirs.add(dir);
      addCandidate(toMediaCandidate(join(dir, targetName), 'recent'));
    }
  }

  // 2c. 活跃项目根目录有界快扫（覆盖刚生成未进 Spotlight 索引的新文件与 .tmp 隐藏目录）
  const explicitRoots = params.roots ?? [];
  const activeProjectRoots: string[] = [];
  const seenActiveRoots = new Set<string>();
  const pushActiveRoot = (rootDir: string) => {
    const trimmed = rootDir.trim();
    if (!trimmed) return;
    const real = resolveRealPathSafely(trimmed);
    if (seenActiveRoots.has(real) || !isPathAllowed(real) || !existsSync(real)) return;
    try {
      if (!statSync(real).isDirectory()) return;
    } catch {
      return;
    }
    seenActiveRoots.add(real);
    activeProjectRoots.push(real);
  };

  for (const rootDir of explicitRoots) {
    pushActiveRoot(rootDir);
  }
  const nonBroadRecentRoots = (params.recentRoots ?? [])
    .filter((r) => !isBroadSystemDir(r, params.brainDir))
    .slice(0, 3);
  for (const rootDir of nonBroadRecentRoots) {
    pushActiveRoot(rootDir);
  }
  for (const recent of recentFiles) {
    if (!isSameFilename(basename(recent), targetName)) continue;
    const projectKey = detectProjectForFile(recent, explicitRoots).projectKey;
    if (projectKey && !isBroadSystemDir(projectKey, params.brainDir)) {
      pushActiveRoot(projectKey);
    }
  }

  if (activeProjectRoots.length > 0) {
    const rootsDeadline = Date.now() + 250;
    for (const rootDir of activeProjectRoots) {
      if (Date.now() >= rootsDeadline) break;
      const hits = lookupMediaInDir(rootDir, targetName, 'roots', MAX_SCAN_DEPTH, rootsDeadline);
      for (const hit of hits) {
        addCandidate(hit);
      }
    }
  }

  // 2d. 快速检查 brainDir 各会话 .user_uploaded 目录
  if (params.brainDir && existsSync(params.brainDir)) {
    const uploadedHits = scanBrainUploadedCandidates(params.brainDir, targetName, Date.now() + 120);
    for (const hit of uploadedHits) {
      addCandidate(hit);
    }
  }

  // 2e. 无显式 roots 且无 transcript 命中时，补充 Spotlight 检索防止漏检全新项目同名文件
  if (
    deduped.size > 0 &&
    explicitRoots.length === 0 &&
    !preferredTranscript &&
    params.enableSpotlight !== false &&
    process.platform === 'darwin'
  ) {
    const spotlightHits = await findViaSpotlight(targetName);
    for (const hit of spotlightHits) {
      addCandidate(hit);
    }
  }

  // 3. 仅当活跃上下文零命中时，才执行全局降级兜底（Spotlight -> brain 深扫 -> recentRoots + fallbackRoots）
  if (deduped.size === 0) {
    if (params.enableSpotlight !== false && process.platform === 'darwin') {
      const spotlightHits = await findViaSpotlight(targetName);
      for (const hit of spotlightHits) {
        addCandidate(hit);
      }
    }

    if (deduped.size === 0 && params.brainDir && existsSync(params.brainDir)) {
      const brainHits = scanBrainMediaCandidates(params.brainDir, targetName, Date.now() + 300);
      for (const hit of brainHits) {
        addCandidate(hit);
      }
    }

    if (deduped.size === 0) {
      const fallbackDeadline = Date.now() + 300;
      const scanSpecs: RootScanSpec[] = [];
      const seenRoots = new Set<string>();
      const pushSpec = (dir: string, maxDepth: number) => {
        const real = resolveRealPathSafely(dir);
        if (!seenRoots.has(real) && isPathAllowed(real) && existsSync(real)) {
          seenRoots.add(real);
          scanSpecs.push({ dir: real, maxDepth });
        }
      };

      for (const savedRoot of params.recentRoots ?? []) {
        pushSpec(savedRoot, 5);
      }
      if (params.includeFallbackRoots !== false) {
        for (const fallback of getDefaultFallbackRoots()) {
          pushSpec(fallback.dir, fallback.maxDepth);
        }
      }

      for (const spec of scanSpecs) {
        if (Date.now() >= fallbackDeadline) break;
        const hits = lookupMediaInDir(spec.dir, targetName, 'roots', spec.maxDepth, fallbackDeadline);
        for (const hit of hits) {
          addCandidate(hit);
        }
      }
    }
  }

  // 4. 智能排序：活跃会话最近引用的链接仅在无更新产出文件时置顶，否则按 mtime 降序
  const allCandidates = [...deduped.values()];
  const maxMtimeMs = allCandidates.reduce((m, c) => Math.max(m, c.mtimeMs), 0);
  const pinPath =
    preferredTranscript && maxMtimeMs <= preferredTranscript.transcriptMtimeMs + 2000
      ? preferredTranscript.candidate.path
      : '';

  allCandidates.sort((a, b) => {
    if (pinPath) {
      if (a.path === pinPath && b.path !== pinPath) return -1;
      if (b.path === pinPath && a.path !== pinPath) return 1;
    }
    return b.mtimeMs - a.mtimeMs;
  });

  const sorted = allCandidates.slice(0, MAX_CANDIDATES);

  return {
    strategy: sorted[0]?.source ?? 'none',
    bestPath: sorted[0]?.path || '',
    candidates: sorted,
  };
}

export interface OpenWithApp {
  name: string;
  path: string;
  bundleId: string;
  isDefault: boolean;
}

export interface OpenWithAppsResult {
  defaultApp: OpenWithApp | null;
  apps: OpenWithApp[];
  canReveal: boolean;
}

export interface OpenExternalOptions {
  appPath?: string;
  bundleId?: string;
  reveal?: boolean;
}

const JXA_LIST_OPEN_APPS = `
ObjC.import("AppKit");
function run(argv) {
  var filePath = argv[0];
  var url = $.NSURL.fileURLWithPath(filePath);
  var ws = $.NSWorkspace.sharedWorkspace;
  var defUrl = ws.URLForApplicationToOpenURL(url);
  var defPath = defUrl ? ObjC.unwrap(defUrl.path) : "";
  var appUrls = ws.URLsForApplicationsToOpenURL(url);
  var apps = [];
  if (appUrls) {
    for (var i = 0; i < appUrls.count; i++) {
      var p = ObjC.unwrap(appUrls.objectAtIndex(i).path);
      if (!p) continue;
      var bundle = $.NSBundle.bundleWithPath(p);
      var displayName = bundle ? bundle.objectForInfoDictionaryKey("CFBundleDisplayName") : null;
      var bundleName = bundle ? bundle.objectForInfoDictionaryKey("CFBundleName") : null;
      var rawName = displayName ? ObjC.unwrap(displayName) : (bundleName ? ObjC.unwrap(bundleName) : "");
      var bundleIdObj = bundle ? bundle.bundleIdentifier : null;
      var bundleId = bundleIdObj ? ObjC.unwrap(bundleIdObj) : "";
      apps.push({ path: p, name: rawName || "", bundleId: bundleId || "" });
    }
  }
  return JSON.stringify({ defaultPath: defPath || "", apps: apps });
}
`;

/** 枚举本机支持打开目标音视频文件的应用列表（默认应用置顶） */
export async function listOpenWithApps(absFilePath: string): Promise<OpenWithAppsResult> {
  const validPath = validateMediaFilePath(absFilePath);
  if (process.platform !== 'darwin') {
    return { defaultApp: null, apps: [], canReveal: false };
  }

  try {
    const { stdout } = await execFileAsync(
      'osascript',
      ['-l', 'JavaScript', '-e', JXA_LIST_OPEN_APPS, '--', validPath],
      { encoding: 'utf-8', timeout: 3000, maxBuffer: 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout.trim() || '{}') as {
      defaultPath?: string;
      apps?: Array<{ path?: string; name?: string; bundleId?: string }>;
    };
    const defaultPath = typeof parsed.defaultPath === 'string' ? parsed.defaultPath : '';
    const seen = new Set<string>();
    const normalized: OpenWithApp[] = [];

    for (const item of Array.isArray(parsed.apps) ? parsed.apps : []) {
      const appPath = typeof item?.path === 'string' ? item.path.trim() : '';
      if (!appPath || seen.has(appPath) || !appPath.endsWith('.app')) continue;
      seen.add(appPath);
      const fallbackName = basename(appPath, '.app');
      const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : fallbackName;
      const bundleId = typeof item?.bundleId === 'string' ? item.bundleId.trim() : '';
      normalized.push({
        name,
        path: appPath,
        bundleId,
        isDefault: Boolean(defaultPath && appPath === defaultPath),
      });
    }

    // 兜底：若 defaultPath 不在列表内也补入置顶
    if (defaultPath && !seen.has(defaultPath) && defaultPath.endsWith('.app') && existsSync(defaultPath)) {
      normalized.push({
        name: basename(defaultPath, '.app'),
        path: defaultPath,
        bundleId: '',
        isDefault: true,
      });
    }

    normalized.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    const defaultApp = normalized.find((item) => item.isDefault) ?? normalized[0] ?? null;
    return { defaultApp, apps: normalized, canReveal: true };
  } catch (err) {
    console.error('[local-media-preview] 枚举打开方式应用失败:', err);
    return { defaultApp: null, apps: [], canReveal: true };
  }
}

/** 用系统默认或指定播放器打开本地音视频文件，或定位到访达（禁止通过 shell 拼接执行） */
export async function openInExternalPlayer(
  absFilePath: string,
  options: OpenExternalOptions = {}
): Promise<void> {
  const validPath = validateMediaFilePath(absFilePath);
  if (process.platform === 'darwin') {
    if (options.reveal) {
      await execFileAsync('open', ['-R', validPath], { timeout: 5000 });
      return;
    }
    if (typeof options.appPath === 'string' && options.appPath.trim()) {
      const targetApp = resolve(options.appPath.trim());
      if (!isAbsolute(targetApp) || !targetApp.endsWith('.app') || !existsSync(targetApp)) {
        throw new Error(`无效的应用路径：${options.appPath}`);
      }
      await execFileAsync('open', ['-a', targetApp, validPath], { timeout: 5000 });
      return;
    }
    if (typeof options.bundleId === 'string' && options.bundleId.trim()) {
      const bundleId = options.bundleId.trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(bundleId)) {
        throw new Error(`无效的应用 Bundle ID：${bundleId}`);
      }
      await execFileAsync('open', ['-b', bundleId, validPath], { timeout: 5000 });
      return;
    }
    await execFileAsync('open', [validPath], { timeout: 5000 });
    return;
  }
  if (process.platform === 'linux') {
    await execFileAsync('xdg-open', [validPath], { timeout: 5000 });
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'start', '', validPath], { timeout: 5000 });
    return;
  }
  throw new Error(`暂不支持在当前平台 (${process.platform}) 自动打开外部播放器`);
}
