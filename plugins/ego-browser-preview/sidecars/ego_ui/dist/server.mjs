// src/sidecar-server.ts
import { timingSafeEqual as timingSafeEqual2 } from "node:crypto";
import { existsSync as existsSync3, readFileSync } from "node:fs";
import {
  createServer as createServer3,
  request as httpRequest
} from "node:http";
import { homedir } from "node:os";
import { dirname as dirname2, join as join3, resolve } from "node:path";
import { fileURLToPath as fileURLToPath2, pathToFileURL } from "node:url";

// src/ego-bridge.ts
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var VALID_INTERVALS = new Set([250, 400, 800]);
var DEFAULT_INTERVAL_MS = 400;
var DEFAULT_IDLE_POLL_MS = 1200;
var DEFAULT_SLEEP_AFTER_IDLE_MS = 15000;
var DESIRED_SPACE_TTL_MS = 15000;
function buildWorkerScript(sockPath) {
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
async function createEgoNodeWorkerClient() {
  const sockPath = join(tmpdir(), `ego-prev-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`);
  if (existsSync(sockPath)) {
    try {
      unlinkSync(sockPath);
    } catch {}
  }
  let socket = null;
  let server = null;
  let proc = null;
  let closed = false;
  let seq = 0;
  const pending = new Map;
  const cleanup = () => {
    closed = true;
    for (const [id, resolver] of pending) {
      pending.delete(id);
      resolver({ id, ok: false, error: "ego-browser worker 已断开" });
    }
    try {
      socket?.destroy();
    } catch {}
    try {
      server?.close();
    } catch {}
    try {
      proc?.kill("SIGTERM");
    } catch {}
    if (existsSync(sockPath)) {
      try {
        unlinkSync(sockPath);
      } catch {}
    }
  };
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  server = createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString();
      const lines = buf.split(`
`);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim())
          continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === "ready") {
          socket = conn;
          readyResolve(conn);
        } else if (typeof msg.id === "number" && pending.has(msg.id)) {
          const resolveFn = pending.get(msg.id);
          pending.delete(msg.id);
          resolveFn(msg);
        }
      }
    });
    conn.on("close", () => {
      if (!closed) {
        cleanup();
      }
    });
    conn.on("error", () => {
      if (!closed) {
        cleanup();
      }
    });
  });
  await new Promise((res, rej) => {
    server.once("error", rej);
    server.listen(sockPath, () => res());
  });
  const script = buildWorkerScript(sockPath);
  proc = spawn("ego-browser", ["nodejs", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stderrTail = "";
  proc.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-800);
  });
  proc.on("error", (err) => {
    readyReject(new Error(`启动 ego-browser 失败: ${err.message}`));
    cleanup();
  });
  proc.on("exit", (code) => {
    if (!socket) {
      readyReject(new Error(`ego-browser worker 提前退出 (code=${String(code)}): ${stderrTail.trim()}`));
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
  const send = (payload, timeoutMs = 6000) => {
    if (closed || !socket || socket.destroyed) {
      return Promise.resolve({ ok: false, error: "ego-browser worker 未连接" });
    }
    return new Promise((resolve) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: `worker 指令超时: ${String(payload.cmd ?? "")}` });
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      try {
        socket.write(`${JSON.stringify({ id, ...payload })}
`);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  };
  return {
    async poll() {
      const res = await send({ cmd: "poll" }, 4000);
      return {
        ok: Boolean(res.ok),
        spaces: Array.isArray(res.spaces) ? res.spaces : undefined,
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async getTabs(spaceId) {
      const res = await send({ cmd: "getTabs", spaceId }, 4000);
      return {
        ok: Boolean(res.ok),
        tabs: Array.isArray(res.tabs) ? res.tabs : undefined,
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async startScreencast(spaceId, tabLabel, intervalMs) {
      const res = await send({ cmd: "startScreencast", spaceId, tabLabel, intervalMs }, 5000);
      return {
        ok: Boolean(res.ok),
        label: typeof res.label === "string" ? res.label : undefined,
        title: typeof res.title === "string" ? res.title : undefined,
        url: typeof res.url === "string" ? res.url : undefined,
        tabs: Array.isArray(res.tabs) ? res.tabs : undefined,
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async pollFrames() {
      const res = await send({ cmd: "pollFrames" }, 4000);
      return {
        ok: Boolean(res.ok),
        frames: Array.isArray(res.frames) ? res.frames : undefined,
        tabs: Array.isArray(res.tabs) ? res.tabs : undefined,
        label: typeof res.label === "string" ? res.label : undefined,
        title: typeof res.title === "string" ? res.title : undefined,
        url: typeof res.url === "string" ? res.url : undefined,
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async stopScreencast() {
      await send({ cmd: "stopScreencast" }, 2500);
    },
    async captureOnce(spaceId, tabLabel) {
      const res = await send({ cmd: "captureOnce", spaceId, tabLabel }, 5000);
      return {
        ok: Boolean(res.ok),
        data: typeof res.data === "string" ? res.data : undefined,
        width: typeof res.width === "number" ? res.width : undefined,
        height: typeof res.height === "number" ? res.height : undefined,
        tabs: Array.isArray(res.tabs) ? res.tabs : undefined,
        label: typeof res.label === "string" ? res.label : undefined,
        title: typeof res.title === "string" ? res.title : undefined,
        url: typeof res.url === "string" ? res.url : undefined,
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async bringToFront(spaceId, tabLabel) {
      const res = await send({ cmd: "bringToFront", spaceId, tabLabel }, 4000);
      return {
        ok: Boolean(res.ok),
        label: typeof res.label === "string" ? res.label : undefined,
        title: typeof res.title === "string" ? res.title : undefined,
        url: typeof res.url === "string" ? res.url : undefined,
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async handOff(spaceId, tabLabel) {
      const res = await send({ cmd: "handOff", spaceId, tabLabel }, 5000);
      return {
        ok: Boolean(res.ok),
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async takeOver(spaceId) {
      const res = await send({ cmd: "takeOver", spaceId }, 5000);
      return {
        ok: Boolean(res.ok),
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async mouseInput(params) {
      const res = await send({ cmd: "mouseInput", ...params }, 4000);
      return {
        ok: Boolean(res.ok),
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async keyInput(params) {
      const res = await send({ cmd: "keyInput", ...params }, 4000);
      return {
        ok: Boolean(res.ok),
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async navigate(params) {
      const res = await send({ cmd: "navigate", ...params }, 18000);
      return {
        ok: Boolean(res.ok),
        url: typeof res.url === "string" ? res.url : undefined,
        title: typeof res.title === "string" ? res.title : undefined,
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    async close() {
      if (!closed) {
        await send({ cmd: "exit" }, 1500).catch(() => {});
        cleanup();
      }
    }
  };
}
async function defaultFocusEgoApp() {
  if (process.platform !== "darwin") {
    return;
  }
  await execFileAsync("open", ["-a", "ego lite"], { timeout: 4000 });
}

class EgoBridge extends EventEmitter {
  workerFactory;
  focusEgoFn;
  idlePollMs;
  sleepAfterIdleMs;
  worker = null;
  connectingPromise = null;
  loopTimer = null;
  loopInFlight = false;
  destroyed = false;
  subscribers = 0;
  pipOpen = false;
  lastDemandTs = 0;
  castSpaceId = null;
  castTabLabel = null;
  desiredSpaceName = null;
  desiredSpaceSetTs = 0;
  pinOnDesiredMatch = false;
  manualPinnedSpaceId = null;
  knownAgentSpaceIds = new Set;
  hasPolledOnce = false;
  switchEpoch = 0;
  latestFrameBuffer = null;
  frameTimestamps = [];
  state;
  constructor(options = {}) {
    super();
    this.workerFactory = options.workerFactory ?? createEgoNodeWorkerClient;
    this.focusEgoFn = options.focusEgoFn ?? defaultFocusEgoApp;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.sleepAfterIdleMs = options.sleepAfterIdleMs ?? DEFAULT_SLEEP_AFTER_IDLE_MS;
    const initInterval = options.defaultIntervalMs ?? DEFAULT_INTERVAL_MS;
    this.state = {
      status: "idle",
      connected: false,
      paused: false,
      pipOpen: false,
      pipSupported: options.pipSupported ?? process.platform === "darwin",
      intervalMs: VALID_INTERVALS.has(initInterval) ? initInterval : DEFAULT_INTERVAL_MS,
      followMode: "auto",
      activeSpaceId: null,
      activeSpaceName: "",
      activeSpaceOwnership: "",
      selectedTabLabel: "",
      url: "",
      title: "",
      spaces: [],
      tabs: [],
      frameSeq: 0,
      frameTs: 0,
      frameWidth: 0,
      frameHeight: 0,
      fps: 0,
      lastError: "",
      subscriberCount: 0
    };
  }
  getState() {
    return {
      ...this.state,
      spaces: this.state.spaces.map((s) => ({ ...s })),
      tabs: this.state.tabs.map((t) => ({ ...t }))
    };
  }
  getLatestFrame() {
    if (!this.latestFrameBuffer)
      return null;
    return {
      buffer: this.latestFrameBuffer,
      meta: {
        seq: this.state.frameSeq,
        ts: this.state.frameTs,
        width: this.state.frameWidth,
        height: this.state.frameHeight,
        bytes: this.latestFrameBuffer.byteLength,
        url: this.state.url,
        title: this.state.title
      }
    };
  }
  setPipOpen(open) {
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
  addSubscriber() {
    this.subscribers += 1;
    this.state.subscriberCount = this.subscribers;
    this.touchDemand();
    this.emitState();
  }
  removeSubscriber() {
    this.subscribers = Math.max(0, this.subscribers - 1);
    this.state.subscriberCount = this.subscribers;
    this.emitState();
  }
  touchDemand() {
    this.lastDemandTs = Date.now();
    this.ensureLoop();
  }
  resetSpaceViewState() {
    this.state.selectedTabLabel = "";
    this.state.tabs = [];
    this.state.url = "";
    this.state.title = "";
    this.latestFrameBuffer = null;
    this.state.frameWidth = 0;
    this.state.frameHeight = 0;
    this.frameTimestamps = [];
    this.state.fps = 0;
    this.castSpaceId = null;
    this.castTabLabel = null;
  }
  applySelectedSpaceImmediate(space) {
    if (this.state.activeSpaceId !== space.id) {
      this.switchEpoch += 1;
      this.resetSpaceViewState();
    }
    this.state.activeSpaceId = space.id;
    this.state.activeSpaceName = space.name;
    this.state.activeSpaceOwnership = space.ownership;
    this.state.status = space.ownership === "agentDelegatedToUser" ? "waiting_user" : this.state.paused ? "paused" : "working";
    this.state.lastError = "";
  }
  buildStateSignature() {
    const spacesSig = this.state.spaces.map((s) => `${s.id}:${s.name}:${s.ownership}`).join(",");
    return `${this.state.status}|${this.state.activeSpaceId}|${this.state.activeSpaceOwnership}|${this.state.followMode}|${spacesSig}`;
  }
  setPreferredSpaceName(name) {
    const clean = name?.trim() || null;
    this.desiredSpaceName = clean;
    this.desiredSpaceSetTs = clean ? Date.now() : 0;
    this.pinOnDesiredMatch = false;
    this.manualPinnedSpaceId = null;
    this.state.followMode = "auto";
    this.switchEpoch += 1;
    if (clean) {
      const found = this.state.spaces.find((s) => s.name === clean && s.ownership !== "user");
      if (found) {
        this.applySelectedSpaceImmediate(found);
        this.desiredSpaceName = null;
        this.desiredSpaceSetTs = 0;
      }
    }
    this.emitState();
    this.nudgeNextFrame(20);
  }
  setAutoFollow() {
    this.manualPinnedSpaceId = null;
    this.desiredSpaceName = null;
    this.desiredSpaceSetTs = 0;
    this.pinOnDesiredMatch = false;
    this.state.followMode = "auto";
    this.switchEpoch += 1;
    const newestAgent = this.state.spaces.filter((s) => s.ownership === "agent").sort((a, b) => b.id - a.id)[0];
    if (newestAgent && newestAgent.id !== this.state.activeSpaceId) {
      this.applySelectedSpaceImmediate(newestAgent);
    }
    this.emitState();
    this.nudgeNextFrame(20);
  }
  setPaused(paused) {
    if (this.state.paused === paused)
      return;
    this.state.paused = paused;
    if (paused) {
      this.state.status = this.state.activeSpaceId !== null ? "paused" : "idle";
      this.stopActiveScreencast().catch(() => {});
    } else {
      this.touchDemand();
    }
    this.emitState();
  }
  setIntervalMs(intervalMs) {
    const next = VALID_INTERVALS.has(intervalMs) ? intervalMs : DEFAULT_INTERVAL_MS;
    if (this.state.intervalMs === next)
      return;
    this.state.intervalMs = next;
    this.castSpaceId = null;
    this.emitState();
  }
  selectSpace(spaceId) {
    const space = this.state.spaces.find((s) => s.id === spaceId);
    if (!space)
      return;
    if (space.ownership === "user") {
      this.state.lastError = "出于隐私与不干扰原则，不会抓帧或接管用户自己的空间";
      this.emitState();
      return;
    }
    this.desiredSpaceName = null;
    this.desiredSpaceSetTs = 0;
    this.pinOnDesiredMatch = false;
    this.manualPinnedSpaceId = space.id;
    this.state.followMode = "pinned";
    this.applySelectedSpaceImmediate(space);
    this.emitState();
    this.nudgeNextFrame(20);
  }
  selectSpaceByName(spaceName) {
    const clean = spaceName.trim();
    if (!clean)
      return;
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
  selectTab(tabLabel) {
    const clean = tabLabel.trim();
    if (!clean || this.state.selectedTabLabel === clean)
      return;
    this.state.selectedTabLabel = clean;
    this.castTabLabel = null;
    this.touchDemand();
    this.emitState();
  }
  async captureNow() {
    this.touchDemand();
    const worker = await this.ensureWorker();
    if (!worker)
      return false;
    await this.pollSpaces(worker);
    const space = this.getSelectedAgentSpace();
    if (!space)
      return false;
    const shot = await worker.captureOnce(space.id, this.state.selectedTabLabel || undefined);
    if (!shot.ok || !shot.data) {
      this.state.lastError = shot.error ?? "抓帧失败";
      this.emitState();
      return false;
    }
    this.applyTabsAndMeta(shot.tabs, shot.label, shot.title, shot.url);
    this.acceptFrameBase64(shot.data, shot.width ?? 0, shot.height ?? 0, Date.now());
    this.state.status = this.state.paused ? "paused" : "working";
    this.state.lastError = "";
    this.emitState();
    return true;
  }
  async handOffActiveSpace(spaceId) {
    const targetId = spaceId ?? this.state.activeSpaceId;
    if (targetId === null) {
      return { ok: false, error: "当前没有正在运行的 Agent 任务空间" };
    }
    const target = this.state.spaces.find((s) => s.id === targetId);
    if (target && target.ownership === "user") {
      return { ok: false, error: "该空间已由用户持有，无需接管" };
    }
    if (target && target.ownership === "agentDelegatedToUser") {
      await this.focusEgoFn().catch(() => {});
      return { ok: true };
    }
    const worker = await this.ensureWorker();
    if (!worker) {
      return { ok: false, error: "无法连接 ego-browser" };
    }
    const res = await worker.handOff(targetId, this.state.selectedTabLabel || undefined);
    this.castSpaceId = null;
    this.castTabLabel = null;
    if (!res.ok) {
      this.state.lastError = res.error ?? "handOff 失败";
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    this.manualPinnedSpaceId = targetId;
    this.state.followMode = "pinned";
    this.state.status = "waiting_user";
    this.state.activeSpaceOwnership = "agentDelegatedToUser";
    this.state.lastError = "";
    this.emitState();
    await this.focusEgoFn().catch(() => {});
    return { ok: true };
  }
  async takeOverActiveSpace(spaceId) {
    const targetId = spaceId ?? this.state.activeSpaceId;
    if (targetId === null) {
      return { ok: false, error: "当前没有可切回的任务空间" };
    }
    const target = this.state.spaces.find((s) => s.id === targetId);
    if (target && target.ownership === "user") {
      return { ok: false, error: "禁止接管用户自有空间" };
    }
    if (target && target.ownership === "agent") {
      return { ok: true };
    }
    const worker = await this.ensureWorker();
    if (!worker) {
      return { ok: false, error: "无法连接 ego-browser" };
    }
    const res = await worker.takeOver(targetId);
    if (!res.ok) {
      this.state.lastError = res.error ?? "切回面板操作失败";
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    this.state.activeSpaceId = targetId;
    this.state.activeSpaceOwnership = "agent";
    this.state.status = this.state.paused ? "paused" : "working";
    this.state.lastError = "";
    this.castSpaceId = null;
    this.castTabLabel = null;
    this.emitState();
    this.nudgeNextFrame();
    return { ok: true };
  }
  nudgeNextFrame(delayMs = 60) {
    this.touchDemand();
    if (this.destroyed || this.loopInFlight)
      return;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      this.tick();
    }, delayMs);
  }
  requireControllableSpace(spaceId) {
    const targetId = spaceId ?? this.state.activeSpaceId;
    if (targetId === null) {
      return { ok: false, error: "当前没有运行中的任务空间" };
    }
    const target = this.state.spaces.find((s) => s.id === targetId);
    if (!target) {
      return { ok: false, error: "目标任务空间不存在" };
    }
    if (target.ownership === "user") {
      return { ok: false, error: "禁止远程操作用户自有空间" };
    }
    if (target.ownership !== "agent") {
      return { ok: false, error: "当前空间处于人工接管状态，请先点击「切回面板操作」" };
    }
    return { ok: true, spaceId: targetId };
  }
  async sendMouseInput(params) {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok)
      return guard;
    const worker = await this.ensureWorker();
    if (!worker)
      return { ok: false, error: "无法连接 ego-browser" };
    const res = await worker.mouseInput({
      ...params,
      spaceId: guard.spaceId,
      tabLabel: params.tabLabel || this.state.selectedTabLabel || undefined
    });
    if (!res.ok) {
      this.state.lastError = res.error ?? "鼠标操作失败";
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    this.nudgeNextFrame();
    return { ok: true };
  }
  async sendKeyInput(params) {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok)
      return guard;
    const worker = await this.ensureWorker();
    if (!worker)
      return { ok: false, error: "无法连接 ego-browser" };
    const res = await worker.keyInput({
      ...params,
      spaceId: guard.spaceId,
      tabLabel: params.tabLabel || this.state.selectedTabLabel || undefined
    });
    if (!res.ok) {
      this.state.lastError = res.error ?? "键盘输入失败";
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    this.nudgeNextFrame();
    return { ok: true };
  }
  async navigatePage(params) {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok)
      return guard;
    const worker = await this.ensureWorker();
    if (!worker)
      return { ok: false, error: "无法连接 ego-browser" };
    const res = await worker.navigate({
      ...params,
      spaceId: guard.spaceId,
      tabLabel: params.tabLabel || this.state.selectedTabLabel || undefined
    });
    if (!res.ok) {
      this.state.lastError = res.error ?? "页面导航失败";
      this.emitState();
      return { ok: false, error: this.state.lastError };
    }
    if (res.url)
      this.state.url = res.url;
    if (res.title)
      this.state.title = res.title;
    this.state.lastError = "";
    this.emitState();
    this.nudgeNextFrame();
    return { ok: true };
  }
  async focusEgoApp() {
    try {
      const agentSpace = this.getSelectedAgentSpace();
      if (agentSpace) {
        const worker = await this.ensureWorker();
        if (worker) {
          await worker.bringToFront(agentSpace.id, this.state.selectedTabLabel || undefined).catch(() => {});
        }
      }
      await this.focusEgoFn();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  async refreshSpaces() {
    this.touchDemand();
    const worker = await this.ensureWorker();
    if (worker) {
      await this.pollSpaces(worker);
    }
    return this.getState();
  }
  async destroy() {
    this.destroyed = true;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    await this.releaseWorker();
  }
  hasActiveDemand() {
    if (this.subscribers > 0 || this.pipOpen) {
      return true;
    }
    return Date.now() - this.lastDemandTs < this.sleepAfterIdleMs;
  }
  ensureLoop() {
    if (this.destroyed || this.loopTimer || this.loopInFlight) {
      return;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      this.tick();
    }, 10);
  }
  scheduleNext(delayMs) {
    if (this.destroyed || this.loopTimer)
      return;
    if (!this.hasActiveDemand()) {
      this.releaseWorker();
      return;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      this.tick();
    }, Math.max(80, delayMs));
  }
  async ensureWorker() {
    if (this.destroyed)
      return null;
    if (this.worker)
      return this.worker;
    if (this.connectingPromise)
      return this.connectingPromise;
    this.connectingPromise = (async () => {
      try {
        const w = await this.workerFactory();
        if (this.destroyed) {
          await w.close().catch(() => {});
          return null;
        }
        this.worker = w;
        this.state.connected = true;
        this.state.lastError = "";
        this.emitState();
        return w;
      } catch (err) {
        this.state.connected = false;
        this.state.status = "disconnected";
        this.state.lastError = err instanceof Error ? err.message : String(err);
        this.emitState();
        return null;
      } finally {
        this.connectingPromise = null;
      }
    })();
    return this.connectingPromise;
  }
  async releaseWorker() {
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
  async stopActiveScreencast() {
    if (this.worker && this.castSpaceId !== null) {
      await this.worker.stopScreencast().catch(() => {});
    }
    this.castSpaceId = null;
    this.castTabLabel = null;
  }
  getSelectedAgentSpace() {
    if (this.state.activeSpaceId === null)
      return null;
    const found = this.state.spaces.find((s) => s.id === this.state.activeSpaceId);
    if (!found || found.ownership !== "agent")
      return null;
    return found;
  }
  selectTrackedSpace(spaces) {
    const agentSpaces = spaces.filter((s) => s.ownership === "agent");
    const delegatedSpaces = spaces.filter((s) => s.ownership === "agentDelegatedToUser");
    const newlyAddedAgents = this.hasPolledOnce ? agentSpaces.filter((s) => !this.knownAgentSpaceIds.has(s.id)) : [];
    const pickNewest = (list) => [...list].sort((a, b) => b.id - a.id)[0];
    const finish = (chosen) => {
      this.knownAgentSpaceIds = new Set(agentSpaces.map((s) => s.id));
      this.hasPolledOnce = true;
      return chosen;
    };
    if (this.desiredSpaceName) {
      if (Date.now() - this.desiredSpaceSetTs > DESIRED_SPACE_TTL_MS) {
        this.desiredSpaceName = null;
        this.desiredSpaceSetTs = 0;
        this.pinOnDesiredMatch = false;
      } else {
        const matched = agentSpaces.find((s) => s.name === this.desiredSpaceName) ?? delegatedSpaces.find((s) => s.name === this.desiredSpaceName);
        if (matched) {
          this.desiredSpaceName = null;
          this.desiredSpaceSetTs = 0;
          if (this.pinOnDesiredMatch) {
            this.manualPinnedSpaceId = matched.id;
            this.state.followMode = "pinned";
            this.pinOnDesiredMatch = false;
          }
          return finish(matched);
        }
      }
    }
    if (this.manualPinnedSpaceId !== null) {
      const pinned = agentSpaces.find((s) => s.id === this.manualPinnedSpaceId) ?? delegatedSpaces.find((s) => s.id === this.manualPinnedSpaceId);
      if (pinned) {
        this.state.followMode = "pinned";
        return finish(pinned);
      }
      this.manualPinnedSpaceId = null;
      this.state.followMode = "auto";
    }
    this.state.followMode = "auto";
    if (newlyAddedAgents.length > 0) {
      return finish(pickNewest(newlyAddedAgents));
    }
    if (this.state.activeSpaceId !== null) {
      const currentAgent = agentSpaces.find((s) => s.id === this.state.activeSpaceId);
      if (currentAgent)
        return finish(currentAgent);
    }
    if (agentSpaces.length > 0) {
      return finish(pickNewest(agentSpaces));
    }
    if (this.state.activeSpaceId !== null) {
      const currentDelegated = delegatedSpaces.find((s) => s.id === this.state.activeSpaceId);
      if (currentDelegated)
        return finish(currentDelegated);
    }
    if (delegatedSpaces.length > 0) {
      return finish(pickNewest(delegatedSpaces));
    }
    return finish(null);
  }
  async pollSpaces(worker) {
    const res = await worker.poll();
    if (!res.ok || !res.spaces) {
      this.state.lastError = res.error ?? "读取任务空间列表失败";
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
      this.state.activeSpaceName = "";
      this.state.activeSpaceOwnership = "";
      this.state.status = "idle";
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
      if (tracked.ownership === "agentDelegatedToUser") {
        if (this.castSpaceId !== null) {
          await this.stopActiveScreencast();
        }
        this.state.status = "waiting_user";
        this.state.fps = 0;
      } else {
        this.state.status = this.state.paused ? "paused" : "working";
      }
    }
    const nextKey = this.buildStateSignature();
    if (prevKey !== nextKey || this.state.lastError) {
      this.state.lastError = "";
      this.emitState();
    }
    return true;
  }
  applyTabsAndMeta(tabs, label, title, url) {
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
    if (typeof title === "string" && this.state.title !== title) {
      this.state.title = title;
      changed = true;
    }
    if (typeof url === "string" && this.state.url !== url) {
      this.state.url = url;
      changed = true;
    }
    return changed;
  }
  acceptFrameBase64(base64, width, height, ts) {
    const buffer = Buffer.from(base64, "base64");
    if (buffer.byteLength === 0)
      return;
    this.latestFrameBuffer = buffer;
    this.state.frameSeq += 1;
    this.state.frameTs = ts;
    if (width > 0)
      this.state.frameWidth = width;
    if (height > 0)
      this.state.frameHeight = height;
    this.frameTimestamps.push(ts);
    const cutoff = ts - 3000;
    while (this.frameTimestamps.length > 0 && this.frameTimestamps[0] < cutoff) {
      this.frameTimestamps.shift();
    }
    this.state.fps = Number((this.frameTimestamps.length / 3).toFixed(1));
    this.emit("frame", {
      seq: this.state.frameSeq,
      ts,
      width: this.state.frameWidth,
      height: this.state.frameHeight,
      bytes: buffer.byteLength,
      url: this.state.url,
      title: this.state.title
    });
  }
  async tick() {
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
      const needStartCast = this.castSpaceId !== targetSpaceId || this.state.selectedTabLabel && this.castTabLabel !== this.state.selectedTabLabel;
      if (needStartCast) {
        const started = await worker.startScreencast(targetSpaceId, this.state.selectedTabLabel || undefined, this.state.intervalMs);
        if (isStale()) {
          nextDelay = 10;
          return;
        }
        if (started.ok) {
          this.castSpaceId = targetSpaceId;
          this.castTabLabel = started.label ?? null;
          this.applyTabsAndMeta(started.tabs, started.label, started.title, started.url);
          this.emitState();
          const polled2 = await worker.pollFrames();
          if (isStale()) {
            nextDelay = 10;
            return;
          }
          if (polled2.ok && polled2.frames && polled2.frames.length > 0) {
            const f = polled2.frames[polled2.frames.length - 1];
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
        const fallback = await worker.captureOnce(targetSpaceId, this.state.selectedTabLabel || undefined);
        if (isStale()) {
          nextDelay = 10;
          return;
        }
        if (fallback.ok && fallback.data) {
          this.applyTabsAndMeta(fallback.tabs, fallback.label, fallback.title, fallback.url);
          this.acceptFrameBase64(fallback.data, fallback.width ?? 0, fallback.height ?? 0, Date.now());
          this.emitState();
        } else {
          this.state.lastError = fallback.error ?? started.error ?? "抓帧失败";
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
        this.state.lastError = polled.error ?? "拉取画面流失败";
        this.emitState();
        return;
      }
      const metaChanged = this.applyTabsAndMeta(polled.tabs, polled.label, polled.title, polled.url);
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
  emitState() {
    this.emit("state", this.getState());
  }
}

// src/pip-window.ts
import { execFileSync, spawn as spawn2 } from "node:child_process";
import { chmodSync, existsSync as existsSync2, mkdirSync } from "node:fs";
import { dirname, join as join2 } from "node:path";
import { fileURLToPath } from "node:url";

class PipWindowManager {
  dataDir;
  stateFilePath;
  helperBinaryPath;
  spawnFn;
  onStatusChange;
  proc = null;
  lastOpenError = "";
  constructor(options) {
    this.dataDir = options.dataDir;
    this.stateFilePath = join2(options.dataDir, "pip-window-state.json");
    this.helperBinaryPath = options.helperBinaryPath;
    this.spawnFn = options.spawnFn ?? spawn2;
    this.onStatusChange = options.onStatusChange;
  }
  isSupported() {
    return process.platform === "darwin";
  }
  isOpen() {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }
  getLastError() {
    return this.lastOpenError;
  }
  resolveHelperBinary() {
    if (this.helperBinaryPath && existsSync2(this.helperBinaryPath)) {
      return this.helperBinaryPath;
    }
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      join2(currentDir, "ego-pip-helper"),
      join2(currentDir, "..", "dist", "ego-pip-helper"),
      join2(currentDir, "..", "..", "dist", "ego-pip-helper"),
      join2(currentDir, "..", "..", "..", "mcp", "dist", "ego-pip-helper")
    ];
    for (const candidate of candidates) {
      if (existsSync2(candidate)) {
        return candidate;
      }
    }
    const swiftCandidates = [
      join2(currentDir, "..", "native", "ego-pip-helper.swift"),
      join2(currentDir, "..", "..", "native", "ego-pip-helper.swift"),
      join2(currentDir, "..", "..", "..", "mcp", "native", "ego-pip-helper.swift")
    ];
    const swiftSource = swiftCandidates.find((p) => existsSync2(p));
    if (!swiftSource) {
      throw new Error("找不到 ego-pip-helper 可执行文件或 Swift 源码");
    }
    const compiledPath = join2(this.dataDir, "ego-pip-helper");
    if (existsSync2(compiledPath)) {
      return compiledPath;
    }
    mkdirSync(this.dataDir, { recursive: true });
    execFileSync("swiftc", ["-O", swiftSource, "-framework", "Cocoa", "-framework", "WebKit", "-o", compiledPath], { stdio: "pipe", timeout: 60000 });
    chmodSync(compiledPath, 493);
    return compiledPath;
  }
  open(url) {
    if (!this.isSupported()) {
      this.lastOpenError = "当前系统暂不支持原生置顶浮窗（仅支持 macOS）";
      return { ok: false, error: this.lastOpenError, open: false };
    }
    if (this.isOpen()) {
      return { ok: true, open: true };
    }
    try {
      const binPath = this.resolveHelperBinary();
      mkdirSync(this.dataDir, { recursive: true });
      const child = this.spawnFn(binPath, [
        "--url",
        url,
        "--state-file",
        this.stateFilePath,
        "--parent-pid",
        String(process.pid),
        "--width",
        "400",
        "--height",
        "270"
      ], {
        stdio: ["ignore", "ignore", "pipe"]
      });
      this.proc = child;
      this.lastOpenError = "";
      this.onStatusChange?.(true);
      let errBuf = "";
      child.stderr?.on("data", (chunk) => {
        errBuf = (errBuf + chunk.toString()).slice(-600);
      });
      child.once("error", (err) => {
        if (this.proc === child) {
          this.proc = null;
          this.lastOpenError = err.message;
          this.onStatusChange?.(false);
        }
      });
      child.once("exit", (code) => {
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
  close() {
    const child = this.proc;
    this.proc = null;
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {}
      this.onStatusChange?.(false);
    }
    return { ok: true, open: false };
  }
  toggle(url) {
    if (this.isOpen()) {
      return this.close();
    }
    return this.open(url);
  }
}

// src/ui/frame-buffer.ts
function createFrameBuffer(front, back, frameUrl, onShown) {
  let shown = 0;
  let latest = 0;
  let busy = false;
  let generation = 0;
  async function load(seq) {
    if (seq <= latest)
      return;
    latest = seq;
    if (busy)
      return;
    busy = true;
    const current = generation;
    try {
      while (current === generation) {
        const target = latest;
        back.src = frameUrl(target);
        try {
          await back.decode();
        } catch {
          if (current !== generation)
            return;
          if (target !== latest)
            continue;
          latest = shown;
          return;
        }
        if (current !== generation)
          return;
        back.classList.add("visible");
        front.classList.remove("visible");
        [front, back] = [back, front];
        shown = target;
        onShown();
        if (target === latest)
          return;
      }
    } finally {
      if (current === generation)
        busy = false;
    }
  }
  return {
    load,
    get image() {
      return front;
    },
    get ready() {
      return shown > 0;
    },
    reset() {
      generation++;
      latest = shown = 0;
      busy = false;
      front.classList.remove("visible");
      back.removeAttribute("src");
    }
  };
}

// src/preview-http.ts
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as createServer2 } from "node:http";
function safeTokenEquals(a, b) {
  if (!a || !b)
    return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.byteLength !== bufB.byteLength)
    return false;
  return timingSafeEqual(bufA, bufB);
}
function applyCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Ego-Token");
  res.setHeader("Access-Control-Expose-Headers", "X-Frame-Seq, X-Frame-Ts, X-Frame-Width, X-Frame-Height");
}
function sendJson(res, status, data) {
  applyCorsHeaders(res);
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}
async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 64 * 1024) {
      throw new Error("请求体过大");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf-8").trim();
  if (!text)
    return {};
  return JSON.parse(text);
}
function renderPipHtml(token) {
  const safeToken = JSON.stringify(token);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Ego Browser PiP</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden;
    background: #0f172a;
    color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    user-select: none;
    -webkit-user-select: none;
  }
  .shell {
    position: relative;
    width: 100%; height: 100%;
    display: flex; flex-direction: column;
    border-radius: 12px;
    overflow: hidden;
  }
  .bar {
    height: 32px;
    padding: 0 8px 0 10px;
    display: flex; align-items: center; gap: 6px;
    background: rgba(15, 23, 42, 0.92);
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    cursor: grab;
    flex-shrink: 0;
  }
  .bar:active { cursor: grabbing; }
  .dot {
    width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0;
    background: #64748b;
  }
  .dot.working {
    background: #10b981;
    box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.7);
  }
  .dot.waiting_user { background: #f59e0b; box-shadow: 0 0 6px rgba(245, 158, 11, 0.7); }
  .dot.paused { background: #94a3b8; }
  .dot.error, .dot.disconnected { background: #ef4444; }

  .meta {
    flex: 1; min-width: 0;
    display: flex; align-items: center; gap: 6px;
    overflow: hidden;
    font-size: 11px;
  }
  .space-name {
    font-weight: 600; color: #e2e8f0;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    max-width: 48%;
  }
  .host {
    color: #94a3b8;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .actions {
    display: flex; align-items: center; gap: 3px; flex-shrink: 0;
  }
  .btn {
    height: 22px; min-width: 22px; padding: 0 6px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.08);
    color: #e2e8f0;
    font-size: 10.5px; line-height: 20px;
    cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    transition: background 120ms, border-color 120ms;
  }
  .btn:hover { background: rgba(255, 255, 255, 0.2); border-color: rgba(255, 255, 255, 0.28); }
  .btn.primary {
    background: rgba(245, 158, 11, 0.22);
    border-color: rgba(245, 158, 11, 0.55);
    color: #fde68a;
  }
  .btn.primary:hover { background: rgba(245, 158, 11, 0.36); }
  .btn.close:hover { background: rgba(239, 68, 68, 0.7); border-color: rgba(239, 68, 68, 0.9); color: #fff; }
  .btn.interact-on {
    background: rgba(37, 99, 235, 0.45);
    border-color: rgba(96, 165, 250, 0.8);
    color: #ffffff;
  }
  .stage {
    position: relative;
    flex: 1; min-height: 0;
    display: flex; align-items: center; justify-content: center;
    background: #020617;
    overflow: hidden;
  }
  .stage.interacting { cursor: pointer; }
  .ripple {
    position: absolute;
    width: 24px; height: 24px;
    border-radius: 50%;
    border: 2px solid #38bdf8;
    background: rgba(56, 189, 248, 0.25);
    transform: translate(-50%, -50%) scale(0.35);
    opacity: 0.95;
    pointer-events: none;
    animation: ripple-out 280ms ease-out forwards;
    z-index: 5;
  }
  @keyframes ripple-out {
    to { transform: translate(-50%, -50%) scale(1.7); opacity: 0; }
  }
  .frame {
    position: absolute; inset: 0;
    width: 100%; height: 100%;
    object-fit: contain;
    visibility: hidden;
    pointer-events: none;
  }
  .frame.visible { visibility: visible; }
  .empty {
    padding: 16px; text-align: center;
    color: #94a3b8; font-size: 12px; line-height: 1.5;
  }
  .empty strong { display: block; color: #e2e8f0; font-size: 12.5px; margin-bottom: 4px; }
  .badge-wait {
    position: absolute; left: 8px; bottom: 8px;
    padding: 3px 8px; border-radius: 999px;
    background: rgba(245, 158, 11, 0.92); color: #0f172a;
    font-size: 11px; font-weight: 600;
    display: none;
  }
  .badge-wait.show { display: inline-block; }
  .fps-pill {
    position: absolute; right: 8px; bottom: 8px;
    padding: 2px 6px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.72); color: #cbd5e1;
    font-size: 10px; font-variant-numeric: tabular-nums;
    display: none;
  }
  .fps-pill.show { display: inline-block; }
</style>
</head>
<body>
<div class="shell">
  <div class="bar" id="bar">
    <span class="dot" id="dot"></span>
    <div class="meta">
      <span class="space-name" id="spaceName">Ego 待机中</span>
      <span class="host" id="hostText"></span>
    </div>
    <div class="actions" id="actions">
      <button class="btn" id="btnInteract" title="开启后可在小窗内直接点击和滚动画面（默认关闭防误触）">互动</button>
      <button class="btn" id="btnDock" title="复位到右下角">↘</button>
      <button class="btn" id="btnSize" title="放大/缩小小窗">⤢</button>
      <button class="btn" id="btnOpacity" title="切换半透明">◐</button>
      <button class="btn primary" id="btnHandOff" title="接管控制权并切到 ego lite" style="display:none">接管</button>
      <button class="btn" id="btnFocus" title="切到 ego lite 窗口">↗</button>
      <button class="btn close" id="btnClose" title="关闭悬浮小窗">×</button>
    </div>
  </div>
  <div class="stage" id="stage">
    <img class="frame" id="imgA" alt="" />
    <img class="frame" id="imgB" alt="" />
    <div class="empty" id="emptyState">
      <strong>等待浏览器任务</strong>
      任务开始后会自动显示画面
    </div>
    <div class="badge-wait" id="waitBadge">等你人工接管中</div>
    <div class="fps-pill" id="fpsPill"></div>
  </div>
</div>
<script>
(() => {
  const TOKEN = ${safeToken};
  const dot = document.getElementById('dot');
  const spaceName = document.getElementById('spaceName');
  const hostText = document.getElementById('hostText');
  const emptyState = document.getElementById('emptyState');
  const waitBadge = document.getElementById('waitBadge');
  const fpsPill = document.getElementById('fpsPill');
  const btnHandOff = document.getElementById('btnHandOff');
  const btnInteract = document.getElementById('btnInteract');
  const btnSize = document.getElementById('btnSize');
  const btnOpacity = document.getElementById('btnOpacity');
  const stage = document.getElementById('stage');
  const imgA = document.getElementById('imgA');
  const imgB = document.getElementById('imgB');

  const frames = (${createFrameBuffer.toString()})(imgA, imgB,
    seq => '/api/frame?token=' + encodeURIComponent(TOKEN) + '&seq=' + seq,
    () => { emptyState.style.display = 'none'; });
  let hasSpace = false;
  let lastSpaceId = null;
  let trackableSpaces = [];
  let expanded = false;
  let translucent = false;
  let interacting = false;
  let wheelTimer = null;
  let wheelDx = 0;
  let wheelDy = 0;
  let lastWheelRatio = { x: 0.5, y: 0.5 };

  function postNative(msg) {
    try {
      window.webkit?.messageHandlers?.pipControl?.postMessage(msg);
    } catch {}
  }

  function extractHost(url) {
    try {
      return new URL(url).host;
    } catch {
      return '';
    }
  }

  function applyState(st) {
    dot.className = 'dot ' + (st.status || 'idle');
    if (st.activeSpaceId !== lastSpaceId) {
      lastSpaceId = st.activeSpaceId;
      frames.reset();
    }
    trackableSpaces = (st.spaces || []).filter(
      (s) => s.ownership === 'agent' || s.ownership === 'agentDelegatedToUser'
    );
    if (st.activeSpaceId !== null) {
      const baseName = st.activeSpaceName || ('任务 #' + st.activeSpaceId);
      if (trackableSpaces.length > 1) {
        const idx = trackableSpaces.findIndex((s) => s.id === st.activeSpaceId);
        const pos = idx >= 0 ? idx + 1 : 1;
        spaceName.textContent = baseName + ' (' + pos + '/' + trackableSpaces.length + ')';
        spaceName.style.cursor = 'pointer';
        spaceName.style.textDecoration = 'underline dotted rgba(226,232,240,0.45)';
        spaceName.title = '点击切换下一个任务空间';
      } else {
        spaceName.textContent = baseName;
        spaceName.style.cursor = '';
        spaceName.style.textDecoration = '';
        spaceName.title = '';
      }
      hostText.textContent = extractHost(st.url) || st.title || '';
      btnHandOff.style.display = st.status === 'working' || st.status === 'waiting_user' ? 'inline-flex' : 'none';
      btnHandOff.textContent = st.status === 'waiting_user' ? '去操作' : '接管';
    } else {
      spaceName.textContent = 'Ego 待机中';
      spaceName.style.cursor = '';
      spaceName.style.textDecoration = '';
      spaceName.title = '';
      hostText.textContent = st.status === 'disconnected' ? '未连接' : '';
      btnHandOff.style.display = 'none';
    }
    waitBadge.classList.toggle('show', st.status === 'waiting_user');
    hasSpace = st.activeSpaceId !== null;
    if (!hasSpace) frames.reset();
    const hasFrame = hasSpace && frames.ready;
    emptyState.style.display = hasFrame ? 'none' : 'block';
    if (st.status === 'working' && st.fps > 0) {
      fpsPill.textContent = st.fps.toFixed(1) + ' FPS';
      fpsPill.classList.add('show');
    } else {
      fpsPill.classList.remove('show');
    }
    if (hasSpace) frames.load(st.frameSeq);
  }

  async function sendAction(payload) {
    await fetch('/api/action?token=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ego-Token': TOKEN },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  function getRenderedRect() {
    if (!frames.ready) return null;
    const img = frames.image;
    if (!img.naturalWidth || !img.naturalHeight) return null;
    const box = stage.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return null;
    const ir = img.naturalWidth / img.naturalHeight;
    const br = box.width / box.height;
    let w = box.width, h = box.height, left = box.left, top = box.top;
    if (br > ir) { w = box.height * ir; left = box.left + (box.width - w) / 2; }
    else { h = box.width / ir; top = box.top + (box.height - h) / 2; }
    return { left, top, width: w, height: h };
  }

  function showRipple(clientX, clientY) {
    const box = stage.getBoundingClientRect();
    const el = document.createElement('span');
    el.className = 'ripple';
    el.style.left = (clientX - box.left) + 'px';
    el.style.top = (clientY - box.top) + 'px';
    stage.appendChild(el);
    setTimeout(() => el.remove(), 320);
  }

  // 阻止按钮与可点击空间名区域触发背景拖动
  document.getElementById('actions').addEventListener('mousedown', (e) => e.stopPropagation());
  spaceName.addEventListener('mousedown', (e) => {
    if (trackableSpaces.length > 1) e.stopPropagation();
  });
  spaceName.addEventListener('click', () => {
    if (trackableSpaces.length <= 1) return;
    const idx = trackableSpaces.findIndex((s) => s.id === lastSpaceId);
    const next = trackableSpaces[(idx + 1) % trackableSpaces.length];
    if (next) sendAction({ action: 'selectSpace', spaceId: next.id });
  });
  btnInteract.addEventListener('click', () => {
    interacting = !interacting;
    btnInteract.classList.toggle('interact-on', interacting);
    stage.classList.toggle('interacting', interacting);
    btnInteract.title = interacting ? '互动模式已开启（点击画面可操作）' : '开启后可在小窗内直接点击和滚动画面（默认关闭防误触）';
  });
  stage.addEventListener('mousedown', (e) => {
    if (!interacting) return;
    e.stopPropagation();
  });
  stage.addEventListener('click', (e) => {
    if (!interacting) return;
    const rect = getRenderedRect();
    if (!rect) return;
    if (e.clientX < rect.left || e.clientX > rect.left + rect.width || e.clientY < rect.top || e.clientY > rect.top + rect.height) return;
    showRipple(e.clientX, e.clientY);
    const xRatio = (e.clientX - rect.left) / rect.width;
    const yRatio = (e.clientY - rect.top) / rect.height;
    sendAction({ action: 'mouseInput', kind: 'click', xRatio, yRatio, button: 'left', clickCount: 1 });
  });
  stage.addEventListener('wheel', (e) => {
    if (!interacting) return;
    const rect = getRenderedRect();
    if (!rect) return;
    e.preventDefault();
    wheelDx += e.deltaX;
    wheelDy += e.deltaY;
    lastWheelRatio = {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
    if (!wheelTimer) {
      wheelTimer = setTimeout(() => {
        const dx = wheelDx, dy = wheelDy;
        wheelDx = 0; wheelDy = 0; wheelTimer = null;
        sendAction({ action: 'mouseInput', kind: 'wheel', xRatio: lastWheelRatio.x, yRatio: lastWheelRatio.y, deltaX: dx, deltaY: dy });
      }, 60);
    }
  }, { passive: false });
  document.getElementById('btnDock').addEventListener('click', () => postNative({ action: 'dockBottomRight' }));
  btnSize.addEventListener('click', () => {
    expanded = !expanded;
    btnSize.textContent = expanded ? '⤡' : '⤢';
    postNative({ action: 'setSize', mode: expanded ? 'expanded' : 'compact' });
  });
  btnOpacity.addEventListener('click', () => {
    translucent = !translucent;
    postNative({ action: 'setOpacity', value: translucent ? 0.78 : 1.0 });
  });
  btnHandOff.addEventListener('click', () => sendAction({ action: 'handOff' }));
  document.getElementById('btnFocus').addEventListener('click', () => sendAction({ action: 'focusEgo' }));
  document.getElementById('btnClose').addEventListener('click', () => {
    sendAction({ action: 'closePip' });
    postNative({ action: 'close' });
  });

  // 启动 SSE 实时订阅
  const es = new EventSource('/api/events?token=' + encodeURIComponent(TOKEN));
  es.addEventListener('state', (ev) => {
    try { applyState(JSON.parse(ev.data)); } catch {}
  });
  es.addEventListener('frame', (ev) => {
    try {
      const f = JSON.parse(ev.data);
      if (hasSpace && f && f.seq) frames.load(f.seq);
    } catch {}
  });
})();
</script>
</body>
</html>`;
}
async function startPreviewHttpServer(options) {
  const token = options.token?.trim() || randomBytes(18).toString("hex");
  const { bridge, onPipAction } = options;
  const sseClients = new Set;
  let origin = "";
  let pipUrl = "";
  const broadcastEvent = (event, data) => {
    const line = `event: ${event}
data: ${JSON.stringify(data)}

`;
    for (const res of sseClients) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  const onState = (state) => broadcastEvent("state", state);
  const onFrame = (meta) => broadcastEvent("frame", meta);
  bridge.on("state", onState);
  bridge.on("frame", onFrame);
  const checkAuth = (req, url) => {
    const headerToken = typeof req.headers["x-ego-token"] === "string" ? req.headers["x-ego-token"].trim() : "";
    const queryToken = url.searchParams.get("token")?.trim() ?? "";
    return safeTokenEquals(headerToken || queryToken, token);
  };
  const executeAction = async (payload) => {
    switch (payload.action) {
      case "selectSpace":
        if (typeof payload.spaceId === "number") {
          bridge.selectSpace(payload.spaceId);
        } else if (typeof payload.spaceName === "string" && payload.spaceName.trim()) {
          bridge.selectSpaceByName(payload.spaceName.trim());
        }
        return { ok: true, state: bridge.getState() };
      case "autoFollow": {
        bridge.setAutoFollow();
        const st = await bridge.refreshSpaces().catch(() => bridge.getState());
        return { ok: true, state: st };
      }
      case "selectTab":
        if (typeof payload.tabLabel === "string")
          bridge.selectTab(payload.tabLabel);
        return { ok: true, state: bridge.getState() };
      case "pause":
        bridge.setPaused(true);
        return { ok: true, state: bridge.getState() };
      case "resume":
        bridge.setPaused(false);
        return { ok: true, state: bridge.getState() };
      case "setInterval":
        if (typeof payload.intervalMs === "number")
          bridge.setIntervalMs(payload.intervalMs);
        return { ok: true, state: bridge.getState() };
      case "captureNow": {
        const ok = await bridge.captureNow();
        return { ok, error: ok ? undefined : bridge.getState().lastError || "抓帧失败", state: bridge.getState() };
      }
      case "refreshSpaces": {
        const st = await bridge.refreshSpaces();
        return { ok: true, state: st };
      }
      case "handOff": {
        const res = await bridge.handOffActiveSpace(payload.spaceId);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "takeOver": {
        const res = await bridge.takeOverActiveSpace(payload.spaceId);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "mouseInput": {
        const res = await bridge.sendMouseInput({
          spaceId: payload.spaceId,
          tabLabel: payload.tabLabel,
          kind: payload.kind ?? "click",
          xRatio: Number(payload.xRatio ?? 0.5),
          yRatio: Number(payload.yRatio ?? 0.5),
          button: payload.button,
          clickCount: payload.clickCount,
          deltaX: payload.deltaX,
          deltaY: payload.deltaY
        });
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "keyInput": {
        const res = await bridge.sendKeyInput({
          spaceId: payload.spaceId,
          tabLabel: payload.tabLabel,
          text: payload.text,
          chord: payload.chord
        });
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "navigate": {
        const res = await bridge.navigatePage({
          spaceId: payload.spaceId,
          tabLabel: payload.tabLabel,
          op: payload.op ?? "reload",
          url: payload.url
        });
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "focusEgo": {
        const res = await bridge.focusEgoApp();
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "openPip": {
        const res = onPipAction("open", pipUrl);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "closePip": {
        const res = onPipAction("close", pipUrl);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "togglePip": {
        const res = onPipAction("toggle", pipUrl);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      default:
        return { ok: false, error: `未知操作: ${String(payload.action)}`, state: bridge.getState() };
    }
  };
  const server = createServer2(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "OPTIONS") {
      applyCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return;
    }
    if (!checkAuth(req, reqUrl)) {
      sendJson(res, 401, { ok: false, error: "未授权访问（缺少或无效的 token）" });
      return;
    }
    try {
      if (req.method === "GET" && reqUrl.pathname === "/pip") {
        applyCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(renderPipHtml(token));
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/state") {
        bridge.touchDemand();
        sendJson(res, 200, bridge.getState());
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/frame") {
        bridge.touchDemand();
        const latest = bridge.getLatestFrame();
        if (!latest) {
          applyCorsHeaders(res);
          res.writeHead(204, { "Cache-Control": "no-store" });
          res.end();
          return;
        }
        applyCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Length": String(latest.buffer.byteLength),
          "Cache-Control": "no-store",
          "X-Frame-Seq": String(latest.meta.seq),
          "X-Frame-Ts": String(latest.meta.ts),
          "X-Frame-Width": String(latest.meta.width),
          "X-Frame-Height": String(latest.meta.height)
        });
        res.end(latest.buffer);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/events") {
        applyCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive"
        });
        res.flushHeaders?.();
        sseClients.add(res);
        bridge.addSubscriber();
        res.write(`event: state
data: ${JSON.stringify(bridge.getState())}

`);
        const heartbeat = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(heartbeat);
            return;
          }
          try {
            res.write(`: ping

`);
          } catch {
            clearInterval(heartbeat);
          }
        }, 15000);
        const cleanupClient = () => {
          clearInterval(heartbeat);
          if (sseClients.delete(res)) {
            bridge.removeSubscriber();
          }
        };
        req.once("close", cleanupClient);
        res.once("close", cleanupClient);
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/api/action") {
        const body = await readJsonBody(req);
        const result = await executeAction(body);
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }
      sendJson(res, 404, { ok: false, error: "未找到路由" });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("无法获取本地预览服务监听地址");
  }
  origin = `http://127.0.0.1:${addr.port}`;
  pipUrl = `${origin}/pip?token=${encodeURIComponent(token)}`;
  return {
    origin,
    port: addr.port,
    token,
    pipUrl,
    async close() {
      bridge.off("state", onState);
      bridge.off("frame", onFrame);
      for (const res of sseClients) {
        try {
          res.end();
        } catch {}
      }
      sseClients.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
  };
}

// src/sidecar-server.ts
var SIDECAR_HOST = "127.0.0.1";
var COOKIE_NAME = "ego_sidecar_token";
function getUpstreamKey(u) {
  return `${u.port}:${u.token}`;
}
function safeEquals(a, b) {
  if (!a || !b)
    return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.byteLength !== bufB.byteLength)
    return false;
  return timingSafeEqual2(bufA, bufB);
}
function isLoopbackHost(hostHeader) {
  if (!hostHeader)
    return true;
  const raw = hostHeader.trim();
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    if (end < 0)
      return false;
    return raw.slice(1, end).toLowerCase() === "::1";
  }
  const colonIdx = raw.lastIndexOf(":");
  const host = (colonIdx >= 0 ? raw.slice(0, colonIdx) : raw).toLowerCase();
  return host === "127.0.0.1" || host === "localhost";
}
function readCookie(cookieHeader, name) {
  if (!cookieHeader)
    return "";
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0)
      continue;
    const key = part.slice(0, eq).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return "";
}
function extractRequestToken(req, url) {
  const headerVal = req.headers["x-sidecar-token"];
  if (typeof headerVal === "string" && headerVal.trim()) {
    return { token: headerVal.trim(), fromQuery: false };
  }
  const queryVal = url.searchParams.get("token") ?? url.searchParams.get("__agy_token");
  if (queryVal && queryVal.trim()) {
    return { token: queryVal.trim(), fromQuery: true };
  }
  const cookieVal = readCookie(req.headers.cookie, COOKIE_NAME);
  if (cookieVal) {
    return { token: cookieVal, fromQuery: false };
  }
  return { token: "", fromQuery: false };
}
async function probeMcpUpstream(runtimeFilePath) {
  if (!existsSync3(runtimeFilePath))
    return null;
  let info;
  try {
    info = JSON.parse(readFileSync(runtimeFilePath, "utf-8"));
  } catch {
    return null;
  }
  if (!info.port || !info.token || typeof info.port !== "number" || typeof info.token !== "string") {
    return null;
  }
  const port = info.port;
  const token = info.token;
  const alive = await new Promise((resolvePromise) => {
    const req = httpRequest({
      hostname: SIDECAR_HOST,
      port,
      path: `/api/state?token=${encodeURIComponent(token)}`,
      method: "GET",
      timeout: 800
    }, (res) => {
      res.resume();
      resolvePromise((res.statusCode ?? 0) === 200);
    });
    req.on("timeout", () => {
      req.destroy();
      resolvePromise(false);
    });
    req.on("error", () => resolvePromise(false));
    req.end();
  });
  if (!alive)
    return null;
  return {
    origin: `http://${SIDECAR_HOST}:${port}`,
    port,
    token,
    pid: info.pid
  };
}
function resolveUiHtmlPath(override) {
  if (override && existsSync3(override))
    return override;
  const currentDir = dirname2(fileURLToPath2(import.meta.url));
  const candidates = [
    join3(currentDir, "ui.html"),
    join3(currentDir, "..", "dist", "ui.html"),
    join3(currentDir, "..", "..", "..", "mcp", "dist", "ui.html")
  ];
  for (const c of candidates) {
    if (existsSync3(c))
      return c;
  }
  return join3(currentDir, "ui.html");
}
function injectSidecarBootstrap(html, token) {
  const snippet = `<script>window.__EBP_SIDECAR__ = ${JSON.stringify({ token })};</script>`;
  if (html.includes("</head>")) {
    return html.replace("</head>", () => `${snippet}
</head>`);
  }
  return `${snippet}
${html}`;
}
async function startEgoUiSidecarServer(options = {}) {
  const port = options.port ?? Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
  const expectedToken = options.token ?? (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || "");
  const dataDir = options.dataDir ?? join3(homedir(), ".gemini", "antigravity", "plugin_data", "ego-browser-preview");
  const runtimeFilePath = join3(dataDir, "runtime.json");
  const uiHtmlPath = resolveUiHtmlPath(options.uiHtmlPath);
  let fallback = null;
  let fallbackInitPromise = null;
  let fallbackWatchTimer = null;
  const activeSse = new Set;
  const watchIntervalMs = options.upstreamWatchIntervalMs ?? 3000;
  const stopFallbackWatcher = () => {
    if (fallbackWatchTimer) {
      clearInterval(fallbackWatchTimer);
      fallbackWatchTimer = null;
    }
  };
  const reconcileUpstream = (live) => {
    const liveKey = getUpstreamKey(live);
    for (const entry of activeSse) {
      if (entry.upstreamKey !== liveKey) {
        activeSse.delete(entry);
        try {
          if (!entry.res.destroyed && !entry.res.writableEnded) {
            entry.res.end();
          }
        } catch {}
      }
    }
    if (fallback && !fallback.pip.isOpen()) {
      const old = fallback;
      fallback = null;
      stopFallbackWatcher();
      old.http.close().catch(() => {});
      old.bridge.destroy().catch(() => {});
    }
  };
  const ensureFallbackWatcher = () => {
    if (!fallback || fallbackWatchTimer !== null)
      return;
    fallbackWatchTimer = setInterval(() => {
      if (!fallback) {
        stopFallbackWatcher();
        return;
      }
      probeMcpUpstream(runtimeFilePath).then((live) => {
        if (live) {
          reconcileUpstream(live);
        }
      });
    }, watchIntervalMs);
    fallbackWatchTimer.unref?.();
  };
  const ensureUpstream = async () => {
    const live = await probeMcpUpstream(runtimeFilePath);
    if (live) {
      const liveKey = getUpstreamKey(live);
      const hasStaleSse = [...activeSse].some((entry) => entry.upstreamKey !== liveKey);
      if (fallback || hasStaleSse) {
        reconcileUpstream(live);
      }
      return live;
    }
    if (fallback) {
      ensureFallbackWatcher();
      return {
        origin: fallback.http.origin,
        port: fallback.http.port,
        token: fallback.http.token
      };
    }
    if (fallbackInitPromise)
      return fallbackInitPromise;
    fallbackInitPromise = (async () => {
      const bridge = new EgoBridge(options.bridgeOptions);
      const pip = new PipWindowManager({
        dataDir,
        helperBinaryPath: options.pipHelperPath,
        onStatusChange: (open) => bridge.setPipOpen(open)
      });
      const http = await startPreviewHttpServer({
        port: 0,
        bridge,
        onPipAction: (cmd, pipUrl) => {
          if (cmd === "open")
            return pip.open(pipUrl);
          if (cmd === "close")
            return pip.close();
          return pip.toggle(pipUrl);
        }
      });
      fallback = { bridge, pip, http };
      ensureFallbackWatcher();
      return { origin: http.origin, port: http.port, token: http.token };
    })();
    try {
      return await fallbackInitPromise;
    } finally {
      fallbackInitPromise = null;
    }
  };
  const proxyToUpstream = (req, res, reqUrl, upstream) => {
    const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, upstream.origin);
    upstreamUrl.searchParams.set("token", upstream.token);
    const headers = { ...req.headers };
    headers.host = `${SIDECAR_HOST}:${upstream.port}`;
    headers["x-ego-token"] = upstream.token;
    delete headers["x-sidecar-token"];
    delete headers.cookie;
    const isSse = reqUrl.pathname === "/api/events";
    let sseEntry = null;
    if (isSse) {
      sseEntry = { res, upstreamKey: getUpstreamKey(upstream) };
      activeSse.add(sseEntry);
      const removeSse = () => {
        if (sseEntry) {
          activeSse.delete(sseEntry);
          sseEntry = null;
        }
      };
      res.once("close", removeSse);
      res.once("finish", removeSse);
    }
    const proxyReq = httpRequest({
      hostname: SIDECAR_HOST,
      port: upstream.port,
      path: `${upstreamUrl.pathname}${upstreamUrl.search}`,
      method: req.method,
      headers
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res);
    });
    proxyReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: `上游预览服务异常: ${err.message}` }));
      } else {
        res.destroy();
      }
    });
    res.on("close", () => {
      if (!res.writableEnded) {
        proxyReq.destroy();
      }
    });
    req.pipe(proxyReq);
  };
  const server = createServer3(async (req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "拒绝非本地 Host 访问" }));
      return;
    }
    const reqUrl = new URL(req.url ?? "/", `http://${SIDECAR_HOST}`);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    let setCookieHeader = null;
    if (expectedToken) {
      const { token, fromQuery } = extractRequestToken(req, reqUrl);
      if (!safeEquals(token, expectedToken)) {
        res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Sidecar 未授权访问" }));
        return;
      }
      if (fromQuery) {
        setCookieHeader = `${COOKIE_NAME}=${encodeURIComponent(expectedToken)}; HttpOnly; SameSite=Strict; Path=/`;
      }
    }
    try {
      if (req.method === "GET" && (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html" || reqUrl.pathname === "/ui.html")) {
        if (!existsSync3(uiHtmlPath)) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`找不到 UI 文件: ${uiHtmlPath}`);
          return;
        }
        const rawHtml = readFileSync(uiHtmlPath, "utf-8");
        const html = injectSidecarBootstrap(rawHtml, expectedToken);
        const outHeaders = {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store"
        };
        if (setCookieHeader)
          outHeaders["Set-Cookie"] = setCookieHeader;
        res.writeHead(200, outHeaders);
        res.end(html);
        return;
      }
      if (reqUrl.pathname.startsWith("/api/") || reqUrl.pathname === "/pip") {
        const upstream = await ensureUpstream();
        if (setCookieHeader) {
          res.setHeader("Set-Cookie", setCookieHeader);
        }
        proxyToUpstream(req, res, reqUrl, upstream);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "未找到路由" }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }));
      }
    }
  });
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, SIDECAR_HOST, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("无法获取 Sidecar 监听端口");
  }
  const actualPort = addr.port;
  const origin = `http://${SIDECAR_HOST}:${actualPort}`;
  return {
    origin,
    port: actualPort,
    token: expectedToken,
    async close() {
      stopFallbackWatcher();
      for (const entry of activeSse) {
        try {
          if (!entry.res.destroyed && !entry.res.writableEnded) {
            entry.res.end();
          }
        } catch {}
      }
      activeSse.clear();
      if (fallback) {
        const old = fallback;
        fallback = null;
        old.pip.close();
        await old.http.close().catch(() => {});
        await old.bridge.destroy().catch(() => {});
      }
      await new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      });
    }
  };
}
var isDirectEntry = typeof process.argv[1] === "string" && process.argv[1] !== "" && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirectEntry) {
  startEgoUiSidecarServer().then((handle) => {
    const shutdown = async () => {
      await handle.close().catch(() => {});
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    process.stdout.write(`[ego-ui-sidecar] listening on ${handle.origin}
`);
  }, (err) => {
    process.stderr.write(`[ego-ui-sidecar] 启动失败: ${err instanceof Error ? err.stack ?? err.message : String(err)}
`);
    process.exit(1);
  });
}
export {
  startEgoUiSidecarServer
};
