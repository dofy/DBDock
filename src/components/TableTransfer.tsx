import { Modal } from "./Modal";
import { useFeedbackDialog } from "./FeedbackDialog";
import { EnvBadge } from "./Home";
import { useConnectionAction } from "./connectionActions";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { FileDown, FileUp } from "lucide-react";
import { api, cancellableBrowserRequest, type FilteredExport } from "../api";
import { t, tf } from "../i18n";
import type { ExportFormat } from "../sqlResultExport";
import { parseTableFile, type TableFile } from "../tableImport";
import type { TableActionTarget } from "./SchemaEditor";
import { useToast } from "./Toast";
import { confirmSqlWrite } from "../sqlWriteConfirmation";

interface Props extends TableActionTarget {
  table: string;
  columns: string[];
  mode: "import" | "export";
  matching?: { scope?: FilteredExport; countId?: symbol; total?: string };
  onClose: () => void;
  onBusy: (busy: boolean) => void;
  onImported: () => void;
}

function copyScope(scope: FilteredExport): FilteredExport {
  if (!scope.visualFilter) return { ...scope };
  const { matchAny, conditions } = scope.visualFilter;
  return { ...scope, visualFilter: { matchAny, conditions: conditions.map(condition => ({ ...condition })) } };
}

function exportMessage(error: { kind: unknown; message?: unknown }) {
  let source: string;
  switch (error.kind) {
    case "transaction_active": source = "Commit or roll back the transaction in the SQLite editor before exporting matching rows."; break;
    case "unsupported": source = "Filtered export is unavailable for this database."; break;
    case "filter_rejected": source = "Check the applied filter and sort before exporting matching rows."; break;
    case "protection_denied": source = "Use visual filters on protected connections"; break;
    case "cancelled": source = "Table export cancelled."; break;
    case "io": source = "Cannot write the export file."; break;
    default: source = "Cannot export matching rows.";
  }
  const detail = typeof error.message === "string" ? error.message.trim() : "";
  return detail && detail !== source ? `${t(source)}\n${detail}` : t(source);
}

