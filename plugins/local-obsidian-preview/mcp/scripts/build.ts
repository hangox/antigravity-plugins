/**
 * 构建反重力 Obsidian 预览 (Local Obsidian Preview) MCP App：
 * 1. 打包 src/ui/app.ts 与压缩 src/ui/styles.css 到 dist/vendor/app/app.<hash>.{js,css}（immutable 长期缓存）
 * 2. 将 template.html 精简为超轻量壳 dist/ui.html，通过 __LMP_ASSET_ORIGIN__/__vendor__/app/... 按需引用
 * 3. 打包 src/ui/hljs-bundle.ts 到 dist/vendor/hljs/hljs-bundle.js（仅含代码块时动态加载）
 * 4. 打包 src/ui/source-viewer.ts 到 dist/vendor/cm6/source-viewer.js
 * 5. 打包 src/mcp-server.ts 与 src/tasks.ts 为 Node.js ESM 模块输出 dist/*.mjs
 * 6. 复制离线渲染库（mermaid、katex 含 fonts、highlight.js 亮暗主题）到 dist/vendor/
 */

import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(__dirname, '..');
const DIST_DIR = join(MCP_ROOT, 'dist');
const VENDOR_DIR = join(DIST_DIR, 'vendor');
const NODE_MODULES = join(MCP_ROOT, 'node_modules');

const CSS_PLACEHOLDER = '<!-- __LMP_APP_CSS__ -->';
const SCRIPT_PLACEHOLDER = '<!-- __LMP_APP_SCRIPT__ -->';
const ASSET_ORIGIN_PLACEHOLDER = '__LMP_ASSET_ORIGIN__';

const TARGET_SHELL_MAX_BYTES = 36 * 1024;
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

function shortHash(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 10);
}

/**
 * 压缩 CSS（优先使用 Bun.build；失败或为空时回退安全去注释与折行压缩）
 */
