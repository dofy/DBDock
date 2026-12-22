import { localizeError, t, tf } from "../i18n";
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
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { javascript } from "@codemirror/lang-javascript";
import { EditorView, keymap } from "@codemirror/view";
import { Prec, Transaction } from "@codemirror/state";
import { useFeedbackDialog } from "./FeedbackDialog";
import { api, errorDiagnostic, errText, type Doc, type SessionInfo } from "../api";
import { useToast } from "./Toast";
import { CodeEditor, vimExtension } from "./CodeEditor";
import { createEditorTheme } from "../editorTheme";
import { Modal } from "./Modal";
import { Menu } from "./Menu";
import { topLayer } from "../layers";
import { ResultEmpty } from "./DataGrid";
import { EnvBadge } from "./Home";
import { useSettings } from "../settings";
import {
  NOSQL_SPLIT_KEYS,
  SHELL_EDITOR_HARD_MAX_HEIGHT,
  SHELL_EDITOR_MIN_HEIGHT,
  SHELL_MIN_RESULTS_HEIGHT,
  SIDEBAR_HARD_MAX_WIDTH,
  SIDEBAR_MAX_RATIO,
  SIDEBAR_MIN_MAIN_WIDTH,
  SIDEBAR_MIN_WIDTH,
  useNosqlSplit,
} from "../nosqlSplit";
import {
  buildVariableOffsets,
  cellText,
  columnsOf,
  computeVariableVirtualWindow,
  computeVariableVisibleRange,
  computeVirtualWindow,
  computeVisibleRange,
  flattenJsonTree,
  formatMongoDocumentJson,
  isExtendedJsonNumeric,
  MONGO_JSON_CARD_ESTIMATE,
  MONGO_JSON_CARD_GAP,
  MONGO_TABLE_ROW_HEIGHT,
  MONGO_TREE_ROW_HEIGHT,
  normalizeMongoObjectInput,
  validateMongoDocumentJson,
  validateMongoObjectInput,
  type MongoDocumentFormatResult,
  type MongoInputErrorKind,
} from "../mongoData";
import {
  Braces,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  Eraser,
  ListTree,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  SquareTerminal,
  Table2,
  Trash2,
  X,
} from "lucide-react";

type Tab = { id: string; type: "coll"; coll: string } | { id: string; type: "shell" };
type DirtyTabState = "dirty" | "busy" | "query";
type DirtyTabsRef = MutableRefObject<Map<string, Map<string, DirtyTabState>>>;

interface MongoWorkspaceProps {
  session: SessionInfo;
  dark: boolean;
  connectionName?: string;
  env?: string;
  dirtyTabs?: DirtyTabsRef;
  showTabNumbers?: boolean;
}

const MONGO_JSON_LIST_PADDING = 8;

let seq = 0;
const newId = () => `m${++seq}`;

interface GraphemeSegmenter {
  segment(input: string): Iterable<{ segment: string }>;
}

const SegmenterCtor = (Intl as typeof Intl & {
  Segmenter?: new (locales?: string | string[], options?: { granularity?: "grapheme" | "word" | "sentence" }) => GraphemeSegmenter;
}).Segmenter;

const graphemeSegmenter: GraphemeSegmenter | null =
  typeof SegmenterCtor === "function" ? new SegmenterCtor(undefined, { granularity: "grapheme" }) : null;

function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(text), (entry) => entry.segment);
  }
  return Array.from(text);
}

/**
 * Split long tab labels along grapheme cluster boundaries into a shrinkable
 * prefix and a protected trailing suffix so narrow/scrolling menus keep
 * distinguishing suffixes (e.g. `_01`..`_14`, CJK, or emoji) 100% visible
 * without splitting UTF-16 surrogate pairs.
 */
function splitMenuTabLabel(label: string, suffixGraphemes = 5): { prefix: string; suffix: string } | null {
  const units = splitGraphemes(label);
  if (units.length <= suffixGraphemes + 5) return null;
  const splitAt = units.length - suffixGraphemes;
  return {
    prefix: units.slice(0, splitAt).join(""),
    suffix: units.slice(splitAt).join(""),
  };
}

function mongoInputErrorText(kind: MongoInputErrorKind): string {
  switch (kind) {
    case "not-object":
      return t("Must be a JSON object wrapped in { }");
    case "unclosed-string":
      return t("Unclosed string literal");
    case "unbalanced-brackets":
      return t("Unbalanced brackets or braces");
    case "unclosed-comment":
      return t("Unclosed block comment");
  }
}

function mongoDocumentErrorText(result: Extract<MongoDocumentFormatResult, { ok: false }>): string {
  switch (result.kind) {
    case "not-object":
      return tf("Invalid JSON: {error}", { error: t("a document must be a JSON object") });
    case "duplicate-key":
      return result.detail !== undefined
        ? tf('Duplicate JSON key "{key}"; kept original document', { key: result.detail })
        : t("Duplicate JSON key; kept original document");
    case "precision":
      return tf(
        'Number "{value}" cannot be stored losslessly as Int64 or Double; wrap it in {"$numberDecimal": "..."} (kept original document)',
        { value: result.detail ?? "" },
      );
    case "syntax":
      return t("Invalid JSON syntax; kept original document");
  }
}

/** Shared hook for rAF-throttled scroll position, ResizeObserver viewport height, and user-scroll detection. */
function useVirtualViewport(
  ref: React.RefObject<HTMLDivElement | null>,
  onUserScroll?: (el: HTMLDivElement) => void,
) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(400);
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
      onUserScrollRef.current?.(el);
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

