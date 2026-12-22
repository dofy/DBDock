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
  type RedisCreateKeyType,
  type RedisEditReason,
  type RedisWriteOp,
  type RedisWriteOpKind,
} from "../api";
import { t, tf, tfPlural } from "../i18n";
import { isImeKey } from "../layers";
import {
  collectionValueToDraftRows,
  detectLineEndingStyle,
  formatJsonText,
  formatTtlBreakdown,
  formatWriteTarget,
  inspectCollectionLineEndings,
  isCollectionValueEqual,
  isSafeLineEndingStyle,
  MAX_CREATE_ITEMS,
  MAX_EDITABLE_BYTES,
  MAX_TTL_SECONDS,
  normalizeForTextarea,
  parseRedisEditError,
  parseTtlSeconds,
  REDIS_TTL_PRESETS,
  restoreLineEndings,
  serializeRedisDraft,
  summarizeCurrentTtl,
  utf8ByteLength,
  validateRedisHashDraft,
  validateRedisListDraft,
  validateRedisSetDraft,
  validateRedisZsetDraft,
  type LineEndingStyle,
  type RedisCollectionEditValue,
  type RedisHashDraftRow,
  type RedisListDraftRow,
  type RedisSetDraftRow,
  type RedisZsetDraftRow,
} from "../redisEditHelpers";
import { useFeedbackDialog } from "./FeedbackDialog";
import { EnvBadge } from "./Home";
import { Modal } from "./Modal";
import {
  RedisHashValueEditor,
  RedisListValueEditor,
  RedisSetValueEditor,
  RedisZsetValueEditor,
} from "./RedisValueEditors";

export interface RedisDbGuard {
  db: number;
  gen: number;
  dbUnknown: boolean;
  switchingDb: boolean;
}

export type RedisEditModalKind = RedisCreateKeyType | "ttl";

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
  onSaved: (info: { keyId: string; keyName: string; kind: RedisEditModalKind; db: number; gen: number; recreated?: boolean }) => void;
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

function ttlBlockedReasonMessage(reason: RedisEditReason, keyType: string): string {
  switch (reason) {
    case "too_large":
      return keyType === "string"
        ? t("Values over 1 MiB cannot update TTL")
        : tf("Collections over {max} items cannot update TTL", { max: MAX_CREATE_ITEMS });
    case "server_too_old":
      return t("Requires Redis 6.0.9+");
    case "not_found":
      return t("Key no longer exists");
    default:
      return t("Operation failed");
  }
}

function collectionLineEndingBlockedMessage(style: "cr" | "mixed"): string {
  return style === "cr"
    ? t("This collection contains standalone CR line endings and cannot be edited safely without altering bytes.")
    : t("This collection contains mixed line endings (CRLF, LF, or CR) and cannot be edited safely without altering bytes.");
}

function collectionDetailLabel(value: RedisCollectionEditValue): string {
  switch (value.kind) {
    case "hash":
      return tfPlural(value.entries.length, "{count} field", "{count} fields", { count: value.entries.length });
    case "list":
      return tfPlural(value.items.length, "{count} item", "{count} items", { count: value.items.length });
    case "set":
      return tfPlural(value.members.length, "{count} member", "{count} members", { count: value.members.length });
    case "zset":
      return tfPlural(value.entries.length, "{count} member", "{count} members", { count: value.entries.length });
  }
}

function collectionOpKind(keyType: "hash" | "set" | "zset" | "list"): RedisWriteOpKind {
  switch (keyType) {
    case "hash":
      return "hash_set";
    case "set":
      return "set_add";
    case "zset":
      return "zset_add";
    case "list":
      return "list_set";
  }
}

