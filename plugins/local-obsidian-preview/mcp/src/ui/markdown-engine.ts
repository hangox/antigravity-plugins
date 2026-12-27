/**
 * 反重力 Obsidian 预览 —— Markdown / Obsidian 渲染引擎
 *
 * 设计要点：
 * 1. 核心解析函数 parseMarkdownToHtml 保持纯函数与零 DOM 依赖，可直接在 Bun 单测环境运行。
 * 2. 所有 Obsidian 专属语法与数学公式均在保护 fenced code block / inline code 后预处理，避免误伤。
 * 3. highlight.js + 40 语言已拆离至 /__vendor__/hljs/hljs-bundle.js，按需在浏览器端延迟高亮，大幅瘦身主包。
 * 4. 重型运行时依赖（mermaid / katex / hljs 脚本与主题 CSS）由 enhanceRenderedDocument 通过
 *    assetOrigin + '/__vendor__/...' 按需动态加载，零外网依赖且防止重复注入。
 */

import yaml from 'js-yaml';
import { Marked, type RendererObject, type Token, type Tokens } from 'marked';
import type {
  FrontmatterData,
  LightboxItem,
  MarkdownRenderResult,
  MermaidStyle,
  ResolveAssetUrlFn,
  TocHeading,
} from '../types';
import { renderMediaIconSvg } from './media-icons';

/* ========================= 代码语言别名归一化 ========================= */

const LANG_ALIAS_MAP: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  sh: 'bash',
  zsh: 'bash',
  fish: 'bash',
  console: 'shell',
  py: 'python',
  py3: 'python',
  kt: 'kotlin',
  kts: 'kotlin',
  rs: 'rust',
  golang: 'go',
  cs: 'csharp',
  'c#': 'csharp',
  'c++': 'cpp',
  cc: 'cpp',
  h: 'c',
  hpp: 'cpp',
  objc: 'objectivec',
  'obj-c': 'objectivec',
  mm: 'objectivec',
  yml: 'yaml',
  toml: 'ini',
  env: 'ini',
  conf: 'nginx',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  xhtml: 'xml',
  vue: 'xml',
  md: 'markdown',
  patch: 'diff',
  docker: 'dockerfile',
  rb: 'ruby',
  pl: 'perl',
  ps1: 'powershell',
  pwsh: 'powershell',
  make: 'makefile',
  mk: 'makefile',
  text: 'plaintext',
  txt: 'plaintext',
  plain: 'plaintext',
  log: 'plaintext',
  jsonc: 'json',
  json5: 'json',
  gql: 'graphql',
};

function normalizeCodeLang(rawLang: string): string {
  const token = (rawLang || '').trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!token) return '';
  return LANG_ALIAS_MAP[token] ?? token;
}

/* ========================= 导出选项类型 ========================= */

export interface ParseMarkdownOptions {
  /** 将文档内的相对图片/媒体路径转换为可访问 URL */
  resolveAssetUrl?: ResolveAssetUrlFn;
  /** 是否自动在正文顶部附加可折叠 YAML Frontmatter 属性卡片，默认 true */
  includeFrontmatterCard?: boolean;
}

export interface EmbedResolvePayload {
  found: boolean;
  title?: string;
  content?: string;
  relPath?: string;
  heading?: string;
  error?: string;
}

export interface EnhanceDocumentOptions {
  /** 本地 127.0.0.1 HTTP 服务源，如 http://127.0.0.1:49152 */
  assetOrigin: string;
  /** 当前是否为暗色主题 */
  isDark: boolean;
  /** 是否存在 Mermaid 图表 */
  hasMermaid?: boolean;
  /** 是否存在数学公式 */
  hasMath?: boolean;
  /** 是否存在代码块（未指定时自动探测） */
  hasCode?: boolean;
  /** 异步读取 ![[子笔记]] 内容 */
  resolveEmbed?: (target: string, heading?: string) => Promise<EmbedResolvePayload>;
  /** 展开嵌入子笔记时用于解析其中附件 URL */
  resolveAssetUrl?: ResolveAssetUrlFn;
  /** 点击图片或 Mermaid 放大按钮回调 */
  onOpenLightbox?: (id: string) => void;
  /** 复制文本回调（未提供时默认使用 navigator.clipboard） */
  onCopyText?: (text: string) => Promise<void> | void;
  /** 是否自动在正文媒体链接下方生成可见式预览画廊（默认 true） */
  inlineMediaPreview?: boolean;
  /** Mermaid 图表默认渲染风格（默认 beautiful） */
  mermaidStyle?: MermaidStyle;
  /** 切换 Mermaid 渲染风格回调 */
  onMermaidStyleChange?: (style: MermaidStyle) => void;
  /** 嵌入笔记最大递归深度（默认 3） */
  maxEmbedDepth?: number;
  /** 当前嵌入深度（内部递归使用） */
  _embedDepth?: number;
  /** 已访问嵌入目标集合（防循环引用） */
  _embedVisited?: Set<string>;
}

/* ========================= 通用转义与工具 ========================= */

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/\r?\n/g, '&#10;');
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** 去除行内 Markdown 与 HTML 标签，得到用于 slug/TOC/列宽测算的纯文本 */
function stripInlineMarkup(raw: string): string {
  let text = raw;
  // 去掉 HTML 标签但将 <br> 转为空格
  text = text.replace(/<br\s*\/?>/gi, ' ');
  text = text.replace(/<[^>]+>/g, '');
  // 去掉图片语法保留 alt
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  // 去掉链接语法保留文字
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // 去掉 WikiLink 保留别名或目标
  text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2');
  text = text.replace(/\[\[([^\]]+)\]\]/g, '$1');
  // 去掉粗斜体、删除线、高亮、行内代码标记
  text = text.replace(/`([^`]*)`/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/\*([^*]+)\*/g, '$1');
  text = text.replace(/_([^_]+)_/g, '$1');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/==([^=]+)==/g, '$1');
  return decodeHtmlEntities(text).replace(/\s+/g, ' ').trim();
}

/** 生成稳定且支持中文的标题锚点 slug */
export function slugifyHeading(text: string): string {
  const plain = stripInlineMarkup(text).toLowerCase();
  const cleaned = plain
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    // 保留中文、英文字母、数字、空格与连字符
    .replace(/[^\p{L}\p{N}\s\-_]/gu, ' ')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'section';
}

/** 计算字符串显示宽度（中文/全角约按 2 计，ASCII 按 1 计） */
function visualWidth(str: string): number {
  let width = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x20000 && code <= 0x2fffd) ||
      (code >= 0x1f300 && code <= 0x1faff)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

function defaultResolveAssetUrl(rawSrc: string): string {
  return rawSrc;
}

function isExternalUrl(href: string): boolean {
  return /^(?:https?:|mailto:|tel:)/i.test(href.trim());
}

function isDangerousUrl(url: string): boolean {
  const cleaned = url.replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
  if (cleaned.startsWith('javascript:') || cleaned.startsWith('vbscript:')) {
    return true;
  }
  if (cleaned.startsWith('data:') && !cleaned.startsWith('data:image/')) {
    return true;
  }
  return false;
}

/* ========================= HTML 安全清洗（零 DOM 依赖） ========================= */

const ALLOWED_HTML_TAGS = new Set([
  'br',
  'hr',
  'sup',
  'sub',
  'kbd',
  'mark',
  'details',
  'summary',
  'span',
  'div',
  'p',
  'a',
  'em',
  'strong',
  'b',
  'i',
  'u',
  's',
  'del',
  'ins',
  'code',
  'small',
  'abbr',
  'cite',
  'q',
  'img',
]);

const STRIP_WITH_CONTENT_TAGS =
  /<(script|style|iframe|object|embed|form|textarea|select|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

const STRIP_VOID_DANGEROUS_TAGS = /<(script|style|iframe|object|embed|form|input|button|textarea|select|link|meta|base)\b[^>]*\/?>/gi;

const ALLOWED_ATTRS_BY_TAG = new Set([
  'class',
  'id',
  'title',
  'href',
  'src',
  'alt',
  'width',
  'height',
  'open',
  'target',
  'rel',
  'loading',
  'lang',
  'dir',
  'aria-label',
  'aria-hidden',
  'role',
  'colspan',
  'rowspan',
  'align',
]);

function sanitizeAttributes(tagName: string, rawAttrs: string): string {
  if (!rawAttrs.trim()) return '';
  const result: string[] = [];
  const attrRegex = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(rawAttrs)) !== null) {
    const attrName = match[1].toLowerCase();
    const attrVal = match[2] ?? match[3] ?? match[4] ?? '';

    // 拦截所有内联事件处理器（onerror、onclick 等）
    if (attrName.startsWith('on')) continue;
    // 拦截 style 表达式或无关属性，仅允许白名单与 data-*
    if (!ALLOWED_ATTRS_BY_TAG.has(attrName) && !attrName.startsWith('data-')) continue;

    if ((attrName === 'href' || attrName === 'src' || attrName === 'data-external-href') && isDangerousUrl(attrVal)) {
      continue;
    }

    if (tagName === 'img' && attrName === 'src' && isDangerousUrl(attrVal)) {
      continue;
    }

    if (match[2] !== undefined || match[3] !== undefined || match[4] !== undefined) {
      result.push(`${attrName}="${escapeAttr(decodeHtmlEntities(attrVal))}"`);
    } else {
      result.push(attrName);
    }
  }
  return result.length > 0 ? ' ' + result.join(' ') : '';
}

/**
 * 清洗未转义原始 HTML 片段：
 * - 彻底移除 script/style/iframe/object/embed 等危险标签及其内容
 * - 剥离全部 on*= 事件和 javascript:/vbscript: 协议
 * - 保留良性排版标签（br/sup/sub/kbd/details/summary 等）
 */
export function sanitizeHtmlFragment(rawHtml: string): string {
  if (!rawHtml) return '';
  let out = rawHtml.replace(STRIP_WITH_CONTENT_TAGS, '');
  out = out.replace(STRIP_VOID_DANGEROUS_TAGS, '');

  // 处理普通 HTML 标签
  out = out.replace(/<\/?([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g, (full, rawTag: string, rawAttrs: string) => {
    const tag = rawTag.toLowerCase();
    if (!ALLOWED_HTML_TAGS.has(tag)) {
      return '';
    }
    if (full.startsWith('</')) {
      return `</${tag}>`;
    }
    const selfClosing = /\/\s*$/.test(rawAttrs);
    const cleanedAttrs = sanitizeAttributes(tag, selfClosing ? rawAttrs.replace(/\/\s*$/, '') : rawAttrs);
    return selfClosing ? `<${tag}${cleanedAttrs} />` : `<${tag}${cleanedAttrs}>`;
  });

  return out;
}

/** 对最终渲染完毕的 HTML 再做一次零漏网危险特征扫描 */
function hardenFinalHtml(html: string): string {
  return html
    .replace(STRIP_WITH_CONTENT_TAGS, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\b(href|src)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*'|javascript:[^\s>]+)/gi, '$1=""')
    .replace(/\b(href|src)\s*=\s*(?:"\s*vbscript:[^"]*"|'\s*vbscript:[^']*'|vbscript:[^\s>]+)/gi, '$1=""');
}

/* ========================= YAML Frontmatter 提取与卡片渲染 ========================= */

function normalizeTagList(rawValue: unknown): string[] {
  const tags: string[] = [];
  const pushOne = (v: unknown): void => {
    if (typeof v !== 'string') return;
    const cleaned = v.trim().replace(/^#+/, '').trim();
    if (cleaned && !tags.includes(cleaned)) {
      tags.push(cleaned);
    }
  };
  const pushString = (raw: string): void => {
    const parts = raw.split(/[,，;\n]+|\s+(?=#)/);
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.includes(' ') && !trimmed.startsWith('#')) {
        if (/^[#a-zA-Z0-9_/-]+(?:\s+[#a-zA-Z0-9_/-]+)+$/.test(trimmed)) {
          for (const sub of trimmed.split(/\s+/)) pushOne(sub);
          continue;
        }
      }
      pushOne(trimmed);
    }
  };

  if (Array.isArray(rawValue)) {
    for (const item of rawValue) {
      if (typeof item === 'string') {
        pushString(item);
      }
    }
  } else if (typeof rawValue === 'string') {
    pushString(rawValue);
  }
  return tags;
}

function extractFrontmatter(markdown: string): {
  body: string;
  frontmatter: FrontmatterData | null;
} {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!match) {
    return { body: normalized, frontmatter: null };
  }

  const raw = match[1];
  const rest = normalized.slice(match[0].length);

  // 空 frontmatter
  if (!raw.trim()) {
    return {
      body: rest,
      frontmatter: { raw, fields: {}, tags: [] },
    };
  }

  try {
    const parsed = yaml.load(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const fields = parsed as Record<string, unknown>;
      const tags = normalizeTagList(fields.tags ?? fields.tag);
      return {
        body: rest,
        frontmatter: { raw, fields, tags },
      };
    }
    // 非映射对象（如纯文本段被两条 --- 包裹），不当作 frontmatter 剥离
    return { body: normalized, frontmatter: null };
  } catch (err) {
    // 只有包含明显 YAML key: value 特征时才视作损坏的 frontmatter 容错剥离
    if (/^[a-zA-Z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]*\s*:/m.test(raw)) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        body: rest,
        frontmatter: {
          raw,
          fields: { _parseError: message.split('\n')[0] || 'YAML 解析失败' },
          tags: [],
        },
      };
    }
    return { body: normalized, frontmatter: null };
  }
}

function formatFrontmatterValueHtml(key: string, value: unknown): string {
  if (key === 'tags' || key === 'tag') {
    const tagList = normalizeTagList(value);
    if (tagList.length > 0) {
      return tagList
        .map((t) => `<span class="md-tag fm-tag">#${escapeHtml(t)}</span>`)
        .join(' ');
    }
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const yyyy = value.getFullYear();
    const mm = String(value.getMonth() + 1).padStart(2, '0');
    const dd = String(value.getDate()).padStart(2, '0');
    return `<span class="fm-date">${yyyy}-${mm}-${dd}</span>`;
  }
  if (typeof value === 'boolean') {
    return `<span class="fm-bool fm-bool-${value ? 'true' : 'false'}">${value ? '是' : '否'}</span>`;
  }
  if (value === null || value === undefined) {
    return `<span class="fm-empty">—</span>`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `<span class="fm-empty">[]</span>`;
    return value
      .map((item) => {
        if (typeof item === 'object' && item !== null) {
          return `<code class="fm-inline-json">${escapeHtml(JSON.stringify(item))}</code>`;
        }
        return `<span class="fm-chip">${escapeHtml(String(item))}</span>`;
      })
      .join(' ');
  }
  if (typeof value === 'object') {
    return `<code class="fm-inline-json">${escapeHtml(JSON.stringify(value))}</code>`;
  }
  const str = String(value);
  if (/^https?:\/\//i.test(str.trim())) {
    const safeUrl = escapeAttr(str.trim());
    return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" data-external-href="${safeUrl}">${escapeHtml(str.trim())}</a>`;
  }
  return escapeHtml(str);
}

