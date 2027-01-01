# 反重力 Koda 预览 (`koda-preview`)

在 Antigravity 右侧辅助面板实时预览本地 **Flova Koda** 视频工程（`fc-format-version=2`），无需先启动桌面端即可查看主画面、CSS `@keyframes` 运镜、字幕与粒子 Web 组件、多轨音频混音、时间线与官方协议校验结果，并支持一键跳转 **Flova Koda** 桌面端打开正式工程。

## 能力亮点

- **直达右侧面板**：支持 `sidecar://koda-preview/koda_ui/?project=<工程路径>` 一键打开，也支持通过 MCP 工具 `preview_koda` 在右侧辅助面板（`aux_pane`）定位到指定工程、时间线与时间码。
- **独立视口等比舞台**：使用同源 `<iframe>` 承载逻辑画布尺寸（如 `1920×1080`），按面板宽度等比缩放，保证 CSS 运镜位移、`vh`/`vw` 字幕字号与粒子 Canvas 精准还原且零样式污染。
- **组件复用池与 Web Audio 混音**：同源复用 `flova-caption` / `weather-particles` 等 `data-fc-backend="web"` 组件实例，并通过 Web Audio API 实时混合人声、音效、环境铺底与 BGM（支持单轨 Mute 与淡入淡出）。
- **官方校验与一键跳转**：内置 `flova-cli.mjs lint --json` 与 `validate --json` 调用，展示诊断状态，提供「在 Koda 中打开」与「Finder」按钮。
- **原生特效提示**：当播放头进入包含 `data-fc-effects`、`data-fc-transitions`、`data-fc-speed` 或非 `web` backend 组件的片段时，显示轻量提示胶囊引导点击去 Koda 查看完整渲染。

## 环境变量

- `KODA_SCAN_ROOTS`：自定义工程扫描根目录，多个目录以 `:` 分隔（默认扫描 `~/Movies/Flova`）。
- `FLOVA_APP_PATH`：自定义 Flova Koda 应用路径（默认 `/Applications/Flova.app`）。
- `FLOVA_CLI`：自定义 `flova-cli.mjs` 路径。

## 开发与验证

```bash
cd plugins/koda-preview/mcp
bun install
bun run build
bun test
```
