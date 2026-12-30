import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parsePngBase64, saveFramePng } from './frame-capture.ts';
import {
  AUDIO_EXTS,
  FILE_VIEWER_EXTENSIONS,
  VIDEO_EXTS,
  detectProjectForFile,
  isPathAllowed,
  listOpenWithApps,
  listSiblingMediaFiles,
  MediaRegistry,
  loadPersistedState,
  openInExternalPlayer,
  parseByteRange,
  probeMediaMetadata,
  resolveEffectiveAudioPref,
  resolveInputPath,
  resolveMediaCandidates,
  savePersistedState,
  startMediaHttpServer,
} from './media-http.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST_MCP_SERVER = resolve(__dirname, '..', 'dist', 'mcp-server.mjs');

// 1x1 透明 PNG
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function hasCommand(cmd: string): boolean {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** 生成 1 秒离线测试 MP4（无 ffmpeg 时回退为伪二进制文件） */
function createSampleMp4(filePath: string): { isRealVideo: boolean } {
  mkdirSync(dirname(filePath), { recursive: true });
  if (hasCommand('ffmpeg')) {
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=320x180:rate=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-movflags',
        '+faststart',
        filePath,
      ],
      { stdio: 'ignore' }
    );
    return { isRealVideo: true };
  }
  writeFileSync(filePath, Buffer.alloc(128 * 1024, 0x41));
  return { isRealVideo: false };
}

function readFileSlice(filePath: string, start: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const fd = openSync(filePath, 'r');
  try {
    readSync(fd, buf, 0, length, start);
  } finally {
    closeSync(fd);
  }
  return buf;
}

async function rawHttpRequest(
  urlStr: string,
  options: { method?: string; headers?: Record<string, string> } = {}
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  const url = new URL(urlStr);
  return await new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port || 80),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

