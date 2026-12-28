// Executes one authorized item. Every system call goes through the injected `sys`.
//
// Order matters and is tested: ambient checks → authorization file → commit →
// typed phrase (with deadline) → re-check commit, tree and grant → passwd home and
// directory chains → identity → atomic claims → remote Docker refusal → account lock →
// staged desktop probes → steps (bounded by the grant deadline) → cleanup → report.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import {
  AI_KEYRING_SERVICE, APP_STATE_PATHS, BUNDLE_ID, CLAIMS_DIR, IMAGES, KEYRING_SERVICE, LEGACY_STATE_PATHS, LOCK_FILE, OWNER_CLAIMS_DIR,
  RUN_MARKER, SESSION_FILE, TEST_ACCOUNT_MARKER, VAULT_ACCOUNT,
} from "./items.mjs";
import {
  DOCKER_CLI_PATHS, DOCKER_SOCKET, GRANT_ENV, accountRefusals, ambientRefusals, appRefusals, authorizationRecord, checkAuthorization, confirmPhrase, digest,
  dockerCliRefusals, dockerEnvRefusals, dockerRefusals, dockerSocketRefusals, identityRefusals, keychainContentRefusals, keychainListRefusals, runtimeRefusals,
} from "./guard.mjs";
import { imageFor } from "./plan.mjs";
import { cargoPassed, createReport, renderSummary, verdict } from "./report.mjs";
import { createRedactor } from "./redact.mjs";
import { OWNER_LABEL, RUN_LABEL, createLedger, isClean } from "./resources.mjs";
import { challengeWord, expectedOutputs, filterThreshold, sqliteSeedStatements, syntheticConnections, syntheticRows, syntheticVault } from "./fixtures.mjs";

const SSH_TARGET = "native-redis";
export const PHRASE_TIMEOUT_MS = 120000;
export const PROMPT_TIMEOUT_MS = 10 * 60 * 1000;
export const LOOP_GRACE_MS = 60000;
export const CLEANUP_CALL_MS = 60000;
export const CLEANUP_BUDGET_MS = 5 * 60 * 1000;
export const SETTLE_MS = 5000;
export const CARGO_TIMEOUT_MS = 20 * 60 * 1000;
export const VOICEOVER_OFF_MS = 120000;
const EXEC_TIMEOUT_MS = 120000;
const IDENTITY_TIMEOUT_MS = 15000;
export const ANONYMOUS_DOCKER_CONFIG = "{}\n";
// Only these names under <work>/files are copied as evidence; anything else is counted.
const EVIDENCE_FILES = new Set(["selection.csv", "selection.json", "filtered.json"]);
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
const NO_SUCH = /No such (object|container|image)/i;

export async function runItem({ item, authorizationPath, sys, repoRoot }) {
  const say = (line) => sys.out(line);
  const refuse = (problems) => {
    say(`Refused ${item.id}; nothing was started:`);
    for (const p of problems) say(`  - ${p}`);
    return { status: "refused", problems };
  };

  // Before the claim nothing is written and nothing beyond git and the grant file is read.
  const ambient = ambientRefusals({ env: sys.env, isTTY: sys.isTTY, platform: sys.platform });
  if (ambient.length) return refuse(ambient);
  if (!authorizationPath) return refuse(["--authorization <file> is required"]);
  let record;
  try {
    record = JSON.parse(await sys.fs.readFile(authorizationPath));
  } catch (error) {
    return refuse([`cannot read the authorization file: ${error.message}`]);
  }
  const envGrant = sys.env[GRANT_ENV];
  const first = checkAuthorization(record, { item, now: sys.now(), envGrant });
  if (!first.ok) return refuse(first.problems);
  const head = await gitHead(sys, repoRoot);
  if (!head.ok) return refuse([head.problem]);
  const second = checkAuthorization(record, { item, now: sys.now(), envGrant, head: head.sha });
  if (!second.ok) return refuse(second.problems);

  const phrase = confirmPhrase(item.id, record.token);
  const typed = await sys.prompt(`Owner-authorized ${item.id} (${item.title}) at ${head.sha.slice(0, 12)}. Type "${phrase}" within ${PHRASE_TIMEOUT_MS / 1000} s to start: `, { timeoutMs: PHRASE_TIMEOUT_MS });
  if (typed === null) return refuse(["no confirmation before the deadline, end of input or interrupt"]);
  if (typed.trim() !== phrase) return refuse(["confirmation phrase did not match"]);
  const auth = checkAuthorization(record, { item, now: sys.now(), envGrant, head: head.sha });
  if (!auth.ok) return refuse(auth.problems);
  // The checkout may have moved or been edited while the phrase was pending.
  const again = await gitHead(sys, repoRoot);
  if (!again.ok) return refuse([again.problem]);
  if (again.sha !== head.sha) return refuse(["the checkout moved while waiting for the confirmation phrase"]);
  const current = checkAuthorization(record, { item, now: sys.now(), envGrant, head: again.sha });
  if (!current.ok) return refuse(current.problems);

  // The OS account (uid and passwd home), not the environment, decides where claims and
  // locks live; every directory on the way is checked before the first write.
  const account = await accountRefusalsBeforeWrite(sys, { repoRoot, authorizationPath });
  if (account.problems.length) return refuse(account.problems);
  const grantExpires = Date.parse(record.expiresAt);
  if (item.needs.desktop) {
    const wrong = identityRefusals(await identity(sys, { timeoutMs: Math.min(IDENTITY_TIMEOUT_MS, grantExpires - sys.now()) }), record.scope);
    if (wrong.length) return refuse(wrong);
  }
  if (sys.now() >= grantExpires) return refuse(["the authorization expired before the token was claimed"]);

  // From here the token is spent, whatever happens next.
  const claim = await claimToken(sys, { repoRoot, authorizationPath, item, tokenDigest: current.tokenDigest, home: account.home, uid: account.uid });
  if (claim) return refuse([claim]);

  const runId = `${new Date(sys.now()).toISOString().replace(/[-:]/g, "").replace(/\..+/, "")}-${sys.random(3)}`;
  const runDir = `${repoRoot}/native/${item.id}/${runId}`;
  const work = `${runDir}/work`;
  try {
    if (!(await ensureOwnedDir(sys, `${repoRoot}/native/${item.id}`, account.uid))) return refuse(["the item directory under native/ is not a plain directory owned by this account"]);
    await sys.fs.mkdirExclusive(runDir);
  } catch (error) {
    return refuse([`cannot create a fresh run directory: ${error.code ?? error.message}`]);
  }
  const nonce = sys.random(8);
  const words = {};
  for (const key of ["sqlite", "pg", "redis", "down", "key", "value", "challenge"]) words[key] = challengeWord(sys.random(6));
  const secrets = { db: sys.random(12), ro: sys.random(12), ssh: sys.random(12), n3: `n3-${sys.random(8)}`, session: sys.random(32) };
  const scopeIn = record.scope ?? {};
  const redact = createRedactor({
    secrets: [record.token, ...Object.values(secrets)], home: account.home, user: sys.userInfo().username,
    aliases: [[scopeIn.app, "<test-app>"], [scopeIn.testKeychain, "<test-keychain>"], [scopeIn.testAccount, "<test-account>"]],
  });
  const report = createReport({ item, runId, redact });
  const log = (line) => {
    report.log(line);
    say(redact(line));
  };

  // Steps and cleanup have separate cancellation: an interrupt aborts the steps, while
  // cleanup keeps its own per-call limits and overall budget.
  const controller = new AbortController();
  const cleanupController = new AbortController();
  const expiryWatch = new AbortController();
  const ctx = {
    item, sys, scope: record.scope, home: account.home, uid: account.uid, runId, nonce, words, runDir, work, secrets, log, report, repoRoot,
    head: head.sha, grantExpires: Date.parse(record.expiresAt), probe: {}, ports: {}, containers: {}, listeners: {}, listenerMarks: {},
    windowRefs: {}, bin: {}, signal: controller.signal, cleanupSignal: cleanupController.signal, filterK: filterThreshold(sys.random(2)),
  };
  ctx.expired = () => sys.now() >= ctx.grantExpires;
  ctx.remaining = () => Math.max(0, ctx.grantExpires - sys.now());
  ctx.expected = expectedOutputs({ nonce, filterK: ctx.filterK });
  const cleanupCall = { signal: ctx.cleanupSignal, timeoutMs: CLEANUP_CALL_MS };
  const ledger = createLedger({
    sys, runId, nonce, runDir, home: ctx.home, log,
    dockerLog: (line) => report.log(line.replace(/\/Users\/[^/\s]+/g, "~")),
    ops: {
      docker: (args, { deadline }) => docker(ctx, args, { ...cleanupCall, deadline }),
      keychain: (args) => helper(ctx, "keychain", args, undefined, cleanupCall),
      keychainReady: async () => !(await keychainGuard(ctx, cleanupCall)).length,
      pasteboard: (args) => helper(ctx, "pasteboard", args, undefined, cleanupCall),
      defaults: (args) => sys.exec("defaults", args, { env: toolEnv(ctx), ...cleanupCall }),
      appCheck: () => pgrepState(ctx, ctx.appName, cleanupCall),
      voiceOverCheck: () => pgrepState(ctx, "VoiceOver", cleanupCall),
    },
  });
  ctx.ledger = ledger;

  const startedAt = new Date(sys.now()).toISOString();
  let interrupted = null;
  let finishing = null;
  let reportWritten = false;
  let settle;
  const loopDone = new Promise((resolve) => (settle = resolve));

  const finish = () => (finishing ??= (async () => {
    expiryWatch.abort();
    let hold = null;
    if (interrupted) {
      controller.abort();
      const stuck = await sys.killAll();
      if (stuck.length) log(`child processes that ignored SIGKILL: ${stuck.join(", ")}`);
      // Cleanup never overlaps a running step: wait for the loop, bounded; if it does not
      // stop, nothing it may still be using is removed.
      const settled = await Promise.race([loopDone.then(() => true), sys.sleep(LOOP_GRACE_MS).then(() => false)]);
      if (!settled) hold = "the step loop did not stop";
      else if (stuck.length) hold = "child processes ignored SIGKILL";
      if (hold) log(`${hold}; cleanup keeps every resource except the session file`);
    }
    const stepsPassed = ["preflight", ...item.steps.map((s) => s.id)].every((id) => report.get(id)?.status === "passed");
    if (!stepsPassed) await preserveEvidence(ctx).catch((e) => log(`evidence: ${e.message}`));
    await askVoiceOverOff(ctx, cleanupCall).catch((e) => log(`VoiceOver reminder: ${e.message}`));
    const budget = new AbortController();
    const deadline = sys.now() + CLEANUP_BUDGET_MS;
    sys.sleep(CLEANUP_BUDGET_MS, budget.signal).then(() => {
      if (budget.signal.aborted) return;
      log(`cleanup exceeded ${CLEANUP_BUDGET_MS / 1000} s; remaining removals are reported as errors`);
      cleanupController.abort();
    });
    const cleanup = await ledger.cleanup({ hold, signal: ctx.cleanupSignal, deadline });
    budget.abort();
    report.record("cleanup", cleanup.every((c) => isClean(c.status)) ? "passed" : "failed", cleanup.map((c) => `${c.kind} ${c.name}: ${c.status}`));
    const writeReports = async () => {
      const v = verdict(item, report.results, { interrupted });
      // Redacted once more at the end, so nothing assembled here bypasses the redactor.
      const summary = redact(renderSummary({
        item, runId, results: report.results, verdict: v, startedAt, finishedAt: new Date(sys.now()).toISOString(), cleanup,
        interrupted, build: buildRecord(ctx), authorization: authorizationRecord(record, item),
      }));
      const steps = [...report.results].map(([step, r]) => redact(JSON.stringify({ step, ...r }))).join("\n");
      await sys.fs.writeFile(`${runDir}/steps.jsonl`, `${steps}\n`);
      await sys.fs.writeFile(`${runDir}/log.txt`, `${report.lines.join("\n")}\n`);
      await sys.fs.writeFile(`${runDir}/summary.md`, summary);
      return v;
    };
    // A signal during the writes changes the verdict: every file is rewritten before anything is printed.
    let written;
    let v;
    do {
      written = interrupted;
      v = await writeReports();
    } while (written !== interrupted);
    reportWritten = true;
    say(`${item.id}: ${v}. Report: native/${item.id}/${runId}/summary.md`);
    return v;
  })());

  const proc = sys.proc;
  const onSignal = (name) => {
    if (interrupted) {
      say(`${name}: cleanup is already running; wait for the report.`);
      return;
    }
    interrupted = name;
    log(`interrupted by ${name}`);
    finish().then(() => proc.exit(EXIT_CODES[name] ?? 1));
  };
  const onFatal = (error) => {
    interrupted ??= `error: ${error?.message ?? error}`;
    finish().then(() => proc.exit(1));
  };
  const onBeforeExit = () => {
    if (!finishing) onFatal(new Error("event loop drained before the run finished"));
  };
  const onExit = () => {
    if (!reportWritten) process.stderr.write(`native ${item.id} exited before its report was written; check native/${item.id}/${runId} and Docker for leftovers\n`);
  };
  const handlers = [
    ["SIGINT", () => onSignal("SIGINT")], ["SIGTERM", () => onSignal("SIGTERM")], ["SIGHUP", () => onSignal("SIGHUP")],
    ["uncaughtException", onFatal], ["unhandledRejection", onFatal], ["beforeExit", onBeforeExit], ["exit", onExit],
  ];
  for (const [event, fn] of handlers) proc.on(event, fn);

  // The deadline covers the whole working phase, preflight included: at expiry the running
  // probe or step and its child are aborted like an interrupt. Cleanup is unaffected.
  sys.sleep(ctx.remaining(), expiryWatch.signal).then(() => {
    if (expiryWatch.signal.aborted) return;
    log("the authorization expired; the current step is stopped");
    controller.abort();
  });

  let status;
  try {
    await sys.fs.mkdirExclusive(work);
    ledger.add({ kind: "dir", path: work });
    await sys.fs.writeFileExclusive(`${runDir}/${RUN_MARKER}`, `item=${item.id}\ngrant=${current.tokenDigest}\nrun=${runId}\n`);
    await sys.fs.writeFileExclusive(`${runDir}/authorization.json`, redact(JSON.stringify({
      ...authorizationRecord(record, item), tokenDigest: current.tokenDigest, runId,
    }, null, 2)));

    const isolation = await preflight(ctx);
    if (ctx.expired() && !isolation.some((p) => p.includes("expired"))) isolation.unshift("the authorization expired during preflight");
    if (isolation.length) {
      report.record("preflight", "failed", isolation);
      status = "refused";
      say(`Refused ${item.id} after the token was claimed:`);
      for (const p of isolation) say(`  - ${redact(p)}`);
      say("  需独立测试环境：按 §8 与 plan 中的前置条件准备后，向机主重新申请授权（原令牌已作废）");
    } else {
      report.record("preflight", "passed", ctx.preflightNotes);
      ledger.add({ kind: "session", path: `${runDir}/${SESSION_FILE}` });
      await writeSession(ctx);
      let stopAt = null;
      let expiredAt = null;
      for (const step of item.steps) {
        if (interrupted) {
          report.record(step.id, "not-run", [`interrupted (${interrupted})`]);
          continue;
        }
        if (stopAt) {
          report.record(step.id, "not-run", [`stopped after ${stopAt} did not pass`]);
          continue;
        }
        if (!expiredAt && ctx.expired()) {
          expiredAt = step.id;
          log("the authorization expired; only cleanup runs from here");
        }
        if (expiredAt) {
          report.record(step.id, "not-run", ["authorization expired before this step; only cleanup ran"]);
          continue;
        }
        log(`== [${step.id}] ${step.title}`);
        let result;
        try {
          result = await HANDLERS[step.action.type](ctx, step.action, step);
        } catch (error) {
          result = fail(`error: ${error.message}`);
        }
        // A result that completes after the deadline is never recorded as passed.
        if (ctx.expired() && !interrupted) {
          expiredAt = step.id;
          result = notRun(...(result.evidence ?? []), "the authorization expired before this step finished; result discarded");
        }
        report.record(step.id, result.status, result.evidence ?? []);
        const recorded = report.get(step.id);
        log(`   -> ${recorded.status}${recorded.evidence.length ? `: ${recorded.evidence.join("; ")}` : ""}`);
        if (recorded.status !== "passed" && !expiredAt) stopAt = step.id;
      }
    }
  } catch (error) {
    interrupted ??= `error: ${error.message}`;
    log(`run aborted: ${error.message}`);
  } finally {
    expiryWatch.abort();
    settle();
  }
  const v = await finish();
  for (const [event, fn] of handlers) proc.off(event, fn);
  return { status: status ?? v, runId, runDir };
}

