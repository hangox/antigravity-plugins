/**
 * 批注与引用管理系统（划词悬浮胶囊 Comment C | Quote ⌘L、图片/Mermaid 批注、抽屉与 AGY updateModelContext 同步）
 */

import type { App, McpUiHostCapabilities } from '@modelcontextprotocol/ext-apps';
import type { AnnotationItem, AnnotationKind, AnnotationTargetType, LightboxItem } from '../types';

export interface AnchorRect {
  left: number;
  top: number;
  bottom: number;
  right?: number;
  width?: number;
  height?: number;
}

export interface AnnotationDraft {
  targetType: AnnotationTargetType;
  quote: string;
  headingContext?: string;
  imageSrc?: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface CurrentDocInfo {
  filePath: string;
  relPath: string;
  title: string;
}

export interface AnnotationsCallbacks {
  getCurrentDoc: () => CurrentDocInfo | null;
  getHostCapabilities: () => McpUiHostCapabilities | undefined;
  onLocate: (item: AnnotationItem) => Promise<void> | void;
  onNotify: (text: string, tone?: '' | 'ok' | 'error') => void;
  onDrawerChange?: (open: boolean) => void;
}

const TARGET_LABELS: Record<AnnotationTargetType, string> = {
  text: '正文划词',
  image: '图片',
  mermaid: '图表',
  source: '源码',
};

const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');

function truncateText(raw: string, maxLen: number): string {
  const clean = String(raw || '').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function buildPillLabel(item: AnnotationItem, index: number): string {
  const fileName = item.relPath.split('/').pop() || item.filePath.split('/').pop() || 'Markdown';
  const kindLabel = item.kind === 'quote' ? '引用' : '批注';
  const summary =
    item.kind === 'comment'
      ? truncateText(item.text, 22)
      : item.targetType === 'source' && item.lineStart
        ? `L${item.lineStart}${item.lineEnd && item.lineEnd !== item.lineStart ? `-L${item.lineEnd}` : ''}`
        : truncateText(item.quote, 22);
  return summary ? `${kindLabel} #${index} · ${fileName} · ${summary}` : `${kindLabel} #${index} · ${fileName}`;
}

function buildPillDescription(item: AnnotationItem): string {
  const targetLabel = TARGET_LABELS[item.targetType];
  const loc = item.headingContext ? `章节「${item.headingContext}」` : item.lineStart ? `第 ${item.lineStart} 行` : targetLabel;
  return `${item.relPath || item.filePath} · ${loc}`;
}

function buildContextBlock(item: AnnotationItem, index: number): string {
  const targetLabel = TARGET_LABELS[item.targetType];
  const header = item.kind === 'quote' ? `[Markdown 引用 #${index} · ${targetLabel}]` : `[Markdown 批注 #${index} · ${targetLabel}]`;
  const lines = [header, `文件: ${item.filePath}`];
  if (item.relPath && item.relPath !== item.filePath) {
    lines.push(`相对路径: ${item.relPath}`);
  }
  if (item.headingContext) {
    lines.push(`章节: ${item.headingContext}`);
  }
  if (item.lineStart) {
    lines.push(
      `行号: L${item.lineStart}${item.lineEnd && item.lineEnd !== item.lineStart ? `-L${item.lineEnd}` : ''}`
    );
  }
  if (item.quote) {
    lines.push(`原文/目标:\n${item.quote}`);
  }
  if (item.kind === 'comment' && item.text) {
    lines.push(`批注意见: ${item.text}`);
  }
  return lines.join('\n');
}

export function formatAnnotationsMarkdown(items: AnnotationItem[]): string {
  return items
    .map((item, idx) => {
      const title = item.kind === 'quote' ? `引用 #${idx + 1}` : `批注 #${idx + 1}`;
      const lines = [
        `### ${title} · ${TARGET_LABELS[item.targetType]}`,
        `- 文件: \`${item.relPath || item.filePath}\``,
      ];
      if (item.headingContext) lines.push(`- 章节: ${item.headingContext}`);
      if (item.lineStart) {
        lines.push(`- 行号: L${item.lineStart}${item.lineEnd && item.lineEnd !== item.lineStart ? `-L${item.lineEnd}` : ''}`);
      }
      if (item.quote) lines.push(`> ${item.quote.replace(/\n/g, '\n> ')}`);
      if (item.kind === 'comment' && item.text) lines.push(`\n**意见：** ${item.text}`);
      return lines.join('\n');
    })
    .join('\n\n');
}

export class AnnotationsController {
  private readonly app: App;
  private readonly callbacks: AnnotationsCallbacks;

  private readonly drawer: HTMLElement;
  private readonly closeBtn: HTMLButtonElement;
  private readonly toggleBtn: HTMLButtonElement;
  private readonly badgeEl: HTMLElement;
  private readonly scopeCurrentBtn: HTMLButtonElement;
  private readonly scopeAllBtn: HTMLButtonElement;
  private readonly scopeCountEl: HTMLElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly listEl: HTMLElement;
  private readonly hostTipEl: HTMLElement;
  private readonly copyMdBtn: HTMLButtonElement;
  private readonly sendBtn: HTMLButtonElement;

  private readonly capsule: HTMLElement;
  private readonly capsuleCommentBtn: HTMLButtonElement;
  private readonly capsuleQuoteBtn: HTMLButtonElement;
  private readonly capsuleQuoteKbd: HTMLElement;

  private readonly popover: HTMLElement;
  private readonly popTitleEl: HTMLElement;
  private readonly popCloseBtn: HTMLButtonElement;
  private readonly popTagEl: HTMLElement;
  private readonly popContextEl: HTMLElement;
  private readonly popQuoteEl: HTMLElement;
  private readonly popTextarea: HTMLTextAreaElement;
  private readonly popQuoteBtn: HTMLButtonElement;
  private readonly popCancelBtn: HTMLButtonElement;
  private readonly popSubmitBtn: HTMLButtonElement;

  private items: AnnotationItem[] = [];
  private scope: 'current' | 'all' = 'current';
  private drawerOpen = false;
  private popoverOpen = false;
  private editingId = '';
  private activeDraft: AnnotationDraft | null = null;
  private pendingSelection: { draft: AnnotationDraft; rect: AnchorRect } | null = null;

  constructor(app: App, callbacks: AnnotationsCallbacks) {
    this.app = app;
    this.callbacks = callbacks;

    this.drawer = document.getElementById('annotation-drawer') as HTMLElement;
    this.closeBtn = document.getElementById('annotation-close-btn') as HTMLButtonElement;
    this.toggleBtn = document.getElementById('annotations-toggle-btn') as HTMLButtonElement;
    this.badgeEl = document.getElementById('annotation-count-badge') as HTMLElement;
    this.scopeCurrentBtn = document.getElementById('ann-scope-current-btn') as HTMLButtonElement;
    this.scopeAllBtn = document.getElementById('ann-scope-all-btn') as HTMLButtonElement;
    this.scopeCountEl = document.getElementById('ann-scope-count') as HTMLElement;
    this.clearBtn = document.getElementById('ann-clear-btn') as HTMLButtonElement;
    this.listEl = document.getElementById('annotation-list') as HTMLElement;
    this.hostTipEl = document.getElementById('annotation-host-tip') as HTMLElement;
    this.copyMdBtn = document.getElementById('ann-copy-md-btn') as HTMLButtonElement;
    this.sendBtn = document.getElementById('ann-send-btn') as HTMLButtonElement;

    this.capsule = document.getElementById('selection-capsule') as HTMLElement;
    this.capsuleCommentBtn = document.getElementById('capsule-comment-btn') as HTMLButtonElement;
    this.capsuleQuoteBtn = document.getElementById('capsule-quote-btn') as HTMLButtonElement;
    this.capsuleQuoteKbd = document.getElementById('capsule-quote-kbd') as HTMLElement;

    this.popover = document.getElementById('annotation-popover') as HTMLElement;
    this.popTitleEl = document.getElementById('ann-pop-title') as HTMLElement;
    this.popCloseBtn = document.getElementById('ann-pop-close-btn') as HTMLButtonElement;
    this.popTagEl = document.getElementById('ann-pop-tag') as HTMLElement;
    this.popContextEl = document.getElementById('ann-pop-context') as HTMLElement;
    this.popQuoteEl = document.getElementById('ann-pop-quote') as HTMLElement;
    this.popTextarea = document.getElementById('ann-pop-textarea') as HTMLTextAreaElement;
    this.popQuoteBtn = document.getElementById('ann-pop-quote-btn') as HTMLButtonElement;
    this.popCancelBtn = document.getElementById('ann-pop-cancel-btn') as HTMLButtonElement;
    this.popSubmitBtn = document.getElementById('ann-pop-submit-btn') as HTMLButtonElement;

    if (!isMac) {
      this.capsuleQuoteKbd.textContent = 'Ctrl+L';
    }

    this.bindEvents();
    this.drawer.classList.add('collapsed');
    this.render();
  }

  public getItems(): AnnotationItem[] {
    return [...this.items];
  }

  public getCurrentDocSourceRanges(filePath: string): Array<{ startLine: number; endLine: number }> {
    return this.items
      .filter((it) => it.filePath === filePath && it.targetType === 'source' && it.lineStart)
      .map((it) => ({
        startLine: it.lineStart!,
        endLine: it.lineEnd || it.lineStart!,
      }));
  }

  public isPopoverOpen(): boolean {
    return this.popoverOpen;
  }

  public hasPendingSelection(): boolean {
    return this.pendingSelection !== null;
  }

  public toggleDrawer(forceOpen?: boolean): void {
    const next = typeof forceOpen === 'boolean' ? forceOpen : !this.drawerOpen;
    this.drawerOpen = next;
    const isNarrow = window.innerWidth <= 960;
    if (isNarrow) {
      this.drawer.classList.remove('collapsed');
      this.drawer.classList.toggle('mobile-open', next);
    } else {
      this.drawer.classList.remove('mobile-open');
      this.drawer.classList.toggle('collapsed', !next);
    }
    this.toggleBtn.classList.toggle('active', next);
    if (next) {
      this.render();
    }
    this.callbacks.onDrawerChange?.(next);
  }

  public isDrawerOpen(): boolean {
    return this.drawerOpen;
  }

  public syncResponsive(): void {
    const isNarrow = window.innerWidth <= 960;
    if (isNarrow) {
      this.drawer.classList.remove('collapsed');
      this.drawer.classList.toggle('mobile-open', this.drawerOpen);
    } else {
      this.drawer.classList.remove('mobile-open');
      this.drawer.classList.toggle('collapsed', !this.drawerOpen);
    }
  }

  public showSelectionCapsule(draft: AnnotationDraft, rect: AnchorRect): void {
    if (this.popoverOpen) return;
    this.pendingSelection = { draft, rect };
    this.capsule.classList.remove('hidden');

    const capW = this.capsule.offsetWidth || 184;
    const capH = this.capsule.offsetHeight || 30;
    const pos = this.computeOverlayPos(rect, capW, capH);
    this.capsule.style.left = `${pos.left}px`;
    this.capsule.style.top = `${pos.top}px`;
  }

  public hideSelectionCapsule(): void {
    this.pendingSelection = null;
    this.capsule.classList.add('hidden');
  }

  public openComposerForPending(): boolean {
    if (!this.pendingSelection) return false;
    this.openComposer(this.pendingSelection.draft, this.pendingSelection.rect);
    return true;
  }

  public async quotePending(): Promise<boolean> {
    if (!this.pendingSelection) return false;
    const draft = this.pendingSelection.draft;
    this.hideSelectionCapsule();
    await this.addItem(draft, 'quote', '');
    return true;
  }

  public openComposerForLightboxItem(item: LightboxItem): void {
    const draft: AnnotationDraft = {
      targetType: item.kind === 'mermaid' ? 'mermaid' : 'image',
      quote: item.caption || item.alt || (item.kind === 'mermaid' ? 'Mermaid 图表' : '文档图片'),
      imageSrc: item.src,
    };
    const centerRect: AnchorRect = {
      left: Math.max(24, window.innerWidth / 2 - 186),
      top: Math.max(72, window.innerHeight / 2 - 130),
      bottom: Math.max(72, window.innerHeight / 2 - 130),
    };
    this.openComposer(draft, centerRect);
  }

  public openComposer(draft: AnnotationDraft, anchorRect?: AnchorRect): void {
    this.hideSelectionCapsule();
    this.activeDraft = draft;
    this.editingId = '';
    this.popoverOpen = true;

    this.popTitleEl.textContent = '添加批注';
    this.popSubmitBtn.textContent = '挂起到输入框';
    this.popQuoteBtn.classList.remove('hidden');
    this.popTagEl.textContent = TARGET_LABELS[draft.targetType];
    this.popContextEl.textContent =
      draft.headingContext ||
      (draft.lineStart ? `L${draft.lineStart}${draft.lineEnd && draft.lineEnd !== draft.lineStart ? `-L${draft.lineEnd}` : ''}` : '');
    this.popQuoteEl.textContent = truncateText(draft.quote, 260);
    this.popTextarea.value = '';

    this.popover.classList.remove('hidden');
    const popW = this.popover.offsetWidth || 372;
    const popH = this.popover.offsetHeight || 250;
    const rect = anchorRect ?? {
      left: Math.max(24, window.innerWidth / 2 - popW / 2),
      top: Math.max(64, window.innerHeight / 2 - popH / 2),
      bottom: Math.max(64, window.innerHeight / 2 - popH / 2),
    };
    const pos = this.computeOverlayPos(rect, popW, popH);
    this.popover.style.left = `${pos.left}px`;
    this.popover.style.top = `${pos.top}px`;
    setTimeout(() => this.popTextarea.focus(), 20);
  }

  public openEdit(item: AnnotationItem): void {
    this.hideSelectionCapsule();
    this.editingId = item.id;
    this.activeDraft = {
      targetType: item.targetType,
      quote: item.quote,
      headingContext: item.headingContext,
      imageSrc: item.imageSrc,
      lineStart: item.lineStart,
      lineEnd: item.lineEnd,
    };
    this.popoverOpen = true;

    const idx = this.items.findIndex((it) => it.id === item.id) + 1;
    this.popTitleEl.textContent = item.kind === 'quote' ? `为引用 #${idx} 添加批注` : `编辑批注 #${idx}`;
    this.popSubmitBtn.textContent = '更新并同步';
    this.popQuoteBtn.classList.add('hidden');
    this.popTagEl.textContent = TARGET_LABELS[item.targetType];
    this.popContextEl.textContent = item.headingContext || item.relPath || '';
    this.popQuoteEl.textContent = truncateText(item.quote, 260);
    this.popTextarea.value = item.text || '';

    this.popover.classList.remove('hidden');
    const popW = this.popover.offsetWidth || 372;
    const popH = this.popover.offsetHeight || 250;
    this.popover.style.left = `${Math.max(12, Math.round((window.innerWidth - popW) / 2))}px`;
    this.popover.style.top = `${Math.max(64, Math.round((window.innerHeight - popH) / 2))}px`;
    setTimeout(() => this.popTextarea.focus(), 20);
  }

  public closePopover(): void {
    this.popoverOpen = false;
    this.editingId = '';
    this.activeDraft = null;
    this.popover.classList.add('hidden');
  }

  public render(): void {
    const total = this.items.length;
    this.badgeEl.textContent = String(total);
    this.badgeEl.classList.toggle('hidden', total === 0);

    const currentPath = this.callbacks.getCurrentDoc()?.filePath || '';
    const isCurrent = this.scope === 'current';
    this.scopeCurrentBtn.classList.toggle('active', isCurrent);
    this.scopeAllBtn.classList.toggle('active', !isCurrent);

    const visible = isCurrent && currentPath
      ? this.items.filter((it) => it.filePath === currentPath)
      : this.items;
    this.scopeCountEl.textContent = `${visible.length} 条`;

    const caps = this.callbacks.getHostCapabilities();
    const canContext = Boolean(caps?.updateModelContext);
    const canSend = Boolean(caps?.message);

    this.hostTipEl.textContent = canContext
      ? '批注已作为上下文 pill 挂起到 AGY 输入框上方，发送下一条消息时会自动附带。'
      : '当前宿主未开启上下文挂载，可点击复制 Markdown 后手动发给 AGY。';
    this.copyMdBtn.classList.toggle('hidden', total === 0);
    this.sendBtn.classList.toggle('hidden', !canSend || total === 0);
    this.clearBtn.disabled = total === 0;

    this.listEl.innerHTML = '';
    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'ann-empty';
      empty.textContent = isCurrent
        ? '当前文档暂无批注。在正文或源码划词后按 C 添加批注，或按 ⌘L 直接引用。'
        : '暂无待发送的批注或引用。';
      this.listEl.appendChild(empty);
      return;
    }

    for (const item of visible) {
      const globalIdx = this.items.findIndex((it) => it.id === item.id) + 1;
      const card = document.createElement('div');
      card.className = `ann-card${item.filePath === currentPath ? ' current-doc' : ''}`;

      const head = document.createElement('div');
      head.className = 'ann-card-head';

      const idxEl = document.createElement('span');
      idxEl.className = 'ann-idx';
      idxEl.textContent = `#${globalIdx}`;

      const kindEl = document.createElement('span');
      kindEl.className = 'ann-kind-pill';
      kindEl.textContent = item.kind === 'quote' ? '引用' : '批注';

      const targetEl = document.createElement('span');
      targetEl.className = 'ann-kind-pill';
      targetEl.textContent = TARGET_LABELS[item.targetType];

      const fileEl = document.createElement('span');
      fileEl.className = 'ann-file-label';
      fileEl.textContent = item.relPath.split('/').pop() || item.filePath.split('/').pop() || '';
      fileEl.title = item.filePath;

      head.append(idxEl, kindEl, targetEl, fileEl);
      card.appendChild(head);

      if (item.quote) {
        const quoteEl = document.createElement('div');
        quoteEl.className = 'ann-quote-preview';
        quoteEl.textContent = item.quote;
        card.appendChild(quoteEl);
      }

      if (item.text) {
        const bodyEl = document.createElement('div');
        bodyEl.className = 'ann-body-text';
        bodyEl.textContent = item.text;
        card.appendChild(bodyEl);
      }

      const actions = document.createElement('div');
      actions.className = 'ann-card-actions';

      const locateBtn = document.createElement('button');
      locateBtn.type = 'button';
      locateBtn.className = 'ghost-btn';
      locateBtn.textContent = '定位';
      locateBtn.addEventListener('click', () => {
        void this.callbacks.onLocate(item);
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'ghost-btn';
      editBtn.textContent = item.kind === 'quote' ? '加批注' : '编辑';
      editBtn.addEventListener('click', () => this.openEdit(item));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ghost-btn danger-ghost';
      delBtn.textContent = '删除';
      delBtn.addEventListener('click', async () => {
        this.items = this.items.filter((it) => it.id !== item.id);
        this.render();
        await this.syncToHost();
        this.callbacks.onNotify('已移除该条批注', 'ok');
      });

      actions.append(locateBtn, editBtn, delBtn);
      card.appendChild(actions);
      this.listEl.appendChild(card);
    }
  }

  public async syncToHost(): Promise<void> {
    if (!this.callbacks.getHostCapabilities()?.updateModelContext) {
      return;
    }
    const content = this.items.map((item, idx) => ({
      type: 'text' as const,
      text: buildContextBlock(item, idx + 1),
      _meta: {
        'com.google.antigravity/ui': {
          label: buildPillLabel(item, idx + 1),
          description: buildPillDescription(item),
          group: '反重力 Obsidian 预览',
        },
      },
    }));
    try {
      await this.app.updateModelContext({ content });
    } catch (err) {
      console.error('[local-obsidian-preview] updateModelContext 同步失败:', err);
      this.callbacks.onNotify('同步批注到 AGY 输入框失败', 'error');
    }
  }

  private async addItem(draft: AnnotationDraft, kind: AnnotationKind, text: string): Promise<void> {
    const doc = this.callbacks.getCurrentDoc();
    if (!doc) {
      this.callbacks.onNotify('请先打开一篇 Markdown 文档', 'error');
      return;
    }
    const now = new Date().toISOString();
    const item: AnnotationItem = {
      id: `lmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      filePath: doc.filePath,
      relPath: doc.relPath || doc.title || doc.filePath,
      kind,
      targetType: draft.targetType,
      text,
      quote: draft.quote,
      headingContext: draft.headingContext,
      imageSrc: draft.imageSrc,
      lineStart: draft.lineStart,
      lineEnd: draft.lineEnd,
      createdAt: now,
      updatedAt: now,
    };

    this.items.push(item);
    this.render();
    await this.syncToHost();
    const canContext = Boolean(this.callbacks.getHostCapabilities()?.updateModelContext);
    this.callbacks.onNotify(
      canContext
        ? kind === 'quote'
          ? '已作为引用 pill 挂起到 AGY 输入框'
          : '已作为批注 pill 挂起到 AGY 输入框'
        : '已记录批注（可在右侧抽屉复制）',
      'ok'
    );
  }

  private async submitPopover(): Promise<void> {
    const text = this.popTextarea.value.trim();
    if (!text) {
      this.popTextarea.focus();
      return;
    }
    if (this.editingId) {
      const target = this.items.find((it) => it.id === this.editingId);
      if (target) {
        target.kind = 'comment';
        target.text = text;
        target.updatedAt = new Date().toISOString();
      }
      this.closePopover();
      this.render();
      await this.syncToHost();
      this.callbacks.onNotify('已更新批注并同步', 'ok');
      return;
    }
    const draft = this.activeDraft;
    if (!draft) {
      this.closePopover();
      return;
    }
    this.closePopover();
    await this.addItem(draft, 'comment', text);
  }

  private computeOverlayPos(rect: AnchorRect, width: number, height: number): { left: number; top: number } {
    const margin = 10;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const left = Math.min(maxLeft, Math.max(margin, rect.left));
    let top = rect.bottom + 8;
    if (top + height + margin > window.innerHeight) {
      const above = rect.top - height - 8;
      top = above >= margin ? above : Math.max(margin, window.innerHeight - height - margin);
    }
    return { left: Math.round(left), top: Math.round(top) };
  }

  private bindEvents(): void {
    this.toggleBtn.addEventListener('click', () => this.toggleDrawer());
    this.closeBtn.addEventListener('click', () => this.toggleDrawer(false));

    this.scopeCurrentBtn.addEventListener('click', () => {
      this.scope = 'current';
      this.render();
    });
    this.scopeAllBtn.addEventListener('click', () => {
      this.scope = 'all';
      this.render();
    });

    this.clearBtn.addEventListener('click', async () => {
      if (this.items.length === 0) return;
      this.items = [];
      this.render();
      await this.syncToHost();
      this.callbacks.onNotify('已清空全部批注', 'ok');
    });

    this.copyMdBtn.addEventListener('click', async () => {
      if (this.items.length === 0) return;
      try {
        await navigator.clipboard.writeText(formatAnnotationsMarkdown(this.items));
        this.callbacks.onNotify('已复制 Markdown 格式批注', 'ok');
      } catch {
        this.callbacks.onNotify('剪贴板不可用，请手动复制', 'error');
      }
    });

    this.sendBtn.addEventListener('click', async () => {
      if (this.items.length === 0 || !this.callbacks.getHostCapabilities()?.message) return;
      const snapshot = [...this.items];
      const msgText = `请查看我在反重力 Obsidian 预览中添加的 ${snapshot.length} 条批注与引用：\n\n${formatAnnotationsMarkdown(snapshot)}`;
      this.sendBtn.disabled = true;
      try {
        const res = await this.app.sendMessage({
          role: 'user',
          content: [{ type: 'text', text: msgText }],
        });
        if (res.isError) {
          this.callbacks.onNotify('发送被宿主拒绝，请使用输入框发送', 'error');
          return;
        }
        this.items = [];
        this.render();
        await this.syncToHost();
        this.toggleDrawer(false);
        this.callbacks.onNotify('已将全部批注发送给 AGY', 'ok');
      } catch (err) {
        this.callbacks.onNotify(`发送失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
      } finally {
        this.sendBtn.disabled = false;
      }
    });

    this.capsuleCommentBtn.addEventListener('click', () => {
      void this.openComposerForPending();
    });
    this.capsuleQuoteBtn.addEventListener('click', () => {
      void this.quotePending();
    });

    this.popCloseBtn.addEventListener('click', () => this.closePopover());
    this.popCancelBtn.addEventListener('click', () => this.closePopover());
    this.popQuoteBtn.addEventListener('click', async () => {
      const draft = this.activeDraft;
      if (!draft || this.editingId) return;
      this.closePopover();
      await this.addItem(draft, 'quote', '');
    });
    this.popSubmitBtn.addEventListener('click', () => void this.submitPopover());
    this.popTextarea.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void this.submitPopover();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.closePopover();
      }
    });
  }
}
