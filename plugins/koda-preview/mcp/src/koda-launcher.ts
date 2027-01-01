/**
 * Flova Koda 桌面端应用唤起与 Finder 定位工具
 * 安全准则：严禁修改 Flova 私有 SQLite 或桌面通知 JSON 文件
 */

import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import type { KodaLaunchResult, KodaProjectSummary } from './types.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_FLOVA_APP_PATH = '/Applications/Flova.app';

/** 获取本地 Flova Koda 应用路径 */
export function getFlovaAppPath(): string {
  return process.env.FLOVA_APP_PATH?.trim() || DEFAULT_FLOVA_APP_PATH;
}

/** 在 Flova Koda 桌面端中打开工程（若桌面端忽略路径参数，也会将其窗口拉至前台） */
export async function openProjectInKoda(project: KodaProjectSummary): Promise<KodaLaunchResult> {
  if (!existsSync(project.rootPath) || !statSync(project.rootPath).isDirectory()) {
    return {
      ok: false,
      action: 'koda',
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `工程目录不存在：${project.rootPath}`,
      error: 'PROJECT_DIR_MISSING',
    };
  }

  if (process.platform !== 'darwin') {
    return {
      ok: false,
      action: 'koda',
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: '当前平台暂不支持自动唤起 Flova Koda 桌面端',
      error: 'UNSUPPORTED_PLATFORM',
    };
  }

  const appPath = getFlovaAppPath();
  if (!existsSync(appPath)) {
    return {
      ok: false,
      action: 'koda',
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `未找到 Flova Koda 应用：${appPath}`,
      error: 'APP_NOT_FOUND',
    };
  }

  try {
    await execFileAsync('open', ['-a', appPath, project.rootPath], { timeout: 10_000 });
    return {
      ok: true,
      action: 'koda',
      launched: true,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `已唤起 Flova Koda（请在应用内打开「${project.displayName}」）`,
    };
  } catch {
    // 兜底：不传工程路径直接启动并激活 Flova Koda
    try {
      await execFileAsync('open', ['-a', appPath], { timeout: 10_000 });
      return {
        ok: true,
        action: 'koda',
        launched: true,
        fallbackUsed: true,
        projectPath: project.rootPath,
        displayName: project.displayName,
        message: `已唤起 Flova Koda（请在工程列表中选择「${project.displayName}」）`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        action: 'koda',
        launched: false,
        projectPath: project.rootPath,
        displayName: project.displayName,
        message: `唤起 Flova Koda 失败：${msg}`,
        error: msg,
      };
    }
  }
}

/** 在 Finder 中打开并定位工程目录 */
export async function revealProjectInFinder(project: KodaProjectSummary): Promise<KodaLaunchResult> {
  if (!existsSync(project.rootPath)) {
    return {
      ok: false,
      action: 'finder',
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `工程目录不存在：${project.rootPath}`,
      error: 'PROJECT_DIR_MISSING',
    };
  }

  if (process.platform !== 'darwin') {
    return {
      ok: false,
      action: 'finder',
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: '当前平台暂不支持自动打开 Finder',
      error: 'UNSUPPORTED_PLATFORM',
    };
  }

  try {
    await execFileAsync('open', [project.rootPath], { timeout: 10_000 });
    return {
      ok: true,
      action: 'finder',
      launched: true,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `已在 Finder 打开工程目录：${project.displayName}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      action: 'finder',
      launched: false,
      projectPath: project.rootPath,
      displayName: project.displayName,
      message: `打开 Finder 失败：${msg}`,
      error: msg,
    };
  }
}
