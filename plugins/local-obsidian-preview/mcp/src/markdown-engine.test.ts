/**
 * markdown-engine.ts 单元测试
 * 覆盖 YAML Frontmatter、Obsidian Callouts 折叠、WikiLink、图片与 ![[img|480]] 重写、
 * ==高亮==、#tag 不误伤代码/URL、GFM 表格包装、Mermaid 与 KaTeX 占位、XSS 清洗、
 * 以及中文长文档总纲全文解析无报错验证。
 */

import { describe, expect, test } from 'bun:test';
import { parseMarkdownToHtml, sanitizeHtmlFragment, slugifyHeading } from './ui/markdown-engine';

const SAMPLE_LONG_DOC = [
  '---',
  'title: 示例长文档总纲',
  'date: 2026-12-26',
  'tags:',
  '  - 知识库',
  '  - 预览',
  '---',
  '',
  '# 示例长文档总纲',
  '',
  '![主页首屏快照](./00-全集台账与实战学习总纲-assets/01-主页首屏快照.jpg)',
  '',
  '| 编号 | 模块 | 状态 |',
  '| --- | --- | --- |',
  '| 1 | 阅读渲染 | 已完成 |',
  '| 2 | 双链导航 | 已完成 |',
  '',
  '```mermaid',
  'flowchart LR',
  '  A[笔记] --> B[预览]',
  '```',
  '',
  ...Array.from({ length: 8 }, (_, idx) => [
    `## 第 ${idx + 1} 节 内容概览`,
    '',
    '这是一段用于校验中文长文档 Markdown 解析、TOC 提取、表格包裹与 Mermaid 图表占位符的示例正文。'.repeat(18),
    '',
  ]).flat(),
].join('\n');

describe('markdown-engine Frontmatter 与标题锚点', () => {
  test('解析 YAML Frontmatter 并输出可折叠属性卡与 tags', () => {
    const md = `---
title: Obsidian 语法全集
date: 2026-12-26
tags:
  - 工具
  - "#知识管理"
status: 已发布
---

# 文档正文

正文内容。
`;
    const res = parseMarkdownToHtml(md);
    expect(res.frontmatter).not.toBeNull();
    expect(res.frontmatter?.fields.title).toBe('Obsidian 语法全集');
    expect(res.frontmatter?.tags).toEqual(['工具', '知识管理']);
    expect(res.derivedTitle).toBe('Obsidian 语法全集');
    expect(res.html).toContain('frontmatter-card');
    expect(res.html).toContain('<details');
  });

  test('slugifyHeading 支持中文与去重后缀', () => {
    expect(slugifyHeading('一、账号概览 & 视觉包装')).toContain('一');
    const md = `## 重复标题\n\n## 重复标题\n\n## 重复标题\n`;
    const res = parseMarkdownToHtml(md);
    expect(res.toc.length).toBe(3);
    const ids = new Set(res.toc.map((t) => t.id));
    expect(ids.size).toBe(3);
  });
});