/** 渲染美观可折叠的 YAML Frontmatter 属性卡片 HTML */
export function renderFrontmatterCardHtml(frontmatter: FrontmatterData): string {
  const entries = Object.entries(frontmatter.fields).filter(([k]) => k !== '_parseError');
  const parseError = typeof frontmatter.fields._parseError === 'string'
    ? frontmatter.fields._parseError
    : '';

  if (entries.length === 0 && !parseError) {
    return '';
  }

  const summaryParts: string[] = [];
  if (entries.length > 0) {
    summaryParts.push(`${entries.length} 项属性`);
  }
  if (frontmatter.tags.length > 0) {
    summaryParts.push(
      frontmatter.tags
        .slice(0, 4)
        .map((t) => `<span class="fm-summary-tag">#${escapeHtml(t)}</span>`)
        .join('')
    );
  }
  if (parseError) {
    summaryParts.push(`<span class="fm-summary-err">YAML 格式异常</span>`);
  }

  const rowsHtml = entries
    .map(
      ([k, v]) =>
        `<div class="fm-row"><dt class="fm-key">${escapeHtml(k)}</dt><dd class="fm-val">${formatFrontmatterValueHtml(k, v)}</dd></div>`
    )
    .join('');

  const errHtml = parseError
    ? `<div class="fm-error-note">解析警告：${escapeHtml(parseError)}</div><pre class="fm-raw">${escapeHtml(frontmatter.raw)}</pre>`
    : '';

  return `<details class="md-frontmatter" data-frontmatter-card>
  <summary class="fm-summary">
    <span class="fm-summary-label">文档属性</span>
    <span class="fm-summary-meta">${summaryParts.join(' · ')}</span>
    <span class="fm-chevron" aria-hidden="true"></span>
  </summary>
  <div class="fm-body">
    ${rowsHtml ? `<dl class="fm-grid">${rowsHtml}</dl>` : ''}
    ${errHtml}
  </div>
</details>`;
}

/* ========================= 预处理：代码保护 + Obsidian 语法 + 数学公式 ========================= */

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|m4v|mkv|ogv)$/i;
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|aac|flac|ogg|opus)$/i;
const PDF_EXT_RE = /\.pdf$/i;
const HTML_EXT_RE = /\.html?$/i;
const MD_EXT_RE = /\.(md|markdown)$/i;
const FILE_EXT_RE =
  /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc|yaml|yml|toml|ini|conf|env|xml|css|scss|less|py|go|rs|java|kt|kts|swift|c|cc|cpp|h|hpp|cs|sql|sh|zsh|bash|txt|csv|tsv|log|vue|svelte|rb|php|lua|r|dart|gradle|groovy|graphql|gql|dockerfile|makefile|zip|tar|gz|7z|doc|docx|xls|xlsx|ppt|pptx)$/i;

type LinkedMediaKind = 'video' | 'audio' | 'pdf' | 'html' | 'image' | 'file';

function stripQueryAndHash(rawPath: string): string {
  return rawPath.split('#')[0]?.split('?')[0] ?? rawPath;
}

function classifyTargetKind(rawTarget: string): LinkedMediaKind | 'markdown' | 'unknown' {
  const clean = safeDecodeURIComponent(stripQueryAndHash(rawTarget)).trim();
  if (!clean) return 'unknown';
  if (MD_EXT_RE.test(clean)) return 'markdown';
  if (VIDEO_EXT_RE.test(clean)) return 'video';
  if (AUDIO_EXT_RE.test(clean)) return 'audio';
  if (PDF_EXT_RE.test(clean)) return 'pdf';
  if (HTML_EXT_RE.test(clean)) return 'html';
  if (IMAGE_EXT_RE.test(clean)) return 'image';
  if (FILE_EXT_RE.test(clean)) return 'file';
  return 'unknown';
}

function mediaTypeIconSvg(kind: LinkedMediaKind, size = 14): string {
  const base = `width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"`;
  switch (kind) {
    case 'video':
      return `<svg ${base}><rect x="2" y="4" width="15" height="16" rx="2"/><path d="m17 10 5-3v10l-5-3Z"/></svg>`;
    case 'audio':
      return `<svg ${base}><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
    case 'pdf':
      return `<svg ${base}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>`;
    case 'html':
      return `<svg ${base}><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z"/></svg>`;
    case 'image':
      return `<svg ${base}><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>`;
    case 'file':
      return `<svg ${base}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>`;
  }
}

function getMediaLinkHint(kind: LinkedMediaKind): string {
  switch (kind) {
    case 'video':
    case 'audio':
      return '在反重力影音预览打开';
    case 'html':
      return '在反重力网页预览打开';
    case 'pdf':
      return '在新标签预览打开';
    case 'image':
      return '查看图片';
    case 'file':
      return '在编辑器标签页打开';
  }
}

/** 统一渲染内嵌视频 / 音频 / PDF 媒体卡片（复用于 ![[...]] 与标准 Markdown ![...](...)） */
function renderEmbeddedMediaCardHtml(
  kind: 'video' | 'audio' | 'pdf',
  rawTarget: string,
  resolvedUrl: string,
  label: string,
  caption?: string
): string {
  if (isDangerousUrl(resolvedUrl)) {
    return `<span class="embed-blocked">[已拦截不安全媒体路径]</span>`;
  }
  const safeTarget = escapeAttr(rawTarget);
  const safeUrl = escapeAttr(resolvedUrl);
  const safeLabel = escapeHtml(label);
  const safeTitleAttr = escapeAttr(label);
  const openBtnTitle =
    kind === 'video'
      ? '在本工作台影院模式展开'
      : kind === 'audio'
        ? '在本工作台展开播放'
        : '在本工作台原地打开预览';
  const previewBtnLabel = kind === 'pdf' ? '预览' : '小窗播放';
  const iconHtml = mediaTypeIconSvg(kind, 14);
  const captionHtml =
    caption && caption.trim() && caption.trim() !== label.trim()
      ? `<figcaption class="md-figcaption">${escapeHtml(caption.trim())}</figcaption>`
      : '';

  const actionsHtml =
    kind === 'pdf'
      ? `<button type="button" class="md-media-btn is-icon" data-inline-media-preview data-media-kind="${kind}" data-media-src="${safeUrl}" data-media-title="${safeTitleAttr}" title="${previewBtnLabel}" aria-label="${previewBtnLabel}">${renderMediaIconSvg('preview', 14)}</button>` +
        `<button type="button" class="md-media-btn is-icon is-primary" data-open-local-target="${safeTarget}" data-media-kind="${kind}" title="${openBtnTitle}" aria-label="${openBtnTitle}">${renderMediaIconSvg('expand', 14)}</button>`
      : `<button type="button" class="md-media-btn is-icon is-primary" data-open-mini-player data-media-target="${safeTarget}" data-media-kind="${kind}" data-media-src="${safeUrl}" data-media-title="${safeTitleAttr}" title="在右下角悬浮小窗播放（可边读边看）" aria-label="悬浮小窗播放">${renderMediaIconSvg('miniPlayer', 14)}</button>` +
        `<button type="button" class="md-media-btn is-icon" data-open-media-plugin data-media-target="${safeTarget}" data-media-kind="${kind}" data-media-src="${safeUrl}" data-media-title="${safeTitleAttr}" title="同步进度并在反重力影音预览插件中续播" aria-label="在影音预览插件中打开">${renderMediaIconSvg('mediaPlugin', 14)}</button>` +
        `<button type="button" class="md-media-btn is-icon" data-open-local-player data-media-target="${safeTarget}" data-media-kind="${kind}" data-media-title="${safeTitleAttr}" title="选择本机播放器打开 (IINA / QuickTime / VLC)" aria-label="选择本机播放器打开">${renderMediaIconSvg('localPlayer', 14)}</button>` +
        `<button type="button" class="md-media-btn is-icon" data-open-local-target="${safeTarget}" data-media-kind="${kind}" title="${openBtnTitle}" aria-label="${openBtnTitle}">${renderMediaIconSvg('expand', 14)}</button>`;

  const headerHtml =
    `<div class="md-media-header">` +
    `<span class="md-media-meta">` +
    `<span class="md-media-type-icon" aria-hidden="true">${iconHtml}</span>` +
    `<span class="md-media-title" title="${safeTitleAttr}">${safeLabel}</span>` +
    `</span>` +
    `<div class="md-media-actions">${actionsHtml}</div></div>`;

  if (kind === 'video') {
    return (
      `<figure class="md-media-figure md-media-card is-video" data-media-kind="video" data-media-target="${safeTarget}">` +
      headerHtml +
      `<video controls preload="metadata" src="${safeUrl}"></video>` +
      captionHtml +
      `</figure>`
    );
  }

  if (kind === 'audio') {
    return (
      `<figure class="md-media-figure md-media-card md-audio-figure is-audio" data-media-kind="audio" data-media-target="${safeTarget}">` +
      headerHtml +
      `<audio controls preload="metadata" src="${safeUrl}"></audio>` +
      captionHtml +
      `</figure>`
    );
  }

  return (
    `<div class="obsidian-embed obsidian-embed-pdf md-media-card is-pdf" data-embed-target="${safeTarget}" data-media-kind="pdf">` +
    headerHtml +
    `</div>`
  );
}

interface PreprocessResult {
  markdown: string;
  restoreTokens: Map<string, string>;
  hasMath: boolean;
  lightboxItems: LightboxItem[];
  nextLightboxIndex: () => number;
}

/** 扫描并抽离 fenced code block 与 inline code，保证后续预处理绝不误伤代码内容 */
function protectCodeSegments(input: string, store: (raw: string) => string): string {
  const lines = input.split(/\r?\n/);
  const outLines: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceBuffer: string[] = [];

  const flushFence = (): void => {
    outLines.push(store(fenceBuffer.join('\n')));
    fenceBuffer = [];
    inFence = false;
    fenceChar = '';
    fenceLen = 0;
  };

  for (const line of lines) {
    if (!inFence) {
      const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2] ?? '';
        // 反引号围栏的 info string 不能再包含反引号（CommonMark 规则）
        if (marker[0] === '~' || !info.includes('`')) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          fenceBuffer = [line];
          continue;
        }
      }
      // 非围栏行：保护行内代码段（支持多反引号定界）
      outLines.push(protectInlineCode(line, store));
    } else {
      fenceBuffer.push(line);
      const closeMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        flushFence();
      }
    }
  }

  if (inFence) {
    flushFence();
  }

  return outLines.join('\n');
}

function protectInlineCode(line: string, store: (raw: string) => string): string {
  let result = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length && line[i + 1] === '`') {
      result += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] === '`') {
      let tickEnd = i;
      while (tickEnd < line.length && line[tickEnd] === '`') tickEnd += 1;
      const tickCount = tickEnd - i;
      const ticks = '`'.repeat(tickCount);

      // 查找等长的闭合反引号序列
      let closePos = -1;
      let j = tickEnd;
      while (j < line.length) {
        if (line[j] === '`') {
          let runEnd = j;
          while (runEnd < line.length && line[runEnd] === '`') runEnd += 1;
          if (runEnd - j === tickCount) {
            closePos = j;
            break;
          }
          j = runEnd;
        } else {
          j += 1;
        }
      }

      if (closePos !== -1) {
        const segment = line.slice(i, closePos + tickCount);
        result += store(segment);
        i = closePos + tickCount;
        continue;
      }

      result += ticks;
      i = tickEnd;
      continue;
    }
    result += line[i];
    i += 1;
  }
  return result;
}

