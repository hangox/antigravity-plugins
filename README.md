# 反重力插件合集 (Antigravity Plugins)

面向 Google Antigravity 的自研插件统一 Monorepo 与发布目录（附带通过官方严格校验的 `marketplace.json`）。所有面向 Antigravity 的自研插件统一维护在此仓库，支持按子目录一键直装、Release 归档验证与多机自动同步。

## 这个仓库里有什么

| 插件 | 目录 / 标识 | 版本 | 支持格式 / 场景 | 一键安装 |
| :--- | :--- | :--- | :--- | :--- |
| **反重力网页预览** | [`plugins/local-html-preview`](plugins/local-html-preview/README.md)<br>`local-html-preview` | `2.4.6` | `.html` / `.htm`、多文件静态站点、设计稿与 QA HTML 报告 | `agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-html-preview` |
| **反重力影音预览** | [`plugins/local-media-preview`](plugins/local-media-preview/README.md)<br>`local-media-preview` | `1.0.7` | `.mp4` / `.mov` / `.webm` / `.m4v` / `.mkv` / `.mp3` / `.wav` / `.m4a` / `.aac` / `.flac` / `.ogg`（突破 200 MB） | `agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-media-preview` |
| **反重力 Obsidian 预览** | [`plugins/local-obsidian-preview`](plugins/local-obsidian-preview/README.md)<br>`local-obsidian-preview` | `1.3.1` | `.md` / `.markdown` 触发的 Vault 全格式原地预览（Markdown / HTML / 音视频 / 图片 / PDF / 代码） | `agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-obsidian-preview` |
| **反重力 Ego 浏览器预览** | [`plugins/ego-browser-preview`](plugins/ego-browser-preview/plugin.json)<br>`ego-browser-preview` | `1.2.0` | `ego-browser` 实时直播、多 Space 切换、面板内鼠标/键盘/导航操作、右下角置顶浮窗（PiP）与精准接管 | `agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/ego-browser-preview` |

---

### 1. 反重力网页预览 (`local-html-preview`)

在 Antigravity 右侧辅助面板（Aux Pane）或自定义文件标签页中直接渲染预览本地 HTML 页面，并把批注直接同步回对话输入框。

- **接管 `.html` / `.htm` 链接**：点击聊天中的 `file:///` 链接直接渲染，自动识别工作区相对路径 CSS/JS/图片/SVG 资源并挂载为本地 `127.0.0.1` 安全站点；
- **划词批注 & 元素点选**：`Comment (C)` / `Quote (⌘L)` 划词胶囊条、DOM 元素点选，通过 `updateModelContext` 实时挂起为 AGY 输入框上方的 pill；
- **图片 Lightbox 与剪贴板复制**：点击任意图片/SVG/画布即可全屏放大、平移、切图，一键复制高清位图到系统剪贴板；
- **CodeMirror 6 源码查看器与热刷新**：语法高亮、代码块折叠、行号快捷批注、`⌘F` 查找、2 秒自动热刷新与多视口（铺满 / 桌面 1440 / 窄屏 390）缩放。

### 2. 反重力影音预览 (`local-media-preview`)

在 Antigravity 中内置专业视频/音频播放器，通过本地 `127.0.0.1` HTTP Range（`206 Partial Content`）分片流式播放，**彻底绕过宿主内置预览 200 MB 限制**。

- **秒开超大本地视频与常见音频**：跳过全量 `readServerResource()`，支持 11 种音视频格式按需流式读取，拖动进度条秒跳；
- **IINA + Frame.io 审片级界面**：40px 极简图标化顶栏、自动探测分辨率/帧率/编码、深色影院画布、自绘毛玻璃播控坞、向上弹出倍速菜单与音频实时动态频谱（暂停零空转）；
- **按项目自动记忆声音 / 音量 / 倍速**：默认开声（85% 音量），自动按 `.git` / 扫描根目录 / 产物上级目录隔离记忆；一键切换「按项目记住 / 全局统一」，无音轨文件不污染记忆；
- **时间码批注 + 截帧 Pill 联动**：按 `C` 自动暂停并截取高清 PNG 落盘（抽屉缩略图用轻量 JPEG），通过 `updateModelContext` 挂起为输入框 pill，时间轴渲染琥珀色批注钉；
- **外部打开 Split Button**：左半一键用默认应用打开，右半 `▾` 枚举本机支持该格式的播放器并支持「在访达中显示」。

