// Dry-run rendering. Works only on the static item data: no environment, files or tools.
import { GROUPS, IMAGES, ITEMS } from "./items.mjs";
import { CI_VARS, GRANT_ENV, MAX_GRANT_MS, REQUIRED_ACKS } from "./guard.mjs";

const TOUCH_LABELS = {
  windows: "窗口",
  focus: "焦点",
  keychain: "钥匙串提示/访问",
  clipboard: "剪贴板",
  files: "文件",
  network: "网络",
  processes: "进程",
  accessibility: "辅助功能",
};

export function selectItems(ids) {
  if (!ids.length) return ITEMS;
  const wanted = ids.map((id) => String(id).toUpperCase());
  const unknown = wanted.filter((id) => !ITEMS.some((item) => item.id === id));
  if (unknown.length) throw new Error(`unknown item ${unknown.join(", ")}; expected N1–N7`);
  return ITEMS.filter((item) => wanted.includes(item.id));
}

export function planJson(items) {
  return {
    dryRun: true,
    note: "Plan only. Nothing was started, created, read or changed.",
    groups: Object.values(GROUPS),
    items: items.map(({ id, title, section8, group, prerequisites, touches, steps, limitations }) => ({
      id, title, section8, group, prerequisites, touches, limitations,
      steps: steps.map(({ id: stepId, phase, kind, title: t, input, expected, verify, cleanup }) => ({
        id: stepId, phase, kind, title: t, input, expected, verify, cleanup,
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
  out.push("== Real runs");
  out.push(`   node scripts/native/cli.mjs run --item <ID> --authorization <file>`);
  out.push(`   Requires ${GRANT_ENV}=<ID>:<token>, an interactive terminal and a typed confirmation phrase.`);
  out.push(`   Refuses under ${CI_VARS.slice(0, 4).join(", ")}… or any package script; one item per run; token single-use;`);
  out.push(`   grant window ≤ ${MAX_GRANT_MS / 3600000} h; acknowledgements: ${REQUIRED_ACKS.join(", ")}.`);
  out.push(`   Print a template: node scripts/native/cli.mjs template <ID>`);
  return out.join("\n");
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
  const images = item.steps.filter((s) => s.action.type === "container").map((s) => imageFor(s.action.spec));
  if (images.length) out.push(`   Images (local only): ${[...new Set(images)].join(", ")}`);
  out.push("   Steps:");
  for (const step of item.steps) {
    out.push(`     [${step.id}] (${step.phase}, ${step.kind === "manual" ? "manual" : "auto"}) ${step.title}`);
    out.push(`        输入: ${step.input}`);
    out.push(`        期望: ${step.expected}`);
    out.push(`        核验: ${step.verify}`);
    out.push(`        回收: ${step.cleanup}`);
    if (step.action.type === "manual") for (const line of step.action.instructions) out.push(`        操作: ${line}`);
  }
  out.push("     [cleanup] (cleanup, auto) 回收本轮登记资源；中断（SIGINT/SIGTERM/SIGHUP）或异常时同样执行");
  out.push("   Limitations:");
  for (const l of item.limitations) out.push(`     - ${l}`);
  out.push("");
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
    scope.screenshots = false;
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
    scope,
    acknowledgements: REQUIRED_ACKS,
  };
}
