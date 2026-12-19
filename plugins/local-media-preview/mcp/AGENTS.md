# AGENTS.md

本仓库为 **反重力影音预览 (Local Media Preview)** Antigravity 插件源码仓库，基于 MCP Apps (`@modelcontextprotocol/ext-apps`) 构建。

## 目录结构

- `plugin.json` / `mcp_config.json`：Antigravity 插件清单与 MCP Server 启动配置（指向 `mcp/dist/mcp-server.mjs`）
- `assets/logo.svg`：插件图标
- `rules/AGENTS.md`：插件附带的联动规则说明
- `mcp/src/mcp-server.ts`：MCP stdio 服务端入口，注册 `ui://local-media-preview/app.html` 与 `preview_media` / `view_media_file` / `app_*` 工具
- `mcp/src/media-http.ts`：内置 `127.0.0.1` HTTP Range 流媒体服务（含 CORS）、`ffprobe` 元数据探测、项目音频记忆、文件路径反查与 macOS 打开方式枚举
- `mcp/src/frame-capture.ts`：视频截帧 PNG 校验、落盘管理与 macOS 剪贴板写入
- `mcp/src/ui/template.html` / `mcp/src/ui/app.ts`：自绘剧场播放器界面、Web Audio 频谱、时间码批注与 `updateModelContext` pill 同步
- `mcp/scripts/build.ts`：将前端与服务端打包至 `mcp/dist/`（`dist/ui.html`、`dist/mcp-server.mjs`）

## 开发与验证约定

1. **禁止污染 stdio**：`mcp-server.ts` 及其依赖模块运行在 MCP stdio 通道上，**严禁使用 `console.log`**，所有日志必须使用 `console.error` 输出到 `stderr`。
2. **改动后必须重建产物**：由于仓库直接入库 `mcp/dist/` 以便用户从 GitHub 安装后免构建运行，任何对 `mcp/src/` 的修改都必须重新执行 `cd mcp && bun run build`。
3. **测试与代理环境变量**：运行 `bun test` 时如宿主环境存在 HTTP/HTTPS 代理，需清除代理变量避免对 `127.0.0.1` 的本地请求被代理拦截：
   ```bash
   cd mcp && env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy bun test
   ```
4. **插件严格校验**：提交前运行 `agy plugin validate --strict .` 确保清单与目录结构完全合法。
5. **双机同步**：改动提交并推送到 GitHub `origin/main` 后，如环境装有 `agy-sync-plugins`，运行它一键拉齐双机已安装插件与 MCP 进程。
