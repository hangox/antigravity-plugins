/**
 * Koda (Flova) 工程发现、协议 v2 时间线解析、素材完整性核验与官方 flova-cli 校验
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type {
  KodaAssetStats,
  KodaCliCheckResult,
  KodaCliDiagnostic,
  KodaClip,
  KodaClipKind,
  KodaProjectPayload,
  KodaProjectSummary,
  KodaTimelineData,
  KodaTimelineRef,
  KodaTrack,
  KodaValidationResult,
} from './types.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_FLOVA_CLI_PATH =
  '/Applications/Flova.app/Contents/Resources/node-services/node_modules/.pnpm/@flova+capability-cli@local/node_modules/@flova/capability-cli/dist/flova-cli.mjs';

const VOID_TAGS = new Set(['img', 'br', 'hr', 'meta', 'link', 'input', 'source']);

/** 计算工程稳定短 key（用于 URL 路径，避免暴露完整磁盘路径与中文编码问题） */
export function computeProjectKey(rootPath: string): string {
  return createHash('sha256').update(resolve(rootPath)).digest('hex').slice(0, 16);
}

/** 获取工程扫描根目录列表 */
export function getScanRoots(extraRoots: string[] = []): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const normalized = resolve(trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      roots.push(normalized);
    }
  };

  for (const r of extraRoots) add(r);

  const envRoots = process.env.KODA_SCAN_ROOTS;
  if (envRoots) {
    for (const part of envRoots.split(':')) add(part);
  }

  add(join(homedir(), 'Movies', 'Flova'));
  return roots;
}

/** 判断目录是否为合法 Koda (Flova) 工程 */
export function isKodaProjectDir(dirPath: string): boolean {
  try {
    if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) return false;
    return (
      existsSync(join(dirPath, '.flova', 'project.json')) ||
      existsSync(join(dirPath, '.flova', 'Source', 'flova.html'))
    );
  } catch {
    return false;
  }
}

/** 安全地将相对路径解析到根目录内，拒绝穿越攻击 */
export function safeResolveWithin(baseDir: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0')) return null;
  const cleaned = relPath.replace(/^\/+/, '');
  if (!cleaned) return null;
  const baseResolved = resolve(baseDir);
  const target = resolve(baseResolved, cleaned);
  if (target === baseResolved) return null;
  if (!target.startsWith(baseResolved + sep)) return null;
  return target;
}

/** 反转义常见 HTML 实体 */
export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 解析单个 HTML 标签的属性表（支持单引号、双引号、无引号与布尔属性） */
export function parseTagAttributes(attrString: string): Record<string, string | true> {
  const attrs: Record<string, string | true> = {};
  const re =
    /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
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

function getStringAttr(attrs: Record<string, string | true>, key: string): string | null {
  const val = attrs[key.toLowerCase()];
  if (typeof val === 'string') return val;
  return null;
}

function getNumberAttr(
  attrs: Record<string, string | true>,
  key: string,
  fallback: number
): number {
  const raw = getStringAttr(attrs, key);
  if (raw === null || raw.trim() === '') return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

function hasBoolAttr(attrs: Record<string, string | true>, key: string): boolean {
  const val = attrs[key.toLowerCase()];
  if (val === true) return true;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    return lower !== 'false' && lower !== '0';
  }
  return false;
}

/** 去除 HTML 注释 */
function stripHtmlComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '');
}

/** 去除 HTML 内部标签获取纯文本 */
function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, '').trim());
}

/** 安全地解析 data-variable-values JSON */
function parseVariablesJson(raw: string | null): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 忽略损坏的 JSON 变量对象
  }
  return {};
}

