import { useId, useLayoutEffect, useRef } from "react";
import { ChevronDown, ChevronUp, CircleSlash, Copy, KeyRound, List, LockKeyhole, Undo2, X } from "lucide-react";
import type { Cell } from "../api";
import { t, tf } from "../i18n";
import type { GridEditing, Selection } from "./DataGrid";
import "./rowDetails.css";

interface Props {
  columns: string[];
  types: Map<string, string>;
  primaryKeys: string[];
  row: Cell[];
  selected: Selection;
  editing?: GridEditing;
  offset: number;
  count: number;
  onSelect: (cell: Selection) => void;
  onClose: () => void;
}

export function RowDetails({ columns, types, primaryKeys, row, selected, editing, offset, count, onSelect, onClose }: Props) {
  const { r, c } = selected;
  const prefix = useId();
  const current = useRef<HTMLDivElement>(null);
  const beforeFocus = useRef<Cell | undefined>(undefined);
  const state = editing?.rowState(r);
  const readOnly = !editing || state === "deleted";

  useLayoutEffect(() => {
    current.current?.scrollIntoView({ block: "nearest" });
  }, [r, c]);

  return <aside className="row-details" aria-label={t("Row details")}>
    <div className="panel-heading">
      <List size={16} aria-hidden="true" />
      <strong>{t("Row details")}</strong>
      <span className="row-position" aria-live="polite">{state === "inserted" ? t("New row") : "#" + (offset + r + 1)}</span>
      <button className="link" disabled={!r} aria-label={t("Previous row")} title={t("Previous row")}
        onClick={() => onSelect({ r: r - 1, c })}><ChevronUp size={16} /></button>
      <button className="link" disabled={r + 1 >= count} aria-label={t("Next row")} title={t("Next row")}
        onClick={() => onSelect({ r: r + 1, c })}><ChevronDown size={16} /></button>
      <button className="link" aria-label={t("Close row details")} title={t("Close")} onClick={onClose}><X size={16} /></button>
    </div>
    {readOnly && <div className="row-readonly"><LockKeyhole size={13} />
      {t(state === "deleted" ? "Marked for deletion" : "Read-only")}
    </div>}
    <div className="row-fields">
      {columns.map((name, i) => {
        const pending = editing?.pending(r, i);
        const value = pending === undefined ? row[i] : pending;
        const editable = !readOnly && editing.canEdit(i);
        const id = prefix + i;
        const select = () => { if (c !== i) onSelect({ r, c: i }); };
        const change = (next: Cell | undefined) => {
          if (!editable) return;
          select();
          editing.onChange(r, i, next);
        };
        const placeholder = value === undefined ? "DEFAULT" : value === null ? "NULL" : t("Empty string");
        const text = value == null ? "" : String(value);
        return <div key={i} className="row-field" ref={c === i ? current : undefined}
          data-selected={c === i} data-dirty={pending !== undefined}>
          <div className="row-field-head">
            {primaryKeys.includes(name) && <KeyRound size={13} className="row-key" aria-label={t("Primary key")} />}
            <label htmlFor={id} title={name}>{name}</label>
            <code title={types.get(name)}>{types.get(name)}</code>
            {!editable && !readOnly && <LockKeyhole size={13} aria-label={t("Read-only")} />}
            {editable && pending !== undefined && <button className="link row-revert"
              aria-label={tf("Revert {name}", { name })} title={tf("Revert {name}", { name })}
              onClick={() => change(undefined)}><Undo2 size={14} /></button>}
            {editable && value == null && <button className="link" title={t("Set to empty string")}
              aria-label={t("Set to empty string")} onClick={() => change("")}>""</button>}
            {editable && <button className="link" disabled={value === null} title={t("Set to NULL")}
              aria-label={t("Set to NULL")} onClick={() => change(null)}><CircleSlash size={13} /></button>}
            <button className="link" aria-label={tf("Copy {name}", { name })} title={t("Copy")}
              onClick={() => navigator.clipboard.writeText(value == null ? placeholder : text)}><Copy size={13} /></button>
          </div>
          <textarea key={r} id={id} readOnly={!editable} spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off"
            value={text} placeholder={placeholder} rows={Math.min(6, Math.ceil(text.length / 36) || 1)}
            onFocus={() => { beforeFocus.current = pending; select(); }}
            onChange={e => change(e.target.value)}
            onKeyDown={e => {
              if (e.key !== "Escape" || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
              e.preventDefault();
              e.stopPropagation();
              if (pending !== beforeFocus.current) change(beforeFocus.current);
              e.currentTarget.blur();
            }} />
        </div>;
      })}
    </div>
  </aside>;
}
