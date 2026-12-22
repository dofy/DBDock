import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { AlertTriangle } from "lucide-react";
import { api, type RedisCreateKeyResult, type RedisCreateKeyType } from "../api";
import { t, tf } from "../i18n";
import { isImeKey } from "../layers";
import {
  createEmptyRedisDrafts,
  encodeUtf8Base64,
  formatTtlBreakdown,
  formatWriteTarget,
  isRedisCreateDraftDirty,
  MAX_TTL_SECONDS,
  parseRedisEditError,
  REDIS_CREATE_KEY_TYPES,
  REDIS_CREATE_TTL_PRESETS,
  validateRedisCreateKeyDraft,
  type RedisCreateDrafts,
} from "../redisEditHelpers";
import { useFeedbackDialog } from "./FeedbackDialog";
import { EnvBadge } from "./Home";
import { Modal } from "./Modal";
import type { RedisDbGuard } from "./RedisEditModals";
import {
  RedisHashValueEditor,
  RedisListValueEditor,
  RedisSetValueEditor,
  RedisStringValueEditor,
  RedisZsetValueEditor,
} from "./RedisValueEditors";

function isDbStillValid(guard: RedisDbGuard, expectedDb: number, expectedGen: number): boolean {
  return !guard.dbUnknown && !guard.switchingDb && guard.gen === expectedGen && guard.db === expectedDb;
}

