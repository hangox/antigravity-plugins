/**
 * 封装 macOS 无头命令行 ScreenCaptureKit 截帧器（mcp/dist/lcu-window-capture）。
 * - listWindows(): 枚举本机可预览的应用窗口
 * - WindowStreamSession: 按需拉起 --stream 子进程，解析 [4 字节大端长度][JPEG 字节] 帧流
 * - stop() 立即 SIGTERM 终止子进程，确保空闲零开销、不留录屏指示
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface WindowInfo {
  windowId: number;
  bundleId: string;
  appName: string;
  title: string;
  width: number;
  height: number;
  isOnScreen: boolean;
}

export interface StreamTarget {
  windowId?: number;
  bundleId?: string;
  appName?: string;
  titleHint?: string;
}

export interface FrameSnapshot {
  jpeg: Buffer;
  seq: number;
  updatedAt: number;
}

/** 定位打包好的无头截帧器二进制 */
export function resolveCaptureBinary(override?: string): string | undefined {
  if (override && existsSync(override)) return override;
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(currentDir, 'lcu-window-capture'),
    join(currentDir, '..', 'dist', 'lcu-window-capture'),
    join(currentDir, '..', '..', '..', 'mcp', 'dist', 'lcu-window-capture'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return undefined;
}

/** 计算推流目标唯一键 */
export function targetStreamKey(target: StreamTarget | null | undefined): string {
  if (!target) return '';
  if (target.windowId && target.windowId > 0) return `win:${target.windowId}`;
  const bid = (target.bundleId ?? '').trim().toLowerCase();
  const app = (target.appName ?? '').trim().toLowerCase();
  const hint = (target.titleHint ?? '').trim().toLowerCase();
  if (!bid && !app) return '';
  return `app:${bid}|${app}|${hint}`;
}

/** 枚举当前可预览窗口 */
export async function listCapturableWindows(binaryPath?: string): Promise<WindowInfo[]> {
  if (process.platform !== 'darwin') return [];
  const bin = resolveCaptureBinary(binaryPath);
  if (!bin) return [];
  try {
    const { stdout } = await execFileAsync(bin, ['--list-windows'], {
      timeout: 6_000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? (parsed as WindowInfo[]) : [];
  } catch {
    return [];
  }
}

export interface WindowStreamOptions {
  binaryPath?: string;
  fps?: number;
  maxSide?: number;
  quality?: number;
  onFrame: (frame: FrameSnapshot) => void;
  onStatus: (status: string, error?: string) => void;
}

/** 按需运行的 ScreenCaptureKit 帧流会话（含停滞看门狗与自动重连） */
export class WindowStreamSession {
  private proc: ChildProcess | null = null;
  private activeKey = '';
  private lastTarget: StreamTarget | null = null;
  private autoRetryEnabled = false;
  private retryCount = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private lastFrameAt = 0;
  private buffer: Buffer = Buffer.alloc(0);
  private seq = 0;
  private lastFrame: FrameSnapshot | null = null;
  private status: 'idle' | 'connecting' | 'streaming' | 'error' = 'idle';
  private errorMessage = '';
  private readonly options: WindowStreamOptions;

  constructor(options: WindowStreamOptions) {
    this.options = options;
  }

  get currentKey(): string {
    return this.activeKey;
  }

  get streamStatus(): 'idle' | 'connecting' | 'streaming' | 'error' {
    return this.status;
  }

  get streamError(): string {
    return this.errorMessage;
  }

  get latestFrame(): FrameSnapshot | null {
    return this.lastFrame;
  }

  get frameSeq(): number {
    return this.seq;
  }

  get isStalled(): boolean {
    if (!this.proc) return false;
    const now = Date.now();
    if (this.status === 'connecting') return now - this.startedAt > 4_500;
    if (this.status === 'streaming') return now - this.lastFrameAt > 5_500;
    return false;
  }

  start(target: StreamTarget, { forceRestart = false } = {}): void {
    if (process.platform !== 'darwin') {
      this.setStatus('error', '仅 macOS 支持 ScreenCaptureKit 实时窗口预览');
      return;
    }
    const key = targetStreamKey(target);
    if (!key) {
      this.stop();
      return;
    }
    const isSameKey = this.activeKey === key;
    if (this.proc && isSameKey && !forceRestart) {
      return;
    }
    const bin = resolveCaptureBinary(this.options.binaryPath);
    if (!bin) {
      this.setStatus('error', '未找到截帧辅助程序 lcu-window-capture');
      return;
    }

    // 同目标重连不清空旧帧，避免画面闪黑
    const preserveFrame = isSameKey && Boolean(this.lastFrame);
    this.killCurrentProcess();
    this.clearTimers();

    this.lastTarget = target;
    this.autoRetryEnabled = true;
    this.activeKey = key;
    this.buffer = Buffer.alloc(0);
    if (!preserveFrame) this.lastFrame = null;
    this.startedAt = Date.now();
    this.lastFrameAt = Date.now();
    this.setStatus('connecting', '');

    const args = [
      '--stream',
      '--fps', String(this.options.fps ?? 5),
      '--max-side', String(this.options.maxSide ?? 1280),
      '--quality', String(this.options.quality ?? 0.78),
    ];
    if (target.windowId && target.windowId > 0) {
      args.push('--window-id', String(target.windowId));
    }
    if (target.bundleId) args.push('--bundle-id', target.bundleId);
    if (target.appName) args.push('--app-name', target.appName);
    if (target.titleHint) args.push('--title-hint', target.titleHint);

    let child: ChildProcess;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      this.setStatus('error', err instanceof Error ? err.message : String(err));
      this.scheduleRetry();
      return;
    }
    this.proc = child;
    this.ensureStallWatcher();

    let stderrText = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (!text) return;
      if (text.includes('STREAMING ')) {
        if (this.proc === child && this.status === 'connecting') {
          this.setStatus('streaming', '');
        }
      } else {
        stderrText = text.slice(0, 180);
      }
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.proc !== child) return;
      this.consumeChunk(chunk);
    });

    child.on('error', (err) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.clearStallWatcher();
      this.setStatus('error', err.message);
      this.scheduleRetry();
    });

    child.on('exit', (code) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.clearStallWatcher();
      if (!this.autoRetryEnabled) {
        this.activeKey = '';
        if (this.status !== 'idle') this.setStatus('idle', '');
        return;
      }
      if (code && code !== 0) {
        this.setStatus('error', stderrText || `截帧进程退出 (code=${code})`);
      }
      this.scheduleRetry();
    });
  }

  restart(): void {
    if (!this.lastTarget) return;
    this.retryCount = 0;
    this.start(this.lastTarget, { forceRestart: true });
  }

  stop(): void {
    this.autoRetryEnabled = false;
    this.lastTarget = null;
    this.retryCount = 0;
    this.clearTimers();
    this.killCurrentProcess();
    this.activeKey = '';
    this.buffer = Buffer.alloc(0);
    if (this.status !== 'idle') {
      this.setStatus('idle', '');
    }
  }

  private killCurrentProcess(): void {
    const old = this.proc;
    this.proc = null;
    if (!old) return;
    try {
      if (old.exitCode === null && !old.killed) {
        old.kill('SIGTERM');
        const forceKill = setTimeout(() => {
          try {
            if (old.exitCode === null) old.kill('SIGKILL');
          } catch {
            // 忽略已退出进程
          }
        }, 500);
        forceKill.unref?.();
      }
    } catch {
      // 忽略已退出进程
    }
  }

  private clearStallWatcher(): void {
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearStallWatcher();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private ensureStallWatcher(): void {
    if (this.stallTimer) return;
    this.stallTimer = setInterval(() => {
      if (!this.autoRetryEnabled || !this.lastTarget || !this.proc) return;
      if (this.isStalled) {
        this.killCurrentProcess();
        this.clearStallWatcher();
        this.setStatus('connecting', '画面流停滞，正在重连…');
        this.scheduleRetry();
      }
    }, 1_500);
    this.stallTimer.unref?.();
  }

  private scheduleRetry(): void {
    if (!this.autoRetryEnabled || !this.lastTarget || this.retryTimer) return;
    const delayMs = this.retryCount < 3 ? 800 : 2_500;
    this.retryCount += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.autoRetryEnabled || !this.lastTarget) return;
      this.start(this.lastTarget, { forceRestart: true });
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private setStatus(next: 'idle' | 'connecting' | 'streaming' | 'error', error: string): void {
    this.status = next;
    this.errorMessage = error;
    this.options.onStatus(next, error);
  }

  private consumeChunk(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const frameLen = this.buffer.readUInt32BE(0);
      if (frameLen === 0 || frameLen > 16 * 1024 * 1024) {
        this.killCurrentProcess();
        this.clearStallWatcher();
        this.setStatus('error', '截帧数据协议异常');
        this.scheduleRetry();
        return;
      }
      if (this.buffer.length < 4 + frameLen) return;
      const jpeg = Buffer.from(this.buffer.subarray(4, 4 + frameLen));
      this.buffer = this.buffer.subarray(4 + frameLen);
      this.seq += 1;
      this.retryCount = 0;
      const now = Date.now();
      this.lastFrameAt = now;
      const frame: FrameSnapshot = {
        jpeg,
        seq: this.seq,
        updatedAt: now,
      };
      this.lastFrame = frame;
      if (this.status !== 'streaming') {
        this.setStatus('streaming', '');
      }
      this.options.onFrame(frame);
    }
  }
}
