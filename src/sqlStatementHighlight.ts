import { StateEffect, StateField, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import type { Kind } from "./api";
import { selectedOrCurrentStatement, type StatementRange } from "./sqlStatement";

const fullLine = Decoration.line({ class: "cm-sql-statement-line" });
const partial = Decoration.mark({ class: "cm-sql-statement-part" });

function highlight(view: EditorView, range: StatementRange) {
  const { doc } = view.state;
  const { from, to } = range;
  const start = Math.max(from, view.viewport.from);
  const end = Math.min(to, view.viewport.to);
  if (start >= end) return Decoration.none;
  const last = doc.lineAt(end - 1).number;
  const marks: Range<Decoration>[] = [];
  for (let n = doc.lineAt(start).number; n <= last; n++) {
    const line = doc.line(n);
    const left = Math.max(from, line.from), right = Math.min(to, line.to);
    // Fill indentation, trailing space and interior blank lines. On a shared
    // line, stop at the actual SQL boundary so adjacent statements stay clear.
    if (!doc.sliceString(line.from, left).trim() && !doc.sliceString(right, line.to).trim()) {
      marks.push(fullLine.range(line.from));
    } else if (left < right) {
      marks.push(partial.range(left, right));
    }
  }
  return Decoration.set(marks);
}

export const executingStatement = StateEffect.define<StatementRange | null>();
const pinned = StateField.define<StatementRange | null>({
  create: () => null,
  update(previous, tr) {
    for (const effect of tr.effects) {
      if (effect.is(executingStatement)) return effect.value;
    }
    if (!previous || !tr.docChanged) return previous;
    const from = tr.changes.mapPos(previous.from, 1);
    return { from, to: Math.max(from, tr.changes.mapPos(previous.to, -1)) };
  },
});

export function sqlStatementHighlight(kind: Kind) {
  const refresh = StateEffect.define<null>();
  return [pinned, ViewPlugin.fromClass(class {
    decorations = Decoration.none;
    timer?: number;

    constructor(view: EditorView) { this.draw(view, true); }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.viewportChanged || update.startState.field(pinned) !== update.state.field(pinned)
        || update.transactions.some(tr => tr.effects.some(e => e.is(refresh)))) {
        this.draw(update.view, update.docChanged);
      }
    }

    draw(view: EditorView, changed: boolean) {
      const { state } = view;
      if (changed) {
        this.destroy();
        // Avoid parsing a large pasted script on each keystroke. Run always resolves immediately.
        if (state.doc.length > 32_768) {
          this.timer = window.setTimeout(() => {
            this.timer = undefined;
            view.dispatch({ effects: refresh.of(null) });
          }, 100);
        }
      }
      const running = state.field(pinned);
      const selection = state.selection.main;
      const target = running ?? (this.timer !== undefined && selection.empty ? "empty"
        : selectedOrCurrentStatement(state.doc, selection.from, selection.to, kind));
      this.decorations = typeof target === "string" ? Decoration.none : highlight(view, target);
    }

    destroy() {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }, { decorations: plugin => plugin.decorations })];
}
