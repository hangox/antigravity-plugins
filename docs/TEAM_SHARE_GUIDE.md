# Antigravity 插件合集 + AgyPulse 团队分享与上手指南

> 整理范围：**4 个 Antigravity 插件**（统一仓库 [`hangox/antigravity-plugins`](https://github.com/hangox/antigravity-plugins)）+ **1 个 macOS 原生伴随 App**（[`hangox/AgyPulse`](https://github.com/hangox/AgyPulse)）。全部开源、免构建、开箱即用。

---

## 一、30 秒速览（可直接转发群公告）

如果你平时在用 **Google Antigravity** 写代码、看设计稿/QA 报告、处理音视频或整理 Markdown 笔记，强烈推荐装一下这套自研增强工具：

- **三件套必装插件（全部开箱即用，一条命令直装）**：
  - `local-html-preview`（v2.5.0）：点 `.html` 直接在右侧渲染设计稿/报告，多标签切换 + 划词/元素点选批注直接变成输入框 pill
  - `local-media-preview`（v1.0.7）：点本地音视频直接流式播放，**突破宿主 200 MB 限制**，按项目记音量/倍速 + 逐帧截帧批注
  - `local-obsidian-preview`（v1.4.0）：点 `.md` 进入全离线 Obsidian 工作台，双链/Mermaid/KaTeX 全渲染，同窗口畅看关联图片/视频/HTML/PDF，还带右下角不断流悬浮小播
- **进阶可选插件**：
  - `ego-browser-preview`（v1.3.0）：搭配 `ego-lite` 使用，在右侧面板实时盯着并远程操控 Agent 浏览器，支持置顶小窗（PiP）与红点批注纠偏
- **macOS 伴随助手（强烈推荐）**：
  - **AgyPulse · 反反重力条**（v1.3.4）：零修改客户端的原生液态玻璃浮窗——实时看速度/缓存/配额/每日消耗、**大文件直接拖放填路径（破 200 MB）**、切会话自动 Recap 回顾、后台高耗提醒、内核级 SSD 异常写入防烧盘守护、桌面萌宠陪伴，且同步适配 Codex 桌面版

仓库主页：<https://github.com/hangox/antigravity-plugins>  
AgyPulse 下载：<https://github.com/hangox/AgyPulse/releases>

---

## 二、痛点对照表：遇到什么场景，用哪个工具？

| 你遇到的日常痛点 | 对应工具 | 效果一句话说明 |
| :--- | :--- | :--- |
| Agent 生成了 HTML 原型 / 设计稿 / QA 报告，不想切浏览器来回改意见 | **反重力网页预览** (`local-html-preview`) | 右侧直接渲染 + 多标签切换 + 划词 `C` / `⌘L` 或点选元素，批注自动变输入框 pill |
| 本地录屏 / 测试视频超过 200 MB，Antigravity 打不开或直接卡住 | **AgyPulse** + **反重力影音预览** (`local-media-preview`) | 大文件拖到 AgyPulse 状态条秒填绝对路径；点链接由影音预览 HTTP Range 流式秒开 |
| 看长篇 Markdown 调研报告、Obsidian 笔记，里面挂了 Mermaid、公式和一堆图/视频 | **反重力 Obsidian 预览** (`local-obsidian-preview`) | 全离线渲染双链/Callout/Mermaid/KaTeX，点附件原地查看、`←` 秒回原笔记、悬浮小播不断流 |
| 想看 Agent 操作浏览器到底干到哪步了，偶尔卡住想手动点一下或纠正方向 | **反重力 Ego 浏览器预览** (`ego-browser-preview`) | 实时直播 `ego-lite` 任务空间、支持置顶 PiP 小窗、一键接管与画面红点批注 |
| 不知道当前会话速率、Cache 有没有命中、5h/周额度还剩多少、切回旧会话忘了进度 | **AgyPulse · 反反重力条** | 液态玻璃水滴 + 输入框状态条 + 切会话 Recap 自动回顾 + 每日消耗与 7 日趋势 |
| 担心 Antigravity 后台日志狂写 SSD 或长会话复审悄悄烧光额度 | **AgyPulse · 反反重力条** | 内核 `proc_pid_rusage` 实时监控异常写入并告警；后台安检高耗分级提醒 |

---

## 三、推荐安装组合

### 组合 1：日常必装三件套 + AgyPulse（推荐所有同学）

全部**零前置依赖、开箱即用**：

```bash
# 1. 安装 3 个核心插件（已内置构建产物，装完即用）
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-html-preview
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-media-preview
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-obsidian-preview
```

2. 下载并安装 **AgyPulse · 反反重力条**：
   - 打开 [github.com/hangox/AgyPulse/releases](https://github.com/hangox/AgyPulse/releases) 下载最新公证通用版 `AgyPulse-macOS-universal.zip`（支持 Apple Silicon & Intel）；
   - 解压拖入 `/Applications` 并打开，按引导在「系统设置 → 隐私与安全性 → 辅助功能」勾选 `AgyPulse`。

> **提示**：你也可以在 Antigravity 中直接引用标准 Marketplace 清单地址：  
> `https://raw.githubusercontent.com/hangox/antigravity-plugins/main/marketplace.json`

### 组合 2：需要浏览器自动化的同学（进阶可选）

1. 先安装开源 Agent 浏览器 **[ego-lite](https://github.com/citrolabs/ego-lite)**（[文档](https://lite.ego.app/document/)）；
2. 再安装预览插件：

```bash
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/ego-browser-preview
```

---

## 四、安装后怎么用？逐个工具实战说明

### 1. 反重力网页预览 (`local-html-preview` · `v2.5.0`)

- **它是干什么的**：在右侧辅助面板内嵌本地静态站点服务，直接预览单文件 HTML、多文件原型和可视化报告。
- **最好用的亮点**：
  1. **多标签页浏览**：最多同时开 `16` 个 HTML 标签、保活 `8` 个 iframe（超限 LRU 自动休眠），支持关闭当前/其他/右侧/全部，重名文件自动附加父目录短名。
  2. **原生级批注回传**：网页或源码里选中文字弹出 `Comment C | Quote ⌘L` 胶囊，或点「标注元素」点选任意 DOM 节点，意见直接挂为输入框上方的 pill。
  3. **图片 Lightbox + 一键复制**：点击任意图片/SVG/画布全屏缩放平移，支持复制高清位图到剪贴板。
  4. **页内搜索 & 热刷新**：点击工具栏「查找」或按 `/` 搜索（避开宿主拦截 `⌘F`），改动文件 2 秒内保留滚动位置自动刷新。
  5. **CodeMirror 6 源码模式**：语法高亮、折叠、行号快捷批注、批注精准跳行。
- **怎么触发**：点击聊天里的 `.html` / `.htm` 链接自动接管；或从右侧面板 `+` 菜单打开 **Local HTML Preview**。

### 2. 反重力影音预览 (`local-media-preview` · `v1.0.7`)

- **它是干什么的**：Antigravity 内置的专业音视频审片播放器，走本地 `127.0.0.1` HTTP Range 分片流式读取，绕过宿主 200 MB 文件上限。
- **最好用的亮点**：
  1. **秒开超大视频**：支持 `.mp4` / `.mov` / `.webm` / `.m4v` / `.mkv` / `.mp3` / `.wav` / `.m4a` / `.aac` / `.flac` / `.ogg` 11 种格式，拖拽秒跳。
  2. **按项目记忆声音与倍速**：默认开声（85% 音量），自动按 `.git` 或目录隔离记忆；一键切换全局统一或重置。
  3. **时间码截帧批注**：按 `C` 暂停并截取当前帧，提交意见后自动生成带时间码缩略图的 pill 挂到输入框上方，时间轴显示琥珀色批注钉。
  4. **外部打开分体按钮**：左键默认播放器秒开，右侧下拉列出本机已安装播放器（如 IINA / Movist / VLC / QuickTime）并支持访达定位。
- **常用快捷键**：`Space`/`K` 播放暂停、`←`/`→` 快退快进 5 秒、`,`/`.` 逐帧进退、`M` 静音、`C` 截帧批注、`S` 复制当前帧、`F` 全屏。
- **进阶配置**：若视频常放在自定义目录（尤其是隐藏目录如 `.tmp/`），可在 `~/.zshrc` 增加：
  ```bash
  export LMP_SCAN_ROOTS="$HOME/Projects:$HOME/Work"
  ```

### 3. 反重力 Obsidian 预览 (`local-obsidian-preview` · `v1.4.0`)

- **它是干什么的**：以 `.md` / `.markdown` 为入口的全离线 Obsidian Vault 与本地知识库工作台，零外网依赖。
- **最好用的亮点**：
  1. **四维接力媒体播放**：卡片原地小播 → 滚动离屏自动吸附右下角悬浮小窗 `#mini-player`（切笔记不断流、可拖拽/画中画）→ 一键接力 `local-media-preview` 续播 → 本机播放器打开。
  2. **全格式原地预览**：在目录或正文点 HTML、视频、音频、图片、PDF 或代码文件直接原地打开，按 `←` / `[` 秒回原笔记并保留精确滚动位置。
  3. **完整 Obsidian 语法**：Frontmatter 属性卡、WikiLink 双链与嵌套嵌入、Callouts、Mermaid 圆角图表、KaTeX 公式、GFM 表格、高亮/注释/标签。
  4. **浮动可调宽目录 + 进度导览线**：默认浮动抽屉不挤占正文，可一键图钉停靠并拖拽调宽（`220–480px`），右侧悬浮导览线快速跳转章节。
  5. **完全离线 + 划词批注**：Mermaid / KaTeX / highlight.js 全部本地托管，选中文字同样支持 `Comment C | Quote ⌘L` 同步 pill。
- **常用快捷键**：`/` 查找、`C` 批注、`⌘L` 引用、`[`/`]` 历史后退前进、`⌘\` 展开/收起目录树。

### 4. 反重力 Ego 浏览器预览 (`ego-browser-preview` · `v1.3.0`)

- **它是干什么的**：实时查看并直接远程操作 `ego-browser`（`ego-lite`）Agent 任务空间的预览插件。
- **前置依赖**：必须先安装 [ego-lite](https://github.com/citrolabs/ego-lite)。
- **最好用的亮点**：
  1. **低延迟推帧 + 四档 Retina 画质**：支持 `auto` / `standard` / `hd` / `ultra` 四档画质，静止自动补抓高清帧，隐藏 3 秒自动待机省资源。
  2. **面板内直接远程操作**：左键单击/双击/右键/拖拽、滚轮滑动、键盘与中文 IME 输入、地址栏导航全支持，多 Space/Tab 一排直切。
  3. **右下角置顶悬浮小窗（PiP）**：macOS 原生 Swift `NSPanel` 浮窗，全桌面置顶不抢焦点，支持缩放与半透明。
  4. **精准接管 + 红点批注**：点「接管」自动把 `ego-lite` 切到目标 Space 再交还控制权；批注模式打红点截图并挂为输入框 pill。
- **怎么触发**：在右侧辅助面板打开 **Ego Browser Preview**，或点击 Agent 回复里的 `sidecar://ego-browser-preview/ego_ui/` 链接。

### 5. AgyPulse · 反反重力条 (`v1.3.4` · macOS 原生 App)

- **它是干什么的**：不修改 Antigravity / Codex 任何文件与内存的进程外液态玻璃伴随工具，同时支持 Antigravity 2.0 与 ChatGPT 桌面版（Codex）。
- **核心亮点**：
  1. **悬浮水滴 & 指标大面板**：随时看生成速率（`tok/s`）、首字等待、Cache 命中率与过期倒计时、各模型池配额和步骤耗时明细。
  2. **输入框状态条 & 每日消耗抽屉**：贴合输入框展示关键指标，点击展开状态抽屉，悬停「今日消耗」看近 7 天柱状趋势、周重置周期拆解与可选 iCloud 多设备同步。
  3. **大文件拖放直填路径（突破 200 MB）**：任意大小的文件、视频、文件夹直接拖到状态条上即可把绝对路径填进输入框，彻底绕开宿主拖放上限。
  4. **会话回顾（Recap）**：切回任意空闲历史会话自动浮出进度回顾卡片，先看最近问答、后台精炼完成后原地升级，再也不用翻半天聊天记录。
  5. **后台安检高耗提醒 & SSD 写入守护**：后台复审异常耗 Token 时分级预警；通过 macOS 内核 `proc_pid_rusage` 实时抓取磁盘物理写入增量，发现狂写日志立刻警告并可一键访达定位。
  6. **桌面萌宠 & Swarm 龙舟**：8 位官方窗口大宠物（自动四级换边避让）+ 13 只屋顶互动萌宠 + 4 种流光底线 + 多 Agent 协作时的赛博银钛龙舟。
- **下载地址**：[github.com/hangox/AgyPulse/releases](https://github.com/hangox/AgyPulse/releases)（支持 Sparkle 2 自动更新）。

---

## 五、常见问题 FAQ

**Q1：安装插件后，在 Antigravity 里点 `.html` / `.mp4` / `.md` 没生效怎么办？**  
确认 `agy plugin list` 中已看到对应插件，重启一次 Antigravity 即可加载自定义文件查看器；也可以从右侧辅助面板顶部的 **`+`** 菜单手动打开对应面板。

**Q2：超过 200 MB 的本地视频，怎么完整配合使用？**  
把视频文件直接**拖到 AgyPulse 状态条上**，它会自动把本地绝对路径填入输入框（不触发宿主 200 MB 上传限制）；当 Agent 在回复中引用该视频链接时，点击就会由 **反重力影音预览** 走本地 HTTP Range 流式秒开。

**Q3：为什么我生成的带图 HTML 报告在查看器里加载慢或提示过大？**  
宿主文件查看器对单文件 HTML 有 10 MiB 硬上限。如果图片超过 5 张或预计体积超过 2 MiB，建议把图片放到报告同级的 `./<报告名>-assets/` 目录并用 `./` 相对路径引用；`local-html-preview` 会自动识别同目录资源并按本地站点挂载。

**Q4：AgyPulse 会修改客户端吗？会不会上传我的代码或对话？**  
不会。AgyPulse 是纯进程外伴随工具，只读本机状态文件，不拆包、不注入任何客户端代码，也不上传任何对话或源码。官方公证版仅在首次安装与升级时发送一次禁用 IP 的纯技术匿名版本统计（可在设置中关闭，自编译默认不上报）。

**Q5：`ego-browser-preview` 装完提示连不上浏览器？**  
该插件依赖独立的开源浏览器 [ego-lite](https://github.com/citrolabs/ego-lite)，请确认本机已安装并启动 `ego-lite` 且当前存在活跃的 Agent Space。

**Q6：后续插件有更新怎么升级？**  
重新执行对应的 `agy plugin install ...` 命令覆盖更新即可（或留意 [GitHub Releases](https://github.com/hangox/antigravity-plugins/releases)）；AgyPulse 内置 Sparkle 2 自动检查更新。
