/**
 * 进程生命周期守卫单元测试 + 动态发现全部插件（含 Sidecar）真实孤儿化回归测试
 * 验证：
 * 1. installProcessLifecycleGuard 覆盖 stdin end/close、transport.onclose、父 PID 巡检与超时强退兜底
 * 2. 动态发现 plugins/ 下存在 mcp/dist/mcp-server.mjs 的插件，完成 MCP initialize 握手后：
 *    - 关闭 stdin 管道 → 5 秒内干净退出，零残留进程与监听端口
 *    - 模拟父进程被 SIGKILL 强杀（且第三方持有 stdin 写端不发 EOF）→ 仅凭父 PID 存活巡检 5 秒内干净退出，零残留进程与端口
 * 3. 动态发现 plugins/ 下存在 sidecars/<name>/dist/server.mjs 的 Sidecar，模拟父进程被 SIGKILL 强杀 → 5 秒内干净退出且释放端口
 */

import { afterEach, describe, expect, it } from 'bun:test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  installProcessLifecycleGuard,
  isProcessAlive,
  type TransportWithClose,
} from './lifecycle-guard.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

/** 动态发现当前仓库中带有 mcp/dist/mcp-server.mjs 的插件 */
function discoverMcpPlugins(): Array<{ name: string; hasRuntimeJson: boolean }> {
  const pluginsRoot = join(REPO_ROOT, 'plugins');
  if (!existsSync(pluginsRoot)) return [];
  const entries = readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const found: Array<{ name: string; hasRuntimeJson: boolean }> = [];
  for (const entry of entries) {
    const distEntry = join(pluginsRoot, entry.name, 'mcp', 'dist', 'mcp-server.mjs');
    if (!existsSync(distEntry)) continue;
    const srcEntry = join(pluginsRoot, entry.name, 'mcp', 'src', 'mcp-server.ts');
    const hasRuntimeJson = existsSync(srcEntry) && readFileSync(srcEntry, 'utf-8').includes('runtime.json');
    found.push({ name: entry.name, hasRuntimeJson });
  }
  return found;
}

/** 动态发现当前仓库中带有 sidecars/<sidecar>/dist/server.mjs 的 Sidecar */
function discoverSidecars(): Array<{ name: string; entry: string }> {
  const pluginsRoot = join(REPO_ROOT, 'plugins');
  if (!existsSync(pluginsRoot)) return [];
  const pluginEntries = readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const found: Array<{ name: string; entry: string }> = [];
  for (const pluginEntry of pluginEntries) {
    const sidecarsRoot = join(pluginsRoot, pluginEntry.name, 'sidecars');
    if (!existsSync(sidecarsRoot)) continue;
    const sidecarEntries = readdirSync(sidecarsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const sc of sidecarEntries) {
      const entryPath = join(sidecarsRoot, sc.name, 'dist', 'server.mjs');
      if (existsSync(entryPath)) {
        found.push({ name: `${pluginEntry.name}/sidecars/${sc.name}`, entry: entryPath });
      }
    }
  }
  return found;
}

const ALL_MCP_PLUGINS = discoverMcpPlugins();
const ALL_SIDECARS = discoverSidecars();

const tempDirs: string[] = [];
const trackedPids = new Set<number>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of trackedPids) {
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 忽略已退出进程
      }
    }
  }
  trackedPids.clear();

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略临时目录清理失败
    }
  }
});

async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, stepMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`等待条件超时 (${timeoutMs}ms)`);
}

