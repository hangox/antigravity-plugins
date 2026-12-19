# 反重力插件合集 (Antigravity Plugins)

面向 Google Antigravity 的自研插件统一 Monorepo 与发布目录（附带标准 `marketplace.json`），方便集中维护、一键安装与多机自动同步。

## 已收录插件

| 插件 | 目录 / 标识 | 版本 | 简介 |
| :--- | :--- | :--- | :--- |
| **反重力网页预览** | [`plugins/local-html-preview`](plugins/local-html-preview/README.md) (`local-html-preview`) | `2.3.2` | 预览本地 HTML 设计稿与报告，支持划词 `Comment / Quote`、元素点选、图片 Lightbox、剪贴板复制与 CodeMirror 6 源码查看。 |
| **反重力影音预览** | [`plugins/local-media-preview`](plugins/local-media-preview/README.md) (`local-media-preview`) | `1.0.0` | 本地 HTTP Range 流式音视频播放器，**突破 200 MB 限制**，支持按项目记忆声音/音量/倍速、逐帧进退、截帧复制、多应用打开方式与时间码批注 pill 同步。 |

## 安装方式

### 1. 按子目录直装（无需构建）

```bash
# 安装反重力网页预览
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-html-preview

# 安装反重力影音预览
agy plugin install https://github.com/hangox/antigravity-plugins/tree/main/plugins/local-media-preview
```

### 2. 通过 `marketplace.json` 校验与发布包安装

根目录的 [`marketplace.json`](marketplace.json) 指向对应的 GitHub Release zip 资产与 `sha256` 校验值：

```bash
agy plugin validate --strict marketplace.json
```

## 本地开发与维护

```bash
# 自动发现 plugins/ 下全部插件并批量执行
bun run build:all
bun run test:all
bun run validate:all

# 打包 GitHub Release zip 并更新 marketplace.json
bun run scripts/monorepo-cli.ts pack-marketplace --tag catalog-v1.0.0
```

新增插件时，只需在 `plugins/<plugin-name>/` 放入包含合法 `plugin.json` 的目录即可被脚本自动发现。

## License

[MIT](LICENSE) © 2026 Hango Liang
