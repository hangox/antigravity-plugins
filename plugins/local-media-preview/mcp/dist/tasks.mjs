var __create = Object.create;
var __getProtoOf = Object.getPrototypeOf;
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __toESM = (mod, isNodeMode, target) => {
  target = mod != null ? __create(__getProtoOf(mod)) : {};
  const to = isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target;
  for (let key of __getOwnPropNames(mod))
    if (!__hasOwnProp.call(to, key))
      __defProp(to, key, {
        get: () => mod[key],
        enumerable: true
      });
  return to;
};
var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: (newValue) => all[name] = () => newValue
    });
};

// ../../../shared/background.ts
import { Worker, parentPort } from "node:worker_threads";
import { fileURLToPath } from "node:url";
function serveTasks(tasks) {
  const port = parentPort;
  if (!port)
    return;
  let tail = Promise.resolve();
  port.on("message", ({ id, name, args }) => {
    tail = tail.then(async () => {
      try {
        if (!Object.hasOwn(tasks, name))
          throw new Error("未知后台任务");
        const value = await tasks[name](...args);
        port.postMessage({ id, value });
      } catch (err) {
        port.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
      }
    });
  });
}

class Background {
  timeout;
  worker;
  next = 0;
  closed = false;
  idle;
  pending = new Map;
  path;
  constructor(url, timeout = 15000) {
    this.timeout = timeout;
    this.path = fileURLToPath(new URL(url.endsWith(".ts") ? "./tasks.ts" : "./tasks.mjs", url));
  }
  start() {
    const worker = new Worker(this.path);
    this.worker = worker;
    worker.on("message", (reply) => {
      if (this.worker !== worker)
        return;
      this.pending.get(reply.id)?.(reply);
      if (!this.pending.size) {
        worker.unref();
        this.idle = setTimeout(() => this.stop(worker, "后台线程空闲"), 60000);
        this.idle.unref?.();
      }
    });
    worker.on("error", (err) => this.stop(worker, String(err)));
    worker.on("exit", () => this.stop(worker, "后台线程已退出"));
    return worker;
  }
  stop(worker, error) {
    if (worker !== this.worker)
      return;
    this.worker = undefined;
    clearTimeout(this.idle);
    for (const [id, finish] of this.pending)
      finish({ id, error });
    worker.terminate();
  }
  async run(name, ...args) {
    if (this.closed)
      throw new Error("后台任务服务已关闭");
    if (this.pending.size >= 64)
      throw new Error("后台任务过多，请稍后重试");
    clearTimeout(this.idle);
    const worker = this.worker ?? this.start();
    worker.ref();
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop(worker, "后台任务超时"), this.timeout);
      this.pending.set(id, ({ value, error }) => {
        this.pending.delete(id);
        clearTimeout(timer);
        if (error !== undefined)
          reject(new Error(error));
        else
          resolve(value);
      });
      try {
        worker.postMessage({ id, name, args });
      } catch (err) {
        this.pending.get(id)?.({ id, error: String(err) });
      }
    });
  }
  close() {
    this.closed = true;
    if (this.worker)
      this.stop(this.worker, "后台任务服务已关闭");
  }
}

// ../../../shared/child-tasks.ts
import { execFile } from "node:child_process";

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

// ../../../shared/child-tasks.ts
class ChildTasks {
  children = new Set;
  closing;
  run(command, args, options) {
    if (this.closing || this.children.size >= 16)
      return Promise.reject(new Error("外部命令正在关闭或已达并发上限"));
    return new Promise((resolve, reject) => {
      const child = execFile(command, args, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
        if (error)
          reject(error);
        else
          resolve({ stdout, stderr });
      });
      this.children.add(child);
      child.once("close", () => this.children.delete(child));
    });
  }
  close(drainMs = 1300) {
    return this.closing ??= this.finish(drainMs);
  }
  async finish(drainMs) {
    if (!this.children.size)
      return;
    if (drainMs > 0) {
      await new Promise((resolve) => {
        const done = () => {
          if (this.children.size)
            return;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(resolve, drainMs);
        for (const child of this.children)
          child.once("close", done);
      });
    }
    await Promise.all([...this.children].map((child) => terminateChild(child)));
  }
}

// ../../../shared/directory-scan.ts
import { opendir } from "node:fs/promises";
import { opendirSync } from "node:fs";

class DirectoryScan {
  maxDirs;
  maxEntries;
  directories = 0;
  entries = 0;
  constructor(maxDirs = 25000, maxEntries = 500000) {
    this.maxDirs = maxDirs;
    this.maxEntries = maxEntries;
  }
  get exhausted() {
    return this.directories >= this.maxDirs || this.entries >= this.maxEntries;
  }
  async* readAsync(path) {
    if (this.exhausted)
      return;
    this.directories++;
    try {
      for await (const entry of await opendir(path, { bufferSize: 128 })) {
        if (this.entries >= this.maxEntries)
          break;
        this.entries++;
        yield entry;
      }
    } catch {}
  }
  *read(path) {
    if (this.exhausted)
      return;
    this.directories++;
    let dir;
    try {
      dir = opendirSync(path, { bufferSize: 128 });
      while (this.entries < this.maxEntries) {
        const entry = dir.readSync();
        if (!entry)
          break;
        this.entries++;
        yield entry;
      }
    } catch {} finally {
      dir?.closeSync();
    }
  }
}

// ../../../shared/send-file-stream.ts
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
async function sendFileStream(path, res, range) {
  if (res.destroyed || res.writableEnded)
    return;
  try {
    await pipeline(createReadStream(path, range), res);
  } catch (err) {
    const code = err.code;
    if (code !== "ERR_STREAM_PREMATURE_CLOSE" && code !== "ECONNRESET") {
      console.error("静态文件传输异常", err);
    }
    if (!res.destroyed)
      res.destroy();
  }
}

// ../../../shared/collections.ts
var encoded = new WeakMap;
function putRecent(map, key, value, limit, evict) {
  if (limit < 1)
    return;
  map.delete(key);
  while (map.size >= limit) {
    const first = map.entries().next();
    if (first.done)
      break;
    map.delete(first.value[0]);
    evict?.(...first.value);
  }
  map.set(key, value);
}
class IndexCache extends Map {
  limit;
  count;
  constructor(limit, count) {
    super();
    this.limit = limit;
    this.count = count;
  }
  get(key) {
    const value = super.get(key);
    if (value !== undefined) {
      super.delete(key);
      super.set(key, value);
    }
    return value;
  }
  set(key, value) {
    super.delete(key);
    super.set(key, value);
    let total = 0;
    for (const item of this.values())
      total += this.count(item);
    for (const [root, item] of this) {
      if (total <= this.limit)
        break;
      super.delete(root);
      total -= this.count(item);
    }
    return this;
  }
}

// src/media-http.ts
import { execFile as execFile2 } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { realpath as realpathAsync } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
import { promisify } from "node:util";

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

