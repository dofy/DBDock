import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Braces,
  Check,
  Copy,
  RefreshCw,
  Undo2,
  WrapText,
} from "lucide-react";
import {
  api,
  fmtTtl,
  type RedisConflictRemoteSummary,
  type RedisEditReason,
  type RedisWriteOp,
  type RedisWriteOpKind,
} from "../api";
import { t, tf } from "../i18n";
import { isImeKey } from "../layers";
import {
  formatJsonText,
  formatTtlBreakdown,
  formatWriteTarget,
  MAX_EDITABLE_BYTES,
  MAX_TTL_SECONDS,
  parseRedisEditError,
  parseTtlSeconds,
  REDIS_TTL_PRESETS,
  summarizeCurrentTtl,
  utf8ByteLength,
} from "../redisEditHelpers";
import { useFeedbackDialog } from "./FeedbackDialog";
import { EnvBadge } from "./Home";
import { Modal } from "./Modal";

export interface RedisDbGuard {
  db: number;
  gen: number;
  dbUnknown: boolean;
  switchingDb: boolean;
}

interface CommonProps {
  sid: string;
  db: number;
  gen: number;
  keyId: string;
  keyName: string;
  keyType: string;
  connectionName?: string;
  isProduction: boolean;
  getDbGuard: () => RedisDbGuard;
  onSaved: (info: { keyId: string; keyName: string; kind: "string" | "ttl"; gen: number }) => void;
  onDeletedRemotely: (keyId: string, gen: number) => void;
  onClose: () => void;
}

interface ConflictState {
  message: string;
  remote?: RedisConflictRemoteSummary;
}

function blockedReasonMessage(reason: RedisEditReason, keyType: string): string {
  switch (reason) {
    case "binary":
      return t("Binary values cannot be edited");
    case "too_large":
      return t("Values over 1 MiB cannot be edited");
    case "server_too_old":
      return t("Requires Redis 6.0.9+");
    case "not_found":
      return t("Key no longer exists");
    case "unsupported_type":
      return tf("Editing is not supported for {type} keys", { type: keyType });
  }
}

function ttlBlockedReasonMessage(reason: RedisEditReason): string {
  switch (reason) {
    case "too_large":
      return t("Values over 1 MiB cannot update TTL");
    case "server_too_old":
      return t("Requires Redis 6.0.9+");
    case "not_found":
      return t("Key no longer exists");
    default:
      return t("Operation failed");
  }
}

function useCopyDraft(): { copied: boolean; copy: (text: string) => void } {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const copy = useCallback((text: string) => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        if (!mountedRef.current) return;
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          if (mountedRef.current) setCopied(false);
        }, 1800);
      })
      .catch(() => {
        /* ignore clipboard failure in restricted contexts */
      });
  }, []);

  return { copied, copy };
}

