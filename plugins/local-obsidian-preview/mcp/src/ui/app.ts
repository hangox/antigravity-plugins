/**
 * 反重力 Obsidian 预览 (Local Obsidian Preview) v1.1.0 —— 主控状态机
 *
 * 升级亮点：
 * - 极速打开：file_viewer 首包 includeDocument=true；同 Vault 切换 includeTree=false 复用侧栏 DOM；标准相对图片免 RPC 直拼
 * - 全文档懒加载 Vault 树：全部/笔记/媒体 三档胶囊 + app_list_dir 懒展开缓存 + 180ms 防抖全库搜索
 * - 多媒体跨插件联动：com.google.antigravity/toggle-aux-pane（tabType: fileView）联动影音/网页预览，不支持时优雅降级
 */

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import type {
  AnnotationItem,
  CopyImageResult,
  DocumentPayload,
  ExternalOpenAction,
  FileKind,
  FileViewerIncoming,
  FileViewerInitPayload,
  FindBarPosition,
  GetVaultTreeResult,
  ListDirResult,
  MarkdownDocRecord,
  OpenExternalResult,
  PersistedState,
  ReadEmbedResult,
  ResolveFileByContentResult,
  ResolvedLinkResult,
  SearchFilesResult,
  StatDocumentResult,
  ThemeMode,
  TocHeading,
  ToolInitialPayload,
  TreeScope,
  UniversalFilePayload,
  VaultTreeNode,
  ViewMode,
  WidthMode,
} from '../types';
import { DEFAULT_PERSISTED_STATE } from '../types';
import { AnnotationsController } from './annotations';
import { LightboxController } from './lightbox';
import {
  collectLightboxItems,
  enhanceRenderedDocument,
  parseMarkdownToHtml,
  renderMermaidForTheme,
  syncHljsTheme,
} from './markdown-engine';
import type { SourceViewer, SourceViewerOptions } from './source-viewer';

interface HistoryEntry {
  filePath: string;
  fileKind?: FileKind;
  heading?: string;
  scrollTop?: number;
}

const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|avif|mp4|webm|mov|m4v|mkv|ogv|mp3|wav|m4a|ogg|aac|flac|opus|pdf)$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|mkv|ogv)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|ogg|aac|flac|opus)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const HTML_EXT_RE = /\.html?$/i;

// 避免在前端 bundle 重复引入整包 zod，按 ZodType 协议提供零开销透传 schema
const ToggleAuxPaneResultSchema = {
  parse: (value: unknown) => value,
  safeParse: (value: unknown) => ({ success: true as const, data: value }),
  '~standard': {
    version: 1 as const,
    vendor: 'lmp',
    validate: (value: unknown) => ({ value }),
  },
};

const els = {
  sidebarToggleBtn: document.getElementById('sidebar-toggle-btn') as HTMLButtonElement,
  sidebarCloseBtn: document.getElementById('sidebar-close-btn') as HTMLButtonElement,
  sidebarRefreshBtn: document.getElementById('sidebar-refresh-btn') as HTMLButtonElement,
  sidebar: document.getElementById('sidebar') as HTMLElement,
  drawerBackdrop: document.getElementById('drawer-backdrop') as HTMLElement,
  vaultNameLabel: document.getElementById('vault-name-label') as HTMLElement,
  obsidianChip: document.getElementById('obsidian-chip') as HTMLElement,
  scopeBtns: [...document.querySelectorAll<HTMLButtonElement>('[data-tree-scope]')],
  treeFilterInput: document.getElementById('tree-filter-input') as HTMLInputElement,
  vaultTreeContainer: document.getElementById('vault-tree-container') as HTMLElement,

  navBackBtn: document.getElementById('nav-back-btn') as HTMLButtonElement,
  navForwardBtn: document.getElementById('nav-forward-btn') as HTMLButtonElement,
  breadcrumb: document.getElementById('breadcrumb') as HTMLElement,
  breadcrumbVault: document.getElementById('breadcrumb-vault') as HTMLElement,
  breadcrumbSep: document.getElementById('breadcrumb-sep') as HTMLElement,
  breadcrumbDir: document.getElementById('breadcrumb-dir') as HTMLElement,
  breadcrumbTitle: document.getElementById('breadcrumb-title') as HTMLElement,

  modeReadBtn: document.getElementById('mode-read-btn') as HTMLButtonElement,
  modeSourceBtn: document.getElementById('mode-source-btn') as HTMLButtonElement,
  widthBtns: [...document.querySelectorAll<HTMLButtonElement>('[data-width-mode]')],
  findToggleBtn: document.getElementById('find-toggle-btn') as HTMLButtonElement,
  inlineMediaToggleBtn: document.getElementById('inline-media-toggle-btn') as HTMLButtonElement,
  themeToggleBtn: document.getElementById('theme-toggle-btn') as HTMLButtonElement,
  openObsidianBtn: document.getElementById('open-obsidian-btn') as HTMLButtonElement,
  openMenuBtn: document.getElementById('open-menu-btn') as HTMLButtonElement,
  externalMenu: document.getElementById('external-menu') as HTMLElement,
  progressFill: document.getElementById('reading-progress-fill') as HTMLElement,

  sidebarHoverEdge: document.getElementById('sidebar-hover-edge') as HTMLElement,
  sidebarPinBtn: document.getElementById('sidebar-pin-btn') as HTMLButtonElement,
  sidebarResizer: document.getElementById('sidebar-resizer') as HTMLElement,

  imgHoverPreview: document.getElementById('img-hover-preview') as HTMLElement,
  imgHoverPreviewImg: document.getElementById('img-hover-preview-img') as HTMLImageElement,
  imgHoverPreviewCaption: document.getElementById('img-hover-preview-caption') as HTMLElement,

  noticeBanner: document.getElementById('notice-banner') as HTMLElement,
  noticeBannerText: document.getElementById('notice-banner-text') as HTMLElement,
  noticeBannerClose: document.getElementById('notice-banner-close') as HTMLButtonElement,

  findBar: document.getElementById('find-bar') as HTMLElement,
  findDragHandle: document.getElementById('find-drag-handle') as HTMLElement,
  findInput: document.getElementById('find-input') as HTMLInputElement,
  findCount: document.getElementById('find-count') as HTMLElement,
  findCaseBtn: document.getElementById('find-case-btn') as HTMLButtonElement,
  findPrevBtn: document.getElementById('find-prev-btn') as HTMLButtonElement,
  findNextBtn: document.getElementById('find-next-btn') as HTMLButtonElement,
  findCloseBtn: document.getElementById('find-close-btn') as HTMLButtonElement,

  mainViewport: document.getElementById('main-viewport') as HTMLElement,
  readScroll: document.getElementById('read-scroll') as HTMLElement,
  loadingSkeleton: document.getElementById('loading-skeleton') as HTMLElement,
  mdArticle: document.getElementById('md-article') as HTMLElement,
  articleFooter: document.getElementById('article-footer') as HTMLElement,
  articleMetaInfo: document.getElementById('article-meta-info') as HTMLElement,

  sourceContainer: document.getElementById('source-container') as HTMLElement,
  sourceBackBtn: document.getElementById('source-back-btn') as HTMLButtonElement,
  sourcePathLabel: document.getElementById('source-path-label') as HTMLElement,
  sourceSizeLabel: document.getElementById('source-size-label') as HTMLElement,
  sourceSearchBtn: document.getElementById('source-search-btn') as HTMLButtonElement,
  sourceWrapCheckbox: document.getElementById('source-wrap-checkbox') as HTMLInputElement,
  sourceCopyBtn: document.getElementById('source-copy-btn') as HTMLButtonElement,
  sourceEditorHost: document.getElementById('source-editor-host') as HTMLElement,

  universalViewer: document.getElementById('universal-viewer') as HTMLElement,
  uvBackBtn: document.getElementById('uv-back-btn') as HTMLButtonElement,
  uvKindBadge: document.getElementById('uv-kind-badge') as HTMLElement,
  uvName: document.getElementById('uv-name') as HTMLElement,
  uvRel: document.getElementById('uv-rel') as HTMLElement,
  uvSize: document.getElementById('uv-size') as HTMLElement,
  uvActions: document.getElementById('uv-actions') as HTMLElement,
  uvStage: document.getElementById('universal-stage') as HTMLElement,

  emptyState: document.getElementById('empty-state') as HTMLElement,
  emptyOpenForm: document.getElementById('empty-open-form') as HTMLFormElement,
  emptyPathInput: document.getElementById('empty-path-input') as HTMLInputElement,

  tocRail: document.getElementById('toc-rail') as HTMLElement,
  tocTicks: document.getElementById('toc-ticks') as HTMLElement,
  tocList: document.getElementById('toc-list') as HTMLElement,
  tocPinBtn: document.getElementById('toc-pin-btn') as HTMLButtonElement,

  toastContainer: document.getElementById('toast-container') as HTMLElement,
};

const state = {
  assetOrigin: '',
  vaultRoot: '',
  vaultName: '',
  hasObsidianConfig: false,
  resolveAssetPrefixUrl: '',
  currentDoc: null as MarkdownDocRecord | null,
  currentContent: '',
  currentHasMermaid: false,
  currentHasMath: false,
  currentToc: [] as TocHeading[],
  vaultTree: [] as VaultTreeNode[],
  expandedDirs: new Set<string>(),
  loadingDirs: new Set<string>(),
  treeFilter: '',
  searchResults: null as SearchFilesResult | null,
  searchLoading: false,
  searchSeq: 0,
  viewMode: 'read' as ViewMode,
  universalActive: false,
  universalFile: null as UniversalFilePayload | null,
  sourceReturnUniversal: null as UniversalFilePayload | null,
  uvHtmlViewport: 'fill' as 'fill' | 'desktop' | 'mobile',
  isFileViewerFallback: false,
  fileViewerIncoming: null as FileViewerIncoming | null,
  persisted: { ...DEFAULT_PERSISTED_STATE } as PersistedState,
  hostTheme: 'light' as 'light' | 'dark',
  hostCapabilities: undefined as McpUiHostCapabilities | undefined,
  history: [] as HistoryEntry[],
  historyIndex: -1,
  hasReceivedInitialResult: false,
  pendingReloadAfterOverlay: false,
  renderSeq: 0,
  resolvedAssetCache: new Map<string, string>(),
  floatingSidebarOpen: false,
  resizingSidebar: false,
};

const findState = {
  open: false,
  query: '',
  matchCase: false,
  matches: [] as HTMLElement[],
  currentIdx: -1,
  dragging: false,
  dragStartX: 0,
  dragStartY: 0,
  originRight: 16,
  originTop: 12,
};

let sourceViewer: SourceViewer | null = null;
let statPolling = false;
let findDebounceTimer = 0;
let searchDebounceTimer = 0;
let floatingHideTimer = 0;

const app = new App({ name: '反重力 Obsidian 预览', version: '1.3.1' }, {});

/* ========================= Toast 与通用工具 ========================= */

function showToast(text: string, tone: '' | 'ok' | 'error' = ''): void {
  const el = document.createElement('div');
  el.className = `toast${tone ? ` ${tone}` : ''}`;
  el.textContent = text;
  els.toastContainer.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  const ttl = tone === 'error' ? 3200 : 2100;
  window.setTimeout(() => {
    el.classList.remove('show');
    window.setTimeout(() => el.remove(), 220);
  }, ttl);
}

function showNotice(text: string | null): void {
  if (!text) {
    els.noticeBanner.classList.add('hidden');
    els.noticeBannerText.textContent = '';
    return;
  }
  els.noticeBannerText.textContent = text;
  els.noticeBanner.classList.remove('hidden');
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function extractTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) =>
      block && typeof block === 'object' && 'text' in block
        ? String((block as { text: unknown }).text)
        : ''
    )
    .filter(Boolean)
    .join('\n');
}

async function callTool<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const errMsg = extractTextFromContent(res.content) || `工具调用失败: ${name}`;
    throw new Error(errMsg);
  }
  return (res.structuredContent ?? {}) as T;
}

