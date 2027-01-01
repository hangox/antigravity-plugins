// src/sidecar-server.ts
import { timingSafeEqual as timingSafeEqual2 } from "node:crypto";
import { existsSync as existsSync4, readFileSync as readFileSync3 } from "node:fs";
import {
  createServer as createServer2,
  request as httpRequest
} from "node:http";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname2, join as join3, resolve } from "node:path";
import { fileURLToPath as fileURLToPath2, pathToFileURL } from "node:url";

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

// src/preview-http.ts
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync as existsSync3, readFileSync as readFileSync2, statSync } from "node:fs";
import {
  createServer
} from "node:http";

// src/lcu-monitor.ts
import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
var EMPTY_LCU_STATE = {
  pid: 0,
  updatedAt: 0,
  status: "idle",
  activeCalls: 0,
  current: null,
  history: []
};
function resolveLcuStateFile(override) {
  if (override)
    return override;
  const envFile = process.env.LCU_MONITOR_STATE_FILE?.trim();
  if (envFile)
    return envFile;
  const envDir = process.env.LCU_ANTIGRAVITY_CONTROL_DIR?.trim();
  if (envDir)
    return join(envDir, "live-state.json");
  const stateDir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "lcu", "antigravity");
  return join(stateDir, "live-state.json");
}
function readLcuLiveState(stateFile) {
  const path = resolveLcuStateFile(stateFile);
  if (!existsSync(path))
    return { ...EMPTY_LCU_STATE, history: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return {
      pid: typeof raw.pid === "number" ? raw.pid : 0,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
      status: raw.status === "running" || raw.status === "approval" || raw.status === "done" || raw.status === "stopped" || raw.status === "error" ? raw.status : "idle",
      activeCalls: typeof raw.activeCalls === "number" ? raw.activeCalls : 0,
      ...typeof raw.socketPath === "string" && raw.socketPath ? { socketPath: raw.socketPath } : {},
      current: raw.current && typeof raw.current === "object" ? raw.current : null,
      ...typeof raw.fallbackFramePath === "string" && raw.fallbackFramePath ? { fallbackFramePath: raw.fallbackFramePath } : {},
      history: Array.isArray(raw.history) ? raw.history : []
    };
  } catch {
    return { ...EMPTY_LCU_STATE, history: [] };
  }
}
async function stopLcuControl(stateFile) {
  const state = readLcuLiveState(stateFile);
  const socketPath = state.socketPath;
  if (!socketPath || !existsSync(socketPath)) {
    return { ok: false, error: "当前没有可中断的 LCU 会话" };
  }
  return new Promise((resolve) => {
    let buffer = "";
    let settled = false;
    const finish = (res) => {
      if (settled)
        return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(res);
    };
    const socket = createConnection(socketPath);
    const timer = setTimeout(() => finish({ ok: false, error: "发送停止指令超时" }), 4000);
    socket.on("error", (err) => finish({ ok: false, error: err.message }));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ hookEventName: "MonitorStop" })}
