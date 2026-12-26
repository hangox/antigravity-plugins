/**
 * 全屏 Lightbox 灯箱（支持图片、Mermaid SVG 以及降级全屏视频/音频/PDF 预览弹层）
 */

import type { LightboxItem } from '../types';

export interface MediaPreviewPayload {
  kind: 'video' | 'audio' | 'pdf';
  src: string;
  title: string;
  sourcePath?: string;
  caption?: string;
}

export interface LightboxCallbacks {
  onAnnotate?: (item: LightboxItem) => void;
  onCopyImage?: (payload: { dataUrl?: string; sourcePath?: string; alt: string }) => Promise<void>;
  onOpenInHostTab?: (item: { sourcePath?: string; src?: string; title: string; kind: string }) => void;
  onOpenDefault?: (item: { sourcePath?: string; src?: string; title: string }) => void;
  onNotify?: (text: string, tone?: '' | 'ok' | 'error') => void;
  onClose?: () => void;
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 5;

function parseSvgDimensions(svgEl: SVGSVGElement): { width: number; height: number } {
  const vb = svgEl.getAttribute('viewBox');
  if (vb) {
    const parts = vb.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      return { width: parts[2], height: parts[3] };
    }
  }
  const attrW = Number.parseFloat(svgEl.getAttribute('width') || '');
  const attrH = Number.parseFloat(svgEl.getAttribute('height') || '');
  if (Number.isFinite(attrW) && Number.isFinite(attrH) && attrW > 0 && attrH > 0) {
    return { width: attrW, height: attrH };
  }
  const rect = svgEl.getBoundingClientRect();
  return {
    width: rect.width > 0 ? rect.width : 800,
    height: rect.height > 0 ? rect.height : 500,
  };
}

/**
 * 将 SVG 字符串渲染为 2× 高清 PNG Data URL（用于剪贴板复制）
 */
async function svgToPngDataUrl(svgHtml: string, lightBg: boolean): Promise<string> {
  const wrapper = document.createElement('div');
  wrapper.innerHTML = svgHtml.trim();
  const svgEl = wrapper.querySelector('svg');
  if (!svgEl) {
    throw new Error('未找到有效的 SVG 内容');
  }
  if (!svgEl.getAttribute('xmlns')) {
    svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  }
  const { width, height } = parseSvgDimensions(svgEl);
  svgEl.setAttribute('width', String(Math.round(width)));
  svgEl.setAttribute('height', String(Math.round(height)));

  const serialized = new XMLSerializer().serializeToString(svgEl);
  const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
  const blobUrl = URL.createObjectURL(blob);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('SVG 光栅化失败'));
      el.src = blobUrl;
    });

    const scale = 2;
    const pad = 24;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((width + pad * 2) * scale));
    canvas.height = Math.max(1, Math.round((height + pad * 2) * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Canvas 上下文不可用');
    }
    ctx.fillStyle = lightBg ? '#ffffff' : '#151923';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, pad * scale, pad * scale, width * scale, height * scale);
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

function imageElementToPngDataUrl(img: HTMLImageElement): string {
  const nw = img.naturalWidth || img.width;
  const nh = img.naturalHeight || img.height;
  if (!nw || !nh) {
    throw new Error('图片尚未加载完成');
  }
  const canvas = document.createElement('canvas');
  canvas.width = nw;
  canvas.height = nh;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Canvas 上下文不可用');
  }
  ctx.drawImage(img, 0, 0, nw, nh);
  return canvas.toDataURL('image/png');
}

export class LightboxController {
  private readonly root: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly kindBadgeEl: HTMLElement;
  private readonly stageEl: HTMLElement;
  private readonly canvasEl: HTMLElement;
  private readonly imgEl: HTMLImageElement;
  private readonly svgHostEl: HTMLElement;
  private readonly mediaHostEl: HTMLElement;
  private readonly videoEl: HTMLVideoElement;
  private readonly audioCardEl: HTMLElement;
  private readonly audioTitleEl: HTMLElement;
  private readonly audioEl: HTMLAudioElement;
  private readonly pdfFrameEl: HTMLIFrameElement;
  private readonly fallbackEl: HTMLElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly zoomOutBtn: HTMLButtonElement;
  private readonly zoomResetBtn: HTMLButtonElement;
  private readonly zoomInBtn: HTMLButtonElement;
  private readonly zoomActualBtn: HTMLButtonElement;
  private readonly bgBtn: HTMLButtonElement;
  private readonly copyBtn: HTMLButtonElement;
  private readonly annotateBtn: HTMLButtonElement;
  private readonly openTabBtn: HTMLButtonElement;
  private readonly openDefaultBtn: HTMLButtonElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly counterEl: HTMLElement;
  private readonly captionEl: HTMLElement;
  private readonly hintEl: HTMLElement;
  private readonly callbacks: LightboxCallbacks;

