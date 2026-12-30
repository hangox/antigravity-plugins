import { terminateChild } from '../../../../shared/terminate-child.ts';
import { JsonLineReader } from '../../../../shared/json-lines.ts';
/**
 * ego-browser 监控与实时抓帧桥接器
 * - 通过本地 Unix Domain Socket 连接常驻 `ego-browser nodejs` worker 子进程，避免冷启动与 stdin 提前 EOF
 * - 快慢解耦：Worker 内单纤程协作互斥 `framePump` 自适应推流（3ms / 8ms / 30ms）并立即 ACK，宿主慢循环（1000ms / 1500ms）仅通过 `pollMeta` 同步空间与标签元数据
 * - Retina 画质自适应与多端可见性仲裁：支持 auto / standard / hd / ultra 四档、物理像素分桶、PiP 独立降级与全隐藏 3s 待机
 * - 静帧锐化：页面连续静止 350ms 后保持 screencast 保活并发补抓原生 Retina PNG（带过期丢弃、大图/慢页降级 JPEG q=94 与 300ms 回声锁）
 * - 严格安全红线：
 *   1. 绝不对 ownership === "user" 的用户空间调用 claimTaskSpace() 或读取其标签页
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
export type QualityPreset = 'auto' | 'standard' | 'hd' | 'ultra';
export type FrameFormat = 'jpeg' | 'png';
export type ClientSurface = 'pane' | 'pip';

export interface ClientViewReport {
  clientId: string;
  surface: ClientSurface;
  visible: boolean;
  physicalWidth?: number;
  physicalHeight?: number;
}

export interface ScreencastStartOptions {
  maxWidth?: number;
  maxHeight?: number;
  quality?: number;
  everyNthFrame?: number;
  standby?: boolean;
}

export interface ScreencastProfile {
  maxWidth: number;
  maxHeight: number;
  quality: number;
  everyNthFrame: number;
  minFrameIntervalMs: number;
  tier: 'standby' | 'standard' | 'hd' | 'ultra';
}

export interface WorkerPushedFrame {
  castEpoch: number;
  spaceId: number;
  label?: string;
  format?: FrameFormat;
  data: string;
  width: number;
  height: number;
  ts: number;
}

export interface EgoMonitorState {
  status: EgoMonitorStatus;
  connected: boolean;
  paused: boolean;
  pipOpen: boolean;
  pipSupported: boolean;
  intervalMs: number;
  qualityPreset: QualityPreset;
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
  imageWidth: number;
  imageHeight: number;
  frameFormat: FrameFormat;
  fps: number;
  lastError: string;
  subscriberCount: number;
}

export interface EgoFrameMeta {
  seq: number;
  ts: number;
  width: number;
  height: number;
  imageWidth: number;
  imageHeight: number;
  format: FrameFormat;
  fps: number;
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
  pollMeta?(
    spaceId?: number | null
  ): Promise<{
    ok: boolean;
    spaces?: EgoSpaceInfo[];
    tabs?: EgoTabInfo[];
    tabsSpaceId?: number;
    error?: string;
  }>;
  getTabs(spaceId: number): Promise<{ ok: boolean; tabs?: EgoTabInfo[]; error?: string }>;
  startScreencast(
    spaceId: number,
    tabLabel: string | undefined,
    intervalMs: number,
    options?: ScreencastStartOptions
  ): Promise<{
    ok: boolean;
    castEpoch?: number;
    label?: string;
    title?: string;
    url?: string;
    tabs?: EgoTabInfo[];
    error?: string;
  }>;
  pollFrames(): Promise<{
    ok: boolean;
    frames?: Array<{
      data: string;
      width: number;
      height: number;
      ts: number;
      format?: FrameFormat;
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
    tabLabel: string | undefined,
    format?: FrameFormat,
    quality?: number
  ): Promise<{
    ok: boolean;
    data?: string;
    format?: FrameFormat;
    durationMs?: number;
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
  mouseInput(
    params: Required<Pick<MouseInputParams, 'spaceId' | 'kind' | 'xRatio' | 'yRatio'>> &
      Omit<MouseInputParams, 'spaceId' | 'kind' | 'xRatio' | 'yRatio'>
  ): Promise<{ ok: boolean; error?: string }>;
  keyInput(
    params: Required<Pick<KeyInputParams, 'spaceId'>> & Omit<KeyInputParams, 'spaceId'>
  ): Promise<{ ok: boolean; error?: string }>;
  navigate(
    params: Required<Pick<NavigateParams, 'spaceId' | 'op'>> & Omit<NavigateParams, 'spaceId' | 'op'>
  ): Promise<{ ok: boolean; url?: string; title?: string; error?: string }>;
  onFrame?(listener: (frame: WorkerPushedFrame) => void): () => void;
  close(): Promise<void>;
}

export interface EgoBridgeOptions {
  defaultIntervalMs?: number;
  defaultQualityPreset?: QualityPreset;
  activeMetaPollMs?: number;
  idlePollMs?: number;
  sleepAfterIdleMs?: number;
  noSubscriberStopCastMs?: number;
  stillSharpenDelayMs?: number;
  sharpenEchoLockMs?: number;
  hiddenStandbyDelayMs?: number;
  clientViewTtlMs?: number;
  workerFactory?: () => Promise<WorkerClient>;
  focusEgoFn?: () => Promise<void>;
  pipSupported?: boolean;
}

export const VALID_INTERVALS = new Set([42, 66, 125, 333, 250, 400, 800]);
export const VALID_QUALITY_PRESETS = new Set<QualityPreset>(['auto', 'standard', 'hd', 'ultra']);
export const DEFAULT_INTERVAL_MS = 66;
export const DEFAULT_QUALITY_PRESET: QualityPreset = 'auto';
const DEFAULT_ACTIVE_META_POLL_MS = 1000;
const DEFAULT_IDLE_POLL_MS = 1500;
const DEFAULT_SLEEP_AFTER_IDLE_MS = 15_000;
const DEFAULT_NO_SUBSCRIBER_STOP_CAST_MS = 2_000;
const DESIRED_SPACE_TTL_MS = 15_000;
const DEFAULT_STILL_SHARPEN_DELAY_MS = 350;
const DEFAULT_SHARPEN_ECHO_LOCK_MS = 300;
const DEFAULT_HIDDEN_STANDBY_DELAY_MS = 3000;
const DEFAULT_CLIENT_VIEW_TTL_MS = 45_000;
const PNG_FALLBACK_MAX_BYTES = Math.round(1.5 * 1024 * 1024);
const PNG_FALLBACK_MAX_MS = 180;
const MAX_PNG_FALLBACK_URLS = 64;
/** 内存安全上限：防超大异常帧、损坏 UDS 流或无限缓存导致 RSS 涨至 GiB 级 */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_FRAME_BASE64_CHARS = Math.ceil((MAX_FRAME_BYTES * 4) / 3) + 64;
const MAX_UDS_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_WORKER_CMD_BUFFER_CHARS = 2 * 1024 * 1024;
const MAX_WORKER_QUEUE = 64;
export function canQueueWorkerCommand(count: number, bufferedBytes: number, control = false): boolean {
  return count < MAX_WORKER_QUEUE + (control ? 2 : 0) && bufferedBytes < (control ? 512 : 256) * 1024;
}
const MAX_CLIENT_VIEWS = 64;
const MAX_FRAME_TIMESTAMPS = 128;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/** 解析 PNG IHDR 或 JPEG SOF 头部字节，获取真实物理像素尺寸与格式（不污染 CSS 视口尺寸） */
export function parseImageDimensions(
  buf: Buffer
): { format: FrameFormat; width: number; height: number } | null {
  if (buf.byteLength < 4) return null;

  // PNG: 8 字节魔数 + 4 字节长度 + "IHDR" + 4 字节宽 + 4 字节高
  if (buf.byteLength >= 24 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    if (buf.subarray(12, 16).toString('ascii') === 'IHDR') {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return { format: 'png', width, height };
    }
    return { format: 'png', width: 0, height: 0 };
  }

  // JPEG: SOI (FF D8) 后顺序扫描段头直至 SOF0..SOF15
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset < buf.byteLength - 1) {
      // 跳过段前填充的 0xFF
      if (buf[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < buf.byteLength && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.byteLength) break;
      const marker = buf[offset];
      offset += 1;

      // 无段长的独立标记（SOI/EOI/RST0..7/TEM）或到达扫描数据 SOS
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        continue;
      }
      if (offset + 2 > buf.byteLength) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.byteLength) break;

      if (JPEG_SOF_MARKERS.has(marker) && segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return { format: 'jpeg', width, height };
      }
      offset += segLen;
    }
    return { format: 'jpeg', width: 0, height: 0 };
  }

  return null;
}

