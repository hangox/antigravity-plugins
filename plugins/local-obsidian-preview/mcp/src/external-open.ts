/**
 * 外部打开与本地播放器接力工具模块
 * - 支持在 Obsidian 中打开（obsidian://open?...）、在访达中显示（open -R）、用默认/指定本地播放器打开、安全打开外部 URL
 * - 支持枚举 macOS 本机可打开音视频文件的应用列表（NSWorkspace + 60 秒扩展名缓存）
 * - 支持向反重力影音预览插件（local-media-preview）原子同步播放进度与最近文件状态
 * - 全程使用 execFile，严禁通过 shell 拼接命令
 * - 严禁向 stdout 输出日志，统一使用 console.error（stderr）
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  getDefaultMediaPluginDataDir,
  saveSharedMediaProgress,
  writeJsonAtomic,
} from './progress-store';
import type {
  HandoffMediaPluginInput,
  HandoffMediaPluginResult,
  ListOpenAppsResult,
  OpenExternalInput,
  OpenExternalResult,
  OpenWithAppItem,
} from './types';
import {
  buildObsidianUri,
  detectVaultRoot,
  isPathAllowed,
  resolveInputPath,
} from './vault-scanner';

const execFileAsync = promisify(execFile);

const ALLOWED_URL_PROTOCOLS = new Set<string>(['http:', 'https:', 'mailto:', 'obsidian:']);
const BUNDLE_ID_RE = /^[A-Za-z0-9._-]+$/;
const APP_CACHE_TTL_MS = 60_000;
const MAX_MEDIA_RECENT_FILES = 50;

const openAppsCache = new Map<string, { expiresAt: number; apps: OpenWithAppItem[]; defaultPath: string }>();

const JXA_LIST_OPEN_APPS = `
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

/** 校验外部 URL 是否安全 */
export function validateSafeExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('外部 URL 不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的外部 URL：${trimmed}`);
  }
  if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    throw new Error(`安全限制：不支持打开协议 ${parsed.protocol}`);
  }
  return parsed.toString();
}

/** 将绝对路径或相对 vaultRoot 的路径解析为合法且存在的本地绝对路径 */
function validateLocalPath(rawPath: string, vaultRoot?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('目标路径不能为空');
  }
  let absPath = resolveInputPath(trimmed);
  if (!absPath && vaultRoot?.trim() && !isAbsolute(trimmed)) {
    const absVault = resolveInputPath(vaultRoot);
    if (absVault) {
      absPath = resolve(absVault, trimmed);
    }
  }
  if (!absPath) {
    throw new Error('目标路径必须是合法的本地绝对路径或 file:// URI');
  }
  if (!isPathAllowed(absPath)) {
    throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
  }
  if (!existsSync(absPath)) {
    throw new Error(`文件不存在：${absPath}`);
  }
  return absPath;
}

