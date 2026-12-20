import { useEffect, useMemo, useRef, useState } from "react";
import { Calendar, Check, Copy, ExternalLink, Eye, Hash, KeyRound, Link2, ListTree, PanelRight, RefreshCw, Table2, Type, X } from "lucide-react";
import { api, cancellableBrowserRequest, errText, type MetadataKind, type QueryResult, type TableInfo } from "../api";
import { t, tf } from "../i18n";
import { isImeKey, topLayer } from "../layers";
import {
  clampDrawerWidth,
  DRAWER_MAX_WIDTH,
  DRAWER_MIN_WIDTH,
  OBJECT_INSPECTOR_WIDTH_KEY,
  parseStructureColumns,
  readStoredWidth,
  writeStoredValue,
} from "../tableViewHelpers";
import { useToast } from "./Toast";

export type CatalogObject = TableInfo & { schema: string };
type Read = { key: string; data?: QueryResult; error?: string };

// Key both the request and the rendered data. A late reply must never show
// one table's columns under another table (including same-name schemas).
export function useObjectRead(sessionId: string, target: CatalogObject | undefined, revision: number,
  kind: MetadataKind | "columns" = "columns") {
  const schema = target?.schema;
  const table = target?.name;
  const key = JSON.stringify([sessionId, schema, table, revision, kind]);
  const [read, setRead] = useState<Read>();
  useEffect(() => {
    if (!schema || !table) { setRead(undefined); return; }
    let current = true;
    const request = cancellableBrowserRequest(id => kind === "columns"
      ? api.structure(sessionId, schema, table, id)
      : api.tableMetadata(sessionId, schema, table, kind, id));
    request.promise.then(data => {
      if (current) setRead({ key, data });
    }).catch(e => {
      if (current) setRead({ key, error: errText(e) });
    });
    return () => { current = false; request.cancel(); };
  }, [key, sessionId, schema, table, kind]);
  return read?.key === key ? read : undefined;
}

function ReadStatus({ read, empty }: { read?: Read; empty: string }) {
  if (!read) return <small role="status">{t("Loading structure…")}</small>;
  if (read.error) return <small className="bad" role="alert">{read.error}</small>;
  if (!read.data?.rows.length) return <small>{empty}</small>;
  return read.data.truncated ? <small>{t("Truncated to 5,000 rows")}</small> : null;
}

export function ObjectColumns({ read, detailed = false }: { read?: Read; detailed?: boolean }) {
  const toast = useToast();
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);
  const parsed = useMemo(() => parseStructureColumns(read?.data), [read?.data]);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const copyName = async (colName: string) => {
    try {
      await navigator.clipboard.writeText(colName);
      setCopiedKey(colName);
      toast("ok", t("Copied"));
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      setCopiedKey(null);
      toast("error", t("Could not copy"));
    }
  };

  return <div className="object-columns">
    <ReadStatus read={read} empty={t("No columns")} />
    {parsed.map((col, i) => {
      const Icon = col.primaryKey ? KeyRound : /int|decimal|real|numeric|float|double/i.test(col.rawType) ? Hash :
        /date|time/i.test(col.rawType) ? Calendar : Type;
      const tooltipParts = [
        col.name,
        col.rawType,
        col.primaryKey ? t("Primary key") : null,
        col.notNull ? "NOT NULL" : null,
        col.defaultValue !== null ? `DEFAULT ${col.defaultValue}` : null,
      ].filter(Boolean);
      const copied = copiedKey === col.name;

      if (!detailed) {
        return <div className="object-column" key={i} title={tooltipParts.join(" · ")}>
          <Icon size={14} className={col.primaryKey ? "key-column" : undefined} aria-label={col.primaryKey ? t("Primary key") : undefined} />
          <span>{col.name}</span><code>{col.rawType}</code>
        </div>;
      }

      const hasMeta = col.notNull || col.defaultValue !== null;
      return <div className="object-column object-column--detailed" key={i} title={tooltipParts.join(" · ")}>
        <div className="object-column-main">
          <Icon size={14} className={col.primaryKey ? "key-column" : undefined} aria-label={col.primaryKey ? t("Primary key") : undefined} />
          <span className="object-column-name">{col.name}</span>
          <code>{col.rawType}</code>
          <button
            type="button"
            className={copied ? "link object-copy-btn is-copied" : "link object-copy-btn"}
            aria-label={copied ? t("Copied") : tf("Copy {name}", { name: col.name })}
            title={copied ? t("Copied") : t("Copy")}
            onClick={() => void copyName(col.name)}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        </div>
        {hasMeta && (
          <div className="object-column-meta">
            {col.notNull && <span className="object-meta-tag is-notnull">NOT NULL</span>}
            {col.defaultValue !== null && (
              <span className="object-meta-tag is-default" title={`DEFAULT ${col.defaultValue}`}>
                DEFAULT {col.defaultValue}
              </span>
            )}
          </div>
        )}
      </div>;
    })}
  </div>;
}