export function TableTransfer(props: Props) {
  const [snapshot, setSnapshot] = useState<TableActionTarget & Pick<Props, "table" | "matching">>();
  const { sessionId, connectionName, env, schema, table, matching } = snapshot ?? props;
  const { columns, mode, onClose, onBusy, onImported } = props;
  useLayoutEffect(() => {
    // Only the original count may settle while the picker or export owns this snapshot.
    if (!snapshot?.matching?.countId || snapshot.matching.total !== undefined) return;
    const total = props.matching?.countId === snapshot.matching.countId ? props.matching.total : t("Total unavailable");
    if (total !== undefined) setSnapshot({ ...snapshot, matching: { ...snapshot.matching, total } });
  }, [snapshot, props.matching]);
  const importing = mode === "import";
  const action = t(importing ? "Import table data" : "Export table data");
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [loaded, setLoaded] = useState<{ name: string; data: TableFile }>();
  const [mapping, setMapping] = useState<string[]>([]);
  const id = useId();
  const { run, busy, error, errorRef, setError } = useConnectionAction();
  const [matchingOnly, setMatchingOnly] = useState(false);
  const [phase, setPhase] = useState<"running" | "stopping">();
  const [progress, setProgress] = useState<number>();
  const cancel = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => {
    cancel.current?.();
    cancel.current = null;
  }, []);
  const toast = useToast();
  const { ask } = useFeedbackDialog();
  const mapped = mapping.filter(Boolean);
  const issue = !loaded ? "" : !mapped.length ? t("Map at least one column to import.") :
    new Set(mapped).size !== mapped.length ? t("Map each destination column only once.") : "";
  const target = `${schema}.${table}`;

  const chooseFile = () => run("choose", async () => {
    try {
      const path = await open({ multiple: false, filters: [{ name: "CSV / JSON", extensions: ["csv", "json"] }] });
      if (typeof path !== "string") return;
      const data = parseTableFile(await api.readTableFile(path), path.toLowerCase().endsWith(".json") ? "json" : "csv");
      setLoaded({ name: path.split("/").pop() ?? path, data });
      setMapping(data.columns.map((column) => columns.includes(column) ? column : ""));
    } catch (e) {
      setLoaded(undefined);
      setMapping([]);
      throw e;
    }
  });

  const applyImport = () => run("import", async () => {
    if (!loaded || issue) return;
    onBusy(true);
    try {
      if (!(await confirmSqlWrite(ask, {
        connectionName, env, object: target,
        title: t("Confirm import"), action: t("Import"),
        summary: tf("Append {count} row(s) from {file} into {columns} column(s).", { count: loaded.data.rows.length, file: loaded.name, columns: mapped.length }),
      }))) return;
      const indexes = mapping.flatMap((column, index) => column ? [index] : []);
      const count = await api.importRows(sessionId, schema, table, mapped, loaded.data.rows.map((row) => indexes.map((i) => row[i])), true);
      toast("ok", tf("Imported {count} row(s)", { count }));
      onImported();
    } finally { onBusy(false); }
  });

  const applyExport = () => run("export", async () => {
    const frozen = matching?.scope ? { ...matching, scope: copyScope(matching.scope) } : matching;
    const scope = matchingOnly ? frozen?.scope : undefined;
    if (matchingOnly && !scope) return;
    setSnapshot({ sessionId, connectionName, env, schema, table, matching: frozen });
    let stopped = false;
    let read: ReturnType<typeof api.exportFilteredTable> | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      read?.cancel();
    };
    cancel.current = stop;
    onBusy(true);
    try {
      const fileName = table.replace(/[/:\\\x00-\x1F]/g, "_");
      const path = await save({ defaultPath: `${fileName}.${format}`, filters: [{ name: format.toUpperCase(), extensions: [format] }] });
      if (!path || stopped) return;
      if (scope) {
        setProgress(0);
        read = api.exportFilteredTable(sessionId, schema, table, path, format, scope, rows => {
          if (cancel.current === stop && !stopped) setProgress(rows);
        });
      } else {
        read = cancellableBrowserRequest(requestId => api.exportTable(sessionId, schema, table, path, format, requestId));
      }
      setPhase("running");
      const count = await read.promise;
      if (stopped) return;
      toast("ok", tf("Exported {count} row(s)", { count }));
      onClose();
    } catch (e) {
      if (cancel.current !== stop) return;
      if (scope && typeof e === "object" && e && "kind" in e) {
        if (e.kind === "cancelled") toast("info", exportMessage(e));
        else setError(exportMessage(e));
      } else if (!stopped) throw e;
    } finally {
      if (cancel.current === stop) {
        cancel.current = null;
        setSnapshot(undefined);
        setPhase(undefined);
        setProgress(undefined);
        onBusy(false);
      }
    }
  });

  return <Modal className="wide table-tool" title={action} busy={busy} onClose={onClose} footer={<>
      <span className="spacer" />
      <button disabled={busy} onClick={onClose}>{t("Close")}</button>
      {phase && <button disabled={phase === "stopping"} onClick={() => { setPhase("stopping"); cancel.current?.(); }}>
        {t(phase === "stopping" ? "Stopping…" : "Cancel export")}
      </button>}
      {importing
        ? <button className="primary" disabled={!loaded || !!issue || busy} onClick={() => void applyImport()}>{t(busy ? "Working…" : "Import")}</button>
        : <button className="primary" disabled={busy || (matchingOnly && !matching?.scope)} onClick={() => void applyExport()}>
            <FileDown size={14} />{t(phase ? "Exporting…" : "Export")}
          </button>}
    </>}>
      <p className="sql-dialog-target" data-production={env === "production"}><EnvBadge env={env} />
        {connectionName} / {target}
      </p>
      {(error || issue) && <div className="status bad" role="alert" ref={errorRef} tabIndex={-1}>{error || issue}</div>}
      {importing ? <>
        <div className="row">
          <button onClick={() => void chooseFile()} disabled={busy}><FileUp size={14} />{t("Choose CSV or JSON")}</button>
          {loaded && <span className="muted">{loaded.name} · {tf("{count} row(s)", { count: loaded.data.rows.length })}</span>}
        </div>
        {!loaded && <p className="muted small">{t("Import appends rows. CSV needs a header. Maximum 5 MiB and 5,000 rows.")}</p>}
        {loaded && <>
          <p className="muted small">{t("Map columns to import. Omitted columns use database defaults.")}</p>
          <div className="table-file-preview" tabIndex={0}>
            <table className="grid">
              <thead><tr>{loaded.data.columns.map((column, i) => <th key={column}>
                <label className="table-mapping" htmlFor={id + i}>{column}
                  <select id={id + i} aria-invalid={!!issue} aria-label={tf("Destination for {name}", { name: column })} disabled={busy} value={mapping[i]}
                    onChange={(e) => { setError(""); setMapping(current => current.map((entry, j) => j === i ? e.target.value : entry)); }}>
                    <option value="">{t("Skip column")}</option>
                    {columns.map((item) => <option key={item}>{item}</option>)}
                  </select>
                </label>
              </th>)}</tr></thead>
              <tbody>{loaded.data.rows.slice(0, 5).map((row, i) => <tr key={i}>
                {row.map((value, j) => <td className={value === null ? "null" : ""} key={j}>{value === null ? "NULL" : String(value)}</td>)}
              </tr>)}</tbody>
            </table>
          </div>
        </>}
      </> : <>
        {matching && <div className="row">
          <div className="seg" role="group" aria-label={t("Export scope")}>
            <button disabled={busy} aria-pressed={!matchingOnly} onClick={() => { setMatchingOnly(false); setError(""); }}>{t("Entire table")}</button>
            <button disabled={busy || !matching.scope} aria-pressed={matchingOnly} aria-describedby={id + "-total"}
              onClick={() => { setMatchingOnly(true); setError(""); }}>{t("All matching rows")}</button>
          </div>
          <span className="muted" id={id + "-total"} role="status">{matching.scope ? matching.total ?? t("Counting…") : t("Apply a filter to export matching rows.")}</span>
        </div>}
        <p className="muted">{t(matchingOnly
          ? "Reads the database again and excludes unsaved grid edits."
          : "Export the entire table, without filters or pending grid edits.")}</p>
        <div className="row">
          <label htmlFor={id}>{t("Export format")}</label>
          <select id={id} value={format} disabled={busy} onChange={(e) => setFormat(e.target.value as ExportFormat)}>
            <option value="csv">CSV</option><option value="json">JSON</option>
          </select>
          <span className="spacer" />
          {phase === "running" && progress !== undefined && <span role="status">{tf("Rows processed: {count}", { count: progress.toLocaleString(document.documentElement.lang || undefined) })}</span>}
        </div>
      </>}
  </Modal>;
}
