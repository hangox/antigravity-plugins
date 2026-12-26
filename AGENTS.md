# AGENTS.md

本仓库为 **反重力插件合集 (`antigravity-plugins`)** 的统一 Monorepo，集中维护所有面向 Google Antigravity 的自研插件与 `marketplace.json` 发布清单。

## 目录结构

- `plugins/<plugin-dir>/`：每个子目录是一个完整的独立 Antigravity 插件（含 `plugin.json`、`mcp_config.json`、`assets/`、`rules/`、`mcp/` 等）
  - `plugins/local-html-preview/`：**反重力网页预览**（`local-html-preview`）
  - `plugins/local-media-preview/`：**反重力影音预览**（`local-media-preview`）
  - `plugins/local-obsidian-preview/`：**反重力 Obsidian 预览**（`local-obsidian-preview`）
  - `plugins/ego-browser-preview/`：**反重力 Ego 浏览器预览**（`ego-browser-preview`）
- `scripts/monorepo-cli.ts`：统一自动发现、批量构建、测试、严格校验与 Marketplace zip 打包脚本
- `marketplace.json`：面向 Antigravity 的标准插件目录清单（指向 GitHub Release zip 与 sha256）

## 开发与发版约定

1. **新增插件**：直接在 `plugins/<new-plugin>/` 下放置完整插件目录（必须含合法 `plugin.json`），无需修改根脚本即可被 `monorepo-cli.ts` 和 `agy-sync-plugins` 自动发现。
2. **保留预构建产物**：各插件 `mcp/dist/` 直接入库，方便从 GitHub 拉取或 zip 安装后免构建运行；任何 `mcp/src/` 改动都必须重新执行 `bun run build:all`。
3. **提交前统一验证**：
   ```bash
   bun run build:all
   bun run test:all
   bun run validate:all
   ```
4. **发布 Marketplace 更新**：
   ```bash
   bun run scripts/monorepo-cli.ts pack-marketplace --tag catalog-vX.Y.Z
   # 校验打包后的 release-artifacts/*.zip 并通过 gh release create 上传资产
   ```
5. **双机同步**：改动提交并推送到 `origin/main` 后，在装有共享脚本的环境运行 `agy-sync-plugins`，即可自动发现并拉齐两台机器的 `~/.gemini/config/plugins/*` 与 MCP 服务。