/** 解析 ![[...]] 尺寸别名，如 480 或 480x300 */
function parseEmbedSize(alias: string): { width?: number; height?: number; caption?: string } {
  const trimmed = alias.trim();
  if (!trimmed) return {};
  const dimMatch = trimmed.match(/^(\d{1,5})(?:x(\d{1,5}))?$/i);
  if (dimMatch) {
    const width = Number.parseInt(dimMatch[1], 10);
    const height = dimMatch[2] ? Number.parseInt(dimMatch[2], 10) : undefined;
    return {
      width: Number.isFinite(width) && width > 0 ? width : undefined,
      height: height && Number.isFinite(height) && height > 0 ? height : undefined,
    };
  }
  return { caption: trimmed };
}

/** 保护数学公式（块级 $$...$$ 与严格规则的行内 $...$） */
function protectMathExpressions(
  input: string,
  storeRenderToken: (html: string) => string
): { output: string; hasMath: boolean } {
  let hasMath = false;

  // 1) 块级公式 $$...$$（支持单行与多行；不强行插入 \n\n 以免截断 blockquote/Callout 或列表上下文）
  let output = input.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (_full, tex: string) => {
    const trimmed = tex.trim();
    if (!trimmed) return _full;
    hasMath = true;
    const html = `<div class="math-block" data-tex="${escapeAttr(trimmed)}"><span class="math-fallback">${escapeHtml(trimmed)}</span></div>`;
    return storeRenderToken(html);
  });

  // 2) 行内公式 $...$（严格排除价格 $100 / $50-$60、跨行、首尾空白、转义 \$）
  output = output.replace(
    /(?<!\\)\$(?!\s)((?:\\\$|[^\n$])+?)(?<!\s)(?<!\\)\$(?![\dA-Za-z])/g,
    (full, tex: string, offset: number, source: string) => {
      // 如果前面紧跟着 $ 说明是 $$ 的残片
      if (offset > 0 && source[offset - 1] === '$') return full;
      // 如果内部纯数字/逗号/小数点（例如 "$100 和 $200"），判定为货币价格而非公式
      if (/^[\d.,\s+-]+$/.test(tex.trim())) return full;
      // 如果形如 "$100 to $200"，首字符为数字且含空格和英文词，很可能是两个价格
      if (/^\d/.test(tex.trim()) && /\s+[a-zA-Z\u4e00-\u9fa5]/.test(tex)) return full;
      // 长度极短的单个符号或标点不视为公式（允许单字母变量如 $x$、$n$）
      const trimmed = tex.trim();
      if (!trimmed) return full;
      if (/^[.,;:!?%()]+$/.test(trimmed)) return full;

      hasMath = true;
      const html = `<span class="math-inline" data-tex="${escapeAttr(trimmed)}">${escapeHtml(trimmed)}</span>`;
      return storeRenderToken(html);
    }
  );

  return { output, hasMath };
}

/** 保护并转换 Obsidian 专属语法 */
function preprocessObsidianAndMath(
  body: string,
  resolveAssetUrl: ResolveAssetUrlFn
): PreprocessResult {
  const codeTokens = new Map<string, string>();
  const restoreTokens = new Map<string, string>();
  const lightboxItems: LightboxItem[] = [];
  let codeCounter = 0;
  let tokenCounter = 0;
  let lbCounter = 0;

  const storeCode = (raw: string): string => {
    const key = `LMP_CODE_PROT_${codeCounter++}_END`;
    codeTokens.set(key, raw);
    return key;
  };

  const storeRenderToken = (html: string): string => {
    const key = `LMP_HTML_PROT_${tokenCounter++}_END`;
    restoreTokens.set(key, html);
    return key;
  };

  const nextLightboxIndex = (): number => ++lbCounter;

  // 第一步：保护 fenced code block 与 inline code
  let working = protectCodeSegments(body, storeCode);

  // 第二步：移除 Obsidian 注释 %%...%%（避免误伤空白之外跨行大段保留换行结构）
  working = working.replace(/%%[\s\S]*?%%/g, '');

  // 第三步：保护数学公式（必须在 WikiLink/高亮之前，防 LaTeX 中的 {} [] _ 干扰）
  const mathRes = protectMathExpressions(working, storeRenderToken);
  working = mathRes.output;

  // 第四步：处理 Obsidian 嵌入 ![[target#heading|alias/size]]
  working = working.replace(/!\[\[([^\[\]\n]+)\]\]/g, (_full, inner: string) => {
    const pipeIdx = inner.indexOf('|');
    const targetPart = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
    const aliasPart = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : '';

    const hashIdx = targetPart.indexOf('#');
    const rawTarget = (hashIdx >= 0 ? targetPart.slice(0, hashIdx) : targetPart).trim();
    const heading = hashIdx >= 0 ? targetPart.slice(hashIdx + 1).trim() : '';
    const cleanTarget = safeDecodeURIComponent(rawTarget);

    if (IMAGE_EXT_RE.test(cleanTarget)) {
      const resolvedUrl = resolveAssetUrl(rawTarget);
      if (isDangerousUrl(resolvedUrl)) {
        return storeRenderToken(`<span class="embed-blocked">[已拦截不安全图片路径]</span>`);
      }
      const { width, height, caption } = parseEmbedSize(aliasPart);
      const lbId = `lb-img-${nextLightboxIndex()}`;
      const altText = caption || cleanTarget.split('/').pop() || '图片';
      lightboxItems.push({
        id: lbId,
        kind: 'image',
        src: resolvedUrl,
        alt: altText,
        caption,
        sourcePath: rawTarget,
        width,
        height,
      });
      const sizeAttrs = `${width ? ` width="${width}"` : ''}${height ? ` height="${height}"` : ''}`;
      const captionHtml = caption ? `<figcaption>${escapeHtml(caption)}</figcaption>` : '';
      return storeRenderToken(
        `<figure class="md-figure md-embed-figure" data-lightbox-id="${lbId}">` +
          `<img src="${escapeAttr(resolvedUrl)}" alt="${escapeAttr(altText)}" loading="lazy" data-lightbox-id="${lbId}"${sizeAttrs} />` +
          `${captionHtml}</figure>`
      );
    }

    if (VIDEO_EXT_RE.test(cleanTarget)) {
      const resolvedUrl = resolveAssetUrl(rawTarget);
      const fileName = cleanTarget.split('/').pop() || '视频';
      const label = aliasPart || fileName;
      return storeRenderToken(
        renderEmbeddedMediaCardHtml('video', rawTarget, resolvedUrl, label, aliasPart || undefined)
      );
    }

    if (AUDIO_EXT_RE.test(cleanTarget)) {
      const resolvedUrl = resolveAssetUrl(rawTarget);
      const fileName = cleanTarget.split('/').pop() || '音频';
      const label = aliasPart || fileName;
      return storeRenderToken(
        renderEmbeddedMediaCardHtml('audio', rawTarget, resolvedUrl, label, aliasPart || undefined)
      );
    }

    if (PDF_EXT_RE.test(cleanTarget)) {
      const resolvedUrl = resolveAssetUrl(rawTarget);
      const fileName = cleanTarget.split('/').pop() || 'PDF 文档';
      const label = aliasPart || fileName;
      return storeRenderToken(
        renderEmbeddedMediaCardHtml('pdf', rawTarget, resolvedUrl, label)
      );
    }

    // 子笔记嵌入 ![[子笔记]] 或 ![[子笔记#章节]]
    const displayLabel = aliasPart || (heading ? `${rawTarget} › ${heading}` : rawTarget);
    const headingAttr = heading ? ` data-embed-heading="${escapeAttr(heading)}"` : '';
    return storeRenderToken(
      `<div class="obsidian-embed" data-embed-target="${escapeAttr(rawTarget)}"${headingAttr}>` +
        `<div class="obsidian-embed-header">` +
        `<span class="obsidian-embed-icon" aria-hidden="true">↗</span>` +
        `<span class="obsidian-embed-title">${escapeHtml(displayLabel)}</span>` +
        `<a class="wiki-link obsidian-embed-open" href="#" data-wiki-target="${escapeAttr(rawTarget)}" data-heading="${escapeAttr(heading)}">打开原文</a>` +
        `</div>` +
        `<div class="obsidian-embed-body"><span class="obsidian-embed-loading">正在准备嵌入内容…</span></div>` +
        `</div>`
    );
  });

  // 第五步：处理 Obsidian 双链 [[笔记]] / [[笔记|别名]] / [[笔记#章节]] / [[#本页章节]]
  working = working.replace(/\[\[([^\[\]\n]+)\]\]/g, (_full, inner: string) => {
    const pipeIdx = inner.indexOf('|');
    const targetPart = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
    const aliasPart = pipeIdx >= 0 ? inner.slice(pipeIdx + 1).trim() : '';

    const hashIdx = targetPart.indexOf('#');
    const wikiTarget = (hashIdx >= 0 ? targetPart.slice(0, hashIdx) : targetPart).trim();
    const heading = hashIdx >= 0 ? targetPart.slice(hashIdx + 1).trim() : '';

    const defaultLabel = wikiTarget
      ? heading
        ? `${wikiTarget} › ${heading}`
        : wikiTarget
      : heading || targetPart;
    const displayLabel = aliasPart || defaultLabel;

    const hrefVal = !wikiTarget && heading ? `#${slugifyHeading(heading)}` : '#';
    const targetKind = wikiTarget ? classifyTargetKind(wikiTarget) : 'unknown';
    if (
      targetKind === 'video' ||
      targetKind === 'audio' ||
      targetKind === 'pdf' ||
      targetKind === 'html' ||
      targetKind === 'image' ||
      targetKind === 'file'
    ) {
      const hint = getMediaLinkHint(targetKind);
      const badgeIcon = `<span class="md-link-icon" aria-hidden="true">${mediaTypeIconSvg(targetKind, 12)}</span>`;
      const resolvedUrl = resolveAssetUrl(wikiTarget);
      const assetAttr =
        resolvedUrl && !isDangerousUrl(resolvedUrl) ? ` data-asset-url="${escapeAttr(resolvedUrl)}"` : '';
      return storeRenderToken(
        `<a class="wiki-link md-media-link is-${targetKind}" href="${escapeAttr(hrefVal)}" data-wiki-target="${escapeAttr(wikiTarget)}" data-media-link="${escapeAttr(wikiTarget)}" data-media-kind="${targetKind}"${assetAttr} data-heading="${escapeAttr(heading)}" title="${escapeAttr(hint)}">${badgeIcon}${escapeHtml(displayLabel)}</a>`
      );
    }
    return storeRenderToken(
      `<a class="wiki-link" href="${escapeAttr(hrefVal)}" data-wiki-target="${escapeAttr(wikiTarget)}" data-heading="${escapeAttr(heading)}">${escapeHtml(displayLabel)}</a>`
    );
  });

  // 第六步：处理 ==荧光高亮==（成对匹配，不跨段落）
  working = working.replace(/==(?=\S)([^\n=]+?(?:=[^\n=]+?)*)(?<=\S)==/g, (_full, content: string) => {
    return storeRenderToken(`<mark class="md-mark">${escapeHtml(content)}</mark>`);
  });

  // 第七步：处理行内 #标签（严格避开标题 # 、URL #anchor、HTML 实体 &#123;、十六进制颜色 #fff/#3b5bdb）
  working = working.replace(
    /(^|[\s,，、;；。！？!?:：()（）[\]【】>·])#([^\s#`\[\](){}<>.,，、。；;：:!?！？"'/\\]+(?:\/[^\s#`\[\](){}<>.,，、。；;：:!?！？"'/\\]+)*)/gm,
    (full, prefix: string, tagBody: string) => {
      // 跳过 HTML 实体 &#123; / &#x1f;
      if (prefix.endsWith('&')) return full;
      // 跳过纯数字（如 #123）
      if (/^\d+$/.test(tagBody)) return full;
      // 跳过常见 CSS 十六进制颜色值（3/4/6/8 位）
      if (/^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(tagBody)) {
        return full;
      }
      // 必须至少含有一个字母或中文字符
      if (!/[\p{L}]/u.test(tagBody)) return full;

      return `${prefix}${storeRenderToken(`<span class="md-tag" data-tag="${escapeAttr(tagBody)}">#${escapeHtml(tagBody)}</span>`)}`;
    }
  );

  // 第八步：还原受保护的代码块与行内代码，交给 Marked 正常渲染
  if (codeTokens.size > 0) {
    working = working.replace(/LMP_CODE_PROT_\d+_END/g, (key) => codeTokens.get(key) ?? key);
  }

  return {
    markdown: working,
    restoreTokens,
    hasMath: mathRes.hasMath,
    lightboxItems,
    nextLightboxIndex,
  };
}

/* ========================= Obsidian Callout 定义与 SVG 图标 ========================= */

type CalloutKind =
  | 'note'
  | 'info'
  | 'abstract'
  | 'tip'
  | 'important'
  | 'warning'
  | 'danger'
  | 'bug'
  | 'example'
  | 'quote'
  | 'success'
  | 'question'
  | 'todo'
  | 'failure';

const CALLOUT_ALIAS_MAP: Record<string, CalloutKind> = {
  note: 'note',
  info: 'info',
  abstract: 'abstract',
  summary: 'abstract',
  tldr: 'abstract',
  tip: 'tip',
  hint: 'tip',
  important: 'important',
  warning: 'warning',
  caution: 'warning',
  attention: 'warning',
  danger: 'danger',
  error: 'danger',
  failure: 'failure',
  fail: 'failure',
  missing: 'failure',
  bug: 'bug',
  example: 'example',
  quote: 'quote',
  cite: 'quote',
  success: 'success',
  check: 'success',
  done: 'success',
  question: 'question',
  help: 'question',
  faq: 'question',
  todo: 'todo',
};

