import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostCapabilities,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps';
import { SourceViewer } from './source-viewer.ts';
import {
  TabStore,
  type TabItem,
  type TabViewMode,
} from './tab-store.ts';

interface HtmlFileRecord {
  path: string;
  root: string;
  relPath: string;
  name: string;
  dirGroup: string;
  title: string;
  size: number;
  mtimeMs: number;
  priority: number;
  mountId: string;
  previewUrl: string;
}

type ViewportMode = 'fill' | 'desktop' | 'mobile';

interface FindBarPosition {
  right: number;
  top: number;
}

interface PersistedState {
  recentRoots: string[];
  recentFiles: string[];
  openTabs: string[];
  activeTab: string;
  lastFile: string;
  autoReload: boolean;
  viewportMode: ViewportMode;
  fitScale: boolean;
  findBarPos?: FindBarPosition | null;
}

interface FileViewerInput {
  name?: string;
  resourceUri?: string;
}

interface ToolPayload {
  deferredList?: boolean;
  mode?: 'file_viewer';
  previewOrigin?: string;
  files?: HtmlFileRecord[];
  openTabFiles?: HtmlFileRecord[];
  roots?: string[];
  directFile?: HtmlFileRecord | null;
  currentFile?: HtmlFileRecord | null;
  currentPreviewUrl?: string;
  currentFingerprint?: string;
  file?: HtmlFileRecord | null;
  fileViewer?: FileViewerInput;
  previewUrl?: string;
  fingerprint?: string;
  state?: PersistedState;
}

interface AnchorRect {
  left: number;
  top: number;
  right?: number;
  bottom: number;
  width?: number;
  height?: number;
}

interface AnnotationDraft {
  kind: 'selection' | 'element' | 'source';
  quote: string;
  selector?: string;
  heading?: string;
  tagName?: string;
  size?: string;
  startLine?: number;
  endLine?: number;
}

interface AnnotationItem {
  id: string;
  mode: 'comment' | 'quote';
  filePath: string;
  pageTitle: string;
  kind: 'selection' | 'element' | 'source';
  quote: string;
  selector: string;
  heading: string;
  tagName: string;
  size: string;
  startLine: number;
  endLine: number;
  selection: string;
  comment: string;
  createdAt: number;
}

interface PendingSelectionState {
  isIframeCoord: boolean;
  rect: AnchorRect;
  draft: AnnotationDraft;
}

const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');

const els = {
  toolbarBrowseRow: document.getElementById('toolbar-browse-row') as HTMLDivElement,
  drawerToggleBtn: document.getElementById('drawer-toggle-btn') as HTMLButtonElement,
  drawerCloseBtn: document.getElementById('drawer-close-btn') as HTMLButtonElement,
  drawerBackdrop: document.getElementById('drawer-backdrop') as HTMLDivElement,
  fileDrawer: document.getElementById('file-drawer') as HTMLElement,
  drawerSearch: document.getElementById('drawer-search') as HTMLInputElement,
  drawerList: document.getElementById('drawer-list') as HTMLDivElement,
  rootsBar: document.getElementById('roots-bar') as HTMLDivElement,
  fileCountBadge: document.getElementById('file-count-badge') as HTMLSpanElement,
  fileSelect: document.getElementById('file-select') as HTMLSelectElement,
  pathForm: document.getElementById('path-form') as HTMLFormElement,
  pathInput: document.getElementById('path-input') as HTMLInputElement,
  modeWebBtn: document.getElementById('mode-web-btn') as HTMLButtonElement,
  modeSourceBtn: document.getElementById('mode-source-btn') as HTMLButtonElement,
  pickElementBtn: document.getElementById('pick-element-btn') as HTMLButtonElement,
  annotationsToggleBtn: document.getElementById('annotations-toggle-btn') as HTMLButtonElement,
  annotationCountBadge: document.getElementById('annotation-count-badge') as HTMLSpanElement,
  findToggleBtn: document.getElementById('find-toggle-btn') as HTMLButtonElement,
  findBar: document.getElementById('find-bar') as HTMLDivElement,
  findDragHandle: document.getElementById('find-drag-handle') as HTMLSpanElement,
  findInput: document.getElementById('find-input') as HTMLInputElement,
  findCount: document.getElementById('find-count') as HTMLSpanElement,
  findCaseBtn: document.getElementById('find-case-btn') as HTMLButtonElement,
  findRegexBtn: document.getElementById('find-regex-btn') as HTMLButtonElement,
  findPrevBtn: document.getElementById('find-prev-btn') as HTMLButtonElement,
  findNextBtn: document.getElementById('find-next-btn') as HTMLButtonElement,
  findCloseBtn: document.getElementById('find-close-btn') as HTMLButtonElement,
  viewportBtns: [...document.querySelectorAll<HTMLButtonElement>('[data-viewport]')],
  fitScaleLabel: document.getElementById('fit-scale-label') as HTMLLabelElement,
  fitScaleCheckbox: document.getElementById('fit-scale-checkbox') as HTMLInputElement,
  reloadBtn: document.getElementById('reload-btn') as HTMLButtonElement,
  autoReloadLabel: document.getElementById('auto-reload-label') as HTMLLabelElement,
  autoReloadCheckbox: document.getElementById('auto-reload-checkbox') as HTMLInputElement,
  copyPathBtn: document.getElementById('copy-path-btn') as HTMLButtonElement,
  openHostTabBtn: document.getElementById('open-host-tab-btn') as HTMLButtonElement,
  openExternalBtn: document.getElementById('open-external-btn') as HTMLButtonElement,
  tabBar: document.getElementById('tab-bar') as HTMLDivElement,
  tabList: document.getElementById('tab-list') as HTMLDivElement,
  tabAddBtn: document.getElementById('tab-add-btn') as HTMLButtonElement,
  tabContextMenu: document.getElementById('tab-context-menu') as HTMLDivElement,
  ctxTabPopout: document.getElementById('ctx-tab-popout') as HTMLButtonElement,
  ctxTabReload: document.getElementById('ctx-tab-reload') as HTMLButtonElement,
  ctxTabCopyPath: document.getElementById('ctx-tab-copy-path') as HTMLButtonElement,
  ctxTabClose: document.getElementById('ctx-tab-close') as HTMLButtonElement,
  ctxTabCloseOthers: document.getElementById('ctx-tab-close-others') as HTMLButtonElement,
  ctxTabCloseRight: document.getElementById('ctx-tab-close-right') as HTMLButtonElement,
  ctxTabCloseAll: document.getElementById('ctx-tab-close-all') as HTMLButtonElement,
  statusChip: document.getElementById('status-chip') as HTMLSpanElement,
  previewScroll: document.getElementById('preview-scroll') as HTMLDivElement,
  frameBox: document.getElementById('frame-box') as HTMLDivElement,
  iframe: document.getElementById('preview-iframe') as HTMLIFrameElement,
  sourceView: document.getElementById('source-view') as HTMLDivElement,
  sourcePathLabel: document.getElementById('source-path-label') as HTMLSpanElement,
  sourceSizeLabel: document.getElementById('source-size-label') as HTMLSpanElement,
  sourceSearchBtn: document.getElementById('source-search-btn') as HTMLButtonElement,
  sourceWrapLabel: document.getElementById('source-wrap-label') as HTMLLabelElement,
  sourceWrapCheckbox: document.getElementById('source-wrap-checkbox') as HTMLInputElement,
  sourceCopyBtn: document.getElementById('source-copy-btn') as HTMLButtonElement,
  sourceEditorHost: document.getElementById('source-editor-host') as HTMLDivElement,
  emptyState: document.getElementById('empty-state') as HTMLDivElement,
  annotationDrawer: document.getElementById('annotation-drawer') as HTMLElement,
  annotationDrawerCloseBtn: document.getElementById('annotation-drawer-close-btn') as HTMLButtonElement,
  annScopeCurrentBtn: document.getElementById('ann-scope-current-btn') as HTMLButtonElement,
  annScopeAllBtn: document.getElementById('ann-scope-all-btn') as HTMLButtonElement,
  annScopeCount: document.getElementById('ann-scope-count') as HTMLSpanElement,
  clearAnnotationsBtn: document.getElementById('clear-annotations-btn') as HTMLButtonElement,
  annotationList: document.getElementById('annotation-list') as HTMLDivElement,
  annotationHostTip: document.getElementById('annotation-host-tip') as HTMLSpanElement,
  sendAnnotationsBtn: document.getElementById('send-annotations-btn') as HTMLButtonElement,
  copyAnnotationsMdBtn: document.getElementById('copy-annotations-md-btn') as HTMLButtonElement,
  selectionCapsule: document.getElementById('selection-capsule') as HTMLDivElement,
  capsuleCommentBtn: document.getElementById('capsule-comment-btn') as HTMLButtonElement,
  capsuleQuoteBtn: document.getElementById('capsule-quote-btn') as HTMLButtonElement,
  capsuleQuoteKbd: document.getElementById('capsule-quote-kbd') as HTMLElement,
  annotationPopover: document.getElementById('annotation-popover') as HTMLDivElement,
  popoverTitle: document.getElementById('popover-title') as HTMLSpanElement,
  popoverCloseBtn: document.getElementById('popover-close-btn') as HTMLButtonElement,
  popoverKindTag: document.getElementById('popover-kind-tag') as HTMLSpanElement,
  popoverTargetMetaPath: document.getElementById('popover-target-meta-path') as HTMLSpanElement,
  popoverTargetSnippet: document.getElementById('popover-target-snippet') as HTMLDivElement,
  annotationTextarea: document.getElementById('annotation-textarea') as HTMLTextAreaElement,
  popoverQuoteBtn: document.getElementById('popover-quote-btn') as HTMLButtonElement,
  popoverCancelBtn: document.getElementById('popover-cancel-btn') as HTMLButtonElement,
  popoverSubmitBtn: document.getElementById('popover-submit-btn') as HTMLButtonElement,
  imageContextMenu: document.getElementById('image-context-menu') as HTMLDivElement,
  ctxZoomImageBtn: document.getElementById('ctx-zoom-image-btn') as HTMLButtonElement,
  ctxCopyImageBtn: document.getElementById('ctx-copy-image-btn') as HTMLButtonElement,
  ctxCopyKbd: document.getElementById('ctx-copy-kbd') as HTMLElement,
  ctxPickImageBtn: document.getElementById('ctx-pick-image-btn') as HTMLButtonElement,
  imageLightbox: document.getElementById('image-lightbox') as HTMLDivElement,
  lightboxTitle: document.getElementById('lightbox-title') as HTMLSpanElement,
  lightboxMeta: document.getElementById('lightbox-meta') as HTMLSpanElement,
  lightboxZoomOutBtn: document.getElementById('lightbox-zoom-out-btn') as HTMLButtonElement,
  lightboxZoomResetBtn: document.getElementById('lightbox-zoom-reset-btn') as HTMLButtonElement,
  lightboxZoomInBtn: document.getElementById('lightbox-zoom-in-btn') as HTMLButtonElement,
  lightboxZoomActualBtn: document.getElementById('lightbox-zoom-actual-btn') as HTMLButtonElement,
  lightboxBgToggleBtn: document.getElementById('lightbox-bg-toggle-btn') as HTMLButtonElement,
  lightboxCopyBtn: document.getElementById('lightbox-copy-btn') as HTMLButtonElement,
  lightboxCloseBtn: document.getElementById('lightbox-close-btn') as HTMLButtonElement,
  lightboxViewport: document.getElementById('lightbox-viewport') as HTMLDivElement,
  lightboxPrevBtn: document.getElementById('lightbox-prev-btn') as HTMLButtonElement,
  lightboxNextBtn: document.getElementById('lightbox-next-btn') as HTMLButtonElement,
  lightboxImg: document.getElementById('lightbox-img') as HTMLImageElement,
  lightboxFallback: document.getElementById('lightbox-fallback') as HTMLDivElement,
  lightboxFooter: document.getElementById('lightbox-footer') as HTMLDivElement,
};

if (!isMac) {
  els.capsuleQuoteKbd.textContent = 'Ctrl+L';
  els.ctxCopyKbd.textContent = 'Ctrl+C';
  els.lightboxCopyBtn.title = '复制图片到剪贴板 (Ctrl+C)';
  els.lightboxFooter.textContent = '滚轮缩放 · 双击放大 · 拖拽平移 · ←/→ 切图 · Ctrl+C 复制 · Esc 关闭';
  els.findToggleBtn.title = '在当前页面查找 (快捷键 / 或 Ctrl+F)';
  els.findPrevBtn.title = '上一个 (Shift+Enter / Shift+Ctrl+G)';
  els.findNextBtn.title = '下一个 (Enter / Ctrl+G)';
}

const KIND_LABELS: Record<AnnotationItem['kind'], string> = {
  selection: '划词',
  element: '元素',
  source: '源码',
};

const appState = {
  previewOrigin: '',
  files: [] as HtmlFileRecord[],
  roots: [] as string[],
  persistedState: {
    recentRoots: [],
    recentFiles: [],
    openTabs: [],
    activeTab: '',
    lastFile: '',
    autoReload: true,
    viewportMode: 'fill' as ViewportMode,
    fitScale: true,
    findBarPos: null,
  } as PersistedState,
  currentFile: null as HtmlFileRecord | null,
  currentPreviewUrl: '',
  currentFingerprint: '',
  viewMode: 'web' as TabViewMode,
  pendingScrollRestore: null as { x: number; y: number } | null,
  searchQuery: '',
  pickMode: false,
  contextMenuTargetId: '',
  tabContextMenuPath: '',
  annotationDrawerScope: 'current' as 'current' | 'all',
  pendingReloadAfterCompose: false,
  hasReceivedInitialResult: false,
  surfaceMode: 'aux_pane' as 'aux_pane' | 'file_viewer',
  fileViewerMeta: null as {
    name: string;
    resourceUri: string;
    inlineHtml: string;
    resolvedPath: string;
  } | null,
  hostCapabilities: undefined as McpUiHostCapabilities | undefined,
  annotations: {
    items: [] as AnnotationItem[],
    draft: null as AnnotationDraft | AnnotationItem | null,
    editingId: '',
    composerOpen: false,
    pendingSelection: null as PendingSelectionState | null,
  },
};

const pendingScrollWaiters = new Map<string, (pos: { x: number; y: number }) => void>();

const lightboxState = {
  open: false,
  targetId: '',
  index: 0,
  total: 0,
  title: '',
  naturalWidth: 0,
  naturalHeight: 0,
  previewSrc: '',
  sitePath: '',
  dataBase64: '',
  externalUrl: '',
  triedFallback: false,
  fitScale: 1,
  scale: 1,
  tx: 0,
  ty: 0,
  lightCanvas: true,
  dragging: false,
  movedDuringDrag: false,
  dragStartX: 0,
  dragStartY: 0,
  dragOriginTx: 0,
  dragOriginTy: 0,
};

const tabStore = new TabStore<HTMLIFrameElement>();
let persistTabsTimer = 0;

// 避免在前端 bundle 重复引入整包 zod，按 ZodType 协议提供零开销透传 schema
const ToggleAuxPaneResultSchema = {
  parse: (value: unknown) => value,
  safeParse: (value: unknown) => ({ success: true as const, data: value }),
  '~standard': {
    version: 1 as const,
    vendor: 'lhp',
    validate: (value: unknown) => ({ value }),
  },
};

function pathToFileUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  const encoded = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return normalized.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

async function openInHostFileTab(absPath: string): Promise<boolean> {
  if (!absPath) {
    setStatus('请先打开一个本地 HTML 文件', 'error');
    return false;
  }
  const fileName = absPath.split('/').pop() || absPath;
  try {
    const res = (await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: pathToFileUri(absPath) },
      },
      ToggleAuxPaneResultSchema
    )) as { isError?: boolean } | null | undefined;
    if (!res || !res.isError) {
      setStatus(`已在 Antigravity 独立标签页打开：${fileName}`, 'ok');
      return true;
    }
  } catch {
    // 宿主不支持或拒绝该扩展方法时给出友好提示
  }
  setStatus('当前宿主视图不支持拆出独立标签页，可直接使用应用内标签栏切换', 'error');
  return false;
}

