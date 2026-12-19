import { defaultKeymap } from '@codemirror/commands';
import { html } from '@codemirror/lang-html';
import {
  HighlightStyle,
  bracketMatching,
  foldGutter,
  foldKeymap,
  syntaxHighlighting,
} from '@codemirror/language';
import { closeSearchPanel, highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';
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

const annotatedLineDecoration = Decoration.line({ class: 'cm-lhp-annotated-line' });
const pulseLineDecoration = Decoration.line({ class: 'cm-lhp-pulse-line' });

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
          next = buildLineRangeDecorations(tr.state.doc, eff.value,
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
    btn.className = 'cm-lhp-plus-btn';
    btn.textContent = '+';
    btn.title = '为当前行添加 AGY 批注';
    return btn;
  }
}

const commentPlusMarker = new CommentPlusMarker();

const lightHighlightStyle = HighlightStyle.define([
  { tag: [tags.tagName, tags.angleBracket], color: '#0550ae' },
  { tag: [tags.attributeName], color: '#6f42c1' },
  { tag: [tags.attributeValue, tags.string], color: '#0a3069' },
  { tag: [tags.comment], color: '#6e7781', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.operator], color: '#cf222e' },
  { tag: [tags.number, tags.bool, tags.null], color: '#0550ae' },
  { tag: [tags.variableName, tags.propertyName], color: '#116329' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#8250df' },
  { tag: [tags.typeName, tags.className], color: '#953800' },
  { tag: [tags.meta, tags.documentMeta], color: '#57606a' },
]);

const darkHighlightStyle = HighlightStyle.define([
  { tag: [tags.tagName, tags.angleBracket], color: '#7ee787' },
  { tag: [tags.attributeName], color: '#79c0ff' },
  { tag: [tags.attributeValue, tags.string], color: '#a5d6ff' },
  { tag: [tags.comment], color: '#8b949e', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.operator], color: '#ff7b72' },
  { tag: [tags.number, tags.bool, tags.null], color: '#79c0ff' },
  { tag: [tags.variableName, tags.propertyName], color: '#ffa657' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#d2a8ff' },
  { tag: [tags.typeName, tags.className], color: '#ffa657' },
  { tag: [tags.meta, tags.documentMeta], color: '#8b949e' },
]);

