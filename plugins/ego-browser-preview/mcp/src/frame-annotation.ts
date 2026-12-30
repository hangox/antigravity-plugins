/**
 * 批注截帧 PNG 校验与落盘工具
 * - 将前端 Canvas 叠加红点标注后的 PNG data URL / base64 保存至 ${dataDir}/captures/
 * - 自动清理超限历史文件，防止长期使用导致磁盘膨胀
 */

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_SAVED_ANNOTATIONS = 60;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_BYTES = 12 * 1024 * 1024;

/** 解析并校验 PNG base64（支持带或不带 data:image/png;base64, 前缀） */
export function parsePngBase64(input: string): Buffer {
  const trimmed = input.trim();
  const base64 = trimmed.startsWith('data:image/png;base64,')
    ? trimmed.slice('data:image/png;base64,'.length)
    : trimmed;

  if (base64.length > 4 * Math.ceil(MAX_PNG_BYTES / 3)) throw new Error('批注图片超过 12 MiB 限制');
  if (!base64) {
    throw new Error('批注截帧数据为空');
  }
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.byteLength < PNG_MAGIC.byteLength || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error('批注截帧不是有效的 PNG 图片');
  }
  if (buffer.byteLength > MAX_PNG_BYTES) {
    throw new Error(`批注截帧体积超出上限 (${(buffer.byteLength / 1024 / 1024).toFixed(1)} MiB)`);
  }
  return buffer;
}

/** 清理超限的旧批注截帧文件 */
function pruneOldCaptures(capturesDir: string, maxKeep = MAX_SAVED_ANNOTATIONS): void {
  try {
    const entries = readdirSync(capturesDir)
      .filter((name) => name.startsWith('ego-anno-') && name.endsWith('.png'))
      .map((name) => {
        const fullPath = join(capturesDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(fullPath).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { fullPath, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const stale of entries.slice(maxKeep)) {
      try {
        unlinkSync(stale.fullPath);
      } catch {
        // 忽略单个旧文件删除失败
      }
    }
  } catch {
    // 忽略目录扫描异常
  }
}

/** 将批注截帧 PNG 写入 ${dataDir}/captures/ 并返回绝对路径与字节大小 */
export function saveAnnotationPng(
  dataDir: string,
  pngInput: string,
  now: Date = new Date()
): { path: string; size: number } {
  const buffer = parsePngBase64(pngInput);
  const capturesDir = join(dataDir, 'captures');
  if (!existsSync(capturesDir)) {
    mkdirSync(capturesDir, { recursive: true });
  }
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, '')
    .replace('T', '-');
  const suffix = Math.random().toString(36).slice(2, 6);
  const filePath = join(capturesDir, `ego-anno-${stamp}-${suffix}.png`);
  writeFileSync(filePath, buffer);
  pruneOldCaptures(capturesDir);
  return { path: filePath, size: buffer.byteLength };
}
