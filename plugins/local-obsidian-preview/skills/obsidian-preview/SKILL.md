---
name: obsidian-preview
description: 当用户需要阅读预览本地 Obsidian Vault / Markdown 笔记、渲染 Mermaid/KaTeX/Callout/WikiLink，或在 Antigravity 内原地查看知识库关联的 HTML、音视频、图片、PDF 与代码文件并划词批注时触发。
---

# 反重力 Obsidian 预览 (Local Obsidian Preview) 技能

本插件以 **Antigravity MCP App** 形态提供全功能离线 Obsidian 知识库与全格式原地预览工作台，支持接管 `.md` / `.markdown` 点击预览、Vault 树导航、双链跳转、全格式原地预览、大图灯箱及批注 pill 同步。

## 打开方式

- **点击链接直接打开（`file` 文件查看器）**：在聊天或 Files Changed 中点击任意 `[文件名](file:///.../xxx.md)` 链接，Antigravity 会自动由 **反重力 Obsidian 预览** 接管渲染；前端通过 `resources/read` 读取全文后计算 SHA-256，匹配工作区/Obsidian Vault 真实路径以挂载完整相对附件与双链目录树。
- **Agent 主动打开（推荐用于自动弹出或指定文档）**：调用 `local-obsidian-preview_ob` 的 `preview_obsidian` 工具，传入 `{ filePath?: string }`。无参时自动打开最近文件或工作区重要 `.md` 文档。
- **用户手动打开**：在右侧辅助面板顶部 `+` 菜单中选择 **Local Obsidian Preview**。

## 核心特性

1. **完全离线渲染**：Mermaid、KaTeX（含字体）与 highlight.js 主题均打包于 `mcp/dist/vendor/`，运行时由本地 `127.0.0.1` 服务 `/__vendor__/` 路由离线提供，零外网依赖。
2. **Obsidian 深度兼容**：自动向上识别 `.obsidian` Vault 根目录，支持 YAML Frontmatter 属性卡、`[[WikiLink|别名#章节]]`、`![[图片|宽]]`、`![[子笔记]]` 嵌入展开、Callouts 折叠卡片、`==荧光高亮==`、`%%注释%%`、`#标签` 及「在 Obsidian 中打开」。
3. **全格式原地预览工作台（v1.3.0）**：在侧栏或正文点击 HTML、视频、音频、图片、PDF、代码/文本文件均可直接于主视口原地查看，点 `←` / `[` 秒回原笔记并自动停播释放；右上角同时保留独立标签联动（`local-media-preview` / `local-html-preview`）。
4. **极速懒加载与浮动目录**：左侧目录默认采用浮动抽屉模式（图钉切换停靠、边缘拖拽调宽 `220–480px`），支持 `all` / `markdown` / `media` 三档筛选、逐级懒加载与后端防抖搜索。
5. **专业排版、灯箱与批注同步**：支持温润纸白 / 石墨暗色主题、正文可见式媒体画廊、右侧悬浮动态进度导览线（悬停展开，图钉固定避让）、全屏 Lightbox 缩放翻页复制，以及 `Comment (C) | Quote (⌘L)` 批注同步到 AGY 输入框上方 pill。
