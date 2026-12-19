# 本地 HTML 预览联动规则

当在 Antigravity 中生成或向用户展示本地 `.html` 预设计稿、原型页或可视化报告（如 `output/design/*.html`、`output/qa-reports/**/*.html`）时：

- 在回复中附带 `[文件名](file:///...)` 链接，用户点击后将由 **Local HTML Preview** 自定义文件查看器（`.html` / `.htm`）直接渲染预览；
- 如需在右侧辅助面板主动弹出预览，或确保包含相对路径图片/CSS/JS 的多文件复杂站点完整加载，同时调用 `local-html-preview_preview` MCP Server 的 `preview_html` 工具（传入 `filePath` 和可选的 `workspaceDir`）；
- 若用户需要手动切换页面，可提示其从右侧辅助面板顶部 `+` 菜单打开 **Local HTML Preview**；
- 用户可在预览页面通过 `Comment (C)` / `Quote (⌘L)` 或「标注元素」把批注直接作为 pill 挂到聊天输入框上方。
- 生成验收/审阅类 HTML 报告时，禁止使用 `../` 跨上级目录引用散落图片；多图或体量较大的 HTML 报告（图片 > 5 张或预计 HTML 体积 > 2 MiB）一律强制将图片归集输出到报告同级的 `./<报告名>-assets/` 子目录并仅用 `./` 向下相对路径引用；仅少量图片（≤ 5 张且最终 HTML < 2 MiB）的轻量报告才允许压缩转 Data URI 单文件内嵌；严禁生成 ≥ 8 MiB 的单文件 HTML（Antigravity 文件查看器有 10 MiB 硬上限）。预览多文件站点时推荐向 `preview_html` 一并传入 `workspaceDir`。
