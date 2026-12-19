/**
 * 视频截帧落盘与系统剪贴板写入模块
 * - 严格校验 PNG base64 与魔数头，限制单张 15 MiB
 * - 自动清理超过 50 张的旧截帧，避免长期使用占满磁盘
 * - macOS 通过 osascript 写入系统 PNG 剪贴板，严禁通过 shell 拼接命令
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MAX_FRAME_PNG_BYTES = 15 * 1024 * 1024;
const MAX_SAVED_FRAMES = 50;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 解析并校验 PNG Base64 或 data URL */
export function parsePngBase64(dataUrlOrBase64: string): Buffer {
  if (typeof dataUrlOrBase64 !== 'string' || !dataUrlOrBase64.trim()) {
    throw new Error('截帧数据不能为空');
  }
  let raw = dataUrlOrBase64.trim();
  const dataUrlMatch = /^data:image\/png;base64,(.+)$/i.exec(raw);
  if (dataUrlMatch) {
    raw = dataUrlMatch[1];
  } else if (raw.startsWith('data:')) {
    throw new Error('仅支持 PNG 格式截帧数据');
  }

  const normalized = raw.replace(/\s+/g, '');
  const estimatedBytes = Math.floor((normalized.length * 3) / 4);
  if (estimatedBytes > MAX_FRAME_PNG_BYTES) {
    throw new Error('截帧 PNG 超过 15 MiB 上限');
  }

  const buf = Buffer.from(normalized, 'base64');
  if (buf.byteLength < PNG_SIGNATURE.byteLength) {
    throw new Error('截帧数据长度过短，不是合法 PNG');
  }
  if (buf.byteLength > MAX_FRAME_PNG_BYTES) {
    throw new Error('截帧 PNG 超过 15 MiB 上限');
  }
  if (!buf.subarray(0, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)) {
    throw new Error('截帧数据缺少合法 PNG 文件头');
  }
  return buf;
}

function pad2(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0');
}

function formatTimestampCompact(date: Date): string {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

function formatMediaTimeCompact(timeSec: number): string {
  const safe = Number.isFinite(timeSec) && timeSec >= 0 ? Math.floor(timeSec) : 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) {
    return `${pad2(h)}_${pad2(m)}_${pad2(s)}`;
  }
  return `${pad2(m)}_${pad2(s)}`;
}

function sanitizeStem(fileName: string): string {
  const base = basename(fileName || 'frame', extname(fileName || ''));
  const cleaned = base.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_').replace(/^_+|_+$/g, '');
  return (cleaned || 'frame').slice(0, 32);
}

/** 清理超过上限的旧截帧 PNG 文件 */
function pruneOldFrames(framesDir: string): void {
  try {
    const files = readdirSync(framesDir)
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .map((name) => {
        const fullPath = join(framesDir, name);
        try {
          const st = statSync(fullPath);
          return st.isFile() ? { fullPath, mtimeMs: st.mtimeMs } : null;
        } catch {
          return null;
        }
      })
      .filter((item): item is { fullPath: string; mtimeMs: number } => item !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of files.slice(MAX_SAVED_FRAMES)) {
      try {
        unlinkSync(stale.fullPath);
      } catch {
        // 忽略单个旧文件清理异常
      }
    }
  } catch {
    // 忽略目录清理异常
  }
}

/** 将截帧 PNG 保存到数据目录 frames/ 子目录下，并返回绝对路径 */
export function saveFramePng(
  dataDir: string,
  pngBuffer: Buffer,
  fileName: string,
  timeSec: number
): string {
  const framesDir = join(dataDir, 'frames');
  mkdirSync(framesDir, { recursive: true });
  const stamp = formatTimestampCompact(new Date());
  const stem = sanitizeStem(fileName);
  const timeTag = formatMediaTimeCompact(timeSec);
  const rand = randomBytes(2).toString('hex');
  const outPath = join(framesDir, `${stamp}-${stem}-${timeTag}-${rand}.png`);
  writeFileSync(outPath, pngBuffer);
  pruneOldFrames(framesDir);
  return outPath;
}

/** 将 PNG 图片写入系统剪贴板（当前支持 macOS osascript） */
export async function copyPngToClipboard(pngBuffer: Buffer): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error(`当前平台 (${process.platform}) 暂不支持通过服务端写入图片剪贴板`);
  }
  const tempPath = join(tmpdir(), `lmp-clip-${Date.now()}-${randomBytes(4).toString('hex')}.png`);
  writeFileSync(tempPath, pngBuffer);
  try {
    const escaped = tempPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await execFileAsync(
      'osascript',
      ['-e', `set the clipboard to (read (POSIX file "${escaped}") as «class PNGf»)`],
      { timeout: 5000 }
    );
  } finally {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // 忽略临时文件清理异常
    }
  }
}