/** 根据目标帧间隔映射 CDP everyNthFrame（红线：严禁返回 1 跑 60 FPS） */
export function mapIntervalToEveryNth(intervalMs: number): number {
  if (intervalMs <= 45) return 2; // 42ms -> 24 FPS
  if (intervalMs <= 80) return 4; // 66ms -> 15 FPS（默认）
  if (intervalMs <= 160) return 6; // 125ms -> 8 FPS
  if (intervalMs <= 280) return 10; // 250ms 兼容旧档
  if (intervalMs <= 360) return 12; // 333ms -> 3 FPS
  if (intervalMs <= 500) return 15; // 400ms 兼容旧档
  return 24; // 800ms 兼容旧档
}

/** 构造 Screencast 配置档签名，用于判断是否需要重建推流 */
function buildProfileKey(profile: ScreencastProfile): string {
  return `${profile.maxWidth}x${profile.maxHeight}:q${profile.quality}:nth${profile.everyNthFrame}:${profile.tier}`;
}

/** 按画质档位、物理像素分桶与可见性计算有效 Screencast 参数 */
export function resolveScreencastProfile(params: {
  qualityPreset: QualityPreset;
  intervalMs: number;
  standby: boolean;
  pipOnly: boolean;
  maxPanePhysicalWidth: number;
  maxPanePhysicalHeight: number;
}): ScreencastProfile {
  if (params.standby) {
    return {
      maxWidth: 1280,
      maxHeight: 800,
      quality: 68,
      everyNthFrame: 30,
      minFrameIntervalMs: 1000,
      tier: 'standby',
    };
  }

  const baseNth = mapIntervalToEveryNth(params.intervalMs);

  // 仅 PiP 可见时强制降为 1280×800 q=75，降低后台渲染与编码负载
  if (params.pipOnly) {
    return {
      maxWidth: 1280,
      maxHeight: 800,
      quality: 75,
      everyNthFrame: Math.max(2, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: 'standard',
    };
  }

  if (params.qualityPreset === 'standard') {
    return {
      maxWidth: 1280,
      maxHeight: 800,
      quality: 75,
      everyNthFrame: Math.max(2, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: 'standard',
    };
  }

  if (params.qualityPreset === 'ultra') {
    // 红线：2560 超清档强制 everyNthFrame >= 3，防止 Browser libjpeg 吃满单核
    return {
      maxWidth: 2560,
      maxHeight: 1600,
      quality: 92,
      everyNthFrame: Math.max(3, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: 'ultra',
    };
  }

  if (params.qualityPreset === 'hd') {
    return {
      maxWidth: 1920,
      maxHeight: 1200,
      quality: 86,
      everyNthFrame: Math.max(2, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: 'hd',
    };
  }

  // auto 档：有物理像素上报且落在 <= 1280×800 桶内时走标准档，其余动时上限 1920×1200 q=86
  const hasPhys = params.maxPanePhysicalWidth > 0 || params.maxPanePhysicalHeight > 0;
  if (hasPhys && params.maxPanePhysicalWidth <= 1280 && params.maxPanePhysicalHeight <= 800) {
    return {
      maxWidth: 1280,
      maxHeight: 800,
      quality: 75,
      everyNthFrame: Math.max(2, baseNth),
      minFrameIntervalMs: params.intervalMs,
      tier: 'standard',
    };
  }

  return {
    maxWidth: 1920,
    maxHeight: 1200,
    quality: 86,
    everyNthFrame: Math.max(2, baseNth),
    minFrameIntervalMs: params.intervalMs,
    tier: 'hd',
  };
}

/** 注入 ego-browser nodejs 的常驻 worker 脚本（通过 Unix Socket 接收指令并自适应推送帧） */
export function buildWorkerScript(sockPath: string): string {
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

/** 创建基于 Unix Socket + ego-browser nodejs 的常驻 WorkerClient */
export async function createEgoNodeWorkerClient(signal?: AbortSignal): Promise<WorkerClient> {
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
  const frameListeners = new Set<(frame: WorkerPushedFrame) => void>();

  let stopping = Promise.resolve();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    frameListeners.clear();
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
    const child = proc;
    proc = null;
    if (child) stopping = terminateChild(child);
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
    const reader = new JsonLineReader(MAX_UDS_BUFFER_BYTES);
    conn.on('data', (chunk: Buffer) => {
      if (!reader.push(chunk, line => {
        if (!line.trim()) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'ready') {
          socket = conn;
          readyResolve(conn);
        } else if (msg.type === 'frame' && typeof msg.data === 'string') {
          if (msg.data.length > MAX_FRAME_BASE64_CHARS) {
            return;
          }
          const frame: WorkerPushedFrame = {
            castEpoch: typeof msg.castEpoch === 'number' ? msg.castEpoch : 0,
            spaceId: typeof msg.spaceId === 'number' ? msg.spaceId : -1,
            label: typeof msg.label === 'string' ? msg.label : undefined,
            format: msg.format === 'png' ? 'png' : 'jpeg',
            data: msg.data,
            width: typeof msg.width === 'number' ? msg.width : 0,
            height: typeof msg.height === 'number' ? msg.height : 0,
            ts: typeof msg.ts === 'number' ? msg.ts : Date.now(),
          };
          for (const listener of frameListeners) {
            try {
              listener(frame);
            } catch {
              // 忽略单监听器异常
            }
          }
        } else if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const resolveFn = pending.get(msg.id)!;
          pending.delete(msg.id);
          resolveFn(msg);
        }
      })) {
        console.error('[ego-browser-preview] UDS 单条消息超限，重置连接');
        conn.destroy();
        cleanup();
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
    server!.listen(sockPath, () => {
      server!.unref?.();
      res();
    });
  });

  if (signal?.aborted) {
    cleanup();
    throw new Error('浏览器服务已关闭');
  }
  const script = buildWorkerScript(sockPath);
  // 注意：stdout 必须设为 ignore，避免无人读取导致 pipe 缓冲区满后阻塞 worker 或内存积压
  proc = spawn('ego-browser', ['nodejs', '-e', script], {
    stdio: ['ignore', 'ignore', 'pipe'],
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
  connectTimer.unref?.();

  const abort = () => {
    cleanup();
    readyReject(new Error('浏览器服务已关闭'));
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await readyPromise;
  } catch (err) {
    cleanup();
    await stopping;
    throw err;
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(connectTimer);
  }

  const send = (
    payload: Record<string, unknown>,
    timeoutMs = 6000
  ): Promise<Record<string, unknown>> => {
    if (closed || !socket || socket.destroyed) {
      return Promise.resolve({ ok: false, error: 'ego-browser worker 未连接' });
    }
    const control = payload.cmd === 'exit' || payload.cmd === 'stopScreencast';
    if (!canQueueWorkerCommand(pending.size, socket.writableLength, control) || (!control && socket.writableNeedDrain)) {
      return Promise.resolve({ ok: false, error: '浏览器指令积压，请稍后重试' });
    }
    return new Promise((resolve) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: `worker 指令超时: ${String(payload.cmd ?? '')}` });
      }, timeoutMs);
      timer.unref?.();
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
    async pollMeta(spaceId) {
      const res = await send({ cmd: 'pollMeta', spaceId: spaceId ?? null }, 4000);
      return {
        ok: Boolean(res.ok),
        spaces: Array.isArray(res.spaces) ? (res.spaces as EgoSpaceInfo[]) : undefined,
        tabs: Array.isArray(res.tabs) ? (res.tabs as EgoTabInfo[]) : undefined,
        tabsSpaceId: typeof res.tabsSpaceId === 'number' ? res.tabsSpaceId : undefined,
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
    async startScreencast(spaceId, tabLabel, intervalMs, options) {
      const res = await send(
        {
          cmd: 'startScreencast',
          spaceId,
          tabLabel,
          intervalMs,
          maxWidth: options?.maxWidth,
          maxHeight: options?.maxHeight,
          quality: options?.quality,
          everyNthFrame: options?.everyNthFrame,
          standby: options?.standby,
        },
        5000
      );
      return {
        ok: Boolean(res.ok),
        castEpoch: typeof res.castEpoch === 'number' ? res.castEpoch : undefined,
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
          ? (res.frames as Array<{
              data: string;
              width: number;
              height: number;
              ts: number;
              format?: FrameFormat;
            }>)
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
    async captureOnce(spaceId, tabLabel, format, quality) {
      const res = await send({ cmd: 'captureOnce', spaceId, tabLabel, format, quality }, 5000);
      return {
        ok: Boolean(res.ok),
        data: typeof res.data === 'string' ? res.data : undefined,
        format: res.format === 'png' ? 'png' : 'jpeg',
        durationMs: typeof res.durationMs === 'number' ? res.durationMs : undefined,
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
      const res = await send({ cmd: 'navigate', ...params }, 5000);
      return {
        ok: Boolean(res.ok),
        url: typeof res.url === 'string' ? res.url : undefined,
        title: typeof res.title === 'string' ? res.title : undefined,
        error: typeof res.error === 'string' ? res.error : undefined,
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
        await send({ cmd: 'exit' }, 350).catch(() => {});
        cleanup();
      }
      await stopping;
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

interface ClientViewRecord extends ClientViewReport {
  updatedAt: number;
}

/**
 * EgoBridge 事件：
 * - state: (state: EgoMonitorState)
 * - frame: (meta: EgoFrameMeta)
 */
export class EgoBridge extends EventEmitter {
  private readonly startup = new AbortController();
  private readonly workerFactory: () => Promise<WorkerClient>;
  private readonly focusEgoFn: () => Promise<void>;
  private readonly activeMetaPollMs: number;
  private readonly idlePollMs: number;
  private readonly sleepAfterIdleMs: number;
  private readonly noSubscriberStopCastMs: number;
  private readonly stillSharpenDelayMs: number;
  private readonly sharpenEchoLockMs: number;
  private readonly hiddenStandbyDelayMs: number;
  private readonly clientViewTtlMs: number;

  private worker: WorkerClient | null = null;
  private workerSupportsPush = false;
  private unsubscribeWorkerFrame: (() => void) | null = null;
  private connectingPromise: Promise<WorkerClient | null> | null = null;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private noSubscriberStopTimer: ReturnType<typeof setTimeout> | null = null;
  private idleSleepTimer: ReturnType<typeof setTimeout> | null = null;
  private idleCastingPaused = false;
  private loopInFlight = false;
  private destroyed = false;

  private subscribers = 0;
  private activeSseClientIds = new Set<string>();
  private clientViews = new Map<string, ClientViewRecord>();
  private allHiddenSince = 0;
  private standbyCheckTimer: ReturnType<typeof setTimeout> | null = null;

  private pipOpen = false;
  private lastDemandTs = 0;
  private castSpaceId: number | null = null;
  private castTabLabel: string | null = null;
  private activeCastEpoch = 0;
  private activeCastProfileKey = '';
  private lastAcceptedPushTs = 0;
  private pendingTrailingFrame: WorkerPushedFrame | null = null;
  private trailingFrameTimer: ReturnType<typeof setTimeout> | null = null;

  private desiredSpaceName: string | null = null;
  private desiredSpaceSetTs = 0;
  private pinOnDesiredMatch = false;
  private manualPinnedSpaceId: number | null = null;
  private knownAgentSpaceIds = new Set<number>();
  private hasPolledOnce = false;
  private switchEpoch = 0;
  private inputEpoch = 0;

  private latestFrameBuffer: Buffer | null = null;
  private frameTimestamps: number[] = [];

  // Step 3 静帧 PNG 补抓与 300ms 回声锁状态
  private sharpenTimer: ReturnType<typeof setTimeout> | null = null;
  private sharpenInFlight = false;
  private sharpened = false;
  private sharpenLockUntil = 0;
  private echoFramesDuringLock = 0;
  private pngFallbackUrls = new Set<string>();

  private state: EgoMonitorState;

  constructor(options: EgoBridgeOptions = {}) {
    super();
    this.workerFactory = options.workerFactory ?? (() => createEgoNodeWorkerClient(this.startup.signal));
    this.focusEgoFn = options.focusEgoFn ?? defaultFocusEgoApp;
    this.activeMetaPollMs = options.activeMetaPollMs ?? DEFAULT_ACTIVE_META_POLL_MS;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.sleepAfterIdleMs = options.sleepAfterIdleMs ?? DEFAULT_SLEEP_AFTER_IDLE_MS;
    this.noSubscriberStopCastMs =
      options.noSubscriberStopCastMs ?? DEFAULT_NO_SUBSCRIBER_STOP_CAST_MS;
    this.stillSharpenDelayMs = options.stillSharpenDelayMs ?? DEFAULT_STILL_SHARPEN_DELAY_MS;
    this.sharpenEchoLockMs = options.sharpenEchoLockMs ?? DEFAULT_SHARPEN_ECHO_LOCK_MS;
    this.hiddenStandbyDelayMs = options.hiddenStandbyDelayMs ?? DEFAULT_HIDDEN_STANDBY_DELAY_MS;
    this.clientViewTtlMs = options.clientViewTtlMs ?? DEFAULT_CLIENT_VIEW_TTL_MS;

    const initInterval = options.defaultIntervalMs ?? DEFAULT_INTERVAL_MS;
    const initQuality = options.defaultQualityPreset ?? DEFAULT_QUALITY_PRESET;
    this.state = {
      status: 'idle',
      connected: false,
      paused: false,
      pipOpen: false,
      pipSupported: options.pipSupported ?? process.platform === 'darwin',
      intervalMs: VALID_INTERVALS.has(initInterval) ? initInterval : DEFAULT_INTERVAL_MS,
      qualityPreset: VALID_QUALITY_PRESETS.has(initQuality) ? initQuality : DEFAULT_QUALITY_PRESET,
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
      imageWidth: 0,
      imageHeight: 0,
      frameFormat: 'jpeg',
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
        imageWidth: this.state.imageWidth,
        imageHeight: this.state.imageHeight,
        format: this.state.frameFormat,
        fps: this.state.fps,
        bytes: this.latestFrameBuffer.byteLength,
        url: this.state.url,
        title: this.state.title,
      },
    };
  }

  /** 获取当前经多端可见性仲裁与分桶后的有效 Screencast 配置 */
  getEffectiveScreencastProfile(now = Date.now()): ScreencastProfile {
    this.pruneExpiredClientViews(now);
    const { hasVisiblePane, pipOnly, standby, maxPanePhysicalWidth, maxPanePhysicalHeight } =
      this.evaluateClientVisibility(now);
    return resolveScreencastProfile({
      qualityPreset: this.state.qualityPreset,
      intervalMs: this.state.intervalMs,
      standby,
      pipOnly: !hasVisiblePane && pipOnly,
      maxPanePhysicalWidth,
      maxPanePhysicalHeight,
    });
  }

  setPipOpen(open: boolean): void {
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

  addSubscriber(clientId?: string): void {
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

  removeSubscriber(clientId?: string): void {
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

  private clearIdleTimers(): void {
    if (this.noSubscriberStopTimer) {
      clearTimeout(this.noSubscriberStopTimer);
      this.noSubscriberStopTimer = null;
    }
    if (this.idleSleepTimer) {
      clearTimeout(this.idleSleepTimer);
      this.idleSleepTimer = null;
    }
  }

  /** 无订阅者且未开浮窗时：短优雅期后立即停帧，超时后彻底休眠释放 worker 与帧缓冲 */
  private scheduleNoSubscriberIdle(): void {
    if (this.destroyed || this.subscribers > 0 || this.pipOpen) return;
    if (!this.noSubscriberStopTimer) {
      this.noSubscriberStopTimer = setTimeout(() => {
        this.noSubscriberStopTimer = null;
        if (this.destroyed || this.subscribers > 0 || this.pipOpen) return;
        this.idleCastingPaused = true;
        void this.stopActiveScreencast().catch(() => {});
        this.state.fps = 0;
        this.emitState();
      }, Math.max(50, this.noSubscriberStopCastMs));
      this.noSubscriberStopTimer.unref?.();
    }
    if (!this.idleSleepTimer) {
      this.idleSleepTimer = setTimeout(() => {
        this.idleSleepTimer = null;
        if (this.destroyed || this.subscribers > 0 || this.pipOpen) return;
        if (!this.hasActiveDemand()) {
          void this.enterIdleSleep();
        } else {
          // 期间若有短调用更新了 lastDemandTs，补齐剩余等待时间再检查
          const remain = Math.max(100, this.sleepAfterIdleMs - (Date.now() - this.lastDemandTs) + 50);
          this.idleSleepTimer = setTimeout(() => {
            this.idleSleepTimer = null;
            if (!this.destroyed && !this.hasActiveDemand()) {
              void this.enterIdleSleep();
            }
          }, remain);
          this.idleSleepTimer.unref?.();
        }
      }, Math.max(100, this.sleepAfterIdleMs + 50));
      this.idleSleepTimer.unref?.();
    }
  }

  /** 进入深度休眠：停止轮询、释放 ego-browser worker 并清空内存帧缓存防止 RSS 驻留 */
  private async enterIdleSleep(): Promise<void> {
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

  /** 上报客户端（主面板或 PiP）的可见性与物理渲染尺寸 */
  reportClientView(view: ClientViewReport): void {
    const clientId = view.clientId?.trim();
    if (!clientId) return;
    const surface: ClientSurface = view.surface === 'pip' ? 'pip' : 'pane';
    const physicalWidth =
      typeof view.physicalWidth === 'number' && Number.isFinite(view.physicalWidth) && view.physicalWidth > 0
        ? Math.round(view.physicalWidth)
        : undefined;
    const physicalHeight =
      typeof view.physicalHeight === 'number' && Number.isFinite(view.physicalHeight) && view.physicalHeight > 0
        ? Math.round(view.physicalHeight)
        : undefined;

    if (!this.clientViews.has(clientId) && this.clientViews.size >= MAX_CLIENT_VIEWS) {
      this.pruneExpiredClientViews();
      while (this.clientViews.size >= MAX_CLIENT_VIEWS) {
        const oldestKey = this.clientViews.keys().next().value;
        if (oldestKey === undefined) break;
        this.clientViews.delete(oldestKey);
      }
    }
    this.clientViews.set(clientId, {
      clientId,
      surface,
      visible: Boolean(view.visible),
      physicalWidth,
      physicalHeight,
      updatedAt: Date.now(),
    });
    if (view.visible) {
      this.touchDemand();
    }
    this.reconcileVisibilityPolicy();
  }

  /** 移除断开或失效的客户端视图记录 */
  removeClientView(clientId: string): void {
    const cleanId = clientId?.trim();
    if (!cleanId) return;
    this.activeSseClientIds.delete(cleanId);
    if (this.clientViews.delete(cleanId)) {
      this.reconcileVisibilityPolicy();
    }
  }

  /** 设置画质档位（auto / standard / hd / ultra） */
  setQualityPreset(preset: QualityPreset): void {
    if (!VALID_QUALITY_PRESETS.has(preset)) return;
    if (this.state.qualityPreset === preset) return;
    this.state.qualityPreset = preset;
    this.resetSharpenState();
    this.syncCastProfileIfNeeded();
    this.emitState();
  }

  /** 记录一次活跃访问并唤醒轮询循环 */
  touchDemand(): void {
    this.idleCastingPaused = false;
    this.lastDemandTs = Date.now();
    this.ensureLoop();
  }

  /** 清理超出 TTL 且无活跃 SSE 绑定的客户端记录 */
  private pruneExpiredClientViews(now = Date.now()): boolean {
    let removed = false;
    for (const [id, rec] of this.clientViews) {
      if (this.activeSseClientIds.has(id)) continue;
      if (now - rec.updatedAt > this.clientViewTtlMs) {
        this.clientViews.delete(id);
        removed = true;
      }
    }
    return removed;
  }

  /** 仲裁多端可见性：保护独立置顶 PiP 不被主面板隐藏误伤 */
  private evaluateClientVisibility(now = Date.now()): {
    hasVisiblePane: boolean;
    pipOnly: boolean;
    standby: boolean;
    allHiddenPending: boolean;
    maxPanePhysicalWidth: number;
    maxPanePhysicalHeight: number;
  } {
    const records = [...this.clientViews.values()];
    const visiblePanes = records.filter((r) => r.surface === 'pane' && r.visible);
    const visiblePips = records.filter((r) => r.surface === 'pip' && r.visible);

    if (visiblePanes.length > 0) {
      let maxW = 0;
      let maxH = 0;
      for (const p of visiblePanes) {
        if ((p.physicalWidth ?? 0) > maxW) maxW = p.physicalWidth ?? 0;
        if ((p.physicalHeight ?? 0) > maxH) maxH = p.physicalHeight ?? 0;
      }
      return {
        hasVisiblePane: true,
        pipOnly: false,
        standby: false,
        allHiddenPending: false,
        maxPanePhysicalWidth: maxW,
        maxPanePhysicalHeight: maxH,
      };
    }

    // 未收到任何客户端视图上报时：兼容旧客户端与单元测试（仅开 PiP 且无其他订阅时视作 PiP-only）
    if (records.length === 0) {
      const pipOnly = this.pipOpen && this.subscribers === 0;
      return {
        hasVisiblePane: !pipOnly,
        pipOnly,
        standby: false,
        allHiddenPending: false,
        maxPanePhysicalWidth: 0,
        maxPanePhysicalHeight: 0,
      };
    }

    // 主面板均不可见，但仍有可见 PiP 或 PiP 窗口开启：绝不降入 1 FPS 待机，降为标准画质
    if (visiblePips.length > 0 || this.pipOpen) {
      return {
        hasVisiblePane: false,
        pipOnly: true,
        standby: false,
        allHiddenPending: false,
        maxPanePhysicalWidth: 0,
        maxPanePhysicalHeight: 0,
      };
    }

    // 所有已上报端均不可见且 !pipOpen：满 hiddenStandbyDelayMs（默认 3s）后降为 1 FPS 待机
    const elapsed = this.allHiddenSince > 0 ? now - this.allHiddenSince : 0;
    const standby = this.allHiddenSince > 0 && elapsed >= this.hiddenStandbyDelayMs;
    return {
      hasVisiblePane: false,
      pipOnly: false,
      standby,
      allHiddenPending: !standby,
      maxPanePhysicalWidth: 0,
      maxPanePhysicalHeight: 0,
    };
  }

  private clearStandbyCheckTimer(): void {
    if (this.standbyCheckTimer) {
      clearTimeout(this.standbyCheckTimer);
      this.standbyCheckTimer = null;
    }
  }

  /** 根据最新多端可见性状态维护 3s 待机计时器，并在档位跨桶变化时重建推流 */
  private reconcileVisibilityPolicy(): void {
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
      // 隐藏期间取消待进行的 PNG 补抓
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
    } else if (this.castSpaceId !== null && this.state.status === 'working' && !this.sharpened) {
      this.scheduleStillSharpen();
    }

    this.syncCastProfileIfNeeded();
  }

  /** 仅当有效 Screencast 档位确实变化时才标记重建推流（防拖拽分隔条逐像素重建） */
  private syncCastProfileIfNeeded(): void {
    if (this.castSpaceId === null || this.state.paused || this.state.status !== 'working') return;
    const nextKey = buildProfileKey(this.getEffectiveScreencastProfile());
    if (nextKey !== this.activeCastProfileKey) {
      this.nudgeNextFrame(16);
    }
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
    this.state.imageWidth = 0;
    this.state.imageHeight = 0;
    this.state.frameFormat = 'jpeg';
    this.frameTimestamps = [];
    this.state.fps = 0;
    this.castSpaceId = null;
    this.castTabLabel = null;
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = '';
    this.lastAcceptedPushTs = 0;
    this.clearTrailingFrame();
    this.resetSharpenState();
  }

  /** 清理宿主侧帧率门控挂起的尾帧与定时器，防止切空间残留或旧 JPEG 覆盖静帧 PNG */
  private clearTrailingFrame(): void {
    this.pendingTrailingFrame = null;
    if (this.trailingFrameTimer) {
      clearTimeout(this.trailingFrameTimer);
      this.trailingFrameTimer = null;
    }
  }

  private cancelSharpenTimer(): void {
    if (this.sharpenTimer) {
      clearTimeout(this.sharpenTimer);
      this.sharpenTimer = null;
    }
  }

  private clearSharpenLock(): void {
    this.sharpened = false;
    this.sharpenLockUntil = 0;
    this.echoFramesDuringLock = 0;
  }

  private resetSharpenState(): void {
    this.cancelSharpenTimer();
    this.clearSharpenLock();
  }

  /** 记录一次真实用户交互，立即解除 300ms 静帧回声锁并取消待执行补抓 */
  private markUserInteraction(): void {
    this.inputEpoch += 1;
    this.clearSharpenLock();
    this.cancelSharpenTimer();
  }

  /** 校验当前是否满足 Step 3 静止补抓 Retina PNG 的全部前提 */
  private canScheduleStillSharpen(): boolean {
    if (this.destroyed || this.state.paused || this.state.status !== 'working') return false;
    if (this.castSpaceId === null || !this.worker) return false;
    if (this.state.qualityPreset === 'standard') return false;
    const vis = this.evaluateClientVisibility();
    if (!vis.hasVisiblePane || vis.standby) return false;
    return true;
  }

  /** 重置 350ms 静止补抓定时器 */
  private scheduleStillSharpen(): void {
    this.cancelSharpenTimer();
    if (!this.canScheduleStillSharpen()) return;
    this.sharpenTimer = setTimeout(() => {
      this.sharpenTimer = null;
      void this.performStillSharpen();
    }, this.stillSharpenDelayMs);
    this.sharpenTimer.unref?.();
  }

  private rememberPngFallbackUrl(url: string): void {
    const key = url.trim();
    if (!key) return;
    if (this.pngFallbackUrls.size >= MAX_PNG_FALLBACK_URLS && !this.pngFallbackUrls.has(key)) {
      const oldest = this.pngFallbackUrls.values().next().value;
      if (oldest !== undefined) this.pngFallbackUrls.delete(oldest);
    }
    this.pngFallbackUrls.add(key);
  }

  /** Step 3：保持 startScreencast 活跃，并发补抓一帧原生 Retina PNG（带过期丢弃、大图/慢页降级与回声锁） */
  private async performStillSharpen(): Promise<void> {
    if (this.sharpenInFlight || !this.canScheduleStillSharpen()) return;
    const worker = this.worker;
    const spaceId = this.castSpaceId;
    if (!worker || spaceId === null) return;

    const tabLabel = this.castTabLabel || this.state.selectedTabLabel || undefined;
    const snapSwitchEpoch = this.switchEpoch;
    const snapCastEpoch = this.activeCastEpoch;
    const snapFrameSeq = this.state.frameSeq;
    const snapInputEpoch = this.inputEpoch;
    const targetUrl = this.state.url.trim() || `space:${spaceId}:${tabLabel ?? ''}`;

    const isStillValid = (): boolean =>
      !this.destroyed &&
      this.worker === worker &&
      this.state.status === 'working' &&
      !this.state.paused &&
      this.state.activeSpaceId === spaceId &&
      this.castSpaceId === spaceId &&
      this.switchEpoch === snapSwitchEpoch &&
      this.activeCastEpoch === snapCastEpoch &&
      this.state.frameSeq === snapFrameSeq &&
      this.inputEpoch === snapInputEpoch &&
      this.canScheduleStillSharpen();

    const useJpegFallback = Boolean(targetUrl && this.pngFallbackUrls.has(targetUrl));
    const reqFormat: FrameFormat = useJpegFallback ? 'jpeg' : 'png';
    const reqQuality = useJpegFallback ? 94 : undefined;

    this.sharpenInFlight = true;
    try {
      const startTs = Date.now();
      let shot = await worker.captureOnce(spaceId, tabLabel, reqFormat, reqQuality);
      if (!isStillValid() || !shot.ok || !shot.data) return;

      const elapsedMs = shot.durationMs ?? Date.now() - startTs;
      if (reqFormat === 'png' && shot.data.length > 4 * Math.ceil(PNG_FALLBACK_MAX_BYTES / 3)) {
        this.rememberPngFallbackUrl(targetUrl);
        const jpeg = await worker.captureOnce(spaceId, tabLabel, 'jpeg', 94);
        if (!isStillValid() || !jpeg.ok || !jpeg.data) return;
        shot = { ...jpeg, format: 'jpeg' };
      } else if (reqFormat === 'png' && elapsedMs > PNG_FALLBACK_MAX_MS) {
        this.rememberPngFallbackUrl(targetUrl);
      }
      if (!shot.data || shot.data.length > MAX_FRAME_BASE64_CHARS) return;
      const buf = Buffer.from(shot.data, 'base64');
      if (!buf.byteLength || buf.byteLength > MAX_FRAME_BYTES) return;
      const effectiveFormat = shot.format ?? reqFormat;

      this.clearTrailingFrame();
      this.acceptFrameBuffer(
        buf,
        shot.width ?? 0,
        shot.height ?? 0,
        Date.now(),
        effectiveFormat,
        true
      );
      this.sharpened = true;
      this.sharpenLockUntil = Date.now() + this.sharpenEchoLockMs;
      this.echoFramesDuringLock = 0;
      this.emitState();
    } catch {
      // 补抓失败静默忽略，不影响当前已展示的动态帧
    } finally {
      this.sharpenInFlight = false;
    }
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

  /** 生成完整状态签名（含全部空间 ID/名称/归属、跟随模式、画质与帧率档位） */
  private buildStateSignature(): string {
    const spacesSig = this.state.spaces
      .map((s) => `${s.id}:${s.name}:${s.ownership}`)
      .join(',');
    return `${this.state.status}|${this.state.activeSpaceId}|${this.state.activeSpaceOwnership}|${this.state.followMode}|${this.state.intervalMs}|${this.state.qualityPreset}|${spacesSig}`;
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
    this.nudgeNextFrame(16);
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
    this.nudgeNextFrame(16);
  }

  setPaused(paused: boolean): void {
    if (this.state.paused === paused) return;
    this.state.paused = paused;
    if (paused) {
      this.state.status = this.state.activeSpaceId !== null ? 'paused' : 'idle';
      this.clearTrailingFrame();
      this.resetSharpenState();
      this.stopActiveScreencast().catch(() => {});
    } else {
      this.touchDemand();
      this.nudgeNextFrame(16);
    }
    this.emitState();
  }

  setIntervalMs(intervalMs: number): void {
    const next = VALID_INTERVALS.has(intervalMs) ? intervalMs : DEFAULT_INTERVAL_MS;
    if (this.state.intervalMs === next) return;
    this.state.intervalMs = next;
    // 若源头 everyNthFrame 改变则尽快重建推流
    this.syncCastProfileIfNeeded();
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
    this.nudgeNextFrame(16);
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
    this.nudgeNextFrame(16);
  }

  selectTab(tabLabel: string): void {
    const clean = tabLabel.trim();
    if (!clean || this.state.selectedTabLabel === clean) return;
    this.state.selectedTabLabel = clean;
    this.castTabLabel = null;
    this.activeCastEpoch = 0;
    this.clearTrailingFrame();
    this.resetSharpenState();
    this.touchDemand();
    this.emitState();
    this.nudgeNextFrame(16);
  }

  /** 主动抓一帧（主要供首帧确认、工具触发或手动刷新按钮使用） */
  async captureNow(): Promise<boolean> {
    this.touchDemand();
    const worker = await this.ensureWorker();
    if (!worker) return false;
    await this.pollSpacesAndMeta(worker);
    const space = this.getSelectedAgentSpace();
    if (!space) return false;
    const profile = this.getEffectiveScreencastProfile();
    const shot = await worker.captureOnce(
      space.id,
      this.state.selectedTabLabel || undefined,
      'jpeg',
      profile.quality
    );
    if (!shot.ok || !shot.data) {
      this.state.lastError = shot.error ?? '抓帧失败';
      this.emitState();
      return false;
    }
    this.applyTabsAndMeta(shot.tabs, shot.label, shot.title, shot.url);
    this.acceptFrameBase64(
      shot.data,
      shot.width ?? 0,
      shot.height ?? 0,
      Date.now(),
      shot.format ?? 'jpeg',
      false
    );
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
    this.clearTrailingFrame();
    this.resetSharpenState();
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = '';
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
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = '';
    this.resetSharpenState();
    this.emitState();
    this.nudgeNextFrame(16);
    return { ok: true };
  }

  /** 将切空间或配置变更后的下一次慢循环提前触发，确保即时生效 */
  private nudgeNextFrame(delayMs = 30): void {
    this.touchDemand();
    if (this.destroyed || this.loopInFlight) return;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.tick();
    }, Math.max(16, delayMs));
    this.loopTimer.unref?.();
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
    this.markUserInteraction();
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
    if (!this.workerSupportsPush) {
      this.nudgeNextFrame(30);
    }
    return { ok: true };
  }

  async sendKeyInput(params: KeyInputParams): Promise<{ ok: boolean; error?: string }> {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok) return guard;
    const worker = await this.ensureWorker();
    if (!worker) return { ok: false, error: '无法连接 ego-browser' };
    this.markUserInteraction();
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
    if (!this.workerSupportsPush) {
      this.nudgeNextFrame(30);
    }
    return { ok: true };
  }

  async navigatePage(params: NavigateParams): Promise<{ ok: boolean; error?: string }> {
    const guard = this.requireControllableSpace(params.spaceId);
    if (!guard.ok) return guard;
    const worker = await this.ensureWorker();
    if (!worker) return { ok: false, error: '无法连接 ego-browser' };
    this.markUserInteraction();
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
    this.nudgeNextFrame(120);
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
      await this.pollSpacesAndMeta(worker);
    }
    return this.getState();
  }

  async destroy(): Promise<void> {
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
    }, 16);
    this.loopTimer.unref?.();
  }

  private scheduleNext(delayMs: number): void {
    if (this.destroyed || this.loopTimer) return;
    if (!this.hasActiveDemand()) {
      void this.enterIdleSleep();
      return;
    }
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.tick();
    }, Math.max(16, delayMs));
    this.loopTimer.unref?.();
  }

  /** 校验推送帧是否仍属于当前活跃的空间、标签与推流代次 */
  private isPushedFrameValid(frame: WorkerPushedFrame): boolean {
    if (this.destroyed || this.state.paused || this.state.status !== 'working') return false;
    if (this.castSpaceId === null || frame.spaceId !== this.castSpaceId) return false;
    if (this.state.activeSpaceId !== frame.spaceId) return false;
    if (this.activeCastEpoch > 0 && frame.castEpoch !== this.activeCastEpoch) return false;
    if (this.castTabLabel && frame.label && frame.label !== this.castTabLabel) return false;
    return true;
  }

  /** 处理 Worker 实时推送的帧（含 castEpoch/switchEpoch 校验、300ms 回声锁与带尾帧补偿的最小帧间隔门控） */
  private handlePushedFrame(frame: WorkerPushedFrame): void {
    if (!this.isPushedFrameValid(frame)) return;

    const now = Date.now();

    // 300ms 回声锁：忽略 PNG 补抓后短窗内无用户交互的单帧 screencast 回声，连续 >= 2 帧变化时立即解锁
    if (this.sharpened) {
      if (now < this.sharpenLockUntil) {
        this.echoFramesDuringLock += 1;
        if (this.echoFramesDuringLock < 2) {
          return;
        }
      }
      this.clearSharpenLock();
    }

    // 宿主侧目标最小帧间隔门控（允许 4ms 调度抖动容差，待机 1 FPS 允许 20ms 容差），附尾帧补偿防静止卡在倒数第二帧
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
          if (!trailing || !this.isPushedFrameValid(trailing)) return;
          // 若期间已完成静帧锐化，避免迟到 JPEG 尾帧反覆盖新补抓 PNG
          if (this.sharpened) return;
          this.lastAcceptedPushTs = Date.now();
          this.acceptFrameBase64(
            trailing.data,
            trailing.width,
            trailing.height,
            trailing.ts || this.lastAcceptedPushTs,
            trailing.format ?? 'jpeg',
            false
          );
        }, Math.max(1, gateMs - elapsed));
        this.trailingFrameTimer.unref?.();
      }
      return;
    }

    this.clearTrailingFrame();
    this.lastAcceptedPushTs = now;

    this.acceptFrameBase64(
      frame.data,
      frame.width,
      frame.height,
      frame.ts || now,
      frame.format ?? 'jpeg',
      false
    );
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
        if (typeof w.onFrame === 'function') {
          this.workerSupportsPush = true;
          this.unsubscribeWorkerFrame = w.onFrame((frame) => {
            this.handlePushedFrame(frame);
          });
        } else {
          this.workerSupportsPush = false;
        }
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

  private readonly releasing = new Set<Promise<void>>();

  private async releaseWorker(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.workerSupportsPush = false;
    this.unsubscribeWorkerFrame?.();
    this.unsubscribeWorkerFrame = null;
    this.castSpaceId = null;
    this.castTabLabel = null;
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = '';
    this.clearTrailingFrame();
    this.resetSharpenState();
    if (w) {
      // 退出命令本身会停止推流，同一客户端只发一次关停请求。
      const closing = w.close().catch(() => {});
      this.releasing.add(closing);
      try { await closing; } finally { this.releasing.delete(closing); }
    }
    if (!this.worker && this.state.connected) {
      this.state.connected = false;
      this.emitState();
    }
  }

  private async stopActiveScreencast(): Promise<void> {
    this.activeCastEpoch = 0;
    this.activeCastProfileKey = '';
    this.clearTrailingFrame();
    this.resetSharpenState();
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

  /** 合并轮询空间列表与当前激活空间的标签元数据（兼容无 pollMeta 的 mock worker） */
  private async pollSpacesAndMeta(worker: WorkerClient): Promise<boolean> {
    const res =
      typeof worker.pollMeta === 'function'
        ? await worker.pollMeta(this.state.activeSpaceId)
        : await worker.poll();
    if (!res.ok || !res.spaces) {
      this.state.lastError = res.error ?? '读取任务空间列表失败';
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

      // 若 pollMeta 一并返回了当前激活空间的 tabs，直接同步标签、URL 与标题
      const metaRes = res as { tabs?: EgoTabInfo[]; tabsSpaceId?: number };
      if (!spaceChanged && Array.isArray(metaRes.tabs) && metaRes.tabsSpaceId === tracked.id) {
        const cur =
          (this.state.selectedTabLabel &&
            metaRes.tabs.find((t) => t.label === this.state.selectedTabLabel)) ||
          metaRes.tabs.find((t) => t.active) ||
          metaRes.tabs[0];
        metaChanged = this.applyTabsAndMeta(
          metaRes.tabs,
          cur?.label,
          cur?.title ?? '',
          cur?.url ?? ''
        );
      }
    }

    const nextKey = this.buildStateSignature();
    if (prevKey !== nextKey || metaChanged || this.state.lastError) {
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

  private acceptFrameBase64(
    base64: string,
    cssWidth: number,
    cssHeight: number,
    ts: number,
    fallbackFormat: FrameFormat = 'jpeg',
    isStillSharpen = false
  ): void {
    if (!base64 || base64.length > MAX_FRAME_BASE64_CHARS) {
      if (base64 && base64.length > MAX_FRAME_BASE64_CHARS) {
        console.error(`[ego-browser-preview] 丢弃超限异常帧 (base64Length=${base64.length})`);
      }
      return;
    }
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_FRAME_BYTES) return;
    this.acceptFrameBuffer(buffer, cssWidth, cssHeight, ts, fallbackFormat, isStillSharpen);
  }

  private acceptFrameBuffer(
    buffer: Buffer,
    cssWidth: number,
    cssHeight: number,
    ts: number,
    fallbackFormat: FrameFormat,
    isStillSharpen: boolean
  ): void {
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_FRAME_BYTES) {
      if (buffer.byteLength > MAX_FRAME_BYTES) {
        console.error(`[ego-browser-preview] 丢弃超限帧缓存 (${buffer.byteLength} bytes)`);
      }
      return;
    }
    const parsed = parseImageDimensions(buffer);
    const format: FrameFormat = parsed?.format ?? fallbackFormat;
    const prevFormat = this.state.frameFormat;
    const prevImageW = this.state.imageWidth;
    const prevImageH = this.state.imageHeight;

    this.latestFrameBuffer = buffer;
    this.state.frameSeq += 1;
    this.state.frameTs = ts;
    this.state.frameFormat = format;

    // 红线：frameWidth/frameHeight 严格锚定 CSS 视口尺寸，绝不用物理像素覆盖
    if (cssWidth > 0) this.state.frameWidth = cssWidth;
    if (cssHeight > 0) this.state.frameHeight = cssHeight;

    // imageWidth/imageHeight 从图片头解析实际输出像素，专供状态栏与响应头展示
    if (parsed && parsed.width > 0 && parsed.height > 0) {
      this.state.imageWidth = parsed.width;
      this.state.imageHeight = parsed.height;
    }

    if (!isStillSharpen) {
      this.frameTimestamps.push(ts);
      const cutoff = ts - 3000;
      while (
        this.frameTimestamps.length > 0 &&
        (this.frameTimestamps[0] < cutoff || this.frameTimestamps.length > MAX_FRAME_TIMESTAMPS)
      ) {
        this.frameTimestamps.shift();
      }
      this.state.fps = Number((this.frameTimestamps.length / 3).toFixed(1));
      this.scheduleStillSharpen();
    }

    this.emit('frame', {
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
      title: this.state.title,
    } satisfies EgoFrameMeta);

    if (
      !isStillSharpen &&
      (prevFormat !== this.state.frameFormat ||
        prevImageW !== this.state.imageWidth ||
        prevImageH !== this.state.imageHeight)
    ) {
      this.emitState();
    }
  }

  /** 统一消费 captureOnce 单帧结果（可选 seqGuard 防止旧截图倒流覆盖新推送帧） */
  private applySingleCaptureResult(
    shot: {
      ok: boolean;
      data?: string;
      format?: FrameFormat;
      width?: number;
      height?: number;
      tabs?: EgoTabInfo[];
      label?: string;
      title?: string;
      url?: string;
    },
    seqGuard?: number
  ): boolean {
    if (!shot.ok || !shot.data) return false;
    this.applyTabsAndMeta(shot.tabs, shot.label, shot.title, shot.url);
    if (seqGuard === undefined || this.state.frameSeq === seqGuard) {
      this.acceptFrameBase64(
        shot.data,
        shot.width ?? 0,
        shot.height ?? 0,
        Date.now(),
        shot.format ?? 'jpeg',
        false
      );
    }
    this.emitState();
    return true;
  }

  private async tick(): Promise<void> {
    if (this.destroyed || !this.hasActiveDemand()) {
      await this.enterIdleSleep();
      return;
    }

    // 所有订阅客户端已断开并进入无订阅停帧期：不再重启 screencast，等待超时进入深度休眠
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

      const needStartCast =
        this.castSpaceId !== targetSpaceId ||
        (Boolean(this.state.selectedTabLabel) && this.castTabLabel !== this.state.selectedTabLabel) ||
        this.activeCastProfileKey !== profileKey;

      if (needStartCast) {
        this.clearTrailingFrame();
        this.resetSharpenState();
        const started = await worker.startScreencast(
          targetSpaceId,
          this.state.selectedTabLabel || undefined,
          this.state.intervalMs,
          {
            maxWidth: profile.maxWidth,
            maxHeight: profile.maxHeight,
            quality: profile.quality,
            everyNthFrame: profile.everyNthFrame,
            standby: profile.tier === 'standby',
          }
        );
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
            // 推流模式下：首次进入空间或尚无画面时主动抓一帧保证即开即显
            if (!hadFrameBefore) {
              const seqBeforeFirstShot = this.state.frameSeq;
              const once = await worker.captureOnce(
                targetSpaceId,
                started.label,
                'jpeg',
                profile.quality
              );
              if (isStale()) {
                nextDelay = 16;
                return;
              }
              this.applySingleCaptureResult(once, seqBeforeFirstShot);
            } else {
              // 已有画面但切了画质档位：重新调度静止补抓，确保静态页面也能及时锐化
              this.scheduleStillSharpen();
            }
            return;
          }

          // 兼容回退路径（未提供 onFrame 的 mock worker）
          const polled = await worker.pollFrames();
          if (isStale()) {
            nextDelay = 16;
            return;
          }
          if (polled.ok && polled.frames && polled.frames.length > 0) {
            const f = polled.frames[polled.frames.length - 1];
            this.acceptFrameBase64(f.data, f.width, f.height, f.ts, f.format ?? 'jpeg', false);
          } else {
            const once = await worker.captureOnce(targetSpaceId, started.label, 'jpeg', profile.quality);
            if (isStale()) {
              nextDelay = 16;
              return;
            }
            this.applySingleCaptureResult(once);
          }
          return;
        }

        // startScreencast 失败时回退单次抓帧
        const fallback = await worker.captureOnce(
          targetSpaceId,
          this.state.selectedTabLabel || undefined,
          'jpeg',
          profile.quality
        );
        if (isStale()) {
          nextDelay = 16;
          return;
        }
        if (!this.applySingleCaptureResult(fallback)) {
          this.state.lastError = fallback.error ?? started.error ?? '抓帧失败';
          this.emitState();
        }
        return;
      }

      // 推流模式：高频帧已完全由 onFrame 异步推送，慢循环无需再调 pollFrames
      if (this.workerSupportsPush) {
        return;
      }

      // 兼容回退路径：未实现 onFrame 时继续使用 pollFrames 拉帧
      const polled = await worker.pollFrames();
      if (isStale()) {
        nextDelay = 16;
        return;
      }
      if (!polled.ok) {
        this.castSpaceId = null;
        this.castTabLabel = null;
        this.activeCastEpoch = 0;
        this.activeCastProfileKey = '';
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
        this.acceptFrameBase64(
          latest.data,
          latest.width,
          latest.height,
          latest.ts,
          latest.format ?? 'jpeg',
          false
        );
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

  private emitState(): void {
    this.emit('state', this.getState());
  }
}
