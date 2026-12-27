/**
 * 反重力 Obsidian 预览 (Local Obsidian Preview) 前后端共享类型契约
 *
 * 实测宿主行为说明：
 * - Antigravity 对 type: 'file' + extensions: ['.md', '.markdown', '.MD', '.MARKDOWN'] 直接接管成功。
 * - 宿主传入 args.file = { name, resourceUri: 'antigravity-file://<uuid>/<url-encoded-path>' }。
 * - 前端通过 app.request({ method: 'resources/read', params: { uri } }) 可直接读取原始 Markdown 文本。
 */

/** 主题模式 */
export type ThemeMode = 'light' | 'dark' | 'system';

/** Mermaid 图表默认渲染风格 */
export type MermaidStyle = 'beautiful' | 'classic' | 'handDrawn';

/** 正文阅读宽度模式 */
export type WidthMode = 'comfortable' | 'wide' | 'full';

/** 视图模式：阅读 / 源码 */
export type ViewMode = 'read' | 'source';

/** 启动模式 */
export type AppMode = 'file_viewer' | 'aux_pane' | 'global';

/** Vault 文件种类分类（用于全文档浏览与跨插件联动） */
export type FileKind = 'markdown' | 'image' | 'video' | 'audio' | 'html' | 'pdf' | 'code' | 'text' | 'other';

/** 左侧目录树筛选范围 */
export type TreeScope = 'all' | 'markdown' | 'media';

/** 左侧目录面板显示模式：浮动抽屉 / 停靠分栏 */
export type SidebarMode = 'floating' | 'docked';

/** 支持接管的 Markdown 扩展名 */
export const SUPPORTED_MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.MD', '.MARKDOWN'] as const;

/** MCP UI Resource URI */
export const UI_RESOURCE_URI = 'ui://local-obsidian-preview/app.html';

/** 本地 HTTP 服务离线 vendor 路由前缀 */
export const VENDOR_URL_PREFIX = '/__vendor__/';

/** dist/ui.html 轻量化目标上限（2 MiB） */
export const TARGET_UI_HTML_BYTES = 2 * 1024 * 1024;

/** MCP App 单文件硬上限（10 MiB） */
export const MAX_UI_HTML_BYTES = 10 * 1024 * 1024;

/** Vault 目录树节点 */
export interface VaultTreeNode {
  /** 文件或目录名 */
  name: string;
  /** 本地绝对路径 */
  path: string;
  /** 相对 Vault 根目录的路径（正斜杠分隔） */
  relPath: string;
  /** 是否为目录 */
  isDir: boolean;
  /** 子节点列表（目录才有） */
  children?: VaultTreeNode[];
  /** 文件扩展名（小写含点，如 .md） */
  ext?: string;
  /** 文件种类分类（v1.1.0 全文档浏览） */
  fileKind?: FileKind;
  /** 目录是否包含可浏览子项（懒加载目录树使用） */
  hasChildren?: boolean;
  /** 目录子节点是否已加载完成（懒加载目录树使用） */
  loaded?: boolean;
  /** 文件字节数 */
  size?: number;
  /** 修改时间戳（毫秒） */
  mtimeMs?: number;
}

/** Markdown 文档元数据记录 */
export interface MarkdownDocRecord {
  /** 本地绝对路径 */
  path: string;
  /** 相对 Vault 根目录的路径（正斜杠分隔） */
  relPath: string;
  /** 所属 Vault 或工作区根目录绝对路径 */
  vaultRoot: string;
  /** Vault 名称（根目录文件夹名） */
  vaultName: string;
  /** 文件名（含扩展名） */
  name: string;
  /** 文档展示标题（优先取 frontmatter title 或首个 H1，否则去扩展名文件名） */
  title: string;
  /** 文件字节数 */
  size: number;
  /** 修改时间戳（毫秒） */
  mtimeMs: number;
  /** 内容指纹（用于 2 秒自动热刷新与变更检测） */
  fingerprint: string;
  /** Obsidian 深链（obsidian://open?vault=...&file=...） */
  obsidianUri: string;
}

/** 解析后的 YAML Frontmatter 数据 */
export interface FrontmatterData {
  /** 原始 YAML 文本（不含两端 --- 分隔线） */
  raw: string;
  /** 结构化键值字段 */
  fields: Record<string, unknown>;
  /** 归一化后的标签列表（已去除前导 #） */
  tags: string[];
}

