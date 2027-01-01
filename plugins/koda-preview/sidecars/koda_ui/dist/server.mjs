// src/sidecar-server.ts
import { timingSafeEqual as timingSafeEqual2 } from "node:crypto";
import { existsSync as existsSync4, readFileSync as readFileSync3 } from "node:fs";
import {
  createServer as createServer2,
  request as httpRequest
} from "node:http";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname2, join as join3, resolve as resolve2 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// src/preview-http.ts
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  existsSync as existsSync3,
  mkdirSync,
  readFileSync as readFileSync2,
  readdirSync as readdirSync2,
  realpathSync,
  statSync as statSync3,
  unlinkSync,
  writeFileSync
} from "node:fs";
import {
  createServer
} from "node:http";
import { homedir as homedir2 } from "node:os";
import { extname, join as join2 } from "node:path";

// src/koda-launcher.ts
import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
var DEFAULT_FLOVA_APP_PATH = "/Applications/Flova.app";
function getFlovaAppPath() {
  return process.env.FLOVA_APP_PATH?.trim() || DEFAULT_FLOVA_APP_PATH;
}
async function openProjectInKoda(project) {
  if (!existsSync(project.rootPath) || !statSync(project.rootPath).isDirectory()) {
    return {
      ok: false,
      action: "koda",
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `工程目录不存在：${project.rootPath}`,
      error: "PROJECT_DIR_MISSING"
    };
  }
  if (process.platform !== "darwin") {
    return {
      ok: false,
      action: "koda",
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: "当前平台暂不支持自动唤起 Flova Koda 桌面端",
      error: "UNSUPPORTED_PLATFORM"
    };
  }
  const appPath = getFlovaAppPath();
  if (!existsSync(appPath)) {
    return {
      ok: false,
      action: "koda",
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `未找到 Flova Koda 应用：${appPath}`,
      error: "APP_NOT_FOUND"
    };
  }
  try {
    await execFileAsync("open", ["-a", appPath, project.rootPath], { timeout: 1e4 });
    return {
      ok: true,
      action: "koda",
      launched: true,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `已唤起 Flova Koda（请在应用内打开「${project.displayName}」）`
    };
  } catch {
    try {
      await execFileAsync("open", ["-a", appPath], { timeout: 1e4 });
      return {
        ok: true,
        action: "koda",
        launched: true,
        fallbackUsed: true,
        projectPath: project.rootPath,
        displayName: project.displayName,
        message: `已唤起 Flova Koda（请在工程列表中选择「${project.displayName}」）`
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        action: "koda",
        launched: false,
        projectPath: project.rootPath,
        displayName: project.displayName,
        message: `唤起 Flova Koda 失败：${msg}`,
        error: msg
      };
    }
  }
}
async function revealProjectInFinder(project) {
  if (!existsSync(project.rootPath)) {
    return {
      ok: false,
      action: "finder",
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `工程目录不存在：${project.rootPath}`,
      error: "PROJECT_DIR_MISSING"
    };
  }
  if (process.platform !== "darwin") {
    return {
      ok: false,
      action: "finder",
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: "当前平台暂不支持自动打开 Finder",
      error: "UNSUPPORTED_PLATFORM"
    };
  }
  try {
    await execFileAsync("open", [project.rootPath], { timeout: 1e4 });
    return {
      ok: true,
      action: "finder",
      launched: true,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `已在 Finder 打开工程目录：${project.displayName}`
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: "finder",
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `打开 Finder 失败：${msg}`,
      error: msg
    };
  }
}

// src/koda-project.ts
import { execFile as execFile2 } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync as existsSync2, readdirSync, readFileSync, statSync as statSync2 } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify as promisify2 } from "node:util";
var execFileAsync2 = promisify2(execFile2);
var DEFAULT_FLOVA_CLI_PATH = "/Applications/Flova.app/Contents/Resources/node-services/node_modules/.pnpm/@flova+capability-cli@local/node_modules/@flova/capability-cli/dist/flova-cli.mjs";
var VOID_TAGS = new Set(["img", "br", "hr", "meta", "link", "input", "source"]);
function computeProjectKey(rootPath) {
  return createHash("sha256").update(resolve(rootPath)).digest("hex").slice(0, 16);
}
function getScanRoots(extraRoots = []) {
  const roots = [];
  const seen = new Set;
  const add = (dir) => {
    const trimmed = dir?.trim();
    if (!trimmed)
      return;
    const normalized = resolve(trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      roots.push(normalized);
    }
  };
  for (const r of extraRoots)
    add(r);
  const envRoots = process.env.KODA_SCAN_ROOTS;
  if (envRoots) {
    for (const part of envRoots.split(":"))
      add(part);
  }
  add(join(homedir(), "Movies", "Flova"));
  return roots;
}
function isKodaProjectDir(dirPath) {
  try {
    if (!existsSync2(dirPath) || !statSync2(dirPath).isDirectory())
      return false;
    return existsSync2(join(dirPath, ".flova", "project.json")) || existsSync2(join(dirPath, ".flova", "Source", "flova.html"));
  } catch {
    return false;
  }
}
function safeResolveWithin(baseDir, relPath) {
  if (!relPath || relPath.includes("\x00"))
    return null;
  const cleaned = relPath.replace(/^\/+/, "");
  if (!cleaned)
    return null;
  const baseResolved = resolve(baseDir);
  const target = resolve(baseResolved, cleaned);
  if (target === baseResolved)
    return null;
  if (!target.startsWith(baseResolved + sep))
    return null;
  return target;
}
function decodeHtmlEntities(input) {
  return input.replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
function parseTagAttributes(attrString) {
  const attrs = {};
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(attrString)) !== null) {
    const key = match[1].toLowerCase();
    if (match[2] !== undefined) {
      attrs[key] = decodeHtmlEntities(match[2]);
    } else if (match[3] !== undefined) {
      attrs[key] = decodeHtmlEntities(match[3]);
    } else if (match[4] !== undefined) {
      attrs[key] = decodeHtmlEntities(match[4]);
    } else {
      attrs[key] = true;
    }
  }
  return attrs;
}
function getStringAttr(attrs, key) {
  const val = attrs[key.toLowerCase()];
  if (typeof val === "string")
    return val;
  return null;
}
function getNumberAttr(attrs, key, fallback) {
  const raw = getStringAttr(attrs, key);
  if (raw === null || raw.trim() === "")
    return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}
