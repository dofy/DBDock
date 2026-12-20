import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, Eye, Plus, Trash2 } from "lucide-react";
import { api, errText, type ColumnDraft, type ColumnType, type Kind, type SchemaChange, type SqlProtection } from "../api";
import { t, tf } from "../i18n";
import { confirmSqlWrite } from "../sqlWriteConfirmation";
import { validateSchemaForm, type AlterDefaultMode, type AlterSchemaOp, type ColumnMeta } from "../tableViewHelpers";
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

interface DefaultDraft {
  mode: AlterDefaultMode;
  value: string;
}

const DEFAULT_KEEP: DefaultDraft = { mode: "keep", value: "" };

function TypePicker({ id, value, onChange, keepLabel }: {
  id?: string;
  value: ColumnType | "";
  onChange: (type: ColumnType | "") => void;
  keepLabel?: string;
}) {
  return <select id={id} aria-label={t("Data type")} value={value} onChange={(e) => onChange(e.target.value as ColumnType | "")}>
    {keepLabel !== undefined && <option value="">{keepLabel}</option>}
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
      <TypePicker value={value.dataType} onChange={(dataType) => { if (dataType) set({ ...value, dataType }); }} />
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
  const availableColumns = useMemo(
    () => (columns.length ? columns : (columnMeta ?? []).map((item) => item.name)),
    [columns, columnMeta],
  );
  const initialColumn = availableColumns[0] ?? "";

  const [name, setName] = useState(table ?? "");
  const [drafts, setDrafts] = useState<ColumnDraft[]>([blank()]);
  const [addDraft, setAddDraft] = useState<ColumnDraft>(blank);
  const [op, setOp] = useState<AlterSchemaOp>("add");
  const [column, setColumn] = useState(initialColumn);

  // Per-column alter draft maps so switching columns or operations never drops user edits
  // and late metadata refreshes never overwrite edited fields.
  const [renameDrafts, setRenameDrafts] = useState<Record<string, string>>({});
  const [typeDrafts, setTypeDrafts] = useState<Record<string, ColumnType | "">>({});
  const [nullabilityDrafts, setNullabilityDrafts] = useState<Record<string, boolean>>({});
  const [defaultDrafts, setDefaultDrafts] = useState<Record<string, DefaultDraft>>({});

  const [preview, setPreview] = useState<{ sql: string; target: string; change: SchemaChange }>();
  const [copiedSql, setCopiedSql] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [touchedTable, setTouchedTable] = useState(false);
  const [touchedCols, setTouchedCols] = useState<Record<number, boolean>>({});
  const [touchedAdd, setTouchedAdd] = useState(false);
  const [touchedRename, setTouchedRename] = useState<Record<string, boolean>>({});

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  useEffect(() => {
    if (!create && !column && availableColumns.length > 0) {
      setColumn(availableColumns[0]);
    }
  }, [create, column, availableColumns]);

  const actions: [AlterSchemaOp, string][] = [["add", "Add column"], ["rename", "Rename column"], ["drop", "Drop column"]];
  if (kind === "postgres") actions.push(["type", "Change type"], ["nullability", "Change nullability"]);
  if (kind === "postgres" || kind === "mysql") actions.push(["default", "Change default"]);

  const selectedMeta = metaByName.get(column);
  const newName = renameDrafts[column] ?? "";
  const baselineType = selectedMeta?.exactDataType ?? "";
  const dataType: ColumnType | "" = Object.prototype.hasOwnProperty.call(typeDrafts, column)
    ? typeDrafts[column]
    : baselineType;
  const baselineNotNull = selectedMeta ? selectedMeta.notNull : false;
  const notNull: boolean = Object.prototype.hasOwnProperty.call(nullabilityDrafts, column)
    ? nullabilityDrafts[column]
    : baselineNotNull;
  const defaultDraft: DefaultDraft = defaultDrafts[column] ?? DEFAULT_KEEP;

  const activeDrafts = create ? drafts : [addDraft];
  const validation = useMemo(
    () => validateSchemaForm({
      create,
      kind,
      tableName: name,
      op,
      drafts: activeDrafts,
      existingColumns: availableColumns,
      selectedColumn: column,
      newName,
      selectedMeta,
      selectedType: dataType,
      selectedNotNull: notNull,
      defaultMode: defaultDraft.mode,
    }),
    [create, kind, name, op, activeDrafts, availableColumns, column, newName, selectedMeta, dataType, notNull, defaultDraft.mode],
  );

  const anyCreateInteraction = touchedTable || Object.keys(touchedCols).length > 0 || name.trim().length > 0 || drafts.length > 1 || drafts.some(isDraftModified);
  const visibleTableError = (submitted || touchedTable || (create && drafts.some((d) => d.name.trim().length > 0)))
    ? validation.tableError
    : undefined;
  const visibleRenameError = (submitted || touchedRename[column] || newName.trim().length > 0)
    ? validation.renameError
    : undefined;
  const visibleColumnError = (index: number) => {
    const err = validation.columnErrors[index];
    if (!err) return undefined;
    if (validation.duplicateIndexes.includes(index)) return err;
    if (create) {
      if (submitted || touchedCols[index] || (anyCreateInteraction && name.trim().length > 0)) return err;
      return undefined;
    }
    if (submitted || touchedAdd) return err;
    return undefined;
  };

  // Aggregate dirty state across ALL operations and ALL columns so switching tabs/columns never hides unsaved work.
  const isDirty = useMemo(() => {
    if (preview) return true;
    if (create) return name.trim() !== "" || drafts.length > 1 || drafts.some(isDraftModified);
    if (isDraftModified(addDraft)) return true;
    if (Object.values(renameDrafts).some((val) => val.trim() !== "")) return true;
    for (const [col, val] of Object.entries(typeDrafts)) {
      const base = metaByName.get(col)?.exactDataType ?? "";
      if (val !== base) return true;
    }
    for (const [col, val] of Object.entries(nullabilityDrafts)) {
      const base = metaByName.get(col)?.notNull ?? false;
      if (val !== base) return true;
    }
    if (Object.values(defaultDrafts).some((entry) => entry.mode !== "keep")) return true;
    return false;
  }, [preview, create, name, drafts, addDraft, renameDrafts, typeDrafts, nullabilityDrafts, defaultDrafts, metaByName]);

  const draftChange = (): SchemaChange => {
    if (create) return { op: "create", columns: drafts.map((d) => ({ ...d, name: d.name.trim() })) };
    switch (op) {
      case "add": return { op, column: { ...addDraft, name: addDraft.name.trim() } };
      case "rename": return { op, column, newName: newName.trim() };
      case "drop": return { op, column };
      case "type": return { op, column, dataType: dataType as ColumnType };
      case "nullability": return { op, column, notNull };
      case "default": return { op, column, value: defaultDraft.mode === "set" ? defaultDraft.value : null };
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
      selectedMeta.rawType || selectedMeta.exactDataType,
      selectedMeta.notNull ? "NOT NULL" : "NULL",
      selectedMeta.defaultValue !== null ? `DEFAULT ${selectedMeta.defaultValue}` : null,
    ].filter(Boolean).join(" · ")
    : "";

  const keepTypeLabel = selectedMeta && !selectedMeta.exactDataType
    ? tf("Keep current ({type})", { type: selectedMeta.rawType || "—" })
    : undefined;

  const canDropDefault = !selectedMeta || selectedMeta.defaultValue !== null;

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
                  setOp(e.target.value as AlterSchemaOp);
                  setSubmitted(false);
                  setError("");
                }}
              >
                {actions.map(([key, label]) => <option value={key} key={key}>{t(label)}</option>)}
              </select>
            </div>
          )}

          {create ? <>
            {drafts.map((value, i) => (
              <ColumnFields
                key={i}
                create
                value={value}
                error={visibleColumnError(i)}
                onBlurName={() => setTouchedCols((prev) => ({ ...prev, [i]: true }))}
                set={(col) => setDrafts((current) => current.map((entry, j) => i === j ? col : entry))}
                remove={drafts.length > 1 ? () => setDrafts((current) => current.filter((_, j) => i !== j)) : undefined}
              />
            ))}
            <button type="button" onClick={() => setDrafts((current) => [...current, blank()])} disabled={drafts.length >= 100}>
              <Plus size={14} />{t("Add column")}
            </button>
          </> : op === "add" ? (
            <ColumnFields
              create={false}
              value={addDraft}
              error={visibleColumnError(0)}
              onBlurName={() => setTouchedAdd(true)}
              set={setAddDraft}
            />
          ) : (
            <div className="schema-column schema-alter-panel">
              <div className="schema-alter-row">
                <select
                  aria-label={t("Column")}
                  value={column}
                  onChange={(e) => {
                    setColumn(e.target.value);
                    setError("");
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
                      onBlur={() => setTouchedRename((prev) => ({ ...prev, [column]: true }))}
                      onChange={(e) => setRenameDrafts((prev) => ({ ...prev, [column]: e.target.value }))}
                    />
                    {visibleRenameError && <span className="field-error" id={renameErrId} role="alert">{t(visibleRenameError)}</span>}
                  </div>
                )}
                {op === "type" && (
                  <TypePicker
                    value={dataType}
                    keepLabel={keepTypeLabel}
                    onChange={(next) => setTypeDrafts((prev) => ({ ...prev, [column]: next }))}
                  />
                )}
                {op === "nullability" && (
                  <label className="row">
                    <input
                      type="checkbox"
                      checked={notNull}
                      onChange={(e) => setNullabilityDrafts((prev) => ({ ...prev, [column]: e.target.checked }))}
                    /> NOT NULL
                  </label>
                )}
                {op === "default" && (
                  <div className="schema-alter-default">
                    <select
                      aria-label={t("Change default")}
                      value={defaultDraft.mode}
                      onChange={(e) => {
                        const mode = e.target.value as AlterDefaultMode;
                        setDefaultDrafts((prev) => ({
                          ...prev,
                          [column]: { mode, value: mode === "set" ? (prev[column]?.value ?? "") : "" },
                        }));
                      }}
                    >
                      <option value="keep">{t("Keep current default")}</option>
                      <option value="drop" disabled={!canDropDefault}>{t("Remove default")}</option>
                      <option value="set">{t("Set new literal default")}</option>
                    </select>
                    {defaultDraft.mode === "set" && (
                      <input
                        aria-label={t("Default value")}
                        placeholder={t("New literal value")}
                        value={defaultDraft.value}
                        onChange={(e) => setDefaultDrafts((prev) => ({
                          ...prev,
                          [column]: { mode: "set", value: e.target.value },
                        }))}
                      />
                    )}
                  </div>
                )}
              </div>
              {selectedMetaDetails && (
                <div className="muted schema-current-meta" title={selectedMetaDetails}>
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
