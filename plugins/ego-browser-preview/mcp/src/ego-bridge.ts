/**
 * ego-browser 监控与实时抓帧桥接器
 * - 通过本地 Unix Domain Socket 连接常驻 `ego-browser nodejs` worker 子进程，避免冷启动与 stdin 提前 EOF
 * - 优先使用 CDP `Page.startScreencast` 变化推帧（实测 ~43ms / ~17KB JPEG，零超时），并支持按需 `Page.captureScreenshot` 兜底
 * - 严格安全红线：
 *   1. 绝不对 ownership === "user" 的用户空间调用 claimTaskSpace()
 *   2. 绝不对 ownership === "agentDelegatedToUser" 的空间调用 takeOverTaskSpace()（仅标记 waiting_user 并保留最后一帧）
 *   3. 仅对 ownership === "agent" 的空间自动跟踪并抓帧
 * - 按需休眠：无订阅者且浮窗未打开超过 15 秒后停止推帧并优雅释放 worker 子进程
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface EgoSpaceInfo {
  id: number;
  name: string;
  ownership: 'agent' | 'user' | 'agentDelegatedToUser' | string;
  profileId?: string;
  profileName?: string;
  recentTabTitles?: string[];
  taskId?: string;
}

export interface EgoTabInfo {
  label: string;
  title: string;
  url: string;
  active: boolean;
  openedBy?: string;
}

export type EgoMonitorStatus = 'idle' | 'working' | 'waiting_user' | 'paused' | 'disconnected' | 'error';

export interface EgoMonitorState {
  status: EgoMonitorStatus;
  connected: boolean;
  paused: boolean;
  pipOpen: boolean;
  pipSupported: boolean;
  intervalMs: number;
  followMode: 'auto' | 'pinned';
  activeSpaceId: number | null;
  activeSpaceName: string;
  activeSpaceOwnership: string;
  selectedTabLabel: string;
  url: string;
  title: string;
  spaces: EgoSpaceInfo[];
  tabs: EgoTabInfo[];
  frameSeq: number;
  frameTs: number;
  frameWidth: number;
  frameHeight: number;
  fps: number;
  lastError: string;
  subscriberCount: number;
}

export interface EgoFrameMeta {
  seq: number;
  ts: number;
  width: number;
  height: number;
  bytes: number;
  url: string;
  title: string;
}

export interface MouseInputParams {
  spaceId?: number;
  tabLabel?: string;
  kind: 'click' | 'down' | 'move' | 'up' | 'wheel';
  xRatio: number;
  yRatio: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
}

export interface KeyInputParams {
  spaceId?: number;
  tabLabel?: string;
  text?: string;
  chord?: string;
}

export interface NavigateParams {
  spaceId?: number;
  tabLabel?: string;
  op: 'back' | 'forward' | 'reload' | 'goto';
  url?: string;
}

export interface WorkerClient {
  poll(): Promise<{ ok: boolean; spaces?: EgoSpaceInfo[]; error?: string }>;
  getTabs(spaceId: number): Promise<{ ok: boolean; tabs?: EgoTabInfo[]; error?: string }>;
  startScreencast(
    spaceId: number,
    tabLabel: string | undefined,
    intervalMs: number
  ): Promise<{ ok: boolean; label?: string; title?: string; url?: string; tabs?: EgoTabInfo[]; error?: string }>;
  pollFrames(): Promise<{
    ok: boolean;
    frames?: Array<{
      data: string;
      width: number;
      height: number;
      ts: number;
    }>;
    tabs?: EgoTabInfo[];
    label?: string;
    title?: string;
    url?: string;
    error?: string;
  }>;
  stopScreencast(): Promise<void>;
  captureOnce(
    spaceId: number,
    tabLabel: string | undefined
  ): Promise<{
    ok: boolean;
    data?: string;
    width?: number;
    height?: number;
    tabs?: EgoTabInfo[];
    label?: string;
    title?: string;
    url?: string;
    error?: string;
  }>;
  bringToFront(
    spaceId: number,
    tabLabel?: string
  ): Promise<{ ok: boolean; label?: string; title?: string; url?: string; error?: string }>;
  handOff(spaceId: number, tabLabel?: string): Promise<{ ok: boolean; error?: string }>;
  takeOver(spaceId: number): Promise<{ ok: boolean; error?: string }>;
  mouseInput(params: Required<Pick<MouseInputParams, 'spaceId' | 'kind' | 'xRatio' | 'yRatio'>> & Omit<MouseInputParams, 'spaceId' | 'kind' | 'xRatio' | 'yRatio'>): Promise<{ ok: boolean; error?: string }>;
  keyInput(params: Required<Pick<KeyInputParams, 'spaceId'>> & Omit<KeyInputParams, 'spaceId'>): Promise<{ ok: boolean; error?: string }>;
  navigate(params: Required<Pick<NavigateParams, 'spaceId' | 'op'>> & Omit<NavigateParams, 'spaceId' | 'op'>): Promise<{ ok: boolean; url?: string; title?: string; error?: string }>;
  close(): Promise<void>;
}

export interface EgoBridgeOptions {
  defaultIntervalMs?: number;
  idlePollMs?: number;
  sleepAfterIdleMs?: number;
  workerFactory?: () => Promise<WorkerClient>;
  focusEgoFn?: () => Promise<void>;
  pipSupported?: boolean;
}

const VALID_INTERVALS = new Set([250, 400, 800]);
const DEFAULT_INTERVAL_MS = 400;
const DEFAULT_IDLE_POLL_MS = 1200;
const DEFAULT_SLEEP_AFTER_IDLE_MS = 15_000;
const DESIRED_SPACE_TTL_MS = 15_000;

/** 注入 ego-browser nodejs 的常驻 worker 脚本（通过 Unix Socket 接收指令并回传） */
function buildWorkerScript(sockPath: string): string {
  return `
const net = await import("node:net");
const sock = net.createConnection(${JSON.stringify(sockPath)});
const emit = (obj) => {
  if (!sock.destroyed) sock.write(JSON.stringify(obj) + "\\n");
};
await new Promise((res, rej) => {
  sock.once("connect", res);
  sock.once("error", rej);
});
emit({ type: "ready" });

let castState = {
  active: false,
  spaceId: null,
  label: null,
  page: null,
  task: null,
  viewport: { width: 0, height: 0 },
};

async function stopCast() {
  if (castState.active && castState.page) {
    try {
      await castState.page.cdp("Page.stopScreencast", {}, { timeout: 2000 });
    } catch {}
  }
  castState = {
    active: false,
    spaceId: null,
    label: null,
    page: null,
    task: null,
    viewport: { width: 0, height: 0 },
  };
}

async function resolveTargetPage(spaceId, tabLabel) {
  if (castState.active && castState.spaceId === spaceId && castState.page && (!tabLabel || castState.label === tabLabel)) {
    return { task: castState.task, page: castState.page, label: castState.label };
  }
  const task = await useTaskSpace(spaceId);
  const rawTabs = await task.tabs();
  const target = pickTab(rawTabs, tabLabel);
  if (!target) return null;
  return { task, page: task.page(target.label), label: target.label };
}

function clampRatio(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

async function resolveViewportCoords(page, xRatio, yRatio) {
  let vw = Number(castState.viewport.width || 0);
  let vh = Number(castState.viewport.height || 0);
  if (vw <= 0 || vh <= 0) {
    try {
      const dim = await page.evaluate(() => ({
        width: window.innerWidth || document.documentElement.clientWidth || 1280,
        height: window.innerHeight || document.documentElement.clientHeight || 800,
      }));
      vw = Number(dim?.width || 1280);
      vh = Number(dim?.height || 800);
      castState.viewport = { width: vw, height: vh };
    } catch {
      vw = 1280;
      vh = 800;
    }
  }
  return {
    x: Math.round(clampRatio(xRatio) * vw),
    y: Math.round(clampRatio(yRatio) * vh),
  };
}

function normalizeTabs(tabs) {
  return tabs
    .filter((t) => t && t.label)
    .map((t) => ({
      label: String(t.label),
      title: String(t.title || ""),
      url: String(t.url || ""),
      active: Boolean(t.active),
      openedBy: t.openedBy ? String(t.openedBy) : undefined,
    }));
}

function pickTab(tabs, desiredLabel) {
  const usable = tabs.filter((t) => t && t.label);
  if (desiredLabel) {
    const exact = usable.find((t) => t.label === desiredLabel);
    if (exact) return exact;
  }
  return usable.find((t) => t.active) || usable[0] || null;
}

const queue = [];
let running = false;

async function handle(msg) {
  try {
    if (msg.cmd === "poll") {
      const spaces = await listTaskSpaces();
      emit({
        id: msg.id,
        ok: true,
        spaces: spaces.map((s) => ({
          id: s.id,
          name: String(s.name || ""),
          ownership: String(s.ownership || ""),
          profileId: s.profileId ? String(s.profileId) : undefined,
          profileName: s.profileName ? String(s.profileName) : undefined,
          recentTabTitles: Array.isArray(s.recentTabTitles) ? s.recentTabTitles.map(String) : undefined,
          taskId: s.taskId ? String(s.taskId) : undefined,
        })),
      });
    } else if (msg.cmd === "getTabs") {
      const task = await useTaskSpace(msg.spaceId);
      const tabs = normalizeTabs(await task.tabs());
      emit({ id: msg.id, ok: true, tabs });
    } else if (msg.cmd === "startScreencast") {
      await stopCast();
      const task = await useTaskSpace(msg.spaceId);
      const rawTabs = await task.tabs();
      const target = pickTab(rawTabs, msg.tabLabel);
      if (!target) {
        emit({ id: msg.id, ok: false, error: "当前任务空间没有可预览的标签页" });
        return;
      }
      const page = task.page(target.label);
      const everyNth = msg.intervalMs <= 260 ? 1 : msg.intervalMs <= 450 ? 2 : 3;
      await page.cdp("Page.startScreencast", {
        format: "jpeg",
        quality: 68,
        maxWidth: 1280,
        maxHeight: 800,
        everyNthFrame: everyNth,
      }, { timeout: 3000 });
      castState = {
        active: true,
        spaceId: msg.spaceId,
        label: target.label,
        page,
        task,
        viewport: { width: 0, height: 0 },
      };
      emit({
        id: msg.id,
        ok: true,
        label: target.label,
        title: String(target.title || ""),
        url: String(target.url || ""),
        tabs: normalizeTabs(rawTabs),
      });
    } else if (msg.cmd === "pollFrames") {
      if (!castState.active || !castState.page || !castState.task) {
        emit({ id: msg.id, ok: false, error: "screencast 未启动" });
        return;
      }
      const evts = await castState.page.events();
      const rawFrames = [];
      for (const evt of evts) {
        if (evt && evt.method === "Page.screencastFrame" && evt.params && evt.params.data) {
          rawFrames.push(evt.params);
        }
      }
      // 逐一 ACK 释放 Chromium 推流背压
      for (const f of rawFrames) {
        try {
          await castState.page.cdp("Page.screencastFrameAck", { sessionId: f.sessionId }, { timeout: 1500 });
        } catch {}
      }
      const tabs = normalizeTabs(await castState.task.tabs());
      const cur = tabs.find((t) => t.label === castState.label) || tabs.find((t) => t.active) || tabs[0];
      const latest = rawFrames.length > 0 ? rawFrames[rawFrames.length - 1] : null;
      if (latest && Number(latest.metadata?.deviceWidth) > 0 && Number(latest.metadata?.deviceHeight) > 0) {
        castState.viewport = {
          width: Number(latest.metadata.deviceWidth),
          height: Number(latest.metadata.deviceHeight),
        };
      }
      emit({
        id: msg.id,
        ok: true,
        frames: latest
          ? [
              {
                data: String(latest.data),
                width: Number(latest.metadata?.deviceWidth || 0),
                height: Number(latest.metadata?.deviceHeight || 0),
                ts: Date.now(),
              },
            ]
          : [],
        tabs,
        label: cur ? cur.label : castState.label,
        title: cur ? cur.title : "",
        url: cur ? cur.url : "",
      });
    } else if (msg.cmd === "stopScreencast") {
      await stopCast();
      emit({ id: msg.id, ok: true });
    } else if (msg.cmd === "captureOnce") {
      const task = await useTaskSpace(msg.spaceId);
      const rawTabs = await task.tabs();
      const target = pickTab(rawTabs, msg.tabLabel);
      if (!target) {
        emit({ id: msg.id, ok: false, error: "当前任务空间没有可预览的标签页" });
        return;
      }
      const page = task.page(target.label);
      // 不传 optimizeForSpeed，避免 macOS Chromium 后台窗口奇数帧挂起
      const shot = await page.cdp("Page.captureScreenshot", { format: "jpeg", quality: 68 }, { timeout: 3000 });
      emit({
        id: msg.id,
        ok: true,
        data: String(shot.data || ""),
        width: 0,
        height: 0,
        label: target.label,
        title: String(target.title || ""),
        url: String(target.url || ""),
        tabs: normalizeTabs(rawTabs),
      });
    } else if (msg.cmd === "bringToFront") {
      const task = await useTaskSpace(msg.spaceId);
      const rawTabs = await task.tabs();
      const target = pickTab(rawTabs, msg.tabLabel);
      if (!target) {
        emit({ id: msg.id, ok: false, error: "当前任务空间没有可激活的标签页" });
        return;
      }
      const page = task.page(target.label);
      await page.cdp("Page.bringToFront", {}, { timeout: 2500 });
      emit({
        id: msg.id,
        ok: true,
        label: target.label,
        title: String(target.title || ""),
        url: String(target.url || ""),
      });
    } else if (msg.cmd === "handOff") {
      await stopCast();
      const task = await useTaskSpace(msg.spaceId);
      // 先把 ego lite 主窗口切到目标 Space 的具体标签页，再交还控制权
      try {
        const rawTabs = await task.tabs();
        const target = pickTab(rawTabs, msg.tabLabel);
        if (target) {
          await task.page(target.label).cdp("Page.bringToFront", {}, { timeout: 2500 });
        }
      } catch {}
      await task.handOff();
      emit({ id: msg.id, ok: true });
    } else if (msg.cmd === "takeOver") {
      await takeOverTaskSpace(msg.spaceId);
      emit({ id: msg.id, ok: true });
    } else if (msg.cmd === "mouseInput") {
      const ctx = await resolveTargetPage(msg.spaceId, msg.tabLabel);
      if (!ctx) {
        emit({ id: msg.id, ok: false, error: "当前任务空间没有可操作的标签页" });
        return;
      }
      const { x, y } = await resolveViewportCoords(ctx.page, msg.xRatio, msg.yRatio);
      const button = msg.button === "right" ? "right" : msg.button === "middle" ? "middle" : "left";
      const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1;
      const clickCount = Number(msg.clickCount) === 2 ? 2 : 1;
      if (msg.kind === "click") {
        await ctx.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, { timeout: 2500 });
        await ctx.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons, clickCount }, { timeout: 2500 });
        await ctx.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount }, { timeout: 2500 });
      } else if (msg.kind === "down") {
        await ctx.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, { timeout: 2500 });
        await ctx.page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons, clickCount: 1 }, { timeout: 2500 });
      } else if (msg.kind === "move") {
        await ctx.page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons }, { timeout: 2500 });
      } else if (msg.kind === "up") {
        await ctx.page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: 1 }, { timeout: 2500 });
      } else if (msg.kind === "wheel") {
        const deltaX = Number.isFinite(Number(msg.deltaX)) ? Number(msg.deltaX) : 0;
        const deltaY = Number.isFinite(Number(msg.deltaY)) ? Number(msg.deltaY) : 0;
        await ctx.page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY }, { timeout: 2500 });
      } else {
        emit({ id: msg.id, ok: false, error: "不支持的鼠标动作: " + String(msg.kind) });
        return;
      }
      emit({ id: msg.id, ok: true });
    } else if (msg.cmd === "keyInput") {
      const ctx = await resolveTargetPage(msg.spaceId, msg.tabLabel);
      if (!ctx) {
        emit({ id: msg.id, ok: false, error: "当前任务空间没有可操作的标签页" });
        return;
      }
      if (typeof msg.text === "string" && msg.text.length > 0) {
        await ctx.page.cdp("Input.insertText", { text: msg.text }, { timeout: 2500 });
      } else if (typeof msg.chord === "string" && msg.chord.trim()) {
        await ctx.page.keyboard.press(msg.chord.trim());
      }
      emit({ id: msg.id, ok: true });
    } else if (msg.cmd === "navigate") {
      const ctx = await resolveTargetPage(msg.spaceId, msg.tabLabel);
      if (!ctx) {
        emit({ id: msg.id, ok: false, error: "当前任务空间没有可导航的标签页" });
        return;
      }
      if (msg.op === "back" || msg.op === "forward") {
        const hist = await ctx.page.cdp("Page.getNavigationHistory", {}, { timeout: 2500 });
        const idx = Number(hist?.currentIndex ?? 0);
        const entries = Array.isArray(hist?.entries) ? hist.entries : [];
        const targetEntry = msg.op === "back" ? entries[idx - 1] : entries[idx + 1];
        if (targetEntry && typeof targetEntry.id === "number") {
          await ctx.page.cdp("Page.navigateToHistoryEntry", { entryId: targetEntry.id }, { timeout: 4000 });
        }
      } else if (msg.op === "reload") {
        await ctx.page.reload({ waitUntil: "domcontentloaded", timeout: 10000 });
      } else if (msg.op === "goto" && typeof msg.url === "string" && msg.url.trim()) {
        let targetUrl = msg.url.trim();
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(targetUrl)) {
          targetUrl = "https://" + targetUrl;
        }
        await ctx.page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15000 });
      } else {
        emit({ id: msg.id, ok: false, error: "无效的导航指令" });
        return;
      }
      const nextUrl = await ctx.page.url().catch(() => "");
      const nextTitle = await ctx.page.title().catch(() => "");
      emit({ id: msg.id, ok: true, url: String(nextUrl || ""), title: String(nextTitle || "") });
    } else if (msg.cmd === "exit") {
      await stopCast();
      emit({ id: msg.id, ok: true });
      sock.end();
    }
  } catch (e) {
    emit({ id: msg.id, ok: false, error: String((e && e.message) || e) });
  }
}

async function drain() {
  if (running) return;
  running = true;
  while (queue.length > 0) {
    await handle(queue.shift());
  }
  running = false;
}

let buf = "";
const done = new Promise((r) => sock.once("close", r));
sock.on("data", (d) => {
  buf += d.toString();
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      queue.push(JSON.parse(line));
      drain();
    } catch {}
  }
});
await done;
`;
}