/** 查询指定 PID 当前正在监听的本地 TCP 端口列表 */
function getListeningTcpPorts(pid: number): number[] {
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return [];
  try {
    const out = execFileSync(
      'lsof',
      ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'],
      { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const ports = new Set<number>();
    for (const line of out.split('\n')) {
      const m = line.match(/^n.*:(\d+)$/);
      if (m) {
        const port = Number.parseInt(m[1], 10);
        if (port > 0) ports.add(port);
      }
    }
    return [...ports];
  } catch {
    return [];
  }
}

/** 检查本地端口是否已彻底关闭（无法建立 TCP 连接） */
async function isTcpPortClosed(port: number): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    const sock = createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (closed: boolean) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {
        // 忽略销毁异常
      }
      resolvePromise(closed);
    };
    sock.setTimeout(300);
    sock.once('connect', () => finish(false));
    sock.once('error', () => finish(true));
    sock.once('timeout', () => finish(true));
  });
}

/** 向 MCP stdio 子进程发送 initialize 请求并等待响应，确认进程与内部服务完整启动 */
async function performMcpInitialize(child: ChildProcess, timeoutMs = 6000): Promise<void> {
  const req = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'orphan-regression-test', version: '1.0.0' },
    },
  };

  let stdoutBuf = '';
  let stderrTail = '';
  let initialized = false;

  const onStdout = (chunk: Buffer) => {
    stdoutBuf += chunk.toString('utf-8');
    const lines = stdoutBuf.split('\n');
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as { id?: number; result?: unknown };
        if (msg.id === 1 && msg.result) {
          initialized = true;
        }
      } catch {
        // 忽略不完整行
      }
    }
  };
  const onStderr = (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf-8')).slice(-800);
  };

  child.stdout?.on('data', onStdout);
  child.stderr?.on('data', onStderr);

  try {
    child.stdin?.write(`${JSON.stringify(req)}\n`);
    await waitFor(() => {
      if (child.exitCode !== null) {
        throw new Error(`MCP 进程提前退出 (code=${child.exitCode}): ${stderrTail}`);
      }
      return initialized;
    }, timeoutMs);
  } finally {
    child.stdout?.off('data', onStdout);
    child.stderr?.off('data', onStderr);
  }
}

describe('installProcessLifecycleGuard 单元测试', () => {
  it('stdin end 与 transport.onclose 触发幂等清理且保留原 SDK onclose 回调', async () => {
    const fakeStdin = new EventEmitter() as EventEmitter & {
      readableEnded: boolean;
      destroyed: boolean;
    };
    fakeStdin.readableEnded = false;
    fakeStdin.destroyed = false;
    const fakeStdout = new EventEmitter();

    let sdkCloseCalls = 0;
    const transport: TransportWithClose = {
      onclose: () => {
        sdkCloseCalls += 1;
      },
    };
    const reasons: string[] = [];
    const exitCodes: number[] = [];

    const dispose = installProcessLifecycleGuard({
      name: '[test-guard]',
      transport,
      stdin: fakeStdin,
      stdout: fakeStdout,
      watchStdio: true,
      watchParent: false,
      onShutdown: async (reason) => {
        reasons.push(reason);
      },
      exitFn: (code) => {
        exitCodes.push(code);
      },
    });

    try {
      // 先触发 transport.onclose，再发 stdin end，应幂等仅执行一次 shutdown
      transport.onclose?.();
      fakeStdin.emit('end');
      await waitFor(() => exitCodes.length === 1, 1000);
      expect(sdkCloseCalls).toBe(1);
      expect(reasons).toEqual(['transport:onclose']);
      expect(exitCodes).toEqual([0]);
    } finally {
      dispose();
    }
  });

  it('父进程 PPID 变为 1 或父进程消失时，巡检自动触发清理退出', async () => {
    let currentPpid = 42000;
    let parentAlive = true;
    const reasons: string[] = [];
    const exitCodes: number[] = [];

    const dispose = installProcessLifecycleGuard({
      name: '[test-parent]',
      watchStdio: false,
      watchParent: true,
      parentCheckIntervalMs: 100,
      getPpid: () => currentPpid,
      isPidAlive: () => parentAlive,
      onShutdown: (reason) => {
        reasons.push(reason);
      },
      exitFn: (code) => {
        exitCodes.push(code);
      },
    });

    try {
      await new Promise((r) => setTimeout(r, 150));
      expect(reasons).toHaveLength(0);

      // 模拟父进程被 SIGKILL，子进程被 PID 1 收养
      currentPpid = 1;
      parentAlive = false;
      await waitFor(() => exitCodes.length === 1, 1000);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toContain('parent:gone');
      expect(exitCodes).toEqual([0]);
    } finally {
      dispose();
    }
  });

  it('onShutdown 挂死超过 forceExitTimeoutMs 时强制退出兜底生效', async () => {
    const fakeStdin = new EventEmitter() as EventEmitter & {
      readableEnded: boolean;
      destroyed: boolean;
    };
    fakeStdin.readableEnded = false;
    fakeStdin.destroyed = false;
    const exitCodes: number[] = [];

    const dispose = installProcessLifecycleGuard({
      name: '[test-force-exit]',
      stdin: fakeStdin,
      stdout: new EventEmitter(),
      watchStdio: true,
      watchParent: false,
      forceExitTimeoutMs: 150,
      onShutdown: () => new Promise<void>(() => {}), // 永不 resolve
      exitFn: (code) => {
        exitCodes.push(code);
      },
    });

    try {
      const t0 = Date.now();
      fakeStdin.emit('close');
      await waitFor(() => exitCodes.length === 1, 1000);
      expect(Date.now() - t0).toBeLessThan(800);
      expect(exitCodes).toEqual([0]);
    } finally {
      dispose();
    }
  });
});

