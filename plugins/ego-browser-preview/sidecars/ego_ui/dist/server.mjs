// ../../../shared/proxy-http.ts
import { request } from "node:http";
function proxyHttp(req, res, options, timeoutMs, invalidate, filterHeaders) {
  if (res.destroyed || res.writableEnded || req.aborted)
    return;
  let response;
  let finished = false;
  const outgoing = request(options, (incoming) => {
    if (finished || res.destroyed || res.writableEnded) {
      incoming.destroy();
      cleanup();
      return;
    }
    response = incoming;
    if (incoming.statusCode === 401 || incoming.statusCode === 403)
      invalidate();
    incoming.once("error", () => fail(502));
    incoming.once("aborted", () => fail(502));
    res.writeHead(incoming.statusCode ?? 502, filterHeaders ? filterHeaders(incoming.headers) : incoming.headers);
    incoming.pipe(res);
  });
  const cleanup = () => {
    if (finished)
      return;
    finished = true;
    req.unpipe(outgoing);
    response?.unpipe(res);
    if (!response?.complete) {
      response?.destroy();
      outgoing.destroy();
    }
  };
  const fail = (status) => {
    if (finished)
      return;
    invalidate();
    cleanup();
    if (res.destroyed || res.writableEnded)
      return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: false, error: status === 504 ? "上游服务超时" : "上游服务异常" }));
  };
  outgoing.setTimeout(timeoutMs, () => fail(504));
  outgoing.once("error", () => fail(502));
  req.once("aborted", cleanup);
  req.once("error", cleanup);
  res.once("close", cleanup);
  res.once("finish", cleanup);
  res.once("error", cleanup);
  req.pipe(outgoing);
}

// ../../../shared/upstream-probe.ts
class UpstreamProbe {
  probe;
  successMs;
  failureMs;
  now;
  current;
  pending;
  generation = 0;
  closed = false;
  constructor(probe, successMs = 5000, failureMs = 1000, now = Date.now) {
    this.probe = probe;
    this.successMs = successMs;
    this.failureMs = failureMs;
    this.now = now;
  }
  get() {
    if (this.closed)
      return Promise.resolve(null);
    if (this.current && this.current.until > this.now())
      return Promise.resolve(this.current.value);
    if (this.pending)
      return this.pending;
    const epoch = this.generation;
    const task = Promise.resolve().then(this.probe).catch(() => null).then((value) => {
      if (this.closed || epoch !== this.generation)
        return null;
      this.current = { value, until: this.now() + (value === null ? this.failureMs : this.successMs) };
      return value;
    }).finally(() => {
      if (this.pending === task)
        this.pending = undefined;
    });
    this.pending = task;
    return task;
  }
  invalidate(value) {
    if (value !== undefined && this.current?.value !== value)
      return;
    this.generation++;
    this.current = undefined;
    this.pending = undefined;
  }
  close() {
    this.closed = true;
    this.invalidate();
  }
}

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

// ../../../shared/terminate-child.ts
function terminateChild(child, graceMs = 450) {
  if (child.exitCode !== null || child.signalCode != null || !child.pid)
    return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const done = () => {
      clearTimeout(timer);
      child.off("exit", done);
      child.off("close", done);
      resolve();
    };
    const signal = (sig) => {
      try {
        if (child.exitCode === null && child.signalCode == null)
          child.kill(sig);
      } catch {}
    };
    child.once("exit", done);
    child.once("close", done);
    timer = setTimeout(() => {
      timer = setTimeout(done, 250);
      signal("SIGKILL");
    }, graceMs);
    signal("SIGTERM");
  });
}

// ../../../shared/json-lines.ts
class JsonLineReader {
  maxBytes;
  parts = [];
  size = 0;
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
  }
  push(chunk, consume) {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(offset, end);
      this.size += part.length;
      if (this.size > this.maxBytes) {
        this.reset();
        return false;
      }
      if (newline < 0) {
        this.parts.push(part);
        return true;
      }
      const line = this.parts.length ? Buffer.concat([...this.parts, part], this.size) : part;
      this.reset();
      if (line.length)
        consume(line.toString("utf8"));
      offset = end + 1;
    }
    return true;
  }
  reset() {
    this.parts = [];
    this.size = 0;
  }
}

