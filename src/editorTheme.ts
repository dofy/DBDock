import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, RangeSetBuilder, type Extension, type StateEffect } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { tags } from "@lezer/highlight";

/**
 * Shared CodeMirror 6 syntax highlighting mapped to PR-A0 semantic `--syntax-*`
 * tokens so light and dark appearances switch cleanly via CSS custom properties.
 */
export const editorHighlightStyle = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.operatorKeyword,
      tags.modifier,
      tags.self,
    ],
    color: "var(--syntax-keyword)",
    fontWeight: "600",
  },
  {
    tag: [
      tags.propertyName,
      tags.definition(tags.propertyName),
      tags.special(tags.propertyName),
      tags.attributeName,
    ],
    color: "var(--syntax-keyword)",
  },
  {
    tag: [
      tags.string,
      tags.special(tags.string),
      tags.regexp,
      tags.attributeValue,
    ],
    color: "var(--syntax-string)",
  },
  {
    tag: [tags.number, tags.integer, tags.float, tags.literal],
    color: "var(--syntax-number)",
  },
  {
    tag: [
      tags.standard(tags.name),
      tags.function(tags.variableName),
      tags.function(tags.propertyName),
      tags.function(tags.definition(tags.variableName)),
      tags.function(tags.name),
      tags.labelName,
      tags.macroName,
    ],
    color: "var(--syntax-function)",
  },
  {
    tag: [
      tags.typeName,
      tags.definition(tags.typeName),
      tags.className,
      tags.definition(tags.className),
      tags.namespace,
      tags.tagName,
      tags.special(tags.name),
      tags.special(tags.variableName),
    ],
    color: "var(--syntax-type)",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: "var(--syntax-comment)",
    fontStyle: "italic",
  },
  {
    tag: [
      tags.operator,
      tags.arithmeticOperator,
      tags.logicOperator,
      tags.bitwiseOperator,
      tags.compareOperator,
      tags.updateOperator,
      tags.definitionOperator,
      tags.derefOperator,
      tags.punctuation,
      tags.separator,
      tags.bracket,
      tags.paren,
      tags.brace,
      tags.squareBracket,
      tags.angleBracket,
      tags.escape,
      tags.meta,
      tags.contentSeparator,
    ],
    color: "var(--syntax-operator)",
  },
  {
    tag: [tags.null, tags.atom],
    color: "var(--syntax-null)",
    fontStyle: "italic",
  },
  {
    tag: tags.bool,
    color: "var(--syntax-null)",
    fontWeight: "600",
  },
  {
    tag: [
      tags.name,
      tags.variableName,
      tags.definition(tags.variableName),
      tags.local(tags.variableName),
    ],
    color: "var(--text-primary)",
  },
  {
    tag: tags.inserted,
    color: "var(--ok-text)",
  },
  {
    tag: tags.deleted,
    color: "var(--danger-text)",
  },
  {
    tag: tags.url,
    color: "var(--accent)",
    textDecoration: "underline",
  },
  {
    tag: tags.link,
    color: "var(--accent)",
    textDecoration: "underline",
  },
  {
    tag: tags.heading,
    color: "var(--text-primary)",
    fontWeight: "600",
  },
  {
    tag: tags.emphasis,
    fontStyle: "italic",
  },
  {
    tag: tags.strong,
    fontWeight: "600",
  },
  {
    tag: tags.strikethrough,
    textDecoration: "line-through",
  },
  {
    tag: tags.invalid,
    color: "var(--syntax-invalid)",
    textDecoration: "underline wavy var(--danger)",
  },
]);

const selectionTextMark = Decoration.mark({ class: "cm-selection-text" });

function buildSelectionTextDecorations(view: EditorView): DecorationSet {
  const ranges = view.state.selection.ranges;
  if (!ranges.some((range) => !range.empty)) return Decoration.none;
  const builder = new RangeSetBuilder<Decoration>();
  const visible = view.visibleRanges;
  for (const range of ranges) {
    if (range.empty) continue;
    for (const vis of visible) {
      const from = Math.max(range.from, vis.from);
      const to = Math.min(range.to, vis.to);
      if (from < to) builder.add(from, to, selectionTextMark);
    }
  }
  return builder.finish();
}

/**
 * Decorates visible non-empty selection ranges so selected syntax glyphs use
 * `--text-primary` and maintain >= 4.5:1 contrast even when `--editor-selection`
 * composites with `--editor-active-line` and `--editor-statement-tint`.
 */
const selectionTextHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildSelectionTextDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.selectionSet || update.docChanged || update.viewportChanged) {
        this.decorations = buildSelectionTextDecorations(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const editorThemeSpec = {
  // Scope editor chrome rules to `&.cm-editor` so external tooltip containers
  // (e.g. `tooltips({ parent: document.body })`) inherit tooltip styles without
  // taking on editor backgrounds or borders.
  "&.cm-editor": {
    backgroundColor: "var(--editor-bg)",
    color: "var(--text-primary)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-base)",
  },
  "&.cm-editor.cm-focused": {
    outline: "2px solid var(--focus-ring)",
    outlineOffset: "-2px",
  },
  ".cm-scroller": {
    flex: "1 1 auto",
    height: "auto",
    minHeight: "22px",
    fontFamily: "var(--font-mono)",
    lineHeight: "1.6",
  },
  ".cm-content": {
    caretColor: "var(--accent)",
  },
  ".cm-line": {
    padding: "0 4px 0 6px",
  },
  ".cm-placeholder": {
    color: "var(--text-secondary)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "1.5px",
  },
  ".cm-selectionBackground": {
    backgroundColor: "var(--surface-2)",
  },
  "&.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    backgroundColor: "var(--editor-selection)",
  },
  ".cm-selection-text, .cm-selection-text *": {
    color: "var(--text-primary)",
  },
  ".cm-content ::selection": {
    backgroundColor: "var(--editor-selection)",
    color: "var(--text-primary)",
  },
  ".cm-activeLine, .cm-activeLineGutter": {
    backgroundColor: "transparent",
  },
  "&.cm-editor.cm-focused .cm-activeLine, &.cm-editor.cm-focused .cm-activeLineGutter": {
    backgroundColor: "var(--editor-active-line)",
  },
  "&.cm-editor.cm-focused .cm-activeLineGutter": {
    color: "var(--text-primary)",
    fontWeight: "600",
  },
  ".cm-sql-statement-line, .cm-sql-statement-part": {
    "--statement-tint": "var(--editor-statement-tint)",
    backgroundImage: "linear-gradient(var(--editor-statement-tint), var(--editor-statement-tint))",
  },
  ".cm-gutters": {
    backgroundColor: "var(--editor-gutter-bg)",
    color: "var(--text-secondary)",
    border: "none",
    borderRight: "1px solid var(--border-subtle)",
  },
  ".cm-gutters.cm-gutters-before": {
    borderRight: "1px solid var(--border-subtle)",
  },
  ".cm-gutters.cm-gutters-after": {
    borderLeft: "1px solid var(--border-subtle)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 8px",
    minWidth: "36px",
    fontSize: "var(--text-sm)",
    fontVariantNumeric: "tabular-nums",
  },
  ".cm-foldGutter .cm-gutterElement": {
    padding: "0 4px",
    color: "var(--text-secondary)",
    cursor: "pointer",
  },
  ".cm-foldGutter .cm-gutterElement:hover": {
    color: "var(--text-primary)",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--surface-2)",
    border: "1px solid var(--border-default)",
    color: "var(--text-secondary)",
    borderRadius: "var(--radius-xs)",
    padding: "0 4px",
    margin: "0 2px",
  },
  "&.cm-editor.cm-focused .cm-matchingBracket": {
    backgroundColor: "color-mix(in srgb, var(--accent) 18%, var(--editor-bg))",
    outline: "1px solid color-mix(in srgb, var(--accent) 55%, var(--border-default))",
    borderRadius: "2px",
    color: "var(--text-primary)",
  },
  "&.cm-editor.cm-focused .cm-nonmatchingBracket": {
    backgroundColor: "color-mix(in srgb, var(--danger) 18%, var(--editor-bg))",
    outline: "1px solid var(--danger)",
    borderRadius: "2px",
    color: "var(--danger-text)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "color-mix(in srgb, var(--ok) 16%, var(--editor-bg))",
    borderRadius: "2px",
  },
  ".cm-searchMatch, .cm-searchMatch *": {
    color: "var(--text-primary)",
  },
  ".cm-searchMatch": {
    backgroundColor: "color-mix(in srgb, var(--warn) 22%, var(--editor-bg))",
    outline: "1px solid color-mix(in srgb, var(--warn) 50%, var(--border-default))",
    borderRadius: "2px",
  },
  ".cm-searchMatch.cm-searchMatch-selected, .cm-searchMatch.cm-searchMatch-selected *": {
    color: "var(--text-primary)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "color-mix(in srgb, var(--accent) 26%, var(--editor-bg))",
    outline: "1px solid var(--accent)",
  },
  ".cm-specialChar": {
    color: "var(--danger-text)",
  },
  ".cm-panels": {
    flex: "0 0 auto",
    maxHeight: "calc(100% - 22px)",
    overflowY: "auto",
    overscrollBehavior: "contain",
    backgroundColor: "var(--surface-1)",
    color: "var(--text-primary)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--text-sm)",
    zIndex: "var(--z-sticky)",
  },
  ".cm-panels.cm-panels-top": {
    borderBottom: "1px solid var(--border-default)",
  },
  ".cm-panels.cm-panels-bottom": {
    borderTop: "1px solid var(--border-default)",
  },
  ".cm-panel.cm-search": {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "2px 4px",
    padding: "2px 26px 2px 8px",
    backgroundColor: "var(--editor-popover-bg)",
    color: "var(--text-primary)",
    maxWidth: "100%",
    boxSizing: "border-box",
  },
  ".cm-panel.cm-search br": {
    flexBasis: "100%",
    height: "0",
    display: "block",
    content: '""',
  },
  ".cm-panel.cm-search input.cm-textfield": {
    height: "20px",
    padding: "1px 6px",
    margin: "0",
    minWidth: "90px",
    maxWidth: "100%",
    flex: "1 1 108px",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-sm)",
    lineHeight: "1.2",
    backgroundColor: "var(--surface-0)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-default)",
    borderRadius: "var(--radius-sm)",
    boxSizing: "border-box",
  },
  ".cm-panel.cm-search input.cm-textfield:hover": {
    borderColor: "var(--border-strong)",
  },
  ".cm-panel.cm-search input.cm-textfield:focus": {
    outline: "2px solid var(--focus-ring)",
    outlineOffset: "-1px",
    borderColor: "var(--focus-ring)",
  },
  ".cm-panel.cm-search button.cm-button": {
    height: "20px",
    padding: "0 6px",
    margin: "0",
    backgroundImage: "none",
    backgroundColor: "var(--surface-0)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-default)",
    borderRadius: "var(--radius-sm)",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--text-xs)",
    lineHeight: "1",
    boxShadow: "var(--shadow-control)",
    cursor: "pointer",
  },
  ".cm-panel.cm-search button.cm-button:hover": {
    backgroundImage: "none",
    backgroundColor: "var(--surface-2)",
  },
  ".cm-panel.cm-search button.cm-button:active": {
    backgroundImage: "none",
    backgroundColor: "var(--surface-2)",
  },
  ".cm-panel.cm-search button.cm-button:focus-visible": {
    outline: "2px solid var(--focus-ring)",
    outlineOffset: "-1px",
  },
  ".cm-panel.cm-search label": {
    display: "inline-flex",
    alignItems: "center",
    gap: "3px",
    margin: "0",
    fontSize: "var(--text-xs)",
    lineHeight: "16px",
    color: "var(--text-secondary)",
    whiteSpace: "nowrap",
    cursor: "pointer",
  },
  ".cm-panel.cm-search input[type=checkbox]": {
    margin: "0",
    accentColor: "var(--accent)",
  },
  ".cm-panel.cm-search button[name=close]": {
    position: "absolute",
    top: "2px",
    right: "4px",
    width: "20px",
    height: "20px",
    padding: "0",
    margin: "0",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "transparent",
    backgroundImage: "none",
    border: "1px solid transparent",
    borderRadius: "var(--radius-xs)",
    boxShadow: "none",
    color: "var(--text-secondary)",
    fontSize: "15px",
    lineHeight: "1",
    cursor: "pointer",
  },
  ".cm-panel.cm-search button[name=close]:hover": {
    backgroundColor: "var(--surface-2)",
    color: "var(--text-primary)",
  },
  ".cm-panel.cm-search button[name=close]:focus-visible": {
    outline: "2px solid var(--focus-ring)",
    outlineOffset: "-1px",
  },
  ".cm-vim-panel": {
    backgroundColor: "var(--surface-1)",
    color: "var(--text-primary)",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-sm)",
    padding: "3px 8px",
    borderTop: "1px solid var(--border-default)",
  },
  ".cm-vim-panel input": {
    color: "var(--text-primary)",
    backgroundColor: "transparent",
    border: "0",
    borderRadius: "0",
    outline: "none",
    boxShadow: "none",
    height: "auto",
    padding: "0",
    margin: "0",
  },
  ".cm-vim-panel input:focus": {
    outline: "none",
  },
  "&.cm-editor.cm-focused .cm-fat-cursor": {
    background: "var(--accent) !important",
    color: "var(--accent-fg) !important",
  },
  "&.cm-editor:not(.cm-focused) .cm-fat-cursor": {
    background: "none !important",
    outline: "1px solid var(--accent) !important",
    color: "transparent !important",
  },
  ".cm-tooltip": {
    zIndex: "var(--z-menu)",
    backgroundColor: "var(--editor-popover-bg)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-default)",
    borderRadius: "var(--radius-md)",
    boxShadow: "var(--shadow-popover)",
    overflow: "hidden",
  },
  ".cm-tooltip .cm-tooltip-arrow:before": {
    borderTopColor: "var(--border-default)",
    borderBottomColor: "var(--border-default)",
  },
  ".cm-tooltip .cm-tooltip-arrow:after": {
    borderTopColor: "var(--editor-popover-bg)",
    borderBottomColor: "var(--editor-popover-bg)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete": {
    backgroundColor: "var(--editor-popover-bg)",
    color: "var(--text-primary)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-sm)",
    padding: "4px",
    maxHeight: "min(240px, 40vh)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    padding: "4px 8px 4px 6px",
    borderRadius: "var(--radius-xs)",
    borderLeft: "2.5px solid transparent",
    color: "var(--text-primary)",
    lineHeight: "1.35",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li:hover": {
    backgroundColor: "var(--surface-2)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--sel)",
    color: "var(--text-primary)",
    borderLeftColor: "var(--sel-indicator)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete-disabled > ul > li[aria-selected]": {
    backgroundColor: "var(--surface-2)",
    color: "var(--text-secondary)",
    borderLeftColor: "var(--border-strong)",
  },
  ".cm-completionLabel": {
    color: "inherit",
    flex: "1 1 auto",
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  ".cm-completionMatchedText": {
    color: "var(--accent)",
    fontWeight: "600",
    textDecoration: "none",
  },
  ".cm-completionDetail": {
    color: "var(--text-secondary)",
    fontStyle: "normal",
    fontSize: "var(--text-xs)",
    marginLeft: "auto",
    paddingLeft: "8px",
  },
  ".cm-completionIcon": {
    color: "var(--text-secondary)",
    opacity: "1",
    width: "1.1em",
    paddingRight: "0",
    flexShrink: "0",
  },
  ".cm-completionIcon-keyword": {
    color: "var(--syntax-keyword)",
  },
  ".cm-completionIcon-function, .cm-completionIcon-method": {
    color: "var(--syntax-function)",
  },
  ".cm-completionIcon-type, .cm-completionIcon-class, .cm-completionIcon-interface": {
    color: "var(--syntax-type)",
  },
  ".cm-tooltip.cm-completionInfo": {
    backgroundColor: "var(--editor-popover-bg)",
    color: "var(--text-primary)",
    border: "1px solid var(--border-default)",
    borderRadius: "var(--radius-md)",
    boxShadow: "var(--shadow-popover)",
    padding: "6px 10px",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--text-sm)",
    lineHeight: "1.45",
  },
} as const;

const sharedSyntaxHighlighting = syntaxHighlighting(editorHighlightStyle);

function buildEditorTheme(dark: boolean): Extension {
  return [
    EditorView.theme(editorThemeSpec, { dark }),
    sharedSyntaxHighlighting,
    selectionTextHighlight,
  ];
}

/** Stable light theme extension for CodeMirror 6 editors. */
export const lightEditorTheme: Extension = buildEditorTheme(false);

/** Stable dark theme extension for CodeMirror 6 editors. */
export const darkEditorTheme: Extension = buildEditorTheme(true);

/**
 * Returns the shared semantic CodeMirror 6 theme extension for light or dark
 * mode. Returned instances are referentially stable to avoid redundant
 * editor reconfigurations across React renders.
 */
export function createEditorTheme(dark: boolean): Extension {
  return dark ? darkEditorTheme : lightEditorTheme;
}

/**
 * Creates a CodeMirror Compartment preconfigured with the shared semantic
 * theme for imperative `EditorView` instances that reconfigure themes directly.
 */
export function createEditorThemeCompartment(dark: boolean): {
  compartment: Compartment;
  extension: Extension;
  reconfigure: (nextDark: boolean) => StateEffect<unknown>;
} {
  const compartment = new Compartment();
  return {
    compartment,
    extension: compartment.of(createEditorTheme(dark)),
    reconfigure: (nextDark: boolean) => compartment.reconfigure(createEditorTheme(nextDark)),
  };
}
