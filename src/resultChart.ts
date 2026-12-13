import type { Cell, QueryResult } from "./api";

// Database drivers also return decimal and integer cells as strings. Never
// chart identifiers outside JS's safe range, empty strings, booleans or NaN.
export function numericCell(cell: Cell): number | null {
  if (typeof cell !== "number" && (typeof cell !== "string" ||
      !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(cell))) return null;
  const n = Number(cell);
  return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : null;
}

export function chartColumns({ columns, rows }: QueryResult) {
  const metrics: number[] = [];
  let label = -1;
  for (let i = 0; i < columns.length; i++) {
    let numeric = false;
    for (const row of rows) {
      if (row[i] == null) continue;
      if (numericCell(row[i]) === null) { numeric = false; break; }
      numeric = true;
    }
    if (numeric) metrics.push(i);
    else if (label < 0 && rows.some(row => row[i] != null)) label = i;
  }
  return { metrics, label };
}

export const CHART_LIMIT = 100;

export function chartBars(result: QueryResult, metric: number, label: number) {
  const rows = result.rows.slice(0, CHART_LIMIT);
  const values = rows.map(row => numericCell(row[metric]));
  const numbers = values.filter((n): n is number => n !== null);
  const min = Math.min(0, ...numbers);
  const span = Math.max(0, ...numbers) - min || 1;
  const zero = -min / span * 100;
  const total = !result.truncated && rows.length === result.rows.length && min === 0 && numbers.length === rows.length
    ? numbers.reduce((sum, n) => sum + n, 0) : 0;
  return { zero, bars: rows.map((row, i) => {
    const n = values[i] ?? 0;
    return {
      label: label < 0 ? "#" + (i + 1) : String(row[label] ?? "NULL"),
      value: String(row[metric] ?? "NULL"),
      left: n < 0 ? (n - min) / span * 100 : zero,
      width: Math.abs(n) / span * 100,
      share: total > 0 ? (n / total * 100).toFixed(1) + "%" : null,
      negative: n < 0,
    };
  }) };
}
