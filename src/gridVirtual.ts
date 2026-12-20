export const GRID_VIRTUAL_THRESHOLD = 250;
export const GRID_ROW_HEIGHT = 28;
export const GRID_OVERSCAN_BEFORE = 12;
export const GRID_OVERSCAN_TOTAL = 26;

export interface GridWindow {
  start: number;
  count: number;
}

export function shouldWindowRows(rowCount: number): boolean {
  return rowCount > GRID_VIRTUAL_THRESHOLD;
}

export function computeGridWindow(
  scrollTop: number,
  clientHeight: number,
  rowHeight = GRID_ROW_HEIGHT,
): GridWindow {
  const safeTop = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
  const safeHeight = Number.isFinite(clientHeight) ? Math.max(0, clientHeight) : 0;
  const start = Math.max(0, Math.floor(safeTop / rowHeight) - GRID_OVERSCAN_BEFORE);
  const count = Math.ceil(safeHeight / rowHeight) + GRID_OVERSCAN_TOTAL;
  return { start, count };
}

export function clampGridWindow(window: GridWindow, totalRows: number): { firstRow: number; endRow: number } {
  const safeTotal = Math.max(0, totalRows);
  const firstRow = Math.min(Math.max(0, window.start), safeTotal);
  const endRow = Math.min(firstRow + Math.max(0, window.count), safeTotal);
  return { firstRow, endRow };
}

export interface RafThrottle {
  trigger: () => void;
  cancel: () => void;
  isPending: () => boolean;
}

export function createRafThrottle(
  callback: () => void,
  schedule: (cb: FrameRequestCallback) => number = (cb) => requestAnimationFrame(cb),
  cancel: (id: number) => void = (id) => cancelAnimationFrame(id),
): RafThrottle {
  let frameId: number | null = null;
  return {
    trigger() {
      if (frameId !== null) return;
      frameId = schedule(() => {
        frameId = null;
        callback();
      });
    },
    cancel() {
      if (frameId !== null) {
        cancel(frameId);
        frameId = null;
      }
    },
    isPending() {
      return frameId !== null;
    },
  };
}
