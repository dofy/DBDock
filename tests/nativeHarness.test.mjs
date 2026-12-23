// Offline checks for scripts/native: guards, ordering, isolation, cleanup, reports and redaction.
// System calls go to in-memory fakes. The only real processes are /bin/sh and sleep in the
// process-group test; the readline test uses in-memory streams posing as a TTY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { main } from "../scripts/native/cli.mjs";
import { APP_STATE_PATHS, CLAIMS_DIR, GROUPS, ITEMS, ITEM_IDS, LOCK_FILE, SESSION_FILE, getItem } from "../scripts/native/lib/items.mjs";
import {
  AUTH_FIELDS, GRANT_ENV, ambientRefusals, checkAuthorization, confirmPhrase, desktopRefusals, digest, dockerEndpointRefusals,
  dockerEnvRefusals, dockerRefusals, identityRefusals, requiredAcks,
} from "../scripts/native/lib/guard.mjs";
import { createRedactor } from "../scripts/native/lib/redact.mjs";
import { cargoPassed, createReport, renderSummary, verdict } from "../scripts/native/lib/report.mjs";
import { createLedger } from "../scripts/native/lib/resources.mjs";
import { LOOP_GRACE_MS, runItem, _internal } from "../scripts/native/lib/runner.mjs";
import { challengeWord, expectedOutputs, filterThreshold, syntheticRows, syntheticVault, tsv } from "../scripts/native/lib/fixtures.mjs";
import { pgFixtureFeed } from "../scripts/native/lib/pgfixture.mjs";
import { ask } from "../scripts/native/lib/prompt.mjs";
import { createSystem } from "../scripts/native/lib/sys.mjs";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const NATIVE = join(ROOT, "scripts/native");
const NOW = Date.parse("2026-12-24T02:00:00Z");
const TOKEN = "0123456789abcdef0123456789abcdef";
const HEAD = "c".repeat(40);
const DOCKER = "/usr/local/bin/docker";
const SOCKET = "/var/run/docker.sock";
const QA = "dbdock-native-qa";
const QA_HOME = `/Users/${QA}`;
const NONCE = "ab".repeat(8);

function grant(item, overrides = {}) {
  const scope = { group: item.group };
  if (item.group === "mac-idle") {
    scope.testAccount = QA;
    scope.app = `${QA_HOME}/Applications/DBDock.app`;
    scope.testKeychain = `${QA_HOME}/Library/Keychains/dbdock-native-test.keychain-db`;
    if (item.id === "N2") scope.clipboard = true;
  }
  return {
    item: item.id,
    grantedBy: "owner",
    approvedVia: "PM",
    notBefore: "2026-12-24T00:00:00Z",
    expiresAt: "2026-12-24T12:00:00Z",
    token: TOKEN,
    repo: "dofy/DBDock",
    commit: HEAD,
    scope,
    acknowledgements: requiredAcks(item),
    ...overrides,
  };
}

const eexist = () => Object.assign(new Error("EEXIST"), { code: "EEXIST" });