export function RedisCreateKeyModal({
  sid,
  db,
  gen,
  connectionName,
  isProduction,
  getDbGuard,
  onCreated,
  onClose,
}: {
  sid: string;
  db: number;
  gen: number;
  connectionName?: string;
  isProduction: boolean;
  getDbGuard: () => RedisDbGuard;
  onCreated: (result: RedisCreateKeyResult, gen: number) => void;
  onClose: () => void;
}) {
  const { ask } = useFeedbackDialog();
  const [keyName, setKeyName] = useState("");
  const [keyTouched, setKeyTouched] = useState(false);
  const [activeType, setActiveType] = useState<RedisCreateKeyType>("string");
  const [drafts, setDrafts] = useState<RedisCreateDrafts>(() => createEmptyRedisDrafts());
  const [ttlMode, setTtlMode] = useState<"none" | "set">("none");
  const [ttlSeconds, setTtlSeconds] = useState("60");
  const [saving, setSaving] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const ttlInputRef = useRef<HTMLInputElement>(null);
  const typeBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    mountedRef.current = true;
    requestAnimationFrame(() => {
      if (!mountedRef.current) return;
      keyInputRef.current?.focus({ preventScroll: true });
    });
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const validation = useMemo(
    () =>
      validateRedisCreateKeyDraft({
        keyName,
        activeType,
        drafts,
        ttlMode,
        ttlSeconds,
      }),
    [keyName, activeType, drafts, ttlMode, ttlSeconds],
  );

  const isDirty = useMemo(
    () => isRedisCreateDraftDirty({ keyName, ttlMode, ttlSeconds: ttlMode === "set" ? ttlSeconds : "", drafts }),
    [keyName, ttlMode, ttlSeconds, drafts],
  );

  const showKeyError =
    validation.keyError !== null && (keyTouched || submitAttempted);
  const keyErrorText =
    validation.keyError === "empty"
      ? t("Key name cannot be empty.")
      : validation.keyError === "too_large"
        ? t("Key name exceeds 1 MiB limit.")
        : null;

  const ttlErrorText = useMemo(() => {
    if (ttlMode !== "set" || validation.ttlError === null) return null;
    if (validation.ttlError === "empty" && !submitAttempted) return null;
    switch (validation.ttlError) {
      case "empty":
      case "not_integer":
        return t("Enter a whole number of seconds.");
      case "not_positive":
        return t("TTL must be a positive integer.");
      case "too_large":
        return tf("TTL exceeds the maximum supported value ({max}s).", { max: MAX_TTL_SECONDS });
    }
  }, [ttlMode, validation.ttlError, submitAttempted]);

  const handleTypeKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const count = REDIS_CREATE_KEY_TYPES.length;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (index + 1) % count;
    else if (e.key === "ArrowLeft") nextIdx = (index - 1 + count) % count;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = count - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    setActiveType(REDIS_CREATE_KEY_TYPES[nextIdx]);
    typeBtnRefs.current[nextIdx]?.focus({ preventScroll: true });
  };

  const submitCreate = useCallback(async () => {
    if (saving) return;
    setSubmitAttempted(true);
    if (!validation.ok) return;
    if (!isDbStillValid(getDbGuard(), db, gen)) {
      setErrorMsg(t("Database changed while creating. Review the target database and reopen this dialog."));
      return;
    }

    const lockedKey = keyName;
    const lockedKeyId = encodeUtf8Base64(lockedKey);
    const lockedValue = validation.value;
    const lockedTtlMs = validation.ttlMs;
    const lockedTtlSeconds = validation.ttlSeconds;

    if (isProduction) {
      let detail: string;
      switch (lockedValue.kind) {
        case "string":
          detail = tf("{count} bytes", { count: validation.byteCount });
          break;
        case "hash":
          detail = tf("{count} fields", { count: lockedValue.entries.length });
          break;
        case "list":
          detail = tf("{count} items", { count: lockedValue.items.length });
          break;
        case "set":
          detail = tf("{count} members", { count: lockedValue.members.length });
          break;
        case "zset":
          detail = tf("{count} members", { count: lockedValue.entries.length });
          break;
      }
      const ttlText =
        lockedTtlSeconds !== null
          ? tf("TTL {seconds}s (= {breakdown})", {
              seconds: lockedTtlSeconds,
              breakdown: formatTtlBreakdown(lockedTtlSeconds),
            })
          : t("No expiration");
      const accepted = await ask(
        tf("Create {type} key ({detail}). {ttl}", {
          type: lockedValue.kind,
          detail,
          ttl: ttlText,
        }),
        {
          title: tf("Production · {action}", { action: t("Create key") }),
          kind: "danger",
          okLabel: t("Create key"),
          target: formatWriteTarget(connectionName, db, lockedKey, lockedKeyId, true),
          production: true,
        },
      );
      if (!accepted || !mountedRef.current) return;
    }

    if (!isDbStillValid(getDbGuard(), db, gen)) {
      setErrorMsg(t("Database changed while creating. Review the target database and reopen this dialog."));
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      let confirmNonce: string | undefined;
      if (isProduction) {
        const intent = await api.redisWriteIntent(sid, db, lockedKeyId, "create_key");
        if (!mountedRef.current) return;
        confirmNonce = intent.nonce;
      }
      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while creating. Review the target database and reopen this dialog."));
        return;
      }
      const res = await api.redisCreateKey({
        sid,
        db,
        key: lockedKey,
        value: lockedValue,
        ttlMs: lockedTtlMs,
        confirmNonce,
      });
      if (!mountedRef.current) return;
      onCreated(res, gen);
    } catch (e) {
      if (!mountedRef.current) return;
      const parsed = parseRedisEditError(e);
      if (parsed.kind === "already_exists") {
        setErrorMsg(t("Key already exists. Your draft is preserved below."));
      } else {
        setErrorMsg(parsed.message);
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [saving, validation, getDbGuard, db, gen, keyName, isProduction, ask, connectionName, sid, onCreated]);

  const title = (
    <>
      <span>{t("New key")}</span>
      <span className="redis-db-pill">db{db}</span>
      {isProduction && <EnvBadge env="production" />}
    </>
  );

  const footer = (dismiss: () => void) => (
    <>
      <div className="redis-edit-footer-left" />
      <div className="redis-edit-footer-right">
        <button type="button" disabled={saving} onClick={dismiss}>
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={saving || !validation.ok}
          onClick={() => void submitCreate()}
        >
          {saving ? t("Creating…") : t("Create key")}
        </button>
      </div>
    </>
  );

  const submitShortcut = validation.ok && !saving ? () => void submitCreate() : undefined;

  return (
    <Modal
      title={title}
      className="wide redis-edit-modal"
      bodyClassName="redis-edit-body"
      footerClassName="redis-edit-footer"
      dirty={isDirty}
      busy={saving}
      footer={footer}
      onClose={onClose}
    >
      {errorMsg && (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="redis-create-field">
        <label className="redis-create-label" htmlFor="redis-create-key-name">
          {t("Key name")}
        </label>
        <input
          id="redis-create-key-name"
          ref={keyInputRef}
          data-initial-focus=""
          className="redis-create-key-input"
          value={keyName}
          disabled={saving}
          spellCheck={false}
          aria-invalid={showKeyError ? "true" : undefined}
          onChange={(e) => {
            setKeyName(e.target.value);
            if (!keyTouched) setKeyTouched(true);
            if (errorMsg) setErrorMsg(null);
          }}
          onBlur={() => setKeyTouched(true)}
          onKeyDown={(e) => {
            if (isImeKey(e.nativeEvent)) return;
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              if (!e.repeat && validation.ok && !saving) void submitCreate();
            }
          }}
        />
        {showKeyError && keyErrorText && (
          <p className="redis-edit-inline-err" role="alert">
            {keyErrorText}
          </p>
        )}
      </div>

      <div className="redis-create-field">
        <span className="redis-create-label">{t("Key type")}</span>
        <div className="redis-type-picker" role="radiogroup" aria-label={t("Key type")}>
          {REDIS_CREATE_KEY_TYPES.map((kind, idx) => {
            const selected = activeType === kind;
            return (
              <button
                key={kind}
                ref={(el) => {
                  typeBtnRefs.current[idx] = el;
                }}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={selected ? 0 : -1}
                disabled={saving}
                data-type-option={kind}
                onClick={() => setActiveType(kind)}
                onKeyDown={(e) => handleTypeKeyDown(e, idx)}
              >
                <span className={`redis-type-dot is-${kind}`} aria-hidden="true" />
                <span>{kind}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="redis-create-field">
        <span className="redis-create-label">{t("Initial TTL")}</span>
        <div className="redis-create-ttl-row">
          <div className="redis-create-ttl-modes" role="radiogroup" aria-label={t("Initial TTL")}>
            <button
              type="button"
              role="radio"
              aria-checked={ttlMode === "none"}
              disabled={saving}
              onClick={() => setTtlMode("none")}
            >
              {t("No expiration")}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={ttlMode === "set"}
              disabled={saving}
              onClick={() => {
                setTtlMode("set");
                requestAnimationFrame(() => ttlInputRef.current?.focus({ preventScroll: true }));
              }}
            >
              {t("Set TTL")}
            </button>
          </div>
          {ttlMode === "set" && (
            <>
              <input
                ref={ttlInputRef}
                className="redis-create-ttl-input"
                type="number"
                min={1}
                step={1}
                value={ttlSeconds}
                disabled={saving}
                aria-label={t("TTL in seconds")}
                aria-invalid={ttlErrorText ? "true" : undefined}
                onChange={(e) => setTtlSeconds(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeKey(e.nativeEvent)) return;
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    if (!e.repeat && validation.ok && !saving) void submitCreate();
                  }
                }}
              />
              <span className="redis-ttl-unit">s</span>
              {validation.ttlSeconds !== null && (
                <span className="redis-ttl-breakdown">
                  = {formatTtlBreakdown(validation.ttlSeconds)}
                </span>
              )}
              <div className="redis-ttl-presets">
                {REDIS_CREATE_TTL_PRESETS.map((preset) => {
                  const active = validation.ttlSeconds === preset.seconds;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      className={active ? "is-active" : undefined}
                      disabled={saving}
                      onClick={() => setTtlSeconds(String(preset.seconds))}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
        {ttlErrorText && (
          <p className="redis-edit-inline-err" role="alert">
            {ttlErrorText}
          </p>
        )}
      </div>

      {activeType === "string" && (
        <RedisStringValueEditor
          value={drafts.string}
          disabled={saving}
          ariaLabel={t("Value")}
          onChange={(next) => setDrafts((d) => ({ ...d, string: next }))}
          onSubmitShortcut={submitShortcut}
        />
      )}
      {activeType === "hash" && (
        <RedisHashValueEditor
          rows={drafts.hash}
          validation={validation.hashValidation}
          disabled={saving}
          showErrors={submitAttempted || validation.hashValidation.entries.some((e) => e.field.length > 0 || e.value.length > 0)}
          onChange={(next) => setDrafts((d) => ({ ...d, hash: next }))}
          onSubmitShortcut={submitShortcut}
        />
      )}
      {activeType === "list" && (
        <RedisListValueEditor
          rows={drafts.list}
          validation={validation.listValidation}
          disabled={saving}
          onChange={(next) => setDrafts((d) => ({ ...d, list: next }))}
          onSubmitShortcut={submitShortcut}
        />
      )}
      {activeType === "set" && (
        <RedisSetValueEditor
          rows={drafts.set}
          validation={validation.setValidation}
          disabled={saving}
          onChange={(next) => setDrafts((d) => ({ ...d, set: next }))}
          onSubmitShortcut={submitShortcut}
        />
      )}
      {activeType === "zset" && (
        <RedisZsetValueEditor
          rows={drafts.zset}
          validation={validation.zsetValidation}
          disabled={saving}
          onChange={(next) => setDrafts((d) => ({ ...d, zset: next }))}
          onSubmitShortcut={submitShortcut}
        />
      )}
    </Modal>
  );
}