const CALLOUT_DEFAULT_TITLE: Record<CalloutKind, string> = {
  note: '说明',
  info: '信息',
  abstract: '摘要',
  tip: '提示',
  important: '重要',
  warning: '注意',
  danger: '危险',
  bug: '缺陷',
  example: '示例',
  quote: '引用',
  success: '完成',
  question: '问题',
  todo: '待办',
  failure: '失败',
};

function calloutSvgIcon(kind: CalloutKind): string {
  const base = 'width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
  switch (kind) {
    case 'note':
    case 'info':
      return `<svg ${base}><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`;
    case 'abstract':
      return `<svg ${base}><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8"/><path d="M8 12h8"/><path d="M8 16h5"/></svg>`;
    case 'tip':
      return `<svg ${base}><path d="M9 18h6"/><path d="M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7c.7.6 1 1.4 1 2.3h6c0-.9.3-1.7 1-2.3A7 7 0 0 0 12 2Z"/></svg>`;
    case 'important':
      return `<svg ${base}><path d="M12 3l8 4v6c0 5-3.5 8.5-8 9-4.5-.5-8-4-8-9V7l8-4Z"/><path d="M12 8v5"/><path d="M12 16h.01"/></svg>`;
    case 'warning':
      return `<svg ${base}><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`;
    case 'danger':
    case 'failure':
      return `<svg ${base}><circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6"/><path d="M9 9l6 6"/></svg>`;
    case 'bug':
      return `<svg ${base}><rect x="8" y="6" width="8" height="14" rx="4"/><path d="M19 13h-3"/><path d="M8 13H5"/><path d="M17.5 7.5L15 9"/><path d="M6.5 7.5L9 9"/><path d="M17.5 18.5L15 17"/><path d="M6.5 18.5L9 17"/></svg>`;
    case 'example':
      return `<svg ${base}><path d="M4 6h16"/><path d="M4 12h16"/><path d="M4 18h10"/></svg>`;
    case 'quote':
      return `<svg ${base}><path d="M10 11H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v4Z"/><path d="M20 11h-4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v4Z"/><path d="M10 11c0 3.5-2 6-5 7"/><path d="M20 11c0 3.5-2 6-5 7"/></svg>`;
    case 'success':
      return `<svg ${base}><circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/></svg>`;
    case 'question':
      return `<svg ${base}><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2-3 4"/><path d="M12 17h.01"/></svg>`;
    case 'todo':
      return `<svg ${base}><rect x="3" y="3" width="18" height="18" rx="3"/><path d="m8 12 3 3 5-6"/></svg>`;
  }
}

/* ========================= 图注贴合后处理 ========================= */

/**
 * 将「独立 <figure class="md-figure"> 段落 + 紧跟的纯斜体 <p><em>...</em></p>」合并为带 <figcaption> 的图组
 */
