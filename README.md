# 反重力插件合集 (Antigravity Plugins)

面向 **Google Antigravity** 的自研插件统一 Monorepo 与发布目录（附带通过官方严格校验的 `marketplace.json`）。本仓库集中收录 **4 个核心插件**，并搭配独立开源的 macOS 原生伴随助手 **[AgyPulse · 反反重力条](https://github.com/hangox/AgyPulse)**，全面补齐本地文件预览、批注回传、浏览器 Agent 监看、实时遥测与大文件输入体验。

> **给团队同事分享？** 请直接转发 **[团队分享与快速上手指南（docs/TEAM_SHARE_GUIDE.md）](docs/TEAM_SHARE_GUIDE.md)**，内含痛点对照表、推荐安装组合、分步启用教程与常见问题 FAQ。

---

## 全景速查表

| 名称 | 类型 / 目录 / 标识 | 最新版本 | 解决什么痛点 | 前置依赖 | 适用场景 / 安装入口 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **反重力网页预览** | 插件 · [`plugins/local-html-preview`](plugins/local-html-preview/README.md)<br>`local-html-preview` | `2.5.0` | 在右侧面板直接渲染本地 HTML 设计稿、多文件站点与 QA 报告，多标签切换 + 划词/元素批注 pill 回传 | **开箱即用** | 看设计稿 / HTML · `agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-html-preview` |
| **反重力影音预览** | 插件 · [`plugins/local-media-preview`](plugins/local-media-preview/README.md)<br>`local-media-preview` | `1.0.7` | 本地 HTTP Range 流式播放，**突破宿主 200 MB 限制**，11 种音视频格式秒开 + 时间码截帧批注 pill | **开箱即用** | 看本地音视频 · `agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-media-preview` |
| **反重力 Obsidian 预览** | 插件 · [`plugins/local-obsidian-preview`](plugins/local-obsidian-preview/README.md)<br>`local-obsidian-preview` | `1.4.0` | 接管 `.md` / `.markdown`，全离线渲染 Obsidian 扩展语法 + Vault 全格式原地预览 + 四维接力媒体播放 | **开箱即用** | 看 Markdown / 笔记 · `agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-obsidian-preview` |
| **反重力 Ego 浏览器预览** | 插件 · [`plugins/ego-browser-preview`](plugins/ego-browser-preview/README.md)<br>`ego-browser-preview` | `1.3.0` | 实时直播与远程操控 `ego-browser` 任务空间，支持四档 Retina 画质、右下角置顶 PiP 浮窗与红点批注纠偏 | 需安装 [`ego-lite`](https://github.com/citrolabs/ego-lite) | 网页自动化 · `agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/ego-browser-preview` |
| **AgyPulse · 反反重力条** | macOS 原生 App · [hangox/AgyPulse](https://github.com/hangox/AgyPulse) | `v1.3.4` | 零修改进程外伴随浮窗：实时速率/缓存/配额、大文件拖放填路径（破 200 MB）、Recap 回顾、SSD 写入守护、桌面萌宠与 Codex 双宿主支持 | macOS 14+（推荐授予辅助功能权限） | 日常遥测 / 伴随 · [GitHub Releases 下载公证通用版](https://github.com/hangox/AgyPulse/releases) |

---

## 快速安装

### 方式 A：通过 `marketplace.json` 浏览 / 安装

本仓库根目录维护了通过 `agy plugin validate --strict` 校验的标准插件清单，指向 [GitHub Releases](https://github.com/hangox/antigravity-plugins/releases) 中的预打包 zip 与 `sha256` 校验值：

```text
https://raw.githubusercontent.com/hangox/antigravity-plugins/main/marketplace.json
```

### 方式 B：单插件一条命令直装（推荐）

仓库已包含各插件预构建产物（`mcp/dist/` 及 Sidecar `dist/`），安装后**无需构建即可直接运行**：

```bash
# 常用预览三件套（全部开箱即用，按需选装）
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-html-preview
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-media-preview
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-obsidian-preview

# 可选进阶：配合 ego-lite 浏览器自动化使用
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/ego-browser-preview
```

### 方式 C：安装 AgyPulse · 反反重力条（macOS）

1. 前往 [AgyPulse GitHub Releases](https://github.com/hangox/AgyPulse/releases) 下载最新公证通用版 `AgyPulse-macOS-universal.zip`（同时支持 Apple Silicon 与 Intel Mac）；
2. 解压后将 `AgyPulse.app` 拖入 `/Applications` 并启动；
3. 按引导授予**辅助功能（Accessibility）**权限，以启用输入框跟随、大文件拖放直填路径与大宠物避让（内置 Sparkle 2 自动更新）。

---

## 逐项详细介绍

### 1. 反重力网页预览 (`local-html-preview` · `v2.5.0`)

在 Antigravity 右侧辅助面板或自定义文件标签页中直接渲染预览本地 HTML 页面，并将批注直接同步回对话输入框。

- **接管 `.html` / `.htm` 链接**：点击聊天中的 `file:///` 链接直接渲染，自动识别工作区相对路径 CSS/JS/图片/SVG 资源并挂载为本地 `127.0.0.1` 安全站点；
- **多标签页浏览（v2.5.0）**：支持同时打开最多 `16` 个 HTML 标签、最多 `8` 个保活 iframe 按 LRU 自动休眠，支持关闭当前/其他/右侧/全部与重名文件父目录短名区分；
- **划词批注 & 元素点选**：`Comment (C)` / `Quote (⌘L)` 划词胶囊条、DOM 元素点选，通过 `updateModelContext` 实时挂起为 AGY 输入框上方的 pill；
- **图片 Lightbox 与剪贴板复制**：点击任意图片/SVG/画布即可全屏放大、平移、切图，一键复制高清位图到系统剪贴板；
- **CodeMirror 6 源码查看器、查找与热刷新**：混合语法高亮、代码块折叠、行号快捷批注、浮动页内搜索（工具栏「查找」/ `/` 快捷键）、2 秒自动热刷新与多视口（铺满 / 桌面 1440 / 窄屏 390）缩放。

### 2. 反重力影音预览 (`local-media-preview` · `v1.0.7`)

在 Antigravity 中内置专业视频/音频播放器，通过本地 `127.0.0.1` HTTP Range（`206 Partial Content`）分片流式播放，**彻底绕过宿主内置预览 200 MB 限制**。

- **秒开超大本地视频与常见音频**：支持 `.mp4` / `.mov` / `.webm` / `.m4v` / `.mkv` / `.mp3` / `.wav` / `.m4a` / `.aac` / `.flac` / `.ogg` 共 11 种格式按需流式读取，拖动进度条秒跳；
- **IINA + Frame.io 审片级界面**：40px 极简图标化顶栏、自动探测分辨率/帧率/编码、深色影院画布、自绘毛玻璃播控坞、向上弹出倍速菜单与音频实时动态频谱；
- **按项目自动记忆声音 / 音量 / 倍速**：默认开声（85% 音量），自动按 `.git` / 扫描根目录 / 产物上级目录隔离记忆；一键切换「按项目记住 / 全局统一」，无音轨文件不污染记忆；
- **时间码批注 + 截帧 Pill 联动**：按 `C` 自动暂停并截取高清 PNG 落盘，通过 `updateModelContext` 挂起为输入框 pill，时间轴渲染琥珀色批注钉；
- **外部打开 Split Button**：左半一键用默认应用打开，右半 `▾` 枚举本机已安装播放器并支持「在访达中显示」。

### 3. 反重力 Obsidian 预览 (`local-obsidian-preview` · `v1.4.0`)

面向 Obsidian Vault 与本地知识库的全格式原地预览工作台：以 `.md` / `.markdown` 为触发入口，完全离线零外网。

- **四维接力媒体播放（v1.4.0）**：支持 **① 卡片原地小播**、**② 右下角悬浮小窗 `#mini-player`**（切笔记不断流、S/M/L 尺寸、可拖拽与系统画中画）、**③ 一键接力 `local-media-preview` 续播** 与 **④ 选择本机播放器打开**；
- **全格式原地预览与秒回原笔记**：点击 HTML、视频、音频、图片、PDF 与代码/文本文件直接在插件主视口流畅渲染，按 `←` / `[` 秒回原笔记并保留精确滚动位置，右上角保留独立标签跨插件联动；
- **Obsidian 扩展语法与浮动目录树**：完整支持 YAML Frontmatter、WikiLink 双链跳转、嵌入笔记、Callouts、Mermaid（圆角优化）、KaTeX 与 GFM 表格；左侧 Vault 目录支持浮动/停靠切换、懒加载与拖拽调宽；
- **离线资源与轻量单页**：`mermaid`、`katex`、`highlight.js` 与 `CodeMirror 6` 均经本地 `127.0.0.1` HTTP `/__vendor__/` 离线托管，支持划词 `Comment (C)` / `Quote (⌘L)` 批注 pill 实时同步。

### 4. 反重力 Ego 浏览器预览 (`ego-browser-preview` · `v1.3.0`)

在 Antigravity 右侧辅助面板（Sidecar `sidecar://ego-browser-preview/ego_ui/` 或 MCP App）实时直播并直接远程操作 `ego-browser` 的 Agent 任务空间。**前置依赖**：需先安装开源 Agent 浏览器 [ego-lite](https://github.com/citrolabs/ego-lite)（[文档](https://lite.ego.app/document/)）。

- **低延迟变化推流 + 四档 Retina 画质自适应（v1.3.0）**：通过 `Page.startScreencast` 变化推帧与双缓冲零闪烁渲染，支持 `auto` / `standard` / `hd` / `ultra` 四档画质、静止补抓原生 Retina PNG、PiP 独立降级与全隐藏 3 秒待机；
- **多 Space 可视标签栏与面板内远程操作**：直观切换多个并行 Space 与 Tab；支持左键单击/双击/右键/拖拽、滚轮滑动、键盘与中文 IME/剪贴板粘贴输入，以及可编辑地址栏导航；
- **一键右下角置顶悬浮小窗（PiP）**：内置 macOS 原生 Swift `NSPanel` 浮窗，全桌面置顶不抢焦点，记住位置并支持缩放、半透明切换与可选互动开关；
- **精准接管与画面批注纠偏**：点「接管」自动将 `ego-lite` 切到目标 Space/Tab 后再交还控制权；批注模式打红点落盘 PNG 并通过 `updateModelContext` 挂为输入框 pill。

### 5. AgyPulse · 反反重力条 (`v1.3.4` · 独立 macOS 原生伴随 App)

> 源码仓库：[github.com/hangox/AgyPulse](https://github.com/hangox/AgyPulse) · 公证通用版下载：[GitHub Releases](https://github.com/hangox/AgyPulse/releases) · 开源协议：MIT

专为 **Antigravity 2.0** 与 **Codex（ChatGPT 桌面版）** 打造的**零修改、进程外 macOS 原生液态玻璃伴随助手**（不修改客户端任何文件或内存，随宿主浅色 / 深色外观自动适配）：

- **悬浮水滴 & 实时指标大面板**：平时收敛为桌面角落 `42×42` 半透明液态水滴，展开即可查看生成速率（`tok/s`）、首字等待（TTFT）、Cache 命中率与过期倒计时、多模型池配额与步骤时间轴；
- **输入框状态条 & 一体式抽屉**：紧贴输入框展示核心指标，点击展开状态抽屉看透上下文构成、自动压缩警戒线与 **每日消耗额度**（含近 7 天趋势、周重置周期拆解、动态配额校准与可选 iCloud 无冲突多设备同步）；
- **大文件原生拖放直填路径（突破 200 MB）**：将任意大小的文件、视频、文件夹直接拖到状态条上即可自动填入绝对路径，配合 **反重力影音预览** 实现超大视频「拖进来让 Agent 看 → 点链接流畅审片」闭环；
- **后台安检高耗提醒 & 内核级 SSD 异常写入守护**：后台复审额外消耗过多 Token 时分级弹窗预警；基于 macOS 内核 `proc_pid_rusage` 实时监控 Antigravity 进程组磁盘物理写入增量，遇异常暴写即时提醒并可一键在访达定位大日志；
- **会话回顾（Recap）**：切回任意空闲历史会话自动浮出进度回顾卡片，立刻接上上下文（支持复用本机额度、OpenAI 兼容接口/本地模型或纯本地问答摘要）；
- **窗口大宠物 + 屋顶萌宠 + Swarm 龙舟**：内置 8 位官方窗口大宠物（自动四级换边避让与自定义皮肤）、13 只屋顶互动萌宠、4 种底缘流光样式，以及多 Agent 协作时的 **Swarm 赛博银钛龙舟**；
- **Codex 双宿主陪伴条**：同时适配 ChatGPT 桌面版 Codex，支持两宿主同屏独立跟随、外观与萌宠独立配置；
- **隐私与权限说明**：仅需**辅助功能（Accessibility）**权限（未授权也可降级使用基础水滴与面板）；纯本地运行、不上传任何对话或代码内容；官方公证版仅在首次安装与版本升级时发送一次无 IP 纯技术匿名版本统计（可在设置中随时关闭，开源自编译默认不上报）。

---

## 目录结构

```text
antigravity-plugins/
├── marketplace.json               # 标准 Marketplace 目录清单（指向 GitHub Release zip 与 sha256）
├── package.json                   # build:all / test:all / validate:all / pack:marketplace
├── scripts/monorepo-cli.ts        # 自动发现、批量构建、测试、校验与 Marketplace 打包脚本
├── shared/                        # 跨插件共享生命周期守卫、流传输、后台任务与回归测试
├── docs/
│   └── TEAM_SHARE_GUIDE.md        # 面向组内同事的完整分享与上手指南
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

## 本地开发与维护

仓库保留各插件预构建产物（`plugins/*/mcp/dist/` 等），安装后无需构建即可运行：

```bash
# 按已跟踪插件执行构建、测试与严格校验
bun run scripts/monorepo-cli.ts build --tracked-only
bun run scripts/monorepo-cli.ts test --tracked-only
bun run scripts/monorepo-cli.ts validate --tracked-only

# 打包 Release zip 并更新 marketplace.json（默认仅打包已跟踪插件）
bun run scripts/monorepo-cli.ts pack-marketplace --tag catalog-v1.3.0
```

## License

[MIT](LICENSE) © 2026 Hango Liang