/** 目录标题项（供右侧悬浮进度导览线使用） */
export interface TocHeading {
  /** 稳定锚点 ID（支持中文，重名自动加 -1 / -2） */
  id: string;
  /** 标题层级（1–6，导览线默认展示 1–4） */
  level: number;
  /** 纯文本标题 */
  text: string;
}

/** 全屏灯箱条目（图片或 Mermaid 图表） */
export interface LightboxItem {
  /** 唯一标识（与 DOM data-lightbox-id 对应） */
  id: string;
  /** 条目类型 */
  kind: 'image' | 'mermaid';
  /** 图片完整 URL（kind === 'image' 时提供） */
  src?: string;
  /** Mermaid 渲染后的 SVG 字符串（kind === 'mermaid' 时提供） */
  svgHtml?: string;
  /** 替代文本或标题 */
  alt: string;
  /** 图注说明 */
  caption?: string;
  /** 原始引用路径或源标识 */
  sourcePath?: string;
  /** 原始宽度（可选） */
  width?: number;
  /** 原始高度（可选） */
  height?: number;
}

/** 批注类型：批注评论 / 直接引用 */
export type AnnotationKind = 'comment' | 'quote';

/** 批注目标类型 */
export type AnnotationTargetType = 'text' | 'image' | 'mermaid' | 'source';

/** 单条批注或引用记录 */
export interface AnnotationItem {
  /** 唯一 ID */
  id: string;
  /** 所属文档绝对路径 */
  filePath: string;
  /** 所属文档相对路径 */
  relPath: string;
  /** 批注类型 */
  kind: AnnotationKind;
  /** 目标类型 */
  targetType: AnnotationTargetType;
  /** 用户输入的批注正文（quote 类型通常为空字符串） */
  text: string;
  /** 被引用或标注的原文片段 / 图片描述 */
  quote: string;
  /** 所在章节标题上下文 */
  headingContext?: string;
  /** 图片资源 URL（image/mermaid 可选） */
  imageSrc?: string;
  /** 源码起始行号（1-based，可选） */
  lineStart?: number;
  /** 源码结束行号（1-based，可选） */
  lineEnd?: number;
  /** 创建时间 ISO 字符串 */
  createdAt: string;
  /** 更新时间 ISO 字符串 */
  updatedAt: string;
}

/** 浮动查找条记忆位置 */
export interface FindBarPosition {
  /** 距右边缘像素值 */
  right: number;
  /** 距顶部像素值 */
  top: number;
}

/** 持久化用户偏好与历史状态（存储于 --data-dir） */
export interface PersistedState {
  /** 最近打开的 Vault 根目录列表 */
  recentVaults: string[];
  /** 最近打开的文档绝对路径列表 */
  recentFiles: string[];
  /** 上次打开的文档绝对路径 */
  lastFile?: string | null;
  /** 是否开启 2 秒自动热刷新 */
  autoReload: boolean;
  /** 正文阅读宽度模式 */
  widthMode: WidthMode;
  /** 亮暗主题模式 */
  themeMode: ThemeMode;
  /** 左侧 Vault 目录树是否展开 */
  sidebarOpen: boolean;
  /** 右侧悬浮进度导览线是否图钉固定 */
  tocPinned: boolean;
  /** 左侧目录树筛选范围（默认 all） */
  treeScope?: TreeScope;
  /** 左侧目录面板显示模式（默认 floating 浮动抽屉，可切换 docked 停靠分栏） */
  sidebarMode?: SidebarMode;
  /** 左侧目录面板宽度（像素，默认 280，支持拖拽调宽） */
  sidebarWidth?: number;
  /** 是否开启可见式内联媒体画廊预览（默认 true） */
  inlineMediaPreview?: boolean;
  /** Mermaid 图表默认渲染风格（默认 beautiful：精致现代 + 官方兜底） */
  mermaidStyle?: MermaidStyle;
  /** 浮动页内查找条位置 */
  findBarPos?: FindBarPosition | null;
}

/** 本地 HTTP 服务静态资源挂载条目 */
export interface AssetEntry {
  /** 资源种类 */
  kind: 'vendor' | 'vault' | 'file';
  /** 本地磁盘绝对路径 */
  absPath: string;
  /** 对外暴露的 HTTP 挂载路径（含前缀） */
  mountUrl: string;
  /** 相对路径或资源标识 */
  relPath: string;
}