function DocTable({
  docs,
  selected,
  loading,
  hasFilters,
  onClearFilters,
  onSelect,
  onOpen,
  rowOffset,
}: {
  docs: Doc[];
  selected: number | null;
  loading: boolean;
  hasFilters: boolean;
  onClearFilters: () => void;
  onSelect: (i: number) => void;
  onOpen: (i: number) => void;
  rowOffset: number;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<number | null>(null);
  const [theadHeight, setTheadHeight] = useState(MONGO_TABLE_ROW_HEIGHT);

  const cancelPendingFocus = useCallback(() => {
    pendingFocusRef.current = null;
  }, []);

  const { scrollTop, viewportHeight, onScroll, syncScrollTop } = useVirtualViewport(scrollRef, cancelPendingFocus);
  const cols = useMemo(() => columnsOf(docs), [docs]);

  useLayoutEffect(() => {
    const h = scrollRef.current?.querySelector("thead")?.getBoundingClientRect().height;
    if (h && h > 0 && Math.abs(h - theadHeight) > 0.5) setTheadHeight(Math.round(h));
  }, [docs.length, cols.length, theadHeight]);

  const win = useMemo(
    () => computeVirtualWindow(docs.length, scrollTop, viewportHeight, MONGO_TABLE_ROW_HEIGHT, 10, theadHeight),
    [docs.length, scrollTop, viewportHeight, theadHeight],
  );

  const visibleRange = useMemo(
    () => computeVisibleRange(docs.length, scrollTop, viewportHeight, MONGO_TABLE_ROW_HEIGHT, theadHeight),
    [docs.length, scrollTop, viewportHeight, theadHeight],
  );

  useLayoutEffect(() => {
    syncScrollTop(0);
  }, [docs, syncScrollTop]);

  // Clamp against actual scrollHeight (including sticky thead) and clientHeight (excluding horizontal scrollbar).
  useEffect(() => {
    const el = scrollRef.current;
    const maxScroll = el && el.scrollHeight > 0
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : Math.max(0, docs.length * MONGO_TABLE_ROW_HEIGHT + theadHeight - viewportHeight);
    if (scrollTop > maxScroll) syncScrollTop(maxScroll);
  }, [docs.length, scrollTop, viewportHeight, theadHeight, syncScrollTop]);

  const ensureRowVisible = useCallback(
    (scroller: HTMLDivElement, rowEl: HTMLElement) => {
      const containerRect = scroller.getBoundingClientRect();
      const rowRect = rowEl.getBoundingClientRect();
      const headerH = scroller.querySelector("thead")?.getBoundingClientRect().height || theadHeight;
      const visibleTop = containerRect.top + headerH;
      const visibleBottom = containerRect.top + scroller.clientHeight;
      if (rowRect.top < visibleTop) {
        syncScrollTop(Math.max(0, scroller.scrollTop - (visibleTop - rowRect.top)));
      } else if (rowRect.bottom > visibleBottom) {
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        syncScrollTop(Math.min(maxScroll, scroller.scrollTop + (rowRect.bottom - visibleBottom)));
      }
    },
    [theadHeight, syncScrollTop],
  );

  useLayoutEffect(() => {
    const target = pendingFocusRef.current;
    if (target === null) return;
    const scroller = scrollRef.current;
    const el = scroller?.querySelector<HTMLElement>(`tr[data-doc-index="${target}"]`);
    if (el && scroller) {
      pendingFocusRef.current = null;
      ensureRowVisible(scroller, el);
      el.focus({ preventScroll: true });
    }
  }, [win.start, win.end, selected, docs, ensureRowVisible]);

  const focusRow = useCallback(
    (index: number) => {
      if (!docs.length) return;
      const clamped = Math.max(0, Math.min(docs.length - 1, index));
      onSelect(clamped);
      const scroller = scrollRef.current;
      if (scroller) {
        const headerH = scroller.querySelector("thead")?.getBoundingClientRect().height || theadHeight;
        const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const usableHeight = Math.max(MONGO_TABLE_ROW_HEIGHT, scroller.clientHeight - headerH);
        const rowTop = clamped * MONGO_TABLE_ROW_HEIGHT;
        if (clamped === 0) {
          syncScrollTop(0);
        } else if (clamped === docs.length - 1) {
          syncScrollTop(maxScroll);
        } else if (rowTop < scroller.scrollTop) {
          syncScrollTop(rowTop);
        } else if (rowTop + MONGO_TABLE_ROW_HEIGHT > scroller.scrollTop + usableHeight) {
          syncScrollTop(Math.min(maxScroll, Math.max(0, rowTop + MONGO_TABLE_ROW_HEIGHT - usableHeight)));
        }
        // Synchronously consume focus if the row is already mounted so repeated Home/End never leaves stale pendingFocus.
        const existing = scroller.querySelector<HTMLElement>(`tr[data-doc-index="${clamped}"]`);
        if (existing) {
          pendingFocusRef.current = null;
          ensureRowVisible(scroller, existing);
          existing.focus({ preventScroll: true });
          return;
        }
      }
      pendingFocusRef.current = clamped;
    },
    [docs.length, theadHeight, onSelect, syncScrollTop, ensureRowVisible],
  );

  const onTableBlur = useCallback((e: ReactFocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      pendingFocusRef.current = null;
    }
  }, []);

  const onRowKeyDown = (e: ReactKeyboardEvent<HTMLTableRowElement>, index: number) => {
    const usable = Math.max(MONGO_TABLE_ROW_HEIGHT, viewportHeight - theadHeight);
    const pageStep = Math.max(1, Math.floor(usable / MONGO_TABLE_ROW_HEIGHT) - 1);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRow(index + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusRow(index - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusRow(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusRow(docs.length - 1);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      focusRow(index + pageStep);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      focusRow(index - pageStep);
    } else if (e.key === "Enter") {
      e.preventDefault();
      onSelect(index);
      onOpen(index);
    }
  };

  // Pick unique tabIndex={0} strictly from the TRUE visible range below sticky thead (never overscan).
  const desiredFocus = selected !== null && selected < docs.length ? selected : 0;
  const mountedTabStop =
    desiredFocus >= visibleRange.visibleStart && desiredFocus < visibleRange.visibleEnd
      ? desiredFocus
      : visibleRange.visibleStart;

  return (
    <div
      ref={scrollRef}
      className="grid-scroll nosql-virtual-scroll"
      data-loading={loading ? "true" : undefined}
      onScroll={onScroll}
      onBlur={onTableBlur}
    >
      {docs.length > 0 ? (
        <table className="grid mongo-grid-windowed" role="grid" aria-rowcount={docs.length}>
          <thead>
            <tr>
              <th className="rownum">#</th>
              {cols.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {win.topSpacer > 0 && (
              <tr className="nosql-spacer-row" aria-hidden="true">
                <td colSpan={cols.length + 1} style={{ height: win.topSpacer }} />
              </tr>
            )}
            {docs.slice(win.start, win.end).map((d, offset) => {
              const i = win.start + offset;
              const isSelected = selected === i;
              const isTabStop = i === mountedTabStop;
              return (
                <tr
                  key={i}
                  data-doc-index={i}
                  aria-rowindex={i + 1}
                  aria-selected={isSelected}
                  tabIndex={isTabStop ? 0 : -1}
                  className={isSelected ? "sel-row" : ""}
                  onClick={() => onSelect(i)}
                  onDoubleClick={() => onOpen(i)}
                  onKeyDown={(e) => onRowKeyDown(e, i)}
                >
                  <td className="rownum">{rowOffset + i + 1}</td>
                  {cols.map((c) => {
                    const v = d[c];
                    const preview = v === undefined ? "—" : cellText(v);
                    return (
                      <td
                        key={c}
                        className={
                          v === undefined || v === null
                            ? "null"
                            : typeof v === "number" || isExtendedJsonNumeric(v)
                              ? "num"
                              : typeof v === "boolean"
                                ? "mongo-bool"
                                : ""
                        }
                        title={v === undefined ? undefined : preview}
                      >
                        {preview}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {win.bottomSpacer > 0 && (
              <tr className="nosql-spacer-row" aria-hidden="true">
                <td colSpan={cols.length + 1} style={{ height: win.bottomSpacer }} />
              </tr>
            )}
          </tbody>
        </table>
      ) : !loading ? (
        <ResultEmpty
          illustrated
          title={hasFilters ? t("No documents match these filters") : t("No documents")}
          detail={hasFilters ? t("Clear the filters to show all documents.") : undefined}
          action={
            hasFilters ? (
              <button type="button" onClick={onClearFilters}>
                {t("Clear filters")}
              </button>
            ) : undefined
          }
        />
      ) : null}
    </div>
  );
}

function DocTree({
  docs,
  selected,
  loading,
  hasFilters,
  onClearFilters,
  onSelect,
  onOpen,
  rowOffset,
}: {
  docs: Doc[];
  selected: number | null;
  loading: boolean;
  hasFilters: boolean;
  onClearFilters: () => void;
  onSelect: (i: number) => void;
  onOpen: (i: number) => void;
  rowOffset: number;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingFocusPathRef = useRef<string | null>(null);

  const cancelPendingFocus = useCallback(() => {
    pendingFocusPathRef.current = null;
  }, []);

  const { scrollTop, viewportHeight, onScroll, syncScrollTop } = useVirtualViewport(scrollRef, cancelPendingFocus);
  const [overrides, setOverrides] = useState<Map<string, boolean>>(() => new Map());
  const [focusedPath, setFocusedPath] = useState<string | null>(null);

  useLayoutEffect(() => {
    setOverrides(new Map());
    setFocusedPath(null);
    pendingFocusPathRef.current = null;
    syncScrollTop(0);
  }, [docs, syncScrollTop]);

  const rows = useMemo(
    () => flattenJsonTree(docs, overrides, 1, rowOffset),
    [docs, overrides, rowOffset],
  );

  const win = useMemo(
    () => computeVirtualWindow(rows.length, scrollTop, viewportHeight, MONGO_TREE_ROW_HEIGHT, 12, 0),
    [rows.length, scrollTop, viewportHeight],
  );

  const visibleRange = useMemo(
    () => computeVisibleRange(rows.length, scrollTop, viewportHeight, MONGO_TREE_ROW_HEIGHT, 0),
    [rows.length, scrollTop, viewportHeight],
  );

  useEffect(() => {
    const el = scrollRef.current;
    const maxScroll = el && el.scrollHeight > 0
      ? Math.max(0, el.scrollHeight - el.clientHeight)
      : Math.max(0, rows.length * MONGO_TREE_ROW_HEIGHT - viewportHeight);
    if (scrollTop > maxScroll) syncScrollTop(maxScroll);
  }, [rows.length, scrollTop, viewportHeight, syncScrollTop]);

  useEffect(() => {
    const targetPath = pendingFocusPathRef.current;
    if (!targetPath) return;
    const buttons = scrollRef.current?.querySelectorAll<HTMLButtonElement>("button[data-tree-path]");
    const match = buttons ? Array.from(buttons).find((b) => b.dataset.treePath === targetPath) : undefined;
    if (match) {
      pendingFocusPathRef.current = null;
      match.focus({ preventScroll: true });
    }
  }, [win.start, win.end, rows, focusedPath]);

  const togglePath = useCallback((path: string, currentlyExpanded: boolean) => {
    setOverrides((prev) => {
      const next = new Map(prev);
      next.set(path, !currentlyExpanded);
      return next;
    });
  }, []);

  const focusRowIndex = useCallback(
    (index: number) => {
      if (!rows.length) return;
      const clamped = Math.max(0, Math.min(rows.length - 1, index));
      const row = rows[clamped];
      setFocusedPath(row.path);
      onSelect(row.docIndex);
      const scroller = scrollRef.current;
      if (scroller) {
        const top = clamped * MONGO_TREE_ROW_HEIGHT;
        const height = Math.max(scroller.clientHeight, MONGO_TREE_ROW_HEIGHT);
        if (top < scroller.scrollTop) {
          syncScrollTop(top);
        } else if (top + MONGO_TREE_ROW_HEIGHT > scroller.scrollTop + height) {
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          syncScrollTop(Math.min(maxScroll, Math.max(0, top + MONGO_TREE_ROW_HEIGHT - height)));
        }
        const buttons = scroller.querySelectorAll<HTMLButtonElement>("button[data-tree-path]");
        const existing = Array.from(buttons).find((b) => b.dataset.treePath === row.path);
        if (existing) {
          pendingFocusPathRef.current = null;
          existing.focus({ preventScroll: true });
          return;
        }
      }
      pendingFocusPathRef.current = row.path;
    },
    [rows, onSelect, syncScrollTop],
  );

  const onTreeBlur = useCallback((e: ReactFocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      pendingFocusPathRef.current = null;
    }
  }, []);

  const onTreeKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, rowIndex: number) => {
    const row = rows[rowIndex];
    if (!row) return;
    const pageStep = Math.max(1, Math.floor(viewportHeight / MONGO_TREE_ROW_HEIGHT) - 1);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusRowIndex(rowIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusRowIndex(rowIndex - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusRowIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusRowIndex(rows.length - 1);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      focusRowIndex(rowIndex + pageStep);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      focusRowIndex(rowIndex - pageStep);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (row.expandable && !row.expanded) {
        togglePath(row.path, false);
      } else if (row.expandable && row.expanded && rowIndex + 1 < rows.length) {
        focusRowIndex(rowIndex + 1);
      }
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (row.expandable && row.expanded) {
        togglePath(row.path, true);
      } else if (row.parentPath) {
        const parentIdx = rows.findIndex((r) => r.path === row.parentPath);
        if (parentIdx >= 0) focusRowIndex(parentIdx);
      }
    } else if (e.key === " ") {
      if (row.expandable) {
        e.preventDefault();
        togglePath(row.path, row.expanded);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (row.expandable && !e.shiftKey) {
        togglePath(row.path, row.expanded);
      } else {
        onOpen(row.docIndex);
      }
    }
  };

  // Pick unique tabIndex={0} strictly from the TRUE visible range (never overscan).
  const mountedRows = useMemo(() => rows.slice(win.start, win.end), [rows, win.start, win.end]);
  const visibleRows = useMemo(
    () => rows.slice(visibleRange.visibleStart, visibleRange.visibleEnd),
    [rows, visibleRange.visibleStart, visibleRange.visibleEnd],
  );
  const mountedTabStopPath = useMemo(() => {
    if (!mountedRows.length) return null;
    if (focusedPath && visibleRows.some((r) => r.path === focusedPath)) return focusedPath;
    if (selected !== null) {
      const selRow = visibleRows.find((r) => r.docIndex === selected);
      if (selRow) return selRow.path;
    }
    return visibleRows[0]?.path ?? mountedRows[0].path;
  }, [mountedRows, visibleRows, focusedPath, selected]);

  return (
    <div
      ref={scrollRef}
      className="jtree-scroll nosql-virtual-scroll"
      data-loading={loading ? "true" : undefined}
      onScroll={onScroll}
      onBlur={onTreeBlur}
    >
      {rows.length > 0 ? (
        <div className="jtree" role="tree" aria-label={t("JSON tree")}>
          {win.topSpacer > 0 && <div className="nosql-spacer" style={{ height: win.topSpacer }} aria-hidden="true" />}
          {mountedRows.map((row, offset) => {
            const idx = win.start + offset;
            const isSelectedDoc = selected === row.docIndex;
            const isTabStop = row.path === mountedTabStopPath;
            return (
              <button
                key={row.path}
                type="button"
                role="treeitem"
                data-tree-path={row.path}
                data-doc-index={row.docIndex}
                aria-level={row.depth + 1}
                aria-expanded={row.expandable ? row.expanded : undefined}
                aria-selected={isSelectedDoc}
                tabIndex={isTabStop ? 0 : -1}
                className={`jtree-row ${row.depth === 0 ? "jtree-root" : ""} ${isSelectedDoc ? "on" : ""}`}
                style={{ paddingInlineStart: `${8 + row.depth * 16}px` }}
                onClick={() => {
                  setFocusedPath(row.path);
                  onSelect(row.docIndex);
                  if (row.expandable) togglePath(row.path, row.expanded);
                }}
                onDoubleClick={() => onOpen(row.docIndex)}
                onKeyDown={(e) => onTreeKeyDown(e, idx)}
              >
                <span className="jtree-chevron" aria-hidden="true">
                  {row.expandable ? (
                    row.expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />
                  ) : null}
                </span>
                <span className="jtree-key">{row.keyLabel}</span>
                {row.depth > 0 && <span className="jtree-colon" aria-hidden="true">:</span>}
                <span className={`jtree-val jtree-kind-${row.kind}`}>{row.summary}</span>
              </button>
            );
          })}
          {win.bottomSpacer > 0 && (
            <div className="nosql-spacer" style={{ height: win.bottomSpacer }} aria-hidden="true" />
          )}
        </div>
      ) : !loading ? (
        <ResultEmpty
          illustrated
          title={hasFilters ? t("No documents match these filters") : t("No documents")}
          detail={hasFilters ? t("Clear the filters to show all documents.") : undefined}
          action={
            hasFilters ? (
              <button type="button" onClick={onClearFilters}>
                {t("Clear filters")}
              </button>
            ) : undefined
          }
        />
      ) : null}
    </div>
  );
}

function DocList({
  docs,
  selected,
  loading,
  hasFilters,
  onClearFilters,
  onSelect,
  onOpen,
}: {
  docs: Doc[];
  selected: number | null;
  loading: boolean;
  hasFilters: boolean;
  onClearFilters: () => void;
  onSelect: (i: number) => void;
  onOpen: (i: number) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingFocusRef = useRef<number | null>(null);
  const heightsRef = useRef<Map<number, number>>(new Map());
  const pinnedBottomRef = useRef(false);
  const anchorRef = useRef<{ index: number; offsetInViewport: number } | null>(null);
  const settlePassesRef = useRef(0);
  const [heightsVersion, setHeightsVersion] = useState(0);

  const handleUserScroll = useCallback((el: HTMLDivElement) => {
    pendingFocusRef.current = null;
    settlePassesRef.current = 0;
    const distFromBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
    if (distFromBottom <= 8) {
      pinnedBottomRef.current = true;
      anchorRef.current = null;
    } else {
      pinnedBottomRef.current = false;
      const elRect = el.getBoundingClientRect();
      const cards = el.querySelectorAll<HTMLElement>("[data-json-doc]");
      let found: { index: number; offsetInViewport: number } | null = null;
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        if (rect.bottom > elRect.top + 1) {
          const idx = Number(card.dataset.jsonDoc);
          if (Number.isFinite(idx)) {
            found = { index: idx, offsetInViewport: rect.top - elRect.top };
            break;
          }
        }
      }
      anchorRef.current = found;
    }
  }, []);

  const { scrollTop, viewportHeight, onScroll, syncScrollTop } = useVirtualViewport(scrollRef, handleUserScroll);

  useEffect(() => {
    heightsRef.current = new Map();
    pinnedBottomRef.current = false;
    anchorRef.current = null;
    settlePassesRef.current = 0;
    pendingFocusRef.current = null;
    setHeightsVersion((v) => v + 1);
    syncScrollTop(0);
  }, [docs, syncScrollTop]);

  const metrics = useMemo(() => {
    void heightsVersion;
    return buildVariableOffsets(docs.length, heightsRef.current, MONGO_JSON_CARD_ESTIMATE, MONGO_JSON_CARD_GAP);
  }, [docs.length, heightsVersion]);

  const win = useMemo(
    () =>
      computeVariableVirtualWindow(
        docs.length,
        metrics.offsets,
        metrics.totalHeight,
        scrollTop,
        viewportHeight,
        4,
        MONGO_JSON_LIST_PADDING * 2,
      ),
    [docs.length, metrics.offsets, metrics.totalHeight, scrollTop, viewportHeight],
  );

  const visibleRange = useMemo(
    () =>
      computeVariableVisibleRange(
        docs.length,
        metrics.offsets,
        metrics.totalHeight,
        scrollTop,
        viewportHeight,
        MONGO_JSON_LIST_PADDING,
      ),
    [docs.length, metrics.offsets, metrics.totalHeight, scrollTop, viewportHeight],
  );

  // Measure real rendered card heights in layout phase and preserve bottom/visible anchor
  // so first-time manual scroll to bottom lands directly on the last document without touching focus.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !docs.length) return;

    let changed = false;
    const cards = scroller.querySelectorAll<HTMLElement>("[data-json-doc]");
    for (const card of cards) {
      const idx = Number(card.dataset.jsonDoc);
      if (!Number.isFinite(idx)) continue;
      const h = Math.ceil(card.getBoundingClientRect().height);
      if (h > 0 && heightsRef.current.get(idx) !== h) {
        heightsRef.current.set(idx, h);
        changed = true;
      }
    }

    if (changed && settlePassesRef.current < 10) {
      settlePassesRef.current++;
      setHeightsVersion((v) => v + 1);
      return;
    }

    if (pinnedBottomRef.current) {
      const targetBottom = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      if (Math.abs(scroller.scrollTop - targetBottom) > 1 && settlePassesRef.current < 10) {
        settlePassesRef.current++;
        syncScrollTop(targetBottom);
      }
    } else if (anchorRef.current) {
      const anchorEl = scroller.querySelector<HTMLElement>(`[data-json-doc="${anchorRef.current.index}"]`);
      if (anchorEl) {
        const elRect = scroller.getBoundingClientRect();
        const cardRect = anchorEl.getBoundingClientRect();
        const delta = cardRect.top - elRect.top - anchorRef.current.offsetInViewport;
        if (Math.abs(delta) > 2 && settlePassesRef.current < 10) {
          settlePassesRef.current++;
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          syncScrollTop(Math.min(maxScroll, Math.max(0, scroller.scrollTop + delta)));
        }
      }
    }
  }, [win.start, win.end, docs, heightsVersion, scrollTop, syncScrollTop]);

  useLayoutEffect(() => {
    const target = pendingFocusRef.current;
    if (target === null) return;
    const scroller = scrollRef.current;
    const el = scroller?.querySelector<HTMLElement>(`[data-json-doc="${target}"]`);
    if (el && scroller) {
      pendingFocusRef.current = null;
      el.scrollIntoView({ block: "nearest" });
      el.focus({ preventScroll: true });
      const actualTop = scroller.scrollTop;
      if (Math.abs(actualTop - scrollTop) > 1) syncScrollTop(actualTop);
    }
  }, [win.start, win.end, selected, docs, heightsVersion, scrollTop, syncScrollTop]);

  const focusCard = useCallback(
    (index: number) => {
      if (!docs.length) return;
      const clamped = Math.max(0, Math.min(docs.length - 1, index));
      pinnedBottomRef.current = clamped === docs.length - 1;
      anchorRef.current = null;
      settlePassesRef.current = 0;
      onSelect(clamped);
      const scroller = scrollRef.current;
      if (scroller) {
        const existing = scroller.querySelector<HTMLElement>(`[data-json-doc="${clamped}"]`);
        if (existing) {
          pendingFocusRef.current = null;
          existing.scrollIntoView({ block: "nearest" });
          existing.focus({ preventScroll: true });
          syncScrollTop(scroller.scrollTop);
          return;
        }
        const top = MONGO_JSON_LIST_PADDING + (metrics.offsets[clamped] ?? 0);
        const bottom = MONGO_JSON_LIST_PADDING + (metrics.offsets[clamped + 1] ?? top + MONGO_JSON_CARD_ESTIMATE);
        const height = Math.max(scroller.clientHeight, MONGO_JSON_CARD_ESTIMATE);
        if (clamped === 0) syncScrollTop(0);
        else if (clamped === docs.length - 1) syncScrollTop(Math.max(0, scroller.scrollHeight - scroller.clientHeight));
        else if (top < scroller.scrollTop) syncScrollTop(top);
        else if (bottom > scroller.scrollTop + height) syncScrollTop(Math.max(0, bottom - height));
      }
      pendingFocusRef.current = clamped;
    },
    [docs.length, metrics.offsets, onSelect, syncScrollTop],
  );

  const onListBlur = useCallback((e: ReactFocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      pendingFocusRef.current = null;
    }
  }, []);

  const onCardKeyDown = (e: ReactKeyboardEvent<HTMLPreElement>, i: number) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusCard(i + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusCard(i - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusCard(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusCard(docs.length - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      onSelect(i);
      onOpen(i);
    }
  };

  // Pick unique tabIndex={0} strictly from the TRUE visible range (never overscan).
  const desiredFocus = selected !== null && selected < docs.length ? selected : 0;
  const mountedTabStop =
    desiredFocus >= visibleRange.visibleStart && desiredFocus < visibleRange.visibleEnd
      ? desiredFocus
      : visibleRange.visibleStart;

  return (
    <div
      ref={scrollRef}
      className="doc-list nosql-virtual-scroll"
      role="listbox"
      aria-label={t("JSON")}
      data-loading={loading ? "true" : undefined}
      onScroll={onScroll}
      onBlur={onListBlur}
    >
      {docs.length > 0 ? (
        <>
          {win.topSpacer > 0 && <div className="nosql-spacer" style={{ height: win.topSpacer }} aria-hidden="true" />}
          {docs.slice(win.start, win.end).map((d, offset) => {
            const i = win.start + offset;
            const isSelected = selected === i;
            return (
              <pre
                key={i}
                role="option"
                data-json-doc={i}
                aria-selected={isSelected}
                tabIndex={i === mountedTabStop ? 0 : -1}
                className={`doc mongo-doc-card ${isSelected ? "on" : ""}`}
                onClick={() => onSelect(i)}
                onDoubleClick={() => onOpen(i)}
                onKeyDown={(e) => onCardKeyDown(e, i)}
              >
                {JSON.stringify(d, null, 2)}
              </pre>
            );
          })}
          {win.bottomSpacer > 0 && (
            <div className="nosql-spacer" style={{ height: win.bottomSpacer }} aria-hidden="true" />
          )}
        </>
      ) : !loading ? (
        <ResultEmpty
          illustrated
          title={hasFilters ? t("No documents match these filters") : t("No documents")}
          detail={hasFilters ? t("Clear the filters to show all documents.") : undefined}
          action={
            hasFilters ? (
              <button type="button" onClick={onClearFilters}>
                {t("Clear filters")}
              </button>
            ) : undefined
          }
        />
      ) : null}
    </div>
  );
}

function DocEditor({
  editorId,
  initial,
  isNew,
  dark,
  externalBusy,
  onSave,
  onPromotedToEdit,
  onSavedClose,
  onDelete,
  onClose,
  onDirtyChange,
}: {
  editorId: number;
  initial: Doc;
  isNew: boolean;
  dark: boolean;
  externalBusy: boolean;
  onSave: (docJson: string) => Promise<{ insertedId?: unknown }>;
  onPromotedToEdit: (editorId: number, insertedId: unknown) => void;
  onSavedClose: (editorId: number) => void;
  onDelete?: (editorId: number) => Promise<void>;
  onClose: () => void;
  onDirtyChange?: (state: DirtyTabState | null) => void;
}) {
  const { ask } = useFeedbackDialog();
  const toast = useToast();
  const initialFormatted = useMemo(() => JSON.stringify(initial, null, 2), [initial]);
  const [baselineText, setBaselineText] = useState(initialFormatted);
  const [text, setText] = useState(initialFormatted);
  const textRef = useRef(initialFormatted);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const editorHostRef = useRef<HTMLDivElement>(null);
  const dirtyChangeRef = useRef(onDirtyChange);
  dirtyChangeRef.current = onDirtyChange;
  const draftRevRef = useRef(0);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const prevBusyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isBusy = busy || externalBusy;
  const isDirty = text !== baselineText;

  // Keep DOM editor host inert while saving or deleting so pointer/keyboard input cannot alter text mid-flight.
  useEffect(() => {
    const el = editorHostRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) el.inert = isBusy;
  }, [isBusy]);

  // When a failed save/delete clears busy and focus fell to document.body, restore focus into the editor/modal.
  useEffect(() => {
    if (prevBusyRef.current && !isBusy) {
      const host = editorHostRef.current;
      const modalEl = host?.closest<HTMLElement>('[role="dialog"]');
      if (modalEl && (!document.activeElement || document.activeElement === document.body || !modalEl.contains(document.activeElement))) {
        const cmContent = host?.querySelector<HTMLElement>(".cm-content");
        (cmContent ?? modalEl).focus();
      }
    }
    prevBusyRef.current = isBusy;
  }, [isBusy]);

  useEffect(() => {
    dirtyChangeRef.current?.(isBusy ? "busy" : isDirty ? "dirty" : null);
  }, [isBusy, isDirty]);

  useEffect(
    () => () => {
      dirtyChangeRef.current?.(null);
    },
    [],
  );

  const handleEditorChange = useCallback((next: string) => {
    draftRevRef.current++;
    textRef.current = next;
    setText(next);
    setError(null);
  }, []);

  const requestClose = useCallback(async () => {
    if (isBusy) return;
    if (
      isDirty &&
      !(await ask(t("Discard unsaved changes?"), {
        title: t("Discard changes"),
        kind: "danger",
        okLabel: t("Discard"),
      }))
    ) {
      return;
    }
    onClose();
  }, [ask, isBusy, isDirty, onClose]);

  const formatJson = () => {
    if (isBusy) return;
    const content = editorHostRef.current?.querySelector(".cm-content");
    const view = content ? EditorView.findFromDOM(content as HTMLElement) : null;
    const currentText = view ? view.state.doc.toString() : textRef.current;
    const parsed = formatMongoDocumentJson(currentText);
    if (!parsed.ok) {
      setError(mongoDocumentErrorText(parsed));
      return;
    }
    if (view) {
      if (view.state.doc.toString() !== parsed.formatted) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: parsed.formatted },
          annotations: Transaction.userEvent.of("format"),
        });
      }
    } else if (currentText !== parsed.formatted) {
      draftRevRef.current++;
      textRef.current = parsed.formatted;
      setText(parsed.formatted);
    }
    setError(null);
  };

  const save = async () => {
    if (savingRef.current || isBusy) return;
    const content = editorHostRef.current?.querySelector(".cm-content");
    const view = content ? EditorView.findFromDOM(content as HTMLElement) : null;
    const currentText = view ? view.state.doc.toString() : textRef.current;
    const validated = validateMongoDocumentJson(currentText);
    if (!validated.ok) {
      return setError(mongoDocumentErrorText(validated));
    }
    const saveRev = draftRevRef.current;
    const saveText = currentText;
    const wasNew = isNew;
    savingRef.current = true;
    setError(null);
    setBusy(true);
    try {
      const res = await onSave(saveText);
      if (!mountedRef.current) return;
      // If edits occurred while the save request was in flight, keep the editor open
      // and preserve the dirty marker; if it was an insert, promote to edit mode with
      // the returned insertedId so a subsequent Save updates instead of duplicating.
      if (draftRevRef.current !== saveRev) {
        if (wasNew && res.insertedId !== undefined) {
          onPromotedToEdit(editorId, res.insertedId);
        }
        setBaselineText(saveText);
        setBusy(false);
        toast("ok", t("Document changed while saving. Your newer edits were kept."));
        return;
      }
      onSavedClose(editorId);
    } catch (e) {
      if (!mountedRef.current) return;
      setError(errText(e));
      setBusy(false);
    } finally {
      savingRef.current = false;
    }
  };

  return (
    <Modal
      title={isNew ? t("Insert document") : t("Edit document")}
      className="wide"
      bodyClassName={error ? "mongo-editor-error" : ""}
      busy={isBusy}
      dirty={isDirty}
      onClose={onClose}
      actions={
        <button type="button" onClick={formatJson} disabled={isBusy} title={t("Format JSON")}>
          <Braces size={14} aria-hidden="true" />
          {t("Format JSON")}
        </button>
      }
      footer={
        <>
          {onDelete && (
            <button type="button" className="danger" onClick={() => void onDelete(editorId)} disabled={isBusy}>
              <Trash2 size={14} aria-hidden="true" />
              {t("Delete")}
            </button>
          )}
          <span className="spacer" />
          <button type="button" onClick={() => void requestClose()} disabled={isBusy}>
            {t("Cancel")}
          </button>
          <button type="button" className="primary" onClick={() => void save()} disabled={isBusy}>
            {isNew ? t("Insert") : t("Save")}
          </button>
        </>
      }
    >
      <p className="muted small mongo-editor-hint">
        {t("Extended JSON:")} {`{"$oid": "…"}`} {t("for ObjectId,")} {`{"$date": "2026-01-02T03:04:05Z"}`}{" "}
        {t("for dates. ⌘S saves.")}
      </p>
      <div ref={editorHostRef} className={`doc-editor ${isBusy ? "doc-editor--busy" : ""}`}>
        <CodeEditor value={text} onChange={handleEditorChange} language="json" dark={dark} onSave={() => void save()} autoFocus />
      </div>
      {error && (
        <div className="status bad" role="alert">
          {error}
        </div>
      )}
    </Modal>
  );
}

function CollectionView({
  sessionId,
  db,
  coll,
  dark,
  onDirtyChange,
}: {
  sessionId: string;
  db: string;
  coll: string;
  dark: boolean;
  onDirtyChange: (state: DirtyTabState | null) => void;
}) {
  const toast = useToast();
  const { ask } = useFeedbackDialog();
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState("");
  const [projection, setProjection] = useState("");
  const [applied, setApplied] = useState({ filter: "", sort: "", projection: "" });
  const [limit, setLimit] = useState(50);
  const [page, setPage] = useState(0);
  const [docs, setDocs] = useState<Doc[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [count, setCount] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [editorDirtyState, setEditorDirtyState] = useState<DirtyTabState | null>(null);
  const [mode, setMode] = useState<"table" | "tree" | "json">("table");
  const [selected, setSelected] = useState<number | null>(null);
  const [editing, setEditing] = useState<{ id: number; doc: Doc; isNew: boolean } | null>(null);
  const [indexes, setIndexes] = useState<Doc[] | null>(null);
  const [indexesLoading, setIndexesLoading] = useState(false);
  const [indexesError, setIndexesError] = useState<string | null>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const indexesBtnRef = useRef<HTMLButtonElement | null>(null);
  const loadSeqRef = useRef(0);
  const editorSeqRef = useRef(0);
  const indexesSeqRef = useRef(0);
  const indexesLoadingRef = useRef(false);
  const indexesReturnFallbackRef = useRef(false);
  const prevIndexesRef = useRef<Doc[] | null>(null);
  const mutatingRef = useRef(false);
  const mountedRef = useRef(true);
  const editorDirtyRef = useRef<DirtyTabState | null>(null);
  editorDirtyRef.current = editorDirtyState;
  const dirtyChangeRef = useRef(onDirtyChange);
  dirtyChangeRef.current = onDirtyChange;
  const prevEditingRef = useRef(editing);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The write must be visibly busy (DocEditor aria-busy, disabled actions, tab registry)
  // before its request is issued, not after a later render or passive effect.
  const beginMutation = () => {
    mutatingRef.current = true;
    dirtyChangeRef.current("busy");
    flushSync(() => setMutating(true));
  };

  const endMutation = () => {
    mutatingRef.current = false;
    setMutating(false);
  };

  // If DocEditor closed after a reload unmounted the original trigger row and focus fell to BODY,
  // restore focus to the current visible list entry inside this collection view.
  useEffect(() => {
    if (prevEditingRef.current && !editing) {
      const raf = requestAnimationFrame(() => {
        if (document.activeElement === document.body || !document.activeElement) {
          const entry = viewRef.current?.querySelector<HTMLElement>(
            '.nosql-virtual-scroll [tabindex="0"]',
          );
          entry?.focus({ preventScroll: true });
        }
      });
      prevEditingRef.current = editing;
      return () => cancelAnimationFrame(raf);
    }
    prevEditingRef.current = editing;
  }, [editing]);

  // Report combined busy/dirty state to the tab & host dirtyTabs registry.
  useEffect(() => {
    const combined: DirtyTabState | null =
      mutating || editorDirtyState === "busy"
        ? "busy"
        : editorDirtyState === "dirty"
          ? "dirty"
          : null;
    dirtyChangeRef.current(combined);
  }, [mutating, editorDirtyState]);

  useEffect(
    () => () => {
      dirtyChangeRef.current(null);
    },
    [],
  );

  const filterErr = useMemo(() => validateMongoObjectInput(filter), [filter]);
  const sortErr = useMemo(() => validateMongoObjectInput(sort), [sort]);
  const projectionErr = useMemo(() => validateMongoObjectInput(projection), [projection]);
  const inputValidationError = useMemo(() => {
    if (filterErr) return `filter: ${mongoInputErrorText(filterErr)}`;
    if (sortErr) return `sort: ${mongoInputErrorText(sortErr)}`;
    if (projectionErr) return `projection: ${mongoInputErrorText(projectionErr)}`;
    return null;
  }, [filterErr, sortErr, projectionErr]);

  const load = useCallback(async () => {
    const seqId = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const f = applied.filter || undefined;
      const [r, n] = await Promise.all([
        api.mongoFind({
          sessionId,
          db,
          coll,
          filter: f,
          sort: applied.sort || undefined,
          projection: applied.projection || undefined,
          skip: page * limit,
          limit,
        }),
        api.mongoCount(sessionId, db, coll, f).catch(() => null),
      ]);
      if (loadSeqRef.current !== seqId) return;
      setDocs(r.docs);
      setHasMore(r.hasMore);
      setElapsed(r.elapsedMs);
      setCount(n);
      setSelected(null);
    } catch (e) {
      if (loadSeqRef.current !== seqId) return;
      setError(errText(e));
    } finally {
      if (loadSeqRef.current === seqId) setLoading(false);
    }
  }, [sessionId, db, coll, applied, page, limit]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    indexesSeqRef.current++;
    indexesLoadingRef.current = false;
    indexesReturnFallbackRef.current = false;
    setIndexesLoading(false);
    setIndexesError(null);
    setIndexes(null);
    return () => {
      indexesSeqRef.current++;
      indexesLoadingRef.current = false;
      indexesReturnFallbackRef.current = false;
    };
  }, [sessionId, db, coll]);

  useLayoutEffect(() => {
    const wasOpen = prevIndexesRef.current !== null;
    prevIndexesRef.current = indexes;
    if (!wasOpen || indexes !== null || !indexesReturnFallbackRef.current) return;
    indexesReturnFallbackRef.current = false;

    const restoreIndexesFocus = (): "kept" | "restored" | "skip" => {
      const view = viewRef.current;
      const btn = indexesBtnRef.current;
      if (!view || !view.isConnected || view.closest("[hidden]")) return "skip";
      const viewRect = view.getBoundingClientRect();
      if (viewRect.width <= 0 || viewRect.height <= 0) return "skip";
      if (topLayer()) return "skip";
      const active = document.activeElement;
      const lost =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        !active.isConnected;
      if (!lost) return "kept";
      if (!btn || !btn.isConnected || btn.disabled || btn.closest("[hidden]")) return "skip";
      const btnRect = btn.getBoundingClientRect();
      if (btnRect.width <= 0 || btnRect.height <= 0) return "skip";
      btn.focus({ preventScroll: true });
      return "restored";
    };

    const result = restoreIndexesFocus();
    if (result === "kept") return;
    const raf = requestAnimationFrame(() => {
      restoreIndexesFocus();
    });
    return () => cancelAnimationFrame(raf);
  }, [indexes]);

  const loadIndexes = useCallback(() => {
    if (indexesLoadingRef.current) return;
    const seqId = ++indexesSeqRef.current;
    indexesLoadingRef.current = true;
    indexesReturnFallbackRef.current = true;
    setIndexesLoading(true);
    setIndexesError(null);
    api
      .mongoIndexes(sessionId, db, coll)
      .then((res) => {
        if (indexesSeqRef.current !== seqId) return;
        indexesLoadingRef.current = false;
        setIndexesLoading(false);
        setIndexes(res);
      })
      .catch((e) => {
        if (indexesSeqRef.current !== seqId) return;
        indexesLoadingRef.current = false;
        indexesReturnFallbackRef.current = false;
        setIndexesLoading(false);
        const rawErr = errorDiagnostic(e).trim();
        const msg = rawErr ? localizeError(rawErr) : t("Failed to load indexes");
        setIndexesError(msg);
      });
  }, [sessionId, db, coll]);

  const closeIndexes = useCallback(() => {
    indexesSeqRef.current++;
    indexesLoadingRef.current = false;
    setIndexesLoading(false);
    setIndexes(null);
  }, []);

  const apply = () => {
    if (inputValidationError) return;
    setPage(0);
    setApplied({
      filter: normalizeMongoObjectInput(filter),
      sort: normalizeMongoObjectInput(sort),
      projection: normalizeMongoObjectInput(projection),
    });
  };

  const clearAllFilters = () => {
    setFilter("");
    setSort("");
    setProjection("");
    setPage(0);
    setApplied({ filter: "", sort: "", projection: "" });
  };

  const openEditor = useCallback((doc: Doc, isNew: boolean) => {
    const id = ++editorSeqRef.current;
    setEditing({ id, doc, isNew });
  }, []);

  const del = async (d: Doc, sourceEditorId?: number) => {
    const isBusyNow = () => mutatingRef.current || editorDirtyRef.current === "busy";
    if (isBusyNow()) return;
    if (
      !(await ask(t("Delete this document?"), {
        title: t("Delete document"),
        kind: "danger",
        okLabel: t("Delete"),
        target: `_id: ${cellText(d._id)}`,
      }))
    ) {
      return;
    }
    if (!mountedRef.current || isBusyNow()) return;
    beginMutation();
    try {
      await api.mongoDelete(sessionId, db, coll, [d._id]);
      toast("ok", t("Deleted 1 document"));
      if (!mountedRef.current) return;
      if (sourceEditorId !== undefined) {
        setEditing((prev) => (prev && prev.id === sourceEditorId ? null : prev));
      }
      await load();
    } catch (e) {
      toast("error", errText(e));
    } finally {
      endMutation();
    }
  };

  const saveDocument = async (
    target: { id: number; doc: Doc; isNew: boolean },
    nextDocJson: string,
  ): Promise<{ insertedId?: unknown }> => {
    if (mutatingRef.current) return {};
    beginMutation();
    try {
      let insertedId: unknown;
      if (target.isNew) {
        insertedId = await api.mongoInsert(sessionId, db, coll, nextDocJson);
        toast("ok", t("Inserted 1 document"));
      } else {
        await api.mongoReplace(sessionId, db, coll, target.doc._id, nextDocJson);
        toast("ok", t("Saved"));
      }
      if (mountedRef.current) await load();
      return { insertedId };
    } finally {
      endMutation();
    }
  };

  const promoteInsertToEdit = useCallback((editorId: number, insertedId: unknown) => {
    setEditing((prev) =>
      prev && prev.id === editorId
        ? { ...prev, isNew: false, doc: { ...prev.doc, _id: insertedId } }
        : prev,
    );
  }, []);

  const renderField = (
    name: "filter" | "sort" | "projection",
    value: string,
    set: (v: string) => void,
    placeholder: string,
    err: MongoInputErrorKind | null,
    clearLabel: string,
  ) => (
    <label className="mongo-field">
      <span className="muted">{name}</span>
      <span className="nosql-input-wrap">
        <input
          value={value}
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && apply()}
          placeholder={placeholder}
          aria-invalid={err ? "true" : undefined}
          spellCheck={false}
        />
        {value && (
          <button
            type="button"
            className="nosql-input-clear"
            aria-label={clearLabel}
            title={clearLabel}
            onClick={() => {
              set("");
              if (applied[name]) {
                setPage(0);
                setApplied((prev) => ({ ...prev, [name]: "" }));
              }
            }}
          >
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </span>
    </label>
  );

  const open = (i: number) => openEditor(docs[i], false);
  const sel = selected !== null ? docs[selected] : null;
  const hasFilters = !!(applied.filter || applied.sort || applied.projection);
  const fromRow = docs.length ? page * limit + 1 : 0;
  const toRow = page * limit + docs.length;

  return (
    <div ref={viewRef} className="tableview">
      <div className="toolbar mongo-toolbar">
        {renderField("filter", filter, setFilter, "{ age: { $gt: 18 } }", filterErr, t("Clear filter"))}
        {renderField("sort", sort, setSort, "{ _id: -1 }", sortErr, t("Clear sort"))}
        {renderField("projection", projection, setProjection, "{ name: 1 }", projectionErr, t("Clear projection"))}
        <button type="button" className="primary" onClick={apply} disabled={loading || !!inputValidationError}>
          <Search size={14} aria-hidden="true" />
          {t("Find")}
        </button>
      </div>
      {inputValidationError && (
        <div className="nosql-inline-error" role="alert">
          {inputValidationError}
        </div>
      )}
      <div className="toolbar mongo-action-toolbar">
        <div className="seg pill" role="group" aria-label={t("Document view")}>
          <button
            type="button"
            className={mode === "table" ? "on" : ""}
            aria-pressed={mode === "table"}
            onClick={() => setMode("table")}
          >
            {t("Table")}
          </button>
          <button
            type="button"
            className={mode === "tree" ? "on" : ""}
            aria-pressed={mode === "tree"}
            onClick={() => setMode("tree")}
          >
            {t("Tree")}
          </button>
          <button
            type="button"
            className={mode === "json" ? "on" : ""}
            aria-pressed={mode === "json"}
            onClick={() => setMode("json")}
          >
            {t("JSON")}
          </button>
        </div>
        <div className="mongo-actions">
          <button type="button" onClick={() => openEditor({}, true)} disabled={mutating}>
            <Plus size={14} aria-hidden="true" />
            {t("Insert")}
          </button>
          <button type="button" onClick={() => sel && open(selected!)} disabled={!sel || mutating}>
            <Pencil size={14} aria-hidden="true" />
            {t("Edit")}
          </button>
          <button type="button" className="danger" onClick={() => sel && void del(sel)} disabled={!sel || mutating}>
            <Trash2 size={14} aria-hidden="true" />
            {t("Delete")}
          </button>
          <button
            ref={indexesBtnRef}
            type="button"
            disabled={indexesLoading}
            aria-busy={indexesLoading || undefined}
            onClick={loadIndexes}
          >
            {indexesLoading ? (
              <span className="loading-spinner" aria-hidden="true" />
            ) : (
              <ListTree size={14} aria-hidden="true" />
            )}
            {t("Indexes")}
          </button>
          <button type="button" onClick={() => void load()} disabled={loading} title={t("Refresh")} aria-label={t("Refresh")}>
            <RefreshCw size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      {(loading || indexesLoading) && (
        <div
          className={`nosql-progress${indexesLoading ? " mongo-indexes-progress" : ""}`}
          role="status"
          aria-live="polite"
          aria-busy="true"
          aria-label={indexesLoading ? t("Loading indexes…") : t("Loading documents…")}
        >
          <div className="nosql-progress-bar" />
        </div>
      )}
      {indexesLoading && (
        <div className="mongo-indexes-status" role="status" aria-live="polite" aria-busy="true">
          <span className="loading-spinner" aria-hidden="true" />
          <span>{t("Loading indexes…")}</span>
        </div>
      )}
      {!indexesLoading && indexesError !== null && (
        <div className="mongo-indexes-error" role="alert">
          <span className="mongo-indexes-error-text">{indexesError}</span>
          <span className="mongo-indexes-error-actions">
            <button type="button" className="mongo-inline-retry" onClick={loadIndexes}>
              {t("Retry")}
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("Close")}
              title={t("Close")}
              onClick={() => setIndexesError(null)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </span>
        </div>
      )}
      {error && (
        <pre className="error" role="alert">
          {error}
        </pre>
      )}
      {mode === "table" ? (
        <DocTable
          docs={docs}
          selected={selected}
          loading={loading}
          hasFilters={hasFilters}
          onClearFilters={clearAllFilters}
          onSelect={setSelected}
          onOpen={open}
          rowOffset={page * limit}
        />
      ) : mode === "tree" ? (
        <DocTree
          docs={docs}
          selected={selected}
          loading={loading}
          hasFilters={hasFilters}
          onClearFilters={clearAllFilters}
          onSelect={setSelected}
          onOpen={open}
          rowOffset={page * limit}
        />
      ) : (
        <DocList
          docs={docs}
          selected={selected}
          loading={loading}
          hasFilters={hasFilters}
          onClearFilters={clearAllFilters}
          onSelect={setSelected}
          onOpen={open}
        />
      )}
      <div className="statusbar mongo-statusbar">
        <button
          type="button"
          disabled={page === 0 || loading}
          onClick={() => setPage((p) => p - 1)}
          aria-label={t("Previous page")}
          title={t("Previous page")}
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <span className="nosql-range">
          {count !== null
            ? `${fromRow}–${toRow} ${tf("of {count}", { count })}`
            : `${fromRow}–${toRow}`}
        </span>
        <button
          type="button"
          disabled={!hasMore || loading}
          onClick={() => setPage((p) => p + 1)}
          aria-label={t("Next page")}
          title={t("Next page")}
        >
          <ChevronRight size={14} aria-hidden="true" />
        </button>
        <select
          aria-label={t("Pagination")}
          value={limit}
          onChange={(e) => {
            setLimit(Number(e.target.value));
            setPage(0);
          }}
        >
          {[20, 50, 200, 1000].map((n) => (
            <option key={n} value={n}>
              {n} {t("/ page")}
            </option>
          ))}
        </select>
        {loading ? (
          <span className="muted">{t("Loading documents…")}</span>
        ) : indexesLoading ? (
          <span className="muted">{t("Loading indexes…")}</span>
        ) : (
          <span className="muted mongo-edit-hint">{t("double-click a document to edit")}</span>
        )}
        <span className="spacer" />
        {elapsed !== null && <span className="muted">{elapsed} ms</span>}
      </div>

      {editing && (
        <DocEditor
          key={editing.id}
          editorId={editing.id}
          initial={editing.doc}
          isNew={editing.isNew}
          dark={dark}
          externalBusy={mutating}
          onClose={() => setEditing((prev) => (prev && prev.id === editing.id ? null : prev))}
          onPromotedToEdit={promoteInsertToEdit}
          onSavedClose={(id) => setEditing((prev) => (prev && prev.id === id ? null : prev))}
          onDirtyChange={setEditorDirtyState}
          onDelete={editing.isNew ? undefined : (id) => del(editing.doc, id)}
          onSave={(d) => saveDocument(editing, d)}
        />
      )}
      {indexes && (
        <Modal
          title={`${t("Indexes ·")} ${coll}`}
          className="wide"
          onClose={closeIndexes}
          actions={
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(JSON.stringify(indexes, null, 2))
                  .then(() => toast("ok", t("Copied")))
                  .catch(() => toast("error", t("Copy failed. Try again.")));
              }}
            >
              <Copy size={14} aria-hidden="true" />
              {t("Copy")}
            </button>
          }
          footer={
            <>
              <span className="spacer" />
              <button type="button" onClick={closeIndexes}>
                {t("Close")}
              </button>
            </>
          }
        >
          <pre className="sql-preview">{JSON.stringify(indexes, null, 2)}</pre>
        </Modal>
      )}
    </div>
  );
}

interface ShellEntry {
  db: string;
  line: string;
  docs?: Doc[];
  value?: unknown;
  error?: string;
  ms?: number;
}

function ShellView({
  sessionId,
  db,
  onUse,
  dark,
  visible,
}: {
  sessionId: string;
  db: string;
  onUse: (db: string) => void;
  dark: boolean;
  visible: boolean;
}) {
  const [text, setText] = useState("");
  const [out, setOut] = useState<ShellEntry[]>([]);
  const [running, setRunning] = useState(false);
  const ref = useRef<ReactCodeMirrorRef>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const queryRef = useRef<HTMLDivElement>(null);
  const editorWrapRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const onUseRef = useRef(onUse);
  onUseRef.current = onUse;

  const editorSplit = useNosqlSplit({
    storageKey: NOSQL_SPLIT_KEYS.mongoShellEditor,
    axis: "y",
    edge: "start",
    min: SHELL_EDITOR_MIN_HEIGHT,
    minOther: SHELL_MIN_RESULTS_HEIGHT,
    hardMax: SHELL_EDITOR_HARD_MAX_HEIGHT,
    maxRatio: 0.72,
    chromeSize: 8,
    fallbackSize: 160,
    containerRef: queryRef,
    paneRef: editorWrapRef,
    chromeRef: toolbarRef,
    enabled: visible,
  });

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [out]);

  const run = async () => {
    const view = ref.current?.view;
    let line = text;
    if (view) {
      const { from, to } = view.state.selection.main;
      line = from !== to ? view.state.sliceDoc(from, to) : view.state.doc.lineAt(from).text.trim() || text;
    }
    line = line.trim();
    if (!line || running) return;
    setRunning(true);
    try {
      const r = await api.mongoShell(sessionId, db, line);
      setOut((o) => [
        ...o,
        {
          db,
          line,
          docs: r.kind === "docs" ? r.docs : undefined,
          value: r.kind === "value" ? r.value : undefined,
          ms: r.elapsedMs,
        },
      ]);
      if (r.db) onUseRef.current(r.db);
    } catch (e) {
      setOut((o) => [...o, { db, line, error: errText(e) }]);
    } finally {
      setRunning(false);
    }
  };
  const runRef = useRef(run);
  runRef.current = run;

  const { vim: vimOn } = useSettings();
  const editorTheme = useMemo(() => createEditorTheme(dark), [dark]);
  const extensions = useMemo(
    () => [
      ...(vimOn ? [vimExtension(() => void runRef.current())] : []),
      javascript(),
      Prec.highest(
        keymap.of([
          {
            key: "Mod-Enter",
            run: () => {
              void runRef.current();
              return true;
            },
          },
        ]),
      ),
    ],
    [vimOn],
  );

  return (
    <div ref={queryRef} className={`query mongo-shell-query${editorSplit.resizing ? " is-resizing" : ""}`}>
      <div
        ref={editorWrapRef}
        className={`editor mongo-editor${vimOn ? " vim-on" : ""}`}
        style={
          editorSplit.effectiveSize !== null
            ? { height: `${editorSplit.effectiveSize}px`, maxHeight: `${editorSplit.max}px` }
            : { maxHeight: `${editorSplit.max}px` }
        }
      >
        <CodeMirror
          ref={ref}
          value={text}
          onChange={setText}
          extensions={extensions}
          theme={editorTheme}
          height="100%"
          placeholder={
            'db.users.find({ age: { $gt: 18 } }).sort({ _id: -1 }).limit(20)\ndb.users.aggregate([{ $group: { _id: "$city", n: { $sum: 1 } } }])\nshow collections · use otherdb · db.runCommand({ dbStats: 1 })'
          }
          basicSetup={{ foldGutter: false }}
        />
        {vimOn && <span className="vim-badge">VIM</span>}
      </div>
      <div
        className={`nosql-splitter nosql-splitter--horizontal${editorSplit.resizing ? " is-resizing" : ""}`}
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("Resize MongoDB shell editor and results")}
        aria-valuemin={SHELL_EDITOR_MIN_HEIGHT}
        aria-valuemax={editorSplit.max}
        aria-valuenow={editorSplit.renderedSize}
        title={t("Drag to resize. Double-click to reset.")}
        tabIndex={0}
        data-splitter="mongo-shell"
        onPointerDown={editorSplit.onPointerDown}
        onDoubleClick={editorSplit.onDoubleClick}
        onKeyDown={editorSplit.onKeyDown}
      />
      <div ref={toolbarRef} className="toolbar mongo-shell-toolbar">
        <button type="button" className="primary" onClick={() => void run()} disabled={running}>
          {running ? t("Running…") : t("Run")}
        </button>
        <span className="muted mongo-shell-hint">
          {t("⌘↵ runs the current line or selection · db =")} {db}
        </span>
        <span className="spacer" />
        <button type="button" onClick={() => setOut([])} disabled={!out.length}>
          <Eraser size={14} aria-hidden="true" />
          {t("Clear")}
        </button>
      </div>
      <div className="results shell-out">
        {out.map((e, i) => (
          <div key={i} className="shell-entry">
            <div className="prompt">
              {e.db}&gt; {e.line}
              {e.ms !== undefined && <span className="muted"> · {e.ms} ms</span>}
            </div>
            {e.error ? (
              <pre className="error" role="alert">
                {e.error}
              </pre>
            ) : e.docs ? (
              <pre className="value">
                {e.docs.length ? e.docs.map((d) => JSON.stringify(d, null, 2)).join("\n") : t("(no documents)")}
              </pre>
            ) : (
              <pre className="value">{JSON.stringify(e.value, null, 2)}</pre>
            )}
          </div>
        ))}
        {!out.length && <ResultEmpty title={t("Results appear here.")} />}
        <div ref={endRef} />
      </div>
    </div>
  );
}

export function MongoWorkspace({ session, dark, connectionName, env, dirtyTabs, showTabNumbers }: MongoWorkspaceProps) {
  useSettings();
  const sid = session.sessionId;
  const toast = useToast();
  const { ask, message } = useFeedbackDialog();
  const [dbs, setDbs] = useState<string[]>([]);
  const [db, setDb] = useState(session.defaultSchema || "admin");
  const [colls, setColls] = useState<string[]>([]);
  const [collectionsLoading, setCollectionsLoading] = useState(true);
  const [collectionsLoaded, setCollectionsLoaded] = useState(false);
  const [collectionsError, setCollectionsError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [tabs, setTabs] = useState<Tab[]>(() => [{ id: newId(), type: "shell" }]);
  const [active, setActive] = useState(() => tabs[0].id);
  const [dirtyMap, setDirtyMap] = useState<Record<string, DirtyTabState>>({});
  const [tabOverflow, setTabOverflow] = useState({ left: false, right: false });
  const [showAllTabs, setShowAllTabs] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const collListRef = useRef<HTMLUListElement>(null);
  const collSeqRef = useRef(0);
  const tabListRef = useRef<HTMLDivElement>(null);
  const allTabsButtonRef = useRef<HTMLButtonElement>(null);
  const activeMenuItemRef = useRef<HTMLButtonElement>(null);

  const sidebarSplit = useNosqlSplit({
    storageKey: NOSQL_SPLIT_KEYS.mongoSidebar,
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

  const dbRef = useRef(db);
  dbRef.current = db;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeRef = useRef(active);
  activeRef.current = active;
  const dirtyMapRef = useRef(dirtyMap);
  dirtyMapRef.current = dirtyMap;

  const setTabDirty = useCallback(
    (tabId: string, state: DirtyTabState | null) => {
      if (dirtyTabs) {
        const states = dirtyTabs.current.get(sid) ?? new Map<string, DirtyTabState>();
        if (state) states.set(tabId, state);
        else states.delete(tabId);
        if (states.size) dirtyTabs.current.set(sid, states);
        else dirtyTabs.current.delete(sid);
      }
      setDirtyMap((prev) => {
        if (!state) {
          if (!(tabId in prev)) return prev;
          const next = { ...prev };
          delete next[tabId];
          return next;
        }
        if (prev[tabId] === state) return prev;
        return { ...prev, [tabId]: state };
      });
    },
    [dirtyTabs, sid],
  );

  useEffect(
    () => () => {
      dirtyTabs?.current.delete(sid);
    },
    [dirtyTabs, sid],
  );

  useEffect(() => {
    api
      .mongoDatabases(sid)
      .then(setDbs)
      .catch((e) => toast("error", errText(e)));
  }, [sid, toast]);

  const loadColls = useCallback(
    (targetDb = dbRef.current, reset = false) => {
      const seqId = ++collSeqRef.current;
      if (reset) {
        setColls([]);
        setCollectionsLoaded(false);
      }
      setCollectionsLoading(true);
      setCollectionsError(null);
      api
        .mongoCollections(sid, targetDb)
        .then((list) => {
          if (collSeqRef.current !== seqId) return;
          setColls(list);
          setCollectionsLoaded(true);
          setCollectionsLoading(false);
        })
        .catch((e) => {
          if (collSeqRef.current !== seqId) return;
          const rawErr = errorDiagnostic(e).trim();
          const msg = rawErr ? localizeError(rawErr) : t("Failed to load collections");
          setColls([]);
          setCollectionsLoaded(false);
          setCollectionsError(msg);
          setCollectionsLoading(false);
          toast("error", msg);
        });
    },
    [sid, toast],
  );

  useEffect(() => {
    loadColls(db, true);
    return () => {
      collSeqRef.current++;
    };
  }, [db, loadColls]);

  const readLiveStates = useCallback(
    (tabIds: string[]) => {
      const hostMap = dirtyTabs?.current.get(sid);
      const localMap = dirtyMapRef.current;
      return tabIds
        .map((id) => hostMap?.get(id) ?? localMap[id])
        .filter((s): s is DirtyTabState => !!s);
    },
    [dirtyTabs, sid],
  );

  const switchDb = useCallback(
    async (d: string) => {
      if (d === dbRef.current) return;
      const collTabIds = tabsRef.current.filter((tab) => tab.type === "coll").map((tab) => tab.id);
      const states = readLiveStates(collTabIds);
      if (states.includes("busy")) {
        await message(t("Wait for the commit to finish before closing this tab."), { kind: "warning" });
        return;
      }
      if (states.includes("dirty")) {
        const ok = await ask(t("Discard uncommitted changes in this connection?"), {
          title: t("Discard changes"),
          kind: "warning",
          okLabel: t("Discard"),
        });
        if (!ok) return;
        const latestCollIds = tabsRef.current.filter((tab) => tab.type === "coll").map((tab) => tab.id);
        if (readLiveStates(latestCollIds).includes("busy")) {
          await message(t("Wait for the commit to finish before closing this tab."), { kind: "warning" });
          return;
        }
      }
      const closingIds = tabsRef.current.filter((tab) => tab.type === "coll").map((tab) => tab.id);
      for (const id of closingIds) setTabDirty(id, null);
      collSeqRef.current++;
      setColls([]);
      setCollectionsLoading(true);
      setCollectionsLoaded(false);
      setCollectionsError(null);
      setDb(d);
      setTabs((ts) => {
        const kept = ts.filter((item) => item.type === "shell");
        if (!kept.some((item) => item.id === activeRef.current)) {
          setActive(kept[0]?.id ?? "");
        }
        return kept;
      });
      setDbs((x) => (x.includes(d) ? x : [...x, d].sort()));
    },
    [ask, message, readLiveStates, setTabDirty],
  );

  const openColl = (coll: string) => {
    const existing = tabs.find((item) => item.type === "coll" && item.coll === coll);
    if (existing) return setActive(existing.id);
    const tab: Tab = { id: newId(), type: "coll", coll };
    setTabs((ts) => [...ts, tab]);
    setActive(tab.id);
  };

  const closeTab = useCallback(
    async (id: string) => {
      const state = dirtyTabs?.current.get(sid)?.get(id) ?? dirtyMapRef.current[id];
      if (state === "busy") {
        await message(t("Wait for the commit to finish before closing this tab."), { kind: "warning" });
        return;
      }
      if (
        state === "dirty" &&
        !(await ask(t("Discard uncommitted changes in this tab?"), {
          title: t("Discard changes"),
          kind: "warning",
          okLabel: t("Discard"),
        }))
      ) {
        return;
      }
      const latestState = dirtyTabs?.current.get(sid)?.get(id) ?? dirtyMapRef.current[id];
      if (latestState === "busy") {
        await message(t("Wait for the commit to finish before closing this tab."), { kind: "warning" });
        return;
      }
      setTabDirty(id, null);
      setTabs((ts) => {
        const i = ts.findIndex((item) => item.id === id);
        const next = ts.filter((item) => item.id !== id);
        if (id === activeRef.current) setActive(next[Math.max(0, i - 1)]?.id ?? "");
        return next;
      });
    },
    [ask, dirtyTabs, message, setTabDirty, sid],
  );

  useEffect(() => {
    const onAction = (event: Event) => {
      const { sessionId, action } = (event as CustomEvent<{ sessionId: string; action: string }>).detail;
      if (sessionId !== sid || action !== "close-database-tab" || !tabs.length) return;
      event.preventDefault();
      void closeTab((tabs.find((tab) => tab.id === active) ?? tabs[0]).id);
    };
    window.addEventListener("dbdock:database-action", onAction);
    return () => window.removeEventListener("dbdock:database-action", onAction);
  }, [active, closeTab, sid, tabs]);

  const shown = useMemo(
    () => colls.filter((c) => c.toLowerCase().includes(filter.toLowerCase())),
    [colls, filter],
  );

  const onCollKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!shown.length) return;
    let next: number | null = null;
    if (e.key === "ArrowDown") next = Math.min(shown.length - 1, index + 1);
    else if (e.key === "ArrowUp") next = Math.max(0, index - 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = shown.length - 1;
    if (next === null) return;
    e.preventDefault();
    const btns = collListRef.current?.querySelectorAll<HTMLButtonElement>("button.nosql-list-btn");
    const target = btns?.[next];
    if (target) {
      target.scrollIntoView({ block: "nearest" });
      target.focus({ preventScroll: true });
    }
  };

  const onTabKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!tabs.length) return;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (e.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = tabs.length - 1;
    if (next === null) return;
    e.preventDefault();
    const targetTab = tabs[next];
    setActive(targetTab.id);
    const btns = tabListRef.current?.querySelectorAll<HTMLButtonElement>('button[role="tab"]');
    btns?.[next]?.focus();
  };

  const updateTabOverflow = useCallback(() => {
    const el = tabListRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setTabOverflow((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  const scrollActiveTabIntoView = useCallback(() => {
    const strip = tabListRef.current;
    if (!strip) return;
    const activeEl = strip.querySelector<HTMLElement>(".nosql-tab.on");
    if (activeEl) {
      const stripRect = strip.getBoundingClientRect();
      const tabRect = activeEl.getBoundingClientRect();
      if (stripRect.width > 0) {
        if (tabRect.right > stripRect.right) {
          strip.scrollLeft += Math.ceil(tabRect.right - stripRect.right);
        } else if (tabRect.left < stripRect.left) {
          strip.scrollLeft -= Math.ceil(stripRect.left - tabRect.left);
        }
      }
    }
    updateTabOverflow();
  }, [updateTabOverflow]);

  useLayoutEffect(() => {
    scrollActiveTabIntoView();
  }, [active, tabs, showTabNumbers, sidebarOpen, sidebarSplit.renderedSize, scrollActiveTabIntoView]);

  useEffect(() => {
    const el = tabListRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => scrollActiveTabIntoView());
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollActiveTabIntoView]);

  const showAllTabsTrigger = tabOverflow.left || tabOverflow.right || tabs.length > 2;
  useEffect(() => {
    if (showAllTabs && !showAllTabsTrigger) setShowAllTabs(false);
  }, [showAllTabs, showAllTabsTrigger]);

  useEffect(() => {
    if (showAllTabs) activeMenuItemRef.current?.focus({ preventScroll: true });
  }, [showAllTabs]);

  const isProd = env === "production";
  const displayConnectionName = connectionName?.trim() || "MongoDB";

  return (
    <div className={`workspace mongo-workspace nosql-workspace${isProd ? " is-production" : ""}`} data-env={env || "none"}>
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
          <select value={db} onChange={(e) => void switchDb(e.target.value)} title={t("Database")} aria-label={t("Database")}>
            {[...new Set([db, ...dbs])].map((d) => (
              <option key={d}>{d}</option>
            ))}
          </select>
          <div className="row">
            <span className="nosql-input-wrap">
              <input
                className="search"
                placeholder={t("Filter collections")}
                aria-label={t("Filter collections")}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              {filter && (
                <button
                  type="button"
                  className="nosql-input-clear"
                  aria-label={t("Clear filter")}
                  onClick={() => setFilter("")}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </span>
            <button
              type="button"
              onClick={() => loadColls(db)}
              disabled={collectionsLoading}
              aria-busy={collectionsLoading || undefined}
              title={t("Reload")}
              aria-label={t("Reload")}
            >
              {collectionsLoading ? (
                <span className="loading-spinner" aria-hidden="true" />
              ) : (
                <RefreshCw size={14} aria-hidden="true" />
              )}
            </button>
          </div>
          {collectionsLoading && colls.length > 0 && (
            <div className="mongo-coll-refresh-banner" role="status" aria-live="polite" aria-busy="true">
              <div className="nosql-progress" aria-hidden="true">
                <div className="nosql-progress-bar" />
              </div>
              <span className="loading-status">
                <span className="loading-spinner" aria-hidden="true" />
                <span>{t("Loading collections…")}</span>
              </span>
            </div>
          )}
          <ul
            ref={collListRef}
            className="list nosql-list"
            aria-label={t("Collections")}
            aria-busy={collectionsLoading || undefined}
          >
            {collectionsLoading && colls.length === 0 && (
              <li
                className="mongo-coll-loading"
                role="status"
                aria-live="polite"
                aria-busy="true"
              >
                <div className="nosql-progress" aria-hidden="true">
                  <div className="nosql-progress-bar" />
                </div>
                <span className="loading-status">
                  <span className="loading-spinner" aria-hidden="true" />
                  <span>{t("Loading collections…")}</span>
                </span>
              </li>
            )}
            {!collectionsLoading && collectionsError !== null && (
              <li className="mongo-coll-error" role="alert">
                <span className="mongo-coll-error-text">{collectionsError}</span>
                <button
                  type="button"
                  className="mongo-inline-retry"
                  onClick={() => loadColls(db)}
                >
                  {t("Retry")}
                </button>
              </li>
            )}
            {collectionsError === null &&
              shown.map((c, idx) => {
                const on = tabs.some((item) => item.id === active && item.type === "coll" && item.coll === c);
                return (
                  <li key={c} className={on ? "on" : ""}>
                    <button
                      type="button"
                      className="nosql-list-btn"
                      aria-current={on ? "true" : undefined}
                      title={c}
                      onClick={() => openColl(c)}
                      onKeyDown={(e) => onCollKeyDown(e, idx)}
                    >
                      <Table2 size={14} className="nosql-item-icon" aria-hidden="true" />
                      <span className="nosql-item-label">{c}</span>
                    </button>
                  </li>
                );
              })}
            {!collectionsLoading && collectionsError === null && collectionsLoaded && colls.length === 0 && (
              <li className="muted nosql-empty-li">{t("No collections")}</li>
            )}
            {!collectionsLoading && collectionsError === null && collectionsLoaded && colls.length > 0 && shown.length === 0 && (
              <li className="muted nosql-empty-li">{t("No matching collections")}</li>
            )}
          </ul>
        </aside>
        {sidebarOpen && (
          <div
            className={`nosql-splitter nosql-splitter--vertical${sidebarSplit.resizing ? " is-resizing" : ""}`}
            role="separator"
            aria-orientation="vertical"
            aria-label={t("Resize collections sidebar")}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={sidebarSplit.max}
            aria-valuenow={sidebarSplit.renderedSize}
            title={t("Drag to resize. Double-click to reset.")}
            tabIndex={0}
            data-splitter="mongo-sidebar"
            onPointerDown={sidebarSplit.onPointerDown}
            onDoubleClick={sidebarSplit.onDoubleClick}
            onKeyDown={sidebarSplit.onKeyDown}
          />
        )}
        <section className="main">
          <div className={`sql-connection-context nosql-context-bar${isProd ? " production" : ""}`}>
            <button
              type="button"
              className="link sidebar-toggle"
              aria-expanded={sidebarOpen}
              aria-label={t("Collections")}
              title={t("Collections")}
              onClick={() => setSidebarOpen((v) => !v)}
            >
              <PanelLeft size={16} aria-hidden="true" />
            </button>
            {isProd ? <ShieldAlert size={15} aria-hidden="true" /> : <Database size={15} aria-hidden="true" />}
            <EnvBadge env={env ?? ""} />
            <strong className="nosql-context-name" title={displayConnectionName}>{displayConnectionName}</strong>
            <span className="sql-context-database nosql-context-kind" title="MongoDB">MongoDB</span>
            <span className="sql-context-database nosql-context-db" title={db}>{db}</span>
          </div>
          <div className="sql-tab-bar nosql-tab-bar">
            <div className={`sql-tab-strip-wrap nosql-tab-strip-wrap${tabOverflow.left ? " overflow-left" : ""}${tabOverflow.right ? " overflow-right" : ""}`}>
              <div
                ref={tabListRef}
                className="sql-tab-strip nosql-tab-strip"
                role="tablist"
                aria-label={t("Workspace tabs")}
                onScroll={updateTabOverflow}
              >
                {tabs.map((tab, idx) => {
                  const label = tab.type === "coll" ? tab.coll : t("Shell");
                  const isActive = tab.id === active;
                  const isDirty = !!dirtyMap[tab.id];
                  return (
                    <div key={tab.id} className={`tab sql-workspace-tab nosql-tab${isActive ? " on" : ""}${isDirty ? " is-dirty" : ""}`}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        tabIndex={isActive ? 0 : -1}
                        className="link sql-tab-select nosql-tab-btn"
                        title={isDirty ? `${label} · ${t("Unsaved changes")}` : label}
                        onClick={() => setActive(tab.id)}
                        onKeyDown={(e) => onTabKeyDown(e, idx)}
                      >
                        {tab.type === "coll" ? (
                          <Table2 size={14} aria-hidden="true" />
                        ) : (
                          <SquareTerminal size={14} aria-hidden="true" />
                        )}
                        <span className="sql-tab-name">{label}</span>
                        {isDirty && (
                          <span
                            className="sql-tab-dirty nosql-dirty-dot"
                            role="img"
                            aria-label={t("Unsaved changes")}
                            title={t("Unsaved changes")}
                          />
                        )}
                        {showTabNumbers && idx < 9 && (
                          <kbd className="tab-number nosql-tab-num" aria-hidden="true">
                            {idx + 1}
                          </kbd>
                        )}
                      </button>
                      <button
                        type="button"
                        className="x"
                        aria-label={tf("Close tab {name}", { name: label })}
                        title={tf("Close tab {name}", { name: label })}
                        onClick={() => void closeTab(tab.id)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
            {showAllTabsTrigger && (
              <button
                ref={allTabsButtonRef}
                type="button"
                className="tab-add sql-tab-all nosql-tab-all"
                aria-label={t("All open tabs")}
                title={t("All open tabs")}
                aria-haspopup="menu"
                aria-expanded={showAllTabs}
                onClick={() => setShowAllTabs((prev) => !prev)}
              >
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="tab-add nosql-tab-add"
              onClick={() => {
                const tab: Tab = { id: newId(), type: "shell" };
                setTabs((ts) => [...ts, tab]);
                setActive(tab.id);
              }}
            >
              <SquareTerminal size={14} aria-hidden="true" />
              <span>{t("Shell")}</span>
            </button>
            {showAllTabs && allTabsButtonRef.current && (
              <Menu
                anchor={allTabsButtonRef.current}
                label={t("All open tabs")}
                className="menu sql-tab-menu sql-tab-all-menu mongo-tab-menu"
                onClose={() => setShowAllTabs(false)}
              >
                {tabs.map((tab) => {
                  const label = tab.type === "coll" ? tab.coll : t("Shell");
                  const parts = splitMenuTabLabel(label);
                  const isCurrent = tab.id === active;
                  const isDirty = !!dirtyMap[tab.id];
                  return (
                    <button
                      key={tab.id}
                      ref={isCurrent ? activeMenuItemRef : undefined}
                      type="button"
                      role="menuitem"
                      aria-label={label}
                      title={label}
                      aria-current={isCurrent ? "true" : undefined}
                      className={`sql-tab-menu-item${isCurrent ? " on" : ""}`}
                      onClick={() => {
                        setShowAllTabs(false);
                        setActive(tab.id);
                      }}
                    >
                      {tab.type === "coll" ? (
                        <Table2 size={14} aria-hidden="true" />
                      ) : (
                        <SquareTerminal size={14} aria-hidden="true" />
                      )}
                      <span className="sql-tab-menu-label mongo-tab-menu-label">
                        {parts ? (
                          <>
                            <span className="mongo-tab-menu-prefix">{parts.prefix}</span>
                            <span className="mongo-tab-menu-suffix">{parts.suffix}</span>
                          </>
                        ) : (
                          <span className="mongo-tab-menu-prefix">{label}</span>
                        )}
                      </span>
                      {isDirty && (
                        <span className="sql-tab-dirty nosql-dirty-dot" role="img" aria-label={t("Unsaved changes")} />
                      )}
                      {isCurrent && <Check size={13} className="sql-tab-menu-check" aria-hidden="true" />}
                    </button>
                  );
                })}
              </Menu>
            )}
          </div>
          <div className="tab-body">
            {tabs.map((tab) => (
              <div key={tab.id} className="tab-pane" role="tabpanel" hidden={tab.id !== active}>
                {tab.type === "coll" ? (
                  <CollectionView
                    sessionId={sid}
                    db={db}
                    coll={tab.coll}
                    dark={dark}
                    onDirtyChange={(state) => setTabDirty(tab.id, state)}
                  />
                ) : (
                  <ShellView
                    sessionId={sid}
                    db={db}
                    onUse={(d) => void switchDb(d)}
                    dark={dark}
                    visible={tab.id === active}
                  />
                )}
              </div>
            ))}
            {!tabs.length && (
              <ResultEmpty
                illustrated
                title={t("No open tabs")}
                detail={t("Pick a collection, or open a shell.")}
              />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
