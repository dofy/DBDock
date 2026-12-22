import { t, tf, tfPlural } from "../i18n";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
} from "react";
import { flushSync } from "react-dom";
import { useFeedbackDialog } from "./FeedbackDialog";
import { RedisCreateKeyModal } from "./RedisCreateKeyModal";
import {
  RedisEditCollectionModal,
  RedisEditStringModal,
  RedisTtlModal,
  type RedisDbGuard,
  type RedisEditModalKind,
} from "./RedisEditModals";
import { useToast } from "./Toast";
import {
  getRedisCreateKeyState,
  getRedisToolbarState,
  MAX_CREATE_ITEMS,
  REDIS_EDITABLE_COMPOUND_TYPES,
  type EditDisableReason,
  type TtlDisableReason,
} from "../redisEditHelpers";
import { ResultEmpty } from "./DataGrid";
import { EnvBadge } from "./Home";
import { isImeKey, topLayer } from "../layers";
import { useSettings } from "../settings";
import { api, errText, type KeyInfo, type KeyValue, type RedisCreateKeyResult, type SessionInfo } from "../api";
import {
  NOSQL_SPLIT_KEYS,
  REDIS_CONSOLE_HARD_MAX_HEIGHT,
  REDIS_CONSOLE_MIN_HEIGHT,
  REDIS_MIN_KEY_PANE_HEIGHT,
  SIDEBAR_HARD_MAX_WIDTH,
  SIDEBAR_MAX_RATIO,
  SIDEBAR_MIN_MAIN_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useNosqlSplit,
} from "../nosqlSplit";
import {
  buildRedisPrefixTree,
  classifyRedisCommand,
  collectRedisFolderPaths,
  computeVirtualWindow,
  computeVisibleRange,
  DEFAULT_REDIS_DELIMITER,
  extractCompoundRows,
  filterCompoundRows,
  flattenRedisFlat,
  flattenRedisTree,
  formatKeyValueForCopy,
  formatRedisTtl,
  isRedisKeyMissingError,
  mergeRedisKeys,
  parseRedisCommandMeta,
  REDIS_KEY_ROW_HEIGHT,
  REDIS_MEMBER_ROW_HEIGHT,
  type RedisFlatRow,
} from "../redisData";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Database,
  Eraser,
  Folder,
  FolderOpen,
  List,
  ListTree,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";

type DirtyTabState = "dirty" | "busy" | "query";
type DirtyTabsRef = MutableRefObject<Map<string, Map<string, DirtyTabState>>>;

interface Props {
  session: SessionInfo;
  connectionName?: string;
  env?: string;
  dirtyTabs?: DirtyTabsRef;
  showTabNumbers?: boolean;
}

const UNKNOWN_DB_VALUE = "__unknown__";

type CliNoticeState = { kind: "wait-switch" | "db-unknown" | "stale-confirm" } | null;
type FocusRecoverySource = "db-select" | "scan-retry" | "empty-retry" | null;

function isFocusableVisible(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if ("disabled" in el && (el as HTMLButtonElement | HTMLSelectElement | HTMLInputElement).disabled) return false;
  if (el.closest('[hidden], [aria-hidden="true"]')) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isDisabledInWorkspace(root: HTMLElement | null, el: Element | null): boolean {
  if (!root || !(el instanceof HTMLElement) || !root.contains(el)) return false;
  return "disabled" in el && Boolean((el as HTMLButtonElement | HTMLSelectElement | HTMLInputElement).disabled);
}

function tryFocusFirst(candidates: Array<HTMLElement | null>): boolean {
  for (const el of candidates) {
    if (!isFocusableVisible(el)) continue;
    el.focus({ preventScroll: true });
    if (document.activeElement === el) return true;
  }
  return false;
}

interface ConsoleLine {
  db: number;
  cmd: string;
  out: string;
  error?: boolean;
  warning?: string;
}

function fmtReply(v: unknown, indent = ""): string {
  if (v === null) return `${indent}(nil)`;
  if (typeof v === "number") return `${indent}(integer) ${v}`;
  if (typeof v === "string") return `${indent}"${v}"`;
  if (typeof v === "boolean") return `${indent}(boolean) ${v}`;
  if (Array.isArray(v)) {
    if (!v.length) return `${indent}(empty array)`;
    return v
      .map((x, i) => {
        const nested = Array.isArray(x) ? `\n${fmtReply(x, indent + "   ")}` : ` ${fmtReply(x)}`;
        return `${indent}${i + 1})${nested}`;
      })
      .join("\n");
  }
  return `${indent}${JSON.stringify(v)}`;
}

function useVirtualViewport(
  ref: React.RefObject<HTMLDivElement | null>,
  onUserScroll?: () => void,
) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(360);
  const rafRef = useRef<number | null>(null);
  const programmaticRef = useRef(false);
  const onUserScrollRef = useRef(onUserScroll);
  onUserScrollRef.current = onUserScroll;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, [ref]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const onScroll = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    if (programmaticRef.current) {
      programmaticRef.current = false;
    } else {
      onUserScrollRef.current?.();
    }
    const next = el.scrollTop;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      setScrollTop(next);
    });
  }, [ref]);

  const syncScrollTop = useCallback(
    (next: number) => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      const clamped = Math.max(0, next);
      const el = ref.current;
      if (el && Math.abs(el.scrollTop - clamped) > 0.5) {
        const before = el.scrollTop;
        el.scrollTop = clamped;
        if (Math.abs(el.scrollTop - before) > 0.5) programmaticRef.current = true;
      }
      setScrollTop(el ? el.scrollTop : clamped);
    },
    [ref],
  );

  return { scrollTop, viewportHeight, onScroll, syncScrollTop };
}