/** 创建基于 Unix Socket + ego-browser nodejs 的常驻 WorkerClient */
export async function createEgoNodeWorkerClient(): Promise<WorkerClient> {
  const sockPath = join(
    tmpdir(),
    `ego-prev-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`
  );
  if (existsSync(sockPath)) {
    try {
      unlinkSync(sockPath);
    } catch {
      // 忽略清理失败
    }
  }

  let socket: Socket | null = null;
  let server: Server | null = null;
  let proc: ChildProcess | null = null;
  let closed = false;
  let seq = 0;
  const pending = new Map<number, (val: Record<string, unknown>) => void>();

  const cleanup = () => {
    closed = true;
    for (const [id, resolver] of pending) {
      pending.delete(id);
      resolver({ id, ok: false, error: 'ego-browser worker 已断开' });
    }
    try {
      socket?.destroy();
    } catch {}
    try {
      server?.close();
    } catch {}
    try {
      proc?.kill('SIGTERM');
    } catch {}
    if (existsSync(sockPath)) {
      try {
        unlinkSync(sockPath);
      } catch {}
    }
  };

  let readyResolve!: (sock: Socket) => void;
  let readyReject!: (err: Error) => void;
  const readyPromise = new Promise<Socket>((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });

  server = createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.type === 'ready') {
          socket = conn;
          readyResolve(conn);
        } else if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const resolveFn = pending.get(msg.id)!;
          pending.delete(msg.id);
          resolveFn(msg);
        }
      }
    });
    conn.on('close', () => {
      if (!closed) {
        cleanup();
      }
    });
    conn.on('error', () => {
      if (!closed) {
        cleanup();
      }
    });
  });

  await new Promise<void>((res, rej) => {
    server!.once('error', rej);
    server!.listen(sockPath, () => res());
  });

  const script = buildWorkerScript(sockPath);
  proc = spawn('ego-browser', ['nodejs', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrTail = '';
  proc.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-800);
  });
  proc.on('error', (err) => {
    readyReject(new Error(`启动 ego-browser 失败: ${err.message}`));
    cleanup();
  });
  proc.on('exit', (code) => {
    if (!socket) {
      readyReject(
        new Error(`ego-browser worker 提前退出 (code=${String(code)}): ${stderrTail.trim()}`)
      );
    }
    cleanup();
  });

  const connectTimer = setTimeout(() => {
    readyReject(new Error(`连接 ego-browser worker 超时: ${stderrTail.trim()}`));
    cleanup();
  }, 8000);

  try {
    await readyPromise;
  } finally {
    clearTimeout(connectTimer);
  }

  const send = (
    payload: Record<string, unknown>,
    timeoutMs = 6000
  ): Promise<Record<string, unknown>> => {
    if (closed || !socket || socket.destroyed) {
      return Promise.resolve({ ok: false, error: 'ego-browser worker 未连接' });
    }
    return new Promise((resolve) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: `worker 指令超时: ${String(payload.cmd ?? '')}` });
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      try {
        socket!.write(`${JSON.stringify({ id, ...payload })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  };

  return {
    async poll() {
      const res = await send({ cmd: 'poll' }, 4000);
      return {
        ok: Boolean(res.ok),
        spaces: Array.isArray(res.spaces) ? (res.spaces as EgoSpaceInfo[]) : undefined,
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async getTabs(spaceId) {
      const res = await send({ cmd: 'getTabs', spaceId }, 4000);
      return {
        ok: Boolean(res.ok),
        tabs: Array.isArray(res.tabs) ? (res.tabs as EgoTabInfo[]) : undefined,
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async startScreencast(spaceId, tabLabel, intervalMs) {
      const res = await send({ cmd: 'startScreencast', spaceId, tabLabel, intervalMs }, 5000);
      return {
        ok: Boolean(res.ok),
        label: typeof res.label === 'string' ? res.label : undefined,
        title: typeof res.title === 'string' ? res.title : undefined,
        url: typeof res.url === 'string' ? res.url : undefined,
        tabs: Array.isArray(res.tabs) ? (res.tabs as EgoTabInfo[]) : undefined,
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async pollFrames() {
      const res = await send({ cmd: 'pollFrames' }, 4000);
      return {
        ok: Boolean(res.ok),
        frames: Array.isArray(res.frames)
          ? (res.frames as Array<{ data: string; width: number; height: number; ts: number }>)
          : undefined,
        tabs: Array.isArray(res.tabs) ? (res.tabs as EgoTabInfo[]) : undefined,
        label: typeof res.label === 'string' ? res.label : undefined,
        title: typeof res.title === 'string' ? res.title : undefined,
        url: typeof res.url === 'string' ? res.url : undefined,
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async stopScreencast() {
      await send({ cmd: 'stopScreencast' }, 2500);
    },
    async captureOnce(spaceId, tabLabel) {
      const res = await send({ cmd: 'captureOnce', spaceId, tabLabel }, 5000);
      return {
        ok: Boolean(res.ok),
        data: typeof res.data === 'string' ? res.data : undefined,
        width: typeof res.width === 'number' ? res.width : undefined,
        height: typeof res.height === 'number' ? res.height : undefined,
        tabs: Array.isArray(res.tabs) ? (res.tabs as EgoTabInfo[]) : undefined,
        label: typeof res.label === 'string' ? res.label : undefined,
        title: typeof res.title === 'string' ? res.title : undefined,
        url: typeof res.url === 'string' ? res.url : undefined,
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async bringToFront(spaceId, tabLabel) {
      const res = await send({ cmd: 'bringToFront', spaceId, tabLabel }, 4000);
      return {
        ok: Boolean(res.ok),
        label: typeof res.label === 'string' ? res.label : undefined,
        title: typeof res.title === 'string' ? res.title : undefined,
        url: typeof res.url === 'string' ? res.url : undefined,
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async handOff(spaceId, tabLabel) {
      const res = await send({ cmd: 'handOff', spaceId, tabLabel }, 5000);
      return {
        ok: Boolean(res.ok),
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async takeOver(spaceId) {
      const res = await send({ cmd: 'takeOver', spaceId }, 5000);
      return {
        ok: Boolean(res.ok),
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async mouseInput(params) {
      const res = await send({ cmd: 'mouseInput', ...params }, 4000);
      return {
        ok: Boolean(res.ok),
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async keyInput(params) {
      const res = await send({ cmd: 'keyInput', ...params }, 4000);
      return {
        ok: Boolean(res.ok),
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async navigate(params) {
      const res = await send({ cmd: 'navigate', ...params }, 18_000);
      return {
        ok: Boolean(res.ok),
        url: typeof res.url === 'string' ? res.url : undefined,
        title: typeof res.title === 'string' ? res.title : undefined,
        error: typeof res.error === 'string' ? res.error : undefined,
      };
    },
    async close() {
      if (!closed) {
        await send({ cmd: 'exit' }, 1500).catch(() => {});
        cleanup();
      }
    },
  };
}

/** 激活 ego lite 浏览器窗口（macOS） */
export async function defaultFocusEgoApp(): Promise<void> {
  if (process.platform !== 'darwin') {
    return;
  }
  await execFileAsync('open', ['-a', 'ego lite'], { timeout: 4000 });
}

/**
 * EgoBridge 事件：
 * - state: (state: EgoMonitorState)
 * - frame: (meta: EgoFrameMeta)
 */
export class EgoBridge extends EventEmitter {
  private readonly workerFactory: () => Promise<WorkerClient>;
  private readonly focusEgoFn: () => Promise<void>;
  private readonly idlePollMs: number;
  private readonly sleepAfterIdleMs: number;

  private worker: WorkerClient | null = null;
  private connectingPromise: Promise<WorkerClient | null> | null = null;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private loopInFlight = false;
  private destroyed = false;

  private subscribers = 0;
  private pipOpen = false;
  private lastDemandTs = 0;
  private castSpaceId: number | null = null;
  private castTabLabel: string | null = null;
  private desiredSpaceName: string | null = null;
  private desiredSpaceSetTs = 0;
  private pinOnDesiredMatch = false;
  private manualPinnedSpaceId: number | null = null;
  private knownAgentSpaceIds = new Set<number>();
  private hasPolledOnce = false;
  private switchEpoch = 0;
  private latestFrameBuffer: Buffer | null = null;
  private frameTimestamps: number[] = [];

  private state: EgoMonitorState;

  constructor(options: EgoBridgeOptions = {}) {
    super();
    this.workerFactory = options.workerFactory ?? createEgoNodeWorkerClient;
    this.focusEgoFn = options.focusEgoFn ?? defaultFocusEgoApp;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.sleepAfterIdleMs = options.sleepAfterIdleMs ?? DEFAULT_SLEEP_AFTER_IDLE_MS;

    const initInterval = options.defaultIntervalMs ?? DEFAULT_INTERVAL_MS;
    this.state = {
      status: 'idle',
      connected: false,
      paused: false,
      pipOpen: false,
      pipSupported: options.pipSupported ?? process.platform === 'darwin',
      intervalMs: VALID_INTERVALS.has(initInterval) ? initInterval : DEFAULT_INTERVAL_MS,
      followMode: 'auto',
      activeSpaceId: null,
      activeSpaceName: '',
      activeSpaceOwnership: '',
      selectedTabLabel: '',
      url: '',
      title: '',
      spaces: [],
      tabs: [],
      frameSeq: 0,
      frameTs: 0,
      frameWidth: 0,
      frameHeight: 0,
      fps: 0,
      lastError: '',
      subscriberCount: 0,
    };
  }

  getState(): EgoMonitorState {
    return {
      ...this.state,
      spaces: this.state.spaces.map((s) => ({ ...s })),
      tabs: this.state.tabs.map((t) => ({ ...t })),
    };
  }

  getLatestFrame(): { buffer: Buffer; meta: EgoFrameMeta } | null {
    if (!this.latestFrameBuffer) return null;
    return {
      buffer: this.latestFrameBuffer,
      meta: {
        seq: this.state.frameSeq,
        ts: this.state.frameTs,
        width: this.state.frameWidth,
        height: this.state.frameHeight,
        bytes: this.latestFrameBuffer.byteLength,
        url: this.state.url,
        title: this.state.title,
      },
    };
  }

  setPipOpen(open: boolean): void {
    const changed = this.pipOpen !== open;
    this.pipOpen = open;
    this.state.pipOpen = open;
    if (open) {
      this.touchDemand();
    }
    if (changed) {
      this.emitState();
    }
  }

  addSubscriber(): void {
    this.subscribers += 1;
    this.state.subscriberCount = this.subscribers;
    this.touchDemand();
    this.emitState();
  }

  removeSubscriber(): void {
    this.subscribers = Math.max(0, this.subscribers - 1);
    this.state.subscriberCount = this.subscribers;
    this.emitState();
  }

  /** 记录一次活跃访问并唤醒轮询循环 */
  touchDemand(): void {
    this.lastDemandTs = Date.now();
    this.ensureLoop();
  }

  /** 清空当前空间的画面、标签与元数据状态（切空间或进入待机时复用） */
  private resetSpaceViewState(): void {
    this.state.selectedTabLabel = '';
    this.state.tabs = [];
    this.state.url = '';
    this.state.title = '';
    this.latestFrameBuffer = null;
    this.state.frameWidth = 0;
    this.state.frameHeight = 0;
    this.frameTimestamps = [];
    this.state.fps = 0;
    this.castSpaceId = null;
    this.castTabLabel = null;
  }

  /** 立即切换当前监控状态到指定非 user 空间 */
  private applySelectedSpaceImmediate(space: EgoSpaceInfo): void {
    if (this.state.activeSpaceId !== space.id) {
      this.switchEpoch += 1;
      this.resetSpaceViewState();
    }
    this.state.activeSpaceId = space.id;
    this.state.activeSpaceName = space.name;
    this.state.activeSpaceOwnership = space.ownership;
    this.state.status =
      space.ownership === 'agentDelegatedToUser'
        ? 'waiting_user'
        : this.state.paused
          ? 'paused'
          : 'working';
    this.state.lastError = '';
  }

  /** 生成完整状态签名（含全部空间 ID/名称/归属与跟随模式） */
  private buildStateSignature(): string {
    const spacesSig = this.state.spaces
      .map((s) => `${s.id}:${s.name}:${s.ownership}`)
      .join(',');
    return `${this.state.status}|${this.state.activeSpaceId}|${this.state.activeSpaceOwnership}|${this.state.followMode}|${spacesSig}`;
  }

  /** 设置偏好关注的 TaskSpace 名称（一次性自动跟随匹配，绝不抢占用户空间） */
  setPreferredSpaceName(name: string | null): void {
    const clean = name?.trim() || null;
    this.desiredSpaceName = clean;
    this.desiredSpaceSetTs = clean ? Date.now() : 0;
    this.pinOnDesiredMatch = false;
    this.manualPinnedSpaceId = null;
    this.state.followMode = 'auto';
    this.switchEpoch += 1;
    if (clean) {
      const found = this.state.spaces.find((s) => s.name === clean && s.ownership !== 'user');
      if (found) {
        this.applySelectedSpaceImmediate(found);
        this.desiredSpaceName = null;
        this.desiredSpaceSetTs = 0;
      }
    }
    this.emitState();
    this.nudgeNextFrame(20);
  }

  /** 恢复自动跟随最新活跃 Agent 任务空间 */
  setAutoFollow(): void {
    this.manualPinnedSpaceId = null;
    this.desiredSpaceName = null;
    this.desiredSpaceSetTs = 0;
    this.pinOnDesiredMatch = false;
    this.state.followMode = 'auto';
    this.switchEpoch += 1;
    const newestAgent = this.state.spaces
      .filter((s) => s.ownership === 'agent')
      .sort((a, b) => b.id - a.id)[0];
    if (newestAgent && newestAgent.id !== this.state.activeSpaceId) {
      this.applySelectedSpaceImmediate(newestAgent);
    }
    this.emitState();
    this.nudgeNextFrame(20);
  }

  setPaused(paused: boolean): void {
    if (this.state.paused === paused) return;
    this.state.paused = paused;
    if (paused) {
      this.state.status = this.state.activeSpaceId !== null ? 'paused' : 'idle';
      this.stopActiveScreencast().catch(() => {});
    } else {
      this.touchDemand();
    }
    this.emitState();
  }

  setIntervalMs(intervalMs: number): void {
    const next = VALID_INTERVALS.has(intervalMs) ? intervalMs : DEFAULT_INTERVAL_MS;
    if (this.state.intervalMs === next) return;
    this.state.intervalMs = next;
    // 下一次循环重建 screencast 以匹配采样间隔
    this.castSpaceId = null;
    this.emitState();
  }

  selectSpace(spaceId: number): void {
    const space = this.state.spaces.find((s) => s.id === spaceId);
    if (!space) return;
    // 红线：禁止主动选中并抓帧用户空间
    if (space.ownership === 'user') {
      this.state.lastError = '出于隐私与不干扰原则，不会抓帧或接管用户自己的空间';
      this.emitState();
      return;
    }
    // 手动切换时清除一次性偏好，避免后续轮询被旧 desiredSpaceName 弹回
    this.desiredSpaceName = null;
    this.desiredSpaceSetTs = 0;
    this.pinOnDesiredMatch = false;
    this.manualPinnedSpaceId = space.id;
    this.state.followMode = 'pinned';
    this.applySelectedSpaceImmediate(space);
    this.emitState();
    this.nudgeNextFrame(20);
  }

  /** 按名称锁定任务空间（已存在则立即切换并锁定，暂未创建则在 TTL 内等待匹配并锁定） */
  selectSpaceByName(spaceName: string): void {
    const clean = spaceName.trim();
    if (!clean) return;
    const found = this.state.spaces.find((s) => s.name === clean);
    if (found) {
      this.selectSpace(found.id);
      return;
    }
    this.desiredSpaceName = clean;
    this.desiredSpaceSetTs = Date.now();
    this.pinOnDesiredMatch = true;
    this.manualPinnedSpaceId = null;
    this.switchEpoch += 1;
    this.nudgeNextFrame(20);
  }

  selectTab(tabLabel: string): void {
    const clean = tabLabel.trim();
    if (!clean || this.state.selectedTabLabel === clean) return;
    this.state.selectedTabLabel = clean;
    this.castTabLabel = null;
    this.touchDemand();
    this.emitState();
  }

  /** 主动抓一帧（主要供首帧确认、工具触发或手动刷新按钮使用） */
  async captureNow(): Promise<boolean> {
    this.touchDemand();
    const worker = await this.ensureWorker();
    if (!worker) return false;
    await this.pollSpaces(worker);
    const space = this.getSelectedAgentSpace();
    if (!space) return false;
    const shot = await worker.captureOnce(space.id, this.state.selectedTabLabel || undefined);
    if (!shot.ok || !shot.data) {
      this.state.lastError = shot.error ?? '抓帧失败';
      this.emitState();
      return false;
    }
    this.applyTabsAndMeta(shot.tabs, shot.label, shot.title, shot.url);
    this.acceptFrameBase64(shot.data, shot.width ?? 0, shot.height ?? 0, Date.now());
    this.state.status = this.state.paused ? 'paused' : 'working';
    this.state.lastError = '';
    this.emitState();
    return true;
  }

  /** 将当前 Agent 空间交还用户人工接管并激活 ego lite 窗口 */
  async handOffActiveSpace(spaceId?: number): Promise<{ ok: boolean; error?: string }> {
    const targetId = spaceId ?? this.state.activeSpaceId;
    if (targetId === null) {
      return { ok: false, error: '当前没有正在运行的 Agent 任务空间' };
    }
    const target = this.state.spaces.find((s) => s.id === targetId);
    if (target && target.ownership === 'user') {
      return { ok: false, error: '该空间已由用户持有，无需接管' };
    }
    if (target && target.ownership === 'agentDelegatedToUser') {
      await this.focusEgoFn().catch(() => {});
      return { ok: true };
    }
    const worker = await this.ensureWorker();
    if (!worker) {
      return { ok: false, error: '无法连接 ego-browser' };
    }
    const res = await worker.handOff(targetId, this.state.selectedTabLabel || undefined);
    this.castSpaceId = null;
    this.castTabLabel = null;
    if (!res.ok) {
      this.state.lastError = res.error ?? 'handOff 失败';
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    this.manualPinnedSpaceId = targetId;
    this.state.followMode = 'pinned';
    this.state.status = 'waiting_user';
    this.state.activeSpaceOwnership = 'agentDelegatedToUser';
    this.state.lastError = '';
    this.emitState();
    await this.focusEgoFn().catch(() => {});
    return { ok: true };
  }

  /** 仅由用户主动点击「切回面板操作」时调用，绝不自动抢控 */
  async takeOverActiveSpace(spaceId?: number): Promise<{ ok: boolean; error?: string }> {
    const targetId = spaceId ?? this.state.activeSpaceId;
    if (targetId === null) {
      return { ok: false, error: '当前没有可切回的任务空间' };
    }
    const target = this.state.spaces.find((s) => s.id === targetId);
    if (target && target.ownership === 'user') {
      return { ok: false, error: '禁止接管用户自有空间' };
    }
    if (target && target.ownership === 'agent') {
      return { ok: true };
    }
    const worker = await this.ensureWorker();
    if (!worker) {
      return { ok: false, error: '无法连接 ego-browser' };
    }
    const res = await worker.takeOver(targetId);
    if (!res.ok) {
      this.state.lastError = res.error ?? '切回面板操作失败';
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    this.state.activeSpaceId = targetId;
    this.state.activeSpaceOwnership = 'agent';
    this.state.status = this.state.paused ? 'paused' : 'working';
    this.state.lastError = '';
    this.castSpaceId = null;
    this.castTabLabel = null;
    this.emitState();
    this.nudgeNextFrame();
    return { ok: true };
  }

  /** 将交互或切空间后的下一帧拉取提前至指定毫秒内，保证画面即时反馈 */
  private nudgeNextFrame(delayMs = 60): void {
    this.touchDemand();
    if (this.destroyed || this.loopInFlight) return;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.tick();
    }, delayMs);
  }

  /** 解析可远程操作的 Agent 空间（严格拦截 user 与 waiting_user 空间） */
  private requireControllableSpace(
    spaceId?: number
  ): { ok: true; spaceId: number } | { ok: false; error: string } {
    const targetId = spaceId ?? this.state.activeSpaceId;
    if (targetId === null) {
      return { ok: false, error: '当前没有运行中的任务空间' };
    }
    const target = this.state.spaces.find((s) => s.id === targetId);
    if (!target) {
      return { ok: false, error: '目标任务空间不存在' };
    }
    if (target.ownership === 'user') {
      return { ok: false, error: '禁止远程操作用户自有空间' };
    }
    if (target.ownership !== 'agent') {
      return { ok: false, error: '当前空间处于人工接管状态，请先点击「切回面板操作」' };
    }
    return { ok: true, spaceId: targetId };
  }

  async sendMouseInput(params: MouseInputParams): Promise<{ ok: boolean; error?: string }> {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok) return guard;
    const worker = await this.ensureWorker();
    if (!worker) return { ok: false, error: '无法连接 ego-browser' };
    const res = await worker.mouseInput({
      ...params,
      spaceId: guard.spaceId,
      tabLabel: params.tabLabel || this.state.selectedTabLabel || undefined,
    });
    if (!res.ok) {
      this.state.lastError = res.error ?? '鼠标操作失败';
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    this.nudgeNextFrame();
    return { ok: true };
  }

  async sendKeyInput(params: KeyInputParams): Promise<{ ok: boolean; error?: string }> {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok) return guard;
    const worker = await this.ensureWorker();
    if (!worker) return { ok: false, error: '无法连接 ego-browser' };
    const res = await worker.keyInput({
      ...params,
      spaceId: guard.spaceId,
      tabLabel: params.tabLabel || this.state.selectedTabLabel || undefined,
    });
    if (!res.ok) {
      this.state.lastError = res.error ?? '键盘输入失败';
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    this.nudgeNextFrame();
    return { ok: true };
  }

  async navigatePage(params: NavigateParams): Promise<{ ok: boolean; error?: string }> {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok) return guard;
    const worker = await this.ensureWorker();
    if (!worker) return { ok: false, error: '无法连接 ego-browser' };
    const res = await worker.navigate({
      ...params,
      spaceId: guard.spaceId,
      tabLabel: params.tabLabel || this.state.selectedTabLabel || undefined,
    });
    if (!res.ok) {
      this.state.lastError = res.error ?? '页面导航失败';
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    if (res.url) this.state.url = res.url;
    if (res.title) this.state.title = res.title;
    this.state.lastError = '';
    this.emitState();
    this.nudgeNextFrame();
    return { ok: true };
  }

  async focusEgoApp(): Promise<{ ok: boolean; error?: string }> {
    try {
      const agentSpace = this.getSelectedAgentSpace();
      if (agentSpace) {
        const worker = await this.ensureWorker();
        if (worker) {
          await worker
            .bringToFront(agentSpace.id, this.state.selectedTabLabel || undefined)
            .catch(() => {});
        }
      }
      await this.focusEgoFn();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 立即执行一次状态轮询并同步 */
  async refreshSpaces(): Promise<EgoMonitorState> {
    this.touchDemand();
    const worker = await this.ensureWorker();
    if (worker) {
      await this.pollSpaces(worker);
    }
    return this.getState();
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    await this.releaseWorker();
  }

  private hasActiveDemand(): boolean {
    if (this.subscribers > 0 || this.pipOpen) {
      return true;
    }
    return Date.now() - this.lastDemandTs < this.sleepAfterIdleMs;
  }

  private ensureLoop(): void {
    if (this.destroyed || this.loopTimer || this.loopInFlight) {
      return;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.tick();
    }, 10);
  }

  private scheduleNext(delayMs: number): void {
    if (this.destroyed || this.loopTimer) return;
    if (!this.hasActiveDemand()) {
      void this.releaseWorker();
      return;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.tick();
    }, Math.max(80, delayMs));
  }

  private async ensureWorker(): Promise<WorkerClient | null> {
    if (this.destroyed) return null;
    if (this.worker) return this.worker;
    if (this.connectingPromise) return this.connectingPromise;

    this.connectingPromise = (async () => {
      try {
        const w = await this.workerFactory();
        if (this.destroyed) {
          await w.close().catch(() => {});
          return null;
        }
        this.worker = w;
        this.state.connected = true;
        this.state.lastError = '';
        this.emitState();
        return w;
      } catch (err) {
        this.state.connected = false;
        this.state.status = 'disconnected';
        this.state.lastError = err instanceof Error ? err.message : String(err);
        this.emitState();
        return null;
      } finally {
        this.connectingPromise = null;
      }
    })();

    return this.connectingPromise;
  }

  private async releaseWorker(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.castSpaceId = null;
    this.castTabLabel = null;
    if (w) {
      await w.stopScreencast().catch(() => {});
      await w.close().catch(() => {});
    }
    if (this.state.connected) {
      this.state.connected = false;
      this.emitState();
    }
  }

  private async stopActiveScreencast(): Promise<void> {
    if (this.worker && this.castSpaceId !== null) {
      await this.worker.stopScreencast().catch(() => {});
    }
    this.castSpaceId = null;
    this.castTabLabel = null;
  }

  private getSelectedAgentSpace(): EgoSpaceInfo | null {
    if (this.state.activeSpaceId === null) return null;
    const found = this.state.spaces.find((s) => s.id === this.state.activeSpaceId);
    if (!found || found.ownership !== 'agent') return null;
    return found;
  }

  private selectTrackedSpace(spaces: EgoSpaceInfo[]): EgoSpaceInfo | null {
    // 严格忽略用户自有空间 ownership === "user"
    const agentSpaces = spaces.filter((s) => s.ownership === 'agent');
    const delegatedSpaces = spaces.filter((s) => s.ownership === 'agentDelegatedToUser');
    const newlyAddedAgents = this.hasPolledOnce
      ? agentSpaces.filter((s) => !this.knownAgentSpaceIds.has(s.id))
      : [];
    const pickNewest = (list: EgoSpaceInfo[]): EgoSpaceInfo =>
      [...list].sort((a, b) => b.id - a.id)[0];
    const finish = (chosen: EgoSpaceInfo | null): EgoSpaceInfo | null => {
      this.knownAgentSpaceIds = new Set(agentSpaces.map((s) => s.id));
      this.hasPolledOnce = true;
      return chosen;
    };

    // 优先级 1：一次性消费型 desiredSpaceName（带 15 秒 TTL）
    if (this.desiredSpaceName) {
      if (Date.now() - this.desiredSpaceSetTs > DESIRED_SPACE_TTL_MS) {
        this.desiredSpaceName = null;
        this.desiredSpaceSetTs = 0;
        this.pinOnDesiredMatch = false;
      } else {
        const matched =
          agentSpaces.find((s) => s.name === this.desiredSpaceName) ??
          delegatedSpaces.find((s) => s.name === this.desiredSpaceName);
        if (matched) {
          this.desiredSpaceName = null;
          this.desiredSpaceSetTs = 0;
          if (this.pinOnDesiredMatch) {
            this.manualPinnedSpaceId = matched.id;
            this.state.followMode = 'pinned';
            this.pinOnDesiredMatch = false;
          }
          return finish(matched);
        }
      }
    }

    // 优先级 2：用户手动锁定的空间
    if (this.manualPinnedSpaceId !== null) {
      const pinned =
        agentSpaces.find((s) => s.id === this.manualPinnedSpaceId) ??
        delegatedSpaces.find((s) => s.id === this.manualPinnedSpaceId);
      if (pinned) {
        this.state.followMode = 'pinned';
        return finish(pinned);
      }
      this.manualPinnedSpaceId = null;
      this.state.followMode = 'auto';
    }

    // 优先级 3：自动跟随模式（优先最新活跃的 Agent 空间，不死粘在历史接管空间上）
    this.state.followMode = 'auto';
    if (newlyAddedAgents.length > 0) {
      return finish(pickNewest(newlyAddedAgents));
    }

    if (this.state.activeSpaceId !== null) {
      const currentAgent = agentSpaces.find((s) => s.id === this.state.activeSpaceId);
      if (currentAgent) return finish(currentAgent);
    }

    if (agentSpaces.length > 0) {
      return finish(pickNewest(agentSpaces));
    }

    if (this.state.activeSpaceId !== null) {
      const currentDelegated = delegatedSpaces.find((s) => s.id === this.state.activeSpaceId);
      if (currentDelegated) return finish(currentDelegated);
    }

    if (delegatedSpaces.length > 0) {
      return finish(pickNewest(delegatedSpaces));
    }

    return finish(null);
  }

  private async pollSpaces(worker: WorkerClient): Promise<boolean> {
    const res = await worker.poll();
    if (!res.ok || !res.spaces) {
      this.state.lastError = res.error ?? '读取任务空间列表失败';
      // worker 可能已断开，释放以便下次重连
      await this.releaseWorker();
      return false;
    }

    const prevKey = this.buildStateSignature();
    this.state.spaces = res.spaces;
    const tracked = this.selectTrackedSpace(res.spaces);

    if (!tracked) {
      if (this.castSpaceId !== null) {
        await this.stopActiveScreencast();
      }
      if (this.state.activeSpaceId !== null) {
        this.switchEpoch += 1;
      }
      this.resetSpaceViewState();
      this.state.activeSpaceId = null;
      this.state.activeSpaceName = '';
      this.state.activeSpaceOwnership = '';
      this.state.status = 'idle';
    } else {
      const spaceChanged = this.state.activeSpaceId !== tracked.id;
      if (spaceChanged) {
        if (this.castSpaceId !== null) {
          await this.stopActiveScreencast();
        }
        this.switchEpoch += 1;
        this.resetSpaceViewState();
      }
      this.state.activeSpaceId = tracked.id;
      this.state.activeSpaceName = tracked.name;
      this.state.activeSpaceOwnership = tracked.ownership;
      if (tracked.ownership === 'agentDelegatedToUser') {
        if (this.castSpaceId !== null) {
          await this.stopActiveScreencast();
        }
        // 红线：绝不对 agentDelegatedToUser 调用 takeOverTaskSpace
        this.state.status = 'waiting_user';
        this.state.fps = 0;
      } else {
        this.state.status = this.state.paused ? 'paused' : 'working';
      }
    }

    const nextKey = this.buildStateSignature();
    if (prevKey !== nextKey || this.state.lastError) {
      this.state.lastError = '';
      this.emitState();
    }
    return true;
  }

  private applyTabsAndMeta(
    tabs?: EgoTabInfo[],
    label?: string,
    title?: string,
    url?: string
  ): boolean {
    let changed = false;
    if (tabs) {
      const prevTabs = JSON.stringify(this.state.tabs);
      const nextTabs = JSON.stringify(tabs);
      if (prevTabs !== nextTabs) {
        this.state.tabs = tabs;
        changed = true;
      }
    }
    if (label && this.state.selectedTabLabel !== label) {
      this.state.selectedTabLabel = label;
      changed = true;
    }
    if (typeof title === 'string' && this.state.title !== title) {
      this.state.title = title;
      changed = true;
    }
    if (typeof url === 'string' && this.state.url !== url) {
      this.state.url = url;
      changed = true;
    }
    return changed;
  }

  private acceptFrameBase64(base64: string, width: number, height: number, ts: number): void {
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.byteLength === 0) return;
    this.latestFrameBuffer = buffer;
    this.state.frameSeq += 1;
    this.state.frameTs = ts;
    if (width > 0) this.state.frameWidth = width;
    if (height > 0) this.state.frameHeight = height;

    this.frameTimestamps.push(ts);
    const cutoff = ts - 3000;
    while (this.frameTimestamps.length > 0 && this.frameTimestamps[0] < cutoff) {
      this.frameTimestamps.shift();
    }
    this.state.fps = Number((this.frameTimestamps.length / 3).toFixed(1));

    this.emit('frame', {
      seq: this.state.frameSeq,
      ts,
      width: this.state.frameWidth,
      height: this.state.frameHeight,
      bytes: buffer.byteLength,
      url: this.state.url,
      title: this.state.title,
    } satisfies EgoFrameMeta);
  }

  private async tick(): Promise<void> {
    if (this.destroyed || !this.hasActiveDemand()) {
      await this.releaseWorker();
      return;
    }

    this.loopInFlight = true;
    let nextDelay = this.idlePollMs;

    try {
      const worker = await this.ensureWorker();
      if (!worker) {
        nextDelay = 2000;
        return;
      }

      const pollOk = await this.pollSpaces(worker);
      if (!pollOk) {
        nextDelay = 1500;
        return;
      }

      const agentSpace = this.getSelectedAgentSpace();
      if (!agentSpace || this.state.paused) {
        nextDelay = this.idlePollMs;
        return;
      }

      const epoch = this.switchEpoch;
      const targetSpaceId = agentSpace.id;
      const isStale = () => this.switchEpoch !== epoch || this.state.activeSpaceId !== targetSpaceId;

      nextDelay = this.state.intervalMs;

      const needStartCast =
        this.castSpaceId !== targetSpaceId ||
        (this.state.selectedTabLabel && this.castTabLabel !== this.state.selectedTabLabel);

      if (needStartCast) {
        const started = await worker.startScreencast(
          targetSpaceId,
          this.state.selectedTabLabel || undefined,
          this.state.intervalMs
        );
        if (isStale()) {
          nextDelay = 10;
          return;
        }
        if (started.ok) {
          this.castSpaceId = targetSpaceId;
          this.castTabLabel = started.label ?? null;
          this.applyTabsAndMeta(started.tabs, started.label, started.title, started.url);
          this.emitState();
          // 首帧若暂未推来，主动捕一帧保证即开即显
          const polled = await worker.pollFrames();
          if (isStale()) {
            nextDelay = 10;
            return;
          }
          if (polled.ok && polled.frames && polled.frames.length > 0) {
            const f = polled.frames[polled.frames.length - 1];
            this.acceptFrameBase64(f.data, f.width, f.height, f.ts);
          } else {
            const once = await worker.captureOnce(targetSpaceId, started.label);
            if (isStale()) {
              nextDelay = 10;
              return;
            }
            if (once.ok && once.data) {
              this.applyTabsAndMeta(once.tabs, once.label, once.title, once.url);
              this.acceptFrameBase64(once.data, once.width ?? 0, once.height ?? 0, Date.now());
              this.emitState();
            }
          }
          return;
        }
        // startScreencast 失败时回退单次抓帧
        const fallback = await worker.captureOnce(
          targetSpaceId,
          this.state.selectedTabLabel || undefined
        );
        if (isStale()) {
          nextDelay = 10;
          return;
        }
        if (fallback.ok && fallback.data) {
          this.applyTabsAndMeta(fallback.tabs, fallback.label, fallback.title, fallback.url);
          this.acceptFrameBase64(fallback.data, fallback.width ?? 0, fallback.height ?? 0, Date.now());
          this.emitState();
        } else {
          this.state.lastError = fallback.error ?? started.error ?? '抓帧失败';
          this.emitState();
        }
        return;
      }

      const polled = await worker.pollFrames();
      if (isStale()) {
        nextDelay = 10;
        return;
      }
      if (!polled.ok) {
        this.castSpaceId = null;
        this.castTabLabel = null;
        this.state.lastError = polled.error ?? '拉取画面流失败';
        this.emitState();
        return;
      }

      const metaChanged = this.applyTabsAndMeta(
        polled.tabs,
        polled.label,
        polled.title,
        polled.url
      );
      if (polled.frames && polled.frames.length > 0) {
        const latest = polled.frames[polled.frames.length - 1];
        this.acceptFrameBase64(latest.data, latest.width, latest.height, latest.ts);
      }
      if (metaChanged) {
        this.emitState();
      }
    } catch (err) {
      this.state.lastError = err instanceof Error ? err.message : String(err);
      this.emitState();
      nextDelay = 1500;
    } finally {
      this.loopInFlight = false;
      this.scheduleNext(nextDelay);
    }
  }

  private emitState(): void {
    this.emit('state', this.getState());
  }
}
