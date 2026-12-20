import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, Eye, Plus, RefreshCw, Trash2 } from "lucide-react";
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

interface BaselineOverlay {
  columns: string[];
  meta: ColumnMeta[];
  baseVersion: number;
  propColumnsRef: readonly string[] | undefined;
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
  structureVersion?: number;
  structureRefreshing?: boolean;
  structureRefreshError?: string | null;
  onRetryStructureRefresh?: () => void;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
  onApplied: (table: string, options?: { keepOpen?: boolean }) => void;
}

/**
 * Conservatively detects unsaved Alter drafts across all operations and columns.
 * If metadata for a column with an explicit user draft is missing/unknown, it
 * treats that draft as dirty so unsaved edits can never silently bypass discard guards.
 */
function hasAlterDrafts(
  addDraft: ColumnDraft,
  renameDrafts: ReadonlyMap<string, string>,
  typeDrafts: ReadonlyMap<string, ColumnType | "">,
  nullabilityDrafts: ReadonlyMap<string, boolean>,
  defaultDrafts: ReadonlyMap<string, DefaultDraft>,
  metaByName: ReadonlyMap<string, ColumnMeta>,
): boolean {
  if (isDraftModified(addDraft)) return true;
  for (const val of renameDrafts.values()) {
    if (val.trim() !== "") return true;
  }
  for (const [col, val] of typeDrafts.entries()) {
    const meta = metaByName.get(col);
    if (!meta || val !== (meta.exactDataType ?? "")) return true;
  }
  for (const [col, val] of nullabilityDrafts.entries()) {
    const meta = metaByName.get(col);
    if (!meta || val !== meta.notNull) return true;
  }
  for (const entry of defaultDrafts.values()) {
    if (entry.mode !== "keep") return true;
  }
  return false;
}

function buildNextBaseline(
  currentColumns: readonly string[],
  currentMeta: readonly ColumnMeta[],
  applied: Exclude<SchemaChange, { op: "create" }>,
): { columns: string[]; meta: ColumnMeta[] } {
  const nextColumns = [...currentColumns];
  const nextMeta = currentMeta.map((item) => ({ ...item }));

  if (applied.op === "rename") {
    const colIdx = nextColumns.indexOf(applied.column);
    if (colIdx >= 0) nextColumns[colIdx] = applied.newName;
    const metaIdx = nextMeta.findIndex((item) => item.name === applied.column);
    if (metaIdx >= 0) {
      nextMeta[metaIdx] = { ...nextMeta[metaIdx], name: applied.newName };
    }
  } else if (applied.op === "drop") {
    return {
      columns: nextColumns.filter((name) => name !== applied.column),
      meta: nextMeta.filter((item) => item.name !== applied.column),
    };
  } else if (applied.op === "add") {
    const added = applied.column;
    if (!nextColumns.includes(added.name)) nextColumns.push(added.name);
    if (!nextMeta.some((item) => item.name === added.name)) {
      nextMeta.push({
        name: added.name,
        rawType: added.dataType,
        exactDataType: added.dataType,
        nullable: !added.notNull,
        notNull: added.notNull,
        defaultValue: added.defaultValue,
        primaryKey: added.primaryKey,
      });
    }
  } else if (applied.op === "type") {
    const metaIdx = nextMeta.findIndex((item) => item.name === applied.column);
    if (metaIdx >= 0) {
      nextMeta[metaIdx] = { ...nextMeta[metaIdx], rawType: applied.dataType, exactDataType: applied.dataType };
    }
  } else if (applied.op === "nullability") {
    const metaIdx = nextMeta.findIndex((item) => item.name === applied.column);
    if (metaIdx >= 0) {
      nextMeta[metaIdx] = { ...nextMeta[metaIdx], notNull: applied.notNull, nullable: !applied.notNull };
    }
  } else if (applied.op === "default") {
    const metaIdx = nextMeta.findIndex((item) => item.name === applied.column);
    if (metaIdx >= 0) {
      nextMeta[metaIdx] = { ...nextMeta[metaIdx], defaultValue: applied.value };
    }
  }

  return { columns: nextColumns, meta: nextMeta };
}

