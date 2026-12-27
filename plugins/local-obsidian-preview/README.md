# 反重力 Obsidian 预览 (Local Obsidian Preview)

在 Google Antigravity 中内置的 **Obsidian Vault / 本地知识库全格式原地预览工作台**（MCP App 插件）：完全离线零外网，以 `.md` / `.markdown` 为触发入口，在同一窗口流畅畅看 Markdown、HTML、视频、音频、图片、PDF 与代码/文本，支持浮动可调宽目录、可见式媒体画廊、WikiLink 双链跳转、Mermaid/KaTeX/Callouts 渲染、全屏大图灯箱、CodeMirror 6 源码对照，以及 **`Comment C | Quote ⌘L`** 批注 pill 实时同步。

## 核心能力

- **点击 `.md` / `.markdown` 直接接管预览（自定义文件查看器）**：已实测验证 Antigravity 宿主对 `type: 'file'` + `extensions: ['.md', '.markdown', '.MD', '.MARKDOWN']` 直接接管。前端收到 `args.file`（`antigravity-file://<uuid>/<url-encoded-path>`）后，通过 `app.request({ method: 'resources/read', params: { uri } })` 直接读取原文，计算 SHA-256 并匹配本地 Vault/工作区原路径以挂载完整相对附件与目录树。
- **四维接力媒体播放（v1.4.0）**：音视频同时支持 **① 卡片原地小播**（滚动离开视口自动吸附进悬浮小窗）、**② 右下角悬浮小窗 `#mini-player`**（横竖屏自适应、S/M/L 尺寸、可拖拽、倍速、系统画中画、切笔记不断流、点击正文音视频链接直接小窗播放）、**③ 一键接力反重力影音预览插件**（自动同步播放秒数到 `local-media-preview` 续播）以及 **④ 选择本机播放器打开**（枚举 IINA / QuickTime Player / VLC 等真实应用并支持访达定位）。
- **全格式原地预览工作台（v1.3.0）**：以 `.md` 为触发入口，在侧栏或正文点击 HTML、视频、音频、图片、PDF、代码/文本文件时直接于插件主视口原地流畅查看，按 `←` / `[` 即可秒回原笔记（滚动位置与历史栈完整保留，音视频自动停播释放），右上角同时保留独立标签联动（`local-media-preview` / `local-html-preview`）。
- **浮动 / 停靠可调宽目录与可见式媒体画廊（v1.2.0）**：左侧目录默认采用不挤占正文的浮动抽屉（`floating`），支持一键图钉切换停靠分栏（`docked`）与边缘拖拽调宽（`220–480px`，默认 `280px` 并持久化记忆）；正文自动检测视频/音频/图片/HTML/PDF 链接并生成可见式响应式媒体画廊（`inlineMediaPreview` 默认开启）。
- **极速懒加载与秒开体验（v1.1.0）**：`app_resolve_file_by_content` 支持 `includeDocument: true` 一次往返直出完整 `DocumentPayload`；左侧 Vault 树采用按需逐级懒加载与异步预热，同 Vault 切文档传 `includeTree: false` 免全量重扫。
- **全文档 / 媒体浏览与跨插件联动（v1.1.0）**：支持 `all`（全部）/ `markdown`（文档）/ `media`（媒体）三档范围切换与后端全局搜索；点击音视频可联动 **反重力影音预览 (`local-media-preview`)**，点击 HTML 可联动 **反重力网页预览 (`local-html-preview`)**，点击图片直接进入全屏灯箱预览。
- **完全离线资源托管（轻量化 `ui.html`）**：`ui.html` 控制在 `< 2 MiB`（远低于 MCP App 10 MiB 硬上限）；重型库 `mermaid`、`katex`（含 CSS 与全部字体）、`highlight.js` 亮暗主题均输出到 `mcp/dist/vendor/`，由本地 `127.0.0.1` 随机端口 HTTP 服务的 `/__vendor__/` 路由离线提供。
- **Obsidian 与扩展 Markdown 语法**：
  - YAML Frontmatter 可折叠属性卡（含 tags 自动归一化）
  - `[[笔记]]`、`[[笔记|别名]]`、`[[笔记#章节]]`、`[[#本页章节]]` 双链跳转与前进/后退历史
  - `![[图片.png|480]]`、`![[视频.mp4]]`、`![[音频.mp3]]` 与 HTTP Range 流式播放
  - `![[子笔记]]`、`![[子笔记#章节]]` 异步递归嵌入（最多 3 层防循环）
  - Callouts 折叠卡片（NOTE / TIP / IMPORTANT / WARNING / CAUTION / INFO / EXAMPLE / QUOTE / BUG / SUCCESS / ABSTRACT / SUMMARY / QUESTION / TODO / FAILURE / DANGER）
  - `==荧光高亮==`、`%%注释隐藏%%`、行内 `#标签`（含中文顿号 `、` 分隔，不误伤标题/URL/颜色/代码块）
  - GFM 表格圆角包装（短列不折行、宽表横向平滑滚动）、任务列表复选框
  - Mermaid 图表按需渲染、主题随动重绘、放大进灯箱与高清复制
  - KaTeX 行内 `$...$` 与块级 `$$...$$` 数学公式保护与渲染
- **高效导航与审阅体验**：
  - 40px 极简图标化顶栏：阅读/源码切换、宽度切换（舒适/宽屏/全宽）、内联媒体画廊开关、查找、批注抽屉、主题切换、外部打开（Obsidian / 访达 / 默认应用）
  - 右侧悬浮动态进度导览线（Progress Rail），悬停展开目录卡片，图钉一键固定并自动留出右侧避让间距
  - CodeMirror 6 只读源码查看器：语法高亮、行号、换行、搜索与划词批注
  - 全屏 Lightbox 灯箱：滚轮缩放、拖拽平移、白底/棋盘底切换、左右切图、高清位图复制、批注此图
  - 2 秒自动热刷新：文档修改后保留滚动位置平滑重渲染
  - 原生手感单向标注：选中文本或点击图片/Mermaid 触发 `Comment C | Quote ⌘L`，经 `updateModelContext` 实时挂起到 AGY 聊天输入框上方 pill。

## 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `/` | 打开浮动页内查找条（阅读模式非破坏性高亮 / 源码模式 CodeMirror 搜索） |
| `Enter` / `Shift+Enter` | 查找下一个 / 上一个匹配项 |
| `Esc` | 关闭 Lightbox / 弹框 / 查找条 |
| `C` | 对当前选中文本添加 Comment 批注 |
| `⌘L` / `Ctrl+L` | 直接 Quote 引用当前选中文本 |
| `[` / `]` 或 `⌘[` / `⌘]` | 浏览历史后退 / 前进 |
| `⌘\` / `Ctrl+\` | 折叠 / 展开左侧 Vault 文件树 |
| `←` / `→` | Lightbox 中切换上一张 / 下一张图片或图表 |

## 一键安装

```bash
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-obsidian-preview
```

## 本地开发与校验

```bash
cd mcp
bun install
bun run build
env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy bun test
```

校验插件清单：

```bash
agy plugin validate --strict .
```