function collectionValueToOp(value: RedisCollectionEditValue): RedisWriteOp {
  switch (value.kind) {
    case "hash":
      return { kind: "hash_set", entries: value.entries };
    case "set":
      return { kind: "set_add", members: value.members };
    case "zset":
      return { kind: "zset_add", entries: value.entries };
    case "list":
      return { kind: "list_set", items: value.items };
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
  recreateDisabled,
  copiedDraft,
  onReloadLatest,
  onCopyDraft,
  onOverwrite,
  onRecreate,
}: {
  deletedRemotely: boolean;
  remote?: RedisConflictRemoteSummary;
  busy: boolean;
  recreateDisabled?: boolean;
  copiedDraft: boolean;
  onReloadLatest: () => void;
  onCopyDraft: () => void;
  onOverwrite: () => void;
  onRecreate?: () => void;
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
              ? onRecreate
                ? t("Your draft is preserved below. Close to discard, or recreate the key with your draft.")
                : t("Your draft is preserved below. Close to discard it, or copy your draft first.")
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
        {deletedRemotely && onRecreate && (
          <button
            type="button"
            className="danger"
            disabled={busy || recreateDisabled}
            onClick={onRecreate}
          >
            <span>{t("Recreate key")}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function lineEndingBlockedMessage(style: LineEndingStyle): string {
  return style === "cr"
    ? t("This value uses standalone CR line endings and cannot be edited safely without altering bytes.")
    : t("This value uses mixed line endings (CRLF, LF, or CR) and cannot be edited safely without altering bytes.");
}

function isDbStillValid(
  guard: RedisDbGuard,
  expectedDb: number,
  expectedGen: number,
  snapshotDb?: number,
  openedDb?: number,
): boolean {
  if (guard.dbUnknown || guard.switchingDb || guard.gen !== expectedGen) return false;
  if (guard.db !== expectedDb) return false;
  if (snapshotDb !== undefined && guard.db !== snapshotDb) return false;
  if (openedDb !== undefined && guard.db !== openedDb) return false;
  return true;
}

interface LockedStringSnapshot {
  db: number;
  keyType: string;
  ttlMs: number;
  token: string;
  text: string;
}

interface LockedTtlSnapshot {
  db: number;
  keyType: string;
  ttlMs: number;
  token: string;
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
  const [snapshotDb, setSnapshotDb] = useState(db);
  const [snapshotKeyType, setSnapshotKeyType] = useState(keyType);
  const [snapshotTtlMs, setSnapshotTtlMs] = useState(-1);
  const [snapshotText, setSnapshotText] = useState("");
  const [lineEndingStyle, setLineEndingStyle] = useState<LineEndingStyle>("lf");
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
        setSnapshotDb(snap.db);
        setSnapshotKeyType(snap.keyType);
        setSnapshotTtlMs(snap.ttlMs);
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
        if (!snap.editable || snap.keyType !== "string" || !snap.value || snap.value.kind !== "string") {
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
        const style = detectLineEndingStyle(snap.value.text);
        if (!isSafeLineEndingStyle(style)) {
          if (mode === "reload") {
            setErrorMsg(lineEndingBlockedMessage(style));
            setToken(null);
            setConflict(null);
            setDeletedRemotely(false);
          } else {
            setSnapshotBlocked(null);
            setSnapshotBlockedType(snap.keyType);
            setSnapshotError(null);
            setConflict(null);
            setDeletedRemotely(false);
            setSnapshotText(snap.value.text);
            setLineEndingStyle(style);
            setBaseline(snap.value.text);
            setDraft(snap.value.text);
          }
          return;
        }
        const normalized = normalizeForTextarea(snap.value.text, style);
        setSnapshotBlocked(null);
        setSnapshotBlockedType(snap.keyType);
        setSnapshotError(null);
        setConflict(null);
        setDeletedRemotely(false);
        setSnapshotText(snap.value.text);
        setLineEndingStyle(style);
        setBaseline(normalized);
        setDraft(normalized);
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

  const lineEndingBlocked = !isSafeLineEndingStyle(lineEndingStyle);
  const restoredValue = useMemo(
    () => (isSafeLineEndingStyle(lineEndingStyle) ? restoreLineEndings(draft, lineEndingStyle) : snapshotText),
    [draft, lineEndingStyle, snapshotText],
  );
  const byteLength = useMemo(() => utf8ByteLength(restoredValue), [restoredValue]);
  const isOverLimit = byteLength > MAX_EDITABLE_BYTES;
  const isDirty =
    !loading &&
    snapshotError === null &&
    !lineEndingBlocked &&
    snapshotBlocked !== "not_found" &&
    restoredValue !== snapshotText;
  const dbMismatchOnSnap = snapshotDb !== db;
  const hasConflictBanner = conflict !== null || deletedRemotely;
  const canSave =
    !loading &&
    !saving &&
    snapshotBlocked === null &&
    snapshotError === null &&
    !lineEndingBlocked &&
    !dbMismatchOnSnap &&
    token !== null &&
    !hasConflictBanner &&
    !isOverLimit &&
    restoredValue !== snapshotText;

  const submitWrite = useCallback(
    async (isOverwrite: boolean) => {
      if (saving || loading || isOverLimit || lineEndingBlocked) return;
      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }
      if (!isOverwrite && !canSave) return;

      let lockedSnap: LockedStringSnapshot;
      if (isOverwrite) {
        setSaving(true);
        setErrorMsg(null);
        let fresh;
        try {
          fresh = await api.redisEditSnapshot(sid, db, keyId);
        } catch (e) {
          if (!mountedRef.current) return;
          setSaving(false);
          setErrorMsg(parseRedisEditError(e).message);
          return;
        }
        if (!mountedRef.current) return;
        setSaving(false);
        setToken(fresh.token);
        setSnapshotDb(fresh.db);
        setSnapshotKeyType(fresh.keyType);
        setSnapshotTtlMs(fresh.ttlMs);
        if (fresh.reason === "not_found") {
          setDeletedRemotely(true);
          setConflict(null);
          onDeletedRemotely(keyId, gen);
          return;
        }
        if (!fresh.editable || fresh.keyType !== "string" || !fresh.value || fresh.value.kind !== "string") {
          setErrorMsg(blockedReasonMessage(fresh.reason ?? "unsupported_type", fresh.keyType));
          return;
        }
        const freshStyle = detectLineEndingStyle(fresh.value.text);
        if (!isSafeLineEndingStyle(freshStyle)) {
          setErrorMsg(lineEndingBlockedMessage(freshStyle));
          return;
        }
        if (!isDbStillValid(getDbGuard(), db, gen, fresh.db, db)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }
        lockedSnap = {
          db: fresh.db,
          keyType: fresh.keyType,
          ttlMs: fresh.ttlMs,
          token: fresh.token,
          text: fresh.value.text,
        };
      } else {
        if (token === null) return;
        lockedSnap = {
          db: snapshotDb,
          keyType: snapshotKeyType,
          ttlMs: snapshotTtlMs,
          token,
          text: snapshotText,
        };
      }

      const pendingConfirm = { snapshot: lockedSnap, expectedDb: db };
      const target = formatWriteTarget(connectionName, pendingConfirm.snapshot.db, keyName, keyId, isProduction);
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

      if (!isDbStillValid(getDbGuard(), pendingConfirm.expectedDb, gen, pendingConfirm.snapshot.db, db)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }

      setSaving(true);
      setErrorMsg(null);
      try {
        let confirmNonce: string | undefined;
        if (isProduction) {
          const intent = await api.redisWriteIntent(sid, pendingConfirm.snapshot.db, keyId, "string_set");
          if (!mountedRef.current) return;
          confirmNonce = intent.nonce;
        }
        if (!isDbStillValid(getDbGuard(), pendingConfirm.expectedDb, gen, pendingConfirm.snapshot.db, db)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }

        const op: RedisWriteOp = { kind: "string_set", text: restoredValue };
        await api.redisUpdate(sid, {
          db: pendingConfirm.snapshot.db,
          keyId,
          token: pendingConfirm.snapshot.token,
          op,
          confirmNonce,
        });
        if (!mountedRef.current) return;
        onSaved({ keyId, keyName, kind: "string", db: pendingConfirm.snapshot.db, gen });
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
      lineEndingBlocked,
      getDbGuard,
      db,
      gen,
      canSave,
      sid,
      keyId,
      onDeletedRemotely,
      token,
      snapshotDb,
      snapshotKeyType,
      snapshotTtlMs,
      snapshotText,
      connectionName,
      keyName,
      isProduction,
      byteLength,
      ask,
      restoredValue,
      onSaved,
    ],
  );

  const recreateKey = useCallback(async () => {
    if (saving || loading || isOverLimit || lineEndingBlocked) return;
    if (!isDbStillValid(getDbGuard(), db, gen)) {
      setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
      return;
    }

    const target = formatWriteTarget(connectionName, db, keyName, keyId, isProduction);
    const title = isProduction
      ? tf("Production · {action}", { action: t("Recreate key") })
      : t("Recreate key");
    const summary = tf(
      "Recreate this key with your draft ({count} bytes)? Original TTL will not be restored automatically.",
      { count: byteLength },
    );
    const accepted = await ask(summary, {
      title,
      kind: "danger",
      okLabel: t("Recreate key"),
      target,
      production: isProduction,
    });
    if (!accepted || !mountedRef.current) return;

    if (!isDbStillValid(getDbGuard(), db, gen)) {
      setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      let confirmNonce: string | undefined;
      if (isProduction) {
        const intent = await api.redisWriteIntent(sid, db, keyId, "create_key");
        if (!mountedRef.current) return;
        confirmNonce = intent.nonce;
      }
      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }

      await api.redisCreateKey({
        sid,
        db,
        key: keyName,
        keyId,
        value: { kind: "string", text: restoredValue },
        ttlMs: null,
        confirmNonce,
      });
      if (!mountedRef.current) return;
      onSaved({ keyId, keyName, kind: "string", db, gen, recreated: true });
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
  }, [
    saving,
    loading,
    isOverLimit,
    lineEndingBlocked,
    getDbGuard,
    db,
    gen,
    connectionName,
    keyName,
    keyId,
    isProduction,
    byteLength,
    ask,
    sid,
    restoredValue,
    onSaved,
  ]);

  const handleFormatJson = () => {
    if (lineEndingBlocked) return;
    const res = formatJsonText(draft);
    if (res.ok) {
      setDraft(res.text);
      setJsonError(null);
    } else {
      setJsonError(t("Invalid JSON syntax."));
    }
  };

  const title = (
    <>
      <span className={`rtype t-${snapshotKeyType}`}>{snapshotKeyType === "string" ? "str" : snapshotKeyType}</span>
      <span className="redis-edit-head-key" title={keyName}>
        {keyName}
      </span>
      <span className="redis-db-pill">db{snapshotDb}</span>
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
          disabled={!isDirty || saving || loading || lineEndingBlocked}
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
          recreateDisabled={isOverLimit || lineEndingBlocked}
          copiedDraft={copiedDraft}
          onReloadLatest={() => void loadSnapshot("reload")}
          onCopyDraft={() => copyDraft(restoredValue)}
          onOverwrite={() => void submitWrite(true)}
          onRecreate={deletedRemotely ? () => void recreateKey() : undefined}
        />
      )}

      {dbMismatchOnSnap && (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{tf("Key database mismatch (expected db{expected}, got db{actual}).", { expected: db, actual: snapshotDb })}</span>
        </div>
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
          {lineEndingBlocked && (
            <div className="redis-edit-error-banner" role="alert" data-line-ending-blocked={lineEndingStyle}>
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{lineEndingBlockedMessage(lineEndingStyle)}</span>
            </div>
          )}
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
                disabled={saving || lineEndingBlocked}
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
            disabled={saving || lineEndingBlocked}
            readOnly={lineEndingBlocked}
            spellCheck={false}
            aria-label={t("Edit key")}
            aria-invalid={isOverLimit || jsonError !== null ? "true" : undefined}
            onChange={(e) => {
              if (lineEndingBlocked) return;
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
          <p className="redis-edit-note">
            {t("Existing TTL is preserved")}
            {lineEndingStyle === "crlf" ? ` · ${t("CRLF line endings are preserved on save.")}` : ""}
          </p>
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
  const [snapshot, setSnapshot] = useState<LockedTtlSnapshot | null>(null);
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

  const applySnapshotDraft = useCallback((ttlMs: number) => {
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
        if (snap.reason === "not_found") {
          setSnapshot(null);
          if (loadMode === "reload") {
            setDeletedRemotely(true);
            setConflict(null);
          } else {
            setSnapshotBlocked("not_found");
          }
          onDeletedRemotely(keyId, gen);
          return;
        }
        const locked: LockedTtlSnapshot = {
          db: snap.db,
          keyType: snap.keyType,
          ttlMs: snap.ttlMs,
          token: snap.token,
        };
        if (snap.reason === "server_too_old" || snap.reason === "too_large") {
          if (loadMode === "reload") {
            setErrorMsg(ttlBlockedReasonMessage(snap.reason, snap.keyType));
            setSnapshot(null);
            setConflict(null);
            setDeletedRemotely(false);
          } else {
            setSnapshot(locked);
            setSnapshotBlocked(snap.reason);
            setConflict(null);
            setDeletedRemotely(false);
          }
          return;
        }
        setSnapshot(locked);
        setSnapshotBlocked(null);
        setSnapshotError(null);
        setConflict(null);
        setDeletedRemotely(false);
        applySnapshotDraft(snap.ttlMs);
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
    [sid, db, keyId, gen, onDeletedRemotely, applySnapshotDraft],
  );

  useEffect(() => {
    void loadSnapshot("initial");
    // Load snapshot once on modal mount for this key/db.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid, db, keyId]);

  const parsedTtl = useMemo(() => parseTtlSeconds(secondsInput), [secondsInput]);
  const displayType = snapshot?.keyType ?? keyType;
  const displayDb = snapshot?.db ?? db;
  const typeChanged = snapshot !== null && snapshot.keyType !== keyType;
  const dbMismatchOnSnap = snapshot !== null && snapshot.db !== db;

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
    snapshot !== null &&
    !dbMismatchOnSnap &&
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

      // Lock snapshot BEFORE opening confirmation dialog; never silently re-fetch after confirm.
      let lockedSnap: LockedTtlSnapshot;
      if (isOverwrite) {
        setSaving(true);
        setErrorMsg(null);
        let fresh;
        try {
          fresh = await api.redisEditSnapshot(sid, db, keyId);
        } catch (e) {
          if (!mountedRef.current) return;
          setSaving(false);
          setErrorMsg(parseRedisEditError(e).message);
          return;
        }
        if (!mountedRef.current) return;
        setSaving(false);
        if (fresh.reason === "not_found") {
          setDeletedRemotely(true);
          setConflict(null);
          onDeletedRemotely(keyId, gen);
          return;
        }
        if (fresh.reason === "server_too_old" || fresh.reason === "too_large") {
          setErrorMsg(ttlBlockedReasonMessage(fresh.reason, fresh.keyType));
          return;
        }
        lockedSnap = {
          db: fresh.db,
          keyType: fresh.keyType,
          ttlMs: fresh.ttlMs,
          token: fresh.token,
        };
        setSnapshot(lockedSnap);
        if (!isDbStillValid(getDbGuard(), db, gen, lockedSnap.db, db)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }
      } else {
        if (!snapshot) return;
        lockedSnap = snapshot;
      }

      const pendingConfirm = { snapshot: lockedSnap, expectedDb: db };
      const targetTypeChanged = pendingConfirm.snapshot.keyType !== keyType;
      const target = formatWriteTarget(connectionName, pendingConfirm.snapshot.db, keyName, keyId, isProduction);
      if (isOverwrite || isProduction || targetTypeChanged) {
        const title = isOverwrite
          ? isProduction
            ? tf("Production · {action}", { action: t("Overwrite TTL") })
            : t("Overwrite TTL")
          : isProduction
            ? tf("Production · {action}", { action: t("Update TTL") })
            : t("Confirm key type change");
        const baseSummary =
          mode === "persist"
            ? isOverwrite
              ? tf("Overwrite remote {type} key TTL and remove expiration (PERSIST).", {
                  type: pendingConfirm.snapshot.keyType,
                })
              : tf("Remove expiration (PERSIST) on {type} key. The key will no longer expire.", {
                  type: pendingConfirm.snapshot.keyType,
                })
            : parsedTtl.ok
              ? isOverwrite
                ? tf("Overwrite remote {type} key TTL and set it to {seconds}s (= {breakdown}).", {
                    type: pendingConfirm.snapshot.keyType,
                    seconds: parsedTtl.seconds,
                    breakdown: formatTtlBreakdown(parsedTtl.seconds),
                  })
                : tf("Set TTL on {type} key to {seconds}s (= {breakdown}).", {
                    type: pendingConfirm.snapshot.keyType,
                    seconds: parsedTtl.seconds,
                    breakdown: formatTtlBreakdown(parsedTtl.seconds),
                  })
              : "";
        const summary = targetTypeChanged
          ? `${tf("Key type changed from {from} to {to}. Review before saving.", {
              from: keyType,
              to: pendingConfirm.snapshot.keyType,
            })} ${baseSummary}`
          : baseSummary;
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

      // Strictly abort if live DB drifted while confirmation dialog was open (0 write IPCs).
      if (!isDbStillValid(getDbGuard(), pendingConfirm.expectedDb, gen, pendingConfirm.snapshot.db, db)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }

      setSaving(true);
      setErrorMsg(null);
      try {
        let confirmNonce: string | undefined;
        if (isProduction) {
          const intent = await api.redisWriteIntent(sid, pendingConfirm.snapshot.db, keyId, opKind);
          if (!mountedRef.current) return;
          confirmNonce = intent.nonce;
        }
        if (!isDbStillValid(getDbGuard(), pendingConfirm.expectedDb, gen, pendingConfirm.snapshot.db, db)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }

        await api.redisUpdate(sid, {
          db: pendingConfirm.snapshot.db,
          keyId,
          token: pendingConfirm.snapshot.token,
          op,
          confirmNonce,
        });
        if (!mountedRef.current) return;
        onSaved({ keyId, keyName, kind: "ttl", db: pendingConfirm.snapshot.db, gen });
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
      sid,
      keyId,
      onDeletedRemotely,
      snapshot,
      keyType,
      connectionName,
      keyName,
      isProduction,
      ask,
      onSaved,
    ],
  );

  const currentSummary = snapshot ? summarizeCurrentTtl(snapshot.ttlMs) : null;

  const title = (
    <>
      <span>{t("Edit TTL")}</span>
      <span className="redis-db-pill">db{displayDb}</span>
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

      {dbMismatchOnSnap && (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{tf("Key database mismatch (expected db{expected}, got db{actual}).", { expected: db, actual: displayDb })}</span>
        </div>
      )}

      {typeChanged && !hasConflictBanner && (
        <div className="redis-edit-conflict" role="alert" data-type-changed="true">
          <div className="redis-edit-conflict-head">
            <AlertTriangle size={16} aria-hidden="true" />
            <div className="redis-edit-conflict-copy">
              <strong>
                {tf("Key type changed from {from} to {to}. Review before saving.", {
                  from: keyType,
                  to: displayType,
                })}
              </strong>
            </div>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="redis-ttl-summary">
        <div className="redis-ttl-summary-key" title={keyName}>
          <span className={`rtype t-${displayType}`}>
            {displayType === "string" ? "str" : displayType === "stream" ? "strm" : displayType}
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
          <span>{ttlBlockedReasonMessage(snapshotBlocked, displayType)}</span>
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

interface LockedCollectionSnapshot {
  db: number;
  keyType: "hash" | "set" | "zset" | "list";
  ttlMs: number;
  token: string;
  value: RedisCollectionEditValue;
}

type CollectionDraftRows = {
  hash: RedisHashDraftRow[];
  list: RedisListDraftRow[];
  set: RedisSetDraftRow[];
  zset: RedisZsetDraftRow[];
};

const EMPTY_COLLECTION_ROWS: CollectionDraftRows = {
  hash: [],
  list: [],
  set: [],
  zset: [],
};

export function RedisEditCollectionModal({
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
}: CommonProps & { keyType: "hash" | "set" | "zset" | "list" }) {
  const { ask } = useFeedbackDialog();
  const { copied: copiedDraft, copy: copyDraft } = useCopyDraft();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [snapshotDb, setSnapshotDb] = useState(db);
  const [snapshotKeyType, setSnapshotKeyType] = useState<string>(keyType);
  const [snapshotTtlMs, setSnapshotTtlMs] = useState(-1);
  const [baselineValue, setBaselineValue] = useState<RedisCollectionEditValue | null>(null);
  const [baselineRows, setBaselineRows] = useState<CollectionDraftRows>(EMPTY_COLLECTION_ROWS);
  const [rows, setRows] = useState<CollectionDraftRows>(EMPTY_COLLECTION_ROWS);
  const [hasCrlf, setHasCrlf] = useState(false);
  const [unsafeLineEnding, setUnsafeLineEnding] = useState<"cr" | "mixed" | null>(null);
  const [snapshotBlocked, setSnapshotBlocked] = useState<RedisEditReason | null>(null);
  const [snapshotBlockedType, setSnapshotBlockedType] = useState<string>(keyType);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [deletedRemotely, setDeletedRemotely] = useState(false);

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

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
      setShowErrors(false);
      try {
        const snap = await api.redisEditSnapshot(sid, db, keyId);
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        setToken(snap.token);
        setSnapshotDb(snap.db);
        setSnapshotKeyType(snap.keyType);
        setSnapshotTtlMs(snap.ttlMs);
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
        if (snap.keyType !== keyType) {
          const msg = tf("Key type changed from {from} to {to}. Reload the latest value to edit the new type.", {
            from: keyType,
            to: snap.keyType,
          });
          if (mode === "reload") {
            setErrorMsg(msg);
            setToken(null);
            setConflict(null);
            setDeletedRemotely(false);
          } else {
            setSnapshotBlocked("unsupported_type");
            setSnapshotBlockedType(snap.keyType);
            setErrorMsg(msg);
            setConflict(null);
            setDeletedRemotely(false);
          }
          return;
        }
        if (!snap.editable || !snap.value || snap.value.kind !== keyType) {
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
        const collectionVal = snap.value as RedisCollectionEditValue;
        const inspection = inspectCollectionLineEndings(collectionVal);
        const converted = collectionValueToDraftRows(collectionVal);
        if (!inspection.safe) {
          if (mode === "reload") {
            setErrorMsg(collectionLineEndingBlockedMessage(inspection.style));
            setToken(null);
            setConflict(null);
            setDeletedRemotely(false);
          } else {
            setSnapshotBlocked(null);
            setSnapshotBlockedType(snap.keyType);
            setSnapshotError(null);
            setConflict(null);
            setDeletedRemotely(false);
            setBaselineValue(collectionVal);
            setBaselineRows(converted);
            setRows(converted);
            setHasCrlf(false);
            setUnsafeLineEnding(inspection.style);
          }
          return;
        }
        setSnapshotBlocked(null);
        setSnapshotBlockedType(snap.keyType);
        setSnapshotError(null);
        setConflict(null);
        setDeletedRemotely(false);
        setBaselineValue(collectionVal);
        setBaselineRows(converted);
        setRows(converted);
        setHasCrlf(inspection.hasCrlf);
        setUnsafeLineEnding(null);
      } catch (e) {
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        const parsed = parseRedisEditError(e);
        if (mode === "initial") setSnapshotError(parsed.message);
        else setErrorMsg(parsed.message);
      } finally {
        if (mountedRef.current && reqSeqRef.current === seq) {
          if (mode === "initial") setLoading(false);
          else setSaving(false);
        }
      }
    },
    [sid, db, keyId, keyType, gen, onDeletedRemotely],
  );

  useEffect(() => {
    void loadSnapshot("initial");
    // Load snapshot once on modal mount for this key/db.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid, db, keyId]);

  const hashValidation = useMemo(() => validateRedisHashDraft(rows.hash), [rows.hash]);
  const listValidation = useMemo(() => validateRedisListDraft(rows.list), [rows.list]);
  const setValidation = useMemo(() => validateRedisSetDraft(rows.set), [rows.set]);
  const zsetValidation = useMemo(() => validateRedisZsetDraft(rows.zset), [rows.zset]);

  const { currentValue, validationOk } = useMemo((): {
    currentValue: RedisCollectionEditValue;
    validationOk: boolean;
  } => {
    switch (keyType) {
      case "hash":
        return { currentValue: { kind: "hash", entries: hashValidation.entries }, validationOk: hashValidation.ok };
      case "list":
        return { currentValue: { kind: "list", items: listValidation.items }, validationOk: listValidation.ok };
      case "set":
        return { currentValue: { kind: "set", members: setValidation.members }, validationOk: setValidation.ok };
      case "zset":
        return { currentValue: { kind: "zset", entries: zsetValidation.entries }, validationOk: zsetValidation.ok };
    }
  }, [keyType, hashValidation, listValidation, setValidation, zsetValidation]);

  const lineEndingBlocked = unsafeLineEnding !== null;
  const isDirty = useMemo(() => {
    if (
      loading ||
      snapshotError !== null ||
      lineEndingBlocked ||
      snapshotBlocked !== null ||
      baselineValue === null
    ) {
      return false;
    }
    return !isCollectionValueEqual(currentValue, baselineValue);
  }, [loading, snapshotError, lineEndingBlocked, snapshotBlocked, baselineValue, currentValue]);

  const dbMismatchOnSnap = snapshotDb !== db;
  const hasConflictBanner = conflict !== null || deletedRemotely;
  const canSave =
    !loading &&
    !saving &&
    snapshotBlocked === null &&
    snapshotError === null &&
    !lineEndingBlocked &&
    !dbMismatchOnSnap &&
    token !== null &&
    !hasConflictBanner &&
    validationOk &&
    isDirty;

  const submitWrite = useCallback(
    async (isOverwrite: boolean) => {
      if (saving || loading || lineEndingBlocked) return;
      if (!validationOk) {
        setShowErrors(true);
        return;
      }
      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }
      if (!isOverwrite && !canSave) return;

      let lockedSnap: LockedCollectionSnapshot;
      if (isOverwrite) {
        setSaving(true);
        setErrorMsg(null);
        let fresh;
        try {
          fresh = await api.redisEditSnapshot(sid, db, keyId);
        } catch (e) {
          if (!mountedRef.current) return;
          setSaving(false);
          setErrorMsg(parseRedisEditError(e).message);
          return;
        }
        if (!mountedRef.current) return;
        setSaving(false);
        setToken(fresh.token);
        setSnapshotDb(fresh.db);
        setSnapshotKeyType(fresh.keyType);
        setSnapshotTtlMs(fresh.ttlMs);
        if (fresh.reason === "not_found") {
          setDeletedRemotely(true);
          setConflict(null);
          onDeletedRemotely(keyId, gen);
          return;
        }
        if (fresh.keyType !== keyType) {
          setErrorMsg(
            tf("Key type changed from {from} to {to}. Reload the latest value to edit the new type.", {
              from: keyType,
              to: fresh.keyType,
            }),
          );
          return;
        }
        if (!fresh.editable || !fresh.value || fresh.value.kind !== keyType) {
          setErrorMsg(blockedReasonMessage(fresh.reason ?? "unsupported_type", fresh.keyType));
          return;
        }
        const freshInspection = inspectCollectionLineEndings(fresh.value);
        if (!freshInspection.safe) {
          setErrorMsg(collectionLineEndingBlockedMessage(freshInspection.style));
          return;
        }
        if (!isDbStillValid(getDbGuard(), db, gen, fresh.db, db)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }
        lockedSnap = {
          db: fresh.db,
          keyType,
          ttlMs: fresh.ttlMs,
          token: fresh.token,
          value: fresh.value as RedisCollectionEditValue,
        };
      } else {
        if (token === null || baselineValue === null) return;
        lockedSnap = {
          db: snapshotDb,
          keyType,
          ttlMs: snapshotTtlMs,
          token,
          value: baselineValue,
        };
      }

      const pendingConfirm = { snapshot: lockedSnap, expectedDb: db };
      const detail = collectionDetailLabel(currentValue);
      const target = formatWriteTarget(connectionName, pendingConfirm.snapshot.db, keyName, keyId, isProduction);
      if (isOverwrite || isProduction) {
        const title = isOverwrite
          ? isProduction
            ? tf("Production · {action}", { action: t("Overwrite key") })
            : t("Overwrite key")
          : tf("Production · {action}", { action: t("Save Redis key") });
        const summary = isOverwrite
          ? tf("Overwrite the remote {type} value with your draft ({detail}). Existing TTL is preserved.", {
              type: keyType,
              detail,
            })
          : tf("Save {type} key ({detail}). Existing TTL is preserved.", {
              type: keyType,
              detail,
            });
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

      if (!isDbStillValid(getDbGuard(), pendingConfirm.expectedDb, gen, pendingConfirm.snapshot.db, db)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }

      setSaving(true);
      setErrorMsg(null);
      try {
        let confirmNonce: string | undefined;
        if (isProduction) {
          const intent = await api.redisWriteIntent(
            sid,
            pendingConfirm.snapshot.db,
            keyId,
            collectionOpKind(keyType),
          );
          if (!mountedRef.current) return;
          confirmNonce = intent.nonce;
        }
        if (!isDbStillValid(getDbGuard(), pendingConfirm.expectedDb, gen, pendingConfirm.snapshot.db, db)) {
          setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
          return;
        }

        await api.redisUpdate(sid, {
          db: pendingConfirm.snapshot.db,
          keyId,
          token: pendingConfirm.snapshot.token,
          op: collectionValueToOp(currentValue),
          confirmNonce,
        });
        if (!mountedRef.current) return;
        onSaved({ keyId, keyName, kind: keyType, db: pendingConfirm.snapshot.db, gen });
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
      lineEndingBlocked,
      validationOk,
      getDbGuard,
      db,
      gen,
      canSave,
      sid,
      keyId,
      keyType,
      onDeletedRemotely,
      token,
      baselineValue,
      snapshotDb,
      snapshotTtlMs,
      currentValue,
      connectionName,
      keyName,
      isProduction,
      ask,
      onSaved,
    ],
  );

  const recreateKey = useCallback(async () => {
    if (saving || loading || lineEndingBlocked) return;
    if (!validationOk) {
      setShowErrors(true);
      return;
    }
    if (!isDbStillValid(getDbGuard(), db, gen)) {
      setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
      return;
    }

    const detail = collectionDetailLabel(currentValue);
    const target = formatWriteTarget(connectionName, db, keyName, keyId, isProduction);
    const title = isProduction
      ? tf("Production · {action}", { action: t("Recreate key") })
      : t("Recreate key");
    const summary = tf(
      "Recreate this {type} key with your draft ({detail})? Original TTL will not be restored automatically.",
      { type: keyType, detail },
    );
    const accepted = await ask(summary, {
      title,
      kind: "danger",
      okLabel: t("Recreate key"),
      target,
      production: isProduction,
    });
    if (!accepted || !mountedRef.current) return;

    if (!isDbStillValid(getDbGuard(), db, gen)) {
      setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
      return;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      let confirmNonce: string | undefined;
      if (isProduction) {
        const intent = await api.redisWriteIntent(sid, db, keyId, "create_key");
        if (!mountedRef.current) return;
        confirmNonce = intent.nonce;
      }
      if (!isDbStillValid(getDbGuard(), db, gen)) {
        setErrorMsg(t("Database changed while editing. Review the target database and reopen this key to save."));
        return;
      }

      await api.redisCreateKey({
        sid,
        db,
        key: keyName,
        keyId,
        value: currentValue,
        ttlMs: null,
        confirmNonce,
      });
      if (!mountedRef.current) return;
      onSaved({ keyId, keyName, kind: keyType, db, gen, recreated: true });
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
  }, [
    saving,
    loading,
    lineEndingBlocked,
    validationOk,
    getDbGuard,
    db,
    gen,
    currentValue,
    connectionName,
    keyName,
    keyId,
    isProduction,
    keyType,
    ask,
    sid,
    onSaved,
  ]);

  const handleShortcut = useCallback(() => {
    if (canSave) void submitWrite(false);
  }, [canSave, submitWrite]);

  const title = (
    <>
      <span className={`rtype t-${snapshotKeyType}`}>{snapshotKeyType}</span>
      <span className="redis-edit-head-key" title={keyName}>
        {keyName}
      </span>
      <span className="redis-db-pill">db{snapshotDb}</span>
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
          disabled={!isDirty || saving || loading || lineEndingBlocked}
          onClick={() => {
            setRows(baselineRows);
            setShowErrors(false);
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

  const editorDisabled = saving || lineEndingBlocked;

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
          recreateDisabled={!validationOk || lineEndingBlocked}
          copiedDraft={copiedDraft}
          onReloadLatest={() => void loadSnapshot("reload")}
          onCopyDraft={() => copyDraft(serializeRedisDraft(currentValue))}
          onOverwrite={() => void submitWrite(true)}
          onRecreate={deletedRemotely ? () => void recreateKey() : undefined}
        />
      )}

      {dbMismatchOnSnap && (
        <div className="redis-edit-error-banner" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{tf("Key database mismatch (expected db{expected}, got db{actual}).", { expected: db, actual: snapshotDb })}</span>
        </div>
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
          {unsafeLineEnding && (
            <div className="redis-edit-error-banner" role="alert" data-line-ending-blocked={unsafeLineEnding}>
              <AlertTriangle size={15} aria-hidden="true" />
              <span>{collectionLineEndingBlockedMessage(unsafeLineEnding)}</span>
            </div>
          )}
          {keyType === "hash" && (
            <RedisHashValueEditor
              rows={rows.hash}
              validation={hashValidation}
              disabled={editorDisabled}
              showErrors={showErrors || isDirty}
              onChange={(next) => {
                if (lineEndingBlocked) return;
                setRows((prev) => ({ ...prev, hash: next }));
              }}
              onSubmitShortcut={handleShortcut}
            />
          )}
          {keyType === "list" && (
            <RedisListValueEditor
              rows={rows.list}
              validation={listValidation}
              disabled={editorDisabled}
              onChange={(next) => {
                if (lineEndingBlocked) return;
                setRows((prev) => ({ ...prev, list: next }));
              }}
              onSubmitShortcut={handleShortcut}
            />
          )}
          {keyType === "set" && (
            <RedisSetValueEditor
              rows={rows.set}
              validation={setValidation}
              disabled={editorDisabled}
              onChange={(next) => {
                if (lineEndingBlocked) return;
                setRows((prev) => ({ ...prev, set: next }));
              }}
              onSubmitShortcut={handleShortcut}
            />
          )}
          {keyType === "zset" && (
            <RedisZsetValueEditor
              rows={rows.zset}
              validation={zsetValidation}
              disabled={editorDisabled}
              onChange={(next) => {
                if (lineEndingBlocked) return;
                setRows((prev) => ({ ...prev, zset: next }));
              }}
              onSubmitShortcut={handleShortcut}
            />
          )}
          <p className="redis-edit-note">
            {t("Existing TTL is preserved")}
            {hasCrlf ? ` · ${t("CRLF line endings are preserved on save.")}` : ""}
          </p>
        </>
      )}
    </Modal>
  );
}
