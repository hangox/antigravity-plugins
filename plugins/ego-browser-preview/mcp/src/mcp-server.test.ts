/**
 * Ego Browser Preview 单元测试
 * 覆盖：
 * - EgoBridge 安全红线（忽略 user 空间、waiting_user 不抢控、仅跟踪 agent 空间、screencast 推帧）
 * - frame-annotation PNG 校验与落盘
 * - preview-http 鉴权、SSE 推流、JPEG 出图、/pip 页面与动作控制
 * - PipWindowManager 生命周期（mock spawn）
 * - MCP Server 工具与 ui:// 资源注册及 CSP 配置
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import {
  buildWorkerScript,
  canQueueWorkerCommand,
  EgoBridge,
  mapIntervalToEveryNth,
  MAX_FRAME_BYTES,
  parseImageDimensions,
  resolveScreencastProfile,
  type EgoSpaceInfo,
  type ScreencastStartOptions,
  type WorkerClient,
  type WorkerPushedFrame,
} from './ego-bridge.ts';
import { parsePngBase64, saveAnnotationPng } from './frame-annotation.ts';
import { createEgoPreviewRuntime } from './mcp-server.ts';
import { PipWindowManager } from './pip-window.ts';
import { startPreviewHttpServer } from './preview-http.ts';
import { startEgoUiSidecarServer } from './sidecar-server.ts';

// 1x1 合法 PNG base64
const MINIMAL_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// 极简合法 JPEG buffer（SOI + APP0 + EOI）
const MINIMAL_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]).toString('base64');

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理失败
    }
  }
});

function createMockWorker(spacesRef: { current: EgoSpaceInfo[] }) {
  const calls: string[] = [];
  const worker: WorkerClient = {
    async poll() {
      calls.push('poll');
      return { ok: true, spaces: spacesRef.current };
    },
    async getTabs(spaceId) {
      calls.push(`getTabs:${spaceId}`);
      return {
        ok: true,
        tabs: [{ label: 'p1', title: '测试页', url: 'https://example.com', active: true }],
      };
    },
    async startScreencast(spaceId, tabLabel) {
      calls.push(`startScreencast:${spaceId}:${tabLabel ?? ''}`);
      return {
        ok: true,
        label: tabLabel || 'p1',
        title: '测试页',
        url: 'https://example.com',
        tabs: [{ label: 'p1', title: '测试页', url: 'https://example.com', active: true }],
      };
    },
    async pollFrames() {
      calls.push('pollFrames');
      return {
        ok: true,
        frames: [{ data: MINIMAL_JPEG_B64, width: 1280, height: 800, ts: Date.now() }],
        label: 'p1',
        title: '测试页',
        url: 'https://example.com',
        tabs: [{ label: 'p1', title: '测试页', url: 'https://example.com', active: true }],
      };
    },
    async stopScreencast() {
      calls.push('stopScreencast');
    },
    async captureOnce(spaceId, tabLabel) {
      calls.push(`captureOnce:${spaceId}:${tabLabel ?? ''}`);
      return {
        ok: true,
        data: MINIMAL_JPEG_B64,
        width: 1280,
        height: 800,
        label: tabLabel || 'p1',
        title: '测试页',
        url: 'https://example.com',
        tabs: [{ label: 'p1', title: '测试页', url: 'https://example.com', active: true }],
      };
    },
    async bringToFront(spaceId, tabLabel) {
      calls.push(`bringToFront:${spaceId}:${tabLabel ?? ''}`);
      return {
        ok: true,
        label: tabLabel || 'p1',
        title: '测试页',
        url: 'https://example.com',
      };
    },
    async handOff(spaceId, tabLabel) {
      calls.push(`handOff:${spaceId}:${tabLabel ?? ''}`);
      return { ok: true };
    },
    async takeOver(spaceId) {
      calls.push(`takeOver:${spaceId}`);
      return { ok: true };
    },
    async mouseInput(params) {
      calls.push(`mouse:${params.spaceId}:${params.kind}:${params.xRatio.toFixed(2)},${params.yRatio.toFixed(2)}`);
      return { ok: true };
    },
    async keyInput(params) {
      calls.push(`key:${params.spaceId}:${params.text ?? params.chord ?? ''}`);
      return { ok: true };
    },
    async navigate(params) {
      calls.push(`nav:${params.spaceId}:${params.op}:${params.url ?? ''}`);
      return { ok: true, url: params.url || 'https://example.com/next', title: 'Next' };
    },
    async close() {
      calls.push('close');
    },
  };
  return { worker, calls };
}

describe('EgoBridge 安全红线与推帧', () => {
  it('严格忽略 user 空间且不对 agentDelegatedToUser 抓帧', async () => {
    const spacesRef = {
      current: [{ id: 0, name: '我的空间', ownership: 'user' }] as EgoSpaceInfo[],
    };
    const mock = createMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      pipSupported: true,
    });

    try {
      const st1 = await bridge.refreshSpaces();
      expect(st1.status).toBe('idle');
      expect(st1.activeSpaceId).toBeNull();

      // 尝试手动选中用户空间应被拒绝
      bridge.selectSpace(0);
      expect(bridge.getState().activeSpaceId).toBeNull();
      expect(bridge.getState().lastError.length).toBeGreaterThan(0);

      // 切换到 waiting_user（agentDelegatedToUser）状态时不应抓帧
      spacesRef.current = [
        { id: 0, name: '我的空间', ownership: 'user' },
        { id: 7, name: '登录流程', ownership: 'agentDelegatedToUser' },
      ];
      const st2 = await bridge.refreshSpaces();
      expect(st2.status).toBe('waiting_user');
      expect(st2.activeSpaceId).toBe(7);
      const captured = await bridge.captureNow();
      expect(captured).toBe(false);
      expect(mock.calls.some((c) => c.startsWith('captureOnce:7'))).toBe(false);
    } finally {
      await bridge.destroy();
    }
  });

  it('仅跟踪 agent 空间并支持 captureNow / handOff', async () => {
    const spacesRef = {
      current: [
        { id: 0, name: '我的空间', ownership: 'user' },
        { id: 3, name: '查询航班', ownership: 'agent' },
      ] as EgoSpaceInfo[],
    };
    let focused = 0;
    const mock = createMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {
        focused += 1;
      },
      pipSupported: true,
    });

    try {
      const ok = await bridge.captureNow();
      expect(ok).toBe(true);
      expect(bridge.getState().activeSpaceId).toBe(3);
      expect(bridge.getState().frameSeq).toBe(1);
      expect(bridge.getLatestFrame()?.buffer.byteLength).toBeGreaterThan(0);

      // focusEgoApp 应先触发 bringToFront，再激活应用窗口
      const focusRes = await bridge.focusEgoApp();
      expect(focusRes.ok).toBe(true);
      expect(focused).toBe(1);
      expect(mock.calls).toContain('bringToFront:3:p1');

      const handRes = await bridge.handOffActiveSpace();
      expect(handRes.ok).toBe(true);
      expect(focused).toBe(2);
      expect(bridge.getState().status).toBe('waiting_user');
      expect(mock.calls).toContain('handOff:3:p1');

      // 人工接管期间拒绝远程输入与导航
      spacesRef.current = [
        { id: 0, name: '我的空间', ownership: 'user' },
        { id: 3, name: '查询航班', ownership: 'agentDelegatedToUser' },
      ];
      await bridge.refreshSpaces();
      expect((await bridge.sendMouseInput({ kind: 'click', xRatio: 0.5, yRatio: 0.5 })).ok).toBe(false);
      expect((await bridge.sendKeyInput({ text: 'hello' })).ok).toBe(false);
      expect((await bridge.navigatePage({ op: 'reload' })).ok).toBe(false);
      // 严禁对 user 空间执行 takeOver 或输入
      expect((await bridge.takeOverActiveSpace(0)).ok).toBe(false);
      expect((await bridge.sendMouseInput({ spaceId: 0, kind: 'click', xRatio: 0.5, yRatio: 0.5 })).ok).toBe(false);

      // 用户主动点击「切回面板操作」后恢复远程控制
      const toRes = await bridge.takeOverActiveSpace(3);
      expect(toRes.ok).toBe(true);
      spacesRef.current = [
        { id: 0, name: '我的空间', ownership: 'user' },
        { id: 3, name: '查询航班', ownership: 'agent' },
      ];
      await bridge.refreshSpaces();
      expect((await bridge.sendMouseInput({ kind: 'click', xRatio: 0.25, yRatio: 0.75 })).ok).toBe(true);
      expect((await bridge.sendKeyInput({ text: '你好' })).ok).toBe(true);
      expect((await bridge.navigatePage({ op: 'goto', url: 'https://example.com/a' })).ok).toBe(true);
      expect(mock.calls).toContain('takeOver:3');
      expect(mock.calls).toContain('mouse:3:click:0.25,0.75');
      expect(mock.calls).toContain('key:3:你好');
      expect(mock.calls).toContain('nav:3:goto:https://example.com/a');
    } finally {
      await bridge.destroy();
    }
  });

  it('手动 selectSpace 不会被旧 desiredSpaceName 弹回且会清空旧帧', async () => {
    const spacesRef = {
      current: [
        { id: 1, name: 'A', ownership: 'agent' },
        { id: 2, name: 'B', ownership: 'agent' },
      ] as EgoSpaceInfo[],
    };
    const mock = createMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      pipSupported: true,
    });

    try {
      bridge.setPreferredSpaceName('A');
      await bridge.refreshSpaces();
      expect(bridge.getState().activeSpaceId).toBe(1);
      expect(bridge.getState().followMode).toBe('auto');

      // 先抓一帧给 A
      const ok = await bridge.captureNow();
      expect(ok).toBe(true);
      expect(bridge.getLatestFrame()).not.toBeNull();

      // 手动切到 B：应进入 pinned、清空旧帧，且后续轮询不会被 A 弹回
      bridge.selectSpace(2);
      expect(bridge.getState().activeSpaceId).toBe(2);
      expect(bridge.getState().followMode).toBe('pinned');
      expect(bridge.getLatestFrame()).toBeNull();

      for (let i = 0; i < 3; i += 1) {
        const st = await bridge.refreshSpaces();
        expect(st.activeSpaceId).toBe(2);
        expect(st.activeSpaceName).toBe('B');
        expect(st.followMode).toBe('pinned');
      }
    } finally {
      await bridge.destroy();
    }
  });

  it('自动跟随优先活跃 agent 空间并响应新空间，锁定后不跳走', async () => {
    const spacesRef = {
      current: [{ id: 10, name: '历史接管', ownership: 'agentDelegatedToUser' }] as EgoSpaceInfo[],
    };
    const mock = createMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      pipSupported: true,
    });

    try {
      // 只有历史接管空间时暂时停留
      expect((await bridge.refreshSpaces()).activeSpaceId).toBe(10);

      // 一旦出现活跃 agent 空间，应立即切过去
      spacesRef.current = [
        { id: 10, name: '历史接管', ownership: 'agentDelegatedToUser' },
        { id: 20, name: '任务20', ownership: 'agent' },
      ];
      const st1 = await bridge.refreshSpaces();
      expect(st1.activeSpaceId).toBe(20);
      expect(st1.followMode).toBe('auto');

      // 新增更新的 agent 空间（更大 id），应自动跟切
      spacesRef.current = [
        { id: 10, name: '历史接管', ownership: 'agentDelegatedToUser' },
        { id: 20, name: '任务20', ownership: 'agent' },
        { id: 30, name: '任务30', ownership: 'agent' },
      ];
      expect((await bridge.refreshSpaces()).activeSpaceId).toBe(30);

      // 手动锁定任务20后，再新增任务40也不会跳走
      bridge.selectSpace(20);
      expect(bridge.getState().followMode).toBe('pinned');
      spacesRef.current = [
        ...spacesRef.current,
        { id: 40, name: '任务40', ownership: 'agent' },
      ];
      expect((await bridge.refreshSpaces()).activeSpaceId).toBe(20);

      // 恢复自动跟随后，立刻切回最新活跃 agent 空间（任务40）
      bridge.setAutoFollow();
      const stBack = await bridge.refreshSpaces();
      expect(stBack.followMode).toBe('auto');
      expect(stBack.activeSpaceId).toBe(40);
    } finally {
      await bridge.destroy();
    }
  });

  it('selectSpaceByName 支持已存在空间即切与延迟创建空间匹配锁定', async () => {
    const spacesRef = {
      current: [
        { id: 1, name: 'alpha', ownership: 'agent' },
        { id: 2, name: 'beta', ownership: 'agent' },
      ] as EgoSpaceInfo[],
    };
    const mock = createMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      pipSupported: true,
    });

    try {
      await bridge.refreshSpaces();
      // 已存在空间：立即切换并锁定
      bridge.selectSpaceByName('alpha');
      expect(bridge.getState().activeSpaceId).toBe(1);
      expect(bridge.getState().followMode).toBe('pinned');

      // 暂不存在的空间：创建后在下一轮轮询匹配并锁定
      bridge.selectSpaceByName('gamma');
      spacesRef.current = [
        ...spacesRef.current,
        { id: 3, name: 'gamma', ownership: 'agent' },
      ];
      const st = await bridge.refreshSpaces();
      expect(st.activeSpaceId).toBe(3);
      expect(st.activeSpaceName).toBe('gamma');
      expect(st.followMode).toBe('pinned');

      // 再新增空间也不会覆盖已被按名锁定的 gamma
      spacesRef.current = [
        ...spacesRef.current,
        { id: 4, name: 'delta', ownership: 'agent' },
      ];
      expect((await bridge.refreshSpaces()).activeSpaceId).toBe(3);
    } finally {
      await bridge.destroy();
    }
  });
});

describe('frame-annotation PNG 校验与落盘', () => {
  it('拒绝非法数据并正确保存带 data URL 前缀的 PNG', () => {
    const dir = makeTempDir('ego-anno-');
    expect(() => parsePngBase64('')).toThrow();
    expect(() => parsePngBase64('not-a-png')).toThrow();

    const saved = saveAnnotationPng(dir, `data:image/png;base64,${MINIMAL_PNG_B64}`);
    expect(existsSync(saved.path)).toBe(true);
    expect(saved.size).toBeGreaterThan(8);
    expect(readFileSync(saved.path).subarray(0, 4).toString('hex')).toBe('89504e47');
  });
});

describe('PreviewHttpServer 鉴权、SSE 与控制动作', () => {
  it('校验 token 并提供 /pip、/api/state、/api/frame、/api/events 与 /api/action', async () => {
    const spacesRef = {
      current: [{ id: 5, name: '实时测试', ownership: 'agent' }] as EgoSpaceInfo[],
    };
    const mock = createMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      pipSupported: true,
    });
    let pipOpen = false;
    const http = await startPreviewHttpServer({
      token: 'secret-token-123',
      bridge,
      onPipAction: (cmd) => {
        if (cmd === 'open') pipOpen = true;
        if (cmd === 'close') pipOpen = false;
        if (cmd === 'toggle') pipOpen = !pipOpen;
        bridge.setPipOpen(pipOpen);
        return { ok: true, open: pipOpen };
      },
    });

    try {
      // 无 token 返回 401
      const unauth = await fetch(`${http.origin}/api/state`);
      expect(unauth.status).toBe(401);

      // 无帧时 /api/frame 返回 204
      const noFrame = await fetch(`${http.origin}/api/frame?token=secret-token-123`);
      expect(noFrame.status).toBe(204);

      // /pip 返回紧凑 HTML
      const pipRes = await fetch(http.pipUrl);
      expect(pipRes.status).toBe(200);
      expect(await pipRes.text()).toContain('Ego Browser PiP');

      // 触发 togglePip 与 captureNow
      const toggleRes = await fetch(`${http.origin}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ego-Token': 'secret-token-123' },
        body: JSON.stringify({ action: 'togglePip' }),
      });
      expect(toggleRes.status).toBe(200);
      const toggleJson = (await toggleRes.json()) as { state: { pipOpen: boolean } };
      expect(toggleJson.state.pipOpen).toBe(true);

      await fetch(`${http.origin}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ego-Token': 'secret-token-123' },
        body: JSON.stringify({ action: 'captureNow' }),
      });
      const frameRes = await fetch(`${http.origin}/api/frame?token=secret-token-123`);
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get('content-type')).toBe('image/jpeg');

      // 测试交互与导航动作路由
      for (const body of [
        { action: 'mouseInput', kind: 'click', xRatio: 0.4, yRatio: 0.6 },
        { action: 'keyInput', text: 'abc' },
        { action: 'navigate', op: 'reload' },
        { action: 'takeOver' },
      ]) {
        const res = await fetch(`${http.origin}/api/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Ego-Token': 'secret-token-123' },
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(200);
      }

      // 验证 SSE 推送首条 state 事件
      const abort = new AbortController();
      const sseRes = await fetch(`${http.origin}/api/events?token=secret-token-123`, {
        signal: abort.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const chunk = await reader.read();
      const text = new TextDecoder().decode(chunk.value);
      expect(text).toContain('event: state');
      abort.abort();
    } finally {
      await http.close();
      await bridge.destroy();
    }
  });
});

describe('PipWindowManager 生命周期', () => {
  it('正确管理 open / toggle / close 与子进程 exit 回调', async () => {
    const dir = makeTempDir('ego-pip-');
    const fakeBin = join(dir, 'ego-pip-helper');
    writeFileSync(fakeBin, '#!/bin/sh\n');
    const statuses: boolean[] = [];

    class FakeProc extends EventEmitter {
      pid = 123;
      exitCode: number | null = null;
      killed = false;
      stderr = new EventEmitter();
      kill() {
        this.killed = true;
        this.exitCode = 0;
        this.emit('exit', 0);
        return true;
      }
    }

    let lastProc: FakeProc | null = null;
    const pip = new PipWindowManager({
      dataDir: dir,
      helperBinaryPath: fakeBin,
      spawnFn: (() => {
        lastProc = new FakeProc();
        return lastProc;
      }) as never,
      onStatusChange: (open) => statuses.push(open),
    });

    if (!pip.isSupported()) return;

    expect((await pip.open('http://127.0.0.1:9/pip')).open).toBe(true);
    expect(pip.isOpen()).toBe(true);
    expect(pip.close().open).toBe(false);
    expect(pip.isOpen()).toBe(false);
    expect(statuses).toEqual([true, false]);
    expect(lastProc).not.toBeNull();
    const pending = pip.open('http://127.0.0.1:9/pip');
    await pip.shutdown();
    expect((await pending).open).toBe(false);
    expect(pip.isOpen()).toBe(false);
  });
});

it('指令积压时保留退出通道，并在解析图片前拒绝超长输入', () => {
  expect(canQueueWorkerCommand(64, 0)).toBe(false);
  expect(canQueueWorkerCommand(64, 0, true)).toBe(true);
  expect(canQueueWorkerCommand(66, 0, true)).toBe(false);
  expect(canQueueWorkerCommand(0, 256 * 1024)).toBe(false);
  expect(() => parsePngBase64('A'.repeat(16 * 1024 * 1024 + 4))).toThrow('12 MiB');
});

describe('Sidecar Web 服务鉴权与上游代理', () => {
  it('校验 token、种下 cookie、注入 Sidecar bootstrap 并透传代理到 MCP 上游', async () => {
    const dir = makeTempDir('ego-sidecar-');
    const fakeUi = join(dir, 'ui.html');
    writeFileSync(fakeUi, '<!doctype html><html><head></head><body>sidecar</body></html>', 'utf-8');

    const spacesRef = {
      current: [{ id: 9, name: 'Sidecar空间', ownership: 'agent' }] as EgoSpaceInfo[],
    };
    const mock = createMockWorker(spacesRef);

    // MCP runtime 启动后会写入 runtime.json
    const runtime = await createEgoPreviewRuntime({
      dataDir: dir,
      uiHtmlPath: fakeUi,
      bridgeOptions: {
        workerFactory: async () => mock.worker,
        focusEgoFn: async () => {},
        pipSupported: true,
      },
    });
    expect(existsSync(join(dir, 'runtime.json'))).toBe(true);

    const sidecar = await startEgoUiSidecarServer({
      port: 0,
      token: 'sidecar-secret',
      dataDir: dir,
      uiHtmlPath: fakeUi,
    });

    try {
      const ping = await fetch(runtime.previewHttp.origin + '/api/ping', {
        headers: { 'x-ego-token': runtime.previewHttp.token },
      });
      expect(await ping.json()).toEqual({ ok: true });
      await Bun.sleep(60);
      expect(runtime.bridge.getState().connected).toBe(false);
      // 健康探针免鉴权
      const health = await fetch(`${sidecar.origin}/healthz`);
      expect(health.status).toBe(200);

      // 无 token 返回 401
      const unauth = await fetch(`${sidecar.origin}/`);
      expect(unauth.status).toBe(401);

      // 带 query token 访问 / 返回注入后的 ui.html 并下发 HttpOnly cookie
      const pageRes = await fetch(`${sidecar.origin}/?token=sidecar-secret`);
      expect(pageRes.status).toBe(200);
      const html = await pageRes.text();
      expect(html).toContain('__EBP_SIDECAR__');
      const setCookie = pageRes.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('ego_sidecar_token=');
      const cookiePair = setCookie.split(';')[0];

      // 凭 cookie 访问 /api/state 应成功代理到上游 MCP 服务
      const stateRes = await fetch(`${sidecar.origin}/api/state`, {
        headers: { Cookie: cookiePair },
      });
      expect(stateRes.status).toBe(200);

      // 凭 X-Sidecar-Token 调用 /api/action refreshSpaces 应看到上游空间
      const actRes = await fetch(`${sidecar.origin}/api/action`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sidecar-Token': 'sidecar-secret',
        },
        body: JSON.stringify({ action: 'refreshSpaces' }),
      });
      expect(actRes.status).toBe(200);
      const actJson = (await actRes.json()) as { ok: boolean; state: { activeSpaceName: string } };
      expect(actJson.ok).toBe(true);
      expect(actJson.state.activeSpaceName).toBe('Sidecar空间');
    } finally {
      await sidecar.close();
      await runtime.close();
      // 退出后 runtime.json 应自动清理
      expect(existsSync(join(dir, 'runtime.json'))).toBe(false);
    }
  });

  it('fallback 期间一旦 MCP 上游写入 runtime.json，自动断开旧 SSE 并切回上游代理', async () => {
    const dir = makeTempDir('ego-sidecar-recover-');
    const fakeUi = join(dir, 'ui.html');
    writeFileSync(fakeUi, '<!doctype html><html><head></head><body>recover</body></html>', 'utf-8');

    const fallbackSpaces = {
      current: [{ id: 1, name: 'Fallback空间', ownership: 'agent' }] as EgoSpaceInfo[],
    };
    const mcpSpaces = {
      current: [{ id: 99, name: '真实MCP上游空间', ownership: 'agent' }] as EgoSpaceInfo[],
    };
    const fallbackMock = createMockWorker(fallbackSpaces);
    const mcpMock = createMockWorker(mcpSpaces);

    const sidecar = await startEgoUiSidecarServer({
      port: 0,
      token: 'recover-token',
      dataDir: dir,
      uiHtmlPath: fakeUi,
      upstreamWatchIntervalMs: 80,
      bridgeOptions: {
        workerFactory: async () => fallbackMock.worker,
        focusEgoFn: async () => {},
        pipSupported: true,
      },
    });

    let runtime: Awaited<ReturnType<typeof createEgoPreviewRuntime>> | null = null;
    try {
      // 无 runtime.json 时应进入 fallback 并返回 Fallback空间
      const fbRes = await fetch(`${sidecar.origin}/api/action`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sidecar-Token': 'recover-token',
        },
        body: JSON.stringify({ action: 'refreshSpaces' }),
      });
      expect(fbRes.status).toBe(200);
      const fbJson = (await fbRes.json()) as { state: { activeSpaceName: string } };
      expect(fbJson.state.activeSpaceName).toBe('Fallback空间');

      // 建立连接到 fallback 的 SSE 流
      const sseRes = await fetch(`${sidecar.origin}/api/events?token=recover-token`);
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain('Fallback空间');

      // 启动真实 MCP 上游（写入 runtime.json）
      runtime = await createEgoPreviewRuntime({
        dataDir: dir,
        uiHtmlPath: fakeUi,
        bridgeOptions: {
          workerFactory: async () => mcpMock.worker,
          focusEgoFn: async () => {},
          pipSupported: true,
        },
      });

      // 等待 watcher 检测到新上游并主动断开旧 fallback SSE
      let closed = false;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const next = await Promise.race([
          reader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 400)
          ),
        ]);
        if (next.done) {
          closed = true;
          break;
        }
      }
      expect(closed).toBe(true);

      // 之后的新请求应透传到真实 MCP 上游
      const liveRes = await fetch(`${sidecar.origin}/api/action`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sidecar-Token': 'recover-token',
        },
        body: JSON.stringify({ action: 'refreshSpaces' }),
      });
      expect(liveRes.status).toBe(200);
      const liveJson = (await liveRes.json()) as { state: { activeSpaceName: string } };
      expect(liveJson.state.activeSpaceName).toBe('真实MCP上游空间');
    } finally {
      await sidecar.close();
      if (runtime) await runtime.close();
    }
  });
});

describe('MCP Server 工具与资源契约', () => {
  it('注册 ui:// 资源与 preview_ego / ego_get_state / ego_control / ego_save_annotation', async () => {
    const dir = makeTempDir('ego-mcp-');
    const fakeUi = join(dir, 'ui.html');
    writeFileSync(fakeUi, '<!doctype html><html><body>ok</body></html>', 'utf-8');

    const spacesRef = {
      current: [{ id: 2, name: 'MCP验证', ownership: 'agent' }] as EgoSpaceInfo[],
    };
    const mock = createMockWorker(spacesRef);

    const runtime = await createEgoPreviewRuntime({
      dataDir: dir,
      uiHtmlPath: fakeUi,
      bridgeOptions: {
        workerFactory: async () => mock.worker,
        focusEgoFn: async () => {},
        pipSupported: true,
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });

    try {
      await Promise.all([
        runtime.server.connect(serverTransport),
        client.connect(clientTransport),
      ]);

      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain('preview_ego');
      expect(names).toContain('ego_get_state');
      expect(names).toContain('ego_control');
      expect(names).toContain('ego_save_annotation');

      const previewRes = await client.callTool({ name: 'preview_ego', arguments: {} });
      const sc = previewRes.structuredContent as {
        streamOrigin: string;
        token: string;
        state: { activeSpaceId: number | null; status: string };
      };
      expect(sc.streamOrigin).toBe(runtime.previewHttp.origin);
      expect(sc.token).toBe(runtime.previewHttp.token);
      expect(sc.state.activeSpaceId).toBe(2);

      const res = await client.readResource({ uri: 'ui://ego-browser-preview/app.html' });
      expect(res.contents[0].mimeType).toBe('text/html;profile=mcp-app');

      const annoRes = await client.callTool({
        name: 'ego_save_annotation',
        arguments: { pngBase64: `data:image/png;base64,${MINIMAL_PNG_B64}` },
      });
      const annoSc = annoRes.structuredContent as { ok: boolean; path: string };
      expect(annoSc.ok).toBe(true);
      expect(existsSync(annoSc.path)).toBe(true);

      // 验证 runtime.json 被意外删除后，调用 preview_ego 可立即自愈重建
      const runtimePath = join(dir, 'runtime.json');
      expect(existsSync(runtimePath)).toBe(true);
      unlinkSync(runtimePath);
      expect(existsSync(runtimePath)).toBe(false);

      await client.callTool({ name: 'preview_ego', arguments: { spaceName: 'MCP验证' } });
      expect(existsSync(runtimePath)).toBe(true);
      const healed = JSON.parse(readFileSync(runtimePath, 'utf-8')) as {
        port: number;
        token: string;
        pid: number;
      };
      expect(healed.port).toBe(runtime.previewHttp.port);
      expect(healed.token).toBe(runtime.previewHttp.token);
      expect(healed.pid).toBe(process.pid);

      // 验证新增 ego_control 动作：setQuality 与 reportClientView
      const qualityRes = await client.callTool({
        name: 'ego_control',
        arguments: { action: 'setQuality', quality: 'ultra' },
      });
      const qualitySc = qualityRes.structuredContent as { ok: boolean; state: { qualityPreset: string } };
      expect(qualitySc.ok).toBe(true);
      expect(qualitySc.state.qualityPreset).toBe('ultra');

      const viewRes = await client.callTool({
        name: 'ego_control',
        arguments: {
          action: 'reportClientView',
          clientId: 'pane-mcp-test',
          surface: 'pane',
          visible: true,
          physicalWidth: 2400,
          physicalHeight: 1600,
        },
      });
      const viewSc = viewRes.structuredContent as { ok: boolean };
      expect(viewSc.ok).toBe(true);
    } finally {
      await client.close();
      await runtime.close();
    }
  });
});

/** 构造带合法 SOF0 尺寸头的极简 JPEG Buffer */
function makeJpegWithSize(width: number, height: number): Buffer {
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0, len=11, precision=8
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

/** 构造带合法 IHDR 尺寸头的极简 PNG Buffer */
function makePngWithSize(width: number, height: number, extraPayloadBytes = 0): Buffer {
  const header = Buffer.alloc(24 + extraPayloadBytes);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'ascii');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

/** 创建支持实时 onFrame 推流与 pollMeta 的可控 Mock Worker */
function createPushMockWorker(spacesRef: { current: EgoSpaceInfo[] }) {
  const calls: string[] = [];
  const startOptions: Array<{ spaceId: number; intervalMs: number; options?: ScreencastStartOptions }> = [];
  const captureCalls: Array<{ spaceId: number; format?: string; quality?: number }> = [];
  const listeners = new Set<(frame: WorkerPushedFrame) => void>();
  let epoch = 0;

  let customCaptureHandler:
    | ((
        spaceId: number,
        tabLabel: string | undefined,
        format?: 'jpeg' | 'png',
        quality?: number
      ) => Promise<{
        ok: boolean;
        data?: string;
        format?: 'jpeg' | 'png';
        durationMs?: number;
        width?: number;
        height?: number;
        label?: string;
        title?: string;
        url?: string;
        error?: string;
      }>)
    | null = null;

  const worker: WorkerClient = {
    async poll() {
      calls.push('poll');
      return { ok: true, spaces: spacesRef.current };
    },
    async pollMeta(spaceId) {
      calls.push(`pollMeta:${String(spaceId ?? '')}`);
      const hasSpace = typeof spaceId === 'number' && spacesRef.current.some((s) => s.id === spaceId && s.ownership !== 'user');
      return {
        ok: true,
        spaces: spacesRef.current,
        tabs: hasSpace
          ? [{ label: 'p1', title: '测试页', url: 'https://example.com/page', active: true }]
          : undefined,
        tabsSpaceId: hasSpace ? spaceId : undefined,
      };
    },
    async getTabs(spaceId) {
      calls.push(`getTabs:${spaceId}`);
      return {
        ok: true,
        tabs: [{ label: 'p1', title: '测试页', url: 'https://example.com/page', active: true }],
      };
    },
    async startScreencast(spaceId, tabLabel, intervalMs, options) {
      epoch += 1;
      calls.push(`startScreencast:${spaceId}:${options?.maxWidth ?? 0}x${options?.maxHeight ?? 0}:q${options?.quality ?? 0}:nth${options?.everyNthFrame ?? 0}`);
      startOptions.push({ spaceId, intervalMs, options });
      return {
        ok: true,
        castEpoch: epoch,
        label: tabLabel || 'p1',
        title: '测试页',
        url: 'https://example.com/page',
        tabs: [{ label: 'p1', title: '测试页', url: 'https://example.com/page', active: true }],
      };
    },
    async pollFrames() {
      calls.push('pollFrames');
      return { ok: true, frames: [] };
    },
    async stopScreencast() {
      epoch += 1;
      calls.push('stopScreencast');
    },
    async captureOnce(spaceId, tabLabel, format, quality) {
      calls.push(`captureOnce:${spaceId}:${format ?? 'jpeg'}:${quality ?? ''}`);
      captureCalls.push({ spaceId, format, quality });
      if (customCaptureHandler) {
        return customCaptureHandler(spaceId, tabLabel, format, quality);
      }
      const buf = format === 'png' ? makePngWithSize(2376, 1744) : makeJpegWithSize(1635, 1200);
      return {
        ok: true,
        data: buf.toString('base64'),
        format: format ?? 'jpeg',
        durationMs: 40,
        width: 1188,
        height: 872,
        label: tabLabel || 'p1',
        title: '测试页',
        url: 'https://example.com/page',
      };
    },
    async bringToFront(spaceId, tabLabel) {
      calls.push(`bringToFront:${spaceId}:${tabLabel ?? ''}`);
      return { ok: true, label: tabLabel || 'p1' };
    },
    async handOff(spaceId, tabLabel) {
      epoch += 1;
      calls.push(`handOff:${spaceId}:${tabLabel ?? ''}`);
      return { ok: true };
    },
    async takeOver(spaceId) {
      calls.push(`takeOver:${spaceId}`);
      return { ok: true };
    },
    async mouseInput(params) {
      calls.push(`mouse:${params.spaceId}:${params.kind}`);
      return { ok: true };
    },
    async keyInput(params) {
      calls.push(`key:${params.spaceId}:${params.text ?? params.chord ?? ''}`);
      return { ok: true };
    },
    async navigate(params) {
      calls.push(`nav:${params.spaceId}:${params.op}`);
      return { ok: true, url: params.url || 'https://example.com/page' };
    },
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {
      calls.push('close');
    },
  };

  return {
    worker,
    calls,
    startOptions,
    captureCalls,
    getCurrentEpoch: () => epoch,
    setCaptureHandler(fn: typeof customCaptureHandler) {
      customCaptureHandler = fn;
    },
    pushFrame(frame: Partial<WorkerPushedFrame> & { data: string; spaceId: number }) {
      const full: WorkerPushedFrame = {
        castEpoch: frame.castEpoch ?? epoch,
        spaceId: frame.spaceId,
        label: frame.label ?? 'p1',
        format: frame.format ?? 'jpeg',
        data: frame.data,
        width: frame.width ?? 1188,
        height: frame.height ?? 872,
        ts: frame.ts ?? Date.now(),
      };
      for (const l of listeners) l(full);
    },
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 1500, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

describe('v1.3.0 提速高清架构核心机制', () => {
  it('帧率与 everyNthFrame 源头映射正确且严禁 nth=1，2560 超清档强制 nth>=3', () => {
    expect(mapIntervalToEveryNth(333)).toBe(12);
    expect(mapIntervalToEveryNth(125)).toBe(6);
    expect(mapIntervalToEveryNth(66)).toBe(4);
    expect(mapIntervalToEveryNth(42)).toBe(2);
    // 向后兼容旧档位，且永不返回 1
    expect(mapIntervalToEveryNth(250)).toBeGreaterThanOrEqual(2);
    expect(mapIntervalToEveryNth(400)).toBeGreaterThanOrEqual(2);
    expect(mapIntervalToEveryNth(800)).toBeGreaterThanOrEqual(2);
    expect(mapIntervalToEveryNth(16)).toBe(2);

    const ultra24 = resolveScreencastProfile({
      qualityPreset: 'ultra',
      intervalMs: 42,
      standby: false,
      pipOnly: false,
      maxPanePhysicalWidth: 2560,
      maxPanePhysicalHeight: 1600,
    });
    expect(ultra24.maxWidth).toBe(2560);
    expect(ultra24.maxHeight).toBe(1600);
    expect(ultra24.quality).toBe(92);
    expect(ultra24.everyNthFrame).toBeGreaterThanOrEqual(3);
  });

  it('JPEG SOF / PNG IHDR 解析准确，且 state.frameWidth 严格锚定 CSS 视口不随物理像素翻倍', async () => {
    const jpegBuf = makeJpegWithSize(1635, 1200);
    const pngBuf = makePngWithSize(2376, 1744);
    expect(parseImageDimensions(jpegBuf)).toEqual({ format: 'jpeg', width: 1635, height: 1200 });
    expect(parseImageDimensions(pngBuf)).toEqual({ format: 'png', width: 2376, height: 1744 });
    expect(parseImageDimensions(Buffer.from('not-an-image'))).toBeNull();

    const spacesRef = { current: [{ id: 1, name: '高清任务', ownership: 'agent' }] as EgoSpaceInfo[] };
    const mock = createPushMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      activeMetaPollMs: 500,
      stillSharpenDelayMs: 60,
      sharpenEchoLockMs: 200,
      pipSupported: true,
    });
    const http = await startPreviewHttpServer({
      token: 'hd-token',
      bridge,
      onPipAction: () => ({ ok: true, open: false }),
    });

    try {
      expect(bridge.getState().intervalMs).toBe(66);
      expect(bridge.getState().qualityPreset).toBe('auto');

      bridge.reportClientView({
        clientId: 'pane-1',
        surface: 'pane',
        visible: true,
        physicalWidth: 2376,
        physicalHeight: 1744,
      });

      await waitFor(() => mock.startOptions.length >= 1);
      // 推流模式下宿主不调用 pollFrames，且慢循环走 pollMeta
      expect(mock.calls.some((c) => c.startsWith('pollMeta:'))).toBe(true);
      expect(mock.calls).not.toContain('pollFrames');

      // 推送一帧 CSS 1188×872、物理 1635×1200 的 JPEG
      mock.pushFrame({
        spaceId: 1,
        data: jpegBuf.toString('base64'),
        width: 1188,
        height: 872,
      });
      const stJpeg = bridge.getState();
      expect(stJpeg.frameWidth).toBe(1188);
      expect(stJpeg.frameHeight).toBe(872);
      expect(stJpeg.imageWidth).toBe(1635);
      expect(stJpeg.imageHeight).toBe(1200);
      expect(stJpeg.frameFormat).toBe('jpeg');

      // 幽灵旧 castEpoch 帧应被直接丢弃
      const seqBeforeGhost = stJpeg.frameSeq;
      mock.pushFrame({
        spaceId: 1,
        castEpoch: mock.getCurrentEpoch() + 99,
        data: jpegBuf.toString('base64'),
        width: 999,
        height: 999,
      });
      expect(bridge.getState().frameSeq).toBe(seqBeforeGhost);

      // 静止超过 60ms 后自动保活补抓原生 2376×1744 PNG（且不调用 stopScreencast）
      await waitFor(() => bridge.getState().frameFormat === 'png');
      const stPng = bridge.getState();
      expect(stPng.frameWidth).toBe(1188);
      expect(stPng.frameHeight).toBe(872);
      expect(stPng.imageWidth).toBe(2376);
      expect(stPng.imageHeight).toBe(1744);
      expect(mock.calls).not.toContain('stopScreencast');

      // 校验 /api/frame 动态 Content-Type 与元数据头
      const frameRes = await fetch(`${http.origin}/api/frame?token=hd-token`);
      expect(frameRes.status).toBe(200);
      expect(frameRes.headers.get('content-type')).toBe('image/png');
      expect(frameRes.headers.get('x-frame-format')).toBe('png');
      expect(frameRes.headers.get('x-frame-width')).toBe('1188');
      expect(frameRes.headers.get('x-frame-height')).toBe('872');
      expect(frameRes.headers.get('x-image-width')).toBe('2376');
      expect(frameRes.headers.get('x-image-height')).toBe('1744');
    } finally {
      await http.close();
      await bridge.destroy();
    }
  });

  it('多端可见性仲裁：Retina 分桶、PiP 豁免防误降频、全隐藏超时待机与 SSE/TTL 清理', async () => {
    const spacesRef = { current: [{ id: 1, name: '多端测试', ownership: 'agent' }] as EgoSpaceInfo[] };
    const mock = createPushMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      hiddenStandbyDelayMs: 60,
      clientViewTtlMs: 220,
      stillSharpenDelayMs: 50,
      pipSupported: true,
    });
    const http = await startPreviewHttpServer({
      token: 'arb-token',
      bridge,
      onPipAction: () => ({ ok: true, open: false }),
    });

    try {
      // 1. 小主面板 -> auto 分桶到 1280×800 q=75
      bridge.reportClientView({
        clientId: 'pane-small',
        surface: 'pane',
        visible: true,
        physicalWidth: 1100,
        physicalHeight: 720,
      });
      expect(bridge.getEffectiveScreencastProfile()).toMatchObject({
        maxWidth: 1280,
        maxHeight: 800,
        quality: 75,
        tier: 'standard',
      });

      // 2. 主面板拉宽到 Retina -> auto 升桶到 1920×1200 q=86（动时上限）
      bridge.reportClientView({
        clientId: 'pane-small',
        surface: 'pane',
        visible: true,
        physicalWidth: 2400,
        physicalHeight: 1600,
      });
      expect(bridge.getEffectiveScreencastProfile()).toMatchObject({
        maxWidth: 1920,
        maxHeight: 1200,
        quality: 86,
        tier: 'hd',
      });

      // 3. 主面板隐藏但独立 PiP 可见：降为 1280×800 q=75，绝不降入 1 FPS 待机，且豁免 PNG 补抓
      bridge.setPipOpen(true);
      bridge.reportClientView({ clientId: 'pane-small', surface: 'pane', visible: false });
      bridge.reportClientView({
        clientId: 'pip-1',
        surface: 'pip',
        visible: true,
        physicalWidth: 760,
        physicalHeight: 510,
      });
      await new Promise((r) => setTimeout(r, 90));
      const pipProfile = bridge.getEffectiveScreencastProfile();
      expect(pipProfile).toMatchObject({
        maxWidth: 1280,
        maxHeight: 800,
        quality: 75,
        tier: 'standard',
      });
      expect(pipProfile.minFrameIntervalMs).toBe(66);
      expect(mock.captureCalls.some((c) => c.format === 'png')).toBe(false);

      // 4. 关闭 PiP 且无任何可见端：满 60ms 延迟后降为 1 FPS 待机
      bridge.setPipOpen(false);
      bridge.removeClientView('pip-1');
      await waitFor(() => bridge.getEffectiveScreencastProfile().tier === 'standby');
      expect(bridge.getEffectiveScreencastProfile()).toMatchObject({
        maxWidth: 1280,
        maxHeight: 800,
        everyNthFrame: 30,
        minFrameIntervalMs: 1000,
        tier: 'standby',
      });

      // 5. SSE 断开自动清理对应 clientId 记录（先刷新 pane-small 避免 TTL 干扰）
      bridge.reportClientView({ clientId: 'pane-small', surface: 'pane', visible: false });
      const abort = new AbortController();
      const sseRes = await fetch(`${http.origin}/api/events?token=arb-token&clientId=pane-sse`, {
        signal: abort.signal,
      });
      expect(sseRes.status).toBe(200);
      const sseReader = sseRes.body!.getReader();
      await sseReader.read();
      await fetch(`${http.origin}/api/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ego-Token': 'arb-token' },
        body: JSON.stringify({
          action: 'reportClientView',
          clientId: 'pane-sse',
          surface: 'pane',
          visible: true,
          physicalWidth: 2000,
          physicalHeight: 1300,
        }),
      });
      expect(bridge.getEffectiveScreencastProfile().tier).toBe('hd');
      await sseReader.cancel().catch(() => {});
      abort.abort();
      // SSE 断开后 pane-sse 被移除，剩余不可见的 pane-small 在 60ms 后进入 standby
      await waitFor(() => bridge.getEffectiveScreencastProfile().tier === 'standby');

      // 6. 无 SSE 绑定的孤儿视图超过 TTL (220ms) 后自动清理（回到默认兼容主面板档位）
      await waitFor(() => bridge.getEffectiveScreencastProfile().tier === 'hd', 800);

      // 7. 校验 /pip 页面包含客户端帧率门控与视图上报
      const pipHtml = await (await fetch(http.pipUrl)).text();
      expect(pipHtml).toContain('schedulePipFrameLoad');
      expect(pipHtml).toContain('reportClientView');
      expect(pipHtml).toContain("surface: 'pip'");
    } finally {
      await http.close();
      await bridge.destroy();
    }
  });

  it('Step 3 回声锁：保护窗内忽略单帧回声、连续 >=2 帧或用户交互立即解锁', async () => {
    const spacesRef = { current: [{ id: 1, name: '回声锁测试', ownership: 'agent' }] as EgoSpaceInfo[] };
    const mock = createPushMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      stillSharpenDelayMs: 40,
      sharpenEchoLockMs: 300,
      defaultIntervalMs: 42,
      pipSupported: true,
    });

    try {
      bridge.reportClientView({
        clientId: 'pane-echo',
        surface: 'pane',
        visible: true,
        physicalWidth: 2400,
        physicalHeight: 1600,
      });
      await waitFor(() => bridge.getState().frameFormat === 'png');
      const pngSeq = bridge.getState().frameSeq;
      const jpegB64 = makeJpegWithSize(1635, 1200).toString('base64');

      // 保护窗内第 1 帧无交互回声 JPEG 应被忽略，保持 PNG
      mock.pushFrame({ spaceId: 1, data: jpegB64 });
      expect(bridge.getState().frameSeq).toBe(pngSeq);
      expect(bridge.getState().frameFormat).toBe('png');

      // 连续第 2 帧真实变化应立即解除锁并恢复 JPEG 推流
      await new Promise((r) => setTimeout(r, 50));
      mock.pushFrame({ spaceId: 1, data: jpegB64 });
      expect(bridge.getState().frameSeq).toBe(pngSeq + 1);
      expect(bridge.getState().frameFormat).toBe('jpeg');

      // 再次静止补 PNG 后，用户发起鼠标点击应立即解锁，单帧即放行
      await waitFor(() => bridge.getState().frameFormat === 'png');
      const pngSeq2 = bridge.getState().frameSeq;
      expect((await bridge.sendMouseInput({ kind: 'click', xRatio: 0.5, yRatio: 0.5 })).ok).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      mock.pushFrame({ spaceId: 1, data: jpegB64 });
      expect(bridge.getState().frameSeq).toBe(pngSeq2 + 1);
      expect(bridge.getState().frameFormat).toBe('jpeg');
    } finally {
      await bridge.destroy();
    }
  });

  it('Step 3 过期 PNG 丢弃与慢页/大图自动降级为 JPEG q=94', async () => {
    const spacesRef = { current: [{ id: 1, name: '降级测试', ownership: 'agent' }] as EgoSpaceInfo[] };
    const mock = createPushMockWorker(spacesRef);
    const jpegB64 = makeJpegWithSize(1635, 1200).toString('base64');
    const pngB64 = makePngWithSize(2376, 1744).toString('base64');

    let releaseDelayedPng: (() => void) | null = null;
    let mode: 'delay-expire' | 'slow-png' | 'huge-png' = 'delay-expire';

    mock.setCaptureHandler(async (_spaceId, tabLabel, format, quality) => {
      if (format === 'png' && mode === 'delay-expire') {
        await new Promise<void>((res) => {
          releaseDelayedPng = res;
        });
        return { ok: true, data: pngB64, format: 'png', durationMs: 40, width: 1188, height: 872, label: tabLabel || 'p1' };
      }
      if (format === 'png' && mode === 'slow-png') {
        return { ok: true, data: pngB64, format: 'png', durationMs: 240, width: 1188, height: 872, label: tabLabel || 'p1' };
      }
      if (format === 'png' && mode === 'huge-png') {
        // 超过 1.5MB 的超大 PNG
        const hugePng = makePngWithSize(2376, 1744, 1_650_000).toString('base64');
        return { ok: true, data: hugePng, format: 'png', durationMs: 60, width: 1188, height: 872, label: tabLabel || 'p1' };
      }
      return {
        ok: true,
        data: jpegB64,
        format: 'jpeg',
        durationMs: 25,
        width: 1188,
        height: 872,
        label: tabLabel || 'p1',
        title: '测试页',
        url: 'https://example.com/page',
      };
    });

    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      stillSharpenDelayMs: 40,
      sharpenEchoLockMs: 50,
      defaultIntervalMs: 42,
      pipSupported: true,
    });

    try {
      bridge.reportClientView({
        clientId: 'pane-exp',
        surface: 'pane',
        visible: true,
        physicalWidth: 2400,
        physicalHeight: 1600,
      });

      // 1. 等到过期测试 PNG 发起后，在其返回前推送一帧新动态 JPEG 推进 frameSeq
      await waitFor(() => releaseDelayedPng !== null);
      await new Promise((r) => setTimeout(r, 50));
      mock.pushFrame({ spaceId: 1, data: jpegB64 });
      const seqAfterDynamic = bridge.getState().frameSeq;
      releaseDelayedPng!();
      releaseDelayedPng = null;
      await new Promise((r) => setTimeout(r, 20));
      // 过期 PNG 必须被丢弃，画面不倒流
      expect(bridge.getState().frameSeq).toBe(seqAfterDynamic);
      expect(bridge.getState().frameFormat).toBe('jpeg');

      // 2. 切换为超大 PNG (>1.5MB) -> 立即当场降级重抓 jpeg q=94
      mode = 'huge-png';
      mock.captureCalls.length = 0;
      await new Promise((r) => setTimeout(r, 50));
      mock.pushFrame({ spaceId: 1, data: jpegB64 });
      await waitFor(() => mock.captureCalls.some((c) => c.format === 'jpeg' && c.quality === 94));
      expect(bridge.getState().frameFormat).toBe('jpeg');

      // 3. 同一 URL 再次静止时已记住降级，不再尝试 PNG，直接发 jpeg q=94
      mock.captureCalls.length = 0;
      await new Promise((r) => setTimeout(r, 70));
      mock.pushFrame({ spaceId: 1, data: jpegB64 });
      await waitFor(() => mock.captureCalls.some((c) => c.format === 'jpeg' && c.quality === 94));
      expect(mock.captureCalls.some((c) => c.format === 'png')).toBe(false);

      // 4. 切换到新 URL 后测试慢页 (>180ms) PNG 自动记住降级，下次静止直接走 jpeg q=94
      mode = 'slow-png';
      expect((await bridge.navigatePage({ op: 'goto', url: 'https://example.com/slow-page' })).ok).toBe(true);
      mock.captureCalls.length = 0;
      await new Promise((r) => setTimeout(r, 50));
      mock.pushFrame({ spaceId: 1, data: jpegB64 });
      await waitFor(() => mock.captureCalls.some((c) => c.format === 'png'));
      mock.captureCalls.length = 0;
      await new Promise((r) => setTimeout(r, 70));
      mock.pushFrame({ spaceId: 1, data: jpegB64 });
      await waitFor(() => mock.captureCalls.some((c) => c.format === 'jpeg' && c.quality === 94));
      expect(mock.captureCalls.some((c) => c.format === 'png')).toBe(false);
    } finally {
      await bridge.destroy();
    }
  });

  it('宿主帧率门控尾帧补偿：standard 档 < gateMs 连续推帧后静止，最终尾帧必达且跳过中间帧', async () => {
    const spacesRef = { current: [{ id: 1, name: '尾帧补偿测试', ownership: 'agent' }] as EgoSpaceInfo[] };
    const mock = createPushMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      defaultIntervalMs: 125, // 8 FPS -> gateMs = 121ms
      defaultQualityPreset: 'standard', // 无 350ms PNG 补抓，更依赖尾帧补偿
      pipSupported: true,
    });

    try {
      bridge.reportClientView({
        clientId: 'pane-trail',
        surface: 'pane',
        visible: true,
        physicalWidth: 1200,
        physicalHeight: 800,
      });
      await waitFor(() => mock.startOptions.length >= 1);

      const frame1 = makeJpegWithSize(1200, 760).toString('base64');
      const frameMid = makeJpegWithSize(1240, 780).toString('base64');
      const frameFinal = makeJpegWithSize(1280, 800).toString('base64');

      // 第 1 帧立即落地
      mock.pushFrame({ spaceId: 1, data: frame1, width: 1200, height: 760 });
      const seqAfterFirst = bridge.getState().frameSeq;
      expect(bridge.getState().imageWidth).toBe(1200);

      // 20ms 内连续推送中间帧与最终帧后页面彻底静止（均落在 < gateMs=121ms 内）
      await new Promise((r) => setTimeout(r, 15));
      mock.pushFrame({ spaceId: 1, data: frameMid, width: 1200, height: 760 });
      mock.pushFrame({ spaceId: 1, data: frameFinal, width: 1200, height: 760 });
      // 门控窗内尚未立刻刷新
      expect(bridge.getState().frameSeq).toBe(seqAfterFirst);
      expect(bridge.getState().imageWidth).toBe(1200);

      // 门控到期后，仅补偿落地最终尾帧（frameFinal），中间帧被合并跳过且不丢失动作终态
      await waitFor(() => bridge.getState().imageWidth === 1280, 500);
      expect(bridge.getState().frameSeq).toBe(seqAfterFirst + 1);
      expect(bridge.getState().imageHeight).toBe(800);
      // 确认 standard 档不会触发 PNG 补抓
      expect(mock.captureCalls.some((c) => c.format === 'png')).toBe(false);
    } finally {
      await bridge.destroy();
    }
  });

  it('Worker 脚本端到端闭环：pollMeta 零触碰 user、非阻塞导航 CDP、move/wheel 原位合并与 framePump 互斥推流', async () => {
    const dir = makeTempDir('ego-worker-');
    const sockPath = join(dir, 'worker.sock');
    const script = buildWorkerScript(sockPath);

    // 静态安全红线断言：无阻塞 waitUntil、不传 optimizeForSpeed 参数、使用非阻塞 CDP 导航
    expect(script).not.toContain('waitUntil');
    expect(script).not.toMatch(/optimizeForSpeed\s*:/);
    expect(script).toContain('Page.reload');
    expect(script).toContain('Page.navigate');
    expect(script).toContain('writableNeedDrain');

    const cdpCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const usedSpaceIds: number[] = [];
    let pendingScreencastEvents: Array<{ method: string; params: Record<string, unknown> }> = [];

    let pumpCount = 0;
    const mockPage = {
      async cdp(method: string, params: Record<string, unknown>) {
        cdpCalls.push({ method, params });
        if (method === 'Input.dispatchMouseEvent') {
          await new Promise((r) => setTimeout(r, 15));
        }
        if (method === 'Page.captureScreenshot') {
          return { data: makePngWithSize(2000, 1200).toString('base64') };
        }
        return {};
      },
      async events() {
        pumpCount++;
        const batch = pendingScreencastEvents;
        pendingScreencastEvents = [];
        return batch;
      },
      keyboard: {
        async press() {},
      },
    };

    const mockTask = {
      async tabs() {
        return [{ label: 'p1', title: '主页', url: 'https://example.com', active: true }];
      },
      page() {
        return mockPage;
      },
      async handOff() {},
    };

    const spaces = [
      { id: 0, name: '用户空间', ownership: 'user' },
      { id: 5, name: 'Agent空间', ownership: 'agent' },
    ];

    const received: Array<Record<string, unknown>> = [];
    let clientSock: import('node:net').Socket | null = null;
    const ready = Promise.withResolvers<void>();

    const server = createServer((conn) => {
      clientSock = conn;
      let buf = '';
      conn.on('data', (d) => {
        buf += d.toString();
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const obj = JSON.parse(line) as Record<string, unknown>;
          received.push(obj);
          if (obj.type === 'ready') ready.resolve();
        }
      });
    });

    await new Promise<void>((res) => server.listen(sockPath, res));

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...vals: unknown[]) => Promise<void>;
    const runner = new AsyncFunction('listTaskSpaces', 'useTaskSpace', 'takeOverTaskSpace', script);

    const runPromise = runner(
      async () => spaces,
      async (id: number) => {
        usedSpaceIds.push(id);
        return mockTask;
      },
      async () => {}
    );

    const sendRaw = (obj: Record<string, unknown>) => {
      clientSock!.write(`${JSON.stringify(obj)}\n`);
    };
    const waitReply = async (id: number) => {
      await waitFor(() => received.some((m) => m.id === id));
      return received.find((m) => m.id === id)!;
    };

    try {
      await ready.promise;

      // 1. pollMeta 传入 user 空间 ID 0：严禁调用 useTaskSpace(0)
      sendRaw({ id: 1, cmd: 'pollMeta', spaceId: 0 });
      const r1 = await waitReply(1);
      expect(r1.ok).toBe(true);
      expect(r1.tabs).toBeUndefined();
      expect(usedSpaceIds).not.toContain(0);

      // 2. pollMeta 传入 agent 空间 ID 5：一次返回 spaces + tabs
      sendRaw({ id: 2, cmd: 'pollMeta', spaceId: 5 });
      const r2 = await waitReply(2);
      expect(r2.ok).toBe(true);
      expect(r2.tabsSpaceId).toBe(5);
      expect(Array.isArray(r2.tabs)).toBe(true);

      // 3. startScreencast 启动并推送多帧：验证全部帧立即 ACK 且仅推送最后一帧
      sendRaw({
        id: 3,
        cmd: 'startScreencast',
        spaceId: 5,
        maxWidth: 1920,
        maxHeight: 1200,
        quality: 86,
        everyNthFrame: 1, // 测试 Worker 内部硬兜底，严禁 nth=1
      });
      const r3 = await waitReply(3);
      expect(r3.ok).toBe(true);
      const startCall = cdpCalls.find((c) => c.method === 'Page.startScreencast');
      expect(startCall?.params.everyNthFrame).toBe(2);

      const frameJpeg = makeJpegWithSize(1635, 1200).toString('base64');
      pendingScreencastEvents = [
        {
          method: 'Page.screencastFrame',
          params: { sessionId: 101, data: frameJpeg, metadata: { deviceWidth: 1188, deviceHeight: 872 } },
        },
        {
          method: 'Page.screencastFrame',
          params: { sessionId: 102, data: frameJpeg, metadata: { deviceWidth: 1188, deviceHeight: 872 } },
        },
      ];
      await waitFor(() => received.some((m) => m.type === 'frame'));
      const ackIds = cdpCalls
        .filter((c) => c.method === 'Page.screencastFrameAck')
        .map((c) => c.params.sessionId);
      expect(ackIds).toEqual([101, 102]);
      const pushedFrames = received.filter((m) => m.type === 'frame');
      expect(pushedFrames).toHaveLength(1);
      expect(pushedFrames[0].castEpoch).toBe(r3.castEpoch);

      // 4. 非阻塞 navigate reload / goto 走 CDP
      sendRaw({ id: 4, cmd: 'navigate', spaceId: 5, op: 'reload' });
      expect((await waitReply(4)).ok).toBe(true);
      sendRaw({ id: 5, cmd: 'navigate', spaceId: 5, op: 'goto', url: 'example.com/fast' });
      const r5 = await waitReply(5);
      expect(r5.ok).toBe(true);
      expect(r5.url).toBe('https://example.com/fast');
      expect(cdpCalls.some((c) => c.method === 'Page.reload')).toBe(true);
      expect(cdpCalls.some((c) => c.method === 'Page.navigate' && c.params.url === 'https://example.com/fast')).toBe(true);

      // 5. 连续 wheel 同批次入队应原位合并累加 deltaY 并立即应答被合并的旧指令
      cdpCalls.length = 0;
      const wheelBatch = [
        { id: 10, cmd: 'mouseInput', spaceId: 5, kind: 'wheel', xRatio: 0.5, yRatio: 0.5, deltaX: 0, deltaY: 30 },
        { id: 11, cmd: 'mouseInput', spaceId: 5, kind: 'wheel', xRatio: 0.5, yRatio: 0.5, deltaX: 0, deltaY: 45 },
        { id: 12, cmd: 'mouseInput', spaceId: 5, kind: 'wheel', xRatio: 0.5, yRatio: 0.5, deltaX: 0, deltaY: 25 },
      ];
      clientSock!.write(`${wheelBatch.map((m) => JSON.stringify(m)).join('\n')}\n`);
      const [rw10, rw11, rw12] = await Promise.all([waitReply(10), waitReply(11), waitReply(12)]);
      expect(rw10.ok).toBe(true);
      expect(rw11.ok).toBe(true);
      expect(rw12.ok).toBe(true);
      const wheelCdp = cdpCalls.filter((c) => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseWheel');
      expect(wheelCdp).toHaveLength(1);
      expect(wheelCdp[0].params.deltaY).toBe(100);

      // 6. captureOnce('png') 保持 screencast 活跃复用 page，不传 optimizeForSpeed，并回传 CSS 视口尺寸
      cdpCalls.length = 0;
      sendRaw({ id: 13, cmd: 'captureOnce', spaceId: 5, tabLabel: 'p1', format: 'png' });
      const r13 = await waitReply(13);
      expect(r13.ok).toBe(true);
      expect(r13.format).toBe('png');
      expect(r13.width).toBe(1188);
      expect(r13.height).toBe(872);
      const shotCall = cdpCalls.find((c) => c.method === 'Page.captureScreenshot');
      expect(shotCall?.params).toEqual({ format: 'png' });

      sendRaw({ id: 14, cmd: 'startScreencast', spaceId: 5, standby: true, everyNthFrame: 30 });
      expect((await waitReply(14)).ok).toBe(true);
      const before = pumpCount;
      await Bun.sleep(240);
      expect(pumpCount).toBe(before);
      sendRaw({ id: 15, cmd: 'startScreencast', spaceId: 5, standby: false });
      await waitReply(15);
      await waitFor(() => pumpCount > before);

      // 7. 优雅退出
      sendRaw({ id: 99, cmd: 'exit' });
      await waitReply(99);
      await runPromise;
    } finally {
      server.close();
    }
  });
});

describe('孤儿防泄漏与无订阅休眠 / 内存上限保护', () => {
  it('全部 SSE 订阅者断开后自动停帧并在空闲超时后释放 worker 与帧缓冲内存', async () => {
    const spacesRef = {
      current: [{ id: 11, name: '休眠测试', ownership: 'agent' }] as EgoSpaceInfo[],
    };
    const mock = createPushMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      activeMetaPollMs: 120,
      idlePollMs: 120,
      noSubscriberStopCastMs: 80,
      sleepAfterIdleMs: 220,
      stillSharpenDelayMs: 500,
      pipSupported: true,
    });
    const http = await startPreviewHttpServer({
      token: 'sleep-token',
      bridge,
      onPipAction: () => ({ ok: true, open: false }),
    });

    try {
      const abort = new AbortController();
      const sseRes = await fetch(`${http.origin}/api/events?token=sleep-token&clientId=pane-sleep`, {
        signal: abort.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      await reader.read();

      await waitFor(() => mock.startOptions.length >= 1, 1500);
      mock.pushFrame({
        spaceId: 11,
        data: makeJpegWithSize(1280, 800).toString('base64'),
        width: 1280,
        height: 800,
      });
      expect(bridge.getLatestFrame()).not.toBeNull();
      expect(bridge.getState().subscriberCount).toBe(1);

      // 断开唯一订阅客户端
      await reader.cancel().catch(() => {});
      abort.abort();
      await waitFor(() => bridge.getState().subscriberCount === 0, 1000);

      // 80ms 后应自动停帧（调用 stopScreencast）
      await waitFor(() => mock.calls.includes('stopScreencast'), 1000);
      const startsAfterStop = mock.startOptions.length;

      // 220ms 后应深度休眠：释放 worker（调用 close）并清空 latestFrameBuffer 释放内存
      await waitFor(() => mock.calls.includes('close'), 1500);
      expect(bridge.getLatestFrame()).toBeNull();
      expect(bridge.getState().connected).toBe(false);
      // 停帧后至深度休眠期间不应重启 screencast
      expect(mock.startOptions.length).toBe(startsAfterStop);
    } finally {
      await http.close();
      await bridge.destroy();
    }
  });

  it('超过 MAX_FRAME_BYTES 的异常超大帧会被直接丢弃，不污染帧缓存', async () => {
    const spacesRef = {
      current: [{ id: 12, name: '内存上限测试', ownership: 'agent' }] as EgoSpaceInfo[],
    };
    const mock = createPushMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      stillSharpenDelayMs: 500,
      pipSupported: true,
    });

    try {
      bridge.addSubscriber('pane-limit');
      await waitFor(() => mock.startOptions.length >= 1, 1500);

      const normalFrame = makeJpegWithSize(1280, 800).toString('base64');
      mock.pushFrame({ spaceId: 12, data: normalFrame, width: 1280, height: 800 });
      const seqAfterNormal = bridge.getState().frameSeq;
      expect(bridge.getLatestFrame()?.buffer.byteLength).toBeGreaterThan(0);

      // 构造超过 8 MiB 的超限 base64 字符串（约 8.1 MiB 原始字节）
      const oversizedBase64 = Buffer.alloc(MAX_FRAME_BYTES + 1024, 0x41).toString('base64');
      mock.pushFrame({ spaceId: 12, data: oversizedBase64, width: 4000, height: 3000 });
      expect(bridge.getState().frameSeq).toBe(seqAfterNormal);
      expect(bridge.getLatestFrame()!.buffer.byteLength).toBeLessThan(1024);
    } finally {
      await bridge.destroy();
    }
  });

  it('PreviewHttpServer 在存在活跃 SSE 连接时可限时快速关闭并归零订阅者计数', async () => {
    const spacesRef = { current: [] as EgoSpaceInfo[] };
    const mock = createMockWorker(spacesRef);
    const bridge = new EgoBridge({
      workerFactory: async () => mock.worker,
      focusEgoFn: async () => {},
      pipSupported: true,
    });
    const http = await startPreviewHttpServer({
      token: 'close-token',
      bridge,
      onPipAction: () => ({ ok: true, open: false }),
    });

    const controller = new AbortController();
    try {
      const sseRes = await fetch(`${http.origin}/api/events?token=close-token&clientId=c1`, {
        signal: controller.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      await reader.read();
      expect(bridge.getState().subscriberCount).toBe(1);

      const t0 = Date.now();
      await http.close();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(1500);
      expect(bridge.getState().subscriberCount).toBe(0);
    } finally {
      controller.abort();
      await bridge.destroy();
    }
  });
});