function mergeAdjacentImageCaptions(html: string): string {
  // 情形 A：同一 <p> 内的 <figure>（允许中间有 <br> 或空白）紧跟纯 <em>...</em>
  let merged = html.replace(
    /<p>\s*(<figure class="md-figure[^"]*" data-lightbox-id="([^"]+)">[\s\S]*?<\/figure>)\s*(?:<br\s*\/?>\s*)*<em>([\s\S]*?)<\/em>\s*<\/p>/gi,
    (_full, figureHtml: string, _id: string, captionHtml: string) => {
      if (/<figcaption/i.test(figureHtml)) return `<figure class="md-figure-wrap">${figureHtml}</figure>`;
      return figureHtml.replace(/<\/figure>$/i, `<figcaption class="md-figcaption">${captionHtml}</figcaption></figure>`);
    }
  );

  // 情形 B：独立 <p><figure>...</figure></p> 或裸 <figure> 紧跟 <p><em>...</em></p>
  merged = merged.replace(
    /(<figure class="md-figure[^"]*" data-lightbox-id="([^"]+)">(?:(?!<\/figure>)[\s\S])*?<\/figure>)\s*(?:<\/p>\s*)?<p>\s*<em>([\s\S]*?)<\/em>\s*<\/p>/gi,
    (full, figureHtml: string, _id: string, captionHtml: string) => {
      if (/<figcaption/i.test(figureHtml)) return full;
      return figureHtml.replace(/<\/figure>$/i, `<figcaption class="md-figcaption">${captionHtml}</figcaption></figure>`);
    }
  );

  // 清理多余包裹单个 <figure> / <div class="math-block"> / <div class="obsidian-embed"> 的 <p>...</p>
  merged = merged.replace(/<p>\s*(<figure\b[\s\S]*?<\/figure>)\s*<\/p>/gi, '$1');
  merged = merged.replace(/<p>\s*(<div class="math-block"[^>]*>[\s\S]*?<\/div>)\s*<\/p>/gi, '$1');
  merged = merged.replace(/<p>\s*((?:<(?:figure|div)\b[^>]*>[\s\S]*?<\/(?:figure|div)>\s*(?:<br\s*\/?>\s*)*)+)<\/p>/gi, (_full, inner: string) => {
    return inner.replace(/(?:<\/(?:figure|div)>)\s*<br\s*\/?>\s*/gi, (m) => m.replace(/<br\s*\/?>\s*/i, '\n'));
  });

  return merged;
}

/* ========================= 核心解析入口（纯函数，无 DOM 依赖） ========================= */

export function parseMarkdownToHtml(
  markdown: string,
  options: ParseMarkdownOptions = {}
): MarkdownRenderResult {
  const resolveAssetUrl = options.resolveAssetUrl ?? defaultResolveAssetUrl;
  const includeFrontmatterCard = options.includeFrontmatterCard !== false;

  // 1) 提取 YAML Frontmatter
  const { body, frontmatter } = extractFrontmatter(markdown);

  // 2) 代码保护 + Obsidian 专属语法 + 数学公式占位
  const pre = preprocessObsidianAndMath(body, resolveAssetUrl);

  const toc: TocHeading[] = [];
  const slugCounts = new Map<string, number>();
  const lightboxItems: LightboxItem[] = [...pre.lightboxItems];
  let hasMermaid = false;
  let derivedTitle: string | undefined;
  let mermaidCounter = 0;

  if (typeof frontmatter?.fields.title === 'string' && frontmatter.fields.title.trim()) {
    derivedTitle = frontmatter.fields.title.trim();
  }

  const nextSlug = (rawText: string): string => {
    const base = slugifyHeading(rawText);
    const count = slugCounts.get(base) ?? 0;
    slugCounts.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };

  const renderer: RendererObject = {
    heading(this, token: Tokens.Heading): string {
      const innerHtml = this.parser.parseInline(token.tokens);
      // 还原内联 HTML 占位符后再抽纯文本做 slug，保证 [[WikiLink]] 等显示名正确
      const restoredForText = innerHtml.replace(
        /LMP_HTML_PROT_\d+_END/g,
        (key) => pre.restoreTokens.get(key) ?? key
      );
      const plainText = stripInlineMarkup(restoredForText);
      const id = nextSlug(plainText);

      if (token.depth === 1 && !derivedTitle && plainText) {
        derivedTitle = plainText;
      }
      if (token.depth <= 4) {
        toc.push({ id, level: token.depth, text: plainText || `标题 ${token.depth}` });
      }

      return `<h${token.depth} id="${escapeAttr(id)}" class="md-heading md-h${token.depth}">${innerHtml}<button type="button" class="heading-anchor" data-copy-anchor="${escapeAttr(id)}" title="复制章节链接" aria-label="复制章节链接">#</button></h${token.depth}>\n`;
    },

    paragraph(this, token: Tokens.Paragraph): string {
      const rendered = this.parser.parseInline(token.tokens);
      // 检测单个图片紧跟纯斜体图注
      const singleImgCap = rendered.match(
        /^\s*(<figure class="md-figure[^"]*" data-lightbox-id="[^"]+">[\s\S]*?<\/figure>)\s*(?:<br\s*\/?>\s*)*<em>([\s\S]*?)<\/em>\s*$/i
      );
      if (singleImgCap) {
        const fig = singleImgCap[1];
        const cap = singleImgCap[2];
        if (!/<figcaption/i.test(fig)) {
          return `${fig.replace(/<\/figure>$/i, `<figcaption class="md-figcaption">${cap}</figcaption></figure>`)}\n`;
        }
      }
      if (/^\s*<figure\b[\s\S]*<\/figure>\s*$/i.test(rendered)) {
        return `${rendered.trim()}\n`;
      }
      return `<p>${rendered}</p>\n`;
    },

    image(this, token: Tokens.Image): string {
      const rawHref = (token.href || '').trim();
      const resolvedSrc = resolveAssetUrl(rawHref);
      if (isDangerousUrl(resolvedSrc)) {
        return `<span class="md-img-blocked">[已拦截不安全图片]</span>`;
      }
      const targetKind = classifyTargetKind(rawHref);
      const cleanName = safeDecodeURIComponent(stripQueryAndHash(rawHref)).split('/').pop() || rawHref;
      const altText = stripInlineMarkup(token.text || '') || '';

      // 标准 Markdown 视频/音频/PDF 语法统一输出精致内嵌媒体卡片（绝不渲染裂图 <img>）
      if (targetKind === 'video' || targetKind === 'audio' || targetKind === 'pdf') {
        const label = altText || cleanName;
        const caption = token.title || (altText && altText !== cleanName ? altText : undefined);
        return renderEmbeddedMediaCardHtml(targetKind, rawHref, resolvedSrc, label, caption);
      }

      const finalAlt = altText || '图片';
      const titleAttr = token.title ? ` title="${escapeAttr(token.title)}"` : '';
      const lbId = `lb-img-${pre.nextLightboxIndex()}`;

      lightboxItems.push({
        id: lbId,
        kind: 'image',
        src: resolvedSrc,
        alt: finalAlt,
        caption: token.title || undefined,
        sourcePath: rawHref,
      });

      return `<figure class="md-figure" data-lightbox-id="${lbId}"><img src="${escapeAttr(resolvedSrc)}" alt="${escapeAttr(finalAlt)}" loading="lazy" data-lightbox-id="${lbId}"${titleAttr} /></figure>`;
    },

    link(this, token: Tokens.Link): string {
      const rawHref = (token.href || '').trim();
      const innerHtml = this.parser.parseInline(token.tokens);
      if (isDangerousUrl(rawHref)) {
        return `<span class="md-link-blocked">${innerHtml}</span>`;
      }
      const titleAttr = token.title ? ` title="${escapeAttr(token.title)}"` : '';

      if (rawHref.startsWith('#')) {
        return `<a href="${escapeAttr(rawHref)}" data-hash-link="${escapeAttr(rawHref.slice(1))}"${titleAttr}>${innerHtml}</a>`;
      }

      if (isExternalUrl(rawHref)) {
        return `<a href="${escapeAttr(rawHref)}" target="_blank" rel="noopener noreferrer" data-external-href="${escapeAttr(rawHref)}"${titleAttr}>${innerHtml}</a>`;
      }

      const targetKind = classifyTargetKind(rawHref);
      if (targetKind === 'markdown') {
        return `<a href="${escapeAttr(rawHref)}" data-doc-link="${escapeAttr(rawHref)}"${titleAttr}>${innerHtml}</a>`;
      }

      if (
        targetKind === 'video' ||
        targetKind === 'audio' ||
        targetKind === 'html' ||
        targetKind === 'pdf' ||
        targetKind === 'image' ||
        targetKind === 'file'
      ) {
        const hint = token.title ? `${token.title}（${getMediaLinkHint(targetKind)}）` : getMediaLinkHint(targetKind);
        const iconSpan = `<span class="md-link-icon" aria-hidden="true">${mediaTypeIconSvg(targetKind, 12)}</span>`;
        const resolvedUrl = resolveAssetUrl(rawHref);
        const assetAttr =
          resolvedUrl && !isDangerousUrl(resolvedUrl) ? ` data-asset-url="${escapeAttr(resolvedUrl)}"` : '';
        return `<a class="md-media-link is-${targetKind}" href="${escapeAttr(rawHref)}" data-media-link="${escapeAttr(rawHref)}" data-media-kind="${targetKind}"${assetAttr} title="${escapeAttr(hint)}">${iconSpan}${innerHtml}</a>`;
      }

      return `<a href="${escapeAttr(rawHref)}" data-doc-link="${escapeAttr(rawHref)}"${titleAttr}>${innerHtml}</a>`;
    },

    table(this, token: Tokens.Table): string {
      const colCount = token.header.length;
      const colMaxWidths = new Array<number>(colCount).fill(0);
      const colTotalWidths = new Array<number>(colCount).fill(0);
      const rowCount = token.rows.length;

      const measureCell = (cellTokens: Token[]): number => {
        const raw = this.parser.parseInline(cellTokens);
        const restored = raw.replace(
          /LMP_HTML_PROT_\d+_END/g,
          (key) => pre.restoreTokens.get(key) ?? key
        );
        const parts = restored.split(/<br\s*\/?>/i);
        let maxW = 0;
        for (const p of parts) {
          const w = visualWidth(stripInlineMarkup(p));
          if (w > maxW) maxW = w;
        }
        return maxW;
      };

      for (let c = 0; c < colCount; c += 1) {
        const w = measureCell(token.header[c].tokens);
        colMaxWidths[c] = Math.max(colMaxWidths[c], w);
      }

      const bodyCellsHtml: string[][] = [];
      for (const row of token.rows) {
        const rowHtmls: string[] = [];
        for (let c = 0; c < colCount; c += 1) {
          const cell = row[c];
          if (!cell) {
            rowHtmls.push('');
            continue;
          }
          const w = measureCell(cell.tokens);
          colMaxWidths[c] = Math.max(colMaxWidths[c], w);
          colTotalWidths[c] += w;
          rowHtmls.push(this.parser.parseInline(cell.tokens));
        }
        bodyCellsHtml.push(rowHtmls);
      }

      // 判定短数字/序号/状态/日期等紧凑列，避免无谓折行
      const tightCols = new Array<boolean>(colCount).fill(false);
      for (let c = 0; c < colCount; c += 1) {
        const avg = rowCount > 0 ? colTotalWidths[c] / rowCount : colMaxWidths[c];
        if (colMaxWidths[c] <= 12 && avg <= 8) {
          tightCols[c] = true;
        }
      }

      const alignClass = (align: Tokens.TableCell['align']): string => {
        if (align === 'right') return ' align-right';
        if (align === 'center') return ' align-center';
        return '';
      };

      const theadCells = token.header
        .map((cell, c) => {
          const cls = `${tightCols[c] ? 'col-tight' : ''}${alignClass(token.align[c])}`.trim();
          const attr = cls ? ` class="${cls}"` : '';
          return `<th${attr}>${this.parser.parseInline(cell.tokens)}</th>`;
        })
        .join('');

      const tbodyRows = bodyCellsHtml
        .map((rowHtmls) => {
          const tds = rowHtmls
            .map((cellHtml, c) => {
              const cls = `${tightCols[c] ? 'col-tight' : ''}${alignClass(token.align[c])}`.trim();
              const attr = cls ? ` class="${cls}"` : '';
              return `<td${attr}>${cellHtml}</td>`;
            })
            .join('');
          return `<tr>${tds}</tr>`;
        })
        .join('\n');

      return `<div class="table-wrap"><table class="md-table"><thead><tr>${theadCells}</tr></thead><tbody>${tbodyRows}</tbody></table></div>\n`;
    },

    code(token: Tokens.Code): string {
      const langRaw = (token.lang || '').trim();
      const langNorm = normalizeCodeLang(langRaw);

      if (langNorm === 'mermaid') {
        hasMermaid = true;
        const mmdId = `lb-mmd-${++mermaidCounter}`;
        const rawSource = token.text;
        return `<div class="mermaid-block" data-mermaid-id="${mmdId}" data-lightbox-id="${mmdId}" data-mermaid-source="${escapeAttr(rawSource)}">
  <div class="mermaid-toolbar">
    <div class="mermaid-title-group">
      <span class="mermaid-badge">Mermaid</span>
      <span class="mermaid-engine-note hidden" data-mermaid-engine-note></span>
    </div>
    <div class="mermaid-actions">
      <div class="mermaid-style-seg" role="group" aria-label="图表风格">
        <button type="button" class="mermaid-style-btn active" data-mermaid-style="beautiful" title="精致现代排版（主流图种自动启用，其余自动兜底）">精致</button>
        <button type="button" class="mermaid-style-btn" data-mermaid-style="classic" title="官方 Mermaid 11 精调经典风格">经典</button>
        <button type="button" class="mermaid-style-btn" data-mermaid-style="handDrawn" title="手绘草图风格">手绘</button>
      </div>
      <button type="button" class="mermaid-icon-btn" data-mermaid-action="copy" title="复制 Mermaid 源码" aria-label="复制 Mermaid 源码">${renderMediaIconSvg('copy', 13)}</button>
      <button type="button" class="mermaid-icon-btn" data-mermaid-action="zoom" title="全屏放大查看" aria-label="全屏放大查看">${renderMediaIconSvg('fullscreen', 13)}</button>
    </div>
  </div>
  <div class="mermaid-stage" data-mermaid-stage>
    <div class="mermaid-loading">正在渲染图表…</div>
  </div>
  <div class="mermaid-error" data-mermaid-error hidden></div>
  <details class="mermaid-source-fold">
    <summary>查看 Mermaid 源码</summary>
    <pre><code class="language-mermaid">${escapeHtml(rawSource)}</code></pre>
  </details>
</div>\n`;
      }

      const displayLang = langRaw.split(/\s+/)[0] || langNorm || 'text';
      return `<div class="code-block" data-lang="${escapeAttr(langNorm || 'text')}">
  <div class="code-block-header">
    <span class="code-lang">${escapeHtml(displayLang)}</span>
    <button type="button" class="code-copy-btn" data-copy-code title="复制代码">复制</button>
  </div>
  <pre><code class="hljs${langNorm ? ` language-${escapeAttr(langNorm)}` : ''}" data-code-lang="${escapeAttr(langNorm)}">${escapeHtml(token.text)}</code></pre>
</div>\n`;
    },

    blockquote(this, token: Tokens.Blockquote): string {
      const firstToken = token.tokens[0];
      if (firstToken && firstToken.type === 'paragraph') {
        const firstText = firstToken.text || '';
        const calloutMatch = firstText.match(/^\[!([a-zA-Z0-9_-]+)\]([+-])?(?:[ \t]+([^\n]*))?(?:\n([\s\S]*))?$/);
        if (calloutMatch) {
          const rawType = calloutMatch[1].toLowerCase();
          const fold = calloutMatch[2] ?? '';
          const customTitleRaw = (calloutMatch[3] ?? '').trim();
          const firstParaRest = (calloutMatch[4] ?? '').trim();
          const kind: CalloutKind = CALLOUT_ALIAS_MAP[rawType] ?? 'note';
          const titleText = customTitleRaw || CALLOUT_DEFAULT_TITLE[kind];
          const iconSvg = calloutSvgIcon(kind);

          // 构造剩余内容 token（去掉首行 [!TYPE] ...）
          const contentParts: string[] = [];
          if (firstParaRest) {
            const parsedRest = localMarked.parseInline(firstParaRest) as string;
            contentParts.push(`<p>${parsedRest}</p>`);
          }
          if (token.tokens.length > 1) {
            contentParts.push(this.parser.parse(token.tokens.slice(1)));
          }
          const innerContent = contentParts.join('\n');

          if (fold === '+' || fold === '-') {
            const openAttr = fold === '+' ? ' open' : '';
            return `<details class="callout callout-${kind}" data-callout-type="${escapeAttr(rawType)}"${openAttr}>
  <summary class="callout-title">
    <span class="callout-icon">${iconSvg}</span>
    <span class="callout-title-text">${escapeHtml(titleText)}</span>
    <span class="callout-fold-chevron" aria-hidden="true"></span>
  </summary>
  <div class="callout-content">${innerContent}</div>
</details>\n`;
          }

          return `<div class="callout callout-${kind}" data-callout-type="${escapeAttr(rawType)}">
  <div class="callout-title">
    <span class="callout-icon">${iconSvg}</span>
    <span class="callout-title-text">${escapeHtml(titleText)}</span>
  </div>
  <div class="callout-content">${innerContent}</div>
</div>\n`;
        }
      }

      const bodyHtml = this.parser.parse(token.tokens);
      return `<blockquote class="md-blockquote">\n${bodyHtml}</blockquote>\n`;
    },

    checkbox(token: Tokens.Checkbox): string {
      const checkedAttr = token.checked ? ' checked' : '';
      return `<input type="checkbox" class="task-checkbox" disabled${checkedAttr} aria-label="${token.checked ? '已完成' : '未完成'}" /> `;
    },

    listitem(this, token: Tokens.ListItem): string {
      let bodyHtml = '';
      if (token.task) {
        const checkboxHtml = this.checkbox({ checked: Boolean(token.checked) });
        const inner = this.parser.parse(token.tokens);
        // 若 Marked 已自动在首段插入了 checkbox，避免重复
        if (inner.includes('class="task-checkbox"')) {
          bodyHtml = inner;
        } else if (inner.startsWith('<p>')) {
          bodyHtml = `<p>${checkboxHtml}${inner.slice(3)}`;
        } else {
          bodyHtml = `${checkboxHtml}${inner}`;
        }
        return `<li class="task-list-item${token.checked ? ' is-checked' : ''}">${bodyHtml}</li>\n`;
      }
      bodyHtml = this.parser.parse(token.tokens);
      return `<li>${bodyHtml}</li>\n`;
    },

    html(token: Tokens.HTML | Tokens.Tag): string {
      return sanitizeHtmlFragment(token.text);
    },
  };

  const localMarked = new Marked({ gfm: true, breaks: true, renderer });

  let bodyHtml = localMarked.parse(pre.markdown) as string;

  // 3) 还原所有受保护的 Obsidian / 数学公式 HTML 占位符
  if (pre.restoreTokens.size > 0) {
    bodyHtml = bodyHtml.replace(/LMP_HTML_PROT_\d+_END/g, (key) => pre.restoreTokens.get(key) ?? key);
  }

  // 4) 合并相邻图片与斜体图注
  bodyHtml = mergeAdjacentImageCaptions(bodyHtml);

  // 5) 最终 XSS 兜底加固
  bodyHtml = hardenFinalHtml(bodyHtml);

  // 6) 拼接 Frontmatter 属性卡片（默认开启）
  const fmCardHtml = includeFrontmatterCard && frontmatter
    ? renderFrontmatterCardHtml(frontmatter)
    : '';
  const finalHtml = fmCardHtml ? `${fmCardHtml}\n${bodyHtml}` : bodyHtml;

  return {
    html: finalHtml,
    frontmatter,
    toc,
    hasMermaid,
    hasMath: pre.hasMath,
    lightboxItems,
    derivedTitle,
  };
}

/* ========================= 浏览器端离线 Vendor 动态加载与后处理 ========================= */

interface MermaidApi {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
}

interface KatexApi {
  renderToString: (tex: string, options?: Record<string, unknown>) => string;
}

interface BeautifulMermaidApi {
  renderSvg: (source: string, isDark: boolean) => Promise<string>;
}

declare global {
  interface Window {
    mermaid?: MermaidApi;
    katex?: KatexApi;
    __LOP_HLJS__?: { highlightElement: (el: HTMLElement, lang?: string) => void };
    __LOP_BEAUTIFUL_MERMAID__?: BeautifulMermaidApi;
  }
}

const loadedScripts = new Map<string, Promise<void>>();
let mermaidRenderSeq = 0;

function loadScriptOnce(src: string): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  const existingPromise = loadedScripts.get(src);
  if (existingPromise) return existingPromise;

  const existingTag = document.querySelector<HTMLScriptElement>(`script[data-lmp-vendor-src="${CSS.escape(src)}"]`);
  if (existingTag && existingTag.dataset.loaded === '1') {
    return Promise.resolve();
  }

  const promise = new Promise<void>((resolve, reject) => {
    const script = existingTag ?? document.createElement('script');
    script.src = src;
    script.async = true;
    script.dataset.lmpVendorSrc = src;

    const onLoad = (): void => {
      script.dataset.loaded = '1';
      resolve();
    };
    const onError = (): void => {
      loadedScripts.delete(src);
      reject(new Error(`加载离线脚本失败：${src}`));
    };

    script.addEventListener('load', onLoad, { once: true });
    script.addEventListener('error', onError, { once: true });

    if (!existingTag) {
      document.head.appendChild(script);
    }
  });

  loadedScripts.set(src, promise);
  return promise;
}

function ensureStylesheetOnce(href: string, keyAttr: string): void {
  if (typeof document === 'undefined') return;
  const existing = document.querySelector<HTMLLinkElement>(`link[data-lmp-css="${CSS.escape(keyAttr)}"]`);
  if (existing) {
    if (existing.getAttribute('href') !== href) {
      existing.setAttribute('href', href);
    }
    return;
  }
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset.lmpCss = keyAttr;
  document.head.appendChild(link);
}

/** 同步 highlight.js 亮/暗主题样式表（复用同一 <link> 避免重复注入与闪烁） */
export function syncHljsTheme(assetOrigin: string, isDark: boolean): void {
  if (!assetOrigin || typeof document === 'undefined') return;
  const fileName = isDark ? 'github-dark.min.css' : 'github.min.css';
  const href = `${assetOrigin}/__vendor__/hljs/${fileName}`;
  ensureStylesheetOnce(href, 'hljs-theme');
}

const MERMAID_FONT_FAMILY =
  'Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

function getMermaidConfig(
  isDark: boolean,
  look: 'classic' | 'handDrawn' = 'classic'
): Record<string, unknown> {
  const isHandDrawn = look === 'handDrawn';
  const accent = isDark ? '#748ffc' : '#2563eb';
  const surface = isDark ? '#1d2230' : '#f8fafc';
  const cardBg = isDark ? '#171a22' : '#ffffff';
  const border = isDark ? '#3a4663' : '#cbd5e1';
  const fg = isDark ? '#e7eaf2' : '#181c24';
  const muted = isDark ? '#94a0b8' : '#64748b';
  const line = isDark ? '#7e8ba6' : '#64748b';

  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'base',
    look: isHandDrawn ? 'handDrawn' : 'classic',
    ...(isHandDrawn ? { handDrawnSeed: 42 } : {}),
    fontFamily: MERMAID_FONT_FAMILY,
    flowchart: {
      htmlLabels: true,
      curve: 'basis',
      padding: 18,
      nodeSpacing: 42,
      rankSpacing: 52,
    },
    themeVariables: {
      background: 'transparent',
      fontFamily: MERMAID_FONT_FAMILY,
      primaryColor: isDark ? '#232b42' : '#eff6ff',
      primaryBorderColor: accent,
      primaryTextColor: fg,
      lineColor: line,
      secondaryColor: surface,
      secondaryBorderColor: border,
      secondaryTextColor: fg,
      tertiaryColor: cardBg,
      tertiaryBorderColor: border,
      tertiaryTextColor: muted,
      mainBkg: isDark ? '#232b42' : '#ffffff',
      nodeBorder: accent,
      clusterBkg: isDark ? '#151924' : '#f8fafc',
      clusterBorder: border,
      titleColor: fg,
      edgeLabelBackground: cardBg,
      noteBkgColor: isDark ? '#252c3d' : '#fff9db',
      noteBorderColor: isDark ? '#3b4764' : '#e6d690',
      noteTextColor: isDark ? '#e7eaf2' : '#3d3115',
      actorBkg: isDark ? '#232b42' : '#eff6ff',
      actorBorder: accent,
      actorTextColor: fg,
      signalColor: line,
      signalTextColor: fg,
      pie1: isDark ? '#748ffc' : '#2563eb',
      pie2: isDark ? '#5c7cfa' : '#3b82f6',
      pie3: isDark ? '#4dabf7' : '#60a5fa',
      pie4: isDark ? '#8b9bd4' : '#93c5fd',
      pie5: isDark ? '#4c6ef5' : '#1d4ed8',
      pie6: isDark ? '#6c7890' : '#64748b',
      pieStrokeColor: cardBg,
      pieOuterStrokeColor: border,
      pieTitleTextColor: fg,
      pieSectionTextColor: '#ffffff',
      pieLegendTextColor: fg,
    },
    themeCSS: `
      .node rect, .node polygon, .node circle, .node ellipse {
        stroke-width: 1.5px;
      }
      .node rect {
        rx: 8px;
        ry: 8px;
      }
      .cluster rect {
        rx: 12px;
        ry: 12px;
        stroke-width: 1.2px;
        stroke-dasharray: 4 3;
      }
      .edgePath .path {
        stroke-width: 1.5px;
      }
      .edgeLabel {
        font-size: 12px;
      }
      .label {
        font-family: ${MERMAID_FONT_FAMILY};
      }
    `,
  };
}