/** 枚举本机可打开目标文件的应用列表（默认应用置顶，按扩展名缓存 60 秒） */
export async function listOpenWithApps(
  rawPath: string,
  vaultRoot?: string
): Promise<ListOpenAppsResult> {
  const absFile = validateLocalPath(rawPath, vaultRoot);
  if (process.platform !== 'darwin') {
    return {
      filePath: absFile,
      defaultApp: null,
      apps: [],
      canReveal: process.platform === 'linux' || process.platform === 'win32',
    };
  }

  const extKey = extname(absFile).toLowerCase() || '__none__';
  const now = Date.now();
  const cached = openAppsCache.get(extKey);
  if (cached && cached.expiresAt > now) {
    const defaultApp = cached.apps.find((item) => item.isDefault) ?? cached.apps[0] ?? null;
    return { filePath: absFile, defaultApp, apps: cached.apps, canReveal: true };
  }

  try {
    const { stdout } = await execFileAsync(
      'osascript',
      ['-l', 'JavaScript', '-e', JXA_LIST_OPEN_APPS, '--', absFile],
      { encoding: 'utf-8', timeout: 3500, maxBuffer: 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout.trim() || '{}') as {
      defaultPath?: string;
      apps?: Array<{ path?: string; name?: string; bundleId?: string }>;
    };
    const defaultPath = typeof parsed.defaultPath === 'string' ? parsed.defaultPath : '';
    const seen = new Set<string>();
    const normalized: OpenWithAppItem[] = [];

    for (const item of Array.isArray(parsed.apps) ? parsed.apps : []) {
      const appPath = typeof item?.path === 'string' ? item.path.trim() : '';
      if (!appPath || seen.has(appPath) || !appPath.endsWith('.app')) continue;
      seen.add(appPath);
      const fallbackName = basename(appPath, '.app');
      const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : fallbackName;
      const bundleId = typeof item?.bundleId === 'string' ? item.bundleId.trim() : '';
      normalized.push({
        name,
        path: appPath,
        bundleId,
        isDefault: Boolean(defaultPath && appPath === defaultPath),
      });
    }

    if (defaultPath && !seen.has(defaultPath) && defaultPath.endsWith('.app') && existsSync(defaultPath)) {
      normalized.push({
        name: basename(defaultPath, '.app'),
        path: defaultPath,
        bundleId: '',
        isDefault: true,
      });
    }

    normalized.sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    openAppsCache.set(extKey, {
      expiresAt: now + APP_CACHE_TTL_MS,
      apps: normalized,
      defaultPath,
    });
    const defaultApp = normalized.find((item) => item.isDefault) ?? normalized[0] ?? null;
    return { filePath: absFile, defaultApp, apps: normalized, canReveal: true };
  } catch (err) {
    console.error('[local-obsidian-preview] 枚举打开方式应用失败:', err);
    return { filePath: absFile, defaultApp: null, apps: [], canReveal: true };
  }
}

/**
 * 将当前播放秒数与目标文件路径原子同步到反重力影音预览插件（local-media-preview），
 * 以便右侧打开影音预览标签页时无缝从同一秒续播（完全保留其既有音量/倍速/项目偏好）
 */
export function handoffToLocalMediaPreview(
  input: HandoffMediaPluginInput,
  mediaPluginDataDir?: string
): HandoffMediaPluginResult {
  const absFile = validateLocalPath(input.filePath, input.vaultRoot);
  let realFile = absFile;
  try {
    realFile = realpathSync(absFile);
  } catch {
    realFile = absFile;
  }
  const st = statSync(realFile);
  if (!st.isFile()) {
    throw new Error('目标路径不是普通文件');
  }

  const targetDataDir = mediaPluginDataDir ?? getDefaultMediaPluginDataDir();

  let syncedSeconds: number | undefined;
  let fileId = '';
  if (typeof input.currentTimeSec === 'number' && Number.isFinite(input.currentTimeSec) && input.currentTimeSec >= 0) {
    const saved = saveSharedMediaProgress(
      { filePath: realFile, currentTimeSec: input.currentTimeSec },
      targetDataDir
    );
    if (saved) {
      fileId = saved.fileId;
      syncedSeconds = saved.seconds;
    }
  }

  // 同步更新 state.json 的 lastFile 与 recentFiles，完整保留既有音频/倍速/项目记忆字段
  const statePath = join(targetDataDir, 'state.json');
  let nextState: Record<string, unknown> = {
    recentFiles: [],
    recentRoots: [],
    lastFile: '',
    audioScope: 'project',
    globalAudioPref: { muted: false, volume: 0.85, playbackRate: 1 },
    projectPrefs: {},
  };
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        nextState = { ...nextState, ...(parsed as Record<string, unknown>) };
      }
    } catch (err) {
      console.error('[local-obsidian-preview] 读取影音插件状态失败，使用兼容默认值:', err);
    }
  }
  const prevRecent = Array.isArray(nextState.recentFiles)
    ? nextState.recentFiles.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    : [];
  nextState.lastFile = realFile;
  nextState.recentFiles = [realFile, ...prevRecent.filter((p) => p !== realFile)].slice(0, MAX_MEDIA_RECENT_FILES);
  writeJsonAtomic(statePath, nextState);

  console.error(
    `[local-obsidian-preview] 已同步进度至影音预览插件: fileId=${fileId} seconds=${syncedSeconds ?? 'skip'}`
  );
  return {
    ok: true,
    filePath: realFile,
    fileUri: pathToFileURL(realFile).href,
    syncedSeconds,
  };
}

/** 使用系统命令行打开 URL 或 URI */
async function openUriWithSystem(uri: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('open', [uri], { timeout: 5000 });
    return;
  }
  if (process.platform === 'linux') {
    await execFileAsync('xdg-open', [uri], { timeout: 5000 });
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'start', '', uri], { timeout: 5000 });
    return;
  }
  throw new Error(`暂不支持在当前平台 (${process.platform}) 打开外部链接`);
}

/** 使用指定的本地应用打开文件 */
async function openWithSpecificApp(
  absFile: string,
  appPath?: string,
  bundleId?: string
): Promise<string> {
  if (process.platform !== 'darwin') {
    await openUriWithSystem(absFile);
    return '默认应用';
  }
  const trimmedApp = appPath?.trim() || '';
  const trimmedBundle = bundleId?.trim() || '';
  if (trimmedApp) {
    if (!trimmedApp.endsWith('.app') || !existsSync(trimmedApp) || !isPathAllowed(trimmedApp)) {
      throw new Error(`无效的应用路径：${trimmedApp}`);
    }
    const appSt = statSync(trimmedApp);
    if (!appSt.isDirectory()) {
      throw new Error(`目标应用不是有效应用包：${trimmedApp}`);
    }
    await execFileAsync('open', ['-a', trimmedApp, absFile], { timeout: 5000 });
    return basename(trimmedApp, '.app');
  }
  if (trimmedBundle) {
    if (!BUNDLE_ID_RE.test(trimmedBundle)) {
      throw new Error(`无效的 Bundle ID：${trimmedBundle}`);
    }
    await execFileAsync('open', ['-b', trimmedBundle, absFile], { timeout: 5000 });
    return trimmedBundle;
  }
  await openUriWithSystem(absFile);
  return '默认应用';
}