export function SchemaEditor({
  sessionId,
  schema,
  connectionName,
  env,
  kind,
  protection,
  table,
  columns,
  columnMeta,
  structureVersion,
  structureRefreshing = false,
  structureRefreshError = null,
  onRetryStructureRefresh,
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
  const anchorRef = useRef<HTMLParagraphElement>(null);
  const opSelectRef = useRef<HTMLSelectElement>(null);
  const backBtnRef = useRef<HTMLButtonElement>(null);
  const retryBtnRef = useRef<HTMLButtonElement>(null);
  const focusAfterApplyRef = useRef(false);
  const retryFocusStateRef = useRef<{ pending: boolean; tempTarget: HTMLElement | null }>({ pending: false, tempTarget: null });

  const create = table === undefined;
  const [baselineOverlay, setBaselineOverlay] = useState<BaselineOverlay | null>(null);

  // Drop the local overlay only once an authoritative post-apply structure refresh succeeds.
  useEffect(() => {
    if (!baselineOverlay) return;
    const versionAdvanced = structureVersion !== undefined
      ? structureVersion > baselineOverlay.baseVersion && !structureRefreshing && structureRefreshError === null
      : columns !== baselineOverlay.propColumnsRef;
    if (versionAdvanced) {
      setBaselineOverlay(null);
    }
  }, [baselineOverlay, structureVersion, structureRefreshing, structureRefreshError, columns]);

  const effectiveMetaList = useMemo(
    () => (baselineOverlay ? baselineOverlay.meta : (columnMeta ?? [])),
    [baselineOverlay, columnMeta],
  );
  const metaByName = useMemo(
    () => new Map(effectiveMetaList.map((item) => [item.name, item])),
    [effectiveMetaList],
  );
  const availableColumns = useMemo(() => {
    if (baselineOverlay) return baselineOverlay.columns;
    return columns?.length ? columns : effectiveMetaList.map((item) => item.name);
  }, [baselineOverlay, columns, effectiveMetaList]);
  const initialColumn = availableColumns[0] ?? "";

  const [name, setName] = useState(table ?? "");
  const [drafts, setDrafts] = useState<ColumnDraft[]>([blank()]);
  const [addDraft, setAddDraft] = useState<ColumnDraft>(blank);
  const [op, setOp] = useState<AlterSchemaOp>("add");
  const [column, setColumn] = useState(initialColumn);

  // Use Map/Set for all column-name-keyed caches so valid SQL column names like
  // "constructor", "toString", or "__proto__" never collide with Object.prototype.
  const [renameDrafts, setRenameDrafts] = useState<Map<string, string>>(() => new Map());
  const [typeDrafts, setTypeDrafts] = useState<Map<string, ColumnType | "">>(() => new Map());
  const [nullabilityDrafts, setNullabilityDrafts] = useState<Map<string, boolean>>(() => new Map());
  const [defaultDrafts, setDefaultDrafts] = useState<Map<string, DefaultDraft>>(() => new Map());

  const [preview, setPreview] = useState<{ sql: string; target: string; change: SchemaChange }>();
  const [copiedSql, setCopiedSql] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [touchedTable, setTouchedTable] = useState(false);
  const [touchedCols, setTouchedCols] = useState<Record<number, boolean>>({});
  const [touchedAdd, setTouchedAdd] = useState(false);
  const [touchedRename, setTouchedRename] = useState<Set<string>>(() => new Set());

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  // Keep selected column strictly synced to availableColumns whenever the list updates.
  useEffect(() => {
    if (create) return;
    if (!availableColumns.length) {
      if (column !== "") setColumn("");
      return;
    }
    if (!column || !availableColumns.includes(column)) {
      setColumn(availableColumns[0]);
    }
  }, [create, column, availableColumns]);

  // Restore focus to an interactive modal control when returning from Preview to Form after Apply.
  useLayoutEffect(() => {
    if (!preview && focusAfterApplyRef.current) {
      focusAfterApplyRef.current = false;
      (retryBtnRef.current ?? opSelectRef.current)?.focus({ preventScroll: true });
    }
  }, [preview, structureRefreshError]);

  const actions: [AlterSchemaOp, string][] = [["add", "Add column"], ["rename", "Rename column"], ["drop", "Drop column"]];
  if (kind === "postgres") actions.push(["type", "Change type"], ["nullability", "Change nullability"]);
  if (kind === "postgres" || kind === "mysql") actions.push(["default", "Change default"]);

  const effectiveColumn = availableColumns.includes(column) ? column : (availableColumns[0] ?? "");
  const selectedMeta = metaByName.get(effectiveColumn);
  const newName = renameDrafts.get(effectiveColumn) ?? "";
  const baselineType = selectedMeta?.exactDataType ?? "";
  const dataType: ColumnType | "" = typeDrafts.has(effectiveColumn)
    ? (typeDrafts.get(effectiveColumn) ?? "")
    : baselineType;
  const baselineNotNull = selectedMeta ? selectedMeta.notNull : false;
  const notNull: boolean = nullabilityDrafts.has(effectiveColumn)
    ? (nullabilityDrafts.get(effectiveColumn) ?? false)
    : baselineNotNull;
  const defaultDraft: DefaultDraft = defaultDrafts.get(effectiveColumn) ?? DEFAULT_KEEP;

  const refreshBlocked = !create && (Boolean(structureRefreshing) || structureRefreshError !== null);
  const staleUnrefreshed = !create && !baselineOverlay && refreshBlocked;

  const handleRetryStructureRefresh = () => {
    if (!onRetryStructureRefresh) return;
    retryFocusStateRef.current = { pending: true, tempTarget: null };
    onRetryStructureRefresh();
  };

  // Keep focus inside the modal when activating Retry removes the Retry button,
  // and move focus to an interactive form control once refresh settles.
  useLayoutEffect(() => {
    const state = retryFocusStateRef.current;
    if (!state.pending) return;
    const active = document.activeElement;
    const focusLost = !active || active === document.body || active === document.documentElement || !active.isConnected;
    const focusOnTemp = state.tempTarget !== null && active === state.tempTarget;

    if (structureRefreshing) {
      if (focusLost) {
        const enabledTarget = preview
          ? backBtnRef.current
          : (!staleUnrefreshed ? opSelectRef.current : null);
        const modalClose = anchorRef.current?.closest(".modal")?.querySelector<HTMLElement>(".modal-head button:not(:disabled)") ?? null;
        const fallback = enabledTarget ?? modalClose;
        if (fallback) {
          fallback.focus({ preventScroll: true });
          state.tempTarget = enabledTarget ? null : fallback;
        }
      }
      return;
    }

    retryFocusStateRef.current = { pending: false, tempTarget: null };
    if (focusLost || focusOnTemp) {
      if (structureRefreshError !== null) {
        (retryBtnRef.current ?? (preview ? backBtnRef.current : (!staleUnrefreshed ? opSelectRef.current : null)))?.focus({ preventScroll: true });
      } else {
        (preview ? backBtnRef.current : opSelectRef.current)?.focus({ preventScroll: true });
      }
    }
  }, [structureRefreshing, structureRefreshError, preview, staleUnrefreshed]);

  const activeDrafts = create ? drafts : [addDraft];
  const validation = useMemo(
    () => validateSchemaForm({
      create,
      kind,
      tableName: name,
      op,
      drafts: activeDrafts,
      existingColumns: availableColumns,
      selectedColumn: effectiveColumn,
      newName,
      selectedMeta,
      selectedType: dataType,
      selectedNotNull: notNull,
      defaultMode: defaultDraft.mode,
    }),
    [create, kind, name, op, activeDrafts, availableColumns, effectiveColumn, newName, selectedMeta, dataType, notNull, defaultDraft.mode],
  );

  const anyCreateInteraction = touchedTable || Object.keys(touchedCols).length > 0 || name.trim().length > 0 || drafts.length > 1 || drafts.some(isDraftModified);
  const visibleTableError = (submitted || touchedTable || (create && drafts.some((d) => d.name.trim().length > 0)))
    ? validation.tableError
    : undefined;
  const visibleRenameError = (submitted || touchedRename.has(effectiveColumn) || newName.trim().length > 0)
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

  // Aggregate dirty state across ALL operations and ALL columns using effective migrated baselines.
  const isDirty = useMemo(() => {
    if (preview) return true;
    if (create) return name.trim() !== "" || drafts.length > 1 || drafts.some(isDraftModified);
    return hasAlterDrafts(addDraft, renameDrafts, typeDrafts, nullabilityDrafts, defaultDrafts, metaByName);
  }, [preview, create, name, drafts, addDraft, renameDrafts, typeDrafts, nullabilityDrafts, defaultDrafts, metaByName]);

  const draftChange = (): SchemaChange => {
    if (create) return { op: "create", columns: drafts.map((d) => ({ ...d, name: d.name.trim() })) };
    switch (op) {
      case "add": return { op, column: { ...addDraft, name: addDraft.name.trim() } };
      case "rename": return { op, column: effectiveColumn, newName: newName.trim() };
      case "drop": return { op, column: effectiveColumn };
      case "type": return { op, column: effectiveColumn, dataType: dataType as ColumnType };
      case "nullability": return { op, column: effectiveColumn, notNull };
      case "default": return { op, column: effectiveColumn, value: defaultDraft.mode === "set" ? defaultDraft.value : null };
    }
  };

  const showPreview = async () => {
    if (refreshBlocked) return;
    if (!validation.valid) {
      setSubmitted(true);
      return;
    }
    const change = draftChange();
    const target = name.trim();
    setBusy(true);
    setError("");
    setNotice("");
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
      toast("error", t("Copy failed. Try again."));
    }
  };

  const apply = async () => {
    if (!preview || busy || refreshBlocked) return;
    setBusy(true);
    onBusy(true);
    setError("");
    try {
      const applied = preview.change;
      const destructive = applied.op === "drop";
      const confirmed = destructive || protection === "confirm";
      if (confirmed) {
        const summary = applied.op === "drop"
          ? tf("Drop {column} and its data from {table}?", { column: applied.column, table: `${schema}.${preview.target}` })
          : t(applied.op === "create" ? "New table" : actions.find(([key]) => key === applied.op)?.[1] ?? "Edit structure");
        if (!(await confirmSqlWrite(ask, {
          connectionName, env, object: `${schema}.${preview.target}`, summary, sql: preview.sql,
          title: t("Confirm schema change"), action: t(destructive ? "Drop column" : "Apply"), destructive,
        }))) return;
      }
      await api.applySchema(sessionId, schema, preview.target, applied, confirmed);

      if (applied.op === "create") {
        onApplied(preview.target);
        return;
      }

      // Immediately update the effective column list & metadata baseline so slow/failed
      // post-apply sql_structure refreshes never desync select options or dirty detection.
      const nextBaseline = buildNextBaseline(availableColumns, effectiveMetaList, applied);
      const nextMetaMap = new Map(nextBaseline.meta.map((item) => [item.name, item]));

      const nextAddDraft = applied.op === "add" ? blank() : addDraft;
      const nextRenameDrafts = new Map(renameDrafts);
      const nextTypeDrafts = new Map(typeDrafts);
      const nextNullabilityDrafts = new Map(nullabilityDrafts);
      const nextDefaultDrafts = new Map(defaultDrafts);
      const nextTouchedRename = new Set(touchedRename);

      if (applied.op === "rename") {
        nextRenameDrafts.delete(applied.column);
        nextTouchedRename.delete(applied.column);
        if (nextTypeDrafts.has(applied.column)) {
          nextTypeDrafts.set(applied.newName, nextTypeDrafts.get(applied.column)!);
          nextTypeDrafts.delete(applied.column);
        }
        if (nextNullabilityDrafts.has(applied.column)) {
          nextNullabilityDrafts.set(applied.newName, nextNullabilityDrafts.get(applied.column)!);
          nextNullabilityDrafts.delete(applied.column);
        }
        if (nextDefaultDrafts.has(applied.column)) {
          nextDefaultDrafts.set(applied.newName, nextDefaultDrafts.get(applied.column)!);
          nextDefaultDrafts.delete(applied.column);
        }
      } else if (applied.op === "drop") {
        nextRenameDrafts.delete(applied.column);
        nextTypeDrafts.delete(applied.column);
        nextNullabilityDrafts.delete(applied.column);
        nextDefaultDrafts.delete(applied.column);
        nextTouchedRename.delete(applied.column);
      } else if (applied.op === "type") {
        nextTypeDrafts.delete(applied.column);
      } else if (applied.op === "nullability") {
        nextNullabilityDrafts.delete(applied.column);
      } else if (applied.op === "default") {
        nextDefaultDrafts.delete(applied.column);
      }

      const stillDirty = hasAlterDrafts(
        nextAddDraft,
        nextRenameDrafts,
        nextTypeDrafts,
        nextNullabilityDrafts,
        nextDefaultDrafts,
        nextMetaMap,
      );

      if (!stillDirty) {
        onApplied(preview.target);
        return;
      }

      setBaselineOverlay({
        columns: nextBaseline.columns,
        meta: nextBaseline.meta,
        baseVersion: structureVersion ?? 0,
        propColumnsRef: columns,
      });
      setAddDraft(nextAddDraft);
      if (applied.op === "add") setTouchedAdd(false);
      setRenameDrafts(nextRenameDrafts);
      setTypeDrafts(nextTypeDrafts);
      setNullabilityDrafts(nextNullabilityDrafts);
      setDefaultDrafts(nextDefaultDrafts);
      setTouchedRename(nextTouchedRename);
      if (applied.op === "rename" && effectiveColumn === applied.column) {
        setColumn(applied.newName);
      } else if (applied.op === "drop" && effectiveColumn === applied.column) {
        setColumn(nextBaseline.columns[0] ?? "");
      }
      focusAfterApplyRef.current = true;
      setPreview(undefined);
      setSubmitted(false);
      setNotice(t("Applied change. Remaining unsaved drafts were kept."));
      onApplied(preview.target, { keepOpen: true });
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
    <button type="button" ref={backBtnRef} disabled={busy} onClick={() => setPreview(undefined)}>
      <ArrowLeft size={14} aria-hidden="true" />{t("Back")}
    </button>
    <button type="button" disabled={busy} onClick={() => void copySql()}>
      {copiedSql ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      {t(copiedSql ? "Copied" : "Copy SQL")}
    </button>
    <span className="spacer" />
    <button type="button" className={preview.change.op === "drop" ? "danger" : "primary"} disabled={busy || refreshBlocked} onClick={() => void apply()}>
      {preview.change.op === "drop" ? <Trash2 size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
      {t(busy ? "Applying…" : "Apply")}
    </button>
  </> : <>
    <span className="spacer" />
    <button type="submit" form={formId} className="primary" disabled={busy || refreshBlocked || !validation.valid}>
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
    <p ref={anchorRef} className="sql-dialog-target" data-production={env === "production"}>{env === "production" && <span>{t("PROD")} · </span>}
      {connectionName} / {schema}{preview || table ? `.${preview?.target ?? table}` : ""}
    </p>
    {notice && <div className="status ok" role="status">{notice}</div>}
    {!create && structureRefreshing && (
      <div className="status" role="status">
        <span className="loading-spinner" aria-hidden="true" /> {t("Refreshing structure…")}
      </div>
    )}
    {!create && !structureRefreshing && structureRefreshError !== null && (
      <div className="status bad" role="alert">
        <div>{t("Unable to refresh table structure. Retry before previewing or applying more changes.")}</div>
        {structureRefreshError && <div>{structureRefreshError}</div>}
        {onRetryStructureRefresh && (
          <div className="actions">
            <button type="button" ref={retryBtnRef} disabled={busy} onClick={handleRetryStructureRefresh}>
              <RefreshCw size={14} aria-hidden="true" />{t("Retry")}
            </button>
          </div>
        )}
      </div>
    )}
    {error && <pre className="error" role="alert">{error}</pre>}
    {preview ? (
      <pre className="sql-preview">{preview.sql};</pre>
    ) : (
      <form id={formId} noValidate onSubmit={(e) => { e.preventDefault(); if (!busy && !refreshBlocked) void showPreview(); }}>
        <fieldset disabled={busy || staleUnrefreshed}>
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
                ref={opSelectRef}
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
              set={(next) => { setNotice(""); setAddDraft(next); }}
            />
          ) : (
            <div className="schema-column schema-alter-panel">
              <div className="schema-alter-row">
                <select
                  aria-label={t("Column")}
                  value={effectiveColumn}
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
                      onBlur={() => setTouchedRename((prev) => {
                        const next = new Set(prev);
                        next.add(effectiveColumn);
                        return next;
                      })}
                      onChange={(e) => {
                        setNotice("");
                        const val = e.target.value;
                        setRenameDrafts((prev) => {
                          const next = new Map(prev);
                          next.set(effectiveColumn, val);
                          return next;
                        });
                      }}
                    />
                    {visibleRenameError && <span className="field-error" id={renameErrId} role="alert">{t(visibleRenameError)}</span>}
                  </div>
                )}
                {op === "type" && (
                  <TypePicker
                    value={dataType}
                    keepLabel={keepTypeLabel}
                    onChange={(nextType) => {
                      setNotice("");
                      setTypeDrafts((prev) => {
                        const next = new Map(prev);
                        next.set(effectiveColumn, nextType);
                        return next;
                      });
                    }}
                  />
                )}
                {op === "nullability" && (
                  <label className="row">
                    <input
                      type="checkbox"
                      checked={notNull}
                      onChange={(e) => {
                        setNotice("");
                        const checked = e.target.checked;
                        setNullabilityDrafts((prev) => {
                          const next = new Map(prev);
                          next.set(effectiveColumn, checked);
                          return next;
                        });
                      }}
                    /> NOT NULL
                  </label>
                )}
                {op === "default" && (
                  <div className="schema-alter-default">
                    <select
                      aria-label={t("Change default")}
                      value={defaultDraft.mode}
                      onChange={(e) => {
                        setNotice("");
                        const mode = e.target.value as AlterDefaultMode;
                        setDefaultDrafts((prev) => {
                          const next = new Map(prev);
                          const existingVal = prev.get(effectiveColumn)?.value ?? "";
                          next.set(effectiveColumn, { mode, value: mode === "set" ? existingVal : "" });
                          return next;
                        });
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
                        onChange={(e) => {
                          setNotice("");
                          const val = e.target.value;
                          setDefaultDrafts((prev) => {
                            const next = new Map(prev);
                            next.set(effectiveColumn, { mode: "set", value: val });
                            return next;
                          });
                        }}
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
