// Executes one authorized item. Every system call goes through the injected `sys`.
//
// Order matters and is tested: ambient checks → authorization file → commit →
// typed phrase (with deadline) → re-check commit and tree → atomic claims → identity →
// remote Docker refusal → account lock → staged desktop probes → steps (grant expiry
// checked before each) → cleanup → report.
import { isDeepStrictEqual } from "node:util";
import {
  AI_KEYRING_SERVICE, APP_STATE_PATHS, CLAIMS_DIR, IMAGES, KEYRING_SERVICE, LEGACY_STATE_PATHS, LOCK_FILE, OWNER_CLAIMS_DIR,
  RUN_MARKER, SESSION_FILE, TEST_ACCOUNT_MARKER, VAULT_ACCOUNT,
} from "./items.mjs";
import {
  GRANT_ENV, accountRefusals, ambientRefusals, appRefusals, authorizationRecord, checkAuthorization, confirmPhrase, digest,
  dockerEndpointRefusals, dockerEnvRefusals, dockerRefusals, identityRefusals, keychainContentRefusals, keychainListRefusals,
} from "./guard.mjs";
import { imageFor } from "./plan.mjs";
import { cargoPassed, createReport, renderSummary, verdict } from "./report.mjs";
import { createRedactor } from "./redact.mjs";
import { OWNER_LABEL, RUN_LABEL, createLedger, isClean } from "./resources.mjs";
import { challengeWord, expectedOutputs, filterThreshold, sqliteSeedStatements, syntheticConnections, syntheticVault } from "./fixtures.mjs";