/** 检查目标构建产物是否已接入生命周期守卫（兼容尚未入库的插件或旧版产物） */
function hasLifecycleGuardEntry(entryPath: string): boolean {
  return existsSync(entryPath) && readFileSync(entryPath, 'utf-8').includes('parent:gone');
}

describe(`全部 ${ALL_MCP_PLUGINS.length} 个插件 dist/mcp-server.mjs 真实防孤儿回归验证`, () => {
  for (const plugin of ALL_MCP_PLUGINS) {
    const entryPath = join(REPO_ROOT, 'plugins', plugin.name, 'mcp', 'dist', 'mcp-server.mjs');
    const enabled = hasLifecycleGuardEntry(entryPath);

    it.skipIf(!enabled)(`${plugin.name}: 关闭 stdin 管道后 5 秒内干净退出且零残留端口与进程`, async () => {
      expect(existsSync(entryPath)).toBe(true);
      const dataDir = makeTempDir(`mcp-stdin-${plugin.name}-`);

      const child = spawn(process.execPath === 'bun' ? 'node' : 'node', [entryPath, `--data-dir=${dataDir}`], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          AGY_PARENT_CHECK_INTERVAL_MS: '300',
        },
      });
      if (child.pid) trackedPids.add(child.pid);

      await performMcpInitialize(child);
      expect(child.pid).toBeDefined();
      const pid = child.pid!;

      // 确认其内部 HTTP Server 已实际监听本地端口
      await waitFor(() => getListeningTcpPorts(pid).length > 0, 3000);
      const ports = getListeningTcpPorts(pid);
      expect(ports.length).toBeGreaterThan(0);

      // 关闭 stdin 模拟宿主断开连接
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => {
        child.once('exit', (code, signal) => res({ code, signal }));
      });
      const t0 = Date.now();
      child.stdin?.end();

      const exitRes = await Promise.race([
        exitPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${plugin.name} 关闭 stdin 后 5 秒内未退出`)), 5000)),
      ]);
      const elapsedMs = Date.now() - t0;

      expect(exitRes.code).toBe(0);
      expect(elapsedMs).toBeLessThan(5000);
      expect(isProcessAlive(pid)).toBe(false);

      // 校验所有之前监听的本地端口已彻底释放
      for (const port of ports) {
        await waitFor(() => isTcpPortClosed(port), 2000);
      }

      if (plugin.hasRuntimeJson) {
        expect(existsSync(join(dataDir, 'runtime.json'))).toBe(false);
      }
    }, 15_000);

    it.skipIf(!enabled)(`${plugin.name}: 模拟父进程 SIGKILL（FIFO 保持 stdin 打开不发 EOF）后 5 秒内凭父 PID 巡检触发 parent:gone 退出`, async () => {
      expect(existsSync(entryPath)).toBe(true);
      const dataDir = makeTempDir(`mcp-sigkill-${plugin.name}-`);
      const fifoPath = join(dataDir, 'stdin.fifo');
      const stderrLogPath = join(dataDir, 'child.stderr.log');
      execFileSync('mkfifo', [fifoPath]);
      // 使用 O_RDWR 永久保持 FIFO 写端打开，确保 mockParent 被 SIGKILL 后子进程绝不收到 stdin EOF，
      // 从而 100% 独立验证父 PID 存活巡检（PPID=1 -> parent:gone）本身生效
      const keeperFd = openSync(fifoPath, 'r+');

      try {
        const parentHelperCode = `
          const { spawn } = require('node:child_process');
          const fs = require('node:fs');
          const inFd = fs.openSync(process.argv[3], 'r');
          const errFd = fs.openSync(process.argv[4], 'w');
          const child = spawn('node', [process.argv[1], '--data-dir=' + process.argv[2]], {
            stdio: [inFd, 'pipe', errFd],
            env: { ...process.env, AGY_PARENT_CHECK_INTERVAL_MS: '250' },
          });
          let outBuf = '';
          child.stdout.on('data', (chunk) => {
            outBuf += chunk.toString('utf8');
            if (outBuf.includes('"id":1')) {
              process.stdout.write(JSON.stringify({ ready: true, childPid: child.pid }) + '\\n');
            }
          });
          process.stdout.write(JSON.stringify({ spawned: true, childPid: child.pid }) + '\\n');
          setInterval(() => {}, 10000);
        `;

        const mockParent = spawn('node', ['-e', parentHelperCode, entryPath, dataDir, fifoPath, stderrLogPath], {
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (mockParent.pid) trackedPids.add(mockParent.pid);

        let childPid = 0;
        let childReady = false;
        let buf = '';
        mockParent.stdout?.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf-8');
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line) as { spawned?: boolean; ready?: boolean; childPid?: number };
              if (msg.childPid) {
                childPid = msg.childPid;
                trackedPids.add(childPid);
              }
              if (msg.ready) childReady = true;
            } catch {
              // 忽略非 JSON 输出
            }
          }
        });

        await waitFor(() => childPid > 0, 4000);
        // 通过 FIFO 写入 MCP initialize 请求
        writeSync(
          keeperFd,
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'sigkill-test', version: '1.0.0' },
            },
          })}\n`
        );
        await waitFor(() => childReady, 6000);
        await waitFor(() => getListeningTcpPorts(childPid).length > 0, 3000);
        const ports = getListeningTcpPorts(childPid);
        expect(ports.length).toBeGreaterThan(0);

        // 对模拟父进程发送 SIGKILL（FIFO 写端仍由当前进程保持打开，绝不会触发 stdin:end）
        const t0 = Date.now();
        mockParent.kill('SIGKILL');
        await waitFor(() => mockParent.exitCode !== null || mockParent.signalCode !== null, 2000);

        // 断言子进程在 5 秒内仅凭 PPID=1 父进程巡检干净退出，并确认确实由 parent:gone 触发
        await waitFor(() => !isProcessAlive(childPid), 5000);
        expect(Date.now() - t0).toBeLessThan(5000);
        const stderrLog = existsSync(stderrLogPath) ? readFileSync(stderrLogPath, 'utf-8') : '';
        expect(stderrLog).toContain('parent:gone');

        // 断言监听端口与 runtime.json 已彻底释放
        for (const port of ports) {
          await waitFor(() => isTcpPortClosed(port), 2000);
        }
        if (plugin.hasRuntimeJson) {
          expect(existsSync(join(dataDir, 'runtime.json'))).toBe(false);
        }
      } finally {
        try {
          closeSync(keeperFd);
        } catch {
          // 忽略关闭异常
        }
      }
    }, 15_000);
  }
});