/** 在访达/文件管理器中定位显示指定文件 */
async function revealInFileManager(absPath: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('open', ['-R', absPath], { timeout: 5000 });
    return;
  }
  if (process.platform === 'linux') {
    const targetDir = statSync(absPath).isDirectory() ? absPath : dirname(absPath);
    await execFileAsync('xdg-open', [targetDir], { timeout: 5000 });
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('explorer', [`/select,${absPath}`], { timeout: 5000 });
    return;
  }
  throw new Error(`暂不支持在当前平台 (${process.platform}) 在文件管理器中显示`);
}

/** 在 macOS 上优先用无边框 Chromium 应用窗口打开本机 /standalone 页面，实现切会话零重载 */
export async function openStandaloneWindow(rawUrl: string): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`无效的独立窗口 URL：${rawUrl}`);
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.pathname !== '/standalone'
  ) {
    throw new Error('安全限制：独立常驻窗口仅允许打开本机 127.0.0.1/standalone');
  }
  const safeUrl = parsed.toString();

  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app',
      join(homedir(), 'Applications', 'Google Chrome.app'),
      '/Applications/Microsoft Edge.app',
      '/Applications/Brave Browser.app',
    ];
    for (const appPath of candidates) {
      if (existsSync(appPath)) {
        try {
          await execFileAsync(
            'open',
            ['-na', appPath, '--args', `--app=${safeUrl}`, '--window-size=1280,860'],
            { timeout: 5000 }
          );
          return '已在独立常驻窗口打开';
        } catch (err) {
          console.error(`[local-obsidian-preview] 调用 ${appPath} 启动独立窗口失败，尝试降级:`, err);
        }
      }
    }
  }

  await openUriWithSystem(safeUrl);
  return '已在浏览器独立标签打开';
}

/** 执行外部打开动作 */
export async function performExternalOpen(
  input: OpenExternalInput,
  knownRoots: string[] = []
): Promise<OpenExternalResult> {
  switch (input.action) {
    case 'obsidian': {
      let targetUri = '';
      if (input.url && input.url.trim().toLowerCase().startsWith('obsidian://')) {
        targetUri = validateSafeExternalUrl(input.url);
      } else if (input.filePath && input.filePath.trim()) {
        const absFile = validateLocalPath(input.filePath, input.vaultRoot);
        const vaultRoot = input.vaultRoot?.trim()
          ? resolveInputPath(input.vaultRoot) ?? detectVaultRoot(absFile, knownRoots).vaultRoot
          : detectVaultRoot(absFile, knownRoots).vaultRoot;
        targetUri = buildObsidianUri(vaultRoot, absFile);
      } else {
        throw new Error('在 Obsidian 中打开时必须提供 filePath 或 obsidian:// url');
      }
      await openUriWithSystem(targetUri);
      console.error(`[local-obsidian-preview] 已调用 Obsidian 打开: ${targetUri}`);
      return { ok: true, message: '已在 Obsidian 中打开' };
    }

    case 'finder': {
      if (!input.filePath?.trim()) {
        throw new Error('在访达中显示时必须提供 filePath');
      }
      const absFile = validateLocalPath(input.filePath, input.vaultRoot);
      await revealInFileManager(absFile);
      console.error(`[local-obsidian-preview] 已在访达中显示: ${absFile}`);
      return { ok: true, message: `已在访达中显示：${absFile}` };
    }

    case 'default': {
      if (!input.filePath?.trim()) {
        throw new Error('用默认应用打开时必须提供 filePath');
      }
      const absFile = validateLocalPath(input.filePath, input.vaultRoot);
      await openUriWithSystem(absFile);
      console.error(`[local-obsidian-preview] 已用默认应用打开: ${absFile}`);
      return { ok: true, message: `已用默认应用打开：${absFile}` };
    }

    case 'app': {
      if (!input.filePath?.trim()) {
        throw new Error('用指定应用打开时必须提供 filePath');
      }
      const absFile = validateLocalPath(input.filePath, input.vaultRoot);
      const appName = await openWithSpecificApp(absFile, input.appPath, input.bundleId);
      console.error(`[local-obsidian-preview] 已调用本地应用 ${appName} 打开: ${absFile}`);
      return { ok: true, message: `已用 ${appName} 打开` };
    }

    case 'standalone': {
      if (!input.url?.trim()) {
        throw new Error('打开独立常驻窗口时必须提供 url');
      }
      const message = await openStandaloneWindow(input.url);
      console.error(`[local-obsidian-preview] 已拉起独立常驻窗口: ${input.url}`);
      return { ok: true, message };
    }

    case 'url': {
      if (!input.url?.trim()) {
        throw new Error('打开链接时必须提供 url');
      }
      const safeUrl = validateSafeExternalUrl(input.url);
      await openUriWithSystem(safeUrl);
      console.error(`[local-obsidian-preview] 已打开外部链接: ${safeUrl}`);
      return { ok: true, message: `已打开链接：${safeUrl}` };
    }

    default:
      throw new Error(`不支持的外部打开动作：${String(input.action)}`);
  }
}
