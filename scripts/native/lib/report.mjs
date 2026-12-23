// Step records and the pass/fail verdict. A step that did not run never counts as passed.

export const STATUS = ["passed", "failed", "not-run", "skipped"];

export function createReport({ item, runId, redact }) {
  const results = new Map();
  const log = [];
  return {
    item,
    runId,
    log(line) {
      log.push(`${new Date().toISOString()} ${redact(line)}`);
    },
    record(stepId, status, evidence = []) {
      if (!STATUS.includes(status)) throw new Error(`unknown status ${status}`);
      results.set(stepId, { status, evidence: evidence.map((e) => redact(e)) });
    },
    get(stepId) {
      return results.get(stepId);
    },
    results,
    lines: log,
  };
}

/** `passed` only when every declared step and the cleanup passed. */
export function verdict(item, results) {
  const ids = [...item.steps.map((s) => s.id), "cleanup"];
  const statuses = ids.map((id) => results.get(id)?.status ?? "not-run");
  if (statuses.includes("failed")) return "failed";
  if (statuses.every((s) => s === "passed")) return "passed";
  return "incomplete";
}

export function renderSummary({ item, runId, results, verdict: v, startedAt, finishedAt, cleanup = [] }) {
  const label = { passed: "通过", failed: "失败", incomplete: "未完成（不算通过）" }[v];
  const rows = [...item.steps, { id: "cleanup", title: "回收本轮资源", kind: "auto" }].map((step) => {
    const r = results.get(step.id) ?? { status: "not-run", evidence: [] };
    const evidence = r.evidence.join("<br>").replace(/\|/g, "\\|") || "—";
    return `| ${step.id} | ${step.title} | ${step.kind === "manual" ? "人工" : "自动"} | ${r.status} | ${evidence} |`;
  });
  const left = cleanup.filter((c) => c.status !== "removed" && c.status !== "absent");
  return [
    `# ${item.id} ${item.title}：${label}`,
    "",
    `- 运行 ID：${runId}`,
    `- 分组：${item.group}`,
    `- 开始：${startedAt}`,
    `- 结束：${finishedAt}`,
    `- 判定规则：声明的每一步及回收均为 passed 才算通过；未执行、跳过或缺证据均不算通过。`,
    "",
    "| 步骤 | 内容 | 方式 | 结果 | 证据（已脱敏） |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    left.length ? `## 未回收资源\n\n${left.map((c) => `- ${c.kind} ${c.name}：${c.status}`).join("\n")}` : "## 回收\n\n本轮登记的资源均已回收或确认不存在。",
    "",
    "## 限制",
    "",
    ...item.limitations.map((l) => `- ${l}`),
    "",
  ].join("\n");
}

/** Cargo prints this only when the one named test actually ran and passed. */
export function cargoPassed(output, test) {
  const ran = output.split("\n").some((line) => line.trim() === `test ${test} ... ok`);
  const summary = /test result: ok\. 1 passed; 0 failed; 0 ignored;/.test(output);
  return ran && summary;
}