function MetadataSection({ kind, read }: { kind: MetadataKind; read?: Read }) {
  const fk = kind === "foreignKeys";
  const Icon = fk ? Link2 : ListTree;
  const data = read?.data;
  const groups = new Map<string, string[]>();
  // MySQL emits one row per key part. PostgreSQL supplies the full definition,
  // and SQLite/D1 return PRAGMA columns for both explicit and implicit keys.
  const positions = new Map(data?.columns.map((name, i) => [name, i]));
  for (const row of data?.rows ?? []) {
    const cell = (key: string) => String(row[positions.get(key) ?? -1] ?? "");
    const name = (fk ? cell("constraint") : cell("index")) || cell("name");
    const target = [cell("referenced schema"), cell("referenced table"), cell("referenced column")].filter(Boolean).join(".");
    const part = cell("definition") || (fk ? cell("column") + " → " + target : cell("columns") || cell("column"));
    const parts = groups.get(name) ?? [];
    if (part) parts.push(part);
    groups.set(name, parts);
  }
  return <section className="object-section">
    <h4>{t(fk ? "Foreign keys" : "Indexes")}</h4>
    <ReadStatus read={read} empty={t(fk ? "No foreign keys" : "No indexes")} />
    {[...groups].map(([name, parts]) => <div key={name} className="object-key">
      <span><Icon size={14} />{name}</span>
      {parts.length > 0 && <code>{parts.join(", ")}</code>}
    </div>)}
  </section>;
}

interface Props {
  sessionId: string;
  schema: string;
  target?: CatalogObject;
  tables: TableInfo[];
  columns?: Read;
  revision: number;
  onChange: (obj: CatalogObject) => void;
  onRefresh: () => void;
  onClose: () => void;
  onOpenTable?: (schema: string, name: string) => void;
}

