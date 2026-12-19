# 反重力影音预览 (Local Media Preview)

在 Google Antigravity 中内置专业视频/音频播放器（**MCP App**），通过本地 `127.0.0.1` HTTP Range（`206 Partial Content`）分片流式播放，**彻底绕过宿主内置预览 200 MB 限制**，并支持按项目记忆声音开关/音量/倍速、逐帧进退、截帧复制、多应用「打开方式」选择，以及带时间码与截帧的批注 **pill** 同步。

## 核心能力

- **突破 200 MB 限制，秒开超大本地音视频**：接管 `.mp4` / `.mov` / `.webm` / `.m4v` / `.mkv` / `.mp3` / `.wav` / `.m4a` / `.aac` / `.flac` / `.ogg` 文件查看器，跳过全量 `readServerResource()`，直接走本地随机端口 + Token 鉴权的 HTTP Range 流式传输。
- **IINA + Frame.io 审片级全自绘界面**：
  - 极简 40px 图标化顶栏，自动展示 `ffprobe` 探测到的分辨率、帧率、采样率与编码规格；
  - 深色影院画布与自绘毛玻璃播控坞，支持缓冲进度、悬停时间气泡、中央 OSD 与画面悬浮审片胶囊；
  - 音频模式内置 Web Audio `AnalyserNode` 实时动态频谱与大号等宽时间码；
  - 自绘向上弹出倍速菜单（`0.5x ~ 2x`），避免系统原生 `<select>` 截断。
- **按项目自动记忆声音 / 音量 / 倍速**：
  - 默认开声（85% 音量），不再每次手动取消静音；
  - 自动按 `.git` 仓库根 / 扫描根目录 / 产物上级目录识别项目，点击播控坞中央胶囊可切换「按项目记住」或「全局统一」，或重置单个项目偏好；无音轨视频自动显示 `无音轨` 且不污染记忆。
- **时间码批注与截帧 Pill 联动**：
  - 按 `C` 自动暂停并截取当前帧预览，输入意见后 `⌘Enter` 提交，截帧 PNG 自动落盘并同步为 AGY 聊天输入框上方的 pill（`🎬 00:05 · ...` / `🎵 00:12 · ...`）；
  - 时间轴渲染琥珀色批注钉，右侧抽屉支持跳转、编辑、删除、复制 Markdown 与一键发送给 AGY。
- **外部打开 Split Button**：左半一键用系统默认应用打开，右半 `▾` 枚举本机支持该格式的已安装播放器（如 Movist / IINA / VLC / QuickTime 等），底部附带「在访达中显示」。

## 快捷键

| 按键 | 功能 |
| :--- | :--- |
| `Space` / `K` | 播放 / 暂停 |
| `←` / `→` | 快退 / 快进 5 秒 |
| `,` / `.` | 上一帧 / 下一帧（按真实 `fps` 步进） |
| `M` | 静音切换（自动持久化） |
| `↑` / `↓` | 音量 ±5% |
| `C` | 暂停并批注当前时间点 |
| `S` | 截帧复制到系统剪贴板 |
| `L` | 切换循环播放 |
| `P` | 画中画（视频） |
| `F` | 全屏切换 |
| `Esc` | 关闭弹窗 / 菜单 / 抽屉 |

## 一键安装

```bash
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-media-preview
```

安装后点击聊天中的音视频 `file:///` 链接即可直接接管播放，也可在右侧辅助面板顶部 **`+`** 菜单中打开 **反重力影音预览**。

## 可选配置：`LMP_SCAN_ROOTS`

当宿主只传入虚拟 `antigravity-file://` URI 时，插件默认会按 `file://` → 最近文件 → 工作区 roots → `~/Desktop` / `~/Documents` / `~/Downloads` / `~/Movies` / `~/Music` → Antigravity `brain` → macOS Spotlight 的顺序反查本地真实路径。

如果你的音视频存放在自定义目录（尤其是隐藏目录如 `.tmp/`），可以在 shell 环境中配置 `LMP_SCAN_ROOTS`（多个绝对路径用 `:` 分隔，Windows 用 `;`）：

```bash
export LMP_SCAN_ROOTS="$HOME/Projects:$HOME/Work"
```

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

## 相关插件

- [反重力网页预览 (local-html-preview)](../local-html-preview/README.md)：在 Antigravity 内预览本地 HTML 设计稿与报告，支持划词 `Comment / Quote` 批注、图片 Lightbox 与 CodeMirror 6 源码查看。