function persistPatch(patch: Partial<PersistedState>): void {
  Object.assign(state.persisted, patch);
  void callTool('app_update_state', patch as Record<string, unknown>).catch(() => {
    // 忽略后台持久化写入失败
  });
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const hashBuf = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function inferFileKind(pathOrName: string): FileKind {
  const clean = safeDecode(pathOrName).split(/[?#]/)[0] || '';
  if (/\.(md|markdown)$/i.test(clean)) return 'markdown';
  if (IMAGE_EXT_RE.test(clean)) return 'image';
  if (VIDEO_EXT_RE.test(clean)) return 'video';
  if (AUDIO_EXT_RE.test(clean)) return 'audio';
  if (HTML_EXT_RE.test(clean)) return 'html';
  if (PDF_EXT_RE.test(clean)) return 'pdf';
  if (/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|swift|c|cpp|h|hpp|css|scss|less|json|yaml|yml|toml|sh|zsh|sql|xml|vue|dart)$/i.test(clean)) return 'code';
  if (/\.(txt|log|csv|tsv|env|ini|conf)$/i.test(clean)) return 'text';
  return 'other';
}

function pathToFileUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  const encoded = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return normalized.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

/* ========================= 主题、宽度与范围 ========================= */

function resolveEffectiveDark(): boolean {
  const mode = state.persisted.themeMode;
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  if (state.hostTheme === 'dark') return true;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

function applyEffectiveTheme(rerenderMermaid = false): void {
  const isDark = resolveEffectiveDark();
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  applyDocumentTheme(isDark ? 'dark' : 'light');
  els.themeToggleBtn.title = isDark ? '切换到浅色主题' : '切换到暗色主题';

  if (state.assetOrigin) {
    syncHljsTheme(state.assetOrigin, isDark);
  }
  sourceViewer?.setTheme(isDark ? 'dark' : 'light');

  if (rerenderMermaid && state.currentHasMermaid && state.assetOrigin) {
    void renderMermaidForTheme(els.mdArticle, isDark).then(() => {
      lightbox.updateItems(collectLightboxItems(els.mdArticle));
    });
  }
}

function toggleTheme(): void {
  const next: ThemeMode = resolveEffectiveDark() ? 'light' : 'dark';
  state.persisted.themeMode = next;
  applyEffectiveTheme(true);
  persistPatch({ themeMode: next });
}

function applyWidthMode(mode: WidthMode): void {
  state.persisted.widthMode = mode;
  els.readScroll.setAttribute('data-width', mode);
  for (const btn of els.widthBtns) {
    btn.classList.toggle('active', btn.dataset.widthMode === mode);
  }
}

function getTreeScope(): TreeScope {
  return state.persisted.treeScope || 'all';
}

function syncTreeScopeUi(): void {
  const scope = getTreeScope();
  for (const btn of els.scopeBtns) {
    const active = btn.dataset.treeScope === scope;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
}

/* ========================= 侧栏、导览线与外部菜单 ========================= */

function getSidebarMode(): 'floating' | 'docked' {
  return state.persisted.sidebarMode === 'docked' ? 'docked' : 'floating';
}

function getSidebarWidth(): number {
  const raw = state.persisted.sidebarWidth;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.max(220, Math.min(480, Math.round(raw)));
  }
  return 280;
}

function isInlineMediaEnabled(): boolean {
  return state.persisted.inlineMediaPreview !== false;
}

function syncInlineMediaUi(): void {
  const enabled = isInlineMediaEnabled();
  els.mdArticle.dataset.inlineMedia = enabled ? 'on' : 'off';
  els.inlineMediaToggleBtn.classList.toggle('active', enabled);
  els.inlineMediaToggleBtn.setAttribute('aria-pressed', String(enabled));
  els.inlineMediaToggleBtn.title = enabled ? '隐藏正文内联媒体画廊' : '显示正文内联媒体画廊';
}

function hideImgHoverPreview(): void {
  els.imgHoverPreview.classList.add('hidden');
  els.imgHoverPreviewImg.removeAttribute('src');
}

function clearFloatingHideTimer(): void {
  if (floatingHideTimer) {
    clearTimeout(floatingHideTimer);
    floatingHideTimer = 0;
  }
}

function scheduleFloatingHide(): void {
  clearFloatingHideTimer();
  floatingHideTimer = window.setTimeout(() => {
    floatingHideTimer = 0;
    if (getSidebarMode() !== 'floating' || state.resizingSidebar) return;
    if (document.activeElement === els.treeFilterInput) return;
    state.floatingSidebarOpen = false;
    syncSidebarLayout();
  }, 260);
}

function syncSidebarLayout(): void {
  const mode = getSidebarMode();
  const isDocked = mode === 'docked';
  const width = getSidebarWidth();
  document.documentElement.style.setProperty('--sidebar-width', `${width}px`);

  els.sidebarPinBtn.classList.toggle('active', isDocked);
  els.sidebarPinBtn.setAttribute('aria-pressed', String(isDocked));
  els.sidebarPinBtn.title = isDocked ? '切换为浮动悬停侧栏' : '固定侧栏到左侧（停靠模式）';

  const isNarrow = window.innerWidth <= 960;
  if (isNarrow) {
    const open = Boolean(state.persisted.sidebarOpen);
    els.sidebar.classList.remove('mode-floating', 'floating-open', 'collapsed');
    els.sidebar.classList.toggle('mobile-open', open);
    els.sidebarHoverEdge.classList.add('hidden');
    els.sidebarToggleBtn.classList.toggle('active', open);
  } else if (isDocked) {
    const open = Boolean(state.persisted.sidebarOpen);
    els.sidebar.classList.remove('mode-floating', 'floating-open', 'mobile-open');
    els.sidebar.classList.toggle('collapsed', !open);
    els.sidebarHoverEdge.classList.add('hidden');
    els.sidebarToggleBtn.classList.toggle('active', open);
  } else {
    // 浮动模式（默认）：不挤占阅读宽度
    els.sidebar.classList.remove('collapsed', 'mobile-open');
    els.sidebar.classList.add('mode-floating');
    els.sidebar.classList.toggle('floating-open', state.floatingSidebarOpen);
    els.sidebarHoverEdge.classList.toggle('hidden', state.floatingSidebarOpen);
    els.sidebarToggleBtn.classList.toggle('active', state.floatingSidebarOpen);
  }
  syncBackdrop();
}

function toggleSidebar(forceOpen?: boolean): void {
  const isNarrow = window.innerWidth <= 960;
  const mode = getSidebarMode();
  if (!isNarrow && mode === 'floating') {
    clearFloatingHideTimer();
    const next = typeof forceOpen === 'boolean' ? forceOpen : !state.floatingSidebarOpen;
    state.floatingSidebarOpen = next;
    syncSidebarLayout();
    return;
  }

  const next = typeof forceOpen === 'boolean' ? forceOpen : !state.persisted.sidebarOpen;
  if (next && isNarrow && annotations.isDrawerOpen()) {
    annotations.toggleDrawer(false);
  }
  state.persisted.sidebarOpen = next;
  syncSidebarLayout();
  persistPatch({ sidebarOpen: next });
}

function syncBackdrop(): void {
  const isNarrow = window.innerWidth <= 960;
  const open =
    isNarrow &&
    (els.sidebar.classList.contains('mobile-open') || annotations.isDrawerOpen());
  els.drawerBackdrop.classList.toggle('open', open);
}

function syncTocPinState(): void {
  const pinned = Boolean(state.persisted.tocPinned);
  els.tocRail.classList.toggle('pinned', pinned);
  els.tocPinBtn.classList.toggle('active', pinned);
  els.tocPinBtn.setAttribute('aria-pressed', String(pinned));
  els.tocPinBtn.title = pinned ? '解除固定目录卡片' : '固定目录卡片';

  const hasVisibleToc =
    pinned &&
    !state.universalActive &&
    state.viewMode === 'read' &&
    !els.tocRail.classList.contains('hidden') &&
    !annotations.isDrawerOpen();
  els.mainViewport.classList.toggle('toc-pinned', hasVisibleToc);
}

function closeExternalMenu(): void {
  els.externalMenu.classList.add('hidden');
  els.openMenuBtn.setAttribute('aria-expanded', 'false');
}

function toggleExternalMenu(): void {
  const hidden = els.externalMenu.classList.contains('hidden');
  if (!hidden) {
    closeExternalMenu();
    return;
  }
  const rect = els.openMenuBtn.getBoundingClientRect();
  els.externalMenu.classList.remove('hidden');
  els.openMenuBtn.setAttribute('aria-expanded', 'true');
  const menuW = els.externalMenu.offsetWidth || 176;
  const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
  els.externalMenu.style.left = `${Math.round(left)}px`;
  els.externalMenu.style.top = `${Math.round(rect.bottom + 4)}px`;
}

/* ========================= 跨插件联动（核心！） ========================= */

async function openInHostFileView(
  absPath: string,
  fileKind?: FileKind,
  assetUrl?: string,
  title?: string,
  allowLightboxFallback = true
): Promise<boolean> {
  if (!absPath) return false;
  const kind = fileKind || inferFileKind(absPath);
  const displayName = title || absPath.split('/').pop() || absPath;
  const fileUri = pathToFileUri(absPath);

  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: fileUri },
      },
      ToggleAuxPaneResultSchema
    ) as { isError?: boolean } | null | undefined;

    if (!res || !res.isError) {
      const msg =
        kind === 'video' || kind === 'audio'
          ? '已在反重力影音预览打开'
          : kind === 'html'
            ? '已在反重力网页预览打开'
            : kind === 'image'
              ? '已在反重力图片预览打开'
              : '已在编辑器标签页打开';
      showToast(msg, 'ok');
      return true;
    }
  } catch {
    // 宿主不支持该扩展方法（如 -32601）或被拒绝，平滑进入优雅降级
  }

  if (!allowLightboxFallback) {
    return false;
  }

  // 优雅降级分流
  if ((kind === 'video' || kind === 'audio' || kind === 'pdf') && assetUrl) {
    lightbox.openMedia({
      kind,
      src: assetUrl,
      title: displayName,
      sourcePath: absPath,
    });
    return true;
  }

  if (kind === 'image' && assetUrl) {
    lightbox.openItem({
      id: `file-${Date.now()}`,
      kind: 'image',
      src: assetUrl,
      alt: displayName,
      sourcePath: absPath,
    });
    return true;
  }

  await callExternalOpen('default', absPath);
  return false;
}

/* ========================= Lightbox 与批注控制器 ========================= */

async function handleCopyImageToClipboard(payload: {
  dataUrl?: string;
  sourcePath?: string;
  alt: string;
}): Promise<void> {
  if (payload.dataUrl || payload.sourcePath) {
    try {
      const res = await callTool<CopyImageResult>('app_copy_image', {
        dataUrl: payload.dataUrl,
        filePath: payload.sourcePath,
      });
      if (res.ok) {
        showToast('已复制高清图片到剪贴板', 'ok');
        return;
      }
    } catch (err) {
      console.error('[local-obsidian-preview] app_copy_image 失败:', err);
    }
  }

  if (payload.dataUrl && navigator.clipboard && 'ClipboardItem' in window) {
    try {
      const resp = await fetch(payload.dataUrl);
      const blob = await resp.blob();
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      showToast('已复制图片到剪贴板', 'ok');
      return;
    } catch {
      // 继续报失败
    }
  }
  showToast(`复制「${payload.alt}」失败`, 'error');
}

function flushPendingAutoReload(): void {
  if (
    state.pendingReloadAfterOverlay &&
    !lightbox.isOpen() &&
    !annotations.isPopoverOpen() &&
    state.currentDoc?.path &&
    !state.isFileViewerFallback
  ) {
    state.pendingReloadAfterOverlay = false;
    void openDocument(state.currentDoc.path, { pushHistory: false, preserveScroll: true, silent: true });
  }
}

const lightbox = new LightboxController({
  onAnnotate: (item) => {
    annotations.openComposerForLightboxItem(item);
  },
  onCopyImage: handleCopyImageToClipboard,
  onOpenInHostTab: (item) => {
    if (item.sourcePath) {
      const absPath = item.sourcePath.startsWith('/')
        ? item.sourcePath
        : resolveToAbsCandidate(item.sourcePath);
      void openInHostFileView(absPath, 'image', item.src, item.title);
    }
  },
  onOpenDefault: (item) => {
    if (item.sourcePath) {
      void callExternalOpen('default', item.sourcePath);
    }
  },
  onNotify: showToast,
  onClose: flushPendingAutoReload,
});

const annotations = new AnnotationsController(app, {
  getCurrentDoc: () => {
    if (!state.currentDoc) return null;
    return {
      filePath: state.currentDoc.path,
      relPath: state.currentDoc.relPath,
      title: state.currentDoc.title,
    };
  },
  getHostCapabilities: () => state.hostCapabilities,
  onLocate: async (item: AnnotationItem) => {
    if (item.filePath && item.filePath !== state.currentDoc?.path) {
      await openDocument(item.filePath, { pushHistory: true });
    }
    if (item.targetType === 'source' && item.lineStart) {
      setViewMode('source');
      sourceViewer?.highlightLines(item.lineStart, item.lineEnd || item.lineStart);
      return;
    }
    setViewMode('read');
    if (item.headingContext) {
      scrollToHeadingText(item.headingContext);
    }
    if (item.targetType === 'image' || item.targetType === 'mermaid') {
      const target = els.mdArticle.querySelector<HTMLElement>(
        item.imageSrc
          ? `img[src="${CSS.escape(item.imageSrc)}"]`
          : '.mermaid-block'
      );
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('annotation-flash');
        window.setTimeout(() => target.classList.remove('annotation-flash'), 1600);
      }
    }
  },
  onNotify: showToast,
  onDrawerChange: (open) => {
    if (open && window.innerWidth <= 960 && state.persisted.sidebarOpen) {
      state.persisted.sidebarOpen = false;
      syncSidebarLayout();
    }
    syncBackdrop();
    syncTocPinState();
  },
});

/* ========================= 资源 URL 解析 ========================= */

function encodePathSegments(relPath: string): string {
  return relPath
    .split('/')
    .filter((s) => s.length > 0)
    .map((s) => encodeURIComponent(s))
    .join('/');
}

function normalizeRelativePath(baseDir: string, target: string): string {
  const stack = baseDir ? baseDir.split('/').filter(Boolean) : [];
  const parts = target.replace(/\\/g, '/').split('/');
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function resolveToAbsCandidate(rawRel: string): string {
  if (rawRel.startsWith('/')) return rawRel;
  const currentRel = state.currentDoc?.relPath || '';
  const slashIdx = currentRel.lastIndexOf('/');
  const baseDir = slashIdx >= 0 ? currentRel.slice(0, slashIdx) : '';
  const norm = normalizeRelativePath(baseDir, safeDecode(rawRel));
  return state.vaultRoot ? `${state.vaultRoot.replace(/\/$/, '')}/${norm}` : rawRel;
}

function resolveDocAssetUrl(rawSrc: string): string {
  const trimmed = rawSrc.trim();
  if (!trimmed) return '';
  if (/^(https?:|data:|blob:)/i.test(trimmed)) return trimmed;

  const decoded = safeDecode(trimmed);
  const cached = state.resolvedAssetCache.get(trimmed) ?? state.resolvedAssetCache.get(decoded);
  if (cached) return cached;

  if (!state.resolveAssetPrefixUrl) return trimmed;

  const currentRel = state.currentDoc?.relPath || '';
  const slashIdx = currentRel.lastIndexOf('/');
  const baseDir = slashIdx >= 0 ? currentRel.slice(0, slashIdx) : '';

  const prefix = state.resolveAssetPrefixUrl.endsWith('/')
    ? state.resolveAssetPrefixUrl
    : `${state.resolveAssetPrefixUrl}/`;

  if (decoded.startsWith('/')) {
    return `${prefix}${encodePathSegments(decoded.slice(1))}`;
  }
  const normalized = normalizeRelativePath(baseDir, decoded);
  return `${prefix}${encodePathSegments(normalized)}`;
}

/**
 * 极速预解析：仅对「短文件名 / 无 `/`」的 ![[...]] 或无目录相对媒体调用 app_resolve_link，
 * 标准相对路径（如 `./xxx-assets/01.jpg`）免 RPC 直接拼 HTTP URL！
 */
async function preResolveEmbeddedMedia(markdown: string): Promise<void> {
  if (!state.currentDoc || state.isFileViewerFallback) return;

  const stripped = markdown.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '');
  const candidates = new Set<string>();

  for (const match of stripped.matchAll(/!\[\[([^\[\]\n]+)\]\]/g)) {
    const inner = match[1] || '';
    const pipeIdx = inner.indexOf('|');
    const targetPart = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
    const hashIdx = targetPart.indexOf('#');
    const rawTarget = (hashIdx >= 0 ? targetPart.slice(0, hashIdx) : targetPart).trim();
    if (rawTarget && !rawTarget.includes('/') && MEDIA_EXT_RE.test(safeDecode(rawTarget))) {
      candidates.add(rawTarget);
    }
  }

  for (const match of stripped.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const rawUrl = (match[1] || '').trim().replace(/^<|>$/g, '');
    if (!rawUrl || /^(https?:|data:|blob:)/i.test(rawUrl)) continue;
    if (!rawUrl.includes('/') && MEDIA_EXT_RE.test(safeDecode(rawUrl))) {
      candidates.add(rawUrl);
    }
  }

  const toResolve = [...candidates].filter((c) => !state.resolvedAssetCache.has(c));
  if (toResolve.length === 0) return;

  const sourceFilePath = state.currentDoc.path;
  const vaultRoot = state.vaultRoot || undefined;

  await Promise.all(
    toResolve.map(async (target) => {
      try {
        const res = await callTool<ResolvedLinkResult>('app_resolve_link', {
          link: target,
          sourceFilePath,
          vaultRoot,
        });
        if (res.found && res.assetUrl) {
          state.resolvedAssetCache.set(target, res.assetUrl);
          state.resolvedAssetCache.set(safeDecode(target), res.assetUrl);
        }
      } catch {
        // 单个资源解析失败不阻断整篇渲染
      }
    })
  );
}