  private items: LightboxItem[] = [];
  private activeMedia: MediaPreviewPayload | null = null;
  private mode: 'image' | 'media' = 'image';
  private index = 0;
  private open = false;
  private scale = 1;
  private fitScale = 1;
  private tx = 0;
  private ty = 0;
  private lightBg = true;
  private naturalWidth = 800;
  private naturalHeight = 600;
  private dragging = false;
  private movedDuringDrag = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginTx = 0;
  private dragOriginTy = 0;

  constructor(callbacks: LightboxCallbacks = {}) {
    this.callbacks = callbacks;
    this.root = document.getElementById('lightbox') as HTMLElement;
    this.titleEl = document.getElementById('lightbox-title') as HTMLElement;
    this.kindBadgeEl = document.getElementById('lightbox-kind-badge') as HTMLElement;
    this.stageEl = document.getElementById('lightbox-stage') as HTMLElement;
    this.canvasEl = document.getElementById('lightbox-canvas') as HTMLElement;
    this.imgEl = document.getElementById('lightbox-img') as HTMLImageElement;
    this.svgHostEl = document.getElementById('lightbox-svg-host') as HTMLElement;
    this.mediaHostEl = document.getElementById('lightbox-media-host') as HTMLElement;
    this.videoEl = document.getElementById('lightbox-video') as HTMLVideoElement;
    this.audioCardEl = document.getElementById('lightbox-audio-card') as HTMLElement;
    this.audioTitleEl = document.getElementById('lightbox-audio-title') as HTMLElement;
    this.audioEl = document.getElementById('lightbox-audio') as HTMLAudioElement;
    this.pdfFrameEl = document.getElementById('lightbox-pdf-frame') as HTMLIFrameElement;
    this.fallbackEl = document.getElementById('lightbox-fallback') as HTMLElement;
    this.prevBtn = document.getElementById('lightbox-prev-btn') as HTMLButtonElement;
    this.nextBtn = document.getElementById('lightbox-next-btn') as HTMLButtonElement;
    this.zoomOutBtn = document.getElementById('lightbox-zoom-out-btn') as HTMLButtonElement;
    this.zoomResetBtn = document.getElementById('lightbox-zoom-reset-btn') as HTMLButtonElement;
    this.zoomInBtn = document.getElementById('lightbox-zoom-in-btn') as HTMLButtonElement;
    this.zoomActualBtn = document.getElementById('lightbox-zoom-actual-btn') as HTMLButtonElement;
    this.bgBtn = document.getElementById('lightbox-bg-btn') as HTMLButtonElement;
    this.copyBtn = document.getElementById('lightbox-copy-btn') as HTMLButtonElement;
    this.annotateBtn = document.getElementById('lightbox-annotate-btn') as HTMLButtonElement;
    this.openTabBtn = document.getElementById('lightbox-open-tab-btn') as HTMLButtonElement;
    this.openDefaultBtn = document.getElementById('lightbox-open-default-btn') as HTMLButtonElement;
    this.closeBtn = document.getElementById('lightbox-close-btn') as HTMLButtonElement;
    this.counterEl = document.getElementById('lightbox-counter') as HTMLElement;
    this.captionEl = document.getElementById('lightbox-caption') as HTMLElement;
    this.hintEl = document.getElementById('lightbox-hint') as HTMLElement;

    this.bindEvents();
  }

  public updateItems(items: LightboxItem[]): void {
    this.items = [...items];
  }

  public getItems(): LightboxItem[] {
    return [...this.items];
  }

