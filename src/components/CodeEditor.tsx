import { useMemo, useRef } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { Vim, getCM, vim, type CodeMirrorV } from "@replit/codemirror-vim";
import { closeCompletion, completionStatus } from "@codemirror/autocomplete";
import { Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, keymap, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { json } from "@codemirror/lang-json";
import { t } from "../i18n";
import { tabFocusEscapeExtension } from "../editorFocus";
import { createEditorTheme } from "../editorTheme";
import { useDarkMode, useSettings } from "../settings";

// Ex commands are global in the Vim plugin: `:w` resolves the invoking or last
// active EditorView without losing bindings across extension reconfigurations.
const writeHandlers = new WeakMap<EditorView, () => void>();
const writeTokens = new WeakMap<EditorView, symbol>();
let activeVimView: EditorView | undefined;

Vim.defineEx("write", "w", (cm?: CodeMirrorV & { cm6?: EditorView }) => {
  const view = cm?.cm6 ?? activeVimView;
  if (view && view.dom.isConnected) writeHandlers.get(view)?.();
});

/** Internal helper for tests verifying `writeHandler` cleanup on editor unmount. */
export function hasActiveVimWriteHandler(): boolean {
  return !!(activeVimView && activeVimView.dom.isConnected && writeHandlers.has(activeVimView));
}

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
  const token = Symbol("vim-write");
  const syncWriteHandler = ViewPlugin.define((view) => {
    if (onWrite) {
      writeHandlers.set(view, onWrite);
      writeTokens.set(view, token);
      if (view.hasFocus || view.dom.contains(document.activeElement)) {
        activeVimView = view;
      }
    }
    return {
      destroy() {
        const clear = () => {
          if (writeTokens.get(view) === token) {
            writeHandlers.delete(view);
            writeTokens.delete(view);
            if (activeVimView === view) activeVimView = undefined;
          }
        };
        if (!view.dom.isConnected) {
          clear();
          if (activeVimView === view) activeVimView = undefined;
        } else {
          // Defer cleanup across extension reconfigurations so a replacement
          // vimExtension on the same mounted view preserves its `:w` binding.
          queueMicrotask(clear);
        }
      },
    };
  });
  return [
    // One Esc closes an open completion *and* leaves insert mode, like plain Vim.
    Prec.highest(
      EditorView.domEventHandlers({
        keydown: (e, view) => {
          if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return false;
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
    syncWriteHandler,
    EditorView.contentAttributes.of({ tabindex: "0" }),
    Prec.highest(EditorView.inputHandler.of(view => !view.state.field(vimTextInput))),
    EditorView.domEventHandlers({
      focus: (_event, view) => {
        if (onWrite) {
          writeHandlers.set(view, onWrite);
          writeTokens.set(view, token);
          activeVimView = view;
        }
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
  ariaLabel?: string;
}

/** Multi-line editor for raw files and documents; honours the Vim setting. */
export function CodeEditor({ value, onChange, language = "plain", onSave, dark, autoFocus, placeholder, ariaLabel }: Props) {
  const { vim: vimOn } = useSettings();
  const selectedDark = useDarkMode();
  const isDark = dark ?? selectedDark;
  const save = useRef(onSave);
  save.current = onSave;
  const label = ariaLabel ?? (language === "json" ? t("JSON editor") : t("Code editor"));
  const extensions = useMemo(() => {
    const ext: Extension[] = [];
    if (vimOn) ext.push(vimExtension(() => save.current?.()));
    if (language === "json") ext.push(json());
    ext.push(
      tabFocusEscapeExtension(),
      EditorView.contentAttributes.of({ "aria-label": label }),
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
  }, [vimOn, language, label]);
  return (
    <div className={`code-editor ${vimOn ? "vim-on" : ""}`}>
      <CodeMirror
        value={value}
        onChange={onChange}
        extensions={extensions}
        theme={createEditorTheme(isDark)}
        height="100%"
        autoFocus={autoFocus}
        placeholder={placeholder}
        indentWithTab={false}
      />
      {vimOn && <span className="vim-badge">VIM</span>}
    </div>
  );
}