### 3. 反重力 Obsidian 预览 (`local-obsidian-preview`)

面向 Obsidian Vault 与本地知识库的全格式原地预览工作台：以 `.md` / `.markdown` 为触发入口，完全离线零外网。

- **全格式原地预览与秒回原笔记**：点击 HTML、视频、音频、图片、PDF 与代码/文本文件直接在插件主视口流畅渲染，按 `←` / `[` 秒回原笔记并保留精确滚动位置，右上角保留跨插件独立标签联动；
- **Obsidian 扩展语法与浮动目录树**：完整支持 YAML Frontmatter、WikiLink 双链跳转、嵌入笔记、Callouts、Mermaid、KaTeX 与 GFM 表格；左侧 Vault 目录支持浮动/停靠切换、懒加载与拖拽调宽；
- **离线资源与轻量单页**：`mermaid`、`katex`、`highlight.js` 与 `CodeMirror 6` 均经本地 `127.0.0.1` HTTP `/__vendor__/` 离线托管，支持划词 `Comment (C)` / `Quote (⌘L)` 批注 pill 实时同步。

### 4. 反重力 Ego 浏览器预览 (`ego-browser-preview`)

在 Antigravity 右侧辅助面板（Sidecar `sidecar://ego-browser-preview/ego_ui/` 或 MCP App）实时直播并直接远程操作 `ego-browser` 的 Agent 任务空间。

- **低延迟变化推流 + 多 Space 可视标签栏**：通过 `Page.startScreencast` 变化推帧与双缓冲零闪烁渲染，顶部一排可点击标签直观切换多个并行 Space 与 Tab；
- **面板内直接远程操作**：支持左键单击/双击/右键/拖拽、双指/滚轮滑动、键盘与中文 IME/剪贴板粘贴输入，以及可编辑地址栏与后退/前进/刷新导航；
- **一键右下角置顶悬浮小窗（PiP）**：内置 macOS 原生 Swift `NSPanel` 浮窗，全桌面置顶不抢焦点，记住位置并支持右下角锚点缩放、半透明切换与可选互动开关；
- **精准接管与画面批注纠偏**：点「接管」自动将 `ego lite` 切到目标 Space/Tab 后再交还控制权；批注模式打红点落盘 PNG 并通过 `updateModelContext` 挂为输入框 pill。

---

## 目录结构

```text
antigravity-plugins/
├── marketplace.json               # 标准 Marketplace 目录清单（指向 GitHub Release zip 与 sha256）
├── package.json                   # build:all / test:all / validate:all / pack:marketplace
├── scripts/monorepo-cli.ts        # 自动发现 plugins/* 批量构建、测试、校验与打包脚本
├── AGENTS.md                      # 仓库开发与发版约定
└── plugins/
    ├── ego-browser-preview/       # 反重力 Ego 浏览器预览
    ├── local-html-preview/        # 反重力网页预览
    ├── local-media-preview/       # 反重力影音预览
    └── local-obsidian-preview/    # 反重力 Obsidian 预览
```

## Marketplace 校验与发版

根目录 [`marketplace.json`](marketplace.json) 指向 [GitHub Releases](https://github.com/hangox/antigravity-plugins/releases) 中的预打包 zip 与 `sha256` 校验值：

```bash
agy plugin validate --strict marketplace.json
```

## 本地开发与新增插件

仓库保留各插件预构建产物 `plugins/*/mcp/dist/`，安装后无需构建即可运行。

```bash
# 自动发现 plugins/ 下全部插件并批量执行
bun run build:all
bun run test:all
bun run validate:all

# 打包 Release zip 并更新 marketplace.json
bun run scripts/monorepo-cli.ts pack-marketplace --tag catalog-v1.0.1
```

新增插件时，只需在 `plugins/<plugin-name>/` 放入包含合法 `plugin.json` 的目录即可被 `monorepo-cli.ts` 和多机同步脚本自动发现。

## License

[MIT](LICENSE) © 2026 Hango Liang
