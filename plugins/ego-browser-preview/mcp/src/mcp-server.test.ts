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
import { EgoBridge, type EgoSpaceInfo, type WorkerClient } from './ego-bridge.ts';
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
  it('正确管理 open / toggle / close 与子进程 exit 回调', () => {
    const dir = makeTempDir('ego-pip-');
    const fakeBin = join(dir, 'ego-pip-helper');
    writeFileSync(fakeBin, '#!/bin/sh\n');
    const statuses: boolean[] = [];

    class FakeProc extends EventEmitter {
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

    expect(pip.open('http://127.0.0.1:9/pip').open).toBe(true);
    expect(pip.isOpen()).toBe(true);
    expect(pip.close().open).toBe(false);
    expect(pip.isOpen()).toBe(false);
    expect(statuses).toEqual([true, false]);
    expect(lastProc).not.toBeNull();
  });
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
    } finally {
      await client.close();
      await runtime.close();
    }
  });
});
