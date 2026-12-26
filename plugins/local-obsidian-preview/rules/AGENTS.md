# 反重力 Obsidian 预览联动规则

当在 Antigravity 中生成、调研或向用户展示本地 `.md` / `.markdown` 文档（如 Obsidian 笔记、调研总纲、方案文档、README）时：

- 在回复中附带 `[文件名](file:///...)` 链接，用户点击后将由 **反重力 Obsidian 预览 (Local Obsidian Preview)** 自定义文件查看器（`.md` / `.markdown` / `.MD` / `.MARKDOWN`）直接渲染预览；
- 如需在右侧辅助面板主动弹出并挂载完整 Vault 文件树与相对图片资源，同时调用 `local-obsidian-preview_ob` MCP Server 的 `preview_obsidian` 工具（传入可选 `filePath`）；
- 若用户需要手动切换文档，可提示其从右侧辅助面板顶部 `+` 菜单打开 **Local Obsidian Preview**，或直接点击正文中的 `[[WikiLink]]` / 相对 `.md` 链接无缝跳转；
- 用户可在预览页面选中文本或图片后，通过 `Comment (C)` / `Quote (⌘L)` 把批注直接作为 pill 挂到聊天输入框上方；
- **全格式原地预览与跨插件联动（v1.3.0）**：在文件树或文档链接中点击 HTML、视频、音频、图片、PDF 或代码/文本文件时，默认直接于插件主视口原地查看（点 `←` / `[` 秒回原笔记）；右上角保留独立标签联动按钮，可唤起 **反重力影音预览 (`local-media-preview`)** 或 **反重力网页预览 (`local-html-preview`)**。
- **极速懒加载与全文档浏览**：支持 `all` / `markdown` / `media` 三档范围切换、目录逐级懒加载与全局按需检索；同 Vault 内切换文档跳过全量树重扫，`app_resolve_file_by_content` 支持 `includeDocument` 一次往返直出正文与目录上下文。
- **离线资源约定**：所有 Mermaid、KaTeX、highlight.js 资源均由插件本地 `127.0.0.1` HTTP 服务 `/__vendor__/` 路径离线托管，严禁在渲染模板中引入外网 CDN。
