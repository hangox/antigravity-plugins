/**
 * 跨会话进度持久化存储模块（音视频双插件共享 + 文档滚动记忆 + 悬浮小窗会话快照）
 *
 * 存储文件说明：
 * 1. 音视频播放进度：读写 `~/.gemini/antigravity/plugin_data/local-media-preview/video-progress.json`
 *    （与「反重力影音预览」插件 100% 共享账本，按 sha256(realpath).slice(0,16) + size + mtimeMs 校验）
 * 2. Markdown 阅读进度：`<dataDir>/reading-progress.json`（保留最近 200 篇）
 * 3. 悬浮小窗与默认媒体偏好：`<dataDir>/media-session.json`（24 小时内有效，暂停态原位恢复）
 *
 * 安全规范：
 * - 所有写入路径经 isPathAllowed + statSync().isFile() 严格校验
 * - 统一采用同目录 .tmp + renameSync 原子写入（0o600 权限）
 * - 严禁使用 console.log，统一走 console.error
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  MediaPlaybackPref,
  MediaSessionSnapshot,
  MiniPlayerSnapshot,
  ProgressBeaconPayload,
  ReadingProgressEntry,
} from './types';
import { isPathAllowed, resolveInputPath } from './vault-scanner';

export const DEFAULT_MEDIA_PREF: MediaPlaybackPref = {
  playbackRate: 1,
  volume: 0.9,
  muted: false,
};

export const MAX_SHARED_MEDIA_ENTRIES = 300;
export const MAX_READING_ENTRIES = 200;
export const MAX_MINI_PLAYER_AGE_MS = 24 * 60 * 60 * 1000;
const MIN_RESUME_SECONDS = 1.5;
const COMPLETE_RATIO = 0.96;

interface SharedVideoProgressEntry {
  fileId: string;
  size: number;
  mtimeMs: number;
  seconds: number;
  updatedAt: number;
}

export function getDefaultMediaPluginDataDir(): string {
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'local-media-preview');
}

export function computeStableFileId(realPath: string): string {
  return createHash('sha256').update(realPath).digest('hex').slice(0, 16);
}

/** 原子写入 JSON 文件（同目录临时文件 + renameSync） */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  renameSync(tempPath, filePath);
}