/**
 * 表格可读性增强：日期、数字短值不折行，短链接给合理最小宽避免竖长条
 */
function enhanceTableReadability(container: HTMLElement): void {
  const dateRe = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:\s+\d{1,2}:\d{2})?$/;
  const numRe = /^[+\-¥$€£]?\s*[\d,]+(?:\.\d+)?[%万亿kKmMbB秒分天小时次条篇个位]?$/;

  for (const td of container.querySelectorAll<HTMLTableCellElement>('table tbody td')) {
    const text = (td.textContent || '').trim();
    if (!text) continue;
    if (dateRe.test(text) || numRe.test(text)) {
      td.classList.add('col-nowrap');
      continue;
    }
    const anchor = td.querySelector<HTMLAnchorElement>('a');
    if (anchor && (anchor.textContent || '').trim().length <= 24 && text.length <= 30) {
      td.classList.add('col-link');
    }
  }
}

/* ========================= 面包屑与历史导航 ========================= */

function updateBreadcrumb(): void {
  if (state.universalActive && state.universalFile) {
    const f = state.universalFile;
    els.breadcrumb.title = f.path;
    if (state.vaultName) {
      els.breadcrumbVault.textContent = state.vaultName;
      els.breadcrumbVault.classList.remove('hidden');
      els.breadcrumbSep.classList.remove('hidden');
    } else {
      els.breadcrumbVault.classList.add('hidden');
      els.breadcrumbSep.classList.add('hidden');
    }
    const lastSlash = f.relPath.lastIndexOf('/');
    const dirPart = lastSlash >= 0 ? f.relPath.slice(0, lastSlash) : '';
    if (dirPart) {
      els.breadcrumbDir.textContent = `${dirPart} /`;
      els.breadcrumbDir.classList.remove('hidden');
    } else {
      els.breadcrumbDir.classList.add('hidden');
    }
    els.breadcrumbTitle.textContent = f.name;
    return;
  }

  if (!state.currentDoc) {
    els.breadcrumbVault.classList.add('hidden');
    els.breadcrumbSep.classList.add('hidden');
    els.breadcrumbDir.classList.add('hidden');
    els.breadcrumbTitle.textContent = '反重力 Obsidian 预览';
    els.breadcrumb.title = '';
    return;
  }

  const doc = state.currentDoc;
  els.breadcrumb.title = doc.path;

  if (state.vaultName) {
    els.breadcrumbVault.textContent = state.vaultName;
    els.breadcrumbVault.classList.remove('hidden');
    els.breadcrumbSep.classList.remove('hidden');
  } else {
    els.breadcrumbVault.classList.add('hidden');
    els.breadcrumbSep.classList.add('hidden');
  }

  const rel = doc.relPath || doc.name;
  const lastSlash = rel.lastIndexOf('/');
  const dirPart = lastSlash >= 0 ? rel.slice(0, lastSlash) : '';
  if (dirPart) {
    els.breadcrumbDir.textContent = `${dirPart} /`;
    els.breadcrumbDir.classList.remove('hidden');
  } else {
    els.breadcrumbDir.classList.add('hidden');
  }

  els.breadcrumbTitle.textContent = doc.title || doc.name;
}

function saveCurrentScrollToHistory(): void {
  if (state.universalActive || state.viewMode !== 'read' || state.historyIndex < 0) return;
  const current = state.history[state.historyIndex];
  if (current && (!current.fileKind || current.fileKind === 'markdown') && current.filePath === state.currentDoc?.path) {
    current.scrollTop = els.readScroll.scrollTop;
  }
}

function getPreviousReturnLabel(): string | null {
  if (state.historyIndex > 0) {
    const prev = state.history[state.historyIndex - 1];
    if (!prev) return null;
    if ((!prev.fileKind || prev.fileKind === 'markdown') && prev.filePath === state.currentDoc?.path) {
      const title = state.currentDoc?.title || state.currentDoc?.name || '';
      return title ? `← 返回：${title}` : '← 返回笔记';
    }
    const base = prev.filePath.split('/').pop() || '';
    return base ? `← 返回：${base}` : '← 返回';
  }
  if (state.currentDoc?.path && state.universalFile?.path !== state.currentDoc.path) {
    const title = state.currentDoc.title || state.currentDoc.name || '';
    return title ? `← 返回：${title}` : '← 返回笔记';
  }
  return null;
}

async function returnFromUniversalViewer(): Promise<void> {
  if (state.historyIndex > 0) {
    await navigateHistory(-1);
    return;
  }
  if (state.currentDoc?.path) {
    const savedScroll = state.history[state.historyIndex]?.scrollTop ?? 0;
    exitUniversalViewer();
    els.readScroll.classList.remove('hidden');
    els.sourceContainer.classList.add('hidden');
    state.viewMode = 'read';
    els.modeReadBtn.classList.add('active');
    els.modeSourceBtn.classList.remove('active');
    els.tocRail.classList.toggle('hidden', state.currentToc.length === 0);
    syncTocPinState();
    els.readScroll.scrollTo({ top: savedScroll, behavior: 'instant' });
    updateBreadcrumb();
    updateActiveTreeHighlight();
    updateReadingProgressAndToc();
  }
}

function updateHistoryButtons(): void {
  els.navBackBtn.disabled = state.historyIndex <= 0;
  els.navForwardBtn.disabled = state.historyIndex < 0 || state.historyIndex >= state.history.length - 1;
}

function pushHistoryEntry(entry: HistoryEntry): void {
  const current = state.history[state.historyIndex];
  if (current && current.filePath === entry.filePath && current.heading === entry.heading) {
    return;
  }
  if (state.historyIndex < state.history.length - 1) {
    state.history = state.history.slice(0, state.historyIndex + 1);
  }
  state.history.push(entry);
  state.historyIndex = state.history.length - 1;
  updateHistoryButtons();
}

async function navigateHistory(delta: -1 | 1): Promise<void> {
  saveCurrentScrollToHistory();
  const nextIdx = state.historyIndex + delta;
  if (nextIdx < 0 || nextIdx >= state.history.length) return;
  state.historyIndex = nextIdx;
  updateHistoryButtons();
  const entry = state.history[nextIdx];
  const kind = entry.fileKind || inferFileKind(entry.filePath);
  if (kind !== 'markdown') {
    await openUniversalFile(entry.filePath, { pushHistory: false });
    return;
  }
  // 同一篇已渲染 Markdown 笔记：零 RPC、零重渲染瞬时还原并精确恢复滚动位置！
  if (state.currentDoc?.path === entry.filePath && els.mdArticle.childElementCount > 0) {
    exitUniversalViewer();
    state.sourceReturnUniversal = null;
    els.sourceBackBtn.classList.add('hidden');
    state.viewMode = 'read';
    els.modeReadBtn.classList.add('active');
    els.modeSourceBtn.classList.remove('active');
    els.readScroll.classList.remove('hidden');
    els.sourceContainer.classList.add('hidden');
    els.tocRail.classList.toggle('hidden', state.currentToc.length === 0);
    syncTocPinState();
    if (entry.heading) {
      scrollToHeadingText(entry.heading);
    } else if (typeof entry.scrollTop === 'number') {
      els.readScroll.scrollTo({ top: entry.scrollTop, behavior: 'instant' });
    }
    updateBreadcrumb();
    updateActiveTreeHighlight();
    updateReadingProgressAndToc();
    return;
  }
  await openDocument(entry.filePath, {
    pushHistory: false,
    heading: entry.heading,
    restoreScrollTop: entry.scrollTop,
  });
}

/* ========================= 全文档懒加载 Vault 树 & 全库搜索 ========================= */

function expandAncestorsForFile(relPath: string): void {
  const parts = relPath.split('/').filter(Boolean);
  let acc = '';
  for (let i = 0; i < parts.length - 1; i += 1) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i];
    state.expandedDirs.add(acc);
  }
}

function createChevronSvg(): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.classList.add('tree-chevron');
  const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  poly.setAttribute('points', '6 4 10 8 6 12');
  svg.appendChild(poly);
  return svg;
}

function createFileKindIconSvg(isDir: boolean, fileKind: FileKind = 'markdown'): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.classList.add('tree-icon');
  if (!isDir) svg.classList.add(`kind-${fileKind}`);

  const ns = 'http://www.w3.org/2000/svg';
  if (isDir) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M2.8 6A1.8 1.8 0 0 1 4.6 4.2h3.4l1.5 1.6h5.9a1.8 1.8 0 0 1 1.8 1.8v6.6a1.8 1.8 0 0 1-1.8 1.8H4.6a1.8 1.8 0 0 1-1.8-1.8V6Z');
    svg.appendChild(p);
  } else if (fileKind === 'image') {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', '3'); r.setAttribute('y', '4'); r.setAttribute('width', '14'); r.setAttribute('height', '12'); r.setAttribute('rx', '2');
    const c = document.createElementNS(ns, 'circle');
    c.setAttribute('cx', '7.2'); c.setAttribute('cy', '8'); c.setAttribute('r', '1.3');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M3.5 14l4-4 3 3 2.5-2.5 3.5 3.5');
    svg.append(r, c, p);
  } else if (fileKind === 'video') {
    const r = document.createElementNS(ns, 'rect');
    r.setAttribute('x', '2.8'); r.setAttribute('y', '4.2'); r.setAttribute('width', '14.4'); r.setAttribute('height', '11.6'); r.setAttribute('rx', '2.2');
    const poly = document.createElementNS(ns, 'polygon');
    poly.setAttribute('points', '8.2 7.3 13 10 8.2 12.7');
    poly.setAttribute('fill', 'currentColor');
    poly.setAttribute('stroke', 'none');
    svg.append(r, poly);
  } else if (fileKind === 'audio') {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M8 14.5V5.2l7-1.4v9.3');
    const c1 = document.createElementNS(ns, 'circle');
    c1.setAttribute('cx', '6.2'); c1.setAttribute('cy', '14.5'); c1.setAttribute('r', '2');
    const c2 = document.createElementNS(ns, 'circle');
    c2.setAttribute('cx', '13.2'); c2.setAttribute('cy', '13.1'); c2.setAttribute('r', '2');
    svg.append(p, c1, c2);
  } else if (fileKind === 'html') {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M7 6L3.2 10 7 14M13 6l3.8 4L13 14M11 4.5l-2 11');
    svg.appendChild(p);
  } else if (fileKind === 'code') {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M7.5 6.5L4 10l3.5 3.5M12.5 6.5L16 10l-3.5 3.5');
    svg.appendChild(p);
  } else {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M5.2 3.2h6.8l3.2 3.2v10.4a1.2 1.2 0 0 1-1.2 1.2H5.2A1.2 1.2 0 0 1 4 16.8V4.4a1.2 1.2 0 0 1 1.2-1.2Z');
    svg.appendChild(p);
  }
  return svg;
}

function getExtBadgeLabel(node: VaultTreeNode): string {
  const kind = node.fileKind || inferFileKind(node.name);
  if (kind === 'markdown') return '';
  const ext = (node.ext || '').replace(/^\./, '').toUpperCase();
  if (ext && ext.length <= 5) return ext;
  return '';
}

async function handleTreeNodeClick(node: VaultTreeNode): Promise<void> {
  const kind = node.fileKind || inferFileKind(node.path);
  if (window.innerWidth <= 960) {
    toggleSidebar(false);
  } else if (getSidebarMode() === 'floating') {
    window.setTimeout(() => {
      state.floatingSidebarOpen = false;
      syncSidebarLayout();
    }, 120);
  }
  if (kind === 'markdown') {
    await openDocument(node.path, { pushHistory: true });
    return;
  }
  // v1.3.0：所有非 .md 文件默认直接在主视口原地预览，← 秒回原笔记！
  await openUniversalFile(node.path, { pushHistory: true });
}

async function lazyLoadDirectory(node: VaultTreeNode): Promise<void> {
  if (!state.vaultRoot || state.loadingDirs.has(node.relPath)) return;
  state.loadingDirs.add(node.relPath);
  renderVaultTree();

  try {
    const res = await callTool<ListDirResult>('app_list_dir', {
      vaultRoot: state.vaultRoot,
      relDir: node.relPath,
      scope: getTreeScope(),
    });
    node.children = res.entries;
    node.loaded = true;
    node.hasChildren = res.entries.length > 0;
  } catch (err) {
    showToast(err instanceof Error ? err.message : '展开目录失败', 'error');
  } finally {
    state.loadingDirs.delete(node.relPath);
    renderVaultTree();
  }
}