/** 宿主文件查看器传入的初始文件描述符 */
export interface FileViewerIncoming {
  /** 文件名 */
  name: string;
  /** 宿主资源 URI（如 antigravity-file://<uuid>/<url-encoded-path>） */
  resourceUri: string;
}

/** 完整文档载荷（preview_obsidian / app_open_document 返回） */
export interface DocumentPayload {
  /** 本地 127.0.0.1 HTTP 服务源（如 http://127.0.0.1:49152） */
  assetOrigin: string;
  /** 当前 Vault 或工作区根目录绝对路径 */
  vaultRoot: string;
  /** Vault 名称 */
  vaultName: string;
  /** 是否检测到真实 .obsidian 目录 */
  hasObsidianConfig: boolean;
  /** 当前打开的文档元数据 */
  doc: MarkdownDocRecord;
  /** 原始 Markdown 文本内容 */
  content: string;
  /** Vault 目录树 */
  vaultTree: VaultTreeNode[];
  /** 为 true 时表示首屏已跳过目录树扫描，前端可在空闲或展开侧栏时再懒拉取 */
  vaultTreeDeferred?: boolean;
  /** 最新持久化状态 */
  state: PersistedState;
  /** 附件挂载基础 URL 前缀（如 http://127.0.0.1:49152/vault/<mountId>/） */
  resolveAssetPrefixUrl: string;
  /** Obsidian 深链 */
  obsidianUri: string;
  /** 当前运行模式 */
  mode: AppMode;
  /** 上次阅读位置（跨会话记忆） */
  readingProgress?: ReadingProgressEntry | null;
  /** 上次悬浮小窗与默认播放偏好快照（跨会话恢复） */
  mediaSession?: RestoredMediaSession;
}

/** view_obsidian_file 工具首屏返回载荷 */
export interface FileViewerInitPayload {
  /** 固定为 file_viewer */
  mode: 'file_viewer';
  /** 本地 HTTP 服务源（用于加载 /__vendor__/ 离线库） */
  assetOrigin: string;
  /** 宿主传入的文件描述 */
  fileViewer: FileViewerIncoming;
  /** 当前持久化状态 */
  state: PersistedState;
}

/** 工具首屏统一载荷类型 */
export type ToolInitialPayload = DocumentPayload | FileViewerInitPayload;

/** WikiLink / 相对路径链接解析结果 */
export interface ResolvedLinkResult {
  /** 是否成功命中目标 */
  found: boolean;
  /** 目标本地绝对路径 */
  targetPath?: string;
  /** 相对 Vault 根目录的路径 */
  relPath?: string;
  /** 解析出的标题锚点（#章节） */
  heading?: string;
  /** 是否为 Markdown 文档 */
  isMarkdown?: boolean;
  /** 是否为静态附件（图片/视频/音频/PDF 等） */
  isAsset?: boolean;
  /** 附件可直接访问的本地 HTTP URL */
  assetUrl?: string;
  /** 目标文件种类分类（v1.1.0） */
  fileKind?: FileKind;
  /** 目标文件标准 file:// URI（便于跨插件联动打开） */
  fileUri?: string;
  /** 多重名候选路径列表 */
  candidates?: string[];
}

/** 外部打开动作 */
export type ExternalOpenAction = 'obsidian' | 'finder' | 'default' | 'url' | 'app' | 'standalone';

/** 本机打开方式应用描述（支持 macOS 默认标记与 Bundle ID） */
export interface OpenWithAppItem {
  /** 应用显示名 */
  name: string;
  /** 本地 .app 绝对路径 */
  path: string;
  /** macOS Bundle ID */
  bundleId: string;
  /** 是否为系统默认关联应用 */
  isDefault: boolean;
}

/** 枚举本机播放器入参 */
export interface ListOpenAppsInput {
  filePath: string;
  vaultRoot?: string;
}

/** 枚举本机播放器结果 */
export interface ListOpenAppsResult {
  filePath: string;
  defaultApp: OpenWithAppItem | null;
  apps: OpenWithAppItem[];
  canReveal: boolean;
}

/** 进度接力至反重力影音预览插件入参 */
export interface HandoffMediaPluginInput {
  filePath: string;
  vaultRoot?: string;
  currentTimeSec?: number;
}

/** 进度接力至反重力影音预览插件结果 */
export interface HandoffMediaPluginResult {
  ok: boolean;
  filePath: string;
  fileUri: string;
  syncedSeconds?: number;
}