/** 编码相对路径各段，生成安全的 URL 路径 */
function encodeUrlPathSegments(relPath: string): string {
  return relPath
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/** 从工程目录读取 flova.html 时间线列表 */
export function parseFlovaEntryTimelines(sourceRoot: string): KodaTimelineRef[] {
  const entryPath = join(sourceRoot, 'flova.html');
  const timelines: KodaTimelineRef[] = [];

  if (existsSync(entryPath)) {
    const rawHtml = stripHtmlComments(readFileSync(entryPath, 'utf-8'));
    const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
    let m: RegExpExecArray | null;
    while ((m = linkRe.exec(rawHtml)) !== null) {
      const attrs = parseTagAttributes(m[1]);
      if (!hasBoolAttr(attrs, 'data-fc-timeline')) continue;
      const href = getStringAttr(attrs, 'href');
      if (!href) continue;
      const id = getStringAttr(attrs, 'id') ?? `tl-${timelines.length + 1}`;
      const name = stripTags(m[2]) || basename(href, '.html');
      const isDefault = hasBoolAttr(attrs, 'data-fc-default');
      timelines.push({ id, href, name, isDefault });
    }
  }

  // 若 flova.html 不存在或未列出时间线，则兜底扫描 timelines/*.html
  if (timelines.length === 0) {
    const timelinesDir = join(sourceRoot, 'timelines');
    if (existsSync(timelinesDir) && statSync(timelinesDir).isDirectory()) {
      const files = readdirSync(timelinesDir)
        .filter((f) => f.endsWith('.html'))
        .sort((a, b) => a.localeCompare(b));
      files.forEach((f, idx) => {
        timelines.push({
          id: `tl-${idx + 1}`,
          href: `timelines/${f}`,
          name: basename(f, '.html'),
          isDefault: idx === 0,
        });
      });
    }
  }

  if (timelines.length > 0 && !timelines.some((t) => t.isDefault)) {
    timelines[0].isDefault = true;
  }
  return timelines;
}

/** 读取工程摘要元数据 */
export function readKodaProjectSummary(projectRoot: string): KodaProjectSummary {
  const rootPath = resolve(projectRoot);
  const sourceRoot = join(rootPath, '.flova', 'Source');
  const projectJsonPath = join(rootPath, '.flova', 'project.json');

  let projectId = '';
  let displayName = basename(rootPath);
  let createdAt: string | null = null;
  let updatedAtMs = 0;

  try {
    updatedAtMs = statSync(rootPath).mtimeMs;
  } catch {
    updatedAtMs = Date.now();
  }

  if (existsSync(projectJsonPath)) {
    try {
      const raw = JSON.parse(readFileSync(projectJsonPath, 'utf-8')) as {
        projectId?: string;
        displayName?: string;
        createdAt?: string;
      };
      if (typeof raw.projectId === 'string') projectId = raw.projectId;
      if (typeof raw.displayName === 'string' && raw.displayName.trim()) {
        displayName = raw.displayName.trim();
      }
      if (typeof raw.createdAt === 'string') createdAt = raw.createdAt;
      const pjMtime = statSync(projectJsonPath).mtimeMs;
      if (pjMtime > updatedAtMs) updatedAtMs = pjMtime;
    } catch {
      // 忽略损坏的 project.json，回退目录名
    }
  }

  const timelines = parseFlovaEntryTimelines(sourceRoot);
  const defaultTl = timelines.find((t) => t.isDefault) ?? timelines[0] ?? null;

  // 若时间线文件更新更近，更新 updatedAt 用于按最近修改排序
  for (const tl of timelines) {
    const abs = safeResolveWithin(sourceRoot, tl.href);
    if (abs && existsSync(abs)) {
      try {
        const mt = statSync(abs).mtimeMs;
        if (mt > updatedAtMs) updatedAtMs = mt;
      } catch {
        // 忽略 stat 异常
      }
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
    defaultTimelineHref: defaultTl ? defaultTl.href : null,
  };
}

/** 扫描并列出全部 Koda 工程（按最近修改倒序排列） */
export function scanKodaProjects(extraRoots: string[] = []): KodaProjectSummary[] {
  const roots = getScanRoots(extraRoots);
  const found = new Map<string, KodaProjectSummary>();

  for (const root of roots) {
    if (!existsSync(root)) continue;
    try {
      if (!statSync(root).isDirectory()) continue;
    } catch {
      continue;
    }

    // 扫描根目录本身可能就是一个 Koda 工程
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
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const candidate = join(root, entry.name);
      if (isKodaProjectDir(candidate)) {
        const summary = readKodaProjectSummary(candidate);
        found.set(summary.rootPath, summary);
      }
    }
  }

  return Array.from(found.values()).sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
}

/** 根据 projectKey / 绝对路径 / 目录名 / displayName / projectId 定位工程 */
export function resolveKodaProject(
  query: string | undefined | null,
  registry: Map<string, string>,
  extraRoots: string[] = []
): KodaProjectSummary | null {
  const projects = scanKodaProjects(extraRoots);
  for (const p of projects) {
    registry.set(p.projectKey, p.rootPath);
  }

  const trimmed = query?.trim();
  if (!trimmed) {
    return projects[0] ?? null;
  }

  // 1. 精确匹配已注册 projectKey
  const byReg = registry.get(trimmed);
  if (byReg && isKodaProjectDir(byReg)) {
    const summary = readKodaProjectSummary(byReg);
    registry.set(summary.projectKey, summary.rootPath);
    return summary;
  }

  // 2. 传入合法绝对路径
  if (isAbsolute(trimmed)) {
    const abs = resolve(trimmed);
    if (isKodaProjectDir(abs)) {
      const summary = readKodaProjectSummary(abs);
      registry.set(summary.projectKey, summary.rootPath);
      return summary;
    }
    // 兼容用户传入 .flova 或 .flova/Source 路径
    const maybeParent = abs.endsWith(`${sep}.flova${sep}Source`)
      ? resolve(abs, '..', '..')
      : abs.endsWith(`${sep}.flova`)
        ? resolve(abs, '..')
        : null;
    if (maybeParent && isKodaProjectDir(maybeParent)) {
      const summary = readKodaProjectSummary(maybeParent);
      registry.set(summary.projectKey, summary.rootPath);
      return summary;
    }
  }

  // 3. 在扫描结果中匹配 projectId / 目录名 / displayName
  const lower = trimmed.toLowerCase();
  const exact = projects.find(
    (p) =>
      p.projectKey === trimmed ||
      p.projectId === trimmed ||
      basename(p.rootPath) === trimmed ||
      p.displayName === trimmed
  );
  if (exact) return exact;

  const fuzzy = projects.find(
    (p) =>
      p.displayName.toLowerCase().includes(lower) ||
      basename(p.rootPath).toLowerCase().includes(lower)
  );
  return fuzzy ?? null;
}

/** 从一段 <section> 内部 HTML 中提取顶层 clip 元素 */
function parseSectionClips(
  sectionHtml: string,
  project: KodaProjectSummary,
  mediaBaseUrl: string,
  sourceBaseUrl: string,
  assetTracker: {
    uniquePaths: Map<string, { kind: 'video' | 'image' | 'audio'; exists: boolean; size: number }>;
    missing: Set<string>;
    components: Set<string>;
  }
): KodaClip[] {
  const clips: KodaClip[] = [];
  const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(sectionHtml)) !== null) {
    const tag = match[1].toLowerCase();
    // 跳过闭合标签（正则不会匹配 </...>）以及无关内部标签
    if (tag !== 'video' && tag !== 'img' && tag !== 'audio' && tag !== 'div') {
      continue;
    }
    const attrs = parseTagAttributes(match[2]);
    const compSrc = getStringAttr(attrs, 'data-composition-src');
    const src = getStringAttr(attrs, 'src') ?? '';
    const hasStart = getStringAttr(attrs, 'data-start') !== null;

    // 只识别真正的 clip 元素
    if (tag === 'div' && !compSrc) continue;
    if (!hasStart && !compSrc && !src) continue;

    // 如果是非自闭合标签且后面紧跟匹配闭合标签，跳过内部子元素
    if (!VOID_TAGS.has(tag) && match[3] !== '/') {
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = sectionHtml.slice(tagRe.lastIndex);
      const closeMatch = closeRe.exec(rest);
      if (closeMatch) {
        tagRe.lastIndex += closeMatch.index + closeMatch[0].length;
      }
    }

    const kind: KodaClipKind = compSrc
      ? 'component'
      : tag === 'video'
        ? 'video'
        : tag === 'img'
          ? 'image'
          : 'audio';

    const id = getStringAttr(attrs, 'id') ?? `${kind}-${clips.length + 1}`;
    const backend = getStringAttr(attrs, 'data-fc-backend');
    const start = getNumberAttr(attrs, 'data-start', 0);
    const duration = Math.max(0, getNumberAttr(attrs, 'data-duration', 0));
    const mediaStart = Math.max(0, getNumberAttr(attrs, 'data-media-start', 0));
    const playbackStart = Math.max(0, getNumberAttr(attrs, 'data-playback-start', 0));
    const playbackRate = Math.max(0.05, getNumberAttr(attrs, 'data-playback-rate', 1));
    const volume = Math.max(0, getNumberAttr(attrs, 'data-volume', 1));
    const fadeIn = Math.max(0, getNumberAttr(attrs, 'data-fade-in', 0));
    const fadeOut = Math.max(0, getNumberAttr(attrs, 'data-fade-out', 0));
    const label = getStringAttr(attrs, 'data-fc-label') ?? '';
    const muted = hasBoolAttr(attrs, 'muted');
    const disabled = hasBoolAttr(attrs, 'data-fc-disabled');
    const inlineStyle = getStringAttr(attrs, 'style') ?? '';
    const variables = parseVariablesJson(getStringAttr(attrs, 'data-variable-values'));

    // 原生特效与非 web 组件标记
    const nativeEffectHints: string[] = [];
    if (getStringAttr(attrs, 'data-fc-effects') !== null) nativeEffectHints.push('effects');
    if (getStringAttr(attrs, 'data-fc-transitions') !== null) nativeEffectHints.push('transitions');
    if (getStringAttr(attrs, 'data-fc-speed') !== null) nativeEffectHints.push('speed-curve');
    const hasNativeEffects = nativeEffectHints.length > 0;
    const unsupportedBackend =
      kind === 'component' && backend !== null && backend.toLowerCase() !== 'web';

    // 解析路径与浏览器可访问 URL
    let mediaUrl: string | null = null;
    let componentUrl: string | null = null;
    let resolvedPath: string | null = null;
    let fileExists: boolean | null = null;
    let fileSize: number | null = null;

    if (kind === 'component' && compSrc) {
      const absComp = safeResolveWithin(project.sourceRoot, compSrc);
      resolvedPath = absComp;
      if (absComp) {
        fileExists = existsSync(absComp);
        if (fileExists) {
          try {
            fileSize = statSync(absComp).size;
          } catch {
            fileSize = null;
          }
        }
        const rel = relative(project.sourceRoot, absComp).split(sep).join('/');
        componentUrl = `${sourceBaseUrl}/${encodeUrlPathSegments(rel)}`;
        assetTracker.components.add(absComp);
        if (!fileExists) assetTracker.missing.add(compSrc);
      } else {
        fileExists = false;
        assetTracker.missing.add(compSrc);
      }
    } else if (src) {
      if (src.startsWith('@project/')) {
        const rel = src.slice('@project/'.length);
        const abs = safeResolveWithin(project.rootPath, rel);
        resolvedPath = abs;
        if (abs) {
          fileExists = existsSync(abs);
          if (fileExists) {
            try {
              fileSize = statSync(abs).size;
            } catch {
              fileSize = 0;
            }
          }
          const normalizedRel = relative(project.rootPath, abs).split(sep).join('/');
          mediaUrl = `${mediaBaseUrl}/${encodeUrlPathSegments(normalizedRel)}`;
          if (!assetTracker.uniquePaths.has(abs)) {
            assetTracker.uniquePaths.set(abs, {
              kind: kind as 'video' | 'image' | 'audio',
              exists: Boolean(fileExists),
              size: fileSize ?? 0,
            });
          }
          if (!fileExists) assetTracker.missing.add(src);
        } else {
          fileExists = false;
          assetTracker.missing.add(src);
        }
      } else if (src.startsWith('@external/')) {
        // 外部链接素材暂不支持直接代理，保留提示
        fileExists = null;
      } else if (!/^https?:\/\//i.test(src) && !src.startsWith('data:')) {
        const abs = safeResolveWithin(project.sourceRoot, src);
        resolvedPath = abs;
        if (abs) {
          fileExists = existsSync(abs);
          if (fileExists) {
            try {
              fileSize = statSync(abs).size;
            } catch {
              fileSize = 0;
            }
          }
          const normalizedRel = relative(project.sourceRoot, abs).split(sep).join('/');
          mediaUrl = `${sourceBaseUrl}/${encodeUrlPathSegments(normalizedRel)}`;
          if (!assetTracker.uniquePaths.has(abs)) {
            assetTracker.uniquePaths.set(abs, {
              kind: kind as 'video' | 'image' | 'audio',
              exists: Boolean(fileExists),
              size: fileSize ?? 0,
            });
          }
          if (!fileExists) assetTracker.missing.add(src);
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
      label:
        label ||
        (kind === 'component' && typeof variables.text === 'string'
          ? variables.text
          : id),
      muted,
      disabled,
      inlineStyle,
      variables,
      hasNativeEffects,
      nativeEffectHints,
      unsupportedBackend,
      resolvedPath,
      fileExists,
      fileSize,
    });
  }

  return clips.sort((a, b) => a.start - b.start);
}

