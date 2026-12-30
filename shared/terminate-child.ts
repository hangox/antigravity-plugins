import type { ChildProcess } from 'node:child_process';

/** 等待退出事件，给拒绝响应 SIGTERM 的进程留出强制终止的时间。 */
export function terminateChild(child: ChildProcess, graceMs = 450): Promise<void> {
  if (child.exitCode !== null || child.signalCode != null || !child.pid) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      child.off('close', done);
      resolve();
    };
    const signal = (sig: NodeJS.Signals) => {
      try {
        if (child.exitCode === null && child.signalCode == null) child.kill(sig);
      } catch {
        // 子进程可能已自行退出。
      }
    };
    child.once('exit', done);
    child.once('close', done);
    timer = setTimeout(() => {
      timer = setTimeout(done, 250);
      signal('SIGKILL');
    }, graceMs);
    signal('SIGTERM');
  });
}