/** 外部打开应用描述 */
export interface ExternalOpenApp {
  /** 应用显示名 */
  name: string;
  /** 应用路径 */
  path: string;
  /** macOS Bundle ID（可选） */
  bundleId?: string;
}

/* ========================= App-only MCP 工具入参/出参 ========================= */

export interface ResolveFileByContentInput {
  fileName: string;
  sha256: string;
  byteLength: number;
  resourceUri?: string;
  /** 为 true 时命中即直接附带完整 documentPayload，省去二次往返 */
  includeDocument?: boolean;
}

export interface ResolveFileByContentResult {
  found: boolean;
  filePath?: string;
  vaultRoot?: string;
  vaultName?: string;
  hasObsidianConfig?: boolean;
  matchedBy?: 'roots' | 'recent' | 'spotlight' | 'brain' | 'unique_name';
  /** includeDocument=true 且命中时返回的完整文档载荷 */
  documentPayload?: DocumentPayload;
}

export interface OpenDocumentInput {
  filePath: string;
  vaultRoot?: string;
  /** 同 Vault 内切换文档时可传 false 跳过全量目录树重扫 */
  includeTree?: boolean;
}

/** 原地打开任意支持文件入参（v1.3.0 全格式工作台） */
export interface OpenFileInput {
  filePath: string;
  vaultRoot?: string;
}

/** 原地预览任意非 Markdown 文件载荷（v1.3.0 全格式工作台） */
export interface UniversalFilePayload {
  /** 本地 127.0.0.1 HTTP 服务源 */
  assetOrigin: string;
  /** 当前 Vault 或工作区根目录绝对路径 */
  vaultRoot: string;
  /** Vault 名称 */
  vaultName: string;
  /** 是否检测到真实 .obsidian 目录 */
  hasObsidianConfig: boolean;
  /** 文件种类分类 */
  fileKind: FileKind;
  /** 文件本地绝对路径 */
  path: string;
  /** 相对 Vault 根目录的路径（正斜杠分隔） */
  relPath: string;
  /** 文件名（含扩展名） */
  name: string;
  /** 扩展名（小写含点） */
  ext: string;
  /** 文件字节数 */
  size: number;
  /** 修改时间戳（毫秒） */
  mtimeMs: number;
  /** 本地 HTTP 服务可访问 URL */
  assetUrl: string;
  /** 标准 file:// URI（用于跨插件独立标签联动） */
  fileUri: string;
  /** Obsidian 深链（可选） */
  obsidianUri?: string;
  /** 代码/纯文本/HTML 源码内容（可选） */
  textContent?: string;
  /** 文本内容因体积上限截断时为 true */
  textTruncated?: boolean;
  /** 共享账本中记录的上次播放秒数（仅视频/音频） */
  savedProgressSec?: number;
  /** 默认播放偏好（倍速/音量/静音） */
  mediaPref?: MediaPlaybackPref;
}

/* ========================= 跨会话进度持久化类型 ========================= */

/** Markdown 文档阅读位置记录 */
export interface ReadingProgressEntry {
  fileId: string;
  filePath: string;
  mtimeMs: number;
  scrollTop: number;
  scrollRatio: number;
  activeHeadingId?: string;
  updatedAt: number;
}

/** 音视频默认播放偏好 */
export interface MediaPlaybackPref {
  playbackRate: number;
  volume: number;
  muted: boolean;
}

/** 悬浮小窗快照（落盘） */
export interface MiniPlayerSnapshot {
  active: boolean;
  filePath: string;
  kind: 'video' | 'audio';
  title: string;
  rawTarget?: string;
  currentTimeSec: number;
  playbackRate: number;
  size: 's' | 'm' | 'l';
  customPos?: { left: number; top: number } | null;
  updatedAt: number;
}

/** 带可访问 assetUrl 的悬浮小窗恢复快照 */
export interface RestoredMiniPlayerSnapshot extends MiniPlayerSnapshot {
  assetUrl: string;
}

/** 落盘的媒体会话快照 */
export interface MediaSessionSnapshot {
  pref: MediaPlaybackPref;
  miniPlayer: MiniPlayerSnapshot | null;
}

/** 返回给前端的媒体会话恢复载荷 */
export interface RestoredMediaSession {
  pref: MediaPlaybackPref;
  miniPlayer: RestoredMiniPlayerSnapshot | null;
}

