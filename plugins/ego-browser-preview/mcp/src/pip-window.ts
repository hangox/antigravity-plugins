import { terminateChild } from '../../../../shared/terminate-child.ts';
/**
 * macOS 原生置顶悬浮小窗（PiP）管理器
 * - 优先使用预编译的 dist/ego-pip-helper
 * - 若缺失且当前为 macOS 且存在 swiftc，自动编译 native/ego-pip-helper.swift 至 ${dataDir}/ego-pip-helper 兜底
 * - 监听子进程 exit 事件同步状态，并在 MCP Server 退出时必定清理避免残留僵尸窗口
 */

import { promisify } from 'node:util';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export type PipResult = { ok: boolean; error?: string; open: boolean };
export interface PipWindowOptions {
  dataDir: string;
  helperBinaryPath?: string;
  spawnFn?: typeof spawn;
  onStatusChange?: (open: boolean) => void;
}

export class PipWindowManager {
  private readonly dataDir: string;
  private readonly stateFilePath: string;
  private readonly helperBinaryPath?: string;
  private readonly spawnFn: typeof spawn;
  private readonly onStatusChange?: (open: boolean) => void;

  private readonly controller = new AbortController();
  private preparing?: Promise<string>;
  private generation = 0;
  private readonly stopping = new Set<Promise<void>>();

  async shutdown(): Promise<void> {
    this.controller.abort();
    this.close();
    await Promise.allSettled([...this.stopping, this.preparing]);
  }

  private proc: ChildProcess | null = null;
  private lastOpenError = '';

  constructor(options: PipWindowOptions) {
    this.dataDir = options.dataDir;
    this.stateFilePath = join(options.dataDir, 'pip-window-state.json');
    this.helperBinaryPath = options.helperBinaryPath;
    this.spawnFn = options.spawnFn ?? spawn;
    this.onStatusChange = options.onStatusChange;
  }

  isSupported(): boolean {
    return process.platform === 'darwin';
  }

  isOpen(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  getLastError(): string {
    return this.lastOpenError;
  }

  /** 解析或按需编译 ego-pip-helper 二进制路径 */
  private async resolveHelperBinary(): Promise<string> {
    if (this.helperBinaryPath && existsSync(this.helperBinaryPath)) {
      return this.helperBinaryPath;
    }

    const currentDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join(currentDir, 'ego-pip-helper'),
      join(currentDir, '..', 'dist', 'ego-pip-helper'),
      join(currentDir, '..', '..', 'dist', 'ego-pip-helper'),
      // 兼容 sidecars/ego_ui/dist/ 向上查找 mcp/dist/ego-pip-helper
      join(currentDir, '..', '..', '..', 'mcp', 'dist', 'ego-pip-helper'),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }

    // 兜底：若存在 Swift 源码与 swiftc，现场编译到 dataDir
    const swiftCandidates = [
      join(currentDir, '..', 'native', 'ego-pip-helper.swift'),
      join(currentDir, '..', '..', 'native', 'ego-pip-helper.swift'),
      join(currentDir, '..', '..', '..', 'mcp', 'native', 'ego-pip-helper.swift'),
    ];
    const swiftSource = swiftCandidates.find((p) => existsSync(p));
    if (!swiftSource) {
      throw new Error('找不到 ego-pip-helper 可执行文件或 Swift 源码');
    }

    const compiledPath = join(this.dataDir, 'ego-pip-helper');
    if (existsSync(compiledPath)) {
      return compiledPath;
    }

    mkdirSync(this.dataDir, { recursive: true });
    await promisify(execFile)(
      'swiftc',
      ['-O', swiftSource, '-framework', 'Cocoa', '-framework', 'WebKit', '-o', compiledPath],
      { signal: this.controller.signal, timeout: 60_000 }
    );
    chmodSync(compiledPath, 0o755);
    return compiledPath;
  }

  async open(url: string): Promise<PipResult> {
    const generation = this.generation;
    if (this.controller.signal.aborted) return { ok: false, error: '浮窗服务已关闭', open: false };
    if (!this.isSupported()) {
      this.lastOpenError = '当前系统暂不支持原生置顶浮窗（仅支持 macOS）';
      return { ok: false, error: this.lastOpenError, open: false };
    }
    if (this.isOpen()) {
      return { ok: true, open: true };
    }

    try {
      const binPath = await (this.preparing ??= this.resolveHelperBinary().finally(() => { this.preparing = undefined; }));
      if (generation !== this.generation) return { ok: false, error: '浮窗打开已取消', open: false };
      if (this.isOpen()) return { ok: true, open: true };
      mkdirSync(this.dataDir, { recursive: true });
      const child = this.spawnFn(
        binPath,
        [
          '--url',
          url,
          '--state-file',
          this.stateFilePath,
          '--parent-pid',
          String(process.pid),
          '--width',
          '400',
          '--height',
          '270',
        ],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
        }
      );

      this.proc = child;
      this.lastOpenError = '';
      this.onStatusChange?.(true);

      let errBuf = '';
      child.stderr?.on('data', (chunk) => {
        errBuf = (errBuf + chunk.toString()).slice(-600);
      });

      child.once('error', (err) => {
        if (this.proc === child) {
          this.proc = null;
          this.lastOpenError = err.message;
          this.onStatusChange?.(false);
        }
      });

      child.once('exit', (code) => {
        if (this.proc === child) {
          this.proc = null;
          if (code && code !== 0 && errBuf.trim()) {
            this.lastOpenError = errBuf.trim();
          }
          this.onStatusChange?.(false);
        }
      });

      return { ok: true, open: true };
    } catch (err) {
      this.lastOpenError = err instanceof Error ? err.message : String(err);
      this.onStatusChange?.(false);
      return { ok: false, error: this.lastOpenError, open: false };
    }
  }

  close(): { ok: boolean; open: boolean } {
    this.generation++;
    const child = this.proc;
    this.proc = null;
    if (child && child.exitCode === null) {
      const task = terminateChild(child);
      this.stopping.add(task);
      void task.finally(() => this.stopping.delete(task));
      this.onStatusChange?.(false);
    }
    return { ok: true, open: false };
  }

  action(cmd: 'open' | 'close' | 'toggle', url: string): PipResult | Promise<PipResult> {
    if (cmd === 'open') return this.open(url);
    return cmd === 'close' ? this.close() : this.toggle(url);
  }

  async toggle(url: string): Promise<PipResult> {
    if (this.isOpen()) {
      return this.close();
    }
    return this.open(url);
  }
}
