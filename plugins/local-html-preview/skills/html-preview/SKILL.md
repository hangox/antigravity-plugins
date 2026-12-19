---
name: html-preview
description: 当用户需要预览本地 HTML 文件、预设计网页、原型页或 QA HTML 报告，或在 Antigravity 侧边栏打开 HTML 预览面板时触发。
---

# Local HTML Preview 技能

本插件以 **Antigravity MCP App** 形式提供本地 HTML 网页预览与单向标注能力，支持在右侧辅助面板打开，也支持接管 `.html` / `.htm` 文件点击预览，并将批注直接挂起至聊天输入框上方。

## 打开方式

- **点击链接直接打开（`file` 文件查看器）**：在聊天或 Files Changed 中直接点击任意 `[文件名](file:///.../xxx.html)` 链接，Antigravity 会自动用 **Local HTML Preview** 渲染预览（如内容匹配当前工作区多文件站点，会自动挂载同级相对资源）。
- **Agent 主动打开（推荐用于自动弹出 / 多文件站点）**：调用 `local-html-preview_preview` 的 `preview_html` 工具，传入 `filePath`（和可选的 `workspaceDir`）即可自动在右侧辅助面板打开或更新目标 HTML。
- **用户手动打开**：在右侧辅助面板顶部 `+` 菜单中选择 **Local HTML Preview**（将以空参数自动扫描当前工作区并选中最高优先级设计稿/报告）。

## 支持能力

1. **单文件与多文件本地站点预览**：既支持内联 CSS/SVG/JS 的单文件预设计稿（如 `output/design/*.html`），也支持引用相对路径图片、CSS、JS 的多文件目录（如 `output/qa-reports/**/report.html`）。生成多图 HTML 报告（图片 > 5 张或预计 HTML > 2 MiB）时，务必将图片归集到同级 `./<报告名>-assets/` 子目录并用 `./` 向下相对路径引用，严禁全量 Base64 内嵌导致 ≥ 8 MiB（Antigravity 文件查看器有 10 MiB 硬上限）或使用 `../` 跨上级目录引用。
2. **工作区自动扫描与优先排序**：自动读取客户端工作区目录（MCP `roots`）及历史目录，扫描 `.html` / `.htm` 文件（优先置顶 `output/design`、`output/qa-reports`、`design/`、`preview`、`report`），跳过 `node_modules`、`.git`、`.build` 等构建与依赖目录。
3. **手动路径切换与历史记住**：支持在面板顶部粘贴任意本地目录或 `.html` 文件绝对路径立即打开。
4. **多视口与自适应缩放**：支持 `铺满`、`桌面 1440`、`窄屏 390` 切换，以及在窄侧边栏内自动等比缩放（`适应宽度`）查看宽屏设计稿全貌。
5. **自动热刷新与 CodeMirror 6 源码对照**：2 秒智能轮询关联目录文件变更并自动刷新预览页（保留跨源滚动位置），支持在 `网页` / `源码` 模式间切换；源码模式支持 HTML/CSS/JS 混合语法高亮、代码块折叠、行号旁悬停 `+` 快捷批注、`⌘F` 查找、自动换行切换与源码批注跳行高亮定位。
6. **原生手感单向标注（AGY 输入框 Pill 同步）**：
   - **划词胶囊条 `Comment C | Quote ⌘L`**：在网页或源码模式下选中文本后弹出悬浮胶囊条，点击 **Comment**（或按 `C`）输入修改意见，点击 **Quote**（或按 `⌘L` / `Ctrl+L`）直接引用选中片段。
   - **元素点选标注**：开启工具栏 **标注元素** 模式后点击任意 DOM 组件，自动附带 CSS Selector、尺寸与最近章节标题，支持写批注或直接引用。
   - **输入框 Pill 挂起与发送**：每条批注与引用都会通过 MCP App 的 `updateModelContext` 实时挂起为 AGY 聊天输入框上方的待发送 pill，随下一条消息一并发送给 AGY；也可在右侧 **批注** 抽屉定位、编辑、删除、清空或点击 **立即发送给 AGY**。