/** In-memory system. `exec` answers come from `respond`; unknown commands exit 1. */
function fakeSys({
  env = {}, isTTY = true, platform = "darwin", prompts = [], respond = () => null, files = {}, shared, user, onPrompt,
} = {}) {
  const state = shared ?? { store: new Map(), dirs: new Set(["/"]), sockets: new Set([SOCKET]), executables: new Set([DOCKER]), symlinks: new Set(), broken: new Set() };
  for (const [path, data] of Object.entries(files)) state.store.set(path, data);
  const { store, dirs } = state;
  const calls = [];
  const writes = [];
  const events = [];
  const proc = new EventEmitter();
  proc.exitCodes = [];
  proc.exit = (code) => proc.exitCodes.push(code);
  let clock = NOW;
  const addDirs = (path) => {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/") || "/");
  };
  for (const path of store.keys()) addDirs(path.slice(0, path.lastIndexOf("/")));
  const parentOf = (p) => p.slice(0, p.lastIndexOf("/"));
  const sys = {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/Users/tester", ...env },
    platform,
    isTTY,
    proc,
    calls,
    writes,
    events,
    state,
    store,
    dirs,
    killed: 0,
    alive: new Set(),
    setClock: (t) => (clock = t),
    now: () => (clock += 1000),
    random: (bytes) => "ab".repeat(bytes),
    userInfo: () => user ?? { username: "tester", uid: 501, homedir: "/Users/tester" },
    // The loop grace period never elapses here, so cleanup must wait for the loop.
    sleep: (ms) => (ms >= LOOP_GRACE_MS ? new Promise(() => {}) : Promise.resolve()),
    out: () => {},
    prompt: async (question, opts) => {
      calls.push({ cmd: "prompt", args: [question], opts });
      onPrompt?.(sys);
      return prompts.length ? prompts.shift() : "";
    },
    async exec(cmd, args = [], opts = {}) {
      calls.push({ cmd, args, env: opts.env, input: opts.input });
      const r = await respond(cmd, args, opts, sys);
      return { timedOut: false, aborted: false, ...(r ?? { code: 1, stdout: "", stderr: `no fake for ${cmd}` }) };
    },
    async killAll() {
      sys.killed++;
      events.push("killAll");
      return [];
    },
    spawnApp: async (exe) => {
      calls.push({ cmd: "spawnApp", args: [exe] });
      sys.alive.add(4242);
      return 4242;
    },
    isAlive: async (pid) => sys.alive.has(pid),
    processPath: async () => "",
    kill: async (pid) => sys.alive.delete(pid),
    fs: {
      async lstat(p) {
        if (state.broken.has(p)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        if (store.has(p)) return { file: true, dir: false, symlink: state.symlinks.has(p), socket: false, mode: 0o600 };
        if (state.sockets.has(p)) return { file: false, dir: false, symlink: false, socket: true, mode: 0o600 };
        if (dirs.has(p)) return { file: false, dir: true, symlink: state.symlinks.has(p), socket: false, mode: 0o700 };
        return null;
      },
      exists: async (p) => store.has(p) || dirs.has(p),
      isExecutable: async (p) => state.executables.has(p),
      readFile: async (p) => {
        if (!store.has(p)) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
        return store.get(p);
      },
      hashFile: async () => "f".repeat(64),
      writeFile: async (p, data) => {
        writes.push(p);
        addDirs(parentOf(p));
        store.set(p, String(data));
      },
      writeFileExclusive: async (p, data) => {
        if (store.has(p) || dirs.has(p)) throw eexist();
        writes.push(p);
        addDirs(parentOf(p));
        store.set(p, String(data));
      },
      mkdir: async (p) => {
        writes.push(p);
        addDirs(p);
      },
      mkdirExclusive: async (p) => {
        if (store.has(p) || dirs.has(p)) throw eexist();
        writes.push(p);
        addDirs(p);
      },
      readdir: async (p) => {
        if (!dirs.has(p)) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
        const names = new Set();
        for (const key of [...store.keys(), ...dirs]) if (key.startsWith(`${p}/`)) names.add(key.slice(p.length + 1).split("/")[0]);
        return [...names];
      },
      rm: async (p) => {
        events.push(`rm ${p}`);
        for (const key of [...store.keys()]) if (key === p || key.startsWith(`${p}/`)) store.delete(key);
        for (const key of [...dirs]) if (key === p || key.startsWith(`${p}/`)) dirs.delete(key);
      },
      chmod: async () => {},
    },
    sqliteSeed: async () => 1200,
    readBanner: async () => "SSH-2.0-OpenSSH",
    fakePostgres: async () => ({ port: 1, stats: () => ({ accepts: 0, passwords: [] }), close: async () => {} }),
    closingListener: async () => ({ port: 2, stats: () => ({ accepts: 0, passwords: [] }), close: async () => {} }),
  };
  return sys;
}

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const noSuch = (what) => ({ code: 1, stdout: "", stderr: `Error: No such object: ${what}` });
const hex64 = (text) => createHash("sha256").update(text).digest("hex");
const passLine = (name) => `test ${name} ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 400 filtered out; finished in 1.2s\n`;

function gitResponder(cmd, args) {
  if (cmd !== "git") return null;
  if (args.includes("rev-parse")) return ok(`${HEAD}\n`);
  if (args.includes("status")) return ok("");
  return null;
}

/** A local Docker daemon with state, plus cargo; every answer depends on what ran before. */
function dockerWorld({ cargo, failRun, inspectError, endpoint = `unix://${SOCKET}` } = {}) {
  const containers = new Map();
  const networks = new Map();
  const removed = [];
  const find = (ref) => containers.get(ref) ?? [...containers.values()].find((c) => c.name === ref);
  const respond = (cmd, args, opts, sys) => {
    const git = gitResponder(cmd, args);
    if (git) return git;
    if (cmd === "cargo") {
      if (args.includes("--no-run")) return ok("Finished\n");
      const name = args[args.indexOf("--lib") + 1];
      return cargo ? cargo(name, args, opts, sys) : ok(passLine(name));
    }
    if (cmd === "ssh-keygen") {
      const path = args[args.indexOf("-f") + 1];
      sys.store.set(path, "private");
      sys.store.set(`${path}.pub`, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherOtherOtherOtherOther dbdock-native");
      return ok();
    }
    if (cmd !== DOCKER) return null;
    const [sub] = args;
    if (sub === "context") return ok(`${endpoint}\n`);
    if (sub === "image") return ok(`sha256:${"1".repeat(64)}\n`);
    if (sub === "ps") return ok("");
    if (sub === "run") {
      if (failRun?.(args)) return { code: 125, stdout: "", stderr: "boom" };
      const name = args[args.indexOf("--name") + 1];
      const owner = args.find((a) => a.startsWith("dbdock.native.owner=")).split("=")[1];
      const id = hex64(name);
      containers.set(id, { id, name, owner, volumes: [`vol-${name}`], publish: args.includes("-p"), spec: name.split("-").slice(4).join("-") });
      return ok(`${id}\n`);
    }
    if (sub === "inspect") {
      const c = find(args.at(-1));
      if (inspectError?.(args)) return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
      if (!c || c.removed) return noSuch(args.at(-1));
      if (args.some((a) => a.includes(".Mounts"))) return ok(`${c.volumes.join(" ")} \n`);
      return ok(`${c.owner}\n`);
    }
    if (sub === "volume") return containers.size && [...containers.values()].some((c) => !c.removed && c.volumes.includes(args.at(-1))) ? ok("{}") : noSuch(args.at(-1));
    if (sub === "port") {
      const c = find(args[1]);
      if (!c.publish) return ok("");
      const port = { pg: 5432, mysql: 3306, mongo: 27017, redis: 6379, sshd: 22 }[c.spec];
      return ok(`${port}/tcp -> 127.0.0.1:${50000 + (port % 1000)}\n`);
    }
    if (sub === "exec") {
      if (args.includes("-tAc")) return ok("t\n");
      if (args.includes("SHOW GRANTS FOR 'native_ro'@'%'")) return ok("GRANT USAGE ON *.* TO `native_ro`@`%`\nGRANT SELECT ON `dbdock_test`.* TO `native_ro`@`%`\n");
      if (args.includes("mongosh")) return ok("1\n");
      if (args.includes("redis-cli")) return ok(args.includes("PTTL") ? "3600000\n" : args.includes("SET") ? "OK\n" : "PONG\n");
      if (args.includes("cat")) return ok("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyHostKeyHostKeyHostKey root@x\n");
      return ok();
    }
    if (sub === "network") {
      const name = args.at(-1);
      if (args[1] === "create") {
        networks.set(name, { owner: args.find((a) => a.startsWith("dbdock.native.owner=")).split("=")[1] });
        return ok();
      }
      if (args[1] === "inspect") {
        const n = networks.get(name);
        if (!n || n.removed) return noSuch(name);
        return ok(args.includes("{{.Internal}}") ? "true\n" : `${n.owner}\n`);
      }
      if (args[1] === "rm") {
        networks.get(args[2]).removed = true;
        removed.push(args[2]);
      }
      return ok();
    }
    if (sub === "rm") {
      const c = find(args.at(-1));
      sys.events.push(`docker rm ${c.name}`);
      c.removed = true;
      removed.push(c.name);
      return ok();
    }
    return null;
  };
  return { respond, removed, containers };
}

const runEnv = (item) => ({ [GRANT_ENV]: `${item.id}:${TOKEN}` });
const authFile = (item, record = grant(item)) => ({ "/grants/grant.json": JSON.stringify(record) });
const run = (item, sys, repoRoot = "/repo") => runItem({ item, authorizationPath: "/grants/grant.json", sys, repoRoot });
const phrase = (item) => confirmPhrase(item.id, TOKEN);
const stepsOf = (sys, result) => Object.fromEntries(sys.store.get(`${result.runDir}/steps.jsonl`).trim().split("\n").map((l) => JSON.parse(l)).map((s) => [s.step, s]));
const unattended = (id, opts = {}) => {
  const item = getItem(id);
  const world = dockerWorld(opts.world);
  const sys = fakeSys({ env: { ...runEnv(item), ...opts.env }, files: authFile(item, opts.record), prompts: [phrase(item)], respond: opts.respond?.(world) ?? world.respond, ...opts.sys });
  return { item, world, sys };
};

// ---------------------------------------------------------------- plan, items and documents

test("plan and template only print and never load the runtime", async () => {
  const lines = [];
  const loadRuntime = () => {
    throw new Error("runtime must not load for plan");
  };
  assert.equal(await main(["plan"], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main(["plan", "N2", "--json"], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main(["template", "N4W"], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main([], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main(["plan", "N9"], { out: (l) => lines.push(l), loadRuntime }), 2);
  assert.equal(await main(["run"], { out: () => {}, loadRuntime }), 2);
  assert.equal(await main(["run", "--item", "N4", "--item2"], { out: () => {}, loadRuntime }), 2);
  const text = lines.join("\n");
  for (const item of ITEMS) assert.match(text, new RegExp(`-- ${item.id} `));
  for (const label of ["窗口", "焦点", "钥匙串提示/访问", "剪贴板", "文件", "系统权限弹窗（TCC）"]) assert.ok(text.includes(`${label}:`));
  assert.ok(text.includes("采样：Enter 后") && text.includes("枚举：") && text.includes("挑战值："), "manual phases are in the plan");
  assert.ok(text.includes(CLAIMS_DIR) && text.includes(LOCK_FILE));
  const json = JSON.parse(lines[1]);
  assert.equal(json.dryRun, true);
  assert.deepEqual(json.items.map((i) => i.id), ["N2"]);
  const template = JSON.parse(lines[2]);
  assert.deepEqual(Object.keys(template).sort(), [...AUTH_FIELDS].sort());
  assert.ok(template.acknowledgements.includes("synthetic-write-target"));
  assert.ok(!JSON.stringify(template).includes("screenshots"));
});

test("§8 table cells equal each item's section8 and carry 1.6 scenarios and a group", async () => {
  const doc = await readFile(join(ROOT, "docs/ui-upgrade/regression-1.5.0.md"), "utf8");
  const section = doc.slice(doc.indexOf("## 八、"));
  assert.deepEqual(ITEM_IDS, ["N1", "N2", "N3", "N4", "N4W", "N5", "N6", "N7"]);
  for (const item of ITEMS) {
    const row = section.split("\n").find((l) => l.startsWith(`| ${item.id} `));
    assert.ok(row, `${item.id} row`);
    const cells = row.split(" | ");
    assert.equal(cells.at(-1).replace(/ \|$/, ""), item.section8, `${item.id} §8 cell`);
    assert.match(item.section8, new RegExp(`分组：${GROUPS[item.group].title}`), `${item.id} group tag`);
    assert.match(item.section8, /1\.6/, `${item.id} names its 1.6 scope`);
    assert.ok(GROUPS[item.group].items.includes(item.id));
  }
  assert.match(section, /建议分组/);
  const dev = await readFile(join(ROOT, "docs/development.md"), "utf8");
  for (const needle of ["dbdock-native-sshd:1", "docker build -t dbdock-native-sshd:1", "postgres:16-alpine", "mysql:8.4", "mongo:7.0", "redis:7.4-alpine", "separate owner approval", "--pull=never", "synthetic-write-target", LOCK_FILE, CLAIMS_DIR, "swiftc"]) {
    assert.ok(dev.includes(needle), `development.md mentions ${needle}`);
  }
});

test("items declare every step field, known handlers and group by actual reach", () => {
  const live = new Set(Object.keys(_internal.LIVE));
  for (const item of ITEMS) {
    assert.equal(new Set(item.steps.map((s) => s.id)).size, item.steps.length, `${item.id} unique step ids`);
    for (const step of item.steps) {
      for (const field of ["id", "title", "input", "expected", "verify", "cleanup"]) assert.ok(step[field], `${item.id}/${step.id} ${field}`);
      assert.ok(_internal.HANDLERS[step.action.type], `${item.id}/${step.id} handler`);
      for (const before of step.action.before ?? []) assert.ok(_internal.HANDLERS[before.type]);
      for (const phase of step.action.phases ?? []) {
        for (const check of phase.checks ?? []) assert.ok(_internal.CHECKS[check.type], `${item.id}/${step.id} check ${check.type}`);
        for (const check of phase.sample?.live ?? []) assert.ok(live.has(check.type), `${item.id}/${step.id} live ${check.type}`);
        for (const q of phase.questions ?? []) assert.ok(q.expect >= 1 && q.expect <= q.options.length);
      }
    }
    const types = item.steps.map((s) => s.action.type);
    // Work directories exist before cargo ever runs.
    if (types.includes("build-tests")) assert.ok(types.indexOf("work-dir") < types.indexOf("build-tests"), `${item.id} dirs before build`);
    if (item.group === "unattended") {
      for (const key of ["windows", "focus", "keychain", "clipboard", "accessibility", "permissions"]) assert.deepEqual(item.touches[key], [], `${item.id} ${key}`);
      assert.ok(!item.steps.some((s) => s.kind === "manual"));
    } else {
      assert.ok(types.includes("helpers") && types.indexOf("helpers") < types.indexOf("launch-app"));
    }
  }
  assert.deepEqual(GROUPS.unattended.items, ["N4", "N4W", "N6", "N7"]);
  assert.deepEqual(GROUPS["mac-idle"].items, ["N1", "N2", "N3", "N5"]);
});

test("N4 stays read-only; writes live only in separately authorized N4W", () => {
  const tests = (id) => getItem(id).steps.filter((s) => s.action.type === "cargo").map((s) => s.action.test);
  const writers = ["sql_plan::", "it::mongo", "it::native_redis_edit", "it::redis_edit_skewed_list_real_server"];
  for (const t of tests("N4")) assert.ok(!writers.some((w) => t.startsWith(w)), `N4 must not run ${t}`);
  for (const step of getItem("N4").steps.filter((s) => s.action.type === "cargo")) {
    assert.ok(!step.action.env.includes("pg-url") && !step.action.env.includes("my-url"), `${step.id} uses the read-only account`);
  }
  for (const w of writers) assert.ok(tests("N4W").some((t) => t.startsWith(w)), `N4W covers ${w}`);
  assert.deepEqual(requiredAcks(getItem("N4W")).at(-1), "synthetic-write-target");
  assert.ok(!requiredAcks(getItem("N4")).includes("synthetic-write-target"));
});

test("1.6 scenarios are covered and honest gaps are listed", () => {
  const steps = (id) => getItem(id).steps.map((s) => s.id);
  assert.ok(steps("N2").includes("grid-rows-copy") && steps("N2").includes("grid-range-copy"));
  assert.ok(steps("N2").includes("export-selection") && steps("N2").includes("filtered-export"));
  assert.ok(!steps("N2").includes("clipboard-paste"), "URL paste goes through a form that reads ~/.ssh/config");
  assert.ok(getItem("N2").limitations.some((l) => l.includes("~/.ssh/config")));
  assert.ok(steps("N5").includes("vo-grid-selection") && steps("N5").includes("vo-redis-ttl") && steps("N5").includes("vo-error"));
  assert.ok(!getItem("N5").steps.some((s) => JSON.stringify(s.action).includes("clipboard")), "N5 never touches the clipboard");
  assert.ok(steps("N7").includes("pg-filtered") && steps("N7").includes("my-filtered"));
});

test("every referenced Rust test exists, is ignored and native ones gate their item first", async () => {
  const sources = {};
  for (const file of ["it.rs", "sessions.rs", "sql.rs", "sql_plan.rs", "sql_transfer.rs", "transfer.rs"]) {
    sources[file] = await readFile(join(ROOT, "src-tauri/src", file), "utf8");
  }
  const all = Object.values(sources).join("\n");
  for (const item of ITEMS) {
    for (const step of item.steps.filter((s) => s.action.type === "cargo")) {
      const name = step.action.test.split("::").pop();
      const at = all.search(new RegExp(`fn ${name}\\(`));
      assert.ok(at > 0, `${step.action.test} exists`);
      assert.match(all.slice(Math.max(0, at - 300), at), /#\[ignore/, `${step.action.test} is ignored`);
      const body = all.slice(at, at + 300);
      if (/native|on_disk$|_filtered_export_real_server$/.test(name)) {
        assert.match(body, /\{\s*(use [^;]+;\s*)*let run = (crate::it::)?native_gate\("/, `${name} gates before anything else`);
        assert.equal(/native_gate\("(N\d\w?)"\)/.exec(body)?.[1], item.id, `${name} gate item`);
      }
    }
  }
  const it = sources["it.rs"];
  assert.match(it, /Unknown server key/);
  assert.match(it, /DBDOCK_NATIVE_PINNED_KNOWN_HOSTS/);
  assert.match(sources["sql_transfer.rs"], /ExportFailure::FilterRejected/);
  assert.match(sources["sql_transfer.rs"], /catch_unwind/);
  assert.doesNotMatch(it, /DBDOCK_NATIVE_GRANT/);
});

// ---------------------------------------------------------------- authorization

test("ambient refusals: CI, package scripts, no TTY, other platforms", () => {
  assert.deepEqual(ambientRefusals({ env: {}, isTTY: true, platform: "darwin" }), []);
  for (const env of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }, { npm_lifecycle_event: "test" }]) {
    assert.equal(ambientRefusals({ env, isTTY: true, platform: "darwin" }).length, 1);
  }
  assert.equal(ambientRefusals({ env: {}, isTTY: false, platform: "darwin" }).length, 1);
  assert.equal(ambientRefusals({ env: {}, isTTY: true, platform: "linux" }).length, 1);
});

test("authorization: field whitelist, repo, commit, window, acknowledgements and env binding", () => {
  const item = getItem("N4");
  const check = (record, extra = {}) => checkAuthorization(record, { item, now: NOW, envGrant: `N4:${TOKEN}`, head: HEAD, ...extra });
  assert.equal(check(grant(item)).ok, true);
  assert.equal(check(grant(item)).tokenDigest, digest(TOKEN));
  const bad = [
    grant(getItem("N6")),
    grant(item, { grantedBy: "pm" }),
    grant(item, { token: "short" }),
    grant(item, { approvedVia: "" }),
    grant(item, { repo: "someone/DBDock" }),
    grant(item, { commit: "abc" }),
    grant(item, { commit: "d".repeat(40) }),
    grant(item, { expiresAt: "2026-12-24T01:00:00Z" }),
    grant(item, { notBefore: "2026-12-24T03:00:00Z", expiresAt: "2026-12-24T04:00:00Z" }),
    grant(item, { notBefore: "2026-12-23T00:00:00Z", expiresAt: "2026-12-25T00:00:00Z" }),
    grant(item, { acknowledgements: requiredAcks(item).slice(1) }),
    grant(item, { acknowledgements: [...requiredAcks(item), "synthetic-write-target"] }),
    grant(item, { scope: { group: "mac-idle" } }),
    grant(item, { scope: { group: "unattended", screenshots: true } }),
    grant(item, { note: "extra field" }),
    null,
    [],
  ];
  for (const record of bad) assert.equal(check(record).ok, false, JSON.stringify(record)?.slice(0, 120));
  assert.equal(check(grant(item), { envGrant: undefined }).ok, false);
  assert.equal(check(grant(item), { envGrant: `N4:${"f".repeat(32)}` }).ok, false);

  const n4w = getItem("N4W");
  const w = (record) => checkAuthorization(record, { item: n4w, now: NOW, envGrant: `N4W:${TOKEN}`, head: HEAD });
  assert.equal(w(grant(n4w)).ok, true);
  assert.equal(w(grant(n4w, { acknowledgements: requiredAcks(item) })).ok, false, "N4W needs synthetic-write-target");
  assert.equal(w(grant(item)).ok, false, "an N4 grant never authorizes N4W");

  const n2 = getItem("N2");
  const n2check = (record) => checkAuthorization(record, { item: n2, now: NOW, envGrant: `N2:${TOKEN}`, head: HEAD });
  assert.equal(n2check(grant(n2)).ok, true);
  const scope = grant(n2).scope;
  for (const patch of [{ clipboard: false }, { testAccount: "seven" }, { app: "/Applications/DBDock.app" }, { voiceOverCapture: true },
    { testKeychain: `${QA_HOME}/Library/Keychains/login.keychain-db` }, { screenshots: false }]) {
    assert.equal(n2check(grant(n2, { scope: { ...scope, ...patch } })).ok, false, JSON.stringify(patch));
  }
  assert.equal(confirmPhrase("N4", TOKEN), "RUN N4 abcdef");
});

// ---------------------------------------------------------------- ordering before and at the claim

test("refusals before the claim write nothing and run nothing but git and the prompt", async () => {
  const item = getItem("N4");
  const base = { env: runEnv(item), files: authFile(item), prompts: [phrase(item)], respond: gitResponder };
  const cases = [
    { ...base, env: { ...runEnv(item), CI: "1" } },
    { ...base, env: { ...runEnv(item), npm_lifecycle_event: "test" } },
    { ...base, isTTY: false },
    { ...base, env: {} },
    { ...base, files: authFile(item, grant(item, { expiresAt: "2026-12-24T00:30:00Z" })) },
    { ...base, files: authFile(item, { ...grant(item), extra: 1 }) },
    { ...base, prompts: ["yes"] },
    { ...base, prompts: [null] },
    { ...base, files: authFile(item, grant(item, { commit: "d".repeat(40) })) },
    { ...base, respond: (cmd, args) => (cmd === "git" && args.includes("status") ? ok(" M src/app.ts\n") : gitResponder(cmd, args)) },
  ];
  for (const options of cases) {
    const sys = fakeSys(options);
    const result = await run(item, sys);
    assert.equal(result.status, "refused", JSON.stringify(options.env));
    assert.deepEqual(sys.writes, []);
    assert.deepEqual(sys.calls.filter((c) => c.cmd !== "prompt" && c.cmd !== "git"), []);
  }
});

test("a grant that expires while the phrase is typed is refused without a claim", async () => {
  const item = getItem("N4");
  const sys = fakeSys({
    env: runEnv(item), files: authFile(item, grant(item, { expiresAt: "2026-12-24T02:10:00Z" })), prompts: [phrase(item)], respond: gitResponder,
    onPrompt: (s) => s.setClock(Date.parse("2026-12-24T02:11:00Z")),
  });
  const result = await run(item, sys);
  assert.equal(result.status, "refused");
  assert.ok(result.problems.some((p) => p.includes("expired")));
  assert.deepEqual(sys.writes, []);
  assert.equal(sys.calls.find((c) => c.cmd === "prompt").opts.timeoutMs, 120000, "the phrase has a deadline");
});

test("the token is claimed once: concurrent runs, other checkouts and refused runs all consume it", async () => {
  const item = getItem("N4");
  const shared = { store: new Map(), dirs: new Set(["/"]), sockets: new Set([SOCKET]), executables: new Set([DOCKER]), symlinks: new Set(), broken: new Set() };
  const world = dockerWorld();
  const make = (env = {}) => fakeSys({ shared, env: { ...runEnv(item), ...env }, files: authFile(item), prompts: [phrase(item)], respond: world.respond });
  const [a, b] = await Promise.all([run(item, make()), run(item, make())]);
  assert.deepEqual([a.status, b.status].sort(), ["passed", "refused"]);
  const refused = [a, b].find((r) => r.status === "refused");
  assert.ok(refused.problems.some((p) => p.includes("already used")));
  assert.ok(shared.store.has(`/repo/${CLAIMS_DIR}/${digest(TOKEN)}`));
  assert.ok(shared.store.has("/grants/grant.json.used"));

  // Another checkout still sees the marker beside the grant file.
  const other = await run(item, make(), "/other-checkout");
  assert.equal(other.status, "refused");
  assert.ok(other.problems.some((p) => p.includes("authorization file was already used")));

  // An isolation failure after the claim spends the token too.
  const fresh = { ...shared, store: new Map(), dirs: new Set(["/"]) };
  const first = await run(item, fakeSys({ shared: fresh, env: { ...runEnv(item), DOCKER_HOST: "tcp://10.0.0.5:2376" }, files: authFile(item), prompts: [phrase(item)], respond: world.respond }));
  assert.equal(first.status, "refused");
  const retry = await run(item, fakeSys({ shared: fresh, env: runEnv(item), files: authFile(item), prompts: [phrase(item)], respond: world.respond }));
  assert.equal(retry.status, "refused");
  assert.ok(retry.problems.some((p) => p.includes("already used")));
});

// ---------------------------------------------------------------- identity and remote context before sensitive probes

const SENSITIVE = new Set(["security", "pgrep", "plutil", "defaults", "osascript", "pbcopy", "pbpaste", "spawnApp", "swiftc"]);

test("desktop: a wrong identity is refused before the lock or any keychain, process or app probe", async () => {
  const item = getItem("N1");
  const variants = [
    { user: { username: "seven", uid: 501, homedir: "/Users/seven" }, env: { HOME: "/Users/seven" }, console: "seven" },
    { user: { username: QA, uid: 502, homedir: QA_HOME }, env: { HOME: "/Users/seven" }, console: QA },
    { user: { username: QA, uid: 502, homedir: QA_HOME }, env: { HOME: QA_HOME }, console: "seven" },
    { user: { username: QA, uid: 502, homedir: "/var/qa" }, env: { HOME: "/var/qa" }, console: QA },
    { user: { username: `${QA}2`, uid: 503, homedir: `/Users/${QA}2` }, env: { HOME: `/Users/${QA}2` }, console: `${QA}2` },
  ];
  for (const v of variants) {
    const sys = fakeSys({
      user: v.user, env: { ...runEnv(item), ...v.env }, files: authFile(item), prompts: [phrase(item)],
      respond: (cmd, args) => gitResponder(cmd, args) ?? (cmd === "stat" ? ok(`${v.console}\n`) : null),
    });
    const result = await run(item, sys);
    assert.equal(result.status, "refused", JSON.stringify(v));
    assert.ok(!sys.calls.some((c) => SENSITIVE.has(c.cmd)), `no sensitive probe for ${JSON.stringify(v)}`);
    assert.ok(!sys.writes.some((w) => w.endsWith(LOCK_FILE)));
    assert.ok(sys.store.has(`/repo/${CLAIMS_DIR}/${digest(TOKEN)}`), "the token is spent");
  }
});

function desktopResponder(overrides = {}) {
  const kc = grant(getItem("N1")).scope.testKeychain;
  return (cmd, args) => {
    const git = gitResponder(cmd, args);
    if (git) return git;
    if (overrides[cmd]) {
      const r = overrides[cmd](args);
      if (r) return r;
    }
    if (cmd === "stat") return ok(`${QA}\n`);
    if (cmd === "plutil") {
      const key = args[1];
      return ok({ CFBundleExecutable: "DBDock", CFBundleIdentifier: "xyz.phpz.app.dbdock", DBDockLocalSigningIdentity: "local", CFBundleShortVersionString: "1.6.1" }[key] ?? "");
    }
    if (cmd === "security") {
      if (args[0] === "default-keychain" || args[0] === "list-keychains") return ok(`    "${kc}"\n`);
      if (args[0] === "dump-keychain") return ok("");
      if (args[0] === "find-generic-password") return { code: 44, stdout: "", stderr: "could not be found" };
    }
    if (cmd === "pgrep") return { code: 1, stdout: "", stderr: "" };
    return null;
  };
}

function desktopCtx(overrides, files = {}) {
  const item = getItem("N1");
  const scope = grant(item).scope;
  const sys = fakeSys({
    user: { username: QA, uid: 502, homedir: QA_HOME }, env: { HOME: QA_HOME }, respond: desktopResponder(overrides),
    files: { [`${QA_HOME}/.dbdock-native-test-account`]: `${QA}\n`, [`${scope.app}/Contents/MacOS/DBDock`]: "bin", ...files },
  });
  sys.state.executables.add(`${scope.app}/Contents/MacOS/DBDock`);
  const ctx = { item, sys, scope, home: QA_HOME, runId: "R1", preflightNotes: [], probe: {}, log: () => {} };
  ctx.ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/repo/native/N1/R1", home: QA_HOME, ops: {} });
  return ctx;
}

test("desktop: identity, then lock, then probes; only an explicit 'not found' counts as absent", async () => {
  const good = desktopCtx();
  assert.deepEqual(await _internal.preflight(good), []);
  const order = good.sys.calls.map((c) => c.cmd);
  assert.equal(order[0], "stat");
  const lockAt = good.sys.writes.indexOf(`${QA_HOME}/${LOCK_FILE}`);
  assert.ok(lockAt >= 0 && good.sys.calls.findIndex((c) => c.cmd === "security") > 0);
  assert.equal(good.sys.writes[0], `${QA_HOME}/${LOCK_FILE}`, "the lock is the first write");
  const lookups = good.sys.calls.filter((c) => c.cmd === "security" && c.args[0] === "find-generic-password");
  assert.deepEqual(lookups.map((c) => c.args), [["find-generic-password", "-s", "xyz.phpz.app.dbdock"], ["find-generic-password", "-s", "xyz.phpz.app.dbdock.ai"]]);
  assert.ok(lookups.every((c) => !c.args.includes("-w") && !c.args.includes("-g")), "lookups never read secrets");

  const refusing = [
    [{ security: (a) => (a[0] === "find-generic-password" && a[2] === "xyz.phpz.app.dbdock.ai" ? { code: 0, stdout: "", stderr: "" } : null) }, "AI key present"],
    [{ security: (a) => (a[0] === "find-generic-password" ? { code: 51, stdout: "", stderr: "denied" } : null) }, "lookup error is not absent"],
    [{ security: (a) => (a[0] === "dump-keychain" ? ok('keychain: "x"\nclass: "genp"\n') : null) }, "keychain not fresh"],
    [{ security: (a) => (a[0] === "dump-keychain" ? { code: 1, stdout: "", stderr: "" } : null) }, "keychain unreadable"],
    [{ security: (a) => (a[0] === "list-keychains" ? ok(`"${grant(getItem("N1")).scope.testKeychain}"\n"/Library/Keychains/System.keychain"\n`) : null) }, "search list"],
    [{ pgrep: (a) => (a.includes("DBDock") ? ok("123\n") : null) }, "app running"],
    [{ pgrep: (a) => (a.includes("DBDock") ? { code: 3, stdout: "", stderr: "" } : null) }, "pgrep error"],
    [{ pgrep: (a) => (a.includes("VoiceOver") ? ok("9\n") : null) }, "VoiceOver on"],
    [{ plutil: (a) => (a[1] === "DBDockLocalSigningIdentity" ? { code: 1, stdout: "", stderr: "" } : null) }, "no local marker"],
  ];
  for (const [overrides, label] of refusing) {
    const ctx = desktopCtx(overrides);
    assert.ok((await _internal.preflight(ctx)).length > 0, label);
  }
  const stateError = desktopCtx();
  stateError.sys.state.broken.add(`${QA_HOME}/${APP_STATE_PATHS[2]}`);
  assert.ok((await _internal.preflight(stateError)).some((p) => p.includes("could not be checked")));

  const held = desktopCtx({}, { [`${QA_HOME}/${LOCK_FILE}`]: "run=OTHER\n" });
  const problems = await _internal.preflight(held);
  assert.ok(problems[0].includes("another native run"));
  assert.ok(!held.sys.calls.some((c) => c.cmd === "security" || c.cmd === "pgrep"), "no probe without the lock");
  assert.equal(held.sys.store.get(`${QA_HOME}/${LOCK_FILE}`), "run=OTHER\n");
});

test("docker: remote overrides are refused before any docker call; the endpoint is pinned afterwards", async () => {
  for (const env of [{ DOCKER_HOST: "tcp://10.0.0.5:2376" }, { DOCKER_HOST: `unix://${SOCKET}` }, { DOCKER_CONTEXT: "remote" }]) {
    const { item, sys } = unattended("N4", { env });
    const result = await run(item, sys);
    assert.equal(result.status, "refused");
    assert.ok(!sys.calls.some((c) => c.cmd === DOCKER), JSON.stringify(env));
    assert.ok(!sys.calls.some((c) => c.cmd === "cargo"));
  }
  for (const endpoint of ["ssh://build@10.0.0.9", "tcp://127.0.0.1:2375", "unix:///tmp/not-a-socket"]) {
    const { item, sys } = unattended("N4", { world: { endpoint } });
    const result = await run(item, sys);
    assert.equal(result.status, "refused", endpoint);
    assert.deepEqual(sys.calls.filter((c) => c.cmd === DOCKER).map((c) => c.args[0]), ["context"], `${endpoint}: only the local context is read`);
  }
  const { item, sys } = unattended("N4");
  const result = await run(item, sys);
  assert.equal(result.status, "passed");
  const dockerCalls = sys.calls.filter((c) => c.cmd === DOCKER);
  assert.ok(!sys.calls.some((c) => c.cmd === "docker"), "never resolved through PATH at call time");
  for (const c of dockerCalls.slice(1)) assert.equal(c.env.DOCKER_HOST, `unix://${SOCKET}`, c.args.join(" "));
  assert.ok(dockerCalls.some((c) => c.args[0] === "rm"), "cleanup uses the pinned endpoint too");
});

test("docker isolation refuses missing images, query errors and leftovers", () => {
  assert.deepEqual(dockerEnvRefusals({}, DOCKER), []);
  assert.ok(dockerEnvRefusals({}, "").length);
  assert.deepEqual(dockerEndpointRefusals(`unix://${SOCKET}`, { socket: true }), []);
  assert.ok(dockerEndpointRefusals(`unix://${SOCKET}`, { socket: false }).length);
  assert.ok(dockerEndpointRefusals("npipe:////./pipe/docker", { socket: true }).length);
  const good = { images: { a: "present" }, leftovers: [] };
  assert.deepEqual(dockerRefusals(good, ["a"]), []);
  assert.ok(dockerRefusals({ ...good, images: { a: "missing" } }, ["a"]).length);
  assert.ok(dockerRefusals({ ...good, images: { a: "error" } }, ["a"]).length);
  assert.ok(dockerRefusals({ ...good, leftovers: null }, ["a"]).length);
  assert.ok(dockerRefusals({ ...good, leftovers: ["dbdock-native-old-pg"] }, ["a"]).length);
});

test("identity and desktop refusal tables", () => {
  const scope = grant(getItem("N1")).scope;
  const id = { username: QA, passwdHome: QA_HOME, envHome: QA_HOME, consoleUser: QA };
  assert.deepEqual(identityRefusals(id, scope), []);
  for (const patch of [{ username: "seven" }, { envHome: "/tmp" }, { consoleUser: "seven" }, { passwdHome: "/var/qa", envHome: "/var/qa" }]) {
    assert.ok(identityRefusals({ ...id, ...patch }, scope).length, JSON.stringify(patch));
  }
  const probe = {
    lockAcquired: true, accountMarker: QA, defaultKeychain: scope.testKeychain, searchList: [scope.testKeychain], keychainItemCount: 0,
    services: { "xyz.phpz.app.dbdock": "absent", "xyz.phpz.app.dbdock.ai": "absent" }, appBundleId: "xyz.phpz.app.dbdock",
    appLocalMarker: true, appExecutable: "/x", appRunning: "none", voiceOver: "none", existingState: [], stateErrors: [],
  };
  assert.deepEqual(desktopRefusals(probe, scope), []);
  for (const patch of [
    { lockAcquired: false }, { accountMarker: "" }, { searchList: null }, { keychainItemCount: null },
    { services: { "xyz.phpz.app.dbdock": "absent" } }, { appRunning: "error" }, { voiceOver: "error" }, { existingState: [APP_STATE_PATHS[6]] },
  ]) {
    assert.ok(desktopRefusals({ ...probe, ...patch }, scope).length, JSON.stringify(patch));
  }
});

// ---------------------------------------------------------------- unattended runs

test("an N4 run: read-only roles via stdin, session-bound cargo, no --nocapture, cleanup verified", async () => {
  const seen = [];
  const { item, sys } = unattended("N4", {
    world: {
      cargo: (name, args, opts, s) => {
        const session = s.store.get(`${opts.env.DBDOCK_NATIVE_RUN_DIR}/${SESSION_FILE}`);
        seen.push({ name, env: opts.env, session, args });
        return ok(passLine(name));
      },
    },
  });
  const result = await run(item, sys);
  assert.equal(result.status, "passed");
  const ro = "ab".repeat(12);
  const roleCalls = sys.calls.filter((c) => c.cmd === DOCKER && c.args[0] === "exec" && c.args.includes("-i"));
  assert.equal(roleCalls.length, 2);
  for (const c of roleCalls) {
    assert.ok(c.input.includes(ro), "the read-only password goes through stdin");
    assert.ok(!c.args.some((a) => a.includes(ro)), "never through argv");
  }
  assert.ok(roleCalls[0].input.includes("default_transaction_read_only = on"));
  assert.ok(roleCalls[1].input.includes("GRANT SELECT ON dbdock_test.*"));
  for (const s of seen) {
    assert.ok(!s.args.includes("--nocapture"));
    assert.match(s.env.DBDOCK_NATIVE_SESSION, /^N4:[0-9a-f]{64}$/);
    assert.equal(s.env.DBDOCK_NATIVE_GRANT, undefined);
    assert.equal(s.env.SSH_AUTH_SOCK, undefined);
    assert.match(s.session, /^item=N4\nkey=[0-9a-f]{64}\nexpires=\d+\nports=\d+,\d+\n$/);
    assert.equal(s.session.split("\n")[1], `key=${s.env.DBDOCK_NATIVE_SESSION.split(":")[1]}`);
  }
  const probe = seen.find((s) => s.name === "it::native_sql_probe");
  assert.equal(probe.env.DBDOCK_NATIVE_DB_USER, "native_ro");
  const reconnect = seen.find((s) => s.name.includes("postgres_reconnect"));
  assert.match(reconnect.env.DBDOCK_TEST_POSTGRES_URL, /^postgres:\/\/native_ro:/);
  assert.ok(!sys.store.has(`${result.runDir}/${SESSION_FILE}`), "the session ends with the run");
  assert.ok(!sys.dirs.has(`${result.runDir}/work`));
  const summary = sys.store.get(`${result.runDir}/summary.md`);
  assert.match(summary, new RegExp(`提交：${HEAD}`));
  assert.match(summary, /postgres:16-alpine@sha256:/);
  const steps = stepsOf(sys, result);
  assert.match(steps.cleanup.evidence.join("\n"), /container dbdock-native-.*-pg: removed/);
  const leaks = [...sys.store].filter(([path, text]) => path.startsWith("/repo/") && text.includes(TOKEN) || text.includes(ro)).map(([path]) => path);
  assert.deepEqual(leaks, [], "no secret in any written file");
});

test("zero matched tests fail, the full redacted output is kept and later steps do not run", async () => {
  const { item, sys } = unattended("N7", {
    world: {
      cargo: (name) => (name.includes("mysql_filtered")
        ? ok(`running 0 tests\npassword=${"ab".repeat(12)}\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 401 filtered out\n`)
        : ok(passLine(name))),
    },
  });
  const result = await run(item, sys);
  assert.equal(result.status, "failed");
  const steps = stepsOf(sys, result);
  assert.equal(steps["my-filtered"].status, "failed");
  assert.equal(steps["pg-transfer"].status, "not-run");
  assert.match(steps["pg-transfer"].evidence[0], /stopped after my-filtered/);
  const kept = sys.store.get(`${result.runDir}/evidence/my-filtered.txt`);
  assert.ok(kept.includes("0 passed") && !kept.includes("ab".repeat(12)));
});

test("a timeout fails the step, stops the loop and still cleans up", async () => {
  const { item, sys, world } = unattended("N4", {
    world: { cargo: (name) => (name === "it::native_sql_probe" ? { code: 124, stdout: "", stderr: "", timedOut: true } : ok(passLine(name))) },
  });
  const result = await run(item, sys);
  assert.equal(result.status, "failed");
  const steps = stepsOf(sys, result);
  assert.deepEqual(steps["sql-probe"].evidence.slice(0, 1), ["timed out"]);
  assert.equal(steps["pg-reconnect"].status, "not-run");
  assert.deepEqual(world.removed.map((n) => n.split("-").pop()).sort(), ["mysql", "pg"]);
});

test("SIGINT mid-step: the loop stops, children are killed, cleanup waits for the loop and runs once", async () => {
  let sys;
  const { item, world, sys: s } = unattended("N4", {
    world: {
      cargo: async (name, args, opts, fake) => {
        if (name !== "it::native_sql_probe") return ok(passLine(name));
        fake.events.push("cargo start");
        fake.proc.emit("SIGINT");
        await new Promise((r) => setTimeout(r, 20));
        fake.events.push("cargo end");
        return { code: 130, stdout: "", stderr: "", aborted: true };
      },
    },
    respond: (w) => (cmd, args, opts, fake) => {
      if (cmd === DOCKER && args[0] === "rm" && !fake.secondSignal) {
        fake.secondSignal = true;
        fake.proc.emit("SIGINT");
      }
      return w.respond(cmd, args, opts, fake);
    },
  });
  sys = s;
  const result = await run(item, sys);
  assert.deepEqual(sys.proc.exitCodes, [130], "exit once, even after a second Ctrl+C");
  assert.equal(sys.killed, 1);
  const end = sys.events.indexOf("cargo end");
  const firstRm = sys.events.findIndex((e) => e.startsWith("docker rm"));
  assert.ok(end >= 0 && firstRm > end, "no cleanup while the step is still running");
  assert.equal(world.removed.filter((n) => n.endsWith("-pg")).length, 1);
  const steps = stepsOf(sys, result);
  assert.equal(steps["pg-reconnect"].status, "not-run");
  assert.match(steps["pg-reconnect"].evidence[0], /interrupted \(SIGINT\)/);
  assert.match(sys.store.get(`${result.runDir}/summary.md`), /中断：SIGINT/);
  for (const e of ["SIGINT", "SIGTERM", "SIGHUP", "uncaughtException", "unhandledRejection", "beforeExit", "exit"]) assert.equal(sys.proc.listenerCount(e), 0, e);
});

test("beforeExit or an uncaught error during a run still cleans up and exits non-zero", async () => {
  for (const event of ["beforeExit", "uncaughtException"]) {
    const { item, world, sys } = unattended("N4", {
      world: {
        cargo: async (name, args, opts, fake) => {
          if (name === "it::native_sql_probe") {
            if (event === "beforeExit") fake.proc.emit(event);
            else fake.proc.emit(event, new Error("boom"));
            await new Promise((r) => setTimeout(r, 5));
          }
          return ok(passLine(name));
        },
      },
    });
    const result = await run(item, sys);
    assert.deepEqual(sys.proc.exitCodes, [1], event);
    assert.ok(world.removed.some((n) => n.endsWith("-pg")));
    assert.ok(sys.store.has(`${result.runDir}/summary.md`));
  }
});

test("N6: isolated SSH environment, pinned control for the refusal tests", async () => {
  const { item, sys } = unattended("N6", { env: { SSH_AUTH_SOCK: "/tmp/agent" } });
  const result = await run(item, sys);
  assert.equal(result.status, "passed");
  const work = `${result.runDir}/work`;
  const cargo = sys.calls.filter((c) => c.cmd === "cargo" && !c.args.includes("--no-run"));
  for (const c of cargo) {
    assert.equal(c.env.SSH_AUTH_SOCK, undefined);
    assert.equal(c.env.HOME, `${work}/home`);
    assert.equal(c.env.DBDOCK_NATIVE_PINNED_KNOWN_HOSTS, `${work}/ssh/known_hosts_pinned`);
  }
  const modes = cargo.filter((c) => c.args.includes("it::native_ssh_rejects_unpinned_host")).map((c) => c.env.DBDOCK_IT_KNOWN_HOSTS.split("_").pop());
  assert.deepEqual(modes, ["mismatch", "empty"]);
  const sshdRun = sys.calls.find((c) => c.cmd === DOCKER && c.args[0] === "run" && c.args.includes("dbdock-native-sshd:1"));
  assert.ok(sshdRun.args.includes("TUNNEL_PASSWORD") && !sshdRun.args.some((a) => a.startsWith("TUNNEL_PASSWORD=")));
  const privateRun = sys.calls.find((c) => c.cmd === DOCKER && c.args[0] === "run" && c.args.includes("native-redis"));
  assert.ok(!privateRun.args.includes("-p"));
});

// ---------------------------------------------------------------- cleanup ownership

test("ledger: ownership, query errors, read-back of containers and volumes", async () => {
  const state = new Map([["mine", { owner: NONCE, vols: ["v1"] }], ["theirs", { owner: "other", vols: [] }], ["stuck", { owner: NONCE, vols: [], stays: true }], ["leaky", { owner: NONCE, vols: ["v2"], leaks: true }]]);
  const docker = async (args) => {
    const name = args.at(-1);
    if (args[0] === "volume") return [...state.values()].some((c) => c.leaks && c.vols.includes(name)) ? ok("{}") : noSuch(name);
    if (name === "flaky") return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    const c = state.get(name);
    if (args[0] === "rm") {
      if (!c.stays) c.removed = true;
      return ok();
    }
    if (!c || c.removed) return noSuch(name);
    if (args.some((a) => a.includes(".Mounts"))) return ok(c.vols.join(" "));
    return ok(args.length === 2 ? "{}" : `${c.owner}\n`);
  };
  const sys = fakeSys({ files: { "/run/.dbdock-native-owner": "item=N4\nrun=R1\n", "/run/work/a": "1", "/elsewhere/b": "2" } });
  const ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops: { docker } });
  for (const id of ["mine", "theirs", "gone", "flaky", "stuck", "leaky"]) ledger.add({ kind: "container", name: id, id });
  ledger.add({ kind: "dir", path: "/run/work" });
  ledger.add({ kind: "dir", path: "/elsewhere" });
  const first = await ledger.cleanup();
  assert.equal(await ledger.cleanup(), first, "idempotent");
  const status = Object.fromEntries(first.map((c) => [c.name, c.status]));
  assert.equal(status.mine, "removed");
  assert.equal(status.theirs, "kept-unverified");
  assert.equal(status.gone, "absent");
  assert.equal(status.flaky, "error", "a failed query is never 'absent'");
  assert.match(status.stuck, /^error: container still listed/);
  assert.match(status.leaky, /^error: volume v2 remains/);
  assert.equal(status["/run/work"], "removed");
  assert.equal(status["/elsewhere"], "kept-unverified");
  assert.ok(sys.store.has("/elsewhere/b"));

  const foreign = fakeSys({ files: { "/run/.dbdock-native-owner": "run=OTHER\n", "/run/work/a": "1" } });
  const l2 = createLedger({ sys: foreign, runId: "R1", nonce: NONCE, runDir: "/run", home: "/h", ops: {} });
  l2.add({ kind: "dir", path: "/run/work" });
  assert.equal((await l2.cleanup())[0].status, "kept-unverified");
  assert.ok(foreign.store.has("/run/work/a"));
});

test("ledger: refuses late registrations once cleanup starts and reports them", async () => {
  const sys = fakeSys();
  let ledger;
  const slow = async () => {
    assert.throws(() => ledger.add({ kind: "listener", name: "late", close: async () => {} }), /cleanup already started/);
    return ok("t");
  };
  ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: "/h", ops: { pasteboard: slow } });
  ledger.add({ kind: "clipboard", name: "pasteboard", count: 7 });
  const out = await ledger.cleanup();
  assert.ok(ledger.closing);
  assert.deepEqual(out.at(-1), { kind: "listener", name: "late", status: "refused-after-close" });
  assert.throws(() => ledger.add({ kind: "dir", path: "/run/x" }));
});

test("ledger: clipboard, keychain, VoiceOver, app state, processes, session and lock stay within proof", async () => {
  const sys = fakeSys({
    files: {
      [`${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`]: "p",
      [`${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock/x`]: "c",
      [`${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock/y`]: "w",
      "/run/.dbdock-native-session": "item=N1",
      [`${QA_HOME}/${LOCK_FILE}`]: "run=R1\n",
      "/lock2": "run=OTHER\n",
    },
    respond: (cmd) => (cmd === "defaults" ? ok() : null),
  });
  sys.state.symlinks.add(`${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock`);
  let appState = "running";
  const ops = {
    pasteboard: async (args) => ok(args[1] === "7" ? "cleared" : "changed"),
    keychain: async (args) => ok({ a: "deleted", b: "absent" }[args[3]] ?? "error:-25308"),
    appCheck: async () => appState,
    voiceOverCheck: async () => "running",
  };
  const make = () => createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops });
  let ledger = make();
  ledger.add({ kind: "clipboard", name: "mine", count: 7 });
  ledger.add({ kind: "clipboard", name: "changed", count: 8 });
  for (const account of ["a", "b", "c"]) ledger.add({ kind: "keychain-item", keychain: "k", service: "s", account, label: account });
  ledger.add({ kind: "voiceover", name: "VoiceOver" });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist` });
  ledger.add({ kind: "session", path: "/run/.dbdock-native-session" });
  ledger.add({ kind: "lock", path: "/lock2", content: "run=R1\n" });
  const first = await ledger.cleanup();
  const by = (name) => first.find((c) => c.name === name).status;
  assert.equal(first[0].kind, "session", "the session is invalidated first");
  assert.equal(by("mine"), "removed");
  assert.equal(by("changed"), "kept-unverified", "someone else's clipboard content is left alone");
  assert.deepEqual(["a", "b", "c"].map(by), ["removed", "absent", "error: keychain helper error:-25308"]);
  assert.equal(by("VoiceOver"), "kept-unverified");
  assert.equal(by(`${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`), "kept-unverified", "never while an instance runs");
  assert.ok(sys.store.has(`${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`));
  assert.ok(!sys.calls.some((c) => c.cmd === "defaults"));
  assert.equal(by("/lock2"), "kept-unverified");
  assert.equal(first.at(-1).kind, "lock", "the lock is released last");

  appState = "none";
  ledger = make();
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist` });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock` });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock` });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Other/thing` });
  ledger.add({ kind: "lock", path: `${QA_HOME}/${LOCK_FILE}`, content: "run=R1\n" });
  const second = Object.fromEntries((await ledger.cleanup()).map((c) => [c.name, c.status]));
  assert.equal(second[`${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`], "removed");
  assert.ok(sys.calls.some((c) => c.cmd === "defaults" && c.args.join(" ") === "delete xyz.phpz.app.dbdock"));
  assert.equal(second[`${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock`], "removed");
  assert.equal(second[`${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock`], "kept-unverified", "symlinks are not followed");
  assert.equal(second[`${QA_HOME}/Library/Other/thing`], "kept-unverified");
  assert.equal(second[`${QA_HOME}/${LOCK_FILE}`], "removed");

  appState = "error";
  ledger = make();
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock` });
  assert.match((await ledger.cleanup())[0].status, /^error/);

  const procSys = fakeSys();
  procSys.alive.add(77);
  procSys.processPath = async () => "/Applications/Other.app/Contents/MacOS/Other";
  procSys.kill = async () => {};
  const l3 = createLedger({ sys: procSys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops });
  l3.add({ kind: "process", pid: 77, exe: "/x/DBDock" });
  assert.equal((await l3.cleanup())[0].status, "kept-unverified", "never signals a process it cannot identify");
  procSys.processPath = async () => "/x/DBDock";
  const l4 = createLedger({ sys: procSys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops });
  l4.add({ kind: "process", pid: 77, exe: "/x/DBDock" });
  assert.match((await l4.cleanup())[0].status, /did not exit/);
});

// ---------------------------------------------------------------- manual steps

function manualCtx({ prompts = [], respond = () => null, scope = {}, windows } = {}) {
  const sys = fakeSys({
    prompts,
    respond: (cmd, args, opts) => {
      if (cmd === "/work/bin/windows") return windows ? ok(JSON.stringify(windows.shift())) : { code: 1, stdout: "", stderr: "" };
      if (cmd === "/work/bin/pasteboard") return ok("41\n");
      return respond(cmd, args, opts);
    },
  });
  const ctx = {
    sys, scope, work: "/work", home: QA_HOME, appPid: 4242, signal: new AbortController().signal, listeners: {}, listenerMarks: {},
    windowRefs: { main: 10 }, bin: { windows: "/work/bin/windows", pasteboard: "/work/bin/pasteboard" },
    words: { sqlite: "tamiro", pg: "bakelo", redis: "sunori", down: "kivela", key: "dorapu", challenge: "zefagu" },
    secrets: { n3: "n3-synthetic" }, expected: expectedOutputs({ nonce: "kabc", filterK: 50 }), uid: 502, user: QA,
  };
  ctx.clipboardEntry = { kind: "clipboard", count: 40 };
  return ctx;
}

test("manual steps: skip, silence and wrong answers never pass; raw answers are never stored", async () => {
  const item = getItem("N2");
  const step = item.steps.find((s) => s.id === "grid-rows-copy");
  const want = expectedOutputs({ nonce: "kabc", filterK: 50 }).clipboard["rows-1-3"];
  const pb = (text) => (cmd) => (cmd === "pbpaste" ? ok(text) : null);
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: ["s"] }), step.action, step)).status, "not-run");
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: [null] }), step.action, step)).status, "not-run");
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: ["f"] }), step.action, step)).status, "failed");
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: [""], respond: pb("other") }), step.action, step)).status, "failed");
  const ctx = manualCtx({ prompts: [""], respond: pb(want) });
  const right = await _internal.HANDLERS.manual(ctx, step.action, step);
  assert.equal(right.status, "passed", right.evidence.join("; "));
  assert.equal(ctx.clipboardEntry.count, 41, "cleanup will only clear the content this run verified");

  const listener = getItem("N1").steps.find((s) => s.id === "listener-release");
  const live = { windows: 1, ids: [10], frontmost: true };
  for (const answer of ["不是", "1 2", "Query 2", "2", " 1x"]) {
    const r = await _internal.HANDLERS.manual(manualCtx({ prompts: ["", answer], windows: [live] }), listener.action, listener);
    assert.equal(r.status, "failed", answer);
    assert.ok(!r.evidence.join(" ").includes(answer.trim()) || /^\d$/.test(answer.trim()), "free text is not kept");
  }
  const good = await _internal.HANDLERS.manual(manualCtx({ prompts: ["", "1"], windows: [live] }), listener.action, listener);
  assert.equal(good.status, "passed", good.evidence.join("; "));
  assert.ok(good.evidence.includes("manual-witness"));

  const close = getItem("N1").steps.find((s) => s.id === "settings-close-focus");
  const wrong = await _internal.HANDLERS.manual(manualCtx({ prompts: ["", "secret-guess"], windows: [live] }), close.action, close);
  assert.equal(wrong.status, "failed");
  assert.ok(!wrong.evidence.join(" ").includes("secret-guess"));
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: ["", "TAMIRO"], windows: [live] }), close.action, close)).status, "passed");
});