/** 解析单个时间线 HTML 文档 */
export function parseTimelineHtml(
  html: string,
  timelineRef: KodaTimelineRef,
  project: KodaProjectSummary,
  mediaBaseUrl: string,
  sourceBaseUrl: string
): KodaTimelineData {
  const cleaned = stripHtmlComments(html);
  const warnings: string[] = [];

  // 解析 <title>
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(cleaned);
  const title = titleMatch ? stripTags(titleMatch[1]) : timelineRef.name;

  // 解析 fps
  let fps = 30;
  const metaRe = /<meta\b([^>]*)>/gi;
  let metaMatch: RegExpExecArray | null;
  while ((metaMatch = metaRe.exec(cleaned)) !== null) {
    const attrs = parseTagAttributes(metaMatch[1]);
    if (getStringAttr(attrs, 'name')?.toLowerCase() === 'fc-fps') {
      const parsed = Number(getStringAttr(attrs, 'content'));
      if (Number.isFinite(parsed) && parsed > 0) fps = parsed;
    }
  }

  // 提取所有 <style> 文本
  const styleParts: string[] = [];
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let styleMatch: RegExpExecArray | null;
  while ((styleMatch = styleRe.exec(cleaned)) !== null) {
    styleParts.push(styleMatch[1]);
  }
  const styleText = styleParts.join('\n');

  // 解析 <main ...>...</main>
  const mainMatch = /<main\b([^>]*)>([\s\S]*?)<\/main>/i.exec(cleaned);
  const mainAttrs = mainMatch ? parseTagAttributes(mainMatch[1]) : {};
  const mainInner = mainMatch ? mainMatch[2] : cleaned;

  const width = Math.max(1, getNumberAttr(mainAttrs, 'data-width', 1920));
  const height = Math.max(1, getNumberAttr(mainAttrs, 'data-height', 1080));
  const declaredDuration = getNumberAttr(mainAttrs, 'data-duration', 0);

  // 解析 <section ...>...</section>
  const rawSections: Array<{ attrs: Record<string, string | true>; inner: string }> = [];
  const sectionRe = /<section\b([^>]*)>([\s\S]*?)<\/section>/gi;
  let secMatch: RegExpExecArray | null;
  while ((secMatch = sectionRe.exec(mainInner)) !== null) {
    rawSections.push({
      attrs: parseTagAttributes(secMatch[1]),
      inner: secMatch[2],
    });
  }

  const assetTracker = {
    uniquePaths: new Map<
      string,
      { kind: 'video' | 'image' | 'audio'; exists: boolean; size: number }
    >(),
    missing: new Set<string>(),
    components: new Set<string>(),
  };

  let maxClipEnd = 0;
  let hasNativeEffects = false;
  let hasUnsupportedBackend = false;

  const tracks: KodaTrack[] = rawSections.map((sec, idx) => {
    const id = getStringAttr(sec.attrs, 'id') ?? `track-${idx + 1}`;
    const name = getStringAttr(sec.attrs, 'data-fc-track-name') ?? id;
    const hidden = hasBoolAttr(sec.attrs, 'data-fc-hidden');
    const muted = hasBoolAttr(sec.attrs, 'data-fc-muted');
    const locked = hasBoolAttr(sec.attrs, 'data-fc-locked');

    const clips = parseSectionClips(sec.inner, project, mediaBaseUrl, sourceBaseUrl, assetTracker);
    for (const c of clips) {
      if (c.end > maxClipEnd) maxClipEnd = c.end;
      if (c.hasNativeEffects) hasNativeEffects = true;
      if (c.unsupportedBackend) hasUnsupportedBackend = true;
    }

    return {
      id,
      name,
      index: idx,
      zIndex: rawSections.length - idx,
      hidden,
      muted,
      locked,
      clips,
    };
  });

  const duration = declaredDuration > 0 ? declaredDuration : maxClipEnd;

  let videoFiles = 0;
  let imageFiles = 0;
  let audioFiles = 0;
  let existingFiles = 0;
  let totalBytes = 0;

  for (const info of assetTracker.uniquePaths.values()) {
    if (info.kind === 'video') videoFiles += 1;
    else if (info.kind === 'image') imageFiles += 1;
    else if (info.kind === 'audio') audioFiles += 1;
    if (info.exists) {
      existingFiles += 1;
      totalBytes += info.size;
    }
  }

  if (assetTracker.missing.size > 0) {
    warnings.push(`发现 ${assetTracker.missing.size} 个缺失素材或组件路径`);
  }
  if (hasNativeEffects) {
    warnings.push('时间线包含 Koda 原生特效/转场/变速曲线，建议点击「在 Koda 中打开」查看完整渲染');
  }
  if (hasUnsupportedBackend) {
    warnings.push('时间线包含非 web backend 组件（如 Remotion/HyperFrames），预览仅做占位提示');
  }

  const assets: KodaAssetStats = {
    totalUniqueFiles: assetTracker.uniquePaths.size,
    existingFiles,
    missingFiles: Array.from(assetTracker.missing),
    videoFiles,
    imageFiles,
    audioFiles,
    componentSources: assetTracker.components.size,
    totalBytes,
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
    hasUnsupportedBackend,
  };
}

