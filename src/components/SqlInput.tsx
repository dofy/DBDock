import { useMemo, useRef } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { acceptCompletion, closeCompletion, completionStatus } from "@codemirror/autocomplete";
import { EditorView, ViewPlugin, tooltips, type ViewUpdate } from "@codemirror/view";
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

function isInCompletionTooltip(node: EventTarget | null): boolean {
  return node instanceof Element && !!node.closest(".cm-tooltip-autocomplete");
}

function isEditorInactive(view: EditorView): boolean {
  if (!view.dom.isConnected || view.dom.closest("[hidden]")) return true;
  if (view.hasFocus) return false;
  const active = view.dom.ownerDocument.activeElement;
  return !active || !view.dom.contains(active);
}

/**
 * Cancels both pending and active completions when SqlInput loses focus,
 * becomes hidden (e.g. tab switch), or is superseded by another focus target,
 * while preserving legitimate clicks/drags inside `.cm-tooltip-autocomplete`.
 */
function completionLifecycleGuard(): Extension {
  return ViewPlugin.fromClass(class {
    private pointerDownInTooltip = false;
    private hiddenObserver?: MutationObserver;
    private disposed = false;
    private view: EditorView;

    constructor(view: EditorView) {
      this.view = view;
      const doc = view.dom.ownerDocument;
      doc.addEventListener("pointerdown", this.onPointerDown, true);
      doc.addEventListener("mousedown", this.onPointerDown, true);
      doc.addEventListener("pointerup", this.onPointerUp, true);
      doc.addEventListener("pointercancel", this.onPointerUp, true);
      doc.addEventListener("mouseup", this.onPointerUp, true);
      doc.addEventListener("focusin", this.onDocumentFocusIn, true);
      view.dom.addEventListener("focusout", this.onFocusOut);
      view.contentDOM.addEventListener("blur", this.onFocusOut);
      if (typeof MutationObserver !== "undefined") {
        const observer = new MutationObserver(this.onAncestorHiddenChange);
        let el: HTMLElement | null = view.dom;
        while (el && el !== doc.documentElement) {
          observer.observe(el, { attributes: true, attributeFilter: ["hidden"] });
          el = el.parentElement;
        }
        this.hiddenObserver = observer;
      }
    }

    private closeNow = () => {
      if (this.disposed || !this.view.dom.isConnected) return;
      if (completionStatus(this.view.state) !== null) {
        closeCompletion(this.view);
      }
    };

    private closeSoon = () => {
      queueMicrotask(() => {
        if (this.disposed || this.pointerDownInTooltip) return;
        if (isEditorInactive(this.view)) this.closeNow();
      });
    };

    private onPointerDown = (event: Event) => {
      if (isInCompletionTooltip(event.target)) {
        this.pointerDownInTooltip = true;
      }
    };

    private onPointerUp = () => {
      if (!this.pointerDownInTooltip) return;
      this.pointerDownInTooltip = false;
      this.closeSoon();
    };

    private onFocusOut = (event: FocusEvent) => {
      if (this.pointerDownInTooltip) return;
      const related = event.relatedTarget;
      if (related instanceof Node && this.view.dom.contains(related)) return;
      if (isInCompletionTooltip(related)) return;
      this.closeNow();
    };

    private onDocumentFocusIn = (event: FocusEvent) => {
      if (this.pointerDownInTooltip) return;
      const target = event.target;
      if (target instanceof Node && this.view.dom.contains(target)) return;
      if (isInCompletionTooltip(target)) return;
      this.closeNow();
    };

    private onAncestorHiddenChange = () => {
      if (this.view.dom.closest("[hidden]")) {
        this.closeNow();
      }
    };

    update(update: ViewUpdate) {
      if (this.pointerDownInTooltip) return;
      if (completionStatus(update.state) !== null && isEditorInactive(update.view)) {
        this.closeSoon();
      }
    }

    destroy() {
      this.disposed = true;
      const doc = this.view.dom.ownerDocument;
      doc.removeEventListener("pointerdown", this.onPointerDown, true);
      doc.removeEventListener("mousedown", this.onPointerDown, true);
      doc.removeEventListener("pointerup", this.onPointerUp, true);
      doc.removeEventListener("pointercancel", this.onPointerUp, true);
      doc.removeEventListener("mouseup", this.onPointerUp, true);
      doc.removeEventListener("focusin", this.onDocumentFocusIn, true);
      this.view.dom.removeEventListener("focusout", this.onFocusOut);
      this.view.contentDOM.removeEventListener("blur", this.onFocusOut);
      this.hiddenObserver?.disconnect();
    }
  });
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
      completionLifecycleGuard(),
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
