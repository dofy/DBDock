import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChartNoAxesColumn, CheckCircle2, Table2 } from "lucide-react";
import { t, tf, tfPlural } from "../i18n";
import type { QueryResult } from "../api";
import { CHART_LIMIT, chartBars, chartColumns } from "../resultChart";
import { DataGrid, type DataGridExportSelection, type GridSelectionSummary } from "./DataGrid";

interface ChartState {
  result: QueryResult;
  metric: number;
  label: number;
}

function ResultChart({ state, metrics, onChange }: {
  state: ChartState;
  metrics: number[];
  onChange: (state: ChartState) => void;
}) {
  const { result, metric, label } = state;
  const { bars, zero } = chartBars(result, metric, label);
  const option = (i: number) => <option key={i} value={i}>{i + 1} · {result.columns[i]}</option>;
  return <section className="result-chart" aria-label={t("Chart")} tabIndex={0}>
    <div className="chart-options">
      <label>{t("Label column")}
        <select value={label} onChange={e => onChange({ ...state, label: Number(e.target.value) })}>
          <option value={-1}>#</option>
          {result.columns.map((_, i) => i !== metric && option(i))}
        </select>
      </label>
      <label>{t("Value")}
        <select value={metric} onChange={e => {
          const next = Number(e.target.value);
          onChange({ ...state, metric: next, label: label === next ? -1 : label });
        }}>{metrics.map(option)}</select>
      </label>
      {result.rows.length > CHART_LIMIT && <small>{tf("First {count} rows only", { count: CHART_LIMIT })}</small>}
    </div>
    <ol className="chart-bars">
      {bars.map((bar, i) => <li key={i}>
        <span title={bar.label}>{bar.label}</span>
        <span className="chart-track" aria-hidden="true">
          <i style={{ left: zero + "%" }} />
          <b className={bar.negative ? "negative" : ""} style={{ left: bar.left + "%", width: bar.width + "%" }} />
        </span>
        <span className="chart-value" title={bar.value}>{bar.value}</span>
        {bar.share && <span className="chart-share" title={t("Share of displayed total")}>{bar.share}</span>}
      </li>)}
    </ol>
  </section>;
}

export function QueryOutput({ result, elapsed, emptyState, leading, exportAllAction, banner, dimmed, exportSelection, onSelectionSummaryChange }: {
  result: QueryResult;
  elapsed: number | null;
  emptyState?: ReactNode;
  leading?: ReactNode;
  exportAllAction?: ReactNode;
  banner?: ReactNode;
  dimmed?: boolean;
  exportSelection?: DataGridExportSelection;
  onSelectionSummaryChange?: (summary: GridSelectionSummary) => void;
}) {
  const { metrics, label } = useMemo(() => chartColumns(result), [result]);
  const [chart, setChart] = useState<ChartState>();
  // Release any previous row set after commit instead of calling setState during render.
  useEffect(() => {
    if (chart && chart.result !== result) setChart(undefined);
  }, [chart, result]);
  const current = chart?.result === result ? chart : undefined;
  const onSelectionSummaryChangeRef = useRef(onSelectionSummaryChange);
  onSelectionSummaryChangeRef.current = onSelectionSummaryChange;
  useEffect(() => {
    if (current) {
      onSelectionSummaryChangeRef.current?.({
        mode: "none",
        rowCount: 0,
        colCount: 0,
        cellCount: 0,
        selectedRows: [],
      });
    }
  }, [current]);
  return <>
    <header className="result-heading">
      {leading ? (
        <div className="result-heading-leading">{leading}</div>
      ) : (
        <strong><Table2 size={16} />{t("Query results")}</strong>
      )}
      <span className="result-size">{result.columns.length || !result.rowsAffected
        ? tf("{count} row(s)", { count: result.rows.length }) : tf("{count} row(s) affected", { count: result.rowsAffected })}
        {result.truncated && tfPlural(result.rows.length, " · truncated to {count} row", " · truncated to {count} rows", { count: result.rows.length })}
      </span>
      {result.truncated && exportAllAction}
      {elapsed != null && <span className="result-time"><CheckCircle2 size={14} />{elapsed} ms</span>}
      {metrics.length > 0 && <div className="result-switch" role="group" aria-label={t("Query results")}>
        <button aria-pressed={!current} onClick={() => setChart(undefined)}><Table2 size={14} />{t("Table")}</button>
        <button aria-pressed={!!current} onClick={() => {
          if (current) return;
          const metric = metrics.find(i => !/(?:^|_)id$/i.test(result.columns[i])) ?? metrics[0];
          setChart({ result, metric, label });
        }}>
          <ChartNoAxesColumn size={14} />{t("Chart")}
        </button>
      </div>}
    </header>
    {banner}
    <div className={`query-output-body${dimmed ? " results-stale-running" : ""}`}>
      {current ? <ResultChart state={current} metrics={metrics} onChange={setChart} />
        : <DataGrid
            result={result}
            emptyState={emptyState}
            exportSelection={exportSelection}
            onSelectionSummaryChange={onSelectionSummaryChange}
          />}
    </div>
  </>;
}
