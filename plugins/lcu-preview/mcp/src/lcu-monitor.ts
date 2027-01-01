/**
 * 读取 LCU Antigravity 状态桥输出的 `live-state.json` 并通过其 Unix Socket 发送 MonitorStop。
 */

import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface LcuCurrentState {
  id: string;
  sessionId: string;
  tool: string;
  target: string;
  bundleId: string;
  appName: string;
  titleHint: string;
  title: string;
  detail: string;
  startedAtMs: number;
  canStop: boolean;
}

export interface LcuHistoryItem {
  id: string;
  sessionId: string;
  tool: string;
  target: string;
  bundleId: string;
  appName: string;
  titleHint: string;
  title: string;
  detail: string;
  state: 'done' | 'stopped' | 'error';
  startedAtMs: number;
  endedAtMs: number;
  durationMs: number;
}

export interface LcuLiveState {
  pid: number;
  updatedAt: number;
  status: 'idle' | 'running' | 'approval' | 'done' | 'stopped' | 'error';
  activeCalls: number;
  socketPath?: string;
  current: LcuCurrentState | null;
  fallbackFramePath?: string;
  history: LcuHistoryItem[];
}

export const EMPTY_LCU_STATE: LcuLiveState = {
  pid: 0,
  updatedAt: 0,
  status: 'idle',
  activeCalls: 0,
  current: null,
  history: [],
};

/** 对齐 LCU `controlDirectory('antigravity', 'LCU_ANTIGRAVITY_CONTROL_DIR')` */
export function resolveLcuStateFile(override?: string): string {
  if (override) return override;
  const envFile = process.env.LCU_MONITOR_STATE_FILE?.trim();
  if (envFile) return envFile;
  const envDir = process.env.LCU_ANTIGRAVITY_CONTROL_DIR?.trim();
  if (envDir) return join(envDir, 'live-state.json');
  const stateDir = join(
    process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
    'lcu',
    'antigravity'
  );
  return join(stateDir, 'live-state.json');
}

/** 读取并安全解析 `live-state.json` */
export function readLcuLiveState(stateFile?: string): LcuLiveState {
  const path = resolveLcuStateFile(stateFile);
  if (!existsSync(path)) return { ...EMPTY_LCU_STATE, history: [] };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<LcuLiveState>;
    return {
      pid: typeof raw.pid === 'number' ? raw.pid : 0,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
      status:
        raw.status === 'running' ||
        raw.status === 'approval' ||
        raw.status === 'done' ||
        raw.status === 'stopped' ||
        raw.status === 'error'
          ? raw.status
          : 'idle',
      activeCalls: typeof raw.activeCalls === 'number' ? raw.activeCalls : 0,
      ...(typeof raw.socketPath === 'string' && raw.socketPath ? { socketPath: raw.socketPath } : {}),
      current: raw.current && typeof raw.current === 'object' ? (raw.current as LcuCurrentState) : null,
      ...(typeof raw.fallbackFramePath === 'string' && raw.fallbackFramePath
        ? { fallbackFramePath: raw.fallbackFramePath }
        : {}),
      history: Array.isArray(raw.history) ? (raw.history as LcuHistoryItem[]) : [],
    };
  } catch {
    return { ...EMPTY_LCU_STATE, history: [] };
  }
}

/** 通过 LCU relay Unix Socket 发送 `MonitorStop` 立即中止当前操作 */
export async function stopLcuControl(stateFile?: string): Promise<{ ok: boolean; count?: number; error?: string }> {
  const state = readLcuLiveState(stateFile);
  const socketPath = state.socketPath;
  if (!socketPath || !existsSync(socketPath)) {
    return { ok: false, error: '当前没有可中断的 LCU 会话' };
  }

  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;
    const finish = (res: { ok: boolean; count?: number; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(res);
    };

    const socket = createConnection(socketPath);
    const timer = setTimeout(() => finish({ ok: false, error: '发送停止指令超时' }), 4_000);
    socket.on('error', (err) => finish({ ok: false, error: err.message }));
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ hookEventName: 'MonitorStop' })}\n`);
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const idx = buffer.indexOf('\n');
      if (idx < 0) return;
      try {
        const res = JSON.parse(buffer.slice(0, idx)) as { ok?: boolean; result?: { count?: number }; error?: string };
        if (res.ok) {
          finish({ ok: true, count: res.result?.count ?? 0 });
        } else {
          finish({ ok: false, error: res.error || 'LCU 拒绝停止请求' });
        }
      } catch {
        finish({ ok: false, error: 'LCU 返回格式异常' });
      }
    });
    socket.on('end', () => finish({ ok: false, error: 'LCU 连接已关闭' }));
  });
}
