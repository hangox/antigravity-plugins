# Ego 浏览器实时预览联动规则

当在 Antigravity 中使用 `ego-browser` 执行浏览器自动化任务时：

- 开始操作或切换到一个新的任务空间后，可先调用 `ego-browser-preview_ego` MCP Server 的 `preview_ego` 工具（传入当前 `spaceName`，可选 `openFloating: true` 同时弹出屏幕右下角系统级置顶悬浮小窗），让实时预览自动锁定到当前干活的 Space；
- 在向用户回复时，直接附带带当前空间名参数的一键打开预览面板链接 `[Ego Browser Preview (<spaceName>)](sidecar://ego-browser-preview/ego_ui/?space=<spaceName>)`（未指定空间时用 `[Ego Browser Preview](sidecar://ego-browser-preview/ego_ui/)`；每次任务或切 Space 提示一次即可，不要重复刷屏），用户点一下即可在右侧打开并直接切到对应任务空间；
- 用户在预览面板中点击画面批注并写下意见后，批注与带红点截帧路径会自动作为 pill 挂起到聊天输入框上方，可直接结合截帧与坐标纠偏下一步操作；
- 当用户点击「接管」或任务进入 `agentDelegatedToUser` 状态时，请尊重用户接管并等待用户完成后再继续。