  public isOpen(): boolean {
    return this.open;
  }

  public openById(id: string): boolean {
    const idx = this.items.findIndex((it) => it.id === id);
    if (idx < 0) return false;
    this.openAt(idx);
    return true;
  }

  public openItem(item: LightboxItem): void {
    const existingIdx = this.items.findIndex((it) => it.id === item.id);
    if (existingIdx >= 0) {
      this.items[existingIdx] = item;
      this.openAt(existingIdx);
      return;
    }
    this.items.push(item);
    this.openAt(this.items.length - 1);
  }

  public openAt(index: number): void {
    if (this.items.length === 0) return;
    this.stopMediaElements();
    this.mode = 'image';
    this.activeMedia = null;
    this.index = ((index % this.items.length) + this.items.length) % this.items.length;
    this.open = true;
    this.root.classList.remove('hidden');
    this.syncToolbarForMode();
    this.renderCurrentItem();
  }

  /**
   * 内置全屏媒体弹层（视频 / 音频 / PDF，作为宿主 toggle-aux-pane 降级方案或直接放大播放）
   */
  public openMedia(payload: MediaPreviewPayload): void {
    this.stopMediaElements();
    this.mode = 'media';
    this.activeMedia = payload;
    this.open = true;
    this.root.classList.remove('hidden');
    this.syncToolbarForMode();

    this.canvasEl.classList.add('hidden');
    this.fallbackEl.classList.add('hidden');
    this.prevBtn.classList.add('hidden');
    this.nextBtn.classList.add('hidden');
    this.mediaHostEl.classList.remove('hidden');

    const badgeText = payload.kind === 'video' ? '视频' : payload.kind === 'audio' ? '音频' : 'PDF';
    this.titleEl.textContent = payload.title || `${badgeText}预览`;
    this.titleEl.title = payload.sourcePath || payload.title || '';
    this.kindBadgeEl.textContent = badgeText;
    this.kindBadgeEl.classList.remove('hidden');
    this.counterEl.textContent = `${badgeText}预览`;
    this.captionEl.textContent = payload.caption || payload.title || '';
    this.hintEl.textContent = 'Esc 关闭弹层';

    this.videoEl.classList.toggle('hidden', payload.kind !== 'video');
    this.audioCardEl.classList.toggle('hidden', payload.kind !== 'audio');
    this.pdfFrameEl.classList.toggle('hidden', payload.kind !== 'pdf');

    if (payload.kind === 'video') {
      this.videoEl.src = payload.src;
      void this.videoEl.play().catch(() => {
        // 忽略浏览器自动播放策略限制
      });
    } else if (payload.kind === 'audio') {
      this.audioTitleEl.textContent = payload.title || '音频预览';
      this.audioEl.src = payload.src;
    } else {
      this.pdfFrameEl.src = payload.src;
    }
  }

  public close(): void {
    if (!this.open) return;
    this.open = false;
    this.dragging = false;
    this.stopMediaElements();
    this.activeMedia = null;
    this.root.classList.add('hidden');
    this.imgEl.removeAttribute('src');
    this.svgHostEl.innerHTML = '';
    this.callbacks.onClose?.();
  }

  public navigate(delta: number): void {
    if (!this.open || this.mode !== 'image' || this.items.length <= 1) return;
    this.openAt(this.index + delta);
  }

  public handleResize(): void {
    if (this.open && this.mode === 'image') {
      this.resetToFit(false);
    }
  }