async function minifyStylesCss(stylesPath: string): Promise<string> {
  const rawCss = readFileSync(stylesPath, 'utf-8');
  try {
    const cssBuild = await Bun.build({
      entrypoints: [stylesPath],
      minify: true,
    });
    if (cssBuild.success && cssBuild.outputs.length > 0) {
      const text = (await cssBuild.outputs[0].text()).trim();
      if (text.length > 0) {
        return text;
      }
    }
  } catch {
    // 回退至轻量正则压缩
  }
  return rawCss
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\r?\n\s*/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function cleanStaleAppAssets(appVendorDir: string, keepFiles: Set<string>): void {
  if (!existsSync(appVendorDir)) return;
  for (const name of readdirSync(appVendorDir)) {
    if (/^app\.[a-f0-9]+\.(js|css)$/i.test(name) && !keepFiles.has(name)) {
      try {
        unlinkSync(join(appVendorDir, name));
      } catch {
        // 忽略清理失败
      }
    }
  }
}

function stripHtmlCommentsAndBlankLines(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[ \t]+$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

async function buildUi(): Promise<{
  shellBytes: number;
  cssBytes: number;
  jsBytes: number;
  cssFile: string;
  jsFile: string;
}> {
  const templatePath = join(MCP_ROOT, 'src', 'ui', 'template.html');
  const stylesPath = join(MCP_ROOT, 'src', 'ui', 'styles.css');
  const entryPath = join(MCP_ROOT, 'src', 'ui', 'app.ts');
  const appVendorDir = join(VENDOR_DIR, 'app');
  mkdirSync(appVendorDir, { recursive: true });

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
  const jsHash = shortHash(bundleText);
  const jsFile = `app.${jsHash}.js`;
  const jsOutPath = join(appVendorDir, jsFile);
  writeFileSync(jsOutPath, bundleText, 'utf-8');
  const jsBytes = Buffer.byteLength(bundleText, 'utf-8');

  if (!existsSync(stylesPath)) {
    throw new Error(`未找到样式文件: ${stylesPath}`);
  }
  const minifiedCss = await minifyStylesCss(stylesPath);
  const cssHash = shortHash(minifiedCss);
  const cssFile = `app.${cssHash}.css`;
  const cssOutPath = join(appVendorDir, cssFile);
  writeFileSync(cssOutPath, minifiedCss, 'utf-8');
  const cssBytes = Buffer.byteLength(minifiedCss, 'utf-8');

  cleanStaleAppAssets(appVendorDir, new Set([jsFile, cssFile]));

  let html = readFileSync(templatePath, 'utf-8');
  if (!html.includes(SCRIPT_PLACEHOLDER)) {
    throw new Error(`template.html 缺少脚本占位符: ${SCRIPT_PLACEHOLDER}`);
  }
  if (!html.includes(CSS_PLACEHOLDER)) {
    throw new Error(`template.html 缺少样式占位符: ${CSS_PLACEHOLDER}`);
  }

  html = html.replace(
    CSS_PLACEHOLDER,
    () => `<link rel="stylesheet" href="${ASSET_ORIGIN_PLACEHOLDER}/__vendor__/app/${cssFile}" />`
  );
  html = html.replace(
    SCRIPT_PLACEHOLDER,
    () => `<script type="module" src="${ASSET_ORIGIN_PLACEHOLDER}/__vendor__/app/${jsFile}"></script>`
  );
  html = stripHtmlCommentsAndBlankLines(html);

  const uiOutPath = join(DIST_DIR, 'ui.html');
  writeFileSync(uiOutPath, html, 'utf-8');

  const shellBytes = Buffer.byteLength(html, 'utf-8');
  if (shellBytes >= HARD_UI_MAX_BYTES) {
    throw new Error(
      `dist/ui.html 体积 (${(shellBytes / 1024 / 1024).toFixed(2)} MiB) 超过 MCP App 10 MiB 硬上限`
    );
  }
  if (shellBytes >= TARGET_UI_MAX_BYTES) {
    throw new Error(
      `dist/ui.html 体积 (${(shellBytes / 1024 / 1024).toFixed(2)} MiB) 超过 2 MiB 轻量化目标上限`
    );
  }
  if (shellBytes >= TARGET_SHELL_MAX_BYTES) {
    throw new Error(
      `dist/ui.html 壳体积 (${(shellBytes / 1024).toFixed(2)} KB) 超过 36 KB 壳化目标上限`
    );
  }

  return { shellBytes, cssBytes, jsBytes, cssFile, jsFile };
}

async function buildHljsVendor(): Promise<number> {
  const entryPath = join(MCP_ROOT, 'src', 'ui', 'hljs-bundle.ts');
  const hljsDir = join(VENDOR_DIR, 'hljs');
  mkdirSync(hljsDir, { recursive: true });

  const hljsBuild = await Bun.build({
    entrypoints: [entryPath],
    target: 'browser',
    format: 'iife',
    minify: true,
  });

  if (!hljsBuild.success) {
    console.error('打包 highlight.js 离线高亮包失败:', hljsBuild.logs);
    process.exit(1);
  }

  const outPath = join(hljsDir, 'hljs-bundle.js');
  const bundleText = await hljsBuild.outputs[0].text();
  writeFileSync(outPath, bundleText, 'utf-8');
  return Buffer.byteLength(bundleText, 'utf-8');
}

async function buildBeautifulMermaidVendor(): Promise<number> {
  const entryPath = join(MCP_ROOT, 'src', 'ui', 'beautiful-mermaid-bundle.ts');
  const mmdDir = join(VENDOR_DIR, 'mermaid');
  mkdirSync(mmdDir, { recursive: true });

  const bmBuild = await Bun.build({
    entrypoints: [entryPath],
    target: 'browser',
    format: 'iife',
    minify: true,
  });

  if (!bmBuild.success) {
    console.error('打包 beautiful-mermaid 离线包失败:', bmBuild.logs);
    process.exit(1);
  }

  const outPath = join(mmdDir, 'beautiful-mermaid.js');
  const rawBundleText = await bmBuild.outputs[0].text();
  // elk.bundled.js 内置 browserify 壳引用了全局 __require，在 IIFE 顶部安全置空以兼容纯浏览器运行
  const bundleText = `var __require=typeof __require==="function"?__require:undefined;\n${rawBundleText}`;
  writeFileSync(outPath, bundleText, 'utf-8');
  return Buffer.byteLength(bundleText, 'utf-8');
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
    entrypoints: [serverEntry, join(MCP_ROOT, 'src', 'tasks.ts')],
    outdir: DIST_DIR,
    naming: '[name].mjs',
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

  const [uiInfo, hljsBytes, bmBytes, cm6Bytes, serverBytes] = await Promise.all([
    buildUi(),
    buildHljsVendor(),
    buildBeautifulMermaidVendor(),
    buildSourceViewerVendor(),
    buildServer(),
  ]);
  console.error(
    `构建成功: dist/ui.html (${(uiInfo.shellBytes / 1024).toFixed(2)} KB), ` +
      `app/${uiInfo.cssFile} (${(uiInfo.cssBytes / 1024).toFixed(2)} KB), ` +
      `app/${uiInfo.jsFile} (${(uiInfo.jsBytes / 1024).toFixed(2)} KB), ` +
      `hljs-bundle.js (${(hljsBytes / 1024).toFixed(2)} KB), ` +
      `beautiful-mermaid.js (${(bmBytes / 1024).toFixed(2)} KB), ` +
      `source-viewer.js (${(cm6Bytes / 1024).toFixed(2)} KB), ` +
      `mcp-server.mjs (${(serverBytes / 1024).toFixed(2)} KB), vendor ${vendorCount} 项`
  );
}

main().catch((err) => {
  console.error('构建异常:', err);
  process.exit(1);
});