async function gitHead(sys, repoRoot) {
  const head = await sys.exec("git", ["-C", repoRoot, "rev-parse", "HEAD"]);
  if (head.code !== 0) return { ok: false, problem: "cannot read the checked-out commit" };
  const dirty = await sys.exec("git", ["-C", repoRoot, "status", "--porcelain", "--untracked-files=no"]);
  if (dirty.code !== 0) return { ok: false, problem: "cannot read the working tree status" };
  if (dirty.stdout.trim()) return { ok: false, problem: "tracked files differ from the authorized commit; commit or discard the changes first" };
  return { ok: true, sha: head.stdout.trim() };
}

/**
 * Every component of `path` is a real directory (no link, canonical path); from `ownedFrom`
 * down each one also belongs to `uid`. Returns the offending component or null.
 */
async function chainProblem(sys, path, uid, ownedFrom = path) {
  const parts = path.split("/").filter(Boolean);
  for (let i = 0; i <= parts.length; i++) {
    const dir = `/${parts.slice(0, i).join("/")}`;
    let stat;
    let real;
    try {
      stat = await sys.fs.lstat(dir);
      real = await sys.fs.realpath(dir);
    } catch {
      return dir;
    }
    if (!stat?.dir || stat.symlink || real !== dir) return dir;
    if ((dir === ownedFrom || dir.startsWith(`${ownedFrom}/`)) && stat.uid !== uid) return dir;
  }
  return null;
}

/**
 * For paths the app creates itself: the home chain as in chainProblem, then below it every
 * component that exists must be a plain, canonical directory owned by `uid`; the first
 * missing one ends the walk. Returns the offending component or null.
 */
async function presentChainProblem(sys, path, uid, home) {
  const above = await chainProblem(sys, home, uid);
  if (above) return above;
  if (!path.startsWith(`${home}/`)) return path;
  let dir = home;
  for (const part of path.slice(home.length + 1).split("/")) {
    dir = `${dir}/${part}`;
    let stat;
    let real;
    try {
      stat = await sys.fs.lstat(dir);
      if (!stat) return null;
      real = await sys.fs.realpath(dir);
    } catch {
      return dir;
    }
    if (!stat.dir || stat.symlink || real !== dir || stat.uid !== uid) return dir;
  }
  return null;
}

