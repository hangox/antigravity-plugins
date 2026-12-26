/**
 * 反重力 Obsidian 预览 —— CodeMirror 6 Markdown 源码查看器
 *
 * 特点：
 * - 只读模式防误改原文件，但支持自由划词触发 Comment (C) | Quote (⌘L) 批注
 * - 支持亮/暗色主题无缝切换、行号、当前行高亮、自动换行开关、搜索面板
 * - 支持代码折行（foldGutter）、批注行底色标记与跳转脉冲高亮
 * - 提供 scrollToLine / setContent / openSearch / dispose 等完整生命周期方法
 */

import { defaultKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import {
  HighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  syntaxHighlighting,
} from '@codemirror/language';
import {
  closeSearchPanel,
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from '@codemirror/search';
import {
  Compartment,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from '@codemirror/view';
import { tags } from '@lezer/highlight';

export interface SourceAnchorRect {
  left: number;
  top: number;
  right?: number;
  bottom: number;
  width?: number;
  height?: number;
}

export interface SourceDraft {
  kind: 'source';
  quote: string;
  startLine: number;
  endLine: number;
}

export interface SourceSelectionPayload {
  rect: SourceAnchorRect;
  draft: SourceDraft;
}

export interface SourceLineRange {
  startLine: number;
  endLine: number;
}

export interface SourceViewerOptions {
  parent: HTMLElement;
  theme?: 'light' | 'dark';
  wordWrap?: boolean;
  onSelectionChange?: (payload: SourceSelectionPayload) => void;
  onSelectionClear?: () => void;
  onCommentTrigger?: (payload: SourceSelectionPayload) => void;
  onShortcut?: (action: 'comment' | 'quote', payload: SourceSelectionPayload) => void;
}

const setAnnotatedLinesEffect = StateEffect.define<SourceLineRange[]>();
const setPulseLinesEffect = StateEffect.define<SourceLineRange[]>();

const annotatedLineDecoration = Decoration.line({ class: 'cm-lmp-annotated-line' });
const pulseLineDecoration = Decoration.line({ class: 'cm-lmp-pulse-line' });

function buildLineRangeDecorations(
  doc: EditorState['doc'],
  ranges: SourceLineRange[],
  deco: Decoration
): DecorationSet {
  if (ranges.length === 0 || doc.lines === 0) {
    return Decoration.none;
  }
  const lineSet = new Set<number>();
  for (const r of ranges) {
    const start = Math.max(1, Math.min(doc.lines, Math.floor(r.startLine || 1)));
    const end = Math.max(start, Math.min(doc.lines, Math.floor(r.endLine || start)));
    for (let ln = start; ln <= end; ln += 1) {
      lineSet.add(ln);
    }
  }
  const sortedLines = [...lineSet].sort((a, b) => a - b);
  const builder = new RangeSetBuilder<Decoration>();
  for (const ln of sortedLines) {
    const lineObj = doc.line(ln);
    builder.add(lineObj.from, lineObj.from, deco);
  }
  return builder.finish();
}

function createLineRangeField(effectType: typeof setAnnotatedLinesEffect): StateField<DecorationSet> {
  return StateField.define<DecorationSet>({
    create() {
      return Decoration.none;
    },
    update(current, tr) {
      let next = tr.docChanged ? current.map(tr.changes) : current;
      for (const eff of tr.effects) {
        if (eff.is(effectType)) {
          next = buildLineRangeDecorations(
            tr.state.doc,
            eff.value,
            effectType === setAnnotatedLinesEffect ? annotatedLineDecoration : pulseLineDecoration
          );
        }
      }
      return next;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

const annotatedLinesField = createLineRangeField(setAnnotatedLinesEffect);
const pulseLinesField = createLineRangeField(setPulseLinesEffect);

class CommentPlusMarker extends GutterMarker {
  toDOM(): HTMLElement {
    const btn = document.createElement('span');
    btn.className = 'cm-lmp-plus-btn';
    btn.textContent = '+';
    btn.title = '为当前行添加批注';
    return btn;
  }
}

const commentPlusMarker = new CommentPlusMarker();

const lightHighlightStyle = HighlightStyle.define([
  { tag: [tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6], color: '#3b5bdb', fontWeight: '600' },
  { tag: [tags.strong], color: '#181c24', fontWeight: '700' },
  { tag: [tags.emphasis], color: '#334155', fontStyle: 'italic' },
  { tag: [tags.strikethrough], color: '#64748b', textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: '#0969da' },
  { tag: [tags.monospace], color: '#9a3412' },
  { tag: [tags.quote], color: '#5b6476', fontStyle: 'italic' },
  { tag: [tags.list, tags.processingInstruction], color: '#6f42c1' },
  { tag: [tags.tagName, tags.angleBracket], color: '#0550ae' },
  { tag: [tags.attributeName], color: '#6f42c1' },
  { tag: [tags.attributeValue, tags.string], color: '#0a3069' },
  { tag: [tags.comment], color: '#6e7781', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.operator], color: '#cf222e' },
  { tag: [tags.number, tags.bool, tags.null], color: '#0550ae' },
  { tag: [tags.meta, tags.documentMeta], color: '#57606a' },
]);

const darkHighlightStyle = HighlightStyle.define([
  { tag: [tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6], color: '#91a7ff', fontWeight: '600' },
  { tag: [tags.strong], color: '#f1f5f9', fontWeight: '700' },
  { tag: [tags.emphasis], color: '#cbd5e1', fontStyle: 'italic' },
  { tag: [tags.strikethrough], color: '#94a0b8', textDecoration: 'line-through' },
  { tag: [tags.link, tags.url], color: '#79c0ff' },
  { tag: [tags.monospace], color: '#ffa657' },
  { tag: [tags.quote], color: '#94a0b8', fontStyle: 'italic' },
  { tag: [tags.list, tags.processingInstruction], color: '#d2a8ff' },
  { tag: [tags.tagName, tags.angleBracket], color: '#7ee787' },
  { tag: [tags.attributeName], color: '#79c0ff' },
  { tag: [tags.attributeValue, tags.string], color: '#a5d6ff' },
  { tag: [tags.comment], color: '#8b949e', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.operator], color: '#ff7b72' },
  { tag: [tags.number, tags.bool, tags.null], color: '#79c0ff' },
  { tag: [tags.meta, tags.documentMeta], color: '#8b949e' },
]);

function buildBaseEditorTheme(isDark: boolean): Extension {
  return EditorView.theme(
    {
      '&': {
        height: '100%',
        backgroundColor: 'var(--lmp-bg, #fcfcfd)',
        color: 'var(--lmp-fg, #181c24)',
        fontFamily: 'var(--lmp-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)',
        fontSize: '13px',
      },
      '.cm-scroller': {
        overflow: 'auto',
        fontFamily: 'var(--lmp-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace)',
        lineHeight: '1.68',
      },
      '.cm-content': {
        padding: '14px 0 48px',
        caretColor: 'var(--lmp-accent, #3b5bdb)',
      },
      '.cm-line': {
        padding: '0 18px 0 10px',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--lmp-surface, #ffffff)',
        color: 'var(--lmp-muted, #5b6476)',
        borderRight: '1px solid var(--lmp-border, #e6e9f0)',
        userSelect: 'none',
      },
      '.cm-lineNumbers .cm-gutterElement': {
        padding: '0 8px 0 10px',
        minWidth: '44px',
        fontVariantNumeric: 'tabular-nums',
        fontSize: '12px',
      },
      '.cm-activeLine': {
        backgroundColor: isDark ? 'rgba(116, 143, 252, 0.08)' : 'rgba(59, 91, 219, 0.045)',
      },
      '.cm-activeLineGutter': {
        backgroundColor: isDark ? 'rgba(116, 143, 252, 0.14)' : 'rgba(59, 91, 219, 0.08)',
        color: 'var(--lmp-fg, #181c24)',
        fontWeight: '600',
      },
      '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
        backgroundColor: isDark ? 'rgba(116, 143, 252, 0.30)' : 'rgba(59, 91, 219, 0.18)',
      },
      '.cm-foldGutter .cm-gutterElement': {
        padding: '0 3px',
        cursor: 'pointer',
      },
      '.cm-lmp-comment-gutter .cm-gutterElement': {
        padding: '0 4px 0 2px',
        width: '22px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: 'pointer',
      },
      '.cm-lmp-plus-btn': {
        opacity: '0',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '16px',
        height: '16px',
        borderRadius: '4px',
        fontSize: '12px',
        fontWeight: '600',
        color: 'var(--lmp-accent, #3b5bdb)',
        backgroundColor: isDark ? 'rgba(116, 143, 252, 0.18)' : 'rgba(59, 91, 219, 0.10)',
        transition: 'opacity 140ms ease',
      },
      '.cm-gutterElement:hover .cm-lmp-plus-btn, .cm-activeLineGutter .cm-lmp-plus-btn': {
        opacity: '0.85',
      },
      '.cm-lmp-annotated-line': {
        backgroundColor: isDark ? 'rgba(250, 204, 21, 0.10)' : 'rgba(250, 204, 21, 0.14)',
      },
      '.cm-lmp-pulse-line': {
        backgroundColor: isDark ? 'rgba(116, 143, 252, 0.28)' : 'rgba(59, 91, 219, 0.16)',
        transition: 'background-color 300ms ease',
      },
      '.cm-searchMatch': {
        backgroundColor: isDark ? 'rgba(245, 158, 11, 0.28)' : 'rgba(245, 158, 11, 0.24)',
        outline: '1px solid rgba(217, 119, 6, 0.55)',
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: isDark ? 'rgba(116, 143, 252, 0.45)' : 'rgba(59, 91, 219, 0.28)',
      },
      '.cm-panels': {
        backgroundColor: 'var(--lmp-surface, #ffffff)',
        color: 'var(--lmp-fg, #181c24)',
        borderBottom: '1px solid var(--lmp-border, #e6e9f0)',
      },
      '.cm-panel.cm-search': {
        padding: '7px 12px',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '6px',
        fontFamily: 'var(--lmp-font, Inter, -apple-system, sans-serif)',
        fontSize: '12px',
      },
      '.cm-panel.cm-search input.cm-textfield': {
        height: '26px',
        padding: '0 8px',
        borderRadius: '6px',
        border: '1px solid var(--lmp-border, #e6e9f0)',
        backgroundColor: 'var(--lmp-bg, #fcfcfd)',
        color: 'var(--lmp-fg, #181c24)',
        fontSize: '12px',
        outline: 'none',
      },
      '.cm-panel.cm-search input.cm-textfield:focus': {
        borderColor: 'var(--lmp-accent, #3b5bdb)',
      },
      '.cm-panel.cm-search button.cm-button': {
        height: '26px',
        padding: '0 9px',
        borderRadius: '6px',
        border: '1px solid var(--lmp-border, #e6e9f0)',
        backgroundImage: 'none',
        backgroundColor: 'transparent',
        color: 'var(--lmp-fg, #181c24)',
        fontSize: '11.5px',
        cursor: 'pointer',
      },
      '.cm-panel.cm-search button.cm-button:hover': {
        backgroundColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)',
      },
      '.cm-panel.cm-search label': {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        fontSize: '11.5px',
        color: 'var(--lmp-muted, #5b6476)',
      },
    },
    { dark: isDark }
  );
}

/** 基于 CodeMirror 6 的只读 Markdown 源码查看器 */
export class SourceViewer {
  private view: EditorView;
  private wrapCompartment = new Compartment();
  private themeCompartment = new Compartment();
  private options: SourceViewerOptions;
  private selectionTimer = 0;
  private pulseTimer = 0;
  private lastAnnotatedRanges: SourceLineRange[] = [];
  private disposed = false;

  constructor(options: SourceViewerOptions) {
    this.options = options;
    const isDark = options.theme === 'dark';
    const wordWrap = options.wordWrap !== false;

    const commentGutter = gutter({
      class: 'cm-lmp-comment-gutter',
      lineMarker: () => commentPlusMarker,
      domEventHandlers: {
        click: (view, line, event) => {
          event.preventDefault();
          event.stopPropagation();
          const lineObj = view.state.doc.lineAt(line.from);
          const payload = this.buildPayloadForLineClick(lineObj.number, event as MouseEvent);
          if (payload) {
            this.options.onCommentTrigger?.(payload);
          }
          return true;
        },
      },
    });

    const shortcutKeymap = Prec.highest(
      keymap.of([
        {
          key: 'c',
          run: (view) => {
            if (!this.isEditorContentFocused(view)) return false;
            const payload = this.getCurrentSelectionPayload();
            if (!payload) return false;
            this.options.onShortcut?.('comment', payload);
            return true;
          },
        },
        {
          key: 'Mod-l',
          run: (view) => {
            if (!this.isEditorContentFocused(view)) return false;
            const payload = this.getCurrentSelectionPayload();
            if (!payload) return false;
            this.options.onShortcut?.('quote', payload);
            return true;
          },
        },
      ])
    );

    const state = EditorState.create({
      doc: '',
      extensions: [
        EditorState.readOnly.of(true),
        EditorView.contentAttributes.of({ 'aria-readonly': 'true' }),
        markdown({ base: markdownLanguage }),
        lineNumbers(),
        commentGutter,
        highlightActiveLineGutter(),
        highlightActiveLine(),
        foldGutter(),
        bracketMatching(),
        highlightSelectionMatches(),
        search({ top: true }),
        annotatedLinesField,
        pulseLinesField,
        this.wrapCompartment.of(wordWrap ? EditorView.lineWrapping : []),
        this.themeCompartment.of(this.buildThemeExtensions(isDark)),
        shortcutKeymap,
        keymap.of([...searchKeymap, ...foldKeymap, ...defaultKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.selectionSet) {
            this.scheduleInspectSelection();
          }
        }),
        EditorView.domEventHandlers({
          mouseup: () => {
            this.scheduleInspectSelection();
          },
          scroll: () => {
            this.options.onSelectionClear?.();
          },
        }),
      ],
    });

    this.view = new EditorView({
      state,
      parent: options.parent,
    });
  }

  private buildThemeExtensions(isDark: boolean): Extension[] {
    return [
      buildBaseEditorTheme(isDark),
      syntaxHighlighting(isDark ? darkHighlightStyle : lightHighlightStyle),
    ];
  }

  private isEditorContentFocused(view: EditorView): boolean {
    const active = document.activeElement;
    if (!active) return false;
    return view.contentDOM === active || view.contentDOM.contains(active);
  }

  private scheduleInspectSelection(): void {
    if (this.disposed) return;
    if (this.selectionTimer) {
      clearTimeout(this.selectionTimer);
    }
    this.selectionTimer = window.setTimeout(() => {
      this.selectionTimer = 0;
      if (this.disposed) return;
      const payload = this.getCurrentSelectionPayload();
      if (payload) {
        this.options.onSelectionChange?.(payload);
      } else {
        this.options.onSelectionClear?.();
      }
    }, 20);
  }

  getCurrentSelectionPayload(): SourceSelectionPayload | null {
    if (this.disposed) return null;
    const { state } = this.view;
    const main = state.selection.main;
    if (main.empty) return null;

    const quote = state.sliceDoc(main.from, main.to);
    if (!quote.trim()) return null;

    const startLine = state.doc.lineAt(main.from).number;
    const endAnchor = Math.max(main.from, main.to - 1);
    const endLine = state.doc.lineAt(endAnchor).number;

    const endCoords = this.view.coordsAtPos(main.to) ?? this.view.coordsAtPos(main.from);
    const startCoords = this.view.coordsAtPos(main.from) ?? endCoords;
    if (!endCoords || !startCoords) return null;

    return {
      rect: {
        left: Math.min(startCoords.left, endCoords.left),
        top: Math.min(startCoords.top, endCoords.top),
        right: Math.max(startCoords.right, endCoords.right),
        bottom: Math.max(startCoords.bottom, endCoords.bottom),
        width: Math.abs(endCoords.right - startCoords.left),
        height: Math.abs(endCoords.bottom - startCoords.top),
      },
      draft: {
        kind: 'source',
        quote: quote.trim(),
        startLine,
        endLine,
      },
    };
  }

  private buildPayloadForLineClick(lineNo: number, ev: MouseEvent): SourceSelectionPayload | null {
    const current = this.getCurrentSelectionPayload();
    if (current && current.draft.startLine <= lineNo && lineNo <= current.draft.endLine) {
      return current;
    }

    const { doc } = this.view.state;
    if (lineNo < 1 || lineNo > doc.lines) return null;
    const lineObj = doc.line(lineNo);
    const lineText = lineObj.text.trim() || lineObj.text;
    const coords = this.view.coordsAtPos(lineObj.from);
    const rect: SourceAnchorRect = coords
      ? {
          left: Math.max(coords.left, ev.clientX + 8),
          top: coords.top,
          bottom: coords.bottom,
        }
      : {
          left: ev.clientX + 8,
          top: ev.clientY,
          bottom: ev.clientY + 18,
        };

    return {
      rect,
      draft: {
        kind: 'source',
        quote: lineText || `(空行 L${lineNo})`,
        startLine: lineNo,
        endLine: lineNo,
      },
    };
  }

  setContent(text: string): void {
    if (this.disposed) return;
    const cur = this.view.state.doc.toString();
    if (cur !== text) {
      this.view.dispatch({
        changes: { from: 0, to: this.view.state.doc.length, insert: text },
        effects: setAnnotatedLinesEffect.of(this.lastAnnotatedRanges),
      });
    } else {
      this.syncAnnotations(this.lastAnnotatedRanges);
    }
  }

  getContent(): string {
    return this.disposed ? '' : this.view.state.doc.toString();
  }

  setTheme(theme: 'light' | 'dark'): void {
    if (this.disposed) return;
    const isDark = theme === 'dark';
    this.view.dispatch({
      effects: this.themeCompartment.reconfigure(this.buildThemeExtensions(isDark)),
    });
  }

  setWordWrap(enabled: boolean): void {
    if (this.disposed) return;
    this.view.dispatch({
      effects: this.wrapCompartment.reconfigure(enabled ? EditorView.lineWrapping : []),
    });
  }

  openSearch(): void {
    if (this.disposed) return;
    openSearchPanel(this.view);
    const input = this.view.dom.querySelector<HTMLInputElement>(
      '.cm-panel.cm-search input[name="search"], .cm-panel.cm-search input.cm-textfield'
    );
    if (input) {
      input.focus();
      input.select();
    }
  }

  closeSearch(): void {
    if (this.disposed) return;
    closeSearchPanel(this.view);
  }

  syncAnnotations(items: SourceLineRange[]): void {
    if (this.disposed) return;
    this.lastAnnotatedRanges = items;
    this.view.dispatch({
      effects: setAnnotatedLinesEffect.of(items),
    });
  }

  scrollToLine(line: number): void {
    if (this.disposed) return;
    const { doc } = this.view.state;
    if (doc.lines === 0) return;
    const safeLine = Math.max(1, Math.min(doc.lines, Math.floor(line || 1)));
    const targetLine = doc.line(safeLine);
    this.view.dispatch({
      effects: EditorView.scrollIntoView(targetLine.from, { y: 'center' }),
    });
  }

  highlightLines(startLine: number, endLine: number): void {
    if (this.disposed) return;
    const { doc } = this.view.state;
    if (doc.lines === 0) return;
    const safeStart = Math.max(1, Math.min(doc.lines, Math.floor(startLine || 1)));
    const safeEnd = Math.max(safeStart, Math.min(doc.lines, Math.floor(endLine || safeStart)));
    const targetLine = doc.line(safeStart);

    this.view.dispatch({
      effects: [
        EditorView.scrollIntoView(targetLine.from, { y: 'center' }),
        setPulseLinesEffect.of([{ startLine: safeStart, endLine: safeEnd }]),
      ],
    });

    if (this.pulseTimer) {
      clearTimeout(this.pulseTimer);
    }
    this.pulseTimer = window.setTimeout(() => {
      this.pulseTimer = 0;
      if (this.disposed) return;
      this.view.dispatch({
        effects: setPulseLinesEffect.of([]),
      });
    }, 1200);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.selectionTimer) {
      clearTimeout(this.selectionTimer);
      this.selectionTimer = 0;
    }
    if (this.pulseTimer) {
      clearTimeout(this.pulseTimer);
      this.pulseTimer = 0;
    }
    this.view.destroy();
  }
}

// 挂载到全局供按需加载的 /__vendor__/cm6/source-viewer.js IIFE 包调用
if (typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__LOP_SOURCE_VIEWER_CLASS__ = SourceViewer;
}