function renderTreeNodes(nodes: VaultTreeNode[], depth: number, activePath: string): DocumentFragment {
  const frag = document.createDocumentFragment();
  for (const node of nodes) {
    const row = document.createElement('button');
    row.type = 'button';
    const isActive = node.path === activePath;
    row.className = `tree-row${node.isDir ? ' is-dir' : ''}${isActive ? ' active' : ''}`;
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.dataset.nodePath = node.path;
    row.title = node.relPath || node.name;
    row.setAttribute('role', 'treeitem');

    if (node.isDir) {
      const expanded = state.expandedDirs.has(node.relPath);
      row.classList.toggle('expanded', expanded);
      row.appendChild(createChevronSvg());
      row.appendChild(createFileKindIconSvg(true));

      const label = document.createElement('span');
      label.className = 'tree-label';
      label.textContent = node.name;
      row.appendChild(label);

      const childrenWrap = document.createElement('div');
      childrenWrap.className = `tree-children${expanded ? ' open' : ''}`;
      if (state.loadingDirs.has(node.relPath)) {
        const loading = document.createElement('div');
        loading.className = 'tree-loading-row';
        loading.style.paddingLeft = `${24 + depth * 14}px`;
        loading.textContent = '加载中…';
        childrenWrap.appendChild(loading);
      } else if (node.children && node.children.length > 0) {
        childrenWrap.appendChild(renderTreeNodes(node.children, depth + 1, activePath));
      }

      row.addEventListener('click', () => {
        const nextExpanded = !state.expandedDirs.has(node.relPath);
        if (nextExpanded) {
          state.expandedDirs.add(node.relPath);
          if (node.loaded === false && !node.children?.length) {
            void lazyLoadDirectory(node);
            return;
          }
        } else {
          state.expandedDirs.delete(node.relPath);
        }
        childrenWrap.classList.toggle('open', nextExpanded);
        row.classList.toggle('expanded', nextExpanded);
      });

      frag.append(row, childrenWrap);
    } else {
      const kind = node.fileKind || inferFileKind(node.name);
      const spacer = document.createElement('span');
      spacer.style.width = '12px';
      spacer.style.flexShrink = '0';
      row.appendChild(spacer);
      row.appendChild(createFileKindIconSvg(false, kind));

      const label = document.createElement('span');
      label.className = 'tree-label';
      label.textContent = node.name;
      row.appendChild(label);

      const extLabel = getExtBadgeLabel(node);
      if (extLabel) {
        const badge = document.createElement('span');
        badge.className = 'tree-ext-badge';
        badge.textContent = extLabel;
        row.appendChild(badge);
      }

      row.addEventListener('click', () => {
        void handleTreeNodeClick(node);
      });

      frag.appendChild(row);
    }
  }
  return frag;
}

function updateActiveTreeHighlight(): void {
  const activePath = state.universalActive
    ? state.universalFile?.path || ''
    : state.currentDoc?.path || '';
  for (const row of els.vaultTreeContainer.querySelectorAll<HTMLElement>('.tree-row')) {
    row.classList.toggle('active', row.dataset.nodePath === activePath);
  }
}

function renderSearchResults(res: SearchFilesResult): void {
  els.vaultTreeContainer.innerHTML = '';
  const meta = document.createElement('div');
  meta.className = 'tree-search-meta';
  meta.textContent = res.total > res.items.length
    ? `命中 ${res.total} 项（展示前 ${res.items.length} 项）`
    : `命中 ${res.total} 项`;
  els.vaultTreeContainer.appendChild(meta);

  if (res.items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = '全库未找到匹配文件';
    els.vaultTreeContainer.appendChild(empty);
    return;
  }

  const activePath = state.currentDoc?.path || '';
  for (const item of res.items) {
    const kind = item.fileKind || inferFileKind(item.name);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `tree-row tree-search-item${item.path === activePath ? ' active' : ''}`;
    row.dataset.nodePath = item.path;
    row.title = item.relPath || item.path;

    const top = document.createElement('div');
    top.className = 'tree-search-top';
    top.appendChild(createFileKindIconSvg(false, kind));

    const label = document.createElement('span');
    label.className = 'tree-label';
    label.textContent = item.name;
    top.appendChild(label);

    const extLabel = getExtBadgeLabel(item);
    if (extLabel) {
      const badge = document.createElement('span');
      badge.className = 'tree-ext-badge';
      badge.textContent = extLabel;
      top.appendChild(badge);
    }

    const sub = document.createElement('div');
    sub.className = 'tree-rel-path';
    const slash = item.relPath.lastIndexOf('/');
    sub.textContent = slash >= 0 ? item.relPath.slice(0, slash) : '/';

    row.append(top, sub);
    row.addEventListener('click', () => {
      void handleTreeNodeClick(item);
    });
    els.vaultTreeContainer.appendChild(row);
  }
}

function renderVaultTree(): void {
  els.vaultNameLabel.textContent = state.vaultName || '文档库';
  els.obsidianChip.classList.toggle('hidden', !state.hasObsidianConfig);
  syncTreeScopeUi();

  const q = state.treeFilter.trim();
  if (q) {
    if (state.searchLoading) {
      els.vaultTreeContainer.innerHTML = '<div class="tree-empty">正在全库搜索…</div>';
      return;
    }
    if (state.searchResults) {
      renderSearchResults(state.searchResults);
      return;
    }
  }

  els.vaultTreeContainer.innerHTML = '';
  if (state.vaultTree.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'tree-empty';
    empty.textContent = '当前筛选范围下暂无文件';
    els.vaultTreeContainer.appendChild(empty);
    return;
  }

  const activePath = state.currentDoc?.path || '';
  els.vaultTreeContainer.appendChild(renderTreeNodes(state.vaultTree, 0, activePath));
}

async function runVaultSearch(query: string): Promise<void> {
  const q = query.trim();
  if (!q) {
    state.searchResults = null;
    state.searchLoading = false;
    renderVaultTree();
    return;
  }
  if (!state.vaultRoot) return;

  const seq = ++state.searchSeq;
  state.searchLoading = true;
  renderVaultTree();
  try {
    const res = await callTool<SearchFilesResult>('app_search_files', {
      vaultRoot: state.vaultRoot,
      query: q,
      scope: getTreeScope(),
      limit: 120,
    });
    if (seq !== state.searchSeq) return;
    state.searchResults = res;
  } catch (err) {
    if (seq !== state.searchSeq) return;
    showToast(err instanceof Error ? err.message : '搜索失败', 'error');
  } finally {
    if (seq === state.searchSeq) {
      state.searchLoading = false;
      renderVaultTree();
    }
  }
}

async function refreshVaultTree(forceRefresh = false): Promise<void> {
  if (!state.vaultRoot) return;
  try {
    const res = await callTool<GetVaultTreeResult>('app_get_vault_tree', {
      vaultRoot: state.vaultRoot,
      refresh: forceRefresh,
      scope: getTreeScope(),
      activeFilePath: state.currentDoc?.path || undefined,
    });
    state.vaultRoot = res.vaultRoot;
    state.vaultName = res.vaultName;
    state.hasObsidianConfig = res.hasObsidianConfig;
    state.vaultTree = res.vaultTree;
    if (state.treeFilter.trim()) {
      void runVaultSearch(state.treeFilter);
    } else {
      renderVaultTree();
    }
    if (forceRefresh) {
      showToast('目录树已刷新', 'ok');
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : '刷新目录树失败', 'error');
  }
}

/* ========================= 悬浮进度导览线（Progress Rail） ========================= */

function renderTocRail(): void {
  const headings = state.currentToc.filter((h) => h.level >= 1 && h.level <= 4);
  if (headings.length === 0 || state.viewMode !== 'read') {
    els.tocRail.classList.add('hidden');
    syncTocPinState();
    return;
  }
  els.tocRail.classList.remove('hidden');
  els.tocTicks.innerHTML = '';
  els.tocList.innerHTML = '';

  for (const h of headings) {
    const tick = document.createElement('div');
    tick.className = 'toc-tick';
    tick.dataset.level = String(h.level);
    tick.dataset.headingId = h.id;
    tick.title = h.text;
    els.tocTicks.appendChild(tick);

    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'toc-item';
    item.dataset.level = String(h.level);
    item.dataset.headingId = h.id;
    item.textContent = h.text;
    item.title = h.text;
    item.addEventListener('click', () => scrollToHeadingId(h.id));
    els.tocList.appendChild(item);
  }
  syncActiveTocHeading();
  syncTocPinState();
}

function scrollToHeadingId(id: string): void {
  const target = els.mdArticle.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  target.classList.remove('heading-flash');
  void target.offsetWidth;
  target.classList.add('heading-flash');
  window.setTimeout(() => target.classList.remove('heading-flash'), 1500);
}

function scrollToHeadingText(headingText: string): void {
  const norm = headingText.trim().toLowerCase();
  if (!norm) return;
  const exact = state.currentToc.find((h) => h.text.toLowerCase() === norm || h.id.toLowerCase() === norm);
  if (exact) {
    scrollToHeadingId(exact.id);
    return;
  }
  const fuzzy = state.currentToc.find((h) => h.text.toLowerCase().includes(norm));
  if (fuzzy) {
    scrollToHeadingId(fuzzy.id);
  }
}

function updateReadingProgressAndToc(): void {
  const scroller = els.readScroll;
  const maxScroll = scroller.scrollHeight - scroller.clientHeight;
  const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll)) : 0;
  els.progressFill.style.width = `${(ratio * 100).toFixed(2)}%`;
  syncActiveTocHeading();
}

function syncActiveTocHeading(): void {
  const headings = state.currentToc.filter((h) => h.level >= 1 && h.level <= 4);
  if (headings.length === 0) return;

  const containerTop = els.readScroll.getBoundingClientRect().top;
  let activeId = headings[0].id;
  for (const h of headings) {
    const el = els.mdArticle.querySelector<HTMLElement>(`#${CSS.escape(h.id)}`);
    if (!el) continue;
    const top = el.getBoundingClientRect().top - containerTop;
    if (top <= 88) {
      activeId = h.id;
    } else {
      break;
    }
  }

  for (const tick of els.tocTicks.querySelectorAll<HTMLElement>('.toc-tick')) {
    tick.classList.toggle('active', tick.dataset.headingId === activeId);
  }
  for (const item of els.tocList.querySelectorAll<HTMLElement>('.toc-item')) {
    item.classList.toggle('active', item.dataset.headingId === activeId);
  }
}

/* ========================= 非破坏性页内查找 ========================= */

function clearFindHighlights(): void {
  const marks = els.mdArticle.querySelectorAll<HTMLElement>('mark.find-highlight');
  for (const m of marks) {
    const parent = m.parentNode;
    if (!parent) continue;
    parent.replaceChild(document.createTextNode(m.textContent || ''), m);
    parent.normalize();
  }
  findState.matches = [];
  findState.currentIdx = -1;
}

function updateFindCountUi(): void {
  const total = findState.matches.length;
  const current = total > 0 && findState.currentIdx >= 0 ? findState.currentIdx + 1 : 0;
  els.findCount.textContent = `${current} / ${total}`;
  const noMatch = Boolean(findState.query) && total === 0;
  els.findCount.classList.toggle('no-match', noMatch);
  els.findInput.classList.toggle('no-match', noMatch);
  els.findPrevBtn.disabled = total === 0;
  els.findNextBtn.disabled = total === 0;
  els.findCaseBtn.classList.toggle('active', findState.matchCase);
  els.findCaseBtn.setAttribute('aria-pressed', String(findState.matchCase));
  els.findToggleBtn.classList.toggle('active', findState.open && state.viewMode === 'read');
}

