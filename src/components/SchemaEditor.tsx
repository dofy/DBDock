import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, Eye, Plus, Trash2 } from "lucide-react";
import { api, errText, type ColumnDraft, type ColumnType, type Kind, type SchemaChange, type SqlProtection } from "../api";
import { t, tf } from "../i18n";
import { confirmSqlWrite } from "../sqlWriteConfirmation";
import { validateSchemaForm, type AlterSchemaOp, type ColumnMeta } from "../tableViewHelpers";
import { useFeedbackDialog } from "./FeedbackDialog";
import { Modal } from "./Modal";
import { useToast } from "./Toast";

const TYPES: [ColumnType, string][] = [
  ["integer", "INTEGER"], ["bigint", "BIGINT"], ["text", "TEXT"], ["varchar", "VARCHAR(255)"],
  ["decimal", "DECIMAL(18, 6)"], ["real", "Real number"], ["boolean", "Boolean"],
  ["date", "DATE"], ["timestamp", "Timestamp"], ["json", "JSON"], ["binary", "Binary data"],
];

const blank = (): ColumnDraft => ({ name: "", dataType: "text", notNull: false, primaryKey: false, defaultValue: null });

const isDraftModified = (draft: ColumnDraft) =>
  draft.name !== "" || draft.dataType !== "text" || draft.notNull || draft.primaryKey || draft.defaultValue !== null;

function TypePicker({ id, value, onChange }: { id?: string; value: ColumnType; onChange: (type: ColumnType) => void }) {
  return <select id={id} aria-label={t("Data type")} value={value} onChange={(e) => onChange(e.target.value as ColumnType)}>
    {TYPES.map(([type, label]) => <option value={type} key={type}>{t(label)}</option>)}
  </select>;
}

function ColumnFields({ value, set, create, remove, error, onBlurName, autoFocusName }: {
  value: ColumnDraft;
  set: (value: ColumnDraft) => void;
  create: boolean;
  remove?: () => void;
  error?: string;
  onBlurName?: () => void;
  autoFocusName?: boolean;
}) {
  const errId = useId();
  return <div className="schema-column schema-column-grid">
    <div className="schema-column-main">
      <div className="schema-field-wrap">
        <input
          aria-label={t("Column name")}
          placeholder={t("Column name")}
          aria-invalid={error ? "true" : undefined}
          aria-describedby={error ? errId : undefined}
          data-initial-focus={autoFocusName ? "" : undefined}
          value={value.name}
          onBlur={onBlurName}
          onChange={(e) => set({ ...value, name: e.target.value })}
        />
        {error && <span className="field-error" id={errId} role="alert">{t(error)}</span>}
      </div>
      <TypePicker value={value.dataType} onChange={(dataType) => set({ ...value, dataType })} />
      <div className="schema-column-remove">
        {remove && <button type="button" className="icon-btn" aria-label={t("Remove column")} title={t("Remove column")} onClick={remove}><Trash2 size={14} /></button>}
      </div>
    </div>
    <div className="schema-column-options">
      <label className="row">
        <input type="checkbox" checked={value.notNull || value.primaryKey} disabled={value.primaryKey}
          onChange={(e) => set({ ...value, notNull: e.target.checked })} /> NOT NULL
      </label>
      {create && <label className="row">
        <input type="checkbox" checked={value.primaryKey} onChange={(e) => set({ ...value, primaryKey: e.target.checked })} /> {t("Primary key")}
      </label>}
      <label className="row">
        <input type="checkbox" checked={value.defaultValue !== null}
          onChange={(e) => set({ ...value, defaultValue: e.target.checked ? "" : null })} /> {t("Default value")}
      </label>
      <div className="schema-default-slot">
        <input
          aria-label={t("Default value")}
          placeholder={t("Default value")}
          value={value.defaultValue ?? ""}
          disabled={value.defaultValue === null}
          onChange={(e) => set({ ...value, defaultValue: e.target.value })}
        />
      </div>
    </div>
  </div>;
}

export interface TableActionTarget {
  sessionId: string;
  schema: string;
  connectionName: string;
  env: string;
}

interface Props extends TableActionTarget {
  kind: Kind;
  protection: SqlProtection;
  table?: string;
  columns?: string[];
  columnMeta?: ColumnMeta[];
  onClose: () => void;
  onBusy: (busy: boolean) => void;
  onApplied: (table: string) => void;
}

