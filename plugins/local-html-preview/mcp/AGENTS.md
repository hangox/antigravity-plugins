# AGENTS.md

本仓库为 **Local HTML Preview** Antigravity 插件源码仓库，基于 MCP Apps (`@modelcontextprotocol/ext-apps`) 构建。

## 目录结构

- `plugin.json` / `mcp_config.json`：Antigravity 插件清单与 MCP Server 启动配置（指向 `mcp/dist/mcp-server.mjs`）
- `rules/AGENTS.md` / `skills/html-preview/SKILL.md`：插件附带的规则与技能说明
- `mcp/src/mcp-server.ts`：MCP stdio 服务端入口，注册 `ui://local-html-preview/app.html` 与 `preview_html` / `app_*` 工具
- `mcp/src/preview-http.ts`：内置 `127.0.0.1` 静态站点 HTTP 服务（随机端口与 token 鉴权）
- `mcp/src/html-rewriter.ts` / `mcp/src/scanner.ts`：HTML 资源令牌重写、布局保护、标注脚本注入与文件扫描
- `mcp/src/ui/template.html` / `mcp/src/ui/app.ts`：MCP App 前端页面与 `updateModelContext` 批注同步逻辑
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