function hasBoolAttr(attrs, key) {
  const val = attrs[key.toLowerCase()];
  if (val === true)
    return true;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    return lower !== "false" && lower !== "0";
  }
  return false;
}
function stripHtmlComments(html) {
  return html.replace(/<!--[\s\S]*?-->/g, "");
}
function stripTags(html) {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, "").trim());
}
function parseVariablesJson(raw) {
  if (!raw || !raw.trim())
    return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}
  return {};
}
function encodeUrlPathSegments(relPath) {
  return relPath.split("/").filter(Boolean).map((seg) => encodeURIComponent(seg)).join("/");
}
function parseFlovaEntryTimelines(sourceRoot) {
  const entryPath = join(sourceRoot, "flova.html");
  const timelines = [];
  if (existsSync2(entryPath)) {
    const rawHtml = stripHtmlComments(readFileSync(entryPath, "utf-8"));
    const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m;
    while ((m = linkRe.exec(rawHtml)) !== null) {
      const attrs = parseTagAttributes(m[1]);
      if (!hasBoolAttr(attrs, "data-fc-timeline"))
        continue;
      const href = getStringAttr(attrs, "href");
      if (!href)
        continue;
      const id = getStringAttr(attrs, "id") ?? `tl-${timelines.length + 1}`;
      const name = stripTags(m[2]) || basename(href, ".html");
      const isDefault = hasBoolAttr(attrs, "data-fc-default");
      timelines.push({ id, href, name, isDefault });
    }
  }
  if (timelines.length === 0) {
    const timelinesDir = join(sourceRoot, "timelines");
    if (existsSync2(timelinesDir) && statSync2(timelinesDir).isDirectory()) {
      const files = readdirSync(timelinesDir).filter((f) => f.endsWith(".html")).sort((a, b) => a.localeCompare(b));
      files.forEach((f, idx) => {
        timelines.push({
          id: `tl-${idx + 1}`,
          href: `timelines/${f}`,
          name: basename(f, ".html"),
          isDefault: idx === 0
        });
      });
    }
  }
  if (timelines.length > 0 && !timelines.some((t) => t.isDefault)) {
    timelines[0].isDefault = true;
  }
  return timelines;
}
function readKodaProjectSummary(projectRoot) {
  const rootPath = resolve(projectRoot);
  const sourceRoot = join(rootPath, ".flova", "Source");
  const projectJsonPath = join(rootPath, ".flova", "project.json");
  let projectId = "";
  let displayName = basename(rootPath);
  let createdAt = null;
  let updatedAtMs = 0;
  try {
    updatedAtMs = statSync2(rootPath).mtimeMs;
  } catch {
    updatedAtMs = Date.now();
  }
  if (existsSync2(projectJsonPath)) {
    try {
      const raw = JSON.parse(readFileSync(projectJsonPath, "utf-8"));
      if (typeof raw.projectId === "string")
        projectId = raw.projectId;
      if (typeof raw.displayName === "string" && raw.displayName.trim()) {
        displayName = raw.displayName.trim();
      }
      if (typeof raw.createdAt === "string")
        createdAt = raw.createdAt;
      const pjMtime = statSync2(projectJsonPath).mtimeMs;
      if (pjMtime > updatedAtMs)
        updatedAtMs = pjMtime;
    } catch {}
  }
  const timelines = parseFlovaEntryTimelines(sourceRoot);
  const defaultTl = timelines.find((t) => t.isDefault) ?? timelines[0] ?? null;
  for (const tl of timelines) {
    const abs = safeResolveWithin(sourceRoot, tl.href);
    if (abs && existsSync2(abs)) {
      try {
        const mt = statSync2(abs).mtimeMs;
        if (mt > updatedAtMs)
          updatedAtMs = mt;
      } catch {}
    }
  }
  return {
    projectKey: computeProjectKey(rootPath),
    projectId: projectId || `local_${computeProjectKey(rootPath)}`,
    displayName,
    rootPath,
    sourceRoot,
    createdAt,
    updatedAt: new Date(updatedAtMs).toISOString(),
    timelines,
    defaultTimelineHref: defaultTl ? defaultTl.href : null
  };
}
function scanKodaProjects(extraRoots = []) {
  const roots = getScanRoots(extraRoots);
  const found = new Map;
  for (const root of roots) {
    if (!existsSync2(root))
      continue;
    try {
      if (!statSync2(root).isDirectory())
        continue;
    } catch {
      continue;
    }
    if (isKodaProjectDir(root)) {
      const summary = readKodaProjectSummary(root);
      found.set(summary.rootPath, summary);
      continue;
    }
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith("."))
        continue;
      const candidate = join(root, entry.name);
      if (isKodaProjectDir(candidate)) {
        const summary = readKodaProjectSummary(candidate);
        found.set(summary.rootPath, summary);
      }
    }
  }
  return Array.from(found.values()).sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
}
function resolveKodaProject(query, registry, extraRoots = []) {
  const projects = scanKodaProjects(extraRoots);
  for (const p of projects) {
    registry.set(p.projectKey, p.rootPath);
  }
  const trimmed = query?.trim();
  if (!trimmed) {
    return projects[0] ?? null;
  }
  const byReg = registry.get(trimmed);
  if (byReg && isKodaProjectDir(byReg)) {
    const summary = readKodaProjectSummary(byReg);
    registry.set(summary.projectKey, summary.rootPath);
    return summary;
  }
  if (isAbsolute(trimmed)) {
    const abs = resolve(trimmed);
    if (isKodaProjectDir(abs)) {
      const summary = readKodaProjectSummary(abs);
      registry.set(summary.projectKey, summary.rootPath);
      return summary;
    }
    const maybeParent = abs.endsWith(`${sep}.flova${sep}Source`) ? resolve(abs, "..", "..") : abs.endsWith(`${sep}.flova`) ? resolve(abs, "..") : null;
    if (maybeParent && isKodaProjectDir(maybeParent)) {
      const summary = readKodaProjectSummary(maybeParent);
      registry.set(summary.projectKey, summary.rootPath);
      return summary;
    }
  }
  const lower = trimmed.toLowerCase();
  const exact = projects.find((p) => p.projectKey === trimmed || p.projectId === trimmed || basename(p.rootPath) === trimmed || p.displayName === trimmed);
  if (exact)
    return exact;
  const fuzzy = projects.find((p) => p.displayName.toLowerCase().includes(lower) || basename(p.rootPath).toLowerCase().includes(lower));
  return fuzzy ?? null;
}
function parseSectionClips(sectionHtml, project, mediaBaseUrl, sourceBaseUrl, assetTracker) {
  const clips = [];
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*?)(\/?)>/g;
  let match;
  while ((match = tagRe.exec(sectionHtml)) !== null) {
    const tag = match[1].toLowerCase();
    if (tag !== "video" && tag !== "img" && tag !== "audio" && tag !== "div") {
      continue;
    }
    const attrs = parseTagAttributes(match[2]);
    const compSrc = getStringAttr(attrs, "data-composition-src");
    const src = getStringAttr(attrs, "src") ?? "";
    const hasStart = getStringAttr(attrs, "data-start") !== null;
    if (tag === "div" && !compSrc)
      continue;
    if (!hasStart && !compSrc && !src)
      continue;
    if (!VOID_TAGS.has(tag) && match[3] !== "/") {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const rest = sectionHtml.slice(tagRe.lastIndex);
      const closeMatch = closeRe.exec(rest);
      if (closeMatch) {
        tagRe.lastIndex += closeMatch.index + closeMatch[0].length;
      }
    }
    const kind = compSrc ? "component" : tag === "video" ? "video" : tag === "img" ? "image" : "audio";
    const id = getStringAttr(attrs, "id") ?? `${kind}-${clips.length + 1}`;
    const backend = getStringAttr(attrs, "data-fc-backend");
    const start = getNumberAttr(attrs, "data-start", 0);
    const duration = Math.max(0, getNumberAttr(attrs, "data-duration", 0));
    const mediaStart = Math.max(0, getNumberAttr(attrs, "data-media-start", 0));
    const playbackStart = Math.max(0, getNumberAttr(attrs, "data-playback-start", 0));
    const playbackRate = Math.max(0.05, getNumberAttr(attrs, "data-playback-rate", 1));
    const volume = Math.max(0, getNumberAttr(attrs, "data-volume", 1));
    const fadeIn = Math.max(0, getNumberAttr(attrs, "data-fade-in", 0));
    const fadeOut = Math.max(0, getNumberAttr(attrs, "data-fade-out", 0));
    const label = getStringAttr(attrs, "data-fc-label") ?? "";
    const muted = hasBoolAttr(attrs, "muted");
    const disabled = hasBoolAttr(attrs, "data-fc-disabled");
    const inlineStyle = getStringAttr(attrs, "style") ?? "";
    const variables = parseVariablesJson(getStringAttr(attrs, "data-variable-values"));
    const nativeEffectHints = [];
    if (getStringAttr(attrs, "data-fc-effects") !== null)
      nativeEffectHints.push("effects");
    if (getStringAttr(attrs, "data-fc-transitions") !== null)
      nativeEffectHints.push("transitions");
    if (getStringAttr(attrs, "data-fc-speed") !== null)
      nativeEffectHints.push("speed-curve");
    const hasNativeEffects = nativeEffectHints.length > 0;
    const unsupportedBackend = kind === "component" && backend !== null && backend.toLowerCase() !== "web";
    let mediaUrl = null;
    let componentUrl = null;
    let resolvedPath = null;
    let fileExists = null;
    let fileSize = null;
    if (kind === "component" && compSrc) {
      const absComp = safeResolveWithin(project.sourceRoot, compSrc);
      resolvedPath = absComp;
      if (absComp) {
        fileExists = existsSync2(absComp);
        if (fileExists) {
          try {
            fileSize = statSync2(absComp).size;
          } catch {
            fileSize = null;
          }
        }
        const rel = relative(project.sourceRoot, absComp).split(sep).join("/");
        componentUrl = `${sourceBaseUrl}/${encodeUrlPathSegments(rel)}`;
        assetTracker.components.add(absComp);
        if (!fileExists)
          assetTracker.missing.add(compSrc);
      } else {
        fileExists = false;
        assetTracker.missing.add(compSrc);
      }
    } else if (src) {
      if (src.startsWith("@project/")) {
        const rel = src.slice("@project/".length);
        const abs = safeResolveWithin(project.rootPath, rel);
        resolvedPath = abs;
        if (abs) {
          fileExists = existsSync2(abs);
          if (fileExists) {
            try {
              fileSize = statSync2(abs).size;
            } catch {
              fileSize = 0;
            }
          }
          const normalizedRel = relative(project.rootPath, abs).split(sep).join("/");
          mediaUrl = `${mediaBaseUrl}/${encodeUrlPathSegments(normalizedRel)}`;
          if (!assetTracker.uniquePaths.has(abs)) {
            assetTracker.uniquePaths.set(abs, {
              kind,
              exists: Boolean(fileExists),
              size: fileSize ?? 0
            });
          }
          if (!fileExists)
            assetTracker.missing.add(src);
        } else {
          fileExists = false;
          assetTracker.missing.add(src);
        }
      } else if (src.startsWith("@external/")) {
        fileExists = null;
      } else if (!/^https?:\/\//i.test(src) && !src.startsWith("data:")) {
        const abs = safeResolveWithin(project.sourceRoot, src);
        resolvedPath = abs;
        if (abs) {
          fileExists = existsSync2(abs);
          if (fileExists) {
            try {
              fileSize = statSync2(abs).size;
            } catch {
              fileSize = 0;
            }
          }
          const normalizedRel = relative(project.sourceRoot, abs).split(sep).join("/");
          mediaUrl = `${sourceBaseUrl}/${encodeUrlPathSegments(normalizedRel)}`;
          if (!assetTracker.uniquePaths.has(abs)) {
            assetTracker.uniquePaths.set(abs, {
              kind,
              exists: Boolean(fileExists),
              size: fileSize ?? 0
            });
          }
          if (!fileExists)
            assetTracker.missing.add(src);
        } else {
          fileExists = false;
          assetTracker.missing.add(src);
        }
      }
    }
    clips.push({
      id,
      tag,
      kind,
      src,
      mediaUrl,
      compositionSrc: compSrc,
      componentUrl,
      backend,
      start,
      duration,
      end: start + duration,
      mediaStart,
      playbackStart,
      playbackRate,
      volume,
      fadeIn,
      fadeOut,
      label: label || (kind === "component" && typeof variables.text === "string" ? variables.text : id),
      muted,
      disabled,
      inlineStyle,
      variables,
      hasNativeEffects,
      nativeEffectHints,
      unsupportedBackend,
      resolvedPath,
      fileExists,
      fileSize
    });
  }
  return clips.sort((a, b) => a.start - b.start);
}
function parseTimelineHtml(html, timelineRef, project, mediaBaseUrl, sourceBaseUrl) {
  const cleaned = stripHtmlComments(html);
  const warnings = [];
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(cleaned);
  const title = titleMatch ? stripTags(titleMatch[1]) : timelineRef.name;
  let fps = 30;
  const metaRe = /<meta\b([^>]*)>/gi;
  let metaMatch;
  while ((metaMatch = metaRe.exec(cleaned)) !== null) {
    const attrs = parseTagAttributes(metaMatch[1]);
    if (getStringAttr(attrs, "name")?.toLowerCase() === "fc-fps") {
      const parsed = Number(getStringAttr(attrs, "content"));
      if (Number.isFinite(parsed) && parsed > 0)
        fps = parsed;
    }
  }
  const styleParts = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let styleMatch;
  while ((styleMatch = styleRe.exec(cleaned)) !== null) {
    styleParts.push(styleMatch[1]);
  }
  const styleText = styleParts.join(`
`);
  const mainMatch = /<main\b([^>]*)>([\s\S]*?)<\/main>/i.exec(cleaned);
  const mainAttrs = mainMatch ? parseTagAttributes(mainMatch[1]) : {};
  const mainInner = mainMatch ? mainMatch[2] : cleaned;
  const width = Math.max(1, getNumberAttr(mainAttrs, "data-width", 1920));
  const height = Math.max(1, getNumberAttr(mainAttrs, "data-height", 1080));
  const declaredDuration = getNumberAttr(mainAttrs, "data-duration", 0);
  const rawSections = [];
  const sectionRe = /<section\b([^>]*)>([\s\S]*?)<\/section>/gi;
  let secMatch;
  while ((secMatch = sectionRe.exec(mainInner)) !== null) {
    rawSections.push({
      attrs: parseTagAttributes(secMatch[1]),
      inner: secMatch[2]
    });
  }
  const assetTracker = {
    uniquePaths: new Map,
    missing: new Set,
    components: new Set
  };
  let maxClipEnd = 0;
  let hasNativeEffects = false;
  let hasUnsupportedBackend = false;
  const tracks = rawSections.map((sec, idx) => {
    const id = getStringAttr(sec.attrs, "id") ?? `track-${idx + 1}`;
    const name = getStringAttr(sec.attrs, "data-fc-track-name") ?? id;
    const hidden = hasBoolAttr(sec.attrs, "data-fc-hidden");
    const muted = hasBoolAttr(sec.attrs, "data-fc-muted");
    const locked = hasBoolAttr(sec.attrs, "data-fc-locked");
    const clips = parseSectionClips(sec.inner, project, mediaBaseUrl, sourceBaseUrl, assetTracker);
    for (const c of clips) {
      if (c.end > maxClipEnd)
        maxClipEnd = c.end;
      if (c.hasNativeEffects)
        hasNativeEffects = true;
      if (c.unsupportedBackend)
        hasUnsupportedBackend = true;
    }
    return {
      id,
      name,
      index: idx,
      zIndex: rawSections.length - idx,
      hidden,
      muted,
      locked,
      clips
    };
  });
  const duration = declaredDuration > 0 ? declaredDuration : maxClipEnd;
  let videoFiles = 0;
  let imageFiles = 0;
  let audioFiles = 0;
  let existingFiles = 0;
  let totalBytes = 0;
  for (const info of assetTracker.uniquePaths.values()) {
    if (info.kind === "video")
      videoFiles += 1;
    else if (info.kind === "image")
      imageFiles += 1;
    else if (info.kind === "audio")
      audioFiles += 1;
    if (info.exists) {
      existingFiles += 1;
      totalBytes += info.size;
    }
  }
  if (assetTracker.missing.size > 0) {
    warnings.push(`发现 ${assetTracker.missing.size} 个缺失素材或组件路径`);
  }
  if (hasNativeEffects) {
    warnings.push("时间线包含 Koda 原生特效/转场/变速曲线，建议点击「在 Koda 中打开」查看完整渲染");
  }
  if (hasUnsupportedBackend) {
    warnings.push("时间线包含非 web backend 组件（如 Remotion/HyperFrames），预览仅做占位提示");
  }
  const assets = {
    totalUniqueFiles: assetTracker.uniquePaths.size,
    existingFiles,
    missingFiles: Array.from(assetTracker.missing),
    videoFiles,
    imageFiles,
    audioFiles,
    componentSources: assetTracker.components.size,
    totalBytes
  };
  return {
    href: timelineRef.href,
    name: timelineRef.name,
    title,
    fps,
    width,
    height,
    duration,
    styleText,
    tracks,
    assets,
    warnings,
    hasNativeEffects,
    hasUnsupportedBackend
  };
}
function loadKodaProjectPayload(project, timelineHref) {
  const mediaBaseUrl = `/media/${project.projectKey}`;
  const sourceBaseUrl = `/source/${project.projectKey}`;
  if (project.timelines.length === 0) {
    throw new Error(`工程中未找到任何时间线：${project.displayName}`);
  }
  const targetRef = (timelineHref ? project.timelines.find((t) => t.href === timelineHref) : undefined) ?? project.timelines.find((t) => t.isDefault) ?? project.timelines[0];
  const absTimelinePath = safeResolveWithin(project.sourceRoot, targetRef.href);
  if (!absTimelinePath || !existsSync2(absTimelinePath)) {
    throw new Error(`时间线文件不存在：${targetRef.href}`);
  }
  const html = readFileSync(absTimelinePath, "utf-8");
  const timeline = parseTimelineHtml(html, targetRef, project, mediaBaseUrl, sourceBaseUrl);
  return {
    project,
    timeline,
    mediaBaseUrl,
    sourceBaseUrl
  };
}
function findFlovaCliPath() {
  const envCli = process.env.FLOVA_CLI?.trim();
  if (envCli && existsSync2(envCli))
    return envCli;
  if (existsSync2(DEFAULT_FLOVA_CLI_PATH))
    return DEFAULT_FLOVA_CLI_PATH;
  return null;
}
function parseCliJsonOutput(stdout, stderr, exitErr) {
  const candidate = stdout.trim() || stderr.trim();
  if (candidate) {
    try {
      const parsed = JSON.parse(candidate);
      return {
        ok: Boolean(parsed.ok),
        diagnostics: Array.isArray(parsed.diagnostics) ? parsed.diagnostics : []
      };
    } catch {}
  }
  return {
    ok: false,
    diagnostics: [],
    raw: candidate.slice(0, 2000),
    error: exitErr instanceof Error ? exitErr.message : candidate || "CLI 执行失败"
  };
}
async function validateKodaProject(project) {
  const cliPath = findFlovaCliPath();
  const checkedAt = new Date().toISOString();
  if (!cliPath) {
    return {
      available: false,
      cliPath: null,
      reason: "未检测到本地 Flova Koda 安装（找不到 flova-cli.mjs）",
      checkedAt,
      projectKey: project.projectKey,
      lint: null,
      validate: null
    };
  }
  const runSub = async (subcommand) => {
    try {
      const { stdout, stderr } = await execFileAsync2(process.execPath, [cliPath, subcommand, "--json"], {
        cwd: project.sourceRoot,
        timeout: 25000,
        maxBuffer: 4 * 1024 * 1024
      });
      return parseCliJsonOutput(stdout, stderr);
    } catch (err) {
      const e = err;
      return parseCliJsonOutput(e.stdout ?? "", e.stderr ?? "", err);
    }
  };
  const runner = (() => {
    const base = basename(process.execPath).toLowerCase();
    return base.includes("node") ? process.execPath : "node";
  })();
  const runWithNode = async (subcommand) => {
    try {
      const { stdout, stderr } = await execFileAsync2(runner, [cliPath, subcommand, "--json"], {
        cwd: project.sourceRoot,
        timeout: 25000,
        maxBuffer: 4 * 1024 * 1024
      });
      return parseCliJsonOutput(stdout, stderr);
    } catch (err) {
      const e = err;
      if ((e.stdout ?? "").trim() || (e.stderr ?? "").trim()) {
        return parseCliJsonOutput(e.stdout ?? "", e.stderr ?? "", err);
      }
      return runSub(subcommand);
    }
  };
  const [lint, validate] = await Promise.all([runWithNode("lint"), runWithNode("validate")]);
  return {
    available: true,
    cliPath,
    checkedAt,
    projectKey: project.projectKey,
    lint,
    validate
  };
}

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