describe(`全部 ${ALL_SIDECARS.length} 个 Sidecar dist/server.mjs 父进程 SIGKILL 自动退出回归验证`, () => {
  for (const sidecar of ALL_SIDECARS) {
    it.skipIf(!hasLifecycleGuardEntry(sidecar.entry))(`${sidecar.name}: 模拟父进程 SIGKILL 后 5 秒内干净退出且释放端口`, async () => {
      expect(existsSync(sidecar.entry)).toBe(true);
      const dataDir = makeTempDir(`sidecar-sigkill-`);

      const parentHelperCode = `
        const { spawn } = require('node:child_process');
        const child = spawn('node', [process.argv[1]], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
            ANTIGRAVITY_SIDECAR_UI_TOKEN: 'test-token',
            AGY_PARENT_CHECK_INTERVAL_MS: '250',
          },
        });
        child.stdout.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          const m = text.match(/http:\\/\\/127\\.0\\.0\\.1:(\\d+)/);
          if (m) {
            process.stdout.write(JSON.stringify({ ready: true, childPid: child.pid, port: Number(m[1]) }) + '\\n');
          }
        });
        process.stdout.write(JSON.stringify({ spawned: true, childPid: child.pid }) + '\\n');
        setInterval(() => {}, 10000);
      `;

      const mockParent = spawn('node', ['-e', parentHelperCode, sidecar.entry], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, HOME: process.env.HOME, TMPDIR: dataDir },
      });
      if (mockParent.pid) trackedPids.add(mockParent.pid);

      let childPid = 0;
      let sidecarPort = 0;
      let buf = '';
      mockParent.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf-8');
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line) as { childPid?: number; port?: number };
            if (msg.childPid) {
              childPid = msg.childPid;
              trackedPids.add(childPid);
            }
            if (msg.port) sidecarPort = msg.port;
          } catch {
            // 忽略非 JSON 行
          }
        }
      });

      await waitFor(() => childPid > 0 && sidecarPort > 0, 5000);
      const healthRes = await fetch(`http://127.0.0.1:${sidecarPort}/healthz`);
      expect(healthRes.status).toBe(200);

      // 强杀模拟父进程
      const t0 = Date.now();
      mockParent.kill('SIGKILL');
      await waitFor(() => mockParent.exitCode !== null || mockParent.signalCode !== null, 2000);

      await waitFor(() => !isProcessAlive(childPid), 5000);
      expect(Date.now() - t0).toBeLessThan(5000);
      await waitFor(() => isTcpPortClosed(sidecarPort), 2000);
    }, 15_000);
  }
});

it('清理期重复信号及 EPIPE 不打断回收，退出后恢复原监听器数量', async () => {
  const stdout = new EventEmitter();
  const stdin = new EventEmitter();
  const before = process.listenerCount('SIGTERM');
  let calls = 0;
  let exits = 0;
  const dispose = installProcessLifecycleGuard({
    name: '[关停竞态]', stdin, stdout, watchParent: false,
    onShutdown: async () => { calls++; await Bun.sleep(25); },
    exitFn: () => { exits++; },
  });
  try {
    stdin.emit('end');
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    const handler = process.listeners('SIGTERM').at(-1)!;
    handler('SIGTERM');
    stdout.emit('error', { code: 'EPIPE' });
    await waitFor(() => exits === 1, 1000);
    expect(calls).toBe(1);
    expect(process.listenerCount('SIGTERM')).toBe(before);
    expect(stdout.listenerCount('error')).toBe(0);
  } finally {
    dispose();
  }
});