function getActiveIframe(): HTMLIFrameElement | null {
  if (appState.surfaceMode === 'file_viewer') {
    return els.iframe;
  }
  return tabStore.getActive()?.iframeEl ?? null;
}

function isKnownIframeSource(source: MessageEventSource | null): boolean {
  if (!source) return false;
  if (appState.surfaceMode === 'file_viewer') {
    return els.iframe.contentWindow === source;
  }
  for (const tab of tabStore.list()) {
    if (tab.iframeEl && tab.iframeEl.contentWindow === source) {
      return true;
    }
  }
  return false;
}

function hideTabContextMenu(): void {
  appState.tabContextMenuPath = '';
  els.tabContextMenu.classList.add('hidden');
}

function schedulePersistTabs(): void {
  if (appState.surfaceMode !== 'aux_pane') return;
  if (persistTabsTimer) {
    clearTimeout(persistTabsTimer);
  }
  persistTabsTimer = window.setTimeout(() => {
    persistTabsTimer = 0;
    const snapshot = tabStore.serializeState();
    appState.persistedState.openTabs = snapshot.openTabs;
    appState.persistedState.activeTab = snapshot.activeTab;
    void callAppTool('app_update_state', {
      openTabs: snapshot.openTabs,
      activeTab: snapshot.activeTab,
    }).catch(() => {
      // 忽略状态写入失败
    });
  }, 200);
}

const app = new App({ name: 'Local HTML Preview', version: '2.5.0' }, {});

const FIND_BAR_POS_STORAGE_KEY = 'lhp:find-bar-pos:v1';

function isValidFindBarPos(val: unknown): val is FindBarPosition {
  if (!val || typeof val !== 'object') return false;
  const obj = val as Partial<FindBarPosition>;
  return (
    typeof obj.right === 'number' &&
    Number.isFinite(obj.right) &&
    obj.right >= 0 &&
    typeof obj.top === 'number' &&
    Number.isFinite(obj.top) &&
    obj.top >= 0
  );
}

function readLocalFindBarPos(): FindBarPosition | null {
  try {
    const raw = window.localStorage.getItem(FIND_BAR_POS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return isValidFindBarPos(parsed)
      ? { right: Math.round(parsed.right), top: Math.round(parsed.top) }
      : null;
  } catch {
    return null;
  }
}

function writeLocalFindBarPos(pos: FindBarPosition | null): void {
  try {
    if (pos) {
      window.localStorage.setItem(FIND_BAR_POS_STORAGE_KEY, JSON.stringify(pos));
    } else {
      window.localStorage.removeItem(FIND_BAR_POS_STORAGE_KEY);
    }
  } catch {
    // 忽略本地存储不可用异常
  }
}

const findState = {
  open: false,
  query: '',
  matchCase: false,
  useRegex: false,
  total: 0,
  current: 0,
  invalidRegex: false,
  composing: false,
  debounceTimer: 0,
  preserveScrollOnNextLoad: false,
  customPos: readLocalFindBarPos() as FindBarPosition | null,
  dragging: false,
  dragPointerId: -1,
  dragStartX: 0,
  dragStartY: 0,
  dragOriginRight: 12,
  dragOriginTop: 10,
  movedDuringDrag: false,
};

const sourceViewer = new SourceViewer({
  parent: els.sourceEditorHost,
  theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
  wordWrap: true,
  onSelectionChange: (payload) => {
    if (appState.viewMode !== 'source' || !appState.currentFile) return;
    showSelectionCapsule({
      isIframeCoord: false,
      rect: payload.rect,
      draft: payload.draft,
    });
  },
  onSelectionClear: () => {
    if (appState.viewMode === 'source') {
      hideSelectionCapsule();
    }
  },
  onCommentTrigger: (payload) => {
    if (appState.viewMode !== 'source' || !appState.currentFile) return;
    openAnnotationPopover(payload.draft, payload.rect, false);
  },
  onShortcut: (action, payload) => {
    if (appState.viewMode !== 'source' || !appState.currentFile) return;
    if (action === 'comment') {
      openAnnotationPopover(payload.draft, payload.rect, false);
    } else {
      void triggerQuoteAction(payload.draft);
    }
  },
});

function setStatus(text: string, tone: '' | 'error' | 'ok' = ''): void {
  els.statusChip.textContent = text;
  els.statusChip.className = `status-chip${tone ? ' ' + tone : ''}`;
}

function applyHostContext(ctx: McpUiHostContext | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    sourceViewer.setTheme(ctx.theme === 'dark' ? 'dark' : 'light');
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function extractTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => (block && typeof block === 'object' && 'text' in block ? String((block as { text: unknown }).text) : ''))
    .filter(Boolean)
    .join('\n');
}

async function callAppTool<T = ToolPayload>(name: string, args: Record<string, unknown> = {}): Promise<T> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const errMsg = extractTextFromContent(res.content) || `工具调用失败: ${name}`;
    throw new Error(errMsg);
  }
  return (res.structuredContent ?? {}) as T;
}