/** Created without `recursive` (the parent must already be checked), then re-read: plain, canonical, owned. */
async function ensureOwnedDir(sys, path, uid) {
  if (!(await sys.fs.lstat(path))) {
    try {
      await sys.fs.mkdirExclusive(path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
  const stat = await sys.fs.lstat(path);
  return Boolean(stat?.dir && !stat.symlink && stat.uid === uid && (await sys.fs.realpath(path)) === path);
}

/**
 * Before the first write of any item: HOME is the passwd home of the running uid, and the
 * home, checkout and grant-file directories are chains of plain directories this uid owns.
 */
async function accountRefusalsBeforeWrite(sys, { repoRoot, authorizationPath }) {
  const info = sys.userInfo();
  const home = info.homedir;
  const problems = [];
  if (typeof home !== "string" || !home.startsWith("/") || home === "/") return { problems: ["the account has no home directory of its own"] };
  if (sys.env.HOME !== home) problems.push("HOME is not the account's home directory; run from a login shell of that account");
  if (await chainProblem(sys, home, info.uid)) problems.push("the account home is not a plain directory owned by the account (or a parent is a link)");
  if (typeof repoRoot !== "string" || !repoRoot.startsWith("/") || (await chainProblem(sys, repoRoot, info.uid))) {
    problems.push("the checkout is not a plain directory owned by the account (or a parent is a link)");
  }
  const grantDir = typeof authorizationPath === "string" && authorizationPath.startsWith("/") ? authorizationPath.slice(0, authorizationPath.lastIndexOf("/")) || "/" : null;
  if (!grantDir || (await chainProblem(sys, grantDir, info.uid))) problems.push("the authorization file's directory is not a plain directory owned by the account (or a parent is a link)");
  return { home, uid: info.uid, problems };
}

/**
 * Three exclusive creates, the owner-side one first: it lives in the passwd home of the
 * running uid, so a token copied into another grant file, another checkout or another
 * HOME hits the same file. Any of them existing means "used".
 */
async function claimToken(sys, { repoRoot, authorizationPath, item, tokenDigest, home, uid }) {
  const body = `item=${item.id}\nclaimedAt=${new Date(sys.now()).toISOString()}\n`;
  const ownerDir = `${home}/${OWNER_CLAIMS_DIR}`;
  try {
    for (const dir of [ownerDir.slice(0, ownerDir.lastIndexOf("/")), ownerDir]) {
      if (!(await ensureOwnedDir(sys, dir, uid))) return "the owner-side claims directory is not a plain directory owned by the account";
    }
    await sys.fs.writeFileExclusive(`${ownerDir}/${tokenDigest}`, body);
  } catch (error) {
    return error.code === "EEXIST" ? "this authorization token was already used" : `cannot record the owner-side claim: ${error.code ?? error.message}`;
  }
  try {
    for (const dir of [`${repoRoot}/native`, `${repoRoot}/${CLAIMS_DIR}`]) {
      if (!(await ensureOwnedDir(sys, dir, uid))) return "the checkout's claims directory is not a plain directory owned by the account";
    }
    await sys.fs.writeFileExclusive(`${repoRoot}/${CLAIMS_DIR}/${tokenDigest}`, body);
  } catch (error) {
    return error.code === "EEXIST" ? "this authorization token was already used" : `cannot record the token claim: ${error.code ?? error.message}`;
  }
  try {
    await sys.fs.writeFileExclusive(`${authorizationPath}.used`, body);
  } catch (error) {
    return error.code === "EEXIST" ? "this authorization file was already used" : `cannot mark the authorization file used: ${error.code ?? error.message}`;
  }
  return null;
}

async function preflight(ctx) {
  const { item, scope } = ctx;
  ctx.preflightNotes = [`commit ${ctx.head}`];
  if (ctx.expired()) return ["the authorization expired before preflight"];
  if (item.needs.desktop) {
    const id = await identity(ctx.sys, { signal: ctx.signal, timeoutMs: callLimit(ctx, ctx.signal, IDENTITY_TIMEOUT_MS) });
    const wrong = identityRefusals(id, scope);
    if (wrong.length) return wrong;
    ctx.home = id.passwdHome;
    ctx.uid = id.uid;
    ctx.user = id.username;
  }
  // A remote Docker endpoint is refused before any desktop probe runs.
  if (item.needs.docker) {
    const problems = await preflightDocker(ctx);
    if (problems.length) return problems;
  }
  if (item.needs.desktop) {
    const problems = await preflightDesktop(ctx);
    if (problems.length) return problems;
  }
  if (ctx.expired()) return ["the authorization expired during preflight"];
  return [];
}

async function identity(sys, { signal, timeoutMs = IDENTITY_TIMEOUT_MS } = {}) {
  const info = sys.userInfo();
  const owner = timeoutMs > 0 ? await sys.exec("stat", ["-f", "%Su", "/dev/console"], { timeoutMs, signal }) : { code: 1, stdout: "" };
  return {
    username: info.username,
    uid: info.uid,
    passwdHome: info.homedir,
    envHome: sys.env.HOME,
    consoleUser: owner.code === 0 ? owner.stdout.trim() : "",
  };
}

/** Identity has passed. Each stage must be clean before the next one issues a call. */
async function preflightDesktop(ctx) {
  const { sys, scope } = ctx;
  const lockPath = `${ctx.home}/${LOCK_FILE}`;
  const content = `run=${ctx.runId}\nitem=${ctx.item.id}\n`;
  if (ctx.expired()) return ["the authorization expired during preflight"];
  try {
    await sys.fs.writeFileExclusive(lockPath, content);
  } catch {
    return [`another native run holds this account (~/${LOCK_FILE}); remove it only after confirming no run is active`];
  }
  ctx.ledger.add({ kind: "lock", path: lockPath, content });
  const probe = Object.assign(ctx.probe, { lockAcquired: true });
  const stages = [
    [probeAccount, (p) => [...accountRefusals(p, scope), ...(ctx.keychainFile ? [] : ["scope.testKeychain is not a regular file"])]],
    [probeKeychainList, (p) => keychainListRefusals(p, scope)],
    [probeKeychainContent, (p) => keychainContentRefusals(p)],
    [probeApp, (p) => appRefusals(p, scope)],
  ];
  for (const [run, refusals] of stages) {
    if (ctx.expired() || ctx.signal.aborted) return ["the authorization expired or the run was interrupted during preflight"];
    Object.assign(probe, await run(ctx));
    const problems = refusals(probe);
    if (problems.length) return problems;
  }
  ctx.preflightNotes.push(`test account ${ctx.user}`, `app ${probe.appVersion || "?"} sha256 ${probe.appHash.slice(0, 16)} (approved build)`);
  return [];
}

const unquote = (line) => line.trim().replace(/^"|"$/g, "");

/**
 * Limit for a child started with `signal`: work calls (the run's signal) get 0 once the grant
 * has expired and never more than what is left of it; cleanup calls keep their own limit.
 */
function callLimit(ctx, signal, timeoutMs = EXEC_TIMEOUT_MS) {
  if (signal !== ctx.signal) return timeoutMs;
  if (ctx.expired?.()) return 0;
  return Math.max(0, Math.min(timeoutMs, ctx.remaining?.() ?? timeoutMs));
}

const EXPIRED_CALL = { code: 1, stdout: "", stderr: "the authorization expired" };

function run(ctx, cmd, args, { signal = ctx.signal, timeoutMs } = {}) {
  const limit = callLimit(ctx, signal, timeoutMs);
  if (!limit) return Promise.resolve(EXPIRED_CALL);
  return ctx.sys.exec(cmd, args, { env: toolEnv(ctx), signal, timeoutMs: limit });
}

/** Exit 44 is the only "not found"; anything else is an error, never "absent". Only the named keychain is searched. */
async function lookupService(ctx, service, keychain = ctx.scope.testKeychain) {
  const r = await run(ctx, "security", ["find-generic-password", "-s", service, keychain]);
  return r.code === 0 ? "present" : r.code === 44 ? "absent" : `error ${r.code}`;
}

async function keychainItemCount(ctx, keychain) {
  const r = await run(ctx, "security", ["dump-keychain", keychain]);
  return r.code === 0 ? r.stdout.split("\n").filter((l) => l.startsWith("keychain: ")).length : null;
}

/** The declared keychain is still the regular file recorded at preflight (same dev/ino, canonical path). */
async function keychainFileProblem(ctx) {
  const path = ctx.scope.testKeychain;
  const stat = await ctx.sys.fs.lstat(path).catch(() => null);
  const pinned = ctx.keychainFile;
  if (!pinned || !stat?.file || stat.symlink || stat.dev !== pinned.dev || stat.ino !== pinned.ino) return "the test keychain file was replaced, moved or is unreadable";
  if ((await realpathOrNull(ctx, path)) !== path) return "the test keychain now resolves elsewhere";
  return null;
}

/**
 * Before every keychain query or change after preflight, cleanup included: account marker,
 * home, keychain file identity, then the default keychain and search list. The first
 * failing stage ends the check, so no keychain command runs after a bad account.
 */
async function keychainGuard(ctx, call) {
  if ((await readAccountMarker(ctx)) !== ctx.scope.testAccount) return ["the test account marker changed"];
  if ((await realpathOrNull(ctx, ctx.home)) !== ctx.home) return ["the account home now resolves elsewhere"];
  const file = await keychainFileProblem(ctx);
  if (file) return [file];
  return keychainListRefusals(await probeKeychainList(ctx, call), ctx.scope);
}

/** A `security` query that only runs after keychainGuard; null when the guard fails. */
async function guardedQuery(ctx, query) {
  return (await keychainGuard(ctx)).length ? null : query();
}

/** A helper call that only runs after keychainGuard; the helper re-checks the file identity itself right before opening it. */
async function keychainCall(ctx, args, input) {
  const problems = await keychainGuard(ctx);
  if (problems.length) return { code: 1, stdout: "unverified", stderr: problems.join("; ") };
  return helper(ctx, "keychain", args, input);
}

async function readAccountMarker(ctx) {
  const path = `${ctx.home}/${TEST_ACCOUNT_MARKER}`;
  const stat = await ctx.sys.fs.lstat(path).catch(() => null);
  if (!stat?.file || stat.symlink) return "";
  return String(await ctx.sys.fs.readFile(path).catch(() => "")).trim();
}

const realpathOrNull = (ctx, p) => (typeof p === "string" ? ctx.sys.fs.realpath(p).catch(() => null) : null);

/** Stage 1: marker file and canonical paths; no tool runs. The keychain file's identity is pinned here. */
async function probeAccount(ctx) {
  const kc = await ctx.sys.fs.lstat(ctx.scope.testKeychain).catch(() => null);
  ctx.keychainFile = kc?.file && !kc.symlink ? { dev: kc.dev, ino: kc.ino } : null;
  return {
    accountMarker: await readAccountMarker(ctx),
    realHome: await realpathOrNull(ctx, ctx.home),
    realKeychain: await realpathOrNull(ctx, ctx.scope.testKeychain),
    realApp: await realpathOrNull(ctx, ctx.scope.app),
  };
}

/** Stage 2: keychain configuration, with exit codes. */
async function probeKeychainList(ctx, call) {
  const def = await run(ctx, "security", ["default-keychain", "-d", "user"], call);
  const list = await run(ctx, "security", ["list-keychains", "-d", "user"], call);
  return {
    defaultKeychainCode: def.code,
    defaultKeychain: def.code === 0 ? unquote(def.stdout) : "",
    searchListCode: list.code,
    searchList: list.code === 0 ? list.stdout.split("\n").map(unquote).filter(Boolean) : null,
  };
}

/** Stage 3: attribute queries addressed to the declared test keychain file only. */
async function probeKeychainContent(ctx) {
  const kc = ctx.scope.testKeychain;
  if (await keychainFileProblem(ctx)) return { keychainItemCount: null, services: {} };
  return {
    keychainItemCount: await keychainItemCount(ctx, kc),
    services: {
      [KEYRING_SERVICE]: await lookupService(ctx, KEYRING_SERVICE, kc),
      [AI_KEYRING_SERVICE]: await lookupService(ctx, AI_KEYRING_SERVICE, kc),
    },
  };
}

/** Stage 4: the bundle, its executable digest, processes and app state. */
async function probeApp(ctx) {
  const { sys, scope, home } = ctx;
  const plist = `${scope.app}/Contents/Info.plist`;
  const read = async (key) => {
    const r = await run(ctx, "plutil", ["-extract", key, "raw", "-o", "-", plist]);
    return r.code === 0 ? r.stdout.trim() : "";
  };
  const executableName = await read("CFBundleExecutable");
  const exe = executableName && !executableName.includes("/") ? `${scope.app}/Contents/MacOS/${executableName}` : "";
  const exeStat = exe ? await sys.fs.lstat(exe).catch(() => null) : null;
  ctx.appExecutable = exeStat?.file && !exeStat.symlink && (await sys.fs.isExecutable(exe)) ? exe : "";
  ctx.appName = executableName;
  const existingState = [];
  const stateErrors = [];
  for (const rel of [...APP_STATE_PATHS, ...LEGACY_STATE_PATHS]) {
    try {
      if (await sys.fs.lstat(`${home}/${rel}`)) existingState.push(rel);
    } catch (error) {
      stateErrors.push(`~/${rel}: ${error.code ?? error.message}`);
    }
  }
  return {
    appBundleId: await read("CFBundleIdentifier"),
    appLocalMarker: Boolean(await read("DBDockLocalSigningIdentity")),
    appVersion: await read("CFBundleShortVersionString"),
    appHash: ctx.appExecutable ? await sys.fs.hashFile(ctx.appExecutable) : "",
    appExecutable: ctx.appExecutable,
    appRunning: executableName ? await appCheck(ctx) : "error",
    voiceOver: await pgrepState(ctx, "VoiceOver"),
    existingState,
    stateErrors,
  };
}

/**
 * Re-checked before every launch, in stages that each end the check on failure: account,
 * then the bundle re-read from its canonical Info.plist, then the app data and every
 * registered app-state path, then the keychain (identity and list before any content query).
 */
async function launchRefusals(ctx) {
  const { scope, home } = ctx;
  if (ctx.expired()) return ["the authorization expired"];
  if ((await readAccountMarker(ctx)) !== scope.testAccount) return ["the test account marker changed"];
  if ((await realpathOrNull(ctx, home)) !== home) return ["the account home now resolves elsewhere"];
  for (const stage of [bundleRefusals, appStateRefusals, keychainLaunchRefusals]) {
    const problems = await stage(ctx);
    if (problems.length) return problems;
  }
  return [];
}

async function readPlistKey(ctx, plist, key) {
  const r = await run(ctx, "plutil", ["-extract", key, "raw", "-o", "-", plist]);
  return r.code === 0 ? r.stdout.trim() : "";
}

/** The canonical Info.plist, bundle ID, executable name and path, local marker and digest, as approved at preflight. */
async function bundleRefusals(ctx) {
  const { sys, scope } = ctx;
  if ((await realpathOrNull(ctx, scope.app)) !== scope.app) return ["scope.app now resolves elsewhere"];
  const plist = `${scope.app}/Contents/Info.plist`;
  const plistStat = await sys.fs.lstat(plist).catch(() => null);
  if (!plistStat?.file || plistStat.symlink || (await realpathOrNull(ctx, plist)) !== plist) return ["Info.plist is not a regular file at its canonical path"];
  const problems = [];
  if ((await readPlistKey(ctx, plist, "CFBundleIdentifier")) !== BUNDLE_ID) problems.push(`the bundle identifier is no longer ${BUNDLE_ID}`);
  const name = await readPlistKey(ctx, plist, "CFBundleExecutable");
  if (!ctx.appName || name !== ctx.appName) problems.push("CFBundleExecutable changed since preflight");
  if (!(await readPlistKey(ctx, plist, "DBDockLocalSigningIdentity"))) problems.push("the bundle lost DBDockLocalSigningIdentity");
  if (problems.length) return problems;
  const exe = `${scope.app}/Contents/MacOS/${name}`;
  if (exe !== ctx.appExecutable) return ["the executable path differs from the one approved at preflight"];
  const exeStat = await sys.fs.lstat(exe).catch(() => null);
  if (!exeStat?.file || exeStat.symlink || (await realpathOrNull(ctx, exe)) !== exe || !(await sys.fs.isExecutable(exe))) return ["the app executable changed"];
  if ((await sys.fs.hashFile(exe)) !== scope.appSha256) return ["the app executable no longer matches scope.appSha256"];
  return [];
}

const tilde = (ctx, path) => `~${path.slice(ctx.home.length)}`;
const parentOf = (path) => path.slice(0, path.lastIndexOf("/"));

/**
 * The data directory and its two files, every registered app-state path and their parent
 * chains. A path pinned at a quit must still be the same object; an unpinned one must not
 * exist while the app is stopped. Anything else marks the entry drifted, which cleanup keeps.
 */
async function appStateRefusals(ctx) {
  const { sys, home } = ctx;
  const problems = [];
  for (const legacy of LEGACY_STATE_PATHS) {
    if (await sys.fs.lstat(`${home}/${legacy}`).catch(() => true)) problems.push(`legacy app data appeared or could not be checked: ~/${legacy}`);
  }
  const entries = ctx.ledger.entries.filter((e) => e.kind === "app-state");
  const dirEntry = entries.find((e) => e.marker);
  if (!dirEntry) problems.push("the app data directory is not registered");
  for (const e of entries) {
    const drift = await appStateDrift(ctx, e);
    if (drift) {
      e.drifted = true;
      problems.push(`${tilde(ctx, e.path)}: ${drift}`);
    }
  }
  // Before the first launch only the data directory is registered: every other expected
  // path must be absent, and each of its parents that exists must be provably the account's.
  if (!ctx.appStateRegistered) {
    for (const rel of APP_STATE_PATHS.slice(1)) {
      const path = `${home}/${rel}`;
      if (await presentChainProblem(sys, parentOf(path), ctx.uid, home)) {
        problems.push(`~/${rel}: a parent is not a plain directory owned by the account`);
        continue;
      }
      const stat = await sys.fs.lstat(path).catch(() => "error");
      if (stat === "error") problems.push(`~/${rel}: could not be checked`);
      else if (stat) problems.push(`app state appeared before launch: ~/${rel}`);
    }
  }
  if (problems.length) return problems;
  const dir = dirEntry.path;
  for (const name of [RUN_MARKER, "connections.json"]) {
    const stat = await sys.fs.lstat(`${dir}/${name}`).catch(() => null);
    if (!stat?.file || stat.symlink || stat.uid !== ctx.uid) problems.push(`${name} in the app data directory is not this account's regular file`);
  }
  if (problems.length) return problems;
  const marker = await sys.fs.readFile(`${dir}/${RUN_MARKER}`).catch(() => "");
  if (!String(marker).split("\n").includes(`run=${ctx.runId}`)) problems.push("the app data directory no longer carries this run's marker");
  let seeded = null;
  try {
    seeded = JSON.parse(await sys.fs.readFile(`${dir}/connections.json`));
  } catch {
    seeded = null;
  }
  if (!isDeepStrictEqual(seeded, ctx.connections)) problems.push("connections.json differs from the synthetic seed");
  return problems;
}

async function appStateDrift(ctx, e) {
  if (e.drifted) return "drifted earlier";
  const pinned = e.marker ? { dev: e.dev, ino: e.ino } : e.identity;
  // A pinned object needs its whole parent chain; a still-absent path only the parents that exist.
  const chain = pinned ? chainProblem(ctx.sys, parentOf(e.path), ctx.uid, ctx.home) : presentChainProblem(ctx.sys, parentOf(e.path), ctx.uid, ctx.home);
  if (await chain) return "a parent is no longer a plain directory owned by the account";
  let stat;
  try {
    stat = await ctx.sys.fs.lstat(e.path);
  } catch {
    return "could not be checked";
  }
  if (pinned) return stat && !stat.symlink && stat.uid === ctx.uid && stat.dev === pinned.dev && stat.ino === pinned.ino ? null : "replaced since it was recorded";
  return stat ? "appeared while the app was stopped" : null;
}

/**
 * After a confirmed quit: each app-created path that now exists is pinned by dev/ino when
 * it is provably this run's (owner, created after the launch, canonical parents);
 * otherwise it is marked drifted and will be kept.
 */
async function pinAppState(ctx) {
  for (const e of ctx.ledger.entries) {
    if (e.kind !== "app-state" || e.marker || e.identity || e.drifted) continue;
    let stat;
    try {
      stat = await ctx.sys.fs.lstat(e.path);
    } catch {
      e.drifted = true;
      continue;
    }
    if (!stat) continue;
    const provable = !stat.symlink && stat.uid === e.uid && stat.birthtimeMs >= e.after && !(await chainProblem(ctx.sys, parentOf(e.path), ctx.uid, ctx.home));
    if (provable) e.identity = { dev: stat.dev, ino: stat.ino };
    else e.drifted = true;
  }
}

/** Identity and list first; then exactly the expected items, no AI key, and the vault item (or none). */
async function keychainLaunchRefusals(ctx) {
  const guard = await keychainGuard(ctx);
  if (guard.length) return guard;
  const kc = ctx.scope.testKeychain;
  const expected = ctx.keychainLabel ? 1 : 0;
  const count = await guardedQuery(ctx, () => keychainItemCount(ctx, kc));
  if (count !== expected) return [`the test keychain holds ${count ?? "an unverified or unreadable number of"} item(s), expected ${expected}`];
  const ai = (await guardedQuery(ctx, () => lookupService(ctx, AI_KEYRING_SERVICE, kc))) ?? "unverified";
  if (ai !== "absent") return [`the AI key lookup in the test keychain was ${ai}, not a clear "not found"`];
  if (!ctx.keychainLabel) {
    const vault = (await guardedQuery(ctx, () => lookupService(ctx, KEYRING_SERVICE, kc))) ?? "unverified";
    return vault === "absent" ? [] : [`the vault lookup in the test keychain was ${vault}, not a clear "not found"`];
  }
  const verify = await keychainCall(ctx, ["verify", kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel], ctx.vault);
  return verify.stdout.trim() === "match" ? [] : [`the synthetic vault item did not verify (${verify.stdout.trim() || verify.code})`];
}

/** The first trusted location that exists decides; a bad one is refused, never skipped. */
async function trustedDockerCli(sys) {
  for (const path of DOCKER_CLI_PATHS) {
    if (!(await sys.fs.lstat(path).catch(() => null))) continue;
    const real = await sys.fs.realpath(path).catch(() => null);
    const stat = real ? await sys.fs.lstat(real).catch(() => null) : null;
    return { path, real, stat, executable: Boolean(real) && (await sys.fs.isExecutable(real)) };
  }
  return null;
}

async function dockerSocketProbe(sys) {
  const link = await sys.fs.lstat(DOCKER_SOCKET).catch(() => null);
  const real = link ? await sys.fs.realpath(DOCKER_SOCKET).catch(() => null) : null;
  const target = real ? await sys.fs.lstat(real).catch(() => null) : null;
  return { link, real, target };
}

const fileId = (stat) => ({ dev: stat?.dev, ino: stat?.ino });

/**
 * Anonymous config.json, a private HOME and an empty directory as the whole
 * PATH, so the CLI can neither read user configuration nor discover a credential helper.
 * Registered right after mkdir, so a partial creation is still removed.
 */
async function createDockerConfig(ctx, dir, register) {
  const { sys } = ctx;
  try {
    await sys.fs.mkdirExclusive(dir);
  } catch (error) {
    return { problem: `cannot create the private Docker config: ${error.code ?? error.message}` };
  }
  const stat = await sys.fs.lstat(dir).catch(() => null);
  register({ kind: "docker-config", path: dir, ...fileId(stat) });
  if (!stat?.dir || stat.symlink || stat.uid !== ctx.uid || (stat.mode & 0o077) || (await realpathOrNull(ctx, dir)) !== dir) {
    return { problem: "the private Docker directory is not safe" };
  }
  const paths = { dir, home: `${dir}/home`, bin: `${dir}/bin`, config: `${dir}/config.json` };
  try {
    await sys.fs.mkdirExclusive(paths.home);
    await sys.fs.mkdirExclusive(paths.bin);
    await sys.fs.writeFileExclusive(paths.config, ANONYMOUS_DOCKER_CONFIG);
  } catch (error) {
    return { problem: `cannot write the private Docker config: ${error.code ?? error.message}` };
  }
  const ids = {};
  for (const [key, path] of Object.entries(paths)) {
    const s = await sys.fs.lstat(path).catch(() => null);
    if (!s || s.symlink || s.uid !== ctx.uid || (key === "config" ? !s.file : !s.dir)) return { problem: "the private Docker config changed right after creation" };
    if (key === "dir" && (s.dev !== stat.dev || s.ino !== stat.ino)) return { problem: "the private Docker directory was replaced" };
    ids[key] = fileId(s);
  }
  return { paths, ids };
}

/** Before every docker call, cleanup included: CLI, socket and private config are still what preflight pinned. */
async function dockerPinProblem(ctx) {
  const { sys } = ctx;
  const d = ctx.docker;
  const same = async (path, id, kind) => {
    const s = await sys.fs.lstat(path).catch(() => null);
    return Boolean(s?.[kind] && !s.symlink && s.dev === id.dev && s.ino === id.ino) && (await realpathOrNull(ctx, path)) === path;
  };
  if (!(await same(d.cli, d.ids.cli, "file"))) return "the docker CLI changed since preflight";
  if (!(await same(d.socket, d.ids.socket, "socket"))) return "the Docker socket changed since preflight";
  for (const key of ["dir", "home", "bin"]) if (!(await same(d.paths[key], d.ids[key], "dir"))) return "the private Docker config changed since preflight";
  if (!(await same(d.paths.config, d.ids.config, "file"))) return "the private Docker config changed since preflight";
  if ((await sys.fs.readFile(d.paths.config).catch(() => null)) !== ANONYMOUS_DOCKER_CONFIG) return "the private Docker config is no longer anonymous";
  if ((await sys.fs.readdir(d.paths.bin).catch(() => null))?.length !== 0) return "the private Docker PATH is no longer empty";
  if (d.snapshot && !(await readSshdContext(sys.fs, d.snapshot.path, d.snapshot))) return "the private sshd snapshot changed";
  return null;
}

async function pinDocker(ctx, dir, register) {
  const { sys } = ctx;
  const env = dockerEnvRefusals(sys.env);
  if (env.length) return env;
  const cli = await trustedDockerCli(sys);
  const badCli = dockerCliRefusals(cli, ctx.uid);
  if (badCli.length) return badCli;
  const socket = await dockerSocketProbe(sys);
  const badSocket = dockerSocketRefusals(socket, { home: ctx.home, uid: ctx.uid });
  if (badSocket.length) return badSocket;
  if (ctx.signal.aborted || !callLimit(ctx, ctx.signal)) return ["the authorization expired or the run was interrupted during preflight"];
  const config = await createDockerConfig(ctx, dir, register);
  if (config.problem) return [config.problem];
  // Every later docker call, including cleanup, uses exactly this CLI, socket and config.
  ctx.docker = {
    cli: cli.real,
    socket: socket.real,
    paths: config.paths,
    ids: { ...config.ids, cli: fileId(cli.stat), socket: fileId(socket.target) },
    args: ["--config", config.paths.dir, "--host", `unix://${socket.real}`],
    env: { PATH: config.paths.bin, HOME: config.paths.home, DOCKER_CONFIG: config.paths.dir },
  };
  return [];
}

async function preflightDocker(ctx) {
  const { item } = ctx;
  const refused = await pinDocker(ctx, `${ctx.runDir}/docker`, (entry) => ctx.ledger.add(entry));
  if (refused.length) return refused;
  const images = [...new Set(item.steps.filter((s) => s.action.type === "container").map((s) => imageFor(s.action.spec)))];
  const probe = { images: {}, imageIds: {} };
  for (const image of images) {
    const r = await docker(ctx, ["image", "inspect", "--format", "{{.Id}}", image]);
    probe.images[image] = r.code === 0 ? "present" : NO_SUCH.test(r.stderr) ? "missing" : "error";
    if (r.code === 0) probe.imageIds[image] = r.stdout.trim();
  }
  const leftovers = await docker(ctx, ["ps", "-a", "--filter", `label=${RUN_LABEL}`, "--format", "{{.Names}}"]);
  probe.leftovers = leftovers.code === 0 ? leftovers.stdout.split("\n").filter(Boolean) : null;
  Object.assign(ctx.probe, probe);
  const problems = dockerRefusals(probe, images);
  if (!problems.length) ctx.preflightNotes.push("docker endpoint: local unix socket", "docker config: private and anonymous", ...Object.entries(probe.imageIds).map(([i, id]) => `${i} ${id.slice(0, 19)}`));
  return problems;
}

const SSHD_CONTEXT = fileURLToPath(new URL("../fixtures/sshd", import.meta.url));
// SHA-256 of the reviewed Git blobs at f98feb3f8047385b8e2a26ee1927d59b219d9c99.
const SSHD_HASHES = {
  Dockerfile: "d4531f3f56309546bd5f7f1f51ec2184f5c960ff941a6600fe8882c2513dbae3",
  "entrypoint.sh": "89a088c8183fe67ae6e5db2cdb2e6b52ad480d197789e86719359037ef1748db",
  sshd_config: "dde48497e8f8fa78a9f8fc5570eed121bd23384a4af389c14a22d5fd3e1671b7",
};

async function readSshdContext(fs, dir, snapshot) {
  const root = await fs.lstat(dir);
  if (!root?.dir || root.symlink || (await fs.realpath(dir)) !== dir) return null;
  if (snapshot && (root.uid !== snapshot.uid || (root.mode & 0o077) || root.dev !== snapshot.dev || root.ino !== snapshot.ino)) return null;
  const names = Object.keys(SSHD_HASHES);
  if (!isDeepStrictEqual((await fs.readdir(dir)).sort(), names)) return null;
  const files = {};
  for (const name of names) {
    const path = `${dir}/${name}`;
    const before = await fs.lstat(path);
    if (!before?.file || before.symlink || before.nlink !== 1 || !(before.size > 0 && before.size <= 4096)) return null;
    if (snapshot && (before.uid !== snapshot.uid || (before.mode & 0o077))) return null;
    const handle = await fs.openNoFollow(path);
    try {
      const same = (s) => s.nlink === 1 && s.dev === before.dev && s.ino === before.ino && s.size === before.size && s.ctimeMs === before.ctimeMs;
      const pinned = async () => {
        const current = await fs.lstat(path);
        if (!current?.file || current.symlink || !same(current) || (await fs.realpath(path)) !== path) return false;
        const opened = await handle.stat();
        return opened.isFile() && same(opened);
      };
      if (!(await pinned())) return null;
      const bytes = Buffer.alloc(before.size);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== bytes.length || !(await pinned()) || createHash("sha256").update(bytes).digest("hex") !== SSHD_HASHES[name]) return null;
      files[name] = bytes;
    } finally {
      await handle.close();
    }
  }
  const after = await fs.lstat(dir);
  if (!after?.dir || after.symlink || after.dev !== root.dev || after.ino !== root.ino || after.ctimeMs !== root.ctimeMs || (await fs.realpath(dir)) !== dir) return null;
  return isDeepStrictEqual((await fs.readdir(dir)).sort(), names) ? files : null;
}

async function stageSshdContext(ctx, files) {
  const { docker, signal, uid } = ctx;
  const { fs } = ctx.sys;
  const checkDir = async (dir, id) => {
    const stat = await fs.lstat(dir);
    if (!stat?.dir || stat.symlink || stat.uid !== uid || (stat.mode & 0o077) ||
        stat.dev !== id.dev || stat.ino !== id.ino || (await fs.realpath(dir)) !== dir) throw new Error("unsafe sshd snapshot");
    signal.throwIfAborted();
  };
  const path = `${docker.paths.dir}/sshd`;
  await checkDir(docker.paths.dir, docker.ids.dir);
  await fs.mkdirExclusive(path);
  docker.snapshot = { path, uid, ...fileId(await fs.lstat(path)) };
  for (const [name, bytes] of Object.entries(files)) {
    await checkDir(path, docker.snapshot);
    await fs.writeFileExclusive(`${path}/${name}`, bytes);
  }
  return path;
}

async function removePreparationConfig(ctx, entry) {
  const { fs } = ctx.sys;
  const stat = await fs.lstat(entry.path);
  if (!stat) return true;
  if (!stat.dir || stat.symlink || stat.uid !== ctx.uid || stat.dev !== entry.dev || stat.ino !== entry.ino) return false;
  if ((await realpathOrNull(ctx, entry.path)) !== entry.path) return false;
  await fs.rm(entry.path, { recursive: true });
  return !(await fs.lstat(entry.path));
}

/** One separately approved provisioning action. Never called by runItem or preflight. */
export async function prepareDocker(sys, argv) {
  const [approval, action, image] = argv;
  const images = [IMAGES.pg, IMAGES.mysql, IMAGES.mongo, IMAGES.redis];
  let args;
  if (approval !== "--approved") return 2;
  if (action === "version" && argv.length === 2) args = ["version"];
  else if (action === "pull" && argv.length === 3 && images.includes(image)) args = ["pull", image];
  else if (action === "build-sshd" && argv.length === 2) args = ["build", "-t", IMAGES.sshd];
  else return 2;

  if (runtimeRefusals(sys).length || sys.env[GRANT_ENV] || sys.env.DBDOCK_NATIVE_SESSION || dockerEnvRefusals(sys.env).length) return 3;
  if (action !== "version" && !sys.isTTY) return 3;
  const controller = new AbortController();
  const ctx = { sys, signal: controller.signal };
  const interrupt = () => controller.abort();
  let created;
  let code = 3;
  let cleaned = false;
  let evidence;
  for (const name of Object.keys(EXIT_CODES)) sys.proc.on(name, interrupt);
  try {
    if (action !== "version") {
      const phrase = `${args[0]} ${args.at(-1)}`;
      const deadline = sys.now() + PHRASE_TIMEOUT_MS;
      const typed = await sys.prompt(`After separate owner approval, type "${phrase}" within ${PHRASE_TIMEOUT_MS / 1000} s: `, {
        signal: ctx.signal, timeoutMs: PHRASE_TIMEOUT_MS, literal: true,
      });
      if (ctx.signal.aborted || typed !== phrase || sys.now() >= deadline) return 3;
    }
    const { uid, homedir: home } = sys.userInfo();
    if (!home?.startsWith("/") || home === "/" || home !== sys.env.HOME || (await chainProblem(sys, home, uid))) return 3;
    Object.assign(ctx, { uid, home });
    const files = action === "build-sshd" ? await readSshdContext(sys.fs, SSHD_CONTEXT) : null;
    if (ctx.signal.aborted || (action === "build-sshd" && !files)) return 3;
    const dir = `/private/tmp/dbdock-docker-${sys.random(16)}`;
    const problems = await pinDocker(ctx, dir, (entry) => { created = entry; });
    if (!problems.length) {
      if (files) args.push(await stageSshdContext(ctx, files));
      ctx.signal.throwIfAborted();
      const result = await docker(ctx, args, { timeoutMs: action === "version" ? 30000 : 600000 });
      code = result.code;
      if (action === "version") {
        const [client, server] = result.stdout.split(/^Server:/m);
        const version = /^\s*Version:\s+\S+/m;
        const hasClient = /^Client:/m.test(client) && version.test(client);
        const hasServer = version.test(server ?? "");
        evidence = `client=${hasClient} server=${hasServer}`;
        if (!hasClient || !hasServer) code ||= 1;
      }
    }
  } catch {
    code = 1;
  } finally {
    if (created) cleaned = await removePreparationConfig(ctx, created).catch(() => false);
    for (const name of Object.keys(EXIT_CODES)) sys.proc.off(name, interrupt);
  }
  if (evidence) sys.out(evidence);
  if (created) sys.out(`anonymous config removed=${cleaned}`);
  if (controller.signal.aborted) return 130;
  return created && !cleaned ? 1 : code;
}

/**
 * The Rust gate accepts only this run's item, key and directory, the one test the harness is
 * running right now (none between steps), a deadline no later than the grant or that step's
 * timeout, and the named loopback ports the run started.
 */
async function writeSession(ctx, test = "") {
  const now = ctx.sys.now();
  const expires = test ? Math.min(ctx.grantExpires, now + CARGO_TIMEOUT_MS) : ctx.grantExpires;
  const ports = Object.entries(ctx.ports).filter(([, port]) => port).map(([name, port]) => `port.${name}=${port}\n`).join("");
  await ctx.sys.fs.writeFile(`${ctx.runDir}/${SESSION_FILE}`,
    `item=${ctx.item.id}\nkey=${ctx.secrets.session}\ndir=${ctx.runDir}\ntest=${test}\nexpires=${expires}\n${ports}`);
  // The process limit matches the session deadline, so cargo never outlives the grant.
  return Math.max(0, expires - now);
}

function buildRecord(ctx) {
  return {
    commit: ctx.head,
    app: ctx.probe.appVersion ? `${ctx.probe.appVersion} (executable sha256 ${ctx.probe.appHash})` : "",
    images: ctx.probe.imageIds ?? {},
  };
}

/** Failure evidence is kept, redacted, before cleanup removes <work>: only whitelisted names; others are counted. */
async function preserveEvidence(ctx) {
  const { sys, work, runDir, report } = ctx;
  const out = `${runDir}/evidence`;
  const copy = async (from, to) => {
    const stat = await sys.fs.lstat(from).catch(() => null);
    if (!stat?.file || stat.symlink) return;
    const text = await sys.fs.readFile(from);
    await sys.fs.writeFile(to, report.redact(text.length > 1_000_000 ? text.slice(-1_000_000) : text));
  };
  await sys.fs.mkdir(`${out}/files`, { recursive: true, mode: 0o700 });
  await copy(`${work}/app.log`, `${out}/app.log`);
  let unknown = 0;
  for (const name of await sys.fs.readdir(`${work}/files`).catch(() => [])) {
    if (EVIDENCE_FILES.has(name)) await copy(`${work}/files/${name}`, `${out}/files/${name}`);
    else unknown++;
  }
  if (unknown) ctx.log(`evidence: ${unknown} other file(s) in <work>/files were counted, not copied`);
}

/** Before cleanup: VoiceOver left on after a failure or interrupt gets one bounded reminder and a re-check. */
async function askVoiceOverOff(ctx, call) {
  if (!ctx.ledger.entries.some((e) => e.kind === "voiceover")) return;
  if ((await pgrepState(ctx, "VoiceOver", call)) !== "running") return;
  ctx.sys.out("  VoiceOver 仍在运行：请在测试账户按 ⌘F5 关闭 VoiceOver，然后回到终端按 Enter。");
  await ctx.sys.prompt("  关闭后按 Enter: ", { timeoutMs: VOICEOVER_OFF_MS });
}

function toolEnv(ctx, extra = {}) {
  return { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: ctx.home, USER: ctx.user ?? ctx.sys.userInfo().username, LANG: "en_US.UTF-8", ...extra };
}

/** Same CLI, socket, config and environment for steps and cleanup; only the cancellation differs. */
async function docker(ctx, args, { env = {}, input, timeoutMs, signal = ctx.signal, deadline } = {}) {
  const d = ctx.docker;
  if (!d) return { code: 127, stdout: "", stderr: "docker endpoint was not verified" };
  // Step calls stop at the deadline; cleanup passes its own signal and is exempt.
  let limit = callLimit(ctx, signal, timeoutMs);
  if (!limit) return EXPIRED_CALL;
  const drift = await dockerPinProblem(ctx);
  if (drift) return { code: 1, stdout: "", stderr: drift };
  // Pin checks also consume the cleanup/read-back budget. Recheck just before spawn.
  if (deadline !== undefined) {
    if (signal.aborted) return { code: 130, stdout: "", stderr: "cleanup cancelled", aborted: true };
    limit = Math.min(limit, deadline - ctx.sys.now());
    if (limit <= 0) return { code: 124, stdout: "", stderr: "cleanup deadline reached", timedOut: true };
  }
  // Extra variables only carry container values for `-e NAME`; they never override the pinned ones.
  const extra = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("DOCKER_") && !(key in d.env)));
  // OrbStack dispatches its canonical docker-tools binary by argv[0].
  return ctx.sys.exec(d.cli, [...d.args, ...args], { argv0: "docker", env: { ...extra, ...d.env }, input, timeoutMs: limit, signal });
}

