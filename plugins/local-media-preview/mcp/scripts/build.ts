/**
 * 构建 Local Media Preview MCP App 单文件前端 (dist/ui.html) 与 MCP Server (dist/mcp-server.mjs)
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(__dirname, '..');
const DIST_DIR = join(MCP_ROOT, 'dist');
const PLACEHOLDER = '<!-- __LMP_APP_SCRIPT__ -->';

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
  // 防止脚本字面量出现 </script> 提前闭合 HTML 标签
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
    entrypoints: [join(MCP_ROOT, 'src', 'mcp-server.ts'), join(MCP_ROOT, 'src', 'tasks.ts')],
    outdir: DIST_DIR,
    naming: '[name].mjs',
    target: 'node',
    format: 'esm',
  });

  if (!serverBuild.success) {
    console.error('打包 MCP Server 失败:', serverBuild.logs);
    process.exit(1);
  }

  const serverBytes = serverBuild.outputs[0].size;
  console.log(
    `构建成功: dist/ui.html (${(uiBytes / 1024).toFixed(2)} KB), dist/mcp-server.mjs (${(serverBytes / 1024).toFixed(2)} KB)`
  );
}

main().catch((err) => {
  console.error('构建异常:', err);
  process.exit(1);
});