function syncMermaidStyleButtons(block: HTMLElement, activeStyle: MermaidStyle): void {
  for (const btn of Array.from(block.querySelectorAll<HTMLButtonElement>('[data-mermaid-style]'))) {
    const isActive = btn.dataset.mermaidStyle === activeStyle;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
  }
}

function setMermaidEngineNote(block: HTMLElement, label: string, title?: string): void {
  const note = block.querySelector<HTMLElement>('[data-mermaid-engine-note]');
  if (!note) return;
  if (!label) {
    note.textContent = '';
    note.classList.add('hidden');
    note.removeAttribute('title');
    return;
  }
  note.textContent = label;
  note.classList.remove('hidden');
  if (title) {
    note.title = title;
  }
}

/** 按指定主题与风格重绘容器内所有 Mermaid 图表（beautiful-mermaid 默认 + 官方 Mermaid 11 自动兜底） */
export async function renderMermaidForTheme(
  container: HTMLElement,
  isDark: boolean,
  options: { assetOrigin?: string; style?: MermaidStyle } = {}
): Promise<void> {
  if (typeof window === 'undefined') return;
  const blocks = Array.from(container.querySelectorAll<HTMLElement>('.mermaid-block'));
  if (blocks.length === 0) return;

  const assetOrigin = options.assetOrigin || '';
  const targetStyle: MermaidStyle = options.style ?? 'beautiful';

  const ensureBeautifulLoaded = async (): Promise<BeautifulMermaidApi | null> => {
    if (window.__LOP_BEAUTIFUL_MERMAID__) return window.__LOP_BEAUTIFUL_MERMAID__;
    if (!assetOrigin) return null;
    try {
      await loadScriptOnce(`${assetOrigin}/__vendor__/mermaid/beautiful-mermaid.js`);
      return window.__LOP_BEAUTIFUL_MERMAID__ ?? null;
    } catch {
      return null;
    }
  };

  let officialMermaidInitializedLook: 'classic' | 'handDrawn' | null = null;
  const ensureOfficialMermaid = async (look: 'classic' | 'handDrawn'): Promise<MermaidApi | null> => {
    if (!window.mermaid && assetOrigin) {
      try {
        await loadScriptOnce(`${assetOrigin}/__vendor__/mermaid/mermaid.min.js`);
      } catch {
        return null;
      }
    }
    if (!window.mermaid) return null;
    if (officialMermaidInitializedLook !== look) {
      window.mermaid.initialize(getMermaidConfig(isDark, look));
      officialMermaidInitializedLook = look;
    }
    return window.mermaid;
  };

  for (const block of blocks) {
    syncMermaidStyleButtons(block, targetStyle);
    const source = block.dataset.mermaidSource ?? '';
    const stage = block.querySelector<HTMLElement>('[data-mermaid-stage]');
    const errBox = block.querySelector<HTMLElement>('[data-mermaid-error]');
    const fold = block.querySelector<HTMLDetailsElement>('.mermaid-source-fold');
    if (!stage) continue;

    if (!source.trim()) {
      stage.innerHTML = '';
      setMermaidEngineNote(block, '');
      if (errBox) {
        errBox.hidden = false;
        errBox.textContent = 'Mermaid 图表内容为空。';
      }
      continue;
    }

    // 1) 精致模式：优先走 beautiful-mermaid，不支持或报错时静默自动兜底到官方 Mermaid 11
    let usedFallback = false;
    if (targetStyle === 'beautiful') {
      const bmApi = await ensureBeautifulLoaded();
      if (bmApi) {
        try {
          const svg = await bmApi.renderSvg(source, isDark);
          stage.innerHTML = svg;
          stage.dataset.renderedTheme = isDark ? 'dark' : 'light';
          block.dataset.renderedEngine = 'beautiful';
          setMermaidEngineNote(block, '');
          block.classList.remove('is-error');
          block.classList.add('is-rendered');
          if (errBox) {
            errBox.hidden = true;
            errBox.textContent = '';
          }
          const svgEl = stage.querySelector('svg');
          if (svgEl) {
            svgEl.style.maxWidth = '100%';
            svgEl.style.height = 'auto';
          }
          continue;
        } catch {
          usedFallback = true;
        }
      } else {
        usedFallback = true;
      }
    }

    // 2) 官方 Mermaid 11 精调经典 / 手绘 / 自动兜底
    const look: 'classic' | 'handDrawn' = targetStyle === 'handDrawn' ? 'handDrawn' : 'classic';
    const official = await ensureOfficialMermaid(look);
    if (!official) {
      block.classList.remove('is-rendered');
      block.classList.add('is-error');
      stage.innerHTML = '';
      setMermaidEngineNote(block, '');
      if (errBox) {
        errBox.hidden = false;
        errBox.textContent = 'Mermaid 离线引擎加载失败，已展开源码。';
      }
      if (fold) fold.open = true;
      continue;
    }

    const renderId = `lmp-mmd-svg-${++mermaidRenderSeq}`;
    try {
      const { svg } = await official.render(renderId, source);
      stage.innerHTML = svg;
      stage.dataset.renderedTheme = isDark ? 'dark' : 'light';
      block.dataset.renderedEngine = usedFallback ? 'mermaid-fallback' : look;
      setMermaidEngineNote(
        block,
        usedFallback ? '官方兜底' : '',
        usedFallback ? '该图种或语法暂不支持精致引擎，已由官方 Mermaid 11 自动兜底渲染' : undefined
      );
      block.classList.remove('is-error');
      block.classList.add('is-rendered');
      if (errBox) {
        errBox.hidden = true;
        errBox.textContent = '';
      }
      const svgEl = stage.querySelector('svg');
      if (svgEl) {
        svgEl.style.maxWidth = '100%';
        svgEl.style.height = 'auto';
      }
    } catch (err) {
      const stray = document.getElementById(`d${renderId}`);
      if (stray) stray.remove();

      const msg = err instanceof Error ? err.message : String(err);
      block.classList.remove('is-rendered');
      block.classList.add('is-error');
      stage.innerHTML = '';
      setMermaidEngineNote(block, '');
      if (errBox) {
        errBox.hidden = false;
        errBox.textContent = `图表渲染失败：${msg.split('\n')[0] || '语法错误'}`;
      }
      if (fold) fold.open = true;
    }
  }
}

async function copyViaFallback(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // 降级 execCommand
    }
  }
  if (typeof document === 'undefined') return;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    document.execCommand('copy');
  } finally {
    textarea.remove();
  }
}

function flashButtonLabel(btn: HTMLButtonElement, label: string, duration = 1500): void {
  const prev = btn.dataset.origLabel ?? btn.textContent ?? '';
  btn.dataset.origLabel = prev;
  btn.textContent = label;
  btn.classList.add('is-copied');
  window.setTimeout(() => {
    btn.textContent = prev;
    btn.classList.remove('is-copied');
  }, duration);
}

function flashIconCopied(btn: HTMLButtonElement, duration = 1500): void {
  const prevHtml = btn.dataset.origHtml ?? btn.innerHTML;
  const prevTitle = btn.dataset.origTitle ?? btn.title;
  btn.dataset.origHtml = prevHtml;
  btn.dataset.origTitle = prevTitle;
  btn.innerHTML = renderMediaIconSvg('check', 13);
  btn.title = '已复制源码';
  btn.classList.add('is-copied');
  window.setTimeout(() => {
    btn.innerHTML = prevHtml;
    btn.title = prevTitle;
    btn.classList.remove('is-copied');
  }, duration);
}

/** 收集容器内全部 Lightbox 条目（图片 + 已渲染 Mermaid SVG + 媒体画廊图片卡） */
export function collectLightboxItems(container: HTMLElement): LightboxItem[] {
  const items: LightboxItem[] = [];
  const seen = new Set<string>();

  const nodes = container.querySelectorAll<HTMLElement>(
    'figure.md-figure[data-lightbox-id], .mermaid-block[data-lightbox-id], .shelf-card.is-image[data-lightbox-id]'
  );
  for (const node of Array.from(nodes)) {
    const id = node.dataset.lightboxId;
    if (!id || seen.has(id)) continue;
    seen.add(id);

    if (node.classList.contains('mermaid-block')) {
      const svgEl = node.querySelector<SVGElement>('[data-mermaid-stage] svg');
      if (!svgEl) continue;
      items.push({
        id,
        kind: 'mermaid',
        svgHtml: svgEl.outerHTML,
        alt: 'Mermaid 图表',
        caption: node.dataset.mermaidSource?.split('\n')[0]?.slice(0, 60) || 'Mermaid 图表',
      });
    } else if (node.classList.contains('shelf-card')) {
      const img = node.querySelector<HTMLImageElement>('img');
      if (!img) continue;
      const titleEl = node.querySelector<HTMLElement>('.shelf-title');
      items.push({
        id,
        kind: 'image',
        src: img.currentSrc || img.getAttribute('src') || '',
        alt: img.getAttribute('alt') || titleEl?.textContent?.trim() || '图片',
        caption: titleEl?.textContent?.trim() || undefined,
        width: img.naturalWidth || undefined,
        height: img.naturalHeight || undefined,
      });
    } else {
      const img = node.querySelector<HTMLImageElement>('img');
      if (!img) continue;
      const captionEl = node.querySelector<HTMLElement>('figcaption');
      items.push({
        id,
        kind: 'image',
        src: img.currentSrc || img.getAttribute('src') || '',
        alt: img.getAttribute('alt') || '图片',
        caption: captionEl?.textContent?.trim() || img.getAttribute('title') || undefined,
        width: img.naturalWidth || undefined,
        height: img.naturalHeight || undefined,
      });
    }
  }

  return items;
}

/* ========================= 可见式媒体预览画廊（.md-media-shelf） ========================= */

const shelfObservers = new WeakMap<HTMLElement, IntersectionObserver>();
let shelfLightboxSeq = 0;

type ShelfMediaKind = 'video' | 'audio' | 'image' | 'html' | 'pdf';

interface ShelfMediaEntry {
  kind: ShelfMediaKind;
  target: string;
  url: string;
  title: string;
  fileName: string;
}

function hydrateLazyMediaElement(el: HTMLMediaElement): void {
  const lazySrc = el.dataset.lazySrc;
  if (!lazySrc) return;
  el.preload = 'metadata';
  el.src = lazySrc;
  delete el.dataset.lazySrc;
}