function runFindHighlight(): void {
  clearFindHighlights();
  const query = findState.query;
  if (!query) {
    updateFindCountUi();
    return;
  }

  const needle = findState.matchCase ? query : query.toLowerCase();
  const textNodes: Text[] = [];
  const walker = document.createTreeWalker(els.mdArticle, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName.toUpperCase();
      if (tag === 'SCRIPT' || tag === 'STYLE' || parent.closest('.heading-anchor, .mermaid-toolbar, .code-block-header')) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue || !node.nodeValue.trim()) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let n = walker.nextNode();
  while (n) {
    textNodes.push(n as Text);
    n = walker.nextNode();
  }

  const created: HTMLElement[] = [];
  for (const textNode of textNodes) {
    const raw = textNode.nodeValue || '';
    const hay = findState.matchCase ? raw : raw.toLowerCase();
    let idx = hay.indexOf(needle);
    if (idx < 0) continue;

    const frag = document.createDocumentFragment();
    let lastPos = 0;
    while (idx >= 0) {
      if (idx > lastPos) {
        frag.appendChild(document.createTextNode(raw.slice(lastPos, idx)));
      }
      const mark = document.createElement('mark');
      mark.className = 'find-highlight';
      mark.textContent = raw.slice(idx, idx + query.length);
      frag.appendChild(mark);
      created.push(mark);
      lastPos = idx + query.length;
      idx = hay.indexOf(needle, lastPos);
    }
    if (lastPos < raw.length) {
      frag.appendChild(document.createTextNode(raw.slice(lastPos)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  }

  findState.matches = created;
  if (created.length > 0) {
    findState.currentIdx = 0;
    focusFindMatch(0);
  } else {
    findState.currentIdx = -1;
  }
  updateFindCountUi();
}

function focusFindMatch(idx: number): void {
  const total = findState.matches.length;
  if (total === 0) return;
  const normalized = ((idx % total) + total) % total;
  findState.matches.forEach((m, i) => m.classList.toggle('active', i === normalized));
  findState.currentIdx = normalized;
  const activeEl = findState.matches[normalized];
  activeEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  updateFindCountUi();
}

function openFindBar(seed?: string): void {
  if (state.viewMode === 'source') {
    void ensureSourceViewer().then((viewer) => viewer.openSearch());
    return;
  }
  findState.open = true;
  els.findBar.classList.remove('hidden');
  applyFindBarPos(state.persisted.findBarPos ?? null);
  if (seed) {
    findState.query = seed;
    els.findInput.value = seed;
  }
  updateFindCountUi();
  els.findInput.focus();
  els.findInput.select();
  if (findState.query) {
    runFindHighlight();
  }
}

function closeFindBar(): void {
  findState.open = false;
  els.findBar.classList.add('hidden');
  clearFindHighlights();
  updateFindCountUi();
}

function applyFindBarPos(pos: FindBarPosition | null): void {
  const right = pos ? Math.max(10, Math.min(window.innerWidth - 280, pos.right)) : 16;
  const top = pos ? Math.max(8, Math.min(window.innerHeight - 60, pos.top)) : 12;
  els.findBar.style.right = `${Math.round(right)}px`;
  els.findBar.style.top = `${Math.round(top)}px`;
}

/* ========================= 源码查看器（按需离线加载 CM6） ========================= */

type SourceViewerCtor = new (options: SourceViewerOptions) => SourceViewer;
let sourceViewerCtorPromise: Promise<SourceViewerCtor> | null = null;

function loadSourceViewerClass(): Promise<SourceViewerCtor> {
  const win = window as unknown as Record<string, unknown>;
  const existing = win.__LOP_SOURCE_VIEWER_CLASS__ as SourceViewerCtor | undefined;
  if (existing) {
    return Promise.resolve(existing);
  }
  if (sourceViewerCtorPromise) {
    return sourceViewerCtorPromise;
  }
  if (!state.assetOrigin) {
    return Promise.reject(new Error('尚未就绪本地静态资源服务，无法加载源码查看器'));
  }

  const scriptUrl = `${state.assetOrigin}/__vendor__/cm6/source-viewer.js`;
  sourceViewerCtorPromise = new Promise<SourceViewerCtor>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.async = true;
    script.onload = () => {
      const ctor = (window as unknown as Record<string, unknown>).__LOP_SOURCE_VIEWER_CLASS__ as
        | SourceViewerCtor
        | undefined;
      if (ctor) {
        resolve(ctor);
      } else {
        sourceViewerCtorPromise = null;
        reject(new Error('源码查看器脚本已加载，但未注册 SourceViewer'));
      }
    };
    script.onerror = () => {
      sourceViewerCtorPromise = null;
      reject(new Error(`加载源码查看器失败：${scriptUrl}`));
    };
    document.head.appendChild(script);
  });
  return sourceViewerCtorPromise;
}

async function ensureSourceViewer(): Promise<SourceViewer> {
  if (sourceViewer) return sourceViewer;
  const Ctor = await loadSourceViewerClass();
  if (sourceViewer) return sourceViewer;
  sourceViewer = new Ctor({
    parent: els.sourceEditorHost,
    theme: resolveEffectiveDark() ? 'dark' : 'light',
    wordWrap: els.sourceWrapCheckbox.checked,
    onSelectionChange: (payload) => {
      if (state.viewMode !== 'source' || !state.currentDoc) return;
      annotations.showSelectionCapsule(
        {
          targetType: 'source',
          quote: payload.draft.quote,
          lineStart: payload.draft.startLine,
          lineEnd: payload.draft.endLine,
        },
        payload.rect
      );
    },
    onSelectionClear: () => {
      if (state.viewMode === 'source') {
        annotations.hideSelectionCapsule();
      }
    },
    onCommentTrigger: (payload) => {
      if (state.viewMode !== 'source' || !state.currentDoc) return;
      annotations.openComposer(
        {
          targetType: 'source',
          quote: payload.draft.quote,
          lineStart: payload.draft.startLine,
          lineEnd: payload.draft.endLine,
        },
        payload.rect
      );
    },
    onShortcut: (action, payload) => {
      if (state.viewMode !== 'source' || !state.currentDoc) return;
      const draft = {
        targetType: 'source' as const,
        quote: payload.draft.quote,
        lineStart: payload.draft.startLine,
        lineEnd: payload.draft.endLine,
      };
      if (action === 'comment') {
        annotations.openComposer(draft, payload.rect);
      } else {
        annotations.showSelectionCapsule(draft, payload.rect);
        void annotations.quotePending();
      }
    },
  });
  return sourceViewer;
}

/* ========================= v1.3.0 全格式原地预览舞台 ========================= */

const KIND_BADGE_LABELS: Record<FileKind, string> = {
  markdown: 'Markdown',
  html: 'HTML',
  video: '视频',
  audio: '音频',
  image: '图片',
  pdf: 'PDF',
  code: '代码',
  text: '文本',
  other: '文件',
};

let uvHtmlResizeObserver: ResizeObserver | null = null;

function releaseUniversalStageMedia(): void {
  if (uvHtmlResizeObserver) {
    uvHtmlResizeObserver.disconnect();
    uvHtmlResizeObserver = null;
  }
  for (const media of els.uvStage.querySelectorAll<HTMLMediaElement>('video, audio')) {
    try {
      media.pause();
      media.removeAttribute('src');
      media.load();
    } catch {
      // 忽略释放异常
    }
  }
  for (const frame of els.uvStage.querySelectorAll<HTMLIFrameElement>('iframe')) {
    frame.removeAttribute('src');
  }
  els.uvStage.innerHTML = '';
}

function exitUniversalViewer(): void {
  if (!state.universalActive && !state.sourceReturnUniversal) return;
  releaseUniversalStageMedia();
  state.universalActive = false;
  state.universalFile = null;
  state.sourceReturnUniversal = null;
  els.sourceBackBtn.classList.add('hidden');
  els.universalViewer.classList.add('hidden');
  syncTocPinState();
}

function createUvBtn(label: string, onClick: () => void, primary = false, title?: string): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = primary ? 'primary-btn' : 'ghost-btn';
  btn.style.height = '25px';
  btn.style.padding = '0 9px';
  btn.textContent = label;
  if (title) btn.title = title;
  btn.addEventListener('click', onClick);
  return btn;
}

function applyUvHtmlViewport(
  viewportStage: HTMLElement,
  shell: HTMLElement,
  mode: 'fill' | 'desktop' | 'mobile'
): void {
  state.uvHtmlViewport = mode;
  viewportStage.dataset.uvViewport = mode;

  if (mode === 'desktop') {
    const availW = Math.max(320, viewportStage.clientWidth - 24);
    const availH = Math.max(240, viewportStage.clientHeight - 24);
    const scale = availW < 1440 ? availW / 1440 : 1;
    shell.style.width = '1440px';
    shell.style.height = `${Math.round(availH / scale)}px`;
    shell.style.transform = scale < 1 ? `scale(${scale.toFixed(4)})` : '';
  } else if (mode === 'mobile') {
    shell.style.width = '390px';
    shell.style.height = 'calc(100% - 8px)';
    shell.style.transform = '';
  } else {
    shell.style.width = '100%';
    shell.style.height = '100%';
    shell.style.transform = '';
  }
}

function renderUniversalStage(payload: UniversalFilePayload): void {
  releaseUniversalStageMedia();
  state.universalActive = true;
  state.universalFile = payload;
  state.sourceReturnUniversal = null;
  els.sourceBackBtn.classList.add('hidden');

  // 隐藏 Markdown 阅读与源码容器，显示全格式舞台
  els.readScroll.classList.add('hidden');
  els.sourceContainer.classList.add('hidden');
  els.emptyState.classList.add('hidden');
  els.tocRail.classList.add('hidden');
  els.universalViewer.classList.remove('hidden');
  els.progressFill.style.width = '0%';
  syncTocPinState();

  const backLabel = getPreviousReturnLabel();
  if (backLabel) {
    els.uvBackBtn.textContent = backLabel;
    els.uvBackBtn.title = `${backLabel} (Esc / ⌘[)`;
    els.uvBackBtn.classList.remove('hidden');
  } else {
    els.uvBackBtn.classList.add('hidden');
  }

  const kind = payload.fileKind;
  els.uvKindBadge.textContent = KIND_BADGE_LABELS[kind] || '文件';
  els.uvKindBadge.className = `uv-kind-badge is-${kind}`;
  els.uvName.textContent = payload.name;
  els.uvName.title = payload.path;
  els.uvRel.textContent = payload.relPath !== payload.name ? payload.relPath : '';
  els.uvSize.textContent = formatBytes(payload.size);
  els.uvActions.innerHTML = '';

  updateBreadcrumb();
  updateActiveTreeHighlight();

  // 1) HTML：全宽全高交互 iframe + 铺满/1440/390 视口切换 + 刷新 / 查看源码 / 浏览器打开 / 次级独立标签
  if (kind === 'html') {
    const vpStage = document.createElement('div');
    vpStage.className = 'uv-html-viewport-stage';
    const shell = document.createElement('div');
    shell.className = 'uv-html-frame-shell';
    const iframe = document.createElement('iframe');
    iframe.className = 'uv-html-frame';
    iframe.title = payload.name;
    iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads');
    iframe.src = payload.assetUrl;
    shell.appendChild(iframe);
    vpStage.appendChild(shell);
    els.uvStage.appendChild(vpStage);

    const segGroup = document.createElement('div');
    segGroup.className = 'uv-seg-group';
    const vpDefs: Array<{ id: 'fill' | 'desktop' | 'mobile'; label: string; title: string }> = [
      { id: 'fill', label: '铺满', title: '铺满当前视口' },
      { id: 'desktop', label: '1440', title: '桌面 1440 等比缩放预览' },
      { id: 'mobile', label: '390', title: '窄屏 390 手机视口预览' },
    ];
    const segBtns: HTMLButtonElement[] = [];
    const syncVpButtons = (mode: 'fill' | 'desktop' | 'mobile') => {
      for (const b of segBtns) {
        b.classList.toggle('active', b.dataset.uvVp === mode);
      }
      applyUvHtmlViewport(vpStage, shell, mode);
    };
    for (const def of vpDefs) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'uv-seg-btn';
      b.dataset.uvVp = def.id;
      b.textContent = def.label;
      b.title = def.title;
      b.addEventListener('click', () => syncVpButtons(def.id));
      segBtns.push(b);
      segGroup.appendChild(b);
    }
    requestAnimationFrame(() => syncVpButtons(state.uvHtmlViewport));

    if (typeof ResizeObserver !== 'undefined') {
      uvHtmlResizeObserver = new ResizeObserver(() => {
        if (state.uvHtmlViewport === 'desktop') {
          applyUvHtmlViewport(vpStage, shell, 'desktop');
        }
      });
      uvHtmlResizeObserver.observe(vpStage);
    }

    els.uvActions.append(
      segGroup,
      createUvBtn('刷新', () => {
        iframe.src = `${payload.assetUrl}${payload.assetUrl.includes('?') ? '&' : '?'}_t=${Date.now()}`;
      }),
      createUvBtn('查看源码', () => {
        releaseUniversalStageMedia();
        state.sourceReturnUniversal = payload;
        els.universalViewer.classList.add('hidden');
        els.sourceContainer.classList.remove('hidden');
        els.sourceBackBtn.textContent = `← 返回：${payload.name}`;
        els.sourceBackBtn.classList.remove('hidden');
        els.sourcePathLabel.textContent = payload.path;
        els.sourceSizeLabel.textContent = `${formatBytes(payload.size)}${payload.textTruncated ? ' (已截断前 1.5MB)' : ''}`;
        void ensureSourceViewer().then((viewer) => {
          viewer.setContent(payload.textContent ?? '');
        }).catch((err) => {
          showToast(err instanceof Error ? err.message : '加载源码查看器失败', 'error');
        });
      }),
      createUvBtn('浏览器打开', () => void callExternalOpen('default', payload.path)),
      createUvBtn(
        '独立标签 ↗',
        () => void openInHostFileView(payload.path, 'html', payload.assetUrl, payload.name),
        false,
        '在独立的反重力网页预览标签页中打开'
      )
    );
    return;
  }

  // 2) 视频：暗夜影院 + 倍速 + 访达显示 + 次级独立标签
  if (kind === 'video') {
    const wrap = document.createElement('div');
    wrap.className = 'uv-video-wrap';
    const video = document.createElement('video');
    video.className = 'uv-video';
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = payload.assetUrl;
    wrap.appendChild(video);
    els.uvStage.appendChild(wrap);

    const speedSel = document.createElement('select');
    speedSel.className = 'uv-speed-select';
    speedSel.title = '切换播放倍速';
    for (const rate of [0.75, 1, 1.25, 1.5, 2]) {
      const opt = document.createElement('option');
      opt.value = String(rate);
      opt.textContent = `${rate}×`;
      if (rate === 1) opt.selected = true;
      speedSel.appendChild(opt);
    }
    speedSel.addEventListener('change', () => {
      video.playbackRate = Number(speedSel.value) || 1;
    });

    els.uvActions.append(
      speedSel,
      createUvBtn('访达显示', () => void callExternalOpen('finder', payload.path)),
      createUvBtn(
        '独立标签 ↗',
        () => void openInHostFileView(payload.path, 'video', payload.assetUrl, payload.name),
        false,
        '在独立的反重力影音预览标签页中打开'
      )
    );
    return;
  }

  // 3) 音频：居中黑胶声波卡片 + 倍速 + 访达显示 + 次级独立标签
  if (kind === 'audio') {
    const wrap = document.createElement('div');
    wrap.className = 'uv-audio-wrap';
    const card = document.createElement('div');
    card.className = 'uv-audio-card';
    const vinyl = document.createElement('div');
    vinyl.className = 'uv-vinyl';
    const title = document.createElement('div');
    title.className = 'uv-audio-title';
    title.textContent = payload.name;
    const sub = document.createElement('div');
    sub.className = 'uv-audio-sub';
    sub.textContent = payload.relPath || payload.path;
    const audio = document.createElement('audio');
    audio.className = 'uv-audio';
    audio.controls = true;
    audio.autoplay = true;
    audio.preload = 'metadata';
    audio.src = payload.assetUrl;
    audio.addEventListener('play', () => vinyl.classList.add('playing'));
    audio.addEventListener('pause', () => vinyl.classList.remove('playing'));
    audio.addEventListener('ended', () => vinyl.classList.remove('playing'));
    card.append(vinyl, title, sub, audio);
    wrap.appendChild(card);
    els.uvStage.appendChild(wrap);

    const speedSel = document.createElement('select');
    speedSel.className = 'uv-speed-select';
    speedSel.title = '切换播放倍速';
    for (const rate of [0.75, 1, 1.25, 1.5, 2]) {
      const opt = document.createElement('option');
      opt.value = String(rate);
      opt.textContent = `${rate}×`;
      if (rate === 1) opt.selected = true;
      speedSel.appendChild(opt);
    }
    speedSel.addEventListener('change', () => {
      audio.playbackRate = Number(speedSel.value) || 1;
    });

    els.uvActions.append(
      speedSel,
      createUvBtn('访达显示', () => void callExternalOpen('finder', payload.path)),
      createUvBtn(
        '独立标签 ↗',
        () => void openInHostFileView(payload.path, 'audio', payload.assetUrl, payload.name),
        false,
        '在独立的反重力影音预览标签页中打开'
      )
    );
    return;
  }

  // 4) 图片：缩放/棋盘底画布（双击进 Lightbox）
  if (kind === 'image') {
    const wrap = document.createElement('div');
    wrap.className = 'uv-image-wrap';
    const img = document.createElement('img');
    img.className = 'uv-image';
    img.src = payload.assetUrl;
    img.alt = payload.name;
    let isActual = false;
    const toggleZoom = () => {
      isActual = !isActual;
      img.classList.toggle('actual', isActual);
      zoomBtn.textContent = isActual ? '适应窗口' : '放大 1:1';
    };
    const openLb = () => {
      lightbox.openItem({
        id: `uv-img-${Date.now()}`,
        kind: 'image',
        src: payload.assetUrl,
        alt: payload.name,
        sourcePath: payload.path,
      });
    };
    img.addEventListener('dblclick', openLb);
    wrap.appendChild(img);
    els.uvStage.appendChild(wrap);

    const zoomBtn = createUvBtn('放大 1:1', toggleZoom);
    const bgBtn = createUvBtn('棋盘底', () => {
      const on = wrap.classList.toggle('checker');
      bgBtn.textContent = on ? '纯净底' : '棋盘底';
    });

    els.uvActions.append(
      zoomBtn,
      bgBtn,
      createUvBtn('复制图片', () => void handleCopyImageToClipboard({ sourcePath: payload.path, alt: payload.name })),
      createUvBtn('全屏灯箱', openLb),
      createUvBtn(
        '独立标签 ↗',
        () => void openInHostFileView(payload.path, 'image', payload.assetUrl, payload.name),
        false,
        '在独立标签页打开图片'
      )
    );
    return;
  }

  // 5) PDF：全宽全高 iframe
  if (kind === 'pdf') {
    const iframe = document.createElement('iframe');
    iframe.className = 'uv-pdf-frame';
    iframe.title = payload.name;
    iframe.src = payload.assetUrl;
    els.uvStage.appendChild(iframe);

    els.uvActions.append(
      createUvBtn('系统打开', () => void callExternalOpen('default', payload.path)),
      createUvBtn(
        '独立标签 ↗',
        () => void openInHostFileView(payload.path, 'pdf', payload.assetUrl, payload.name),
        false,
        '在独立标签页打开 PDF'
      )
    );
    return;
  }

  // 6) 代码 / 文本：复用已有 CodeMirror 6 只读编辑器（按需加载）
  if (kind === 'code' || kind === 'text') {
    els.universalViewer.classList.add('hidden');
    els.sourceContainer.classList.remove('hidden');
    const backLbl = getPreviousReturnLabel();
    if (backLbl) {
      els.sourceBackBtn.textContent = backLbl;
      els.sourceBackBtn.classList.remove('hidden');
    } else {
      els.sourceBackBtn.classList.add('hidden');
    }
    els.sourcePathLabel.textContent = payload.path;
    els.sourceSizeLabel.textContent = `${formatBytes(payload.size)}${payload.textTruncated ? ' (已截断前 1.5MB)' : ''}`;
    void ensureSourceViewer().then((viewer) => {
      viewer.setContent(payload.textContent ?? '');
    }).catch((err) => {
      showToast(err instanceof Error ? err.message : '加载源码查看器失败', 'error');
    });
    return;
  }

  // 7) 未知二进制兜底卡片
  const card = document.createElement('div');
  card.className = 'uv-fallback-card';
  const h = document.createElement('h3');
  h.style.margin = '0';
  h.textContent = payload.name;
  const p = document.createElement('p');
  p.style.margin = '0';
  p.style.color = 'var(--fg-secondary)';
  p.style.fontSize = '12.5px';
  p.textContent = `暂不支持直接原地预览 ${payload.ext || '此类'} 文件（${formatBytes(payload.size)}），可通过系统应用打开。`;
  const actions = document.createElement('div');
  actions.className = 'uv-fallback-actions';
  actions.append(
    createUvBtn('用默认应用打开', () => void callExternalOpen('default', payload.path), true),
    createUvBtn('在访达中显示', () => void callExternalOpen('finder', payload.path))
  );
  card.append(h, p, actions);
  els.uvStage.appendChild(card);
}

