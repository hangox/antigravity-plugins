import { createReadStream } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';

/** 让响应中断、源文件错误和正常结束走同一条流回收路径。 */
export async function sendFileStream(
  path: string,
  res: ServerResponse,
  range?: { start: number; end: number }
): Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  try {
    await pipeline(createReadStream(path, range), res);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET') {
      console.error('静态文件传输异常', err);
    }
    if (!res.destroyed) res.destroy();
  }
}
