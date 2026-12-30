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

// src/scanner.ts
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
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

// src/scanner.ts
var execFileAsync = promisify(execFile);
var MAX_SCAN_DEPTH = 10;
var MAX_RESULT_FILES = 300;
var MAX_COLLECT_CANDIDATES = 1e4;
var INDEX_CACHE_TTL_MS = 30000;
var MAX_TITLE_CACHE_ENTRIES = 2000;
var TITLE_READ_BYTES = 8192;
var MAX_FINGERPRINT_SUBFILES = 100;
var IGNORED_DIR_NAMES = new Set([
  "node_modules",
  ".git",
  ".build",
  "DerivedData",
  ".venv",
  "__pycache__",
  ".next",
  ".nuxt",
  "target",
  "build",
  ".stversions",
  "local_cache",
  ".specstory",
  ".system_generated",
  ".user_uploaded",
  "browser_sandbox",
  "tempmediaStorage"
]);
function getBlockedPaths() {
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
  const normalized = new Set;
  for (const item of candidates) {
    const resolved = resolve(item);
    normalized.add(resolved);
    try {
      if (existsSync(resolved)) {
        normalized.add(realpathSync(resolved));
      }
    } catch {}
  }
  return [...normalized];
}
var BLOCKED_PATHS = getBlockedPaths();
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
function extractMaxParentRelativeDepth(htmlBuf, maxCap = 6) {
  const htmlText = htmlBuf.subarray(0, 512 * 1024).toString("utf-8");
  let maxDepth = 0;
  const patterns = [
    /(?:src|href|poster)\s*=\s*["']((?:\.\.\/)+)/gi,
    /url\(\s*["']?((?:\.\.\/)+)/gi
  ];
  for (const regex of patterns) {
    for (const match of htmlText.matchAll(regex)) {
      const prefix = match[1] ?? "";
      const depth = (prefix.match(/\.\.\//g) ?? []).length;
      if (depth > maxDepth) {
        maxDepth = depth;
      }
      if (maxDepth >= maxCap) {
        return maxCap;
      }
    }
  }
  return maxDepth;
}
function readFilePrefixSafely(absFilePath, maxBytes) {
  try {
    if (!existsSync(absFilePath))
      return null;
    const st = statSync(absFilePath);
    if (!st.isFile() || st.size === 0)
      return null;
    const readLen = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(readLen);
    const fd = openSync(absFilePath, "r");
    try {
      const bytesRead = readSync(fd, buf, 0, readLen, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}
function inferProjectMountRoot(absFilePath, htmlBuf, brainDir) {
  const fallbackDir = dirname(absFilePath);
  const realBrain = brainDir ? resolveRealPathSafely(brainDir) : "";
  if (brainDir && isPathInsideRoot(absFilePath, brainDir)) {
    const buf = htmlBuf ?? readFilePrefixSafely(absFilePath, 512 * 1024);
    if (!buf || extractMaxParentRelativeDepth(buf) === 0) {
      return fallbackDir;
    }
    const realHit = resolveRealPathSafely(absFilePath);
    const rel = relative(realBrain, realHit);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return fallbackDir;
    }
    const firstSegment = rel.split(sep).find((seg) => seg.length > 0);
    if (!firstSegment) {
      return fallbackDir;
    }
    const convRoot = join(resolve(brainDir), firstSegment);
    return isPathInsideRoot(absFilePath, convRoot) ? convRoot : fallbackDir;
  }
  const canStepInto = (dir) => {
    if (!isPathAllowed(dir) || isOverlyBroadMountRoot(dir)) {
      return false;
    }
    if (realBrain && resolveRealPathSafely(dir) === realBrain) {
      return false;
    }
    return true;
  };
  if (!canStepInto(fallbackDir)) {
    return fallbackDir;
  }
  let gitRoot = "";
  let cursor = fallbackDir;
  for (let i = 0;i < 8; i += 1) {
    if (existsSync(join(cursor, ".git"))) {
      gitRoot = cursor;
      break;
    }
    const parent = dirname(cursor);
    if (parent === cursor || !canStepInto(parent)) {
      break;
    }
    cursor = parent;
  }
  const probeBuf = htmlBuf ?? readFilePrefixSafely(absFilePath, 512 * 1024);
  const neededDepth = probeBuf ? extractMaxParentRelativeDepth(probeBuf) : 0;
  let relNeededRoot = fallbackDir;
  for (let i = 0;i < neededDepth; i += 1) {
    const parent = dirname(relNeededRoot);
    if (parent === relNeededRoot || !canStepInto(parent)) {
      break;
    }
    relNeededRoot = parent;
  }
  if (gitRoot) {
    return isPathInsideRoot(relNeededRoot, gitRoot) ? gitRoot : relNeededRoot;
  }
  return relNeededRoot;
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
      let decodedPath = parsed.pathname;
      try {
        decodedPath = decodeURIComponent(parsed.pathname);
      } catch {}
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
var HTML_FILE_VIEWER_EXTENSIONS = [".html", ".htm", ".HTML", ".HTM"];
function isSameFilename(a, b) {
  return a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
}
function isHtmlFilename(filePath) {
  const ext = extname(filePath).toLowerCase();
  return ext === ".html" || ext === ".htm";
}
function toPosixRelativePath(rootDir, filePath) {
  const rel = relative(rootDir, filePath);
  return sep === "/" ? rel : rel.split(sep).join("/");
}
function computeMountId(realRoot) {
  return createHash("sha256").update(realRoot).digest("hex").slice(0, 12);
}
function decodeHtmlEntities(input) {
  return input.replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&nbsp;/gi, " ").replace(/&#(\d+);/g, (_, dec) => {
    const code = Number(dec);
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
  }).replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
  });
}
var titleCache = new Map;
function extractHtmlTitle(filePath, meta) {
  const fallback = basename(filePath);
  let mtimeMs = meta?.mtimeMs;
  let size = meta?.size;
  if (mtimeMs === undefined || size === undefined) {
    try {
      const st = statSync(filePath);
      if (!st.isFile())
        return fallback;
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      return fallback;
    }
  }
  const cached = titleCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.title;
  }
  let fd = null;
  let title = fallback;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(TITLE_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, TITLE_READ_BYTES, 0);
    if (bytesRead > 0) {
      const snippet = buf.subarray(0, bytesRead).toString("utf-8");
      const match = snippet.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
      if (match) {
        const cleaned = decodeHtmlEntities(match[1]).replace(/\s+/g, " ").trim();
        if (cleaned) {
          title = cleaned;
        }
      }
    }
  } catch {
    title = fallback;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  if (titleCache.size >= MAX_TITLE_CACHE_ENTRIES) {
    const oldestKey = titleCache.keys().next().value;
    if (oldestKey !== undefined) {
      titleCache.delete(oldestKey);
    }
  }
  titleCache.set(filePath, { mtimeMs, size, title });
  return title;
}
function computeHtmlPriority(absPath) {
  const norm = absPath.replace(/\\/g, "/").toLowerCase();
  if (norm.includes("/output/design/") || norm.endsWith("/output/design")) {
    return 100;
  }
  if (norm.includes("/output/qa-reports/") || norm.includes("/qa-reports/") || norm.includes("/qa-report/")) {
    return 90;
  }
  if (norm.includes("/design/")) {
    return 75;
  }
  if (norm.includes("preview") || norm.includes("report")) {
    return 60;
  }
  return 10;
}
function buildHtmlFileRecord(absFilePath, rootDir) {
  if (!isPathAllowed(absFilePath) || !isPathInsideRoot(absFilePath, rootDir)) {
    return null;
  }
  try {
    const st = statSync(absFilePath);
    if (!st.isFile()) {
      return null;
    }
    const relPath = toPosixRelativePath(rootDir, absFilePath);
    const slashIdx = relPath.lastIndexOf("/");
    const dirGroup = slashIdx > 0 ? relPath.slice(0, slashIdx) : ".";
    return {
      path: absFilePath,
      root: rootDir,
      relPath,
      name: basename(absFilePath),
      dirGroup,
      title: extractHtmlTitle(absFilePath, { mtimeMs: st.mtimeMs, size: st.size }),
      size: st.size,
      mtimeMs: st.mtimeMs,
      priority: computeHtmlPriority(absFilePath)
    };
  } catch {
    return null;
  }
}
var MAX_HTML_INDEX_ROOTS = 16;
var MAX_BRAIN_CACHE_DIRS = 8;
var htmlIndexCache = new IndexCache(40000, (entry) => entry.files.length);
var warmingHtmlRoots = new Set;
function buildLightHtmlRecord(absFilePath, realFilePath, rootDir, relPath, st) {
  const slashIdx = relPath.lastIndexOf("/");
  return {
    path: absFilePath,
    realPath: realFilePath,
    root: rootDir,
    relPath,
    name: basename(absFilePath),
    dirGroup: slashIdx > 0 ? relPath.slice(0, slashIdx) : ".",
    size: st.size,
    mtimeMs: st.mtimeMs,
    priority: computeHtmlPriority(absFilePath)
  };
}
function getHtmlDirectoryIndex(rootDir, maxDepth) {
  const realRoot = resolveRealPathSafely(rootDir);
  let rootMtimeMs = 0;
  try {
    rootMtimeMs = statSync(realRoot).mtimeMs;
  } catch {
    return [];
  }
  const cached = htmlIndexCache.get(realRoot);
  if (cached && Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS && cached.rootMtimeMs === rootMtimeMs && cached.maxDepth >= maxDepth) {
    if (cached.files.length > 0 && cached.files[0].root !== rootDir) {
      return cached.files.map((item) => ({
        ...item,
        root: rootDir,
        path: join(rootDir, ...item.relPath.split("/"))
      }));
    }
    return cached.files;
  }
  const files = [];
  const seenFiles = new Set;
  const visitedSymlinkDirs = new Set([realRoot]);
  const scan = new DirectoryScan;
  const walk = (dirPath, relPrefix, depth) => {
    if (depth > maxDepth || files.length >= MAX_COLLECT_CANDIDATES) {
      return;
    }
    for (const entry of scan.read(dirPath)) {
      if (files.length >= MAX_COLLECT_CANDIDATES) {
        break;
      }
      const entryPath = join(dirPath, entry.name);
      const entryRelPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
            continue;
          }
          const st = statSync(realEntry);
          if (st.isDirectory()) {
            if (!IGNORED_DIR_NAMES.has(entry.name) && !visitedSymlinkDirs.has(realEntry)) {
              visitedSymlinkDirs.add(realEntry);
              walk(realEntry, entryRelPath, depth + 1);
            }
          } else if (st.isFile() && isHtmlFilename(entry.name) && !seenFiles.has(realEntry)) {
            seenFiles.add(realEntry);
            files.push(buildLightHtmlRecord(entryPath, realEntry, rootDir, entryRelPath, st));
          }
        } catch {
          continue;
        }
        continue;
      }
      if (!isPathAllowedFast(entryPath)) {
        continue;
      }
      if (entry.isDirectory()) {
        if (!IGNORED_DIR_NAMES.has(entry.name)) {
          walk(entryPath, entryRelPath, depth + 1);
        }
      } else if (entry.isFile() && isHtmlFilename(entry.name)) {
        try {
          const st = statSync(entryPath);
          const realFile = join(realRoot, ...entryRelPath.split("/"));
          if (!seenFiles.has(realFile)) {
            seenFiles.add(realFile);
            files.push(buildLightHtmlRecord(entryPath, realFile, rootDir, entryRelPath, st));
          }
        } catch {}
      }
    }
  };
  walk(rootDir, "", 0);
  putRecent(htmlIndexCache, realRoot, {
    createdAt: Date.now(),
    rootMtimeMs,
    maxDepth,
    files
  }, MAX_HTML_INDEX_ROOTS);
  return files;
}
async function warmHtmlIndexAsync(rootDir, maxDepth = MAX_SCAN_DEPTH) {
  const absRoot = resolveInputPath(rootDir) ?? (isAbsolute(rootDir) ? resolve(rootDir) : null);
  if (!absRoot || !isPathAllowed(absRoot) || !existsSync(absRoot) || isOverlyBroadMountRoot(absRoot)) {
    return;
  }
  const realRoot = resolveRealPathSafely(absRoot);
  let rootMtimeMs = 0;
  try {
    const st = await statAsync(realRoot);
    if (!st.isDirectory())
      return;
    rootMtimeMs = st.mtimeMs;
  } catch {
    return;
  }
  const cached = htmlIndexCache.get(realRoot);
  if (cached && Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS && cached.rootMtimeMs === rootMtimeMs && cached.maxDepth >= maxDepth) {
    return;
  }
  if (warmingHtmlRoots.has(realRoot)) {
    return;
  }
  warmingHtmlRoots.add(realRoot);
  try {
    const files = [];
    const seenFiles = new Set;
    const visitedSymlinkDirs = new Set([realRoot]);
    const scan = new DirectoryScan;
    const queue = [
      { dirPath: absRoot, relPrefix: "", depth: 0 }
    ];
    let processedDirs = 0;
    let cursor = 0;
    while (!scan.exhausted && cursor < queue.length && files.length < MAX_COLLECT_CANDIDATES) {
      const current = queue[cursor++];
      if (cursor >= 2048 && cursor * 2 >= queue.length) {
        queue.splice(0, cursor);
        cursor = 0;
      }
      if (current.depth > maxDepth) {
        continue;
      }
      for await (const entry of scan.readAsync(current.dirPath)) {
        if (files.length >= MAX_COLLECT_CANDIDATES)
          break;
        const entryPath = join(current.dirPath, entry.name);
        const entryRelPath = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          try {
            const realEntry = await realpathAsync(entryPath);
            if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, realRoot)) {
              continue;
            }
            const st = await statAsync(realEntry);
            if (st.isDirectory()) {
              if (!IGNORED_DIR_NAMES.has(entry.name) && !visitedSymlinkDirs.has(realEntry)) {
                visitedSymlinkDirs.add(realEntry);
                queue.push({ dirPath: realEntry, relPrefix: entryRelPath, depth: current.depth + 1 });
              }
            } else if (st.isFile() && isHtmlFilename(entry.name) && !seenFiles.has(realEntry)) {
              seenFiles.add(realEntry);
              files.push(buildLightHtmlRecord(entryPath, realEntry, absRoot, entryRelPath, st));
            }
          } catch {
            continue;
          }
          continue;
        }
        if (!isPathAllowedFast(entryPath)) {
          continue;
        }
        if (entry.isDirectory()) {
          if (!IGNORED_DIR_NAMES.has(entry.name)) {
            queue.push({ dirPath: entryPath, relPrefix: entryRelPath, depth: current.depth + 1 });
          }
        } else if (entry.isFile() && isHtmlFilename(entry.name)) {
          try {
            const st = await statAsync(entryPath);
            const realFile = join(realRoot, ...entryRelPath.split("/"));
            if (!seenFiles.has(realFile)) {
              seenFiles.add(realFile);
              files.push(buildLightHtmlRecord(entryPath, realFile, absRoot, entryRelPath, st));
            }
          } catch {}
        }
      }
      processedDirs += 1;
      if (processedDirs % 16 === 0) {
        await new Promise((r) => setImmediate(r));
      }
    }
    putRecent(htmlIndexCache, realRoot, {
      createdAt: Date.now(),
      rootMtimeMs,
      maxDepth,
      files
    }, MAX_HTML_INDEX_ROOTS);
  } catch (err) {
    console.error("[local-html-preview] 异步预热 HTML 索引失败:", err);
  } finally {
    warmingHtmlRoots.delete(realRoot);
  }
}
function scanHtmlFiles(rawInputs, options = {}) {
  const maxDepth = options.maxDepth ?? MAX_SCAN_DEPTH;
  const maxResults = options.maxResults ?? MAX_RESULT_FILES;
  const byRealPath = new Map;
  for (const rawInput of rawInputs) {
    if (byRealPath.size >= MAX_COLLECT_CANDIDATES) {
      break;
    }
    const resolved = resolveInputPath(rawInput) ?? (isAbsolute(rawInput) ? resolve(rawInput) : null);
    if (!resolved || !isPathAllowed(resolved) || !existsSync(resolved)) {
      continue;
    }
    try {
      const st = lstatSync(resolved);
      const realSt = st.isSymbolicLink() ? statSync(resolved) : st;
      if (realSt.isDirectory()) {
        const indexed = getHtmlDirectoryIndex(resolved, maxDepth);
        for (const item of indexed) {
          if (byRealPath.size >= MAX_COLLECT_CANDIDATES)
            break;
          if (!byRealPath.has(item.realPath)) {
            byRealPath.set(item.realPath, item);
          }
        }
      } else if (realSt.isFile() && isHtmlFilename(resolved)) {
        const realFile = resolveRealPathSafely(resolved);
        if (!byRealPath.has(realFile)) {
          byRealPath.set(realFile, buildLightHtmlRecord(resolved, realFile, dirname(resolved), basename(resolved), realSt));
        }
      }
    } catch {}
  }
  return [...byRealPath.values()].sort((a, b) => {
    if (b.priority !== a.priority) {
      return b.priority - a.priority;
    }
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs;
    }
    return a.relPath.localeCompare(b.relPath);
  }).slice(0, maxResults).map((item) => ({
    path: item.path,
    root: item.root,
    relPath: item.relPath,
    name: item.name,
    dirGroup: item.dirGroup,
    title: extractHtmlTitle(item.path, { mtimeMs: item.mtimeMs, size: item.size }),
    size: item.size,
    mtimeMs: item.mtimeMs,
    priority: item.priority
  }));
}
function verifyFileContentMatches(filePath, targetSize, targetHash) {
  if (!isPathAllowed(filePath) || !existsSync(filePath)) {
    return null;
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size !== targetSize) {
      return null;
    }
    const buf = readFileSync(filePath);
    if (buf.byteLength !== targetSize) {
      return null;
    }
    const digest = createHash("sha256").update(buf).digest("hex");
    return digest === targetHash ? buf : null;
  } catch {
    return null;
  }
}
var WATCH_SUBDIRS = ["images", "img", "screenshots", "qa-shots", "assets", "css", "js", "media", "static"];
var previewCache = new Map;
function computePreviewFingerprint(htmlPath) {
  if (!isPathAllowed(htmlPath)) {
    return { exists: false, mtimeMs: 0, fingerprint: "forbidden" };
  }
  try {
    const st = statSync(htmlPath);
    if (!st.isFile()) {
      return { exists: false, mtimeMs: 0, fingerprint: "missing" };
    }
    let maxMtime = st.mtimeMs;
    let fileCount = 1;
    let totalSize = st.size;
    const parentDir = dirname(htmlPath);
    const dirs = [parentDir, ...WATCH_SUBDIRS.map((sub) => join(parentDir, sub))];
    const signature = [st.ino, st.mtimeMs, st.ctimeMs, st.size, ...dirs.map((dir) => {
      try {
        const meta = statSync(dir, { bigint: true, throwIfNoEntry: false });
        return meta ? [meta.ino, meta.mtimeNs, meta.ctimeNs, meta.size].join("/") : "";
      } catch {
        return "";
      }
    })].join(":");
    const cached = previewCache.get(htmlPath);
    if (cached?.signature === signature && Date.now() < cached.expires)
      return cached.result;
    const collectDir = (dir, limit) => {
      let checked = 0;
      try {
        const entries = new DirectoryScan().read(dir);
        for (const entry of entries) {
          if (checked >= limit) {
            break;
          }
          if (entry.isFile() || entry.isSymbolicLink()) {
            const p = join(dir, entry.name);
            if (!isPathAllowed(p)) {
              continue;
            }
            try {
              const est = statSync(p);
              if (est.isFile()) {
                fileCount += 1;
                totalSize += est.size;
                if (est.mtimeMs > maxMtime) {
                  maxMtime = est.mtimeMs;
                }
                checked += 1;
              }
            } catch {}
          }
        }
      } catch {}
    };
    collectDir(parentDir, MAX_FINGERPRINT_SUBFILES);
    for (const sub of WATCH_SUBDIRS) {
      const subPath = join(parentDir, sub);
      if (existsSync(subPath)) {
        collectDir(subPath, MAX_FINGERPRINT_SUBFILES);
      }
    }
    const result = {
      exists: true,
      mtimeMs: st.mtimeMs,
      fingerprint: `${fileCount}:${maxMtime}:${totalSize}:${st.mtimeMs}:${st.ctimeMs}`
    };
    putRecent(previewCache, htmlPath, { signature, expires: Date.now() + 1e4, result }, 128);
    return result;
  } catch {
    return { exists: false, mtimeMs: 0, fingerprint: "missing" };
  }
}
var brainConvDirsCache = new Map;
function getSortedBrainConvDirs(absBrainDir) {
  let brainMtimeMs = 0;
  try {
    const st = statSync(absBrainDir);
    if (!st.isDirectory())
      return [];
    brainMtimeMs = st.mtimeMs;
  } catch {
    return [];
  }
  const cached = brainConvDirsCache.get(absBrainDir);
  if (cached && Date.now() - cached.createdAt < INDEX_CACHE_TTL_MS && cached.brainMtimeMs === brainMtimeMs) {
    return cached.dirs;
  }
  let topEntries;
  try {
    topEntries = readdirSync(absBrainDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const convDirs = [];
  for (const entry of topEntries) {
    if (IGNORED_DIR_NAMES.has(entry.name)) {
      continue;
    }
    const convPath = join(absBrainDir, entry.name);
    if (!isPathAllowedFast(convPath)) {
      continue;
    }
    try {
      if (entry.isSymbolicLink()) {
        if (!isPathAllowed(convPath) || !isPathInsideRoot(convPath, absBrainDir)) {
          continue;
        }
        const st = statSync(convPath);
        if (st.isDirectory()) {
          convDirs.push({ path: convPath, mtimeMs: st.mtimeMs });
        }
      } else if (entry.isDirectory()) {
        const st = statSync(convPath);
        convDirs.push({ path: convPath, mtimeMs: st.mtimeMs });
      }
    } catch {}
  }
  convDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  putRecent(brainConvDirsCache, absBrainDir, {
    createdAt: Date.now(),
    brainMtimeMs,
    dirs: convDirs
  }, MAX_BRAIN_CACHE_DIRS);
  return convDirs;
}
function findHtmlCandidatesInBrainDir(brainDir, targetName, targetSize, maxDepth = 5) {
  const MAX_HITS = 200;
  if (!brainDir || !targetName || targetSize !== undefined && targetSize < 0) {
    return [];
  }
  const hasTargetSize = typeof targetSize === "number" && Number.isFinite(targetSize) && targetSize >= 0;
  const isIgnoredInBrain = (dirName) => dirName !== ".user_uploaded" && IGNORED_DIR_NAMES.has(dirName);
  const absBrainDir = resolve(brainDir);
  if (!isPathAllowed(absBrainDir) || !existsSync(absBrainDir)) {
    return [];
  }
  const convDirs = getSortedBrainConvDirs(absBrainDir);
  const hits = [];
  const seenFiles = new Set;
  const visitedSymlinkDirs = new Set;
  const pushMatchedFile = (filePath) => {
    if (hits.length >= MAX_HITS || !isPathAllowedFast(filePath)) {
      return;
    }
    try {
      const st = statSync(filePath);
      if (!st.isFile() || hasTargetSize && st.size !== targetSize) {
        return;
      }
      const realFile = resolveRealPathSafely(filePath);
      if (!seenFiles.has(realFile)) {
        seenFiles.add(realFile);
        hits.push(filePath);
      }
    } catch {}
  };
  const walkConvDir = (dirPath, convRoot, depth) => {
    if (depth > maxDepth || hits.length >= MAX_HITS) {
      return;
    }
    let entries;
    try {
      entries = readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (hits.length >= MAX_HITS) {
        break;
      }
      const entryPath = join(dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          const realEntry = realpathSync(entryPath);
          if (!isPathAllowedFast(realEntry) || !isPathInsideRoot(realEntry, convRoot)) {
            continue;
          }
          const st = statSync(realEntry);
          if (st.isDirectory()) {
            if (!isIgnoredInBrain(entry.name) && !visitedSymlinkDirs.has(realEntry)) {
              visitedSymlinkDirs.add(realEntry);
              walkConvDir(realEntry, convRoot, depth + 1);
            }
          } else if (st.isFile() && isSameFilename(entry.name, targetName)) {
            pushMatchedFile(entryPath);
          }
        } catch {}
        continue;
      }
      if (entry.isDirectory()) {
        if (!isIgnoredInBrain(entry.name)) {
          walkConvDir(entryPath, convRoot, depth + 1);
        }
      } else if (entry.isFile() && isSameFilename(entry.name, targetName)) {
        pushMatchedFile(entryPath);
      }
    }
  };
  for (const conv of convDirs) {
    if (hits.length >= MAX_HITS) {
      break;
    }
    const uploadedDir = join(conv.path, ".user_uploaded");
    if (existsSync(uploadedDir)) {
      try {
        for (const entry of readdirSync(uploadedDir, { withFileTypes: true })) {
          if (entry.isFile() && isSameFilename(entry.name, targetName)) {
            pushMatchedFile(join(uploadedDir, entry.name));
          }
        }
      } catch {}
    }
    walkConvDir(conv.path, conv.path, 0);
  }
  return hits;
}
async function findHtmlCandidatesViaSpotlight(targetName, targetSize) {
  if (process.platform !== "darwin" || !targetName || targetName.includes("/") || targetName.includes("\\") || /[\x00-\x1f\x7f]/.test(targetName) || !isHtmlFilename(targetName)) {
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
      if (!candidate || !isHtmlFilename(candidate) || !isPathAllowed(candidate)) {
        continue;
      }
      if (!isSameFilename(basename(candidate), targetName)) {
        continue;
      }
      try {
        if (!existsSync(candidate)) {
          continue;
        }
        const st = statSync(candidate);
        if (!st.isFile()) {
          continue;
        }
        if (typeof targetSize === "number" && targetSize >= 0 && st.size !== targetSize) {
          continue;
        }
        const realKey = resolveRealPathSafely(candidate);
        if (seen.has(realKey)) {
          continue;
        }
        seen.add(realKey);
        matches.push({ path: candidate, mtimeMs: st.mtimeMs });
      } catch {}
    }
    matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return matches.map((item) => item.path);
  } catch {
    return [];
  }
}
function readHtmlSourceSafely(filePath, maxBytes = 2 * 1024 * 1024) {
  if (!isPathAllowed(filePath)) {
    return null;
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return null;
    }
    if (st.size <= maxBytes) {
      return {
        content: readFileSync(filePath, "utf-8"),
        size: st.size,
        mtimeMs: st.mtimeMs,
        truncated: false
      };
    }
    const fd = openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
      return {
        content: buf.subarray(0, bytesRead).toString("utf-8"),
        size: st.size,
        mtimeMs: st.mtimeMs,
        truncated: true
      };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

// src/tasks.ts
var tasks = {
  scanHtmlFiles,
  computePreviewFingerprint,
  findHtmlCandidatesInBrainDir,
  warmHtmlIndexAsync,
  verifyFileContentMatches
};
serveTasks(tasks);
export {
  tasks
};
