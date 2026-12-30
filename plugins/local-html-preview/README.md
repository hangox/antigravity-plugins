# 反重力网页预览 (Local HTML Preview)

在 Google Antigravity 右侧辅助面板（Aux Pane）以 **MCP App** 形态直接预览本地 HTML 页面（单文件设计稿、多文件静态站点、QA 可视化报告），并支持原生手感的 **`Comment C | Quote ⌘L`** 划词标注与 DOM 元素点选，将批注与引用直接作为待发送 **pill** 挂到 AGY 聊天输入框上方。

## 核心能力

- **点击 `.html` / `.htm` 链接即开预览（自定义文件查看器）**：接管 `.html` / `.htm` 文件预览入口，点击聊天中的 `file:///...html` 链接或 Files Changed 文件即可直接渲染并标注；若命中工作区同内容文件会自动升级为完整多文件站点预览。
- **工作区自动扫描与多文件静态站点挂载**：自动读取 MCP 客户端工作区 `roots` 并按设计稿/QA 报告优先级排序，支持相对路径图片、CSS、JS 与 SVG `url(#...)` 正常渲染，并通过本地 `127.0.0.1` 随机端口 + 令牌校验提供安全隔离访问。
- **多视口与自适应缩放**：支持 `铺满`、`桌面 1440`、`窄屏 390` 切换与等比缩放，方便在窄侧边栏中查看完整桌面布局。
- **图片大图预览（Lightbox）与原生剪贴板复制**：点击预览页任意图片、SVG 图表或画布即可全屏放大查看，支持滚轮/双击缩放、拖拽平移、白底/棋盘底切换与多图左右切图；悬停角标、右键菜单或大图工具栏均支持一键复制高清位图到系统剪贴板。
- **页内搜索（网页 / 源码双模式，工具栏「查找」/ `/` 快捷键）**：由于桌面端宿主会拦截 `⌘F`，推荐直接点击工具栏「查找」按钮或按 `/` 快捷键发起查找（未被拦截环境下同样支持 `⌘F` / `Ctrl+F`）；查找栏为默认停靠在右上角的毛玻璃浮动条，支持按住左侧 `⋮⋮` 把手或空白区域自由拖拽移动并跨重启记忆位置（双击把手复位右上角）。网页模式基于无 DOM 破坏的 `CSS.highlights` + 覆盖层高亮引擎，支持跨内联节点匹配、区分大小写（`Aa`）、正则表达式（`.*`）、`Enter`/`Shift+Enter`/`⌘G`/`F3` 循环跳转、自动滚动定位（含嵌套滚动容器）及选中短文本预填（按 `Esc` 关闭）；源码模式复用 CodeMirror 6 查找面板并自动聚焦输入框。
- **多标签页浏览（v2.5.0）**：支持同时打开多个 HTML 标签（最多 `16` 个），保活 iframe 上限 `8` 个并按 LRU 自动休眠以控制内存；支持关闭当前 / 关闭其他 / 关闭右侧 / 全部关闭，以及循环切换标签；重名标题（如多个 `index.html`）自动附加父目录短名区分。
- **2 秒自动热刷新与 CodeMirror 6 源码查看器**：实时监听 HTML 及同级静态资源目录变更并保留跨源滚动位置自动刷新；源码模式由 **CodeMirror 6** 驱动，支持 HTML + 内嵌 CSS/JS 混合语法高亮、代码块折叠、行号与悬停 `+` 快捷批注、`⌘F` 查找、长行自动换行开关、复制完整源码以及源码批注精准跳行高亮。
- **原生手感单向标注（输入区 Pill 同步）**：
  - **划词胶囊条 `Comment C | Quote ⌘L`**：在网页或源码模式下选中文本后弹出胶囊条，按 `C` 填写批注、按 `⌘L`（或 `Ctrl+L`）直接引用。
  - **元素点选标注**：点击工具栏 `标注元素` 进入点选模式，点击任意 DOM 组件即可附带 CSS Selector、尺寸与最近章节标题添加批注或引用。
  - **输入框 Pill 与管理抽屉**：通过 `@modelcontextprotocol/ext-apps` 的 `updateModelContext` 实时挂起到 AGY 输入框上方；可在右侧 `批注` 抽屉定位、编辑、删除、清空或点击「立即发送给 AGY」。

## 一键安装

```bash
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-html-preview
```

安装后即可在 Antigravity App 右侧辅助面板顶部的 **`+`** 菜单中选择 **Local HTML Preview**，或直接在对话中让 Agent 预览指定的本地 `.html` 文件。

## 本地开发与校验

仓库已包含预构建产物 `mcp/dist/ui.html` 与 `mcp/dist/mcp-server.mjs`，安装后无需额外构建即可运行。如需二次开发：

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

## 相关插件与工具

- [反重力影音预览 (local-media-preview)](../local-media-preview/README.md)：在 Antigravity 内置专业视频/音频播放器，突破 200 MB 限制，支持按项目记忆声音/音量/倍速、逐帧进退、截帧复制、多应用打开方式与时间码批注 pill 同步。
- [反重力 Obsidian 预览 (local-obsidian-preview)](../local-obsidian-preview/README.md)：面向 Obsidian Vault 与本地知识库的全离线全格式原地预览工作台，支持四维接力媒体播放、WikiLink/Callout/Mermaid/KaTeX 与划词批注 pill。
- [反重力 Ego 浏览器预览 (ego-browser-preview)](../ego-browser-preview/README.md)：实时预览并远程操作 `ego-browser`（`ego-lite`）任务空间，支持四档 Retina 画质、macOS 右下角置顶悬浮小窗与画面红点批注纠偏。
- [AgyPulse · 反反重力条](https://github.com/hangox/AgyPulse)：macOS 原生液态玻璃伴随助手（实时速率、缓存、配额、大文件拖放直填路径、SSD 写入守护与桌面萌宠）。
