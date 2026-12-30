import { execFile, type ChildProcess, type ExecFileOptions } from 'node:child_process';
import { terminateChild } from './terminate-child.ts';

/** 只管理本运行时实际启动的命令，外部播放器等目标应用不在管理范围内。 */
export class ChildTasks {
  private readonly children = new Set<ChildProcess>();
  private closing?: Promise<void>;

  run(command: string, args: string[], options: ExecFileOptions): Promise<{ stdout: string; stderr: string }> {
    if (this.closing || this.children.size >= 16) return Promise.reject(new Error('外部命令正在关闭或已达并发上限'));
    return new Promise((resolve, reject) => {
      const child = execFile(command, args, { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      });
      this.children.add(child);
      child.once('close', () => this.children.delete(child));
    });
  }

  close(drainMs = 1300): Promise<void> {
    return this.closing ??= this.finish(drainMs);
  }

  private async finish(drainMs: number): Promise<void> {
    if (!this.children.size) return;
    if (drainMs > 0) {
      await new Promise<void>(resolve => {
        const done = () => {
          if (this.children.size) return;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(resolve, drainMs);
        for (const child of this.children) child.once('close', done);
      });
    }
    await Promise.all([...this.children].map(child => terminateChild(child)));
  }
}
