import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMediaHttpServer } from './media-http.ts';
import { VideoProgressStore } from './video-progress.ts';
import { VideoProgressTracker } from './ui/video-progress.ts';

test('播放进度按文件版本隔离，回拖和播完归零不会被迟到的旧请求覆盖', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'lmp-history-')), 'video-progress.json');
  const store = new VideoProgressStore(path);
  const a = { fileId: '0123456789abcdef', size: 1024, mtimeMs: 123.4 };
  const b = { ...a, fileId: '1111111111111111' };
  store.save(a, 20, 1);
  store.save(b, 25, 2);
  store.save(a, 1.25, 4);
  store.save(a, 35, 3);
  expect(store.read(a)).toBe(1.25);
  expect(store.read({ ...a, mtimeMs: 123.5 })).toBe(0);
  expect(store.read({ ...a, size: 1025 })).toBe(0);
  store.save(a, 0, 6);
  store.save(a, 4, 5);
  const reloaded = new VideoProgressStore(path);
  expect(reloaded.read(a)).toBe(0);
  expect(reloaded.read(b)).toBe(25);
});

test('播放器仅在元数据就绪后恢复一次，暂停、快进和播完通过本机服务持久化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lmp-play-'));
  const path = join(dir, 'video-progress.json');
  const videoPath = join(dir, 'sample.mp4');
  const audioPath = join(dir, 'sample.mp3');
  writeFileSync(videoPath, 'video');
  writeFileSync(audioPath, 'audio');
  const store = new VideoProgressStore(path);
  const server = await startMediaHttpServer({ videoProgress: store });
  try {
    const file = server.registry.register(videoPath);
    const audio = server.registry.register(audioPath);
    const stream = server.origin + file.streamUrl;
    const src = stream + '?token=' + server.token;
    const endpoint = stream + '/progress?token=' + server.token;
    const post = async (url: string) => (await fetch(url, { method: 'POST' })).status;
    expect(await post(stream + '/progress')).toBe(401);
    expect(await post(server.origin + audio.streamUrl + '/progress?token=' + server.token)).toBe(404);
    expect(await post(endpoint + '&v=0&size=5')).toBe(409);
    const valid = endpoint + '&v=' + file.mtimeMs + '&size=' + file.size + '&updatedAt=1';
    expect(await post(valid + '&seconds=-5')).toBe(400);
    expect(await post(valid + '&seconds=NaN')).toBe(400);
    expect(await post(valid)).toBe(400);

    const video = { readyState: 0, currentTime: 0, duration: 90, paused: true, ended: false };
    const mount = (resumeTimeSec: number) =>
      new VideoProgressTracker(video as HTMLVideoElement, src, { ...file, resumeTimeSec });
    const tracker = mount(43.25);
    expect(tracker.restore()).toBe(0);
    await tracker.save();
    video.readyState = 1;
    expect(tracker.restore()).toBe(43.25);
    video.currentTime = 55.375;
    expect(tracker.restore()).toBe(0);
    expect(video.currentTime).toBe(55.375);
    await tracker.save();
    expect(new VideoProgressStore(path).read(file)).toBe(55.375);
    expect(readFileSync(path, 'utf8')).not.toContain(videoPath);
    video.currentTime = 56;
    video.paused = false;
    await tracker.save(false);
    expect(store.read(file)).toBe(55.375);
    video.ended = true;
    video.currentTime = video.duration;
    await tracker.save();
    expect(store.read(file)).toBe(0);
    video.ended = false;
    video.currentTime = 0;
    expect(mount(90).restore()).toBe(0);
    expect(mount(91).restore()).toBe(0);
    expect(mount(NaN).restore()).toBe(0);
  } finally {
    await server.close();
  }
});
