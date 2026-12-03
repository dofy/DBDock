import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { Kind } from "./api";
import { selectedOrCurrentStatement, type StatementRange } from "./sqlStatement";

const mark = Decoration.mark({ class: "cm-sql-statement" });
const highlight = (range: StatementRange) => Decoration.set([mark.range(range.from, range.to)]);

export const executingStatement = StateEffect.define<StatementRange | null>();
const pinned = StateField.define<DecorationSet | null>({
  create: () => null,
  update(previous, tr) {
    for (const effect of tr.effects) {
      if (effect.is(executingStatement)) return effect.value ? highlight(effect.value) : null;
    }
    return previous?.map(tr.changes) ?? null;
  },
});

export function sqlStatementHighlight(kind: Kind) {
  const refresh = StateEffect.define<null>();
  return [pinned, ViewPlugin.fromClass(class {
    decorations = Decoration.none;
    timer?: number;

    constructor(view: EditorView) { this.draw(view, true); }

    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet || update.startState.field(pinned) !== update.state.field(pinned)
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
      if (running || (this.timer !== undefined && selection.empty)) {
        this.decorations = running ?? Decoration.none;
        return;
      }
      const target = selectedOrCurrentStatement(state.doc, selection.from, selection.to, kind);
      this.decorations = typeof target === "string" ? Decoration.none : highlight(target);
    }

    destroy() {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }, { decorations: plugin => plugin.decorations })];
}