test("timed sampling: window identity, not counts; focus is sampled while the operator is in the app", async () => {
  const N1 = getItem("N1");
  const open = N1.steps.find((s) => s.id === "settings-menu");
  const ctx = manualCtx({ prompts: [""], windows: [{ windows: 2, ids: [20, 10], frontmost: true }] });
  assert.equal((await _internal.HANDLERS.manual(ctx, open.action, open)).status, "passed");
  assert.equal(ctx.windowRefs.settings, 20);
  assert.ok(ctx.sys.calls.find((c) => c.cmd === "prompt").args[0].includes("开始计时"));

  const reuse = N1.steps.find((s) => s.id === "settings-reuse");
  const replaced = { ...ctx, sys: manualCtx({ prompts: [""], windows: [{ windows: 2, ids: [30, 10], frontmost: true }] }).sys };
  assert.equal((await _internal.HANDLERS.manual(replaced, reuse.action, reuse)).status, "failed", "same count, different window");
  const wrongFront = { ...ctx, sys: manualCtx({ prompts: [""], windows: [{ windows: 2, ids: [10, 20], frontmost: true }] }).sys };
  assert.equal((await _internal.HANDLERS.manual(wrongFront, reuse.action, reuse)).status, "failed");
  const background = { ...ctx, sys: manualCtx({ prompts: [""], windows: [{ windows: 2, ids: [20, 10], frontmost: false }] }).sys };
  assert.equal((await _internal.HANDLERS.manual(background, reuse.action, reuse)).status, "failed");
  const two = { ...ctx, sys: manualCtx({ prompts: [""], windows: [{ windows: 3, ids: [21, 20, 10], frontmost: true }] }).sys };
  assert.equal((await _internal.HANDLERS.manual(two, open.action, open)).status, "failed", "two new windows is a duplicate");
});