/** Steps use the step signal; the ledger passes the cleanup signal explicitly. */
function helper(ctx, name, args, input, { signal = ctx.signal, timeoutMs = 30000 } = {}) {
  if (!ctx.bin[name]) return Promise.resolve({ code: 127, stdout: "", stderr: `${name} helper was not built` });
  const limit = callLimit(ctx, signal, timeoutMs);
  if (!limit) return Promise.resolve(EXPIRED_CALL);
  // The keychain helper refuses to open a file other than the one pinned at preflight.
  const pin = name === "keychain" && ctx.keychainFile ? { DBDOCK_KEYCHAIN_DEV: String(ctx.keychainFile.dev), DBDOCK_KEYCHAIN_INO: String(ctx.keychainFile.ino) } : {};
  return ctx.sys.exec(ctx.bin[name], args, { env: toolEnv(ctx, pin), input, timeoutMs: limit, signal });
}

/** "none" | "running" | "error"; pgrep exits 1 only when nothing matched. */
async function pgrepState(ctx, name, { signal = ctx.signal, timeoutMs } = {}) {
  if (!name) return "error";
  const limit = callLimit(ctx, signal, timeoutMs);
  if (!limit) return "error";
  const r = await ctx.sys.exec("pgrep", ["-U", String(ctx.uid ?? ctx.sys.userInfo().uid), "-x", name], { env: toolEnv(ctx), signal, timeoutMs: limit });
  return r.code === 0 ? "running" : r.code === 1 ? "none" : "error";
}