function truncateText(raw: string, maxLen: number): string {
  const s = String(raw || '').trim();
  if (!maxLen || s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function buildIframeSrc(previewUrl: string): string {
  if (!previewUrl || !appState.previewOrigin) return 'about:blank';
  const sep = previewUrl.includes('?') ? '&' : '?';
  return `${appState.previewOrigin}${previewUrl}${sep}_t=${Date.now()}`;
}

function buildAnnotationSelection(draft: AnnotationDraft): string {
  if (draft.kind === 'source') {
    const rangeLabel =
      draft.startLine === draft.endLine ? `L${draft.startLine}` : `L${draft.startLine}-L${draft.endLine}`;
    return `[源码 ${rangeLabel}]\n${truncateText(draft.quote, 300)}`;
  }
  if (draft.kind === 'element') {
    const headPart = `<${draft.tagName || 'element'}> (${draft.size || ''})`;
    const summary = draft.quote ? ` — "${truncateText(draft.quote, 120)}"` : '';
    const lines = [`[元素] ${headPart}${summary}`];
    if (draft.selector) lines.push(`[选择器] ${draft.selector}`);
    if (draft.heading) lines.push(`[章节: ${draft.heading}]`);
    return lines.join('\n');
  }
  const lines = [`"${truncateText(draft.quote, 240)}"`];
  if (draft.heading) lines.push(`[章节: ${draft.heading}]`);
  if (draft.selector) lines.push(`[位置: ${draft.selector}]`);
  return lines.join('\n');
}

function formatPillLabel(item: AnnotationItem, index: number): string {
  const fileName = item.filePath.split('/').pop() || item.pageTitle || 'HTML';
  const modeTag = item.mode === 'quote' ? '引用' : '批注';
  const summary =
    item.mode === 'comment'
      ? truncateText(item.comment, 24)
      : item.kind === 'source'
        ? `L${item.startLine}-L${item.endLine}`
        : truncateText(item.quote || item.selector || item.tagName, 24);
  return summary ? `${modeTag} #${index} · ${fileName} · ${summary}` : `${modeTag} #${index} · ${fileName}`;
}

function formatContextBlockForModel(item: AnnotationItem, index: number): string {
  const kindLabel = KIND_LABELS[item.kind] || '标注';
  const header = item.mode === 'quote' ? `[HTML 引用 #${index} · ${kindLabel}]` : `[HTML 批注 #${index} · ${kindLabel}]`;
  const lines = [
    header,
    `文件: ${item.filePath}`,
    `页面标题: ${item.pageTitle}`,
    `目标位置:\n${item.selection}`,
  ];
  if (item.mode === 'comment' && item.comment) {
    lines.push(`批注意见: ${item.comment}`);
  }
  return lines.join('\n');
}

function formatAnnotationsMarkdown(items: AnnotationItem[]): string {
  return items
    .map((it, idx) => {
      const title = it.mode === 'quote' ? `引用 #${idx + 1}` : `批注 #${idx + 1}`;
      const lines = [
        `### ${title} (${it.pageTitle})`,
        `- 文件: \`${it.filePath}\``,
        `- 目标:\n\`\`\`\n${it.selection}\n\`\`\``,
      ];
      if (it.mode === 'comment' && it.comment) {
        lines.push(`- 意见: ${it.comment}`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

async function syncContextPillsToHost(): Promise<void> {
  if (!appState.hostCapabilities?.updateModelContext) {
    return;
  }
  const content = appState.annotations.items.map((item, idx) => ({
    type: 'text' as const,
    text: formatContextBlockForModel(item, idx + 1),
    _meta: {
      'com.google.antigravity/ui': {
        label: formatPillLabel(item, idx + 1),
      },
    },
  }));
  try {
    await app.updateModelContext({ content });
  } catch (err) {
    console.error('[local-html-preview] updateModelContext 同步失败:', err);
    setStatus(`同步批注到输入框失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
}

function postToPreviewIframe(
  type: string,
  payload: Record<string, unknown> = {},
  targetIframe?: HTMLIFrameElement | null
): void {
  try {
    const iframe = targetIframe === undefined ? getActiveIframe() : targetIframe;
    const win = iframe?.contentWindow;
    if (!win) return;
    const targetOrigin = appState.previewOrigin || '*';
    win.postMessage({ type, payload }, targetOrigin);
  } catch {
    // 忽略 iframe 尚未就绪时的发送异常
  }
}

async function captureIframeScrollAsync(
  targetIframe?: HTMLIFrameElement | null
): Promise<{ x: number; y: number } | null> {
  const iframe = targetIframe === undefined ? getActiveIframe() : targetIframe;
  if (!iframe?.contentWindow) return null;
  if (targetIframe === undefined && appState.viewMode !== 'web') return null;
  const requestId = `scr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingScrollWaiters.delete(requestId);
      resolve(null);
    }, 120);
    pendingScrollWaiters.set(requestId, (pos) => {
      clearTimeout(timer);
      resolve(pos);
    });
    postToPreviewIframe('lhp:get-scroll', { requestId }, iframe);
  });
}

function syncAnnotationsToViews(): void {
  const currentPath = appState.currentFile?.path || '';
  const scoped = currentPath
    ? appState.annotations.items.filter((it) => it.filePath === currentPath)
    : [];
  const payloadItems = scoped.map((it, idx) => ({
    id: it.id,
    index: idx + 1,
    kind: it.kind,
    selector: it.selector || '',
    quote: it.quote || '',
    comment: it.comment || it.selection || '',
  }));
  postToPreviewIframe('lhp:sync-annotations', { items: payloadItems });

  const sourceRanges = scoped
    .filter((it) => it.kind === 'source' && it.startLine > 0)
    .map((it) => ({
      startLine: it.startLine,
      endLine: it.endLine || it.startLine,
    }));
  sourceViewer.syncAnnotations(sourceRanges);
}

function computeOverlayPosition(
  anchorRect: AnchorRect,
  isIframeCoord: boolean,
  overlayWidth: number,
  overlayHeight: number
): { left: number; top: number } {
  const activeIframe = isIframeCoord ? getActiveIframe() : null;
  const ir = activeIframe ? activeIframe.getBoundingClientRect() : null;
  const scale =
    activeIframe && ir && activeIframe.offsetWidth > 0 ? ir.width / activeIframe.offsetWidth : 1;
  const baseLeft = isIframeCoord && ir ? ir.left + anchorRect.left * scale : anchorRect.left;
  const baseTop = isIframeCoord && ir ? ir.top + anchorRect.top * scale : anchorRect.top;
  const baseBottom = isIframeCoord && ir ? ir.top + anchorRect.bottom * scale : anchorRect.bottom;

  const margin = 10;
  const maxLeft = Math.max(margin, window.innerWidth - overlayWidth - margin);
  const left = Math.min(maxLeft, Math.max(margin, baseLeft));

  let top = baseBottom + 8;
  if (top + overlayHeight + margin > window.innerHeight) {
    const aboveTop = baseTop - overlayHeight - 8;
    if (aboveTop >= margin) {
      top = aboveTop;
    } else {
      top = Math.max(margin, window.innerHeight - overlayHeight - margin);
    }
  }
  return { left: Math.round(left), top: Math.round(top) };
}

function hideSelectionCapsule(): void {
  appState.annotations.pendingSelection = null;
  els.selectionCapsule.classList.add('hidden');
}

function hideImageContextMenu(): void {
  appState.contextMenuTargetId = '';
  els.imageContextMenu.classList.add('hidden');
}

function updateFindBarUi(): void {
  const hasQuery = findState.query.length > 0;
  const noMatch = hasQuery && !findState.invalidRegex && findState.total === 0;
  if (findState.invalidRegex) {
    els.findCount.textContent = '正则无效';
  } else {
    els.findCount.textContent = `${findState.current} / ${findState.total}`;
  }
  els.findCount.classList.toggle('no-match', noMatch || findState.invalidRegex);
  els.findInput.classList.toggle('no-match', noMatch || findState.invalidRegex);
  els.findCaseBtn.classList.toggle('active', findState.matchCase);
  els.findCaseBtn.setAttribute('aria-pressed', String(findState.matchCase));
  els.findRegexBtn.classList.toggle('active', findState.useRegex);
  els.findRegexBtn.setAttribute('aria-pressed', String(findState.useRegex));
  const navDisabled = findState.total === 0;
  els.findPrevBtn.disabled = navDisabled;
  els.findNextBtn.disabled = navDisabled;
  els.findToggleBtn.classList.toggle('active', appState.viewMode === 'web' && findState.open);
}

function dispatchWebFindQuery(opts: { preferIndex?: number; scroll?: boolean } = {}): void {
  if (findState.debounceTimer) {
    clearTimeout(findState.debounceTimer);
    findState.debounceTimer = 0;
  }
  if (!findState.query) {
    findState.total = 0;
    findState.current = 0;
    findState.invalidRegex = false;
    updateFindBarUi();
    postToPreviewIframe('lhp:find-clear');
    return;
  }
  postToPreviewIframe('lhp:find-query', {
    query: findState.query,
    matchCase: findState.matchCase,
    useRegex: findState.useRegex,
    preferIndex: typeof opts.preferIndex === 'number' ? opts.preferIndex : 0,
    scroll: opts.scroll !== false,
  });
}

function scheduleWebFindQuery(): void {
  if (findState.debounceTimer) {
    clearTimeout(findState.debounceTimer);
  }
  findState.debounceTimer = window.setTimeout(() => {
    findState.debounceTimer = 0;
    dispatchWebFindQuery({ preferIndex: 0, scroll: true });
  }, 60);
}

function syncFindBarPosFromState(state: PersistedState | undefined): void {
  if (!state) return;
  if (isValidFindBarPos(state.findBarPos)) {
    const normalized = { right: Math.round(state.findBarPos.right), top: Math.round(state.findBarPos.top) };
    findState.customPos = normalized;
    writeLocalFindBarPos(normalized);
  } else if (!findState.customPos) {
    findState.customPos = readLocalFindBarPos();
  }
}

function applyFindBarPosition(pos: FindBarPosition | null = null): FindBarPosition | null {
  if (!findState.open) return null;
  const stage = els.findBar.parentElement;
  if (!stage) return null;
  const stageRect = stage.getBoundingClientRect();
  const barW = els.findBar.offsetWidth || 380;
  const barH = els.findBar.offsetHeight || 36;
  const raw = pos ?? findState.customPos ?? { right: 12, top: 10 };
  const margin = 10;
  const maxRight = Math.max(margin, stageRect.width - barW - margin);
  const maxTop = Math.max(margin, stageRect.height - barH - margin);
  const right = Math.round(Math.min(maxRight, Math.max(margin, raw.right)));
  const top = Math.round(Math.min(maxTop, Math.max(margin, raw.top)));
  els.findBar.style.left = 'auto';
  els.findBar.style.right = `${right}px`;
  els.findBar.style.top = `${top}px`;
  return { right, top };
}

function positionFindBar(): void {
  applyFindBarPosition(null);
}

function persistFindBarPos(pos: FindBarPosition | null): void {
  const normalized = pos ? { right: Math.round(pos.right), top: Math.round(pos.top) } : null;
  findState.customPos = normalized;
  appState.persistedState.findBarPos = normalized;
  writeLocalFindBarPos(normalized);
  void callAppTool('app_update_state', { findBarPos: normalized }).catch(() => {
    // 忽略状态写入失败
  });
}

function openWebFindBar(initialSelection?: string): void {
  findState.open = true;
  els.findBar.classList.remove('hidden');
  if (typeof initialSelection === 'string' && initialSelection.trim()) {
    findState.query = initialSelection.trim();
    els.findInput.value = findState.query;
  } else {
    els.findInput.value = findState.query;
  }
  updateFindBarUi();
  positionFindBar();
  els.findInput.focus();
  els.findInput.select();
  if (findState.query) {
    dispatchWebFindQuery({ preferIndex: 0, scroll: true });
  }
}

function closeWebFindBar(): void {
  if (findState.debounceTimer) {
    clearTimeout(findState.debounceTimer);
    findState.debounceTimer = 0;
  }
  findState.open = false;
  findState.total = 0;
  findState.current = 0;
  findState.invalidRegex = false;
  els.findBar.classList.add('hidden');
  updateFindBarUi();
  postToPreviewIframe('lhp:find-clear');
}

function stepWebFind(delta: -1 | 1): void {
  if (!findState.query) {
    openWebFindBar();
    return;
  }
  if (!findState.open) {
    findState.open = true;
    els.findBar.classList.remove('hidden');
    els.findInput.value = findState.query;
    updateFindBarUi();
    positionFindBar();
  }
  if (findState.total === 0) {
    dispatchWebFindQuery({ preferIndex: 0, scroll: true });
    return;
  }
  postToPreviewIframe('lhp:find-step', { delta });
}

function getPendingShortSelection(): string {
  const raw = appState.annotations.pendingSelection?.draft.quote || '';
  if (!raw || raw.includes('\n')) return '';
  const trimmed = raw.trim();
  return trimmed && trimmed.length <= 120 ? trimmed : '';
}

function openFindForCurrentMode(initialSelection?: string): void {
  if (!appState.currentFile) {
    setStatus('请先打开一个本地 HTML 文件', 'error');
    return;
  }
  if (appState.viewMode === 'source') {
    sourceViewer.openSearch();
    return;
  }
  openWebFindBar(initialSelection);
}

function flushPendingAutoReload(): void {
  if (
    !appState.annotations.composerOpen &&
    !lightboxState.open &&
    appState.pendingReloadAfterCompose &&
    appState.currentFile?.path
  ) {
    appState.pendingReloadAfterCompose = false;
    void openHtmlFile(appState.currentFile.path, true);
  }
}

function updateLightboxMetaText(): void {
  const parts: string[] = [];
  if (lightboxState.naturalWidth > 0 && lightboxState.naturalHeight > 0) {
    parts.push(`${Math.round(lightboxState.naturalWidth)}×${Math.round(lightboxState.naturalHeight)}`);
  }
  if (lightboxState.total > 1) {
    parts.push(`${lightboxState.index + 1} / ${lightboxState.total}`);
  }
  els.lightboxMeta.textContent = parts.join(' · ');
  els.lightboxMeta.classList.toggle('hidden', parts.length === 0);
}

function updateLightboxTransform(animate = false): void {
  els.lightboxImg.classList.toggle('animated', animate);
  els.lightboxImg.style.transform = `translate3d(${lightboxState.tx.toFixed(1)}px, ${lightboxState.ty.toFixed(1)}px, 0) scale(${lightboxState.scale.toFixed(4)})`;

  const isFit = Math.abs(lightboxState.scale - lightboxState.fitScale) < 0.01 && Math.abs(lightboxState.tx) < 1 && Math.abs(lightboxState.ty) < 1;
  els.lightboxZoomResetBtn.textContent = isFit ? '适应' : `${Math.round(lightboxState.scale * 100)}%`;
  els.lightboxZoomActualBtn.classList.toggle('active', Math.abs(lightboxState.scale - 1) < 0.01);

  const vw = Math.max(1, els.lightboxViewport.clientWidth - 24);
  const vh = Math.max(1, els.lightboxViewport.clientHeight - 24);
  const dispW = (lightboxState.naturalWidth || els.lightboxImg.naturalWidth || 0) * lightboxState.scale;
  const dispH = (lightboxState.naturalHeight || els.lightboxImg.naturalHeight || 0) * lightboxState.scale;
  const canPan = dispW > vw || dispH > vh;
  if (lightboxState.dragging) {
    els.lightboxImg.style.cursor = 'grabbing';
  } else if (canPan) {
    els.lightboxImg.style.cursor = 'grab';
  } else {
    els.lightboxImg.style.cursor = 'zoom-in';
  }
}

function computeLightboxFitScale(): number {
  const nw = lightboxState.naturalWidth || els.lightboxImg.naturalWidth || 1;
  const nh = lightboxState.naturalHeight || els.lightboxImg.naturalHeight || 1;
  const vw = Math.max(120, els.lightboxViewport.clientWidth - 48);
  const vh = Math.max(120, els.lightboxViewport.clientHeight - 48);
  return Math.max(0.05, Math.min(1, vw / nw, vh / nh));
}

function resetLightboxToFit(animate = true): void {
  lightboxState.fitScale = computeLightboxFitScale();
  lightboxState.scale = lightboxState.fitScale;
  lightboxState.tx = 0;
  lightboxState.ty = 0;
  updateLightboxTransform(animate);
}

function zoomLightboxTo(nextScale: number, anchorClientX?: number, anchorClientY?: number, animate = false): void {
  const minScale = Math.min(0.25, lightboxState.fitScale * 0.5);
  const maxScale = Math.max(8, lightboxState.fitScale * 8);
  const clamped = Math.max(minScale, Math.min(maxScale, nextScale));
  const prevScale = lightboxState.scale || 1;

  if (typeof anchorClientX === 'number' && typeof anchorClientY === 'number') {
    const rect = els.lightboxViewport.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = anchorClientX - cx;
    const dy = anchorClientY - cy;
    const ratio = clamped / prevScale;
    lightboxState.tx = dx - (dx - lightboxState.tx) * ratio;
    lightboxState.ty = dy - (dy - lightboxState.ty) * ratio;
  }

  lightboxState.scale = clamped;
  updateLightboxTransform(animate);
}

function toggleLightboxActualSize(): void {
  if (Math.abs(lightboxState.scale - 1) < 0.01) {
    resetLightboxToFit(true);
    return;
  }
  lightboxState.tx = 0;
  lightboxState.ty = 0;
  lightboxState.scale = 1;
  updateLightboxTransform(true);
}

function toggleLightboxBg(): void {
  lightboxState.lightCanvas = !lightboxState.lightCanvas;
  els.lightboxImg.classList.toggle('light-canvas', lightboxState.lightCanvas);
  els.lightboxBgToggleBtn.classList.toggle('active', lightboxState.lightCanvas);
  els.lightboxBgToggleBtn.textContent = lightboxState.lightCanvas ? '白底' : '棋盘底';
}

function closeImageLightbox(): void {
  if (!lightboxState.open) return;
  lightboxState.open = false;
  lightboxState.dragging = false;
  lightboxState.targetId = '';
  lightboxState.previewSrc = '';
  lightboxState.sitePath = '';
  lightboxState.dataBase64 = '';
  lightboxState.externalUrl = '';
  els.imageLightbox.classList.add('hidden');
  els.lightboxImg.removeAttribute('src');
  els.lightboxFallback.classList.add('hidden');
  flushPendingAutoReload();
}

function navigateLightbox(delta: number): void {
  if (!lightboxState.open || lightboxState.total <= 1) return;
  const nextIndex = (lightboxState.index + delta + lightboxState.total) % lightboxState.total;
  postToPreviewIframe('lhp:lightbox-navigate', { index: nextIndex });
}

function openImageLightbox(payload: Record<string, unknown>): void {
  hideImageContextMenu();
  hideSelectionCapsule();

  const targetId = typeof payload.targetId === 'string' ? payload.targetId : '';
  const index = typeof payload.index === 'number' && Number.isFinite(payload.index) ? payload.index : 0;
  const total = typeof payload.total === 'number' && Number.isFinite(payload.total) ? payload.total : 1;
  const title = typeof payload.title === 'string' && payload.title ? payload.title : '图片预览';
  const naturalWidth = typeof payload.naturalWidth === 'number' && Number.isFinite(payload.naturalWidth) ? payload.naturalWidth : 0;
  const naturalHeight = typeof payload.naturalHeight === 'number' && Number.isFinite(payload.naturalHeight) ? payload.naturalHeight : 0;
  const previewSrc = typeof payload.previewSrc === 'string' ? payload.previewSrc : '';
  const sitePath = typeof payload.sitePath === 'string' ? payload.sitePath : '';
  const dataBase64 = typeof payload.dataBase64 === 'string' ? payload.dataBase64 : '';
  const externalUrl = typeof payload.externalUrl === 'string' ? payload.externalUrl : '';
  const errorMsg = typeof payload.error === 'string' ? payload.error : '';

  const isSameTargetRetry = lightboxState.open && lightboxState.targetId === targetId && Boolean(dataBase64);
  lightboxState.open = true;
  lightboxState.targetId = targetId;
  lightboxState.index = index;
  lightboxState.total = total;
  lightboxState.title = title;
  lightboxState.naturalWidth = naturalWidth;
  lightboxState.naturalHeight = naturalHeight;
  lightboxState.previewSrc = previewSrc;
  lightboxState.sitePath = sitePath;
  lightboxState.dataBase64 = dataBase64;
  lightboxState.externalUrl = externalUrl;
  if (!isSameTargetRetry) {
    lightboxState.triedFallback = false;
  }

  els.lightboxTitle.textContent = title;
  els.lightboxTitle.title = title;
  updateLightboxMetaText();

  const showNav = total > 1;
  els.lightboxPrevBtn.classList.toggle('hidden', !showNav);
  els.lightboxNextBtn.classList.toggle('hidden', !showNav);

  els.imageLightbox.classList.remove('hidden');

  if (errorMsg || !previewSrc) {
    els.lightboxImg.classList.add('hidden');
    els.lightboxFallback.textContent = errorMsg || '无法预览该图片资源';
    els.lightboxFallback.classList.remove('hidden');
    return;
  }

  els.lightboxFallback.classList.add('hidden');
  els.lightboxImg.classList.remove('hidden');
  els.lightboxImg.alt = title;
  els.lightboxImg.src = previewSrc;
  if (els.lightboxImg.complete && els.lightboxImg.naturalWidth > 0) {
    lightboxState.naturalWidth = els.lightboxImg.naturalWidth;
    lightboxState.naturalHeight = els.lightboxImg.naturalHeight;
    updateLightboxMetaText();
    resetLightboxToFit(false);
  } else {
    lightboxState.fitScale = 1;
    lightboxState.scale = 1;
    lightboxState.tx = 0;
    lightboxState.ty = 0;
    updateLightboxTransform(false);
  }
}

async function copyCurrentLightboxImage(): Promise<void> {
  if (!lightboxState.open) return;
  if (lightboxState.sitePath || lightboxState.dataBase64) {
    await handleCopyImageRequest({
      sitePath: lightboxState.sitePath || undefined,
      dataBase64: lightboxState.dataBase64 || undefined,
    });
    return;
  }
  if (lightboxState.externalUrl) {
    setStatus('该外链图片受跨域限制，请点击「浏览器打开」后复制', 'error');
    return;
  }
  setStatus('未获取到可复制的图片数据', 'error');
}

function showImageContextMenu(targetId: string, clientX: number, clientY: number): void {
  if (!targetId) return;
  appState.contextMenuTargetId = targetId;
  els.imageContextMenu.classList.remove('hidden');
  const menuW = els.imageContextMenu.offsetWidth || 160;
  const menuH = els.imageContextMenu.offsetHeight || 68;
  const pos = computeOverlayPosition(
    { left: clientX, top: clientY, bottom: clientY },
    true,
    menuW,
    menuH
  );
  els.imageContextMenu.style.left = `${pos.left}px`;
  els.imageContextMenu.style.top = `${pos.top}px`;
}

async function handleCopyImageRequest(payload: Record<string, unknown>): Promise<void> {
  const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
  const errorMsg = typeof payload.error === 'string' ? payload.error : '';
  if (errorMsg) {
    setStatus(errorMsg, 'error');
    if (requestId) {
      postToPreviewIframe('lhp:copy-image-result', { requestId, ok: false });
    }
    return;
  }

  const sitePath = typeof payload.sitePath === 'string' ? payload.sitePath : '';
  const dataBase64 = typeof payload.dataBase64 === 'string' ? payload.dataBase64 : '';
  if (!sitePath && !dataBase64) {
    setStatus('未获取到可复制的图片数据', 'error');
    if (requestId) {
      postToPreviewIframe('lhp:copy-image-result', { requestId, ok: false });
    }
    return;
  }

  try {
    setStatus('正在复制图片到剪贴板...');
    const res = await callAppTool<{ ok: boolean; bytes: number; mimeType: string }>('app_copy_image', {
      sitePath: sitePath || undefined,
      dataBase64: dataBase64 || undefined,
    });
    setStatus(`已复制图片到剪贴板 (${formatBytes(res.bytes)})`, 'ok');
    if (requestId) {
      postToPreviewIframe('lhp:copy-image-result', { requestId, ok: true });
    }
  } catch (err) {
    setStatus(`复制图片失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
    if (requestId) {
      postToPreviewIframe('lhp:copy-image-result', { requestId, ok: false });
    }
  }
}

function showSelectionCapsule(selPayload: PendingSelectionState): void {
  if (appState.annotations.composerOpen) return;
  appState.annotations.pendingSelection = selPayload;
  els.selectionCapsule.classList.remove('hidden');
  const capW = els.selectionCapsule.offsetWidth || 184;
  const capH = els.selectionCapsule.offsetHeight || 30;
  const pos = computeOverlayPosition(selPayload.rect, selPayload.isIframeCoord, capW, capH);
  els.selectionCapsule.style.left = `${pos.left}px`;
  els.selectionCapsule.style.top = `${pos.top}px`;
}

function setPickMode(enabled: boolean): void {
  const next = Boolean(enabled) && appState.viewMode === 'web' && Boolean(appState.currentFile);
  appState.pickMode = next;
  els.pickElementBtn.classList.toggle('active', next);
  if (next) {
    hideSelectionCapsule();
  }
  postToPreviewIframe('lhp:set-pick-mode', { enabled: next });
  if (next) {
    setStatus('元素标注模式：点击预览页任意元素添加批注或引用 (Esc 退出)');
  }
}

function toggleDrawer(forceOpen?: boolean): void {
  const nextOpen =
    typeof forceOpen === 'boolean' ? forceOpen : !els.fileDrawer.classList.contains('open');
  if (nextOpen && els.annotationDrawer.classList.contains('open')) {
    els.annotationDrawer.classList.remove('open');
    els.annotationsToggleBtn.classList.remove('active');
  }
  els.fileDrawer.classList.toggle('open', nextOpen);
  els.drawerBackdrop.classList.toggle('open', nextOpen || els.annotationDrawer.classList.contains('open'));
  els.drawerToggleBtn.classList.toggle('active', nextOpen);
  if (nextOpen) {
    setTimeout(() => els.drawerSearch.focus(), 30);
  }
}

function toggleAnnotationDrawer(forceOpen?: boolean): void {
  const nextOpen =
    typeof forceOpen === 'boolean' ? forceOpen : !els.annotationDrawer.classList.contains('open');
  if (nextOpen && els.fileDrawer.classList.contains('open')) {
    els.fileDrawer.classList.remove('open');
    els.drawerToggleBtn.classList.remove('active');
  }
  els.annotationDrawer.classList.toggle('open', nextOpen);
  els.drawerBackdrop.classList.toggle('open', nextOpen || els.fileDrawer.classList.contains('open'));
  els.annotationsToggleBtn.classList.toggle('active', nextOpen);
  if (nextOpen) {
    renderAnnotationDrawer();
  }
}

function updateAnnotationHostTip(): void {
  const hasItems = appState.annotations.items.length > 0;
  const canContext = Boolean(appState.hostCapabilities?.updateModelContext);
  const canMsg = Boolean(appState.hostCapabilities?.message);

  if (canContext) {
    els.annotationHostTip.textContent =
      '以上条目已作为待发送 pill 挂到 AGY 输入框上方，发送下一条消息时会自动附带；也可以点击下方按钮直接发送。';
  } else {
    els.annotationHostTip.textContent =
      '当前视图未启用上下文挂载能力，可复制 Markdown 手动发给 AGY。';
  }

  els.sendAnnotationsBtn.classList.toggle('hidden', !canMsg || !hasItems);
  els.copyAnnotationsMdBtn.classList.toggle('hidden', !hasItems);
  els.clearAnnotationsBtn.disabled = !hasItems;
}

function renderAnnotationDrawer(): void {
  const total = appState.annotations.items.length;
  els.annotationCountBadge.textContent = String(total);
  const currentPath = appState.currentFile?.path || '';
  const isCurrentScope = appState.annotationDrawerScope === 'current';
  els.annScopeCurrentBtn.classList.toggle('active', isCurrentScope);
  els.annScopeAllBtn.classList.toggle('active', !isCurrentScope);

  const visibleItems =
    isCurrentScope && currentPath
      ? appState.annotations.items.filter((it) => it.filePath === currentPath)
      : appState.annotations.items;
  els.annScopeCount.textContent = `${visibleItems.length} 条`;

  updateAnnotationHostTip();
  els.annotationList.innerHTML = '';

  if (visibleItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'group-title';
    empty.textContent = isCurrentScope
      ? '当前文件暂无待发送批注/引用。划选文字按 C（Comment）或 ⌘L（Quote），或点击「标注元素」添加。'
      : '暂无待发送批注或引用。';
    els.annotationList.appendChild(empty);
    return;
  }

  visibleItems.forEach((item) => {
    const globalIdx = appState.annotations.items.findIndex((it) => it.id === item.id) + 1;
    const card = document.createElement('div');
    card.className = `annotation-card${item.filePath === currentPath ? ' active-file' : ''}`;

    const head = document.createElement('div');
    head.className = 'annotation-card-head';

    const idxBadge = document.createElement('span');
    idxBadge.className = 'annotation-index';
    idxBadge.textContent = `#${globalIdx}`;

    const modeTag = document.createElement('span');
    modeTag.className = 'annotation-type-tag';
    modeTag.textContent = item.mode === 'quote' ? '引用' : '批注';

    const kindTag = document.createElement('span');
    kindTag.className = 'annotation-kind-tag';
    kindTag.textContent = KIND_LABELS[item.kind] || '标注';

    const fileLabel = document.createElement('span');
    fileLabel.className = 'annotation-file-name';
    fileLabel.textContent = item.filePath.split('/').pop() || item.pageTitle || '';
    fileLabel.title = item.filePath;

    head.appendChild(idxBadge);
    head.appendChild(modeTag);
    head.appendChild(kindTag);
    head.appendChild(fileLabel);

    const quoteEl = document.createElement('div');
    quoteEl.className = 'annotation-quote';
    quoteEl.textContent = item.selection || item.quote || '';

    card.appendChild(head);
    card.appendChild(quoteEl);

    if (item.comment) {
      const commentEl = document.createElement('div');
      commentEl.className = 'annotation-comment-text';
      commentEl.textContent = item.comment;
      card.appendChild(commentEl);
    }

    const actions = document.createElement('div');
    actions.className = 'annotation-card-actions';

    if (item.selector || item.kind === 'source') {
      const locateBtn = document.createElement('button');
      locateBtn.type = 'button';
      locateBtn.className = 'btn';
      locateBtn.textContent = '定位';
      locateBtn.addEventListener('click', async () => {
        if (item.filePath && item.filePath !== appState.currentFile?.path) {
          await openHtmlFile(item.filePath);
        }
        if (item.kind === 'source') {
          await setViewMode('source');
          sourceViewer.highlightLines(item.startLine, item.endLine);
          setStatus(`源码定位：L${item.startLine}-L${item.endLine}`);
          return;
        }
        if (appState.viewMode !== 'web') {
          await setViewMode('web');
        }
        setTimeout(() => {
          postToPreviewIframe('lhp:highlight-annotation', {
            id: item.id,
            selector: item.selector,
          });
        }, 80);
      });
      actions.appendChild(locateBtn);
    }

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn';
    editBtn.textContent = item.mode === 'quote' ? '加批注' : '编辑';
    editBtn.addEventListener('click', () => {
      openEditAnnotationPopover(item);
    });
    actions.appendChild(editBtn);

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn btn-danger-ghost';
    deleteBtn.textContent = '删除';
    deleteBtn.addEventListener('click', async () => {
      appState.annotations.items = appState.annotations.items.filter((it) => it.id !== item.id);
      renderAnnotationDrawer();
      syncAnnotationsToViews();
      await syncContextPillsToHost();
      setStatus('已从 AGY 待发送列表移除', 'ok');
    });
    actions.appendChild(deleteBtn);

    card.appendChild(actions);
    els.annotationList.appendChild(card);
  });
}

function openAnnotationPopover(draft: AnnotationDraft, anchorRect: AnchorRect | undefined, isIframeCoord: boolean): void {
  hideSelectionCapsule();
  appState.annotations.draft = draft;
  appState.annotations.editingId = '';
  appState.annotations.composerOpen = true;

  els.popoverTitle.textContent = '添加 AGY 批注';
  els.popoverSubmitBtn.textContent = '挂起到输入框';
  els.popoverQuoteBtn.classList.remove('hidden');
  els.popoverKindTag.textContent = KIND_LABELS[draft.kind] || '标注';
  els.popoverTargetMetaPath.textContent =
    draft.kind === 'source'
      ? `L${draft.startLine}-L${draft.endLine}`
      : draft.selector || draft.heading || appState.currentFile?.name || '';
  els.popoverTargetSnippet.textContent = buildAnnotationSelection(draft);
  els.annotationTextarea.value = '';

  els.annotationPopover.classList.remove('hidden');
  const popW = els.annotationPopover.offsetWidth || 370;
  const popH = els.annotationPopover.offsetHeight || 260;
  const pos = computeOverlayPosition(
    anchorRect || { left: 24, top: 72, bottom: 72 },
    Boolean(isIframeCoord),
    popW,
    popH
  );
  els.annotationPopover.style.left = `${pos.left}px`;
  els.annotationPopover.style.top = `${pos.top}px`;
  setTimeout(() => els.annotationTextarea.focus(), 20);
}

function openEditAnnotationPopover(item: AnnotationItem): void {
  hideSelectionCapsule();
  const index = appState.annotations.items.findIndex((it) => it.id === item.id) + 1;
  appState.annotations.draft = item;
  appState.annotations.editingId = item.id;
  appState.annotations.composerOpen = true;

  els.popoverTitle.textContent = item.mode === 'quote' ? `为引用 #${index || 1} 添加批注` : `编辑批注 #${index || 1}`;
  els.popoverSubmitBtn.textContent = '更新并同步';
  els.popoverQuoteBtn.classList.add('hidden');
  els.popoverKindTag.textContent = KIND_LABELS[item.kind] || '标注';
  els.popoverTargetMetaPath.textContent =
    item.kind === 'source' ? `L${item.startLine}-L${item.endLine}` : item.selector || item.heading || '';
  els.popoverTargetSnippet.textContent = item.selection || item.quote || '';
  els.annotationTextarea.value = item.comment || '';

  els.annotationPopover.classList.remove('hidden');
  const popW = els.annotationPopover.offsetWidth || 370;
  const popH = els.annotationPopover.offsetHeight || 260;
  els.annotationPopover.style.left = `${Math.max(10, Math.round((window.innerWidth - popW) / 2))}px`;
  els.annotationPopover.style.top = `${Math.max(60, Math.round((window.innerHeight - popH) / 2))}px`;
  setTimeout(() => els.annotationTextarea.focus(), 20);
}

function closeAnnotationPopover(): void {
  appState.annotations.composerOpen = false;
  appState.annotations.draft = null;
  appState.annotations.editingId = '';
  els.annotationPopover.classList.add('hidden');
  flushPendingAutoReload();
}

async function addDraftItem(draft: AnnotationDraft, mode: 'comment' | 'quote', comment = ''): Promise<void> {
  const filePath = appState.currentFile?.path || '';
  if (!filePath) return;
  const pageTitle = appState.currentFile?.title || appState.currentFile?.name || filePath;
  const selection = buildAnnotationSelection(draft);
  const item: AnnotationItem = {
    id: `lhp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    mode,
    filePath,
    pageTitle,
    kind: draft.kind,
    quote: draft.quote || '',
    selector: draft.selector || '',
    heading: draft.heading || '',
    tagName: draft.tagName || '',
    size: draft.size || '',
    startLine: draft.startLine || 0,
    endLine: draft.endLine || 0,
    selection,
    comment,
    createdAt: Date.now(),
  };

  appState.annotations.items.push(item);
  renderAnnotationDrawer();
  syncAnnotationsToViews();
  await syncContextPillsToHost();

  if (appState.hostCapabilities?.updateModelContext) {
    setStatus(
      mode === 'quote' ? '已作为 Quote pill 挂到 AGY 输入框上方' : '已作为批注 pill 挂到 AGY 输入框上方',
      'ok'
    );
  } else {
    setStatus('已记录（当前宿主不支持上下文挂载，请在「批注」抽屉复制）', 'ok');
  }
}

async function submitAnnotationPopover(): Promise<void> {
  const comment = els.annotationTextarea.value.trim();
  if (!comment) {
    els.annotationTextarea.focus();
    return;
  }
  const editingId = appState.annotations.editingId;
  if (editingId) {
    const target = appState.annotations.items.find((it) => it.id === editingId);
    if (target) {
      target.mode = 'comment';
      target.comment = comment;
    }
    closeAnnotationPopover();
    renderAnnotationDrawer();
    syncAnnotationsToViews();
    await syncContextPillsToHost();
    setStatus('已更新批注并同步到输入框', 'ok');
    return;
  }

  const draft = appState.annotations.draft as AnnotationDraft | null;
  if (!draft) {
    closeAnnotationPopover();
    return;
  }
  closeAnnotationPopover();
  await addDraftItem(draft, 'comment', comment);
}

async function triggerQuoteAction(draft: AnnotationDraft | null | undefined): Promise<void> {
  if (!draft || !appState.currentFile) return;
  hideSelectionCapsule();
  if (appState.annotations.composerOpen) {
    closeAnnotationPopover();
  }
  await addDraftItem(draft, 'quote', '');
}

function formatRelativeTime(mtimeMs: number): string {
  if (!mtimeMs) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderFileSelect(): void {
  const currentPath = appState.currentFile?.path || '';
  els.fileCountBadge.textContent = String(appState.files.length);

  if (appState.files.length === 0) {
    els.fileSelect.innerHTML = '<option value="">暂无 HTML 文件</option>';
    return;
  }

  const groups = new Map<string, HtmlFileRecord[]>();
  for (const f of appState.files) {
    const groupKey = `${f.root} · ${f.dirGroup}`;
    const list = groups.get(groupKey) ?? [];
    list.push(f);
    groups.set(groupKey, list);
  }

  const frag = document.createDocumentFragment();
  for (const [label, items] of groups.entries()) {
    const optgroup = document.createElement('optgroup');
    optgroup.label = label;
    for (const item of items) {
      const opt = document.createElement('option');
      opt.value = item.path;
      opt.textContent = `${item.title} (${item.name})`;
      if (item.path === currentPath) {
        opt.selected = true;
      }
      optgroup.appendChild(opt);
    }
    frag.appendChild(optgroup);
  }

  els.fileSelect.innerHTML = '';
  els.fileSelect.appendChild(frag);
}

function renderDrawer(): void {
  const recentRootSet = new Set(appState.persistedState.recentRoots || []);
  els.rootsBar.innerHTML = '';
  for (const root of appState.roots) {
    const chip = document.createElement('div');
    chip.className = 'root-chip';
    const text = document.createElement('span');
    text.textContent = root;
    text.title = root;
    chip.appendChild(text);

    if (recentRootSet.has(root)) {
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.textContent = '×';
      removeBtn.title = '移除记住的目录';
      removeBtn.addEventListener('click', async () => {
        try {
          const res = await callAppTool<ToolPayload>('app_update_state', { removeRoot: root });
          if (res.state) {
            appState.persistedState = res.state;
          }
          await runScan();
        } catch (err) {
          setStatus(err instanceof Error ? err.message : String(err), 'error');
        }
      });
      chip.appendChild(removeBtn);
    }
    els.rootsBar.appendChild(chip);
  }

  const q = appState.searchQuery.trim().toLowerCase();
  const filtered = q
    ? appState.files.filter(
        (f) =>
          f.title.toLowerCase().includes(q) ||
          f.name.toLowerCase().includes(q) ||
          f.relPath.toLowerCase().includes(q)
      )
    : appState.files;

  els.drawerList.innerHTML = '';
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'group-title';
    empty.textContent = q ? '没有匹配的 HTML 文件' : '尚未扫描到 HTML 文件';
    els.drawerList.appendChild(empty);
    return;
  }

  const grouped = new Map<string, HtmlFileRecord[]>();
  for (const f of filtered) {
    const key = f.dirGroup === '.' ? f.root : `${f.root} / ${f.dirGroup}`;
    const list = grouped.get(key) ?? [];
    list.push(f);
    grouped.set(key, list);
  }

  const currentPath = appState.currentFile?.path || '';
  for (const [groupName, items] of grouped.entries()) {
    const header = document.createElement('div');
    header.className = 'group-title';
    header.textContent = groupName;
    els.drawerList.appendChild(header);

    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-item';
      btn.title = item.path;

      const titleRow = document.createElement('div');
      titleRow.className = 'file-item-title-row';

      if (tabStore.has(item.path)) {
        const openDot = document.createElement('span');
        openDot.className = 'file-item-open-dot';
        openDot.title = '已在标签页中打开';
        titleRow.appendChild(openDot);
      }

      const titleEl = document.createElement('div');
      titleEl.className = 'file-item-title';
      titleEl.textContent = item.title;
      titleRow.appendChild(titleEl);

      const metaEl = document.createElement('div');
      metaEl.className = 'file-item-meta';

      const pathSpan = document.createElement('span');
      pathSpan.className = 'file-item-path';
      pathSpan.textContent = item.relPath;

      const timeSpan = document.createElement('span');
      timeSpan.textContent = formatRelativeTime(item.mtimeMs);

      metaEl.appendChild(pathSpan);
      metaEl.appendChild(timeSpan);
      btn.appendChild(titleRow);
      btn.appendChild(metaEl);

      btn.addEventListener('click', () => {
        toggleDrawer(false);
        void openHtmlFile(item.path);
      });

      const row = document.createElement('div');
      row.className = `file-item-row${item.path === currentPath ? ' active' : ''}`;
      row.appendChild(btn);

      const popoutBtn = document.createElement('button');
      popoutBtn.type = 'button';
      popoutBtn.className = 'file-item-popout';
      popoutBtn.textContent = '↗';
      popoutBtn.title = '在 Antigravity 独立标签页打开';
      popoutBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleDrawer(false);
        void openInHostFileTab(item.path);
      });
      row.appendChild(popoutBtn);

      els.drawerList.appendChild(row);
    }
  }
}

function applyIframeViewportStyle(
  iframe: HTMLIFrameElement,
  isFramed: boolean,
  targetW: number,
  innerH: number,
  scale: number
): void {
  if (!isFramed) {
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.transform = 'none';
    return;
  }
  iframe.style.width = `${targetW}px`;
  iframe.style.height = `${innerH}px`;
  iframe.style.transform = scale < 0.999 ? `scale(${scale.toFixed(4)})` : 'none';
}

function applyViewportLayout(): void {
  const mode = appState.persistedState.viewportMode || 'fill';
  const fitScale = Boolean(appState.persistedState.fitScale);

  for (const btn of els.viewportBtns) {
    btn.classList.toggle('active', btn.dataset.viewport === mode);
  }
  els.fitScaleCheckbox.checked = fitScale;
  els.fitScaleLabel.classList.toggle('on', fitScale);
  els.fitScaleLabel.classList.toggle('muted-toggle', mode === 'fill');
  els.fitScaleLabel.title =
    mode === 'fill'
      ? '仅在「桌面 1440」或「窄屏 390」模式下生效'
      : '视口大于侧边栏宽度时自动等比缩放以查看全貌';

  const isFramed = mode !== 'fill';
  els.previewScroll.classList.toggle('framed', isFramed);

  if (!isFramed) {
    els.frameBox.style.width = '100%';
    els.frameBox.style.height = '100%';
    if (appState.surfaceMode === 'file_viewer') {
      applyIframeViewportStyle(els.iframe, false, 0, 0, 1);
    } else {
      for (const tab of tabStore.list()) {
        if (tab.iframeEl) {
          applyIframeViewportStyle(tab.iframeEl, false, 0, 0, 1);
        }
      }
    }
    return;
  }

  const targetW = mode === 'desktop' ? 1440 : 390;
  const availW = Math.max(240, els.previewScroll.clientWidth - 28);
  const availH = Math.max(240, els.previewScroll.clientHeight - 28);

  let scale = 1;
  if (fitScale && availW < targetW) {
    scale = availW / targetW;
  }

  const boxW = Math.round(targetW * scale);
  const boxH = mode === 'mobile' ? Math.round(844 * scale) : availH;
  const innerH = Math.max(480, Math.round(boxH / scale));

  els.frameBox.style.width = `${boxW}px`;
  els.frameBox.style.height = `${boxH}px`;
  if (appState.surfaceMode === 'file_viewer') {
    applyIframeViewportStyle(els.iframe, true, targetW, innerH, scale);
  } else {
    for (const tab of tabStore.list()) {
      if (tab.iframeEl) {
        applyIframeViewportStyle(tab.iframeEl, true, targetW, innerH, scale);
      }
    }
  }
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

function extractTitleFromHtmlText(html: string, fallback: string): string {
  const m = html.slice(0, 8192).match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return fallback;
  const cleaned = m[1].replace(/\s+/g, ' ').trim();
  return cleaned || fallback;
}

function applySurfaceChrome(): void {
  const isFileViewer = appState.surfaceMode === 'file_viewer';
  const hasDiskPath = !isFileViewer || Boolean(appState.fileViewerMeta?.resolvedPath);
  els.toolbarBrowseRow.classList.toggle('hidden', isFileViewer);
  els.copyPathBtn.classList.toggle('hidden', !hasDiskPath);
  els.openExternalBtn.classList.toggle('hidden', !hasDiskPath);
  els.autoReloadLabel.classList.toggle('hidden', !hasDiskPath);
  els.openHostTabBtn.classList.toggle('hidden', isFileViewer || !appState.currentFile);
  els.tabBar.classList.toggle('hidden', isFileViewer || tabStore.size() === 0);
  els.iframe.classList.toggle('hidden', !isFileViewer);
}

interface ResolveFileResult {
  matched: boolean;
  previewOrigin?: string;
  file?: HtmlFileRecord | null;
  previewUrl?: string;
  fingerprint?: string;
  state?: PersistedState;
}

async function applyResolvedDiskFile(
  resolved: ResolveFileResult,
  statusText: string
): Promise<boolean> {
  if (!resolved.matched || !resolved.file || !resolved.previewUrl) {
    return false;
  }
  if (resolved.previewOrigin) appState.previewOrigin = resolved.previewOrigin;
  if (resolved.state) {
    appState.persistedState = resolved.state;
    syncFindBarPosFromState(resolved.state);
  }
  if (appState.fileViewerMeta) {
    appState.fileViewerMeta.resolvedPath = resolved.file.path;
  }
  appState.currentFile = resolved.file;
  appState.currentPreviewUrl = resolved.previewUrl;
  appState.currentFingerprint = resolved.fingerprint || '';
  applySurfaceChrome();

  els.emptyState.classList.add('hidden');
  els.iframe.src = buildIframeSrc(appState.currentPreviewUrl);
  renderAnnotationDrawer();
  applyViewportLayout();
  if (appState.viewMode === 'source') {
    await loadSourceForCurrentFile();
  }
  setStatus(statusText);
  return true;
}

async function loadFileViewerResource(
  name: string,
  resourceUri: string,
  preserveScroll = false
): Promise<void> {
  appState.surfaceMode = 'file_viewer';
  appState.fileViewerMeta = {
    name: name || 'preview.html',
    resourceUri,
    inlineHtml: '',
    resolvedPath: '',
  };
  applySurfaceChrome();
  hideSelectionCapsule();
  closeImageLightbox();

  if (!resourceUri) {
    els.emptyState.classList.remove('hidden');
    setStatus('缺少文件资源 URI', 'error');
    return;
  }

  const rawTail = resourceUri.split(/[?#]/)[0]?.split('/').pop() || '';
  let decodedTail = rawTail;
  try {
    decodedTail = decodeURIComponent(rawTail);
  } catch {
    decodedTail = rawTail;
  }
  const displayName = name || decodedTail || 'preview.html';

  try {
    setStatus(`正在读取 ${displayName}...`);
    appState.pendingScrollRestore = preserveScroll ? await captureIframeScrollAsync() : null;

    let readRes: Awaited<ReturnType<typeof app.readServerResource>>;
    try {
      readRes = await app.readServerResource({ uri: resourceUri });
    } catch (readErr) {
      const readErrMsg = readErr instanceof Error ? readErr.message : String(readErr);
      const sizeMatch = readErrMsg.match(/is\s+(\d+)\s+bytes/i);
      const parsedSize = sizeMatch ? Number.parseInt(sizeMatch[1] || '', 10) : undefined;
      const fallback = await callAppTool<ResolveFileResult>('app_resolve_file_by_name', {
        fileName: displayName,
        resourceUri,
        ...(typeof parsedSize === 'number' && Number.isFinite(parsedSize) && parsedSize >= 0
          ? { byteLength: parsedSize }
          : {}),
      });
      if (
        await applyResolvedDiskFile(
          fallback,
          `已加载 · ${fallback.file?.relPath || displayName}（已绕过宿主 10 MiB 限制）`
        )
      ) {
        return;
      }
      throw new Error(
        `${readErrMsg}（未能自动反查到本地路径；请通过 preview_html 工具按绝对路径打开，或将多图报告拆至 ./<报告名>-assets/ 目录）`
      );
    }

    const first = readRes.contents?.[0];
    if (!first) {
      throw new Error('宿主未返回文件内容');
    }

    let bytes: Uint8Array;
    let htmlText: string;
    if ('blob' in first && typeof first.blob === 'string') {
      bytes = decodeBase64ToBytes(first.blob);
      htmlText = new TextDecoder('utf-8').decode(bytes);
    } else if ('text' in first && typeof first.text === 'string') {
      htmlText = first.text;
      bytes = new TextEncoder().encode(htmlText);
    } else {
      throw new Error('不支持的文件内容格式');
    }

    const sha256 = await computeSha256Hex(bytes);
    const resolved = await callAppTool<ResolveFileResult>('app_resolve_file_by_content', {
      fileName: displayName,
      sha256,
      byteLength: bytes.byteLength,
      resourceUri,
    });

    if (
      await applyResolvedDiskFile(
        resolved,
        `已加载 · ${resolved.file?.relPath || displayName}（划词按 C 批注 / ⌘L 引用）`
      )
    ) {
      return;
    }

    const staged = await callAppTool<{
      previewOrigin?: string;
      previewUrl: string;
    }>('app_stage_inline_html', {
      html: htmlText,
      fileName: displayName,
    });

    if (staged.previewOrigin) appState.previewOrigin = staged.previewOrigin;

    appState.fileViewerMeta.inlineHtml = htmlText;
    appState.currentFile = {
      path: displayName,
      root: '',
      relPath: displayName,
      name: displayName,
      dirGroup: '.',
      title: extractTitleFromHtmlText(htmlText, displayName),
      size: bytes.byteLength,
      mtimeMs: Date.now(),
      priority: 0,
      mountId: '',
      previewUrl: staged.previewUrl,
    };
    appState.currentPreviewUrl = staged.previewUrl;
    appState.currentFingerprint = '';
    applySurfaceChrome();

    els.emptyState.classList.add('hidden');
    els.iframe.src = buildIframeSrc(staged.previewUrl);
    renderAnnotationDrawer();
    applyViewportLayout();
    if (appState.viewMode === 'source') {
      await loadSourceForCurrentFile();
    }
    setStatus(`已加载 · ${displayName}（单文件预览，划词按 C 批注 / ⌘L 引用）`);
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), 'error');
  }
}

async function loadSourceForCurrentFile(): Promise<void> {
  if (!appState.currentFile) return;
  if (appState.surfaceMode === 'file_viewer' && appState.fileViewerMeta && !appState.fileViewerMeta.resolvedPath) {
    const raw = appState.fileViewerMeta.inlineHtml;
    els.sourcePathLabel.textContent = appState.fileViewerMeta.name;
    els.sourceSizeLabel.textContent = formatBytes(new TextEncoder().encode(raw).byteLength);
    sourceViewer.setContent(raw);
    syncAnnotationsToViews();
    return;
  }
  const activeTab = appState.surfaceMode === 'aux_pane' ? tabStore.getActive() : undefined;
  try {
    const data = await callAppTool<{ filePath: string; content: string; size: number; truncated: boolean }>(
      'app_get_source',
      { filePath: appState.currentFile.path }
    );
    if (activeTab) {
      activeTab.sourceCache = data;
    }
    if (appState.currentFile?.path !== data.filePath && appState.currentFile?.path !== activeTab?.path) {
      return;
    }
    els.sourcePathLabel.textContent = data.filePath;
    els.sourceSizeLabel.textContent = `${formatBytes(data.size)}${data.truncated ? ' (已截断前 1.5MB)' : ''}`;
    sourceViewer.setContent(data.content || '');
    syncAnnotationsToViews();
  } catch (err) {
    sourceViewer.setContent(`<!-- 读取源码失败: ${err instanceof Error ? err.message : String(err)} -->`);
  }
}

async function setViewMode(mode: TabViewMode): Promise<void> {
  appState.viewMode = mode === 'source' ? 'source' : 'web';
  const activeTab = appState.surfaceMode === 'aux_pane' ? tabStore.getActive() : undefined;
  if (activeTab) {
    activeTab.viewMode = appState.viewMode;
  }
  const isSource = appState.viewMode === 'source';
  hideSelectionCapsule();
  if (isSource) {
    closeImageLightbox();
    closeWebFindBar();
  }
  if (isSource && appState.pickMode) {
    setPickMode(false);
  }
  els.modeWebBtn.classList.toggle('active', !isSource);
  els.modeSourceBtn.classList.toggle('active', isSource);
  els.previewScroll.classList.toggle('hidden', isSource);
  els.sourceView.classList.toggle('active', isSource);
  updateFindBarUi();
  if (isSource) {
    if (activeTab?.sourceCache) {
      els.sourcePathLabel.textContent = activeTab.sourceCache.filePath;
      els.sourceSizeLabel.textContent = `${formatBytes(activeTab.sourceCache.size)}${activeTab.sourceCache.truncated ? ' (已截断前 1.5MB)' : ''}`;
      sourceViewer.setContent(activeTab.sourceCache.content || '');
      syncAnnotationsToViews();
    } else {
      await loadSourceForCurrentFile();
    }
  }
}

function disposeTabIframe(tab: TabItem<HTMLIFrameElement>): void {
  const frame = tab.iframeEl;
  tab.iframeEl = null;
  tab.iframeLoaded = false;
  if (frame) {
    try {
      frame.src = 'about:blank';
    } catch {
      // 忽略释放异常
    }
    frame.remove();
  }
}

function mountTabIframe(tab: TabItem<HTMLIFrameElement>): HTMLIFrameElement {
  if (tab.iframeEl) {
    return tab.iframeEl;
  }
  const iframe = document.createElement('iframe');
  iframe.className = 'preview-iframe tab-iframe';
  iframe.title = `本地 HTML 网页预览 - ${tab.file.title || tab.file.name}`;
  iframe.setAttribute('allow', 'clipboard-write');
  iframe.dataset.tabPath = tab.path;
  iframe.addEventListener('load', () => {
    tab.iframeLoaded = true;
    const wasPreserveScroll = tab.preserveScrollOnNextLoad;
    tab.preserveScrollOnNextLoad = false;
    if (tab.pendingScrollRestore) {
      const pos = tab.pendingScrollRestore;
      tab.pendingScrollRestore = null;
      postToPreviewIframe('lhp:scroll-to', pos, iframe);
    }
    if (tabStore.getActivePath() === tab.path && appState.surfaceMode === 'aux_pane') {
      postToPreviewIframe('lhp:set-pick-mode', { enabled: appState.pickMode }, iframe);
      syncAnnotationsToViews();
      if (appState.viewMode === 'web' && findState.open && findState.query) {
        dispatchWebFindQuery({
          preferIndex: wasPreserveScroll ? Math.max(0, findState.current - 1) : 0,
          scroll: !wasPreserveScroll,
        });
      }
    }
  });
  els.frameBox.appendChild(iframe);
  tab.iframeEl = iframe;
  return iframe;
}

function sleepOverflowIframes(keepPath: string): void {
  const candidates = tabStore.selectIframeToSleep(keepPath);
  for (const oldTab of candidates) {
    const oldFrame = oldTab.iframeEl;
    if (!oldFrame) continue;
    // 先尝试捕获滚动位置再休眠，确保切回时恢复
    void captureIframeScrollAsync(oldFrame).then((pos) => {
      if (pos) {
        oldTab.savedScrollPos = pos;
      }
      if (oldTab.iframeEl === oldFrame && tabStore.getActivePath() !== oldTab.path) {
        disposeTabIframe(oldTab);
        renderTabBar();
      }
    });
  }
}

function renderTabBar(): void {
  if (appState.surfaceMode !== 'aux_pane') {
    els.tabBar.classList.add('hidden');
    return;
  }
  const tabs = tabStore.list();
  els.tabBar.classList.toggle('hidden', tabs.length === 0);
  if (tabs.length === 0) {
    els.tabList.innerHTML = '';
    return;
  }

  const labels = tabStore.computeDisplayLabels();
  const activePath = tabStore.getActivePath();
  const annCounts = new Map<string, number>();
  for (const item of appState.annotations.items) {
    annCounts.set(item.filePath, (annCounts.get(item.filePath) ?? 0) + 1);
  }

  const frag = document.createDocumentFragment();
  for (const tab of tabs) {
    const label = labels.get(tab.path) ?? { title: tab.file.title || tab.file.name, sub: '' };
    const isActive = tab.path === activePath;
    const annCount = annCounts.get(tab.path) ?? 0;

    const btn = document.createElement('div');
    btn.className = `tab-item${isActive ? ' active' : ''}${tab.iframeEl ? '' : ' dormant'}`;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(isActive));
    btn.title = tab.path;
    btn.dataset.tabPath = tab.path;

    const titleWrap = document.createElement('span');
    titleWrap.className = 'tab-title-wrap';

    const titleEl = document.createElement('span');
    titleEl.className = 'tab-title';
    titleEl.textContent = label.title;
    titleWrap.appendChild(titleEl);

    if (label.sub) {
      const subEl = document.createElement('span');
      subEl.className = 'tab-sub';
      subEl.textContent = `· ${label.sub}`;
      titleWrap.appendChild(subEl);
    }
    btn.appendChild(titleWrap);

    if (annCount > 0) {
      const dot = document.createElement('span');
      dot.className = 'tab-ann-dot';
      dot.textContent = String(annCount);
      dot.title = `${annCount} 条待发送批注/引用`;
      btn.appendChild(dot);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tab-close';
    closeBtn.textContent = '×';
    closeBtn.title = '关闭标签';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void closeTabByPath(tab.path);
    });
    btn.appendChild(closeBtn);

    btn.addEventListener('click', () => {
      hideTabContextMenu();
      if (tabStore.getActivePath() !== tab.path) {
        void activateTab(tab.path);
      }
    });

    btn.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        e.stopPropagation();
        void closeTabByPath(tab.path);
      }
    });

    btn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      showTabContextMenu(tab.path, e.clientX, e.clientY);
    });

    frag.appendChild(btn);
  }

  els.tabList.innerHTML = '';
  els.tabList.appendChild(frag);
}

function showTabContextMenu(tabPath: string, clientX: number, clientY: number): void {
  hideImageContextMenu();
  appState.tabContextMenuPath = tabPath;
  els.tabContextMenu.classList.remove('hidden');
  const tabs = tabStore.list();
  const idx = tabs.findIndex((t) => t.path === tabPath);
  els.ctxTabCloseOthers.classList.toggle('hidden', tabs.length <= 1);
  els.ctxTabCloseRight.classList.toggle('hidden', idx < 0 || idx >= tabs.length - 1);

  const menuW = els.tabContextMenu.offsetWidth || 168;
  const menuH = els.tabContextMenu.offsetHeight || 220;
  const margin = 8;
  const left = Math.min(Math.max(margin, clientX), Math.max(margin, window.innerWidth - menuW - margin));
  const top = Math.min(Math.max(margin, clientY), Math.max(margin, window.innerHeight - menuH - margin));
  els.tabContextMenu.style.left = `${Math.round(left)}px`;
  els.tabContextMenu.style.top = `${Math.round(top)}px`;
}

function applyClosedTabsResult(removed: TabItem<HTMLIFrameElement>[], nextActivePath: string): void {
  for (const tab of removed) {
    disposeTabIframe(tab);
  }
  if (!nextActivePath) {
    appState.currentFile = null;
    appState.currentPreviewUrl = '';
    appState.currentFingerprint = '';
    els.pathInput.value = '';
    closeWebFindBar();
    els.emptyState.classList.remove('hidden');
    applySurfaceChrome();
    renderTabBar();
    renderFileSelect();
    renderDrawer();
    renderAnnotationDrawer();
    schedulePersistTabs();
    setStatus('已关闭全部标签页');
    return;
  }
  void activateTab(nextActivePath, { skipStatCheck: false });
}

async function closeTabByPath(path: string): Promise<void> {
  const { removed, nextActivePath } = tabStore.close(path);
  if (removed.length === 0) return;
  applyClosedTabsResult(removed, nextActivePath);
}

async function activateTab(
  path: string,
  opts: { forceReload?: boolean; preserveScroll?: boolean; skipStatCheck?: boolean } = {}
): Promise<void> {
  const existing = tabStore.get(path);
  if (!existing) return;

  hideSelectionCapsule();
  hideImageContextMenu();
  hideTabContextMenu();
  closeImageLightbox();
  if (appState.annotations.composerOpen) {
    closeAnnotationPopover();
  }

  tabStore.openOrActivate(existing.file, {
    previewUrl: existing.previewUrl,
    fingerprint: existing.fingerprint,
  });

  // 切换所有已挂载 tab-iframe 可见状态
  for (const tab of tabStore.list()) {
    if (tab.iframeEl) {
      tab.iframeEl.classList.toggle('active', tab.path === existing.path);
    }
  }

  appState.currentFile = existing.file;
  appState.currentPreviewUrl = existing.previewUrl;
  appState.currentFingerprint = existing.fingerprint;
  els.pathInput.value = existing.path;
  els.emptyState.classList.add('hidden');
  applySurfaceChrome();

  // 恢复该标签独立的网页/源码模式
  appState.viewMode = existing.viewMode;
  const isSource = appState.viewMode === 'source';
  if (isSource && appState.pickMode) {
    setPickMode(false);
  }
  els.modeWebBtn.classList.toggle('active', !isSource);
  els.modeSourceBtn.classList.toggle('active', isSource);
  els.previewScroll.classList.toggle('hidden', isSource);
  els.sourceView.classList.toggle('active', isSource);
  updateFindBarUi();

  const needsMount = !existing.iframeEl;
  if (needsMount) {
    if (!existing.previewUrl) {
      try {
        const res = await callAppTool<ToolPayload>('app_open_html', { filePath: existing.path });
        if (res.previewOrigin) appState.previewOrigin = res.previewOrigin;
        if (res.file) existing.file = res.file;
        existing.previewUrl = res.previewUrl || existing.file.previewUrl || '';
        existing.fingerprint = res.fingerprint || '';
        appState.currentFile = existing.file;
        appState.currentPreviewUrl = existing.previewUrl;
        appState.currentFingerprint = existing.fingerprint;
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), 'error');
        return;
      }
    }
    const iframe = mountTabIframe(existing);
    iframe.classList.add('active');
    if (existing.savedScrollPos) {
      existing.pendingScrollRestore = existing.savedScrollPos;
      existing.savedScrollPos = null;
    }
    applyViewportLayout();
    iframe.src = buildIframeSrc(existing.previewUrl);
    sleepOverflowIframes(existing.path);
  } else {
    const iframe = existing.iframeEl!;
    iframe.classList.add('active');
    applyViewportLayout();

    if (opts.forceReload) {
      existing.preserveScrollOnNextLoad = Boolean(opts.preserveScroll);
      existing.pendingScrollRestore = opts.preserveScroll
        ? await captureIframeScrollAsync(iframe)
        : null;
      iframe.src = buildIframeSrc(existing.previewUrl);
      existing.sourceCache = null;
    } else {
      postToPreviewIframe('lhp:set-pick-mode', { enabled: appState.pickMode }, iframe);
      if (appState.viewMode === 'web' && findState.open && findState.query) {
        dispatchWebFindQuery({ preferIndex: 0, scroll: false });
      }
      // 切回已保活标签时静默检查磁盘指纹，仅变化时才热刷新
      if (appState.persistedState.autoReload && !opts.skipStatCheck) {
        const expectedPath = existing.path;
        void callAppTool<{ exists: boolean; fingerprint: string }>('app_stat_html', {
          filePath: expectedPath,
        })
          .then(async (statRes) => {
            if (!statRes.exists || !statRes.fingerprint) return;
            if (!existing.fingerprint) {
              existing.fingerprint = statRes.fingerprint;
              if (tabStore.getActivePath() === expectedPath) {
                appState.currentFingerprint = statRes.fingerprint;
              }
              return;
            }
            if (statRes.fingerprint !== existing.fingerprint) {
              existing.fingerprint = statRes.fingerprint;
              existing.sourceCache = null;
              if (tabStore.getActivePath() === expectedPath) {
                appState.currentFingerprint = statRes.fingerprint;
              }
              if (existing.iframeEl) {
                existing.preserveScrollOnNextLoad = true;
                existing.pendingScrollRestore = await captureIframeScrollAsync(existing.iframeEl);
                existing.iframeEl.src = buildIframeSrc(existing.previewUrl);
              }
              if (tabStore.getActivePath() === expectedPath && appState.viewMode === 'source') {
                await loadSourceForCurrentFile();
              }
              if (tabStore.getActivePath() === expectedPath) {
                setStatus(`检测到变更，已自动热刷新 (${new Date().toLocaleTimeString()})`, 'ok');
              }
            }
          })
          .catch(() => {
            // 忽略后台静默探测失败
          });
      }
    }
  }

  renderTabBar();
  renderFileSelect();
  renderDrawer();
  renderAnnotationDrawer();
  syncAnnotationsToViews();

  const activeTabEl = [...els.tabList.querySelectorAll<HTMLElement>('.tab-item')].find(
    (el) => el.dataset.tabPath === existing.path
  );
  activeTabEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });

  if (isSource) {
    if (existing.sourceCache && !opts.forceReload) {
      els.sourcePathLabel.textContent = existing.sourceCache.filePath;
      els.sourceSizeLabel.textContent = `${formatBytes(existing.sourceCache.size)}${existing.sourceCache.truncated ? ' (已截断前 1.5MB)' : ''}`;
      sourceViewer.setContent(existing.sourceCache.content || '');
      syncAnnotationsToViews();
    } else {
      await loadSourceForCurrentFile();
    }
  }

  schedulePersistTabs();

  const modeTag = existing.file.relPath || existing.file.name;
  setStatus(
    needsMount || opts.forceReload
      ? `已加载 · ${modeTag}（划词按 C 批注 / ⌘L 引用）`
      : `已切换 · ${modeTag}`
  );
}

async function openHtmlFile(filePath: string, preserveScroll = false): Promise<void> {
  if (!filePath) return;

  // file_viewer 模式仍保持单 iframe 行为
  if (appState.surfaceMode === 'file_viewer') {
    hideSelectionCapsule();
    closeImageLightbox();
    try {
      findState.preserveScrollOnNextLoad = preserveScroll;
      appState.pendingScrollRestore = preserveScroll ? await captureIframeScrollAsync() : null;
      const res = await callAppTool<ToolPayload>('app_open_html', { filePath });
      if (res.previewOrigin) appState.previewOrigin = res.previewOrigin;
      if (res.state) {
        appState.persistedState = res.state;
        syncFindBarPosFromState(res.state);
      }

      appState.currentFile = res.file ?? {
        path: filePath,
        root: '',
        relPath: '',
        name: filePath.split('/').pop() || filePath,
        dirGroup: '.',
        title: filePath,
        size: 0,
        mtimeMs: 0,
        priority: 0,
        mountId: '',
        previewUrl: res.previewUrl || '',
      };
      appState.currentPreviewUrl = res.previewUrl || '';
      appState.currentFingerprint = res.fingerprint || '';

      els.emptyState.classList.add('hidden');
      els.pathInput.value = appState.currentFile.path;
      els.iframe.src = buildIframeSrc(appState.currentPreviewUrl);
      renderAnnotationDrawer();
      applyViewportLayout();
      if (appState.viewMode === 'source') {
        await loadSourceForCurrentFile();
      }
      setStatus(`已加载 · ${appState.currentFile.relPath || appState.currentFile.name}（划词按 C 批注 / ⌘L 引用）`);
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'error');
    }
    return;
  }

  // aux_pane 模式：若已在标签页中且非强制刷新，直接 0ms 瞬时切换
  if (!preserveScroll && tabStore.has(filePath)) {
    await activateTab(filePath);
    return;
  }

  hideSelectionCapsule();
  closeImageLightbox();
  try {
    const res = await callAppTool<ToolPayload>('app_open_html', { filePath });
    if (res.previewOrigin) appState.previewOrigin = res.previewOrigin;
    if (res.state) {
      appState.persistedState = res.state;
      syncFindBarPosFromState(res.state);
    }

    const fileRecord: HtmlFileRecord = res.file ?? {
      path: filePath,
      root: '',
      relPath: '',
      name: filePath.split('/').pop() || filePath,
      dirGroup: '.',
      title: filePath.split('/').pop() || filePath,
      size: 0,
      mtimeMs: 0,
      priority: 0,
      mountId: '',
      previewUrl: res.previewUrl || '',
    };

    if (res.file && !appState.files.some((f) => f.path === res.file!.path)) {
      appState.files.unshift(res.file);
    }

    const { evictedTabs } = tabStore.openOrActivate(fileRecord, {
      previewUrl: res.previewUrl || fileRecord.previewUrl || '',
      fingerprint: res.fingerprint || '',
    });
    for (const evicted of evictedTabs) {
      disposeTabIframe(evicted);
    }

    await activateTab(fileRecord.path, {
      forceReload: preserveScroll,
      preserveScroll,
      skipStatCheck: true,
    });
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), 'error');
  }
}

function applyPayloadFromServer(data: ToolPayload): void {
  appState.hasReceivedInitialResult = true;
  if (data.previewOrigin) appState.previewOrigin = data.previewOrigin;
  if (data.state) {
    appState.persistedState = data.state;
    syncFindBarPosFromState(data.state);
  }
  els.autoReloadCheckbox.checked = Boolean(appState.persistedState.autoReload);
  els.autoReloadLabel.classList.toggle('on', Boolean(appState.persistedState.autoReload));

  if (data.mode === 'file_viewer' && data.fileViewer) {
    void loadFileViewerResource(data.fileViewer.name || '', data.fileViewer.resourceUri || '');
    return;
  }

  appState.surfaceMode = 'aux_pane';
  appState.fileViewerMeta = null;
  applySurfaceChrome();

  if (Array.isArray(data.files)) appState.files = data.files;
  if (Array.isArray(data.roots)) appState.roots = data.roots;

  // 仅用历史标签补充惰性占位项，绝不销毁当前已保活的标签与 iframe
  if (Array.isArray(data.openTabFiles) && data.openTabFiles.length > 0) {
    tabStore.seedLazyTabs(data.openTabFiles);
  }

  const targetFile = data.currentFile ?? data.directFile ?? null;
  if (targetFile && (data.currentPreviewUrl || targetFile.previewUrl)) {
    const existingTab = tabStore.get(targetFile.path);
    const nextPreviewUrl = data.currentPreviewUrl || targetFile.previewUrl;
    const nextFingerprint = data.currentFingerprint || '';
    const fingerprintChanged = Boolean(
      existingTab?.iframeEl &&
        existingTab.fingerprint &&
        nextFingerprint &&
        existingTab.fingerprint !== nextFingerprint
    );

    const { evictedTabs } = tabStore.openOrActivate(targetFile, {
      previewUrl: nextPreviewUrl,
      fingerprint: nextFingerprint,
    });
    for (const evicted of evictedTabs) {
      disposeTabIframe(evicted);
    }

    if (data.deferredList) {
      void callAppTool<ToolPayload>('app_scan_html', { listOnly: true })
        .then((list) => {
          if (!list.files) return;
          appState.files = list.files.some((item) => item.path === targetFile.path)
            ? list.files
            : [targetFile, ...list.files];
          renderFileSelect();
          renderDrawer();
        })
        .catch(() => {});
    }

    void activateTab(targetFile.path, {
      forceReload: fingerprintChanged,
      preserveScroll: fingerprintChanged,
      skipStatCheck: true,
    });
    return;
  }

  if (tabStore.size() > 0) {
    const fallbackActive = tabStore.getActivePath() || tabStore.list()[0].path;
    void activateTab(fallbackActive);
    return;
  }

  appState.currentFile = null;
  appState.currentPreviewUrl = '';
  closeWebFindBar();
  els.emptyState.classList.remove('hidden');
  applySurfaceChrome();
  renderTabBar();
  renderFileSelect();
  renderDrawer();
  renderAnnotationDrawer();
  applyViewportLayout();
  setStatus('未扫描到 HTML 文件');
}

async function runScan(customPath = ''): Promise<void> {
  try {
    setStatus('正在扫描本地 HTML...');
    const data = await callAppTool<ToolPayload>('app_scan_html', {
      customPath: customPath || undefined,
      rememberCustom: true,
    });
    applyPayloadFromServer(data);
  } catch (err) {
    setStatus(err instanceof Error ? err.message : String(err), 'error');
  }
}

// 1. 先注册 MCP App 生命周期回调（必须在 connect() 之前）
app.ontoolinput = (params) => {
  const args = params?.arguments as { file?: FileViewerInput } | undefined;
  if (args?.file?.resourceUri || args?.file?.name) {
    appState.hasReceivedInitialResult = true;
    setStatus(`正在读取 ${args.file.name || 'HTML 文件'}...`);
    return;
  }
  setStatus('正在加载预览...');
};

app.ontoolresult = (result) => {
  if (result.isError) {
    const msg = extractTextFromContent(result.content) || '加载预览失败';
    setStatus(msg, 'error');
    return;
  }
  if (result.structuredContent) {
    applyPayloadFromServer(result.structuredContent as ToolPayload);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

// 2. 绑定 iframe 事件与消息通道
els.iframe.addEventListener('load', () => {
  const wasPreserveScroll = findState.preserveScrollOnNextLoad;
  findState.preserveScrollOnNextLoad = false;
  if (appState.pendingScrollRestore) {
    const pos = appState.pendingScrollRestore;
    appState.pendingScrollRestore = null;
    postToPreviewIframe('lhp:scroll-to', pos);
  }
  postToPreviewIframe('lhp:set-pick-mode', { enabled: appState.pickMode });
  syncAnnotationsToViews();
  if (appState.viewMode === 'web' && findState.open && findState.query) {
    dispatchWebFindQuery({
      preferIndex: wasPreserveScroll ? Math.max(0, findState.current - 1) : 0,
      scroll: !wasPreserveScroll,
    });
  }
});

window.addEventListener('message', (event) => {
  if (!isKnownIframeSource(event.source)) return;
  if (appState.previewOrigin && event.origin !== appState.previewOrigin) return;
  const data = event.data as { type?: string; payload?: Record<string, unknown> } | null;
  if (!data || typeof data.type !== 'string') return;
  const payload = data.payload || {};

  // 允许任意已注册 iframe（含后台正在休眠的标签）回传滚动位置
  if (data.type === 'lhp:scroll-state') {
    const reqId = typeof payload.requestId === 'string' ? payload.requestId : '';
    const resolver = pendingScrollWaiters.get(reqId);
    if (resolver) {
      pendingScrollWaiters.delete(reqId);
      resolver({ x: Number(payload.x) || 0, y: Number(payload.y) || 0 });
    }
    return;
  }

  // 其余 UI 交互消息仅响应当前激活的 iframe，杜绝后台标签干扰当前画面
  const activeIframe = getActiveIframe();
  if (!activeIframe?.contentWindow || event.source !== activeIframe.contentWindow) return;

  if (data.type === 'lhp:selection') {
    if (typeof payload.text !== 'string' || !payload.rect) return;
    showSelectionCapsule({
      isIframeCoord: true,
      rect: payload.rect as AnchorRect,
      draft: {
        kind: 'selection',
        quote: payload.text,
        selector: typeof payload.selector === 'string' ? payload.selector : '',
        heading: typeof payload.heading === 'string' ? payload.heading : '',
      },
    });
  } else if (data.type === 'lhp:selection-clear') {
    hideSelectionCapsule();
  } else if (data.type === 'lhp:shortcut') {
    const pending = appState.annotations.pendingSelection;
    if (!pending) return;
    if (payload.action === 'comment') {
      openAnnotationPopover(pending.draft, pending.rect, pending.isIframeCoord);
    } else if (payload.action === 'quote') {
      void triggerQuoteAction(pending.draft);
    }
  } else if (data.type === 'lhp:element-picked') {
    if (typeof payload.selector !== 'string' || !payload.selector) return;
    openAnnotationPopover(
      {
        kind: 'element',
        quote: typeof payload.textSummary === 'string' ? payload.textSummary : '',
        selector: payload.selector,
        heading: typeof payload.heading === 'string' ? payload.heading : '',
        tagName: typeof payload.tagName === 'string' ? payload.tagName : 'element',
        size: typeof payload.size === 'string' ? payload.size : '',
      },
      payload.rect as AnchorRect,
      true
    );
  } else if (data.type === 'lhp:focus-annotation') {
    const item = appState.annotations.items.find((it) => it.id === payload.id);
    if (item) {
      toggleAnnotationDrawer(true);
      openEditAnnotationPopover(item);
    }
  } else if (data.type === 'lhp:escape') {
    if (lightboxState.open) {
      closeImageLightbox();
    } else if (appState.annotations.composerOpen) {
      closeAnnotationPopover();
    } else if (!els.imageContextMenu.classList.contains('hidden')) {
      hideImageContextMenu();
    } else if (findState.open) {
      closeWebFindBar();
    } else if (appState.pickMode) {
      setPickMode(false);
      setStatus('已退出元素标注模式');
    } else {
      hideSelectionCapsule();
    }
  } else if (data.type === 'lhp:image-contextmenu') {
    const targetId = typeof payload.targetId === 'string' ? payload.targetId : '';
    const clientX = Number(payload.clientX);
    const clientY = Number(payload.clientY);
    if (targetId && Number.isFinite(clientX) && Number.isFinite(clientY)) {
      showImageContextMenu(targetId, clientX, clientY);
    }
  } else if (data.type === 'lhp:dismiss-menus') {
    hideImageContextMenu();
  } else if (data.type === 'lhp:copy-image') {
    void handleCopyImageRequest(payload);
  } else if (data.type === 'lhp:lightbox-open') {
    openImageLightbox(payload);
  } else if (data.type === 'lhp:find-open') {
    const selText = typeof payload.selection === 'string' ? payload.selection : undefined;
    openFindForCurrentMode(selText);
  } else if (data.type === 'lhp:find-nav') {
    const delta = Number(payload.delta) < 0 ? -1 : 1;
    stepWebFind(delta);
  } else if (data.type === 'lhp:find-result') {
    if ((typeof payload.query === 'string' ? payload.query : '') !== findState.query) {
      return;
    }
    findState.total = Math.max(0, Number(payload.total) || 0);
    findState.current = Math.max(0, Number(payload.current) || 0);
    findState.invalidRegex = Boolean(payload.invalidRegex);
    updateFindBarUi();
  }
});

// 3. 绑定 UI 事件
els.drawerToggleBtn.addEventListener('click', () => toggleDrawer());
els.drawerCloseBtn.addEventListener('click', () => toggleDrawer(false));
els.drawerBackdrop.addEventListener('click', () => {
  toggleDrawer(false);
  toggleAnnotationDrawer(false);
});

els.drawerSearch.addEventListener('input', (e) => {
  appState.searchQuery = (e.target as HTMLInputElement).value || '';
  renderDrawer();
});

els.fileSelect.addEventListener('change', (e) => {
  const selectedPath = (e.target as HTMLSelectElement).value;
  if (selectedPath) {
    void openHtmlFile(selectedPath);
  }
});

els.pathForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const raw = els.pathInput.value.trim();
  if (!raw) return;
  void runScan(raw);
});

els.modeWebBtn.addEventListener('click', () => void setViewMode('web'));
els.modeSourceBtn.addEventListener('click', () => void setViewMode('source'));

els.pickElementBtn.addEventListener('click', () => {
  if (!appState.currentFile) {
    setStatus('请先打开一个本地 HTML 文件', 'error');
    return;
  }
  if (appState.viewMode !== 'web') {
    void setViewMode('web');
  }
  setPickMode(!appState.pickMode);
});

els.annotationsToggleBtn.addEventListener('click', () => toggleAnnotationDrawer());
els.findToggleBtn.addEventListener('click', () => {
  if (appState.viewMode === 'web' && findState.open) {
    closeWebFindBar();
    return;
  }
  openFindForCurrentMode(getPendingShortSelection());
});
els.findInput.addEventListener('compositionstart', () => {
  findState.composing = true;
});
els.findInput.addEventListener('compositionend', () => {
  findState.composing = false;
  findState.query = els.findInput.value;
  dispatchWebFindQuery({ preferIndex: 0, scroll: true });
});
els.findInput.addEventListener('input', () => {
  findState.query = els.findInput.value;
  if (findState.composing) return;
  scheduleWebFindQuery();
});
els.findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !findState.composing) {
    e.preventDefault();
    stepWebFind(e.shiftKey ? -1 : 1);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeWebFindBar();
  }
});
els.findCaseBtn.addEventListener('click', () => {
  findState.matchCase = !findState.matchCase;
  updateFindBarUi();
  if (findState.query) {
    dispatchWebFindQuery({ preferIndex: 0, scroll: true });
  }
  els.findInput.focus();
});
els.findRegexBtn.addEventListener('click', () => {
  findState.useRegex = !findState.useRegex;
  updateFindBarUi();
  if (findState.query) {
    dispatchWebFindQuery({ preferIndex: 0, scroll: true });
  }
  els.findInput.focus();
});
els.findPrevBtn.addEventListener('click', () => {
  stepWebFind(-1);
  els.findInput.focus();
});
els.findNextBtn.addEventListener('click', () => {
  stepWebFind(1);
  els.findInput.focus();
});
els.findCloseBtn.addEventListener('click', () => closeWebFindBar());

function finishFindBarDrag(e: PointerEvent): void {
  if (!findState.dragging || (findState.dragPointerId >= 0 && e.pointerId !== findState.dragPointerId)) {
    return;
  }
  const moved = findState.movedDuringDrag;
  findState.dragging = false;
  findState.dragPointerId = -1;
  findState.movedDuringDrag = false;
  els.findBar.classList.remove('dragging');
  els.frameBox.classList.remove('dragging-overlay');
  document.body.style.userSelect = '';
  window.removeEventListener('pointermove', onFindBarPointerMove);
  window.removeEventListener('pointerup', finishFindBarDrag);
  window.removeEventListener('pointercancel', finishFindBarDrag);
  if (moved) {
    const stage = els.findBar.parentElement;
    if (stage) {
      const stageRect = stage.getBoundingClientRect();
      const barRect = els.findBar.getBoundingClientRect();
      const finalPos = applyFindBarPosition({
        right: stageRect.right - barRect.right,
        top: barRect.top - stageRect.top,
      });
      if (finalPos) {
        persistFindBarPos(finalPos);
      }
    }
  }
  if (findState.open) {
    els.findInput.focus();
  }
}

function onFindBarPointerMove(e: PointerEvent): void {
  if (!findState.dragging || e.pointerId !== findState.dragPointerId) return;
  const dx = e.clientX - findState.dragStartX;
  const dy = e.clientY - findState.dragStartY;
  if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
    findState.movedDuringDrag = true;
  }
  applyFindBarPosition({
    right: findState.dragOriginRight - dx,
    top: findState.dragOriginTop + dy,
  });
}

els.findBar.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !findState.open) return;
  const target = e.target as HTMLElement | null;
  if (target && target.closest('input, button')) return;
  const stage = els.findBar.parentElement;
  if (!stage) return;
  e.preventDefault();
  const stageRect = stage.getBoundingClientRect();
  const barRect = els.findBar.getBoundingClientRect();
  findState.dragging = true;
  findState.dragPointerId = e.pointerId;
  findState.dragStartX = e.clientX;
  findState.dragStartY = e.clientY;
  findState.dragOriginRight = stageRect.right - barRect.right;
  findState.dragOriginTop = barRect.top - stageRect.top;
  findState.movedDuringDrag = false;
  els.findBar.classList.add('dragging');
  els.frameBox.classList.add('dragging-overlay');
  document.body.style.userSelect = 'none';
  window.addEventListener('pointermove', onFindBarPointerMove);
  window.addEventListener('pointerup', finishFindBarDrag);
  window.addEventListener('pointercancel', finishFindBarDrag);
});

els.findDragHandle.addEventListener('dblclick', (e) => {
  e.preventDefault();
  e.stopPropagation();
  persistFindBarPos(null);
  positionFindBar();
  els.findInput.focus();
});
els.annotationDrawerCloseBtn.addEventListener('click', () => toggleAnnotationDrawer(false));
els.annScopeCurrentBtn.addEventListener('click', () => {
  appState.annotationDrawerScope = 'current';
  renderAnnotationDrawer();
});
els.annScopeAllBtn.addEventListener('click', () => {
  appState.annotationDrawerScope = 'all';
  renderAnnotationDrawer();
});

els.clearAnnotationsBtn.addEventListener('click', async () => {
  if (appState.annotations.items.length === 0) return;
  appState.annotations.items = [];
  renderAnnotationDrawer();
  syncAnnotationsToViews();
  await syncContextPillsToHost();
  setStatus('已清空所有待发送批注与引用', 'ok');
});

els.sendAnnotationsBtn.addEventListener('click', async () => {
  if (appState.annotations.items.length === 0 || !appState.hostCapabilities?.message) return;
  const itemsSnapshot = [...appState.annotations.items];
  const messageText = `请查看我在 Local HTML Preview 中添加的以下 ${itemsSnapshot.length} 条批注/引用：\n\n${formatAnnotationsMarkdown(itemsSnapshot)}`;
  els.sendAnnotationsBtn.disabled = true;
  try {
    const result = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: messageText }],
    });
    if (result.isError) {
      setStatus('发送批注被宿主拒绝，请使用输入框手动发送', 'error');
      return;
    }
    appState.annotations.items = [];
    renderAnnotationDrawer();
    syncAnnotationsToViews();
    await syncContextPillsToHost();
    toggleAnnotationDrawer(false);
    setStatus('已将全部批注直接发送给 AGY', 'ok');
  } catch (err) {
    setStatus(`发送失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
  } finally {
    els.sendAnnotationsBtn.disabled = false;
  }
});

els.copyAnnotationsMdBtn.addEventListener('click', async () => {
  if (appState.annotations.items.length === 0) return;
  try {
    await navigator.clipboard.writeText(formatAnnotationsMarkdown(appState.annotations.items));
    setStatus('已复制 Markdown 格式批注', 'ok');
  } catch {
    setStatus('剪贴板不可用，请从列表手动复制', 'error');
  }
});

els.capsuleCommentBtn.addEventListener('click', () => {
  const pending = appState.annotations.pendingSelection;
  if (!pending) return;
  openAnnotationPopover(pending.draft, pending.rect, pending.isIframeCoord);
});

els.capsuleQuoteBtn.addEventListener('click', () => {
  const pending = appState.annotations.pendingSelection;
  if (!pending) return;
  void triggerQuoteAction(pending.draft);
});

els.ctxZoomImageBtn.addEventListener('click', () => {
  const targetId = appState.contextMenuTargetId;
  hideImageContextMenu();
  if (!targetId) return;
  postToPreviewIframe('lhp:open-image-lightbox', { targetId });
});

els.ctxCopyImageBtn.addEventListener('click', () => {
  const targetId = appState.contextMenuTargetId;
  hideImageContextMenu();
  if (!targetId) return;
  postToPreviewIframe('lhp:extract-image', { targetId });
});

els.ctxPickImageBtn.addEventListener('click', () => {
  const targetId = appState.contextMenuTargetId;
  hideImageContextMenu();
  if (!targetId) return;
  postToPreviewIframe('lhp:pick-image-element', { targetId });
});

els.lightboxImg.addEventListener('load', () => {
  if (!lightboxState.open) return;
  if (els.lightboxImg.naturalWidth > 0 && els.lightboxImg.naturalHeight > 0) {
    lightboxState.naturalWidth = els.lightboxImg.naturalWidth;
    lightboxState.naturalHeight = els.lightboxImg.naturalHeight;
    updateLightboxMetaText();
  }
  resetLightboxToFit(false);
});

els.lightboxImg.addEventListener('error', () => {
  if (!lightboxState.open) return;
  if (
    !lightboxState.triedFallback &&
    lightboxState.targetId &&
    lightboxState.previewSrc &&
    !lightboxState.previewSrc.startsWith('data:')
  ) {
    lightboxState.triedFallback = true;
    postToPreviewIframe('lhp:lightbox-navigate', {
      targetId: lightboxState.targetId,
      forceDataUrl: true,
    });
    return;
  }
  els.lightboxImg.classList.add('hidden');
  els.lightboxFallback.textContent = lightboxState.externalUrl
    ? '该外链图片无法在预览面板直接加载，请点击「浏览器打开」查看'
    : '图片加载失败';
  els.lightboxFallback.classList.remove('hidden');
});

els.lightboxCloseBtn.addEventListener('click', () => closeImageLightbox());
els.lightboxZoomInBtn.addEventListener('click', () => zoomLightboxTo(lightboxState.scale * 1.25, undefined, undefined, true));
els.lightboxZoomOutBtn.addEventListener('click', () => zoomLightboxTo(lightboxState.scale / 1.25, undefined, undefined, true));
els.lightboxZoomResetBtn.addEventListener('click', () => resetLightboxToFit(true));
els.lightboxZoomActualBtn.addEventListener('click', () => toggleLightboxActualSize());
els.lightboxBgToggleBtn.addEventListener('click', () => toggleLightboxBg());
els.lightboxCopyBtn.addEventListener('click', async () => {
  await copyCurrentLightboxImage();
});
els.lightboxPrevBtn.addEventListener('click', () => navigateLightbox(-1));
els.lightboxNextBtn.addEventListener('click', () => navigateLightbox(1));

els.lightboxViewport.addEventListener(
  'wheel',
  (e) => {
    if (!lightboxState.open) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    zoomLightboxTo(lightboxState.scale * factor, e.clientX, e.clientY, false);
  },
  { passive: false }
);

els.lightboxImg.addEventListener('dblclick', (e) => {
  if (!lightboxState.open) return;
  e.preventDefault();
  e.stopPropagation();
  const isNearFit = Math.abs(lightboxState.scale - lightboxState.fitScale) < 0.02;
  if (isNearFit) {
    const targetScale = Math.max(lightboxState.fitScale * 2, 1);
    zoomLightboxTo(targetScale, e.clientX, e.clientY, true);
  } else {
    resetLightboxToFit(true);
  }
});

els.lightboxImg.addEventListener('pointerdown', (e) => {
  if (!lightboxState.open || e.button !== 0) return;
  e.preventDefault();
  lightboxState.dragging = true;
  lightboxState.movedDuringDrag = false;
  lightboxState.dragStartX = e.clientX;
  lightboxState.dragStartY = e.clientY;
  lightboxState.dragOriginTx = lightboxState.tx;
  lightboxState.dragOriginTy = lightboxState.ty;
  try {
    els.lightboxImg.setPointerCapture(e.pointerId);
  } catch {
    // 忽略指针捕获异常
  }
  updateLightboxTransform(false);
});

els.lightboxImg.addEventListener('pointermove', (e) => {
  if (!lightboxState.dragging) return;
  const dx = e.clientX - lightboxState.dragStartX;
  const dy = e.clientY - lightboxState.dragStartY;
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
    lightboxState.movedDuringDrag = true;
  }
  lightboxState.tx = lightboxState.dragOriginTx + dx;
  lightboxState.ty = lightboxState.dragOriginTy + dy;
  updateLightboxTransform(false);
});

function stopLightboxDrag(e: PointerEvent): void {
  if (!lightboxState.dragging) return;
  lightboxState.dragging = false;
  try {
    els.lightboxImg.releasePointerCapture(e.pointerId);
  } catch {
    // 忽略释放异常
  }
  updateLightboxTransform(false);
}

els.lightboxImg.addEventListener('pointerup', stopLightboxDrag);
els.lightboxImg.addEventListener('pointercancel', stopLightboxDrag);

els.lightboxViewport.addEventListener('click', (e) => {
  if (!lightboxState.open) return;
  if (lightboxState.movedDuringDrag) {
    lightboxState.movedDuringDrag = false;
    return;
  }
  if (e.target === els.lightboxViewport) {
    closeImageLightbox();
  }
});

window.addEventListener('mousedown', (e) => {
  const target = e.target as Node | null;
  if (!els.imageContextMenu.classList.contains('hidden')) {
    if (!target || !els.imageContextMenu.contains(target)) {
      hideImageContextMenu();
    }
  }
  if (!els.tabContextMenu.classList.contains('hidden')) {
    if (!target || !els.tabContextMenu.contains(target)) {
      hideTabContextMenu();
    }
  }
});

// 标签页与独立拆出按钮事件绑定
els.tabAddBtn.addEventListener('click', () => toggleDrawer(true));
els.tabList.addEventListener(
  'wheel',
  (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      els.tabList.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  },
  { passive: false }
);

els.openHostTabBtn.addEventListener('click', () => {
  const targetPath = appState.currentFile?.path || '';
  void openInHostFileTab(targetPath);
});

els.ctxTabPopout.addEventListener('click', () => {
  const targetPath = appState.tabContextMenuPath;
  hideTabContextMenu();
  if (targetPath) {
    void openInHostFileTab(targetPath);
  }
});

els.ctxTabReload.addEventListener('click', () => {
  const targetPath = appState.tabContextMenuPath;
  hideTabContextMenu();
  if (targetPath) {
    void activateTab(targetPath, { forceReload: true, preserveScroll: true, skipStatCheck: true });
  }
});

els.ctxTabCopyPath.addEventListener('click', async () => {
  const targetPath = appState.tabContextMenuPath;
  hideTabContextMenu();
  if (!targetPath) return;
  try {
    await navigator.clipboard.writeText(targetPath);
    setStatus('已复制文件绝对路径', 'ok');
  } catch {
    setStatus('剪贴板不可用，请手动复制输入框路径', 'error');
  }
});

els.ctxTabClose.addEventListener('click', () => {
  const targetPath = appState.tabContextMenuPath;
  hideTabContextMenu();
  if (targetPath) {
    void closeTabByPath(targetPath);
  }
});

els.ctxTabCloseOthers.addEventListener('click', () => {
  const targetPath = appState.tabContextMenuPath;
  hideTabContextMenu();
  if (!targetPath) return;
  const { removed, nextActivePath } = tabStore.closeOthers(targetPath);
  applyClosedTabsResult(removed, nextActivePath);
});

els.ctxTabCloseRight.addEventListener('click', () => {
  const targetPath = appState.tabContextMenuPath;
  hideTabContextMenu();
  if (!targetPath) return;
  const { removed, nextActivePath } = tabStore.closeToRight(targetPath);
  applyClosedTabsResult(removed, nextActivePath);
});

els.ctxTabCloseAll.addEventListener('click', () => {
  hideTabContextMenu();
  const { removed, nextActivePath } = tabStore.closeAll();
  applyClosedTabsResult(removed, nextActivePath);
});

els.popoverCloseBtn.addEventListener('click', () => closeAnnotationPopover());
els.popoverCancelBtn.addEventListener('click', () => closeAnnotationPopover());
els.popoverQuoteBtn.addEventListener('click', () => {
  const draft = appState.annotations.draft as AnnotationDraft | null;
  if (!draft || appState.annotations.editingId) return;
  void triggerQuoteAction(draft);
});
els.popoverSubmitBtn.addEventListener('click', () => void submitAnnotationPopover());
els.annotationTextarea.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    void submitAnnotationPopover();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeAnnotationPopover();
  }
});

