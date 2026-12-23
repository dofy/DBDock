// Dry-run rendering. Works only on the static item data: no environment, files or tools.
import { CLAIMS_DIR, GROUPS, IMAGES, ITEMS, ITEM_IDS, LOCK_FILE, REPO } from "./items.mjs";
import { CI_VARS, GRANT_ENV, MAX_GRANT_MS, requiredAcks } from "./guard.mjs";

const TOUCH_LABELS = {
  windows: "窗口",
  focus: "焦点",
  keychain: "钥匙串提示/访问",
  clipboard: "剪贴板",
  files: "文件",
  network: "网络",
  processes: "进程",
  accessibility: "辅助功能",
  permissions: "系统权限弹窗（TCC）",
};

export function selectItems(ids) {
  if (!ids.length) return ITEMS;
  const wanted = ids.map((id) => String(id).toUpperCase());
  const unknown = wanted.filter((id) => !ITEMS.some((item) => item.id === id));
  if (unknown.length) throw new Error(`unknown item ${unknown.join(", ")}; expected one of ${ITEM_IDS.join(", ")}`);
  return ITEMS.filter((item) => wanted.includes(item.id));
}

export function planJson(items) {
  return {
    dryRun: true,
    note: "Plan only. Nothing was started, created, read or changed.",
    groups: Object.values(GROUPS),
    items: items.map(({ id, title, section8, group, prerequisites, touches, steps, limitations }) => ({
      id, title, section8, group, prerequisites, touches, limitations,
      images: imagesOf({ steps }),
      steps: steps.map(({ id: stepId, phase, kind, title: t, input, expected, verify, cleanup, action }) => ({
        id: stepId, phase, kind, title: t, input, expected, verify, cleanup,
        ...(action.type === "manual" ? { operator: manualLines(action) } : {}),
      })),
    })),
  };
}

export function renderPlan(items) {
  const out = [];
  out.push("DBDock native verification plan (dry run)");
  out.push("Nothing is started, created, read or changed by this command.");
  out.push("");
  out.push("Paths: <run> = native/<ID>/<runId>, <work> = <run>/work (deleted at cleanup).");
  out.push("");
  for (const group of Object.values(GROUPS)) {
    const members = items.filter((item) => item.group === group.id);
    if (!members.length) continue;
    out.push(`== ${group.title} (${members.map((m) => m.id).join(", ")})`);
    out.push(`   ${group.summary}`);
    out.push("");
    for (const item of members) renderItem(item, out);
  }
  out.push("== Real runs (each needs its own owner authorization; groups are scheduling advice, not authorization)");
  out.push(`   node scripts/native/cli.mjs run --item <ID> --authorization <file>`);
  out.push(`   Requires ${GRANT_ENV}=<ID>:<token>, an interactive terminal, a clean checkout at the authorized commit,`);
  out.push(`   and the typed confirmation phrase within 120 s. Refuses under ${CI_VARS.slice(0, 4).join(", ")}… or any package script.`);
  out.push(`   Grant window ≤ ${MAX_GRANT_MS / 3600000} h; repo ${REPO}; unknown authorization fields or scope keys are refused.`);
  out.push(`   After the phrase the token is claimed atomically in ${CLAIMS_DIR}/<sha256> and <authorization>.used;`);
  out.push("   a run that is later refused by isolation checks still consumes it.");
  out.push(`   Desktop items hold ~/${LOCK_FILE} in the test account for the whole run.`);
  out.push("   Ctrl+C / SIGTERM / SIGHUP: stop the step loop, stop child process groups, then clean up and write the report once.");
  out.push(`   Print a template: node scripts/native/cli.mjs template <ID>`);
  return out.join("\n");
}

function manualLines(action) {
  const lines = [];
  for (const [i, phase] of action.phases.entries()) {
    const tag = action.phases.length > 1 ? `阶段 ${i + 1}：` : "";
    for (const line of phase.instructions) lines.push(`${tag}${line}`);
    if (phase.sample) lines.push(`${tag}采样：Enter 后 ${phase.sample.afterMs / 1000} 秒检查 ${phase.sample.live.map((c) => c.type).join("、")}`);
    for (const q of phase.questions ?? []) lines.push(`${tag}枚举：${q.q}（${q.options.length} 个选项，须选第 ${q.expect} 项）`);
    if (phase.token) lines.push(`${tag}挑战值：${phase.token.q}（只记录是否一致）`);
    if (phase.checks?.length) lines.push(`${tag}事后核验：${phase.checks.map((c) => c.type).join("、")}${phase.listener ? "（监听器按阶段增量，5 秒稳定窗口）" : ""}`);
  }
  return lines;
}

function renderItem(item, out) {
  out.push(`-- ${item.id} ${item.title} [${item.group}]`);
  out.push(`   §8: ${item.section8}`);
  out.push("   Prerequisites:");
  for (const p of item.prerequisites) out.push(`     - ${p}`);
  out.push("   Touches:");
  for (const [key, label] of Object.entries(TOUCH_LABELS)) {
    const list = item.touches[key] ?? [];
    out.push(`     ${label}: ${list.length ? list.join("; ") : "无"}`);
  }
  const images = imagesOf(item);
  if (images.length) out.push(`   Images (pre-provisioned by the owner, never pulled or built): ${images.join(", ")}`);
  out.push("   Steps:");
  for (const step of item.steps) {
    out.push(`     [${step.id}] (${step.phase}, ${step.kind === "manual" ? "manual" : "auto"}) ${step.title}`);
    out.push(`        输入: ${step.input}`);
    out.push(`        期望: ${step.expected}`);
    out.push(`        核验: ${step.verify}`);
    out.push(`        回收: ${step.cleanup}`);
    if (step.action.type === "manual") for (const line of manualLines(step.action)) out.push(`        操作: ${line}`);
  }
  out.push("     [cleanup] (cleanup, auto) 回收本轮登记资源；中断或异常时同样执行，开始后拒绝登记新资源并列出迟到登记");
  out.push("   Limitations:");
  for (const l of item.limitations) out.push(`     - ${l}`);
  out.push("");
}

function imagesOf(item) {
  return [...new Set(item.steps.filter((s) => s.action.type === "container").map((s) => imageFor(s.action.spec)))];
}

export function imageFor(spec) {
  return { pg: IMAGES.pg, mysql: IMAGES.mysql, mongo: IMAGES.mongo, redis: IMAGES.redis, "redis-private": IMAGES.redis, sshd: IMAGES.sshd }[spec];
}

export function authorizationTemplate(item) {
  const scope = { group: item.group };
  if (item.group === "mac-idle") {
    scope.testAccount = "dbdock-native-qa";
    scope.app = "/Users/dbdock-native-qa/Applications/DBDock.app";
    scope.testKeychain = "/Users/dbdock-native-qa/Library/Keychains/dbdock-native-test.keychain-db";
    if (item.id === "N2") scope.clipboard = true;
    if (item.id === "N5") scope.voiceOverCapture = false;
  }
  return {
    item: item.id,
    grantedBy: "owner",
    approvedVia: "PM",
    notBefore: "<ISO time>",
    expiresAt: "<ISO time, at most 24 h later>",
    token: "<32+ lowercase hex, e.g. openssl rand -hex 16>",
    repo: REPO,
    commit: "<full 40-character SHA under test>",
    scope,
    acknowledgements: requiredAcks(item),
  };
}