export function ObjectInspector({ sessionId, schema, target, tables, columns, revision, onChange, onRefresh, onClose, onOpenTable }: Props) {
  const toast = useToast();
  const asideRef = useRef<HTMLElement>(null);
  const table = target?.kind === "table" ? target : undefined;
  const keys = useObjectRead(sessionId, table, revision, "foreignKeys");
  const indexes = useObjectRead(sessionId, table, revision, "indexes");
  const scoped = target && (target.schema !== schema || !tables.some(item => item.name === target.name));
  const Icon = target?.kind === "view" ? Eye : Table2;

  const [drawerWidth, setDrawerWidth] = useState<number | null>(() => readStoredWidth(OBJECT_INSPECTOR_WIDTH_KEY));
  const [resizing, setResizing] = useState(false);
  const [copiedTarget, setCopiedTarget] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  useEffect(() => {
    setCopiedTarget(false);
  }, [target?.schema, target?.name]);

  const commitWidth = (next: number | null) => {
    setDrawerWidth(next);
    writeStoredValue(OBJECT_INSPECTOR_WIDTH_KEY, next === null ? null : String(next));
  };

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || !asideRef.current) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = asideRef.current.getBoundingClientRect().width || drawerWidth || 300;
    const maxWidth = Math.max(DRAWER_MIN_WIDTH, Math.min(DRAWER_MAX_WIDTH, Math.floor((asideRef.current.parentElement?.clientWidth ?? 1280) * 0.6)));
    let latest = clampDrawerWidth(startWidth, startWidth, DRAWER_MIN_WIDTH, maxWidth);
    setResizing(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in headless tests may not support pointer capture.
    }
    const onMove = (moveEvent: PointerEvent) => {
      latest = clampDrawerWidth(startWidth + (startX - moveEvent.clientX), startWidth, DRAWER_MIN_WIDTH, maxWidth);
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

  const copyObjectName = async () => {
    if (!target) return;
    const fullName = `${target.schema}.${target.name}`;
    try {
      await navigator.clipboard.writeText(fullName);
      setCopiedTarget(true);
      toast("ok", t("Copied"));
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedTarget(false), 1800);
    } catch {
      setCopiedTarget(false);
      toast("error", t("Could not copy"));
    }
  };

  return <aside
    ref={asideRef}
    tabIndex={-1}
    className={resizing ? "object-inspector is-resizing" : "object-inspector"}
    aria-label={t("Object details")}
    style={drawerWidth ? { width: `${drawerWidth}px` } : undefined}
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
      aria-label={t("Resize object details")}
      aria-valuemin={DRAWER_MIN_WIDTH}
      aria-valuemax={DRAWER_MAX_WIDTH}
      aria-valuenow={drawerWidth ?? Math.round(asideRef.current?.getBoundingClientRect().width ?? 300)}
      title={t("Drag to resize. Double-click to reset.")}
      tabIndex={0}
      onPointerDown={startResize}
      onDoubleClick={() => commitWidth(null)}
      onKeyDown={(e) => {
        const currentWidth = drawerWidth ?? Math.round(asideRef.current?.getBoundingClientRect().width ?? 300);
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          commitWidth(clampDrawerWidth(currentWidth + 16, currentWidth));
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          commitWidth(clampDrawerWidth(currentWidth - 16, currentWidth));
        } else if (e.key === "Home") {
          e.preventDefault();
          commitWidth(DRAWER_MIN_WIDTH);
        } else if (e.key === "End") {
          e.preventDefault();
          commitWidth(DRAWER_MAX_WIDTH);
        } else if (e.key === "Enter") {
          e.preventDefault();
          commitWidth(null);
        }
      }}
    />
    <div className="panel-heading"><PanelRight size={16} /><strong>{t("Object details")}</strong>
      {target && onOpenTable && (
        <button type="button" className="link" onClick={() => onOpenTable(target.schema, target.name)}
          title={t("Open table data")} aria-label={t("Open table data")}>
          <ExternalLink size={15} />
        </button>
      )}
      {target && <button type="button" className="link" onClick={onRefresh} title={t("Refresh")} aria-label={t("Refresh")}><RefreshCw size={16} /></button>}
      <button type="button" className="link" aria-label={t("Close")} onClick={onClose}><X size={16} /></button>
    </div>
    <div className="object-picker">
      <Icon size={18} />
      <select aria-label={t("Table name")} value={scoped || !target ? "" : target.name}
        onChange={e => {
          const item = tables.find(x => x.name === e.target.value);
          if (item) onChange({ schema, ...item });
        }}>
        {(!target || scoped) && <option value="" disabled>{target?.name ?? t("Choose an object")}</option>}
        {tables.map(item => <option key={item.name}>{item.name}</option>)}
      </select>
    </div>
    <div className="object-scroll" key={JSON.stringify([target?.schema, target?.name])}>
      {!target ? <p className="muted">{t("Choose a table or view to see its structure without opening its rows.")}</p> : <>
        <div className="object-path-row">
          <div className="object-path" title={`${target.schema}.${target.name}`}>{target.schema} / <strong>{target.name}</strong></div>
          <button
            type="button"
            className={copiedTarget ? "link object-copy-btn is-copied" : "link object-copy-btn"}
            aria-label={copiedTarget ? t("Copied") : tf("Copy {name}", { name: `${target.schema}.${target.name}` })}
            title={copiedTarget ? t("Copied") : t("Copy")}
            onClick={() => void copyObjectName()}
          >
            {copiedTarget ? <Check size={13} /> : <Copy size={13} />}
          </button>
        </div>
        <section className="object-section">
          <h4>{t("Fields")} <span>{columns?.data?.rows.length}</span></h4>
          <ObjectColumns read={columns} detailed />
        </section>
        {table && <>
          <MetadataSection kind="foreignKeys" read={keys} />
          <MetadataSection kind="indexes" read={indexes} />
        </>}
      </>}
    </div>
  </aside>;
}
