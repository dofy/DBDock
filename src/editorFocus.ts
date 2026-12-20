import { completionStatus } from "@codemirror/autocomplete";
import { getIndentUnit } from "@codemirror/language";
import { Prec, type ChangeSpec, type EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin } from "@codemirror/view";
import { getCM } from "@replit/codemirror-vim";

// Persist Ctrl+M Tab-focus-escape mode per EditorView so extension reconfigures
// (e.g. completion refreshes or language switches) never reset keyboard escape.
const tabFocusModes = new WeakMap<EditorView, boolean>();

function touchedLineNumbers(state: EditorState): number[] {
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const startLine = state.doc.lineAt(range.from);
    const endPos = range.empty
      ? range.to
      : Math.max(range.from, range.to - (range.to > range.from && state.doc.lineAt(range.to).from === range.to ? 1 : 0));
    const endLine = state.doc.lineAt(endPos);
    for (let n = startLine.number; n <= endLine.number; n++) lines.add(n);
  }
  return [...lines].sort((a, b) => a - b);
}

/**
 * Indent each touched line at line start (matching CodeMirror `indentMore`),
 * so pressing Tab with the cursor inside a SQL string or keyword never corrupts text.
 */
function indentLines(view: EditorView): boolean {
  const { state } = view;
  const unit = " ".repeat(Math.max(1, getIndentUnit(state)));
  const lineNums = touchedLineNumbers(state);
  if (!lineNums.length) return false;
  const changes = state.changes(lineNums.map((n) => ({ from: state.doc.line(n).from, insert: unit })));
  view.dispatch(state.update({
    changes,
    selection: state.selection.map(changes, 1),
    userEvent: "input.indent",
  }));
  return true;
}

/**
 * Outdent each touched line by one indent unit or one leading tab (`indentLess`).
 */
function dedentLines(view: EditorView): boolean {
  const { state } = view;
  const unitSize = Math.max(1, getIndentUnit(state));
  const specs: ChangeSpec[] = [];
  for (const n of touchedLineNumbers(state)) {
    const line = state.doc.line(n);
    if (line.text.startsWith("\t")) {
      specs.push({ from: line.from, to: line.from + 1 });
    } else {
      let remove = 0;
      while (remove < unitSize && remove < line.text.length && line.text[remove] === " ") remove++;
      if (remove > 0) specs.push({ from: line.from, to: line.from + remove });
    }
  }
  if (specs.length) {
    const changes = state.changes(specs);
    view.dispatch(state.update({
      changes,
      selection: state.selection.map(changes, -1),
      userEvent: "delete.dedent",
    }));
  }
  return true;
}

/**
 * Multiline editor keyboard focus escape (use alongside `<CodeMirror indentWithTab={false} />`).
 * - `Ctrl+M` toggles persistent "Tab moves focus" mode (retained across extension reconfigures).
 * - `Escape` (when not completing and not exiting Vim insert mode) arms a single-shot
 *   `Tab` / `Shift+Tab` focus escape so keyboard users can always leave the editor.
 */
export function tabFocusEscapeExtension(): Extension {
  const escapePlugin = ViewPlugin.define((view) => {
    let tabFocusMode = tabFocusModes.get(view) ?? false;
    let escapeArmed = false;

    const syncAttr = () => {
      if (tabFocusMode || escapeArmed) view.dom.dataset.tabFocusEscape = "true";
      else delete view.dom.dataset.tabFocusEscape;
    };

    const clearEscape = () => {
      if (!escapeArmed) return;
      escapeArmed = false;
      syncAttr();
    };

    syncAttr();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (completionStatus(view.state) === "active") return;
        const cm = getCM(view);
        if (cm?.state.vim?.insertMode) return;
        escapeArmed = true;
        syncAttr();
        return;
      }
      if (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return;
      if (event.key !== "Tab") clearEscape();
    };

    const onBlur = () => clearEscape();
    const onPointerDown = () => clearEscape();

    view.dom.addEventListener("keydown", onKeyDown);
    view.dom.addEventListener("blur", onBlur, true);
    view.dom.addEventListener("pointerdown", onPointerDown);

    return {
      isEscaping() {
        return tabFocusMode || escapeArmed;
      },
      consumeEscape() {
        if (!escapeArmed) return;
        escapeArmed = false;
        syncAttr();
      },
      toggleTabFocusMode() {
        tabFocusMode = !tabFocusMode;
        tabFocusModes.set(view, tabFocusMode);
        escapeArmed = false;
        syncAttr();
      },
      update(vu) {
        if (vu.docChanged) clearEscape();
      },
      destroy() {
        view.dom.removeEventListener("keydown", onKeyDown);
        view.dom.removeEventListener("blur", onBlur, true);
        view.dom.removeEventListener("pointerdown", onPointerDown);
        if (!view.dom.isConnected) {
          tabFocusModes.delete(view);
          delete view.dom.dataset.tabFocusEscape;
        }
      },
    };
  });

  const handleTab = (view: EditorView, shift: boolean): boolean => {
    const plugin = view.plugin(escapePlugin);
    if (!plugin) return false;
    if (plugin.isEscaping()) {
      plugin.consumeEscape();
      // Return false without preventing default so browser moves focus natively.
      return false;
    }
    return shift ? dedentLines(view) : indentLines(view);
  };

  return [
    escapePlugin,
    Prec.default(
      keymap.of([
        {
          key: "Ctrl-m",
          preventDefault: true,
          run: (view) => {
            view.plugin(escapePlugin)?.toggleTabFocusMode();
            return true;
          },
        },
        {
          key: "Tab",
          run: (view) => handleTab(view, false),
          shift: (view) => handleTab(view, true),
        },
      ]),
    ),
  ];
}
