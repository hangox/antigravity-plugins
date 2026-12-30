import { request, type IncomingMessage, type ServerResponse, type RequestOptions } from 'node:http';

/** 上游响应和下游响应的生命周期绑定。下游主动 end 也要中止尚未完成的 SSE。 */
export function proxyHttp(
  req: IncomingMessage,
  res: ServerResponse,
  options: RequestOptions,
  timeoutMs: number,
  invalidate: () => void,
  filterHeaders?: (headers: IncomingMessage['headers']) => IncomingMessage['headers']
): void {
  if (res.destroyed || res.writableEnded || req.aborted) return;
  let response: IncomingMessage | undefined;
  let finished = false;
  const outgoing = request(options, incoming => {
    if (finished || res.destroyed || res.writableEnded) {
      incoming.destroy();
      cleanup();
      return;
    }
    response = incoming;
    if (incoming.statusCode === 401 || incoming.statusCode === 403) invalidate();
    incoming.once('error', () => fail(502));
    incoming.once('aborted', () => fail(502));
    res.writeHead(incoming.statusCode ?? 502, filterHeaders ? filterHeaders(incoming.headers) : incoming.headers);
    incoming.pipe(res);
  });
  const cleanup = () => {
    if (finished) return;
    finished = true;
    req.unpipe(outgoing);
    response?.unpipe(res);
    if (!response?.complete) {
      response?.destroy();
      outgoing.destroy();
    }
  };
  const fail = (status: number) => {
    if (finished) return;
    invalidate();
    cleanup();
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: status === 504 ? '上游服务超时' : '上游服务异常' }));
  };
  outgoing.setTimeout(timeoutMs, () => fail(504));
  outgoing.once('error', () => fail(502));
  req.once('aborted', cleanup);
  req.once('error', cleanup);
  res.once('close', cleanup);
  res.once('finish', cleanup);
  res.once('error', cleanup);
  req.pipe(outgoing);
}