// src/ego-bridge.ts
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var VALID_INTERVALS = new Set([42, 66, 125, 333, 250, 400, 800]);
var VALID_QUALITY_PRESETS = new Set(["auto", "standard", "hd", "ultra"]);
var DEFAULT_INTERVAL_MS = 66;
var DEFAULT_QUALITY_PRESET = "auto";
var DEFAULT_ACTIVE_META_POLL_MS = 1000;
var DEFAULT_IDLE_POLL_MS = 1500;
var DEFAULT_SLEEP_AFTER_IDLE_MS = 15000;
var DEFAULT_NO_SUBSCRIBER_STOP_CAST_MS = 2000;
var DESIRED_SPACE_TTL_MS = 15000;
var DEFAULT_STILL_SHARPEN_DELAY_MS = 350;
var DEFAULT_SHARPEN_ECHO_LOCK_MS = 300;
var DEFAULT_HIDDEN_STANDBY_DELAY_MS = 3000;
var DEFAULT_CLIENT_VIEW_TTL_MS = 45000;
var PNG_FALLBACK_MAX_BYTES = Math.round(1.5 * 1024 * 1024);
var PNG_FALLBACK_MAX_MS = 180;
var MAX_PNG_FALLBACK_URLS = 64;
var MAX_FRAME_BYTES = 8 * 1024 * 1024;
var MAX_FRAME_BASE64_CHARS = Math.ceil(MAX_FRAME_BYTES * 4 / 3) + 64;
var MAX_UDS_BUFFER_BYTES = 16 * 1024 * 1024;
var MAX_WORKER_CMD_BUFFER_CHARS = 2 * 1024 * 1024;
var MAX_WORKER_QUEUE = 64;
function canQueueWorkerCommand(count, bufferedBytes, control = false) {
  return count < MAX_WORKER_QUEUE + (control ? 2 : 0) && bufferedBytes < (control ? 512 : 256) * 1024;
}
var MAX_CLIENT_VIEWS = 64;
var MAX_FRAME_TIMESTAMPS = 128;
var PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
var JPEG_SOF_MARKERS = new Set([
  192,
  193,
  194,
  195,
  197,
  198,
  199,
  201,
  202,
  203,
  205,
  206,
  207
]);
function parseImageDimensions(buf) {
  if (buf.byteLength < 4)
    return null;
  if (buf.byteLength >= 24 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    if (buf.subarray(12, 16).toString("ascii") === "IHDR") {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return { format: "png", width, height };
    }
    return { format: "png", width: 0, height: 0 };
  }
  if (buf[0] === 255 && buf[1] === 216) {
    let offset = 2;
    while (offset < buf.byteLength - 1) {
      if (buf[offset] !== 255) {
        offset += 1;
        continue;
      }
      while (offset < buf.byteLength && buf[offset] === 255) {
        offset += 1;
      }
      if (offset >= buf.byteLength)
        break;
      const marker = buf[offset];
      offset += 1;
      if (marker === 217 || marker === 218)
        break;
      if (marker === 0 || marker === 1 || marker >= 208 && marker <= 216) {
        continue;
      }
      if (offset + 2 > buf.byteLength)
        break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.byteLength)
        break;
      if (JPEG_SOF_MARKERS.has(marker) && segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return { format: "jpeg", width, height };
      }
      offset += segLen;
    }
    return { format: "jpeg", width: 0, height: 0 };
  }
  return null;
}
function mapIntervalToEveryNth(intervalMs) {
  if (intervalMs <= 45)
    return 2;
  if (intervalMs <= 80)
    return 4;
  if (intervalMs <= 160)
    return 6;
  if (intervalMs <= 280)
    return 10;
  if (intervalMs <= 360)
    return 12;
  if (intervalMs <= 500)
    return 15;
  return 24;
}
function buildProfileKey(profile) {
  return `${profile.maxWidth}x${profile.maxHeight}:q${profile.quality}:nth${profile.everyNthFrame}:${profile.tier}`;
}
function resolveScreencastProfile(params) {
  if (params.standby) {
    return {
      maxWidth: 1280,
      maxHeight: 800,
      quality: 68,
      everyNthFrame: 30,
      minFrameIntervalMs: 1000,
      tier: "standby"
    };
  }
  const baseNth = mapIntervalToEveryNth(params.intervalMs);
  if (params.pipOnly) {
    return {
      maxWidth: 1280,
      maxHeight: 800,
      quality: 75,
      everyNthFrame: Math.max(2, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: "standard"
    };
  }
  if (params.qualityPreset === "standard") {
    return {
      maxWidth: 1280,
      maxHeight: 800,
      quality: 75,
      everyNthFrame: Math.max(2, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: "standard"
    };
  }
  if (params.qualityPreset === "ultra") {
    return {
      maxWidth: 2560,
      maxHeight: 1600,
      quality: 92,
      everyNthFrame: Math.max(3, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: "ultra"
    };
  }
  if (params.qualityPreset === "hd") {
    return {
      maxWidth: 1920,
      maxHeight: 1200,
      quality: 86,
      everyNthFrame: Math.max(2, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: "hd"
    };
  }
  const hasPhys = params.maxPanePhysicalWidth > 0 || params.maxPanePhysicalHeight > 0;
  if (hasPhys && params.maxPanePhysicalWidth <= 1280 && params.maxPanePhysicalHeight <= 800) {
    return {
      maxWidth: 1280,
      maxHeight: 800,
      quality: 75,
      everyNthFrame: Math.max(2, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: "standard"
    };
  }
  return {
    maxWidth: 1920,
    maxHeight: 1200,
    quality: 86,
    everyNthFrame: Math.max(2, baseNth),
    minFrameIntervalMs: params.intervalMs,
    tier: "hd"
  };
}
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

let castEpoch = 0;
let pumpBusy = false;
let standby = false;
let pumpTimer = null;
let lastFrameAt = 0;

let castState = {
  active: false,
  epoch: 0,
  spaceId: null,
  label: null,
  page: null,
  task: null,
  viewport: { width: 0, height: 0 },
};

function clearPumpTimer() {
  if (pumpTimer) {
    clearTimeout(pumpTimer);
    pumpTimer = null;
  }
}

function schedulePump(delayMs) {
  if (!castState.active || pumpTimer || sock.destroyed) return;
  const ms = Math.max(standby ? 500 : 3, Number(delayMs) || 8);
  pumpTimer = setTimeout(() => {
    pumpTimer = null;
    void pumpFramesStep();
  }, ms);
}

async function stopCast() {
  castEpoch += 1;
  clearPumpTimer();
  const prevPage = castState.active ? castState.page : null;
  castState = {
    active: false,
    epoch: castEpoch,
    spaceId: null,
    label: null,
    page: null,
    task: null,
    viewport: { width: 0, height: 0 },
  };
  if (prevPage) {
    try {
      await prevPage.cdp("Page.stopScreencast", {}, { timeout: 2000 });
    } catch {}
  }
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

function normalizeSpaces(spaces) {
  return spaces.map((s) => ({
    id: s.id,
    name: String(s.name || ""),
    ownership: String(s.ownership || ""),
    profileId: s.profileId ? String(s.profileId) : undefined,
    profileName: s.profileName ? String(s.profileName) : undefined,
    recentTabTitles: Array.isArray(s.recentTabTitles) ? s.recentTabTitles.map(String) : undefined,
    taskId: s.taskId ? String(s.taskId) : undefined,
  }));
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

/** 统一提取 screencast 事件、立即 ACK 全部帧并更新 CSS 视口尺寸 */
async function drainScreencastEvents(page, expectedEpoch) {
  const evts = await page.events();
  if (expectedEpoch !== undefined && (!castState.active || castState.epoch !== expectedEpoch)) {
    return null;
  }
  const rawFrames = [];
  for (const evt of evts) {
    if (evt && evt.method === "Page.screencastFrame" && evt.params && evt.params.data) {
      rawFrames.push(evt.params);
    }
  }
  // 每批最多四个 ACK，共享本轮等待预算，避免每一帧串行等待 1.5 秒。
  const deadline = Date.now() + 1500;
  for (let start = 0; start < rawFrames.length; start += 4) {
    const remaining = Math.max(1, deadline - Date.now());
    await Promise.allSettled(rawFrames.slice(start, start + 4).map(async f =>
      page.cdp("Page.screencastFrameAck", { sessionId: f.sessionId }, { timeout: remaining })
    ));
  }
  if (expectedEpoch !== undefined && (!castState.active || castState.epoch !== expectedEpoch)) {
    return null;
  }
  const latest = rawFrames.length > 0 ? rawFrames[rawFrames.length - 1] : null;
  if (latest && Number(latest.metadata?.deviceWidth) > 0 && Number(latest.metadata?.deviceHeight) > 0) {
    castState.viewport = {
      width: Number(latest.metadata.deviceWidth),
      height: Number(latest.metadata.deviceHeight),
    };
  }
  return latest;
}

/** 单纤程协作互斥推帧泵：仅在无控制命令执行且未重入时拉取并立刻 ACK */
async function pumpFramesStep() {
  if (!castState.active || !castState.page || sock.destroyed) return;
  if (running || pumpBusy) {
    schedulePump(8);
    return;
  }
  pumpBusy = true;
  const epoch = castState.epoch;
  const page = castState.page;
  const spaceId = castState.spaceId;
  const label = castState.label;
  let gotFrame = false;
  try {
    const latest = await drainScreencastEvents(page, epoch);
    if (latest) {
      gotFrame = true;
      lastFrameAt = Date.now();
      // 仅向 UDS 推送最后一帧，并检查背压防止缓冲积压
      if (!sock.destroyed && !sock.writableNeedDrain) {
        emit({
          type: "frame",
          castEpoch: epoch,
          spaceId,
          label,
          format: "jpeg",
          data: String(latest.data),
          width: Number(latest.metadata?.deviceWidth || 0),
          height: Number(latest.metadata?.deviceHeight || 0),
          ts: Date.now(),
        });
      }
    }
  } catch {
    // 单次推流异常由后续周期或宿主慢循环恢复
  } finally {
    pumpBusy = false;
    if (queue.length > 0) {
      void drain();
    }
    if (castState.active && !sock.destroyed) {
      const idleMs = Date.now() - lastFrameAt;
      const nextMs = gotFrame ? 3 : idleMs <= 300 ? 8 : 30;
      schedulePump(nextMs);
    }
  }
}

async function handle(msg) {
  try {
    if (msg.cmd === "poll") {
      const spaces = normalizeSpaces(await listTaskSpaces());
      emit({ id: msg.id, ok: true, spaces });
    } else if (msg.cmd === "pollMeta") {
      const spaces = normalizeSpaces(await listTaskSpaces());
      let tabs;
      let tabsSpaceId;
      if (typeof msg.spaceId === "number") {
        const matched = spaces.find((s) => s.id === msg.spaceId);
        // 安全红线：严禁触碰 ownership === "user" 的用户自有空间
        if (matched && matched.ownership !== "user") {
          try {
            const task =
              castState.spaceId === msg.spaceId && castState.task
                ? castState.task
                : await useTaskSpace(msg.spaceId);
            tabs = normalizeTabs(await task.tabs());
            tabsSpaceId = msg.spaceId;
          } catch {}
        }
      }
      emit({ id: msg.id, ok: true, spaces, tabs, tabsSpaceId });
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
      const maxWidth = Number(msg.maxWidth) > 0 ? Number(msg.maxWidth) : 1920;
      const maxHeight = Number(msg.maxHeight) > 0 ? Number(msg.maxHeight) : 1200;
      const quality = Number(msg.quality) > 0 ? Number(msg.quality) : 86;
      const rawNth = Number(msg.everyNthFrame) > 0 ? Number(msg.everyNthFrame) : 4;
      const minNth = maxWidth >= 2560 ? 3 : 2;
      const everyNth = Math.max(minNth, rawNth);
      await page.cdp("Page.startScreencast", {
        format: "jpeg",
        quality,
        maxWidth,
        maxHeight,
        everyNthFrame: everyNth,
      }, { timeout: 3000 });
      castEpoch += 1;
      lastFrameAt = Date.now();
      standby = Boolean(msg.standby);
      castState = {
        active: true,
        epoch: castEpoch,
        spaceId: msg.spaceId,
        label: target.label,
        page,
        task,
        viewport: { width: 0, height: 0 },
      };
      emit({
        id: msg.id,
        ok: true,
        castEpoch,
        label: target.label,
        title: String(target.title || ""),
        url: String(target.url || ""),
        tabs: normalizeTabs(rawTabs),
      });
      schedulePump(3);
    } else if (msg.cmd === "pollFrames") {
      if (!castState.active || !castState.page || !castState.task) {
        emit({ id: msg.id, ok: false, error: "screencast 未启动" });
        return;
      }
      const latest = await drainScreencastEvents(castState.page);
      const tabs = normalizeTabs(await castState.task.tabs());
      const cur = tabs.find((t) => t.label === castState.label) || tabs.find((t) => t.active) || tabs[0];
      emit({
        id: msg.id,
        ok: true,
        frames: latest
          ? [
              {
                data: String(latest.data),
                format: "jpeg",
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
      const fmt = msg.format === "png" ? "png" : "jpeg";
      const quality = Number(msg.quality) > 0 ? Number(msg.quality) : 86;
      const reuseActive =
        castState.active &&
        castState.spaceId === msg.spaceId &&
        castState.page &&
        (!msg.tabLabel || castState.label === msg.tabLabel);
      let page;
      let targetLabel = castState.label || "";
      let targetTitle = "";
      let targetUrl = "";
      let tabs;
      if (reuseActive) {
        page = castState.page;
        targetLabel = castState.label;
      } else {
        const task = await useTaskSpace(msg.spaceId);
        const rawTabs = await task.tabs();
        const target = pickTab(rawTabs, msg.tabLabel);
        if (!target) {
          emit({ id: msg.id, ok: false, error: "当前任务空间没有可预览的标签页" });
          return;
        }
        page = task.page(target.label);
        targetLabel = target.label;
        targetTitle = String(target.title || "");
        targetUrl = String(target.url || "");
        tabs = normalizeTabs(rawTabs);
      }
      // 不传 optimizeForSpeed，避免 macOS Chromium 后台窗口奇数帧挂起
      const shotParams = fmt === "png" ? { format: "png" } : { format: "jpeg", quality };
      const t0 = Date.now();
      const shot = await page.cdp("Page.captureScreenshot", shotParams, { timeout: 3000 });
      const durationMs = Date.now() - t0;
      emit({
        id: msg.id,
        ok: true,
        data: String(shot.data || ""),
        format: fmt,
        durationMs,
        width: reuseActive ? Number(castState.viewport.width || 0) : 0,
        height: reuseActive ? Number(castState.viewport.height || 0) : 0,
        label: targetLabel,
        title: targetTitle || undefined,
        url: targetUrl || undefined,
        tabs,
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
      let nextUrl = "";
      let nextTitle = "";
      if (msg.op === "back" || msg.op === "forward") {
        const hist = await ctx.page.cdp("Page.getNavigationHistory", {}, { timeout: 2500 });
        const idx = Number(hist?.currentIndex ?? 0);
        const entries = Array.isArray(hist?.entries) ? hist.entries : [];
        const targetEntry = msg.op === "back" ? entries[idx - 1] : entries[idx + 1];
        if (targetEntry && typeof targetEntry.id === "number") {
          await ctx.page.cdp("Page.navigateToHistoryEntry", { entryId: targetEntry.id }, { timeout: 2500 });
          nextUrl = String(targetEntry.url || "");
          nextTitle = String(targetEntry.title || "");
        }
      } else if (msg.op === "reload") {
        // 非阻塞 CDP reload：触发即返回，避免慢页锁死 Worker 队列
        await ctx.page.cdp("Page.reload", {}, { timeout: 2500 });
      } else if (msg.op === "goto" && typeof msg.url === "string" && msg.url.trim()) {
        let targetUrl = msg.url.trim();
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(targetUrl)) {
          targetUrl = "https://" + targetUrl;
        }
        // 非阻塞 CDP navigate：触发即返回，URL/Title 由慢循环异步同步
        await ctx.page.cdp("Page.navigate", { url: targetUrl }, { timeout: 2500 });
        nextUrl = targetUrl;
      } else {
        emit({ id: msg.id, ok: false, error: "无效的导航指令" });
        return;
      }
      emit({ id: msg.id, ok: true, url: nextUrl, title: nextTitle });
    } else if (msg.cmd === "exit") {
      await stopCast();
      emit({ id: msg.id, ok: true });
      sock.end();
    }
  } catch (e) {
    emit({ id: msg.id, ok: false, error: String((e && e.message) || e) });
  }
}

/** 队列入队并对未执行的连续 mouseInput(move / wheel) 原位合并，同时设容量上限防背压堆爆 */
function enqueueCommand(msg) {
  if (msg && msg.cmd === "mouseInput" && (msg.kind === "move" || msg.kind === "wheel")) {
    const prev = queue.length > 0 ? queue[queue.length - 1] : null;
    if (
      prev &&
      prev.cmd === "mouseInput" &&
      prev.kind === msg.kind &&
      prev.spaceId === msg.spaceId &&
      prev.tabLabel === msg.tabLabel
    ) {
      // 立即应答被合并的旧指令，避免宿主 RPC 超时悬挂
      emit({ id: prev.id, ok: true, coalesced: true });
      if (msg.kind === "wheel") {
        msg.deltaX = (Number(prev.deltaX) || 0) + (Number(msg.deltaX) || 0);
        msg.deltaY = (Number(prev.deltaY) || 0) + (Number(msg.deltaY) || 0);
      }
      queue[queue.length - 1] = msg;
      return;
    }
  }
  while (queue.length >= ${MAX_WORKER_QUEUE}) {
    const dropped = queue.shift();
    if (dropped && dropped.id !== undefined) {
      emit({ id: dropped.id, ok: false, error: "worker 指令队列过载，已丢弃旧指令" });
    }
  }
  queue.push(msg);
}

async function drain() {
  if (running || pumpBusy) return;
  running = true;
  try {
    while (queue.length > 0) {
      await handle(queue.shift());
    }
  } finally {
    running = false;
    if (castState.active && !pumpTimer && !sock.destroyed) {
      schedulePump(3);
    }
  }
}

let buf = "";
const done = new Promise((r) => {
  sock.once("close", r);
  sock.once("error", r);
});
sock.on("data", (d) => {
  buf += d.toString();
  if (buf.length > ${MAX_WORKER_CMD_BUFFER_CHARS}) {
    buf = "";
    sock.destroy();
    return;
  }
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      enqueueCommand(JSON.parse(line));
    } catch {}
  }
  void drain();
});
await done;
clearPumpTimer();
await stopCast().catch(() => {});
`;
}
async function createEgoNodeWorkerClient(signal) {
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
  const frameListeners = new Set;
  let stopping = Promise.resolve();
  const cleanup = () => {
    if (closed)
      return;
    closed = true;
    frameListeners.clear();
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
    const child = proc;
    proc = null;
    if (child)
      stopping = terminateChild(child);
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
    const reader = new JsonLineReader(MAX_UDS_BUFFER_BYTES);
    conn.on("data", (chunk) => {
      if (!reader.push(chunk, (line) => {
        if (!line.trim())
          return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.type === "ready") {
          socket = conn;
          readyResolve(conn);
        } else if (msg.type === "frame" && typeof msg.data === "string") {
          if (msg.data.length > MAX_FRAME_BASE64_CHARS) {
            return;
          }
          const frame = {
            castEpoch: typeof msg.castEpoch === "number" ? msg.castEpoch : 0,
            spaceId: typeof msg.spaceId === "number" ? msg.spaceId : -1,
            label: typeof msg.label === "string" ? msg.label : undefined,
            format: msg.format === "png" ? "png" : "jpeg",
            data: msg.data,
            width: typeof msg.width === "number" ? msg.width : 0,
            height: typeof msg.height === "number" ? msg.height : 0,
            ts: typeof msg.ts === "number" ? msg.ts : Date.now()
          };
          for (const listener of frameListeners) {
            try {
              listener(frame);
            } catch {}
          }
        } else if (typeof msg.id === "number" && pending.has(msg.id)) {
          const resolveFn = pending.get(msg.id);
          pending.delete(msg.id);
          resolveFn(msg);
        }
      })) {
        console.error("[ego-browser-preview] UDS 单条消息超限，重置连接");
        conn.destroy();
        cleanup();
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
    server.listen(sockPath, () => {
      server.unref?.();
      res();
    });
  });
  if (signal?.aborted) {
    cleanup();
    throw new Error("浏览器服务已关闭");
  }
  const script = buildWorkerScript(sockPath);
  proc = spawn("ego-browser", ["nodejs", "-e", script], {
    stdio: ["ignore", "ignore", "pipe"]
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
  connectTimer.unref?.();
  const abort = () => {
    cleanup();
    readyReject(new Error("浏览器服务已关闭"));
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await readyPromise;
  } catch (err) {
    cleanup();
    await stopping;
    throw err;
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(connectTimer);
  }
  const send = (payload, timeoutMs = 6000) => {
    if (closed || !socket || socket.destroyed) {
      return Promise.resolve({ ok: false, error: "ego-browser worker 未连接" });
    }
    const control = payload.cmd === "exit" || payload.cmd === "stopScreencast";
    if (!canQueueWorkerCommand(pending.size, socket.writableLength, control) || !control && socket.writableNeedDrain) {
      return Promise.resolve({ ok: false, error: "浏览器指令积压，请稍后重试" });
    }
    return new Promise((resolve) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: `worker 指令超时: ${String(payload.cmd ?? "")}` });
      }, timeoutMs);
      timer.unref?.();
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
    async pollMeta(spaceId) {
      const res = await send({ cmd: "pollMeta", spaceId: spaceId ?? null }, 4000);
      return {
        ok: Boolean(res.ok),
        spaces: Array.isArray(res.spaces) ? res.spaces : undefined,
        tabs: Array.isArray(res.tabs) ? res.tabs : undefined,
        tabsSpaceId: typeof res.tabsSpaceId === "number" ? res.tabsSpaceId : undefined,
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
    async startScreencast(spaceId, tabLabel, intervalMs, options) {
      const res = await send({
        cmd: "startScreencast",
        spaceId,
        tabLabel,
        intervalMs,
        maxWidth: options?.maxWidth,
        maxHeight: options?.maxHeight,
        quality: options?.quality,
        everyNthFrame: options?.everyNthFrame,
        standby: options?.standby
      }, 5000);
      return {
        ok: Boolean(res.ok),
        castEpoch: typeof res.castEpoch === "number" ? res.castEpoch : undefined,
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
    async captureOnce(spaceId, tabLabel, format, quality) {
      const res = await send({ cmd: "captureOnce", spaceId, tabLabel, format, quality }, 5000);
      return {
        ok: Boolean(res.ok),
        data: typeof res.data === "string" ? res.data : undefined,
        format: res.format === "png" ? "png" : "jpeg",
        durationMs: typeof res.durationMs === "number" ? res.durationMs : undefined,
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
      const res = await send({ cmd: "navigate", ...params }, 5000);
      return {
        ok: Boolean(res.ok),
        url: typeof res.url === "string" ? res.url : undefined,
        title: typeof res.title === "string" ? res.title : undefined,
        error: typeof res.error === "string" ? res.error : undefined
      };
    },
    onFrame(listener) {
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
      };
    },
    async close() {
      if (!closed) {
        await send({ cmd: "exit" }, 350).catch(() => {});
        cleanup();
      }
      await stopping;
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
  startup = new AbortController;
  workerFactory;
  focusEgoFn;
  activeMetaPollMs;
  idlePollMs;
  sleepAfterIdleMs;
  noSubscriberStopCastMs;
  stillSharpenDelayMs;
  sharpenEchoLockMs;
  hiddenStandbyDelayMs;
  clientViewTtlMs;
  worker = null;
  workerSupportsPush = false;
  unsubscribeWorkerFrame = null;
  connectingPromise = null;
  loopTimer = null;
  noSubscriberStopTimer = null;
  idleSleepTimer = null;
  idleCastingPaused = false;
  loopInFlight = false;
  destroyed = false;
  subscribers = 0;
  activeSseClientIds = new Set;
  clientViews = new Map;
  allHiddenSince = 0;
  standbyCheckTimer = null;
  pipOpen = false;
  lastDemandTs = 0;
  castSpaceId = null;
  castTabLabel = null;
  activeCastEpoch = 0;
  activeCastProfileKey = "";
  lastAcceptedPushTs = 0;
  pendingTrailingFrame = null;
  trailingFrameTimer = null;
  desiredSpaceName = null;
  desiredSpaceSetTs = 0;
  pinOnDesiredMatch = false;
  manualPinnedSpaceId = null;
  knownAgentSpaceIds = new Set;
  hasPolledOnce = false;
  switchEpoch = 0;
  inputEpoch = 0;
  latestFrameBuffer = null;
  frameTimestamps = [];
  sharpenTimer = null;
  sharpenInFlight = false;
  sharpened = false;
  sharpenLockUntil = 0;
  echoFramesDuringLock = 0;
  pngFallbackUrls = new Set;
  state;
  constructor(options = {}) {
    super();
    this.workerFactory = options.workerFactory ?? (() => createEgoNodeWorkerClient(this.startup.signal));
    this.focusEgoFn = options.focusEgoFn ?? defaultFocusEgoApp;
    this.activeMetaPollMs = options.activeMetaPollMs ?? DEFAULT_ACTIVE_META_POLL_MS;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.sleepAfterIdleMs = options.sleepAfterIdleMs ?? DEFAULT_SLEEP_AFTER_IDLE_MS;
    this.noSubscriberStopCastMs = options.noSubscriberStopCastMs ?? DEFAULT_NO_SUBSCRIBER_STOP_CAST_MS;
    this.stillSharpenDelayMs = options.stillSharpenDelayMs ?? DEFAULT_STILL_SHARPEN_DELAY_MS;
    this.sharpenEchoLockMs = options.sharpenEchoLockMs ?? DEFAULT_SHARPEN_ECHO_LOCK_MS;
    this.hiddenStandbyDelayMs = options.hiddenStandbyDelayMs ?? DEFAULT_HIDDEN_STANDBY_DELAY_MS;
    this.clientViewTtlMs = options.clientViewTtlMs ?? DEFAULT_CLIENT_VIEW_TTL_MS;
    const initInterval = options.defaultIntervalMs ?? DEFAULT_INTERVAL_MS;
    const initQuality = options.defaultQualityPreset ?? DEFAULT_QUALITY_PRESET;
    this.state = {
      status: "idle",
      connected: false,
      paused: false,
      pipOpen: false,
      pipSupported: options.pipSupported ?? process.platform === "darwin",
      intervalMs: VALID_INTERVALS.has(initInterval) ? initInterval : DEFAULT_INTERVAL_MS,
      qualityPreset: VALID_QUALITY_PRESETS.has(initQuality) ? initQuality : DEFAULT_QUALITY_PRESET,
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
      imageWidth: 0,
      imageHeight: 0,
      frameFormat: "jpeg",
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
        imageWidth: this.state.imageWidth,
        imageHeight: this.state.imageHeight,
        format: this.state.frameFormat,
        fps: this.state.fps,
        bytes: this.latestFrameBuffer.byteLength,
        url: this.state.url,
        title: this.state.title
      }
    };
  }
  getEffectiveScreencastProfile(now = Date.now()) {
    this.pruneExpiredClientViews(now);
    const { hasVisiblePane, pipOnly, standby, maxPanePhysicalWidth, maxPanePhysicalHeight } = this.evaluateClientVisibility(now);
    return resolveScreencastProfile({
      qualityPreset: this.state.qualityPreset,
      intervalMs: this.state.intervalMs,
      standby,
      pipOnly: !hasVisiblePane && pipOnly,
      maxPanePhysicalWidth,
      maxPanePhysicalHeight
    });
  }
  setPipOpen(open) {
    const changed = this.pipOpen !== open;
    this.pipOpen = open;
    this.state.pipOpen = open;
    if (open) {
      this.allHiddenSince = 0;
      this.clearStandbyCheckTimer();
      this.clearIdleTimers();
      this.touchDemand();
    } else if (changed && this.subscribers === 0) {
      this.scheduleNoSubscriberIdle();
    }
    if (changed) {
      this.reconcileVisibilityPolicy();
      this.emitState();
    }
  }
  addSubscriber(clientId) {
    this.subscribers += 1;
    this.state.subscriberCount = this.subscribers;
    const cleanId = clientId?.trim();
    if (cleanId) {
      this.activeSseClientIds.add(cleanId);
    }
    this.clearIdleTimers();
    this.touchDemand();
    this.emitState();
  }
  removeSubscriber(clientId) {
    this.subscribers = Math.max(0, this.subscribers - 1);
    this.state.subscriberCount = this.subscribers;
    const cleanId = clientId?.trim();
    if (cleanId) {
      this.activeSseClientIds.delete(cleanId);
      this.removeClientView(cleanId);
    }
    if (this.subscribers === 0 && !this.pipOpen) {
      this.scheduleNoSubscriberIdle();
    }
    this.emitState();
  }
  clearIdleTimers() {
    if (this.noSubscriberStopTimer) {
      clearTimeout(this.noSubscriberStopTimer);
      this.noSubscriberStopTimer = null;
    }
    if (this.idleSleepTimer) {
      clearTimeout(this.idleSleepTimer);
      this.idleSleepTimer = null;
    }
  }
  scheduleNoSubscriberIdle() {
    if (this.destroyed || this.subscribers > 0 || this.pipOpen)
      return;
    if (!this.noSubscriberStopTimer) {
      this.noSubscriberStopTimer = setTimeout(() => {
        this.noSubscriberStopTimer = null;
        if (this.destroyed || this.subscribers > 0 || this.pipOpen)
          return;
        this.idleCastingPaused = true;
        this.stopActiveScreencast().catch(() => {});
        this.state.fps = 0;
        this.emitState();
      }, Math.max(50, this.noSubscriberStopCastMs));
      this.noSubscriberStopTimer.unref?.();
    }
    if (!this.idleSleepTimer) {
      this.idleSleepTimer = setTimeout(() => {
        this.idleSleepTimer = null;
        if (this.destroyed || this.subscribers > 0 || this.pipOpen)
          return;
        if (!this.hasActiveDemand()) {
          this.enterIdleSleep();
        } else {
          const remain = Math.max(100, this.sleepAfterIdleMs - (Date.now() - this.lastDemandTs) + 50);
          this.idleSleepTimer = setTimeout(() => {
            this.idleSleepTimer = null;
            if (!this.destroyed && !this.hasActiveDemand()) {
              this.enterIdleSleep();
            }
          }, remain);
          this.idleSleepTimer.unref?.();
        }
      }, Math.max(100, this.sleepAfterIdleMs + 50));
      this.idleSleepTimer.unref?.();
    }
  }
  async enterIdleSleep() {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.clearIdleTimers();
    this.idleCastingPaused = false;
    this.latestFrameBuffer = null;
    this.frameTimestamps = [];
    this.state.fps = 0;
    this.pruneExpiredClientViews();
    await this.releaseWorker();
  }
  reportClientView(view) {
    const clientId = view.clientId?.trim();
    if (!clientId)
      return;
    const surface = view.surface === "pip" ? "pip" : "pane";
    const physicalWidth = typeof view.physicalWidth === "number" && Number.isFinite(view.physicalWidth) && view.physicalWidth > 0 ? Math.round(view.physicalWidth) : undefined;
    const physicalHeight = typeof view.physicalHeight === "number" && Number.isFinite(view.physicalHeight) && view.physicalHeight > 0 ? Math.round(view.physicalHeight) : undefined;
    if (!this.clientViews.has(clientId) && this.clientViews.size >= MAX_CLIENT_VIEWS) {
      this.pruneExpiredClientViews();
      while (this.clientViews.size >= MAX_CLIENT_VIEWS) {
        const oldestKey = this.clientViews.keys().next().value;
        if (oldestKey === undefined)
          break;
        this.clientViews.delete(oldestKey);
      }
    }
    this.clientViews.set(clientId, {
      clientId,
      surface,
      visible: Boolean(view.visible),
      physicalWidth,
      physicalHeight,
      updatedAt: Date.now()
    });
    if (view.visible) {
      this.touchDemand();
    }
    this.reconcileVisibilityPolicy();
  }
  removeClientView(clientId) {
    const cleanId = clientId?.trim();
    if (!cleanId)
      return;
    this.activeSseClientIds.delete(cleanId);
    if (this.clientViews.delete(cleanId)) {
      this.reconcileVisibilityPolicy();
    }
  }
  setQualityPreset(preset) {
    if (!VALID_QUALITY_PRESETS.has(preset))
      return;
    if (this.state.qualityPreset === preset)
      return;
    this.state.qualityPreset = preset;
    this.resetSharpenState();
    this.syncCastProfileIfNeeded();
    this.emitState();
  }
  touchDemand() {
    this.idleCastingPaused = false;
    this.lastDemandTs = Date.now();
    this.ensureLoop();
  }
  pruneExpiredClientViews(now = Date.now()) {
    let removed = false;
    for (const [id, rec] of this.clientViews) {
      if (this.activeSseClientIds.has(id))
        continue;
      if (now - rec.updatedAt > this.clientViewTtlMs) {
        this.clientViews.delete(id);
        removed = true;
      }
    }
    return removed;
  }
  evaluateClientVisibility(now = Date.now()) {
    const records = [...this.clientViews.values()];
    const visiblePanes = records.filter((r) => r.surface === "pane" && r.visible);
    const visiblePips = records.filter((r) => r.surface === "pip" && r.visible);
    if (visiblePanes.length > 0) {
      let maxW = 0;
      let maxH = 0;
      for (const p of visiblePanes) {
        if ((p.physicalWidth ?? 0) > maxW)
          maxW = p.physicalWidth ?? 0;
        if ((p.physicalHeight ?? 0) > maxH)
          maxH = p.physicalHeight ?? 0;
      }
      return {
        hasVisiblePane: true,
        pipOnly: false,
        standby: false,
        allHiddenPending: false,
        maxPanePhysicalWidth: maxW,
        maxPanePhysicalHeight: maxH
      };
    }
    if (records.length === 0) {
      const pipOnly = this.pipOpen && this.subscribers === 0;
      return {
        hasVisiblePane: !pipOnly,
        pipOnly,
        standby: false,
        allHiddenPending: false,
        maxPanePhysicalWidth: 0,
        maxPanePhysicalHeight: 0
      };
    }
    if (visiblePips.length > 0 || this.pipOpen) {
      return {
        hasVisiblePane: false,
        pipOnly: true,
        standby: false,
        allHiddenPending: false,
        maxPanePhysicalWidth: 0,
        maxPanePhysicalHeight: 0
      };
    }
    const elapsed = this.allHiddenSince > 0 ? now - this.allHiddenSince : 0;
    const standby = this.allHiddenSince > 0 && elapsed >= this.hiddenStandbyDelayMs;
    return {
      hasVisiblePane: false,
      pipOnly: false,
      standby,
      allHiddenPending: !standby,
      maxPanePhysicalWidth: 0,
      maxPanePhysicalHeight: 0
    };
  }
  clearStandbyCheckTimer() {
    if (this.standbyCheckTimer) {
      clearTimeout(this.standbyCheckTimer);
      this.standbyCheckTimer = null;
    }
  }
  reconcileVisibilityPolicy() {
    const now = Date.now();
    this.pruneExpiredClientViews(now);
    const vis = this.evaluateClientVisibility(now);
    if (vis.allHiddenPending) {
      if (this.allHiddenSince === 0) {
        this.allHiddenSince = now;
      }
      const remaining = Math.max(16, this.hiddenStandbyDelayMs - (now - this.allHiddenSince));
      if (!this.standbyCheckTimer && !this.destroyed) {
        this.standbyCheckTimer = setTimeout(() => {
          this.standbyCheckTimer = null;
          this.reconcileVisibilityPolicy();
        }, remaining);
        this.standbyCheckTimer.unref?.();
      }
      this.cancelSharpenTimer();
      return;
    }
    if (!vis.standby) {
      this.allHiddenSince = 0;
      this.clearStandbyCheckTimer();
    } else {
      this.clearStandbyCheckTimer();
      this.cancelSharpenTimer();
    }
    if (!vis.hasVisiblePane) {
      this.cancelSharpenTimer();
    } else if (this.castSpaceId !== null && this.state.status === "working" && !this.sharpened) {
      this.scheduleStillSharpen();
    }
    this.syncCastProfileIfNeeded();
  }
  syncCastProfileIfNeeded() {
    if (this.castSpaceId === null || this.state.paused || this.state.status !== "working")
      return;
    const nextKey = buildProfileKey(this.getEffectiveScreencastProfile());
    if (nextKey !== this.activeCastProfileKey) {
      this.nudgeNextFrame(16);
    }
  }
  resetSpaceViewState() {
    this.state.selectedTabLabel = "";
    this.state.tabs = [];
    this.state.url = "";
    this.state.title = "";
    this.latestFrameBuffer = null;
    this.state.frameWidth = 0;
    this.state.frameHeight = 0;
    this.state.imageWidth = 0;
    this.state.imageHeight = 0;
    this.state.frameFormat = "jpeg";
    this.frameTimestamps = [];
    this.state.fps = 0;
    this.castSpaceId = null;
    this.castTabLabel = null;
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = "";
    this.lastAcceptedPushTs = 0;
    this.clearTrailingFrame();
    this.resetSharpenState();
  }
  clearTrailingFrame() {
    this.pendingTrailingFrame = null;
    if (this.trailingFrameTimer) {
      clearTimeout(this.trailingFrameTimer);
      this.trailingFrameTimer = null;
    }
  }
  cancelSharpenTimer() {
    if (this.sharpenTimer) {
      clearTimeout(this.sharpenTimer);
      this.sharpenTimer = null;
    }
  }
  clearSharpenLock() {
    this.sharpened = false;
    this.sharpenLockUntil = 0;
    this.echoFramesDuringLock = 0;
  }
  resetSharpenState() {
    this.cancelSharpenTimer();
    this.clearSharpenLock();
  }
  markUserInteraction() {
    this.inputEpoch += 1;
    this.clearSharpenLock();
    this.cancelSharpenTimer();
  }
  canScheduleStillSharpen() {
    if (this.destroyed || this.state.paused || this.state.status !== "working")
      return false;
    if (this.castSpaceId === null || !this.worker)
      return false;
    if (this.state.qualityPreset === "standard")
      return false;
    const vis = this.evaluateClientVisibility();
    if (!vis.hasVisiblePane || vis.standby)
      return false;
    return true;
  }
  scheduleStillSharpen() {
    this.cancelSharpenTimer();
    if (!this.canScheduleStillSharpen())
      return;
    this.sharpenTimer = setTimeout(() => {
      this.sharpenTimer = null;
      this.performStillSharpen();
    }, this.stillSharpenDelayMs);
    this.sharpenTimer.unref?.();
  }
  rememberPngFallbackUrl(url) {
    const key = url.trim();
    if (!key)
      return;
    if (this.pngFallbackUrls.size >= MAX_PNG_FALLBACK_URLS && !this.pngFallbackUrls.has(key)) {
      const oldest = this.pngFallbackUrls.values().next().value;
      if (oldest !== undefined)
        this.pngFallbackUrls.delete(oldest);
    }
    this.pngFallbackUrls.add(key);
  }
  async performStillSharpen() {
    if (this.sharpenInFlight || !this.canScheduleStillSharpen())
      return;
    const worker = this.worker;
    const spaceId = this.castSpaceId;
    if (!worker || spaceId === null)
      return;
    const tabLabel = this.castTabLabel || this.state.selectedTabLabel || undefined;
    const snapSwitchEpoch = this.switchEpoch;
    const snapCastEpoch = this.activeCastEpoch;
    const snapFrameSeq = this.state.frameSeq;
    const snapInputEpoch = this.inputEpoch;
    const targetUrl = this.state.url.trim() || `space:${spaceId}:${tabLabel ?? ""}`;
    const isStillValid = () => !this.destroyed && this.worker === worker && this.state.status === "working" && !this.state.paused && this.state.activeSpaceId === spaceId && this.castSpaceId === spaceId && this.switchEpoch === snapSwitchEpoch && this.activeCastEpoch === snapCastEpoch && this.state.frameSeq === snapFrameSeq && this.inputEpoch === snapInputEpoch && this.canScheduleStillSharpen();
    const useJpegFallback = Boolean(targetUrl && this.pngFallbackUrls.has(targetUrl));
    const reqFormat = useJpegFallback ? "jpeg" : "png";
    const reqQuality = useJpegFallback ? 94 : undefined;
    this.sharpenInFlight = true;
    try {
      const startTs = Date.now();
      let shot = await worker.captureOnce(spaceId, tabLabel, reqFormat, reqQuality);
      if (!isStillValid() || !shot.ok || !shot.data)
        return;
      const elapsedMs = shot.durationMs ?? Date.now() - startTs;
      if (reqFormat === "png" && shot.data.length > 4 * Math.ceil(PNG_FALLBACK_MAX_BYTES / 3)) {
        this.rememberPngFallbackUrl(targetUrl);
        const jpeg = await worker.captureOnce(spaceId, tabLabel, "jpeg", 94);
        if (!isStillValid() || !jpeg.ok || !jpeg.data)
          return;
        shot = { ...jpeg, format: "jpeg" };
      } else if (reqFormat === "png" && elapsedMs > PNG_FALLBACK_MAX_MS) {
        this.rememberPngFallbackUrl(targetUrl);
      }
      if (!shot.data || shot.data.length > MAX_FRAME_BASE64_CHARS)
        return;
      const buf = Buffer.from(shot.data, "base64");
      if (!buf.byteLength || buf.byteLength > MAX_FRAME_BYTES)
        return;
      const effectiveFormat = shot.format ?? reqFormat;
      this.clearTrailingFrame();
      this.acceptFrameBuffer(buf, shot.width ?? 0, shot.height ?? 0, Date.now(), effectiveFormat, true);
      this.sharpened = true;
      this.sharpenLockUntil = Date.now() + this.sharpenEchoLockMs;
      this.echoFramesDuringLock = 0;
      this.emitState();
    } catch {} finally {
      this.sharpenInFlight = false;
    }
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
    return `${this.state.status}|${this.state.activeSpaceId}|${this.state.activeSpaceOwnership}|${this.state.followMode}|${this.state.intervalMs}|${this.state.qualityPreset}|${spacesSig}`;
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
    this.nudgeNextFrame(16);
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
    this.nudgeNextFrame(16);
  }
  setPaused(paused) {
    if (this.state.paused === paused)
      return;
    this.state.paused = paused;
    if (paused) {
      this.state.status = this.state.activeSpaceId !== null ? "paused" : "idle";
      this.clearTrailingFrame();
      this.resetSharpenState();
      this.stopActiveScreencast().catch(() => {});
    } else {
      this.touchDemand();
      this.nudgeNextFrame(16);
    }
    this.emitState();
  }
  setIntervalMs(intervalMs) {
    const next = VALID_INTERVALS.has(intervalMs) ? intervalMs : DEFAULT_INTERVAL_MS;
    if (this.state.intervalMs === next)
      return;
    this.state.intervalMs = next;
    this.syncCastProfileIfNeeded();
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
    this.nudgeNextFrame(16);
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
    this.nudgeNextFrame(16);
  }
  selectTab(tabLabel) {
    const clean = tabLabel.trim();
    if (!clean || this.state.selectedTabLabel === clean)
      return;
    this.state.selectedTabLabel = clean;
    this.castTabLabel = null;
    this.activeCastEpoch = 0;
    this.clearTrailingFrame();
    this.resetSharpenState();
    this.touchDemand();
    this.emitState();
    this.nudgeNextFrame(16);
  }
  async captureNow() {
    this.touchDemand();
    const worker = await this.ensureWorker();
    if (!worker)
      return false;
    await this.pollSpacesAndMeta(worker);
    const space = this.getSelectedAgentSpace();
    if (!space)
      return false;
    const profile = this.getEffectiveScreencastProfile();
    const shot = await worker.captureOnce(space.id, this.state.selectedTabLabel || undefined, "jpeg", profile.quality);
    if (!shot.ok || !shot.data) {
      this.state.lastError = shot.error ?? "抓帧失败";
      this.emitState();
      return false;
    }
    this.applyTabsAndMeta(shot.tabs, shot.label, shot.title, shot.url);
    this.acceptFrameBase64(shot.data, shot.width ?? 0, shot.height ?? 0, Date.now(), shot.format ?? "jpeg", false);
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
    this.clearTrailingFrame();
    this.resetSharpenState();
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = "";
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
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = "";
    this.resetSharpenState();
    this.emitState();
    this.nudgeNextFrame(16);
    return { ok: true };
  }
  nudgeNextFrame(delayMs = 30) {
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
    }, Math.max(16, delayMs));
    this.loopTimer.unref?.();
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
    this.markUserInteraction();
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
    if (!this.workerSupportsPush) {
      this.nudgeNextFrame(30);
    }
    return { ok: true };
  }
  async sendKeyInput(params) {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok)
      return guard;
    const worker = await this.ensureWorker();
    if (!worker)
      return { ok: false, error: "无法连接 ego-browser" };
    this.markUserInteraction();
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
    if (!this.workerSupportsPush) {
      this.nudgeNextFrame(30);
    }
    return { ok: true };
  }
  async navigatePage(params) {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok)
      return guard;
    const worker = await this.ensureWorker();
    if (!worker)
      return { ok: false, error: "无法连接 ego-browser" };
    this.markUserInteraction();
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
    this.nudgeNextFrame(120);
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
      await this.pollSpacesAndMeta(worker);
    }
    return this.getState();
  }
  async destroy() {
    this.destroyed = true;
    this.startup.abort();
    this.clearTrailingFrame();
    this.resetSharpenState();
    this.clearStandbyCheckTimer();
    this.clearIdleTimers();
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.latestFrameBuffer = null;
    this.frameTimestamps = [];
    this.clientViews.clear();
    this.activeSseClientIds.clear();
    this.pngFallbackUrls.clear();
    this.knownAgentSpaceIds.clear();
    await Promise.all([this.releaseWorker(), this.connectingPromise, ...this.releasing]);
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
    }, 16);
    this.loopTimer.unref?.();
  }
  scheduleNext(delayMs) {
    if (this.destroyed || this.loopTimer)
      return;
    if (!this.hasActiveDemand()) {
      this.enterIdleSleep();
      return;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      this.tick();
    }, Math.max(16, delayMs));
    this.loopTimer.unref?.();
  }
  isPushedFrameValid(frame) {
    if (this.destroyed || this.state.paused || this.state.status !== "working")
      return false;
    if (this.castSpaceId === null || frame.spaceId !== this.castSpaceId)
      return false;
    if (this.state.activeSpaceId !== frame.spaceId)
      return false;
    if (this.activeCastEpoch > 0 && frame.castEpoch !== this.activeCastEpoch)
      return false;
    if (this.castTabLabel && frame.label && frame.label !== this.castTabLabel)
      return false;
    return true;
  }
  handlePushedFrame(frame) {
    if (!this.isPushedFrameValid(frame))
      return;
    const now = Date.now();
    if (this.sharpened) {
      if (now < this.sharpenLockUntil) {
        this.echoFramesDuringLock += 1;
        if (this.echoFramesDuringLock < 2) {
          return;
        }
      }
      this.clearSharpenLock();
    }
    const profile = this.getEffectiveScreencastProfile(now);
    const tolerance = profile.minFrameIntervalMs >= 500 ? 20 : 4;
    const gateMs = Math.max(0, profile.minFrameIntervalMs - tolerance);
    const elapsed = this.lastAcceptedPushTs > 0 ? now - this.lastAcceptedPushTs : gateMs;
    if (elapsed < gateMs) {
      this.pendingTrailingFrame = frame;
      if (!this.trailingFrameTimer) {
        this.trailingFrameTimer = setTimeout(() => {
          this.trailingFrameTimer = null;
          const trailing = this.pendingTrailingFrame;
          this.pendingTrailingFrame = null;
          if (!trailing || !this.isPushedFrameValid(trailing))
            return;
          if (this.sharpened)
            return;
          this.lastAcceptedPushTs = Date.now();
          this.acceptFrameBase64(trailing.data, trailing.width, trailing.height, trailing.ts || this.lastAcceptedPushTs, trailing.format ?? "jpeg", false);
        }, Math.max(1, gateMs - elapsed));
        this.trailingFrameTimer.unref?.();
      }
      return;
    }
    this.clearTrailingFrame();
    this.lastAcceptedPushTs = now;
    this.acceptFrameBase64(frame.data, frame.width, frame.height, frame.ts || now, frame.format ?? "jpeg", false);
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
        if (typeof w.onFrame === "function") {
          this.workerSupportsPush = true;
          this.unsubscribeWorkerFrame = w.onFrame((frame) => {
            this.handlePushedFrame(frame);
          });
        } else {
          this.workerSupportsPush = false;
        }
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
  releasing = new Set;
  async releaseWorker() {
    const w = this.worker;
    this.worker = null;
    this.workerSupportsPush = false;
    this.unsubscribeWorkerFrame?.();
    this.unsubscribeWorkerFrame = null;
    this.castSpaceId = null;
    this.castTabLabel = null;
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = "";
    this.clearTrailingFrame();
    this.resetSharpenState();
    if (w) {
      const closing = w.close().catch(() => {});
      this.releasing.add(closing);
      try {
        await closing;
      } finally {
        this.releasing.delete(closing);
      }
    }
    if (!this.worker && this.state.connected) {
      this.state.connected = false;
      this.emitState();
    }
  }
  async stopActiveScreencast() {
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = "";
    this.clearTrailingFrame();
    this.resetSharpenState();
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
  async pollSpacesAndMeta(worker) {
    const res = typeof worker.pollMeta === "function" ? await worker.pollMeta(this.state.activeSpaceId) : await worker.poll();
    if (!res.ok || !res.spaces) {
      this.state.lastError = res.error ?? "读取任务空间列表失败";
      await this.releaseWorker();
      return false;
    }
    const prevKey = this.buildStateSignature();
    this.state.spaces = res.spaces;
    const tracked = this.selectTrackedSpace(res.spaces);
    let metaChanged = false;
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
      const metaRes = res;
      if (!spaceChanged && Array.isArray(metaRes.tabs) && metaRes.tabsSpaceId === tracked.id) {
        const cur = this.state.selectedTabLabel && metaRes.tabs.find((t) => t.label === this.state.selectedTabLabel) || metaRes.tabs.find((t) => t.active) || metaRes.tabs[0];
        metaChanged = this.applyTabsAndMeta(metaRes.tabs, cur?.label, cur?.title ?? "", cur?.url ?? "");
      }
    }
    const nextKey = this.buildStateSignature();
    if (prevKey !== nextKey || metaChanged || this.state.lastError) {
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
  acceptFrameBase64(base64, cssWidth, cssHeight, ts, fallbackFormat = "jpeg", isStillSharpen = false) {
    if (!base64 || base64.length > MAX_FRAME_BASE64_CHARS) {
      if (base64 && base64.length > MAX_FRAME_BASE64_CHARS) {
        console.error(`[ego-browser-preview] 丢弃超限异常帧 (base64Length=${base64.length})`);
      }
      return;
    }
    const buffer = Buffer.from(base64, "base64");
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_FRAME_BYTES)
      return;
    this.acceptFrameBuffer(buffer, cssWidth, cssHeight, ts, fallbackFormat, isStillSharpen);
  }
  acceptFrameBuffer(buffer, cssWidth, cssHeight, ts, fallbackFormat, isStillSharpen) {
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_FRAME_BYTES) {
      if (buffer.byteLength > MAX_FRAME_BYTES) {
        console.error(`[ego-browser-preview] 丢弃超限帧缓存 (${buffer.byteLength} bytes)`);
      }
      return;
    }
    const parsed = parseImageDimensions(buffer);
    const format = parsed?.format ?? fallbackFormat;
    const prevFormat = this.state.frameFormat;
    const prevImageW = this.state.imageWidth;
    const prevImageH = this.state.imageHeight;
    this.latestFrameBuffer = buffer;
    this.state.frameSeq += 1;
    this.state.frameTs = ts;
    this.state.frameFormat = format;
    if (cssWidth > 0)
      this.state.frameWidth = cssWidth;
    if (cssHeight > 0)
      this.state.frameHeight = cssHeight;
    if (parsed && parsed.width > 0 && parsed.height > 0) {
      this.state.imageWidth = parsed.width;
      this.state.imageHeight = parsed.height;
    }
    if (!isStillSharpen) {
      this.frameTimestamps.push(ts);
      const cutoff = ts - 3000;
      while (this.frameTimestamps.length > 0 && (this.frameTimestamps[0] < cutoff || this.frameTimestamps.length > MAX_FRAME_TIMESTAMPS)) {
        this.frameTimestamps.shift();
      }
      this.state.fps = Number((this.frameTimestamps.length / 3).toFixed(1));
      this.scheduleStillSharpen();
    }
    this.emit("frame", {
      seq: this.state.frameSeq,
      ts,
      width: this.state.frameWidth,
      height: this.state.frameHeight,
      imageWidth: this.state.imageWidth,
      imageHeight: this.state.imageHeight,
      format: this.state.frameFormat,
      fps: this.state.fps,
      bytes: buffer.byteLength,
      url: this.state.url,
      title: this.state.title
    });
    if (!isStillSharpen && (prevFormat !== this.state.frameFormat || prevImageW !== this.state.imageWidth || prevImageH !== this.state.imageHeight)) {
      this.emitState();
    }
  }
  applySingleCaptureResult(shot, seqGuard) {
    if (!shot.ok || !shot.data)
      return false;
    this.applyTabsAndMeta(shot.tabs, shot.label, shot.title, shot.url);
    if (seqGuard === undefined || this.state.frameSeq === seqGuard) {
      this.acceptFrameBase64(shot.data, shot.width ?? 0, shot.height ?? 0, Date.now(), shot.format ?? "jpeg", false);
    }
    this.emitState();
    return true;
  }
  async tick() {
    if (this.destroyed || !this.hasActiveDemand()) {
      await this.enterIdleSleep();
      return;
    }
    if (this.idleCastingPaused && this.subscribers === 0 && !this.pipOpen) {
      const remainMs = Math.max(100, this.sleepAfterIdleMs - (Date.now() - this.lastDemandTs) + 50);
      this.scheduleNext(Math.min(this.idlePollMs, remainMs));
      return;
    }
    this.loopInFlight = true;
    let nextDelay = this.idlePollMs;
    try {
      this.pruneExpiredClientViews();
      const worker = await this.ensureWorker();
      if (!worker) {
        nextDelay = 2000;
        return;
      }
      const pollOk = await this.pollSpacesAndMeta(worker);
      if (!pollOk) {
        nextDelay = this.idlePollMs;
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
      const profile = this.getEffectiveScreencastProfile();
      const profileKey = buildProfileKey(profile);
      nextDelay = this.workerSupportsPush ? this.activeMetaPollMs : this.state.intervalMs;
      const needStartCast = this.castSpaceId !== targetSpaceId || Boolean(this.state.selectedTabLabel) && this.castTabLabel !== this.state.selectedTabLabel || this.activeCastProfileKey !== profileKey;
      if (needStartCast) {
        this.clearTrailingFrame();
        this.resetSharpenState();
        const started = await worker.startScreencast(targetSpaceId, this.state.selectedTabLabel || undefined, this.state.intervalMs, {
          maxWidth: profile.maxWidth,
          maxHeight: profile.maxHeight,
          quality: profile.quality,
          everyNthFrame: profile.everyNthFrame,
          standby: profile.tier === "standby"
        });
        if (isStale()) {
          nextDelay = 16;
          return;
        }
        if (started.ok) {
          const hadFrameBefore = this.latestFrameBuffer !== null && this.castSpaceId === targetSpaceId;
          this.castSpaceId = targetSpaceId;
          this.castTabLabel = started.label ?? null;
          this.activeCastEpoch = started.castEpoch ?? this.activeCastEpoch + 1;
          this.activeCastProfileKey = profileKey;
          this.lastAcceptedPushTs = 0;
          this.applyTabsAndMeta(started.tabs, started.label, started.title, started.url);
          this.emitState();
          if (this.workerSupportsPush) {
            if (!hadFrameBefore) {
              const seqBeforeFirstShot = this.state.frameSeq;
              const once = await worker.captureOnce(targetSpaceId, started.label, "jpeg", profile.quality);
              if (isStale()) {
                nextDelay = 16;
                return;
              }
              this.applySingleCaptureResult(once, seqBeforeFirstShot);
            } else {
              this.scheduleStillSharpen();
            }
            return;
          }
          const polled2 = await worker.pollFrames();
          if (isStale()) {
            nextDelay = 16;
            return;
          }
          if (polled2.ok && polled2.frames && polled2.frames.length > 0) {
            const f = polled2.frames[polled2.frames.length - 1];
            this.acceptFrameBase64(f.data, f.width, f.height, f.ts, f.format ?? "jpeg", false);
          } else {
            const once = await worker.captureOnce(targetSpaceId, started.label, "jpeg", profile.quality);
            if (isStale()) {
              nextDelay = 16;
              return;
            }
            this.applySingleCaptureResult(once);
          }
          return;
        }
        const fallback = await worker.captureOnce(targetSpaceId, this.state.selectedTabLabel || undefined, "jpeg", profile.quality);
        if (isStale()) {
          nextDelay = 16;
          return;
        }
        if (!this.applySingleCaptureResult(fallback)) {
          this.state.lastError = fallback.error ?? started.error ?? "抓帧失败";
          this.emitState();
        }
        return;
      }
      if (this.workerSupportsPush) {
        return;
      }
      const polled = await worker.pollFrames();
      if (isStale()) {
        nextDelay = 16;
        return;
      }
      if (!polled.ok) {
        this.castSpaceId = null;
        this.castTabLabel = null;
        this.activeCastEpoch = 0;
        this.activeCastProfileKey = "";
        this.state.lastError = polled.error ?? "拉取画面流失败";
        this.emitState();
        return;
      }
      const metaChanged = this.applyTabsAndMeta(polled.tabs, polled.label, polled.title, polled.url);
      if (polled.frames && polled.frames.length > 0) {
        const latest = polled.frames[polled.frames.length - 1];
        this.acceptFrameBase64(latest.data, latest.width, latest.height, latest.ts, latest.format ?? "jpeg", false);
      }
      if (metaChanged) {
        this.emitState();
      }
    } catch (err) {
      this.state.lastError = err instanceof Error ? err.message : String(err);
      this.emitState();
      nextDelay = this.idlePollMs;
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
import { promisify as promisify2 } from "node:util";
import { execFile as execFile2, spawn as spawn2 } from "node:child_process";
import { chmodSync, existsSync as existsSync2, mkdirSync } from "node:fs";
import { dirname, join as join2 } from "node:path";
import { fileURLToPath } from "node:url";

class PipWindowManager {
  dataDir;
  stateFilePath;
  helperBinaryPath;
  spawnFn;
  onStatusChange;
  controller = new AbortController;
  preparing;
  generation = 0;
  stopping = new Set;
  async shutdown() {
    this.controller.abort();
    this.close();
    await Promise.allSettled([...this.stopping, this.preparing]);
  }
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
  async resolveHelperBinary() {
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
    await promisify2(execFile2)("swiftc", ["-O", swiftSource, "-framework", "Cocoa", "-framework", "WebKit", "-o", compiledPath], { signal: this.controller.signal, timeout: 60000 });
    chmodSync(compiledPath, 493);
    return compiledPath;
  }
  async open(url) {
    const generation = this.generation;
    if (this.controller.signal.aborted)
      return { ok: false, error: "浮窗服务已关闭", open: false };
    if (!this.isSupported()) {
      this.lastOpenError = "当前系统暂不支持原生置顶浮窗（仅支持 macOS）";
      return { ok: false, error: this.lastOpenError, open: false };
    }
    if (this.isOpen()) {
      return { ok: true, open: true };
    }
    try {
      const binPath = await (this.preparing ??= this.resolveHelperBinary().finally(() => {
        this.preparing = undefined;
      }));
      if (generation !== this.generation)
        return { ok: false, error: "浮窗打开已取消", open: false };
      if (this.isOpen())
        return { ok: true, open: true };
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
    this.generation++;
    const child = this.proc;
    this.proc = null;
    if (child && child.exitCode === null) {
      const task = terminateChild(child);
      this.stopping.add(task);
      task.finally(() => this.stopping.delete(task));
      this.onStatusChange?.(false);
    }
    return { ok: true, open: false };
  }
  action(cmd, url) {
    if (cmd === "open")
      return this.open(url);
    return cmd === "close" ? this.close() : this.toggle(url);
  }
  async toggle(url) {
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
      front.removeAttribute("src");
      back.removeAttribute("src");
    }
  };
}

// src/preview-http.ts
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer as createServer2 } from "node:http";

// ../../../shared/collections.ts
var encoded = new WeakMap;

// ../../../shared/lifecycle-guard.ts
var DEFAULT_PARENT_CHECK_INTERVAL_MS = 1500;
var DEFAULT_FORCE_EXIT_TIMEOUT_MS = 2500;
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err?.code;
    return code === "EPERM";
  }
}
function readEnvPositiveInt(key, fallback) {
  const raw = process.env[key]?.trim();
  if (!raw)
    return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
var startupParent = process.ppid;
function closeHttpServerGracefully(server, options = {}) {
  const timeoutMs = options.timeoutMs ?? 1500;
  return new Promise((resolvePromise) => {
    let settled = false;
    let forceTimer = null;
    let hardResolveTimer = null;
    const done = () => {
      if (settled)
        return;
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
    } catch {}
    if (options.forceImmediately) {
      try {
        server.closeAllConnections?.();
      } catch {}
      hardResolveTimer = setTimeout(done, 200);
      hardResolveTimer.unref?.();
      return;
    }
    forceTimer = setTimeout(() => {
      forceTimer = null;
      try {
        server.closeAllConnections?.();
      } catch {}
      hardResolveTimer = setTimeout(done, 250);
      hardResolveTimer.unref?.();
    }, Math.max(50, timeoutMs));
    forceTimer.unref?.();
  });
}
function removeEventListenerCompat(emitter, event, listener) {
  if (typeof emitter.off === "function") {
    emitter.off(event, listener);
  } else if (typeof emitter.removeListener === "function") {
    emitter.removeListener(event, listener);
  }
}
function installProcessLifecycleGuard(options) {
  const {
    name,
    onShutdown,
    transport,
    watchStdio = true,
    watchParent = true
  } = options;
  const checkIntervalMs = options.parentCheckIntervalMs ?? readEnvPositiveInt("AGY_PARENT_CHECK_INTERVAL_MS", DEFAULT_PARENT_CHECK_INTERVAL_MS);
  const forceExitTimeoutMs = options.forceExitTimeoutMs ?? readEnvPositiveInt("AGY_FORCE_EXIT_TIMEOUT_MS", DEFAULT_FORCE_EXIT_TIMEOUT_MS);
  const exitFn = options.exitFn ?? ((code) => process.exit(code));
  const getPpid = options.getPpid ?? (() => process.ppid);
  const checkAlive = options.isPidAlive ?? isProcessAlive;
  const stdinObj = options.stdin ?? process.stdin;
  const stdoutObj = options.stdout ?? process.stdout;
  const allowInitParent = options.allowInitParent ?? (process.env.AGY_ALLOW_PID1_PARENT === "1" || process.platform !== "darwin");
  const initialPpid = options.getPpid ? getPpid() : startupParent;
  let shuttingDown = false;
  let disposed = false;
  let parentTimer = null;
  let forceExitTimer = null;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const signalHandlers = new Map;
  const onStdinEnd = () => triggerShutdown("stdin:end");
  const onStdinClose = () => triggerShutdown("stdin:close");
  const onStdoutError = (err) => {
    const code = err?.code;
    if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED") {
      triggerShutdown(`stdout:${code.toLowerCase()}`);
    }
  };
  let restoreTransportOnClose = null;
  const detachAllListeners = (final = true) => {
    if (parentTimer) {
      clearInterval(parentTimer);
      parentTimer = null;
    }
    if (final)
      for (const [sig, handler] of signalHandlers) {
        process.off(sig, handler);
      }
    if (final)
      signalHandlers.clear();
    if (watchStdio) {
      removeEventListenerCompat(stdinObj, "end", onStdinEnd);
      removeEventListenerCompat(stdinObj, "close", onStdinClose);
      if (final)
        removeEventListenerCompat(stdoutObj, "error", onStdoutError);
    }
    if (restoreTransportOnClose) {
      restoreTransportOnClose();
      restoreTransportOnClose = null;
    }
  };
  const triggerShutdown = (reason) => {
    if (shuttingDown || disposed)
      return;
    shuttingDown = true;
    detachAllListeners(false);
    console.error(`${name} 触发优雅退出 (${reason})，正在清理资源...`);
    const finish = () => {
      if (disposed)
        return;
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
    Promise.resolve().then(() => onShutdown(reason)).catch((err) => {
      console.error(`${name} 优雅退出清理异常:`, err);
    }).finally(() => {
      if (forceExitTimer) {
        clearTimeout(forceExitTimer);
        forceExitTimer = null;
      }
      finish();
    });
  };
  for (const sig of signals) {
    const handler = () => triggerShutdown(`signal:${sig}`);
    signalHandlers.set(sig, handler);
    process.on(sig, handler);
  }
  if (watchStdio) {
    stdinObj.once("end", onStdinEnd);
    stdinObj.once("close", onStdinClose);
    stdoutObj.on("error", onStdoutError);
    if (transport) {
      const prevOnClose = transport.onclose;
      const wrappedOnClose = () => {
        try {
          prevOnClose?.();
        } finally {
          triggerShutdown("transport:onclose");
        }
      };
      transport.onclose = wrappedOnClose;
      restoreTransportOnClose = () => {
        if (transport.onclose === wrappedOnClose) {
          transport.onclose = prevOnClose;
        }
      };
    }
    if (stdinObj.readableEnded || stdinObj.destroyed) {
      queueMicrotask(() => triggerShutdown("stdin:already-closed"));
    }
  }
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
    if (disposed)
      return;
    disposed = true;
    detachAllListeners();
    if (forceExitTimer) {
      clearTimeout(forceExitTimer);
      forceExitTimer = null;
    }
  };
}

// src/preview-http.ts
var MAX_SSE_CLIENTS = 8;
var MAX_SSE_BACKPRESSURE_BYTES = 512 * 1024;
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
  res.setHeader("Access-Control-Expose-Headers", "X-Frame-Seq, X-Frame-Ts, X-Frame-Width, X-Frame-Height, X-Frame-Format, X-Image-Width, X-Image-Height");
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
    background: #3b82f6;
    box-shadow: 0 0 0 0 rgba(59, 130, 246, 0.7);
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

  const CLIENT_ID = 'pip-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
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
  let lastFrameLoadAt = 0;
  let pendingFrameSeq = 0;
  let frameGateTimer = null;
  let resizeReportTimer = null;

  function clearFrameGate() {
    pendingFrameSeq = 0;
    if (frameGateTimer) {
      clearTimeout(frameGateTimer);
      frameGateTimer = null;
    }
  }

  // 客户端侧帧率门控：compact 封顶 12 FPS (>=85ms)，expanded 封顶 15 FPS (>=66ms)，并保留尾帧补偿
  function schedulePipFrameLoad(seq) {
    if (!hasSpace || !seq) return;
    const minInterval = expanded ? 66 : 85;
    const now = Date.now();
    const elapsed = now - lastFrameLoadAt;
    if (elapsed >= minInterval) {
      clearFrameGate();
      lastFrameLoadAt = now;
      frames.load(seq);
      return;
    }
    if (seq > pendingFrameSeq) pendingFrameSeq = seq;
    if (!frameGateTimer) {
      frameGateTimer = setTimeout(() => {
        frameGateTimer = null;
        const nextSeq = pendingFrameSeq;
        pendingFrameSeq = 0;
        if (hasSpace && nextSeq) {
          lastFrameLoadAt = Date.now();
          frames.load(nextSeq);
        }
      }, Math.max(1, minInterval - elapsed));
    }
  }

  function reportPipView(visibleOverride, keepalive) {
    const visible = typeof visibleOverride === 'boolean' ? visibleOverride : !document.hidden;
    const dpr = window.devicePixelRatio || 1;
    const box = stage.getBoundingClientRect();
    const physicalWidth = Math.round((box.width || window.innerWidth || 0) * dpr);
    const physicalHeight = Math.round((box.height || window.innerHeight || 0) * dpr);
    sendAction({
      action: 'reportClientView',
      clientId: CLIENT_ID,
      surface: 'pip',
      visible,
      physicalWidth,
      physicalHeight,
    }, Boolean(keepalive));
  }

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
      clearFrameGate();
      lastFrameLoadAt = 0;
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
    if (!hasSpace) {
      clearFrameGate();
      lastFrameLoadAt = 0;
      frames.reset();
    }
    const hasFrame = hasSpace && frames.ready;
    emptyState.style.display = hasFrame ? 'none' : 'block';
    if (st.status === 'working' && st.fps > 0) {
      fpsPill.textContent = st.fps.toFixed(1) + ' FPS';
      fpsPill.classList.add('show');
    } else {
      fpsPill.classList.remove('show');
    }
    if (hasSpace && st.frameSeq > 0) schedulePipFrameLoad(st.frameSeq);
  }

  async function sendAction(payload, keepalive) {
    await fetch('/api/action?token=' + encodeURIComponent(TOKEN), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ego-Token': TOKEN },
      body: JSON.stringify(payload),
      keepalive: Boolean(keepalive),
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
    setTimeout(() => reportPipView(), 320);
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

  // 上报 PiP 可见性与物理渲染尺寸
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      if (resizeReportTimer) clearTimeout(resizeReportTimer);
      resizeReportTimer = setTimeout(() => {
        resizeReportTimer = null;
        reportPipView();
      }, 300);
    });
    ro.observe(stage);
  }
  document.addEventListener('visibilitychange', () => reportPipView());
  window.addEventListener('beforeunload', () => reportPipView(false, true));

  // 启动 SSE 实时订阅（附 clientId 便于断开时服务端立即清理记录）
  const es = new EventSource(
    '/api/events?token=' + encodeURIComponent(TOKEN) + '&clientId=' + encodeURIComponent(CLIENT_ID)
  );
  es.addEventListener('open', () => reportPipView());
  es.addEventListener('state', (ev) => {
    try { applyState(JSON.parse(ev.data)); } catch {}
  });
  es.addEventListener('frame', (ev) => {
    try {
      const f = JSON.parse(ev.data);
      if (f && typeof f.fps === 'number' && f.fps > 0) {
        fpsPill.textContent = f.fps.toFixed(1) + ' FPS';
        fpsPill.classList.add('show');
      }
      if (hasSpace && f && f.seq) schedulePipFrameLoad(f.seq);
    } catch {}
  });
  reportPipView();
})();
</script>
</body>
</html>`;
}
async function startPreviewHttpServer(options) {
  const token = options.token?.trim() || randomBytes(18).toString("hex");
  const { bridge, onPipAction } = options;
  const sseClients = new Map;
  let origin = "";
  let pipUrl = "";
  const dropSseClient = (res, destroySocket = false) => {
    const cleanup = sseClients.get(res);
    cleanup?.();
    try {
      if (destroySocket) {
        res.destroy();
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } catch {}
  };
  const broadcastEvent = (event, data) => {
    if (sseClients.size === 0)
      return;
    const line = `event: ${event}
data: ${JSON.stringify(data)}

`;
    for (const res of Array.from(sseClients.keys())) {
      if (res.destroyed || res.writableEnded || res.writableNeedDrain || res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
        dropSseClient(res, true);
        continue;
      }
      try {
        res.write(line);
      } catch {
        dropSseClient(res, true);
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
      case "setQuality":
        if (payload.quality === "auto" || payload.quality === "standard" || payload.quality === "hd" || payload.quality === "ultra") {
          bridge.setQualityPreset(payload.quality);
        }
        return { ok: true, state: bridge.getState() };
      case "reportClientView":
        if (typeof payload.clientId === "string" && payload.clientId.trim()) {
          bridge.reportClientView({
            clientId: payload.clientId.trim(),
            surface: payload.surface === "pip" ? "pip" : "pane",
            visible: Boolean(payload.visible),
            physicalWidth: typeof payload.physicalWidth === "number" ? payload.physicalWidth : undefined,
            physicalHeight: typeof payload.physicalHeight === "number" ? payload.physicalHeight : undefined
          });
        }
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
        const res = await onPipAction("open", pipUrl);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "closePip": {
        const res = await onPipAction("close", pipUrl);
        return { ok: res.ok, error: res.error, state: bridge.getState() };
      }
      case "togglePip": {
        const res = await onPipAction("toggle", pipUrl);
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
      if (req.method === "GET" && reqUrl.pathname === "/api/ping") {
        sendJson(res, 200, { ok: true });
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
          "Content-Type": latest.meta.format === "png" ? "image/png" : "image/jpeg",
          "Content-Length": String(latest.buffer.byteLength),
          "Cache-Control": "no-store",
          "X-Frame-Seq": String(latest.meta.seq),
          "X-Frame-Ts": String(latest.meta.ts),
          "X-Frame-Width": String(latest.meta.width),
          "X-Frame-Height": String(latest.meta.height),
          "X-Frame-Format": latest.meta.format,
          "X-Image-Width": String(latest.meta.imageWidth),
          "X-Image-Height": String(latest.meta.imageHeight)
        });
        res.end(latest.buffer);
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/events") {
        const clientId = reqUrl.searchParams.get("clientId")?.trim() || undefined;
        while (sseClients.size >= MAX_SSE_CLIENTS) {
          const oldest = sseClients.keys().next().value;
          if (!oldest)
            break;
          dropSseClient(oldest, true);
        }
        applyCorsHeaders(res);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive"
        });
        res.flushHeaders?.();
        let cleaned = false;
        let heartbeat = null;
        const cleanupClient = () => {
          if (cleaned)
            return;
          cleaned = true;
          if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = null;
          }
          if (sseClients.delete(res)) {
            bridge.removeSubscriber(clientId);
          }
        };
        sseClients.set(res, cleanupClient);
        bridge.addSubscriber(clientId);
        try {
          res.write(`event: state
data: ${JSON.stringify(bridge.getState())}

`);
        } catch {
          dropSseClient(res, true);
          return;
        }
        heartbeat = setInterval(() => {
          if (res.destroyed || res.writableEnded || res.writableNeedDrain || res.writableLength > MAX_SSE_BACKPRESSURE_BYTES) {
            dropSseClient(res, true);
            return;
          }
          try {
            res.write(`: ping

`);
          } catch {
            dropSseClient(res, true);
          }
        }, 15000);
        heartbeat.unref?.();
        req.once("close", cleanupClient);
        res.once("close", cleanupClient);
        res.once("finish", cleanupClient);
        res.once("error", cleanupClient);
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
      for (const res of Array.from(sseClients.keys())) {
        dropSseClient(res, true);
      }
      sseClients.clear();
      await closeHttpServerGracefully(server, { timeoutMs: 1500 });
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
      path: `/api/ping?token=${encodeURIComponent(token)}`,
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
  let closed = false;
  const probe = new UpstreamProbe(() => probeMcpUpstream(runtimeFilePath), 5000, Math.min(watchIntervalMs, 1000));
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
      probe.get().then((live) => {
        if (!closed && live) {
          reconcileUpstream(live);
        }
      });
    }, watchIntervalMs);
    fallbackWatchTimer.unref?.();
  };
  const ensureUpstream = async () => {
    const live = await probe.get();
    if (closed)
      throw new Error("预览服务已停止");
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
        onPipAction: pip.action.bind(pip)
      });
      if (closed) {
        await Promise.allSettled([http.close(), bridge.destroy(), pip.shutdown()]);
        throw new Error("预览服务已停止");
      }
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
      res.once("error", removeSse);
    }
    proxyHttp(req, res, {
      hostname: SIDECAR_HOST,
      port: upstream.port,
      method: req.method,
      path: upstreamUrl.pathname + upstreamUrl.search,
      headers
    }, isSse ? 35000 : 30000, () => probe.invalidate(upstream));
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
        if (closed || res.destroyed || req.aborted)
          return;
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
      closed = true;
      probe.close();
      const drain = closeHttpServerGracefully(server);
      stopFallbackWatcher();
      await fallbackInitPromise?.catch(() => {});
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
        await Promise.allSettled([old.pip.shutdown(), old.http.close(), old.bridge.destroy()]);
      }
      await drain;
    }
  };
}
var isDirectEntry = typeof process.argv[1] === "string" && process.argv[1] !== "" && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirectEntry) {
  startEgoUiSidecarServer().then((handle) => {
    installProcessLifecycleGuard({
      name: "[ego-ui-sidecar]",
      watchStdio: false,
      watchParent: true,
      onShutdown: () => handle.close()
    });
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
