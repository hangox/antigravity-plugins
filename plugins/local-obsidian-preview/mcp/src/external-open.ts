/**
 * 外部打开工具模块
 * - 支持在 Obsidian 中打开（obsidian://open?...）、在访达中显示（open -R）、用默认应用打开、安全打开外部 URL
 * - 全程使用 execFile，严禁通过 shell 拼接命令
 * - 严禁向 stdout 输出日志，统一使用 console.error（stderr）
 */

import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { OpenExternalInput, OpenExternalResult } from './types';
import {
  buildObsidianUri,
  detectVaultRoot,
  isPathAllowed,
  resolveInputPath,
} from './vault-scanner';

const execFileAsync = promisify(execFile);

const ALLOWED_URL_PROTOCOLS = new Set<string>(['http:', 'https:', 'mailto:', 'obsidian:']);

/** 校验外部 URL 是否安全 */
export function validateSafeExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('外部 URL 不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的外部 URL：${trimmed}`);
  }
  if (!ALLOWED_URL_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    throw new Error(`安全限制：不支持打开协议 ${parsed.protocol}`);
  }
  return parsed.toString();
}

/** 校验本地目标路径是否安全且存在 */
function validateLocalPath(rawPath: string): string {
  const absPath = resolveInputPath(rawPath);
  if (!absPath) {
    throw new Error('目标路径必须是合法的本地绝对路径或 file:// URI');
  }
  if (!isPathAllowed(absPath)) {
    throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
  }
  if (!existsSync(absPath)) {
    throw new Error(`文件不存在：${absPath}`);
  }
  return absPath;
}

/** 使用系统命令行打开 URL 或 URI */
async function openUriWithSystem(uri: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('open', [uri], { timeout: 5000 });
    return;
  }
  if (process.platform === 'linux') {
    await execFileAsync('xdg-open', [uri], { timeout: 5000 });
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'start', '', uri], { timeout: 5000 });
    return;
  }
  throw new Error(`暂不支持在当前平台 (${process.platform}) 打开外部链接`);
}

/** 在访达/文件管理器中定位显示指定文件 */
async function revealInFileManager(absPath: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execFileAsync('open', ['-R', absPath], { timeout: 5000 });
    return;
  }
  if (process.platform === 'linux') {
    const targetDir = statSync(absPath).isDirectory() ? absPath : dirname(absPath);
    await execFileAsync('xdg-open', [targetDir], { timeout: 5000 });
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('explorer', [`/select,${absPath}`], { timeout: 5000 });
    return;
  }
  throw new Error(`暂不支持在当前平台 (${process.platform}) 在文件管理器中显示`);
}

/** 执行外部打开动作 */
export async function performExternalOpen(
  input: OpenExternalInput,
  knownRoots: string[] = []
): Promise<OpenExternalResult> {
  switch (input.action) {
    case 'obsidian': {
      let targetUri = '';
      if (input.url && input.url.trim().toLowerCase().startsWith('obsidian://')) {
        targetUri = validateSafeExternalUrl(input.url);
      } else if (input.filePath && input.filePath.trim()) {
        const absFile = validateLocalPath(input.filePath);
        const vaultRoot = input.vaultRoot?.trim()
          ? resolveInputPath(input.vaultRoot) ?? detectVaultRoot(absFile, knownRoots).vaultRoot
          : detectVaultRoot(absFile, knownRoots).vaultRoot;
        targetUri = buildObsidianUri(vaultRoot, absFile);
      } else {
        throw new Error('在 Obsidian 中打开时必须提供 filePath 或 obsidian:// url');
      }
      await openUriWithSystem(targetUri);
      console.error(`[local-obsidian-preview] 已调用 Obsidian 打开: ${targetUri}`);
      return { ok: true, message: `已在 Obsidian 中打开` };
    }

    case 'finder': {
      if (!input.filePath?.trim()) {
        throw new Error('在访达中显示时必须提供 filePath');
      }
      const absFile = validateLocalPath(input.filePath);
      await revealInFileManager(absFile);
      console.error(`[local-obsidian-preview] 已在访达中显示: ${absFile}`);
      return { ok: true, message: `已在访达中显示：${absFile}` };
    }

    case 'default': {
      if (!input.filePath?.trim()) {
        throw new Error('用默认应用打开时必须提供 filePath');
      }
      const absFile = validateLocalPath(input.filePath);
      await openUriWithSystem(absFile);
      console.error(`[local-obsidian-preview] 已用默认应用打开: ${absFile}`);
      return { ok: true, message: `已用默认应用打开：${absFile}` };
    }

    case 'url': {
      if (!input.url?.trim()) {
        throw new Error('打开链接时必须提供 url');
      }
      const safeUrl = validateSafeExternalUrl(input.url);
      await openUriWithSystem(safeUrl);
      console.error(`[local-obsidian-preview] 已打开外部链接: ${safeUrl}`);
      return { ok: true, message: `已打开链接：${safeUrl}` };
    }

    default:
      throw new Error(`不支持的外部打开动作：${String(input.action)}`);
  }
}
