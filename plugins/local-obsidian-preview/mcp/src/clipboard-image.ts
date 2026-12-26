/**
 * 原生系统图片剪贴板写入模块
 * - 支持从 base64 Data URL 或本地光栅图片路径写入系统剪贴板
 * - 严禁向 stdout 输出日志，统一使用 console.error（stderr）
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { CopyImageInput } from './types';
import { isPathAllowed, resolveInputPath } from './vault-scanner';

const execFileAsync = promisify(execFile);

export const MAX_CLIPBOARD_IMAGE_BYTES = 20 * 1024 * 1024;

export const COPYABLE_RASTER_IMAGE_EXTS = new Set<string>([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.bmp',
  '.tif',
  '.tiff',
  '.ico',
]);

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
};

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.ico': 'image/x-icon',
};

/** 通过文件头魔数检测常见光栅图片 MIME 类型 */
function detectRasterMimeType(buf: Buffer): string | null {
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.byteLength >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.byteLength >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  if (
    buf.byteLength >= 4 &&
    ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))
  ) {
    return 'image/tiff';
  }
  if (buf.byteLength >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return 'image/x-icon';
  }
  return null;
}

/** 校验并解码 Base64 或 data:image/...;base64,... 字符串 */
export function parseBase64ImageInput(
  input: string,
  fallbackMimeType = 'image/png'
): { buffer: Buffer; mimeType: string } {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('图片 Base64 数据不能为空');
  }
  const trimmed = input.trim();
  let declaredMime = fallbackMimeType.trim().toLowerCase() || 'image/png';
  let base64Body = trimmed;

  if (/^data:/i.test(trimmed)) {
    const commaIdx = trimmed.indexOf(',');
    if (commaIdx < 0) {
      throw new Error('无效的 data URL 图片格式');
    }
    const parts = trimmed
      .slice(5, commaIdx)
      .split(';')
      .map((s) => s.trim().toLowerCase());
    const mimePart = parts[0] || '';
    if (!mimePart.startsWith('image/')) {
      throw new Error(`不支持的 data URL 类型：${mimePart || '未知'}`);
    }
    if (mimePart === 'image/svg+xml') {
      throw new Error('SVG 矢量图需先由前端栅格化为 PNG 后再写入系统剪贴板');
    }
    if (!parts.includes('base64')) {
      throw new Error('仅支持 base64 编码的 data:image URL');
    }
    declaredMime = mimePart;
    base64Body = trimmed.slice(commaIdx + 1);
  } else if (declaredMime === 'image/svg+xml') {
    throw new Error('SVG 矢量图需先由前端栅格化为 PNG 后再写入系统剪贴板');
  }

  const normalizedB64 = base64Body.replace(/\s+/g, '');
  if (!normalizedB64 || normalizedB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalizedB64)) {
    throw new Error('图片 Base64 编码格式非法');
  }

  const estimatedBytes = Math.floor((normalizedB64.length * 3) / 4);
  if (estimatedBytes > MAX_CLIPBOARD_IMAGE_BYTES + 4) {
    throw new Error(`图片大小超过 ${Math.round(MAX_CLIPBOARD_IMAGE_BYTES / (1024 * 1024))} MiB 上限`);
  }

  const buffer = Buffer.from(normalizedB64, 'base64');
  if (buffer.byteLength === 0) {
    throw new Error('解码后的图片数据为空');
  }
  if (buffer.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new Error(`图片大小超过 ${Math.round(MAX_CLIPBOARD_IMAGE_BYTES / (1024 * 1024))} MiB 上限`);
  }

  const detected = detectRasterMimeType(buffer);
  const mimeType = detected || declaredMime;
  if (!mimeType.startsWith('image/') || mimeType === 'image/svg+xml') {
    throw new Error('无法识别或不支持的图片格式');
  }
  return { buffer, mimeType };
}

/** 从本地文件路径读取并校验光栅图片 */
export function loadLocalImageBuffer(rawPath: string): { buffer: Buffer; mimeType: string } {
  const absPath = resolveInputPath(rawPath) ?? resolve(rawPath);
  if (!isPathAllowed(absPath)) {
    throw new Error('安全限制：禁止访问系统敏感目录或凭据文件');
  }
  if (!existsSync(absPath)) {
    throw new Error(`图片文件不存在：${absPath}`);
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new Error('目标路径不是普通图片文件');
  }
  const ext = extname(absPath).toLowerCase();
  if (!COPYABLE_RASTER_IMAGE_EXTS.has(ext)) {
    throw new Error(`该文件类型 (${ext || '未知'}) 不支持直接复制为位图，请先转为 PNG`);
  }
  if (st.size <= 0) {
    throw new Error('目标图片文件为空');
  }
  if (st.size > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new Error(`图片大小超过 ${Math.round(MAX_CLIPBOARD_IMAGE_BYTES / (1024 * 1024))} MiB 上限`);
  }
  const buffer = readFileSync(absPath);
  const mimeType = detectRasterMimeType(buffer) || EXT_TO_MIME[ext] || 'image/png';
  return { buffer, mimeType };
}