const SSH_TARGET = "native-redis";
export const PHRASE_TIMEOUT_MS = 120000;
export const PROMPT_TIMEOUT_MS = 10 * 60 * 1000;
export const LOOP_GRACE_MS = 60000;
export const CLEANUP_CALL_MS = 60000;
export const CLEANUP_BUDGET_MS = 5 * 60 * 1000;
export const SETTLE_MS = 5000;
export const CARGO_TIMEOUT_MS = 20 * 60 * 1000;
export const VOICEOVER_OFF_MS = 120000;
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

  // From here the token is spent, whatever happens next.
  const claim = await claimToken(sys, repoRoot, authorizationPath, item, auth.tokenDigest);
  if (claim) return refuse([claim]);

  const runId = `${new Date(sys.now()).toISOString().replace(/[-:]/g, "").replace(/\..+/, "")}-${sys.random(3)}`;
  const runDir = `${repoRoot}/native/${item.id}/${runId}`;
  const work = `${runDir}/work`;
  try {
    await sys.fs.mkdir(`${repoRoot}/native/${item.id}`, { recursive: true, mode: 0o700 });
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
    secrets: [record.token, ...Object.values(secrets)], home: sys.env.HOME, user: sys.userInfo().username,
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
  const ctx = {
    item, sys, scope: record.scope, home: sys.env.HOME, runId, nonce, words, runDir, work, secrets, log, report, repoRoot,
    head: head.sha, grantExpires: Date.parse(record.expiresAt), probe: {}, ports: {}, containers: {}, listeners: {}, listenerMarks: {},
    windowRefs: {}, bin: {}, signal: controller.signal, cleanupSignal: cleanupController.signal, filterK: filterThreshold(sys.random(2)),
  };
  ctx.expired = () => sys.now() >= ctx.grantExpires;
  ctx.expected = expectedOutputs({ nonce, filterK: ctx.filterK });
  const cleanupCall = { signal: ctx.cleanupSignal, timeoutMs: CLEANUP_CALL_MS };
  const ledger = createLedger({
    sys, runId, nonce, runDir, home: ctx.home, log,
    ops: {
      docker: (args) => docker(ctx, args, cleanupCall),
      keychain: (args) => helper(ctx, "keychain", args, undefined, cleanupCall),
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
    sys.sleep(CLEANUP_BUDGET_MS, budget.signal).then(() => {
      if (budget.signal.aborted) return;
      log(`cleanup exceeded ${CLEANUP_BUDGET_MS / 1000} s; remaining removals are reported as errors`);
      cleanupController.abort();
    });
    const cleanup = await ledger.cleanup({ hold });
    budget.abort();
    report.record("cleanup", cleanup.every((c) => isClean(c.status)) ? "passed" : "failed", cleanup.map((c) => `${c.kind} ${c.name}: ${c.status}`));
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

  let status;
  try {
    await sys.fs.mkdirExclusive(work);
    ledger.add({ kind: "dir", path: work });
    await sys.fs.writeFileExclusive(`${runDir}/${RUN_MARKER}`, `item=${item.id}\ngrant=${auth.tokenDigest}\nrun=${runId}\n`);
    await sys.fs.writeFileExclusive(`${runDir}/authorization.json`, JSON.stringify({
      ...authorizationRecord(record, item), tokenDigest: auth.tokenDigest, runId,
    }, null, 2));

    const isolation = await preflight(ctx);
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
        report.record(step.id, result.status, result.evidence ?? []);
        const recorded = report.get(step.id);
        log(`   -> ${recorded.status}${recorded.evidence.length ? `: ${recorded.evidence.join("; ")}` : ""}`);
        if (recorded.status !== "passed") stopAt = step.id;
      }
    }
  } catch (error) {
    interrupted ??= `error: ${error.message}`;
    log(`run aborted: ${error.message}`);
  } finally {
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
 * Three exclusive creates, the owner-side one first: it lives in the account's HOME, so a
 * token copied into another grant file or used from another checkout hits the same file.
 * Any of them existing means "used".
 */
async function claimToken(sys, repoRoot, authorizationPath, item, tokenDigest) {
  const body = `item=${item.id}\nclaimedAt=${new Date(sys.now()).toISOString()}\n`;
  const home = sys.env.HOME;
  if (!home || !home.startsWith("/")) return "HOME is not set; the owner-side claim cannot be recorded";
  const ownerDir = `${home}/${OWNER_CLAIMS_DIR}`;
  try {
    await sys.fs.mkdir(ownerDir, { recursive: true, mode: 0o700 });
    const stat = await sys.fs.lstat(ownerDir);
    if (!stat?.dir || stat.symlink || (await sys.fs.realpath(ownerDir)) !== ownerDir) return "the owner-side claims directory is not a plain directory";
    await sys.fs.writeFileExclusive(`${ownerDir}/${tokenDigest}`, body);
  } catch (error) {
    return error.code === "EEXIST" ? "this authorization token was already used" : `cannot record the owner-side claim: ${error.code ?? error.message}`;
  }
  try {
    await sys.fs.mkdir(`${repoRoot}/${CLAIMS_DIR}`, { recursive: true, mode: 0o700 });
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
    const id = await identity(ctx);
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

async function identity(ctx) {
  const { sys } = ctx;
  const info = sys.userInfo();
  const owner = await sys.exec("stat", ["-f", "%Su", "/dev/console"], { signal: ctx.signal });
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
  try {
    await sys.fs.writeFileExclusive(lockPath, content);
  } catch {
    return [`another native run holds this account (~/${LOCK_FILE}); remove it only after confirming no run is active`];
  }
  ctx.ledger.add({ kind: "lock", path: lockPath, content });
  const probe = Object.assign(ctx.probe, { lockAcquired: true });
  const stages = [
    [probeAccount, (p) => accountRefusals(p, scope)],
    [probeKeychainList, (p) => keychainListRefusals(p, scope)],
    [probeKeychainContent, (p) => keychainContentRefusals(p)],
    [probeApp, (p) => appRefusals(p, scope)],
  ];
  for (const [run, refusals] of stages) {
    Object.assign(probe, await run(ctx));
    const problems = refusals(probe);
    if (problems.length) return problems;
  }
  ctx.preflightNotes.push(`test account ${ctx.user}`, `app ${probe.appVersion || "?"} sha256 ${probe.appHash.slice(0, 16)} (approved build)`);
  return [];
}

const unquote = (line) => line.trim().replace(/^"|"$/g, "");

function run(ctx, cmd, args) {
  return ctx.sys.exec(cmd, args, { env: toolEnv(ctx), signal: ctx.signal });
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

async function readAccountMarker(ctx) {
  const path = `${ctx.home}/${TEST_ACCOUNT_MARKER}`;
  const stat = await ctx.sys.fs.lstat(path).catch(() => null);
  if (!stat?.file || stat.symlink) return "";
  return String(await ctx.sys.fs.readFile(path).catch(() => "")).trim();
}

const realpathOrNull = (ctx, p) => (typeof p === "string" ? ctx.sys.fs.realpath(p).catch(() => null) : null);

/** Stage 1: marker file and canonical paths; no tool runs. */
async function probeAccount(ctx) {
  return {
    accountMarker: await readAccountMarker(ctx),
    realHome: await realpathOrNull(ctx, ctx.home),
    realKeychain: await realpathOrNull(ctx, ctx.scope.testKeychain),
    realApp: await realpathOrNull(ctx, ctx.scope.app),
  };
}

/** Stage 2: keychain configuration, with exit codes. */
async function probeKeychainList(ctx) {
  const def = await run(ctx, "security", ["default-keychain", "-d", "user"]);
  const list = await run(ctx, "security", ["list-keychains", "-d", "user"]);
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
 * Re-checked before every launch: the approved build at its canonical path, the seeded
 * connections, the run's data marker, no legacy data to migrate, and the keychain boundary.
 */
async function launchRefusals(ctx) {
  const { sys, scope, home } = ctx;
  if (ctx.expired()) return ["the authorization expired"];
  const problems = [];
  if ((await readAccountMarker(ctx)) !== scope.testAccount) problems.push("the test account marker changed");
  if ((await realpathOrNull(ctx, home)) !== home) problems.push("the account home now resolves elsewhere");
  if ((await realpathOrNull(ctx, scope.app)) !== scope.app) problems.push("scope.app now resolves elsewhere");
  const exeStat = ctx.appExecutable ? await sys.fs.lstat(ctx.appExecutable).catch(() => null) : null;
  if (!exeStat?.file || exeStat.symlink) problems.push("the app executable changed");
  else if ((await sys.fs.hashFile(ctx.appExecutable)) !== scope.appSha256) problems.push("the app executable no longer matches scope.appSha256");
  for (const rel of LEGACY_STATE_PATHS) {
    if (await sys.fs.lstat(`${home}/${rel}`).catch(() => true)) problems.push(`legacy app data appeared or could not be checked: ~/${rel}`);
  }
  const dir = `${home}/${APP_STATE_PATHS[0]}`;
  const marker = await sys.fs.readFile(`${dir}/${RUN_MARKER}`).catch(() => "");
  if (!String(marker).split("\n").includes(`run=${ctx.runId}`)) problems.push("the app data directory no longer carries this run's marker");
  let seeded = null;
  try {
    seeded = JSON.parse(await sys.fs.readFile(`${dir}/connections.json`));
  } catch {
    seeded = null;
  }
  if (!isDeepStrictEqual(seeded, ctx.connections)) problems.push("connections.json differs from the synthetic seed");
  problems.push(...keychainListRefusals(await probeKeychainList(ctx), scope));
  if (ctx.vault && ctx.keychainLabel) {
    const verify = await helper(ctx, "keychain", ["verify", scope.testKeychain, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel], ctx.vault);
    if (verify.stdout.trim() !== "match") problems.push(`the synthetic vault item did not verify (${verify.stdout.trim() || verify.code})`);
  }
  return problems;
}

async function findOnPath(sys, name) {
  for (const dir of String(sys.env.PATH ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    if (await sys.fs.isExecutable(`${dir}/${name}`)) return `${dir}/${name}`;
  }
  return "";
}

async function preflightDocker(ctx) {
  const { sys, item } = ctx;
  const cli = await findOnPath(sys, "docker");
  const env = dockerEnvRefusals(sys.env, cli);
  if (env.length) return env;
  const base = { PATH: `${cli.slice(0, cli.lastIndexOf("/"))}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: sys.env.HOME };
  const context = await sys.exec(cli, ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { env: base, timeoutMs: 15000 });
  const endpoint = context.code === 0 ? context.stdout.trim() : "";
  let socket = null;
  if (endpoint.startsWith("unix:///")) socket = await sys.fs.lstat(endpoint.slice("unix://".length)).catch(() => null);
  const remote = dockerEndpointRefusals(endpoint, socket);
  if (remote.length) return remote;
  // Every later docker call, including cleanup, uses this CLI and endpoint only.
  ctx.dockerCli = cli;
  ctx.dockerEnv = { ...base, DOCKER_HOST: endpoint };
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
  if (!problems.length) ctx.preflightNotes.push("docker endpoint: local unix socket", ...Object.entries(probe.imageIds).map(([i, id]) => `${i} ${id.slice(0, 19)}`));
  return problems;
}

/**
 * The Rust gate accepts only this run's item, key and directory, the one test the harness is
 * running right now (none between steps), a deadline no later than the grant or that step's
 * timeout, and the named loopback ports the run started.
 */
async function writeSession(ctx, test = "") {
  const expires = test ? Math.min(ctx.grantExpires, ctx.sys.now() + CARGO_TIMEOUT_MS) : ctx.grantExpires;
  const ports = Object.entries(ctx.ports).filter(([, port]) => port).map(([name, port]) => `port.${name}=${port}\n`).join("");
  await ctx.sys.fs.writeFile(`${ctx.runDir}/${SESSION_FILE}`,
    `item=${ctx.item.id}\nkey=${ctx.secrets.session}\ndir=${ctx.runDir}\ntest=${test}\nexpires=${expires}\n${ports}`);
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

/** Same CLI, endpoint and environment for steps and cleanup; only the cancellation differs. */
function docker(ctx, args, { env, input, timeoutMs, signal = ctx.signal } = {}) {
  if (!ctx.dockerCli) return Promise.resolve({ code: 127, stdout: "", stderr: "docker endpoint was not verified" });
  return ctx.sys.exec(ctx.dockerCli, args, { env: { ...ctx.dockerEnv, ...env }, input, timeoutMs, signal });
}

/** Steps use the step signal; the ledger passes the cleanup signal explicitly. */
function helper(ctx, name, args, input, { signal = ctx.signal, timeoutMs = 30000 } = {}) {
  if (!ctx.bin[name]) return Promise.resolve({ code: 127, stdout: "", stderr: `${name} helper was not built` });
  return ctx.sys.exec(ctx.bin[name], args, { env: toolEnv(ctx), input, timeoutMs, signal });
}

/** "none" | "running" | "error"; pgrep exits 1 only when nothing matched. */
async function pgrepState(ctx, name, { signal = ctx.signal, timeoutMs } = {}) {
  if (!name) return "error";
  const r = await ctx.sys.exec("pgrep", ["-U", String(ctx.uid ?? ctx.sys.userInfo().uid), "-x", name], { env: toolEnv(ctx), signal, timeoutMs });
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

async function pasteboardCount(ctx) {
  const r = await helper(ctx, "pasteboard", ["count"]);
  const n = Number(r.stdout.trim());
  return r.code === 0 && Number.isInteger(n) ? n : null;
}

/**
 * One helper call writes and reads back with the changeCount taken around the read. A
 * later write happens only while the pasteboard still holds this run's last verified
 * count; otherwise the content is left alone and the step stops.
 */
async function setClipboard(ctx, text) {
  if (ctx.clipboardEntry) {
    const count = await pasteboardCount(ctx);
    if (count !== ctx.clipboardEntry.count) return fail("the clipboard changed outside this run; left untouched");
  }
  const r = await helper(ctx, "pasteboard", ["write"], text);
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
  const del = await helper(ctx, "keychain", ["delete", kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel]);
  const gone = await helper(ctx, "keychain", ["exists", kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel]);
  if (del.stdout.trim() !== "deleted" || gone.stdout.trim() !== "absent") return fail("could not replace the vault item");
  ctx.words.dialog = challengeWord(ctx.sys.random(6));
  ctx.keychainLabel = `DBDock native ${ctx.words.dialog}`;
  entry.label = ctx.keychainLabel;
  const target = [kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel];
  const add = await helper(ctx, "keychain", ["add", ...target], ctx.vault);
  const verify = await helper(ctx, "keychain", ["verify", ...target], ctx.vault);
  return add.stdout.trim() === "added" && verify.stdout.trim() === "match" ? ok("vault item re-added under a fresh label") : fail("the re-added vault item did not verify");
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
        env: toolEnv(ctx, { HOME: `${ctx.work}/home` }),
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
    await writeSession(ctx, test);
    const r = await ctx.sys.exec("cargo", [
      "test", "--locked", "--offline", "--manifest-path", `${ctx.repoRoot}/src-tauri/Cargo.toml`, "--lib", test,
      "--", "--ignored", "--exact", "--test-threads=1",
    ], { env: cargoEnv(ctx, extra), timeoutMs: CARGO_TIMEOUT_MS, signal: ctx.signal });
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

  async residue(ctx, { dirs }) {
    const found = [];
    for (const name of dirs) for (const entry of await ctx.sys.fs.readdir(`${ctx.work}/${name}`)) found.push(`${name}/${entry}`);
    return found.length ? fail(`residue: ${found.join(", ")}`) : ok(`${dirs.join(", ")} empty`);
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
    ctx.ledger.add({ kind: "keychain-item", keychain: target[0], service: target[1], account: target[2], label: target[3] });
    const add = await helper(ctx, "keychain", ["add", ...target, ...(trustApp ? [ctx.scope.app] : [])], ctx.vault);
    if (add.code !== 0 || add.stdout.trim() !== "added") return fail(`keychain helper: ${add.stdout.trim() || add.code}`);
    const verify = await helper(ctx, "keychain", ["verify", ...target], ctx.vault);
    return verify.stdout.trim() === "match" ? ok("synthetic vault item in the test keychain") : fail(`verify: ${verify.stdout.trim() || verify.code}`);
  },

  async "keychain-check"(ctx, { items }) {
    const kc = ctx.scope.testKeychain;
    const verify = await helper(ctx, "keychain", ["verify", kc, KEYRING_SERVICE, VAULT_ACCOUNT, ctx.keychainLabel], ctx.vault);
    const list = keychainListRefusals(await probeKeychainList(ctx), ctx.scope);
    const count = await keychainItemCount(ctx, kc);
    const ai = await lookupService(ctx, AI_KEYRING_SERVICE, kc);
    const evidence = [`vault ${verify.stdout.trim() || "error"}`, `default keychain and search list ${list.length ? "changed or unreadable" : "unchanged"}`, `items ${count}`, `ai item ${ai}`];
    return verify.stdout.trim() === "match" && !list.length && count === items && ai === "absent" ? ok(...evidence) : fail(...evidence);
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
    try {
      await sys.fs.mkdirExclusive(dir);
    } catch (error) {
      return fail(`could not create the app data directory exclusively (${error.code ?? error.message}); nothing registered`);
    }
    const stat = await sys.fs.lstat(dir);
    if (!stat?.dir || stat.symlink) return fail("the app data directory changed right after creation; nothing registered");
    ctx.ledger.add({ kind: "app-state", path: dir, marker: true, dev: stat.dev, ino: stat.ino });
    await sys.fs.writeFileExclusive(`${dir}/${RUN_MARKER}`, `run=${ctx.runId}\n`);
    await sys.fs.writeFileExclusive(`${dir}/connections.json`, JSON.stringify(list, null, 2));
    const back = JSON.parse(await sys.fs.readFile(`${dir}/connections.json`));
    return isDeepStrictEqual(back, list) ? ok(`${list.length} synthetic connection(s)`) : fail("connections.json did not read back");
  },

  async "launch-app"(ctx, { record = "main" } = {}) {
    const { sys } = ctx;
    if (ctx.appPid && (await sys.isAlive(ctx.appPid))) return fail("the previous instance is still running");
    const instances = await appCheck(ctx);
    if (instances !== "none") return fail(`instance check before launch: ${instances}`);
    if (ctx.ledger.closing) return notRun("cleanup already started");
    const refused = await launchRefusals(ctx);
    if (refused.length) return fail("refused to launch:", ...refused);
    if (!ctx.appStateRegistered) {
      // Paths the app creates itself: absent now, so whatever appears after this launch is this run's.
      const created = APP_STATE_PATHS.slice(1);
      for (const rel of created) if (await sys.fs.lstat(`${ctx.home}/${rel}`)) return fail(`app state appeared before launch: ~/${rel}`);
      const after = sys.now() - 1000;
      for (const rel of created) ctx.ledger.add({ kind: "app-state", path: `${ctx.home}/${rel}`, uid: ctx.uid, after });
      ctx.appStateRegistered = true;
    }
    const exe = ctx.appExecutable;
    const pid = await sys.spawnApp(exe, { env: toolEnv(ctx, { TMPDIR: `${ctx.work}/tmp/` }), logPath: `${ctx.work}/app.log` });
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
    const ask = (q) => sys.prompt(q, { signal: ctx.signal, timeoutMs: PROMPT_TIMEOUT_MS });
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
      const start = await ask(phase.sample ? "  准备好后按 Enter 开始计时（输入 s 标记未执行）: " : "  完成后按 Enter（输入 s 标记未执行，f 标记失败）: ");
      if (start === null) return notRun(...evidence, "no answer (deadline, end of input or interrupt)");
      const choice = start.trim().toLowerCase();
      if (choice === "s") return notRun(...evidence, "operator did not perform the step");
      if (choice === "f") return fail(...evidence, "operator reported failure");
      const results = [];
      if (phase.sample) {
        await sys.sleep(phase.sample.afterMs, ctx.signal);
        if (ctx.signal.aborted) return notRun(...evidence, "interrupted");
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
  async files(ctx, { names }) {
    const got = (await ctx.sys.fs.readdir(`${ctx.work}/files`)).sort();
    const want = [...names].sort();
    return { pass: isDeepStrictEqual(got, want), note: `files=[${got.join(", ")}]` };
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
    return { pass: Boolean(gone) && others === "none", note: `pid ${gone ? "exited" : "still running"}, other instances: ${others}` };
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

export const _internal = { HANDLERS, CHECKS, LIVE, askVoiceOverOff, cargoEnv, cargoVars, containerSpec, claimToken, preflight, preserveEvidence, tokenFor };