describe('markdown-engine Obsidian 专属语法', () => {
  test('Callout 支持默认展开与默认折叠 (-/+)', () => {
    const md = `> [!NOTE] 提示标题
> 普通提示正文，支持 **粗体** 和 $E=mc^2$。

> [!WARNING]- 默认折叠警告
> 折叠内部内容。

> [!TIP]+ 默认展开技巧
> 展开内部内容。
`;
    const res = parseMarkdownToHtml(md);
    expect(res.hasMath).toBe(true);
    expect(res.html).toContain('data-callout-type="note"');
    expect(res.html).toContain('data-callout-type="warning"');
    expect(res.html).toContain('data-callout-type="tip"');
    expect(res.html).toMatch(/<details[^>]*class="[^"]*callout[^"]*"[^>]*>/);
    expect(res.html).toMatch(/<details[^>]*data-callout-type="tip"[^>]*open/);
    expect(res.html).not.toMatch(/<details[^>]*data-callout-type="warning"[^>]*open/);
  });

  test('WikiLink 与图片 ![[img|480]] 及普通相对图片重写', () => {
    const md = `参见 [[目标笔记|查看详情]] 以及 [[其他笔记#核心结论]]。

![[演示图.png|480]]

![普通图片](./assets/中文图.jpg)
`;
    const res = parseMarkdownToHtml(md, {
      resolveAssetUrl: (raw) => `http://127.0.0.1:43210/vault/abc/${encodeURIComponent(raw)}`,
    });

    expect(res.html).toContain('class="wiki-link"');
    expect(res.html).toContain('查看详情');
    expect(res.html).toContain('data-wiki-target="目标笔记"');
    expect(res.html).toContain('data-heading="核心结论"');
    expect(res.html).toContain('width="480"');
    expect(res.html).toContain('http://127.0.0.1:43210/vault/abc/');
    expect(res.lightboxItems.length).toBe(2);
  });

  test('==高亮==、%%注释%% 与 #tag 不误伤代码和 URL（含中文顿号后标签）', () => {
    const md = `这是 ==重点高亮== 内容，%%这是隐藏注释%%，顿号后、#设计系统 以及 #前端 和 #2026复盘。

参考链接：https://example.com/page#anchor 与色值 #3b5bdb 和 \`#not-a-tag ==not-hl==\`。

\`\`\`ts
const url = "https://a.com/#section";
const color = "#ff0000";
const text = "==代码块里不算高亮==";
\`\`\`
`;
    const res = parseMarkdownToHtml(md);
    expect(res.html).toContain('<mark class="md-mark">重点高亮</mark>');
    expect(res.html).not.toContain('这是隐藏注释');
    expect(res.html).toContain('data-tag="设计系统"');
    expect(res.html).toContain('data-tag="前端"');
    expect(res.html).toContain('data-tag="2026复盘"');
    expect(res.html).not.toContain('data-tag="anchor"');
    expect(res.html).not.toContain('data-tag="3b5bdb"');
    expect(res.html).not.toContain('data-tag="not-a-tag"');
    expect(res.html).not.toContain('<mark class="md-mark">代码块里不算高亮</mark>');
    expect(res.html).not.toContain('<mark class="md-mark">not-hl</mark>');
  });
});

describe('markdown-engine GFM 表格、Mermaid、KaTeX 与 XSS 清洗', () => {
  test('GFM 表格被 .table-wrap 包裹且短列标记 .col-tight', () => {
    const md = `| 序号 | 状态 | 详细说明 |
| :--- | :---: | :--- |
| 01 | ✅ | 这是一段非常非常非常长的中文说明文字用于测试自适应列宽判断 |
| 02 | ⏳ | 另一段足够长的中文说明文字确保长列不会被误标成短列 |
`;
    const res = parseMarkdownToHtml(md);
    expect(res.html).toContain('class="table-wrap"');
    expect(res.html).toContain('col-tight');
  });

  test('Mermaid 代码块与 KaTeX 行内/块级公式占位且不误伤价格 $100', () => {
    const md = `价格大约是 $100 到 $200 之间。

行内公式：$\\alpha + \\beta = \\gamma$。

$$
\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}
$$

\`\`\`mermaid
flowchart LR
  A[起点] --> B[终点]
\`\`\`
`;
    const res = parseMarkdownToHtml(md);
    expect(res.hasMermaid).toBe(true);
    expect(res.hasMath).toBe(true);
    expect(res.html).toContain('class="mermaid-block"');
    expect(res.html).toContain('data-mermaid-action="zoom"');
    expect(res.html).toContain('class="math-inline"');
    expect(res.html).toContain('class="math-block"');
    expect(res.html).toContain('$100 到 $200');
  });

  test('XSS 清洗移除 script/iframe/onerror/javascript: 并保留安全标签', () => {
    const dirty = `
<script>alert('xss')</script>
<iframe src="https://evil.com"></iframe>
<img src="x" onerror="alert(1)" alt="ok">
<a href="javascript:alert(1)">点我</a>
<kbd>⌘K</kbd> 与 <sup>1</sup>
`;
    const cleaned = sanitizeHtmlFragment(dirty);
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('<iframe');
    expect(cleaned).not.toContain('onerror');
    expect(cleaned).not.toContain('javascript:');
    expect(cleaned).toContain('<kbd>⌘K</kbd>');
    expect(cleaned).toContain('<sup>1</sup>');

    const mdRes = parseMarkdownToHtml(dirty);
    expect(mdRes.html).not.toContain('<script');
    expect(mdRes.html).not.toContain('onerror=');
    expect(mdRes.html).not.toContain('javascript:');
  });
});

