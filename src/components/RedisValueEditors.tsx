import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowDown, ArrowUp, Braces, Plus, Trash2, WrapText } from "lucide-react";
import { t, tf } from "../i18n";
import { isImeKey } from "../layers";
import {
  formatJsonText,
  isMultilineCell,
  MAX_CREATE_ITEMS,
  MAX_EDITABLE_BYTES,
  nextRedisDraftRowId,
  utf8ByteLength,
  type RedisHashDraftRow,
  type RedisHashValidation,
  type RedisListDraftRow,
  type RedisListValidation,
  type RedisSetDraftRow,
  type RedisSetValidation,
  type RedisZsetDraftRow,
  type RedisZsetValidation,
  type SafeLineEndingStyle,
} from "../redisEditHelpers";

function CellInput({
  value,
  lineEnding,
  disabled,
  readOnly,
  placeholder,
  ariaLabel,
  ariaInvalid,
  onChange,
  onSubmitShortcut,
}: {
  value: string;
  lineEnding?: SafeLineEndingStyle;
  disabled: boolean;
  readOnly?: boolean;
  placeholder: string;
  ariaLabel: string;
  ariaInvalid?: boolean;
  onChange: (next: string) => void;
  onSubmitShortcut?: () => void;
}) {
  if (isMultilineCell(value) || lineEnding === "crlf") {
    return (
      <textarea
        rows={1}
        className="redis-collection-input redis-cell-textarea"
        value={value}
        disabled={disabled}
        readOnly={readOnly}
        spellCheck={false}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid ? "true" : undefined}
        data-multiline="true"
        data-line-ending={lineEnding ?? "lf"}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => handleSaveShortcut(e, onSubmitShortcut)}
      />
    );
  }
  return (
    <input
      className="redis-collection-input"
      value={value}
      disabled={disabled}
      readOnly={readOnly}
      spellCheck={false}
      placeholder={placeholder}
      aria-label={ariaLabel}
      aria-invalid={ariaInvalid ? "true" : undefined}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => handleSaveShortcut(e, onSubmitShortcut)}
    />
  );
}

function handleSaveShortcut(
  e: ReactKeyboardEvent<HTMLElement>,
  onSubmitShortcut?: () => void,
) {
  if (!onSubmitShortcut || isImeKey(e.nativeEvent)) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    if (!e.repeat) onSubmitShortcut();
  }
}

export function RedisStringValueEditor({
  value,
  disabled,
  ariaLabel,
  onChange,
  onSubmitShortcut,
}: {
  value: string;
  disabled: boolean;
  ariaLabel: string;
  onChange: (next: string) => void;
  onSubmitShortcut?: () => void;
}) {
  const [wrap, setWrap] = useState(true);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const byteLength = utf8ByteLength(value);
  const isOverLimit = byteLength > MAX_EDITABLE_BYTES;

  const handleFormatJson = () => {
    const res = formatJsonText(value);
    if (res.ok) {
      onChange(res.text);
      setJsonError(null);
    } else {
      setJsonError(t("Invalid JSON syntax."));
    }
  };

  return (
    <div className="redis-collection-editor" data-value-editor="string">
      <div className="redis-edit-editor-bar">
        <span className={`redis-edit-bytes${isOverLimit ? " is-over" : ""}`} data-byte-count={byteLength}>
          {tf("{count} bytes", { count: byteLength })}
        </span>
        <div className="redis-edit-mini-tools">
          <button
            type="button"
            aria-pressed={wrap}
            onClick={() => setWrap((w) => !w)}
            title={wrap ? t("Wrap") : t("No wrap")}
          >
            <WrapText size={13} aria-hidden="true" />
            <span>{t("Wrap")}</span>
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={handleFormatJson}
            title={t("Format JSON")}
          >
            <Braces size={13} aria-hidden="true" />
            <span>{t("Format JSON")}</span>
          </button>
        </div>
      </div>
      <textarea
        className={`redis-edit-textarea${wrap ? "" : " is-nowrap"}`}
        value={value}
        disabled={disabled}
        spellCheck={false}
        aria-label={ariaLabel}
        aria-invalid={isOverLimit || jsonError !== null ? "true" : undefined}
        onChange={(e) => {
          onChange(e.target.value);
          if (jsonError) setJsonError(null);
        }}
        onKeyDown={(e) => handleSaveShortcut(e, onSubmitShortcut)}
      />
      {isOverLimit && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Value exceeds 1 MiB limit ({count} bytes).", { count: byteLength })}
        </p>
      )}
      {jsonError && !isOverLimit && (
        <p className="redis-edit-inline-err" role="alert">
          {jsonError}
        </p>
      )}
    </div>
  );
}