function KV({
  rows,
  total,
  head,
  memberFilter,
  onClearFilter,
}: {
  rows: string[][];
  total: number;
  head: string[];
  memberFilter: string;
  onClearFilter: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const { scrollTop, viewportHeight, onScroll, syncScrollTop } = useVirtualViewport(scrollRef);
  const win = useMemo(
    () => computeVirtualWindow(rows.length, scrollTop, viewportHeight, REDIS_MEMBER_ROW_HEIGHT, 10, REDIS_MEMBER_ROW_HEIGHT),
    [rows.length, scrollTop, viewportHeight],
  );

  useEffect(() => {
    const el = scrollRef.current;
    const maxScroll = el && el.scrollHeight > 0
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : Math.max(0, rows.length * REDIS_MEMBER_ROW_HEIGHT + REDIS_MEMBER_ROW_HEIGHT - viewportHeight);
    if (scrollTop > maxScroll) syncScrollTop(maxScroll);
  }, [rows.length, scrollTop, viewportHeight, syncScrollTop]);

  if (!rows.length) {
    return (
      <ResultEmpty
        title={memberFilter ? t("No matching members") : t("No items")}
        detail={memberFilter ? t("Clear the filter to show all members.") : undefined}
        action={
          memberFilter ? (
            <button type="button" onClick={onClearFilter}>
              {t("Clear filter")}
            </button>
          ) : undefined
        }
      />
    );
  }

  return (
    <div ref={scrollRef} className="grid-scroll nosql-virtual-scroll" onScroll={onScroll} data-total-members={total}>
      <table className="grid redis-kv-windowed">
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {win.topSpacer > 0 && (
            <tr className="nosql-spacer-row" aria-hidden="true">
              <td colSpan={head.length} style={{ height: win.topSpacer }} />
            </tr>
          )}
          {rows.slice(win.start, win.end).map((r, offset) => {
            const idx = win.start + offset;
            return (
              <tr key={idx}>
                {r.map((c, j) => (
                  <td key={j} className={j === 0 ? "key-col" : ""} title={c}>
                    {c}
                  </td>
                ))}
              </tr>
            );
          })}
          {win.bottomSpacer > 0 && (
            <tr className="nosql-spacer-row" aria-hidden="true">
              <td colSpan={head.length} style={{ height: win.bottomSpacer }} />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function ValueView({
  kv,
  memberFilter,
  onMemberFilterChange,
}: {
  kv: KeyValue;
  memberFilter: string;
  onMemberFilterChange: (next: string) => void;
}) {
  const compoundRows = useMemo(() => extractCompoundRows(kv), [kv]);
  const filteredRows = useMemo(
    () => (compoundRows ? filterCompoundRows(compoundRows, memberFilter) : null),
    [compoundRows, memberFilter],
  );

  if (compoundRows && filteredRows) {
    const head =
      kv.type === "hash"
        ? [t("field"), t("value")]
        : kv.type === "zset"
          ? [t("member"), t("score")]
          : kv.type === "stream"
            ? [t("id"), t("fields")]
            : [kv.type === "list" ? t("index") : "#", t("value")];

    return (
      <div className="redis-compound-wrap">
        <div className="redis-member-filter">
          <span className="nosql-input-wrap">
            <input
              value={memberFilter}
              onChange={(e) => onMemberFilterChange(e.target.value)}
              placeholder={t("Filter members")}
              aria-label={t("Filter members")}
              spellCheck={false}
            />
            {memberFilter && (
              <button
                type="button"
                className="nosql-input-clear"
                aria-label={t("Clear filter")}
                onClick={() => onMemberFilterChange("")}
              >
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </span>
          <span className="muted small redis-member-count">
            {memberFilter.trim()
              ? tf("{shown} / {total}", { shown: filteredRows.length, total: compoundRows.length })
              : tfPlural(compoundRows.length, "{count} item", "{count} items", { count: compoundRows.length })}
          </span>
        </div>
        <KV
          rows={filteredRows}
          total={compoundRows.length}
          head={head}
          memberFilter={memberFilter.trim()}
          onClearFilter={() => onMemberFilterChange("")}
        />
      </div>
    );
  }

  if (kv.type === "string") {
    const s = kv.value as string;
    let pretty: string | null = null;
    try {
      const j = JSON.parse(s);
      if (typeof j === "object" && j !== null) pretty = JSON.stringify(j, null, 2);
    } catch {
      /* not JSON */
    }
    return <pre className="value">{pretty ?? s}</pre>;
  }

  return <pre className="value">{JSON.stringify(kv.value, null, 2)}</pre>;
}

export function RedisWorkspace({ session, connectionName, env }: Props) {
  useSettings();
  const { ask } = useFeedbackDialog();
  const toast = useToast();
  const sid = session.sessionId;
  const initialDb = Number(session.defaultSchema) || 0;
  const [db, setDb] = useState(initialDb);
  const [dbsize, setDbsize] = useState<number | null>(null);
  const [switchingDb, setSwitchingDb] = useState(false);
  const [cmdExecuting, setCmdExecuting] = useState(false);
  const [dbUnknown, setDbUnknown] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [pattern, setPattern] = useState("*");
  const [keys, setKeys] = useState<KeyInfo[]>([]);
  const keysRef = useRef<KeyInfo[]>(keys);
  keysRef.current = keys;
  // Tracks `{ db, gen, keyId }` whose remote deletion actually decremented `dbsize`
  // (so filtered-out keys never inflate `dbsize` on subsequent Recreate; consumed
  // immediately on Recreate success before async reload, B4 P2-1).
  const decrementedKeyIdsRef = useRef<Set<string>>(new Set());
  const decrementedMarker = (targetDb: number, targetGen: number, targetKeyId: string) =>
    `${targetDb}\0${targetGen}\0${targetKeyId}`;
  const [cursor, setCursor] = useState<number | null>(0);
  const [viewMode, setViewMode] = useState<"flat" | "tree">("flat");
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);

  // Decoupled left SCAN state vs right key-detail state.
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanLoading, setScanLoading] = useState(false);

  const [activeKey, setActiveKey] = useState<{ id: string; key: string } | null>(null);
  const [selected, setSelected] = useState<KeyValue | null>(null);
  const [keyLoading, setKeyLoading] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [keyGone, setKeyGone] = useState(false);
  const [memberFilter, setMemberFilter] = useState("");
  const [copiedField, setCopiedField] = useState<"key" | "value" | null>(null);
  const [activeEditModal, setActiveEditModal] = useState<{
    kind: RedisEditModalKind;
    keyId: string;
    keyName: string;
    keyType: string;
    db: number;
    gen: number;
  } | null>(null);
  const [activeCreateModal, setActiveCreateModal] = useState<{
    db: number;
    gen: number;
    trigger: "top" | "empty";
  } | null>(null);

  const [lines, setLines] = useState<ConsoleLine[]>([]);
  const [cmd, setCmd] = useState("");
  const cmdRef = useRef(cmd);
  cmdRef.current = cmd;
  const [cliNotice, setCliNotice] = useState<CliNoticeState>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [hIdx, setHIdx] = useState(-1);

  const workspaceRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const rightSplitRef = useRef<HTMLDivElement>(null);
  const consoleRef = useRef<HTMLDivElement>(null);
  const consoleEnd = useRef<HTMLDivElement>(null);
  const keyListRef = useRef<HTMLDivElement>(null);
  const dbSelectRef = useRef<HTMLSelectElement>(null);
  const scanRetryBtnRef = useRef<HTMLButtonElement>(null);
  const emptyRetryBtnRef = useRef<HTMLButtonElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const cliInputRef = useRef<HTMLInputElement>(null);
  const editBtnRef = useRef<HTMLButtonElement>(null);
  const ttlBtnRef = useRef<HTMLButtonElement>(null);
  const newKeyBtnRef = useRef<HTMLButtonElement>(null);
  const emptyNewKeyBtnRef = useRef<HTMLButtonElement>(null);
  const focusRecoveryRef = useRef<FocusRecoverySource>(null);
  const pendingFocusIdRef = useRef<string | null>(null);
  const openSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const dbGenRef = useRef(1);
  const switchOpIdRef = useRef(0);
  const dbRef = useRef(initialDb);
  const dbKnownRef = useRef(false);
  const switchingDbRef = useRef(false);
  const cmdBusyRef = useRef(false);
  const cmdExecutingRef = useRef(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

  const sidebarSplit = useNosqlSplit({
    storageKey: NOSQL_SPLIT_KEYS.redisSidebar,
    axis: "x",
    edge: "start",
    min: SIDEBAR_MIN_WIDTH,
    minOther: SIDEBAR_MIN_MAIN_WIDTH,
    hardMax: SIDEBAR_HARD_MAX_WIDTH,
    maxRatio: SIDEBAR_MAX_RATIO,
    chromeSize: 6,
    fallbackSize: 240,
    containerRef: bodyRef,
    paneRef: sidebarRef,
    enabled: sidebarOpen,
  });

  const consoleSplit = useNosqlSplit({
    storageKey: NOSQL_SPLIT_KEYS.redisConsole,
    axis: "y",
    edge: "end",
    min: REDIS_CONSOLE_MIN_HEIGHT,
    minOther: REDIS_MIN_KEY_PANE_HEIGHT,
    hardMax: REDIS_CONSOLE_HARD_MAX_HEIGHT,
    maxRatio: 0.65,
    chromeSize: 8,
    fallbackSize: 180,
    containerRef: rightSplitRef,
    paneRef: consoleRef,
  });

  const recoverWorkspaceFocus = useCallback(() => {
    const source = focusRecoveryRef.current;
    if (!source) return;
    const ws = workspaceRef.current;
    if (!ws || ws.closest("[hidden]")) {
      if (!switchingDbRef.current && !cmdExecutingRef.current) focusRecoveryRef.current = null;
      return;
    }
    if (topLayer()) {
      if (!switchingDbRef.current && !cmdExecutingRef.current) focusRecoveryRef.current = null;
      return;
    }

    const ae = document.activeElement;
    const lostOrDisabled = !ae || ae === document.body || isDisabledInWorkspace(ws, ae);
    if (switchingDbRef.current || cmdExecutingRef.current) {
      // Hold focus on the neutral workspace container while the triggering control
      // is disabled/unmounted, avoiding a BODY drop without auto-focusing the CLI.
      if (lostOrDisabled && isFocusableVisible(ws)) {
        ws.focus({ preventScroll: true });
      }
      return;
    }

    const canRecover = lostOrDisabled || ae === ws;
    if (!canRecover) {
      focusRecoveryRef.current = null;
      return;
    }

    const visibleFirstKey = sidebarOpen
      ? (keyListRef.current?.querySelector<HTMLElement>('button[tabindex="0"]') ?? null)
      : null;
    const visibleSelect = sidebarOpen ? dbSelectRef.current : null;
    const visibleScanRetry = sidebarOpen && dbUnknown ? scanRetryBtnRef.current : null;
    const visibleEmptyRetry = dbUnknown ? emptyRetryBtnRef.current : null;
    // Recovery must never move focus into a CLI input that holds unsent text.
    const cliDraft = cliInputRef.current?.value ?? cmdRef.current;
    const hasUnsentCliText = cliDraft.length > 0;
    const visibleCli = hasUnsentCliText ? null : cliInputRef.current;
    const visibleToggle = sidebarToggleRef.current;
    const fallbackTargets: Array<HTMLElement | null> = hasUnsentCliText
      ? [ws, visibleToggle]
      : [visibleCli, visibleToggle, ws];

    const candidates: Array<HTMLElement | null> =
      source === "db-select"
        ? [visibleSelect, visibleFirstKey, ...fallbackTargets]
        : source === "scan-retry"
          ? [visibleScanRetry, visibleSelect, visibleFirstKey, ...fallbackTargets]
          : [visibleEmptyRetry, visibleFirstKey, visibleSelect, ...fallbackTargets];

    if (tryFocusFirst(candidates)) {
      focusRecoveryRef.current = null;
    }
  }, [dbUnknown, sidebarOpen]);

  useLayoutEffect(() => {
    recoverWorkspaceFocus();
  }, [recoverWorkspaceFocus, switchingDb, cmdExecuting, keys.length]);

  const cancelPendingFocus = useCallback(() => {
    pendingFocusIdRef.current = null;
  }, []);

  const { scrollTop, viewportHeight, onScroll, syncScrollTop } = useVirtualViewport(keyListRef, cancelPendingFocus);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  /** Wipe all key list, cursor, and key-detail state whenever switching DB or entering dbUnknown. */
  const clearDbData = useCallback(() => {
    openSeqRef.current++;
    scanSeqRef.current++;
    pendingFocusIdRef.current = null;
    pendingFocusRestoreRef.current = null;
    keysRef.current = [];
    decrementedKeyIdsRef.current.clear();
    setKeys([]);
    setCursor(null);
    setActiveKey(null);
    setSelected(null);
    setKeyLoading(false);
    setKeyError(null);
    setKeyGone(false);
    setMemberFilter("");
    setExpandedFolders(new Set());
    setFocusedRowId(null);
    syncScrollTop(0);
  }, [syncScrollTop]);

  /** SCAN may return few keys per call; keep going until ~200 keys or the cursor ends. */
  const scan = useCallback(
    async (from: number, reset: boolean, nextPattern?: string, expectedGen?: number) => {
      if (!dbKnownRef.current || switchingDbRef.current) return;
      const effectivePattern = nextPattern ?? pattern;
      const myScanSeq = ++scanSeqRef.current;
      const myGen = expectedGen ?? dbGenRef.current;
      setScanLoading(true);
      setScanError(null);
      if (reset) syncScrollTop(0);
      try {
        let cur = from;
        const got: KeyInfo[] = [];
        do {
          const page = await api.redisScan(sid, cur, effectivePattern, 500);
          if (scanSeqRef.current !== myScanSeq || dbGenRef.current !== myGen || !dbKnownRef.current) return;
          got.push(...page.keys);
          cur = page.cursor;
        } while (cur !== 0 && got.length < 200);
        if (scanSeqRef.current !== myScanSeq || dbGenRef.current !== myGen || !dbKnownRef.current) return;
        setKeys((prev) => mergeRedisKeys(prev, got, reset));
        setCursor(cur === 0 ? null : cur);
        if (reset) syncScrollTop(0);
      } catch (e) {
        if (scanSeqRef.current !== myScanSeq || dbGenRef.current !== myGen) return;
        setScanError(errText(e));
      } finally {
        if (scanSeqRef.current === myScanSeq) setScanLoading(false);
      }
    },
    [sid, pattern, syncScrollTop],
  );

  /** Authoritative DB metadata sync (used on initial mount and Retry recovery from dbUnknown). */
  const syncDbMetadata = useCallback(async (focusSource?: FocusRecoverySource) => {
    if (cmdExecutingRef.current) return;
    if (focusSource) {
      focusRecoveryRef.current = focusSource;
    } else if (document.activeElement === scanRetryBtnRef.current) {
      focusRecoveryRef.current = "scan-retry";
    } else if (document.activeElement === emptyRetryBtnRef.current) {
      focusRecoveryRef.current = "empty-retry";
    } else if (document.activeElement === dbSelectRef.current) {
      focusRecoveryRef.current = "db-select";
    }
    const mySwitchId = ++switchOpIdRef.current;
    const myGen = ++dbGenRef.current;
    switchingDbRef.current = true;
    setSwitchingDb(true);
    setScanError(null);
    setCliNotice(null);
    clearDbData();
    let synced = false;
    try {
      const info = await api.redisSelect(sid);
      if (switchOpIdRef.current !== mySwitchId || dbGenRef.current !== myGen) return;
      dbRef.current = info.db;
      dbKnownRef.current = true;
      setDbUnknown(false);
      setDb(info.db);
      setDbsize(info.dbsize);
      synced = true;
    } catch (e) {
      if (switchOpIdRef.current !== mySwitchId) return;
      dbKnownRef.current = false;
      setDbUnknown(true);
      setDbsize(null);
      clearDbData();
      setScanError(errText(e));
    } finally {
      if (switchOpIdRef.current === mySwitchId) {
        switchingDbRef.current = false;
        setSwitchingDb(false);
        setCliNotice((prev) => (prev?.kind === "wait-switch" ? null : prev));
      }
    }
    if (synced && dbGenRef.current === myGen && dbKnownRef.current && !switchingDbRef.current) {
      await scan(0, true, undefined, myGen);
    }
  }, [sid, clearDbData, scan]);

  useEffect(() => {
    void syncDbMetadata();
    // only on session start
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);

  useEffect(() => {
    consoleEnd.current?.scrollIntoView({ block: "end" });
  }, [lines]);

  const switchDb = async (n: number) => {
    // Strictly serialize with in-flight CLI commands, deletes, or another DB switch.
    if (switchingDbRef.current || cmdExecutingRef.current) return;
    if (document.activeElement === dbSelectRef.current) {
      focusRecoveryRef.current = "db-select";
    }
    const mySwitchId = ++switchOpIdRef.current;
    const nextGen = ++dbGenRef.current;
    switchingDbRef.current = true;
    setSwitchingDb(true);
    setScanError(null);
    setCliNotice(null);
    clearDbData();
    let switched = false;
    try {
      const info = await api.redisSelect(sid, n);
      if (switchOpIdRef.current !== mySwitchId || dbGenRef.current !== nextGen) return;
      dbRef.current = info.db;
      dbKnownRef.current = true;
      setDbUnknown(false);
      setDb(info.db);
      setDbsize(info.dbsize);
      switched = true;
    } catch (e) {
      if (switchOpIdRef.current !== mySwitchId) return;
      dbKnownRef.current = false;
      setDbUnknown(true);
      setDbsize(null);
      clearDbData();
      setScanError(errText(e));
    } finally {
      if (switchOpIdRef.current === mySwitchId) {
        switchingDbRef.current = false;
        setSwitchingDb(false);
        setCliNotice((prev) => (prev?.kind === "wait-switch" ? null : prev));
      }
    }
    if (switched && dbGenRef.current === nextGen && dbKnownRef.current && !switchingDbRef.current) {
      await scan(0, true, undefined, nextGen);
    }
  };

  const open = useCallback(
    async (id: string, displayKey?: string) => {
      if (!dbKnownRef.current || switchingDbRef.current || cmdExecutingRef.current) return;
      const myGen = dbGenRef.current;
      const seqId = ++openSeqRef.current;
      const isSameKey = selected?.id === id;
      if (pendingFocusRestoreRef.current && pendingFocusRestoreRef.current.keyId !== id) {
        pendingFocusRestoreRef.current = null;
      }
      setActiveKey({ id, key: displayKey ?? selected?.key ?? id });
      setKeyLoading(true);
      setKeyError(null);
      if (!isSameKey) {
        setSelected(null);
        setKeyGone(false);
        setMemberFilter("");
      }
      try {
        const kv = await api.redisGet(sid, id);
        if (openSeqRef.current !== seqId || dbGenRef.current !== myGen || switchingDbRef.current || !dbKnownRef.current) return;
        setKeyGone(false);
        setSelected(kv);
        setActiveKey({ id: kv.id, key: kv.key });
      } catch (e) {
        if (openSeqRef.current !== seqId || dbGenRef.current !== myGen || switchingDbRef.current || !dbKnownRef.current) return;
        if (isRedisKeyMissingError(e)) {
          setSelected(null);
          setMemberFilter("");
          setKeyError(null);
          setKeyGone(true);
        } else {
          setKeyGone(false);
          setKeyError(errText(e));
        }
      } finally {
        if (openSeqRef.current === seqId && dbGenRef.current === myGen) setKeyLoading(false);
      }
    },
    [selected?.id, selected?.key, sid],
  );

  const del = async () => {
    const target = selected;
    if (!target || switchingDbRef.current || cmdExecutingRef.current || !dbKnownRef.current) return;
    const myGen = dbGenRef.current;
    const targetDb = dbRef.current;
    if (
      !(await ask(tf('Delete key "{name}"? This cannot be undone.', { name: target.key }), {
        title: t("Delete key"),
        kind: "danger",
        okLabel: t("Delete"),
        target: connectionName ? `${connectionName} · db${targetDb}` : `db${targetDb}`,
        production: env === "production",
      }))
    ) {
      return;
    }
    if (
      dbGenRef.current !== myGen ||
      dbRef.current !== targetDb ||
      switchingDbRef.current ||
      cmdExecutingRef.current ||
      !dbKnownRef.current
    ) {
      toast("error", t("Database changed while waiting for confirmation. Review the target database and run the command again."));
      return;
    }
    cmdExecutingRef.current = true;
    setCmdExecuting(true);
    try {
      await api.redisDelete(sid, target.id);
      if (dbGenRef.current !== myGen || !dbKnownRef.current) return;
      setKeys((k) => k.filter((x) => x.id !== target.id));
      setSelected(null);
      setActiveKey(null);
      setKeyError(null);
      setDbsize((n) => (n == null ? n : Math.max(0, n - 1)));
    } catch (e) {
      if (dbGenRef.current !== myGen) return;
      setKeyError(errText(e));
    } finally {
      cmdExecutingRef.current = false;
      setCmdExecuting(false);
    }
  };

  const copyText = (kind: "key" | "value", value: string) => {
    void navigator.clipboard
      ?.writeText(value)
      .then(() => {
        setCopiedField(kind);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedField(null), 1800);
        toast("ok", t("Copied"));
      })
      .catch(() => toast("error", t("Copy failed. Try again.")));
  };

  const getDbGuard = useCallback(
    (): RedisDbGuard => ({
      db: dbRef.current,
      gen: dbGenRef.current,
      dbUnknown: !dbKnownRef.current,
      switchingDb: switchingDbRef.current,
    }),
    [],
  );

  const pendingFocusRestoreRef = useRef<{
    kind: RedisEditModalKind | "create";
    keyId: string | null;
    gen: number;
    trigger?: "top" | "empty";
  } | null>(null);

  useEffect(() => {
    const pending = pendingFocusRestoreRef.current;
    if (!pending) return;
    if (pending.gen !== dbGenRef.current) {
      pendingFocusRestoreRef.current = null;
      return;
    }
    if (activeEditModal !== null || activeCreateModal !== null || keyLoading || switchingDb || cmdExecuting || topLayer()) {
      return;
    }
    const ae = document.activeElement;
    const canRestore = ae === document.body || ae === workspaceRef.current || !ae;
    if (pending.kind === "create") {
      if (pending.keyId) {
        const buttons = keyListRef.current?.querySelectorAll<HTMLButtonElement>("button[data-key-id]");
        const keyBtn = buttons ? Array.from(buttons).find((b) => b.dataset.keyId === pending.keyId) : null;
        if (keyBtn && isFocusableVisible(keyBtn)) {
          if (canRestore || ae === keyBtn) keyBtn.focus({ preventScroll: true });
          pendingFocusRestoreRef.current = null;
          return;
        }
        if (scanLoading) return;
        const fallback = isFocusableVisible(newKeyBtnRef.current)
          ? newKeyBtnRef.current
          : isFocusableVisible(emptyNewKeyBtnRef.current)
            ? emptyNewKeyBtnRef.current
            : null;
        if (fallback && (canRestore || ae === fallback)) {
          fallback.focus({ preventScroll: true });
        }
        pendingFocusRestoreRef.current = null;
        return;
      }
      const triggerEl =
        pending.trigger === "empty" ? emptyNewKeyBtnRef.current : newKeyBtnRef.current;
      const target = isFocusableVisible(triggerEl)
        ? triggerEl
        : isFocusableVisible(newKeyBtnRef.current)
          ? newKeyBtnRef.current
          : isFocusableVisible(emptyNewKeyBtnRef.current)
            ? emptyNewKeyBtnRef.current
            : null;
      if (target && (canRestore || ae === target)) {
        target.focus({ preventScroll: true });
      }
      pendingFocusRestoreRef.current = null;
      return;
    }
    // B2 P2-1: only restore Edit/TTL focus if the selected key and DB generation still match.
    if (keyGone || !selected || selected.id !== pending.keyId) {
      pendingFocusRestoreRef.current = null;
      return;
    }
    const target = pending.kind === "ttl" ? ttlBtnRef.current : editBtnRef.current;
    if (!target || !target.isConnected || target.disabled) return;
    if (canRestore || ae === target) {
      target.focus({ preventScroll: true });
    }
    pendingFocusRestoreRef.current = null;
  }, [activeEditModal, activeCreateModal, keyLoading, scanLoading, switchingDb, cmdExecuting, keyGone, selected]);

  const activeEditModalRef = useRef(activeEditModal);
  activeEditModalRef.current = activeEditModal;
  const activeCreateModalRef = useRef(activeCreateModal);
  activeCreateModalRef.current = activeCreateModal;

  const closeEditModal = useCallback(() => {
    const current = activeEditModalRef.current;
    if (current) {
      pendingFocusRestoreRef.current = {
        kind: current.kind,
        keyId: current.keyId,
        gen: current.gen,
      };
    }
    setActiveEditModal(null);
  }, []);

  const openCreateModal = useCallback((trigger: "top" | "empty") => {
    if (!dbKnownRef.current || switchingDbRef.current || cmdExecutingRef.current) return;
    setActiveCreateModal({ db: dbRef.current, gen: dbGenRef.current, trigger });
  }, []);

  const closeCreateModal = useCallback(() => {
    const current = activeCreateModalRef.current;
    if (current) {
      pendingFocusRestoreRef.current = {
        kind: "create",
        keyId: null,
        gen: current.gen,
        trigger: current.trigger,
      };
    }
    setActiveCreateModal(null);
  }, []);

  const handleKeyCreated = useCallback(
    (result: RedisCreateKeyResult, createdGen: number) => {
      setActiveCreateModal(null);
      toast("ok", t("Key created"));
      if (dbGenRef.current !== createdGen || !dbKnownRef.current || switchingDbRef.current) {
        pendingFocusRestoreRef.current = null;
        return;
      }
      pendingFocusRestoreRef.current = {
        kind: "create",
        keyId: result.keyId,
        gen: createdGen,
      };
      decrementedKeyIdsRef.current.delete(decrementedMarker(result.db, createdGen, result.keyId));
      const existed = keysRef.current.some((k) => k.id === result.keyId);
      if (!existed) {
        keysRef.current = mergeRedisKeys(
          keysRef.current,
          [{ key: result.key, id: result.keyId, type: result.keyType, ttl: -1 }],
          false,
        );
        setDbsize((n) => (n == null ? n : n + 1));
      }
      setKeys((prev) => {
        const exists = prev.some((k) => k.id === result.keyId);
        if (exists) {
          return prev.map((k) =>
            k.id === result.keyId ? { ...k, key: result.key, type: result.keyType } : k,
          );
        }
        return mergeRedisKeys(prev, [{ key: result.key, id: result.keyId, type: result.keyType, ttl: -1 }], false);
      });
      void scan(0, true, undefined, createdGen);
      void open(result.keyId, result.key);
    },
    [open, scan, toast],
  );

  const handleEditSaved = useCallback(
    ({ keyId, kind, db: savedDb, gen: savedGen, recreated }: { keyId: string; keyName: string; kind: RedisEditModalKind; db: number; gen: number; recreated?: boolean }) => {
      if (selected?.id === keyId || activeKey?.id === keyId) {
        pendingFocusRestoreRef.current = { kind, keyId, gen: savedGen };
      } else {
        pendingFocusRestoreRef.current = null;
      }
      // P2-1: Consume decremented-key marker immediately on Recreate success (before async
      // key reload) so switching keys or a failed reload never leaks or double-adjusts dbsize.
      const marker = decrementedMarker(savedDb, savedGen, keyId);
      const wasDecremented = recreated ? decrementedKeyIdsRef.current.delete(marker) : false;
      setActiveEditModal(null);
      toast("ok", recreated ? t("Key recreated") : kind === "ttl" ? t("TTL updated") : t("Key saved"));
      if (dbGenRef.current !== savedGen || !dbKnownRef.current || switchingDbRef.current) {
        pendingFocusRestoreRef.current = null;
        return;
      }
      if (recreated && wasDecremented && dbRef.current === savedDb) {
        setDbsize((n) => (n == null ? n : n + 1));
      }
      const seqId = ++openSeqRef.current;
      setKeyLoading(true);
      void api
        .redisGet(sid, keyId)
        .then((kv) => {
          if (!mountedRef.current || openSeqRef.current !== seqId || dbGenRef.current !== savedGen || switchingDbRef.current || !dbKnownRef.current) {
            return;
          }
          const existed = keysRef.current.some((k) => k.id === kv.id);
          if (recreated && !existed) {
            keysRef.current = mergeRedisKeys(
              keysRef.current,
              [{ key: kv.key, id: kv.id, type: kv.type, ttl: kv.ttl }],
              false,
            );
          }
          setKeys((prev) => {
            const exists = prev.some((k) => k.id === kv.id);
            if (exists) {
              return prev.map((k) => (k.id === kv.id ? { ...k, key: kv.key, type: kv.type, ttl: kv.ttl } : k));
            }
            if (recreated) {
              return mergeRedisKeys(prev, [{ key: kv.key, id: kv.id, type: kv.type, ttl: kv.ttl }], false);
            }
            return prev;
          });
          if (selected?.id === kv.id || activeKey?.id === kv.id) {
            setKeyGone(false);
            setKeyError(null);
            setSelected(kv);
            setActiveKey({ id: kv.id, key: kv.key });
          }
        })
        .catch((e) => {
          if (!mountedRef.current || openSeqRef.current !== seqId || dbGenRef.current !== savedGen || switchingDbRef.current || !dbKnownRef.current) {
            return;
          }
          if (isRedisKeyMissingError(e)) {
            const existed = keysRef.current.some((k) => k.id === keyId);
            if (existed) {
              keysRef.current = keysRef.current.filter((k) => k.id !== keyId);
              decrementedKeyIdsRef.current.add(decrementedMarker(savedDb, savedGen, keyId));
              setDbsize((n) => (n == null ? n : Math.max(0, n - 1)));
            }
            setKeys((prev) => prev.filter((k) => k.id !== keyId));
            if (selected?.id === keyId || activeKey?.id === keyId) {
              setSelected(null);
              setMemberFilter("");
              setKeyError(null);
              setKeyGone(true);
            }
          } else if (selected?.id === keyId || activeKey?.id === keyId) {
            setKeyError(errText(e));
          }
        })
        .finally(() => {
          if (mountedRef.current && openSeqRef.current === seqId && dbGenRef.current === savedGen) {
            setKeyLoading(false);
          }
        });
    },
    [sid, selected?.id, activeKey?.id, toast],
  );

  const handleDeletedRemotely = useCallback((keyId: string, modalGen: number) => {
    if (dbGenRef.current !== modalGen || !dbKnownRef.current) return;
    const existed = keysRef.current.some((k) => k.id === keyId);
    if (existed) {
      keysRef.current = keysRef.current.filter((k) => k.id !== keyId);
      decrementedKeyIdsRef.current.add(decrementedMarker(dbRef.current, modalGen, keyId));
      setDbsize((n) => (n == null ? n : Math.max(0, n - 1)));
    }
    setKeys((prev) => prev.filter((k) => k.id !== keyId));
    if (activeKey?.id === keyId || selected?.id === keyId) {
      setSelected(null);
      setMemberFilter("");
      setKeyError(null);
      setKeyGone(true);
    }
  }, [activeKey?.id, selected?.id]);

  const editDisableTitle = useCallback(
    (reason: EditDisableReason | null, keyType: string): string => {
      switch (reason) {
        case "server_too_old":
          return t("Requires Redis 6.0.9+");
        case "unsupported_type":
          return tf("Editing is not supported for {type} keys", { type: keyType });
        case "binary":
          return t("Binary values cannot be edited");
        case "too_large":
          return keyType === "string"
            ? t("Values over 1 MiB cannot be edited")
            : tf("Collections over {max} items cannot be edited", { max: MAX_CREATE_ITEMS });
        case "gone":
        case "busy":
        case null:
          return t("Edit");
      }
    },
    [],
  );

  const ttlDisableTitle = useCallback((reason: TtlDisableReason | null, keyType: string): string => {
    switch (reason) {
      case "server_too_old":
        return t("Requires Redis 6.0.9+");
      case "too_large":
        return keyType === "string"
          ? t("Values over 1 MiB cannot update TTL")
          : tf("Collections over {max} items cannot update TTL", { max: MAX_CREATE_ITEMS });
      case "gone":
      case "busy":
      case null:
        return t("Edit TTL");
    }
  }, []);

  const createState = useMemo(
    () =>
      getRedisCreateKeyState({
        serverVersion: session.serverVersion,
        switchingDb,
        dbUnknown,
        keyLoading,
        cmdExecuting,
        scanLoading,
      }),
    [session.serverVersion, switchingDb, dbUnknown, keyLoading, cmdExecuting, scanLoading],
  );

  const createDisableTitle =
    createState.reason === "server_too_old"
      ? t("Requires Redis 6.0.9+")
      : createState.reason === "busy"
        ? t("Wait for the current operation to finish.")
        : t("New key");

  const toolbarState = useMemo(
    () =>
      getRedisToolbarState({
        selected,
        keyGone,
        keyLoading,
        switchingDb,
        cmdExecuting,
        dbUnknown,
        serverVersion: session.serverVersion,
      }),
    [selected, keyGone, keyLoading, switchingDb, cmdExecuting, dbUnknown, session.serverVersion],
  );

  // Build prefix tree only when in tree mode to avoid unnecessary work in flat mode.
  const prefixTree = useMemo(
    () => (viewMode === "tree" ? buildRedisPrefixTree(keys, DEFAULT_REDIS_DELIMITER) : null),
    [viewMode, keys],
  );
  const allFolderPaths = useMemo(
    () => (prefixTree ? collectRedisFolderPaths(prefixTree) : []),
    [prefixTree],
  );

  const rows: RedisFlatRow[] = useMemo(
    () =>
      viewMode === "tree" && prefixTree
        ? flattenRedisTree(prefixTree, expandedFolders, DEFAULT_REDIS_DELIMITER)
        : flattenRedisFlat(keys),
    [viewMode, prefixTree, expandedFolders, keys],
  );

  const win = useMemo(
    () => computeVirtualWindow(rows.length, scrollTop, viewportHeight, REDIS_KEY_ROW_HEIGHT, 10, 0),
    [rows.length, scrollTop, viewportHeight],
  );

  const visibleRange = useMemo(
    () => computeVisibleRange(rows.length, scrollTop, viewportHeight, REDIS_KEY_ROW_HEIGHT, 0),
    [rows.length, scrollTop, viewportHeight],
  );

  useEffect(() => {
    syncScrollTop(0);
  }, [viewMode, db, syncScrollTop]);

  // Clamp scroll position when the list shrinks (e.g. filtering 2400 keys down to 3 or collapsing a folder).
  useEffect(() => {
    const el = keyListRef.current;
    const maxScroll = el && el.scrollHeight > 0
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : Math.max(0, rows.length * REDIS_KEY_ROW_HEIGHT - viewportHeight);
    if (scrollTop > maxScroll) syncScrollTop(maxScroll);
  }, [rows.length, scrollTop, viewportHeight, syncScrollTop]);

  useEffect(() => {
    const targetId = pendingFocusIdRef.current;
    if (!targetId) return;
    const buttons = keyListRef.current?.querySelectorAll<HTMLButtonElement>("button[data-row-id]");
    const match = buttons ? Array.from(buttons).find((b) => b.dataset.rowId === targetId) : undefined;
    if (match) {
      pendingFocusIdRef.current = null;
      match.focus({ preventScroll: true });
    }
  }, [win.start, win.end, rows, focusedRowId]);

  const toggleFolder = useCallback((path: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const focusRowAt = useCallback(
    (index: number) => {
      if (!rows.length) return;
      const clamped = Math.max(0, Math.min(rows.length - 1, index));
      const row = rows[clamped];
      setFocusedRowId(row.id);
      const scroller = keyListRef.current;
      if (scroller) {
        const top = clamped * REDIS_KEY_ROW_HEIGHT;
        const height = Math.max(scroller.clientHeight, REDIS_KEY_ROW_HEIGHT);
        if (top < scroller.scrollTop) syncScrollTop(top);
        else if (top + REDIS_KEY_ROW_HEIGHT > scroller.scrollTop + height) {
          syncScrollTop(Math.max(0, top + REDIS_KEY_ROW_HEIGHT - height));
        }
        // Consume focus synchronously if the target row is already mounted so repeated Home/End
        // never leaves a stale pendingFocus request that could later steal focus from external inputs.
        const buttons = scroller.querySelectorAll<HTMLButtonElement>("button[data-row-id]");
        const existing = Array.from(buttons).find((b) => b.dataset.rowId === row.id);
        if (existing) {
          pendingFocusIdRef.current = null;
          existing.focus({ preventScroll: true });
          return;
        }
      }
      pendingFocusIdRef.current = row.id;
    },
    [rows, syncScrollTop],
  );

  const onListBlur = useCallback((e: ReactFocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      pendingFocusIdRef.current = null;
    }
  }, []);

  const onRowKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, rowIndex: number) => {
    const row = rows[rowIndex];
    if (!row) return;
    const pageStep = Math.max(1, Math.floor(viewportHeight / REDIS_KEY_ROW_HEIGHT) - 1);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRowAt(rowIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusRowAt(rowIndex - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusRowAt(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusRowAt(rows.length - 1);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      focusRowAt(rowIndex + pageStep);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      focusRowAt(rowIndex - pageStep);
    } else if (viewMode === "tree" && e.key === "ArrowRight") {
      e.preventDefault();
      if (row.kind === "folder") {
        if (!row.expanded) toggleFolder(row.path);
        else if (rowIndex + 1 < rows.length) focusRowAt(rowIndex + 1);
      }
    } else if (viewMode === "tree" && e.key === "ArrowLeft") {
      e.preventDefault();
      if (row.kind === "folder" && row.expanded) {
        toggleFolder(row.path);
      } else if (row.parentPath) {
        const parentIdx = rows.findIndex((r) => r.kind === "folder" && r.path === row.parentPath);
        if (parentIdx >= 0) focusRowAt(parentIdx);
      }
    }
  };

  const liveGuard = useMemo(() => classifyRedisCommand(cmd, env), [cmd, env]);

  const runCmd = async () => {
    const line = cmd.trim();
    if (!line || cmdBusyRef.current || cmdExecutingRef.current) return;

    if (switchingDbRef.current) {
      setCliNotice({ kind: "wait-switch" });
      return;
    }
    if (!dbKnownRef.current) {
      setCliNotice({ kind: "db-unknown" });
      return;
    }

    const meta = parseRedisCommandMeta(line);
    const guard = classifyRedisCommand(line, env);
    const pendingGen = dbGenRef.current;
    const pendingDb = dbRef.current;

    setCliNotice(null);
    cmdBusyRef.current = true;
    try {
      if (guard.action === "confirm") {
        const target = connectionName ? `${connectionName} · db${pendingDb}` : `db${pendingDb}`;
        const isProd = env === "production";
        const title = isProd
          ? tf("Production · {action}", { action: t("Confirm Redis command") })
          : t("Confirm Redis command");
        const promptText =
          guard.reason === "full-scan"
            ? tf('Run "{command}" on production Redis? Scanning the full keyspace can block the server.', {
                command: guard.command ?? line,
              })
            : guard.reason === "server-script"
              ? tf('Run server-side script command "{command}" on production Redis? Scripts can modify or delete data.', {
                  command: guard.command ?? line,
                })
              : guard.reason === "admin-mutation"
                ? tf('Run administrative command "{command}" on production Redis? This can disrupt active clients or access control.', {
                    command: guard.command ?? line,
                  })
                : tf('Run destructive command "{command}"? This can modify server state or delete data.', {
                    command: guard.command ?? line,
                  });
        const confirmed = await ask(promptText, {
          title,
          kind: "danger",
          okLabel: t("Run command"),
          target,
          production: isProd,
          preview: line,
        });
        if (!confirmed || !mountedRef.current) return;

        // Second verification right before dispatch: refuse stale confirmations if DB changed.
        if (
          dbGenRef.current !== pendingGen ||
          dbRef.current !== pendingDb ||
          switchingDbRef.current ||
          !dbKnownRef.current
        ) {
          setCliNotice({ kind: "stale-confirm" });
          toast("error", t("Database changed while waiting for confirmation. Review the target database and run the command again."));
          return;
        }
      }

      const warningNote =
        guard.action === "warn"
          ? guard.reason === "server-script"
            ? tf('Risk notice: "{command}" runs a server-side script and may execute destructive operations.', {
                command: guard.command ?? line,
              })
            : guard.reason === "admin-mutation"
              ? tf('Risk notice: "{command}" is an administrative command and may change server access control or loaded modules.', {
                  command: guard.command ?? line,
                })
              : tf('Warning: "{command}" scans the full keyspace and can block Redis on large datasets.', {
                  command: guard.command ?? line,
                })
          : undefined;

      setCmd("");
      setHistory((h) => [line, ...h.filter((x) => x !== line)].slice(0, 100));
      setHIdx(-1);

      // Lock DB switching & concurrent deletes while this command and its post-command refresh run.
      // The lock is committed to the DOM before the command is issued.
      cmdExecutingRef.current = true;

      let selectSwitchId: number | null = null;
      let opGen = pendingGen;
      if (meta.isSelect) {
        selectSwitchId = ++switchOpIdRef.current;
        opGen = ++dbGenRef.current;
        // Invalidate any in-flight redis_get synchronously and clear its loading flag
        // so a rejected SELECT never strands the detail pane in a permanent loading state.
        openSeqRef.current++;
        switchingDbRef.current = true;
      }
      flushSync(() => {
        setCmdExecuting(true);
        if (meta.isSelect) {
          setKeyLoading(false);
          if (!selected) setActiveKey(null);
          setSwitchingDb(true);
        }
      });

      try {
        const out = await api.redisCommand(sid, line);
        if (!mountedRef.current) return;
        setLines((l) => [...l, { db: pendingDb, cmd: line, out: fmtReply(out), warning: warningNote }]);

        if (meta.requiresDbRefresh) {
          clearDbData();
          let metadataOk = false;
          try {
            const info = await api.redisSelect(sid);
            if (dbGenRef.current === opGen) {
              dbRef.current = info.db;
              dbKnownRef.current = true;
              setDbUnknown(false);
              setDb(info.db);
              setDbsize(info.dbsize);
              metadataOk = true;
            }
          } catch (syncErr) {
            if (dbGenRef.current === opGen) {
              dbKnownRef.current = false;
              setDbUnknown(true);
              setDbsize(null);
              clearDbData();
              setScanError(errText(syncErr));
            }
          } finally {
            if (selectSwitchId !== null && switchOpIdRef.current === selectSwitchId) {
              switchingDbRef.current = false;
              setSwitchingDb(false);
              setCliNotice((prev) => (prev?.kind === "wait-switch" ? null : prev));
            }
          }
          if (metadataOk && dbGenRef.current === opGen && dbKnownRef.current && !switchingDbRef.current) {
            await scan(0, true, undefined, opGen);
          }
        } else if (activeKey && dbGenRef.current === pendingGen && !switchingDbRef.current && dbKnownRef.current) {
          // Temporarily release cmdExecuting before triggering key reload via open()
          cmdExecutingRef.current = false;
          setCmdExecuting(false);
          void open(activeKey.id, activeKey.key);
        }
      } catch (e) {
        if (selectSwitchId !== null && switchOpIdRef.current === selectSwitchId) {
          switchingDbRef.current = false;
          setSwitchingDb(false);
          setCliNotice((prev) => (prev?.kind === "wait-switch" ? null : prev));
        }
        setLines((l) => [...l, { db: pendingDb, cmd: line, out: `(error) ${errText(e)}`, error: true, warning: warningNote }]);
      } finally {
        if (selectSwitchId !== null && switchOpIdRef.current === selectSwitchId) {
          switchingDbRef.current = false;
          setSwitchingDb(false);
          setCliNotice((prev) => (prev?.kind === "wait-switch" ? null : prev));
        }
        cmdExecutingRef.current = false;
        setCmdExecuting(false);
      }
    } finally {
      cmdBusyRef.current = false;
    }
  };

  // Pick the single tabIndex={0} strictly from the TRUE visible range (excluding overscan)
  // so focusing the list entry never scrolls backward by ~400px into offscreen overscan rows.
  const mountedRows = useMemo(() => rows.slice(win.start, win.end), [rows, win.start, win.end]);
  const visibleRows = useMemo(
    () => rows.slice(visibleRange.visibleStart, visibleRange.visibleEnd),
    [rows, visibleRange.visibleStart, visibleRange.visibleEnd],
  );
  const mountedTabStopId = useMemo(() => {
    if (!mountedRows.length) return null;
    if (focusedRowId && visibleRows.some((r) => r.id === focusedRowId)) return focusedRowId;
    if (activeKey && visibleRows.some((r) => r.id === activeKey.id)) return activeKey.id;
    return visibleRows[0]?.id ?? mountedRows[0].id;
  }, [mountedRows, visibleRows, focusedRowId, activeKey]);

  const cliNoticeText = cliNotice
    ? cliNotice.kind === "wait-switch"
      ? t("Wait for the database switch to finish before running commands.")
      : cliNotice.kind === "db-unknown"
        ? t("Current database is unknown. Retry to sync before running operations.")
        : t("Database changed while waiting for confirmation. Review the target database and run the command again.")
    : null;

  const liveGuardMessage =
    cliNoticeText ??
    (switchingDb
      ? t("Switching database…")
      : dbUnknown
        ? t("Current database is unknown. Retry to sync before running operations.")
        : liveGuard.action === "confirm"
          ? liveGuard.reason === "destructive"
            ? tf('Destructive command "{command}" requires confirmation before running.', {
                command: liveGuard.command ?? cmd.trim(),
              })
            : tf('Production guard: "{command}" requires confirmation before running.', {
                command: liveGuard.command ?? cmd.trim(),
              })
          : liveGuard.action === "warn"
            ? liveGuard.reason === "server-script"
              ? tf('Heads up: "{command}" runs a server-side script that can modify data.', {
                  command: liveGuard.command ?? cmd.trim(),
                })
              : liveGuard.reason === "admin-mutation"
                ? tf('Heads up: "{command}" may change server access control or loaded modules.', {
                    command: liveGuard.command ?? cmd.trim(),
                  })
                : tf('Heads up: "{command}" can block Redis on large keyspaces. Prefer SCAN.', {
                    command: liveGuard.command ?? cmd.trim(),
                  })
            : null);

  const liveGuardKind = cliNotice || dbUnknown
    ? "confirm"
    : switchingDb
      ? "warn"
      : liveGuard.action;

  const isProd = env === "production";
  const displayConnectionName = connectionName?.trim() || "Redis";
  const dbSummary = dbUnknown ? t("DB unknown") : `db${db}`;

  return (
    <div
      ref={workspaceRef}
      tabIndex={-1}
      aria-busy={switchingDb || cmdExecuting ? "true" : undefined}
      className={`workspace redis-workspace nosql-workspace${isProd ? " is-production" : ""}`}
      data-env={env || "none"}
    >
      {isProd && <div className="workspace-prod-rail" data-prod-rail="true" aria-hidden="true" />}
      <div ref={bodyRef} className={`nosql-workspace-body${sidebarSplit.resizing ? " is-resizing" : ""}`}>
        <aside
          ref={sidebarRef}
          className="sidebar nosql-sidebar"
          hidden={!sidebarOpen}
          style={
            sidebarSplit.effectiveSize !== null
              ? { width: `${sidebarSplit.effectiveSize}px`, maxWidth: `${sidebarSplit.max}px` }
              : { maxWidth: `${sidebarSplit.max}px` }
          }
        >
          <div className="row redis-sidebar-top">
            <select
              ref={dbSelectRef}
              value={dbUnknown ? UNKNOWN_DB_VALUE : String(db)}
              disabled={switchingDb || cmdExecuting}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw === UNKNOWN_DB_VALUE) return;
                const nextDb = Number(raw);
                if (Number.isFinite(nextDb)) void switchDb(nextDb);
              }}
              title={t("Database")}
              aria-label={t("Database")}
            >
              {dbUnknown && (
                <option value={UNKNOWN_DB_VALUE} disabled>
                  {t("DB unknown")}
                </option>
              )}
              {Array.from({ length: Math.max(16, db + 1) }, (_, i) => (
                <option key={i} value={String(i)}>
                  db{i}
                </option>
              ))}
            </select>
            <button
              ref={newKeyBtnRef}
              type="button"
              className="redis-new-key-btn"
              disabled={createState.disabled}
              title={createDisableTitle}
              aria-label={createDisableTitle}
              onClick={() => openCreateModal("top")}
            >
              <Plus size={14} aria-hidden="true" />
              <span>{t("New key")}</span>
            </button>
          </div>
          <form
            className="row"
            onSubmit={(e) => {
              e.preventDefault();
              if (!dbUnknown) void scan(0, true);
            }}
          >
            <span className="nosql-input-wrap">
              <input
                className="search"
                value={pattern}
                onChange={(e) => setPattern(e.target.value)}
                placeholder={t("pattern, e.g. user:*")}
                aria-label={t("pattern, e.g. user:*")}
                spellCheck={false}
              />
              {pattern && pattern !== "*" && (
                <button
                  type="button"
                  className="nosql-input-clear"
                  aria-label={t("Clear filter")}
                  onClick={() => {
                    setPattern("*");
                    if (!dbUnknown) void scan(0, true, "*");
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </span>
            <button
              type="submit"
              disabled={scanLoading || switchingDb || cmdExecuting || dbUnknown}
              title={t("Scan")}
              aria-label={t("Scan")}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          </form>
          <div className="row redis-view-bar">
            <div className="seg pill" role="group" aria-label={t("Key view")}>
              <button
                type="button"
                className={viewMode === "flat" ? "on" : ""}
                aria-pressed={viewMode === "flat"}
                onClick={() => setViewMode("flat")}
                title={t("Flat list")}
              >
                <List size={12} aria-hidden="true" />
                {t("List")}
              </button>
              <button
                type="button"
                className={viewMode === "tree" ? "on" : ""}
                aria-pressed={viewMode === "tree"}
                onClick={() => setViewMode("tree")}
                title={t("Prefix tree")}
              >
                <ListTree size={12} aria-hidden="true" />
                {t("Tree")}
              </button>
            </div>
            {!dbUnknown && dbsize != null && (
              <span className="muted small redis-db-count">
                {tfPlural(dbsize, "{count} key", "{count} keys", { count: dbsize })}
              </span>
            )}
            {viewMode === "tree" && allFolderPaths.length > 0 && (
              <button
                type="button"
                className="redis-tree-toggle"
                onClick={() =>
                  setExpandedFolders((prev) =>
                    prev.size >= allFolderPaths.length ? new Set() : new Set(allFolderPaths),
                  )
                }
              >
                {expandedFolders.size >= allFolderPaths.length ? t("Collapse all") : t("Expand all")}
              </button>
            )}
          </div>
          {scanError && (
            <div className="status bad redis-scan-error redis-db-unknown-box" role="alert">
              <span>{scanError}</span>
              {dbUnknown && (
                <button
                  ref={scanRetryBtnRef}
                  type="button"
                  disabled={switchingDb || cmdExecuting}
                  onClick={(e) =>
                    void syncDbMetadata(document.activeElement === e.currentTarget ? "scan-retry" : undefined)
                  }
                >
                  {t("Retry")}
                </button>
              )}
            </div>
          )}
          <div
            ref={keyListRef}
            className="redis-key-scroll nosql-virtual-scroll"
            onScroll={onScroll}
            onBlur={onListBlur}
          >
            {dbUnknown ? (
              <div className="muted nosql-empty-li">{t("Could not verify the active Redis database.")}</div>
            ) : rows.length > 0 ? (
              <ul
                className="list nosql-list redis-key-list"
                role={viewMode === "tree" ? "tree" : "listbox"}
                aria-label={t("Keys")}
              >
                {win.topSpacer > 0 && (
                  <li className="nosql-spacer-li" style={{ height: win.topSpacer }} aria-hidden="true" />
                )}
                {mountedRows.map((row, offset) => {
                  const idx = win.start + offset;
                  const isTabStop = row.id === mountedTabStopId;
                  if (row.kind === "folder") {
                    return (
                      <li key={row.id} className="redis-row-li" role="none">
                        <button
                          type="button"
                          role="treeitem"
                          data-row-id={row.id}
                          data-folder-path={row.path}
                          aria-level={row.depth + 1}
                          aria-expanded={row.expanded}
                          tabIndex={isTabStop ? 0 : -1}
                          className="nosql-list-btn redis-folder-btn"
                          style={{ paddingInlineStart: `${6 + row.depth * 14}px` }}
                          title={row.path}
                          onClick={() => {
                            setFocusedRowId(row.id);
                            toggleFolder(row.path);
                          }}
                          onKeyDown={(e) => onRowKeyDown(e, idx)}
                        >
                          <span className="redis-chevron" aria-hidden="true">
                            {row.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          </span>
                          {row.expanded ? (
                            <FolderOpen size={14} className="redis-folder-icon" aria-hidden="true" />
                          ) : (
                            <Folder size={14} className="redis-folder-icon" aria-hidden="true" />
                          )}
                          <span className="kname">{row.name}</span>
                          <span className="redis-folder-count">{row.keyCount}</span>
                        </button>
                      </li>
                    );
                  }
                  const k = row.key;
                  const isSelected = activeKey?.id === k.id;
                  return (
                    <li key={row.id} className={`redis-row-li ${isSelected ? "on" : ""}`} role="none">
                      <button
                        type="button"
                        role={viewMode === "tree" ? "treeitem" : "option"}
                        data-row-id={row.id}
                        data-key-id={k.id}
                        aria-level={viewMode === "tree" ? row.depth + 1 : undefined}
                        aria-selected={isSelected}
                        tabIndex={isTabStop ? 0 : -1}
                        className="nosql-list-btn redis-key-btn"
                        style={viewMode === "tree" ? { paddingInlineStart: `${20 + row.depth * 14}px` } : undefined}
                        title={k.key}
                        onClick={() => {
                          setFocusedRowId(row.id);
                          void open(k.id, k.key);
                        }}
                        onKeyDown={(e) => onRowKeyDown(e, idx)}
                      >
                        <span className={`rtype t-${k.type}`}>
                          {k.type === "string" ? "str" : k.type === "stream" ? "strm" : k.type}
                        </span>
                        <span className="kname">{row.label}</span>
                      </button>
                    </li>
                  );
                })}
                {win.bottomSpacer > 0 && (
                  <li className="nosql-spacer-li" style={{ height: win.bottomSpacer }} aria-hidden="true" />
                )}
              </ul>
            ) : !scanLoading && cursor == null && !scanError ? (
              <div className="muted nosql-empty-li redis-empty-keys">
                <span>{t("No keys")}</span>
                <button
                  ref={emptyNewKeyBtnRef}
                  type="button"
                  className="redis-empty-new-key-btn"
                  disabled={createState.disabled}
                  title={createDisableTitle}
                  aria-label={createDisableTitle}
                  onClick={() => openCreateModal("empty")}
                >
                  <Plus size={14} aria-hidden="true" />
                  <span>{t("New key")}</span>
                </button>
              </div>
            ) : null}
          </div>
          {!dbUnknown && cursor != null && (
            <button
              type="button"
              className="redis-load-more"
              disabled={scanLoading || switchingDb || cmdExecuting}
              onClick={() => void scan(cursor, false)}
            >
              {scanLoading ? t("Scanning…") : t("Load more…")}
            </button>
          )}
        </aside>
        {sidebarOpen && (
          <div
            className={`nosql-splitter nosql-splitter--vertical${sidebarSplit.resizing ? " is-resizing" : ""}`}
            role="separator"
            aria-orientation="vertical"
            aria-label={t("Resize keys sidebar")}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={sidebarSplit.max}
            aria-valuenow={sidebarSplit.renderedSize}
            title={t("Drag to resize. Double-click to reset.")}
            tabIndex={0}
            data-splitter="redis-sidebar"
            onPointerDown={sidebarSplit.onPointerDown}
            onDoubleClick={sidebarSplit.onDoubleClick}
            onKeyDown={sidebarSplit.onKeyDown}
          />
        )}

        <section className="main redis-main">
          <div className={`sql-connection-context nosql-context-bar${isProd ? " production" : ""}`}>
            <button
              ref={sidebarToggleRef}
              type="button"
              className="link sidebar-toggle"
              aria-expanded={sidebarOpen}
              aria-label={t("Keys")}
              title={t("Keys")}
              onClick={() => setSidebarOpen((v) => !v)}
            >
              <PanelLeft size={16} aria-hidden="true" />
            </button>
            {isProd ? <ShieldAlert size={15} aria-hidden="true" /> : <Database size={15} aria-hidden="true" />}
            <EnvBadge env={env ?? ""} />
            <strong className="nosql-context-name" title={displayConnectionName}>{displayConnectionName}</strong>
            <span className="sql-context-database nosql-context-kind" title="Redis">Redis</span>
            <span className="sql-context-database nosql-context-db" title={dbSummary}>{dbSummary}</span>
          </div>
          <div ref={rightSplitRef} className={`redis-split-body${consoleSplit.resizing ? " is-resizing" : ""}`}>
            <div className="key-pane">
              {keyLoading && (
                <div className="nosql-progress" role="status" aria-live="polite" aria-label={t("Loading key…")}>
                  <div className="nosql-progress-bar" />
                </div>
              )}
              {dbUnknown ? (
                <ResultEmpty
                  title={t("Could not verify the active Redis database.")}
                  detail={t("Current database is unknown. Retry to sync before running operations.")}
                  action={
                    <button
                      ref={emptyRetryBtnRef}
                      type="button"
                      disabled={switchingDb || cmdExecuting}
                      onClick={(e) =>
                        void syncDbMetadata(document.activeElement === e.currentTarget ? "empty-retry" : undefined)
                      }
                    >
                      {t("Retry")}
                    </button>
                  }
                />
              ) : selected ? (
                <>
                  <div className="toolbar redis-key-toolbar">
                    <div className="redis-key-identity">
                      <span className={`rtype t-${selected.type}`}>{selected.type}</span>
                      <b className="kname redis-key-title" title={selected.key}>
                        {selected.key}
                      </b>
                      <span className="muted redis-key-meta">
                        TTL {formatRedisTtl(selected.ttl, t("gone"))} ·{" "}
                        {selected.type === "string"
                          ? tfPlural(selected.size, "{count} byte", "{count} bytes", { count: selected.size })
                          : tfPlural(selected.size, "{count} item", "{count} items", { count: selected.size })}
                        {selected.truncated && t(" · preview")}
                      </span>
                      {toolbarState.showReadOnlyPill && (
                        <span className="redis-readonly-pill" data-readonly-pill="true">
                          {t("Read-only")}
                        </span>
                      )}
                    </div>
                    <div className="redis-key-actions">
                      <button
                        ref={editBtnRef}
                        type="button"
                        disabled={toolbarState.editDisabled}
                        title={editDisableTitle(toolbarState.editReason, selected.type)}
                        aria-label={editDisableTitle(toolbarState.editReason, selected.type)}
                        onClick={() => {
                          if (!dbKnownRef.current || switchingDbRef.current || cmdExecutingRef.current) return;
                          const modalKind: RedisEditModalKind = REDIS_EDITABLE_COMPOUND_TYPES.has(selected.type)
                            ? (selected.type as "hash" | "set" | "zset" | "list")
                            : "string";
                          setActiveEditModal({
                            kind: modalKind,
                            keyId: selected.id,
                            keyName: selected.key,
                            keyType: selected.type,
                            db: dbRef.current,
                            gen: dbGenRef.current,
                          });
                        }}
                      >
                        <Pencil size={14} aria-hidden="true" />
                        <span>{t("Edit")}</span>
                      </button>
                      <button
                        ref={ttlBtnRef}
                        type="button"
                        disabled={toolbarState.ttlDisabled}
                        title={ttlDisableTitle(toolbarState.ttlReason, selected.type)}
                        aria-label={ttlDisableTitle(toolbarState.ttlReason, selected.type)}
                        onClick={() => {
                          if (!dbKnownRef.current || switchingDbRef.current || cmdExecutingRef.current) return;
                          setActiveEditModal({
                            kind: "ttl",
                            keyId: selected.id,
                            keyName: selected.key,
                            keyType: selected.type,
                            db: dbRef.current,
                            gen: dbGenRef.current,
                          });
                        }}
                      >
                        <Clock size={14} aria-hidden="true" />
                        <span>{t("TTL")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => copyText("key", selected.key)}
                        title={t("Copy key")}
                        aria-label={t("Copy key")}
                      >
                        {copiedField === "key" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                        <span className="redis-action-label--secondary">{t("Copy key")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => copyText("value", formatKeyValueForCopy(selected))}
                        title={t("Copy value")}
                        aria-label={t("Copy value")}
                      >
                        {copiedField === "value" ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                        <span className="redis-action-label--secondary">{t("Copy value")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void open(selected.id, selected.key)}
                        disabled={keyLoading || switchingDb || cmdExecuting}
                        title={t("Reload")}
                        aria-label={t("Reload")}
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="danger"
                        onClick={() => void del()}
                        disabled={toolbarState.deleteDisabled}
                        title={t("Delete")}
                        aria-label={t("Delete")}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        <span className="redis-action-label--secondary">{t("Delete")}</span>
                      </button>
                    </div>
                  </div>
                  {keyError && (
                    <div className="redis-key-error" role="alert">
                      <span>{keyError}</span>
                      <button type="button" onClick={() => void open(selected.id, selected.key)}>
                        {t("Retry")}
                      </button>
                    </div>
                  )}
                  <div className="redis-value-body" data-loading={keyLoading ? "true" : undefined}>
                    <ValueView kv={selected} memberFilter={memberFilter} onMemberFilterChange={setMemberFilter} />
                  </div>
                </>
              ) : keyGone && activeKey ? (
                <>
                  <div className="toolbar redis-key-toolbar">
                    <div className="redis-key-identity">
                      <b className="kname redis-key-title" title={activeKey.key}>
                        {activeKey.key}
                      </b>
                      <span className="muted redis-key-meta">{t("gone")}</span>
                    </div>
                    <div className="redis-key-actions">
                      <button
                        type="button"
                        disabled
                        title={t("Edit")}
                        aria-label={t("Edit")}
                      >
                        <Pencil size={14} aria-hidden="true" />
                        <span>{t("Edit")}</span>
                      </button>
                      <button
                        type="button"
                        disabled
                        title={t("Edit TTL")}
                        aria-label={t("Edit TTL")}
                      >
                        <Clock size={14} aria-hidden="true" />
                        <span>{t("TTL")}</span>
                      </button>
                      <button
                        type="button"
                        disabled
                        title={t("Copy key")}
                        aria-label={t("Copy key")}
                      >
                        <Copy size={14} aria-hidden="true" />
                        <span className="redis-action-label--secondary">{t("Copy key")}</span>
                      </button>
                      <button
                        type="button"
                        disabled
                        title={t("Copy value")}
                        aria-label={t("Copy value")}
                      >
                        <Copy size={14} aria-hidden="true" />
                        <span className="redis-action-label--secondary">{t("Copy value")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void open(activeKey.id, activeKey.key)}
                        disabled={keyLoading || switchingDb || cmdExecuting}
                        title={t("Reload")}
                        aria-label={t("Reload")}
                      >
                        <RefreshCw size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="danger"
                        disabled
                        title={t("Delete")}
                        aria-label={t("Delete")}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        <span className="redis-action-label--secondary">{t("Delete")}</span>
                      </button>
                    </div>
                  </div>
                  <div className="redis-key-error" data-state="gone" role="alert">
                    <span>{t("Key no longer exists")}</span>
                  </div>
                  <ResultEmpty
                    title={t("Key no longer exists")}
                    detail={t("This key may have expired or been deleted.")}
                  />
                </>
              ) : keyLoading ? (
                <div className="redis-key-loading" role="status" aria-live="polite">
                  <span className="loading-spinner" aria-hidden="true" />
                  <span>{activeKey ? tf("Loading {name}…", { name: activeKey.key }) : t("Loading key…")}</span>
                </div>
              ) : keyError ? (
                <div className="redis-key-error-pane" role="alert">
                  <div className="status bad">
                    <strong>{activeKey?.key ?? t("Could not load key")}</strong>
                    <p>{keyError}</p>
                  </div>
                  {activeKey && (
                    <button type="button" onClick={() => void open(activeKey.id, activeKey.key)}>
                      {t("Retry")}
                    </button>
                  )}
                </div>
              ) : (
                <ResultEmpty illustrated title={t("Select a key.")} />
              )}
            </div>
            <div
              className={`nosql-splitter nosql-splitter--horizontal${consoleSplit.resizing ? " is-resizing" : ""}`}
              role="separator"
              aria-orientation="horizontal"
              aria-label={t("Resize key details and Redis console")}
              aria-valuemin={REDIS_CONSOLE_MIN_HEIGHT}
              aria-valuemax={consoleSplit.max}
              aria-valuenow={consoleSplit.renderedSize}
              title={t("Drag to resize. Double-click to reset.")}
              tabIndex={0}
              data-splitter="redis-console"
              onPointerDown={consoleSplit.onPointerDown}
              onDoubleClick={consoleSplit.onDoubleClick}
              onKeyDown={consoleSplit.onKeyDown}
            />
            <div
              ref={consoleRef}
              className="console"
              style={
                consoleSplit.effectiveSize !== null
                  ? { height: `${consoleSplit.effectiveSize}px`, maxHeight: `${consoleSplit.max}px` }
                  : { maxHeight: `${consoleSplit.max}px` }
              }
            >
              <div className="redis-console-head">
                <span className="muted small">
                  Redis CLI · {dbSummary}
                </span>
                <span className="spacer" />
                <button type="button" onClick={() => setLines([])} disabled={!lines.length}>
                  <Eraser size={14} aria-hidden="true" />
                  {t("Clear")}
                </button>
              </div>
              <div className="console-out">
                {lines.map((l, i) => (
                  <div key={i} className="redis-console-entry">
                    <div className="prompt">
                      db{l.db}&gt; {l.cmd}
                    </div>
                    {l.warning && <div className="redis-cli-inline-warn">{l.warning}</div>}
                    <pre className={l.error ? "error" : ""}>{l.out}</pre>
                  </div>
                ))}
                <div ref={consoleEnd} />
              </div>
              {liveGuardMessage && (
                <div
                  className={`redis-cli-guard redis-cli-guard--${liveGuardKind}`}
                  data-guard={liveGuardKind}
                  role={cliNotice || dbUnknown ? "alert" : "status"}
                >
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{liveGuardMessage}</span>
                </div>
              )}
              <input
                ref={cliInputRef}
                className="console-in"
                value={cmd}
                aria-label={t("Redis command")}
                placeholder={t("Redis command, e.g. HGETALL user:1   (↑ history)")}
                spellCheck={false}
                onChange={(e) => {
                  setCmd(e.target.value);
                  if (cliNotice) setCliNotice(null);
                }}
                onKeyDown={(e) => {
                  if (isImeKey(e.nativeEvent)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (!e.repeat) void runCmd();
                  } else if (e.key === "ArrowUp" && history.length) {
                    const i = Math.min(hIdx + 1, history.length - 1);
                    setHIdx(i);
                    setCmd(history[i]);
                    if (cliNotice) setCliNotice(null);
                    e.preventDefault();
                  } else if (e.key === "ArrowDown") {
                    const i = hIdx - 1;
                    setHIdx(Math.max(-1, i));
                    setCmd(i >= 0 ? history[i] : "");
                    if (cliNotice) setCliNotice(null);
                    e.preventDefault();
                  }
                }}
              />
            </div>
          </div>
        </section>
      </div>
      {activeCreateModal && (
        <RedisCreateKeyModal
          sid={sid}
          db={activeCreateModal.db}
          gen={activeCreateModal.gen}
          connectionName={displayConnectionName}
          isProduction={isProd}
          getDbGuard={getDbGuard}
          onCreated={handleKeyCreated}
          onClose={closeCreateModal}
        />
      )}
      {activeEditModal?.kind === "string" && (
        <RedisEditStringModal
          sid={sid}
          db={activeEditModal.db}
          gen={activeEditModal.gen}
          keyId={activeEditModal.keyId}
          keyName={activeEditModal.keyName}
          keyType={activeEditModal.keyType}
          connectionName={displayConnectionName}
          isProduction={isProd}
          getDbGuard={getDbGuard}
          onSaved={handleEditSaved}
          onDeletedRemotely={handleDeletedRemotely}
          onClose={closeEditModal}
        />
      )}
      {activeEditModal &&
        (activeEditModal.kind === "hash" ||
          activeEditModal.kind === "set" ||
          activeEditModal.kind === "zset" ||
          activeEditModal.kind === "list") && (
          <RedisEditCollectionModal
            sid={sid}
            db={activeEditModal.db}
            gen={activeEditModal.gen}
            keyId={activeEditModal.keyId}
            keyName={activeEditModal.keyName}
            keyType={activeEditModal.kind}
            connectionName={displayConnectionName}
            isProduction={isProd}
            getDbGuard={getDbGuard}
            onSaved={handleEditSaved}
            onDeletedRemotely={handleDeletedRemotely}
            onClose={closeEditModal}
          />
        )}
      {activeEditModal?.kind === "ttl" && (
        <RedisTtlModal
          sid={sid}
          db={activeEditModal.db}
          gen={activeEditModal.gen}
          keyId={activeEditModal.keyId}
          keyName={activeEditModal.keyName}
          keyType={activeEditModal.keyType}
          connectionName={displayConnectionName}
          isProduction={isProd}
          getDbGuard={getDbGuard}
          onSaved={handleEditSaved}
          onDeletedRemotely={handleDeletedRemotely}
          onClose={closeEditModal}
        />
      )}
    </div>
  );
}
