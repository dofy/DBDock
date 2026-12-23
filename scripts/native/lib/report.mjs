// Step records and the pass/fail verdict. A step that did not run never counts as passed.

export const STATUS = ["passed", "failed", "not-run", "skipped"];

export function createReport({ item, runId, redact }) {
  const results = new Map();
  const log = [];
  return {
    item,
    runId,
    redact,
    log(line) {
      log.push(`${new Date().toISOString()} ${redact(line)}`);
    },
    /** A pass without evidence is recorded as a failure: empty proof proves nothing. */
    record(stepId, status, evidence = []) {
      if (!STATUS.includes(status)) throw new Error(`unknown status ${status}`);
      const lines = evidence.map((e) => redact(e)).filter((e) => e.trim());
      if (status === "passed" && !lines.length) results.set(stepId, { status: "failed", evidence: ["no evidence recorded"] });
      else results.set(stepId, { status, evidence: lines });
    },
    get(stepId) {
      return results.get(stepId);
    },
    results,
    lines: log,
  };
}

/** `passed` only when preflight, every declared step and the cleanup passed, and nothing interrupted the run. */
export function verdict(item, results, { interrupted = null } = {}) {
  const ids = ["preflight", ...item.steps.map((s) => s.id), "cleanup"];
  const statuses = ids.map((id) => results.get(id)?.status ?? "not-run");
  if (statuses.includes("failed")) return "failed";
  if (!interrupted && statuses.every((s) => s === "passed")) return "passed";
  return "incomplete";
}

export function renderSummary({ item, runId, results, verdict: v, startedAt, finishedAt, cleanup = [], interrupted, build = {}, authorization }) {
  const label = { passed: "通过", failed: "失败", incomplete: "未完成（不算通过）" }[v];
  const all = [{ id: "preflight", title: "授权后隔离核验", kind: "auto" }, ...item.steps, { id: "cleanup", title: "回收本轮资源", kind: "auto" }];
  const rows = all.map((step) => {
    const r = results.get(step.id) ?? { status: "not-run", evidence: [] };
    const evidence = r.evidence.join("<br>").replace(/\|/g, "\\|") || "—";
    const mode = step.kind === "manual" ? (r.evidence.includes("manual-witness") ? "人工（含见证）" : "人工") : "自动";
    return `| ${step.id} | ${step.title} | ${mode} | ${r.status} | ${evidence} |`;
  });
  const left = cleanup.filter((c) => c.status !== "removed" && c.status !== "absent");
  const images = Object.entries(build.images ?? {}).map(([image, id]) => `${image}@${id}`);
  return [
    `# ${item.id} ${item.title}：${label}`,
    "",
    `- 运行 ID：${runId}`,
    `- 分组：${item.group}`,
    `- 提交：${build.commit ?? "未知"}`,
    ...(build.app ? [`- App：${build.app}`] : []),
    ...(images.length ? [`- 镜像：${images.join("，")}`] : []),
    ...(authorization ? [`- 授权范围：${JSON.stringify(authorization.scope)}；确认项：${authorization.acknowledgements.join(", ")}`] : []),
    `- 开始：${startedAt}`,
    `- 结束：${finishedAt}`,
    ...(interrupted ? [`- 中断：${interrupted}（其后步骤记为 not-run）`] : []),
    `- 判定规则：核验、声明的每一步及回收均为 passed 且未被中断才算通过；未执行、跳过、缺证据、授权过期或首个失败之后的步骤均不算通过。`,
    "",
    "| 步骤 | 内容 | 方式 | 结果 | 证据（已脱敏） |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    left.length ? `## 未回收资源（需人工核对后恢复；保留的锁会阻止该账户的下一轮运行）\n\n${left.map((c) => `- ${c.kind} ${c.name}：${c.status}`).join("\n")}` : "## 回收\n\n本轮登记的资源均已回收或确认不存在。",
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
