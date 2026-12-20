import { ChevronRight } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import type { ExecutionPlan, PlanMode } from "../api";
import { t, tf } from "../i18n";
import { readExecutionPlan, type PlanNode } from "../sqlPlan";
import { ResultEmpty } from "./DataGrid";

const numeric = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });

function findMaxTimeMs(nodes: PlanNode[]): number {
  let max = 0;
  for (const node of nodes) {
    if (node.timeMs !== undefined && node.timeMs > max) max = node.timeMs;
    const childMax = findMaxTimeMs(node.children);
    if (childMax > max) max = childMax;
  }
  return max;
}

function NodeRow({ node, expandable, maxTimeMs }: { node: PlanNode; expandable: boolean; maxTimeMs: number }) {
  const ratio = node.timeMs !== undefined && maxTimeMs > 0
    ? Math.max(0, Math.min(1, node.timeMs / maxTimeMs))
    : undefined;
  const isHot = ratio !== undefined && ratio >= 0.5;
  return <span className="plan-node-row">
    <ChevronRight className={expandable ? "plan-chevron" : "plan-leaf"} size={13} aria-hidden="true" />
    <span className="plan-node-label">
      <strong>{node.name}</strong>
      {node.target && <code>{node.target}</code>}
    </span>
    <span className="plan-metrics">
      {node.estimatedRows !== undefined && <span className="plan-metric-chip">{tf("Estimated {value}", { value: numeric.format(node.estimatedRows) })}</span>}
      {node.actualRows !== undefined && <span className="plan-metric-chip">{tf("Actual {value}", { value: numeric.format(node.actualRows) })}</span>}
      {node.loops !== undefined && <span className="plan-metric-chip">{tf("Loops {value}", { value: numeric.format(node.loops) })}</span>}
      {node.timeMs !== undefined && (
        <span className={isHot ? "plan-metric-chip is-time is-hot" : "plan-metric-chip is-time"}>
          {ratio !== undefined && (
            <span className="plan-time-bar" aria-hidden="true">
              <span className={isHot ? "plan-time-fill is-hot" : "plan-time-fill"} style={{ width: `${Math.round(ratio * 100)}%` }} />
            </span>
          )}
          {numeric.format(node.timeMs)} ms
        </span>
      )}
    </span>
  </span>;
}

function Nodes({ nodes, maxTimeMs, level = 0 }: { nodes: PlanNode[]; maxTimeMs: number; level?: number }) {
  return <ul className="plan-nodes">
    {nodes.map((node, index) => <li key={index}>
      {node.children.length || node.details.length ? (
        <details open={node.children.length > 0 && level < 2}>
          <summary><NodeRow node={node} expandable maxTimeMs={maxTimeMs} /></summary>
          {node.details.length > 0 && <dl className="plan-node-details">
            {node.details.map(([label, value], i) => <div key={i}>
              {label && <dt>{label}</dt>}
              <dd>{value}</dd>
            </div>)}
          </dl>}
          {node.children.length > 0 && <Nodes nodes={node.children} maxTimeMs={maxTimeMs} level={level + 1} />}
        </details>
      ) : <NodeRow node={node} expandable={false} maxTimeMs={maxTimeMs} />}
    </li>)}
  </ul>;
}

export function ExecutionPlanView({ plan, mode, leading }: { plan: ExecutionPlan; mode: PlanMode; leading?: ReactNode }) {
  const { nodes, raw, planningMs, executionMs } = useMemo(() => readExecutionPlan(plan), [plan]);
  const maxTimeMs = useMemo(() => Math.max(findMaxTimeMs(nodes), executionMs ?? 0), [nodes, executionMs]);
  const [showRaw, setShowRaw] = useState(false);
  const rawOnly = !nodes.length;
  return <div className="plan-view">
    <div className="toolbar plan-toolbar">
      {leading}
      <strong className="plan-mode-badge">{mode === "analyze" ? "EXPLAIN ANALYZE" : "EXPLAIN"}</strong>
      {planningMs !== undefined && <span className="plan-summary-pill">{tf("Planning {value} ms", { value: numeric.format(planningMs) })}</span>}
      {executionMs !== undefined && <span className="plan-summary-pill is-execution">{tf("Execution {value} ms", { value: numeric.format(executionMs) })}</span>}
      {plan.result.truncated && <span className="plan-summary-pill is-warn">{t("Plan output truncated")}</span>}
      {!rawOnly && <button type="button" aria-pressed={showRaw} onClick={() => setShowRaw(!showRaw)}>{t("Raw output")}</button>}
    </div>
    {showRaw || rawOnly ? raw ? <pre className="plan-raw">{raw}</pre> : <ResultEmpty title={t("No plan nodes returned")} />
      : <Nodes nodes={nodes} maxTimeMs={maxTimeMs} />}
  </div>;
}
