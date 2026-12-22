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
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { VideoProgressStore } from './video-progress.ts';

const execFileAsync = promisify(execFile);
const BIND_HOST = '127.0.0.1';
const MAX_SCAN_DEPTH = 6;
const MAX_CANDIDATES = 20;
export const MAX_RECENT_FILES = 20;
export const MAX_RECENT_ROOTS = 16;
const MAX_METADATA_CACHE_ENTRIES = 256;
const MAX_SIBLING_FILES = 200;
const MEDIA_CACHE_CONTROL = 'private, max-age=300';

const metadataCache = new Map<string, MediaMetadata>();

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.stversions',
  '.stfolder',
  'dist',
  'build',
  '.cache',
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
  source: 'uri' | 'recent' | 'roots' | 'brain' | 'spotlight';
}

export interface ResolveMediaResult {
  strategy: 'uri' | 'recent' | 'roots' | 'brain' | 'spotlight' | 'none';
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

/** 保存持久化状态 */
export function savePersistedState(statePath: string, state: PersistedState): void {
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf-8');
  } catch (err) {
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
export async function probeMediaMetadata(realPath: string): Promise<MediaMetadata | null> {
  let cacheKey = '';
  try {
    const st = statSync(realPath);
    cacheKey = `${realPath}|${st.size}|${Math.trunc(st.mtimeMs)}`;
    const cached = metadataCache.get(cacheKey);
    if (cached) {
      return cached;
    }
  } catch {
    return null;
  }

  try {
    const { stdout } = await execFileAsync(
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
  for (const entry of entries) {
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

  items.sort((a, b) =>
    a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
  );
  return items.slice(0, MAX_SIBLING_FILES);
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
    this.#entries.set(fileId, info);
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

    const stream = createReadStream(realPath, { start, end });
    res.on('close', () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
    stream.on('error', (err) => {
      console.error('[local-media-preview] 分片流读取失败:', err);
      if (!res.headersSent) {
        res.writeHead(500);
      }
      res.end();
    });
    stream.pipe(res);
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

  const stream = createReadStream(realPath);
  res.on('close', () => {
    if (!stream.destroyed) {
      stream.destroy();
    }
  });
  stream.on('error', (err) => {
    console.error('[local-media-preview] 完整流读取失败:', err);
    if (!res.headersSent) {
      res.writeHead(500);
    }
    res.end();
  });
  stream.pipe(res);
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
    new Promise((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });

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
  if (!isPathAllowed(rootAbs) || !existsSync(rootAbs)) {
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
        if (current.depth < maxDepth && !SKIP_DIRS.has(entry.name)) {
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

/** 按会话目录最近修改时间降序扫描 brainDir，优先直查 .user_uploaded/<targetName> */
function scanBrainMediaCandidates(
  brainDir: string,
  targetName: string,
  deadlineMs: number
): MediaCandidate[] {
  const hits: MediaCandidate[] = [];
  const rootAbs = resolve(brainDir);
  if (!isPathAllowed(rootAbs) || !existsSync(rootAbs)) {
    return hits;
  }

  let entries;
  try {
    entries = readdirSync(rootAbs, { withFileTypes: true });
  } catch {
    return hits;
  }

  const convDirs: Array<{ dir: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name) || entry.name === 'tempmediaStorage') continue;
    const convDir = join(rootAbs, entry.name);
    if (!isPathAllowed(convDir)) continue;
    try {
      convDirs.push({ dir: convDir, mtimeMs: statSync(convDir).mtimeMs });
    } catch {
      // 忽略不可访问会话目录
    }
  }

  convDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const seenPaths = new Set<string>();
  const pushHit = (candidate: MediaCandidate | null): void => {
    if (candidate && !seenPaths.has(candidate.path)) {
      seenPaths.add(candidate.path);
      hits.push(candidate);
    }
  };

  // 1. 优先直查全部会话的 .user_uploaded 目录；命中即返回，避免继续递归扫描数百个历史会话
  for (const { dir: convDir } of convDirs) {
    if (hits.length >= MAX_CANDIDATES || Date.now() >= deadlineMs) {
      break;
    }
    const uploadedDir = join(convDir, '.user_uploaded');
    if (existsSync(uploadedDir)) {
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

  // 2. 检查最近打开文件及其同目录兄弟文件（命中即短路返回，跳过慢速扫描）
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
  if (deduped.size > 0) {
    const sorted = [...deduped.values()]
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_CANDIDATES);
    return {
      strategy: 'recent',
      bestPath: sorted[0]?.path || '',
      candidates: sorted,
    };
  }

  // 3. macOS Spotlight 优先（走系统索引，命中即短路返回，跳过同步磁盘遍历）
  if (params.enableSpotlight !== false && process.platform === 'darwin') {
    const spotlightHits = await findViaSpotlight(targetName);
    for (const hit of spotlightHits) {
      addCandidate(hit);
    }
    if (deduped.size > 0) {
      const sorted = [...deduped.values()]
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, MAX_CANDIDATES);
      return {
        strategy: 'spotlight',
        bestPath: sorted[0]?.path || '',
        candidates: sorted,
      };
    }
  }

  // 4. 检查客户端显式传入的工作区 roots 与 brain 目录（各带 200ms 预算，覆盖 .tmp 等未索引隐藏目录）
  const explicitRoots = params.roots ?? [];
  if (explicitRoots.length > 0) {
    const rootsDeadline = Date.now() + 200;
    const seenExplicit = new Set<string>();
    for (const rootDir of explicitRoots) {
      if (Date.now() >= rootsDeadline) break;
      const real = resolveRealPathSafely(rootDir);
      if (seenExplicit.has(real) || !isPathAllowed(real) || !existsSync(real)) continue;
      seenExplicit.add(real);
      const hits = scanMatchingMediaInDir(real, targetName, 'roots', MAX_SCAN_DEPTH, rootsDeadline);
      for (const hit of hits) {
        addCandidate(hit);
      }
    }
  }

  if (params.brainDir && existsSync(params.brainDir)) {
    const brainDeadline = Date.now() + 400;
    const brainHits = scanBrainMediaCandidates(params.brainDir, targetName, brainDeadline);
    for (const hit of brainHits) {
      addCandidate(hit);
    }
  }

  // 5. 仅当以上高速路径未命中任何候选时，才降级扫描 recentRoots 与常用回退根目录（总预算 300ms）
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
      const hits = scanMatchingMediaInDir(spec.dir, targetName, 'roots', spec.maxDepth, fallbackDeadline);
      for (const hit of hits) {
        addCandidate(hit);
      }
    }
  }

  const sorted = [...deduped.values()]
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_CANDIDATES);

  // 修复：以最终胜出候选的真实 source 作为 strategy，不再误报首个命中源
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
