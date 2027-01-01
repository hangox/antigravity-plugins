import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLcuLiveState, stopLcuControl } from './lcu-monitor.ts';
import { startPreviewHttpServer } from './preview-http.ts';
import { startLcuUiSidecarServer } from './sidecar-server.ts';
import { listCapturableWindows, resolveCaptureBinary } from './window-capturer.ts';

describe('lcu-preview 核心模块', () => {
  it('readLcuLiveState 与 stopLcuControl 可正确读取状态并通过 Unix Socket 发送 MonitorStop', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lcu-preview-mon-'));
    const sockPath = join(dir, 'relay.sock');
    const stateFile = join(dir, 'live-state.json');
    let receivedEvent = '';

    const srv = createServer((socket) => {
      socket.on('data', (chunk) => {
        const msg = JSON.parse(chunk.toString('utf8').trim()) as { hookEventName?: string };
        receivedEvent = msg.hookEventName ?? '';
        socket.end(JSON.stringify({ ok: true, result: { stopped: true, count: 1 } }) + '\n');
      });
    });

    try {
      await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
      writeFileSync(
        stateFile,
        JSON.stringify({
          pid: process.pid,
          updatedAt: Date.now(),
          status: 'running',
          activeCalls: 1,
          socketPath: sockPath,
          current: {
            id: '1',
            sessionId: 's1',
            tool: 'js',
            target: 'Chrome',
            bundleId: 'com.google.Chrome',
            appName: 'Google Chrome',
            titleHint: '',
            title: '点击按钮',
            detail: '',
            startedAtMs: Date.now(),
            canStop: true,
          },
          history: [],
        })
      );

      const st = readLcuLiveState(stateFile);
      expect(st.status).toBe('running');
      expect(st.current?.target).toBe('Chrome');

      const stopRes = await stopLcuControl(stateFile);
      expect(stopRes.ok).toBe(true);
      expect(stopRes.count).toBe(1);
      expect(receivedEvent).toBe('MonitorStop');
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preview-http 与 sidecar-server 路由、鉴权与状态代理正常', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lcu-preview-http-'));
    const stateFile = join(dir, 'live-state.json');
    const fakeUi = join(dir, 'ui.html');
    writeFileSync(fakeUi, '<!doctype html><html><head></head><body>OK</body></html>');

    const http = await startPreviewHttpServer({ port: 0, stateFile, captureBinaryPath: '/nonexistent' });
    const sidecar = await startLcuUiSidecarServer({
      port: 0,
      token: 'secret-token',
      dataDir: dir,
      uiHtmlPath: fakeUi,
      stateFile,
      captureBinaryPath: '/nonexistent',
    });

    try {
      // Sidecar 免鉴权路由
      const health = await fetch(`${sidecar.origin}/healthz`);
      expect(health.status).toBe(200);
      const preload = await fetch(`${sidecar.origin}/preload.js`);
      expect(preload.status).toBe(200);

      // 未带 token 被拒
      const unauth = await fetch(`${sidecar.origin}/api/state`);
      expect(unauth.status).toBe(401);

      // 带 token 访问主页注入 bootstrap
      const page = await fetch(`${sidecar.origin}/?token=secret-token`);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain('window.__LCU_SIDECAR__');
      expect(html).toContain(sidecar.origin);

      // 带 token 访问状态接口
      const stateResp = await fetch(`${sidecar.origin}/api/state?token=secret-token`);
      expect(stateResp.status).toBe(200);
      const state = (await stateResp.json()) as { mode: string };
      expect(state.mode).toBe('auto');

      // 直接访问 preview-http 校验 token
      const badDirect = await fetch(`${http.origin}/api/state?token=wrong`);
      expect(badDirect.status).toBe(401);
      const okDirect = await fetch(`${http.origin}/api/state?token=${http.token}`);
      expect(okDirect.status).toBe(200);
    } finally {
      await sidecar.close();
      await http.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('无头截帧器 lcu-window-capture --list-windows 返回合法窗口 JSON', async () => {
    const bin = resolveCaptureBinary();
    if (process.platform === 'darwin' && bin && existsSync(bin)) {
      const windows = await listCapturableWindows(bin);
      expect(Array.isArray(windows)).toBe(true);
    }
  }, 15_000);
});