function buildBaseEditorTheme(isDark: boolean): Extension {
  return EditorView.theme(
    {
      '&': {
        height: '100%',
        backgroundColor: 'var(--lhp-bg)',
        color: 'var(--lhp-fg)',
        fontFamily: 'var(--lhp-mono)',
        fontSize: '12px',
      },
      '.cm-scroller': {
        overflow: 'auto',
        fontFamily: 'var(--lhp-mono)',
        lineHeight: '1.55',
      },
      '.cm-content': {
        padding: '8px 0',
        caretColor: 'var(--lhp-primary)',
      },
      '.cm-gutters': {
        backgroundColor: 'var(--lhp-card)',
        color: 'var(--lhp-muted)',
        borderRight: '1px solid var(--lhp-border)',
        userSelect: 'none',
      },
      '.cm-lineNumbers .cm-gutterElement': {
        padding: '0 6px 0 8px',
        minWidth: '38px',
        fontVariantNumeric: 'tabular-nums',
      },
      '.cm-activeLine': {
        backgroundColor: isDark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(15, 23, 42, 0.035)',
      },
      '.cm-activeLineGutter': {
        backgroundColor: isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(15, 23, 42, 0.06)',
        color: 'var(--lhp-fg)',
        fontWeight: '600',
      },
      '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
        backgroundColor: isDark ? 'rgba(56, 189, 248, 0.28)' : 'rgba(2, 132, 199, 0.18)',
      },
      '.cm-foldGutter .cm-gutterElement': {
        padding: '0 3px',
        cursor: 'pointer',
      },
      '.cm-lhp-comment-gutter .cm-gutterElement': {
        padding: '0 4px 0 2px',
        width: '22px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: 'pointer',
      },
      '.cm-searchMatch': {
        backgroundColor: isDark ? 'rgba(245, 158, 11, 0.28)' : 'rgba(245, 158, 11, 0.24)',
        outline: '1px solid rgba(217, 119, 6, 0.55)',
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: isDark ? 'rgba(2, 132, 199, 0.45)' : 'rgba(2, 132, 199, 0.30)',
      },
      '.cm-panels': {
        backgroundColor: 'var(--lhp-card)',
        color: 'var(--lhp-fg)',
        borderBottom: '1px solid var(--lhp-border)',
      },
      '.cm-panels.cm-panels-top': {
        borderBottom: '1px solid var(--lhp-border)',
      },
      '.cm-panel.cm-search': {
        padding: '6px 10px',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: '6px',
        fontFamily: 'var(--lhp-font)',
        fontSize: '11.5px',
      },
      '.cm-panel.cm-search input.cm-textfield': {
        height: '24px',
        padding: '0 8px',
        borderRadius: '5px',
        border: '1px solid var(--lhp-border)',
        backgroundColor: 'var(--lhp-input-bg)',
        color: 'var(--lhp-fg)',
        fontSize: '11.5px',
        outline: 'none',
      },
      '.cm-panel.cm-search input.cm-textfield:focus': {
        borderColor: 'var(--lhp-primary)',
      },
      '.cm-panel.cm-search button.cm-button': {
        height: '24px',
        padding: '0 8px',
        borderRadius: '5px',
        border: '1px solid var(--lhp-border)',
        backgroundImage: 'none',
        backgroundColor: 'transparent',
        color: 'var(--lhp-fg)',
        fontSize: '11px',
        cursor: 'pointer',
      },
      '.cm-panel.cm-search button.cm-button:hover': {
        backgroundColor: 'var(--lhp-hover)',
      },
      '.cm-panel.cm-search label': {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '3px',
        fontSize: '11px',
        color: 'var(--lhp-muted)',
      },
    },
    { dark: isDark }
  );
}

/** 基于 CodeMirror 6 的 HTML 源码查看器 */
export class SourceViewer {
  private view: EditorView;
  private wrapCompartment = new Compartment();
  private themeCompartment = new Compartment();
  private options: SourceViewerOptions;
  private selectionTimer = 0;
  private pulseTimer = 0;
  private lastAnnotatedRanges: SourceLineRange[] = [];

  constructor(options: SourceViewerOptions) {
    this.options = options;
    const isDark = options.theme === 'dark';
    const wordWrap = options.wordWrap !== false;

    const commentGutter = gutter({
      class: 'cm-lhp-comment-gutter',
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
        html(),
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
    if (this.selectionTimer) {
      clearTimeout(this.selectionTimer);
    }
    this.selectionTimer = window.setTimeout(() => {
      this.selectionTimer = 0;
      const payload = this.getCurrentSelectionPayload();
      if (payload) {
        this.options.onSelectionChange?.(payload);
      } else {
        this.options.onSelectionClear?.();
      }
    }, 20);
  }

  getCurrentSelectionPayload(): SourceSelectionPayload | null {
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
    return this.view.state.doc.toString();
  }

  setTheme(theme: 'light' | 'dark'): void {
    const isDark = theme === 'dark';
    this.view.dispatch({
      effects: this.themeCompartment.reconfigure(this.buildThemeExtensions(isDark)),
    });
  }

  setWordWrap(enabled: boolean): void {
    this.view.dispatch({
      effects: this.wrapCompartment.reconfigure(enabled ? EditorView.lineWrapping : []),
    });
  }

  openSearch(): void {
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
    closeSearchPanel(this.view);
  }

  syncAnnotations(items: SourceLineRange[]): void {
    this.lastAnnotatedRanges = items;
    this.view.dispatch({
      effects: setAnnotatedLinesEffect.of(items),
    });
  }

  highlightLines(startLine: number, endLine: number): void {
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
      this.view.dispatch({
        effects: setPulseLinesEffect.of([]),
      });
    }, 1200);
  }
}