// src/preview-http.ts
var HOST = "127.0.0.1";
var PREVIEW_COOKIE = "koda_preview_token";
var MIME_MAP = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8"
};
var TEXT_REWRITE_EXTS = new Set([".html", ".htm", ".css", ".js", ".mjs"]);
var DEFAULT_SNAPSHOTS_DIR = join2(homedir2(), ".gemini", "antigravity", "plugin_data", "koda-preview", "snapshots");
var MAX_SNAPSHOT_FILES = 100;
var SNAPSHOT_DATA_URL_RE = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/=\s]+)$/;
function saveSnapshotDataUrl(dataUrl, projectKey, snapshotsDir = DEFAULT_SNAPSHOTS_DIR) {
  if (typeof dataUrl !== "string" || !dataUrl.trim()) {
    throw new Error("缺少截帧图像数据");
  }
  const match = SNAPSHOT_DATA_URL_RE.exec(dataUrl.trim());
  if (!match) {
    throw new Error("仅支持 PNG 或 JPEG Base64 图像数据");
  }
  const format = match[1];
  const base64Body = match[2].replace(/\s+/g, "");
  const buf = Buffer.from(base64Body, "base64");
  if (buf.byteLength === 0) {
    throw new Error("截帧图像内容为空");
  }
  const cleanedKey = (projectKey || "koda").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const safeKey = cleanedKey || "koda";
  const ext = format === "jpeg" ? "jpg" : "png";
  const mime = format === "jpeg" ? "image/jpeg" : "image/png";
  mkdirSync(snapshotsDir, { recursive: true });
  const fileName = `${safeKey}-${Date.now()}-${randomBytes(4).toString("hex")}.${ext}`;
  const filePath = join2(snapshotsDir, fileName);
  writeFileSync(filePath, buf);
  try {
    const entries = readdirSync2(snapshotsDir).filter((name) => /\.(png|jpg)$/i.test(name)).map((name) => {
      const full = join2(snapshotsDir, name);
      const st = statSync3(full);
      return { full, mtimeMs: st.mtimeMs, isFile: st.isFile() };
    }).filter((e) => e.isFile).sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (let i = MAX_SNAPSHOT_FILES;i < entries.length; i += 1) {
      unlinkSync(entries[i].full);
    }
  } catch {}
  return { ok: true, filePath, bytes: buf.byteLength, mime };
}
function safeEquals(a, b) {
  if (!a || !b)
    return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.byteLength !== bufB.byteLength)
    return false;
  return timingSafeEqual(bufA, bufB);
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
function extractToken(req, url) {
  const headerToken = req.headers["x-koda-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return { token: headerToken.trim(), fromQuery: false };
  }
  const queryToken = url.searchParams.get("token");
  if (queryToken && queryToken.trim()) {
    return { token: queryToken.trim(), fromQuery: true };
  }
  const cookieToken = readCookie(req.headers.cookie, PREVIEW_COOKIE);
  if (cookieToken) {
    return { token: cookieToken, fromQuery: false };
  }
  return { token: "", fromQuery: false };
}
function sendJson(res, status, body, extraHeaders) {
  if (res.headersSent || res.destroyed)
    return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(JSON.stringify(body));
}
async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("请求体过大");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw)
    return {};
  return JSON.parse(raw);
}
function decodeRelPath(rawRest) {
  try {
    const parts = rawRest.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
    for (const part of parts) {
      if (part === ".." || part === "." || part.includes("\x00") || part.includes("\\")) {
        return null;
      }
    }
    return parts.join("/");
  } catch {
    return null;
  }
}
function verifyRealPathInside(baseDir, targetPath) {
  try {
    const realBase = realpathSync(baseDir);
    const realTarget = realpathSync(targetPath);
    return realTarget === realBase || realTarget.startsWith(`${realBase}/`);
  } catch {
    return false;
  }
}
async function serveMediaFile(req, res, filePath) {
  let stat;
  try {
    stat = statSync3(filePath);
    if (!stat.isFile()) {
      sendJson(res, 404, { ok: false, error: "目标不是文件" });
      return;
    }
  } catch {
    sendJson(res, 404, { ok: false, error: "文件不存在" });
    return;
  }
  const ext = extname(filePath).toLowerCase();
  const contentType = MIME_MAP[ext] ?? "application/octet-stream";
  const total = stat.size;
  const rangeHeader = req.headers.range;
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "private, max-age=300");
  if (req.method === "HEAD") {
    res.writeHead(200, { "Content-Length": String(total) });
    res.end();
    return;
  }
  if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    let start = match[1] ? Number.parseInt(match[1], 10) : 0;
    let end = match[2] ? Number.parseInt(match[2], 10) : total - 1;
    if (!match[1] && match[2]) {
      const suffix = Number.parseInt(match[2], 10);
      start = Math.max(0, total - suffix);
      end = total - 1;
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
      res.writeHead(416, { "Content-Range": `bytes */${total}` });
      res.end();
      return;
    }
    end = Math.min(end, total - 1);
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": String(end - start + 1)
    });
    await sendFileStream(filePath, res, { start, end });
    return;
  }
  res.writeHead(200, { "Content-Length": String(total) });
  await sendFileStream(filePath, res);
}
async function startPreviewHttpServer(options = {}) {
  const port = options.port ?? 0;
  const token = options.token ?? randomBytes(24).toString("hex");
  const extraScanRoots = options.extraScanRoots ?? [];
  const registry = new Map;
  for (const p of scanKodaProjects(extraScanRoots)) {
    registry.set(p.projectKey, p.rootPath);
  }
  const server = createServer(async (req, res) => {
    if (!isLoopbackHost(req.headers.host)) {
      sendJson(res, 403, { ok: false, error: "拒绝非本地 Host 访问" });
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token, X-Koda-Token, Range");
    res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    const reqUrl = new URL(req.url ?? "/", `http://${HOST}`);
    const pathname = reqUrl.pathname;
    if (req.method === "GET" && pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    const { token: reqToken, fromQuery } = extractToken(req, reqUrl);
    if (!safeEquals(reqToken, token)) {
      sendJson(res, 401, { ok: false, error: "未授权访问 Koda 预览服务" });
      return;
    }
    const extraHeaders = {};
    if (fromQuery) {
      extraHeaders["Set-Cookie"] = `${PREVIEW_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`;
    }
    try {
      if (req.method === "GET" && pathname === "/api/ping") {
        sendJson(res, 200, { ok: true }, extraHeaders);
        return;
      }
      if (req.method === "GET" && pathname === "/api/projects") {
        const projects = scanKodaProjects(extraScanRoots);
        for (const p of projects)
          registry.set(p.projectKey, p.rootPath);
        sendJson(res, 200, {
          ok: true,
          projects,
          defaultProjectKey: projects[0]?.projectKey ?? null
        }, extraHeaders);
        return;
      }
      if (req.method === "GET" && pathname === "/api/project") {
        const projectQuery = reqUrl.searchParams.get("project");
        const timelineHref = reqUrl.searchParams.get("timeline");
        const summary = resolveKodaProject(projectQuery, registry, extraScanRoots);
        if (!summary) {
          sendJson(res, 404, {
            ok: false,
            error: projectQuery ? `未找到 Koda 工程：${projectQuery}` : "本地未扫描到任何 Koda 工程"
          }, extraHeaders);
          return;
        }
        const payload = loadKodaProjectPayload(summary, timelineHref);
        sendJson(res, 200, { ok: true, ...payload }, extraHeaders);
        return;
      }
      if (req.method === "POST" && pathname === "/api/validate") {
        const body = await readJsonBody(req);
        const summary = resolveKodaProject(body.project, registry, extraScanRoots);
        if (!summary) {
          sendJson(res, 404, { ok: false, error: "未找到指定 Koda 工程" }, extraHeaders);
          return;
        }
        const result = await validateKodaProject(summary);
        sendJson(res, 200, { ok: true, validation: result }, extraHeaders);
        return;
      }
      if (req.method === "POST" && pathname === "/api/open-koda") {
        const body = await readJsonBody(req);
        const summary = resolveKodaProject(body.project, registry, extraScanRoots);
        if (!summary) {
          sendJson(res, 404, { ok: false, error: "未找到指定 Koda 工程" }, extraHeaders);
          return;
        }
        const result = body.action === "finder" ? await revealProjectInFinder(summary) : await openProjectInKoda(summary);
        sendJson(res, result.ok ? 200 : 500, result, extraHeaders);
        return;
      }
      if (req.method === "POST" && pathname === "/api/snapshot") {
        let body;
        try {
          body = await readJsonBody(req, 12 * 1024 * 1024);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "无效的请求体" }, extraHeaders);
          return;
        }
        try {
          const saved = saveSnapshotDataUrl(body.dataUrl ?? "", body.project ?? "koda", options.snapshotsDir ?? DEFAULT_SNAPSHOTS_DIR);
          sendJson(res, 200, { ok: true, filePath: saved.filePath, bytes: saved.bytes, mime: saved.mime }, extraHeaders);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : "保存截帧失败" }, extraHeaders);
        }
        return;
      }
      if ((req.method === "GET" || req.method === "HEAD") && pathname.startsWith("/media/")) {
        const rest = pathname.slice("/media/".length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx <= 0) {
          sendJson(res, 400, { ok: false, error: "无效的媒体路径" }, extraHeaders);
          return;
        }
        const projectKey = rest.slice(0, slashIdx);
        const relPath = decodeRelPath(rest.slice(slashIdx + 1));
        const projectRoot = registry.get(projectKey);
        if (!projectRoot || !relPath) {
          sendJson(res, 404, { ok: false, error: "工程未注册或路径非法" }, extraHeaders);
          return;
        }
        const absPath = safeResolveWithin(projectRoot, relPath);
        if (!absPath || !existsSync3(absPath) || !verifyRealPathInside(projectRoot, absPath)) {
          sendJson(res, 404, { ok: false, error: "媒体文件不存在或越界" }, extraHeaders);
          return;
        }
        if (extraHeaders["Set-Cookie"]) {
          res.setHeader("Set-Cookie", extraHeaders["Set-Cookie"]);
        }
        await serveMediaFile(req, res, absPath);
        return;
      }
      if ((req.method === "GET" || req.method === "HEAD") && pathname.startsWith("/source/")) {
        const rest = pathname.slice("/source/".length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx <= 0) {
          sendJson(res, 400, { ok: false, error: "无效的组件路径" }, extraHeaders);
          return;
        }
        const projectKey = rest.slice(0, slashIdx);
        const relPath = decodeRelPath(rest.slice(slashIdx + 1));
        const projectRoot = registry.get(projectKey);
        if (!projectRoot || !relPath) {
          sendJson(res, 404, { ok: false, error: "工程未注册或路径非法" }, extraHeaders);
          return;
        }
        const sourceRoot = join2(projectRoot, ".flova", "Source");
        const absPath = safeResolveWithin(sourceRoot, relPath);
        if (!absPath || !existsSync3(absPath) || !verifyRealPathInside(sourceRoot, absPath)) {
          sendJson(res, 404, { ok: false, error: "组件文件不存在或越界" }, extraHeaders);
          return;
        }
        const ext = extname(absPath).toLowerCase();
        if (extraHeaders["Set-Cookie"]) {
          res.setHeader("Set-Cookie", extraHeaders["Set-Cookie"]);
        }
        if (TEXT_REWRITE_EXTS.has(ext) && req.method === "GET") {
          let content = readFileSync2(absPath, "utf-8");
          if (content.includes("@project/")) {
            content = content.replaceAll("@project/", `/media/${projectKey}/`);
          }
          res.writeHead(200, {
            "Content-Type": MIME_MAP[ext] ?? "text/plain; charset=utf-8",
            "Cache-Control": "no-store"
          });
          res.end(content);
          return;
        }
        await serveMediaFile(req, res, absPath);
        return;
      }
      if (req.method === "GET" && pathname === "/" && options.uiHtmlPath && existsSync3(options.uiHtmlPath)) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...extraHeaders
        });
        res.end(readFileSync2(options.uiHtmlPath, "utf-8"));
        return;
      }
      sendJson(res, 404, { ok: false, error: "未找到路由" }, extraHeaders);
    } catch (err) {
      console.error("[koda-preview-http] 请求处理异常:", err);
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) }, extraHeaders);
    }
  });
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, HOST, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("无法获取 Koda 预览服务监听端口");
  }
  const actualPort = addr.port;
  const origin = `http://${HOST}:${actualPort}`;
  return {
    origin,
    port: actualPort,
    token,
    registry,
    async close() {
      await closeHttpServerGracefully(server);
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

// src/sidecar-server.ts
var SIDECAR_HOST = "127.0.0.1";
var COOKIE_NAME = "koda_sidecar_token";
function safeEquals2(a, b) {
  if (!a || !b)
    return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.byteLength !== bufB.byteLength)
    return false;
  return timingSafeEqual2(bufA, bufB);
}
function isLoopbackHost2(hostHeader) {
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
function readCookie2(cookieHeader, name) {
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
  const cookieVal = readCookie2(req.headers.cookie, COOKIE_NAME);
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
    info = JSON.parse(readFileSync3(runtimeFilePath, "utf-8"));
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
  if (override && existsSync4(override))
    return override;
  const currentDir = dirname2(fileURLToPath(import.meta.url));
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
function injectSidecarBootstrap(html, reqUrl, token, actualOrigin) {
  const bootstrap = {
    sidecar: true,
    apiOrigin: actualOrigin,
    token,
    initialProject: reqUrl.searchParams.get("project") || reqUrl.searchParams.get("projectPath") || null,
    initialTimeline: reqUrl.searchParams.get("timeline") || null,
    initialTimeSec: (() => {
      const raw = reqUrl.searchParams.get("t") || reqUrl.searchParams.get("timeSec");
      if (!raw)
        return 0;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    })()
  };
  const snippet = `<script>window.__KP_SIDECAR__ = ${JSON.stringify(bootstrap).replace(/</g, "\\u003c")};</script>`;
  if (html.includes("</head>")) {
    return html.replace("</head>", () => `${snippet}
</head>`);
  }
  return `${snippet}
${html}`;
}
function isProxiedPath(pathname) {
  return pathname.startsWith("/api/") || pathname.startsWith("/media/") || pathname.startsWith("/source/");
}
async function startKodaUiSidecarServer(options = {}) {
  const port = options.port ?? Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.ANTIGRAVITY_SIDECAR_UI_PORT || process.env.PORT || 0);
  const expectedToken = options.token ?? (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || "");
  const dataDir = options.dataDir ?? join3(homedir3(), ".gemini", "antigravity", "plugin_data", "koda-preview");
  const runtimeFilePath = join3(dataDir, "runtime.json");
  const uiHtmlPath = resolveUiHtmlPath(options.uiHtmlPath);
  const extraScanRoots = options.extraScanRoots ?? [];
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
        if (!closed && live) {
          releaseFallbackIfUpstreamLive();
        }
      });
    }, watchIntervalMs);
    fallbackWatchTimer.unref?.();
  };
  const ensureUpstream = async () => {
    const live = await probe.get();
    if (closed)
      throw new Error("Koda 预览服务已停止");
    if (live) {
      releaseFallbackIfUpstreamLive();
      return live;
    }
    if (fallback) {
      ensureFallbackWatcher();
      return {
        origin: fallback.origin,
        port: fallback.port,
        token: fallback.token
      };
    }
    if (fallbackInitPromise)
      return fallbackInitPromise;
    fallbackInitPromise = (async () => {
      const http = await startPreviewHttpServer({
        port: 0,
        extraScanRoots
      });
      if (closed) {
        await http.close().catch(() => {});
        throw new Error("Koda 预览服务已停止");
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
    if (!isLoopbackHost2(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "拒绝非本地 Host 访问" }));
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token, X-Koda-Token, Range");
    res.setHeader("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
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
    if (req.method === "GET" && reqUrl.pathname === "/preload.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(`/* 独立模式预加载占位 */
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
        setCookieHeader = `${COOKIE_NAME}=${encodeURIComponent(expectedToken)}; HttpOnly; SameSite=Lax; Path=/`;
      }
    }
    try {
      if (req.method === "GET" && (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html" || reqUrl.pathname === "/ui.html")) {
        if (!existsSync4(uiHtmlPath)) {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`找不到 UI 文件: ${uiHtmlPath}`);
          return;
        }
        const rawHtml = readFileSync3(uiHtmlPath, "utf-8");
        const html = injectSidecarBootstrap(rawHtml, reqUrl, expectedToken, actualOrigin);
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
      if (req.method === "POST" && reqUrl.pathname === "/api/snapshot") {
        const MAX_SNAPSHOT_BODY = 12 * 1024 * 1024;
        let bodyBuf;
        try {
          const chunks = [];
          let total = 0;
          for await (const chunk of req) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > MAX_SNAPSHOT_BODY) {
              throw new Error("请求体过大");
            }
            chunks.push(buf);
          }
          bodyBuf = Buffer.concat(chunks);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : "读取请求体失败"
          }));
          return;
        }
        const upstream = await ensureUpstream();
        if (closed || res.destroyed || req.aborted)
          return;
        const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, upstream.origin);
        upstreamUrl.searchParams.set("token", upstream.token);
        if (setCookieHeader) {
          res.setHeader("Set-Cookie", setCookieHeader);
        }
        await new Promise((resolveForward) => {
          const upReq = httpRequest({
            hostname: SIDECAR_HOST,
            port: upstream.port,
            method: "POST",
            path: upstreamUrl.pathname + upstreamUrl.search,
            headers: {
              host: `${SIDECAR_HOST}:${upstream.port}`,
              "content-type": req.headers["content-type"] || "application/json",
              "content-length": String(bodyBuf.byteLength),
              "x-koda-token": upstream.token
            },
            timeout: 30000
          }, (upRes) => {
            if (upRes.statusCode === 401 || upRes.statusCode === 403) {
              probe.invalidate(upstream);
            }
            const outHeaders = { ...upRes.headers };
            delete outHeaders["set-cookie"];
            delete outHeaders["access-control-allow-origin"];
            delete outHeaders["access-control-allow-credentials"];
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(upRes.statusCode ?? 502, outHeaders);
            }
            upRes.pipe(res);
            upRes.once("end", resolveForward);
            upRes.once("error", () => {
              if (!res.destroyed)
                res.destroy();
              resolveForward();
            });
          });
          upReq.once("timeout", () => {
            upReq.destroy();
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(504, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, error: "保存截帧超时" }));
            }
            resolveForward();
          });
          upReq.once("error", (err) => {
            probe.invalidate(upstream);
            if (!res.headersSent && !res.destroyed) {
              res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ ok: false, error: `上游服务异常：${err.message}` }));
            }
            resolveForward();
          });
          upReq.end(bodyBuf);
        });
        return;
      }
      if (isProxiedPath(reqUrl.pathname)) {
        const upstream = await ensureUpstream();
        if (closed || res.destroyed || req.aborted)
          return;
        const upstreamUrl = new URL(reqUrl.pathname + reqUrl.search, upstream.origin);
        upstreamUrl.searchParams.set("token", upstream.token);
        const headers = { ...req.headers };
        headers.host = `${SIDECAR_HOST}:${upstream.port}`;
        headers["x-koda-token"] = upstream.token;
        delete headers["x-sidecar-token"];
        delete headers.cookie;
        if (setCookieHeader) {
          res.setHeader("Set-Cookie", setCookieHeader);
        }
        proxyHttp(req, res, {
          hostname: SIDECAR_HOST,
          port: upstream.port,
          method: req.method,
          path: upstreamUrl.pathname + upstreamUrl.search,
          headers
        }, 60000, () => probe.invalidate(upstream), (incomingHeaders) => {
          const next = { ...incomingHeaders };
          delete next["set-cookie"];
          delete next["access-control-allow-origin"];
          delete next["access-control-allow-credentials"];
          delete next["access-control-allow-methods"];
          delete next["access-control-allow-headers"];
          delete next["access-control-expose-headers"];
          return next;
        });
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
  actualOrigin = `http://${SIDECAR_HOST}:${actualPort}`;
  return {
    origin: actualOrigin,
    port: actualPort,
    token: expectedToken,
    async close() {
      closed = true;
      probe.close();
      stopFallbackWatcher();
      const drain = closeHttpServerGracefully(server);
      await fallbackInitPromise?.catch(() => {});
      if (fallback) {
        const old = fallback;
        fallback = null;
        await old.close().catch(() => {});
      }
      await drain;
    }
  };
}
var isDirectEntry = typeof process.argv[1] === "string" && process.argv[1] !== "" && pathToFileURL(resolve2(process.argv[1])).href === import.meta.url;
if (isDirectEntry) {
  startKodaUiSidecarServer().then((handle) => {
    installProcessLifecycleGuard({
      name: "[koda-ui-sidecar]",
      watchStdio: false,
      watchParent: true,
      onShutdown: () => handle.close()
    });
    process.stdout.write(`[koda-ui-sidecar] listening on ${handle.origin}
`);
  }, (err) => {
    process.stderr.write(`[koda-ui-sidecar] 启动失败: ${err instanceof Error ? err.stack ?? err.message : String(err)}
`);
    process.exit(1);
  });
}
export {
  startKodaUiSidecarServer
};
