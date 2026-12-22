import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { MediaFileInfo } from './media-http.ts';

const MAX_ENTRIES = 200;
type VideoVersion = Pick<MediaFileInfo, 'fileId' | 'size' | 'mtimeMs'>;
type Entry = VideoVersion & { seconds: number; updatedAt: number };

/** 独立于会回传给宿主的 state.json，只记录文件标识和版本，不存路径或流令牌。 */
export class VideoProgressStore {
  private entries: Entry[] = [];

  constructor(private readonly path: string) {
    if (!existsSync(path)) return;
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'));
      if (Array.isArray(data)) {
        this.entries = data.filter((item) =>
          typeof item?.fileId === 'string' && /^[a-f0-9]{16}$/.test(item.fileId) &&
          Number.isFinite(item.mtimeMs) && Number.isSafeInteger(item.size) &&
          Number.isFinite(item.seconds) && item.seconds >= 0 &&
          Number.isFinite(item.updatedAt) && item.updatedAt <= Date.now() + 60_000
        ).slice(0, MAX_ENTRIES);
      }
    } catch (err) {
      console.error('[local-media-preview] 读取视频播放进度失败:', err);
    }
  }

  read({ fileId, size, mtimeMs }: VideoVersion): number {
    return this.entries.find((item) =>
      item.fileId === fileId && item.size === size && item.mtimeMs === mtimeMs
    )?.seconds ?? 0;
  }

  save({ fileId, size, mtimeMs }: VideoVersion, seconds: number, updatedAt: number): void {
    // 归零也保留时间戳，避免较早发出的请求在播完或回拖之后才到达。
    const previous = this.entries.find((item) => item.fileId === fileId);
    if (previous && updatedAt <= previous.updatedAt) return;
    const next = [
      { fileId, size, mtimeMs, seconds, updatedAt },
      ...this.entries.filter((item) => item.fileId !== fileId),
    ].slice(0, MAX_ENTRIES);

    mkdirSync(dirname(this.path), { recursive: true });
    const temp = this.path + '.' + process.pid + '.tmp';
    writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    renameSync(temp, this.path);
    this.entries = next;
  }
}
