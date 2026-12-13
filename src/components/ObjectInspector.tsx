import { useEffect, useState } from "react";
import { Calendar, Eye, Hash, KeyRound, Link2, ListTree, PanelRight, RefreshCw, Table2, Type, X } from "lucide-react";
import { api, cancellableBrowserRequest, errText, type MetadataKind, type QueryResult, type TableInfo } from "../api";
import { t } from "../i18n";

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
  return read.data.truncated ? <small>{t(" · truncated to 5000 rows")}</small> : null;
}

export function ObjectColumns({ read }: { read?: Read }) {
  const data = read?.data;
  const typeIndex = data?.columns.indexOf("type") ?? -1;
  const keyIndex = data?.columns.indexOf("key") ?? -1;
  return <div className="object-columns">
    <ReadStatus read={read} empty={t("No columns")} />
    {data?.rows.map((row, i) => {
      const name = String(row[0]);
      const type = String(row[typeIndex] ?? "");
      const primary = row[keyIndex] === "PRI";
      const Icon = primary ? KeyRound : /int|decimal|real|numeric|float|double/i.test(type) ? Hash :
        /date|time/i.test(type) ? Calendar : Type;
      return <div className="object-column" key={i} title={name + " · " + type + (primary ? " · " + t("Primary key") : "")}>
        <Icon size={14} className={primary ? "key-column" : undefined} aria-label={primary ? t("Primary key") : undefined}/>
        <span>{name}</span><code>{type}</code>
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
}

export function ObjectInspector({ sessionId, schema, target, tables, columns, revision, onChange, onRefresh, onClose }: Props) {
  const table = target?.kind === "table" ? target : undefined;
  const keys = useObjectRead(sessionId, table, revision, "foreignKeys");
  const indexes = useObjectRead(sessionId, table, revision, "indexes");
  const scoped = target && (target.schema !== schema || !tables.some(item => item.name === target.name));
  const Icon = target?.kind === "view" ? Eye : Table2;
  return <aside className="object-inspector" aria-label={t("Object details")}>
    <div className="panel-heading"><PanelRight size={16} /><strong>{t("Object details")}</strong>
      {target && <button className="link" onClick={onRefresh} title={t("Refresh")} aria-label={t("Refresh")}><RefreshCw size={16} /></button>}
      <button className="link" aria-label={t("Close")} onClick={onClose}><X size={16} /></button>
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
        <div className="object-path">{target.schema} / <strong>{target.name}</strong></div>
        <section className="object-section">
          <h4>{t("Fields")} <span>{columns?.data?.rows.length}</span></h4>
          <ObjectColumns read={columns} />
        </section>
        {table && <>
          <MetadataSection kind="foreignKeys" read={keys} />
          <MetadataSection kind="indexes" read={indexes} />
        </>}
      </>}
    </div>
  </aside>;
}