test("VoiceOver capture only with authorization and only while DBDock is frontmost", async () => {
  const step = getItem("N5").steps.find((s) => s.id === "vo-grid-selection");
  const noCapture = manualCtx({ prompts: ["", "3"], windows: [{ windows: 1, ids: [10], frontmost: true }] });
  const r1 = await _internal.HANDLERS.manual(noCapture, step.action, step);
  assert.equal(r1.status, "passed");
  assert.ok(!noCapture.sys.calls.some((c) => c.cmd === "osascript"));
  assert.ok(r1.evidence.some((e) => e.includes("manual witness only")));

  const away = manualCtx({ prompts: ["", "3"], scope: { voiceOverCapture: true }, windows: [{ windows: 1, ids: [10], frontmost: false }] });
  assert.equal((await _internal.HANDLERS.manual(away, step.action, step)).status, "failed");
  assert.ok(!away.sys.calls.some((c) => c.cmd === "osascript"), "never captures another app's speech");

  const spoken = "3 rows selected secret-text";
  const captured = manualCtx({
    prompts: ["", "3"], scope: { voiceOverCapture: true }, windows: [{ windows: 1, ids: [10], frontmost: true }],
    respond: (cmd) => (cmd === "osascript" ? ok(spoken) : null),
  });
  const r3 = await _internal.HANDLERS.manual(captured, step.action, step);
  assert.equal(r3.status, "passed");
  assert.ok(!r3.evidence.join(" ").includes("secret-text"), "captured speech is compared, not stored");
});