`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const idx = buffer.indexOf(`
`);
      if (idx < 0)
        return;
      try {
        const res = JSON.parse(buffer.slice(0, idx));
        if (res.ok) {
          finish({ ok: true, count: res.result?.count ?? 0 });
        } else {
          finish({ ok: false, error: res.error || "LCU 拒绝停止请求" });
        }
      } catch {
        finish({ ok: false, error: "LCU 返回格式异常" });
      }
    });
    socket.on("end", () => finish({ ok: false, error: "LCU 连接已关闭" }));
  });
}

// src/window-capturer.ts
import { execFile, spawn } from "node:child_process";
import { existsSync as existsSync2 } from "node:fs";
import { dirname, join as join2 } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
function resolveCaptureBinary(override) {
  if (override && existsSync2(override))
    return override;
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join2(currentDir, "lcu-window-capture"),
    join2(currentDir, "..", "dist", "lcu-window-capture"),
    join2(currentDir, "..", "..", "..", "mcp", "dist", "lcu-window-capture")
  ];
  for (const c of candidates) {
    if (existsSync2(c))
      return c;
  }
  return;
}
function targetStreamKey(target) {
  if (!target)
    return "";
  if (target.windowId && target.windowId > 0)
    return `win:${target.windowId}`;
  const bid = (target.bundleId ?? "").trim().toLowerCase();
  const app = (target.appName ?? "").trim().toLowerCase();
  const hint = (target.titleHint ?? "").trim().toLowerCase();
  if (!bid && !app)
    return "";
  return `app:${bid}|${app}|${hint}`;
}
async function listCapturableWindows(binaryPath) {
  if (process.platform !== "darwin")
    return [];
  const bin = resolveCaptureBinary(binaryPath);
  if (!bin)
    return [];
  try {
    const { stdout } = await execFileAsync(bin, ["--list-windows"], {
      timeout: 6000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8"
    });
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

class WindowStreamSession {
  proc = null;
  activeKey = "";
  lastTarget = null;
  autoRetryEnabled = false;
  retryCount = 0;
  retryTimer = null;
  stallTimer = null;
  startedAt = 0;
  lastFrameAt = 0;
  buffer = Buffer.alloc(0);
  seq = 0;
  lastFrame = null;
  status = "idle";
  errorMessage = "";
  options;
  constructor(options) {
    this.options = options;
  }
  get currentKey() {
    return this.activeKey;
  }
  get streamStatus() {
    return this.status;
  }
  get streamError() {
    return this.errorMessage;
  }
  get latestFrame() {
    return this.lastFrame;
  }
  get frameSeq() {
    return this.seq;
  }
  get isStalled() {
    if (!this.proc)
      return false;
    const now = Date.now();
    if (this.status === "connecting")
      return now - this.startedAt > 4500;
    if (this.status === "streaming")
      return now - this.lastFrameAt > 5500;
    return false;
  }
  start(target, { forceRestart = false } = {}) {
    if (process.platform !== "darwin") {
      this.setStatus("error", "仅 macOS 支持 ScreenCaptureKit 实时窗口预览");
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
      this.setStatus("error", "未找到截帧辅助程序 lcu-window-capture");
      return;
    }
    const preserveFrame = isSameKey && Boolean(this.lastFrame);
    this.killCurrentProcess();
    this.clearTimers();
    this.lastTarget = target;
    this.autoRetryEnabled = true;
    this.activeKey = key;
    this.buffer = Buffer.alloc(0);
    if (!preserveFrame)
      this.lastFrame = null;
    this.startedAt = Date.now();
    this.lastFrameAt = Date.now();
    this.setStatus("connecting", "");
    const args = [
      "--stream",
      "--fps",
      String(this.options.fps ?? 5),
      "--max-side",
      String(this.options.maxSide ?? 1280),
      "--quality",
      String(this.options.quality ?? 0.78)
    ];
    if (target.windowId && target.windowId > 0) {
      args.push("--window-id", String(target.windowId));
    }
    if (target.bundleId)
      args.push("--bundle-id", target.bundleId);
    if (target.appName)
      args.push("--app-name", target.appName);
    if (target.titleHint)
      args.push("--title-hint", target.titleHint);
    let child;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      this.setStatus("error", err instanceof Error ? err.message : String(err));
      this.scheduleRetry();
      return;
    }
    this.proc = child;
    this.ensureStallWatcher();
    let stderrText = "";
    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (!text)
        return;
      if (text.includes("STREAMING ")) {
        if (this.proc === child && this.status === "connecting") {
          this.setStatus("streaming", "");
        }
      } else {
        stderrText = text.slice(0, 180);
      }
    });
    child.stdout?.on("data", (chunk) => {
      if (this.proc !== child)
        return;
      this.consumeChunk(chunk);
    });
    child.on("error", (err) => {
      if (this.proc !== child)
        return;
      this.proc = null;
      this.clearStallWatcher();
      this.setStatus("error", err.message);
      this.scheduleRetry();
    });
    child.on("exit", (code) => {
      if (this.proc !== child)
        return;
      this.proc = null;
      this.clearStallWatcher();
      if (!this.autoRetryEnabled) {
        this.activeKey = "";
        if (this.status !== "idle")
          this.setStatus("idle", "");
        return;
      }
      if (code && code !== 0) {
        this.setStatus("error", stderrText || `截帧进程退出 (code=${code})`);
      }
      this.scheduleRetry();
    });
  }
  restart() {
    if (!this.lastTarget)
      return;
    this.retryCount = 0;
    this.start(this.lastTarget, { forceRestart: true });
  }
  stop() {
    this.autoRetryEnabled = false;
    this.lastTarget = null;
    this.retryCount = 0;
    this.clearTimers();
    this.killCurrentProcess();
    this.activeKey = "";
    this.buffer = Buffer.alloc(0);
    if (this.status !== "idle") {
      this.setStatus("idle", "");
    }
  }
  killCurrentProcess() {
    const old = this.proc;
    this.proc = null;
    if (!old)
      return;
    try {
      if (old.exitCode === null && !old.killed) {
        old.kill("SIGTERM");
        const forceKill = setTimeout(() => {
          try {
            if (old.exitCode === null)
              old.kill("SIGKILL");
          } catch {}
        }, 500);
        forceKill.unref?.();
      }
    } catch {}
  }
  clearStallWatcher() {
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
  }
  clearTimers() {
    this.clearStallWatcher();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
  ensureStallWatcher() {
    if (this.stallTimer)
      return;
    this.stallTimer = setInterval(() => {
      if (!this.autoRetryEnabled || !this.lastTarget || !this.proc)
        return;
      if (this.isStalled) {
        this.killCurrentProcess();
        this.clearStallWatcher();
        this.setStatus("connecting", "画面流停滞，正在重连…");
        this.scheduleRetry();
      }
    }, 1500);
    this.stallTimer.unref?.();
  }
  scheduleRetry() {
    if (!this.autoRetryEnabled || !this.lastTarget || this.retryTimer)
      return;
    const delayMs = this.retryCount < 3 ? 800 : 2500;
    this.retryCount += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.autoRetryEnabled || !this.lastTarget)
        return;
      this.start(this.lastTarget, { forceRestart: true });
    }, delayMs);
    this.retryTimer.unref?.();
  }
  setStatus(next, error) {
    this.status = next;
    this.errorMessage = error;
    this.options.onStatus(next, error);
  }
  consumeChunk(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const frameLen = this.buffer.readUInt32BE(0);
      if (frameLen === 0 || frameLen > 16 * 1024 * 1024) {
        this.killCurrentProcess();
        this.clearStallWatcher();
        this.setStatus("error", "截帧数据协议异常");
        this.scheduleRetry();
        return;
      }
      if (this.buffer.length < 4 + frameLen)
        return;
      const jpeg = Buffer.from(this.buffer.subarray(4, 4 + frameLen));
      this.buffer = this.buffer.subarray(4 + frameLen);
      this.seq += 1;
      this.retryCount = 0;
      const now = Date.now();
      this.lastFrameAt = now;
      const frame = {
        jpeg,
        seq: this.seq,
        updatedAt: now
      };
      this.lastFrame = frame;
      if (this.status !== "streaming") {
        this.setStatus("streaming", "");
      }
      this.options.onFrame(frame);
    }
  }
}

// src/preview-http.ts
var HOST = "127.0.0.1";
var IDLE_STREAM_STOP_MS = 2000;
var STATE_POLL_MS = 400;
function safeEquals(a, b) {
  if (!a || !b)
    return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.byteLength !== bb.byteLength)
    return false;
  return timingSafeEqual(ba, bb);
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 128 * 1024) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("无效的 JSON 请求体"));
      }
    });
    req.on("error", reject);
  });
}
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(payload);
}
function extractToken(req, url) {
  const h = req.headers["x-lcu-token"];
  if (typeof h === "string" && h.trim())
    return h.trim();
  const q = url.searchParams.get("token");
  return q ? q.trim() : "";
}
async function startPreviewHttpServer(options = {}) {
  const port = options.port ?? 0;
  const token = options.token ?? randomBytes(24).toString("hex");
  const stateFile = resolveLcuStateFile(options.stateFile);
  let mode = "auto";
  let manualTarget = null;
  let manualLabel = "";
  let windows = [];
  let lcuState = readLcuLiveState(stateFile);
  let lastStateMtime = 0;
  let clearedHistoryBefore = 0;
  let closed = false;
  const sseClients = new Set;
  let idleStopTimer = null;
  const broadcast = (event, data) => {
    const payload = `event: ${event}