describe('markdown-engine v1.1.0 统一媒体卡片与链接智能识别', () => {
  test('标准 Markdown 视频/音频/PDF 输出精致媒体卡片而非裂图 <img>', () => {
    const md = `![示例视频](./assets/demo.mp4)

![背景配音](./assets/bgm.ogg)

![研究报告](./assets/report.pdf)
`;
    const res = parseMarkdownToHtml(md, {
      resolveAssetUrl: (raw) => `http://127.0.0.1:43210/vault/v/${encodeURIComponent(raw)}`,
    });
    expect(res.html).not.toContain('<img');
    expect(res.html).toContain('md-media-card is-video');
    expect(res.html).toMatch(/md-media-card[^>]*is-audio/);
    expect(res.html).toContain('md-media-card is-pdf');
    expect(res.html).toContain('data-open-local-target="./assets/demo.mp4"');
    expect(res.html).toContain('data-open-mini-player');
    expect(res.html).toContain('data-open-media-plugin');
    expect(res.html).toContain('data-open-local-player');
    expect(res.html).toContain('data-inline-media-preview');
    expect(res.html).toContain('<video controls preload="metadata"');
    expect(res.html).toContain('<audio controls preload="metadata"');
  });

  test('正文相对链接与 WikiLink 自动添加文件类型微徽章及 data-asset-url 且不误伤外链', () => {
    const md = `打开 [成片](./output/final.mp4)、[报告](./doc.pdf)、[交互页](./report.html)、[[演示.mp3|试听]] 以及 [官网](https://example.com/demo.mp4)。`;
    const res = parseMarkdownToHtml(md, {
      resolveAssetUrl: (raw) => `http://127.0.0.1:43210/vault/v/${encodeURIComponent(raw)}`,
    });
    expect(res.html).toContain('class="md-media-link is-video"');
    expect(res.html).toContain('class="md-media-link is-pdf"');
    expect(res.html).toContain('class="md-media-link is-html"');
    expect(res.html).toContain('data-asset-url="http://127.0.0.1:43210/vault/v/.%2Foutput%2Ffinal.mp4"');
    expect(res.html).toContain('data-asset-url="http://127.0.0.1:43210/vault/v/.%2Freport.html"');
    expect(res.html).toContain('data-wiki-target="演示.mp3"');
    expect(res.html).toContain('data-media-kind="audio"');
    expect(res.html).toContain('data-asset-url="http://127.0.0.1:43210/vault/v/%E6%BC%94%E7%A4%BA.mp3"');
    expect(res.html).toContain('data-external-href="https://example.com/demo.mp4"');
    expect(res.html).not.toContain('data-media-link="https://example.com/demo.mp4"');
  });
});

describe('markdown-engine 模拟样本：长文档全文解析', () => {
  test('示例总纲全文解析无报错、提取 TOC/表格/Mermaid/图片', () => {
    const res = parseMarkdownToHtml(SAMPLE_LONG_DOC, {
      resolveAssetUrl: (src) => `http://127.0.0.1:43210/vault/sample/${encodeURIComponent(src)}`,
    });

    expect(res.html.length).toBeGreaterThan(10000);
    expect(res.hasMermaid).toBe(true);
    expect(res.toc.length).toBeGreaterThanOrEqual(8);
    expect(res.lightboxItems.length).toBeGreaterThanOrEqual(1);
    expect(res.html).toContain('class="table-wrap"');
    expect(res.html).toContain('class="mermaid-block"');
    expect(res.html).toContain('01-%E4%B8%BB%E9%A1%B5%E9%A6%96%E5%B1%8F%E5%BF%AB%E7%85%A7.jpg');
    expect(res.html).not.toContain('<script');
  });
});