/** 加载完整工程 + 指定时间线数据包 */
export function loadKodaProjectPayload(
  project: KodaProjectSummary,
  timelineHref?: string | null
): KodaProjectPayload {
  const mediaBaseUrl = `/media/${project.projectKey}`;
  const sourceBaseUrl = `/source/${project.projectKey}`;

  if (project.timelines.length === 0) {
    throw new Error(`工程中未找到任何时间线：${project.displayName}`);
  }

  const targetRef =
    (timelineHref ? project.timelines.find((t) => t.href === timelineHref) : undefined) ??
    project.timelines.find((t) => t.isDefault) ??
    project.timelines[0];

  const absTimelinePath = safeResolveWithin(project.sourceRoot, targetRef.href);
  if (!absTimelinePath || !existsSync(absTimelinePath)) {
    throw new Error(`时间线文件不存在：${targetRef.href}`);
  }

  const html = readFileSync(absTimelinePath, 'utf-8');
  const timeline = parseTimelineHtml(html, targetRef, project, mediaBaseUrl, sourceBaseUrl);

  return {
    project,
    timeline,
    mediaBaseUrl,
    sourceBaseUrl,
  };
}

/** 查找本地 flova-cli.mjs 可执行脚本 */
export function findFlovaCliPath(): string | null {
  const envCli = process.env.FLOVA_CLI?.trim();
  if (envCli && existsSync(envCli)) return envCli;
  if (existsSync(DEFAULT_FLOVA_CLI_PATH)) return DEFAULT_FLOVA_CLI_PATH;
  return null;
}

