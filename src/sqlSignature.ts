import { syntaxTree } from "@codemirror/language";
import { StateEffect, StateField, type EditorState } from "@codemirror/state";
import { EditorView, showTooltip } from "@codemirror/view";

type Functions = ReadonlyMap<string, string[]>;

// Walk the incremental syntax tree. Only direct commas of the active call
// count, never commas in a nested expression, array, string, or comment.
export function activeSqlCall(state: EditorState, functions: Functions) {
  const { head, empty } = state.selection.main;
  if (!empty || state.selection.ranges.length !== 1) return null;
  const cursor = syntaxTree(state).resolveInner(head, -1);
  if (cursor.name.endsWith("Comment")) return null;
  for (let node: typeof cursor | null = cursor; node; node = node.parent) {
    if (node.name !== "Parens" || (node.to === head && node.lastChild?.name === ")")) continue;
    const before = node.prevSibling;
    if (!before || !["Identifier", "Keyword", "Builtin"].includes(before.name)) continue;
    const name = state.sliceDoc(before.from, before.to).toUpperCase();
    const params = functions.get(name);
    if (!params) return null;
    let index = 0;
    for (let part = node.firstChild; part && part.to <= head; part = part.nextSibling) {
      if (part.name === "Punctuation" && state.sliceDoc(part.from, part.to) === ",") index++;
    }
    if (params[params.length - 1] === "…") index = Math.min(index, params.length - 1);
    return { name, params, index };
  }
  return null;
}

type HintState = "blurred" | "active" | "dismissed";
const setHintState = StateEffect.define<HintState>();
const hintState = StateField.define<HintState>({
  create: () => "blurred",
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setHintState)) return effect.value;
    return value === "dismissed" && (tr.docChanged || tr.selection) ? "active" : value;
  },
});

export function sqlSignatureHelp(functions: Functions) {
  // A focus event can arrive during a view update. Read the final state once
  // synchronous selection and completion transactions have finished.
  const syncFocus = (_event: FocusEvent, view: EditorView) => queueMicrotask(() => {
    if (!view.dom.isConnected || !view.state.field(hintState, false)) return;
    view.dispatch({ effects: setHintState.of(view.hasFocus ? "active" : "blurred") });
  });
  return [
    hintState,
    EditorView.domEventObservers({
      focus: syncFocus,
      blur: syncFocus,
      keydown(event, view) {
        if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229 && !view.composing &&
            view.state.field(hintState) === "active" && activeSqlCall(view.state, functions)) {
          view.dispatch({ effects: setHintState.of("dismissed") });
        }
      },
    }),
    showTooltip.compute([hintState, EditorView.editable, "selection", "doc"], (state) => {
      if (state.field(hintState) !== "active" || !state.facet(EditorView.editable)) return null;
      const call = activeSqlCall(state, functions);
      if (!call) return null;
      return {
        pos: state.selection.main.head,
        above: true,
        create(view) {
          const doc = view.dom.ownerDocument;
          const dom = doc.createElement("div");
          dom.className = "cm-sql-signature";
          dom.setAttribute("role", "tooltip");
          dom.append(call.name + "(");
          call.params.forEach((param, index) => {
            if (index) dom.append(", ");
            if (index === call.index) {
              const active = doc.createElement("strong");
              active.textContent = param;
              dom.append(active);
            } else dom.append(param);
          });
          dom.append(")");
          return { dom };
        },
      };
    }),
  ];
}