describe('media-http 基础、项目识别与 Range/CORS 流式测试', () => {
  test('parseByteRange 支持起止/开放/后缀/越界范围', () => {
    expect(parseByteRange('bytes=0-99', 1000)).toEqual({ ok: true, start: 0, end: 99 });
    expect(parseByteRange('bytes=500-', 1000)).toEqual({ ok: true, start: 500, end: 999 });
    expect(parseByteRange('bytes=-100', 1000)).toEqual({ ok: true, start: 900, end: 999 });
    expect(parseByteRange('bytes=900-5000', 1000)).toEqual({ ok: true, start: 900, end: 999 });
    expect(parseByteRange('bytes=1000-1200', 1000)).toEqual({ ok: false });
    expect(parseByteRange('bytes=500-200', 1000)).toEqual({ ok: false });
    expect(parseByteRange('bytes=0-1,2-3', 1000)).toEqual({ ok: false });
  });

  test('支持含中文路径、引号与转义空格解析以及敏感路径拦截', () => {
    const chinesePath = join(tmpdir(), '测试目录', '演示视频.mp4');
    const uri = pathToFileURL(chinesePath).href;
    expect(resolveInputPath(uri)).toBe(resolve(chinesePath));
    expect(isPathAllowed(join(homedir(), '.ssh', 'id_rsa'))).toBe(false);
    expect(isPathAllowed('/etc/passwd')).toBe(false);

    const spacedDir = createTempDir('lmp-quote-');
    const spacedFile = join(spacedDir, 'my clip.mov');
    writeFileSync(spacedFile, Buffer.alloc(64));
    expect(resolveInputPath(`"${spacedFile}"`)).toBe(resolve(spacedFile));
    expect(resolveInputPath(`'${spacedFile}'`)).toBe(resolve(spacedFile));
    expect(resolveInputPath(spacedFile.replace(/ /g, '\\ '))).toBe(resolve(spacedFile));
  });

  test('detectProjectForFile 正确识别 .git 仓库根与通用产物目录向上归属', () => {
    const root = createTempDir('lmp-proj-');

    // 项目 A：带 .git 仓库
    const repoA = join(root, 'alpha-repo');
    const nestedOutA = join(repoA, 'packages', 'demo', 'output');
    mkdirSync(join(repoA, '.git'), { recursive: true });
    mkdirSync(nestedOutA, { recursive: true });
    const fileA = join(nestedOutA, 'clip.mp4');
    writeFileSync(fileA, 'x');
    const projA = detectProjectForFile(fileA);
    expect(projA.projectName).toBe('alpha-repo');

    // 项目 B：无 .git，通用 output 目录向上提一级
    const dirB = join(root, 'beta-show');
    const outB = join(dirB, 'output');
    mkdirSync(outB, { recursive: true });
    const fileB = join(outB, 'final.mp4');
    writeFileSync(fileB, 'y');
    const projB = detectProjectForFile(fileB);
    expect(projB.projectName).toBe('beta-show');

    expect(projA.projectKey).not.toBe(projB.projectKey);
  });

  test('HTTP Range + CORS 支持 OPTIONS/HEAD/206/音频流/416/401', async () => {
    const tempDir = createTempDir('lmp-range-test-');
    const videoFile = join(tempDir, 'sample.mp4');
    const audioFile = join(tempDir, 'track.mp3');
    writeFileSync(videoFile, Buffer.alloc(2 * 1024 * 1024, 0x42));
    writeFileSync(audioFile, Buffer.alloc(4096, 0x55));
    const expectedSize = statSync(videoFile).size;

    const mediaHttp = await startMediaHttpServer({ port: 0 });
    try {
      const info = mediaHttp.registry.register(videoFile);
      const audioInfo = mediaHttp.registry.register(audioFile);
      const baseUrl = `${mediaHttp.origin}${info.streamUrl}`;
      const authedUrl = `${baseUrl}?token=${encodeURIComponent(mediaHttp.token)}`;
      const audioUrl = `${mediaHttp.origin}${audioInfo.streamUrl}?token=${encodeURIComponent(mediaHttp.token)}`;

      // OPTIONS 预检返回 204 与 CORS 头
      const optRes = await rawHttpRequest(baseUrl, { method: 'OPTIONS' });
      expect(optRes.status).toBe(204);
      expect(optRes.headers['access-control-allow-origin']).toBe('*');
      expect(String(optRes.headers['access-control-expose-headers'] ?? '')).toContain('Content-Range');

      // 无 token -> 401
      const unauthRes = await rawHttpRequest(baseUrl);
      expect(unauthRes.status).toBe(401);

      // HEAD -> 200 + Accept-Ranges + 精确 Content-Length + CORS + 缓存头
      const headRes = await rawHttpRequest(authedUrl, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(headRes.headers['accept-ranges']).toBe('bytes');
      expect(headRes.headers['content-length']).toBe(String(expectedSize));
      expect(headRes.headers['access-control-allow-origin']).toBe('*');
      expect(headRes.headers['cache-control']).toBe('private, max-age=300');
      expect(typeof headRes.headers['etag']).toBe('string');
      expect(String(headRes.headers['etag'])).toContain(info.fileId);
      expect(headRes.body.byteLength).toBe(0);

      // 首段与中段 Range 206
      const firstRes = await rawHttpRequest(authedUrl, { headers: { Range: 'bytes=0-1023' } });
      expect(firstRes.status).toBe(206);
      expect(firstRes.headers['cache-control']).toBe('private, max-age=300');
      expect(String(firstRes.headers['etag'])).toContain(info.fileId);
      expect(firstRes.body.equals(readFileSlice(videoFile, 0, 1024))).toBe(true);

      const midOffset = 1024 * 1024;
      const midRes = await rawHttpRequest(authedUrl, { headers: { Range: `bytes=${midOffset}-${midOffset + 1023}` } });
      expect(midRes.status).toBe(206);
      expect(midRes.body.equals(readFileSlice(videoFile, midOffset, 1024))).toBe(true);

      // 音频 .mp3 Range 206
      const mp3Res = await rawHttpRequest(audioUrl, { headers: { Range: 'bytes=0-255' } });
      expect(mp3Res.status).toBe(206);
      expect(mp3Res.headers['content-type']).toBe('audio/mpeg');
      expect(mp3Res.body.byteLength).toBe(256);

      // 越界 Range -> 416
      const oobRes = await rawHttpRequest(authedUrl, {
        headers: { Range: `bytes=${expectedSize + 100}-${expectedSize + 200}` },
      });
      expect(oobRes.status).toBe(416);

      // .mov 与 .MOV 均返回 video/mp4 且支持 Range 206
      const lowerMov = join(tempDir, 'clip-lower.mov');
      const upperMov = join(tempDir, 'clip-upper.MOV');
      writeFileSync(lowerMov, Buffer.alloc(2048, 0x33));
      writeFileSync(upperMov, Buffer.alloc(2048, 0x44));
      for (const movFile of [lowerMov, upperMov]) {
        const movInfo = mediaHttp.registry.register(movFile);
        expect(movInfo.kind).toBe('video');
        expect(movInfo.contentType).toBe('video/mp4');
        const movUrl = `${mediaHttp.origin}${movInfo.streamUrl}?token=${encodeURIComponent(mediaHttp.token)}`;
        const movRes = await rawHttpRequest(movUrl, { headers: { Range: 'bytes=0-255' } });
        expect(movRes.status).toBe(206);
        expect(movRes.headers['content-type']).toBe('video/mp4');
        expect(movRes.body.byteLength).toBe(256);
      }

      // .opus/.OPUS -> audio/ogg；.ogv/.OGV -> video/ogg
      for (const opusName of ['note.opus', 'NOTE.OPUS']) {
        const opusFile = join(tempDir, opusName);
        writeFileSync(opusFile, Buffer.alloc(512, 0x61));
        const info = mediaHttp.registry.register(opusFile);
        expect(info.kind).toBe('audio');
        expect(info.contentType).toBe('audio/ogg');
      }
      for (const ogvName of ['clip.ogv', 'CLIP.OGV']) {
        const ogvFile = join(tempDir, ogvName);
        writeFileSync(ogvFile, Buffer.alloc(512, 0x62));
        const info = mediaHttp.registry.register(ogvFile);
        expect(info.kind).toBe('video');
        expect(info.contentType).toBe('video/ogg');
      }
    } finally {
      await mediaHttp.close();
    }
  });

  test('ffprobe 探测临时 MP4 与 resolveMediaCandidates 隐藏目录及 strategy 准确性', async () => {
    const sandbox = createTempDir('lmp-resolve-');
    const brainDir = join(sandbox, 'brain');
    const workspaceDir = join(sandbox, 'workspace');
    const hiddenFile = join(workspaceDir, '.tmp', 'hidden-sample.mp4');
    const oldBrainFile = join(brainDir, 'conv-1', 'sample.mp4');
    const newRootFile = join(workspaceDir, 'output', 'sample.mp4');

    mkdirSync(dirname(hiddenFile), { recursive: true });
    mkdirSync(dirname(oldBrainFile), { recursive: true });
    mkdirSync(dirname(newRootFile), { recursive: true });

    const { isRealVideo } = createSampleMp4(newRootFile);
    writeFileSync(hiddenFile, Buffer.alloc(1024, 0x11));
    writeFileSync(oldBrainFile, Buffer.alloc(1024, 0x22));

    // 确保新文件 mtime 晚于旧 brain 文件
    const oldTime = new Date(Date.now() - 60_000);
    const newTime = new Date();
    utimesSync(oldBrainFile, oldTime, oldTime);
    utimesSync(newRootFile, newTime, newTime);

    if (isRealVideo && hasCommand('ffprobe')) {
      const t0 = performance.now();
      const meta = await probeMediaMetadata(newRootFile);
      const coldMs = performance.now() - t0;
      const t1 = performance.now();
      const cachedMeta = await probeMediaMetadata(newRootFile);
      const warmMs = performance.now() - t1;
      expect(meta).not.toBeNull();
      expect(meta?.width).toBe(320);
      expect(meta?.height).toBe(180);
      expect(meta?.hasAudio).toBe(true);
      expect(meta?.fps).toBeGreaterThan(29);
      expect(meta?.fps).toBeLessThan(31);
      expect(cachedMeta).toEqual(meta);
      expect(warmMs).toBeLessThan(Math.max(5, coldMs));
    }

    // 1. 隐藏目录 .tmp 下同名文件可被命中
    const hiddenResolved = await resolveMediaCandidates({
      fileName: 'hidden-sample.mp4',
      resourceUri: 'antigravity-file://uuid/hidden-sample.mp4',
      roots: [workspaceDir],
      brainDir,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(hiddenResolved.bestPath).toBe(realpathSync(hiddenFile));
    expect(hiddenResolved.strategy).toBe('roots');

    // 2. brain 与 roots 同时命中时，最终胜出项为更新的 roots 文件，strategy 准确返回 'roots'
    const mergedResolved = await resolveMediaCandidates({
      fileName: 'sample.mp4',
      resourceUri: 'antigravity-file://uuid/sample.mp4',
      roots: [workspaceDir],
      brainDir,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    // 3. 命中 recentFiles（含同目录兄弟文件）时短路返回，不混入 brainDir 或 roots 同名旧文件
    const recentSibling = join(dirname(newRootFile), 'sibling-sample.mp3');
    writeFileSync(recentSibling, Buffer.alloc(256, 0x77));
    const recentHit = await resolveMediaCandidates({
      fileName: 'sample.mp4',
      resourceUri: 'antigravity-file://uuid/sample.mp4',
      recentFiles: [recentSibling],
      roots: [workspaceDir],
      brainDir,
      enableSpotlight: false,
      includeFallbackRoots: true,
    });
    expect(recentHit.bestPath).toBe(realpathSync(newRootFile));
    expect(recentHit.strategy).toBe('recent');
    expect(recentHit.candidates.length).toBe(1);

    // listSiblingMediaFiles 仅返回同目录音视频且按自然序排序
    writeFileSync(join(dirname(newRootFile), 'notes.txt'), 'ignore me');
    const track10 = join(dirname(newRootFile), 'track-10.mp3');
    const track2 = join(dirname(newRootFile), 'track-2.mp3');
    writeFileSync(track10, Buffer.alloc(128));
    writeFileSync(track2, Buffer.alloc(128));
    const siblings = listSiblingMediaFiles(newRootFile);
    expect(siblings.map((s) => s.name)).toEqual([
      'sample.mp4',
      'sibling-sample.mp3',
      'track-2.mp3',
      'track-10.mp3',
    ]);
    expect(siblings.some((s) => s.name === 'notes.txt')).toBe(false);

    // 4. 文件名大小写差异（磁盘 IMG_001.MOV、传入 img_001.mov）可命中
    const upperMovPath = join(workspaceDir, 'IMG_001.MOV');
    writeFileSync(upperMovPath, Buffer.alloc(512, 0x31));
    const caseInsensitiveHit = await resolveMediaCandidates({
      fileName: 'img_001.mov',
      resourceUri: 'antigravity-file://uuid/img_001.mov',
      roots: [workspaceDir],
      brainDir,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(caseInsensitiveHit.bestPath).toBe(realpathSync(upperMovPath));
    expect(caseInsensitiveHit.strategy).toBe('roots');

    // 5. brainDir 存在多个旧会话目录时，最新会话下 .user_uploaded/media_test.mov 被 brain 策略准确命中
    const brainMulti = join(sandbox, 'brain-multi');
    const oldTs = new Date(Date.now() - 120_000);
    for (let i = 0; i < 8; i += 1) {
      const oldConv = join(brainMulti, `old-conv-${i}`);
      mkdirSync(join(oldConv, '.user_uploaded'), { recursive: true });
      utimesSync(oldConv, oldTs, oldTs);
    }
    const latestConv = join(brainMulti, 'latest-conv');
    const uploadedMov = join(latestConv, '.user_uploaded', 'media_test.mov');
    mkdirSync(dirname(uploadedMov), { recursive: true });
    writeFileSync(uploadedMov, Buffer.alloc(512, 0x52));
    const latestTs = new Date();
    utimesSync(uploadedMov, latestTs, latestTs);
    utimesSync(latestConv, latestTs, latestTs);

    const brainHit = await resolveMediaCandidates({
      fileName: 'media_test.mov',
      resourceUri: 'antigravity-file://uuid/media_test.mov',
      roots: [],
      brainDir: brainMulti,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(brainHit.bestPath).toBe(realpathSync(uploadedMov));
    expect(brainHit.strategy).toBe('brain');

    // 6. resourceUri 带 ?token=1#t=2 查询参数与锚点时仍能正确提取文件名并命中
    const queryHit = await resolveMediaCandidates({
      resourceUri: 'antigravity-file://uuid/IMG_001.MOV?token=1#t=2',
      roots: [workspaceDir],
      brainDir,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(queryHit.bestPath).toBe(realpathSync(upperMovPath));
    expect(queryHit.strategy).toBe('roots');

    // 7. 回归测试 A：复刻 018 vs 019 同名 animatic.mp4 串片场景（不得因 recentFiles 短路而遮蔽新文件）
    const repoRoot = join(sandbox, 'repo-animatic');
    mkdirSync(join(repoRoot, '.git'), { recursive: true });
    const oldAnimatic = join(repoRoot, 'works', '018-旧作品', 'output', 'animatic.mp4');
    const newAnimatic = join(repoRoot, 'works', '019-新作品', 'output', 'animatic.mp4');
    mkdirSync(dirname(oldAnimatic), { recursive: true });
    mkdirSync(dirname(newAnimatic), { recursive: true });
    writeFileSync(oldAnimatic, Buffer.alloc(1024, 0x18));
    writeFileSync(newAnimatic, Buffer.alloc(1024, 0x19));
    const baseMs = Date.now() - 20_000;
    utimesSync(oldAnimatic, new Date(baseMs), new Date(baseMs));
    utimesSync(newAnimatic, new Date(baseMs + 5_000), new Date(baseMs + 5_000));

    // 7a. 传入工作区 roots：必须选中较新的 019 且 candidates 同时包含 019 与 018
    const animaticWithRoot = await resolveMediaCandidates({
      fileName: 'animatic.mp4',
      resourceUri: 'antigravity-file://uuid/animatic.mp4',
      roots: [repoRoot],
      recentFiles: [oldAnimatic],
      brainDir,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(animaticWithRoot.bestPath).toBe(realpathSync(newAnimatic));
    expect(animaticWithRoot.candidates.map((c) => c.path)).toEqual([
      realpathSync(newAnimatic),
      realpathSync(oldAnimatic),
    ]);

    // 7b. 未传 roots（仅传 recentRoots 或仅靠 recentFiles 推导项目根）：同样必须选中 019
    const animaticWithRecentRoot = await resolveMediaCandidates({
      fileName: 'animatic.mp4',
      resourceUri: 'antigravity-file://uuid/animatic.mp4',
      roots: [],
      recentRoots: [repoRoot],
      recentFiles: [oldAnimatic],
      brainDir,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(animaticWithRecentRoot.bestPath).toBe(realpathSync(newAnimatic));
    expect(animaticWithRecentRoot.candidates.map((c) => c.path)).toEqual([
      realpathSync(newAnimatic),
      realpathSync(oldAnimatic),
    ]);

    const animaticDerivedRoot = await resolveMediaCandidates({
      fileName: 'animatic.mp4',
      resourceUri: 'antigravity-file://uuid/animatic.mp4',
      roots: [],
      recentRoots: [],
      recentFiles: [oldAnimatic],
      brainDir,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(animaticDerivedRoot.bestPath).toBe(realpathSync(newAnimatic));
    expect(animaticDerivedRoot.candidates.map((c) => c.path)).toEqual([
      realpathSync(newAnimatic),
      realpathSync(oldAnimatic),
    ]);

    // 8. 回归测试 B：活跃会话 transcript.jsonl 聊天链接精确置顶 + 更新产出文件自动超越
    const transcriptPath = join(brainMulti, 'active-conv', '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(dirname(transcriptPath), { recursive: true });
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({ text: `历史对照：[animatic.mp4](${pathToFileURL(oldAnimatic).href})` })}\n`
    );
    utimesSync(transcriptPath, new Date(baseMs + 8_000), new Date(baseMs + 8_000));

    const transcriptHit = await resolveMediaCandidates({
      fileName: 'animatic.mp4',
      resourceUri: 'antigravity-file://uuid/animatic.mp4',
      roots: [repoRoot],
      recentFiles: [newAnimatic],
      brainDir: brainMulti,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(transcriptHit.bestPath).toBe(realpathSync(oldAnimatic));
    expect(transcriptHit.strategy).toBe('transcript');
    expect(transcriptHit.candidates.length).toBe(2);

    // 新产出 020 的 mtime 比 transcript.jsonl 更新 5 秒 -> 自动切到最新 020
    const newerAnimatic = join(repoRoot, 'works', '020-最新作品', 'output', 'animatic.mp4');
    mkdirSync(dirname(newerAnimatic), { recursive: true });
    writeFileSync(newerAnimatic, Buffer.alloc(1024, 0x20));
    utimesSync(newerAnimatic, new Date(baseMs + 13_000), new Date(baseMs + 13_000));

    const newerOverridesTranscript = await resolveMediaCandidates({
      fileName: 'animatic.mp4',
      resourceUri: 'antigravity-file://uuid/animatic.mp4',
      roots: [repoRoot],
      recentFiles: [oldAnimatic],
      brainDir: brainMulti,
      enableSpotlight: false,
      includeFallbackRoots: false,
    });
    expect(newerOverridesTranscript.bestPath).toBe(realpathSync(newerAnimatic));
    expect(newerOverridesTranscript.candidates.length).toBe(3);
  });

  test('frame-capture PNG 校验与落盘', () => {
    const dataDir = createTempDir('lmp-frame-');
    const buf = parsePngBase64(TINY_PNG_DATA_URL);
    expect(buf.byteLength).toBeGreaterThan(20);
    const savedPath = saveFramePng(dataDir, buf, '测试成片.mp4', 65.4);
    expect(existsSync(savedPath)).toBe(true);
    expect(savedPath.endsWith('.png')).toBe(true);
    expect(savedPath).toContain('01_05');
  });

  test('listOpenWithApps 与 openInExternalPlayer 参数安全校验', async () => {
    const target = join(createTempDir('lmp-open-'), 'sample.mp4');
    writeFileSync(target, Buffer.alloc(64));

    if (process.platform === 'darwin') {
      const listed = await listOpenWithApps(target);
      expect(listed.canReveal).toBe(true);
      expect(listed.apps.length).toBeGreaterThan(0);
      expect(listed.apps.every((a) => a.path.endsWith('.app') && a.name.length > 0)).toBe(true);
      expect(listed.defaultApp).not.toBeNull();
    }

    await expect(openInExternalPlayer(target, { appPath: '/tmp/not-an-app.txt' })).rejects.toThrow();
    await expect(
      openInExternalPlayer(target, { appPath: '/Applications/__DefinitelyNotInstalled__.app' })
    ).rejects.toThrow();
    await expect(openInExternalPlayer(target, { bundleId: 'bad;id' })).rejects.toThrow();
  });
});

describe('MCP stdio 端到端测试', () => {
  test('工具元数据、视频进度与音频偏好跨重启恢复、截帧落盘与 file:// 预览链路', async () => {
    const dataDir = createTempDir('lmp-e2e-data-');
    const mediaDir = createTempDir('lmp-e2e-media-');
    const samplePath = join(mediaDir, 'demo-clip.mp4');
    const siblingPath = join(mediaDir, 'demo-2.mp3');
    writeFileSync(siblingPath, Buffer.alloc(256, 0x33));
    const { isRealVideo } = createSampleMp4(samplePath);

    const connectClient = async () => {
      const transport = new StdioClientTransport({
        command: 'node',
        args: [DIST_MCP_SERVER, `--data-dir=${dataDir}`],
        stderr: 'pipe',
      });
      const client = new Client({ name: 'lmp-e2e-client', version: '1.0.1' }, { capabilities: {} });
      await client.connect(transport);
      return client;
    };

    const client = await connectClient();
    try {
      // 1. 校验 tools/list 与大小写音视频扩展名清单
      const toolsList = await client.listTools();
      const viewerTool = toolsList.tools.find((t) => t.name === 'view_media_file');
      const viewerMeta = viewerTool?._meta as Record<string, unknown> | undefined;
      const viewerEntry = (
        viewerMeta?.['com.google.antigravity/ui'] as {
          entrypoints?: Array<{ type: string; title?: string; extensions?: string[] }>;
        } | undefined
      )?.entrypoints?.[0];
      expect(viewerEntry).toEqual({
        type: 'file',
        title: 'Local Media Preview',
        extensions: FILE_VIEWER_EXTENSIONS,
      });
      expect(viewerEntry?.extensions).toContain('.mov');
      expect(viewerEntry?.extensions).toContain('.MOV');
      expect(viewerEntry?.extensions).toEqual([
        ...VIDEO_EXTS,
        ...AUDIO_EXTS,
        ...VIDEO_EXTS.map((ext) => ext.toUpperCase()),
        ...AUDIO_EXTS.map((ext) => ext.toUpperCase()),
      ]);

      // 校验所有 app-only 工具存在
      for (const toolName of [
        'app_open_media',
        'app_save_audio_pref',
        'app_save_frame',
        'app_copy_frame',
        'app_list_open_apps',
        'app_open_external',
      ]) {
        const t = toolsList.tools.find((item) => item.name === toolName);
        expect(t).toBeDefined();
      }

      // 2. 校验 UI 资源与权限/CSP
      const readRes = await client.readResource({ uri: 'ui://local-media-preview/app.html' });
      const uiContent = readRes.contents[0];
      expect(uiContent.mimeType).toBe('text/html;profile=mcp-app');
      const uiMeta = uiContent._meta as {
        ui?: {
          permissions?: { clipboardWrite?: Record<string, unknown> };
          csp?: { resourceDomains?: string[] };
        };
      } | undefined;
      expect(uiMeta?.ui?.permissions?.clipboardWrite).toBeDefined();
      expect(uiMeta?.ui?.csp?.resourceDomains?.some((o) => o.startsWith('http://127.0.0.1:'))).toBe(true);

      // 3. 校验按项目保存声音/音量/倍速 & global/project 切换
      const saveProjA = await client.callTool({
        name: 'app_save_audio_pref',
        arguments: {
          projectKey: '/mock/proj-a',
          projectName: '项目A',
          scope: 'project',
          muted: false,
          volume: 0.72,
          playbackRate: 1.5,
        },
      });
      expect(saveProjA.isError).not.toBe(true);

      const saveProjB = await client.callTool({
        name: 'app_save_audio_pref',
        arguments: {
          projectKey: '/mock/proj-b',
          projectName: '项目B',
          scope: 'project',
          muted: true,
          volume: 0.3,
          playbackRate: 1,
        },
      });
      expect(saveProjB.isError).not.toBe(true);

      // 4. 校验 app_save_frame
      const frameRes = await client.callTool({
        name: 'app_save_frame',
        arguments: { imageBase64: TINY_PNG_DATA_URL, fileName: 'demo.mp4', timeSec: 12 },
      });
      expect(frameRes.isError).not.toBe(true);
      const frameSc = frameRes.structuredContent as { framePath: string };
      expect(existsSync(frameSc.framePath)).toBe(true);

      // 5. 校验 view_media_file 通过 file:// URI 直接命中并流式返回 206
      const callRes = await client.callTool({
        name: 'view_media_file',
        arguments: {
          file: { name: 'demo-clip.mp4', resourceUri: pathToFileURL(samplePath).href },
        },
      });
      const sc = callRes.structuredContent as {
        mode: string;
        mediaOrigin: string;
        token: string;
        currentFile: { path: string; size: number; mtimeMs: number; resumeTimeSec: number } | null;
        mediaMeta: { width: number; height: number; hasAudio: boolean } | null;
        siblings: Array<{ path: string; name: string; kind: string }>;
        streamUrl: string;
      };
      expect(sc.mode).toBe('file_viewer');
      expect(sc.currentFile?.path).toBe(realpathSync(samplePath));
      expect(sc.currentFile?.resumeTimeSec).toBe(0);
      const progress = new URL(sc.mediaOrigin + sc.streamUrl + '/progress');
      progress.search = new URLSearchParams({
        token: sc.token,
        v: String(sc.currentFile!.mtimeMs),
        size: String(sc.currentFile!.size),
        seconds: '0.625',
        updatedAt: String(Date.now()),
      }).toString();
      expect((await rawHttpRequest(progress.href, { method: 'POST' })).status).toBe(200);
      expect(sc.siblings.map((s) => s.name)).toEqual(['demo-2.mp3', 'demo-clip.mp4']);
      if (isRealVideo && hasCommand('ffprobe')) {
        expect(sc.mediaMeta?.width).toBe(320);
        expect(sc.mediaMeta?.hasAudio).toBe(true);
      }

      const openSiblingRes = await client.callTool({
        name: 'app_open_media',
        arguments: { filePath: siblingPath },
      });
      const openSiblingSc = openSiblingRes.structuredContent as {
        fileInfo: { path: string };
        siblings: Array<{ path: string; name: string; kind: string }>;
      };
      expect(openSiblingSc.fileInfo.path).toBe(realpathSync(siblingPath));
      expect(openSiblingSc.fileInfo).not.toHaveProperty('resumeTimeSec');
      expect(openSiblingSc.siblings.map((s) => s.name)).toEqual(['demo-2.mp3', 'demo-clip.mp4']);

      const streamRes = await rawHttpRequest(
        `${sc.mediaOrigin}${sc.streamUrl}?token=${encodeURIComponent(sc.token)}`,
        { headers: { Range: 'bytes=0-511' } }
      );
      expect(streamRes.status).toBe(206);

      if (process.platform === 'darwin') {
        const appsCall = await client.callTool({
          name: 'app_list_open_apps',
          arguments: { filePath: samplePath },
        });
        expect(appsCall.isError).not.toBe(true);
        const appsSc = appsCall.structuredContent as { apps: Array<{ path: string }>; canReveal: boolean };
        expect(appsSc.canReveal).toBe(true);
        expect(appsSc.apps.length).toBeGreaterThan(0);
      }
    } finally {
      await client.close();
    }

    // 6. 新进程和新流令牌下，辅助面板、手动切换和文件查看器都能恢复同一进度。
    const restarted = await connectClient();
    try {
      const preview = await restarted.callTool({ name: 'preview_media', arguments: { filePath: samplePath } });
      expect(preview.structuredContent?.currentFile).toMatchObject({ resumeTimeSec: 0.625 });
      const manual = await restarted.callTool({ name: 'app_open_media', arguments: { filePath: samplePath } });
      expect(manual.structuredContent?.fileInfo).toMatchObject({ resumeTimeSec: 0.625 });
      const view = await restarted.callTool({
        name: 'view_media_file',
        arguments: { file: { name: 'demo-clip.mp4', resourceUri: pathToFileURL(samplePath).href } },
      });
      expect(view.structuredContent?.currentFile).toMatchObject({ resumeTimeSec: 0.625 });
    } finally {
      await restarted.close();
    }

    // 7. 校验 state.json 中原有的偏好仍然保留
    const state = loadPersistedState(join(dataDir, 'state.json'));
    const prefA = resolveEffectiveAudioPref(state, { projectKey: '/mock/proj-a', projectName: '项目A' });
    const prefB = resolveEffectiveAudioPref(state, { projectKey: '/mock/proj-b', projectName: '项目B' });
    expect(prefA).toEqual({ muted: false, volume: 0.72, playbackRate: 1.5, inheritedFrom: 'project' });
    expect(prefB).toEqual({ muted: true, volume: 0.3, playbackRate: 1, inheritedFrom: 'project' });

    // 切换 global 作用域后均继承全局默认开声
    state.audioScope = 'global';
    savePersistedState(join(dataDir, 'state.json'), state);
    const reloaded = loadPersistedState(join(dataDir, 'state.json'));
    const prefGlobal = resolveEffectiveAudioPref(reloaded, { projectKey: '/mock/proj-b', projectName: '项目B' });
    expect(prefGlobal.inheritedFrom).toBe('global');
    expect(prefGlobal.muted).toBe(false);
  }, 15_000);
});

test('大量媒体轮换后限制注册记录并只返回自然序前 200 项', () => {
  const dir = createTempDir('media-file-limit-');
  const registry = new MediaRegistry();
  const ids: string[] = [];
  for (let i = 0; i < 1025; i++) {
    const path = join(dir, '视频' + i + '.mp4');
    writeFileSync(path, '测试');
    ids.push(registry.register(path).fileId);
  }
  expect(registry.getInfo(ids[0])).toBeUndefined();
  const newest = registry.getInfo(ids.at(-1)!)!;
  const items = listSiblingMediaFiles(newest.path);
  expect(items).toHaveLength(200);
  expect(items.at(-1)?.name).toBe('视频199.mp4');
});
