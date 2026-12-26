/**
 * 构建反重力 Obsidian 预览 (Local Obsidian Preview) MCP App：
 * 1. 内联 src/ui/styles.css 到 template.html 的 <!-- __LMP_APP_CSS__ -->
 * 2. 打包 src/ui/app.ts 为单段 ESM 脚本并内联到 <!-- __LMP_APP_SCRIPT__ --> 输出 dist/ui.html
 * 3. 打包 src/mcp-server.ts 为 Node.js ESM 模块输出 dist/mcp-server.mjs
 * 4. 复制离线渲染库（mermaid、katex 含 fonts、highlight.js 亮暗主题）到 dist/vendor/
 */

import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(__dirname, '..');
const DIST_DIR = join(MCP_ROOT, 'dist');
const VENDOR_DIR = join(DIST_DIR, 'vendor');
const NODE_MODULES = join(MCP_ROOT, 'node_modules');

const CSS_PLACEHOLDER = '<!-- __LMP_APP_CSS__ -->';
const SCRIPT_PLACEHOLDER = '<!-- __LMP_APP_SCRIPT__ -->';

const TARGET_UI_MAX_BYTES = 2 * 1024 * 1024;
const HARD_UI_MAX_BYTES = 10 * 1024 * 1024;

interface VendorCopyTask {
  label: string;
  src: string;
  dest: string;
  optional?: boolean;
}

/**
 * 构建离线 vendor 资源复制清单
 */
function getVendorTasks(): VendorCopyTask[] {
  return [
    // Mermaid：采用单文件 IIFE/UMD 包挂载 window.mermaid，避免 chunk 相对路径加载失败
    {
      label: 'mermaid.min.js',
      src: join(NODE_MODULES, 'mermaid', 'dist', 'mermaid.min.js'),
      dest: join(VENDOR_DIR, 'mermaid', 'mermaid.min.js'),
    },
    // KaTeX 核心脚本、样式与全部字体（保持 katex.min.css 内相对路径 fonts/... 原样可用）
    {
      label: 'katex.min.css',
      src: join(NODE_MODULES, 'katex', 'dist', 'katex.min.css'),
      dest: join(VENDOR_DIR, 'katex', 'katex.min.css'),
    },
    {
      label: 'katex.min.js',
      src: join(NODE_MODULES, 'katex', 'dist', 'katex.min.js'),
      dest: join(VENDOR_DIR, 'katex', 'katex.min.js'),
    },
    {
      label: 'katex auto-render.min.js',
      src: join(NODE_MODULES, 'katex', 'dist', 'contrib', 'auto-render.min.js'),
      dest: join(VENDOR_DIR, 'katex', 'auto-render.min.js'),
      optional: true,
    },
    {
      label: 'katex fonts/',
      src: join(NODE_MODULES, 'katex', 'dist', 'fonts'),
      dest: join(VENDOR_DIR, 'katex', 'fonts'),
    },
    // highlight.js 亮/暗双主题样式
    {
      label: 'hljs github.min.css',
      src: join(NODE_MODULES, 'highlight.js', 'styles', 'github.min.css'),
      dest: join(VENDOR_DIR, 'hljs', 'github.min.css'),
    },
    {
      label: 'hljs github-dark.min.css',
      src: join(NODE_MODULES, 'highlight.js', 'styles', 'github-dark.min.css'),
      dest: join(VENDOR_DIR, 'hljs', 'github-dark.min.css'),
    },
  ];
}

function copyVendorAssets(): number {
  let copiedCount = 0;
  for (const task of getVendorTasks()) {
    if (!existsSync(task.src)) {
      if (task.optional) {
        console.error(`[跳过可选资源] 未找到 ${task.label}: ${task.src}`);
        continue;
      }
      throw new Error(`缺少必需的离线 vendor 资源 (${task.label}): ${task.src}`);
    }
    const isDir = statSync(task.src).isDirectory();
    mkdirSync(isDir ? task.dest : dirname(task.dest), { recursive: true });
    cpSync(task.src, task.dest, { recursive: true, force: true });
    copiedCount += 1;
  }
  return copiedCount;
}

function ensureEntryExists(label: string, path: string): boolean {
  if (!existsSync(path)) {
    console.error(`[缺少入口] ${label}: ${path}`);
    return false;
  }
  return true;
}

