import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Braces, Check, ChevronDown, ChevronUp, CircleSlash, Copy, KeyRound, List, LockKeyhole, Maximize2, Undo2, X } from "lucide-react";
import type { Cell } from "../api";
import { t, tf } from "../i18n";
import { isImeKey, topLayer } from "../layers";
import {
  clampDrawerWidth,
  computeMaxDrawerWidth,
  DRAWER_MAX_WIDTH,
  DRAWER_MIN_WIDTH,
  isLikelyJson,
  readStoredWidth,
  ROW_DETAILS_WIDTH_KEY,
  tryFormatJson,
  writeStoredValue,
} from "../tableViewHelpers";
import type { GridEditing, Selection } from "./DataGrid";
import { Modal } from "./Modal";
import { useToast } from "./Toast";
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

const jsonErrorMessage = (reason: "invalid" | "duplicate-key") =>
  t(reason === "duplicate-key" ? "Duplicate JSON key; kept original value" : "Invalid JSON");

export function RowDetails({ columns, types, primaryKeys, row, selected, editing, offset, count, onSelect, onClose }: Props) {
  const { r, c } = selected;
  const toast = useToast();
  const prefix = useId();
  const asideRef = useRef<HTMLElement>(null);
  const current = useRef<HTMLDivElement>(null);
  const beforeFocus = useRef<Cell | undefined>(undefined);
  const state = editing?.rowState(r);
  const readOnly = !editing || state === "deleted";

  const [drawerWidth, setDrawerWidth] = useState<number | null>(() => readStoredWidth(ROW_DETAILS_WIDTH_KEY));
  const [maxWidth, setMaxWidth] = useState<number>(DRAWER_MAX_WIDTH);
  const [measuredWidth, setMeasuredWidth] = useState<number>(320);
  const [resizing, setResizing] = useState(false);
  const [copiedField, setCopiedField] = useState<number | null>(null);
  const copyTimer = useRef<number | null>(null);
  const copySeq = useRef(0);
  const expandCopySeq = useRef(0);
  const [jsonErrors, setJsonErrors] = useState<Record<number, string>>({});
  const [prettyReadOnly, setPrettyReadOnly] = useState<Record<number, string>>({});
  const [expanded, setExpanded] = useState<{ col: number; initial: string; draft: string; error?: string; copied?: boolean } | null>(null);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  useEffect(() => {
    setJsonErrors({});
    setPrettyReadOnly({});
    setExpanded(null);
    setCopiedField(null);
  }, [r]);

  useLayoutEffect(() => {
    const aside = asideRef.current;
    const parent = aside?.parentElement;
    if (!aside || !parent) return;
    const syncGeometry = () => {
      setMaxWidth(computeMaxDrawerWidth(parent.clientWidth, 0.48, 360));
      const actual = Math.round(aside.getBoundingClientRect().width);
      if (actual > 0) setMeasuredWidth(actual);
    };
    syncGeometry();
    const observer = new ResizeObserver(syncGeometry);
    observer.observe(parent);
    observer.observe(aside);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const actual = Math.round(asideRef.current?.getBoundingClientRect().width ?? 0);
    if (actual > 0) setMeasuredWidth(actual);
  }, [drawerWidth, maxWidth]);

  useLayoutEffect(() => {
    current.current?.scrollIntoView({ block: "nearest" });
  }, [r, c]);

  const effectiveWidth = drawerWidth !== null ? clampDrawerWidth(drawerWidth, drawerWidth, DRAWER_MIN_WIDTH, maxWidth) : null;

  const commitWidth = (next: number | null) => {
    if (next === null) {
      setDrawerWidth(null);
      writeStoredValue(ROW_DETAILS_WIDTH_KEY, null);
      return;
    }
    const clamped = clampDrawerWidth(next, next, DRAWER_MIN_WIDTH, maxWidth);
    setDrawerWidth(clamped);
    writeStoredValue(ROW_DETAILS_WIDTH_KEY, String(clamped));
  };

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || !asideRef.current) return;
    event.preventDefault();
    const startX = event.clientX;
    const currentMax = computeMaxDrawerWidth(asideRef.current.parentElement?.clientWidth, 0.48, 360);
    setMaxWidth(currentMax);
    const startWidth = asideRef.current.getBoundingClientRect().width || effectiveWidth || 320;
    let latest = clampDrawerWidth(startWidth, startWidth, DRAWER_MIN_WIDTH, currentMax);
    setResizing(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in headless tests may not support pointer capture.
    }
    const onMove = (moveEvent: PointerEvent) => {
      latest = clampDrawerWidth(startWidth + (startX - moveEvent.clientX), startWidth, DRAWER_MIN_WIDTH, currentMax);
      setDrawerWidth(latest);
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      setResizing(false);
      commitWidth(latest);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  };

  const copyFieldValue = async (index: number, content: string) => {
    const seq = ++copySeq.current;
    try {
      await navigator.clipboard.writeText(content);
      if (copySeq.current !== seq) return;
      setCopiedField(index);
      toast("ok", t("Copied"));
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedField(null), 1800);
    } catch {
      if (copySeq.current !== seq) return;
      setCopiedField(null);
      toast("error", t("Copy failed. Try again."));
    }
  };

  const expandedColName = expanded ? columns[expanded.col] : "";
  const expandedColType = expanded ? types.get(expandedColName) : undefined;
  const expandedEditable = !!expanded && !readOnly && !!editing?.canEdit(expanded.col);
  const expandedDirty = !!expanded && expandedEditable && expanded.draft !== expanded.initial;
  const renderedWidth = effectiveWidth ?? measuredWidth;

  return <aside
    ref={asideRef}
    tabIndex={-1}
    className={resizing ? "row-details is-resizing" : "row-details"}
    aria-label={t("Row details")}
    style={effectiveWidth !== null ? { width: `${effectiveWidth}px`, maxWidth: `${maxWidth}px` } : { maxWidth: `${maxWidth}px` }}
    onKeyDown={(e) => {
      if (e.key !== "Escape" || e.defaultPrevented || isImeKey(e.nativeEvent) || topLayer()) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }}
  >
    <div
      className="drawer-resize-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label={t("Resize row details")}
      aria-valuemin={DRAWER_MIN_WIDTH}
      aria-valuemax={maxWidth}
      aria-valuenow={renderedWidth}
      title={t("Drag to resize. Double-click to reset.")}
      tabIndex={0}
      onPointerDown={startResize}
      onDoubleClick={() => commitWidth(null)}
      onKeyDown={(e) => {
        const liveMax = computeMaxDrawerWidth(asideRef.current?.parentElement?.clientWidth, 0.48, 360);
        const currentWidth = Math.round(asideRef.current?.getBoundingClientRect().width ?? renderedWidth);
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          commitWidth(clampDrawerWidth(currentWidth + 16, currentWidth, DRAWER_MIN_WIDTH, liveMax));
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          commitWidth(clampDrawerWidth(currentWidth - 16, currentWidth, DRAWER_MIN_WIDTH, liveMax));
        } else if (e.key === "Home") {
          e.preventDefault();
          commitWidth(DRAWER_MIN_WIDTH);
        } else if (e.key === "End") {
          e.preventDefault();
          commitWidth(liveMax);
        } else if (e.key === "Enter") {
          e.preventDefault();
          commitWidth(null);
        }
      }}
    />
    <div className="panel-heading">
      <List size={16} aria-hidden="true" />
      <strong>{t("Row details")}</strong>
      <span className="row-position" aria-live="polite">{state === "inserted" ? t("New row") : "#" + (offset + r + 1)}</span>
      <button type="button" className="link" disabled={!r} aria-label={t("Previous row")} title={t("Previous row")}
        onClick={() => onSelect({ r: r - 1, c })}><ChevronUp size={16} /></button>
      <button type="button" className="link" disabled={r + 1 >= count} aria-label={t("Next row")} title={t("Next row")}
        onClick={() => onSelect({ r: r + 1, c })}><ChevronDown size={16} /></button>
      <button type="button" className="link" aria-label={t("Close row details")} title={t("Close")} onClick={onClose}><X size={16} /></button>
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
          setJsonErrors((prev) => {
            if (!(i in prev)) return prev;
            const copy = { ...prev };
            delete copy[i];
            return copy;
          });
          editing.onChange(r, i, next);
        };
        const placeholder = value === undefined ? "DEFAULT" : value === null ? "NULL" : t("Empty string");
        const rawText = value == null ? "" : String(value);
        const text = !editable && prettyReadOnly[i] !== undefined ? prettyReadOnly[i] : rawText;
        const colType = types.get(name);
        const jsonCandidate = value != null && isLikelyJson(rawText, colType);
        const expandable = jsonCandidate || rawText.length > 60 || rawText.includes("\n");
        const copied = copiedField === i;

        const formatFieldJson = () => {
          const result = tryFormatJson(rawText);
          if (!result.ok) {
            setJsonErrors((prev) => ({ ...prev, [i]: jsonErrorMessage(result.reason) }));
            return;
          }
          setJsonErrors((prev) => {
            if (!(i in prev)) return prev;
            const copy = { ...prev };
            delete copy[i];
            return copy;
          });
          if (editable) {
            change(result.formatted);
          } else {
            setPrettyReadOnly((prev) => {
              if (prev[i] !== undefined) {
                const next = { ...prev };
                delete next[i];
                return next;
              }
              return { ...prev, [i]: result.formatted };
            });
          }
        };

        return <div key={i} className="row-field" ref={c === i ? current : undefined}
          data-selected={c === i} data-dirty={pending !== undefined}>
          <div className="row-field-head">
            <div className="row-field-meta">
              {primaryKeys.includes(name) && <KeyRound size={13} className="row-key" aria-label={t("Primary key")} />}
              <label htmlFor={id} title={name}>{name}</label>
              <code title={colType}>{colType}</code>
              {!editable && !readOnly && <LockKeyhole size={13} aria-label={t("Read-only")} />}
            </div>
            <div className="row-field-actions">
              {editable && pending !== undefined && <button type="button" className="link row-revert"
                aria-label={tf("Revert {name}", { name })} title={tf("Revert {name}", { name })}
                onClick={() => change(undefined)}><Undo2 size={14} /></button>}
              {editable && value == null && <button type="button" className="link" title={t("Set to empty string")}
                aria-label={t("Set to empty string")} onClick={() => change("")}>""</button>}
              {editable && <button type="button" className="link" disabled={value === null} title={t("Set to NULL")}
                aria-label={t("Set to NULL")} onClick={() => change(null)}><CircleSlash size={13} /></button>}
              {jsonCandidate && <button type="button" className="link" aria-label={tf("Format JSON for {name}", { name })}
                title={t("Format JSON")} onClick={formatFieldJson}><Braces size={13} /></button>}
              {expandable && <button type="button" className="link" aria-label={tf("Expand {name}", { name })}
                title={t("Expand editor")} onClick={() => {
                  select();
                  expandCopySeq.current++;
                  setExpanded({ col: i, initial: rawText, draft: text });
                }}><Maximize2 size={13} /></button>}
              <button type="button" className={copied ? "link is-copied" : "link"}
                aria-label={copied ? t("Copied") : tf("Copy {name}", { name })}
                title={copied ? t("Copied") : t("Copy")}
                onClick={() => void copyFieldValue(i, value == null ? placeholder : text)}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </button>
            </div>
          </div>
          <textarea key={r} id={id} readOnly={!editable} spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off"
            value={text} placeholder={placeholder} rows={Math.min(6, Math.ceil(text.length / 36) || 1)}
            aria-invalid={jsonErrors[i] ? "true" : undefined}
            onFocus={() => { beforeFocus.current = pending; select(); }}
            onChange={e => change(e.target.value)}
            onKeyDown={e => {
              if (e.key !== "Escape" || isImeKey(e.nativeEvent)) return;
              e.preventDefault();
              e.stopPropagation();
              if (pending !== beforeFocus.current) {
                change(beforeFocus.current);
                asideRef.current?.focus({ preventScroll: true });
              } else {
                onClose();
              }
            }} />
          {jsonErrors[i] && <div className="field-error row-field-error" role="alert">{jsonErrors[i]}</div>}
        </div>;
      })}
    </div>

    {expanded && (
      <Modal
        title={expandedColName}
        className="wide row-expand-modal"
        dirty={expandedDirty}
        onClose={() => {
          expandCopySeq.current++;
          setExpanded(null);
        }}
        footer={(dismiss) => <>
          {isLikelyJson(expanded.draft, expandedColType) && (
            <button type="button" onClick={() => {
              const formatted = tryFormatJson(expanded.draft);
              if (!formatted.ok) {
                setExpanded((curr) => curr ? { ...curr, error: jsonErrorMessage(formatted.reason) } : null);
              } else {
                expandCopySeq.current++;
                setExpanded((curr) => curr ? { ...curr, draft: formatted.formatted, error: undefined, copied: false } : null);
              }
            }}>
              <Braces size={14} />{t("Format JSON")}
            </button>
          )}
          <button type="button" onClick={async () => {
            const seq = ++expandCopySeq.current;
            const snapshot = expanded.draft;
            try {
              await navigator.clipboard.writeText(snapshot);
              if (expandCopySeq.current !== seq) return;
              setExpanded((curr) => curr && curr.draft === snapshot ? { ...curr, copied: true } : curr);
              toast("ok", t("Copied"));
            } catch {
              if (expandCopySeq.current !== seq) return;
              setExpanded((curr) => curr ? { ...curr, copied: false } : curr);
              toast("error", t("Copy failed. Try again."));
            }
          }}>
            {expanded.copied ? <Check size={14} /> : <Copy size={14} />}
            {t(expanded.copied ? "Copied" : "Copy")}
          </button>
          <span className="spacer" />
          <button type="button" onClick={dismiss}><X size={14} />{t("Close")}</button>
          {expandedEditable && (
            <button type="button" className="primary" onClick={() => {
              editing?.onChange(r, expanded.col, expanded.draft);
              expandCopySeq.current++;
              setExpanded(null);
            }}>
              <Check size={14} />{t("Save")}
            </button>
          )}
        </>}
      >
        <div className="row-expand-body">
          {expandedColType && <div className="muted row-expand-meta"><code>{expandedColType}</code>{!expandedEditable && <span> · {t("Read-only")}</span>}</div>}
          <textarea
            className="row-expand-textarea"
            data-initial-focus=""
            readOnly={!expandedEditable}
            spellCheck={false}
            value={expanded.draft}
            aria-label={expandedColName}
            aria-invalid={expanded.error ? "true" : undefined}
            onChange={(e) => {
              expandCopySeq.current++;
              setExpanded((curr) => curr ? { ...curr, draft: e.target.value, error: undefined, copied: false } : null);
            }}
          />
          {expanded.error && <div className="field-error" role="alert">{expanded.error}</div>}
        </div>
      </Modal>
    )}
  </aside>;
}