  public handleKeydown(e: KeyboardEvent): boolean {
    if (!this.open) return false;
    const key = e.key;
    if (key === 'Escape') {
      e.preventDefault();
      this.close();
      return true;
    }
    if (this.mode !== 'image') return false;

    if (key === 'ArrowLeft') {
      e.preventDefault();
      this.navigate(-1);
      return true;
    }
    if (key === 'ArrowRight') {
      e.preventDefault();
      this.navigate(1);
      return true;
    }
    if (key === '+' || key === '=') {
      e.preventDefault();
      this.zoomTo(this.scale * 1.25, undefined, undefined, true);
      return true;
    }
    if (key === '-') {
      e.preventDefault();
      this.zoomTo(this.scale / 1.25, undefined, undefined, true);
      return true;
    }
    if (key === '0') {
      e.preventDefault();
      this.resetToFit(true);
      return true;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && key.toLowerCase() === 'c') {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        e.preventDefault();
        void this.copyCurrent();
        return true;
      }
    }
    return false;
  }

  private stopMediaElements(): void {
    try {
      this.videoEl.pause();
      this.videoEl.removeAttribute('src');
      this.videoEl.load();
    } catch {
      // 忽略视频清理异常
    }
    try {
      this.audioEl.pause();
      this.audioEl.removeAttribute('src');
      this.audioEl.load();
    } catch {
      // 忽略音频清理异常
    }
    this.pdfFrameEl.removeAttribute('src');
    this.mediaHostEl.classList.add('hidden');
  }

  private syncToolbarForMode(): void {
    const isImage = this.mode === 'image';
    this.zoomOutBtn.classList.toggle('hidden', !isImage);
    this.zoomResetBtn.classList.toggle('hidden', !isImage);
    this.zoomInBtn.classList.toggle('hidden', !isImage);
    this.zoomActualBtn.classList.toggle('hidden', !isImage);
    this.bgBtn.classList.toggle('hidden', !isImage);
    this.copyBtn.classList.toggle('hidden', !isImage);
    this.annotateBtn.classList.toggle('hidden', !isImage);

    const hasSourcePath = isImage
      ? Boolean(this.items[this.index]?.sourcePath)
      : Boolean(this.activeMedia?.sourcePath);

    this.openTabBtn.classList.toggle('hidden', !isImage || !hasSourcePath || !this.callbacks.onOpenInHostTab);
    this.openDefaultBtn.classList.toggle('hidden', isImage || !hasSourcePath || !this.callbacks.onOpenDefault);
  }

  private renderCurrentItem(): void {
    const item = this.items[this.index];
    if (!item) return;

    this.mediaHostEl.classList.add('hidden');
    this.hintEl.textContent = '滚轮缩放 · 双击 1×/2× · 拖拽平移 · ←/→ 切图 · Esc 关闭';

    const title = item.alt || item.caption || (item.kind === 'mermaid' ? 'Mermaid 图表' : '图片预览');
    this.titleEl.textContent = title;
    this.titleEl.title = title;

    this.kindBadgeEl.textContent = item.kind === 'mermaid' ? 'Mermaid' : '图片';
    this.kindBadgeEl.classList.remove('hidden');

    this.counterEl.textContent = `第 ${this.index + 1} / ${this.items.length} 张`;
    this.captionEl.textContent = item.caption || item.alt || '';
    this.captionEl.title = item.caption || item.alt || '';

    const showNav = this.items.length > 1;
    this.prevBtn.classList.toggle('hidden', !showNav);
    this.nextBtn.classList.toggle('hidden', !showNav);

    this.openTabBtn.classList.toggle('hidden', item.kind === 'mermaid' || !item.sourcePath || !this.callbacks.onOpenInHostTab);

    this.fallbackEl.classList.add('hidden');
    this.canvasEl.classList.remove('hidden');

    if (item.kind === 'mermaid' && item.svgHtml) {
      this.imgEl.classList.add('hidden');
      this.imgEl.removeAttribute('src');
      this.svgHostEl.innerHTML = item.svgHtml;
      this.svgHostEl.classList.remove('hidden');

      const svgEl = this.svgHostEl.querySelector('svg');
      if (svgEl) {
        const dims = parseSvgDimensions(svgEl);
        this.naturalWidth = dims.width + 40;
        this.naturalHeight = dims.height + 40;
        svgEl.style.width = `${Math.round(dims.width)}px`;
        svgEl.style.height = `${Math.round(dims.height)}px`;
      } else {
        this.naturalWidth = item.width || 800;
        this.naturalHeight = item.height || 500;
      }
      this.resetToFit(false);
      return;
    }

    this.svgHostEl.innerHTML = '';
    this.svgHostEl.classList.add('hidden');

    if (!item.src) {
      this.canvasEl.classList.add('hidden');
      this.fallbackEl.textContent = '无法预览该图片资源';
      this.fallbackEl.classList.remove('hidden');
      return;
    }

    this.imgEl.classList.remove('hidden');
    this.imgEl.alt = title;
    this.imgEl.src = item.src;
    if (this.imgEl.complete && this.imgEl.naturalWidth > 0) {
      this.naturalWidth = this.imgEl.naturalWidth;
      this.naturalHeight = this.imgEl.naturalHeight;
      this.resetToFit(false);
    } else {
      this.naturalWidth = item.width || 800;
      this.naturalHeight = item.height || 600;
      this.scale = 1;
      this.fitScale = 1;
      this.tx = 0;
      this.ty = 0;
      this.applyTransform(false);
    }
  }

  private computeFitScale(): number {
    const nw = Math.max(1, this.naturalWidth);
    const nh = Math.max(1, this.naturalHeight);
    const vw = Math.max(120, this.stageEl.clientWidth - 64);
    const vh = Math.max(120, this.stageEl.clientHeight - 64);
    const ratio = Math.min(1, vw / nw, vh / nh);
    return Math.max(MIN_SCALE * 0.5, Math.min(MAX_SCALE, ratio));
  }

  private resetToFit(animate: boolean): void {
    this.fitScale = this.computeFitScale();
    this.scale = this.fitScale;
    this.tx = 0;
    this.ty = 0;
    this.applyTransform(animate);
  }

  private zoomTo(nextScale: number, anchorX?: number, anchorY?: number, animate = false): void {
    const clamped = Math.max(MIN_SCALE, Math.min(MAX_SCALE, nextScale));
    const prev = this.scale || 1;
    if (typeof anchorX === 'number' && typeof anchorY === 'number') {
      const rect = this.stageEl.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = anchorX - cx;
      const dy = anchorY - cy;
      const factor = clamped / prev;
      this.tx = dx - (dx - this.tx) * factor;
      this.ty = dy - (dy - this.ty) * factor;
    }
    this.scale = clamped;
    this.applyTransform(animate);
  }

  private applyTransform(animate: boolean): void {
    this.canvasEl.classList.toggle('animated', animate);
    this.canvasEl.style.transform = `translate3d(${this.tx.toFixed(1)}px, ${this.ty.toFixed(1)}px, 0) scale(${this.scale.toFixed(4)})`;
    this.zoomResetBtn.textContent = `${Math.round(this.scale * 100)}%`;
    this.zoomActualBtn.classList.toggle('active', Math.abs(this.scale - 1) < 0.01);
  }

  private toggleBg(): void {
    this.lightBg = !this.lightBg;
    this.canvasEl.classList.toggle('light-bg', this.lightBg);
    this.bgBtn.classList.toggle('active', this.lightBg);
    this.bgBtn.textContent = this.lightBg ? '白底' : '棋盘底';
  }

  public async copyCurrent(): Promise<void> {
    const item = this.items[this.index];
    if (!item || this.mode !== 'image') return;

    try {
      let dataUrl: string | undefined;
      if (item.kind === 'mermaid' && item.svgHtml) {
        dataUrl = await svgToPngDataUrl(item.svgHtml, this.lightBg);
      } else if (!this.imgEl.classList.contains('hidden') && this.imgEl.complete && this.imgEl.naturalWidth > 0) {
        try {
          dataUrl = imageElementToPngDataUrl(this.imgEl);
        } catch {
          // 跨域时交给后端路径复制
        }
      }

      if (this.callbacks.onCopyImage) {
        await this.callbacks.onCopyImage({
          dataUrl,
          sourcePath: item.sourcePath,
          alt: item.alt || '图片',
        });
        return;
      }

      if (dataUrl && navigator.clipboard && 'ClipboardItem' in window) {
        const res = await fetch(dataUrl);
        const blob = await res.blob();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        this.callbacks.onNotify?.('已复制高清图片到剪贴板', 'ok');
        return;
      }

      this.callbacks.onNotify?.('当前环境暂不支持复制图片', 'error');
    } catch (err) {
      this.callbacks.onNotify?.(`复制图片失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
    }
  }

  private bindEvents(): void {
    this.imgEl.addEventListener('load', () => {
      if (!this.open || this.mode !== 'image') return;
      if (this.imgEl.naturalWidth > 0 && this.imgEl.naturalHeight > 0) {
        this.naturalWidth = this.imgEl.naturalWidth;
        this.naturalHeight = this.imgEl.naturalHeight;
        this.resetToFit(false);
      }
    });

    this.imgEl.addEventListener('error', () => {
      if (!this.open || this.mode !== 'image') return;
      this.canvasEl.classList.add('hidden');
      this.fallbackEl.textContent = '图片加载失败，请检查文件是否存在或权限是否正确';
      this.fallbackEl.classList.remove('hidden');
    });

    this.closeBtn.addEventListener('click', () => this.close());
    this.prevBtn.addEventListener('click', () => this.navigate(-1));
    this.nextBtn.addEventListener('click', () => this.navigate(1));
    this.zoomInBtn.addEventListener('click', () => this.zoomTo(this.scale * 1.25, undefined, undefined, true));
    this.zoomOutBtn.addEventListener('click', () => this.zoomTo(this.scale / 1.25, undefined, undefined, true));
    this.zoomResetBtn.addEventListener('click', () => this.resetToFit(true));
    this.zoomActualBtn.addEventListener('click', () => {
      this.tx = 0;
      this.ty = 0;
      this.scale = 1;
      this.applyTransform(true);
    });
    this.bgBtn.addEventListener('click', () => this.toggleBg());
    this.copyBtn.addEventListener('click', () => void this.copyCurrent());
    this.annotateBtn.addEventListener('click', () => {
      const item = this.items[this.index];
      if (!item) return;
      this.close();
      this.callbacks.onAnnotate?.(item);
    });

    this.openTabBtn.addEventListener('click', () => {
      const item = this.items[this.index];
      if (!item) return;
      this.callbacks.onOpenInHostTab?.({
        sourcePath: item.sourcePath,
        src: item.src,
        title: item.alt || item.caption || '图片',
        kind: item.kind,
      });
    });

    this.openDefaultBtn.addEventListener('click', () => {
      if (!this.activeMedia) return;
      this.callbacks.onOpenDefault?.({
        sourcePath: this.activeMedia.sourcePath,
        src: this.activeMedia.src,
        title: this.activeMedia.title,
      });
    });

    this.stageEl.addEventListener(
      'wheel',
      (e) => {
        if (!this.open || this.mode !== 'image') return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        this.zoomTo(this.scale * factor, e.clientX, e.clientY, false);
      },
      { passive: false }
    );

    this.canvasEl.addEventListener('dblclick', (e) => {
      if (!this.open || this.mode !== 'image') return;
      e.preventDefault();
      e.stopPropagation();
      const targetScale = this.scale < 1.5 ? 2 : 1;
      this.zoomTo(targetScale, e.clientX, e.clientY, true);
    });

    this.canvasEl.addEventListener('pointerdown', (e) => {
      if (!this.open || this.mode !== 'image' || e.button !== 0) return;
      e.preventDefault();
      this.dragging = true;
      this.movedDuringDrag = false;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.dragOriginTx = this.tx;
      this.dragOriginTy = this.ty;
      this.canvasEl.classList.add('grabbing');
      try {
        this.canvasEl.setPointerCapture(e.pointerId);
      } catch {
        // 忽略捕获失败
      }
    });

    this.canvasEl.addEventListener('pointermove', (e) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.dragStartX;
      const dy = e.clientY - this.dragStartY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        this.movedDuringDrag = true;
      }
      this.tx = this.dragOriginTx + dx;
      this.ty = this.dragOriginTy + dy;
      this.applyTransform(false);
    });

    const stopDrag = (e: PointerEvent): void => {
      if (!this.dragging) return;
      this.dragging = false;
      this.canvasEl.classList.remove('grabbing');
      try {
        this.canvasEl.releasePointerCapture(e.pointerId);
      } catch {
        // 忽略释放失败
      }
    };

    this.canvasEl.addEventListener('pointerup', stopDrag);
    this.canvasEl.addEventListener('pointercancel', stopDrag);

    this.stageEl.addEventListener('click', (e) => {
      if (!this.open) return;
      if (this.movedDuringDrag) {
        this.movedDuringDrag = false;
        return;
      }
      if (e.target === this.stageEl) {
        this.close();
      }
    });
  }
}

export { svgToPngDataUrl };
