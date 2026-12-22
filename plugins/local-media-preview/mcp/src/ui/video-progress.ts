/** 每次挂载视频都新建记录，旧请求始终绑定原文件及其版本。 */
export class VideoProgressTracker {
  private readonly endpoint: URL;
  private ready = false;
  private lastSeconds = 0;
  private lastSentAt = 0;
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly video: HTMLVideoElement,
    srcUrl: string,
    private readonly file: { size: number; mtimeMs: number; resumeTimeSec?: number }
  ) {
    this.endpoint = new URL(srcUrl);
    this.endpoint.pathname += '/progress';
    this.endpoint.searchParams.set('v', String(file.mtimeMs));
    this.endpoint.searchParams.set('size', String(file.size));
  }

  /** 等当前片源的元数据就绪后只恢复一次，避免加载时的零值或旧事件覆盖进度。 */
  restore(): number {
    const { video } = this;
    if (this.ready || video.readyState < 1) return 0;
    this.ready = true;
    const seconds = this.file.resumeTimeSec ?? 0;
    if (!Number.isFinite(seconds) || seconds <= 0 || !(seconds < video.duration) ||
        video.currentTime > 0 || video.seeking) return 0;
    video.currentTime = seconds;
    this.lastSeconds = video.currentTime;
    return this.lastSeconds;
  }

  save(immediate = true): Promise<void> {
    const { video } = this;
    if (!this.ready || video.readyState < 1 || video.error) return this.pending;
    const now = performance.timeOrigin + performance.now();
    if (!immediate && (video.paused || video.seeking || now - this.lastSentAt < 2000)) {
      return this.pending;
    }
    const seconds = video.ended || video.currentTime >= video.duration ? 0 : video.currentTime;
    if (!Number.isFinite(seconds) || seconds === this.lastSeconds) return this.pending;

    this.lastSeconds = seconds;
    const sentAt = Math.max(now, this.lastSentAt + 0.001);
    this.lastSentAt = sentAt;
    const url = new URL(this.endpoint);
    url.searchParams.set('seconds', String(seconds));
    url.searchParams.set('updatedAt', String(sentAt));
    // 卸载时宿主可能已经拆掉 MCP 消息通道，使用现有本地流服务完成最后一次写入。
    this.pending = fetch(url, { method: 'POST', keepalive: true, signal: AbortSignal.timeout(2500) })
      .then((res) => {
        if (!res.ok) throw new Error(String(res.status));
      })
      .catch(() => {
        if (sentAt === this.lastSentAt) this.lastSeconds = -1;
        console.error('[local-media-preview] 未能保存视频进度，将在下次播放或暂停时重试');
      });
    return this.pending;
  }
}