test("listener checks count per phase, including late connections between phases", async () => {
  const stats = { accepts: 0, passwords: [] };
  const n3 = getItem("N3");
  const deny = n3.steps.find((s) => s.id === "deny");
  const allow = n3.steps.find((s) => s.id === "allow-once");
  const ctx = manualCtx({ prompts: ["", "dbdock-native-test", "1"] });
  ctx.scope = { testKeychain: `${QA_HOME}/Library/Keychains/dbdock-native-test.keychain-db` };
  ctx.listeners.pg = { stats: () => ({ accepts: stats.accepts, passwords: [...stats.passwords] }) };
  ctx.listenerMarks.pg = { accepts: 0, passwords: 0 };
  assert.equal((await _internal.HANDLERS.manual(ctx, deny.action, deny)).status, "passed");

  // A connection that lands after the deny phase ended is still attributed to the next phase.
  stats.accepts++;
  ctx.sys = manualCtx({ prompts: ["", "dbdock-native-test", "1"] }).sys;
  assert.equal((await _internal.HANDLERS.manual(ctx, deny.action, deny)).status, "failed");

  stats.accepts++;
  stats.passwords.push("wrong");
  stats.passwords.push("n3-synthetic");
  ctx.sys = manualCtx({ prompts: ["", "zefagu"] }).sys;
  const mixed = await _internal.HANDLERS.manual(ctx, allow.action, allow);
  assert.equal(mixed.status, "failed", "every password in the phase must match");
  stats.accepts++;
  stats.passwords.push("n3-synthetic");
  ctx.sys = manualCtx({ prompts: ["", "zefagu"] }).sys;
  const clean = await _internal.HANDLERS.manual(ctx, allow.action, allow);
  assert.equal(clean.status, "passed", clean.evidence.join("; "));
  assert.ok(!clean.evidence.join(" ").includes("n3-synthetic"));
});