export function SchemaEditor({
  sessionId,
  schema,
  connectionName,
  env,
  kind,
  protection,
  table,
  columns = [],
  columnMeta,
  onClose,
  onBusy,
  onApplied,
}: Props) {
  const { ask } = useFeedbackDialog();
  const toast = useToast();
  const formId = useId();
  const tableNameId = useId();
  const tableErrId = useId();
  const opSelectId = useId();
  const renameErrId = useId();

  const create = table === undefined;
  const metaByName = useMemo(() => new Map((columnMeta ?? []).map((item) => [item.name, item])), [columnMeta]);
  const initialColumn = columns[0] ?? columnMeta?.[0]?.name ?? "";
  const initialMeta = metaByName.get(initialColumn);

  const [name, setName] = useState(table ?? "");
  const [drafts, setDrafts] = useState<ColumnDraft[]>([blank()]);
  const [op, setOp] = useState<AlterSchemaOp>("add");
  const [column, setColumn] = useState(initialColumn);
  const [newName, setNewName] = useState("");
  const [dataType, setDataType] = useState<ColumnType>(initialMeta?.dataType ?? "text");
  const [notNull, setNotNull] = useState<boolean>(initialMeta ? initialMeta.notNull : false);
  const [setDefault, setSetDefault] = useState<boolean>(initialMeta ? initialMeta.defaultValue !== null : false);
  const [defaultValue, setDefaultValue] = useState<string>(initialMeta?.defaultValue ?? "");
  const [preview, setPreview] = useState<{ sql: string; target: string; change: SchemaChange }>();
  const [copiedSql, setCopiedSql] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [touchedTable, setTouchedTable] = useState(false);
  const [touchedCols, setTouchedCols] = useState<Record<number, boolean>>({});
  const [touchedRename, setTouchedRename] = useState(false);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const syncFromColumnMeta = (colName: string) => {
    const meta = metaByName.get(colName);
    setDataType(meta?.dataType ?? "text");
    setNotNull(meta ? meta.notNull : false);
    setSetDefault(meta ? meta.defaultValue !== null : false);
    setDefaultValue(meta?.defaultValue ?? "");
  };

  // Backfill if metadata loads or updates while the target column is selected.
  useEffect(() => {
    if (!create && column && metaByName.has(column)) {
      syncFromColumnMeta(column);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [create, column, metaByName]);

  const actions: [AlterSchemaOp, string][] = [["add", "Add column"], ["rename", "Rename column"], ["drop", "Drop column"]];
  if (kind === "postgres") actions.push(["type", "Change type"], ["nullability", "Change nullability"]);
  if (kind === "postgres" || kind === "mysql") actions.push(["default", "Change default"]);

  const availableColumns = useMemo(
    () => (columns.length ? columns : (columnMeta ?? []).map((item) => item.name)),
    [columns, columnMeta],
  );
  const selectedMeta = metaByName.get(column);

  const validation = useMemo(
    () => validateSchemaForm({
      create,
      tableName: name,
      op,
      drafts,
      existingColumns: availableColumns,
      selectedColumn: column,
      newName,
    }),
    [create, name, op, drafts, availableColumns, column, newName],
  );

  const anyCreateInteraction = touchedTable || Object.keys(touchedCols).length > 0 || name.trim().length > 0 || drafts.length > 1 || drafts.some(isDraftModified);
  const visibleTableError = (submitted || touchedTable || (create && drafts.some((d) => d.name.trim().length > 0)))
    ? validation.tableError
    : undefined;
  const visibleRenameError = (submitted || touchedRename || newName.trim().length > 0)
    ? validation.renameError
    : undefined;
  const visibleColumnError = (index: number) => {
    const err = validation.columnErrors[index];
    if (!err) return undefined;
    if (validation.duplicateIndexes.includes(index)) return err;
    if (submitted || touchedCols[index] || (create && anyCreateInteraction && name.trim().length > 0)) return err;
    return undefined;
  };

  const isDirty = useMemo(() => {
    if (preview) return true;
    if (create) return name.trim() !== "" || drafts.length > 1 || drafts.some(isDraftModified);
    switch (op) {
      case "add": return isDraftModified(drafts[0]);
      case "rename": return newName.trim() !== "";
      case "type": return selectedMeta ? dataType !== selectedMeta.dataType : dataType !== "text";
      case "nullability": return selectedMeta ? notNull !== selectedMeta.notNull : notNull !== false;
      case "default": {
        const currentDefault = setDefault ? defaultValue : null;
        return selectedMeta ? currentDefault !== selectedMeta.defaultValue : currentDefault !== null;
      }
      case "drop": return false;
    }
  }, [preview, create, name, drafts, op, newName, selectedMeta, dataType, notNull, setDefault, defaultValue]);

  const draftChange = (): SchemaChange => {
    if (create) return { op: "create", columns: drafts.map((d) => ({ ...d, name: d.name.trim() })) };
    switch (op) {
      case "add": return { op, column: { ...drafts[0], name: drafts[0].name.trim() } };
      case "rename": return { op, column, newName: newName.trim() };
      case "drop": return { op, column };
      case "type": return { op, column, dataType };
      case "nullability": return { op, column, notNull };
      case "default": return { op, column, value: setDefault ? defaultValue : null };
    }
  };

  const showPreview = async () => {
    if (!validation.valid) {
      setSubmitted(true);
      return;
    }
    const change = draftChange();
    const target = name.trim();
    setBusy(true);
    setError("");
    setCopiedSql(false);
    try {
      const sql = await api.previewSchema(sessionId, schema, target, change);
      setPreview({ sql, target, change });
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };

  const copySql = async () => {
    if (!preview) return;
    try {
      await navigator.clipboard.writeText(`${preview.sql};`);
      setCopiedSql(true);
      toast("ok", t("Copied"));
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedSql(false), 1800);
    } catch {
      setCopiedSql(false);
      toast("error", t("Could not copy"));
    }
  };

  const apply = async () => {
    if (!preview || busy) return;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const destructive = preview.change.op === "drop";
      const confirmed = destructive || protection === "confirm";
      if (confirmed) {
        const summary = preview.change.op === "drop"
          ? tf("Drop {column} and its data from {table}?", { column: preview.change.column, table: `${schema}.${preview.target}` })
          : t(preview.change.op === "create" ? "New table" : actions.find(([key]) => key === preview.change.op)?.[1] ?? "Edit structure");
        if (!(await confirmSqlWrite(ask, {
          connectionName, env, object: `${schema}.${preview.target}`, summary, sql: preview.sql,
          title: t("Confirm schema change"), action: t(destructive ? "Drop column" : "Apply"), destructive,
        }))) return;
      }
      await api.applySchema(sessionId, schema, preview.target, preview.change, confirmed);
      onApplied(preview.target);
    } catch (e) { setError(errText(e)); }
    finally { onBusy(false); setBusy(false); }
  };

  const selectedMetaDetails = selectedMeta
    ? [
      selectedMeta.rawType || selectedMeta.dataType,
      selectedMeta.notNull ? "NOT NULL" : "NULL",
      selectedMeta.defaultValue !== null ? `DEFAULT ${selectedMeta.defaultValue}` : null,
    ].filter(Boolean).join(" · ")
    : "";

  const footer = preview ? <>
    <button type="button" disabled={busy} onClick={() => setPreview(undefined)}>
      <ArrowLeft size={14} aria-hidden="true" />{t("Back")}
    </button>
    <button type="button" disabled={busy} onClick={() => void copySql()}>
      {copiedSql ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {t(copiedSql ? "Copied" : "Copy SQL")}
    </button>
    <span className="spacer" />
    <button type="button" className={preview.change.op === "drop" ? "danger" : "primary"} disabled={busy} onClick={() => void apply()}>
      {preview.change.op === "drop" ? <Trash2 size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
      {t(busy ? "Applying…" : "Apply")}
    </button>
  </> : <>
    <span className="spacer" />
    <button type="submit" form={formId} className="primary" disabled={busy || !validation.valid}>
      <Eye size={14} />{t("Preview SQL")}
    </button>
  </>;

  return <Modal
    title={t(create ? "New table" : "Edit structure")}
    className="wide table-tool"
    busy={busy}
    dirty={isDirty}
    onClose={onClose}
    footer={footer}
  >
    <p className="sql-dialog-target" data-production={env === "production"}>{env === "production" && <span>{t("PROD")} · </span>}
      {connectionName} / {schema}{preview || table ? `.${preview?.target ?? table}` : ""}
    </p>
    {error && <pre className="error" role="alert">{error}</pre>}
    {preview ? (
      <pre className="sql-preview">{preview.sql};</pre>
    ) : (
      <form id={formId} noValidate onSubmit={(e) => { e.preventDefault(); if (!busy) void showPreview(); }}>
        <fieldset disabled={busy}>
          {create ? (
            <div className="schema-top-field">
              <label htmlFor={tableNameId}>{t("Table name")}</label>
              <div className="schema-field-wrap">
                <input
                  id={tableNameId}
                  data-initial-focus=""
                  aria-invalid={visibleTableError ? "true" : undefined}
                  aria-describedby={visibleTableError ? tableErrId : undefined}
                  value={name}
                  onBlur={() => setTouchedTable(true)}
                  onChange={(e) => setName(e.target.value)}
                />
                {visibleTableError && <span className="field-error" id={tableErrId} role="alert">{t(visibleTableError)}</span>}
              </div>
            </div>
          ) : (
            <div className="schema-top-field">
              <label htmlFor={opSelectId}>{t("Operation")}</label>
              <select
                id={opSelectId}
                data-initial-focus=""
                value={op}
                onChange={(e) => {
                  const nextOp = e.target.value as AlterSchemaOp;
                  setOp(nextOp);
                  setSubmitted(false);
                  setError("");
                  if (column) syncFromColumnMeta(column);
                }}
              >
                {actions.map(([key, label]) => <option value={key} key={key}>{t(label)}</option>)}
              </select>
            </div>
          )}

          {(create || op === "add") ? <>
            {drafts.map((value, i) => (
              <ColumnFields
                key={i}
                create={create}
                value={value}
                error={visibleColumnError(i)}
                onBlurName={() => setTouchedCols((prev) => ({ ...prev, [i]: true }))}
                set={(col) => setDrafts((current) => current.map((entry, j) => i === j ? col : entry))}
                remove={create && drafts.length > 1 ? () => setDrafts((current) => current.filter((_, j) => i !== j)) : undefined}
              />
            ))}
            {create && (
              <button type="button" onClick={() => setDrafts((current) => [...current, blank()])} disabled={drafts.length >= 100}>
                <Plus size={14} />{t("Add column")}
              </button>
            )}
          </> : (
            <div className="schema-column schema-alter-panel">
              <div className="schema-alter-row">
                <select
                  aria-label={t("Column")}
                  value={column}
                  onChange={(e) => {
                    const nextCol = e.target.value;
                    setColumn(nextCol);
                    syncFromColumnMeta(nextCol);
                  }}
                >
                  {availableColumns.map((item) => <option key={item} value={item}>{item}</option>)}
                </select>
                {op === "rename" && (
                  <div className="schema-field-wrap">
                    <input
                      aria-label={t("New column name")}
                      placeholder={t("New column name")}
                      aria-invalid={visibleRenameError ? "true" : undefined}
                      aria-describedby={visibleRenameError ? renameErrId : undefined}
                      value={newName}
                      onBlur={() => setTouchedRename(true)}
                      onChange={(e) => setNewName(e.target.value)}
                    />
                    {visibleRenameError && <span className="field-error" id={renameErrId} role="alert">{t(visibleRenameError)}</span>}
                  </div>
                )}
                {op === "type" && <TypePicker value={dataType} onChange={setDataType} />}
                {op === "nullability" && (
                  <label className="row">
                    <input type="checkbox" checked={notNull} onChange={(e) => setNotNull(e.target.checked)} /> NOT NULL
                  </label>
                )}
                {op === "default" && (
                  <div className="schema-alter-default">
                    <label className="row">
                      <input type="checkbox" checked={setDefault} onChange={(e) => setSetDefault(e.target.checked)} /> {t("Set default value")}
                    </label>
                    <input
                      aria-label={t("Default value")}
                      placeholder={t("Default value")}
                      value={defaultValue}
                      disabled={!setDefault}
                      onChange={(e) => setDefaultValue(e.target.value)}
                    />
                  </div>
                )}
              </div>
              {selectedMetaDetails && (
                <div className="muted schema-current-meta">
                  {tf("Current: {details}", { details: selectedMetaDetails })}
                </div>
              )}
            </div>
          )}
        </fieldset>
      </form>
    )}
  </Modal>;
}
