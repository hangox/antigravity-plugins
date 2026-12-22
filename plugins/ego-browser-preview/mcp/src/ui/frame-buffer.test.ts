import { expect, test } from 'bun:test';
import { createFrameBuffer } from './frame-buffer.ts';

function setup() {
  const visible = new Set<string>();
  const pending: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
  function image(key: string) {
    return {
      classList: { add: () => visible.add(key), remove: () => visible.delete(key) },
      removeAttribute() {},
      decode() {
        const request = Promise.withResolvers<void>();
        pending.push(request);
        return request.promise;
      },
    } as unknown as HTMLImageElement;
  }
  const frames = createFrameBuffer(image('A'), image('B'), String, () => {});
  return { frames, pending, visible };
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