test("clipboard writes register only after their own read-back", async () => {
  const ctx = manualCtx({ respond: (cmd) => (cmd === "pbcopy" ? ok() : cmd === "pbpaste" ? ok("not ours") : null) });
  delete ctx.clipboardEntry;
  const added = [];
  ctx.ledger = { add: (e) => (added.push(e), e) };
  assert.equal((await _internal.HANDLERS["clipboard-set"](ctx, { value: "sentinel" })).status, "failed");
  assert.deepEqual(added, []);
  const good = manualCtx({ respond: (cmd) => (cmd === "pbcopy" ? ok() : cmd === "pbpaste" ? ok(ctx.expected.clipboard.filter) : null) });
  delete good.clipboardEntry;
  good.ledger = { add: (e) => (added.push(e), e) };
  assert.equal((await _internal.HANDLERS["clipboard-set"](good, { value: "filter" })).status, "passed");
  assert.deepEqual(added.map((e) => [e.kind, e.count]), [["clipboard", 41]]);
});

// ---------------------------------------------------------------- real readline, fake TTY, real process groups

function fakeTty() {
  const input = new PassThrough();
  input.isTTY = true;
  input.modes = [];
  input.setRawMode = (mode) => {
    input.modes.push(mode);
    input.isRaw = mode;
    return input;
  };
  const output = new PassThrough();
  output.isTTY = true;
  output.columns = 80;
  output.resume();
  return { input, output };
}

