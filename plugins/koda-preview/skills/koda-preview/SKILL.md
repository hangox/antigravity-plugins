---
name: koda-preview
description: 在 Antigravity 右侧辅助面板预览本地 Flova Koda 视频工程（主画面、运镜、字幕与粒子组件、多轨音频与时间线），支持官方 flova-cli 校验并一键跳转 Flova Koda 桌面端。
---

# 反重力 Koda 预览

## 适用场景
- 用户希望在 Antigravity 右侧直接预览新建或已有的 Koda (Flova) 工程，不想先切去桌面端；
- 验收 Koda 时间线 HTML 的运镜、字幕、粒子、音轨对位与素材完整性；
- 需要给出一个点击后直接显示在右侧面板的直达入口。

## 使用方式
1. **聊天气泡一键直达（推荐默认）**：
   输出 `[反重力 Koda 预览 (<工程名>)](sidecar://koda-preview/koda_ui/?project=<encodeURIComponent(projectPath)>)`。
2. **主动弹出右侧面板**：
   当用户明确要求“打开预览面板”或“跳到某时间码查看”时，调用 `koda-preview_koda` 的 `preview_koda` 工具，传入可选参数 `projectPath`、`timelineHref`、`timeSec`。