/** 通过 wl-copy stdin 写入图片 */
async function tryLinuxWlCopy(buffer: Buffer, mimeType: string): Promise<boolean> {
  return new Promise((resolveDone) => {
    const child = spawn('wl-copy', ['--type', mimeType], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略超时清理异常
      }
      resolveDone(false);
    }, 5000);

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolveDone(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolveDone(true);
      } else {
        if (stderr.trim()) {
          console.error('[local-obsidian-preview] wl-copy 失败:', stderr.trim());
        }
        resolveDone(false);
      }
    });
    child.stdin?.end(buffer);
  });
}

const MACOS_COPY_IMAGE_JXA = `
ObjC.import("AppKit");
function run(argv) {
  var filePath = argv[0];
  var isPng = argv[1] === "1";
  var raw = $.NSData.dataWithContentsOfFile(filePath);
  if (!raw || Number(raw.length) === 0) {
    throw new Error("无法读取临时图片文件");
  }
  var img = $.NSImage.alloc.initWithData(raw);
  if (!img || !img.isValid) {
    throw new Error("图片数据无效或格式不受 macOS AppKit 支持");
  }
  var tiff = img.TIFFRepresentation;
  var png = isPng ? raw : null;
  if (!png && tiff && Number(tiff.length) > 0) {
    var rep = $.NSBitmapImageRep.imageRepWithData(tiff);
    if (rep) {
      png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    }
  }
  var types = [];
  if (png && Number(png.length) > 0) types.push($.NSPasteboardTypePNG);
  if (tiff && Number(tiff.length) > 0) types.push($.NSPasteboardTypeTIFF);
  if (types.length === 0) {
    throw new Error("未能生成可写入剪贴板的 PNG/TIFF 数据");
  }
  var pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  pb.declareTypesOwner($(types), $());
  var ok = false;
  if (png && Number(png.length) > 0 && pb.setDataForType(png, $.NSPasteboardTypePNG)) {
    ok = true;
  }
  if (tiff && Number(tiff.length) > 0 && pb.setDataForType(tiff, $.NSPasteboardTypeTIFF)) {
    ok = true;
  }
  if (!ok) {
    throw new Error("写入 macOS 系统剪贴板失败");
  }
  return "ok";
}
`.trim();

/** 将光栅图片二进制写入系统原生剪贴板 */
export async function copyImageBufferToClipboard(
  buffer: Buffer,
  mimeType = 'image/png'
): Promise<void> {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    throw new Error('图片内容为空');
  }
  if (buffer.byteLength > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new Error(`图片大小超过 ${Math.round(MAX_CLIPBOARD_IMAGE_BYTES / (1024 * 1024))} MiB 上限`);
  }

  // 测试隔离钩子，避免自动化测试污染系统剪贴板
  const testOutPath = process.env.LMP_TEST_CLIPBOARD_OUT?.trim();
  if (testOutPath) {
    mkdirSync(dirname(testOutPath), { recursive: true });
    writeFileSync(testOutPath, buffer);
    return;
  }

  const resolvedMime = (detectRasterMimeType(buffer) || mimeType || 'image/png').toLowerCase();
  const ext = MIME_TO_EXT[resolvedMime] ?? '.png';
  const isPng = resolvedMime === 'image/png';
  const tempDir = mkdtempSync(join(tmpdir(), 'lmp-clip-'));
  const tempFilePath = join(tempDir, `image${ext}`);

  try {
    writeFileSync(tempFilePath, buffer);

    if (process.platform === 'darwin') {
      await execFileAsync(
        'osascript',
        ['-l', 'JavaScript', '-e', MACOS_COPY_IMAGE_JXA, '--', tempFilePath, isPng ? '1' : '0'],
        { timeout: 8000 }
      );
      return;
    }

    if (process.platform === 'linux') {
      if (await tryLinuxWlCopy(buffer, isPng ? 'image/png' : resolvedMime)) {
        return;
      }
      await execFileAsync(
        'xclip',
        ['-selection', 'clipboard', '-t', isPng ? 'image/png' : resolvedMime, '-i', tempFilePath],
        { timeout: 5000 }
      );
      return;
    }

    if (process.platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        'Add-Type -AssemblyName System.Drawing;',
        '$img = [System.Drawing.Image]::FromFile($env:LMP_CLIP_FILE);',
        'try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }',
      ].join(' ');
      await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
        {
          timeout: 8000,
          env: { ...process.env, LMP_CLIP_FILE: tempFilePath },
        }
      );
      return;
    }

    throw new Error(`暂不支持在当前平台 (${process.platform}) 复制图片到剪贴板`);
  } finally {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // 忽略临时目录清理异常
    }
  }
}

/** 根据 dataUrl 或 filePath 统一执行图片复制 */
export async function copyImageFromInput(input: CopyImageInput): Promise<{ bytes: number; mimeType: string }> {
  const dataUrl = typeof input.dataUrl === 'string' ? input.dataUrl.trim() : '';
  const filePath = typeof input.filePath === 'string' ? input.filePath.trim() : '';
  if (!dataUrl && !filePath) {
    throw new Error('必须提供 dataUrl 或 filePath 之一');
  }
  const { buffer, mimeType } = dataUrl ? parseBase64ImageInput(dataUrl) : loadLocalImageBuffer(filePath);
  await copyImageBufferToClipboard(buffer, mimeType);
  return { bytes: buffer.byteLength, mimeType };
}
