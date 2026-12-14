import { useMemo, useRef } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { Vim, getCM, vim, type CodeMirrorV } from "@replit/codemirror-vim";
import { closeCompletion, completionStatus } from "@codemirror/autocomplete";
import { Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { json } from "@codemirror/lang-json";
import { useDarkMode, useSettings } from "../settings";

// Ex commands are global in the Vim plugin: `:w` saves whichever editor last had focus.
let writeHandler: (() => void) | undefined;
Vim.defineEx("write", "w", () => writeHandler?.());

// Keep command mode focusable for Vim keybindings, but don't offer WebKit
// an editable text target for an IME. Vim commands still edit via transactions.
const setTextInput = StateEffect.define<boolean>();
const vimTextInput = StateField.define<boolean>({
  create: () => false,
  update(enabled, tr) {
    for (const effect of tr.effects) if (effect.is(setTextInput)) return effect.value;
    return enabled;
  },
  provide: field => EditorView.editable.from(field),
});

const syncVimTextInput = ViewPlugin.define(view => {
  const cm = getCM(view);
  let active = true;
  let untouchedInsert = false;
  // A mode notification may arrive inside a Vim operation or a view update.
  const sync = () => queueMicrotask(() => {
    if (!active) return;
    const enabled = !!cm?.state.vim?.insertMode;
    if (view.state.field(vimTextInput) !== enabled) view.dispatch({ effects: setTextInput.of(enabled) });
  });
  const modeChanged = () => {
    const mode = cm?.state.vim;
    const { selection } = view.state;
    // Preserve the original character for an empty i/Esc. Append (a) advances
    // first, so it still needs Vim's normal step back on Escape.
    untouchedInsert = !!mode?.insertMode && mode.lastEditActionCommand?.keys === "i"
      && selection.ranges.length === 1 && selection.main.empty;
    sync();
  };
  cm?.on("vim-mode-change", modeChanged);
  sync();
  return {
    get untouchedInsert() { return untouchedInsert; },
    update({ docChanged, selectionSet, startState, state }: ViewUpdate) {
      if (untouchedInsert && (docChanged || (selectionSet && !state.selection.eq(startState.selection)))) {
        untouchedInsert = false;
      }
    },
    destroy() { active = false; cm?.off("vim-mode-change", modeChanged); },
  };
});

/**
 * Vim bindings for any CodeMirror instance. `onWrite` runs for `:w` while this
 * editor is (or was last) focused. Put it first in the extension list.
 */
export function vimExtension(onWrite?: () => void): Extension {
  return [
    // One Esc closes an open completion *and* leaves insert mode, like plain Vim.
    Prec.highest(
      EditorView.domEventHandlers({
        keydown: (e, view) => {
          if (e.key !== "Escape" || e.isComposing) return false;
          const keepCursor = view.plugin(syncVimTextInput)?.untouchedInsert;
          const completing = completionStatus(view.state) === "active";
          if (!keepCursor && !completing) return false;
          if (completing) closeCompletion(view);
          const cm = getCM(view);
          if (cm?.state.vim?.insertMode) Vim.exitInsertMode(cm as CodeMirrorV, keepCursor);
          e.stopPropagation();
          return true;
        },
      }),
    ),
    vim(),
    vimTextInput,
    syncVimTextInput,
    EditorView.contentAttributes.of({ tabindex: "0" }),
    Prec.highest(EditorView.inputHandler.of(view => !view.state.field(vimTextInput))),
    EditorView.domEventHandlers({
      focus: () => {
        writeHandler = onWrite;
      },
    }),
  ];
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  language?: "json" | "plain";
  /** ⌘S, and `:w` in Vim mode. */
  onSave?: () => void;
  /** Defaults to the system appearance. */
  dark?: boolean;
  autoFocus?: boolean;
  placeholder?: string;
}

/** Multi-line editor for raw files and documents; honours the Vim setting. */
export function CodeEditor({ value, onChange, language = "plain", onSave, dark, autoFocus, placeholder }: Props) {
  const { vim: vimOn } = useSettings();
  const selectedDark = useDarkMode();
  const isDark = dark ?? selectedDark;
  const save = useRef(onSave);
  save.current = onSave;
  const extensions = useMemo(() => {
    const ext: Extension[] = [];
    if (vimOn) ext.push(vimExtension(() => save.current?.()));
    if (language === "json") ext.push(json());
    ext.push(
      Prec.high(
        keymap.of([
          {
            key: "Mod-s",
            preventDefault: true,
            run: () => {
              save.current?.();
              return true;
            },
          },
        ]),
      ),
    );
    return ext;
  }, [vimOn, language]);
  return (
    <div className={`code-editor ${vimOn ? "vim-on" : ""}`}>
      <CodeMirror value={value} onChange={onChange} extensions={extensions} theme={isDark ? "dark" : "light"} height="100%" autoFocus={autoFocus} placeholder={placeholder} />
      {vimOn && <span className="vim-badge">VIM</span>}
    </div>
  );
}
