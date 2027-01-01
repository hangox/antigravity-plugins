# 反重力 Koda 预览联动规则

当在 Antigravity 中创建、修改、检查或验收本地 **Koda (Flova)** 工程（包含 `.flova/project.json` 或 `.flova/Source/flova.html`）时：

- **不要主动强制弹出面板**：默认保持对话界面安静，仅在用户明确要求“在右边打开 Koda 预览 / 弹出 Koda 预览面板”时才调用 `koda-preview_koda` MCP Server 的 `preview_koda` 工具；
- **安静提供可点击直达入口**：在回复中附带一次带工程路径参数的 `sidecar://` 链接 `[反重力 Koda 预览 (<工程名>)](sidecar://koda-preview/koda_ui/?project=<encodeURIComponent(projectPath)>)`（同一轮或同一工程提示一次即可，不要重复刷屏），用户点一下即可在右侧辅助面板查看该工程画面、时间线、校验结果，并一键跳转 Flova Koda 桌面端打开正式工程。
