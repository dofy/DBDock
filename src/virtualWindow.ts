export interface VirtualWindow {
  start: number;
  end: number;
  topSpacer: number;
  bottomSpacer: number;
}

export interface VisibleRange {
  /** Inclusive index of the first item visible inside the viewport (below sticky header). */
  visibleStart: number;
  /** Exclusive index past the last item visible inside the viewport. */
  visibleEnd: number;
}

/**
 * Compute the visible slice and top/bottom spacer heights for a fixed-row-height
 * virtualized list or table. Accounts for an optional `stickyOffset` (e.g. a
 * sticky `<thead>`) and clamps `scrollTop` against the actual total content
 * height so shrinking lists never yield an out-of-bounds empty window.
 */
export function computeVirtualWindow(
  total: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan = 10,
  stickyOffset = 0,
): VirtualWindow {
  if (total <= 0 || rowHeight <= 0) {
    return { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0 };
  }
  const safeViewport = viewportHeight > 0 ? viewportHeight : rowHeight * 12;
  const usableViewport = Math.max(rowHeight, safeViewport - Math.max(0, stickyOffset));
  const totalHeight = total * rowHeight + Math.max(0, stickyOffset);
  const maxScroll = Math.max(0, totalHeight - safeViewport);
  const clampedScroll = Math.max(0, Math.min(scrollTop, maxScroll));
  const rawStart = Math.floor(clampedScroll / rowHeight);
  const visibleCount = Math.max(1, Math.ceil(usableViewport / rowHeight));
  const start = Math.max(0, Math.min(total - 1, rawStart - overscan));
  const end = Math.min(total, Math.max(start + 1, rawStart + visibleCount + overscan));
  return {
    start,
    end,
    topSpacer: start * rowHeight,
    bottomSpacer: Math.max(0, (total - end) * rowHeight),
  };
}

/**
 * Compute the exact visible index range (excluding overscan buffer) inside the
 * viewport below `stickyOffset`. Every index in `[visibleStart, visibleEnd)`
 * intersects the visible viewport, and `visibleStart` prefers the first fully
 * visible row so focusing it never triggers a large scroll jump.
 */
export function computeVisibleRange(
  total: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  stickyOffset = 0,
): VisibleRange {
  if (total <= 0 || rowHeight <= 0) return { visibleStart: 0, visibleEnd: 0 };
  const safeViewport = viewportHeight > 0 ? viewportHeight : rowHeight * 12;
  const usableViewport = Math.max(rowHeight, safeViewport - Math.max(0, stickyOffset));
  const totalHeight = total * rowHeight + Math.max(0, stickyOffset);
  const maxScroll = Math.max(0, totalHeight - safeViewport);
  const clampedScroll = Math.max(0, Math.min(scrollTop, maxScroll));

  const firstFull = Math.ceil(clampedScroll / rowHeight);
  const firstAny = Math.floor(clampedScroll / rowHeight);
  const visibleStart =
    firstFull < total && (firstFull + 1) * rowHeight <= clampedScroll + usableViewport
      ? firstFull
      : Math.min(total - 1, Math.max(0, firstAny));
  const lastFull = Math.floor((clampedScroll + usableViewport) / rowHeight);
  const visibleEnd = Math.min(total, Math.max(visibleStart + 1, lastFull));
  return { visibleStart, visibleEnd };
}

export interface VariableVirtualMetrics {
  offsets: number[];
  totalHeight: number;
}

/**
 * Build cumulative item offsets for variable-height virtualized items (such as
 * MongoDB JSON cards) using measured heights where available and `estimate`
 * elsewhere.
 */
export function buildVariableOffsets(
  total: number,
  measured: ReadonlyMap<number, number>,
  estimate: number,
  gap = 0,
): VariableVirtualMetrics {
  const offsets = new Array<number>(total + 1);
  offsets[0] = 0;
  for (let i = 0; i < total; i++) {
    const h = measured.get(i) ?? estimate;
    offsets[i + 1] = offsets[i] + Math.max(1, h) + (i < total - 1 ? gap : 0);
  }
  return { offsets, totalHeight: offsets[total] };
}

/** Binary search the first item index whose bottom edge exceeds `y`. */
function findStartIndex(offsets: number[], total: number, y: number): number {
  let lo = 0;
  let hi = total - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Compute a visible slice for variable-height virtualized items with strict
 * scroll clamping so scrolling to the bottom or shrinking the list never yields
 * a 0-item blank frame.
 */
export function computeVariableVirtualWindow(
  total: number,
  offsets: number[],
  totalHeight: number,
  scrollTop: number,
  viewportHeight: number,
  overscan = 4,
  verticalPadding = 0,
): VirtualWindow {
  if (total <= 0) {
    return { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0 };
  }
  const safeViewport = viewportHeight > 0 ? viewportHeight : 360;
  const fullHeight = totalHeight + Math.max(0, verticalPadding);
  const maxScroll = Math.max(0, fullHeight - safeViewport);
  const clampedScroll = Math.max(0, Math.min(scrollTop, maxScroll));
  const relScroll = Math.max(0, clampedScroll - Math.max(0, verticalPadding) / 2);
  const firstVisible = findStartIndex(offsets, total, relScroll);
  const bottomEdge = relScroll + safeViewport;
  let lastVisible = firstVisible;
  while (lastVisible < total - 1 && offsets[lastVisible + 1] < bottomEdge) {
    lastVisible++;
  }
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(total, Math.max(start + 1, lastVisible + 1 + overscan));
  return {
    start,
    end,
    topSpacer: offsets[start],
    bottomSpacer: Math.max(0, totalHeight - offsets[end]),
  };
}

/**
 * Compute the exact visible index range (excluding overscan) for variable-height
 * virtualized cards. Prefers the first card whose top edge is inside the viewport
 * when one fits so focusing it avoids large scroll jumps.
 */
export function computeVariableVisibleRange(
  total: number,
  offsets: number[],
  totalHeight: number,
  scrollTop: number,
  viewportHeight: number,
  paddingTop = 0,
): VisibleRange {
  if (total <= 0) return { visibleStart: 0, visibleEnd: 0 };
  const safeViewport = viewportHeight > 0 ? viewportHeight : 360;
  const fullHeight = totalHeight + Math.max(0, paddingTop * 2);
  const maxScroll = Math.max(0, fullHeight - safeViewport);
  const clampedScroll = Math.max(0, Math.min(scrollTop, maxScroll));
  const relTop = Math.max(0, clampedScroll - paddingTop);
  const relBottom = relTop + safeViewport;

  let visibleStart = findStartIndex(offsets, total, relTop);
  // If the first intersecting card is partially scrolled off-top and the next card starts
  // well inside the viewport, pick the next card so focus doesn't jump backwards.
  if (
    offsets[visibleStart] < relTop &&
    visibleStart + 1 < total &&
    offsets[visibleStart + 1] < relBottom - 24
  ) {
    visibleStart++;
  }
  let lastVisible = visibleStart;
  while (lastVisible < total - 1 && offsets[lastVisible + 1] < relBottom) {
    lastVisible++;
  }
  return { visibleStart, visibleEnd: Math.min(total, lastVisible + 1) };
}
