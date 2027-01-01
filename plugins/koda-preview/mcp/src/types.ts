/**
 * 反重力 Koda 预览共享类型定义
 */

export interface KodaTimelineRef {
  id: string;
  href: string;
  name: string;
  isDefault: boolean;
}

export interface KodaProjectSummary {
  projectKey: string;
  projectId: string;
  displayName: string;
  rootPath: string;
  sourceRoot: string;
  createdAt: string | null;
  updatedAt: string;
  timelines: KodaTimelineRef[];
  defaultTimelineHref: string | null;
}

export type KodaClipKind = 'video' | 'image' | 'audio' | 'component';

export interface KodaClip {
  id: string;
  tag: string;
  kind: KodaClipKind;
  src: string;
  /** 可直接用于浏览器播放/加载的相对或绝对路径 URL */
  mediaUrl: string | null;
  compositionSrc: string | null;
  /** 可直接用于同源 iframe 加载的组件 URL */
  componentUrl: string | null;
  backend: string | null;
  start: number;
  duration: number;
  end: number;
  mediaStart: number;
  playbackStart: number;
  playbackRate: number;
  volume: number;
  fadeIn: number;
  fadeOut: number;
  label: string;
  muted: boolean;
  disabled: boolean;
  inlineStyle: string;
  variables: Record<string, unknown>;
  /** 是否包含 Koda 原生 GPU 特效/转场/变速曲线 */
  hasNativeEffects: boolean;
  nativeEffectHints: string[];
  /** 是否为当前轻量预览引擎不支持直接渲染的组件 backend（非 web） */
  unsupportedBackend: boolean;
  /** 对应本地绝对路径（仅用于校验，不对前端暴露无关磁盘信息） */
  resolvedPath: string | null;
  fileExists: boolean | null;
  fileSize: number | null;
}

export interface KodaTrack {
  id: string;
  name: string;
  index: number;
  /** 叠层层级：DOM 越靠前越高 */
  zIndex: number;
  hidden: boolean;
  muted: boolean;
  locked: boolean;
  clips: KodaClip[];
}

export interface KodaAssetStats {
  totalUniqueFiles: number;
  existingFiles: number;
  missingFiles: string[];
  videoFiles: number;
  imageFiles: number;
  audioFiles: number;
  componentSources: number;
  totalBytes: number;
}

export interface KodaTimelineData {
  href: string;
  name: string;
  title: string;
  fps: number;
  width: number;
  height: number;
  duration: number;
  styleText: string;
  tracks: KodaTrack[];
  assets: KodaAssetStats;
  warnings: string[];
  hasNativeEffects: boolean;
  hasUnsupportedBackend: boolean;
}

export interface KodaProjectPayload {
  project: KodaProjectSummary;
  timeline: KodaTimelineData;
  /** 前端请求媒体/组件资源的基准路径前缀 */
  mediaBaseUrl: string;
  sourceBaseUrl: string;
}

export interface KodaCliDiagnostic {
  code?: string;
  severity?: string;
  message?: string;
  file?: string;
  line?: number;
  column?: number;
  [key: string]: unknown;
}

export interface KodaCliCheckResult {
  ok: boolean;
  diagnostics: KodaCliDiagnostic[];
  raw?: string;
  error?: string;
}

export interface KodaValidationResult {
  available: boolean;
  cliPath: string | null;
  reason?: string;
  checkedAt: string;
  projectKey: string;
  lint: KodaCliCheckResult | null;
  validate: KodaCliCheckResult | null;
}

export interface KodaLaunchResult {
  ok: boolean;
  action: 'koda' | 'finder';
  launched: boolean;
  projectPath: string;
  displayName: string;
  message: string;
  fallbackUsed?: boolean;
  error?: string;
}