function resolveSafeExistingFile(rawPath: string): { realPath: string; size: number; mtimeMs: number } | null {
  const parsed = resolveInputPath(rawPath) ?? (rawPath.startsWith('/') ? resolve(rawPath) : null);
  if (!parsed || !isPathAllowed(parsed) || !existsSync(parsed)) {
    return null;
  }
  let realPath = parsed;
  try {
    realPath = realpathSync(parsed);
  } catch {
    realPath = parsed;
  }
  if (!isPathAllowed(realPath)) {
    return null;
  }
  try {
    const st = statSync(realPath);
    if (!st.isFile()) return null;
    return { realPath, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function readSharedProgressList(progressPath: string): SharedVideoProgressEntry[] {
  if (!existsSync(progressPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(progressPath, 'utf-8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SharedVideoProgressEntry =>
        typeof item?.fileId === 'string' &&
        /^[a-f0-9]{16}$/.test(item.fileId) &&
        Number.isFinite(item.mtimeMs) &&
        Number.isSafeInteger(item.size) &&
        Number.isFinite(item.seconds) &&
        item.seconds >= 0 &&
        Number.isFinite(item.updatedAt)
    );
  } catch (err) {
    console.error('[local-obsidian-preview] 读取共享音视频进度失败，将重建条目:', err);
    return [];
  }
}

/**
 * 写入音视频播放进度至与 local-media-preview 共享的 video-progress.json。
 * - 若播放已接近尾声（>=96%）或不足 1.5s，自动归零（下次从头播）。
 */
export function saveSharedMediaProgress(
  input: { filePath: string; currentTimeSec: number; durationSec?: number },
  mediaPluginDataDir?: string
): { fileId: string; realPath: string; seconds: number } | null {
  if (!Number.isFinite(input.currentTimeSec) || input.currentTimeSec < 0) {
    return null;
  }
  const info = resolveSafeExistingFile(input.filePath);
  if (!info) return null;

  let cleanSeconds = Math.round(input.currentTimeSec * 1000) / 1000;
  const hasDuration =
    typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec > 0;
  if (cleanSeconds < MIN_RESUME_SECONDS || (hasDuration && cleanSeconds / input.durationSec! >= COMPLETE_RATIO)) {
    cleanSeconds = 0;
  }

  const targetDir = mediaPluginDataDir ?? getDefaultMediaPluginDataDir();
  const progressPath = join(targetDir, 'video-progress.json');
  const fileId = computeStableFileId(info.realPath);
  const existing = readSharedProgressList(progressPath);
  const nextList: SharedVideoProgressEntry[] = [
    {
      fileId,
      size: info.size,
      mtimeMs: info.mtimeMs,
      seconds: cleanSeconds,
      updatedAt: Date.now(),
    },
    ...existing.filter((item) => item.fileId !== fileId),
  ].slice(0, MAX_SHARED_MEDIA_ENTRIES);

  writeJsonAtomic(progressPath, nextList);
  return { fileId, realPath: info.realPath, seconds: cleanSeconds };
}

/** 读取指定音视频在共享账本中的断点秒数（校验 size + mtimeMs，覆盖重渲后自动失效） */
export function loadSharedMediaProgress(filePath: string, mediaPluginDataDir?: string): number {
  const info = resolveSafeExistingFile(filePath);
  if (!info) return 0;

  const targetDir = mediaPluginDataDir ?? getDefaultMediaPluginDataDir();
  const progressPath = join(targetDir, 'video-progress.json');
  const fileId = computeStableFileId(info.realPath);
  const list = readSharedProgressList(progressPath);
  const hit = list.find((item) => item.fileId === fileId);
  if (!hit) return 0;
  if (hit.size !== info.size || Math.abs(hit.mtimeMs - info.mtimeMs) >= 1000) {
    return 0;
  }
  return hit.seconds >= MIN_RESUME_SECONDS ? hit.seconds : 0;
}

/* ========================= Markdown 阅读进度 ========================= */

function readReadingProgressList(filePath: string): ReadingProgressEntry[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ReadingProgressEntry =>
        typeof item?.fileId === 'string' &&
        /^[a-f0-9]{16}$/.test(item.fileId) &&
        typeof item?.filePath === 'string' &&
        Number.isFinite(item.mtimeMs) &&
        Number.isFinite(item.scrollTop) &&
        Number.isFinite(item.scrollRatio) &&
        Number.isFinite(item.updatedAt)
    );
  } catch (err) {
    console.error('[local-obsidian-preview] 读取阅读进度失败，将重建:', err);
    return [];
  }
}

export function saveReadingProgress(
  input: { filePath: string; scrollTop: number; scrollRatio: number; activeHeadingId?: string },
  dataDir: string
): void {
  const info = resolveSafeExistingFile(input.filePath);
  if (!info) return;
  if (!Number.isFinite(input.scrollTop) || !Number.isFinite(input.scrollRatio)) return;

  const storePath = join(dataDir, 'reading-progress.json');
  const fileId = computeStableFileId(info.realPath);
  const entry: ReadingProgressEntry = {
    fileId,
    filePath: info.realPath,
    mtimeMs: info.mtimeMs,
    scrollTop: Math.max(0, Math.round(input.scrollTop)),
    scrollRatio: Math.min(1, Math.max(0, Math.round(input.scrollRatio * 10000) / 10000)),
    activeHeadingId:
      typeof input.activeHeadingId === 'string' && input.activeHeadingId.trim()
        ? input.activeHeadingId.trim().slice(0, 160)
        : undefined,
    updatedAt: Date.now(),
  };

  const existing = readReadingProgressList(storePath);
  const nextList = [entry, ...existing.filter((item) => item.fileId !== fileId)].slice(
    0,
    MAX_READING_ENTRIES
  );
  writeJsonAtomic(storePath, nextList);
}

export function loadReadingProgress(filePath: string, dataDir: string): ReadingProgressEntry | null {
  const info = resolveSafeExistingFile(filePath);
  if (!info) return null;

  const storePath = join(dataDir, 'reading-progress.json');
  const fileId = computeStableFileId(info.realPath);
  const list = readReadingProgressList(storePath);
  const hit = list.find((item) => item.fileId === fileId);
  if (!hit) return null;
  if (hit.scrollTop <= 0 && hit.scrollRatio <= 0.005) return null;
  return hit;
}

/* ========================= 悬浮小窗与默认媒体偏好 ========================= */

function normalizePref(raw: Partial<MediaPlaybackPref> | undefined, base: MediaPlaybackPref): MediaPlaybackPref {
  const rate =
    typeof raw?.playbackRate === 'number' && Number.isFinite(raw.playbackRate) && raw.playbackRate >= 0.5 && raw.playbackRate <= 4
      ? raw.playbackRate
      : base.playbackRate;
  const vol =
    typeof raw?.volume === 'number' && Number.isFinite(raw.volume)
      ? Math.min(1, Math.max(0, Math.round(raw.volume * 100) / 100))
      : base.volume;
  const muted = typeof raw?.muted === 'boolean' ? raw.muted : base.muted;
  return { playbackRate: rate, volume: vol, muted };
}

function normalizeMiniPlayerSnapshot(raw: MiniPlayerSnapshot | null | undefined): MiniPlayerSnapshot | null {
  if (!raw || typeof raw !== 'object' || !raw.active) return null;
  if (typeof raw.filePath !== 'string' || !raw.filePath.trim()) return null;
  if (raw.kind !== 'video' && raw.kind !== 'audio') return null;

  const info = resolveSafeExistingFile(raw.filePath);
  if (!info) return null;

  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now();
  if (Date.now() - updatedAt > MAX_MINI_PLAYER_AGE_MS) return null;

  const size = raw.size === 's' || raw.size === 'm' || raw.size === 'l' ? raw.size : 'm';
  const rate =
    typeof raw.playbackRate === 'number' && Number.isFinite(raw.playbackRate) && raw.playbackRate >= 0.5 && raw.playbackRate <= 4
      ? raw.playbackRate
      : 1;
  const currentTimeSec =
    typeof raw.currentTimeSec === 'number' && Number.isFinite(raw.currentTimeSec) && raw.currentTimeSec >= 0
      ? Math.round(raw.currentTimeSec * 1000) / 1000
      : 0;
  const customPos =
    raw.customPos &&
    typeof raw.customPos.left === 'number' &&
    Number.isFinite(raw.customPos.left) &&
    typeof raw.customPos.top === 'number' &&
    Number.isFinite(raw.customPos.top)
      ? { left: Math.round(raw.customPos.left), top: Math.round(raw.customPos.top) }
      : null;

  return {
    active: true,
    filePath: info.realPath,
    kind: raw.kind,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : '媒体播放',
    rawTarget: typeof raw.rawTarget === 'string' ? raw.rawTarget.slice(0, 1024) : undefined,
    currentTimeSec,
    playbackRate: rate,
    size,
    customPos,
    updatedAt,
  };
}

export function loadMediaSession(dataDir: string): MediaSessionSnapshot {
  const storePath = join(dataDir, 'media-session.json');
  const fallback: MediaSessionSnapshot = { pref: { ...DEFAULT_MEDIA_PREF }, miniPlayer: null };
  if (!existsSync(storePath)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf-8')) as Partial<MediaSessionSnapshot>;
    return {
      pref: normalizePref(parsed.pref, DEFAULT_MEDIA_PREF),
      miniPlayer: normalizeMiniPlayerSnapshot(parsed.miniPlayer),
    };
  } catch (err) {
    console.error('[local-obsidian-preview] 读取媒体会话快照失败，回退默认:', err);
    return fallback;
  }
}

export function saveMediaSession(
  patch: { pref?: Partial<MediaPlaybackPref>; miniPlayer?: MiniPlayerSnapshot | null },
  dataDir: string
): MediaSessionSnapshot {
  const current = loadMediaSession(dataDir);
  const next: MediaSessionSnapshot = {
    pref: patch.pref ? normalizePref(patch.pref, current.pref) : current.pref,
    miniPlayer:
      patch.miniPlayer === undefined
        ? current.miniPlayer
        : normalizeMiniPlayerSnapshot(patch.miniPlayer),
  };
  writeJsonAtomic(join(dataDir, 'media-session.json'), next);
  return next;
}

/** 统一应用来自 RPC 或 sendBeacon 的增量进度更新 */
export function applyProgressPatch(
  payload: ProgressBeaconPayload,
  dirs: { dataDir: string; mediaPluginDataDir?: string }
): void {
  if (!payload || typeof payload !== 'object') return;
  if (payload.media && typeof payload.media.filePath === 'string') {
    try {
      saveSharedMediaProgress(
        {
          filePath: payload.media.filePath,
          currentTimeSec: payload.media.currentTimeSec,
          durationSec: payload.media.durationSec,
        },
        dirs.mediaPluginDataDir
      );
    } catch (err) {
      console.error('[local-obsidian-preview] 保存共享音视频进度失败:', err);
    }
  }
  if (payload.reading && typeof payload.reading.filePath === 'string') {
    try {
      saveReadingProgress(payload.reading, dirs.dataDir);
    } catch (err) {
      console.error('[local-obsidian-preview] 保存阅读进度失败:', err);
    }
  }
  if (payload.session && typeof payload.session === 'object') {
    try {
      saveMediaSession(payload.session, dirs.dataDir);
    } catch (err) {
      console.error('[local-obsidian-preview] 保存媒体会话快照失败:', err);
    }
  }
}
