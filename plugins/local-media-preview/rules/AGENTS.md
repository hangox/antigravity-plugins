# 本地音视频预览联动规则

当在 Antigravity 中生成或向用户展示本地视频（`.mp4` / `.mov` / `.webm` / `.m4v` / `.mkv`）或音频（`.mp3` / `.wav` / `.m4a` / `.aac` / `.flac` / `.ogg`）文件时：

- 在回复中直接附带 `[文件名](file:///...)` 链接，用户点击后将由 **Local Media Preview** 自定义查看器直接接管播放（走本地 `127.0.0.1` HTTP Range 分片流，绕过宿主 200MB 限制）；
- 若需要主动在右侧辅助面板弹出播放，或目标文件位于未索引目录时，可调用 `local-media-preview_media` MCP Server 的 `preview_media` 工具（传入本地绝对路径 `filePath`）；
- 用户在播放器中按 `C` 批注时间点后，批注与截帧路径会自动作为 pill 挂起到聊天输入框上方，可直接结合时间码和画面给出修改意见。
