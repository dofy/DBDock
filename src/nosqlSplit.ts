import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

export const NOSQL_SPLIT_KEYS = {
  mongoSidebar: "dbdock.mongo.sidebarWidth",
  mongoShellEditor: "dbdock.mongo.shellEditorHeight",
  redisSidebar: "dbdock.redis.sidebarWidth",
  redisConsole: "dbdock.redis.consoleHeight",
} as const;

export const NOSQL_SPLIT_STEP = 16;

export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_HARD_MAX_WIDTH = 480;
export const SIDEBAR_MIN_MAIN_WIDTH = 440;
export const SIDEBAR_MAX_RATIO = 0.4;

export const SHELL_EDITOR_MIN_HEIGHT = 96;
export const SHELL_EDITOR_HARD_MAX_HEIGHT = 560;
export const SHELL_MIN_RESULTS_HEIGHT = 110;

export const REDIS_CONSOLE_MIN_HEIGHT = 120;
export const REDIS_CONSOLE_HARD_MAX_HEIGHT = 520;
export const REDIS_MIN_KEY_PANE_HEIGHT = 152;

export function clampSplitSize(value: number, min: number, max: number): number {
  const safeMax = Math.max(min, Math.round(max));
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(safeMax, Math.round(value)));
}

/**
 * Compute a viewport-safe maximum size for a resizable pane so the adjacent
 * content area, toolbars, and action buttons never get crushed out of view
 * (including at 760x480 narrow viewports).
 */
export function computeSplitMax(
  containerSize: number | null | undefined,
  minSize: number,
  minOtherSize: number,
  hardMax: number,
  maxRatio = 0.72,
  chromeSize = 0,
): number {
  if (!containerSize || !Number.isFinite(containerSize) || containerSize <= 0) {
    return Math.max(minSize, hardMax);
  }
  const byRemaining = Math.floor(containerSize - minOtherSize - chromeSize);
  const byRatio = Math.floor(containerSize * maxRatio);
  const upper = Math.min(hardMax, byRemaining, byRatio);
  return Math.max(minSize, upper);
}

export function readStoredSplitSize(storageKey: string): number | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    return Math.round(parsed);
  } catch {
    return null;
  }
}

export function writeStoredSplitSize(storageKey: string, value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, String(Math.round(value)));
  } catch {
    // Ignore storage failures in restricted/private environments.
  }
}

export interface UseNosqlSplitOptions {
  storageKey: string;
  axis: "x" | "y";
  /**
   * "start" when dragging/pressing towards the end (+x / +y) grows the pane
   * (e.g. left sidebar or top editor); "end" when dragging towards start (-y)
   * grows the pane (e.g. bottom Redis console).
   */
  edge: "start" | "end";
  min: number;
  minOther: number;
  hardMax: number;
  maxRatio?: number;
  chromeSize?: number;
  fallbackSize: number;
  containerRef: RefObject<HTMLElement | null>;
  paneRef: RefObject<HTMLElement | null>;
  /** Optional ref to fixed chrome (e.g. Shell toolbar) whose live height should be subtracted. */
  chromeRef?: RefObject<HTMLElement | null>;
  enabled?: boolean;
}

export interface UseNosqlSplitResult {
  /** Pixel size to apply as inline width/height, or null when using CSS default. */
  effectiveSize: number | null;
  /** Current dynamic max bound (always >= min). */
  max: number;
  /** Live rendered pixel size for aria-valuenow (synced immediately on reset and resize). */
  renderedSize: number;
  resizing: boolean;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onDoubleClick: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
}