function createShelfCardElement(
  entry: ShelfMediaEntry,
  onOpenLightbox?: (id: string) => void
): HTMLElement {
  const card = document.createElement('div');
  card.className = `shelf-card is-${entry.kind}`;
  card.dataset.mediaKind = entry.kind;
  card.dataset.mediaTarget = entry.target;

  if (entry.kind === 'video') {
    const thumb = document.createElement('div');
    thumb.className = 'shelf-thumb-video';

    const video = document.createElement('video');
    video.className = 'shelf-video';
    video.dataset.lazySrc = entry.url;
    video.muted = true;
    video.playsInline = true;
    video.preload = 'none';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'shelf-play-btn';
    playBtn.title = '原地试播';
    playBtn.setAttribute('aria-label', '原地试播');
    playBtn.innerHTML = renderMediaIconSvg('play', 18);

    const badge = document.createElement('span');
    badge.className = 'shelf-badge';
    badge.textContent = '视频';

    const pipBtn = document.createElement('button');
    pipBtn.type = 'button';
    pipBtn.className = 'shelf-pip-btn';
    pipBtn.dataset.openMiniPlayer = '';
    pipBtn.dataset.mediaTarget = entry.target;
    pipBtn.dataset.mediaKind = 'video';
    pipBtn.dataset.mediaSrc = entry.url;
    pipBtn.dataset.mediaTitle = entry.title;
    pipBtn.title = '在右下角悬浮小窗播放（可边读边看）';
    pipBtn.setAttribute('aria-label', '悬浮小窗播放');
    pipBtn.innerHTML = renderMediaIconSvg('miniPlayer', 14);

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.className = 'shelf-stop-btn';
    stopBtn.title = '停止播放';
    stopBtn.setAttribute('aria-label', '停止播放');
    stopBtn.innerHTML = renderMediaIconSvg('close', 13);

    const activatePlayback = (ev: Event): void => {
      ev.preventDefault();
      ev.stopPropagation();
      if (thumb.classList.contains('is-active')) return;
      // 互斥单播：暂停页面内其他正在播放的画廊音视频
      for (const other of document.querySelectorAll<HTMLMediaElement>('video.shelf-video, audio.shelf-audio')) {
        if (other !== video && !other.paused) {
          other.pause();
        }
      }
      hydrateLazyMediaElement(video);
      video.muted = false;
      video.controls = true;
      thumb.classList.add('is-active', 'is-playing');
      playBtn.hidden = true;
      void video.play().catch(() => {
        // 某些浏览器拒绝带声自动播放时保留原生 controls 供用户手动播放
        thumb.classList.remove('is-playing');
      });
    };

    const stopPlayback = (ev: Event): void => {
      ev.preventDefault();
      ev.stopPropagation();
      video.pause();
      try {
        video.currentTime = 0;
      } catch {
        // 忽略未就绪时重置进度异常
      }
      video.controls = false;
      video.muted = true;
      thumb.classList.remove('is-active', 'is-playing');
      playBtn.hidden = false;
    };

    // 将播放/暂停/进度控制权完整交还原生 <video controls>，同步 UI 状态类
    video.addEventListener('play', () => {
      if (thumb.classList.contains('is-active')) {
        thumb.classList.add('is-playing');
      }
    });
    video.addEventListener('pause', () => {
      thumb.classList.remove('is-playing');
    });
    video.addEventListener('ended', () => {
      thumb.classList.remove('is-playing');
    });

    playBtn.addEventListener('click', activatePlayback);
    stopBtn.addEventListener('click', stopPlayback);
    thumb.addEventListener('click', (ev) => {
      if (thumb.classList.contains('is-active')) return;
      activatePlayback(ev);
    });

    thumb.append(video, playBtn, pipBtn, stopBtn, badge);

    const meta = document.createElement('div');
    meta.className = 'shelf-meta';

    const titleEl = document.createElement('span');
    titleEl.className = 'shelf-title';
    titleEl.title = entry.title;
    titleEl.textContent = entry.title;

    const actions = document.createElement('div');
    actions.className = 'shelf-actions';

    const miniBtn = document.createElement('button');
    miniBtn.type = 'button';
    miniBtn.className = 'shelf-icon-btn is-mini';
    miniBtn.dataset.openMiniPlayer = '';
    miniBtn.dataset.mediaTarget = entry.target;
    miniBtn.dataset.mediaKind = 'video';
    miniBtn.dataset.mediaSrc = entry.url;
    miniBtn.dataset.mediaTitle = entry.title;
    miniBtn.title = '在右下角悬浮小窗播放（边读边看）';
    miniBtn.setAttribute('aria-label', '悬浮小窗播放');
    miniBtn.innerHTML = renderMediaIconSvg('miniPlayer', 14);

    const pluginBtn = document.createElement('button');
    pluginBtn.type = 'button';
    pluginBtn.className = 'shelf-icon-btn';
    pluginBtn.dataset.openMediaPlugin = '';
    pluginBtn.dataset.mediaTarget = entry.target;
    pluginBtn.dataset.mediaKind = 'video';
    pluginBtn.dataset.mediaSrc = entry.url;
    pluginBtn.dataset.mediaTitle = entry.title;
    pluginBtn.title = '同步进度并在反重力影音预览插件中打开';
    pluginBtn.setAttribute('aria-label', '在影音预览插件中打开');
    pluginBtn.innerHTML = renderMediaIconSvg('mediaPlugin', 14);

    const localBtn = document.createElement('button');
    localBtn.type = 'button';
    localBtn.className = 'shelf-icon-btn';
    localBtn.dataset.openLocalPlayer = '';
    localBtn.dataset.mediaTarget = entry.target;
    localBtn.dataset.mediaKind = 'video';
    localBtn.dataset.mediaTitle = entry.title;
    localBtn.title = '用本机播放器打开 (IINA / QuickTime / VLC)';
    localBtn.setAttribute('aria-label', '用本机播放器打开');
    localBtn.innerHTML = renderMediaIconSvg('localPlayer', 14);

    actions.append(miniBtn, pluginBtn, localBtn);
    meta.append(titleEl, actions);
    card.append(thumb, meta);
    return card;
  }

  if (entry.kind === 'audio') {
    const top = document.createElement('div');
    top.className = 'shelf-audio-top';

    const icon = document.createElement('span');
    icon.className = 'shelf-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = mediaTypeIconSvg('audio', 15);

    const titleEl = document.createElement('span');
    titleEl.className = 'shelf-title';
    titleEl.title = entry.title;
    titleEl.textContent = entry.title;

    const actions = document.createElement('div');
    actions.className = 'shelf-actions';

    const miniBtn = document.createElement('button');
    miniBtn.type = 'button';
    miniBtn.className = 'shelf-icon-btn is-mini';
    miniBtn.dataset.openMiniPlayer = '';
    miniBtn.dataset.mediaTarget = entry.target;
    miniBtn.dataset.mediaKind = 'audio';
    miniBtn.dataset.mediaSrc = entry.url;
    miniBtn.dataset.mediaTitle = entry.title;
    miniBtn.title = '在右下角悬浮小窗连续收听';
    miniBtn.setAttribute('aria-label', '悬浮小窗收听');
    miniBtn.innerHTML = renderMediaIconSvg('miniPlayer', 14);

    const pluginBtn = document.createElement('button');
    pluginBtn.type = 'button';
    pluginBtn.className = 'shelf-icon-btn';
    pluginBtn.dataset.openMediaPlugin = '';
    pluginBtn.dataset.mediaTarget = entry.target;
    pluginBtn.dataset.mediaKind = 'audio';
    pluginBtn.dataset.mediaSrc = entry.url;
    pluginBtn.dataset.mediaTitle = entry.title;
    pluginBtn.title = '在反重力影音预览插件中打开';
    pluginBtn.setAttribute('aria-label', '在影音预览插件中打开');
    pluginBtn.innerHTML = renderMediaIconSvg('mediaPlugin', 14);

    const localBtn = document.createElement('button');
    localBtn.type = 'button';
    localBtn.className = 'shelf-icon-btn';
    localBtn.dataset.openLocalPlayer = '';
    localBtn.dataset.mediaTarget = entry.target;
    localBtn.dataset.mediaKind = 'audio';
    localBtn.dataset.mediaTitle = entry.title;
    localBtn.title = '用本机播放器打开';
    localBtn.setAttribute('aria-label', '用本机播放器打开');
    localBtn.innerHTML = renderMediaIconSvg('localPlayer', 14);

    actions.append(miniBtn, pluginBtn, localBtn);
    top.append(icon, titleEl, actions);

    const audio = document.createElement('audio');
    audio.className = 'shelf-audio';
    audio.controls = true;
    audio.preload = 'none';
    audio.dataset.lazySrc = entry.url;

    card.append(top, audio);
    return card;
  }

  if (entry.kind === 'image') {
    const lbId = `lb-shelf-img-${++shelfLightboxSeq}`;
    card.dataset.lightboxId = lbId;

    const thumb = document.createElement('div');
    thumb.className = 'shelf-thumb-image';

    const img = document.createElement('img');
    img.src = entry.url;
    img.alt = entry.title;
    img.loading = 'lazy';
    img.dataset.lightboxId = lbId;
    img.style.cursor = 'zoom-in';

    if (onOpenLightbox) {
      thumb.addEventListener('click', (ev) => {
        ev.preventDefault();
        onOpenLightbox(lbId);
      });
    }

    thumb.append(img);

    const meta = document.createElement('div');
    meta.className = 'shelf-meta';

    const titleEl = document.createElement('span');
    titleEl.className = 'shelf-title';
    titleEl.title = entry.title;
    titleEl.textContent = entry.title;

    const badge = document.createElement('span');
    badge.className = 'shelf-badge is-image';
    badge.textContent = '图片';

    meta.append(titleEl, badge);
    card.append(thumb, meta);
    return card;
  }

  // html / pdf 精致文档预览卡（选项 A：整卡可点，在本插件内原地打开，不外跳）
  const isHtml = entry.kind === 'html';
  card.classList.add('is-clickable-card');
  card.dataset.openLocalTarget = entry.target;
  card.dataset.mediaKind = entry.kind;
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.title = isHtml ? '点击在本工作台原地打开网页预览' : '点击在本工作台原地打开 PDF';
  card.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      card.click();
    }
  });

  const docBody = document.createElement('div');
  docBody.className = 'shelf-doc-body';

  const icon = document.createElement('span');
  icon.className = `shelf-doc-icon is-${entry.kind}`;
  icon.setAttribute('aria-hidden', 'true');
  icon.innerHTML = mediaTypeIconSvg(entry.kind, 18);

  const info = document.createElement('div');
  info.className = 'shelf-doc-info';

  const titleEl = document.createElement('span');
  titleEl.className = 'shelf-title';
  titleEl.title = entry.title;
  titleEl.textContent = entry.title;

  const subEl = document.createElement('span');
  subEl.className = 'shelf-sub';
  subEl.title = entry.fileName;
  subEl.textContent = entry.fileName;

  info.append(titleEl, subEl);
  docBody.append(icon, info);

  const meta = document.createElement('div');
  meta.className = 'shelf-meta';

  const badge = document.createElement('span');
  badge.className = `shelf-badge is-${entry.kind}`;
  badge.textContent = isHtml ? 'HTML' : 'PDF';

  const actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  actionBtn.className = 'shelf-icon-btn';
  actionBtn.title = '在本工作台原地打开预览';
  actionBtn.setAttribute('aria-label', '在本工作台原地打开预览');
  actionBtn.innerHTML = renderMediaIconSvg('expand', 14);

  meta.append(badge, actionBtn);
  card.append(docBody, meta);
  return card;
}