export function RedisHashValueEditor({
  rows,
  validation,
  disabled,
  showErrors,
  onChange,
  onSubmitShortcut,
}: {
  rows: RedisHashDraftRow[];
  validation: RedisHashValidation;
  disabled: boolean;
  showErrors: boolean;
  onChange: (next: RedisHashDraftRow[]) => void;
  onSubmitShortcut?: () => void;
}) {
  const isOverLimit = validation.formError === "too_large";

  return (
    <div className="redis-collection-editor" data-value-editor="hash">
      <div className="redis-collection-scroll">
        <table className="redis-collection-table">
          <thead>
            <tr>
              <th>{t("Field")}</th>
              <th>{t("Value")}</th>
              <th className="is-actions" aria-label={t("Remove row")} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => {
              const isEmptyField = showErrors && validation.emptyFieldIds.has(row.id);
              const isDupField = validation.duplicateFieldIds.has(row.id);
              const fieldInvalid = isEmptyField || isDupField;
              const fieldErr = isDupField
                ? t("Duplicate field name.")
                : isEmptyField
                  ? t("Field cannot be empty.")
                  : null;
              return (
                <tr key={row.id} data-hash-row={idx}>
                  <td>
                    <CellInput
                      value={row.field}
                      lineEnding={row.fieldLineEnding}
                      disabled={disabled}
                      placeholder={t("Field")}
                      ariaLabel={`${t("Field")} ${idx + 1}`}
                      ariaInvalid={fieldInvalid}
                      onChange={(next) =>
                        onChange(rows.map((r) => (r.id === row.id ? { ...r, field: next } : r)))
                      }
                      onSubmitShortcut={onSubmitShortcut}
                    />
                    {fieldErr && (
                      <p className="redis-edit-inline-err" role="alert">
                        {fieldErr}
                      </p>
                    )}
                  </td>
                  <td>
                    <CellInput
                      value={row.value}
                      lineEnding={row.valueLineEnding}
                      disabled={disabled}
                      placeholder={t("Value")}
                      ariaLabel={`${t("Value")} ${idx + 1}`}
                      onChange={(next) =>
                        onChange(rows.map((r) => (r.id === row.id ? { ...r, value: next } : r)))
                      }
                      onSubmitShortcut={onSubmitShortcut}
                    />
                  </td>
                  <td>
                    <div className="redis-collection-row-actions">
                      <button
                        type="button"
                        className="redis-collection-icon-btn"
                        disabled={disabled || rows.length <= 1}
                        title={t("Remove row")}
                        aria-label={t("Remove row")}
                        onClick={() => onChange(rows.filter((r) => r.id !== row.id))}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="redis-collection-footer">
        <button
          type="button"
          className="redis-collection-add-btn"
          disabled={disabled}
          onClick={() => onChange([...rows, { id: nextRedisDraftRowId("h"), field: "", value: "" }])}
        >
          <Plus size={14} aria-hidden="true" />
          <span>{t("Add field")}</span>
        </button>
        <span className={`redis-edit-bytes${isOverLimit ? " is-over" : ""}`} data-byte-count={validation.totalBytes}>
          {tf("{count} bytes", { count: validation.totalBytes })}
        </span>
      </div>
      {validation.formError === "empty_collection" && (
        <p className="redis-edit-inline-err" role="alert">
          {t("At least one field is required.")}
        </p>
      )}
      {validation.formError === "too_many_items" && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Too many items (maximum {max}).", { max: MAX_CREATE_ITEMS })}
        </p>
      )}
      {isOverLimit && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Value exceeds 1 MiB limit ({count} bytes).", { count: validation.totalBytes })}
        </p>
      )}
    </div>
  );
}