els.viewportBtns.forEach((btn) => {
  btn.addEventListener('click', async () => {
    hideSelectionCapsule();
    const nextViewport = (btn.dataset.viewport || 'fill') as ViewportMode;
    appState.persistedState.viewportMode = nextViewport;
    applyViewportLayout();
    try {
      await callAppTool('app_update_state', { viewportMode: nextViewport });
    } catch {
      // 忽略状态写入失败
    }
  });
});

els.fitScaleCheckbox.addEventListener('change', async (e) => {
  hideSelectionCapsule();
  const checked = Boolean((e.target as HTMLInputElement).checked);
  appState.persistedState.fitScale = checked;
  applyViewportLayout();
  try {
    await callAppTool('app_update_state', { fitScale: checked });
  } catch {
    // 忽略状态写入失败
  }
});

els.autoReloadCheckbox.addEventListener('change', async (e) => {
  const checked = Boolean((e.target as HTMLInputElement).checked);
  appState.persistedState.autoReload = checked;
  els.autoReloadLabel.classList.toggle('on', checked);
  try {
    await callAppTool('app_update_state', { autoReload: checked });
  } catch {
    // 忽略状态写入失败
  }
});

els.reloadBtn.addEventListener('click', () => {
  if (appState.surfaceMode === 'file_viewer' && appState.fileViewerMeta && !appState.fileViewerMeta.resolvedPath) {
    void loadFileViewerResource(appState.fileViewerMeta.name, appState.fileViewerMeta.resourceUri, true);
    return;
  }
  if (appState.currentFile) {
    void openHtmlFile(appState.currentFile.path, true);
  } else {
    void runScan();
  }
});