test("readline prompt: Ctrl+C becomes SIGINT, raw mode is restored, deadlines and EOF resolve null", async () => {
  const { input, output } = fakeTty();
  const interrupts = [];
  const pending = ask({ input, output, question: "Type: ", onInterrupt: (name) => interrupts.push(name) });
  input.write("\x03");
  assert.equal(await pending, null);
  assert.deepEqual(interrupts, ["SIGINT"]);
  assert.equal(input.modes[0], true);
  assert.equal(input.modes.at(-1), false, "the terminal leaves raw mode after each question");

  const next = ask({ input, output, question: "Again: " });
  input.write("RUN N4 abcdef\r");
  assert.equal(await next, "RUN N4 abcdef");

  assert.equal(await ask({ input, output, question: "Slow: ", timeoutMs: 20 }), null);
  const controller = new AbortController();
  const aborted = ask({ input, output, question: "Abort: ", signal: controller.signal });
  controller.abort();
  assert.equal(await aborted, null);
  const eof = ask({ input, output, question: "EOF: " });
  input.end();
  assert.equal(await eof, null);
});

test("createSystem prompt turns Ctrl+C into a real SIGINT for the run's handlers", async () => {
  const { input, output } = fakeTty();
  const sys = createSystem({ stdin: input, stdout: output });
  let received = 0;
  const handler = () => received++;
  process.on("SIGINT", handler);
  try {
    const answer = sys.prompt("Confirm: ");
    input.write("\x03");
    assert.equal(await answer, null);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(received, 1);
  } finally {
    process.off("SIGINT", handler);
  }
});

