/**
 * Antigravity 插件合集（Monorepo）统一维护脚本
 * - 自动扫描 plugins/<name>/plugin.json 发现所有子插件
 * - 支持子命令：
 *   bun run scripts/monorepo-cli.ts build
 *   bun run scripts/monorepo-cli.ts test
 *   bun run scripts/monorepo-cli.ts validate
 *   bun run scripts/monorepo-cli.ts pack-marketplace --tag catalog-v1.0.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const PLUGINS_DIR = join(REPO_ROOT, 'plugins');
const RELEASE_DIR = join(REPO_ROOT, 'release-artifacts');
const MARKETPLACE_PATH = join(REPO_ROOT, 'marketplace.json');
const REPO_SLUG = 'hangox/antigravity-plugins';

interface PluginManifest {
  name: string;
  displayName?: string;
  version: string;
  description?: string;
}

interface DiscoveredPlugin {
  dirName: string;
  dirPath: string;
  manifest: PluginManifest;
}

/** 自动扫描 plugins/ 下的全部合法插件 */
function discoverPlugins(): DiscoveredPlugin[] {
  if (!existsSync(PLUGINS_DIR)) {
    return [];
  }
  const entries = readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name));

  const found: DiscoveredPlugin[] = [];
  for (const entry of entries) {
    const dirPath = join(PLUGINS_DIR, entry.name);
    const manifestPath = join(dirPath, 'plugin.json');
    if (!existsSync(manifestPath)) continue;
    const raw = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Partial<PluginManifest>;
    if (!raw.name || !raw.version) {
      throw new Error(`插件清单缺少 name 或 version: ${manifestPath}`);
    }
    found.push({
      dirName: entry.name,
      dirPath,
      manifest: {
        name: raw.name,
        displayName: raw.displayName,
        version: raw.version,
        description: raw.description,
      },
    });
  }
  return found;
}

/** 构造去除代理环境变量的子进程环境（避免本地 127.0.0.1 测试请求被代理拦截） */
function buildCleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ]) {
    delete env[key];
  }
  return env;
}

/** 解析命令行 --tag 参数 */
function parseTagArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tag' && i + 1 < argv.length && argv[i + 1].trim()) {
      return argv[i + 1].trim();
    }
    if (arg.startsWith('--tag=')) {
      const val = arg.slice('--tag='.length).trim();
      if (val) return val;
    }
  }
  return 'catalog-v1.0.0';
}

function runBuildAll(plugins: DiscoveredPlugin[]): void {
  for (const plugin of plugins) {
    const mcpDir = join(plugin.dirPath, 'mcp');
    const pkgPath = join(mcpDir, 'package.json');
    if (!existsSync(pkgPath)) {
      console.log(`↷ 跳过构建（无 mcp/package.json）: ${plugin.dirName}`);
      continue;
    }
    console.log(`\n==> 构建 ${plugin.manifest.displayName || plugin.manifest.name} (${plugin.dirName})`);
    if (!existsSync(join(mcpDir, 'node_modules'))) {
      execFileSync('bun', ['install', '--frozen-lockfile'], { cwd: mcpDir, stdio: 'inherit' });
    }
    execFileSync('bun', ['run', 'build'], { cwd: mcpDir, stdio: 'inherit' });
  }
}

function runTestAll(plugins: DiscoveredPlugin[]): void {
  const cleanEnv = buildCleanEnv();
  for (const plugin of plugins) {
    const mcpDir = join(plugin.dirPath, 'mcp');
    const pkgPath = join(mcpDir, 'package.json');
    if (!existsSync(pkgPath)) {
      console.log(`↷ 跳过测试（无 mcp/package.json）: ${plugin.dirName}`);
      continue;
    }
    console.log(`\n==> 测试 ${plugin.manifest.displayName || plugin.manifest.name} (${plugin.dirName})`);
    if (!existsSync(join(mcpDir, 'node_modules'))) {
      execFileSync('bun', ['install', '--frozen-lockfile'], { cwd: mcpDir, stdio: 'inherit' });
    }
    execFileSync('bun', ['test'], { cwd: mcpDir, env: cleanEnv, stdio: 'inherit' });
  }

  const sharedDir = join(REPO_ROOT, 'shared');
  if (existsSync(sharedDir)) {
    console.log('\n==> 测试 仓库共享守护与全插件孤儿回归 (shared)');
    execFileSync('bun', ['test', sharedDir], { cwd: REPO_ROOT, env: cleanEnv, stdio: 'inherit' });
  }
}

function runValidateAll(plugins: DiscoveredPlugin[]): void {
  for (const plugin of plugins) {
    console.log(`\n==> 校验 ${plugin.manifest.displayName || plugin.manifest.name} (${plugin.dirName})`);
    execFileSync('agy', ['plugin', 'validate', '--strict', plugin.dirPath], { stdio: 'inherit' });
  }
}

function runPackMarketplace(plugins: DiscoveredPlugin[], tag: string): void {
  mkdirSync(RELEASE_DIR, { recursive: true });
  const catalogPlugins: Array<{
    name: string;
    version: string;
    description: string;
    source: { url: string; sha256: string };
  }> = [];

  for (const plugin of plugins) {
    const zipName = `${plugin.manifest.name}-${plugin.manifest.version}.zip`;
    const zipPath = join(RELEASE_DIR, zipName);
    if (existsSync(zipPath)) {
      execFileSync('trash', [zipPath], { stdio: 'ignore' });
    }

    execFileSync(
      'zip',
      [
        '-rq',
        zipPath,
        '.',
        '-x',
        'mcp/node_modules/*',
        '.git/*',
        '.DS_Store',
        '*/.DS_Store',
        '*.log',
      ],
      { cwd: plugin.dirPath, stdio: 'inherit' }
    );

    const zipBytes = readFileSync(zipPath);
    const sha256 = createHash('sha256').update(zipBytes).digest('hex');
    const url = `https://github.com/${REPO_SLUG}/releases/download/${tag}/${zipName}`;

    catalogPlugins.push({
      name: plugin.manifest.name,
      version: plugin.manifest.version,
      description: plugin.manifest.description ?? '',
      source: { url, sha256 },
    });

    console.log(`✓ 已打包 ${zipName} (${(zipBytes.byteLength / 1024).toFixed(1)} KB, sha256=${sha256.slice(0, 12)}…)`);
  }

  const marketplace = {
    name: 'hangox-antigravity-plugins',
    owner: {
      name: 'Hango Liang',
      url: 'https://github.com/hangox',
    },
    plugins: catalogPlugins,
  };

  writeFileSync(MARKETPLACE_PATH, `${JSON.stringify(marketplace, null, 2)}\n`, 'utf-8');
  console.log(`\n已生成 ${MARKETPLACE_PATH}（tag=${tag}, 共 ${catalogPlugins.length} 个插件）`);
}

function main(): void {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? '';
  const plugins = discoverPlugins();
  if (plugins.length === 0) {
    console.error('未在 plugins/ 目录下发现任何有效插件');
    process.exit(1);
  }

  switch (cmd) {
    case 'build':
      runBuildAll(plugins);
      break;
    case 'test':
      runTestAll(plugins);
      break;
    case 'validate':
      runValidateAll(plugins);
      break;
    case 'pack-marketplace':
      runPackMarketplace(plugins, parseTagArg(args.slice(1)));
      break;
    default:
      console.error('用法: bun run scripts/monorepo-cli.ts <build|test|validate|pack-marketplace [--tag TAG]>');
      process.exit(1);
  }
}

main();
