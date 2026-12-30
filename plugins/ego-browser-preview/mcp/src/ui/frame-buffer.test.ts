import { expect, test } from 'bun:test';
import { createFrameBuffer } from './frame-buffer.ts';

function setup() {
  const visible = new Set<string>();
  const removedAttrs: Array<{ key: string; attr: string }> = [];
  const pending: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  function image(key: string) {
    const img = {
      src: '',
      classList: { add: () => visible.add(key), remove: () => visible.delete(key) },
      removeAttribute(attr: string) {
        removedAttrs.push({ key, attr });
        if (attr === 'src') img.src = '';
      },
      decode() {
        const request = Promise.withResolvers<void>();
        pending.push(request);
        return request.promise;
      },
    };
    return img as unknown as HTMLImageElement;
  }
  const imgA = image('A');
  const imgB = image('B');
  const frames = createFrameBuffer(imgA, imgB, String, () => {});
  return { frames, pending, visible, removedAttrs, imgA, imgB };
}

test('连续换帧只解码最新积压帧，坏帧保留原图且可以重试', async () => {
  const { frames, pending, visible } = setup();
  const first = frames.load(1);
  pending[0].resolve();
  await first;
  const next = frames.load(2);
  void frames.load(3);
  void frames.load(4);
  expect([...visible]).toEqual(['B']);
  expect(pending).toHaveLength(2);
  pending[1].reject();
  await Promise.resolve();
  expect([...visible]).toEqual(['B']);
  pending[2].resolve();
  await next;
  expect(frames.image.src).toBe('4');
  expect([...visible]).toEqual(['A']);
  const bad = frames.load(5);
  pending[3].reject();
  await bad;
  expect(frames.image.src).toBe('4');
  const retry = frames.load(5);
  pending[4].resolve();
  await retry;
  expect([...visible]).toEqual(['B']);
});

test('重连后旧流解码结果不能覆盖新流', async () => {
  const { frames, pending, visible } = setup();
  const old = frames.load(20);
  frames.reset();
  const current = frames.load(1);
  pending[1].resolve();
  await current;
  pending[0].resolve();
  await old;
  expect(frames.image.src).toBe('1');
  expect([...visible]).toEqual(['B']);
  frames.reset();
  expect(visible.size).toBe(0);
});

test('reset 会同时清空 front 与 back 双缓冲 img 的 src 释放位图内存', async () => {
  const { frames, pending, visible, removedAttrs, imgA, imgB } = setup();
  const f1 = frames.load(1);
  pending[0].resolve();
  await f1;
  const f2 = frames.load(2);
  pending[1].resolve();
  await f2;
  expect(imgA.src).toBe('2');
  expect(imgB.src).toBe('1');

  removedAttrs.length = 0;
  frames.reset();
  expect(visible.size).toBe(0);
  expect(frames.ready).toBe(false);
  expect(imgA.src).toBe('');
  expect(imgB.src).toBe('');
  expect(removedAttrs.map((r) => `${r.key}:${r.attr}`).sort()).toEqual(['A:src', 'B:src']);
});
