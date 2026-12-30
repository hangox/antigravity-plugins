# 反重力 Ego 浏览器预览 (Ego Browser Preview)

在 Google Antigravity 右侧辅助面板（Sidecar `sidecar://ego-browser-preview/ego_ui/` 或 MCP App）中实时直播并直接远程操作 **`ego-browser`** 的 Agent 任务空间，让你可以一边继续自己的工作，一边随时盯着、接管或批注纠偏正在执行网页任务的浏览器 Agent。

## 前置依赖

本插件需配合开源 Agent 浏览器 **[ego-lite](https://github.com/citrolabs/ego-lite)** 使用：

- 项目与下载：[citrolabs/ego-lite](https://github.com/citrolabs/ego-lite)
- 使用文档：[lite.ego.app/document/](https://lite.ego.app/document/)

> 只需安装并启动 `ego-lite`（提供 `ego-browser` 能力），再安装本插件即可实时连接 Agent 的独立 Space。

## 核心能力（v1.3.0）

- **低延迟变化推流 + 双缓冲零闪烁**：基于 CDP `Page.startScreencast` 变化推帧，前端双缓冲解码避免闪屏与旧帧覆盖。
- **四档 Retina 画质自适应（v1.3.0）**：支持 `auto` / `standard` / `hd` / `ultra` 四档预设，按客户端物理像素自动分桶；静止画面自动补抓原生 Retina PNG，PiP 小窗独立降级、全部视图隐藏 3 秒后自动进入待机节省资源。
- **多 Space / Tab 可视标签栏**：顶部直观展示多个并行 Agent 任务空间与标签页，一键切换观察目标。
- **面板内直接远程操控**：支持鼠标左键单击/双击/右键/拖拽、滚轮/触控板滚动、键盘输入与中文 IME/剪贴板粘贴，以及可编辑地址栏与后退/前进/刷新导航。
- **一键右下角置顶悬浮小窗（PiP）**：macOS 原生 Swift `NSPanel` 悬浮小窗，全桌面置顶不抢焦点，支持位置记忆、右下角锚点缩放、半透明切换与可选互动开关。
- **精准接管与画面红点批注 pill 同步**：点击「接管」自动将 `ego-lite` 切到对应 Space/Tab 再交还控制权；批注模式在画面上打红点并截取 PNG，通过 `updateModelContext` 挂起为聊天输入框上方的 pill，直接给 Agent 纠偏。

## 一键安装

```bash
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/ego-browser-preview
```

## 常用触发方式

- 在右侧辅助面板打开 **Ego Browser Preview**，或直接点击 Agent 回复中的 `sidecar://ego-browser-preview/ego_ui/` 链接；
- 在对话中直接说：「打开反重力 Ego 浏览器预览面板，实时观看 ego-browser 任务画面」或「弹出右下角置顶悬浮小窗盯着 ego-browser 干活」；
- 画面需要纠偏时，切换至批注模式在目标区域点击落点并填写意见，提交后会自动挂为输入框上方的 pill。

## 本地开发与校验

仓库已包含预构建产物 `mcp/dist/` 与 `sidecars/ego_ui/dist/`，安装后无需构建即可运行。如需二次开发：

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

- [反重力网页预览 (local-html-preview)](../local-html-preview/README.md)：预览本地 HTML 设计稿与 QA 报告，支持多标签、划词/元素批注 pill 与 CodeMirror 6 源码。
- [反重力影音预览 (local-media-preview)](../local-media-preview/README.md)：突破 200 MB 限制的本地音视频流式播放器，支持逐帧进退与时间码截帧批注 pill。
- [反重力 Obsidian 预览 (local-obsidian-preview)](../local-obsidian-preview/README.md)：全离线 Obsidian Vault 与 Markdown 全格式原地预览工作台。
- [AgyPulse · 反反重力条](https://github.com/hangox/AgyPulse)：macOS 原生液态玻璃伴随助手（实时速率、缓存、配额、大文件拖放直填路径、SSD 写入守护与桌面萌宠）。
