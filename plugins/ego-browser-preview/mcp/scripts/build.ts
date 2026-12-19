/**
 * 构建 Ego Browser Preview：
 * 1. 单文件前端 dist/ui.html
 * 2. Node.js MCP Server dist/mcp-server.mjs
 * 3. macOS 原生浮窗辅助进程 dist/ego-pip-helper（检测到 swiftc 时编译）
 */

import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(__dirname, '..');
const DIST_DIR = join(MCP_ROOT, 'dist');
const PLACEHOLDER = '<!-- __EBP_APP_SCRIPT__ -->';

async function main(): Promise<void> {
  mkdirSync(DIST_DIR, { recursive: true });

  // 1. 打包浏览器端 app.ts 为单段内联 ESM 脚本
  const uiBuild = await Bun.build({
    entrypoints: [join(MCP_ROOT, 'src', 'ui', 'app.ts')],
    target: 'browser',
    format: 'esm',
    minify: true,
  });
  if (!uiBuild.success) {
    console.error('打包 UI 脚本失败:', uiBuild.logs);
    process.exit(1);
  }

  const bundleText = await uiBuild.outputs[0].text();
  const safeBundleText = bundleText.replace(/<\/script>/gi, '<\\/script>');
  const templateHtml = readFileSync(join(MCP_ROOT, 'src', 'ui', 'template.html'), 'utf-8');
  if (!templateHtml.includes(PLACEHOLDER)) {
    throw new Error(`template.html 缺少脚本占位符: ${PLACEHOLDER}`);
  }

  const finalUiHtml = templateHtml.replace(
    PLACEHOLDER,
    () => `<script type="module">\n${safeBundleText}\n</script>`
  );
  const uiOutPath = join(DIST_DIR, 'ui.html');
  writeFileSync(uiOutPath, finalUiHtml, 'utf-8');
  const uiBytes = Buffer.byteLength(finalUiHtml, 'utf-8');
  if (uiBytes >= 10 * 1024 * 1024) {
    throw new Error(`dist/ui.html 体积 (${uiBytes} bytes) 超过 MCP App 10 MiB 上限`);
  }

  // 2. 打包 Node.js MCP Server
  const serverBuild = await Bun.build({
    entrypoints: [join(MCP_ROOT, 'src', 'mcp-server.ts')],
    outdir: DIST_DIR,
    naming: 'mcp-server.mjs',
    target: 'node',
    format: 'esm',
  });
  if (!serverBuild.success) {
    console.error('打包 MCP Server 失败:', serverBuild.logs);
    process.exit(1);
  }
  const serverBytes = serverBuild.outputs[0].size;

  // 3. 打包 Sidecar 服务至 ../sidecars/ego_ui/dist/ 并拷贝独立 ui.html
  const sidecarDistDir = resolve(MCP_ROOT, '..', 'sidecars', 'ego_ui', 'dist');
  mkdirSync(sidecarDistDir, { recursive: true });
  const sidecarBuild = await Bun.build({
    entrypoints: [join(MCP_ROOT, 'src', 'sidecar-server.ts')],
    outdir: sidecarDistDir,
    naming: 'server.mjs',
    target: 'node',
    format: 'esm',
  });
  if (!sidecarBuild.success) {
    console.error('打包 Sidecar 服务失败:', sidecarBuild.logs);
    process.exit(1);
  }
  const sidecarBytes = sidecarBuild.outputs[0].size;
  copyFileSync(uiOutPath, join(sidecarDistDir, 'ui.html'));

  // 4. macOS 下编译原生右下角悬浮小窗 Helper
  let helperSummary = '跳过（非 macOS）';
  const swiftSrc = join(MCP_ROOT, 'native', 'ego-pip-helper.swift');
  if (process.platform === 'darwin' && existsSync(swiftSrc)) {
    const helperOut = join(DIST_DIR, 'ego-pip-helper');
    execFileSync(
      'swiftc',
      ['-O', swiftSrc, '-framework', 'Cocoa', '-framework', 'WebKit', '-o', helperOut],
      { stdio: 'inherit' }
    );
    chmodSync(helperOut, 0o755);
    const stat = Bun.file(helperOut).size;
    helperSummary = `dist/ego-pip-helper (${(stat / 1024).toFixed(1)} KB)`;
  }

  console.log(
    `构建成功: dist/ui.html (${(uiBytes / 1024).toFixed(2)} KB), dist/mcp-server.mjs (${(serverBytes / 1024).toFixed(2)} KB), sidecars/ego_ui/dist/server.mjs (${(sidecarBytes / 1024).toFixed(2)} KB), ${helperSummary}`
  );
}

main().catch((err) => {
  console.error('构建异常:', err);
  process.exit(1);
});
