/**
 * 离线按需加载的 beautiful-mermaid 高颜值 SVG 渲染包（内置 ELK 分层正交布局）
 *
 * 构建输出至 dist/vendor/mermaid/beautiful-mermaid.js，
 * 默认优先用于 flowchart / graph / sequenceDiagram / stateDiagram / classDiagram / erDiagram 等主流图种，
 * 遇到不支持的图种或语法时抛出异常，由上层无缝自动兜底到官方 mermaid@11。
 */

import { renderMermaidSVGAsync } from 'beautiful-mermaid';

export interface LopBeautifulMermaidApi {
  renderSvg(source: string, isDark: boolean): Promise<string>;
}

const FONT_FAMILY =
  'Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

const LIGHT_PALETTE = {
  bg: '#ffffff',
  surface: '#f8fafc',
  fg: '#181c24',
  accent: '#2563eb',
  muted: '#64748b',
  border: '#cbd5e1',
  line: '#64748b',
};

const DARK_PALETTE = {
  bg: '#171a22',
  surface: '#1d2230',
  fg: '#e7eaf2',
  accent: '#748ffc',
  muted: '#94a0b8',
  border: '#343b4c',
  line: '#7e8ba6',
};

const SVG_NS = 'http://www.w3.org/2000/svg';

function buildTopRoundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const radius = Math.max(0, Math.min(r, w / 2, h));
  return [
    `M ${x + radius},${y}`,
    `H ${x + w - radius}`,
    `Q ${x + w},${y} ${x + w},${y + radius}`,
    `V ${y + h}`,
    `H ${x}`,
    `V ${y + radius}`,
    `Q ${x},${y} ${x + radius},${y}`,
    'Z',
  ].join(' ');
}

function getNumericAttr(el: Element, name: string): number {
  const raw = el.getAttribute(name);
  const val = raw ? Number.parseFloat(raw) : 0;
  return Number.isFinite(val) ? val : 0;
}

/**
 * 对 beautiful-mermaid 输出的 SVG 做圆角与离线精修：
 * 1. 移除外网 Google Fonts @import，确保 100% 离线零外网请求
 * 2. 将生硬的直角节点/参与者/实体/边标签统一升级为柔和圆角
 * 3. 将 subgraph 分组容器与顶部标题栏同步改为上圆下直贴合圆角，严丝合缝
 */
function polishBeautifulMermaidSvg(rawSvg: string): string {
  if (typeof DOMParser === 'undefined' || typeof XMLSerializer === 'undefined') {
    return rawSvg;
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawSvg, 'image/svg+xml');
  const svg = doc.documentElement;
  if (!svg || svg.tagName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) {
    return rawSvg;
  }

  // 1) 移除外网 Google Fonts @import
  for (const styleEl of Array.from(svg.querySelectorAll('style'))) {
    const css = styleEl.textContent || '';
    if (css.includes('@import')) {
      styleEl.textContent = css.replace(/@import\s+url\([^)]+\)\s*;?\s*/gi, '');
    }
  }

  // 2) 节点、时序参与者、类图/ER 实体统一圆角
  for (const rect of Array.from(
    svg.querySelectorAll('g.node > rect, g.actor > rect, g.entity > rect, g.class-node > rect')
  )) {
    const rx = getNumericAttr(rect, 'rx');
    if (rx <= 4) {
      rect.setAttribute('rx', '8');
      rect.setAttribute('ry', '8');
    }
    if (rect.closest('g.node') && getNumericAttr(rect, 'stroke-width') < 1) {
      rect.setAttribute('stroke-width', '1');
    }
  }

  // 3) 边标签升级为胶囊微圆角
  for (const rect of Array.from(svg.querySelectorAll('g.edge-label > rect'))) {
    const rx = getNumericAttr(rect, 'rx');
    if (rx <= 4) {
      rect.setAttribute('rx', '6');
      rect.setAttribute('ry', '6');
    }
  }

  // 4) 分组卡片（subgraph）外框 rx=10 + 顶部标题栏替换为上圆角 path 严丝合缝贴合
  for (const group of Array.from(svg.querySelectorAll('g.subgraph'))) {
    const directRects = Array.from(group.children).filter(
      (child) => child.tagName.toLowerCase() === 'rect'
    );
    if (directRects.length === 0) continue;

    const outerRect = directRects[0];
    outerRect.setAttribute('rx', '10');
    outerRect.setAttribute('ry', '10');

    if (directRects.length >= 2) {
      const headerRect = directRects[1];
      const ox = getNumericAttr(outerRect, 'x');
      const oy = getNumericAttr(outerRect, 'y');
      const ow = getNumericAttr(outerRect, 'width');
      const hx = getNumericAttr(headerRect, 'x');
      const hy = getNumericAttr(headerRect, 'y');
      const hw = getNumericAttr(headerRect, 'width');
      const hh = getNumericAttr(headerRect, 'height');
      const alignedWithTop =
        Math.abs(hx - ox) < 1 && Math.abs(hy - oy) < 1 && Math.abs(hw - ow) < 1 && hh > 0;
      if (alignedWithTop) {
        const path = doc.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', buildTopRoundedRectPath(hx, hy, hw, hh, 10));
        for (const attr of Array.from(headerRect.attributes)) {
          if (attr.name === 'x' || attr.name === 'y' || attr.name === 'width' || attr.name === 'height' || attr.name === 'rx' || attr.name === 'ry') {
            continue;
          }
          path.setAttribute(attr.name, attr.value);
        }
        group.replaceChild(path, headerRect);
      } else {
        headerRect.setAttribute('rx', '8');
        headerRect.setAttribute('ry', '8');
      }
    }
  }

  return new XMLSerializer().serializeToString(svg);
}

const api: LopBeautifulMermaidApi = {
  async renderSvg(source: string, isDark: boolean): Promise<string> {
    const trimmed = source.trim();
    if (!trimmed) {
      throw new Error('Mermaid 图表内容为空');
    }
    // beautiful-mermaid 暂不解析 `-.label.->` 语法（会静默丢边），自动归一化为 `-.->|label|`
    const normalized = trimmed.replace(/-\.([^.\r\n-]+?)\.->/g, '-.->|$1|');
    const palette = isDark ? DARK_PALETTE : LIGHT_PALETTE;
    const rawSvg = await renderMermaidSVGAsync(normalized, {
      ...palette,
      font: FONT_FAMILY,
      padding: 28,
      nodeSpacing: 28,
      layerSpacing: 42,
      transparent: true,
    });
    return polishBeautifulMermaidSvg(rawSvg);
  },
};

(window as unknown as { __LOP_BEAUTIFUL_MERMAID__?: LopBeautifulMermaidApi }).__LOP_BEAUTIFUL_MERMAID__ = api;