test("exec timeouts and killAll stop the whole child process group", async () => {
  const sys = createSystem({ stdin: new PassThrough(), stdout: new PassThrough() });
  const timed = await sys.exec("/bin/sh", ["-c", "sleep 30 & echo $!; wait"], { timeoutMs: 300 });
  assert.equal(timed.code, 124);
  const grandchild = Number(timed.stdout.trim());
  assert.ok(grandchild > 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await sys.isAlive(grandchild), false, "the grandchild died with the group");

  const running = sys.exec("/bin/sh", ["-c", "sleep 30 & wait"], { timeoutMs: 60000 });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(await sys.killAll(), []);
  assert.notEqual((await running).code, 0);

  const controller = new AbortController();
  const aborted = sys.exec("/bin/sh", ["-c", "sleep 30"], { signal: controller.signal });
  controller.abort();
  const r = await aborted;
  assert.equal(r.code, 130);
  assert.equal(r.aborted, true);
});

// ---------------------------------------------------------------- reports, redaction, fixtures

test("reports: empty evidence fails, preflight counts, non-passes never pass", () => {
  const item = getItem("N7");
  const report = createReport({ item, runId: "r", redact: (x) => x });
  report.record("pg", "passed", []);
  assert.deepEqual(report.get("pg"), { status: "failed", evidence: ["no evidence recorded"] });
  report.record("pg", "passed", ["  "]);
  assert.equal(report.get("pg").status, "failed");
  const all = (status) => new Map([["preflight", { status, evidence: ["x"] }], ...item.steps.map((s) => [s.id, { status, evidence: ["x"] }]), ["cleanup", { status, evidence: ["x"] }]]);
  assert.equal(verdict(item, all("passed")), "passed");
  const noPreflight = all("passed");
  noPreflight.delete("preflight");
  assert.equal(verdict(item, noPreflight), "incomplete");
  const skipped = all("passed");
  skipped.set("pg-filtered", { status: "not-run", evidence: [] });
  assert.equal(verdict(item, skipped), "incomplete");
  const failedCleanup = all("passed");
  failedCleanup.set("cleanup", { status: "failed", evidence: [] });
  assert.equal(verdict(item, failedCleanup), "failed");
  const summary = renderSummary({ item, runId: "r", results: skipped, verdict: "incomplete", startedAt: "a", finishedAt: "b", build: { commit: HEAD, images: {} } });
  assert.match(summary, /未完成（不算通过）/);
  assert.match(summary, new RegExp(HEAD));
});

test("failure evidence is preserved redacted before cleanup removes the work directory", async () => {
  const item = getItem("N1");
  const sys = fakeSys({ files: { "/run/work/app.log": "connect password=hunter22 to 10.2.3.4", "/run/work/files/filtered.json": "{\"rows\":[]}" } });
  const redact = createRedactor({ secrets: ["hunter22"] });
  await _internal.preserveEvidence({ item, sys, work: "/run/work", runDir: "/run", report: createReport({ item, runId: "r", redact }) });
  const text = sys.store.get("/run/evidence/app.log");
  assert.ok(text.includes("connect") && !text.includes("hunter22") && !text.includes("10.2.3.4"));
  assert.equal(sys.store.get("/run/evidence/files/filtered.json"), "{\"rows\":[]}");
});

test("redaction removes secrets, keys, credentials and user paths", () => {
  const redact = createRedactor({ secrets: ["s3cr3t-value"], home: "/Users/seven" });
  const text = [
    "pw s3cr3t-value here",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    "postgres://native_ro:hunter22@127.0.0.1:5432/postgres",
    "MYSQL_PWD=abc123 password: zzz",
    "/Users/seven/.cargo",
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabcdefghijklmnop",
    "peer 203.0.113.9 and 127.0.0.1",
  ].join("\n");
  const out = redact(text);
  for (const leaked of ["s3cr3t-value", "abc\n", "hunter22", "abc123", "zzz", "/Users/seven", "AAAAC3Nza", "203.0.113.9"]) assert.ok(!out.includes(leaked), leaked);
  assert.ok(out.includes("127.0.0.1") && out.includes("~/.cargo"));
});

test("cargo output must name the test and report exactly one pass", () => {
  const name = "it::native_sql_probe";
  assert.ok(cargoPassed(passLine(name), name));
  assert.ok(!cargoPassed("test result: ok. 0 passed; 0 failed; 0 ignored;", name));
  assert.ok(!cargoPassed(`test ${name} ... ignored\ntest result: ok. 0 passed; 0 failed; 1 ignored;`, name));
  assert.ok(!cargoPassed(`test ${name} ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 0 ignored;`, name));
  assert.ok(!cargoPassed(passLine("it::other"), name));
});

test("synthetic expectations: TSV, full-row filtered export, random threshold, words and vaults", () => {
  const rows = syntheticRows();
  assert.equal(rows.length, 1200);
  const out = expectedOutputs({ nonce: "kabc", filterK: 47 });
  assert.equal(out.clipboard["rows-1-3"], "1\titem-0001\t37\tnote-1\n3\titem-0003\t10\tnote-3");
  assert.equal(out.clipboard["range-2-4"], '"tab\there ""q"""\t74\nitem-0003\t10\nitem-0004\t47');
  assert.equal(out.clipboard.filter, "qty >= 47");
  assert.equal(tsv([[10, "x", 1, null]]), "10\tx\t1\t");
  assert.deepEqual(out.json["selection-1-3"].rows, rows.slice(0, 3));
  assert.ok(out.filtered.rows.length > 500 && out.filtered.rows.every((r) => r.length === 4 && r[2] >= 47));
  for (const hex of ["0000", "ffff", "1234", "abcd"]) {
    const k = filterThreshold(hex);
    assert.ok(k >= 40 && k <= 55);
  }
  assert.match(challengeWord("0123456789abcdef"), /^([bdfgklmnprstvz][aeiou]){3}$/);
  const vault = JSON.parse(syntheticVault({ a: null, b: "pw" }));
  assert.deepEqual(vault, { version: 1, secrets: { a: { password: null, ssh_password: null, ssh_passphrase: null }, b: { password: "pw", ssh_password: null, ssh_passphrase: null } } });
});

test("the PostgreSQL stand-in declines TLS, asks for a cleartext password and refuses with the challenge", () => {
  const state = { buffer: Buffer.alloc(0), stage: "startup", message: "native fixture refuses zefagu" };
  const ssl = Buffer.alloc(8);
  ssl.writeInt32BE(8, 0);
  ssl.writeInt32BE(80877103, 4);
  const params = Buffer.from("user\0native\0database\0native\0\0");
  const startup = Buffer.alloc(8 + params.length);
  startup.writeInt32BE(startup.length, 0);
  startup.writeInt32BE(196608, 4);
  params.copy(startup, 8);
  const first = pgFixtureFeed(state, Buffer.concat([ssl, startup.subarray(0, 10)]));
  assert.deepEqual(first.replies.map((b) => b.toString("latin1")), ["N"]);
  const second = pgFixtureFeed(state, startup.subarray(10));
  assert.deepEqual([...second.replies[0]], [0x52, 0, 0, 0, 8, 0, 0, 0, 3]);
  const secret = Buffer.from("n3-synthetic\0");
  const head = Buffer.alloc(5);
  head.write("p", 0);
  head.writeInt32BE(secret.length + 4, 1);
  const third = pgFixtureFeed(state, Buffer.concat([head, secret]));
  assert.equal(third.password, "n3-synthetic");
  assert.equal(third.end, true);
  assert.ok(third.replies.at(-1).toString("latin1").includes("native fixture refuses zefagu"));
});

// ---------------------------------------------------------------- static guards

async function sourceFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(path)));
    else out.push(path);
  }
  return out;
}

test("static guards: no global input, screenshots, user keychain or SSH state; secrets stay off argv", async () => {
  const files = await sourceFiles(NATIVE);
  const banned = [
    "System Events", "keystroke", "key code", "cliclick", "CGEventPost", "CGEventCreate", "login.keychain", '"default-keychain", "-s"',
    '"list-keychains", "-s"', "SSH_AUTH_SOCK:", "os.homedir", "--pull=always", "docker pull", "docker build", "screencapture",
    "add-generic-password", '"-w"', "screenshots", "DBDOCK_NATIVE_GRANT", "--nocapture",
  ];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const word of banned) {
      if (word === "docker build" && file.endsWith("Dockerfile")) continue;
      assert.ok(!text.includes(word), `${file} contains ${word}`);
    }
    if (!file.endsWith("items.mjs") && !file.endsWith("sshd_config") && !file.endsWith("entrypoint.sh")) {
      assert.ok(!/~\/\.ssh|\/\.ssh\//.test(text), `${file} references ~/.ssh`);
    }
    if (file.endsWith(".mjs")) {
      const allowed = { "node:readline": ["prompt.mjs"], "node:child_process": ["sys.mjs"], "node:net": ["sys.mjs"], "node:sqlite": ["sys.mjs"] };
      for (const [mod, owners] of Object.entries(allowed)) {
        if (owners.some((o) => file.endsWith(`/${o}`))) continue;
        assert.ok(!new RegExp(`(from|import\\()\\s*"${mod}"`).test(text), `${file} imports ${mod}`);
      }
    }
  }
  const cli = await readFile(join(NATIVE, "cli.mjs"), "utf8");
  assert.ok(!/^import .*(runner|sys)\.mjs/m.test(cli), "cli loads the runtime only for run");
});

test("installs, CI and the default test gate never reach native items", async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  for (const [name, script] of Object.entries(pkg.scripts)) {
    assert.ok(!/^(pre|post)|^prepare$|^install$/.test(name) || !script.includes("native"), name);
    if (name !== "native:plan") assert.ok(!script.includes("scripts/native"), `${name} must not call the harness`);
  }
  assert.equal(pkg.scripts["native:plan"], "node scripts/native/cli.mjs plan");
  const ci = await readFile(join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.ok(!ci.includes("scripts/native") && !ci.includes("DBDOCK_NATIVE") && !ci.includes("--ignored"));
  const ignore = await readFile(join(ROOT, ".gitignore"), "utf8");
  assert.match(ignore, /^\/native\/$/m);
});