function buildMediaShelves(
  container: HTMLElement,
  options: {
    resolveAssetUrl?: ResolveAssetUrlFn;
    onOpenLightbox?: (id: string) => void;
    isRoot: boolean;
    inlineMediaPreview?: boolean;
  }
): void {
  if (typeof document === 'undefined') return;

  if (options.isRoot) {
    container.dataset.inlineMedia = options.inlineMediaPreview === false ? 'off' : 'on';
  }

  // 清理旧的 IntersectionObserver，防止文档切换泄露
  const prevObserver = shelfObservers.get(container);
  if (prevObserver) {
    prevObserver.disconnect();
    shelfObservers.delete(container);
  }

  // 收集本容器所有直接属于各 <p> / <li> 的可画廊化媒体链接
  const blocks = Array.from(container.querySelectorAll<HTMLElement>('p, li'));
  const createdLazyMedia: HTMLMediaElement[] = [];

  for (const block of blocks) {
    if (block.closest('.md-media-shelf, .md-media-card')) continue;
    // 跳过已有画廊紧邻的段落
    if (block.tagName === 'P' && block.nextElementSibling?.matches('[data-media-shelf="true"]')) {
      continue;
    }
    if (
      block.tagName === 'LI' &&
      Array.from(block.children).some((ch) => ch.matches('[data-media-shelf="true"]'))
    ) {
      continue;
    }

    const links = Array.from(block.querySelectorAll<HTMLAnchorElement>('a.md-media-link')).filter(
      (a) =>
        a.closest('p, li') === block &&
        !a.closest('.md-media-card, .md-media-header, .obsidian-embed-header, .md-media-shelf')
    );
    if (links.length === 0) continue;

    // 收集同容器内已被直接内嵌的图片/音视频/iframe URL 供去重跳过
    const embeddedUrls = new Set<string>();
    for (const el of Array.from(block.querySelectorAll<HTMLElement>('img[src], video[src], audio[src], iframe[src]'))) {
      const s = el.getAttribute('src');
      if (s) embeddedUrls.add(s);
    }

    const seenUrls = new Set<string>();
    const entries: ShelfMediaEntry[] = [];

    for (const link of links) {
      const kindRaw = link.dataset.mediaKind;
      if (
        kindRaw !== 'video' &&
        kindRaw !== 'audio' &&
        kindRaw !== 'image' &&
        kindRaw !== 'html' &&
        kindRaw !== 'pdf'
      ) {
        continue;
      }
      const target = (link.dataset.mediaLink || link.getAttribute('href') || '').trim();
      if (!target) continue;

      const resolved =
        link.dataset.assetUrl ||
        (options.resolveAssetUrl ? options.resolveAssetUrl(target) : target);
      if (!resolved || isDangerousUrl(resolved)) continue;
      if (embeddedUrls.has(resolved) || seenUrls.has(resolved)) continue;
      seenUrls.add(resolved);

      const fileName = safeDecodeURIComponent(stripQueryAndHash(target)).split('/').pop() || target;
      const linkText = link.textContent?.trim() || '';
      entries.push({
        kind: kindRaw,
        target,
        url: resolved,
        title: linkText || fileName,
        fileName,
      });
    }

    if (entries.length === 0) continue;

    const shelf = document.createElement('div');
    shelf.className = 'md-media-shelf';
    shelf.dataset.mediaShelf = 'true';

    for (const entry of entries) {
      const card = createShelfCardElement(entry, options.onOpenLightbox);
      shelf.appendChild(card);
      for (const mediaEl of Array.from(card.querySelectorAll<HTMLMediaElement>('[data-lazy-src]'))) {
        createdLazyMedia.push(mediaEl);
      }
    }

    if (block.tagName === 'LI') {
      const nestedList = Array.from(block.children).find(
        (ch) => ch.tagName === 'UL' || ch.tagName === 'OL'
      );
      if (nestedList) {
        block.insertBefore(shelf, nestedList);
      } else {
        block.appendChild(shelf);
      }
    } else {
      block.insertAdjacentElement('afterend', shelf);
    }
  }

  // 为长文档视频/音频首帧启用懒加载（进入视口附近 240px 内再赋 src + preload="metadata"）
  const allLazyMedia =
    createdLazyMedia.length > 0
      ? createdLazyMedia
      : Array.from(container.querySelectorAll<HTMLMediaElement>('.md-media-shelf [data-lazy-src]'));

  if (allLazyMedia.length === 0) return;

  if (typeof IntersectionObserver !== 'undefined') {
    const observer = new IntersectionObserver(
      (obsEntries) => {
        for (const obsEntry of obsEntries) {
          if (!obsEntry.isIntersecting) continue;
          const targetEl = obsEntry.target as HTMLMediaElement;
          hydrateLazyMediaElement(targetEl);
          observer.unobserve(targetEl);
        }
      },
      { rootMargin: '240px 0px' }
    );
    for (const el of allLazyMedia) {
      observer.observe(el);
    }
    shelfObservers.set(container, observer);
  } else {
    for (const el of allLazyMedia) {
      hydrateLazyMediaElement(el);
    }
  }
}

/**
 * 浏览器端后处理与离线 Vendor 按需加载增强：
 * - 按需加载 hljs 主题 CSS、katex.min.css + katex.min.js、mermaid.min.js
 * - 渲染数学公式与 Mermaid 图表（带错误兜底与亮暗自适应）
 * - 递归展开 ![[子笔记]]（默认最多 3 层，防循环引用）
 * - 绑定代码复制、锚点复制、Mermaid 放大/复制与图片点击进 Lightbox
 */
export async function enhanceRenderedDocument(
  container: HTMLElement,
  options: EnhanceDocumentOptions
): Promise<LightboxItem[]> {
  if (typeof document === 'undefined') return [];

  const {
    assetOrigin,
    isDark,
    resolveEmbed,
    resolveAssetUrl,
    onOpenLightbox,
    onCopyText,
    inlineMediaPreview = true,
    maxEmbedDepth = 3,
  } = options;
  const depth = options._embedDepth ?? 0;
  const visited = options._embedVisited ?? new Set<string>();

  const doCopy = async (text: string): Promise<void> => {
    if (onCopyText) {
      await onCopyText(text);
    } else {
      await copyViaFallback(text);
    }
  };

  // 1) 代码高亮主题与离线语法高亮包（仅在文档含代码块时按需加载）
  const hasCode = options.hasCode ?? Boolean(container.querySelector('.code-block pre code'));
  const vendorTasks: Promise<void>[] = [];
  if (hasCode && assetOrigin) {
    syncHljsTheme(assetOrigin, isDark);
    vendorTasks.push(
      loadScriptOnce(`${assetOrigin}/__vendor__/hljs/hljs-bundle.js`)
        .then(() => {
          const api = window.__LOP_HLJS__;
          if (!api) return;
          for (const codeEl of Array.from(container.querySelectorAll<HTMLElement>('.code-block pre code[data-code-lang]'))) {
            if (codeEl.dataset.hljsDone === '1') continue;
            const lang = (codeEl.dataset.codeLang || '').trim();
            if (lang) {
              api.highlightElement(codeEl, lang);
            }
          }
        })
        .catch(() => {
          // 离线高亮包加载失败时保留已转义纯文本
        })
    );
  }

  // 2) 绑定代码复制与标题锚点复制（仅首次绑定）
  for (const btn of Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-copy-code]'))) {
    if (btn.dataset.bound === '1') continue;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const codeEl = btn.closest('.code-block')?.querySelector('pre code');
      if (!codeEl) return;
      void doCopy(codeEl.textContent ?? '').then(() => flashButtonLabel(btn, '已复制'));
    });
  }

  for (const btn of Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-copy-anchor]'))) {
    if (btn.dataset.bound === '1') continue;
    btn.dataset.bound = '1';
    btn.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const anchor = btn.dataset.copyAnchor ?? '';
      if (!anchor) return;
      void doCopy(`#${anchor}`).then(() => flashButtonLabel(btn, '✓', 1200));
    });
  }

  // 3) 并行加载 KaTeX 与 Mermaid（仅在存在对应节点时触发，零多余请求）
  const hasMathNodes = options.hasMath ?? Boolean(container.querySelector('.math-block, .math-inline'));
  const hasMermaidNodes = options.hasMermaid ?? Boolean(container.querySelector('.mermaid-block'));

  if (hasMathNodes && assetOrigin) {
    ensureStylesheetOnce(`${assetOrigin}/__vendor__/katex/katex.min.css`, 'katex-css');
    vendorTasks.push(
      loadScriptOnce(`${assetOrigin}/__vendor__/katex/katex.min.js`)
        .then(() => {
          if (!window.katex) return;
          for (const el of Array.from(container.querySelectorAll<HTMLElement>('.math-block, .math-inline'))) {
            if (el.dataset.mathRendered === '1') continue;
            const tex = el.dataset.tex ?? '';
            const displayMode = el.classList.contains('math-block');
            try {
              el.innerHTML = window.katex.renderToString(tex, {
                displayMode,
                throwOnError: false,
                strict: 'ignore',
                output: 'htmlAndMathml',
              });
              el.dataset.mathRendered = '1';
            } catch {
              el.classList.add('is-math-error');
            }
          }
        })
        .catch(() => {
          // 离线库加载失败时保留 fallback 文本，绝不白屏
        })
    );
  }

  if (hasMermaidNodes && assetOrigin) {
    vendorTasks.push(
      renderMermaidForTheme(container, isDark, {
        assetOrigin,
        style: options.mermaidStyle ?? 'beautiful',
      })
    );
  }

  // 4) 展开 ![[子笔记]] 嵌入（最多 maxEmbedDepth 层，防循环）
  if (resolveEmbed) {
    const embeds = Array.from(
      container.querySelectorAll<HTMLElement>('.obsidian-embed[data-embed-target]:not(.obsidian-embed-pdf)')
    );
    const embedTasks = embeds.map(async (embedEl) => {
      if (embedEl.dataset.embedLoaded === '1') return;
      embedEl.dataset.embedLoaded = '1';
      const target = (embedEl.dataset.embedTarget ?? '').trim();
      const heading = (embedEl.dataset.embedHeading ?? '').trim() || undefined;
      const bodyEl = embedEl.querySelector<HTMLElement>('.obsidian-embed-body');
      if (!target || !bodyEl) return;

      const cycleKey = `${target}#${heading ?? ''}`.toLowerCase();
      if (depth >= maxEmbedDepth) {
        bodyEl.innerHTML = `<div class="obsidian-embed-notice">已达到最大嵌套层数（${maxEmbedDepth} 层），请点击「打开原文」查看。</div>`;
        return;
      }
      if (visited.has(cycleKey)) {
        bodyEl.innerHTML = `<div class="obsidian-embed-notice">检测到循环嵌入引用，已跳过展开。</div>`;
        return;
      }

      try {
        const res = await resolveEmbed(target, heading);
        if (!res.found || typeof res.content !== 'string') {
          embedEl.classList.add('is-missing');
          bodyEl.innerHTML = `<div class="obsidian-embed-notice">${escapeHtml(res.error || `未找到嵌入笔记：${target}`)}</div>`;
          return;
        }
        const titleEl = embedEl.querySelector<HTMLElement>('.obsidian-embed-title');
        if (titleEl && res.title) {
          titleEl.textContent = res.heading ? `${res.title} › ${res.heading}` : res.title;
        }
        const parsed = parseMarkdownToHtml(res.content, {
          resolveAssetUrl,
          includeFrontmatterCard: false,
        });
        bodyEl.innerHTML = parsed.html;

        const nextVisited = new Set(visited);
        nextVisited.add(cycleKey);
        await enhanceRenderedDocument(bodyEl, {
          assetOrigin,
          isDark,
          hasMermaid: parsed.hasMermaid,
          hasMath: parsed.hasMath,
          mermaidStyle: options.mermaidStyle,
          onMermaidStyleChange: options.onMermaidStyleChange,
          resolveEmbed,
          resolveAssetUrl,
          onOpenLightbox,
          onCopyText,
          inlineMediaPreview,
          maxEmbedDepth,
          _embedDepth: depth + 1,
          _embedVisited: nextVisited,
        });
      } catch (err) {
        embedEl.classList.add('is-missing');
        const msg = err instanceof Error ? err.message : String(err);
        bodyEl.innerHTML = `<div class="obsidian-embed-notice">加载嵌入失败：${escapeHtml(msg)}</div>`;
      }
    });
    await Promise.all([...vendorTasks, ...embedTasks]);
  } else {
    await Promise.all(vendorTasks);
  }

  // 5) 绑定图片与 Mermaid 放大、复制交互
  if (onOpenLightbox) {
    for (const fig of Array.from(container.querySelectorAll<HTMLElement>('figure.md-figure[data-lightbox-id]'))) {
      const img = fig.querySelector<HTMLImageElement>('img');
      if (!img || img.dataset.lbBound === '1') continue;
      img.dataset.lbBound = '1';
      img.style.cursor = 'zoom-in';
      img.addEventListener('click', (ev) => {
        ev.preventDefault();
        const lbId = fig.dataset.lightboxId;
        if (lbId) onOpenLightbox(lbId);
      });
    }
  }

  for (const block of Array.from(container.querySelectorAll<HTMLElement>('.mermaid-block'))) {
    for (const styleBtn of Array.from(block.querySelectorAll<HTMLButtonElement>('[data-mermaid-style]'))) {
      if (styleBtn.dataset.bound === '1') continue;
      styleBtn.dataset.bound = '1';
      styleBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const rawStyle = styleBtn.dataset.mermaidStyle;
        if (rawStyle !== 'beautiful' && rawStyle !== 'classic' && rawStyle !== 'handDrawn') return;
        const rootContainer = block.closest<HTMLElement>('#md-article') ?? container;
        const curDark = document.documentElement.getAttribute('data-theme') === 'dark';
        void renderMermaidForTheme(rootContainer, curDark, {
          assetOrigin,
          style: rawStyle,
        }).then(() => {
          options.onMermaidStyleChange?.(rawStyle);
        });
      });
    }

    const copyBtn = block.querySelector<HTMLButtonElement>('button[data-mermaid-action="copy"]');
    if (copyBtn && copyBtn.dataset.bound !== '1') {
      copyBtn.dataset.bound = '1';
      copyBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        void doCopy(block.dataset.mermaidSource ?? '').then(() => flashIconCopied(copyBtn));
      });
    }

    const zoomBtn = block.querySelector<HTMLButtonElement>('button[data-mermaid-action="zoom"]');
    if (zoomBtn && zoomBtn.dataset.bound !== '1' && onOpenLightbox) {
      zoomBtn.dataset.bound = '1';
      zoomBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const lbId = block.dataset.lightboxId;
        if (lbId && block.classList.contains('is-rendered')) {
          onOpenLightbox(lbId);
        }
      });
    }

    const stage = block.querySelector<HTMLElement>('[data-mermaid-stage]');
    if (stage && stage.dataset.lbBound !== '1' && onOpenLightbox) {
      stage.dataset.lbBound = '1';
      stage.addEventListener('click', () => {
        const lbId = block.dataset.lightboxId;
        if (lbId && block.classList.contains('is-rendered')) {
          onOpenLightbox(lbId);
        }
      });
    }
  }

  // 6) 自动为正文媒体链接构建可见式预览画廊（.md-media-shelf）并启用懒加载首帧
  buildMediaShelves(container, {
    resolveAssetUrl,
    onOpenLightbox,
    isRoot: depth === 0,
    inlineMediaPreview,
  });

  return collectLightboxItems(container);
}