const appCheck = (ctx) => pgrepState(ctx, ctx.appName);

const ok = (...evidence) => ({ status: "passed", evidence });
const fail = (...evidence) => ({ status: "failed", evidence });
const notRun = (...evidence) => ({ status: "not-run", evidence });

async function poll(fn, { timeoutMs, intervalMs = 1000, sys, signal }) {
  const deadline = sys.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) return null;
    const value = await fn();
    if (value) return value;
    if (sys.now() >= deadline) return null;
    await sys.sleep(intervalMs, signal);
  }
}

function containerSpec(ctx, spec) {
  const base = `dbdock-native-${ctx.runId}`.toLowerCase();
  const id = () => ctx.containers[spec];
  const redisCmd = ["redis-server", "--save", "", "--appendonly", "no"];
  const specs = {
    pg: {
      image: IMAGES.pg, port: 5432, tmpfs: "/var/lib/postgresql/data", env: { POSTGRES_PASSWORD: ctx.secrets.db }, cmd: [],
      ready: () => docker(ctx, ["exec", id(), "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).then((r) => r.code === 0),
    },
    mysql: {
      image: IMAGES.mysql, port: 3306, tmpfs: "/var/lib/mysql",
      env: { MYSQL_ROOT_PASSWORD: ctx.secrets.db, MYSQL_DATABASE: "dbdock_test" }, cmd: [],
      // The init phase runs without networking, so a TCP query proves the final server is up.
      ready: () => docker(ctx, ["exec", "-e", "MYSQL_PWD", id(), "mysql", "-h127.0.0.1", "-uroot", "-e", "SELECT 1", "dbdock_test"], { env: { MYSQL_PWD: ctx.secrets.db } }).then((r) => r.code === 0),
    },
    mongo: {
      image: IMAGES.mongo, port: 27017, tmpfs: "/data/db", env: {}, cmd: [],
      ready: () => docker(ctx, ["exec", id(), "mongosh", "--quiet", "--eval", "db.runCommand({ping:1}).ok"]).then((r) => r.stdout.trim() === "1"),
    },
    redis: {
      image: IMAGES.redis, port: 6379, env: {}, cmd: [...redisCmd, "--list-max-listpack-size", "1"],
      ready: () => docker(ctx, ["exec", id(), "redis-cli", "ping"]).then((r) => r.stdout.trim() === "PONG"),
    },
    "redis-private": {
      image: IMAGES.redis, port: 6379, env: {}, cmd: redisCmd, network: true, alias: SSH_TARGET, publish: false,
      ready: () => docker(ctx, ["exec", id(), "redis-cli", "ping"]).then((r) => r.stdout.trim() === "PONG"),
    },
    sshd: {
      image: IMAGES.sshd, port: 22, env: { TUNNEL_PASSWORD: ctx.secrets.ssh, TUNNEL_PUBLIC_KEY: ctx.sshPublicKey ?? "" }, cmd: [], joinNetwork: true,
      ready: async () => {
        const key = await docker(ctx, ["exec", id(), "test", "-s", "/etc/ssh/ssh_host_ed25519_key.pub"]);
        if (key.code !== 0 || !ctx.ports.sshd) return false;
        return (await ctx.sys.readBanner(ctx.ports.sshd, 2000)).startsWith("SSH-2.0-");
      },
    },
  };
  return { name: `${base}-${spec}`, publish: true, ...specs[spec] };
}

async function windows(ctx) {
  const r = await helper(ctx, "windows", [String(ctx.appPid)]);
  if (r.code !== 0) return null;
  try {
    const w = JSON.parse(r.stdout);
    return Array.isArray(w.ids) && typeof w.frontmost === "boolean" ? w : null;
  } catch {
    return null;
  }
}

/**
 * One helper call writes and reads back with the changeCount taken around the read. A
 * later write passes this run's last verified count to the same call, which compares it
 * after reading stdin and right before clearing; on a change nothing is written and the
 * ownership mark stays where it was.
 */
async function setClipboard(ctx, text) {
  if (ctx.expired?.()) return notRun("the authorization expired before the clipboard write");
  const args = ctx.clipboardEntry ? ["write", String(ctx.clipboardEntry.count)] : ["write"];
  const r = await helper(ctx, "pasteboard", args, text);
  if (r.code === 0 && r.stdout.trim() === "changed") return fail("the clipboard changed outside this run; left untouched");
  const written = /^written (\d+)$/.exec(r.stdout.trim());
  if (r.code !== 0 || !written) return fail(`clipboard write did not verify (${r.stdout.trim() || r.code}); stopped`);
  const count = Number(written[1]);
  // Registered only after this run's own write is verified, so cleanup never clears someone else's content.
  if (!ctx.clipboardEntry) ctx.clipboardEntry = ctx.ledger.add({ kind: "clipboard", name: "pasteboard", count });
  else ctx.clipboardEntry.count = count;
  return ok("clipboard written and read back by the helper");
}

async function updateSessionPorts(ctx) {
  await writeSession(ctx);
}

/** Re-adds the N3 vault item under a fresh label, so the keychain dialog of this phase shows a new word. */
async function relabelVault(ctx) {
  const kc = ctx.scope.testKeychain;
  const entry = ctx.ledger.entries.find((e) => e.kind === "keychain-item" && e.label === ctx.keychainLabel);
  if (!entry) return fail("the synthetic vault item is not registered");
  const del = await keychainCall(ctx, ["delete", kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel]);
  if (del.stdout.trim() !== "deleted") return fail(`could not replace the vault item (${del.stdout.trim() || del.code})`);
  const gone = await keychainCall(ctx, ["exists", kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel]);
  if (gone.stdout.trim() !== "absent") return fail(`could not replace the vault item (${gone.stdout.trim() || gone.code})`);
  ctx.words.dialog = challengeWord(ctx.sys.random(6));
  ctx.keychainLabel = `DBDock native ${ctx.words.dialog}`;
  entry.label = ctx.keychainLabel;
  const target = [kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel];
  const add = await keychainCall(ctx, ["add", ...target], ctx.vault);
  if (add.stdout.trim() !== "added") return fail(`the vault item was not re-added (${add.stdout.trim() || add.code})`);
  const verify = await keychainCall(ctx, ["verify", ...target], ctx.vault);
  return verify.stdout.trim() === "match" ? ok("vault item re-added under a fresh label") : fail("the re-added vault item did not verify");
}

const HANDLERS = {
  async "build-tests"(ctx) {
    const r = await ctx.sys.exec("cargo", ["test", "--locked", "--offline", "--manifest-path", `${ctx.repoRoot}/src-tauri/Cargo.toml`, "--lib", "--no-run"], {
      env: cargoEnv(ctx, {}), timeoutMs: 30 * 60 * 1000, signal: ctx.signal,
    });
    if (r.code === 0) return ok("test binary built");
    await saveOutput(ctx, "build", `${r.stdout}\n${r.stderr}`);
    return fail(`cargo exited ${r.code}`, "full output in evidence/build.txt");
  },

  async "work-dir"(ctx, { name }) {
    const path = `${ctx.work}/${name}`;
    try {
      await ctx.sys.fs.mkdirExclusive(path);
    } catch (error) {
      return fail(`<work>/${name}: ${error.code ?? error.message}`);
    }
    const entries = await ctx.sys.fs.readdir(path);
    return entries.length === 0 ? ok(`<work>/${name} created empty`) : fail(`<work>/${name} is not empty`);
  },

  async helpers(ctx, { names }) {
    await ctx.sys.fs.mkdir(`${ctx.work}/bin`, { recursive: true, mode: 0o700 });
    for (const name of names) {
      const out = `${ctx.work}/bin/${name}`;
      const build = await ctx.sys.exec("swiftc", [
        "-O", "-module-cache-path", `${ctx.work}/tmp/swift`, `${ctx.repoRoot}/scripts/native/helpers/${name}.swift`, "-o", out,
      ], { env: toolEnv(ctx, { TMPDIR: `${ctx.work}/tmp/` }), timeoutMs: 300000, signal: ctx.signal });
      if (build.code !== 0 || !(await ctx.sys.fs.isExecutable(out))) return fail(`swiftc ${name} exited ${build.code}`);
      ctx.bin[name] = out;
    }
    return ok(`built ${names.join(", ")}`);
  },

  async container(ctx, { spec }) {
    const s = containerSpec(ctx, spec);
    if (s.network && !ctx.network) return fail("the run network does not exist");
    if (ctx.expired()) return notRun("the authorization expired before the container was created");
    // Registered by name before it exists, so an interrupt during `docker run` is still cleaned;
    // removal still requires this run's owner label.
    const entry = ctx.ledger.add({ kind: "container", name: s.name, id: s.name });
    const args = ["run", "-d", "--pull=never", "--name", s.name, "--label", `${RUN_LABEL}=${ctx.runId}`, "--label", `${OWNER_LABEL}=${ctx.nonce}`];
    if (s.publish) args.push("-p", `127.0.0.1::${s.port}`);
    if (s.network) args.push("--network", ctx.network, "--network-alias", s.alias);
    if (s.tmpfs) args.push("--tmpfs", s.tmpfs);
    // Values stay in the CLI environment so they never appear in process arguments.
    for (const key of Object.keys(s.env)) args.push("-e", key);
    args.push(s.image, ...s.cmd);
    const run = await docker(ctx, args, { env: s.env, timeoutMs: 120000 });
    if (run.code !== 0) return fail(`docker run exited ${run.code}`);
    const id = run.stdout.trim().split("\n").pop();
    if (!/^[0-9a-f]{64}$/.test(id)) return fail("docker run did not return a container ID");
    entry.id = id;
    ctx.containers[spec] = id;
    const labels = await docker(ctx, ["inspect", "-f", `{{index .Config.Labels "${OWNER_LABEL}"}}`, id]);
    if (labels.code !== 0 || labels.stdout.trim() !== ctx.nonce) return fail("owner label mismatch after start");
    const port = await docker(ctx, ["port", id]);
    if (port.code !== 0) return fail("could not read port bindings");
    const bindings = port.stdout.split("\n").filter(Boolean);
    if (s.publish) {
      const hosts = bindings.filter((b) => b.startsWith(`${s.port}/tcp`)).map((b) => b.split("->")[1]?.trim() ?? "");
      if (!hosts.length || bindings.some((b) => !(b.split("->")[1] ?? "").trim().startsWith("127.0.0.1:"))) return fail("port bindings are not loopback-only");
      ctx.ports[spec] = Number(hosts[0].split(":")[1]);
      await updateSessionPorts(ctx);
    } else if (bindings.length) {
      return fail("a private container published ports");
    }
    if (s.joinNetwork && (await docker(ctx, ["network", "connect", ctx.network, id])).code !== 0) return fail("could not attach to the run network");
    const ready = await poll(() => s.ready(), { timeoutMs: 120000, sys: ctx.sys, signal: ctx.signal });
    if (!ready) return fail("readiness probe timed out");
    return ok(`${s.name} ready`, s.publish ? `127.0.0.1:${ctx.ports[spec]}` : "no published ports");
  },

  async network(ctx) {
    const name = `dbdock-native-${ctx.runId}`.toLowerCase();
    ctx.ledger.add({ kind: "network", name });
    const r = await docker(ctx, ["network", "create", "--internal", "--label", `${RUN_LABEL}=${ctx.runId}`, "--label", `${OWNER_LABEL}=${ctx.nonce}`, name]);
    if (r.code !== 0) return fail(`docker network create exited ${r.code}`);
    const internal = await docker(ctx, ["network", "inspect", "-f", "{{.Internal}}", name]);
    if (internal.stdout.trim() !== "true") return fail("network is not internal");
    ctx.network = name;
    return ok(`${name} internal`);
  },

  async "pg-readonly"(ctx) {
    const sql = [
      `CREATE ROLE native_ro LOGIN PASSWORD '${ctx.secrets.ro}';`,
      "ALTER ROLE native_ro SET default_transaction_read_only = on;",
      "REVOKE CREATE ON SCHEMA public FROM PUBLIC;",
      "REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC;",
      "GRANT CONNECT ON DATABASE postgres TO native_ro;",
    ].join("\n");
    const id = ctx.containers.pg;
    const create = await docker(ctx, ["exec", "-i", id, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", "-f", "-"], { input: sql });
    if (create.code !== 0) return fail(`psql exited ${create.code}`);
    const query = "SELECT NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)"
      + " AND NOT has_schema_privilege('native_ro', 'public', 'CREATE')"
      + " AND NOT has_database_privilege('native_ro', 'postgres', 'CREATE')"
      + " AND NOT has_database_privilege('native_ro', 'postgres', 'TEMP')"
      + " AND (SELECT setconfig::text LIKE '%default_transaction_read_only=on%' FROM pg_db_role_setting WHERE setrole = oid)"
      + " FROM pg_roles WHERE rolname = 'native_ro'";
    const check = await docker(ctx, ["exec", id, "psql", "-U", "postgres", "-d", "postgres", "-tAc", query]);
    return check.code === 0 && check.stdout.trim() === "t" ? ok("native_ro: read-only by default, no create or temp privileges") : fail("native_ro privileges are wider than read-only");
  },

  async "my-readonly"(ctx) {
    const id = ctx.containers.mysql;
    const env = { MYSQL_PWD: ctx.secrets.db };
    const sql = `CREATE USER 'native_ro'@'%' IDENTIFIED BY '${ctx.secrets.ro}';\nGRANT SELECT ON dbdock_test.* TO 'native_ro'@'%';\n`;
    const create = await docker(ctx, ["exec", "-i", "-e", "MYSQL_PWD", id, "mysql", "-uroot"], { env, input: sql });
    if (create.code !== 0) return fail(`mysql exited ${create.code}`);
    const grants = await docker(ctx, ["exec", "-e", "MYSQL_PWD", id, "mysql", "-uroot", "-N", "-B", "-e", "SHOW GRANTS FOR 'native_ro'@'%'"], { env });
    const lines = grants.stdout.split("\n").filter(Boolean);
    const allowed = ["GRANT USAGE ON *.* TO `native_ro`@`%`", "GRANT SELECT ON `dbdock_test`.* TO `native_ro`@`%`"];
    const exact = grants.code === 0 && lines.length === 2 && allowed.every((g) => lines.includes(g));
    return exact ? ok("native_ro: USAGE and SELECT on dbdock_test only") : fail("native_ro grants are not exactly USAGE + SELECT");
  },

  async "ssh-keygen"(ctx) {
    const dir = `${ctx.work}/ssh`;
    await ctx.sys.fs.mkdirExclusive(dir);
    for (const name of ["id_ed25519", "other_ed25519"]) {
      const r = await ctx.sys.exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "dbdock-native", "-f", `${dir}/${name}`], {
        env: toolEnv(ctx, { HOME: `${ctx.work}/home` }), timeoutMs: 60000, signal: ctx.signal,
      });
      if (r.code !== 0) return fail(`ssh-keygen exited ${r.code}`);
      await ctx.sys.fs.chmod(`${dir}/${name}`, 0o600);
    }
    ctx.sshPublicKey = (await ctx.sys.fs.readFile(`${dir}/id_ed25519.pub`)).trim();
    return ok("test identities created under <work>/ssh");
  },

  async "known-hosts"(ctx) {
    const host = await docker(ctx, ["exec", ctx.containers.sshd, "cat", "/etc/ssh/ssh_host_ed25519_key.pub"]);
    const pinned = host.stdout.trim().split(/\s+/).slice(0, 2);
    const other = (await ctx.sys.fs.readFile(`${ctx.work}/ssh/other_ed25519.pub`)).trim().split(/\s+/).slice(0, 2);
    if (host.code !== 0 || pinned[0] !== "ssh-ed25519" || other[0] !== "ssh-ed25519") return fail("unexpected host key format");
    if (pinned[1] === other[1]) return fail("the mismatch key equals the host key");
    const entry = (key) => `[127.0.0.1]:${ctx.ports.sshd} ${key.join(" ")}\n`;
    const files = { pinned: entry(pinned), mismatch: entry(other), empty: "" };
    for (const [mode, text] of Object.entries(files)) {
      const path = `${ctx.work}/ssh/known_hosts_${mode}`;
      await ctx.sys.fs.writeFileExclusive(path, text);
      // Read back before any test relies on it: plain 0600 file with exactly the intended content.
      const stat = await ctx.sys.fs.lstat(path);
      if (!stat?.file || stat.symlink || stat.mode !== 0o600) return fail(`known_hosts_${mode} is not a plain 0600 file`);
      if ((await ctx.sys.fs.readFile(path)) !== text) return fail(`known_hosts_${mode} did not read back`);
    }
    return ok("pinned, mismatched and empty known_hosts written and read back (0600)");
  },

  async cargo(ctx, { test, env }, step) {
    if (ctx.expired()) return notRun("the authorization expired before the test started");
    const extra = {};
    for (const key of env) Object.assign(extra, cargoVars(ctx, key));
    const timeoutMs = await writeSession(ctx, test);
    if (timeoutMs <= 0 || ctx.expired()) {
      await writeSession(ctx);
      return notRun("the authorization expired before the test started");
    }
    const r = await ctx.sys.exec("cargo", [
      "test", "--locked", "--offline", "--manifest-path", `${ctx.repoRoot}/src-tauri/Cargo.toml`, "--lib", test,
      "--", "--ignored", "--exact", "--test-threads=1",
    ], { env: cargoEnv(ctx, extra), timeoutMs, signal: ctx.signal });
    await writeSession(ctx);
    const output = `${r.stdout}\n${r.stderr}`;
    const summary = output.split("\n").find((l) => l.startsWith("test result:")) ?? "no test result line";
    if (r.code === 0 && cargoPassed(output, test)) return ok(summary);
    await saveOutput(ctx, step?.id ?? "cargo", output);
    return fail(r.timedOut ? "timed out" : `exit ${r.code}`, summary, `full output in evidence/${step?.id ?? "cargo"}.txt`);
  },

  async "dir-empty"(ctx, { name }) {
    const entries = await ctx.sys.fs.readdir(`${ctx.work}/${name}`);
    return entries.length ? fail(`<work>/${name} contains ${entries.length} entries`) : ok(`<work>/${name} is empty`);
  },

  /** Names written by the app under test are never reported, only counted. */
  async residue(ctx, { dirs }) {
    const counts = [];
    for (const name of dirs) counts.push([name, (await ctx.sys.fs.readdir(`${ctx.work}/${name}`)).length]);
    const total = counts.reduce((n, [, c]) => n + c, 0);
    return total ? fail(`residue: ${counts.map(([name, c]) => `<work>/${name} ${c} entries`).join(", ")}`) : ok(`${dirs.join(", ")} empty`);
  },

  async "sqlite-seed"(ctx) {
    const dir = `${ctx.work}/data`;
    await ctx.sys.fs.mkdirExclusive(dir);
    ctx.sqliteFile = `${dir}/native.sqlite`;
    const count = await ctx.sys.sqliteSeed(ctx.sqliteFile, sqliteSeedStatements());
    return count === 1200 ? ok("native_items has 1200 rows") : fail(`unexpected row count ${count}`);
  },

  async "file-seed"(ctx, { name }) {
    const path = `${ctx.work}/files/${name}`;
    await ctx.sys.fs.writeFileExclusive(path, ctx.expected.seed[name]);
    return (await ctx.sys.fs.readFile(path)) === ctx.expected.seed[name] ? ok(`${name} seeded`) : fail(`${name} did not read back`);
  },

  async "clipboard-set"(ctx, { value }) {
    return setClipboard(ctx, ctx.expected.clipboard[value]);
  },

  async "pg-listener"(ctx) {
    const listener = await ctx.sys.fakePostgres(`native fixture refuses ${ctx.words.challenge}`);
    ctx.ledger.add({ kind: "listener", name: `127.0.0.1:${listener.port}`, close: listener.close });
    ctx.listeners.pg = listener;
    ctx.listenerMarks.pg = { accepts: 0, passwords: 0 };
    return listener.stats().accepts === 0 ? ok(`127.0.0.1:${listener.port}`) : fail("listener saw an unexpected connection");
  },

  async "closing-listener"(ctx) {
    const listener = await ctx.sys.closingListener();
    ctx.ledger.add({ kind: "listener", name: `127.0.0.1:${listener.port}`, close: listener.close });
    ctx.listeners.down = listener;
    ctx.listenerMarks.down = { accepts: 0, passwords: 0 };
    return ok(`127.0.0.1:${listener.port}`);
  },

  async "keychain-seed"(ctx, { vault, trustApp }) {
    const ids = syntheticConnections({ runId: ctx.runId, words: ctx.words });
    const entries = vault === "n3" ? { [ids["pg-listener"].id]: ctx.secrets.n3 } : { [ids.redis.id]: null, [ids.down.id]: null };
    ctx.vault = syntheticVault(entries);
    ctx.keychainLabel = `DBDock native ${ctx.runId}`;
    const target = [ctx.scope.testKeychain, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel];
    const guard = await keychainGuard(ctx);
    if (guard.length) return fail("keychain not touched:", ...guard);
    ctx.ledger.add({ kind: "keychain-item", keychain: target[0], service: target[1], account: target[2], label: target[3] });
    const add = await keychainCall(ctx, ["add", ...target, ...(trustApp ? [ctx.scope.app] : [])], ctx.vault);
    if (add.code !== 0 || add.stdout.trim() !== "added") return fail(`keychain helper: ${add.stdout.trim() || add.code}`);
    const verify = await keychainCall(ctx, ["verify", ...target], ctx.vault);
    return verify.stdout.trim() === "match" ? ok("synthetic vault item in the test keychain") : fail(`verify: ${verify.stdout.trim() || verify.code}`);
  },

  /** Identity and list first; the content queries run only while both still hold. */
  async "keychain-check"(ctx, { items }) {
    const kc = ctx.scope.testKeychain;
    const guard = await keychainGuard(ctx);
    if (guard.length) return fail("keychain not queried:", ...guard);
    const verify = await keychainCall(ctx, ["verify", kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel], ctx.vault);
    if (verify.stdout.trim() !== "match") return fail(`vault ${verify.stdout.trim() || "error"}`);
    const count = await guardedQuery(ctx, () => keychainItemCount(ctx, kc));
    const ai = count === items ? (await guardedQuery(ctx, () => lookupService(ctx, AI_KEYRING_SERVICE, kc))) ?? "unverified" : "not queried";
    const evidence = ["vault match", "keychain identity and search list unchanged", `items ${count ?? "unverified"}`, `ai item ${ai}`];
    return count === items && ai === "absent" ? ok(...evidence) : fail(...evidence);
  },

  /** Records GET and PEXPIRETIME so later phases can prove the key was not changed. */
  async "redis-seed"(ctx) {
    const key = `native:vo:${ctx.words.key}`;
    const cli = (...args) => docker(ctx, ["exec", ctx.containers.redis, "redis-cli", ...args]);
    const set = await cli("SET", key, `synthetic value ${ctx.words.value}`, "PX", "3600000");
    const baseline = await redisState(ctx);
    if (set.stdout.trim() !== "OK" || !baseline || !(baseline.expireAt > 0)) return fail("redis seed failed");
    ctx.redisBaseline = baseline;
    return ok(`${key} with an absolute expiry recorded`);
  },

  /** Registers only the directory this run created; nothing is registered if another process got there first. */
  async "app-data"(ctx, { connections }) {
    const { sys } = ctx;
    for (const rel of [...APP_STATE_PATHS, ...LEGACY_STATE_PATHS]) {
      if (await sys.fs.lstat(`${ctx.home}/${rel}`)) return fail(`app state appeared before launch: ~/${rel}`);
    }
    const all = syntheticConnections({
      runId: ctx.runId, words: ctx.words, sqliteFile: ctx.sqliteFile ?? "",
      listenerPort: ctx.listeners.pg?.port ?? 0, redisPort: ctx.ports.redis ?? 0, downPort: ctx.listeners.down?.port ?? 0,
    });
    const list = connections.map((key) => all[key]);
    if (list.some((c) => c.kind !== "sqlite" && !c.port)) return fail("a synthetic endpoint is missing");
    ctx.connections = list;
    const dir = `${ctx.home}/${APP_STATE_PATHS[0]}`;
    // The parent chain (~/Library/Application Support) is checked before anything is created in it.
    if (await chainProblem(sys, parentOf(dir), ctx.uid, ctx.home)) return fail("a parent of the app data directory is not a plain directory owned by the account; nothing created");
    try {
      await sys.fs.mkdirExclusive(dir);
    } catch (error) {
      return fail(`could not create the app data directory exclusively (${error.code ?? error.message}); nothing registered`);
    }
    const stat = await sys.fs.lstat(dir);
    if (!stat?.dir || stat.symlink || stat.uid !== ctx.uid) return fail("the app data directory changed right after creation; nothing registered");
    const entry = ctx.ledger.add({ kind: "app-state", path: dir, marker: true, dev: stat.dev, ino: stat.ino });
    // Each write first re-checks the parents and that the directory is still the one created above.
    for (const [name, text] of [[RUN_MARKER, `run=${ctx.runId}\n`], ["connections.json", JSON.stringify(list, null, 2)]]) {
      const drift = await appStateDrift(ctx, entry);
      if (drift) {
        entry.drifted = true;
        return fail(`the app data directory ${drift}; ${name} not written and the directory is kept`);
      }
      await sys.fs.writeFileExclusive(`${dir}/${name}`, text);
    }
    const back = JSON.parse(await sys.fs.readFile(`${dir}/connections.json`));
    return isDeepStrictEqual(back, list) ? ok(`${list.length} synthetic connection(s)`) : fail("connections.json did not read back");
  },

  async "launch-app"(ctx, { record = "main" } = {}) {
    const { sys } = ctx;
    if (ctx.expired()) return fail("refused to launch:", "the authorization expired");
    if (ctx.appPid && (await sys.isAlive(ctx.appPid))) return fail("the previous instance is still running");
    const instances = await appCheck(ctx);
    if (instances !== "none") return fail(`instance check before launch: ${instances}`);
    if (ctx.ledger.closing) return notRun("cleanup already started");
    const refused = await launchRefusals(ctx);
    if (refused.length) return ctx.signal.aborted ? notRun("interrupted during the launch checks") : fail("refused to launch:", ...refused);
    const after = sys.now() - 1000;
    if (!ctx.appStateRegistered) {
      // Paths the app creates itself: absent now, so whatever appears after this launch is this run's.
      const created = APP_STATE_PATHS.slice(1);
      for (const rel of created) if (await sys.fs.lstat(`${ctx.home}/${rel}`)) return fail(`app state appeared before launch: ~/${rel}`);
      for (const rel of created) ctx.ledger.add({ kind: "app-state", path: `${ctx.home}/${rel}`, uid: ctx.uid, after });
      ctx.appStateRegistered = true;
    } else {
      // Still absent (checked above): only this launch can create them from here on.
      for (const e of ctx.ledger.entries) if (e.kind === "app-state" && !e.marker && !e.identity) e.after = after;
    }
    // Nothing is spawned after an interrupt or the deadline that arrived during the checks above.
    if (ctx.signal.aborted) return notRun("interrupted before the launch");
    if (ctx.expired()) return notRun("the authorization expired before the launch");
    const exe = ctx.appExecutable;
    const pid = await sys.spawnApp(exe, { env: toolEnv(ctx, { TMPDIR: `${ctx.work}/tmp/` }), logPath: `${ctx.work}/app.log`, signal: ctx.signal });
    if (!pid) return notRun("interrupted before the launch");
    try {
      ctx.ledger.add({ kind: "process", pid, exe });
    } catch (error) {
      await sys.kill(pid, "SIGKILL");
      throw error;
    }
    ctx.appPid = pid;
    const seen = await poll(async () => {
      const w = await windows(ctx);
      return w && w.windows === 1 ? w : null;
    }, { timeoutMs: 20000, sys, signal: ctx.signal });
    if (!seen) return fail(`expected exactly 1 window for pid ${pid}`);
    // A second sample guards against windows restored late.
    await sys.sleep(2000, ctx.signal);
    const again = await windows(ctx);
    if (again?.windows !== 1 || again.ids[0] !== seen.ids[0]) return fail(`window set changed after launch (${again?.windows ?? "?"} windows)`);
    ctx.windowRefs = { [record]: seen.ids[0] };
    return ok(`pid ${pid}`, "windows=1");
  },

  "keychain-relabel": (ctx) => relabelVault(ctx),

  async "register-voiceover"(ctx) {
    ctx.ledger.add({ kind: "voiceover", name: "VoiceOver" });
    return ok("VoiceOver state is checked at cleanup");
  },

  async manual(ctx, action, step) {
    const { sys } = ctx;
    for (const before of action.before ?? []) {
      const r = await HANDLERS[before.type](ctx, before);
      if (r.status !== "passed") return r;
    }
    // Every wait for the operator ends at the grant deadline at the latest.
    const ask = async (q) => {
      const left = Math.min(PROMPT_TIMEOUT_MS, ctx.remaining?.() ?? PROMPT_TIMEOUT_MS);
      if (ctx.expired() || left <= 0) return null;
      return sys.prompt(q, { signal: ctx.signal, timeoutMs: left });
    };
    const evidence = [];
    let witnessed = false;
    for (const [index, phase] of action.phases.entries()) {
      if (ctx.expired()) return notRun(...evidence, "the authorization expired before this phase");
      for (const before of phase.before ?? []) {
        const r = await HANDLERS[before.type](ctx, before);
        if (r.status !== "passed") return { ...r, evidence: [...evidence, ...r.evidence] };
      }
      const listener = phase.listener === true ? "pg" : phase.listener;
      if (listener) {
        // Silent baseline: a connection left over from the previous phase must not count here.
        await sys.sleep(SETTLE_MS, ctx.signal);
        const s = ctx.listeners[listener]?.stats();
        const mark = ctx.listenerMarks[listener];
        if (!s || !mark) return fail(...evidence, `listener ${listener} missing`);
        if (s.accepts !== mark.accepts) return fail(...evidence, `listener ${listener}: ${s.accepts - mark.accepts} late connection(s) before this phase`);
        if (phaseTokens(phase).some((t) => t.accept === "challenge")) {
          ctx.words.challenge = challengeWord(sys.random(6));
          ctx.listeners[listener].setMessage(`native fixture refuses ${ctx.words.challenge}`);
        }
      }
      sys.out("");
      sys.out(`  ${step.id}${action.phases.length > 1 ? ` (${index + 1}/${action.phases.length})` : ""} — ${step.title}`);
      phase.instructions.forEach((line, i) => sys.out(`    ${i + 1}. ${line}`));
      if (phase.show === "files-dir") sys.out(`    目录: ${ctx.work}/files`);
      if (phase.show === "redis-key") sys.out(`    键: native:vo:${ctx.words.key}`);
      if (phase.show === "staged-values") {
        sys.out(`    修改值: ${ctx.expected.staged.edit}`);
        sys.out(`    新增值: ${ctx.expected.staged.insert}`);
      }
      const start = await ask(phase.sample ? "  准备好后按 Enter 开始计时（输入 s 标记未执行）: " : "  完成后按 Enter（输入 s 标记未执行，f 标记失败）: ");
      if (start === null) return notRun(...evidence, "no answer (deadline, end of input or interrupt)");
      const choice = start.trim().toLowerCase();
      if (choice === "s") return notRun(...evidence, "operator did not perform the step");
      if (choice === "f") return fail(...evidence, "operator reported failure");
      const results = [];
      if (phase.sample) {
        await sys.sleep(phase.sample.afterMs, ctx.signal);
        if (ctx.signal.aborted) return notRun(...evidence, "interrupted");
        if (ctx.expired()) return notRun(...evidence, "the authorization expired before the sample");
        const w = await windows(ctx);
        for (const check of phase.sample.live) results.push(await LIVE[check.type](ctx, check, w));
        sys.out("\x07  采样完成，可以回到终端。");
      }
      if (phase.listener) await sys.sleep(SETTLE_MS, ctx.signal);
      for (const token of phaseTokens(phase)) {
        witnessed = true;
        const answer = await ask(`  ${token.q}: `);
        if (answer === null) return notRun(...evidence, "no answer (deadline, end of input or interrupt)");
        const want = tokenFor(ctx, token.accept);
        const same = Boolean(want) && answer.trim().toLowerCase() === want.toLowerCase();
        results.push({ pass: same, note: `token ${token.accept.replace(/^word:/, "")} ${same ? "matches" : "does not match"}` });
      }
      for (const [i, question] of (phase.questions ?? []).entries()) {
        witnessed = true;
        sys.out(`  ${question.q}：`);
        question.options.forEach((option, k) => sys.out(`    ${k + 1}) ${option}`));
        const answer = await ask("  输入选项编号: ");
        if (answer === null) return notRun(...evidence, "no answer (deadline, end of input or interrupt)");
        const n = /^\s*(\d+)\s*$/.exec(answer)?.[1];
        results.push({ pass: Number(n) === question.expect, note: `question ${i + 1}: ${Number(n) === question.expect ? "expected option" : "unexpected answer"}` });
      }
      if (ctx.expired()) return notRun(...evidence, "the authorization expired before the checks");
      for (const check of phase.checks ?? []) results.push(await CHECKS[check.type](ctx, check, listener));
      if (listener) markListener(ctx, listener);
      evidence.push(...results.filter((r) => !r.skip || r.note).map((r) => `${r.skip ? "--" : r.pass ? "ok" : "NOT OK"} ${r.note}`));
      if (results.some((r) => !r.skip && !r.pass)) return fail(...evidence);
    }
    if (witnessed) evidence.push("manual-witness");
    return ok(...evidence);
  },
};

const phaseTokens = (phase) => [phase.token, ...(phase.tokens ?? [])].filter(Boolean);

function tokenFor(ctx, accept) {
  if (accept === "challenge") return ctx.words.challenge;
  if (accept === "dialog") return ctx.words.dialog ?? null;
  if (accept.startsWith("word:")) return ctx.words[accept.slice(5)];
  return null;
}

function markListener(ctx, name) {
  const s = ctx.listeners[name]?.stats();
  if (s) ctx.listenerMarks[name] = { accepts: s.accepts, passwords: s.passwords.length };
}

/** Evaluated from one windows sample taken while the operator is still in the app. */
const LIVE = {
  frontmost: (ctx, _c, w) => ({ pass: w?.frontmost === true, note: `frontmost=${w?.frontmost ?? "unknown"}` }),
  "window-set"(ctx, { refs }, w) {
    const want = refs.map((r) => ctx.windowRefs[r]);
    const pass = Boolean(w) && want.every((id) => id !== undefined) && isDeepStrictEqual([...w.ids].sort(), [...want].sort());
    return { pass, note: `window ids ${pass ? "=" : "!="} {${refs.join(", ")}} (${w?.ids.length ?? "?"} windows)` };
  },
  "new-window"(ctx, { base, record }, w) {
    const known = base.map((r) => ctx.windowRefs[r]);
    const added = w ? w.ids.filter((id) => !known.includes(id)) : [];
    const pass = Boolean(w) && known.every((id) => w.ids.includes(id)) && added.length === 1;
    if (pass) ctx.windowRefs[record] = added[0];
    return { pass, note: `new windows ${added.length} (expected 1, recorded as ${record})` };
  },
  "front-window"(ctx, { ref }, w) {
    const pass = Boolean(w) && ctx.windowRefs[ref] !== undefined && w.ids[0] === ctx.windowRefs[ref];
    return { pass, note: `front window ${pass ? "is" : "is not"} ${ref}` };
  },
  async voiceover(ctx, { tokens }, w) {
    if (ctx.scope.voiceOverCapture !== true) return { skip: true, note: "VoiceOver capture not authorized; manual witness only" };
    if (w?.frontmost !== true) return { pass: false, note: "DBDock was not frontmost; capture refused" };
    if (ctx.expired() || ctx.signal.aborted) return { pass: false, note: "the authorization expired or the run was interrupted; capture refused" };
    const r = await ctx.sys.exec("osascript", ["-e", 'tell application "VoiceOver" to content of last phrase'], { env: toolEnv(ctx), timeoutMs: 10000, signal: ctx.signal });
    if (r.code !== 0) return { pass: false, note: "VoiceOver capture failed" };
    const text = r.stdout.toLowerCase();
    // Only a digest is kept: the same last phrase as the previous capture is stale, not evidence.
    const seen = digest(text);
    const fresh = seen !== ctx.lastPhraseDigest;
    ctx.lastPhraseDigest = seen;
    const want = tokens.map((t) => (t.startsWith("word:") ? ctx.words[t.slice(5)] : t).toLowerCase());
    const contains = want.every((t) => text.includes(t));
    return { pass: fresh && contains, note: `captured phrase ${fresh ? "is new" : "repeats the previous capture"} and ${contains ? "contains" : "lacks"} ${tokens.length} expected keyword(s)` };
  },
};

const readJson = async (ctx, file) => {
  const text = await ctx.sys.fs.readFile(`${ctx.work}/files/${file}`).catch(() => null);
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
};

const CHECKS = {
  /** Count, content, count in one helper call; only a stable match moves this run's ownership mark. */
  async clipboard(ctx, { expected }) {
    const want = ctx.expected.clipboard[expected];
    if (!ctx.clipboardEntry) return { pass: false, note: "this run has not written the clipboard" };
    if (ctx.expired()) return { pass: false, note: "the authorization expired; clipboard not read" };
    const r = await helper(ctx, "pasteboard", ["expect"], want);
    const out = r.stdout.trim();
    const match = /^match (\d+)$/.exec(out);
    if (r.code === 0 && match) {
      ctx.clipboardEntry.count = Number(match[1]);
      return { pass: true, note: `clipboard = ${expected} (${want.length} chars)` };
    }
    return { pass: false, note: out === "changed" ? "clipboard changed while it was read" : `clipboard != ${expected}` };
  },
  async "redis-unchanged"(ctx) {
    const now = await redisState(ctx);
    const pass = Boolean(now) && isDeepStrictEqual(now, ctx.redisBaseline);
    return { pass, note: pass ? "key value and absolute expiry unchanged" : "key value or expiry changed (or could not be read)" };
  },
  /** Only the expected names may appear in evidence; anything else is counted. */
  async files(ctx, { names }) {
    const got = await ctx.sys.fs.readdir(`${ctx.work}/files`);
    const want = new Set(names);
    const present = got.filter((n) => want.has(n)).length;
    const other = got.length - present;
    const pass = present === want.size && other === 0;
    return { pass, note: `files: ${present}/${want.size} expected present, ${other} other` };
  },
  async "file-json"(ctx, { file, expected }) {
    const pass = isDeepStrictEqual(await readJson(ctx, file), ctx.expected.json[expected]);
    return { pass, note: `${file} ${pass ? "matches" : "differs from"} ${expected}` };
  },
  async "file-unchanged"(ctx, { file }) {
    const text = await ctx.sys.fs.readFile(`${ctx.work}/files/${file}`).catch(() => null);
    const pass = text === ctx.expected.seed[file];
    return { pass, note: `${file} ${pass ? "unchanged" : "changed or missing"}` };
  },
  /** Byte-for-byte against the CSV the product serializer writes; only sizes reach the evidence. */
  async "file-csv"(ctx, { file, expected }) {
    const want = ctx.expected.csv?.[expected];
    const text = await ctx.sys.fs.readFile(`${ctx.work}/files/${file}`).catch(() => null);
    if (typeof want !== "string" || !want) return { pass: false, note: `no expected CSV ${expected}` };
    if (text === null) return { pass: false, note: `${file} missing or unreadable` };
    const pass = text === want;
    const lines = (s) => s.split("\r\n").length - 1;
    return { pass, note: `${file} ${pass ? "matches" : "differs from"} ${expected} (${lines(text)}/${lines(want)} CRLF lines, ${text.length}/${want.length} chars)` };
  },
  /** Staged grid edits must not reach the database: every stored row still equals the seed. */
  async "sqlite-unchanged"(ctx) {
    if (!ctx.sqliteFile) return { pass: false, note: "no synthetic SQLite file in this run" };
    const rows = await ctx.sys.sqliteRows(ctx.sqliteFile).catch(() => null);
    const pass = Array.isArray(rows) && isDeepStrictEqual(rows, syntheticRows());
    return { pass, note: `stored native_items ${pass ? "equal the seed" : Array.isArray(rows) ? `differ from the seed (${rows.length} rows)` : "could not be read"}` };
  },
  async "filtered-export"(ctx, { file }) {
    const value = await readJson(ctx, file);
    const want = ctx.expected.filtered;
    const rows = Array.isArray(value?.rows) ? [...value.rows].sort((a, b) => a[0] - b[0]) : [];
    const pass = isDeepStrictEqual(value?.columns, want.columns) && isDeepStrictEqual(rows, want.rows);
    return { pass, note: `${file}: ${rows.length}/${want.rows.length} rows${pass ? ", all columns equal" : " (mismatch)"}` };
  },
  async "connections-unchanged"(ctx) {
    const text = await ctx.sys.fs.readFile(`${ctx.home}/${APP_STATE_PATHS[0]}/connections.json`).catch(() => "null");
    let value = null;
    try {
      value = JSON.parse(text);
    } catch {
      value = null;
    }
    const pass = isDeepStrictEqual(value, ctx.connections);
    return { pass, note: pass ? "connections.json unchanged" : "connections.json changed" };
  },
  /** Counts only this phase: from the previous phase's end mark, after a settle window. */
  async listener(ctx, { accepts, password }, name) {
    const listener = ctx.listeners[name];
    if (!listener) return { pass: false, note: `listener ${name} missing` };
    const s = listener.stats();
    const mark = ctx.listenerMarks[name] ?? { accepts: 0, passwords: 0 };
    const delta = s.accepts - mark.accepts;
    const received = s.passwords.slice(mark.passwords);
    let pass = accepts === 0 ? delta === 0 : delta >= 1;
    let note = `phase accepts=${delta}`;
    if (password) {
      const all = received.length > 0 && received.every((p) => p === ctx.secrets.n3);
      pass &&= all;
      note += `, passwords ${all ? "all match" : "missing or different"} (${received.length})`;
    }
    return { pass, note };
  },
  async exited(ctx, { withinMs }) {
    const gone = await poll(async () => !(await ctx.sys.isAlive(ctx.appPid)), { timeoutMs: withinMs, intervalMs: 250, sys: ctx.sys, signal: ctx.signal });
    const others = gone ? await appCheck(ctx) : "unchecked";
    const pass = Boolean(gone) && others === "none";
    // With every instance stopped, what the app created is pinned for the next launch and cleanup.
    if (pass) await pinAppState(ctx);
    return { pass, note: `pid ${gone ? "exited" : "still running"}, other instances: ${others}` };
  },
  async "voiceover-state"(ctx, { running }) {
    const state = await pgrepState(ctx, "VoiceOver");
    return { pass: state === (running ? "running" : "none"), note: `VoiceOver ${state}` };
  },
};

/** GET and PEXPIRETIME of the seeded key, or null when either cannot be read. */
async function redisState(ctx) {
  const key = `native:vo:${ctx.words.key}`;
  const cli = (...args) => docker(ctx, ["exec", ctx.containers.redis, "redis-cli", "--no-raw", ...args]);
  const value = await cli("GET", key);
  const expiry = await cli("PEXPIRETIME", key);
  const expireAt = Number(/-?\d+/.exec(expiry.stdout)?.[0]);
  if (value.code !== 0 || expiry.code !== 0 || !Number.isFinite(expireAt)) return null;
  return { value: value.stdout.trim(), expireAt };
}

async function saveOutput(ctx, name, text) {
  await ctx.sys.fs.mkdir(`${ctx.runDir}/evidence`, { recursive: true, mode: 0o700 });
  await ctx.sys.fs.writeFile(`${ctx.runDir}/evidence/${name}.txt`, ctx.report.redact(text));
}

function cargoVars(ctx, key) {
  const { ports, secrets, work } = ctx;
  const [name, mode] = key.split(":");
  const vars = {
    "pg-url": { DBDOCK_TEST_POSTGRES_URL: `postgres://postgres:${secrets.db}@127.0.0.1:${ports.pg}/postgres` },
    "pg-ro-url": { DBDOCK_TEST_POSTGRES_URL: `postgres://native_ro:${secrets.ro}@127.0.0.1:${ports.pg}/postgres` },
    "my-url": { DBDOCK_TEST_MYSQL_URL: `mysql://root:${secrets.db}@127.0.0.1:${ports.mysql}/dbdock_test` },
    // Native tests build URLs, ports and paths from the session file; only passwords come from here.
    "admin-pw": { DBDOCK_NATIVE_ADMIN_PASSWORD: secrets.db },
    "db-ro": { DBDOCK_NATIVE_DB_PASSWORD: secrets.ro },
    "mongo-port": { DBDOCK_IT: "1", DBDOCK_IT_MONGO_PORT: String(ports.mongo) },
    "redis-addr": { DBDOCK_TEST_REDIS_ADDR: `127.0.0.1:${ports.redis}` },
    ssh: { DBDOCK_IT_KEY: `${work}/ssh/id_ed25519`, DBDOCK_NATIVE_SSH_PASSWORD: secrets.ssh },
    "known-hosts": { DBDOCK_IT_KNOWN_HOSTS: `${work}/ssh/known_hosts_${mode}` },
    tmpdir: {},
  };
  if (!vars[name]) throw new Error(`unknown cargo env ${key}`);
  return vars[name];
}

/** Allowlisted environment: no agent socket, no inherited DBDOCK_* and a HOME inside the run. */
function cargoEnv(ctx, extra) {
  const env = ctx.sys.env;
  const realHome = env.HOME;
  const out = {
    PATH: env.PATH,
    HOME: `${ctx.work}/home`,
    CARGO_HOME: env.CARGO_HOME ?? `${realHome}/.cargo`,
    RUSTUP_HOME: env.RUSTUP_HOME ?? `${realHome}/.rustup`,
    TMPDIR: `${ctx.work}/tmp/`,
    LANG: "en_US.UTF-8",
    DBDOCK_NATIVE_SESSION: `${ctx.item.id}:${ctx.secrets.session}`,
    DBDOCK_NATIVE_RUN_DIR: ctx.runDir,
    ...extra,
  };
  if (env.RUSTUP_TOOLCHAIN) out.RUSTUP_TOOLCHAIN = env.RUSTUP_TOOLCHAIN;
  return out;
}

export const _internal = { HANDLERS, CHECKS, LIVE, askVoiceOverOff, cargoEnv, cargoVars, containerSpec, claimToken, docker, preflight, preflightDocker, preserveEvidence, readSshdContext, tokenFor };