els.copyPathBtn.addEventListener('click', async () => {
  const targetPath = appState.currentFile?.path || els.pathInput.value.trim();
  if (!targetPath) return;
  try {
    await navigator.clipboard.writeText(targetPath);
    const orig = els.copyPathBtn.textContent;
    els.copyPathBtn.textContent = '已复制';
    setStatus('已复制文件绝对路径', 'ok');
    setTimeout(() => {
      els.copyPathBtn.textContent = orig;
    }, 1400);
  } catch {
    setStatus('剪贴板不可用，请手动复制输入框路径', 'error');
  }
});

els.openExternalBtn.addEventListener('click', async () => {
  const targetPath = appState.currentFile?.path || els.pathInput.value.trim();
  if (!targetPath) {
    setStatus('请先选择或打开一个 HTML 文件', 'error');
    return;
  }
  els.openExternalBtn.disabled = true;
  try {
    await callAppTool('app_open_external', { filePath: targetPath });
    setStatus('已在外部浏览器打开', 'ok');
  } catch (err) {
    setStatus(err instanceof Error ? err.message : '外部浏览器打开失败', 'error');
  } finally {
    els.openExternalBtn.disabled = false;
  }
});

els.sourceSearchBtn.addEventListener('click', () => {
  sourceViewer.openSearch();
});

