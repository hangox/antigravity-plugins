/**
 * 反重力插件统一进程生命周期守卫与优雅退出工具
 * - 彻底防止 MCP Server / Sidecar 在宿主（Antigravity / agy-cli）异常崩溃、重启或 SIGKILL 后变成长驻孤儿进程（PPID=1）
 * - 同时覆盖：
 *   1. POSIX 信号：SIGINT / SIGTERM / SIGHUP
 *   2. MCP stdio 通道：process.stdin end/close、process.stdout EPIPE、transport.onclose（链式包装不覆盖 SDK 回调）
 *   3. 父进程存活巡检：记录启动时 process.ppid，定期检测 ppid 变为 1 / 变更或父 PID 消失后立即清理退出
 *   4. teardown 限时强退兜底：防止个别挂起 I/O 或子进程导致退出卡死
 * - 所有日志严格输出到 console.error（stderr），绝不污染 MCP stdio stdout 通道
 */

export interface HttpServerLike {
  close: (callback?: (err?: Error) => void) => unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export interface StdinLike {
  readableEnded?: boolean;
  destroyed?: boolean;
  once: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface StdoutLike {
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface TransportWithClose {
  onclose?: () => void;
}

export interface LifecycleGuardOptions {
  /** 日志前缀，例如 "[ego-browser-preview]" */
  name: string;
  /** 优雅清理回调：释放定时器、HTTP/SSE 连接、子进程、runtime.json 等 */
  onShutdown: (reason: string) => Promise<void> | void;
  /** 可选：MCP Transport 实例，提供时链式挂载 onclose 回调（保留 SDK 内部回调） */
  transport?: TransportWithClose;
  /** 是否监听 stdio（MCP stdio server 设为 true，独立 Sidecar HTTP 服务设为 false） */
  watchStdio?: boolean;
  /** 是否开启父进程 PID 存活巡检（默认 true） */
  watchParent?: boolean;
  /** 父进程巡检间隔（毫秒，默认 1500ms） */
  parentCheckIntervalMs?: number;
  /** teardown 超时强退阈值（毫秒，默认 2500ms） */
  forceExitTimeoutMs?: number;
  /** 退出函数（默认 process.exit，便于单元测试注入） */
  exitFn?: (code: number) => void;
  /** 获取当前父进程 PID（默认读取 process.ppid，便于单元测试注入） */
  getPpid?: () => number;
  /** 判断目标 PID 是否存活（默认使用 kill(pid, 0)，便于单元测试注入） */
  isPidAlive?: (pid: number) => boolean;
  /** 自定义 stdin / stdout 对象（便于单元测试注入） */
  stdin?: StdinLike;
  stdout?: StdoutLike;
  /** 是否允许初始 PPID=1（默认仅在非 darwin 或设置 AGY_ALLOW_PID1_PARENT=1 时允许） */
  allowInitParent?: boolean;
}

const DEFAULT_PARENT_CHECK_INTERVAL_MS = 1500;
const DEFAULT_FORCE_EXIT_TIMEOUT_MS = 2500;

/** 检查指定 PID 对应的进程是否仍然存活 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM 表示进程存在但无权发送信号，仍视为存活
    return code === 'EPERM';
  }
}

/** 从环境变量读取合法正整数配置，非法时回退默认值 */
function readEnvPositiveInt(key: string, fallback: number): number {
  const raw = process.env[key]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export { putRecent as setBoundedMapEntry } from './collections';

// 在模块加载时捕获，避免初始化完成前被重新托管。
const startupParent = process.ppid;

/**
 * 优雅且限时关闭 Node HTTP Server：
 * - 立即关闭空闲 keep-alive 连接
 * - 等待在途请求结束，超时后强制 closeAllConnections 并在短兜底窗口后必定 resolve
 */
export function closeHttpServerGracefully(
  server: HttpServerLike,
  options: { timeoutMs?: number; forceImmediately?: boolean } = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 1500;
  return new Promise<void>((resolvePromise) => {
    let settled = false;
    let forceTimer: ReturnType<typeof setTimeout> | null = null;
    let hardResolveTimer: ReturnType<typeof setTimeout> | null = null;

    const done = () => {
      if (settled) return;
      settled = true;
      if (forceTimer) {
        clearTimeout(forceTimer);
        forceTimer = null;
      }
      if (hardResolveTimer) {
        clearTimeout(hardResolveTimer);
        hardResolveTimer = null;
      }
      resolvePromise();
    };

    try {
      server.close(() => done());
    } catch {
      done();
      return;
    }

    try {
      server.closeIdleConnections?.();
    } catch {
      // 忽略旧版 Node 或已关闭状态异常
    }

    if (options.forceImmediately) {
      try {
        server.closeAllConnections?.();
      } catch {
        // 忽略关闭连接异常
      }
      hardResolveTimer = setTimeout(done, 200);
      hardResolveTimer.unref?.();
      return;
    }

    forceTimer = setTimeout(() => {
      forceTimer = null;
      try {
        server.closeAllConnections?.();
      } catch {
        // 忽略强制断连异常
      }
      hardResolveTimer = setTimeout(done, 250);
      hardResolveTimer.unref?.();
    }, Math.max(50, timeoutMs));
    forceTimer.unref?.();
  });
}

function removeEventListenerCompat(
  emitter: {
    off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
    removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  },
  event: string,
  listener: (...args: unknown[]) => void
): void {
  if (typeof emitter.off === 'function') {
    emitter.off(event, listener);
  } else if (typeof emitter.removeListener === 'function') {
    emitter.removeListener(event, listener);
  }
}

/**
 * 安装统一的进程生命周期退出守卫，返回 dispose 函数用于测试或手动卸载
 */
export function installProcessLifecycleGuard(options: LifecycleGuardOptions): () => void {
  const {
    name,
    onShutdown,
    transport,
    watchStdio = true,
    watchParent = true,
  } = options;

  const checkIntervalMs =
    options.parentCheckIntervalMs ??
    readEnvPositiveInt('AGY_PARENT_CHECK_INTERVAL_MS', DEFAULT_PARENT_CHECK_INTERVAL_MS);
  const forceExitTimeoutMs =
    options.forceExitTimeoutMs ??
    readEnvPositiveInt('AGY_FORCE_EXIT_TIMEOUT_MS', DEFAULT_FORCE_EXIT_TIMEOUT_MS);
  const exitFn = options.exitFn ?? ((code: number) => process.exit(code));
  const getPpid = options.getPpid ?? (() => process.ppid);
  const checkAlive = options.isPidAlive ?? isProcessAlive;
  const stdinObj: StdinLike = options.stdin ?? process.stdin;
  const stdoutObj: StdoutLike = options.stdout ?? process.stdout;
  const allowInitParent =
    options.allowInitParent ??
    (process.env.AGY_ALLOW_PID1_PARENT === '1' || process.platform !== 'darwin');

  const initialPpid = options.getPpid ? getPpid() : startupParent;
  let shuttingDown = false;
  let disposed = false;
  let parentTimer: ReturnType<typeof setInterval> | null = null;
  let forceExitTimer: ReturnType<typeof setTimeout> | null = null;

  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const signalHandlers = new Map<(typeof signals)[number], () => void>();

  const onStdinEnd = () => triggerShutdown('stdin:end');
  const onStdinClose = () => triggerShutdown('stdin:close');
  const onStdoutError = (err: unknown) => {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') {
      triggerShutdown(`stdout:${code.toLowerCase()}`);
    }
  };

  let restoreTransportOnClose: (() => void) | null = null;

  const detachAllListeners = (final = true) => {
    if (parentTimer) {
      clearInterval(parentTimer);
      parentTimer = null;
    }
    if (final) for (const [sig, handler] of signalHandlers) {
      process.off(sig, handler);
    }
    if (final) signalHandlers.clear();
    if (watchStdio) {
      removeEventListenerCompat(stdinObj, 'end', onStdinEnd);
      removeEventListenerCompat(stdinObj, 'close', onStdinClose);
      if (final) removeEventListenerCompat(stdoutObj, 'error', onStdoutError);
    }
    if (restoreTransportOnClose) {
      restoreTransportOnClose();
      restoreTransportOnClose = null;
    }
  };

  const triggerShutdown = (reason: string) => {
    if (shuttingDown || disposed) return;
    shuttingDown = true;
    detachAllListeners(false);

    console.error(`${name} 触发优雅退出 (${reason})，正在清理资源...`);

    const finish = () => {
      if (disposed) return;
      disposed = true;
      detachAllListeners();
      exitFn(0);
    };
    forceExitTimer = setTimeout(() => {
      forceExitTimer = null;
      console.error(`${name} 清理超时 (${forceExitTimeoutMs}ms)，强制退出`);
      finish();
    }, Math.max(100, forceExitTimeoutMs));
    forceExitTimer.unref?.();

    Promise.resolve()
      .then(() => onShutdown(reason))
      .catch((err) => {
        console.error(`${name} 优雅退出清理异常:`, err);
      })
      .finally(() => {
        if (forceExitTimer) {
          clearTimeout(forceExitTimer);
          forceExitTimer = null;
        }
        finish();
      });
  };

  // 1. POSIX 信号监听
  for (const sig of signals) {
    const handler = () => triggerShutdown(`signal:${sig}`);
    signalHandlers.set(sig, handler);
    process.on(sig, handler);
  }

  // 2. MCP stdio 断连监听（stdin end/close、stdout EPIPE、transport.onclose）
  if (watchStdio) {
    stdinObj.once('end', onStdinEnd);
    stdinObj.once('close', onStdinClose);
    stdoutObj.on('error', onStdoutError);

    if (transport) {
      const prevOnClose = transport.onclose;
      const wrappedOnClose = () => {
        try {
          prevOnClose?.();
        } finally {
          triggerShutdown('transport:onclose');
        }
      };
      transport.onclose = wrappedOnClose;
      restoreTransportOnClose = () => {
        if (transport.onclose === wrappedOnClose) {
          transport.onclose = prevOnClose;
        }
      };
    }

    // 防止启动阶段父进程已提前关闭管道导致的竞态漏检
    if (stdinObj.readableEnded || stdinObj.destroyed) {
      queueMicrotask(() => triggerShutdown('stdin:already-closed'));
    }
  }

  // 3. 父进程存活巡检（防父进程被 SIGKILL 或子孙进程继承管道 fd 导致 stdin 未发 EOF）
  if (watchParent) {
    if (initialPpid <= 1) {
      if (!allowInitParent) {
        queueMicrotask(() => triggerShutdown(`parent:already-orphan(ppid=${initialPpid})`));
      }
    } else {
      parentTimer = setInterval(() => {
        const currentPpid = getPpid();
        if (currentPpid <= 1 || currentPpid !== initialPpid || !checkAlive(initialPpid)) {
          triggerShutdown(`parent:gone(initial=${initialPpid},current=${currentPpid})`);
        }
      }, Math.max(100, checkIntervalMs));
      parentTimer.unref?.();
    }
  }

  return () => {
    if (disposed) return;
    disposed = true;
    detachAllListeners();
    if (forceExitTimer) {
      clearTimeout(forceExitTimer);
      forceExitTimer = null;
    }
  };
}