export function useNosqlSplit({
  storageKey,
  axis,
  edge,
  min,
  minOther,
  hardMax,
  maxRatio = 0.72,
  chromeSize = 0,
  fallbackSize,
  containerRef,
  paneRef,
  chromeRef,
  enabled = true,
}: UseNosqlSplitOptions): UseNosqlSplitResult {
  const [storedSize, setStoredSize] = useState<number | null>(() => readStoredSplitSize(storageKey));
  const [max, setMax] = useState<number>(() => Math.max(min, hardMax));
  const [measuredSize, setMeasuredSize] = useState<number>(fallbackSize);
  const [resizing, setResizing] = useState(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const measureContainerAndMax = useCallback(() => {
    const container = containerRef.current;
    const containerDim = container ? (axis === "x" ? container.clientWidth : container.clientHeight) : null;
    const extraChrome = chromeRef?.current
      ? Math.round(axis === "x" ? chromeRef.current.getBoundingClientRect().width : chromeRef.current.getBoundingClientRect().height)
      : 0;
    return computeSplitMax(containerDim, min, minOther, hardMax, maxRatio, chromeSize + extraChrome);
  }, [axis, chromeRef, chromeSize, containerRef, hardMax, maxRatio, min, minOther]);

  const measurePane = useCallback(() => {
    const pane = paneRef.current;
    if (!pane) return null;
    const rect = pane.getBoundingClientRect();
    const dim = Math.round(axis === "x" ? rect.width : rect.height);
    return dim > 0 ? dim : null;
  }, [axis, paneRef]);

  useEffect(() => () => {
    dragCleanupRef.current?.();
    dragCleanupRef.current = null;
  }, []);

  useLayoutEffect(() => {
    if (!enabled) return;
    const container = containerRef.current;
    const pane = paneRef.current;
    if (!container && !pane) return;
    const syncGeometry = () => {
      setMax(measureContainerAndMax());
      const actual = measurePane();
      if (actual !== null) setMeasuredSize(actual);
    };
    syncGeometry();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncGeometry);
    if (container) observer.observe(container);
    if (pane) observer.observe(pane);
    if (chromeRef?.current) observer.observe(chromeRef.current);
    return () => observer.disconnect();
  }, [chromeRef, containerRef, enabled, measureContainerAndMax, measurePane, paneRef]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const actual = measurePane();
    if (actual !== null) setMeasuredSize(actual);
  }, [enabled, storedSize, max, measurePane]);

  const effectiveSize = storedSize !== null ? clampSplitSize(storedSize, min, max) : null;

  const commitSize = useCallback(
    (next: number | null, liveMax?: number) => {
      if (next === null) {
        setStoredSize(null);
        writeStoredSplitSize(storageKey, null);
        return;
      }
      const bound = liveMax ?? measureContainerAndMax();
      setMax(bound);
      const clamped = clampSplitSize(next, min, bound);
      setStoredSize(clamped);
      writeStoredSplitSize(storageKey, clamped);
    },
    [measureContainerAndMax, min, storageKey],
  );

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!event.isPrimary || event.button !== 0 || !paneRef.current) return;
      event.preventDefault();
      dragCleanupRef.current?.();

      const activePointerId = event.pointerId;
      const startPos = axis === "x" ? event.clientX : event.clientY;
      const initialMax = measureContainerAndMax();
      setMax(initialMax);
      const startSize = measurePane() ?? effectiveSize ?? fallbackSize;
      let latest = clampSplitSize(startSize, min, initialMax);
      setResizing(true);

      try {
        event.currentTarget.setPointerCapture(activePointerId);
      } catch {
        // Synthetic pointer events in headless tests may not support pointer capture.
      }

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== activePointerId) return;
        const liveMax = measureContainerAndMax();
        const pos = axis === "x" ? moveEvent.clientX : moveEvent.clientY;
        const delta = edge === "start" ? pos - startPos : startPos - pos;
        latest = clampSplitSize(startSize + delta, min, liveMax);
        setMax(liveMax);
        setStoredSize(latest);
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onEnd);
        window.removeEventListener("pointercancel", onEnd);
        dragCleanupRef.current = null;
      };

      const onEnd = (endEvent: PointerEvent) => {
        if (endEvent.pointerId !== activePointerId) return;
        cleanup();
        const liveMax = measureContainerAndMax();
        const finalSize = clampSplitSize(latest, min, liveMax);
        setResizing(false);
        commitSize(finalSize, liveMax);
      };

      dragCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onEnd);
      window.addEventListener("pointercancel", onEnd);
    },
    [axis, commitSize, edge, effectiveSize, fallbackSize, measureContainerAndMax, measurePane, min, paneRef],
  );

  const onDoubleClick = useCallback(() => {
    commitSize(null);
  }, [commitSize]);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const liveMax = measureContainerAndMax();
      const liveCurrent = measurePane() ?? effectiveSize ?? measuredSize;
      const growKey = axis === "x" ? (edge === "start" ? "ArrowRight" : "ArrowLeft") : (edge === "start" ? "ArrowDown" : "ArrowUp");
      const shrinkKey = axis === "x" ? (edge === "start" ? "ArrowLeft" : "ArrowRight") : (edge === "start" ? "ArrowUp" : "ArrowDown");

      if (event.key === growKey) {
        event.preventDefault();
        commitSize(clampSplitSize(liveCurrent + NOSQL_SPLIT_STEP, min, liveMax), liveMax);
      } else if (event.key === shrinkKey) {
        event.preventDefault();
        commitSize(clampSplitSize(liveCurrent - NOSQL_SPLIT_STEP, min, liveMax), liveMax);
      } else if (event.key === "Home") {
        event.preventDefault();
        commitSize(min, liveMax);
      } else if (event.key === "End") {
        event.preventDefault();
        commitSize(liveMax, liveMax);
      } else if (event.key === "Enter") {
        event.preventDefault();
        commitSize(null, liveMax);
      }
    },
    [axis, commitSize, edge, effectiveSize, measureContainerAndMax, measurePane, measuredSize, min],
  );

  return {
    effectiveSize,
    max,
    renderedSize: effectiveSize ?? measuredSize,
    resizing,
    onPointerDown,
    onDoubleClick,
    onKeyDown,
  };
}