els.sourceWrapCheckbox.addEventListener('change', (e) => {
  const checked = Boolean((e.target as HTMLInputElement).checked);
  els.sourceWrapLabel.classList.toggle('on', checked);
  sourceViewer.setWordWrap(checked);
});

els.sourceCopyBtn.addEventListener('click', async () => {
  const content = sourceViewer.getContent();
  if (!content) return;
  try {
    await navigator.clipboard.writeText(content);
    const orig = els.sourceCopyBtn.textContent;
    els.sourceCopyBtn.textContent = '已复制';
    setStatus('已复制完整 HTML 源码', 'ok');
    setTimeout(() => {
      els.sourceCopyBtn.textContent = orig;
    }, 1400);
  } catch {
    setStatus('剪贴板不可用，请从编辑器选区复制', 'error');
  }
});

els.previewScroll.addEventListener('scroll', () => {
  hideSelectionCapsule();
  hideImageContextMenu();
});

window.addEventListener('keydown', (e) => {
  const active = document.activeElement;
  const tag = active?.tagName?.toUpperCase() || '';
  const isEditable =
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    Boolean((active as HTMLElement | null)?.isContentEditable);

  if (e.key === 'Escape') {
    if (lightboxState.open) {
      closeImageLightbox();
    } else if (appState.annotations.composerOpen) {
      closeAnnotationPopover();
    } else if (!els.tabContextMenu.classList.contains('hidden')) {
      hideTabContextMenu();
    } else if (!els.imageContextMenu.classList.contains('hidden')) {
      hideImageContextMenu();
    } else if (findState.open) {
      closeWebFindBar();
    } else if (appState.pickMode) {
      setPickMode(false);
      setStatus('已退出元素标注模式');
    } else {
      hideSelectionCapsule();
    }
    return;
  }

  // 应用内多标签页快捷键：Alt+[ / Alt+]
  if (
    appState.surfaceMode === 'aux_pane' &&
    !isEditable &&
    !lightboxState.open &&
    e.altKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    tabStore.size() > 1
  ) {
    if (e.key === '[') {
      e.preventDefault();
      const next = tabStore.stepActive(-1);
      if (next) void activateTab(next);
      return;
    }
    if (e.key === ']') {
      e.preventDefault();
      const next = tabStore.stepActive(1);
      if (next) void activateTab(next);
      return;
    }
  }

  const keyLower = e.key.toLowerCase();
  if (!lightboxState.open && appState.currentFile) {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && keyLower === 'f') {
      e.preventDefault();
      openFindForCurrentMode(getPendingShortSelection());
      return;
    }
    if (!isEditable && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '/') {
      e.preventDefault();
      openFindForCurrentMode(getPendingShortSelection());
      return;
    }
    if (
      appState.viewMode === 'web' &&
      (((e.metaKey || e.ctrlKey) && !e.altKey && keyLower === 'g') || e.key === 'F3') &&
      (findState.open || Boolean(findState.query))
    ) {
      e.preventDefault();
      stepWebFind(e.shiftKey ? -1 : 1);
      return;
    }
  }

  if (lightboxState.open) {
    if (e.defaultPrevented || isEditable) return;
    const lk = e.key.toLowerCase();
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      navigateLightbox(-1);
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      navigateLightbox(1);
      return;
    }
    if (e.key === '+' || e.key === '=') {
      e.preventDefault();
      zoomLightboxTo(lightboxState.scale * 1.25, undefined, undefined, true);
      return;
    }
    if (e.key === '-') {
      e.preventDefault();
      zoomLightboxTo(lightboxState.scale / 1.25, undefined, undefined, true);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      resetLightboxToFit(true);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && lk === 'c') {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        e.preventDefault();
        void copyCurrentLightboxImage();
      }
    }
    return;
  }

  if (e.defaultPrevented || isEditable) return;
  const pending = appState.annotations.pendingSelection;
  if (!pending) return;

  const k = e.key.toLowerCase();
  if (!e.metaKey && !e.ctrlKey && !e.altKey && k === 'c') {
    e.preventDefault();
    openAnnotationPopover(pending.draft, pending.rect, pending.isIframeCoord);
  } else if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && k === 'l') {
    e.preventDefault();
    void triggerQuoteAction(pending.draft);
  }
});