async function openUniversalFile(
  filePath: string,
  opts: { pushHistory?: boolean } = {}
): Promise<void> {
  if (!filePath) return;
  saveCurrentScrollToHistory();
  try {
    const payload = await callTool<UniversalFilePayload>('app_open_file', {
      filePath,
      vaultRoot: state.vaultRoot || undefined,
    });
    if (opts.pushHistory !== false) {
      pushHistoryEntry({ filePath: payload.path, fileKind: payload.fileKind });
    }
    renderUniversalStage(payload);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '打开文件失败', 'error');
  }
}

/**
 * 为画廊音频卡注入柔和居中 SVG 声波装饰（均衡同排 16:9 视频卡高度）
 */
function decorateAudioShelfCards(container: HTMLElement): void {
  const heights = [10, 18, 28, 16, 32, 22, 12, 26, 34, 20, 14, 28, 18, 10, 24, 16, 8];
  for (const card of container.querySelectorAll<HTMLElement>('.md-media-shelf .shelf-card.is-audio')) {
    if (card.querySelector('.shelf-audio-wave')) continue;
    const wave = document.createElement('div');
    wave.className = 'shelf-audio-wave';
    wave.setAttribute('aria-hidden', 'true');
    const bars = heights
      .map((h, i) => {
        const x = i * 11 + 4;
        const y = (36 - h) / 2;
        return `<rect x="${x}" y="${y}" width="4" height="${h}" rx="2" fill="currentColor" opacity="${(0.35 + (h / 36) * 0.5).toFixed(2)}" />`;
      })
      .join('');
    wave.innerHTML = `<svg viewBox="0 0 ${heights.length * 11 + 4} 36" fill="none">${bars}</svg>`;
    const audioEl = card.querySelector('.shelf-audio');
    if (audioEl) {
      card.insertBefore(wave, audioEl);
    } else {
      card.appendChild(wave);
    }
  }
}

function setViewMode(mode: ViewMode): void {
  exitUniversalViewer();
  state.viewMode = mode;
  const isSource = mode === 'source';
  annotations.hideSelectionCapsule();
  if (isSource) {
    closeFindBar();
  }
  els.modeReadBtn.classList.toggle('active', !isSource);
  els.modeSourceBtn.classList.toggle('active', isSource);
  els.readScroll.classList.toggle('hidden', isSource);
  els.sourceContainer.classList.toggle('hidden', !isSource);
  els.tocRail.classList.toggle('hidden', isSource || state.currentToc.length === 0);
  syncTocPinState();

  if (isSource && state.currentDoc) {
    const docPath = state.currentDoc.path;
    const docSize = state.currentDoc.size;
    const docContent = state.currentContent;
    els.sourcePathLabel.textContent = docPath;
    els.sourceSizeLabel.textContent = formatBytes(docSize);
    void ensureSourceViewer().then((viewer) => {
      if (state.viewMode !== 'source' || state.currentDoc?.path !== docPath) return;
      viewer.setContent(docContent);
      viewer.syncAnnotations(annotations.getCurrentDocSourceRanges(docPath));
    }).catch((err) => {
      showToast(err instanceof Error ? err.message : '加载源码查看器失败', 'error');
    });
  }
  updateFindCountUi();
}

/* ========================= Markdown 渲染管线 ========================= */

async function renderCurrentDocument(
  opts: { preserveScroll?: boolean; heading?: string; restoreScrollTop?: number } = {}
): Promise<void> {
  const seq = ++state.renderSeq;
  const savedScrollTop = opts.preserveScroll ? els.readScroll.scrollTop : 0;

  if (!state.currentDoc) {
    els.emptyState.classList.remove('hidden');
    els.articleFooter.classList.add('hidden');
    els.tocRail.classList.add('hidden');
    syncTocPinState();
    return;
  }

  els.emptyState.classList.add('hidden');
  els.loadingSkeleton.classList.add('hidden');

  await preResolveEmbeddedMedia(state.currentContent);
  if (seq !== state.renderSeq) return;

  const parsed = parseMarkdownToHtml(state.currentContent, {
    resolveAssetUrl: resolveDocAssetUrl,
    includeFrontmatterCard: true,
  });

  state.currentHasMermaid = parsed.hasMermaid;
  state.currentHasMath = parsed.hasMath;
  state.currentToc = parsed.toc;

  if (parsed.derivedTitle && (!state.currentDoc.title || state.currentDoc.title === state.currentDoc.name)) {
    state.currentDoc.title = parsed.derivedTitle;
  }

  els.mdArticle.innerHTML = parsed.html;
  enhanceTableReadability(els.mdArticle);
  updateBreadcrumb();
  renderTocRail();

  els.articleFooter.classList.remove('hidden');
  els.articleMetaInfo.textContent = `${state.currentDoc.relPath || state.currentDoc.name} · ${formatBytes(state.currentDoc.size)}`;

  if (sourceViewer && state.viewMode === 'source') {
    els.sourcePathLabel.textContent = state.currentDoc.path;
    els.sourceSizeLabel.textContent = formatBytes(state.currentDoc.size);
    sourceViewer.setContent(state.currentContent);
  }

  lightbox.updateItems(parsed.lightboxItems);

  if (state.assetOrigin) {
    await enhanceRenderedDocument(els.mdArticle, {
      assetOrigin: state.assetOrigin,
      isDark: resolveEffectiveDark(),
      hasMermaid: parsed.hasMermaid,
      hasMath: parsed.hasMath,
      inlineMediaPreview: isInlineMediaEnabled(),
      resolveAssetUrl: resolveDocAssetUrl,
      resolveEmbed: async (target, heading) => {
        if (!state.currentDoc || state.isFileViewerFallback) {
          return { found: false, error: '当前处于降级单文件模式，无法展开嵌入子笔记' };
        }
        try {
          return await callTool<ReadEmbedResult>('app_read_embed', {
            target,
            heading,
            sourceFilePath: state.currentDoc.path,
            vaultRoot: state.vaultRoot || undefined,
          });
        } catch (err) {
          return { found: false, error: err instanceof Error ? err.message : String(err) };
        }
      },
      onOpenLightbox: (id) => {
        lightbox.updateItems(collectLightboxItems(els.mdArticle));
        lightbox.openById(id);
      },
      onCopyText: async (text) => {
        try {
          await navigator.clipboard.writeText(text);
          showToast('已复制到剪贴板', 'ok');
        } catch {
          showToast('剪贴板不可用', 'error');
        }
      },
    });
  }

  if (seq !== state.renderSeq) return;

  lightbox.updateItems(collectLightboxItems(els.mdArticle));
  decorateAudioShelfCards(els.mdArticle);

  if (findState.open && findState.query) {
    runFindHighlight();
  }

  if (opts.heading) {
    window.setTimeout(() => scrollToHeadingText(opts.heading!), 40);
  } else if (typeof opts.restoreScrollTop === 'number') {
    els.readScroll.scrollTo({ top: opts.restoreScrollTop, behavior: 'instant' });
  } else if (opts.preserveScroll) {
    els.readScroll.scrollTo({ top: savedScrollTop, behavior: 'instant' });
  } else {
    els.readScroll.scrollTo({ top: 0, behavior: 'instant' });
  }

  updateReadingProgressAndToc();
  annotations.render();
}

/* ========================= 文档加载与链接解析 ========================= */

function applyDocumentPayload(
  payload: DocumentPayload,
  opts: {
    pushHistory?: boolean;
    preserveScroll?: boolean;
    heading?: string;
    skipTreeRender?: boolean;
    restoreScrollTop?: number;
  } = {}
): void {
  exitUniversalViewer();
  els.readScroll.classList.toggle('hidden', state.viewMode === 'source');
  els.sourceContainer.classList.toggle('hidden', state.viewMode !== 'source');

  const isSameVault = Boolean(state.vaultRoot && payload.vaultRoot === state.vaultRoot);
  state.hasReceivedInitialResult = true;
  state.isFileViewerFallback = false;
  state.assetOrigin = payload.assetOrigin;
  state.vaultRoot = payload.vaultRoot;
  state.vaultName = payload.vaultName;
  state.hasObsidianConfig = payload.hasObsidianConfig;
  state.resolveAssetPrefixUrl = payload.resolveAssetPrefixUrl;
  state.currentDoc = payload.doc;
  state.currentContent = payload.content;
  state.resolvedAssetCache.clear();

  if (payload.state) {
    state.persisted = { ...DEFAULT_PERSISTED_STATE, ...payload.state };
  }

  const hasIncomingTree = Array.isArray(payload.vaultTree) && payload.vaultTree.length > 0;
  if (hasIncomingTree && (!isSameVault || !opts.skipTreeRender)) {
    state.vaultTree = payload.vaultTree;
    expandAncestorsForFile(payload.doc.relPath);
    renderVaultTree();
  } else if (isSameVault && opts.skipTreeRender) {
    updateActiveTreeHighlight();
  } else if (hasIncomingTree) {
    state.vaultTree = payload.vaultTree;
    expandAncestorsForFile(payload.doc.relPath);
    renderVaultTree();
  }

  showNotice(null);
  applyEffectiveTheme(false);
  applyWidthMode(state.persisted.widthMode);
  syncInlineMediaUi();
  syncSidebarLayout();
  syncTocPinState();
  syncTreeScopeUi();

  if (opts.pushHistory !== false) {
    pushHistoryEntry({ filePath: payload.doc.path, fileKind: 'markdown', heading: opts.heading });
  }

  void renderCurrentDocument({
    preserveScroll: opts.preserveScroll,
    heading: opts.heading,
    restoreScrollTop: opts.restoreScrollTop,
  });
}

async function openDocument(
  filePath: string,
  opts: {
    pushHistory?: boolean;
    preserveScroll?: boolean;
    heading?: string;
    silent?: boolean;
    restoreScrollTop?: number;
  } = {}
): Promise<void> {
  if (!filePath) return;
  if (!opts.silent) {
    saveCurrentScrollToHistory();
  }
  const sameVault = Boolean(
    state.vaultRoot &&
    filePath.startsWith(state.vaultRoot.replace(/\/$/, '') + '/') &&
    state.vaultTree.length > 0
  );
  try {
    if (!opts.silent) {
      els.loadingSkeleton.classList.remove('hidden');
    }
    const payload = await callTool<DocumentPayload>('app_open_document', {
      filePath,
      vaultRoot: state.vaultRoot || undefined,
      includeTree: !sameVault,
    });
    applyDocumentPayload(payload, {
      pushHistory: opts.pushHistory !== false,
      preserveScroll: opts.preserveScroll,
      heading: opts.heading,
      skipTreeRender: sameVault,
      restoreScrollTop: opts.restoreScrollTop,
    });
  } catch (err) {
    els.loadingSkeleton.classList.add('hidden');
    showToast(err instanceof Error ? err.message : '打开文档失败', 'error');
  }
}

