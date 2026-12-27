import { opendir } from 'node:fs/promises';
import { opendirSync, type Dirent } from 'node:fs';

/** 在线程内分批读取目录。预算统计全部条目，避免非目标文件或大量空目录绕过结果上限。 */
export class DirectoryScan {
  private directories = 0;
  private entries = 0;
  constructor(private readonly maxDirs = 25000, private readonly maxEntries = 500000) {}

  get exhausted(): boolean {
    return this.directories >= this.maxDirs || this.entries >= this.maxEntries;
  }

  async *readAsync(path: string): AsyncGenerator<Dirent> {
    if (this.exhausted) return;
    this.directories++;
    try {
      for await (const entry of await opendir(path, { bufferSize: 128 })) {
        if (this.entries >= this.maxEntries) break;
        this.entries++;
        yield entry;
      }
    } catch {
      // 遍历期间目录可能被移除。
    }
  }

  *read(path: string): Generator<Dirent> {
    if (this.exhausted) return;
    this.directories++;
    let dir;
    try {
      dir = opendirSync(path, { bufferSize: 128 });
      while (this.entries < this.maxEntries) {
        const entry = dir.readSync();
        if (!entry) break;
        this.entries++;
        yield entry;
      }
    } catch {
      // 目录可能已移除或者没有读取权限。
    } finally {
      dir?.closeSync();
    }
  }
}