window.addEventListener('resize', () => {
  hideSelectionCapsule();
  hideImageContextMenu();
  applyViewportLayout();
  positionFindBar();
  if (lightboxState.open) {
    resetLightboxToFit(false);
  }
});

// 4. 2 秒自动热刷新轮询
let statPolling = false;
setInterval(async () => {
  if (
    document.hidden ||
    statPolling ||
    !appState.persistedState.autoReload ||
    !appState.currentFile?.path ||
    (appState.surfaceMode === 'file_viewer' && !appState.fileViewerMeta?.resolvedPath)
  ) {
    return;
  }
  statPolling = true;
  try {
    const statRes = await callAppTool<{ exists: boolean; fingerprint: string }>('app_stat_html', {
      filePath: appState.currentFile.path,
    });
    if (
      statRes.exists &&
      statRes.fingerprint &&
      appState.currentFingerprint &&
      statRes.fingerprint !== appState.currentFingerprint
    ) {
      if (appState.annotations.composerOpen || lightboxState.open) {
        appState.pendingReloadAfterCompose = true;
        setStatus(
          lightboxState.open
            ? '检测到文件更新，关闭大图预览后自动刷新'
            : '检测到文件更新，提交或取消批注后自动刷新'
        );
        return;
      }
      appState.currentFingerprint = statRes.fingerprint;
      const activeTab = appState.surfaceMode === 'aux_pane' ? tabStore.getActive() : undefined;
      if (activeTab) {
        activeTab.fingerprint = statRes.fingerprint;
        activeTab.sourceCache = null;
        activeTab.preserveScrollOnNextLoad = true;
        activeTab.pendingScrollRestore = await captureIframeScrollAsync(activeTab.iframeEl);
        if (activeTab.iframeEl) {
          activeTab.iframeEl.src = buildIframeSrc(activeTab.previewUrl);
        }
      } else {
        findState.preserveScrollOnNextLoad = true;
        appState.pendingScrollRestore = await captureIframeScrollAsync();
        els.iframe.src = buildIframeSrc(appState.currentPreviewUrl);
      }
      if (appState.viewMode === 'source') {
        await loadSourceForCurrentFile();
      }
      setStatus(`检测到变更，已自动热刷新 (${new Date().toLocaleTimeString()})`, 'ok');
    }
  } catch {
    // 忽略单次探测异常
  } finally {
    statPolling = false;
  }
}, 2000);

// 5. 连接 MCP App 宿主
(async () => {
  try {
    await app.connect();
    appState.hostCapabilities = app.getHostCapabilities();
    applyHostContext(app.getHostContext());
    updateAnnotationHostTip();

    // 若宿主由 entrypoint 打开但未及时投递 toolresult，350ms 后主动兜底拉取一次列表
    setTimeout(() => {
      if (!appState.hasReceivedInitialResult) {
        void runScan();
      }
    }, 350);
  } catch (err) {
    setStatus(`MCP App 连接失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
  }
})();