async function handleFileViewerInit(payload: FileViewerInitPayload): Promise<void> {
  state.hasReceivedInitialResult = true;
  state.assetOrigin = payload.assetOrigin;
  state.fileViewerIncoming = payload.fileViewer;
  if (payload.state) {
    state.persisted = { ...DEFAULT_PERSISTED_STATE, ...payload.state };
  }
  applyEffectiveTheme(false);
  applyWidthMode(state.persisted.widthMode);
  syncSidebarLayout();
  syncTocPinState();
  syncTreeScopeUi();

  const { name, resourceUri } = payload.fileViewer;
  if (!resourceUri) {
    els.emptyState.classList.remove('hidden');
    showNotice('宿主未提供有效的文件资源 URI');
    return;
  }

  try {
    els.loadingSkeleton.classList.remove('hidden');
    const readRes = await app.readServerResource({ uri: resourceUri });
    const first = readRes.contents?.[0];
    if (!first) {
      throw new Error('宿主未返回文档内容');
    }

    let bytes: Uint8Array;
    let mdText: string;
    if ('blob' in first && typeof first.blob === 'string') {
      bytes = decodeBase64ToBytes(first.blob);
      mdText = new TextDecoder('utf-8').decode(bytes);
    } else if ('text' in first && typeof first.text === 'string') {
      mdText = first.text;
      bytes = new TextEncoder().encode(mdText);
    } else {
      throw new Error('不支持的文件内容格式');
    }

    const sha256 = await computeSha256Hex(bytes);

    // v1.2.0 80ms 乐观首屏：若反查超过 80ms 仍未返回，先用 resources/read 正文秒渲染出屏幕
    let settled = false;
    let showedOptimistic = false;
    const optimisticTimer = window.setTimeout(() => {
      if (settled) return;
      showedOptimistic = true;
      state.isFileViewerFallback = true;
      state.currentContent = mdText;
      state.currentDoc = {
        path: name || 'document.md',
        relPath: name || 'document.md',
        vaultRoot: '',
        vaultName: '',
        name: name || 'document.md',
        title: name || 'document.md',
        size: bytes.byteLength,
        mtimeMs: Date.now(),
        fingerprint: sha256.slice(0, 16),
        obsidianUri: '',
      };
      void renderCurrentDocument();
    }, 25);

    // v1.1.0 极速通道：单次 RPC 直接带回 documentPayload，砍掉一轮串行往返！
    const resolved = await callTool<ResolveFileByContentResult>('app_resolve_file_by_content', {
      fileName: name || 'document.md',
      sha256,
      byteLength: bytes.byteLength,
      resourceUri,
      includeDocument: true,
    });
    settled = true;
    clearTimeout(optimisticTimer);

    if (resolved.found && resolved.documentPayload) {
      applyDocumentPayload(resolved.documentPayload, {
        pushHistory: true,
        preserveScroll: showedOptimistic,
      });
      return;
    }

    if (resolved.found && resolved.filePath) {
      const docPayload = await callTool<DocumentPayload>('app_open_document', {
        filePath: resolved.filePath,
        vaultRoot: resolved.vaultRoot,
      });
      applyDocumentPayload(docPayload, {
        pushHistory: true,
        preserveScroll: showedOptimistic,
      });
      return;
    }

    // 降级单文件模式
    state.isFileViewerFallback = true;
    state.vaultRoot = '';
    state.vaultName = '';
    state.hasObsidianConfig = false;
    state.resolveAssetPrefixUrl = '';
    state.vaultTree = [];
    state.currentContent = mdText;
    state.currentDoc = {
      path: name || 'document.md',
      relPath: name || 'document.md',
      vaultRoot: '',
      vaultName: '',
      name: name || 'document.md',
      title: name || 'document.md',
      size: bytes.byteLength,
      mtimeMs: Date.now(),
      fingerprint: sha256.slice(0, 16),
      obsidianUri: '',
    };
    renderVaultTree();
    showNotice('未能在本地工作区自动定位此文件，已进入单文件只读降级模式（相对图片与 Vault 树暂不可用）。');
    if (!showedOptimistic) {
      await renderCurrentDocument();
    }
  } catch (err) {
    els.loadingSkeleton.classList.add('hidden');
    showNotice(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function handleLinkClick(rawLink: string, hintKind?: FileKind, preferHostTab = false): Promise<void> {
  if (!rawLink) return;
  if (rawLink.startsWith('#')) {
    scrollToHeadingId(rawLink.slice(1));
    scrollToHeadingText(safeDecode(rawLink.slice(1)));
    return;
  }
  if (!state.currentDoc || state.isFileViewerFallback) {
    showToast('当前降级模式下无法解析本地链接', 'error');
    return;
  }
  try {
    const resolved = await callTool<ResolvedLinkResult>('app_resolve_link', {
      link: rawLink,
      sourceFilePath: state.currentDoc.path,
      vaultRoot: state.vaultRoot || undefined,
    });
    if (!resolved.found) {
      showToast(`未找到目标：${rawLink}`, 'error');
      return;
    }
    if (resolved.isMarkdown && resolved.targetPath) {
      await openDocument(resolved.targetPath, { pushHistory: true, heading: resolved.heading });
      return;
    }
    const kind = resolved.fileKind || hintKind || inferFileKind(resolved.targetPath || rawLink);
    if (!resolved.targetPath) return;

    // 明确的联动按钮（data-open-host-target）：优先调宿主标签页，不支持则无缝降级原地舞台打开
    if (preferHostTab) {
      const ok = await openInHostFileView(resolved.targetPath, kind, resolved.assetUrl, rawLink, false);
      if (!ok) {
        await openUniversalFile(resolved.targetPath, { pushHistory: true });
      }
      return;
    }

    // 图片正文点击直接开全屏 Lightbox；其余非 .md 默认原地预览，← 秒回原笔记！
    if (kind === 'image' && resolved.assetUrl) {
      lightbox.openItem({
        id: `link-${Date.now()}`,
        kind: 'image',
        src: resolved.assetUrl,
        alt: rawLink,
        sourcePath: resolved.targetPath,
      });
      return;
    }
    await openUniversalFile(resolved.targetPath, { pushHistory: true });
  } catch (err) {
    showToast(err instanceof Error ? err.message : '链接解析失败', 'error');
  }
}

async function openExternalUrl(url: string): Promise<void> {
  try {
    await app.openLink({ url });
  } catch {
    try {
      await callTool<OpenExternalResult>('app_open_external', { action: 'url', url });
    } catch {
      showToast('无法打开外部链接', 'error');
    }
  }
}

async function callExternalOpen(action: ExternalOpenAction, targetPath?: string): Promise<void> {
  const filePath = targetPath ?? state.currentDoc?.path;
  if (!filePath || state.isFileViewerFallback) {
    showToast('当前文档没有可打开的本地路径', 'error');
    return;
  }
  try {
    const res = await callTool<OpenExternalResult>('app_open_external', {
      action,
      filePath,
      vaultRoot: state.vaultRoot || undefined,
    });
    if (res.ok) {
      const label = action === 'obsidian' ? '已在 Obsidian 中打开' : action === 'finder' ? '已在访达中显示' : '已用默认应用打开';
      showToast(label, 'ok');
    } else {
      showToast(res.message || '打开失败', 'error');
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : '外部打开失败', 'error');
  }
}

/* ========================= 正文划词上下文提取 ========================= */

function findNearestHeadingText(node: Node | null): string {
  let el: HTMLElement | null = node instanceof HTMLElement ? node : node?.parentElement ?? null;
  while (el && el !== els.mdArticle) {
    let prev = el.previousElementSibling;
    while (prev) {
      if (/^H[1-6]$/.test(prev.tagName)) {
        return (prev.textContent || '').replace(/#$/, '').trim();
      }
      prev = prev.previousElementSibling;
    }
    el = el.parentElement;
  }
  return '';
}

function inspectReadSelection(): void {
  if (state.viewMode !== 'read' || !state.currentDoc || annotations.isPopoverOpen()) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
    annotations.hideSelectionCapsule();
    return;
  }
  const text = sel.toString().trim();
  if (!text) {
    annotations.hideSelectionCapsule();
    return;
  }
  const range = sel.getRangeAt(0);
  if (!els.mdArticle.contains(range.commonAncestorContainer)) {
    annotations.hideSelectionCapsule();
    return;
  }
  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;

  annotations.showSelectionCapsule(
    {
      targetType: 'text',
      quote: text,
      headingContext: findNearestHeadingText(range.startContainer),
    },
    {
      left: rect.left,
      top: rect.top,
      bottom: rect.bottom,
      right: rect.right,
      width: rect.width,
      height: rect.height,
    }
  );
}

/* ========================= 宿主回调与事件绑定 ========================= */

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    state.hostTheme = ctx.theme === 'dark' ? 'dark' : 'light';
    applyEffectiveTheme(true);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

app.ontoolinput = (params) => {
  const args = params?.arguments as { file?: FileViewerIncoming } | undefined;
  if (args?.file?.resourceUri) {
    state.hasReceivedInitialResult = true;
    els.loadingSkeleton.classList.remove('hidden');
  }
};

app.ontoolresult = (result) => {
  if (result.isError) {
    els.loadingSkeleton.classList.add('hidden');
    showNotice(extractTextFromContent(result.content) || '加载文档失败');
    return;
  }
  const payload = result.structuredContent as ToolInitialPayload | undefined;
  if (!payload) return;
  if (payload.mode === 'file_viewer') {
    void handleFileViewerInit(payload as FileViewerInitPayload);
  } else {
    applyDocumentPayload(payload as DocumentPayload, { pushHistory: true });
  }
};

app.onhostcontextchanged = (ctx) => applyHostContext(ctx);

// 侧栏浮动悬停、图钉停靠与拖拽调宽
els.sidebarToggleBtn.addEventListener('click', () => toggleSidebar());
els.sidebarCloseBtn.addEventListener('click', () => toggleSidebar(false));
els.sidebarHoverEdge.addEventListener('mouseenter', () => {
  if (window.innerWidth <= 960 || getSidebarMode() !== 'floating') return;
  clearFloatingHideTimer();
  state.floatingSidebarOpen = true;
  syncSidebarLayout();
});
els.sidebar.addEventListener('mouseenter', clearFloatingHideTimer);
els.sidebar.addEventListener('mouseleave', () => {
  if (window.innerWidth <= 960 || getSidebarMode() !== 'floating') return;
  scheduleFloatingHide();
});
els.sidebarPinBtn.addEventListener('click', () => {
  const nextMode = getSidebarMode() === 'docked' ? 'floating' : 'docked';
  state.persisted.sidebarMode = nextMode;
  if (nextMode === 'docked') {
    state.persisted.sidebarOpen = true;
    state.floatingSidebarOpen = false;
    clearFloatingHideTimer();
  } else {
    state.floatingSidebarOpen = true;
  }
  syncSidebarLayout();
  persistPatch({
    sidebarMode: nextMode,
    sidebarOpen: state.persisted.sidebarOpen,
  });
});

let resizeStartX = 0;
let resizeStartWidth = 280;
els.sidebarResizer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || window.innerWidth <= 960) return;
  e.preventDefault();
  e.stopPropagation();
  state.resizingSidebar = true;
  resizeStartX = e.clientX;
  resizeStartWidth = getSidebarWidth();
  els.sidebarResizer.classList.add('dragging');
  document.body.classList.add('resizing-sidebar');
  clearFloatingHideTimer();
});

window.addEventListener('pointermove', (e) => {
  if (!state.resizingSidebar) return;
  const nextW = Math.max(220, Math.min(480, Math.round(resizeStartWidth + (e.clientX - resizeStartX))));
  state.persisted.sidebarWidth = nextW;
  document.documentElement.style.setProperty('--sidebar-width', `${nextW}px`);
});

window.addEventListener('pointerup', () => {
  if (!state.resizingSidebar) return;
  state.resizingSidebar = false;
  els.sidebarResizer.classList.remove('dragging');
  document.body.classList.remove('resizing-sidebar');
  persistPatch({ sidebarWidth: getSidebarWidth() });
});

els.inlineMediaToggleBtn.addEventListener('click', () => {
  const next = !isInlineMediaEnabled();
  state.persisted.inlineMediaPreview = next;
  syncInlineMediaUi();
  persistPatch({ inlineMediaPreview: next });
});
els.drawerBackdrop.addEventListener('click', () => {
  if (window.innerWidth <= 960) {
    state.persisted.sidebarOpen = false;
    syncSidebarLayout();
    annotations.toggleDrawer(false);
    syncBackdrop();
  }
});
els.sidebarRefreshBtn.addEventListener('click', () => void refreshVaultTree(true));

els.scopeBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const scope = (btn.dataset.treeScope || 'all') as TreeScope;
    if (scope === getTreeScope()) return;
    state.persisted.treeScope = scope;
    syncTreeScopeUi();
    persistPatch({ treeScope: scope });
    if (state.treeFilter.trim()) {
      void runVaultSearch(state.treeFilter);
    } else {
      void refreshVaultTree(false);
    }
  });
});

els.treeFilterInput.addEventListener('input', () => {
  state.treeFilter = els.treeFilterInput.value;
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
  const q = state.treeFilter.trim();
  if (!q) {
    state.searchResults = null;
    state.searchLoading = false;
    renderVaultTree();
    return;
  }
  searchDebounceTimer = window.setTimeout(() => {
    void runVaultSearch(q);
  }, 180);
});

els.navBackBtn.addEventListener('click', () => void navigateHistory(-1));
els.navForwardBtn.addEventListener('click', () => void navigateHistory(1));

els.modeReadBtn.addEventListener('click', () => setViewMode('read'));
els.modeSourceBtn.addEventListener('click', () => setViewMode('source'));

els.widthBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = (btn.dataset.widthMode || 'comfortable') as WidthMode;
    applyWidthMode(mode);
    persistPatch({ widthMode: mode });
  });
});

els.findToggleBtn.addEventListener('click', () => {
  if (state.viewMode === 'read' && findState.open) {
    closeFindBar();
  } else {
    const sel = window.getSelection()?.toString().trim() || '';
    openFindBar(sel.length > 0 && sel.length <= 64 && !sel.includes('\n') ? sel : undefined);
  }
});

els.themeToggleBtn.addEventListener('click', toggleTheme);

els.openObsidianBtn.addEventListener('click', () => void callExternalOpen('obsidian'));
els.openMenuBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleExternalMenu();
});
els.externalMenu.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-ext-action]');
  if (!btn) return;
  const action = btn.dataset.extAction;
  closeExternalMenu();
  if (action === 'copy-path') {
    const p = state.currentDoc?.path;
    if (!p) return;
    void navigator.clipboard.writeText(p).then(
      () => showToast('已复制文件绝对路径', 'ok'),
      () => showToast('剪贴板不可用', 'error')
    );
    return;
  }
  if (action === 'obsidian' || action === 'finder' || action === 'default') {
    void callExternalOpen(action);
  }
});

els.noticeBannerClose.addEventListener('click', () => showNotice(null));