data: ${JSON.stringify(data)}

`;
    for (const res of sseClients) {
      if (res.destroyed || res.writableEnded) {
        sseClients.delete(res);
        continue;
      }
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  const resolveActiveTarget = () => {
    if (mode === "manual" && manualTarget) {
      return {
        target: manualTarget,
        label: manualLabel || manualTarget.appName || "已选窗口",
        standby: false
      };
    }
    const cur = lcuState.current;
    if (cur && (cur.bundleId || cur.appName)) {
      return {
        target: {
          bundleId: cur.bundleId || undefined,
          appName: cur.appName || undefined,
          titleHint: cur.titleHint || undefined
        },
        label: cur.target || cur.appName || "LCU 目标窗口",
        standby: false
      };
    }
    const external = windows.filter((w) => w.bundleId !== "com.google.antigravity" && w.width >= 300 && w.height >= 200);
    const chromeOnScreen = external.find((w) => w.bundleId === "com.google.Chrome" && w.isOnScreen);
    const titledOnScreen = external.find((w) => w.isOnScreen && w.title.length > 0);
    const fallbackWin = chromeOnScreen || titledOnScreen || external[0];
    if (fallbackWin) {
      return {
        target: {
          windowId: fallbackWin.windowId,
          bundleId: fallbackWin.bundleId || undefined,
          appName: fallbackWin.appName || undefined
        },
        label: fallbackWin.appName || "待命预览",
        standby: true
      };
    }
    return { target: null, label: "", standby: false };
  };
  const filteredLcuState = () => {
    if (clearedHistoryBefore <= 0)
      return lcuState;
    return {
      ...lcuState,
      history: lcuState.history.filter((h) => h.endedAtMs > clearedHistoryBefore)
    };
  };
  const buildApiState = () => {
    const { target, label, standby } = resolveActiveTarget();
    const fallbackExists = Boolean(lcuState.fallbackFramePath && existsSync3(lcuState.fallbackFramePath));
    return {
      mode,
      standby,
      streamStatus: stream.streamStatus,
      streamError: stream.streamError,
      frameSeq: stream.frameSeq,
      hasFrame: Boolean(stream.latestFrame),
      hasFallbackFrame: fallbackExists,
      selectedTarget: target,
      selectedLabel: label,
      windows,
      lcu: filteredLcuState(),
      viewers: sseClients.size
    };
  };
  const stream = new WindowStreamSession({
    binaryPath: options.captureBinaryPath,
    fps: options.fps ?? 5,
    maxSide: options.maxSide ?? 1280,
    quality: options.quality ?? 0.78,
    onFrame: (frame) => {
      broadcast("frame", { seq: frame.seq, updatedAt: frame.updatedAt });
    },
    onStatus: () => {
      if (!closed)
        broadcast("state", buildApiState());
    }
  });
  const syncStreamDemand = () => {
    if (closed)
      return;
    if (sseClients.size === 0) {
      if (!idleStopTimer && stream.currentKey) {
        idleStopTimer = setTimeout(() => {
          idleStopTimer = null;
          if (sseClients.size === 0)
            stream.stop();
        }, IDLE_STREAM_STOP_MS);
        idleStopTimer.unref?.();
      }
      return;
    }
    if (idleStopTimer) {
      clearTimeout(idleStopTimer);
      idleStopTimer = null;
    }
    const { target } = resolveActiveTarget();
    if (target) {
      stream.start(target);
    } else {
      stream.stop();
    }
  };
  let refreshPromise = null;
  const refreshWindows = async () => {
    if (refreshPromise)
      return refreshPromise;
    refreshPromise = (async () => {
      try {
        windows = await listCapturableWindows(options.captureBinaryPath);
        if (mode === "manual" && manualTarget?.windowId) {
          const matched = windows.find((w) => w.windowId === manualTarget?.windowId);
          if (matched) {
            manualLabel = `${matched.appName}${matched.title ? ` · ${matched.title.slice(0, 28)}` : ""}`;
          }
        }
        if (!closed) {
          syncStreamDemand();
          broadcast("state", buildApiState());
        }
        return windows;
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  };
  const pollStateFile = () => {
    if (closed)
      return;
    let mtime = 0;
    try {
      if (existsSync3(stateFile))
        mtime = statSync(stateFile).mtimeMs;
    } catch {
      return;
    }
    if (mtime === lastStateMtime && lastStateMtime !== 0)
      return;
    lastStateMtime = mtime;
    lcuState = readLcuLiveState(stateFile);
    syncStreamDemand();
    broadcast("state", buildApiState());
  };
  const pollTimer = setInterval(pollStateFile, STATE_POLL_MS);
  pollTimer.unref?.();
  refreshWindows();
  const server = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Lcu-Token, X-Sidecar-Token");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const reqUrl = new URL(req.url || "/", `http://${HOST}`);
    if (req.method === "GET" && reqUrl.pathname === "/api/ping") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (!safeEquals(extractToken(req, reqUrl), token)) {
      sendJson(res, 401, { ok: false, error: "未授权访问" });
      return;
    }
    try {
      if (req.method === "GET" && reqUrl.pathname === "/api/state") {
        pollStateFile();
        sendJson(res, 200, buildApiState());
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive"
        });
        res.write(`event: state
data: ${JSON.stringify(buildApiState())}

`);
        sseClients.add(res);
        syncStreamDemand();
        const keepAlive = setInterval(() => {
          if (!res.destroyed && !res.writableEnded)
            res.write(`: ping

`);
        }, 15000);
        keepAlive.unref?.();
        req.on("close", () => {
          clearInterval(keepAlive);
          sseClients.delete(res);
          syncStreamDemand();
        });
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/frame") {
        const frame = stream.latestFrame;
        if (frame) {
          res.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Cache-Control": "no-store",
            "X-Frame-Seq": String(frame.seq)
          });
          res.end(frame.jpeg);
          return;
        }
        const fallbackPath = lcuState.fallbackFramePath;
        if (fallbackPath && existsSync3(fallbackPath)) {
          const buf = readFileSync2(fallbackPath);
          res.writeHead(200, {
            "Content-Type": "image/png",
            "Cache-Control": "no-store",
            "X-Frame-Fallback": "1"
          });
          res.end(buf);
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/api/action") {
        const body = await readJsonBody(req);
        const action = typeof body.action === "string" ? body.action : "";
        if (action === "setMode") {
          const nextMode = body.mode === "manual" ? "manual" : "auto";
          mode = nextMode;
          if (nextMode === "manual") {
            const winId = typeof body.windowId === "number" && body.windowId > 0 ? body.windowId : undefined;
            const bundleId = typeof body.bundleId === "string" && body.bundleId.trim() ? body.bundleId.trim() : undefined;
            const appName = typeof body.appName === "string" && body.appName.trim() ? body.appName.trim() : undefined;
            const titleHint = typeof body.titleHint === "string" && body.titleHint.trim() ? body.titleHint.trim() : undefined;
            const matched = winId ? windows.find((w) => w.windowId === winId) : undefined;
            manualTarget = {
              windowId: winId,
              bundleId: matched?.bundleId || bundleId,
              appName: matched?.appName || appName,
              titleHint
            };
            manualLabel = typeof body.label === "string" && body.label.trim() || (matched ? `${matched.appName}${matched.title ? ` · ${matched.title.slice(0, 28)}` : ""}` : appName || bundleId || "已选窗口");
          } else {
            manualTarget = null;
            manualLabel = "";
          }
          syncStreamDemand();
          const state = buildApiState();
          broadcast("state", state);
          sendJson(res, 200, { ok: true, state });
          return;
        }
        if (action === "stopLcu") {
          const stopRes = await stopLcuControl(stateFile);
          pollStateFile();
          const state = buildApiState();
          broadcast("state", state);
          sendJson(res, 200, { ...stopRes, state });
          return;
        }
        if (action === "refreshWindows") {
          await refreshWindows();
          if (sseClients.size > 0 && (stream.isStalled || stream.streamStatus === "error" || !stream.latestFrame)) {
            stream.restart();
          }
          sendJson(res, 200, { ok: true, state: buildApiState() });
          return;
        }
        if (action === "restartStream") {
          syncStreamDemand();
          stream.restart();
          sendJson(res, 200, { ok: true, state: buildApiState() });
          return;
        }
        if (action === "clearHistory") {
          clearedHistoryBefore = Date.now();
          const state = buildApiState();
          broadcast("state", state);
          sendJson(res, 200, { ok: true, state });
          return;
        }
        sendJson(res, 400, { ok: false, error: `未知操作: ${action}` });
        return;
      }
      sendJson(res, 404, { ok: false, error: "未找到路由" });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("无法获取 preview-http 监听端口");
  }
  const actualPort = addr.port;
  const origin = `http://${HOST}:${actualPort}`;
  return {
    origin,
    port: actualPort,
    token,
    getState: buildApiState,
    async close() {
      if (closed)
        return;
      closed = true;
      clearInterval(pollTimer);
      if (idleStopTimer)
        clearTimeout(idleStopTimer);
      stream.stop();
      for (const res of sseClients) {
        try {
          if (!res.destroyed && !res.writableEnded)
            res.end();
        } catch {}
      }
      sseClients.clear();
      await closeHttpServerGracefully(server, { timeoutMs: 1500 });
    }
  };
}

