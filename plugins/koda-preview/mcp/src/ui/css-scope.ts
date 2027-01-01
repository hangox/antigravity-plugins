/**
 * 将时间线原始 CSS 安全限定到 #koda-stage-canvas 作用域内
 * - 完整保留 @keyframes ... { ... } 规则
 * - 丢弃顶层 html / body / main / section 基础规则，防止污染面板 UI
 * - 为剩余选择器加上 #koda-stage-canvas 前缀
 */

const STRIPPED_BASE_SELECTORS = new Set(['html', 'body', 'main', 'section', ':root', '*']);

/** 判断选择器列表中的单项是否为需要剥离的文档级基础选择器 */
function isStrippedSelector(sel: string): boolean {
  const cleaned = sel.trim().toLowerCase();
  return STRIPPED_BASE_SELECTORS.has(cleaned);
}

/** 对单个选择器列表添加作用域前缀 */
function scopeSelectorList(rawSelector: string, scope: string): string {
  const parts = rawSelector
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((s) => !isStrippedSelector(s))
    .map((s) => (s.startsWith(scope) ? s : `${scope} ${s}`));
  return parts.join(', ');
}

/** 扫描并作用域化一段 CSS 字符串（支持嵌套大括号如 @keyframes / @media） */
export function scopeTimelineCss(rawCss: string, scope = '#koda-stage-canvas'): string {
  if (!rawCss || !rawCss.trim()) return '';
  // 去掉注释
  const src = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  let i = 0;
  const len = src.length;

  while (i < len) {
    // 跳过空白
    while (i < len && /\s/.test(src[i])) i += 1;
    if (i >= len) break;

    const braceStart = src.indexOf('{', i);
    if (braceStart < 0) break;

    const header = src.slice(i, braceStart).trim();

    // 找到匹配的闭合大括号
    let depth = 1;
    let j = braceStart + 1;
    while (j < len && depth > 0) {
      if (src[j] === '{') depth += 1;
      else if (src[j] === '}') depth -= 1;
      j += 1;
    }
    const body = src.slice(braceStart + 1, Math.max(braceStart + 1, j - 1));
    i = j;

    if (!header) continue;

    const lower = header.toLowerCase();
    if (lower.startsWith('@keyframes') || lower.startsWith('@-webkit-keyframes')) {
      // @keyframes 完整保留
      out.push(`${header} {${body}}`);
      continue;
    }
    if (lower.startsWith('@media') || lower.startsWith('@supports')) {
      const inner = scopeTimelineCss(body, scope);
      if (inner.trim()) out.push(`${header} {\n${inner}\n}`);
      continue;
    }
    if (lower.startsWith('@')) {
      // 忽略 @font-face / @import 等可能干扰外层的规则（除 keyframes/media 外）
      continue;
    }

    const scopedSel = scopeSelectorList(header, scope);
    if (scopedSel) {
      out.push(`${scopedSel} {${body}}`);
    }
  }

  return out.join('\n');
}