/** sendBeacon / app_save_progress 共用的增量进度载荷 */
export interface ProgressBeaconPayload {
  media?: {
    filePath: string;
    currentTimeSec: number;
    durationSec?: number;
  };
  reading?: {
    filePath: string;
    scrollTop: number;
    scrollRatio: number;
    activeHeadingId?: string;
  };
  session?: {
    pref?: Partial<MediaPlaybackPref>;
    miniPlayer?: MiniPlayerSnapshot | null;
  };
}

export interface ListDirInput {
  vaultRoot: string;
  /** 相对 Vault 根目录的子目录路径（空或省略表示根目录） */
  relDir?: string;
  /** 过滤范围（默认 all） */
  scope?: TreeScope;
}

export interface ListDirResult {
  vaultRoot: string;
  relDir: string;
  entries: VaultTreeNode[];
  /** 子项过多发生截断时为 true */
  truncated?: boolean;
}

export interface SearchFilesInput {
  vaultRoot: string;
  query: string;
  scope?: TreeScope;
  limit?: number;
}

export interface SearchFilesResult {
  vaultRoot: string;
  query: string;
  total: number;
  items: VaultTreeNode[];
}

export interface ResolveLinkInput {
  link: string;
  sourceFilePath: string;
  vaultRoot?: string;
}

export interface ReadEmbedInput {
  target: string;
  sourceFilePath: string;
  vaultRoot?: string;
  heading?: string;
}

export interface ReadEmbedResult {
  found: boolean;
  targetPath?: string;
  relPath?: string;
  title?: string;
  content?: string;
  heading?: string;
  obsidianUri?: string;
  error?: string;
}

export interface StatDocumentInput {
  filePath: string;
}

export interface StatDocumentResult {
  exists: boolean;
  fingerprint?: string;
  size?: number;
  mtimeMs?: number;
}

export interface GetVaultTreeInput {
  vaultRoot?: string;
  refresh?: boolean;
  /** 过滤范围（默认 all） */
  scope?: TreeScope;
  /** 当前打开文档绝对路径（用于按需展开祖先目录） */
  activeFilePath?: string;
}

export interface GetVaultTreeResult {
  vaultRoot: string;
  vaultName: string;
  hasObsidianConfig: boolean;
  vaultTree: VaultTreeNode[];
}

/** 更新持久化偏好入参（含 sidebarMode / sidebarWidth / inlineMediaPreview） */
export type UpdateStateInput = Partial<PersistedState>;

export interface CopyImageInput {
  /** base64 Data URL（如 data:image/png;base64,...）或二选一 */
  dataUrl?: string;
  /** 本地图片绝对路径或二选一 */
  filePath?: string;
}

export interface CopyImageResult {
  ok: boolean;
  message?: string;
}

export interface OpenExternalInput {
  action: ExternalOpenAction;
  filePath?: string;
  url?: string;
  vaultRoot?: string;
  appPath?: string;
  bundleId?: string;
}

export interface OpenExternalResult {
  ok: boolean;
  message?: string;
}

/* ========================= 渲染引擎辅助类型 ========================= */

/** Markdown 引擎解析输出 */
export interface MarkdownRenderResult {
  /** 渲染后的安全 HTML 字符串 */
  html: string;
  /** 解析出的 Frontmatter（无则为 null） */
  frontmatter: FrontmatterData | null;
  /** 提取的标题目录列表 */
  toc: TocHeading[];
  /** 是否包含 Mermaid 代码块 */
  hasMermaid: boolean;
  /** 是否包含数学公式 */
  hasMath: boolean;
  /** 初始收集的图片灯箱条目 */
  lightboxItems: LightboxItem[];
  /** 提取到的文档标题（优先 frontmatter.title 或首个 H1） */
  derivedTitle?: string;
}

/** 渲染器解析资源 URL 的回调签名 */
export type ResolveAssetUrlFn = (rawSrc: string) => string;

/** 默认持久化状态 */
export const DEFAULT_PERSISTED_STATE: PersistedState = {
  recentVaults: [],
  recentFiles: [],
  lastFile: null,
  autoReload: true,
  widthMode: 'comfortable',
  themeMode: 'system',
  sidebarOpen: true,
  tocPinned: false,
  treeScope: 'all',
  sidebarMode: 'floating',
  sidebarWidth: 280,
  inlineMediaPreview: true,
  mermaidStyle: 'beautiful',
  findBarPos: null,
};