// src/media-http.ts
var MAX_MEDIA_INDEX_ROOTS = 16;
var MAX_BRAIN_CONV_CACHE_ENTRIES = 8;
var execFileAsync = promisify(execFile2);
var BIND_HOST = "127.0.0.1";
var MAX_SCAN_DEPTH = 6;
var MAX_INDEX_DEPTH = 10;
var MAX_INDEX_FILES = 40000;
var MAX_TRACKED_DIRS = 64;
var MEDIA_INDEX_TTL_MS = 30000;
var BRAIN_CACHE_TTL_MS = 30000;
var MAX_CANDIDATES = 20;
var MAX_RECENT_FILES = 20;
var MAX_RECENT_ROOTS = 16;
var MAX_METADATA_CACHE_ENTRIES = 256;
var MAX_SIBLING_FILES = 200;
var MEDIA_CACHE_CONTROL = "private, max-age=300";
var metadataCache = new Map;
var lastSavedStateJsonByPath = new Map;
var mediaIndexCache = new IndexCache(1e5, (entry) => entry.totalFiles);
var warmingMediaRoots = new Set;
var brainConvCache = new Map;
var SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".worktrees",
  ".specstory",
  ".stversions",
  ".stfolder",
  ".trash",
  "dist",
  "build",
  ".cache",
  "local_cache",
  "browser_sandbox",
  ".next",
  ".venv",
  "venv",
  "Pods",
  "DerivedData",
  ".system_generated"
]);
var GENERIC_ARTIFACT_DIRS = new Set([
  "output",
  "outputs",
  "dist",
  "build",
  "out",
  ".tmp",
  "tmp",
  "videos",
  "video",
  "audio",
  "media",
  "assets",
  "exports",
  "renders"
]);
var VIDEO_EXTS = [".mp4", ".mov", ".webm", ".m4v", ".mkv", ".ogv"];
var AUDIO_EXTS = [".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".opus"];
var SUPPORTED_MEDIA_EXTS = new Set([...VIDEO_EXTS, ...AUDIO_EXTS]);
var FILE_VIEWER_EXTENSIONS = [
  ...VIDEO_EXTS,
  ...AUDIO_EXTS,
  ...VIDEO_EXTS.map((ext) => ext.toUpperCase()),
  ...AUDIO_EXTS.map((ext) => ext.toUpperCase())
];
var VIDEO_EXT_SET = new Set(VIDEO_EXTS);
var MEDIA_MIME_TYPES = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".ogv": "video/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg"
};
var CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Range, x-sidecar-token",
  "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges"
};
function clampNumber(value, min, max, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}
function createDefaultAudioPref() {
  return {
    muted: false,
    volume: 0.85,
    playbackRate: 1
  };
}
function createDefaultState() {
  return {
    recentFiles: [],
    recentRoots: [],
    lastFile: "",
    audioScope: "project",
    globalAudioPref: createDefaultAudioPref(),
    projectPrefs: {}
  };
}
function loadPersistedState(statePath) {
  const defaults = createDefaultState();
  try {
    if (!existsSync(statePath)) {
      return defaults;
    }
    const parsed = JSON.parse(readFileSync(statePath, "utf-8"));
    const rawGlobal = parsed.globalAudioPref;
    const globalAudioPref = {
      muted: typeof rawGlobal?.muted === "boolean" ? rawGlobal.muted : defaults.globalAudioPref.muted,
      volume: clampNumber(rawGlobal?.volume, 0, 1, defaults.globalAudioPref.volume),
      playbackRate: clampNumber(rawGlobal?.playbackRate, 0.5, 2, defaults.globalAudioPref.playbackRate)
    };
    const projectPrefs = {};
    if (parsed.projectPrefs && typeof parsed.projectPrefs === "object") {
      for (const [key, entry] of Object.entries(parsed.projectPrefs)) {
        if (!entry || typeof entry !== "object")
          continue;
        projectPrefs[key] = {
          projectKey: typeof entry.projectKey === "string" && entry.projectKey ? entry.projectKey : key,
          projectName: typeof entry.projectName === "string" && entry.projectName ? entry.projectName : basename(key),
          muted: typeof entry.muted === "boolean" ? entry.muted : globalAudioPref.muted,
          volume: clampNumber(entry.volume, 0, 1, globalAudioPref.volume),
          playbackRate: clampNumber(entry.playbackRate, 0.5, 2, globalAudioPref.playbackRate),
          updatedAt: typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now()
        };
      }
    }
    return {
      recentFiles: Array.isArray(parsed.recentFiles) ? parsed.recentFiles.filter((item) => typeof item === "string") : [],
      recentRoots: Array.isArray(parsed.recentRoots) ? parsed.recentRoots.filter((item) => typeof item === "string") : [],
      lastFile: typeof parsed.lastFile === "string" ? parsed.lastFile : "",
      audioScope: parsed.audioScope === "global" ? "global" : "project",
      globalAudioPref,
      projectPrefs
    };
  } catch (err) {
    console.error("[local-media-preview] 读取状态文件失败，使用默认状态:", err);
    return defaults;
  }
}
function savePersistedState(statePath, state) {
  let tmpPath = "";
  try {
    const serialized = JSON.stringify(state, null, 2);
    if (lastSavedStateJsonByPath.get(statePath) === serialized && existsSync(statePath)) {
      return;
    }
    mkdirSync(dirname(statePath), { recursive: true });
    tmpPath = `${statePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmpPath, serialized, "utf-8");
    renameSync(tmpPath, statePath);
    lastSavedStateJsonByPath.set(statePath, serialized);
  } catch (err) {
    if (tmpPath) {
      try {
        if (existsSync(tmpPath))
          unlinkSync(tmpPath);
      } catch {}
    }
    console.error("[local-media-preview] 保存状态文件失败:", err);
  }
}
function pushRecentUnique(list, item, limit) {
  return [item, ...list.filter((existing) => existing !== item)].slice(0, limit);
}
function isMediaFilename(filePath) {
  return SUPPORTED_MEDIA_EXTS.has(extname(filePath).toLowerCase());
}
function getMediaKind(filePath) {
  return VIDEO_EXT_SET.has(extname(filePath).toLowerCase()) ? "video" : "audio";
}
function getMediaMimeType(filePath) {
  const ext = extname(filePath).toLowerCase();
  return MEDIA_MIME_TYPES[ext] ?? "application/octet-stream";
}
function resolveRealPathSafely(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}
function stripOuterQuotes(input) {
  if (input.length >= 2) {
    const first = input[0];
    const last = input[input.length - 1];
    if (first === '"' && last === '"' || first === "'" && last === "'") {
      return input.slice(1, -1).trim();
    }
  }
  return input;
}
function resolveInputPath(rawInput) {
  const trimmed = stripOuterQuotes(rawInput.trim());
  if (!trimmed) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return resolve(fileURLToPath2(trimmed));
    } catch {
      return null;
    }
  }
  const expandHome = (p) => {
    if (p === "~")
      return homedir();
    if (p.startsWith("~/"))
      return join(homedir(), p.slice(2));
    return p;
  };
  const expanded = expandHome(trimmed);
  if (!isAbsolute(expanded)) {
    return null;
  }
  const resolved = resolve(expanded);
  if (!existsSync(resolved) && /\\[ \t'"()&;]/.test(trimmed)) {
    const unescaped = expandHome(trimmed.replace(/\\([ \t'"()&;])/g, "$1"));
    if (isAbsolute(unescaped)) {
      const resolvedUnescaped = resolve(unescaped);
      if (existsSync(resolvedUnescaped)) {
        return resolvedUnescaped;
      }
    }
  }
  return resolved;
}
function isPathInsideRoot(candidatePath, rootDir) {
  const absCandidate = resolve(candidatePath);
  const absRoot = resolve(rootDir);
  if (absCandidate === absRoot) {
    return true;
  }
  const prefix = absRoot.endsWith(sep) ? absRoot : `${absRoot}${sep}`;
  return absCandidate.startsWith(prefix);
}
function getBlockedPrefixes() {
  const home = homedir();
  return [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, "Library", "Keychains"),
    "/etc",
    "/private/etc",
    "/System",
    "/Library/Keychains",
    "/private/var/db"
  ];
}
function isPathAllowed(rawPath) {
  const absPath = resolve(rawPath);
  const realPath = resolveRealPathSafely(absPath);
  const blocked = getBlockedPrefixes();
  for (const prefix of blocked) {
    if (isPathInsideRoot(absPath, prefix) || isPathInsideRoot(realPath, prefix)) {
      return false;
    }
  }
  const segments = realPath.split(sep);
  if (segments.includes(".system_generated")) {
    return false;
  }
  return true;
}
function isSafeFilename(name) {
  if (!name || name === "." || name === "..") {
    return false;
  }
  if (name.includes("/") || name.includes("\\") || name.includes("\x00")) {
    return false;
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    return false;
  }
  return true;
}
function validateMediaFilePath(rawFilePath) {
  const absFile = resolveInputPath(rawFilePath);
  if (!absFile) {
    throw new Error("媒体路径必须是有效的本地绝对路径或 file:// URI");
  }
  if (!isPathAllowed(absFile)) {
    throw new Error("安全限制：禁止访问系统敏感目录或凭据路径");
  }
  if (!existsSync(absFile)) {
    throw new Error(`媒体文件不存在：${absFile}`);
  }
  const st = statSync(absFile);
  if (!st.isFile()) {
    throw new Error(`目标路径不是普通文件：${absFile}`);
  }
  if (!isMediaFilename(absFile)) {
    throw new Error(`不支持的媒体格式：${basename(absFile)}`);
  }
  const realFile = resolveRealPathSafely(absFile);
  if (!isPathAllowed(realFile)) {
    throw new Error("安全限制：符号链接目标位于禁止访问目录");
  }
  return realFile;
}
function computeFileId(realPath) {
  return createHash("sha256").update(realPath).digest("hex").slice(0, 16);
}
function getConfiguredScanRoots() {
  const raw = process.env.LMP_SCAN_ROOTS ?? "";
  if (!raw.trim()) {
    return [];
  }
  return raw.split(delimiter).map((item) => item.trim()).filter((item) => item.length > 0 && isAbsolute(item));
}
function detectProjectForFile(realFilePath, knownRoots = []) {
  const realFile = resolveRealPathSafely(realFilePath);
  const homeReal = resolveRealPathSafely(homedir());
  const startDir = dirname(realFile);
  let cursor = startDir;
  while (cursor && cursor !== dirname(cursor)) {
    try {
      if (existsSync(join(cursor, ".git"))) {
        return {
          projectKey: cursor,
          projectName: basename(cursor) || cursor
        };
      }
    } catch {}
    if (cursor === homeReal) {
      break;
    }
    cursor = dirname(cursor);
  }
  const containerRoots = [...knownRoots, ...getConfiguredScanRoots()].map((item) => item.trim()).filter((item) => item.length > 0 && isAbsolute(item));
  let bestRoot = "";
  let bestChildDir = "";
  for (const rawContainer of containerRoots) {
    const realContainer = resolveRealPathSafely(rawContainer);
    if (!isPathInsideRoot(startDir, realContainer)) {
      continue;
    }
    if (realContainer.length <= bestRoot.length) {
      continue;
    }
    const rel = startDir.slice(realContainer.length).replace(/^[\\/]+/, "");
    const firstSegment = rel.split(sep).find((seg) => seg.length > 0);
    if (firstSegment) {
      bestRoot = realContainer;
      bestChildDir = join(realContainer, firstSegment);
    }
  }
  if (bestChildDir) {
    return {
      projectKey: bestChildDir,
      projectName: basename(bestChildDir) || bestChildDir
    };
  }
  let fallbackDir = startDir;
  const dirNameLower = basename(fallbackDir).toLowerCase();
  const parentDir = dirname(fallbackDir);
  if (GENERIC_ARTIFACT_DIRS.has(dirNameLower) && parentDir && parentDir !== fallbackDir && parentDir !== dirname(parentDir) && (isPathInsideRoot(parentDir, homeReal) || !isPathInsideRoot(fallbackDir, homeReal))) {
    fallbackDir = parentDir;
  }
  return {
    projectKey: fallbackDir,
    projectName: basename(fallbackDir) || fallbackDir
  };
}
function resolveEffectiveAudioPref(state, projectInfo) {
  if (state.audioScope === "project") {
    const proj = state.projectPrefs[projectInfo.projectKey];
    if (proj) {
      return {
        muted: proj.muted,
        volume: clampNumber(proj.volume, 0, 1, state.globalAudioPref.volume),
        playbackRate: clampNumber(proj.playbackRate, 0.5, 2, state.globalAudioPref.playbackRate),
        inheritedFrom: "project"
      };
    }
  }
  return {
    muted: state.globalAudioPref.muted,
    volume: clampNumber(state.globalAudioPref.volume, 0, 1, 0.85),
    playbackRate: clampNumber(state.globalAudioPref.playbackRate, 0.5, 2, 1),
    inheritedFrom: "global"
  };
}
function parseFraction(raw) {
  if (typeof raw !== "string")
    return 0;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "0/0")
    return 0;
  const parts = trimmed.split("/");
  if (parts.length === 2) {
    const num = Number.parseFloat(parts[0]);
    const den = Number.parseFloat(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round(num / den * 1000) / 1000;
    }
    return 0;
  }
  const val = Number.parseFloat(trimmed);
  return Number.isFinite(val) ? val : 0;
}
var defaultProbes = new ChildTasks;
var probes = new WeakMap;
async function probeMediaMetadata(realPath, group = defaultProbes) {
  try {
    const st = statSync(realPath);
    const cacheKey = [realPath, st.size, st.mtimeMs, st.ctimeMs].join("|");
    const cached = metadataCache.get(cacheKey);
    if (cached)
      return cached;
    const probing = probes.get(group) ?? new Map;
    probes.set(group, probing);
    const current = probing.get(cacheKey);
    if (current)
      return current;
    if (probing.size >= 4)
      return null;
    const pending = probeOnce(realPath, cacheKey, group).finally(() => probing.delete(cacheKey));
    probing.set(cacheKey, pending);
    return pending;
  } catch {
    return null;
  }
}
async function probeOnce(realPath, cacheKey, group) {
  try {
    const { stdout } = await group.run("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", realPath], {
      encoding: "utf-8",
      timeout: 2500,
      maxBuffer: 2 * 1024 * 1024
    });
    const parsed = JSON.parse(stdout);
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const videoStream = streams.find((s) => s.codec_type === "video");
    const audioStream = streams.find((s) => s.codec_type === "audio");
    const format = parsed.format ?? {};
    const durationRaw = typeof format.duration === "string" && format.duration || typeof videoStream?.duration === "string" && videoStream.duration || typeof audioStream?.duration === "string" && audioStream.duration || "0";
    const duration = Number.parseFloat(durationRaw);
    const bitrateRaw = typeof format.bit_rate === "string" ? Number.parseInt(format.bit_rate, 10) : 0;
    const sampleRateRaw = typeof audioStream?.sample_rate === "string" ? Number.parseInt(audioStream.sample_rate, 10) : 0;
    const fpsAvg = parseFraction(videoStream?.avg_frame_rate);
    const fpsNominal = parseFraction(videoStream?.r_frame_rate);
    const metadata = {
      width: typeof videoStream?.width === "number" ? videoStream.width : 0,
      height: typeof videoStream?.height === "number" ? videoStream.height : 0,
      fps: fpsAvg > 0 ? fpsAvg : fpsNominal,
      duration: Number.isFinite(duration) ? duration : 0,
      videoCodec: typeof videoStream?.codec_name === "string" ? videoStream.codec_name : "",
      audioCodec: typeof audioStream?.codec_name === "string" ? audioStream.codec_name : "",
      hasAudio: Boolean(audioStream),
      bitrate: Number.isFinite(bitrateRaw) ? bitrateRaw : 0,
      sampleRate: Number.isFinite(sampleRateRaw) ? sampleRateRaw : 0,
      channels: typeof audioStream?.channels === "number" ? audioStream.channels : 0
    };
    if (cacheKey) {
      if (metadataCache.size >= MAX_METADATA_CACHE_ENTRIES) {
        const oldestKey = metadataCache.keys().next().value;
        if (oldestKey !== undefined) {
          metadataCache.delete(oldestKey);
        }
      }
      metadataCache.set(cacheKey, metadata);
    }
    return metadata;
  } catch {
    return null;
  }
}
function listSiblingMediaFiles(realFilePath) {
  const dir = dirname(realFilePath);
  if (!dir || !existsSync(dir) || !isPathAllowed(dir)) {
    return [];
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const seen = new Set;
  const items = [];
  const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
  entries = entries.filter((entry) => isMediaFilename(entry.name)).sort((a, b) => collator.compare(a.name, b.name));
  for (const entry of entries) {
    if (items.length === MAX_SIBLING_FILES)
      break;
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      continue;
    }
    if (!isMediaFilename(entry.name)) {
      continue;
    }
    const candidatePath = join(dir, entry.name);
    if (!isPathAllowed(candidatePath)) {
      continue;
    }
    try {
      const st = statSync(candidatePath);
      if (!st.isFile()) {
        continue;
      }
      const realPath = resolveRealPathSafely(candidatePath);
      if (!isPathAllowed(realPath) || seen.has(realPath)) {
        continue;
      }
      seen.add(realPath);
      items.push({
        path: realPath,
        name: basename(realPath),
        kind: getMediaKind(realPath)
      });
    } catch {}
  }
  return items.sort((a, b) => collator.compare(a.name, b.name));
}

class MediaRegistry {
  #entries = new Map;
  register(rawFilePath) {
    const realPath = validateMediaFilePath(rawFilePath);
    const st = statSync(realPath);
    const fileId = computeFileId(realPath);
    const info = {
      fileId,
      path: realPath,
      name: basename(realPath),
      ext: extname(realPath).toLowerCase(),
      kind: getMediaKind(realPath),
      contentType: getMediaMimeType(realPath),
      size: st.size,
      mtimeMs: st.mtimeMs,
      streamUrl: `/media/${fileId}`
    };
    putRecent(this.#entries, fileId, info, 1024);
    return info;
  }
  getInfo(fileId) {
    return this.#entries.get(fileId);
  }
  getPath(fileId) {
    return this.getInfo(fileId)?.path;
  }
}
function parseByteRange(rangeHeader, fileSize) {
  if (fileSize <= 0) {
    return { ok: false };
  }
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) {
    return { ok: false };
  }
  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) {
    return { ok: false };
  }
  if (!startStr && endStr) {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return { ok: false };
    }
    const start2 = Math.max(0, fileSize - suffix);
    return { ok: true, start: start2, end: fileSize - 1 };
  }
  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start < 0 || start >= fileSize) {
    return { ok: false };
  }
  if (!endStr) {
    return { ok: true, start, end: fileSize - 1 };
  }
  const parsedEnd = Number.parseInt(endStr, 10);
  if (!Number.isFinite(parsedEnd) || parsedEnd < start) {
    return { ok: false };
  }
  const end = Math.min(parsedEnd, fileSize - 1);
  return { ok: true, start, end };
}
function extractRequestToken(req, url) {
  const headerVal = req.headers["x-sidecar-token"];
  if (typeof headerVal === "string" && headerVal.trim()) {
    return headerVal.trim();
  }
  const queryVal = url.searchParams.get("token");
  return queryVal ? queryVal.trim() : "";
}
function sendJson(res, status, payload) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...CORS_HEADERS
  });
  res.end(JSON.stringify(payload));
}
function handleMediaRequest(req, res, registry, fileId, method) {
  if (!/^[a-f0-9]{16}$/.test(fileId)) {
    sendJson(res, 404, { error: "非法的媒体文件标识" });
    return;
  }
  const realPath = registry.getPath(fileId);
  if (!realPath || !isPathAllowed(realPath) || !existsSync(realPath)) {
    sendJson(res, 404, { error: "目标媒体文件未注册或不存在" });
    return;
  }
  let st;
  try {
    st = statSync(realPath);
    if (!st.isFile()) {
      sendJson(res, 404, { error: "目标不是普通文件" });
      return;
    }
  } catch (err) {
    console.error("[local-media-preview] 读取媒体文件状态失败:", err);
    sendJson(res, 500, { error: "读取媒体文件状态失败" });
    return;
  }
  const fileSize = st.size;
  const contentType = getMediaMimeType(realPath);
  const etag = `"${fileId}-${fileSize}-${Math.trunc(st.mtimeMs)}"`;
  const rangeHeader = req.headers.range;
  if (typeof rangeHeader === "string" && rangeHeader.trim().length > 0) {
    const parsed = parseByteRange(rangeHeader, fileSize);
    if (!parsed.ok) {
      res.writeHead(416, {
        "Content-Range": `bytes */${fileSize}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        ...CORS_HEADERS
      });
      res.end();
      return;
    }
    const { start, end } = parsed;
    const chunkLength = end - start + 1;
    res.writeHead(206, {
      "Content-Type": contentType,
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Content-Length": chunkLength,
      "Accept-Ranges": "bytes",
      "Cache-Control": MEDIA_CACHE_CONTROL,
      ETag: etag,
      ...CORS_HEADERS
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    sendFileStream(realPath, res, { start, end });
    return;
  }
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": fileSize,
    "Accept-Ranges": "bytes",
    "Cache-Control": MEDIA_CACHE_CONTROL,
    ETag: etag,
    ...CORS_HEADERS
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  sendFileStream(realPath, res);
}
function saveVideoProgress(res, file, params, store) {
  if (file?.kind !== "video") {
    sendJson(res, 404, { error: "未注册的视频" });
    return;
  }
  if (params.get("v") !== String(file.mtimeMs) || params.get("size") !== String(file.size)) {
    sendJson(res, 409, { error: "视频版本已变化" });
    return;
  }
  const seconds = Number(params.get("seconds")?.trim() || NaN);
  const updatedAt = Number(params.get("updatedAt") || NaN);
  if (!Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(updatedAt) || updatedAt <= 0 || updatedAt > Date.now() + 60000) {
    sendJson(res, 400, { error: "播放进度无效" });
    return;
  }
  try {
    store.save(file, seconds, updatedAt);
    sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error("[local-media-preview] 保存视频播放进度失败:", err);
    sendJson(res, 500, { error: "无法保存视频进度" });
  }
}
async function startMediaHttpServer(options = {}) {
  const port = options.port ?? 0;
  const token = options.token ?? randomBytes(16).toString("hex");
  const registry = options.registry ?? new MediaRegistry;
  let listeningPort = port;
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${BIND_HOST}:${listeningPort || 80}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || "GET").toUpperCase();
    if (method === "OPTIONS" && pathname.startsWith("/media/")) {
      res.writeHead(204, {
        ...CORS_HEADERS,
        "Cache-Control": "no-store"
      });
      res.end();
      return;
    }
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true, port: listeningPort });
      return;
    }
    if (pathname.startsWith("/media/")) {
      const requestToken = extractRequestToken(req, reqUrl);
      if (token && requestToken !== token) {
        sendJson(res, 401, { error: "未授权访问，缺少或无效的令牌" });
        return;
      }
      if (method === "GET" || method === "HEAD") {
        handleMediaRequest(req, res, registry, pathname.slice("/media/".length), method);
        return;
      }
      const match = /^\/media\/([a-f0-9]{16})\/progress$/.exec(pathname);
      if (method === "POST" && match && options.videoProgress) {
        saveVideoProgress(res, registry.getInfo(match[1]), reqUrl.searchParams, options.videoProgress);
        return;
      }
    }
    sendJson(res, 404, { error: "未找到请求的路由" });
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, BIND_HOST, () => {
      server.off("error", rejectListen);
      const addr = server.address();
      listeningPort = typeof addr === "object" && addr ? addr.port : port;
      console.error(`[local-media-preview] HTTP Range 媒体服务已启动: http://${BIND_HOST}:${listeningPort}`);
      resolveListen();
    });
  });
  const close = () => closeHttpServerGracefully(server, { timeoutMs: 1500, forceImmediately: true });
  return {
    server,
    port: listeningPort,
    origin: `http://${BIND_HOST}:${listeningPort}`,
    token,
    registry,
    close
  };
}
function toMediaCandidate(rawPath, source) {
  try {
    const absPath = resolve(rawPath);
    if (!isPathAllowed(absPath) || !isMediaFilename(absPath) || !existsSync(absPath)) {
      return null;
    }
    const st = statSync(absPath);
    if (!st.isFile()) {
      return null;
    }
    const realPath = resolveRealPathSafely(absPath);
    if (!isPathAllowed(realPath)) {
      return null;
    }
    return {
      path: realPath,
      name: basename(realPath),
      size: st.size,
      mtimeMs: st.mtimeMs,
      source
    };
  } catch {
    return null;
  }
}
function getDefaultFallbackRoots() {
  const home = homedir();
  const configured = getConfiguredScanRoots().map((dir) => ({
    dir,
    maxDepth: 5
  }));
  const candidates = [
    ...configured,
    { dir: join(home, "Desktop"), maxDepth: 3 },
    { dir: join(home, "Documents"), maxDepth: 3 },
    { dir: join(home, "Downloads"), maxDepth: 2 },
    { dir: join(home, "Movies"), maxDepth: 2 },
    { dir: join(home, "Music"), maxDepth: 2 }
  ];
  const seen = new Set;
  const result = [];
  for (const item of candidates) {
    const raw = item.dir.trim();
    if (!raw || !isAbsolute(raw))
      continue;
    const realDir = resolveRealPathSafely(raw);
    if (seen.has(realDir) || !isPathAllowed(realDir) || !existsSync(realDir))
      continue;
    try {
      if (statSync(realDir).isDirectory()) {
        seen.add(realDir);
        result.push({ dir: realDir, maxDepth: item.maxDepth });
      }
    } catch {}
  }
  return result;
}
function isSameFilename(a, b) {
  return a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
}
function normalizeBaseNameKey(fileName) {
  return fileName.normalize("NFC").toLowerCase();
}
function isPathAllowedFast(absPath) {
  const blocked = getBlockedPrefixes();
  for (const prefix of blocked) {
    if (isPathInsideRoot(absPath, prefix)) {
      return false;
    }
  }
  if (absPath.split(sep).includes(".system_generated")) {
    return false;
  }
  return true;
}
function getFreshMediaIndex(rootReal, requiredDepth) {
  const cached = mediaIndexCache.get(rootReal);
  if (!cached)
    return null;
  if (Date.now() - cached.builtAt > MEDIA_INDEX_TTL_MS) {
    mediaIndexCache.delete(rootReal);
    return null;
  }
  if (cached.maxDepth < requiredDepth) {
    return null;
  }
  try {
    const st = statSync(rootReal);
    if (!st.isDirectory() || st.mtimeMs !== cached.rootMtimeMs) {
      mediaIndexCache.delete(rootReal);
      return null;
    }
    for (const item of cached.dirMtimes) {
      const dst = statSync(item.dir);
      if (dst.mtimeMs !== item.mtimeMs) {
        mediaIndexCache.delete(rootReal);
        return null;
      }
    }
  } catch {
    mediaIndexCache.delete(rootReal);
    return null;
  }
  return cached;
}
function pushIndexEntry(byBaseName, entry) {
  const key = normalizeBaseNameKey(entry.name);
  let bucket = byBaseName.get(key);
  if (!bucket) {
    bucket = [];
    byBaseName.set(key, bucket);
  }
  bucket.push(entry);
}
function buildMediaIndexSync(rootReal, maxDepth = MAX_INDEX_DEPTH, deadlineMs) {
  if (!isPathAllowedFast(rootReal))
    return null;
  let rootMtimeMs = 0;
  try {
    const st = statSync(rootReal);
    if (!st.isDirectory())
      return null;
    rootMtimeMs = st.mtimeMs;
  } catch {
    return null;
  }
  const byBaseName = new Map;
  const dirMtimes = [];
  const visitedDirs = new Set([rootReal]);
  const scan = new DirectoryScan;
  const stack = [{ dir: rootReal, depth: 0 }];
  let totalFiles = 0;
  let completed = true;
  while (stack.length > 0 && totalFiles < MAX_INDEX_FILES) {
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      completed = false;
      break;
    }
    if (scan.exhausted)
      break;
    const current = stack.pop();
    if (!current)
      continue;
    if (current.dir !== rootReal && dirMtimes.length < MAX_TRACKED_DIRS && (current.depth <= 1 || visitedDirs.size <= MAX_TRACKED_DIRS)) {
      try {
        dirMtimes.push({ dir: current.dir, mtimeMs: statSync(current.dir).mtimeMs });
      } catch {}
    }
    for (const entry of scan.read(current.dir)) {
      if (totalFiles >= MAX_INDEX_FILES) {
        completed = false;
        break;
      }
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        completed = false;
        break;
      }
      const name = entry.name;
      const fullPath = join(current.dir, name);
      if (entry.isSymbolicLink()) {
        const resolvedLink = resolveRealPathSafely(fullPath);
        if (!isPathInsideRoot(resolvedLink, rootReal) || !isPathAllowed(resolvedLink)) {
          continue;
        }
        try {
          const linkStat = statSync(resolvedLink);
          if (linkStat.isDirectory()) {
            if (current.depth < maxDepth && !SKIP_DIRS.has(name) && !visitedDirs.has(resolvedLink)) {
              visitedDirs.add(resolvedLink);
              stack.push({ dir: resolvedLink, depth: current.depth + 1 });
            }
          } else if (linkStat.isFile() && isMediaFilename(name)) {
            totalFiles += 1;
            pushIndexEntry(byBaseName, { path: resolvedLink, name, depth: current.depth });
          }
        } catch {}
        continue;
      }
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && !SKIP_DIRS.has(name) && isPathAllowedFast(fullPath)) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (entry.isFile() && isMediaFilename(name)) {
        totalFiles += 1;
        pushIndexEntry(byBaseName, { path: fullPath, name, depth: current.depth });
      }
    }
  }
  if (!completed) {
    return null;
  }
  const record = {
    rootReal,
    rootMtimeMs,
    dirMtimes,
    builtAt: Date.now(),
    maxDepth,
    byBaseName,
    totalFiles
  };
  putRecent(mediaIndexCache, rootReal, record, MAX_MEDIA_INDEX_ROOTS);
  return record;
}
async function warmMediaIndexAsync(rootDir, maxDepth = MAX_INDEX_DEPTH) {
  const trimmed = rootDir.trim();
  if (!trimmed || !isAbsolute(trimmed))
    return;
  let rootReal;
  try {
    rootReal = await realpathAsync(resolve(trimmed));
  } catch {
    return;
  }
  if (!isPathAllowedFast(rootReal))
    return;
  if (isBroadSystemDir(rootReal) || warmingMediaRoots.has(rootReal))
    return;
  if (getFreshMediaIndex(rootReal, maxDepth))
    return;
  warmingMediaRoots.add(rootReal);
  try {
    let rootMtimeMs = 0;
    try {
      const st = statSync(rootReal);
      if (!st.isDirectory())
        return;
      rootMtimeMs = st.mtimeMs;
    } catch {
      return;
    }
    const byBaseName = new Map;
    const dirMtimes = [];
    const visitedDirs = new Set([rootReal]);
    const scan = new DirectoryScan;
    const stack = [{ dir: rootReal, depth: 0 }];
    let totalFiles = 0;
    let dirCount = 0;
    while (!scan.exhausted && stack.length > 0 && totalFiles < MAX_INDEX_FILES) {
      const current = stack.pop();
      if (!current)
        continue;
      dirCount += 1;
      if (dirCount % 16 === 0) {
        await new Promise((resolveTick) => setImmediate(resolveTick));
      }
      if (current.dir !== rootReal && dirMtimes.length < MAX_TRACKED_DIRS && (current.depth <= 1 || visitedDirs.size <= MAX_TRACKED_DIRS)) {
        try {
          dirMtimes.push({ dir: current.dir, mtimeMs: statSync(current.dir).mtimeMs });
        } catch {}
      }
      for await (const entry of scan.readAsync(current.dir)) {
        if (totalFiles >= MAX_INDEX_FILES)
          break;
        const name = entry.name;
        const fullPath = join(current.dir, name);
        if (entry.isSymbolicLink()) {
          let resolvedLink;
          try {
            resolvedLink = await realpathAsync(fullPath);
          } catch {
            continue;
          }
          if (!isPathInsideRoot(resolvedLink, rootReal) || !isPathAllowed(resolvedLink)) {
            continue;
          }
          try {
            const linkStat = statSync(resolvedLink);
            if (linkStat.isDirectory()) {
              if (current.depth < maxDepth && !SKIP_DIRS.has(name) && !visitedDirs.has(resolvedLink)) {
                visitedDirs.add(resolvedLink);
                stack.push({ dir: resolvedLink, depth: current.depth + 1 });
              }
            } else if (linkStat.isFile() && isMediaFilename(name)) {
              totalFiles += 1;
              pushIndexEntry(byBaseName, { path: resolvedLink, name, depth: current.depth });
            }
          } catch {}
          continue;
        }
        if (entry.isDirectory()) {
          if (current.depth < maxDepth && !SKIP_DIRS.has(name) && isPathAllowedFast(fullPath)) {
            stack.push({ dir: fullPath, depth: current.depth + 1 });
          }
          continue;
        }
        if (entry.isFile() && isMediaFilename(name)) {
          totalFiles += 1;
          pushIndexEntry(byBaseName, { path: fullPath, name, depth: current.depth });
        }
      }
    }
    putRecent(mediaIndexCache, rootReal, {
      rootReal,
      rootMtimeMs,
      dirMtimes,
      builtAt: Date.now(),
      maxDepth,
      byBaseName,
      totalFiles
    }, MAX_MEDIA_INDEX_ROOTS);
  } finally {
    warmingMediaRoots.delete(rootReal);
  }
}
function lookupMediaInDir(rootDir, targetName, source, maxDepth = MAX_SCAN_DEPTH, deadlineMs) {
  const rootAbs = resolve(rootDir);
  if (!isPathAllowedFast(rootAbs) || !existsSync(rootAbs)) {
    return [];
  }
  const rootReal = resolveRealPathSafely(rootAbs);
  if (!isPathAllowed(rootReal)) {
    return [];
  }
  const cached = getFreshMediaIndex(rootReal, maxDepth);
  if (cached) {
    const key = normalizeBaseNameKey(targetName);
    const bucket = cached.byBaseName.get(key);
    if (!bucket || bucket.length === 0)
      return [];
    const hits = [];
    for (const entry of bucket) {
      if (hits.length >= MAX_CANDIDATES)
        break;
      if (entry.depth > maxDepth)
        continue;
      const candidate = toMediaCandidate(entry.path, source);
      if (candidate)
        hits.push(candidate);
    }
    return hits;
  }
  const built = buildMediaIndexSync(rootReal, Math.max(maxDepth, MAX_INDEX_DEPTH), deadlineMs);
  if (built) {
    const key = normalizeBaseNameKey(targetName);
    const bucket = built.byBaseName.get(key);
    if (!bucket || bucket.length === 0)
      return [];
    const hits = [];
    for (const entry of bucket) {
      if (hits.length >= MAX_CANDIDATES)
        break;
      if (entry.depth > maxDepth)
        continue;
      const candidate = toMediaCandidate(entry.path, source);
      if (candidate)
        hits.push(candidate);
    }
    return hits;
  }
  return scanMatchingMediaInDir(rootReal, targetName, source, maxDepth, deadlineMs);
}
function getBrainConvIndex(brainDir) {
  const rootAbs = resolve(brainDir);
  if (!isPathAllowedFast(rootAbs) || !existsSync(rootAbs)) {
    return [];
  }
  const brainReal = resolveRealPathSafely(rootAbs);
  if (!isPathAllowed(brainReal)) {
    return [];
  }
  let rootMtimeMs = 0;
  try {
    const st = statSync(brainReal);
    if (!st.isDirectory())
      return [];
    rootMtimeMs = st.mtimeMs;
  } catch {
    return [];
  }
  const cached = brainConvCache.get(brainReal);
  if (cached && Date.now() - cached.builtAt <= BRAIN_CACHE_TTL_MS && cached.rootMtimeMs === rootMtimeMs) {
    return cached.convDirs;
  }
  let entries;
  try {
    entries = readdirSync(brainReal, { withFileTypes: true });
  } catch {
    return [];
  }
  const convDirs = [];
  for (const entry of entries) {
    if (!entry.isDirectory())
      continue;
    if (SKIP_DIRS.has(entry.name) || entry.name === "tempmediaStorage")
      continue;
    const convDir = join(brainReal, entry.name);
    if (!isPathAllowedFast(convDir))
      continue;
    try {
      const convStat = statSync(convDir);
      const uploadedDir = join(convDir, ".user_uploaded");
      const hasUploaded = existsSync(uploadedDir);
      const tp = join(convDir, ".system_generated", "logs", "transcript.jsonl");
      const hasTranscript = existsSync(tp);
      convDirs.push({
        dir: convDir,
        mtimeMs: convStat.mtimeMs,
        uploadedDir: hasUploaded ? uploadedDir : null,
        transcriptPath: hasTranscript ? tp : null
      });
    } catch {}
  }
  convDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  putRecent(brainConvCache, brainReal, {
    brainReal,
    rootMtimeMs,
    builtAt: Date.now(),
    convDirs
  }, MAX_BRAIN_CONV_CACHE_ENTRIES);
  return convDirs;
}
function scanMatchingMediaInDir(rootDir, targetName, source, maxDepth = MAX_SCAN_DEPTH, deadlineMs) {
  const hits = [];
  const rootAbs = resolve(rootDir);
  if (!isPathAllowedFast(rootAbs) || !existsSync(rootAbs)) {
    return hits;
  }
  const stack = [{ dir: rootAbs, depth: 0 }];
  while (stack.length > 0 && hits.length < MAX_CANDIDATES) {
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      break;
    }
    const current = stack.pop();
    if (!current)
      continue;
    let entries;
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (hits.length >= MAX_CANDIDATES)
        break;
      if (deadlineMs !== undefined && Date.now() >= deadlineMs)
        break;
      const fullPath = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < maxDepth && !SKIP_DIRS.has(entry.name) && isPathAllowedFast(fullPath)) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (entry.isFile() && isSameFilename(entry.name, targetName)) {
        const candidate = toMediaCandidate(fullPath, source);
        if (candidate) {
          hits.push(candidate);
        }
      }
    }
  }
  return hits;
}
function scanBrainMediaCandidates(brainDir, targetName, deadlineMs) {
  const hits = [];
  const convDirs = getBrainConvIndex(brainDir);
  if (convDirs.length === 0) {
    return hits;
  }
  const seenPaths = new Set;
  const pushHit = (candidate) => {
    if (candidate && !seenPaths.has(candidate.path)) {
      seenPaths.add(candidate.path);
      hits.push(candidate);
    }
  };
  for (const { uploadedDir } of convDirs) {
    if (hits.length >= MAX_CANDIDATES || Date.now() >= deadlineMs) {
      break;
    }
    if (!uploadedDir)
      continue;
    try {
      for (const entry of readdirSync(uploadedDir, { withFileTypes: true })) {
        if (entry.isFile() && isSameFilename(entry.name, targetName)) {
          pushHit(toMediaCandidate(join(uploadedDir, entry.name), "brain"));
        }
      }
    } catch {}
  }
  if (hits.length > 0) {
    return hits;
  }
  for (const { dir: convDir } of convDirs) {
    if (hits.length >= MAX_CANDIDATES || Date.now() >= deadlineMs) {
      break;
    }
    const subHits = scanMatchingMediaInDir(convDir, targetName, "brain", 4, deadlineMs);
    for (const subHit of subHits) {
      pushHit(subHit);
      if (hits.length >= MAX_CANDIDATES)
        break;
    }
  }
  return hits;
}
async function findViaSpotlight(targetName) {
  if (process.platform !== "darwin" || !isSafeFilename(targetName)) {
    return [];
  }
  const escaped = targetName.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
  const query = `kMDItemFSName == "${escaped}"c`;
  try {
    const { stdout } = await execFileAsync("mdfind", [query], {
      encoding: "utf-8",
      timeout: 3000,
      maxBuffer: 2 * 1024 * 1024
    });
    const lines = stdout.split(`
`).map((line) => line.trim()).filter((line) => line.length > 0);
    const hits = [];
    for (const line of lines) {
      const candidate = toMediaCandidate(line, "spotlight");
      if (candidate) {
        hits.push(candidate);
      }
    }
    return hits;
  } catch (err) {
    console.error("[local-media-preview] Spotlight 查询失败:", err);
    return [];
  }
}
function isBroadSystemDir(dirPath, brainDir) {
  const realDir = resolveRealPathSafely(dirPath);
  const home = homedir();
  const broadRoots = [
    home,
    join(home, "Desktop"),
    join(home, "Documents"),
    join(home, "Downloads"),
    join(home, "Movies"),
    join(home, "Music")
  ].map((d) => resolveRealPathSafely(d));
  if (broadRoots.includes(realDir)) {
    return true;
  }
  if (brainDir) {
    const realBrain = resolveRealPathSafely(brainDir);
    if (realDir === realBrain || realDir.startsWith(`${realBrain}${sep}`)) {
      return true;
    }
  }
  return false;
}
function scanBrainUploadedCandidates(brainDir, targetName, deadlineMs) {
  const hits = [];
  const convDirs = getBrainConvIndex(brainDir);
  if (convDirs.length === 0) {
    return hits;
  }
  const seenPaths = new Set;
  for (const { uploadedDir } of convDirs) {
    if (hits.length >= MAX_CANDIDATES || Date.now() >= deadlineMs)
      break;
    if (!uploadedDir)
      continue;
    try {
      for (const entry of readdirSync(uploadedDir, { withFileTypes: true })) {
        if (entry.isFile() && isSameFilename(entry.name, targetName)) {
          const candidate = toMediaCandidate(join(uploadedDir, entry.name), "brain");
          if (candidate && !seenPaths.has(candidate.path)) {
            seenPaths.add(candidate.path);
            hits.push(candidate);
          }
        }
      }
    } catch {}
  }
  return hits;
}
function scanTranscriptMediaReferences(brainDir, targetName) {
  const hits = [];
  const convDirs = getBrainConvIndex(brainDir);
  if (convDirs.length === 0) {
    return { preferred: null, hits };
  }
  const transcripts = [];
  for (const entry of convDirs.slice(0, 30)) {
    const tp = entry.transcriptPath;
    if (!tp)
      continue;
    try {
      const st = statSync(tp);
      if (st.isFile() && st.size > 0) {
        transcripts.push({ path: tp, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch {}
  }
  transcripts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const topTranscripts = transcripts.slice(0, 10);
  const seenPaths = new Set;
  let preferred = null;
  const maxTailBytes = 128 * 1024;
  const fileUriRe = /file:\/\/\/[^\s"'<>\\\]]+/g;
  for (const item of topTranscripts) {
    if (hits.length >= MAX_CANDIDATES)
      break;
    const readLen = Math.min(item.size, maxTailBytes);
    const startOffset = item.size - readLen;
    let tailText = "";
    let fd = null;
    try {
      fd = openSync(item.path, "r");
      const buf = Buffer.alloc(readLen);
      readSync(fd, buf, 0, readLen, startOffset);
      tailText = buf.toString("utf-8");
    } catch {
      continue;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {}
      }
    }
    const matches = tailText.match(fileUriRe);
    if (!matches || matches.length === 0)
      continue;
    for (let i = matches.length - 1;i >= 0; i -= 1) {
      if (hits.length >= MAX_CANDIDATES)
        break;
      const rawMatch = matches[i].replace(/\)+$/, "");
      const decodedPath = resolveInputPath(rawMatch);
      if (!decodedPath || !isSameFilename(basename(decodedPath), targetName))
        continue;
      const candidate = toMediaCandidate(decodedPath, "transcript");
      if (!candidate)
        continue;
      if (!preferred) {
        preferred = { candidate, transcriptMtimeMs: item.mtimeMs };
      }
      if (!seenPaths.has(candidate.path)) {
        seenPaths.add(candidate.path);
        hits.push(candidate);
      }
    }
  }
  return { preferred, hits };
}
async function resolveMediaCandidates(params) {
  const deduped = new Map;
  const addCandidate = (candidate) => {
    if (!candidate)
      return false;
    if (!deduped.has(candidate.path)) {
      deduped.set(candidate.path, candidate);
      return true;
    }
    return false;
  };
  const rawUri = params.resourceUri?.trim() || "";
  const rawName = params.fileName?.trim() || "";
  if (rawUri) {
    const uriPath = resolveInputPath(rawUri);
    if (uriPath) {
      const hit = toMediaCandidate(uriPath, "uri");
      if (addCandidate(hit)) {
        const sorted2 = [...deduped.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
        return {
          strategy: "uri",
          bestPath: sorted2[0]?.path || "",
          candidates: sorted2.slice(0, MAX_CANDIDATES)
        };
      }
    }
  }
  let targetName = rawName ? basename(rawName) : "";
  if (!targetName && rawUri) {
    const cleanUri = rawUri.split(/[?#]/)[0] || "";
    const tail = cleanUri.split("/").pop() || "";
    try {
      targetName = decodeURIComponent(tail);
    } catch {
      targetName = tail;
    }
  }
  if (!targetName || !isSafeFilename(targetName) || !isMediaFilename(targetName)) {
    return { strategy: "none", bestPath: "", candidates: [] };
  }
  let preferredTranscript = null;
  if (params.brainDir && existsSync(params.brainDir)) {
    const transcriptRes = scanTranscriptMediaReferences(params.brainDir, targetName);
    preferredTranscript = transcriptRes.preferred;
    for (const hit of transcriptRes.hits) {
      addCandidate(hit);
    }
  }
  const recentFiles = params.recentFiles ?? [];
  const checkedDirs = new Set;
  for (const recent of recentFiles) {
    if (isSameFilename(basename(recent), targetName)) {
      addCandidate(toMediaCandidate(recent, "recent"));
    }
    const dir = dirname(recent);
    if (dir && !checkedDirs.has(dir)) {
      checkedDirs.add(dir);
      addCandidate(toMediaCandidate(join(dir, targetName), "recent"));
    }
  }
  const explicitRoots = params.roots ?? [];
  const activeProjectRoots = [];
  const seenActiveRoots = new Set;
  const pushActiveRoot = (rootDir) => {
    const trimmed = rootDir.trim();
    if (!trimmed)
      return;
    const real = resolveRealPathSafely(trimmed);
    if (seenActiveRoots.has(real) || !isPathAllowed(real) || !existsSync(real))
      return;
    try {
      if (!statSync(real).isDirectory())
        return;
    } catch {
      return;
    }
    seenActiveRoots.add(real);
    activeProjectRoots.push(real);
  };
  for (const rootDir of explicitRoots) {
    pushActiveRoot(rootDir);
  }
  const nonBroadRecentRoots = (params.recentRoots ?? []).filter((r) => !isBroadSystemDir(r, params.brainDir)).slice(0, 3);
  for (const rootDir of nonBroadRecentRoots) {
    pushActiveRoot(rootDir);
  }
  for (const recent of recentFiles) {
    if (!isSameFilename(basename(recent), targetName))
      continue;
    const projectKey = detectProjectForFile(recent, explicitRoots).projectKey;
    if (projectKey && !isBroadSystemDir(projectKey, params.brainDir)) {
      pushActiveRoot(projectKey);
    }
  }
  if (activeProjectRoots.length > 0) {
    const rootsDeadline = Date.now() + 250;
    for (const rootDir of activeProjectRoots) {
      if (Date.now() >= rootsDeadline)
        break;
      const hits = lookupMediaInDir(rootDir, targetName, "roots", MAX_SCAN_DEPTH, rootsDeadline);
      for (const hit of hits) {
        addCandidate(hit);
      }
    }
  }
  if (params.brainDir && existsSync(params.brainDir)) {
    const uploadedHits = scanBrainUploadedCandidates(params.brainDir, targetName, Date.now() + 120);
    for (const hit of uploadedHits) {
      addCandidate(hit);
    }
  }
  if (deduped.size > 0 && explicitRoots.length === 0 && !preferredTranscript && params.enableSpotlight !== false && process.platform === "darwin") {
    const spotlightHits = await findViaSpotlight(targetName);
    for (const hit of spotlightHits) {
      addCandidate(hit);
    }
  }
  if (deduped.size === 0) {
    if (params.enableSpotlight !== false && process.platform === "darwin") {
      const spotlightHits = await findViaSpotlight(targetName);
      for (const hit of spotlightHits) {
        addCandidate(hit);
      }
    }
    if (deduped.size === 0 && params.brainDir && existsSync(params.brainDir)) {
      const brainHits = scanBrainMediaCandidates(params.brainDir, targetName, Date.now() + 300);
      for (const hit of brainHits) {
        addCandidate(hit);
      }
    }
    if (deduped.size === 0) {
      const fallbackDeadline = Date.now() + 300;
      const scanSpecs = [];
      const seenRoots = new Set;
      const pushSpec = (dir, maxDepth) => {
        const real = resolveRealPathSafely(dir);
        if (!seenRoots.has(real) && isPathAllowed(real) && existsSync(real)) {
          seenRoots.add(real);
          scanSpecs.push({ dir: real, maxDepth });
        }
      };
      for (const savedRoot of params.recentRoots ?? []) {
        pushSpec(savedRoot, 5);
      }
      if (params.includeFallbackRoots !== false) {
        for (const fallback of getDefaultFallbackRoots()) {
          pushSpec(fallback.dir, fallback.maxDepth);
        }
      }
      for (const spec of scanSpecs) {
        if (Date.now() >= fallbackDeadline)
          break;
        const hits = lookupMediaInDir(spec.dir, targetName, "roots", spec.maxDepth, fallbackDeadline);
        for (const hit of hits) {
          addCandidate(hit);
        }
      }
    }
  }
  const allCandidates = [...deduped.values()];
  const maxMtimeMs = allCandidates.reduce((m, c) => Math.max(m, c.mtimeMs), 0);
  const pinPath = preferredTranscript && maxMtimeMs <= preferredTranscript.transcriptMtimeMs + 2000 ? preferredTranscript.candidate.path : "";
  allCandidates.sort((a, b) => {
    if (pinPath) {
      if (a.path === pinPath && b.path !== pinPath)
        return -1;
      if (b.path === pinPath && a.path !== pinPath)
        return 1;
    }
    return b.mtimeMs - a.mtimeMs;
  });
  const sorted = allCandidates.slice(0, MAX_CANDIDATES);
  return {
    strategy: sorted[0]?.source ?? "none",
    bestPath: sorted[0]?.path || "",
    candidates: sorted
  };
}
var JXA_LIST_OPEN_APPS = `
ObjC.import("AppKit");
function run(argv) {
  var filePath = argv[0];
  var url = $.NSURL.fileURLWithPath(filePath);
  var ws = $.NSWorkspace.sharedWorkspace;
  var defUrl = ws.URLForApplicationToOpenURL(url);
  var defPath = defUrl ? ObjC.unwrap(defUrl.path) : "";
  var appUrls = ws.URLsForApplicationsToOpenURL(url);
  var apps = [];
  if (appUrls) {
    for (var i = 0; i < appUrls.count; i++) {
      var p = ObjC.unwrap(appUrls.objectAtIndex(i).path);
      if (!p) continue;
      var bundle = $.NSBundle.bundleWithPath(p);
      var displayName = bundle ? bundle.objectForInfoDictionaryKey("CFBundleDisplayName") : null;
      var bundleName = bundle ? bundle.objectForInfoDictionaryKey("CFBundleName") : null;
      var rawName = displayName ? ObjC.unwrap(displayName) : (bundleName ? ObjC.unwrap(bundleName) : "");
      var bundleIdObj = bundle ? bundle.bundleIdentifier : null;
      var bundleId = bundleIdObj ? ObjC.unwrap(bundleIdObj) : "";
      apps.push({ path: p, name: rawName || "", bundleId: bundleId || "" });
    }
  }
  return JSON.stringify({ defaultPath: defPath || "", apps: apps });
}
`;
async function listOpenWithApps(absFilePath) {
  const validPath = validateMediaFilePath(absFilePath);
  if (process.platform !== "darwin") {
    return { defaultApp: null, apps: [], canReveal: false };
  }
  try {
    const { stdout } = await execFileAsync("osascript", ["-l", "JavaScript", "-e", JXA_LIST_OPEN_APPS, "--", validPath], { encoding: "utf-8", timeout: 3000, maxBuffer: 1024 * 1024 });
    const parsed = JSON.parse(stdout.trim() || "{}");
    const defaultPath = typeof parsed.defaultPath === "string" ? parsed.defaultPath : "";
    const seen = new Set;
    const normalized = [];
    for (const item of Array.isArray(parsed.apps) ? parsed.apps : []) {
      const appPath = typeof item?.path === "string" ? item.path.trim() : "";
      if (!appPath || seen.has(appPath) || !appPath.endsWith(".app"))
        continue;
      seen.add(appPath);
      const fallbackName = basename(appPath, ".app");
      const name = typeof item?.name === "string" && item.name.trim() ? item.name.trim() : fallbackName;
      const bundleId = typeof item?.bundleId === "string" ? item.bundleId.trim() : "";
      normalized.push({
        name,
        path: appPath,
        bundleId,
        isDefault: Boolean(defaultPath && appPath === defaultPath)
      });
    }
    if (defaultPath && !seen.has(defaultPath) && defaultPath.endsWith(".app") && existsSync(defaultPath)) {
      normalized.push({
        name: basename(defaultPath, ".app"),
        path: defaultPath,
        bundleId: "",
        isDefault: true
      });
    }
    normalized.sort((a, b) => {
      if (a.isDefault !== b.isDefault)
        return a.isDefault ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    const defaultApp = normalized.find((item) => item.isDefault) ?? normalized[0] ?? null;
    return { defaultApp, apps: normalized, canReveal: true };
  } catch (err) {
    console.error("[local-media-preview] 枚举打开方式应用失败:", err);
    return { defaultApp: null, apps: [], canReveal: true };
  }
}
async function openInExternalPlayer(absFilePath, options = {}) {
  const validPath = validateMediaFilePath(absFilePath);
  if (process.platform === "darwin") {
    if (options.reveal) {
      await execFileAsync("open", ["-R", validPath], { timeout: 5000 });
      return;
    }
    if (typeof options.appPath === "string" && options.appPath.trim()) {
      const targetApp = resolve(options.appPath.trim());
      if (!isAbsolute(targetApp) || !targetApp.endsWith(".app") || !existsSync(targetApp)) {
        throw new Error(`无效的应用路径：${options.appPath}`);
      }
      await execFileAsync("open", ["-a", targetApp, validPath], { timeout: 5000 });
      return;
    }
    if (typeof options.bundleId === "string" && options.bundleId.trim()) {
      const bundleId = options.bundleId.trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(bundleId)) {
        throw new Error(`无效的应用 Bundle ID：${bundleId}`);
      }
      await execFileAsync("open", ["-b", bundleId, validPath], { timeout: 5000 });
      return;
    }
    await execFileAsync("open", [validPath], { timeout: 5000 });
    return;
  }
  if (process.platform === "linux") {
    await execFileAsync("xdg-open", [validPath], { timeout: 5000 });
    return;
  }
  if (process.platform === "win32") {
    await execFileAsync("cmd", ["/c", "start", "", validPath], { timeout: 5000 });
    return;
  }
  throw new Error(`暂不支持在当前平台 (${process.platform}) 自动打开外部播放器`);
}

// src/tasks.ts
var tasks = {
  resolveMediaCandidates,
  listSiblingMediaFiles,
  warmMediaIndexAsync
};
serveTasks(tasks);
export {
  tasks
};