export function RedisListValueEditor({
  rows,
  validation,
  disabled,
  onChange,
  onSubmitShortcut,
}: {
  rows: RedisListDraftRow[];
  validation: RedisListValidation;
  disabled: boolean;
  onChange: (next: RedisListDraftRow[]) => void;
  onSubmitShortcut?: () => void;
}) {
  const isOverLimit = validation.formError === "too_large";

  const moveRow = (from: number, to: number) => {
    if (to < 0 || to >= rows.length || from === to) return;
    const next = rows.slice();
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    onChange(next);
  };

  return (
    <div className="redis-collection-editor" data-value-editor="list">
      <div className="redis-collection-scroll">
        <table className="redis-collection-table">
          <thead>
            <tr>
              <th className="is-index">#</th>
              <th>{t("Value")}</th>
              <th className="is-list-actions" aria-label={t("Remove row")} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => (
              <tr key={row.id} data-list-row={idx}>
                <td className="is-index">{idx}</td>
                <td>
                  <CellInput
                    value={row.value}
                    lineEnding={row.valueLineEnding}
                    disabled={disabled}
                    placeholder={t("Value")}
                    ariaLabel={`${t("Value")} ${idx}`}
                    onChange={(next) =>
                      onChange(rows.map((r) => (r.id === row.id ? { ...r, value: next } : r)))
                    }
                    onSubmitShortcut={onSubmitShortcut}
                  />
                </td>
                <td>
                  <div className="redis-collection-row-actions">
                    <button
                      type="button"
                      className="redis-collection-icon-btn"
                      disabled={disabled || idx === 0}
                      title={t("Move up")}
                      aria-label={t("Move up")}
                      onClick={() => moveRow(idx, idx - 1)}
                    >
                      <ArrowUp size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="redis-collection-icon-btn"
                      disabled={disabled || idx === rows.length - 1}
                      title={t("Move down")}
                      aria-label={t("Move down")}
                      onClick={() => moveRow(idx, idx + 1)}
                    >
                      <ArrowDown size={13} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="redis-collection-icon-btn"
                      disabled={disabled || rows.length <= 1}
                      title={t("Remove row")}
                      aria-label={t("Remove row")}
                      onClick={() => onChange(rows.filter((r) => r.id !== row.id))}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="redis-collection-footer">
        <button
          type="button"
          className="redis-collection-add-btn"
          disabled={disabled}
          onClick={() => onChange([...rows, { id: nextRedisDraftRowId("l"), value: "" }])}
        >
          <Plus size={14} aria-hidden="true" />
          <span>{t("Add item")}</span>
        </button>
        <span className={`redis-edit-bytes${isOverLimit ? " is-over" : ""}`} data-byte-count={validation.totalBytes}>
          {tf("{count} bytes", { count: validation.totalBytes })}
        </span>
      </div>
      {validation.formError === "empty_collection" && (
        <p className="redis-edit-inline-err" role="alert">
          {t("At least one item is required.")}
        </p>
      )}
      {validation.formError === "too_many_items" && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Too many items (maximum {max}).", { max: MAX_CREATE_ITEMS })}
        </p>
      )}
      {isOverLimit && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Value exceeds 1 MiB limit ({count} bytes).", { count: validation.totalBytes })}
        </p>
      )}
    </div>
  );
}

export function RedisSetValueEditor({
  rows,
  validation,
  disabled,
  onChange,
  onSubmitShortcut,
}: {
  rows: RedisSetDraftRow[];
  validation: RedisSetValidation;
  disabled: boolean;
  onChange: (next: RedisSetDraftRow[]) => void;
  onSubmitShortcut?: () => void;
}) {
  const isOverLimit = validation.formError === "too_large";

  return (
    <div className="redis-collection-editor" data-value-editor="set">
      <div className="redis-collection-scroll">
        <table className="redis-collection-table">
          <thead>
            <tr>
              <th>{t("Member")}</th>
              <th className="is-actions" aria-label={t("Remove row")} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => {
              const isDup = validation.duplicateMemberIds.has(row.id);
              return (
                <tr key={row.id} data-set-row={idx}>
                  <td>
                    <CellInput
                      value={row.member}
                      lineEnding={row.memberLineEnding}
                      disabled={disabled}
                      placeholder={t("Member")}
                      ariaLabel={`${t("Member")} ${idx + 1}`}
                      ariaInvalid={isDup}
                      onChange={(next) =>
                        onChange(rows.map((r) => (r.id === row.id ? { ...r, member: next } : r)))
                      }
                      onSubmitShortcut={onSubmitShortcut}
                    />
                    {isDup && (
                      <p className="redis-edit-inline-err" role="alert">
                        {t("Duplicate member.")}
                      </p>
                    )}
                  </td>
                  <td>
                    <div className="redis-collection-row-actions">
                      <button
                        type="button"
                        className="redis-collection-icon-btn"
                        disabled={disabled || rows.length <= 1}
                        title={t("Remove row")}
                        aria-label={t("Remove row")}
                        onClick={() => onChange(rows.filter((r) => r.id !== row.id))}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="redis-collection-footer">
        <button
          type="button"
          className="redis-collection-add-btn"
          disabled={disabled}
          onClick={() => onChange([...rows, { id: nextRedisDraftRowId("s"), member: "" }])}
        >
          <Plus size={14} aria-hidden="true" />
          <span>{t("Add member")}</span>
        </button>
        <span className={`redis-edit-bytes${isOverLimit ? " is-over" : ""}`} data-byte-count={validation.totalBytes}>
          {tf("{count} bytes", { count: validation.totalBytes })}
        </span>
      </div>
      {validation.formError === "empty_collection" && (
        <p className="redis-edit-inline-err" role="alert">
          {t("At least one member is required.")}
        </p>
      )}
      {validation.formError === "too_many_items" && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Too many items (maximum {max}).", { max: MAX_CREATE_ITEMS })}
        </p>
      )}
      {isOverLimit && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Value exceeds 1 MiB limit ({count} bytes).", { count: validation.totalBytes })}
        </p>
      )}
    </div>
  );
}

