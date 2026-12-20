import { useMemo, useRef } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { EditorState, Prec } from "@codemirror/state";
import { acceptCompletion } from "@codemirror/autocomplete";
import { EditorView, tooltips } from "@codemirror/view";
import type { Kind } from "../api";
import { createEditorTheme } from "../editorTheme";
import { t } from "../i18n";
import { sqlExtensions } from "../sqlComplete";

interface Props {
  kind: Kind;
  table: string;
  columns: string[];
  value: string;
  onChange: (v: string) => void;
  /** Enter, when no completion is open. */
  onSubmit: () => void;
  placeholder?: string;
  ariaLabel?: string;
  dark: boolean;
}

/** Single-line SQL field with column completion for one table (the WHERE filter). */
export function SqlInput({ kind, table, columns, value, onChange, onSubmit, placeholder, ariaLabel, dark }: Props) {
  const submit = useRef(onSubmit);
  submit.current = onSubmit;
  const label = ariaLabel ?? t("SQL filter");
  const extensions = useMemo(
    () => [
      ...sqlExtensions(kind, { [table]: columns }, table),
      ...(typeof document !== "undefined" ? [tooltips({ parent: document.body })] : []),
      EditorView.contentAttributes.of({ "aria-label": label }),
      Prec.highest(EditorView.domEventHandlers({
        keydown: (event, view) => {
          if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || view.composing) return false;
          if (!acceptCompletion(view)) submit.current();
          return true;
        },
      })),
      EditorState.transactionFilter.of((tr) => (tr.newDoc.lines > 1 ? [] : tr)),
    ],
    [kind, table, columns, label],
  );
  return (
    <CodeMirror
      className="sql-input"
      value={value}
      onChange={onChange}
      extensions={extensions}
      placeholder={placeholder}
      theme={createEditorTheme(dark)}
      indentWithTab={false}
      basicSetup={{ lineNumbers: false, foldGutter: false, highlightActiveLine: false, highlightActiveLineGutter: false }}
    />
  );
}