async function buildUi(): Promise<number> {
  const templatePath = join(MCP_ROOT, 'src', 'ui', 'template.html');
  const stylesPath = join(MCP_ROOT, 'src', 'ui', 'styles.css');
  const entryPath = join(MCP_ROOT, 'src', 'ui', 'app.ts');

  const uiBuild = await Bun.build({
    entrypoints: [entryPath],
    target: 'browser',
    format: 'esm',
    minify: true,
  });

  if (!uiBuild.success) {
    console.error('打包 UI 脚本失败:', uiBuild.logs);
    process.exit(1);
  }

  const bundleText = await uiBuild.outputs[0].text();
  // 防止脚本字面量包含 </script> 提前闭合 HTML 标签
  const safeBundleText = bundleText.replace(/<\/script>/gi, '<\\/script>');

  let html = readFileSync(templatePath, 'utf-8');
  if (!html.includes(SCRIPT_PLACEHOLDER)) {
    throw new Error(`template.html 缺少脚本占位符: ${SCRIPT_PLACEHOLDER}`);
  }

  // 若存在样式占位符，内联 styles.css（并防止 </style> 提前闭合）
  if (html.includes(CSS_PLACEHOLDER)) {
    if (!existsSync(stylesPath)) {
      throw new Error(`template.html 包含 ${CSS_PLACEHOLDER}，但未找到 ${stylesPath}`);
    }
    const safeCss = readFileSync(stylesPath, 'utf-8').replace(/<\/style>/gi, '<\\/style>');
    html = html.replace(CSS_PLACEHOLDER, () => `<style>\n${safeCss}\n</style>`);
  }

  html = html.replace(SCRIPT_PLACEHOLDER, () => `<script type="module">\n${safeBundleText}\n</script>`);

  const uiOutPath = join(DIST_DIR, 'ui.html');
  writeFileSync(uiOutPath, html, 'utf-8');

  const uiBytes = Buffer.byteLength(html, 'utf-8');
  if (uiBytes >= HARD_UI_MAX_BYTES) {
    throw new Error(
      `dist/ui.html 体积 (${(uiBytes / 1024 / 1024).toFixed(2)} MiB) 超过 MCP App 10 MiB 硬上限`
    );
  }
  if (uiBytes >= TARGET_UI_MAX_BYTES) {
    throw new Error(
      `dist/ui.html 体积 (${(uiBytes / 1024 / 1024).toFixed(2)} MiB) 超过 2 MiB 轻量化目标上限，请确认重型库已走 /__vendor__/ 离线加载`
    );
  }

  return uiBytes;
}

async function buildSourceViewerVendor(): Promise<number> {
  const entryPath = join(MCP_ROOT, 'src', 'ui', 'source-viewer.ts');
  const cm6Dir = join(VENDOR_DIR, 'cm6');
  mkdirSync(cm6Dir, { recursive: true });

  const svBuild = await Bun.build({
    entrypoints: [entryPath],
    target: 'browser',
    format: 'iife',
    minify: true,
  });

  if (!svBuild.success) {
    console.error('打包 CodeMirror 6 源码查看器失败:', svBuild.logs);
    process.exit(1);
  }

  const outPath = join(cm6Dir, 'source-viewer.js');
  const bundleText = await svBuild.outputs[0].text();
  writeFileSync(outPath, bundleText, 'utf-8');
  return Buffer.byteLength(bundleText, 'utf-8');
}

async function buildServer(): Promise<number> {
  const serverEntry = join(MCP_ROOT, 'src', 'mcp-server.ts');
  const serverBuild = await Bun.build({
    entrypoints: [serverEntry],
    outdir: DIST_DIR,
    naming: 'mcp-server.mjs',
    target: 'node',
    format: 'esm',
  });

  if (!serverBuild.success) {
    console.error('打包 MCP Server 失败:', serverBuild.logs);
    process.exit(1);
  }

  return serverBuild.outputs[0].size;
}

async function main(): Promise<void> {
  mkdirSync(DIST_DIR, { recursive: true });
  mkdirSync(VENDOR_DIR, { recursive: true });

  const vendorCount = copyVendorAssets();
  const hasTemplate = ensureEntryExists('UI 模板', join(MCP_ROOT, 'src', 'ui', 'template.html'));
  const hasUiEntry = ensureEntryExists('UI 入口', join(MCP_ROOT, 'src', 'ui', 'app.ts'));
  const hasServerEntry = ensureEntryExists('MCP Server 入口', join(MCP_ROOT, 'src', 'mcp-server.ts'));

  if (!hasTemplate || !hasUiEntry || !hasServerEntry) {
    console.error(
      `已先同步 ${vendorCount} 项离线 vendor 资源到 dist/vendor/；请补齐上述缺失入口后再执行 bun run build。`
    );
    process.exit(1);
  }

  const [uiBytes, cm6Bytes, serverBytes] = await Promise.all([
    buildUi(),
    buildSourceViewerVendor(),
    buildServer(),
  ]);
  console.error(
    `构建成功: dist/ui.html (${(uiBytes / 1024).toFixed(2)} KB), dist/vendor/cm6/source-viewer.js (${(cm6Bytes / 1024).toFixed(2)} KB), dist/mcp-server.mjs (${(serverBytes / 1024).toFixed(2)} KB), vendor ${vendorCount} 项`
  );
}

main().catch((err) => {
  console.error('构建异常:', err);
  process.exit(1);
});