export function RedisZsetValueEditor({
  rows,
  validation,
  disabled,
  onChange,
  onSubmitShortcut,
}: {
  rows: RedisZsetDraftRow[];
  validation: RedisZsetValidation;
  disabled: boolean;
  onChange: (next: RedisZsetDraftRow[]) => void;
  onSubmitShortcut?: () => void;
}) {
  const isOverLimit = validation.formError === "too_large";

  return (
    <div className="redis-collection-editor" data-value-editor="zset">
      <div className="redis-collection-scroll">
        <table className="redis-collection-table">
          <thead>
            <tr>
              <th>{t("Member")}</th>
              <th className="is-score">{t("Score")}</th>
              <th className="is-actions" aria-label={t("Remove row")} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => {
              const isDup = validation.duplicateMemberIds.has(row.id);
              const scoreErr = validation.scoreErrors.get(row.id);
              return (
                <tr key={row.id} data-zset-row={idx}>
                  <td>
                    <CellInput
                      value={row.member}
                      lineEnding={row.memberLineEnding}
                      disabled={disabled}
                      placeholder={t("Member")}
                      ariaLabel={`${t("Member")} ${idx + 1}`}
                      ariaInvalid={isDup}
                      onChange={(next) =>
                        onChange(rows.map((r) => (r.id === row.id ? { ...r, member: next } : r)))
                      }
                      onSubmitShortcut={onSubmitShortcut}
                    />
                    {isDup && (
                      <p className="redis-edit-inline-err" role="alert">
                        {t("Duplicate member.")}
                      </p>
                    )}
                  </td>
                  <td>
                    <input
                      className="redis-collection-input is-score"
                      inputMode="decimal"
                      value={row.score}
                      disabled={disabled}
                      spellCheck={false}
                      placeholder="0"
                      aria-label={`${t("Score")} ${idx + 1}`}
                      aria-invalid={scoreErr ? "true" : undefined}
                      onChange={(e) =>
                        onChange(rows.map((r) => (r.id === row.id ? { ...r, score: e.target.value } : r)))
                      }
                      onKeyDown={(e) => handleSaveShortcut(e, onSubmitShortcut)}
                    />
                    {scoreErr && (
                      <p className="redis-edit-inline-err" role="alert">
                        {scoreErr === "empty" ? t("Score is required.") : t("Score must be a finite number.")}
                      </p>
                    )}
                  </td>
                  <td>
                    <div className="redis-collection-row-actions">
                      <button
                        type="button"
                        className="redis-collection-icon-btn"
                        disabled={disabled || rows.length <= 1}
                        title={t("Remove row")}
                        aria-label={t("Remove row")}
                        onClick={() => onChange(rows.filter((r) => r.id !== row.id))}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="redis-collection-footer">
        <button
          type="button"
          className="redis-collection-add-btn"
          disabled={disabled}
          onClick={() => onChange([...rows, { id: nextRedisDraftRowId("z"), member: "", score: "0" }])}
        >
          <Plus size={14} aria-hidden="true" />
          <span>{t("Add member")}</span>
        </button>
        <span className={`redis-edit-bytes${isOverLimit ? " is-over" : ""}`} data-byte-count={validation.totalBytes}>
          {tf("{count} bytes", { count: validation.totalBytes })}
        </span>
      </div>
      {validation.formError === "empty_collection" && (
        <p className="redis-edit-inline-err" role="alert">
          {t("At least one member is required.")}
        </p>
      )}
      {validation.formError === "too_many_items" && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Too many items (maximum {max}).", { max: MAX_CREATE_ITEMS })}
        </p>
      )}
      {isOverLimit && (
        <p className="redis-edit-inline-err" role="alert">
          {tf("Value exceeds 1 MiB limit ({count} bytes).", { count: validation.totalBytes })}
        </p>
      )}
    </div>
  );
}