els.emptyOpenForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const path = els.emptyPathInput.value.trim();
  if (path) {
    void openDocument(path, { pushHistory: true });
  }
});

els.tocPinBtn.addEventListener('click', () => {
  const next = !state.persisted.tocPinned;
  state.persisted.tocPinned = next;
  syncTocPinState();
  persistPatch({ tocPinned: next });
});

els.readScroll.addEventListener('scroll', () => {
  updateReadingProgressAndToc();
  annotations.hideSelectionCapsule();
});

els.mdArticle.addEventListener('mouseup', () => {
  window.setTimeout(inspectReadSelection, 10);
});

// 正文图片链接悬停预览气泡
els.mdArticle.addEventListener('mouseover', (e) => {
  const link = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a.md-media-link.is-image');
  if (!link) return;
  const rawUrl = link.dataset.assetUrl || link.dataset.mediaLink || link.getAttribute('href') || '';
  if (!rawUrl || /^https?:/i.test(rawUrl)) return;
  const resolved = rawUrl.includes('/vault/') ? rawUrl : resolveDocAssetUrl(rawUrl);
  if (!resolved) return;

  els.imgHoverPreviewImg.src = resolved;
  els.imgHoverPreviewCaption.textContent = (link.textContent || '').trim() || rawUrl.split('/').pop() || '';
  els.imgHoverPreview.classList.remove('hidden');

  const rect = link.getBoundingClientRect();
  const maxLeft = Math.max(10, window.innerWidth - 310);
  const left = Math.min(maxLeft, Math.max(10, rect.left));
  const top = rect.bottom + 8 + 260 > window.innerHeight ? Math.max(10, rect.top - 250) : rect.bottom + 8;
  els.imgHoverPreview.style.left = `${Math.round(left)}px`;
  els.imgHoverPreview.style.top = `${Math.round(top)}px`;
});

els.mdArticle.addEventListener('mouseout', (e) => {
  const link = (e.target as HTMLElement | null)?.closest<HTMLAnchorElement>('a.md-media-link.is-image');
  if (link) {
    hideImgHoverPreview();
  }
});

// 图片加载失败兜底回查真实路径
els.mdArticle.addEventListener(
  'error',
  (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement)) return;
    if (img.dataset.lmpRetry === '1') return;
    if (!state.currentDoc || state.isFileViewerFallback) return;

    const rawSrc = img.getAttribute('src') || '';
    if (!rawSrc || /^data:/i.test(rawSrc)) return;
    let fileHint = '';
    if (rawSrc.includes('/vault/')) {
      const after = rawSrc.split('/vault/')[1] || '';
      const slash = after.indexOf('/');
      fileHint = slash >= 0 ? safeDecode(after.slice(slash + 1)) : '';
    } else {
      fileHint = safeDecode(rawSrc);
    }
    const baseName = fileHint.split('/').pop() || '';
    if (!baseName) return;

    img.dataset.lmpRetry = '1';
    void callTool<ResolvedLinkResult>('app_resolve_link', {
      link: baseName,
      sourceFilePath: state.currentDoc.path,
      vaultRoot: state.vaultRoot || undefined,
    })
      .then((res) => {
        if (res.found && res.assetUrl && res.assetUrl !== rawSrc) {
          state.resolvedAssetCache.set(baseName, res.assetUrl);
          img.src = res.assetUrl;
          lightbox.updateItems(collectLightboxItems(els.mdArticle));
        }
      })
      .catch(() => {
        // 忽略兜底异常
      });
  },
  true
);

// 统一拦截正文链接与内嵌媒体卡片操作按钮
els.mdArticle.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;

  // 1) 媒体卡片右上角「放大播放」内置弹层
  const inlinePreviewBtn = target.closest<HTMLButtonElement>('button[data-inline-media-preview]');
  if (inlinePreviewBtn) {
    e.preventDefault();
    const rawKind = inlinePreviewBtn.dataset.mediaKind;
    const src = inlinePreviewBtn.dataset.mediaSrc || '';
    const title = inlinePreviewBtn.dataset.mediaTitle || '媒体预览';
    if ((rawKind === 'video' || rawKind === 'audio' || rawKind === 'pdf') && src) {
      lightbox.openMedia({ kind: rawKind, src, title });
    }
    return;
  }

  // 1.5) 画廊卡片与内嵌媒体卡主动作：在本插件内原地打开（整卡可点，零外跳）
  const localOpenEl = target.closest<HTMLElement>('[data-open-local-target]');
  if (localOpenEl) {
    e.preventDefault();
    const rawTarget = localOpenEl.dataset.openLocalTarget || '';
    const rawKind = localOpenEl.dataset.mediaKind as FileKind | undefined;
    if (rawTarget) {
      void handleLinkClick(rawTarget, rawKind, false);
    }
    return;
  }

  // 2) 明确的外部独立标签页联动按钮（data-open-host-target）
  const openHostBtn = target.closest<HTMLButtonElement>('button[data-open-host-target]');
  if (openHostBtn) {
    e.preventDefault();
    const rawTarget = openHostBtn.dataset.openHostTarget || '';
    const rawKind = openHostBtn.dataset.mediaKind as FileKind | undefined;
    if (rawTarget) {
      void handleLinkClick(rawTarget, rawKind, true);
    }
    return;
  }

  // 3) 正文智能媒体/文件链接（含 WikiLink 指向媒体/网页）
  const mediaLink = target.closest<HTMLAnchorElement>('a[data-media-link]');
  if (mediaLink) {
    e.preventDefault();
    const rawTarget = mediaLink.dataset.mediaLink || mediaLink.getAttribute('href') || '';
    const rawKind = mediaLink.dataset.mediaKind as FileKind | undefined;
    void handleLinkClick(rawTarget, rawKind);
    return;
  }

  // 4) 普通 Obsidian WikiLink
  const wiki = target.closest<HTMLAnchorElement>('a.wiki-link');
  if (wiki) {
    e.preventDefault();
    const rawTarget = wiki.dataset.wikiTarget || '';
    const heading = wiki.dataset.heading || '';
    const combined = heading ? `${rawTarget}#${heading}` : rawTarget;
    void handleLinkClick(combined);
    return;
  }

  // 5) 相对 .md 文档链接
  const docLink = target.closest<HTMLAnchorElement>('a[data-doc-link]');
  if (docLink) {
    e.preventDefault();
    void handleLinkClick(docLink.dataset.docLink || docLink.getAttribute('href') || '');
    return;
  }

  // 6) 外链
  const extLink = target.closest<HTMLAnchorElement>('a[data-external-href]');
  if (extLink) {
    e.preventDefault();
    const url = extLink.dataset.externalHref || extLink.getAttribute('href') || '';
    if (url) void openExternalUrl(url);
    return;
  }

  const plainAnchor = target.closest<HTMLAnchorElement>('a[href]');
  if (plainAnchor) {
    const href = plainAnchor.getAttribute('href') || '';
    if (href.startsWith('#')) {
      e.preventDefault();
      void handleLinkClick(href);
    } else if (/^(https?:|mailto:)/i.test(href)) {
      e.preventDefault();
      void openExternalUrl(href);
    }
  }
});

// 返回按钮（原地预览 / HTML 源码 → 回到上一页或原网页）
els.uvBackBtn.addEventListener('click', () => void returnFromUniversalViewer());
els.sourceBackBtn.addEventListener('click', () => {
  if (state.sourceReturnUniversal) {
    renderUniversalStage(state.sourceReturnUniversal);
  } else {
    void returnFromUniversalViewer();
  }
});

// 源码工具栏事件
els.sourceSearchBtn.addEventListener('click', () => {
  void ensureSourceViewer().then((viewer) => viewer.openSearch());
});
els.sourceWrapCheckbox.addEventListener('change', () => {
  void ensureSourceViewer().then((viewer) => viewer.setWordWrap(els.sourceWrapCheckbox.checked));
});
els.sourceCopyBtn.addEventListener('click', () => {
  void navigator.clipboard.writeText(state.currentContent).then(
    () => showToast('已复制完整 Markdown 原文', 'ok'),
    () => showToast('剪贴板不可用', 'error')
  );
});

// 页内查找条事件
els.findInput.addEventListener('input', () => {
  findState.query = els.findInput.value;
  if (findDebounceTimer) clearTimeout(findDebounceTimer);
  findDebounceTimer = window.setTimeout(runFindHighlight, 70);
});
els.findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    focusFindMatch(findState.currentIdx + (e.shiftKey ? -1 : 1));
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeFindBar();
  }
});
els.findCaseBtn.addEventListener('click', () => {
  findState.matchCase = !findState.matchCase;
  runFindHighlight();
  els.findInput.focus();
});
els.findPrevBtn.addEventListener('click', () => focusFindMatch(findState.currentIdx - 1));
els.findNextBtn.addEventListener('click', () => focusFindMatch(findState.currentIdx + 1));
els.findCloseBtn.addEventListener('click', closeFindBar);

els.findDragHandle.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  findState.dragging = true;
  findState.dragStartX = e.clientX;
  findState.dragStartY = e.clientY;
  findState.originRight = Number.parseFloat(els.findBar.style.right) || 16;
  findState.originTop = Number.parseFloat(els.findBar.style.top) || 12;
  els.findBar.classList.add('dragging');
});

els.findDragHandle.addEventListener('dblclick', () => {
  applyFindBarPos(null);
  persistPatch({ findBarPos: null });
});

window.addEventListener('pointermove', (e) => {
  if (!findState.dragging) return;
  const dx = e.clientX - findState.dragStartX;
  const dy = e.clientY - findState.dragStartY;
  applyFindBarPos({ right: findState.originRight - dx, top: findState.originTop + dy });
});

window.addEventListener('pointerup', () => {
  if (!findState.dragging) return;
  findState.dragging = false;
  els.findBar.classList.remove('dragging');
  persistPatch({
    findBarPos: {
      right: Math.round(Number.parseFloat(els.findBar.style.right) || 16),
      top: Math.round(Number.parseFloat(els.findBar.style.top) || 12),
    },
  });
});

window.addEventListener('mousedown', (e) => {
  const t = e.target as Node | null;
  if (!els.externalMenu.classList.contains('hidden') && t && !els.externalMenu.contains(t) && !els.openMenuBtn.contains(t)) {
    closeExternalMenu();
  }
});

// 全局快捷键
window.addEventListener('keydown', (e) => {
  if (lightbox.handleKeydown(e)) return;

  const active = document.activeElement;
  const tag = active?.tagName?.toUpperCase() || '';
  const isEditable =
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    Boolean((active as HTMLElement | null)?.isContentEditable);

  if (e.key === 'Escape') {
    if (annotations.isPopoverOpen()) {
      annotations.closePopover();
    } else if (!els.externalMenu.classList.contains('hidden')) {
      closeExternalMenu();
    } else if (findState.open) {
      closeFindBar();
    } else if (state.sourceReturnUniversal) {
      e.preventDefault();
      renderUniversalStage(state.sourceReturnUniversal);
    } else if (state.universalActive) {
      e.preventDefault();
      void returnFromUniversalViewer();
    } else {
      annotations.hideSelectionCapsule();
    }
    return;
  }

  const keyLower = e.key.toLowerCase();

  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === '\\') {
    e.preventDefault();
    toggleSidebar();
    return;
  }

  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === '[') {
    e.preventDefault();
    void navigateHistory(-1);
    return;
  }
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === ']') {
    e.preventDefault();
    void navigateHistory(1);
    return;
  }

  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && keyLower === 'f') {
    e.preventDefault();
    openFindBar();
    return;
  }

  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && keyLower === 'l') {
    if (annotations.hasPendingSelection()) {
      e.preventDefault();
      void annotations.quotePending();
      return;
    }
  }

  if (isEditable) return;

  if (!e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.key === '/') {
      e.preventDefault();
      openFindBar();
    } else if (keyLower === 'c' && annotations.hasPendingSelection()) {
      e.preventDefault();
      annotations.openComposerForPending();
    } else if (e.key === '[') {
      e.preventDefault();
      void navigateHistory(-1);
    } else if (e.key === ']') {
      e.preventDefault();
      void navigateHistory(1);
    }
  }
});

window.addEventListener('resize', () => {
  syncSidebarLayout();
  annotations.syncResponsive();
  annotations.hideSelectionCapsule();
  lightbox.handleResize();
  if (findState.open) {
    applyFindBarPos(state.persisted.findBarPos ?? null);
  }
});

// 2 秒自动热刷新轮询
window.setInterval(async () => {
  if (
    document.hidden ||
    statPolling ||
    !state.persisted.autoReload ||
    !state.currentDoc?.path ||
    state.isFileViewerFallback
  ) {
    return;
  }
  statPolling = true;
  try {
    const statRes = await callTool<StatDocumentResult>('app_stat_document', {
      filePath: state.currentDoc.path,
    });
    if (
      statRes.exists &&
      statRes.fingerprint &&
      state.currentDoc.fingerprint &&
      statRes.fingerprint !== state.currentDoc.fingerprint
    ) {
      if (lightbox.isOpen() || annotations.isPopoverOpen()) {
        state.pendingReloadAfterOverlay = true;
        return;
      }
      state.currentDoc.fingerprint = statRes.fingerprint;
      await openDocument(state.currentDoc.path, {
        pushHistory: false,
        preserveScroll: true,
        silent: true,
      });
      showToast('检测到文件变更，已自动热刷新', 'ok');
    }
  } catch {
    // 忽略单次轮询异常
  } finally {
    statPolling = false;
  }
}, 2000);

if (!isMac) {
  els.sidebarToggleBtn.title = '展开/收起 Vault 目录树 (Ctrl+\\)';
  els.navBackBtn.title = '后退 ([ 或 Ctrl+[)';
  els.navForwardBtn.title = '前进 (] 或 Ctrl+])';
  els.findToggleBtn.title = '页内查找 (/ 或 Ctrl+F)';
}

(async () => {
  try {
    applyEffectiveTheme(false);
    applyWidthMode(state.persisted.widthMode);
    syncInlineMediaUi();
    syncSidebarLayout();
    syncTocPinState();
    syncTreeScopeUi();

    await app.connect();
    state.hostCapabilities = app.getHostCapabilities();
    applyHostContext(app.getHostContext());
    annotations.render();

    window.setTimeout(() => {
      if (!state.hasReceivedInitialResult) {
        els.emptyState.classList.remove('hidden');
      }
    }, 450);
  } catch (err) {
    showNotice(`连接宿主失败：${err instanceof Error ? err.message : String(err)}`);
  }
})();