/** 解析 flova-cli JSON 输出 */
function parseCliJsonOutput(stdout: string, stderr: string, exitErr?: unknown): KodaCliCheckResult {
  const candidate = stdout.trim() || stderr.trim();
  if (candidate) {
    try {
      const parsed = JSON.parse(candidate) as {
        ok?: boolean;
        diagnostics?: KodaCliDiagnostic[];
      };
      return {
        ok: Boolean(parsed.ok),
        diagnostics: Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [],
      };
    } catch {
      // 非 JSON 输出时回退到 raw
    }
  }
  return {
    ok: false,
    diagnostics: [],
    raw: candidate.slice(0, 2000),
    error: exitErr instanceof Error ? exitErr.message : candidate || 'CLI 执行失败',
  };
}

/** 调用官方 flova-cli.mjs 执行 lint 与 validate */
export async function validateKodaProject(
  project: KodaProjectSummary
): Promise<KodaValidationResult> {
  const cliPath = findFlovaCliPath();
  const checkedAt = new Date().toISOString();
  if (!cliPath) {
    return {
      available: false,
      cliPath: null,
      reason: '未检测到本地 Flova Koda 安装（找不到 flova-cli.mjs）',
      checkedAt,
      projectKey: project.projectKey,
      lint: null,
      validate: null,
    };
  }

  const runSub = async (subcommand: 'lint' | 'validate'): Promise<KodaCliCheckResult> => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [cliPath, subcommand, '--json'], {
        cwd: project.sourceRoot,
        timeout: 25_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseCliJsonOutput(stdout, stderr);
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return parseCliJsonOutput(e.stdout ?? '', e.stderr ?? '', err);
    }
  };

  // 若当前运行时是 bun，尽量用 node 运行 flova-cli.mjs 以匹配 Flova 官方约定
  const runner = (() => {
    const base = basename(process.execPath).toLowerCase();
    return base.includes('node') ? process.execPath : 'node';
  })();

  const runWithNode = async (subcommand: 'lint' | 'validate'): Promise<KodaCliCheckResult> => {
    try {
      const { stdout, stderr } = await execFileAsync(runner, [cliPath, subcommand, '--json'], {
        cwd: project.sourceRoot,
        timeout: 25_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseCliJsonOutput(stdout, stderr);
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string };
      if ((e.stdout ?? '').trim() || (e.stderr ?? '').trim()) {
        return parseCliJsonOutput(e.stdout ?? '', e.stderr ?? '', err);
      }
      // 兜底用当前 execPath
      return runSub(subcommand);
    }
  };

  const [lint, validate] = await Promise.all([runWithNode('lint'), runWithNode('validate')]);
  return {
    available: true,
    cliPath,
    checkedAt,
    projectKey: project.projectKey,
    lint,
    validate,
  };
}

/** 构造时间线目录对应的相对工程名（便于导出与日志） */
export function resolveProjectDirName(projectRoot: string): string {
  return dirname(projectRoot) ? basename(projectRoot) : projectRoot;
}