// src/sidecar-server.ts
var SIDECAR_HOST = "127.0.0.1";
var COOKIE_NAME = "lcu_sidecar_token";
function safeEquals2(a, b) {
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
    if (part.slice(0, eq).trim() === name) {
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
  if (!existsSync4(runtimeFilePath))
    return null;
  let info;
  try {
    info = JSON.parse(readFileSync3(runtimeFilePath, "utf8"));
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
  return { origin: `http://${SIDECAR_HOST}:${port}`, port, token, pid: info.pid };
}
function resolveUiHtmlPath(override) {
  if (override && existsSync4(override))
    return override;
  const currentDir = dirname2(fileURLToPath2(import.meta.url));
  const candidates = [
    join3(currentDir, "ui.html"),
    join3(currentDir, "..", "dist", "ui.html"),
    join3(currentDir, "..", "..", "..", "mcp", "dist", "ui.html")
  ];
  for (const c of candidates) {
    if (existsSync4(c))
      return c;
  }
  return join3(currentDir, "ui.html");
}
function injectSidecarBootstrap(html, token, actualOrigin) {
  const bootstrap = {
    sidecar: true,
    apiOrigin: actualOrigin,
    token
  };
  const snippet = `<script>window.__LCU_SIDECAR__ = ${JSON.stringify(bootstrap).replace(/</g, "\\u003c")};</script>`;
  if (html.includes("</head>")) {
    return html.replace("</head>", () => `${snippet}
</head>`);
  }
  return `${snippet}
${html}`;
}
async function startLcuUiSidecarServer(options = {}) {
  const port = options.port ?? Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.ANTIGRAVITY_SIDECAR_UI_PORT || process.env.PORT || 0);
  const expectedToken = options.token ?? (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || "");
  const dataDir = options.dataDir ?? join3(homedir2(), ".gemini", "antigravity", "plugin_data", "lcu-preview");
  const runtimeFilePath = join3(dataDir, "runtime.json");
  const uiHtmlPath = resolveUiHtmlPath(options.uiHtmlPath);
  let fallback = null;
  let fallbackInitPromise = null;
  let fallbackWatchTimer = null;
  const watchIntervalMs = options.upstreamWatchIntervalMs ?? 3000;
  let closed = false;
  let actualOrigin = "";
  const probe = new UpstreamProbe(() => probeMcpUpstream(runtimeFilePath), 5000, Math.min(watchIntervalMs, 1000));
  const stopFallbackWatcher = () => {
    if (fallbackWatchTimer) {
      clearInterval(fallbackWatchTimer);
      fallbackWatchTimer = null;
    }
  };
  const releaseFallbackIfUpstreamLive = () => {
    if (fallback) {
      const old = fallback;
      fallback = null;
      stopFallbackWatcher();
      old.close().catch(() => {});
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
        if (!closed && live)
          releaseFallbackIfUpstreamLive();
      });
    }, watchIntervalMs);
    fallbackWatchTimer.unref?.();
  };
  const ensureUpstream = async () => {
    const live = await probe.get();
    if (closed)
      throw new Error("LCU 预览服务已停止");
    if (live) {
      releaseFallbackIfUpstreamLive();
      return live;
    }
    if (fallback) {
      ensureFallbackWatcher();
      return { origin: fallback.origin, port: fallback.port, token: fallback.token };
    }
    if (fallbackInitPromise)
      return fallbackInitPromise;
    fallbackInitPromise = (async () => {
      const http = await startPreviewHttpServer({
        port: 0,
        stateFile: options.stateFile,
        captureBinaryPath: options.captureBinaryPath
      });
      if (closed) {
        await http.close().catch(() => {});
        throw new Error("LCU 预览服务已停止");
      }
      fallback = http;
      ensureFallbackWatcher();
      return { origin: http.origin, port: http.port, token: http.token };
    })();
    try {
      return await fallbackInitPromise;
    } finally {
      fallbackInitPromise = null;
    }
  };
  const server = createServer2(async (req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "拒绝非本地 Host 访问" }));
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token, X-Lcu-Token");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const reqUrl = new URL(req.url || "/", `http://${SIDECAR_HOST}`);
    if (req.method === "GET" && reqUrl.pathname === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`// lcu-preview sidecar preload
`);
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    let setCookieHeader = null;
    if (expectedToken) {
      const { token, fromQuery } = extractRequestToken(req, reqUrl);
      if (!safeEquals2(token, expectedToken)) {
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
        if (!existsSync4(uiHtmlPath)) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`找不到 UI 文件: ${uiHtmlPath}`);
          return;
        }
        const rawHtml = readFileSync3(uiHtmlPath, "utf8");
        const html = injectSidecarBootstrap(rawHtml, expectedToken, actualOrigin);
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
      if (reqUrl.pathname.startsWith("/api/")) {
        const upstream = await ensureUpstream();
        if (setCookieHeader)
          res.setHeader("Set-Cookie", setCookieHeader);
        const forwardUrl = new URL(`${reqUrl.pathname}${reqUrl.search}`, upstream.origin);
        forwardUrl.searchParams.set("token", upstream.token);
        const isEvents = reqUrl.pathname === "/api/events";
        proxyHttp(req, res, {
          hostname: SIDECAR_HOST,
          port: upstream.port,
          method: req.method,
          path: `${forwardUrl.pathname}${forwardUrl.search}`,
          headers: {
            ...req.headers,
            host: `${SIDECAR_HOST}:${upstream.port}`,
            "x-lcu-token": upstream.token
          }
        }, isEvents ? 0 : 15000, () => {
          probe.invalidate();
        });
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "未找到路由" }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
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
  actualOrigin = `http://${SIDECAR_HOST}:${actualPort}`;
  return {
    origin: actualOrigin,
    port: actualPort,
    token: expectedToken,
    async close() {
      closed = true;
      stopFallbackWatcher();
      if (fallback) {
        const old = fallback;
        fallback = null;
        await old.close().catch(() => {});
      }
      await closeHttpServerGracefully(server, { timeoutMs: 1500 });
    }
  };
}
var isDirectEntry = typeof process.argv[1] === "string" && process.argv[1] !== "" && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isDirectEntry) {
  startLcuUiSidecarServer().then((handle) => {
    installProcessLifecycleGuard({
      name: "[lcu-ui-sidecar]",
      watchStdio: false,
      watchParent: true,
      onShutdown: () => handle.close()
    });
    process.stdout.write(`[lcu-ui-sidecar] listening on ${handle.origin}
`);
  }, (err) => {
    process.stderr.write(`[lcu-ui-sidecar] 启动失败: ${err instanceof Error ? err.stack ?? err.message : String(err)}
`);
    process.exit(1);
  });
}
export {
  startLcuUiSidecarServer
};