function ConflictBanner({
  deletedRemotely,
  remote,
  busy,
  copiedDraft,
  onReloadLatest,
  onCopyDraft,
  onOverwrite,
}: {
  deletedRemotely: boolean;
  remote?: RedisConflictRemoteSummary;
  busy: boolean;
  copiedDraft: boolean;
  onReloadLatest: () => void;
  onCopyDraft: () => void;
  onOverwrite: () => void;
}) {
  return (
    <div
      className={`redis-edit-conflict${deletedRemotely ? " is-deleted" : ""}`}
      role="alert"
      data-conflict-state={deletedRemotely ? "deleted" : "modified"}
    >
      <div className="redis-edit-conflict-head">
        <AlertTriangle size={16} aria-hidden="true" />
        <div className="redis-edit-conflict-copy">
          <strong>
            {deletedRemotely ? t("Key was deleted by another client") : t("Key changed by another client")}
          </strong>
          <span>
            {deletedRemotely
              ? t("Your draft is preserved below. Close to discard it, or copy your draft first.")
              : t("Your draft is preserved below. Reload the latest value to review changes, or overwrite with your draft.")}
          </span>
          {!deletedRemotely && remote && (
            <span className="redis-edit-conflict-remote">
              {tf("Remote state: {type} · TTL {ttl}", {
                type: remote.keyType,
                ttl: remote.ttlMs === -1 ? t("No expiration") : fmtTtl(remote.ttlMs),
              })}
            </span>
          )}
        </div>
      </div>
      <div className="redis-edit-conflict-actions">
        {!deletedRemotely && (
          <button type="button" disabled={busy} onClick={onReloadLatest}>
            <RefreshCw size={14} aria-hidden="true" />
            <span>{t("Reload latest")}</span>
          </button>
        )}
        <button type="button" disabled={busy} onClick={onCopyDraft}>
          {copiedDraft ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          <span>{copiedDraft ? t("Copied") : t("Copy draft")}</span>
        </button>
        {!deletedRemotely && (
          <button type="button" className="danger" disabled={busy} onClick={onOverwrite}>
            <span>{t("Overwrite")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function isDbStillValid(guard: RedisDbGuard, expectedDb: number, expectedGen: number): boolean {
  return !guard.dbUnknown && !guard.switchingDb && guard.db === expectedDb && guard.gen === expectedGen;
}

export function RedisEditStringModal({
  sid,
  db,
  gen,
  keyId,
  keyName,
  keyType,
  connectionName,
  isProduction,
  getDbGuard,
  onSaved,
  onDeletedRemotely,
  onClose,
}: CommonProps) {
  const { ask } = useFeedbackDialog();
  const { copied: copiedDraft, copy: copyDraft } = useCopyDraft();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [baseline, setBaseline] = useState("");
  const [draft, setDraft] = useState("");
  const [wrap, setWrap] = useState(true);
  const [snapshotBlocked, setSnapshotBlocked] = useState<RedisEditReason | null>(null);
  const [snapshotBlockedType, setSnapshotBlockedType] = useState(keyType);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [deletedRemotely, setDeletedRemotely] = useState(false);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current++;
    };
  }, []);

  const loadSnapshot = useCallback(
    async (mode: "initial" | "reload") => {
      const seq = ++reqSeqRef.current;
      if (mode === "initial") {
        setLoading(true);
        setSnapshotError(null);
        setSnapshotBlocked(null);
      } else {
        setSaving(true);
      }
      setErrorMsg(null);
      setJsonError(null);
      try {
        const snap = await api.redisEditSnapshot(sid, db, keyId);
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        setToken(snap.token);
        if (snap.reason === "not_found") {
          if (mode === "reload") {
            setDeletedRemotely(true);
            setConflict(null);
          } else {
            setSnapshotBlocked("not_found");
            setSnapshotBlockedType(snap.keyType);
          }
          onDeletedRemotely(keyId, gen);
          return;
        }
        if (!snap.editable || snap.keyType !== "string" || !snap.value) {
          if (mode === "reload") {
            setErrorMsg(blockedReasonMessage(snap.reason ?? "unsupported_type", snap.keyType));
            setToken(null);
            setConflict(null);
            setDeletedRemotely(false);
          } else {
            setSnapshotBlocked(snap.reason ?? "unsupported_type");
            setSnapshotBlockedType(snap.keyType);
            setConflict(null);
            setDeletedRemotely(false);
          }
          return;
        }
        setSnapshotBlocked(null);
        setSnapshotBlockedType(snap.keyType);
        setSnapshotError(null);
        setConflict(null);
        setDeletedRemotely(false);
        setBaseline(snap.value.text);
        setDraft(snap.value.text);
        if (mode === "initial") {
          requestAnimationFrame(() => {
            if (!mountedRef.current) return;
            const modalEl = textareaRef.current?.closest(".redis-edit-modal");
            if (modalEl && (document.activeElement === document.body || modalEl.contains(document.activeElement))) {
              textareaRef.current?.focus({ preventScroll: true });
            }
          });
        }
      } catch (e) {
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        const parsed = parseRedisEditError(e);
        if (mode === "initial") {
          setSnapshotError(parsed.message);
        } else {
          setErrorMsg(parsed.message);
        }
      } finally {
        if (mountedRef.current && reqSeqRef.current === seq) {
          if (mode === "initial") setLoading(false);
          else setSaving(false);
        }
      }
    },
    [sid, db, keyId, gen, onDeletedRemotely],
  );

  useEffect(() => {
    void loadSnapshot("initial");
    // Load snapshot once on modal mount for this key/db.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid, db, keyId]);

  const byteLength = useMemo(() => utf8ByteLength(draft), [draft]);
  const isOverLimit = byteLength > MAX_EDITABLE_BYTES;
  const isDirty = !loading && snapshotError === null && (draft !== baseline) && snapshotBlocked !== "not_found";
  const hasConflictBanner = conflict !== null || deletedRemotely;
  const canSave =
    !loading &&
    !saving &&
    snapshotBlocked === null &&
    snapshotError === null &&
    token !== null &&
    !hasConflictBanner &&
    !isOverLimit &&
    draft !== baseline;

  const submitWrite = useCallback(
    async (isOverwrite: boolean) => {
      if (saving || loading || isOverLimit) return;
      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }
      if (!isOverwrite && (hasConflictBanner || token === null || draft === baseline || snapshotBlocked !== null)) {
        return;
      }

      const target = formatWriteTarget(connectionName, db, keyName);
      if (isOverwrite || isProduction) {
        const title = isOverwrite
          ? isProduction
            ? tf("Production · {action}", { action: t("Overwrite key") })
            : t("Overwrite key")
          : tf("Production · {action}", { action: t("Save Redis key") });
        const summary = isOverwrite
          ? tf("Overwrite the remote value with your draft ({count} bytes). Existing TTL is preserved.", { count: byteLength })
          : tf("Save string value ({count} bytes). Existing TTL is preserved.", { count: byteLength });
        const okLabel = isOverwrite ? t("Overwrite") : t("Save changes");
        const accepted = await ask(summary, {
          title,
          kind: "danger",
          okLabel,
          target,
          production: isProduction,
        });
        if (!accepted || !mountedRef.current) return;
      }

      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }

      setSaving(true);
      setErrorMsg(null);
      try {
        let activeToken = token;
        if (isOverwrite) {
          const fresh = await api.redisEditSnapshot(sid, db, keyId);
          if (!mountedRef.current) return;
          setToken(fresh.token);
          if (fresh.reason === "not_found") {
            setDeletedRemotely(true);
            setConflict(null);
            onDeletedRemotely(keyId, gen);
            return;
          }
          if (!fresh.editable || fresh.keyType !== "string" || !fresh.value) {
            setErrorMsg(blockedReasonMessage(fresh.reason ?? "unsupported_type", fresh.keyType));
            return;
          }
          activeToken = fresh.token;
        }
        if (activeToken === null) return;
        if (!isDbStillValid(getDbGuard(), db, gen)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }

        let confirmNonce: string | undefined;
        if (isProduction) {
          const intent = await api.redisWriteIntent(sid, db, keyId, "string_set");
          if (!mountedRef.current) return;
          confirmNonce = intent.nonce;
        }
        if (!isDbStillValid(getDbGuard(), db, gen)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }

        const op: RedisWriteOp = { kind: "string_set", text: draft };
        await api.redisUpdate(sid, {
          db,
          keyId,
          token: activeToken,
          op,
          confirmNonce,
        });
        if (!mountedRef.current) return;
        onSaved({ keyId, keyName, kind: "string", gen });
      } catch (e) {
        if (!mountedRef.current) return;
        const parsed = parseRedisEditError(e);
        if (parsed.kind === "conflict") {
          setConflict({ message: parsed.message, remote: parsed.remote });
          setDeletedRemotely(false);
        } else if (parsed.kind === "not_found") {
          setDeletedRemotely(true);
          setConflict(null);
          onDeletedRemotely(keyId, gen);
        } else {
          setErrorMsg(parsed.message);
        }
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    },
    [
      saving,
      loading,
      isOverLimit,
      getDbGuard,
      db,
      gen,
      hasConflictBanner,
      token,
      draft,
      baseline,
      snapshotBlocked,
      connectionName,
      keyName,
      isProduction,
      byteLength,
      ask,
      sid,
      keyId,
      onDeletedRemotely,
      onSaved,
    ],
  );

  const handleFormatJson = () => {
    const res = formatJsonText(draft);
    if (res.ok) {
      setDraft(res.text);
      setJsonError(null);
    } else {
      setJsonError(tf("Invalid JSON: {error}", { error: res.error }));
    }
  };

  const title = (
    <>
      <span className={`rtype t-${keyType}`}>{keyType === "string" ? "str" : keyType}</span>
      <span className="redis-edit-head-key" title={keyName}>
        {keyName}
      </span>
      <span className="redis-db-pill">db{db}</span>
      {isProduction && <EnvBadge env="production" />}
    </>
  );

  const footer = (dismiss: () => void) => (
    <>
      <div className="redis-edit-footer-left">
        {isDirty && (
          <span className="redis-dirty-pill" data-dirty-pill="true">
            <span className="redis-dirty-dot" aria-hidden="true" />
            <span>{t("Unsaved changes")}</span>
          </span>
        )}
        <button
          type="button"
          disabled={!isDirty || saving || loading}
          onClick={() => {
            setDraft(baseline);
            setJsonError(null);
            setErrorMsg(null);
          }}
        >
          <Undo2 size={14} aria-hidden="true" />
          <span>{t("Revert")}</span>
        </button>
      </div>
      <div className="redis-edit-footer-right">
        <button type="button" disabled={saving} onClick={dismiss}>
          {t("Cancel")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={!canSave}
          onClick={() => void submitWrite(false)}
        >
          {saving ? t("Saving…") : t("Save changes")}
        </button>
      </div>
    </>
  );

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
      {hasConflictBanner && (
        <ConflictBanner
          deletedRemotely={deletedRemotely}
          remote={conflict?.remote}
          busy={saving}
          copiedDraft={copiedDraft}
          onReloadLatest={() => void loadSnapshot("reload")}
          onCopyDraft={() => copyDraft(draft)}
          onOverwrite={() => void submitWrite(true)}
        />
      )}

      {errorMsg && (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      {loading ? (
        <div className="redis-edit-loading loading-status" role="status" aria-live="polite">
          <span className="loading-spinner" aria-hidden="true" />
          <span>{t("Loading full value…")}</span>
        </div>
      ) : snapshotError ? (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{snapshotError}</span>
        </div>
      ) : snapshotBlocked ? (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{blockedReasonMessage(snapshotBlocked, snapshotBlockedType)}</span>
        </div>
      ) : (
        <>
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
                disabled={saving}
                onClick={handleFormatJson}
                title={t("Format JSON")}
              >
                <Braces size={13} aria-hidden="true" />
                <span>{t("Format JSON")}</span>
              </button>
            </div>
          </div>
          <textarea
            ref={textareaRef}
            data-initial-focus=""
            className={`redis-edit-textarea${wrap ? "" : " is-nowrap"}`}
            value={draft}
            disabled={saving}
            spellCheck={false}
            aria-label={t("Edit key")}
            aria-invalid={isOverLimit || jsonError !== null ? "true" : undefined}
            onChange={(e) => {
              setDraft(e.target.value);
              if (jsonError) setJsonError(null);
            }}
            onKeyDown={(e) => {
              if (isImeKey(e.nativeEvent)) return;
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                if (!e.repeat && canSave) void submitWrite(false);
              }
            }}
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
          <p className="redis-edit-note">{t("Existing TTL is preserved")}</p>
        </>
      )}
    </Modal>
  );
}

export function RedisTtlModal({
  sid,
  db,
  gen,
  keyId,
  keyName,
  keyType,
  connectionName,
  isProduction,
  getDbGuard,
  onSaved,
  onDeletedRemotely,
  onClose,
}: CommonProps) {
  const { ask } = useFeedbackDialog();
  const { copied: copiedDraft, copy: copyDraft } = useCopyDraft();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [currentTtlMs, setCurrentTtlMs] = useState<number | null>(null);
  const [baselineMode, setBaselineMode] = useState<"set" | "persist">("persist");
  const [baselineSeconds, setBaselineSeconds] = useState("");
  const [mode, setMode] = useState<"set" | "persist">("persist");
  const [secondsInput, setSecondsInput] = useState("");
  const [snapshotBlocked, setSnapshotBlocked] = useState<RedisEditReason | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [deletedRemotely, setDeletedRemotely] = useState(false);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current++;
    };
  }, []);

  const applySnapshot = useCallback((ttlMs: number) => {
    setCurrentTtlMs(ttlMs);
    if (ttlMs === -1) {
      setBaselineMode("persist");
      setBaselineSeconds("");
      setMode("persist");
      setSecondsInput("");
    } else if (ttlMs >= 0) {
      const secs = Math.max(1, Math.round(ttlMs / 1000));
      setBaselineMode("set");
      setBaselineSeconds(String(secs));
      setMode("set");
      setSecondsInput(String(secs));
    }
  }, []);

  const loadSnapshot = useCallback(
    async (loadMode: "initial" | "reload") => {
      const seq = ++reqSeqRef.current;
      if (loadMode === "initial") {
        setLoading(true);
        setSnapshotError(null);
        setSnapshotBlocked(null);
      } else {
        setSaving(true);
      }
      setErrorMsg(null);
      try {
        const snap = await api.redisEditSnapshot(sid, db, keyId);
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        setToken(snap.token);
        if (snap.reason === "not_found") {
          if (loadMode === "reload") {
            setDeletedRemotely(true);
            setConflict(null);
          } else {
            setSnapshotBlocked("not_found");
          }
          onDeletedRemotely(keyId, gen);
          return;
        }
        if (snap.reason === "server_too_old" || snap.reason === "too_large") {
          if (loadMode === "reload") {
            setErrorMsg(ttlBlockedReasonMessage(snap.reason));
            setToken(null);
            setConflict(null);
            setDeletedRemotely(false);
          } else {
            setSnapshotBlocked(snap.reason);
            setConflict(null);
            setDeletedRemotely(false);
          }
          return;
        }
        setSnapshotBlocked(null);
        setSnapshotError(null);
        setConflict(null);
        setDeletedRemotely(false);
        applySnapshot(snap.ttlMs);
      } catch (e) {
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        const parsed = parseRedisEditError(e);
        if (loadMode === "initial") setSnapshotError(parsed.message);
        else setErrorMsg(parsed.message);
      } finally {
        if (mountedRef.current && reqSeqRef.current === seq) {
          if (loadMode === "initial") setLoading(false);
          else setSaving(false);
        }
      }
    },
    [sid, db, keyId, gen, onDeletedRemotely, applySnapshot],
  );

  useEffect(() => {
    void loadSnapshot("initial");
    // Load snapshot once on modal mount for this key/db.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid, db, keyId]);

  const parsedTtl = useMemo(() => parseTtlSeconds(secondsInput), [secondsInput]);
  const hasChanges =
    !loading &&
    snapshotBlocked === null &&
    snapshotError === null &&
    (mode === "persist"
      ? baselineMode !== "persist"
      : baselineMode !== "set" || secondsInput.trim() !== baselineSeconds);

  const ttlErrorText = useMemo(() => {
    if (mode !== "set" || parsedTtl.ok || secondsInput.trim() === "") return null;
    switch (parsedTtl.reason) {
      case "not_integer":
        return t("Enter a whole number of seconds.");
      case "not_positive":
        return t("TTL must be a positive integer.");
      case "too_large":
        return tf("TTL exceeds the maximum supported value ({max}s).", { max: MAX_TTL_SECONDS });
      default:
        return null;
    }
  }, [mode, parsedTtl, secondsInput]);

  const hasConflictBanner = conflict !== null || deletedRemotely;
  const canApply =
    !loading &&
    !saving &&
    snapshotBlocked === null &&
    snapshotError === null &&
    token !== null &&
    !hasConflictBanner &&
    hasChanges &&
    (mode === "persist" || parsedTtl.ok);

  const submitTtl = useCallback(
    async (isOverwrite: boolean) => {
      if (saving || loading) return;
      if (mode === "set" && !parsedTtl.ok) return;
      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }
      if (!isOverwrite && !canApply) return;

      const opKind: RedisWriteOpKind = mode === "persist" ? "ttl_persist" : "ttl_set";
      const op: RedisWriteOp =
        mode === "persist"
          ? { kind: "ttl_persist" }
          : { kind: "ttl_set", ttlMs: parsedTtl.ok ? parsedTtl.ttlMs : 0 };

      const target = formatWriteTarget(connectionName, db, keyName);
      if (isOverwrite || isProduction) {
        const title = isOverwrite
          ? isProduction
            ? tf("Production · {action}", { action: t("Overwrite key") })
            : t("Overwrite key")
          : tf("Production · {action}", { action: t("Update TTL") });
        const summary =
          mode === "persist"
            ? isOverwrite
              ? t("Overwrite remote TTL and remove expiration (PERSIST).")
              : t("Remove expiration (PERSIST). The key will no longer expire.")
            : parsedTtl.ok
              ? isOverwrite
                ? tf("Overwrite remote TTL and set it to {seconds}s (= {breakdown}).", {
                    seconds: parsedTtl.seconds,
                    breakdown: formatTtlBreakdown(parsedTtl.seconds),
                  })
                : tf("Set TTL to {seconds}s (= {breakdown}).", {
                    seconds: parsedTtl.seconds,
                    breakdown: formatTtlBreakdown(parsedTtl.seconds),
                  })
              : "";
        const okLabel = isOverwrite
          ? t("Overwrite")
          : mode === "persist"
            ? t("Remove expiration")
            : t("Update TTL");
        const accepted = await ask(summary, {
          title,
          kind: "danger",
          okLabel,
          target,
          production: isProduction,
        });
        if (!accepted || !mountedRef.current) return;
      }

      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }

      setSaving(true);
      setErrorMsg(null);
      try {
        let activeToken = token;
        if (isOverwrite) {
          const fresh = await api.redisEditSnapshot(sid, db, keyId);
          if (!mountedRef.current) return;
          setToken(fresh.token);
          if (fresh.reason === "not_found") {
            setDeletedRemotely(true);
            setConflict(null);
            onDeletedRemotely(keyId, gen);
            return;
          }
          if (fresh.reason === "server_too_old" || fresh.reason === "too_large") {
            setErrorMsg(ttlBlockedReasonMessage(fresh.reason));
            return;
          }
          activeToken = fresh.token;
          setCurrentTtlMs(fresh.ttlMs);
        }
        if (activeToken === null) return;
        if (!isDbStillValid(getDbGuard(), db, gen)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }

        let confirmNonce: string | undefined;
        if (isProduction) {
          const intent = await api.redisWriteIntent(sid, db, keyId, opKind);
          if (!mountedRef.current) return;
          confirmNonce = intent.nonce;
        }
        if (!isDbStillValid(getDbGuard(), db, gen)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }

        await api.redisUpdate(sid, {
          db,
          keyId,
          token: activeToken,
          op,
          confirmNonce,
        });
        if (!mountedRef.current) return;
        onSaved({ keyId, keyName, kind: "ttl", gen });
      } catch (e) {
        if (!mountedRef.current) return;
        const parsed = parseRedisEditError(e);
        if (parsed.kind === "conflict") {
          setConflict({ message: parsed.message, remote: parsed.remote });
          setDeletedRemotely(false);
        } else if (parsed.kind === "not_found") {
          setDeletedRemotely(true);
          setConflict(null);
          onDeletedRemotely(keyId, gen);
        } else {
          setErrorMsg(parsed.message);
        }
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    },
    [
      saving,
      loading,
      mode,
      parsedTtl,
      getDbGuard,
      db,
      gen,
      canApply,
      connectionName,
      keyName,
      isProduction,
      ask,
      token,
      sid,
      keyId,
      onDeletedRemotely,
      onSaved,
    ],
  );

  const currentSummary = currentTtlMs !== null ? summarizeCurrentTtl(currentTtlMs) : null;

  const title = (
    <>
      <span>{t("Edit TTL")}</span>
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
          disabled={!canApply}
          onClick={() => void submitTtl(false)}
        >
          {saving ? t("Saving…") : t("Apply TTL")}
        </button>
      </div>
    </>
  );

  return (
    <Modal
      title={title}
      className="redis-ttl-modal"
      bodyClassName="redis-edit-body"
      footerClassName="redis-edit-footer"
      dirty={hasChanges && !deletedRemotely}
      busy={saving}
      footer={footer}
      onClose={onClose}
    >
      {hasConflictBanner && (
        <ConflictBanner
          deletedRemotely={deletedRemotely}
          remote={conflict?.remote}
          busy={saving}
          copiedDraft={copiedDraft}
          onReloadLatest={() => void loadSnapshot("reload")}
          onCopyDraft={() => copyDraft(mode === "persist" ? "PERSIST" : `${secondsInput.trim()}s`)}
          onOverwrite={() => void submitTtl(true)}
        />
      )}

      {errorMsg && (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="redis-ttl-summary">
        <div className="redis-ttl-summary-key" title={keyName}>
          <span className={`rtype t-${keyType}`}>
            {keyType === "string" ? "str" : keyType === "stream" ? "strm" : keyType}
          </span>{" "}
          {keyName}
        </div>
        <div className="redis-ttl-summary-meta">
          {currentSummary === null ? (
            <span>{t("Loading TTL…")}</span>
          ) : currentSummary.kind === "none" ? (
            <span>{t("Current TTL: No expiration")}</span>
          ) : currentSummary.kind === "gone" ? (
            <span>{t("Key no longer exists")}</span>
          ) : (
            <span>{tf("Current TTL: {seconds}s", { seconds: currentSummary.seconds ?? 0 })}</span>
          )}
        </div>
      </div>

      {loading ? (
        <div className="redis-edit-loading loading-status" role="status" aria-live="polite">
          <span className="loading-spinner" aria-hidden="true" />
          <span>{t("Loading TTL…")}</span>
        </div>
      ) : snapshotError ? (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{snapshotError}</span>
        </div>
      ) : snapshotBlocked ? (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{ttlBlockedReasonMessage(snapshotBlocked)}</span>
        </div>
      ) : (
        <>
          <div className="redis-ttl-modes" role="radiogroup" aria-label={t("Edit TTL")}>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "set"}
              disabled={saving}
              onClick={() => {
                setMode("set");
                if (!secondsInput.trim() && baselineSeconds) {
                  setSecondsInput(baselineSeconds);
                }
                requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
              }}
            >
              {t("Set expiration")}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "persist"}
              disabled={saving}
              onClick={() => setMode("persist")}
            >
              {baselineMode === "persist"
                ? `${t("No expiration (PERSIST)")} ${t("(current)")}`
                : t("No expiration (PERSIST)")}
            </button>
          </div>

          {mode === "set" && (
            <>
              <div className="redis-ttl-input-row">
                <input
                  ref={inputRef}
                  data-initial-focus=""
                  className="redis-ttl-input"
                  type="number"
                  min={1}
                  step={1}
                  value={secondsInput}
                  disabled={saving}
                  aria-label={t("TTL in seconds")}
                  aria-invalid={ttlErrorText ? "true" : undefined}
                  onChange={(e) => setSecondsInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeKey(e.nativeEvent)) return;
                    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                      e.preventDefault();
                      if (!e.repeat && canApply) void submitTtl(false);
                    }
                  }}
                />
                <span className="redis-ttl-unit">{t("seconds")}</span>
                {parsedTtl.ok && (
                  <span className="redis-ttl-breakdown">= {formatTtlBreakdown(parsedTtl.seconds)}</span>
                )}
              </div>

              {ttlErrorText && (
                <p className="redis-edit-inline-err" role="alert">
                  {ttlErrorText}
                </p>
              )}

              <div className="redis-ttl-presets">
                {REDIS_TTL_PRESETS.map((preset) => {
                  const active = parsedTtl.ok && parsedTtl.seconds === preset.seconds;
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      className={active ? "is-active" : undefined}
                      disabled={saving}
                      onClick={() => setSecondsInput(String(preset.seconds))}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}
    </Modal>
  );
}
