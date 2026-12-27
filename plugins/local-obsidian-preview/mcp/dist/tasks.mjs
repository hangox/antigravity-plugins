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

// ../../../shared/reverse-index.ts
var byList = new WeakMap;
function lookupByName(list, key) {
  let index = byList.get(list);
  if (!index) {
    index = new Map;
    const add = (name, item) => {
      const bucket = index.get(name);
      if (bucket)
        bucket.push(item);
      else
        index.set(name, [item]);
    };
    for (const item of list) {
      add(item.nameLower, item);
      if (item.isMarkdown && item.nameLower !== item.stemLower)
        add(item.stemLower, item);
    }
    byList.set(list, index);
  }
  return index.get(key) ?? [];
}

// src/vault-scanner.ts
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync
} from "node:fs";
import { realpath as realpathAsync, stat as statAsync } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath as fileURLToPath2, pathToFileURL } from "node:url";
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

// src/vault-scanner.ts
var execFileAsync = promisify(execFile);
var MARKDOWN_EXT_SET = new Set([".md", ".markdown"]);
var IMAGE_EXT_SET = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".avif",
  ".gif",
  ".bmp",
  ".tif",
  ".tiff",
  ".ico",
  ".svg"
]);
var VIDEO_EXT_SET = new Set([
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
  ".mkv",
  ".ogv"
]);
var AUDIO_EXT_SET = new Set([
  ".mp3",
  ".wav",
  ".m4a",
  ".aac",
  ".flac",
  ".ogg",
  ".opus"
]);
var HTML_EXT_SET = new Set([".html", ".htm"]);
var CODE_EXT_SET = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".kts",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".zsh",
  ".bash",
  ".sql",
  ".css",
  ".scss",
  ".less",
  ".vue",
  ".svelte",
  ".astro",
  ".lua",
  ".r",
  ".dart",
  ".scala"
]);
var TEXT_EXT_SET = new Set([
  ".txt",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".conf",
  ".cfg",
  ".env",
  ".csv",
  ".tsv",
  ".xml",
  ".log",
  ".srt",
  ".vtt",
  ".ass"
]);
var ASSET_EXT_SET = new Set([
  ...IMAGE_EXT_SET,
  ...VIDEO_EXT_SET,
  ...AUDIO_EXT_SET,
  ".pdf"
]);
var IGNORED_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  ".obsidian",
  "__pycache__",
  ".build",
  "DerivedData",
  ".venv",
  "venv",
  ".next",
  ".nuxt",
  "target",
  ".stversions",
  ".stfolder",
  ".trash",
  ".cache",
  "local_cache",
  ".specstory",
  ".system_generated",
  ".user_uploaded",
  "browser_sandbox",
  "tempmediaStorage"
]);
var IGNORED_FILE_NAMES = new Set([
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini"
]);
var MAX_INDEX_DEPTH = 12;
var MAX_MARKDOWN_INDEX_FILES = 30000;
var MAX_ALL_INDEX_FILES = 50000;
var MAX_DIR_ENTRIES = 1500;
var MAX_HASH_FULL_BYTES = 4 * 1024 * 1024;
var HASH_EDGE_SAMPLE_BYTES = 64 * 1024;
var TITLE_PROBE_BYTES = 16 * 1024;
var MAX_VAULT_SEARCH_DEPTH = 10;
var INDEX_CACHE_TTL_MS = 30000;
var zhCollator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
function classifyFileKind(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (MARKDOWN_EXT_SET.has(ext))
    return "markdown";
  if (IMAGE_EXT_SET.has(ext))
    return "image";
  if (VIDEO_EXT_SET.has(ext))
    return "video";
  if (AUDIO_EXT_SET.has(ext))
    return "audio";
  if (HTML_EXT_SET.has(ext))
    return "html";
  if (ext === ".pdf")
    return "pdf";
  if (CODE_EXT_SET.has(ext))
    return "code";
  if (TEXT_EXT_SET.has(ext))
    return "text";
  return "other";
}
function matchesTreeScope(kind, scope = "all") {
  if (scope === "markdown")
    return kind === "markdown";
  if (scope === "media") {
    return kind === "image" || kind === "video" || kind === "audio" || kind === "pdf";
  }
  return true;
}
function collectBlockedPaths() {
  const home = homedir();
  const candidates = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".kube"),
    join(home, ".netrc"),
    join(home, ".gemini", "oauth_creds.json"),
    join(home, ".gemini", "google_accounts.json"),
    "/etc/shadow",
    "/etc/master.passwd",
    "/private/etc",
    "/etc",
    "/System"
  ];
  const result = new Set;
  for (const item of candidates) {
    const resolved = resolve(item);
    result.add(resolved);
    try {
      if (existsSync(resolved)) {
        result.add(realpathSync(resolved));
      }
    } catch {}
  }
  return [...result];
}
var BLOCKED_PATHS = collectBlockedPaths();
function resolveRealPathSafely(targetPath) {
  const resolved = resolve(targetPath);
  try {
    if (existsSync(resolved)) {
      return realpathSync(resolved);
    }
  } catch {}
  const missingParts = [];
  let cursor = resolved;
  while (true) {
    try {
      if (existsSync(cursor)) {
        const realBase = realpathSync(cursor);
        return missingParts.length > 0 ? join(realBase, ...missingParts.reverse()) : realBase;
      }
    } catch {}
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    missingParts.push(basename(cursor));
    cursor = parent;
  }
}
function isPathAllowedFast(absPath) {
  if (!absPath || absPath.includes("\x00")) {
    return false;
  }
  for (const blocked of BLOCKED_PATHS) {
    if (absPath === blocked || absPath.startsWith(`${blocked}${sep}`)) {
      return false;
    }
  }
  return true;
}
function isPathAllowed(absPath) {
  if (!absPath || typeof absPath !== "string" || absPath.includes("\x00")) {
    return false;
  }
  const resolved = resolve(absPath);
  if (!isPathAllowedFast(resolved)) {
    return false;
  }
  const realTarget = resolveRealPathSafely(resolved);
  return isPathAllowedFast(realTarget);
}
function isPathInsideRoot(targetPath, rootPath) {
  const realRoot = resolveRealPathSafely(rootPath);
  const realTarget = resolveRealPathSafely(targetPath);
  const rel = relative(realRoot, realTarget);
  if (rel === "") {
    return true;
  }
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function isOverlyBroadMountRoot(absDir) {
  const realDir = resolveRealPathSafely(absDir);
  const blockedExact = new Set([
    "/",
    "/Users",
    "/home",
    "/var",
    "/private",
    "/private/var",
    "/tmp",
    "/private/tmp",
    resolveRealPathSafely(tmpdir()),
    resolveRealPathSafely(homedir()),
    resolveRealPathSafely(join(homedir(), "Desktop")),
    resolveRealPathSafely(join(homedir(), "Downloads")),
    resolveRealPathSafely(join(homedir(), "Documents"))
  ]);
  return blockedExact.has(realDir);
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
  if (typeof rawInput !== "string") {
    return null;
  }
  const trimmed = stripOuterQuotes(rawInput.trim());
  if (!trimmed || trimmed.includes("\x00")) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const fsPath = fileURLToPath2(trimmed);
      return isAbsolute(fsPath) ? resolve(fsPath) : null;
    } catch {
      return null;
    }
  }
  if (/^antigravity-file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const decodedPath = decodeURIComponent(parsed.pathname);
      if (!decodedPath || decodedPath.includes("\x00")) {
        return null;
      }
      return isAbsolute(decodedPath) ? resolve(decodedPath) : null;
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
function isMarkdownFilename(filePath) {
  return MARKDOWN_EXT_SET.has(extname(filePath).toLowerCase());
}
function isSameFilename(a, b) {
  return a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
}
function toPosixRelativePath(rootDir, targetPath) {
  const realRoot = resolveRealPathSafely(rootDir);
  const realTarget = resolveRealPathSafely(targetPath);
  const rel = relative(realRoot, realTarget);
  return sep === "/" ? rel : rel.split(sep).join("/");
}
function stripMarkdownExt(nameOrPath) {
  return nameOrPath.replace(/\.(md|markdown)$/i, "");
}
function computeMountId(realRoot) {
  return createHash("sha256").update(realRoot).digest("hex").slice(0, 12);
}
function buildObsidianUri(vaultRoot, absFilePath) {
  const absRoot = resolve(vaultRoot);
  const absFile = resolve(absFilePath);
  const vaultName = basename(absRoot);
  const relPath = isPathInsideRoot(absFile, absRoot) ? toPosixRelativePath(absRoot, absFile) : basename(absFile);
  return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(relPath)}`;
}
function detectVaultRoot(absFileOrDir, knownRoots = [], brainDir) {
  const absTarget = resolve(absFileOrDir);
  let startDir = absTarget;
  try {
    if (existsSync(absTarget) && !statSync(absTarget).isDirectory()) {
      startDir = dirname(absTarget);
    } else if (!extname(absTarget)) {
      startDir = absTarget;
    } else {
      startDir = dirname(absTarget);
    }
  } catch {
    startDir = dirname(absTarget);
  }
  const realBrain = brainDir ? resolveRealPathSafely(brainDir) : "";
  const inBrain = Boolean(realBrain && isPathInsideRoot(startDir, realBrain));
  const canStepInto = (dir) => {
    if (!isPathAllowed(dir) || isOverlyBroadMountRoot(dir)) {
      return false;
    }
    if (realBrain && resolveRealPathSafely(dir) === realBrain) {
      return false;
    }
    return true;
  };
  let cursor = startDir;
  for (let depth = 0;depth < MAX_VAULT_SEARCH_DEPTH; depth += 1) {
    if (!canStepInto(cursor)) {
      break;
    }
    const obsidianDir = join(cursor, ".obsidian");
    try {
      if (existsSync(obsidianDir) && statSync(obsidianDir).isDirectory()) {
        return {
          vaultRoot: cursor,
          vaultName: basename(cursor) || cursor,
          hasObsidianConfig: true
        };
      }
    } catch {}
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  if (inBrain && realBrain) {
    const rel = relative(realBrain, resolveRealPathSafely(absTarget));
    const firstSeg = rel.split(sep).find((s) => s.length > 0 && s !== "..");
    if (firstSeg) {
      const convRoot = join(resolve(brainDir), firstSeg);
      if (existsSync(convRoot) && isPathInsideRoot(absTarget, convRoot)) {
        return {
          vaultRoot: convRoot,
          vaultName: basename(convRoot) || convRoot,
          hasObsidianConfig: false
        };
      }
    }
    return {
      vaultRoot: startDir,
      vaultName: basename(startDir) || startDir,
      hasObsidianConfig: false
    };
  }
  const matchedKnownRoots = [];
  for (const rawRoot of knownRoots) {
    const absRoot = resolve(rawRoot);
    if (!canStepInto(absRoot) || !existsSync(absRoot)) {
      continue;
    }
    try {
      if (!statSync(absRoot).isDirectory()) {
        continue;
      }
      if (isPathInsideRoot(absTarget, absRoot)) {
        matchedKnownRoots.push({ path: absRoot, realLen: resolveRealPathSafely(absRoot).length });
      }
    } catch {}
  }
  if (matchedKnownRoots.length > 0) {
    matchedKnownRoots.sort((a, b) => a.realLen - b.realLen);
    const chosen = matchedKnownRoots[0].path;
    return {
      vaultRoot: chosen,
      vaultName: basename(chosen) || chosen,
      hasObsidianConfig: false
    };
  }
  cursor = startDir;
  for (let depth = 0;depth < 8; depth += 1) {
    if (!canStepInto(cursor)) {
      break;
    }
    if (existsSync(join(cursor, ".git"))) {
      return {
        vaultRoot: cursor,
        vaultName: basename(cursor) || cursor,
        hasObsidianConfig: false
      };
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return {
    vaultRoot: startDir,
    vaultName: basename(startDir) || startDir,
    hasObsidianConfig: false
  };
}
var fingerprints = new Map;
function computeDocumentFingerprint(absFilePath) {
  if (!isPathAllowed(absFilePath)) {
    return { exists: false, size: 0, mtimeMs: 0, fingerprint: "forbidden" };
  }
  try {
    const st = statSync(absFilePath);
    if (!st.isFile()) {
      return { exists: false, size: 0, mtimeMs: 0, fingerprint: "missing" };
    }
    const key = [st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":");
    const cached = fingerprints.get(absFilePath);
    if (cached?.key === key)
      return cached.result;
    const hash = createHash("sha256");
    if (st.size <= MAX_HASH_FULL_BYTES) {
      hash.update(readFileSync(absFilePath));
    } else {
      const fd = openSync(absFilePath, "r");
      try {
        const headBuf = Buffer.allocUnsafe(Math.min(HASH_EDGE_SAMPLE_BYTES, st.size));
        const headRead = readSync(fd, headBuf, 0, headBuf.byteLength, 0);
        hash.update(headBuf.subarray(0, headRead));
        const tailStart = Math.max(0, st.size - HASH_EDGE_SAMPLE_BYTES);
        const tailBuf = Buffer.allocUnsafe(st.size - tailStart);
        const tailRead = readSync(fd, tailBuf, 0, tailBuf.byteLength, tailStart);
        hash.update(tailBuf.subarray(0, tailRead));
        hash.update(`:${st.size}:${Math.round(st.mtimeMs)}`);
      } finally {
        closeSync(fd);
      }
    }
    const shortHash = hash.digest("hex").slice(0, 16);
    const result = {
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      fingerprint: `${Math.round(st.mtimeMs)}:${st.size}:${shortHash}`
    };
    putRecent(fingerprints, absFilePath, { key, result }, 256);
    return result;
  } catch {
    return { exists: false, size: 0, mtimeMs: 0, fingerprint: "missing" };
  }
}
function extractDocumentTitle(absFilePath, content) {
  const fallback = stripMarkdownExt(basename(absFilePath));
  let snippet = "";
  if (typeof content === "string") {
    snippet = content.slice(0, TITLE_PROBE_BYTES);
  } else if (isPathAllowed(absFilePath)) {
    try {
      const fd = openSync(absFilePath, "r");
      try {
        const buf = Buffer.allocUnsafe(TITLE_PROBE_BYTES);
        const read = readSync(fd, buf, 0, TITLE_PROBE_BYTES, 0);
        snippet = buf.subarray(0, read).toString("utf-8");
      } finally {
        closeSync(fd);
      }
    } catch {
      return fallback;
    }
  }
  let body = snippet;
  const fmMatch = snippet.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const fmRaw = fmMatch[1];
    const titleMatch = fmRaw.match(/^title\s*:\s*(.+)$/m);
    if (titleMatch) {
      const rawTitle = stripOuterQuotes(titleMatch[1].trim());
      if (rawTitle) {
        return rawTitle;
      }
    }
    body = snippet.slice(fmMatch[0].length);
  }
  let inFence = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const h1Match = rawLine.match(/^#\s+(.+?)\s*#*$/);
    if (h1Match) {
      const text = h1Match[1].trim();
      if (text) {
        return text;
      }
    }
  }
  return fallback;
}
function buildMarkdownDocRecord(absFilePath, vaultRoot, content) {
  const absFile = resolve(absFilePath);
  const absRoot = resolve(vaultRoot);
  if (!isPathAllowed(absFile) || !existsSync(absFile)) {
    return null;
  }
  const fp = computeDocumentFingerprint(absFile);
  if (!fp.exists) {
    return null;
  }
  const relPath = isPathInsideRoot(absFile, absRoot) ? toPosixRelativePath(absRoot, absFile) : basename(absFile);
  return {
    path: absFile,
    relPath,
    vaultRoot: absRoot,
    vaultName: basename(absRoot) || absRoot,
    name: basename(absFile),
    title: extractDocumentTitle(absFile, content),
    size: fp.size,
    mtimeMs: fp.mtimeMs,
    fingerprint: fp.fingerprint,
    obsidianUri: buildObsidianUri(absRoot, absFile)
  };
}
function compareTreeNodes(a, b) {
  if (a.isDir !== b.isDir) {
    return a.isDir ? -1 : 1;
  }
  return zhCollator.compare(a.name, b.name);
}
function normalizeSafeRelDir(relDir) {
  const trimmed = relDir.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed || trimmed === ".") {
    return "";
  }
  if (trimmed.includes("\x00") || isAbsolute(trimmed)) {
    return null;
  }
  const parts = trimmed.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.some((p) => p === ".." || IGNORED_DIR_NAMES.has(p))) {
    return null;
  }
  return parts.join("/");
}
function listVaultDirectory(vaultRoot, relDir = "", scope = "all") {
  const absRoot = resolve(vaultRoot);
  const safeRelDir = normalizeSafeRelDir(relDir);
  if (safeRelDir === null) {
    return { vaultRoot: absRoot, relDir: "", entries: [], truncated: false };
  }
  const targetDir = safeRelDir ? join(absRoot, ...safeRelDir.split("/")) : absRoot;
  if (!isPathAllowed(targetDir) || !isPathInsideRoot(targetDir, absRoot)) {
    return { vaultRoot: absRoot, relDir: safeRelDir, entries: [], truncated: false };
  }
  let rawEntries;
  try {
    if (!statSync(targetDir).isDirectory()) {
      return { vaultRoot: absRoot, relDir: safeRelDir, entries: [], truncated: false };
    }
    rawEntries = new DirectoryScan().read(targetDir);
  } catch {
    return { vaultRoot: absRoot, relDir: safeRelDir, entries: [], truncated: false };
  }
  const realRoot = resolveRealPathSafely(absRoot);
  const nodes = [];
  let truncated = false;
  for (const entry of rawEntries) {
    if (nodes.length >= MAX_DIR_ENTRIES) {
      truncated = true;
      break;
    }
    if (IGNORED_FILE_NAMES.has(entry.name)) {
      continue;
    }
    const entryPath = join(targetDir, entry.name);
    const entryRelPath = safeRelDir ? `${safeRelDir}/${entry.name}` : entry.name;
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    let st;
    if (entry.isSymbolicLink()) {
      try {
        const realEntry = realpathSync(entryPath);
        if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
          continue;
        }
        st = statSync(realEntry);
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }
    } else if (!isPathAllowedFast(entryPath)) {
      continue;
    }
    if (isDir) {
      if (entry.name.startsWith(".") || IGNORED_DIR_NAMES.has(entry.name)) {
        continue;
      }
      nodes.push({
        name: entry.name,
        path: entryPath,
        relPath: entryRelPath,
        isDir: true,
        fileKind: undefined,
        hasChildren: true,
        loaded: false
      });
    } else if (isFile) {
      const fileKind = classifyFileKind(entry.name);
      if (!matchesTreeScope(fileKind, scope)) {
        continue;
      }
      const ext = extname(entry.name).toLowerCase();
      try {
        st = st ?? statSync(entryPath);
      } catch {}
      nodes.push({
        name: entry.name,
        path: entryPath,
        relPath: entryRelPath,
        isDir: false,
        ext,
        fileKind,
        size: st?.size,
        mtimeMs: st?.mtimeMs
      });
    }
  }
  nodes.sort(compareTreeNodes);
  return {
    vaultRoot: absRoot,
    relDir: safeRelDir,
    entries: nodes,
    truncated
  };
}
function buildInitialLazyTree(vaultRoot, activeRelPath = "", scope = "all") {
  const rootListing = listVaultDirectory(vaultRoot, "", scope);
  const topNodes = rootListing.entries;
  const cleanActive = activeRelPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanActive || cleanActive.includes("\x00")) {
    return topNodes;
  }
  const parts = cleanActive.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.length <= 1 || parts.some((p) => p === "..")) {
    return topNodes;
  }
  let currentLevel = topNodes;
  const ancestorParts = parts.slice(0, -1);
  let cursorRel = "";
  for (const seg of ancestorParts) {
    cursorRel = cursorRel ? `${cursorRel}/${seg}` : seg;
    const dirNode = currentLevel.find((n) => n.isDir && n.name === seg);
    if (!dirNode) {
      break;
    }
    const sub = listVaultDirectory(vaultRoot, cursorRel, scope);
    dirNode.children = sub.entries;
    dirNode.loaded = true;
    dirNode.hasChildren = sub.entries.length > 0;
    currentLevel = sub.entries;
  }
  return topNodes;
}
var MAX_VAULT_INDEX_ROOTS = 16;
var markdownIndexCache = new IndexCache(60000, (entry) => entry.files.length);
var allFileIndexCache = new IndexCache(1e5, (entry) => entry.files.length);
var warmingVaults = new Set;
function invalidateVaultIndex(vaultRoot) {
  if (!vaultRoot) {
    markdownIndexCache.clear();
    allFileIndexCache.clear();
    return;
  }
  const realRoot = resolveRealPathSafely(vaultRoot);
  markdownIndexCache.delete(realRoot);
  allFileIndexCache.delete(realRoot);
}
async function warmVaultIndexAsync(vaultRoot) {
  const absRoot = resolve(vaultRoot);
  if (!isPathAllowed(absRoot) || !existsSync(absRoot)) {
    return;
  }
  const realRoot = resolveRealPathSafely(absRoot);
  const now = Date.now();
  const mdCached = markdownIndexCache.get(realRoot);
  const allCached = allFileIndexCache.get(realRoot);
  if (mdCached && now - mdCached.createdAt < INDEX_CACHE_TTL_MS && allCached && now - allCached.createdAt < INDEX_CACHE_TTL_MS) {
    return;
  }
  if (warmingVaults.has(realRoot)) {
    return;
  }
  warmingVaults.add(realRoot);
  try {
    const mdFiles = [];
    const allFiles = [];
    const visitedSymlinkDirs = new Set([realRoot]);
    const scan = new DirectoryScan;
    const queue = [
      { dirPath: realRoot, relPrefix: "", depth: 0 }
    ];
    let processedDirs = 0;
    let cursor = 0;
    while (!scan.exhausted && cursor < queue.length && allFiles.length < MAX_ALL_INDEX_FILES) {
      const current = queue[cursor++];
      if (cursor >= 2048 && cursor * 2 >= queue.length) {
        queue.splice(0, cursor);
        cursor = 0;
      }
      if (current.depth > MAX_INDEX_DEPTH) {
        continue;
      }
      for await (const entry of scan.readAsync(current.dirPath)) {
        if (allFiles.length >= MAX_ALL_INDEX_FILES) {
          break;
        }
        if (IGNORED_FILE_NAMES.has(entry.name)) {
          continue;
        }
        const entryPath = join(current.dirPath, entry.name);
        const relPath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (entry.isSymbolicLink()) {
          try {
            const realEntry = await realpathAsync(entryPath);
            if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
              continue;
            }
            const st = await statAsync(realEntry);
            isDir = st.isDirectory();
            isFile = st.isFile();
            if (isDir) {
              if (visitedSymlinkDirs.has(realEntry))
                continue;
              visitedSymlinkDirs.add(realEntry);
            }
          } catch {
            continue;
          }
        } else if (!isPathAllowedFast(entryPath)) {
          continue;
        }
        if (isDir) {
          if (IGNORED_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) {
            continue;
          }
          queue.push({ dirPath: entryPath, relPrefix: relPath, depth: current.depth + 1 });
        } else if (isFile) {
          const ext = extname(entry.name).toLowerCase();
          const isMarkdown = MARKDOWN_EXT_SET.has(ext);
          const fileKind = isMarkdown ? "markdown" : classifyFileKind(entry.name);
          const nameLower = entry.name.normalize("NFC").toLowerCase();
          const stemLower = isMarkdown ? stripMarkdownExt(nameLower) : nameLower;
          const record = {
            path: join(realRoot, ...relPath.split("/")),
            relPath,
            relLower: relPath.normalize("NFC").toLowerCase(),
            name: entry.name,
            nameLower,
            stemLower,
            ext,
            fileKind,
            isMarkdown,
            isAsset: !isMarkdown && ASSET_EXT_SET.has(ext)
          };
          allFiles.push(record);
          if (isMarkdown && mdFiles.length < MAX_MARKDOWN_INDEX_FILES) {
            mdFiles.push(record);
          }
        }
      }
      processedDirs += 1;
      if (processedDirs % 16 === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }
    const finishedAt = Date.now();
    if (!markdownIndexCache.has(realRoot) || finishedAt - (markdownIndexCache.get(realRoot)?.createdAt ?? 0) >= INDEX_CACHE_TTL_MS) {
      putRecent(markdownIndexCache, realRoot, { createdAt: finishedAt, files: mdFiles }, MAX_VAULT_INDEX_ROOTS);
    }
    if (!allFileIndexCache.has(realRoot) || finishedAt - (allFileIndexCache.get(realRoot)?.createdAt ?? 0) >= INDEX_CACHE_TTL_MS) {
      putRecent(allFileIndexCache, realRoot, { createdAt: finishedAt, files: allFiles }, MAX_VAULT_INDEX_ROOTS);
    }
  } catch (err) {
    console.error("[local-obsidian-preview] 异步预热 Vault 索引失败:", err);
  } finally {
    warmingVaults.delete(realRoot);
  }
}
function buildVaultIndex(vaultRoot, options) {
  const absRoot = resolve(vaultRoot);
  if (!isPathAllowed(absRoot) || !existsSync(absRoot)) {
    return [];
  }
  const realRoot = resolveRealPathSafely(absRoot);
  const files = [];
  const visitedSymlinkDirs = new Set([realRoot]);
  const scan = new DirectoryScan;
  const walk = (dirPath, relPrefix, depth) => {
    if (depth > MAX_INDEX_DEPTH || files.length >= options.maxFiles) {
      return;
    }
    for (const entry of scan.read(dirPath)) {
      if (files.length >= options.maxFiles) {
        break;
      }
      if (IGNORED_FILE_NAMES.has(entry.name)) {
        continue;
      }
      const entryPath = join(dirPath, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
            continue;
          }
          const st = statSync(realEntry);
          isDir = st.isDirectory();
          isFile = st.isFile();
          if (isDir) {
            if (visitedSymlinkDirs.has(realEntry))
              continue;
            visitedSymlinkDirs.add(realEntry);
          }
        } catch {
          continue;
        }
      } else if (!isPathAllowedFast(entryPath)) {
        continue;
      }
      if (isDir) {
        if (IGNORED_DIR_NAMES.has(entry.name) || entry.name.startsWith(".")) {
          continue;
        }
        walk(entryPath, relPath, depth + 1);
      } else if (isFile) {
        const ext = extname(entry.name).toLowerCase();
        const isMarkdown = MARKDOWN_EXT_SET.has(ext);
        if (options.onlyMarkdown && !isMarkdown) {
          continue;
        }
        const fileKind = isMarkdown ? "markdown" : classifyFileKind(entry.name);
        const nameLower = entry.name.normalize("NFC").toLowerCase();
        const stemLower = isMarkdown ? stripMarkdownExt(nameLower) : nameLower;
        files.push({
          path: join(realRoot, ...relPath.split("/")),
          relPath,
          relLower: relPath.normalize("NFC").toLowerCase(),
          name: entry.name,
          nameLower,
          stemLower,
          ext,
          fileKind,
          isMarkdown,
          isAsset: !isMarkdown && ASSET_EXT_SET.has(ext)
        });
      }
    }
  };
  walk(realRoot, "", 0);
  return files;
}
function getMarkdownFileIndex(vaultRoot) {
  const realRoot = resolveRealPathSafely(vaultRoot);
  const cached = markdownIndexCache.get(realRoot);
  if (cached && Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS) {
    return cached.files;
  }
  const files = buildVaultIndex(realRoot, {
    onlyMarkdown: true,
    maxFiles: MAX_MARKDOWN_INDEX_FILES
  });
  putRecent(markdownIndexCache, realRoot, { createdAt: Date.now(), files }, MAX_VAULT_INDEX_ROOTS);
  return files;
}
function getAllFileIndex(vaultRoot) {
  const realRoot = resolveRealPathSafely(vaultRoot);
  const cached = allFileIndexCache.get(realRoot);
  if (cached && Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS) {
    return cached.files;
  }
  const files = buildVaultIndex(realRoot, {
    onlyMarkdown: false,
    maxFiles: MAX_ALL_INDEX_FILES
  });
  putRecent(allFileIndexCache, realRoot, { createdAt: Date.now(), files }, MAX_VAULT_INDEX_ROOTS);
  return files;
}
function pickDefaultMarkdownFromIndex(vaultRoot, recentFiles = []) {
  for (const recent of recentFiles) {
    if (recent && isPathAllowed(recent) && isMarkdownFilename(recent) && existsSync(recent)) {
      try {
        if (statSync(recent).isFile()) {
          return resolve(recent);
        }
      } catch {}
    }
  }
  const absRoot = resolve(vaultRoot);
  const top = listVaultDirectory(absRoot, "", "markdown").entries;
  const topReadme = top.find((n) => !n.isDir && /^readme\.(md|markdown)$/i.test(n.name));
  if (topReadme)
    return topReadme.path;
  const index = getMarkdownFileIndex(absRoot);
  if (index.length === 0)
    return null;
  const readmeRoot = index.find((n) => !n.relPath.includes("/") && /^readme\.(md|markdown)$/i.test(n.name));
  if (readmeRoot)
    return join(absRoot, ...readmeRoot.relPath.split("/"));
  const indexLike = index.find((n) => /^(00[-_]|index\.(md|markdown)$|readme\.(md|markdown)$)/i.test(n.name) || n.name.includes("总纲") || n.name.includes("索引"));
  if (indexLike)
    return join(absRoot, ...indexLike.relPath.split("/"));
  return join(absRoot, ...index[0].relPath.split("/"));
}
function searchVaultFiles(vaultRoot, query, scope = "all", limit = 120) {
  const absRoot = resolve(vaultRoot);
  const trimmed = query.trim();
  const safeLimit = Math.max(1, Math.min(limit, 300));
  if (!trimmed || !isPathAllowed(absRoot) || !existsSync(absRoot)) {
    return { vaultRoot: absRoot, query: trimmed, total: 0, items: [] };
  }
  const tokens = trimmed.normalize("NFC").toLowerCase().split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) {
    return { vaultRoot: absRoot, query: trimmed, total: 0, items: [] };
  }
  const source = scope === "markdown" ? getMarkdownFileIndex(absRoot) : getAllFileIndex(absRoot);
  const primary = tokens[0];
  const scored = [];
  for (const item of source) {
    if (!matchesTreeScope(item.fileKind, scope)) {
      continue;
    }
    let matchedAll = true;
    for (const token of tokens) {
      if (!item.relLower.includes(token)) {
        matchedAll = false;
        break;
      }
    }
    if (!matchedAll) {
      continue;
    }
    let score = 10;
    if (item.nameLower === primary || item.stemLower === primary) {
      score = 100;
    } else if (item.nameLower.startsWith(primary)) {
      score = 80;
    } else if (item.nameLower.includes(primary)) {
      score = 50;
    }
    scored.push({ score, item });
  }
  scored.sort((a, b) => {
    if (b.score !== a.score)
      return b.score - a.score;
    if (a.item.relPath.length !== b.item.relPath.length) {
      return a.item.relPath.length - b.item.relPath.length;
    }
    return zhCollator.compare(a.item.relPath, b.item.relPath);
  });
  const sliced = scored.slice(0, safeLimit);
  const items = sliced.map(({ item }) => {
    const absPath = join(absRoot, ...item.relPath.split("/"));
    let size;
    let mtimeMs;
    try {
      const st = statSync(absPath);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {}
    return {
      name: item.name,
      path: absPath,
      relPath: item.relPath,
      isDir: false,
      ext: item.ext,
      fileKind: item.fileKind,
      size,
      mtimeMs
    };
  });
  return {
    vaultRoot: absRoot,
    query: trimmed,
    total: scored.length,
    items
  };
}
function parseRawLinkSyntax(rawLink) {
  let trimmed = rawLink.trim();
  let isWikiLink = false;
  if (trimmed.startsWith("![[") && trimmed.endsWith("]]")) {
    trimmed = trimmed.slice(3, -2).trim();
    isWikiLink = true;
  } else if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
    trimmed = trimmed.slice(2, -2).trim();
    isWikiLink = true;
  }
  let alias;
  const pipeIdx = trimmed.indexOf("|");
  if (pipeIdx >= 0) {
    alias = trimmed.slice(pipeIdx + 1).trim();
    trimmed = trimmed.slice(0, pipeIdx).trim();
  }
  let heading;
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx >= 0) {
    heading = trimmed.slice(hashIdx + 1).trim() || undefined;
    trimmed = trimmed.slice(0, hashIdx).trim();
  }
  const safeDecode = (val) => {
    try {
      return decodeURIComponent(val);
    } catch {
      return val;
    }
  };
  return {
    target: safeDecode(trimmed),
    heading: heading ? safeDecode(heading) : undefined,
    alias: alias || undefined,
    isWikiLink
  };
}
function openMarkdown(path, root, maxBytes) {
  const content = readMarkdownFileSafely(path, maxBytes);
  return { content, doc: buildMarkdownDocRecord(path, root, content) };
}
function resolveLinks(links, sourceFilePath, vaultRoot) {
  const context = {};
  return links.map((link) => {
    const hit = resolveWikiOrRelativeLink({ link, sourceFilePath, vaultRoot }, context);
    return hit.isAsset && hit.targetPath ? hit.targetPath : null;
  });
}
function resolveWikiOrRelativeLink(params, context = {}) {
  const { link, sourceFilePath, vaultRoot, buildAssetUrl } = params;
  const absVaultRoot = resolve(vaultRoot);
  const absSource = resolve(sourceFilePath);
  const sourceDir = dirname(absSource);
  const realSourceDir = dirname(resolveRealPathSafely(absSource));
  const parsed = parseRawLinkSyntax(link);
  const { target, heading } = parsed;
  if (!target && heading) {
    const fileKind = classifyFileKind(absSource);
    return {
      found: true,
      targetPath: absSource,
      relPath: isPathInsideRoot(absSource, absVaultRoot) ? toPosixRelativePath(absVaultRoot, absSource) : basename(absSource),
      heading,
      isMarkdown: fileKind === "markdown",
      isAsset: false,
      fileKind,
      fileUri: pathToFileURL(absSource).href
    };
  }
  if (!target || target.includes("\x00")) {
    return { found: false };
  }
  if (/^(https?|mailto|tel|data|blob|javascript|obsidian):/i.test(target)) {
    return { found: false };
  }
  const normalizeForResult = (absTarget, candidates) => {
    const fileKind = classifyFileKind(absTarget);
    const isMd = fileKind === "markdown";
    const isAsset = !isMd;
    const relPath = isPathInsideRoot(absTarget, absVaultRoot) ? toPosixRelativePath(absVaultRoot, absTarget) : basename(absTarget);
    return {
      found: true,
      targetPath: absTarget,
      relPath,
      heading,
      isMarkdown: isMd,
      isAsset,
      fileKind,
      fileUri: pathToFileURL(absTarget).href,
      assetUrl: isAsset && buildAssetUrl ? buildAssetUrl(absTarget) : undefined,
      candidates: candidates && candidates.length > 1 ? candidates : undefined
    };
  };
  const checkSafeVaultFile = (candidate) => {
    const absCandidate = resolve(candidate);
    if (!isPathAllowed(absCandidate) || !isPathInsideRoot(absCandidate, absVaultRoot)) {
      return null;
    }
    try {
      if (!existsSync(absCandidate)) {
        return null;
      }
      const st = statSync(absCandidate);
      if (!st.isFile()) {
        return null;
      }
      const realCandidate = resolveRealPathSafely(absCandidate);
      if (!isPathAllowed(realCandidate) || !isPathInsideRoot(realCandidate, absVaultRoot)) {
        return null;
      }
      return realCandidate;
    } catch {
      return null;
    }
  };
  if (isAbsolute(target)) {
    const safeAbs = checkSafeVaultFile(target);
    return safeAbs ? normalizeForResult(safeAbs) : { found: false };
  }
  const directCandidates = [
    join(sourceDir, target),
    join(absVaultRoot, target)
  ];
  if (!extname(target)) {
    directCandidates.push(join(sourceDir, `${target}.md`));
    directCandidates.push(join(sourceDir, `${target}.markdown`));
    directCandidates.push(join(absVaultRoot, `${target}.md`));
    directCandidates.push(join(absVaultRoot, `${target}.markdown`));
  }
  for (const cand of directCandidates) {
    const safeHit = checkSafeVaultFile(cand);
    if (safeHit) {
      return normalizeForResult(safeHit);
    }
  }
  if (target.split("/").includes("..") || target.split("\\").includes("..")) {
    return { found: false };
  }
  const targetBase = basename(target);
  try {
    const dirs = context.dirs ??= readdirSync(sourceDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !IGNORED_DIR_NAMES.has(entry.name) && (["assets", "images", "img", "media", "attachments"].includes(entry.name) || entry.name.endsWith("-assets"))).map((entry) => entry.name);
    for (const name of dirs) {
      const probe = checkSafeVaultFile(join(sourceDir, name, target));
      if (probe) {
        return normalizeForResult(probe);
      }
      if (targetBase !== target) {
        const probeBase = checkSafeVaultFile(join(sourceDir, name, targetBase));
        if (probeBase) {
          return normalizeForResult(probeBase);
        }
      }
    }
  } catch {}
  const normTarget = target.replace(/\\/g, "/").replace(/^\.\//, "").normalize("NFC").toLowerCase();
  const normTargetNoExt = stripMarkdownExt(normTarget);
  const normBase = basename(normTarget);
  const normStem = stripMarkdownExt(normBase);
  const hasExt = extname(normBase).length > 0;
  const targetExt = extname(normBase).toLowerCase();
  const index = !hasExt || MARKDOWN_EXT_SET.has(targetExt) ? getMarkdownFileIndex(absVaultRoot) : getAllFileIndex(absVaultRoot);
  const searchInIndex = (files) => {
    const list = lookupByName(files, hasExt ? normBase : normStem);
    const exactRelMatches = list.filter((item) => {
      const relNoExt = item.isMarkdown ? stripMarkdownExt(item.relLower) : item.relLower;
      return item.relLower === normTarget || !hasExt && item.isMarkdown && relNoExt === normTargetNoExt;
    });
    if (exactRelMatches.length > 0) {
      return normalizeForResult(exactRelMatches[0].path, exactRelMatches.map((m) => m.path));
    }
    const suffixMatches = list.filter((item) => {
      const relNoExt = item.isMarkdown ? stripMarkdownExt(item.relLower) : item.relLower;
      return item.relLower.endsWith(`/${normTarget}`) || !hasExt && item.isMarkdown && relNoExt.endsWith(`/${normTargetNoExt}`);
    });
    if (suffixMatches.length > 0) {
      suffixMatches.sort((a, b) => sortCandidatesByProximity(a.path, b.path, realSourceDir));
      return normalizeForResult(suffixMatches[0].path, suffixMatches.map((m) => m.path));
    }
    const nameMatches = list.filter((item) => {
      if (hasExt) {
        return item.nameLower === normBase;
      }
      return item.isMarkdown ? item.stemLower === normStem : item.nameLower === normBase || item.stemLower === normStem;
    });
    if (nameMatches.length > 0) {
      nameMatches.sort((a, b) => sortCandidatesByProximity(a.path, b.path, realSourceDir));
      return normalizeForResult(nameMatches[0].path, nameMatches.map((m) => m.path));
    }
    return null;
  };
  const hit = searchInIndex(index);
  if (hit)
    return hit;
  if (!hasExt) {
    const fallbackHit = searchInIndex(getAllFileIndex(absVaultRoot));
    if (fallbackHit)
      return fallbackHit;
  }
  return { found: false };
}
function sortCandidatesByProximity(aPath, bPath, realSourceDir) {
  const realA = resolveRealPathSafely(aPath);
  const realB = resolveRealPathSafely(bPath);
  const aSame = dirname(realA) === realSourceDir ? 0 : 1;
  const bSame = dirname(realB) === realSourceDir ? 0 : 1;
  if (aSame !== bSame) {
    return aSame - bSame;
  }
  return relative(realSourceDir, realA).length - relative(realSourceDir, realB).length;
}
function verifyFileContentMatches(filePath, targetSize, targetHash) {
  if (!isPathAllowed(filePath) || !existsSync(filePath)) {
    return false;
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size !== targetSize) {
      return false;
    }
    const buf = readFileSync(filePath);
    if (buf.byteLength !== targetSize) {
      return false;
    }
    const digest = createHash("sha256").update(buf).digest("hex");
    return digest === targetHash.toLowerCase();
  } catch {
    return false;
  }
}
function findMarkdownCandidatesInRoots(roots, targetName, targetSize) {
  const hits = [];
  const seen = new Set;
  const hasSize = typeof targetSize === "number" && Number.isFinite(targetSize) && targetSize >= 0;
  const normTarget = targetName.normalize("NFC").toLowerCase();
  for (const rawRoot of roots) {
    const absRoot = resolveInputPath(rawRoot);
    if (!absRoot || !isPathAllowed(absRoot) || !existsSync(absRoot)) {
      continue;
    }
    try {
      if (!statSync(absRoot).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    const index = getMarkdownFileIndex(absRoot);
    for (const item of index) {
      if (item.nameLower !== normTarget) {
        continue;
      }
      if (hasSize) {
        try {
          if (statSync(item.path).size !== targetSize) {
            continue;
          }
        } catch {
          continue;
        }
      }
      const realKey = resolveRealPathSafely(item.path);
      if (!seen.has(realKey)) {
        seen.add(realKey);
        hits.push(join(absRoot, ...item.relPath.split("/")));
      }
    }
  }
  return hits;
}
function findMarkdownCandidatesInBrainDir(brainDir, targetName, targetSize, maxDepth = 5) {
  const MAX_HITS = 150;
  if (!brainDir || !targetName) {
    return [];
  }
  const absBrain = resolve(brainDir);
  if (!isPathAllowed(absBrain) || !existsSync(absBrain)) {
    return [];
  }
  const hasSize = typeof targetSize === "number" && Number.isFinite(targetSize) && targetSize >= 0;
  const isIgnoredInBrain = (dirName) => dirName !== ".user_uploaded" && IGNORED_DIR_NAMES.has(dirName);
  let topEntries;
  try {
    topEntries = readdirSync(absBrain, { withFileTypes: true });
  } catch {
    return [];
  }
  const convDirs = [];
  for (const entry of topEntries) {
    if (IGNORED_DIR_NAMES.has(entry.name))
      continue;
    const convPath = join(absBrain, entry.name);
    if (!isPathAllowedFast(convPath))
      continue;
    try {
      const st = statSync(convPath);
      if (st.isDirectory()) {
        convDirs.push({ path: convPath, mtimeMs: st.mtimeMs });
      }
    } catch {}
  }
  convDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const hits = [];
  const seenFiles = new Set;
  const visitedDirs = new Set;
  const pushHit = (filePath) => {
    if (hits.length >= MAX_HITS || !isPathAllowedFast(filePath))
      return;
    try {
      const st = statSync(filePath);
      if (!st.isFile() || hasSize && st.size !== targetSize)
        return;
      const realKey = resolveRealPathSafely(filePath);
      if (!seenFiles.has(realKey)) {
        seenFiles.add(realKey);
        hits.push(filePath);
      }
    } catch {}
  };
  const walk = (dirPath, convRoot, depth) => {
    if (depth > maxDepth || hits.length >= MAX_HITS)
      return;
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (hits.length >= MAX_HITS)
        break;
      const entryPath = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, convRoot)) {
            continue;
          }
          if (visitedDirs.has(realEntry))
            continue;
          const st = statSync(realEntry);
          if (st.isDirectory() && !isIgnoredInBrain(entry.name)) {
            visitedDirs.add(realEntry);
            walk(realEntry, convRoot, depth + 1);
          } else if (st.isFile() && isSameFilename(entry.name, targetName)) {
            pushHit(realEntry);
          }
        } catch {
          continue;
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (!isIgnoredInBrain(entry.name)) {
          walk(entryPath, convRoot, depth + 1);
        }
      } else if (entry.isFile() && isSameFilename(entry.name, targetName)) {
        pushHit(entryPath);
      }
    }
  };
  for (const conv of convDirs) {
    if (hits.length >= MAX_HITS)
      break;
    walk(conv.path, conv.path, 0);
  }
  return hits;
}
async function findMarkdownCandidatesViaSpotlight(targetName, targetSize) {
  if (process.platform !== "darwin" || !targetName || targetName.includes("/") || targetName.includes("\\") || /[\x00-\x1f\x7f]/.test(targetName) || !isMarkdownFilename(targetName)) {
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
    const seen = new Set;
    const matches = [];
    for (const rawLine of stdout.split(`
`)) {
      const candidate = rawLine.trim();
      if (!candidate || !isMarkdownFilename(candidate) || !isPathAllowed(candidate)) {
        continue;
      }
      if (!isSameFilename(basename(candidate), targetName)) {
        continue;
      }
      try {
        if (!existsSync(candidate))
          continue;
        const st = statSync(candidate);
        if (!st.isFile())
          continue;
        if (typeof targetSize === "number" && targetSize >= 0 && st.size !== targetSize) {
          continue;
        }
        const realKey = resolveRealPathSafely(candidate);
        if (seen.has(realKey))
          continue;
        seen.add(realKey);
        matches.push({ path: candidate, mtimeMs: st.mtimeMs });
      } catch {}
    }
    matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return matches.map((m) => m.path);
  } catch {
    return [];
  }
}
function readMarkdownFileSafely(absFilePath, maxBytes = 10 * 1024 * 1024) {
  const absFile = resolve(absFilePath);
  if (!isPathAllowed(absFile)) {
    throw new Error("安全限制：禁止访问系统敏感目录或凭据文件");
  }
  if (!existsSync(absFile)) {
    throw new Error(`文件不存在：${absFile}`);
  }
  const st = statSync(absFile);
  if (!st.isFile()) {
    throw new Error("目标路径不是普通文件");
  }
  if (st.size > maxBytes) {
    throw new Error(`文档体积超过上限（${Math.round(maxBytes / (1024 * 1024))} MiB）`);
  }
  return readFileSync(absFile, "utf-8");
}

// src/tasks.ts
var tasks = {
  warmVaultIndexAsync,
  computeDocumentFingerprint,
  buildInitialLazyTree,
  pickDefaultMarkdownFromIndex,
  findMarkdownCandidatesInRoots,
  findMarkdownCandidatesInBrainDir,
  listVaultDirectory,
  invalidateVaultIndex,
  searchVaultFiles,
  verifyFileContentMatches,
  resolveWikiOrRelativeLink,
  resolveLinks,
  readMarkdownFileSafely,
  openMarkdown
};
serveTasks(tasks);
export {
  tasks
};
