import { Modal } from "./Modal";
import { errText } from "../api";
import { t } from "../i18n";
import { useId, useRef, useState, type ReactNode } from "react";

interface PromptProps {
  title: string;
  label: string;
  initial?: string;
  placeholder?: string;
  hint?: ReactNode;
  /** Suggestions shown under the input (existing groups). */
  options?: string[];
  confirm: string;
  danger?: boolean;
  /** Allow an empty value (e.g. "Ungrouped"). */
  allowEmpty?: boolean;
  onSubmit: (value: string) => Promise<void> | void;
  onClose: () => void;
}

/** Small modal with one text field and optional suggestions. */
export function PromptDialog({ title, label, initial = "", placeholder, hint, options, confirm, danger, allowEmpty, onSubmit, onClose }: PromptProps) {
  const [v, setV] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const composing = useRef(false);

  const submit = async () => {
    if (busy || (!allowEmpty && !v.trim())) return;
    setBusy(true);
    try {
      await onSubmit(v.trim());
    } catch (e) {
      setError(errText(e));
      setBusy(false);
    }
  };

  const filtered = options?.filter((o) => o.toLowerCase().includes(v.toLowerCase())).slice(0, 12);

  return (
    <Modal title={title} className="small" busy={busy} dirty={initial !== v} onClose={onClose} footer={<>
          <span className="spacer" />
          <button onClick={onClose} disabled={busy}>{t("Cancel")}</button>
          <button className={danger ? "danger-solid" : "primary"} disabled={busy || (!allowEmpty && !v.trim())} onClick={() => void submit()}>
            {confirm}
          </button>
        </>}>
        <label className="field-label" htmlFor={inputId}>{label}</label>
        <input
          id={inputId} data-initial-focus
          value={v}
          placeholder={placeholder}
          onChange={(e) => { setV(e.target.value); setError(null); }}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={(e) => {
            if (composing.current) { e.stopPropagation(); return; }
            // WebKit can fire compositionend before the IME's confirming keydown.
            if (e.key !== "Enter" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            e.preventDefault();
            if (!e.repeat) void submit();
          }}
          spellCheck={false}
          style={{ width: "100%" }}
        />
        {!!filtered?.length && (
          <div className="suggest">
            {filtered.map((o) => (
              <button key={o} className={`suggest-item ${o === v ? "on" : ""}`} onClick={() => setV(o)}>
                {o}
              </button>
            ))}
          </div>
        )}
        {hint && <p className="hint">{hint}</p>}
        {error && <div className="status bad">{error}</div>}
    </Modal>
  );
}
