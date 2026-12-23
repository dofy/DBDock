// Offline checks for scripts/native: guards, isolation, reports and redaction.
// Every system call goes to an in-memory fake; nothing native runs here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { main } from "../scripts/native/cli.mjs";
import { APP_STATE_PATHS, GROUPS, ITEMS, getItem } from "../scripts/native/lib/items.mjs";
import {
  GRANT_ENV, REQUIRED_ACKS, ambientRefusals, checkAuthorization, confirmPhrase, desktopRefusals, digest, dockerRefusals,
} from "../scripts/native/lib/guard.mjs";
import { createRedactor } from "../scripts/native/lib/redact.mjs";
import { cargoPassed, renderSummary, verdict } from "../scripts/native/lib/report.mjs";
import { createLedger, installInterruptHandlers } from "../scripts/native/lib/resources.mjs";
import { runItem, _internal } from "../scripts/native/lib/runner.mjs";
import { expectedOutputs, syntheticRows, tsv } from "../scripts/native/lib/fixtures.mjs";
import { pgFixtureFeed } from "../scripts/native/lib/pgfixture.mjs";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const NATIVE = join(ROOT, "scripts/native");
const NOW = Date.parse("2026-12-24T02:00:00Z");
const TOKEN = "0123456789abcdef0123456789abcdef";

function grant(item, overrides = {}) {
  const scope = { group: item.group };
  if (item.group === "mac-idle") {
    scope.testAccount = "dbdock-native-qa";
    scope.app = "/Users/dbdock-native-qa/Applications/DBDock.app";
    scope.testKeychain = "/Users/dbdock-native-qa/Library/Keychains/dbdock-native-test.keychain-db";
    if (item.id === "N2") scope.clipboard = true;
  }
  return {
    item: item.id,
    grantedBy: "owner",
    approvedVia: "PM",
    notBefore: "2026-12-24T00:00:00Z",
    expiresAt: "2026-12-24T12:00:00Z",
    token: TOKEN,
    scope,
    acknowledgements: [...REQUIRED_ACKS],
    ...overrides,
  };
}

/** In-memory system. `exec` answers come from `respond`; unknown commands fail. */
function fakeSys({ env = {}, isTTY = true, platform = "darwin", prompts = [], respond = () => null, files = {} } = {}) {
  const store = new Map(Object.entries(files));
  const dirs = new Set(["/"]);
  const calls = [];
  const writes = [];
  const proc = new EventEmitter();
  proc.exitCodes = [];
  proc.exit = (code) => proc.exitCodes.push(code);
  let clock = NOW;
  const addDirs = (path) => {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/") || "/");
  };
  for (const path of store.keys()) addDirs(path.slice(0, path.lastIndexOf("/")));
  const sys = {
    env: { PATH: "/usr/bin:/bin", HOME: "/Users/tester", ...env },
    platform,
    isTTY,
    proc,
    calls,
    writes,
    store,
    dirs,
    now: () => (clock += 1000),
    random: (bytes) => "ab".repeat(bytes),
    userInfo: () => ({ username: "tester", uid: 501 }),
    sleep: async () => {},
    out: () => {},
    prompt: async (question) => {
      calls.push({ cmd: "prompt", args: [question] });
      return prompts.length ? prompts.shift() : "";
    },
    async exec(cmd, args = [], opts = {}) {
      calls.push({ cmd, args, env: opts.env });
      const r = await respond(cmd, args, opts);
      return r ?? { code: 1, stdout: "", stderr: `no fake for ${cmd}` };
    },
    spawnApp: async () => {
      throw new Error("no app in tests");
    },
    isAlive: async () => false,
    processPath: async () => "",
    kill: async () => {},
    fs: {
      exists: async (p) => store.has(p) || dirs.has(p),
      readFile: async (p) => {
        if (!store.has(p)) throw new Error(`ENOENT ${p}`);
        return store.get(p);
      },
      writeFile: async (p, data) => {
        writes.push(p);
        addDirs(p.slice(0, p.lastIndexOf("/")));
        store.set(p, String(data));
      },
      mkdir: async (p) => {
        writes.push(p);
        addDirs(p);
      },
      readdir: async (p) => {
        if (!dirs.has(p)) throw new Error(`ENOENT ${p}`);
        const names = new Set();
        for (const key of [...store.keys(), ...dirs]) {
          if (key.startsWith(`${p}/`)) names.add(key.slice(p.length + 1).split("/")[0]);
        }
        return [...names];
      },
      rm: async (p) => {
        for (const key of [...store.keys()]) if (key === p || key.startsWith(`${p}/`)) store.delete(key);
        for (const key of [...dirs]) if (key === p || key.startsWith(`${p}/`)) dirs.delete(key);
      },
      chmod: async () => {},
    },
    sqliteSeed: async () => 1200,
    readBanner: async () => "SSH-2.0-OpenSSH",
    fakePostgres: async () => ({ port: 1, stats: () => ({ accepts: 0, passwords: [] }), close: async () => {} }),
  };
  return sys;
}

const NONCE = "ab".repeat(8);
const passLine = (name) => `test ${name} ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 400 filtered out; finished in 1.2s\n`;

/** Docker and cargo answers for an unattended run where everything works. */
function unattendedResponder({ cargo } = {}) {
  const removed = [];
  const respond = (cmd, args) => {
    if (cmd === "docker") {
      const [sub] = args;
      if (sub === "context") return { code: 0, stdout: "unix:///var/run/docker.sock\n", stderr: "" };
      if (sub === "image") return { code: 0, stdout: "[]", stderr: "" };
      if (sub === "ps") return { code: 0, stdout: "", stderr: "" };
      if (sub === "run") return { code: 0, stdout: "id\n", stderr: "" };
      if (sub === "inspect") {
        const name = args.at(-1);
        return removed.includes(name) ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: `${NONCE}\n`, stderr: "" };
      }
      if (sub === "port") {
        const name = args[1];
        const port = { pg: 5432, mysql: 3306, mongo: 27017, redis: 6379, sshd: 22 }[name.split("-").pop()];
        if (name.endsWith("redis-private")) return { code: 0, stdout: "", stderr: "" };
        return { code: 0, stdout: `${port}/tcp -> 127.0.0.1:${50000 + port % 1000}\n`, stderr: "" };
      }
      if (sub === "exec") {
        const tool = args.find((a) => ["pg_isready", "mysql", "mongosh", "redis-cli", "test", "cat"].includes(a));
        if (tool === "mongosh") return { code: 0, stdout: "1\n", stderr: "" };
        if (tool === "redis-cli") return { code: 0, stdout: "PONG\n", stderr: "" };
        if (tool === "cat") return { code: 0, stdout: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyHostKeyHostKeyHostKey root@x\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      }
      if (sub === "network") {
        if (args[1] === "inspect") {
          const name = args.at(-1);
          if (removed.includes(name)) return { code: 1, stdout: "", stderr: "" };
          return { code: 0, stdout: args.includes("{{.Internal}}") ? "true\n" : `${NONCE}\n`, stderr: "" };
        }
        if (args[1] === "rm") removed.push(args[2]);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (sub === "rm") {
        removed.push(args.at(-1));
        return { code: 0, stdout: "", stderr: "" };
      }
    }
    if (cmd === "cargo") {
      if (args.includes("--no-run")) return { code: 0, stdout: "", stderr: "Finished\n" };
      const name = args[args.indexOf("--lib") + 1];
      return cargo ? cargo(name, args) : { code: 0, stdout: passLine(name), stderr: "" };
    }
    if (cmd === "ssh-keygen") return { code: 0, stdout: "", stderr: "" };
    return null;
  };
  return { respond, removed };
}

function withKeyFiles(sys) {
  const original = sys.exec.bind(sys);
  sys.exec = async (cmd, args, opts) => {
    const r = await original(cmd, args, opts);
    if (cmd === "ssh-keygen") {
      const path = args[args.indexOf("-f") + 1];
      await sys.fs.writeFile(path, "private");
      await sys.fs.writeFile(`${path}.pub`, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherOtherOtherOtherOther dbdock-native");
    }
    return r;
  };
  return sys;
}

const runEnv = (item) => ({ [GRANT_ENV]: `${item.id}:${TOKEN}` });
const authFile = (item, record = grant(item)) => ({ "/tmp/grant.json": JSON.stringify(record) });

test("plan and template only print and never load the runtime", async () => {
  const lines = [];
  const loadRuntime = () => {
    throw new Error("runtime must not load for plan");
  };
  assert.equal(await main(["plan"], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main(["plan", "N2", "--json"], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main(["template", "N3"], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main([], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main(["plan", "N9"], { out: (l) => lines.push(l), loadRuntime }), 2);
  const text = lines.join("\n");
  for (const item of ITEMS) assert.match(text, new RegExp(`-- ${item.id} `));
  for (const label of ["窗口", "焦点", "钥匙串提示/访问", "剪贴板", "文件"]) assert.ok(text.includes(`${label}:`));
  const json = JSON.parse(lines[1]);
  assert.equal(json.dryRun, true);
  assert.deepEqual(json.items.map((i) => i.id), ["N2"]);
});

test("run without a valid item never loads the runtime", async () => {
  const loadRuntime = () => {
    throw new Error("runtime must not load");
  };
  assert.equal(await main(["run"], { out: () => {}, loadRuntime }), 2);
  assert.equal(await main(["run", "--item", "N4", "--item2"], { out: () => {}, loadRuntime }), 2);
});

test("items follow §8, declare every step field and group by actual reach", async () => {
  const doc = await readFile(join(ROOT, "docs/ui-upgrade/regression-1.5.0.md"), "utf8");
  const section = doc.slice(doc.indexOf("## 八、"));
  assert.deepEqual(ITEMS.map((i) => i.id), ["N1", "N2", "N3", "N4", "N5", "N6", "N7"]);
  for (const item of ITEMS) {
    const row = section.split("\n").find((l) => l.startsWith(`| ${item.id} `));
    assert.ok(row?.includes(item.section8.split("。")[0]), `${item.id} §8 text`);
    assert.ok(GROUPS[item.group].items.includes(item.id));
    for (const step of item.steps) {
      for (const field of ["id", "title", "input", "expected", "verify", "cleanup"]) assert.ok(step[field], `${item.id}/${step.id} ${field}`);
      assert.ok(_internal.HANDLERS[step.action.type], `${item.id}/${step.id} handler`);
      for (const check of [...(step.action.checks ?? []), ...(step.action.afterChecks ?? [])]) {
        assert.ok(_internal.CHECKS[check.type], `${item.id}/${step.id} check ${check.type}`);
      }
    }
    assert.equal(new Set(item.steps.map((s) => s.id)).size, item.steps.length, `${item.id} unique step ids`);
    if (item.group === "unattended") {
      for (const key of ["windows", "focus", "keychain", "clipboard", "accessibility"]) assert.deepEqual(item.touches[key], [], `${item.id} ${key}`);
      assert.ok(!item.steps.some((s) => s.kind === "manual"));
    } else {
      assert.ok(item.touches.windows.length && item.touches.focus.length);
    }
  }
  assert.deepEqual(GROUPS.unattended.items, ["N4", "N6", "N7"]);
  assert.deepEqual(GROUPS["mac-idle"].items, ["N1", "N2", "N3", "N5"]);
});

test("1.6 scenarios are covered: grid multi-select, export selection, filtered export, Redis edit", () => {
  const steps = (id) => getItem(id).steps.map((s) => s.id);
  assert.ok(steps("N2").includes("grid-rows-copy") && steps("N2").includes("grid-range-copy"));
  assert.ok(steps("N2").includes("export-selection") && steps("N2").includes("filtered-export"));
  assert.ok(steps("N5").includes("vo-grid-selection") && steps("N5").includes("vo-redis-edit"));
  assert.ok(steps("N4").includes("redis-edit") && steps("N4").includes("redis-skewed"));
  assert.ok(steps("N7").includes("pg-filtered") && steps("N7").includes("my-filtered"));
});

test("every referenced Rust test exists, is ignored and native ones check their item", async () => {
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
      const head = all.slice(Math.max(0, at - 300), at);
      assert.match(head, /#\[ignore/, `${step.action.test} is ignored`);
      const body = all.slice(at, at + 400);
      if (/native|on_disk$/.test(name)) {
        assert.equal(/native_gate\("(N\d)"\)/.exec(body)?.[1], item.id, `${name} gate item`);
      } else if (/_filtered_export_real_server$/.test(name)) {
        assert.match(body, /\n\s+filtered_export_real_server\(SqlPool::/, `${name} goes through the gated helper`);
      }
    }
  }
  assert.match(sources["sql_transfer.rs"], /async fn filtered_export_real_server[\s\S]{0,120}native_gate\("N7"\)/);
});

test("ambient refusals: CI, package scripts, no TTY, other platforms", () => {
  assert.deepEqual(ambientRefusals({ env: {}, isTTY: true, platform: "darwin" }), []);
  assert.equal(ambientRefusals({ env: { CI: "true" }, isTTY: true, platform: "darwin" }).length, 1);
  assert.equal(ambientRefusals({ env: { GITHUB_ACTIONS: "true" }, isTTY: true, platform: "darwin" }).length, 1);
  assert.equal(ambientRefusals({ env: { npm_lifecycle_event: "test" }, isTTY: true, platform: "darwin" }).length, 1);
  assert.equal(ambientRefusals({ env: {}, isTTY: false, platform: "darwin" }).length, 1);
  assert.equal(ambientRefusals({ env: {}, isTTY: true, platform: "linux" }).length, 1);
});

test("authorization: item, owner, window, acknowledgements, env binding and single use", () => {
  const item = getItem("N4");
  const ok = (record, extra = {}) => checkAuthorization(record, { item, now: NOW, envGrant: `N4:${TOKEN}`, ...extra });
  assert.equal(ok(grant(item)).ok, true);
  assert.equal(ok(grant(item)).tokenDigest, digest(TOKEN));
  assert.equal(ok(grant(getItem("N6"))).ok, false);
  assert.equal(ok(grant(item, { grantedBy: "pm" })).ok, false);
  assert.equal(ok(grant(item, { token: "short" })).ok, false);
  assert.equal(ok(grant(item, { expiresAt: "2026-12-24T01:00:00Z" })).ok, false);
  assert.equal(ok(grant(item, { notBefore: "2026-12-24T03:00:00Z", expiresAt: "2026-12-24T04:00:00Z" })).ok, false);
  assert.equal(ok(grant(item, { notBefore: "2026-12-23T00:00:00Z", expiresAt: "2026-12-25T00:00:00Z" })).ok, false);
  assert.equal(ok(grant(item, { acknowledgements: REQUIRED_ACKS.slice(1) })).ok, false);
  assert.equal(ok(grant(item, { scope: { group: "mac-idle" } })).ok, false);
  assert.equal(ok(grant(item), { envGrant: undefined }).ok, false);
  assert.equal(ok(grant(item), { envGrant: `N4:${"f".repeat(32)}` }).ok, false);
  assert.equal(ok(grant(item), { consumed: [digest(TOKEN)] }).ok, false);
  assert.equal(ok(null).ok, false);

  const n2 = getItem("N2");
  const n2check = (record) => checkAuthorization(record, { item: n2, now: NOW, envGrant: `N2:${TOKEN}` });
  assert.equal(n2check(grant(n2)).ok, true);
  assert.equal(n2check(grant(n2, { scope: { ...grant(n2).scope, clipboard: false } })).ok, false);
  assert.equal(n2check(grant(n2, { scope: { ...grant(n2).scope, testAccount: "seven" } })).ok, false);
  assert.equal(n2check(grant(n2, { scope: { ...grant(n2).scope, testKeychain: "/Users/dbdock-native-qa/Library/Keychains/login.keychain-db" } })).ok, false);
  assert.equal(confirmPhrase("N4", TOKEN), "RUN N4 abcdef");
});

test("desktop isolation refuses anything short of a dedicated test account", () => {
  const scope = grant(getItem("N1")).scope;
  const good = {
    username: "dbdock-native-qa",
    home: "/Users/dbdock-native-qa",
    accountMarker: "dbdock-native-qa",
    defaultKeychain: scope.testKeychain,
    searchList: [scope.testKeychain],
    appBundleId: "xyz.phpz.app.dbdock",
    appLocalMarker: true,
    appExecutable: `${scope.app}/Contents/MacOS/DBDock`,
    runningAppPids: [],
    existingState: [],
    existingKeychainItem: false,
  };
  assert.deepEqual(desktopRefusals(good, scope), []);
  const bad = [
    { username: "seven" },
    { home: "/Users/seven" },
    { accountMarker: "" },
    { defaultKeychain: "/Users/dbdock-native-qa/Library/Keychains/login.keychain-db" },
    { searchList: [scope.testKeychain, "/Users/dbdock-native-qa/Library/Keychains/login.keychain-db"] },
    { appBundleId: "other.app" },
    { appLocalMarker: false },
    { runningAppPids: ["123"] },
    { existingState: [APP_STATE_PATHS[1]] },
    { existingKeychainItem: true },
  ];
  for (const patch of bad) assert.ok(desktopRefusals({ ...good, ...patch }, scope).length > 0, JSON.stringify(patch));
});

test("docker isolation refuses remote daemons, missing images and leftovers", () => {
  const good = { dockerHostEnv: "", contextEndpoint: "unix:///var/run/docker.sock", images: { a: true }, leftovers: [] };
  assert.deepEqual(dockerRefusals(good, ["a"]), []);
  assert.ok(dockerRefusals({ ...good, dockerHostEnv: "tcp://10.0.0.5:2376" }, ["a"]).length);
  assert.ok(dockerRefusals({ ...good, contextEndpoint: "ssh://build" }, ["a"]).length);
  assert.ok(dockerRefusals({ ...good, images: {} }, ["a"]).length);
  assert.ok(dockerRefusals({ ...good, leftovers: ["dbdock-native-old-pg"] }, ["a"]).length);
});

test("refused runs create nothing and run no tools", async () => {
  const item = getItem("N4");
  const cases = [
    fakeSys({ env: { ...runEnv(item), CI: "1" }, files: authFile(item) }),
    fakeSys({ env: { ...runEnv(item), npm_lifecycle_event: "test" }, files: authFile(item) }),
    fakeSys({ env: runEnv(item), isTTY: false, files: authFile(item) }),
    fakeSys({ env: {}, files: authFile(item), prompts: ["RUN N4 abcdef"] }),
    fakeSys({ env: runEnv(item), files: authFile(item, grant(item, { expiresAt: "2026-12-24T00:30:00Z" })), prompts: ["RUN N4 abcdef"] }),
    fakeSys({ env: runEnv(item), files: authFile(item), prompts: ["yes"] }),
  ];
  for (const sys of cases) {
    const result = await runItem({ item, authorizationPath: "/tmp/grant.json", sys, repoRoot: "/repo" });
    assert.equal(result.status, "refused");
    assert.deepEqual(sys.writes, []);
    assert.deepEqual(sys.calls.filter((c) => c.cmd !== "prompt"), []);
  }
});

test("failed isolation probes refuse before any run directory or resource exists", async () => {
  const item = getItem("N4");
  const sys = fakeSys({
    env: { ...runEnv(item), DOCKER_HOST: "tcp://10.1.2.3:2376" },
    files: authFile(item),
    prompts: ["RUN N4 abcdef"],
    respond: unattendedResponder().respond,
  });
  const result = await runItem({ item, authorizationPath: "/tmp/grant.json", sys, repoRoot: "/repo" });
  assert.equal(result.status, "refused");
  assert.deepEqual(sys.writes, []);
  assert.ok(!sys.calls.some((c) => c.cmd === "cargo" || (c.cmd === "docker" && c.args[0] === "run")));

  const desktop = getItem("N1");
  const d = fakeSys({
    env: runEnv(desktop),
    files: authFile(desktop),
    prompts: ["RUN N1 abcdef"],
    respond: (cmd) => (cmd === "security" || cmd === "plutil" || cmd === "pgrep" ? { code: 1, stdout: "", stderr: "" } : null),
  });
  const r = await runItem({ item: desktop, authorizationPath: "/tmp/grant.json", sys: d, repoRoot: "/repo" });
  assert.equal(r.status, "refused");
  assert.ok(r.problems.some((p) => p.includes("需独立测试环境")));
  assert.deepEqual(d.writes, []);
});

test("an authorized unattended run passes only with real test output and cleans up", async () => {
  const item = getItem("N4");
  const { respond, removed } = unattendedResponder();
  const sys = fakeSys({ env: runEnv(item), files: authFile(item), prompts: ["RUN N4 abcdef"], respond });
  const result = await runItem({ item, authorizationPath: "/tmp/grant.json", sys, repoRoot: "/repo" });
  assert.equal(result.status, "passed");
  assert.ok(result.runDir.startsWith("/repo/native/N4/"));
  const summary = sys.store.get(`${result.runDir}/summary.md`);
  assert.match(summary, /N4 真实协议本地连接：通过/);
  assert.ok(!sys.store.has(`${result.runDir}/work/home`) && !sys.dirs.has(`${result.runDir}/work`));
  for (const spec of ["pg", "mysql", "mongo", "redis"]) assert.ok(removed.some((n) => n.endsWith(`-${spec}`)), spec);

  const runs = sys.calls.filter((c) => c.cmd === "docker" && c.args[0] === "run");
  assert.equal(runs.length, 4);
  for (const run of runs) {
    assert.ok(run.args.includes("--pull=never"));
    assert.ok(run.args.includes(`dbdock.native.owner=${NONCE}`));
    const publish = run.args[run.args.indexOf("-p") + 1];
    assert.match(publish, /^127\.0\.0\.1::\d+$/);
    assert.ok(!run.args.some((a) => a.includes(sys.random(12))), "secrets stay out of argv");
  }
  for (const c of sys.calls.filter((c) => c.cmd === "cargo")) {
    assert.equal(c.env.HOME, `${result.runDir}/work/home`);
    assert.equal(c.env.SSH_AUTH_SOCK, undefined);
    assert.equal(c.env.DBDOCK_NATIVE_GRANT, `N4:${digest(TOKEN)}`);
    assert.ok(c.args.includes("--offline") && c.args.includes("--locked"));
  }
  const marker = sys.store.get(`${result.runDir}/.dbdock-native-owner`);
  assert.equal(marker, `item=N4\ngrant=${digest(TOKEN)}\nrun=${result.runId}\n`);
  const log = sys.store.get(`${result.runDir}/log.txt`);
  assert.ok(!log.includes(sys.random(12)), "the database secret is redacted");
  assert.ok(!sys.store.get(`${result.runDir}/authorization.json`).includes(TOKEN));

  // The same token cannot start a second run.
  const again = fakeSys({ env: runEnv(item), files: { ...authFile(item), ...Object.fromEntries(sys.store) }, prompts: ["RUN N4 abcdef"], respond });
  for (const d of sys.dirs) again.dirs.add(d);
  const second = await runItem({ item, authorizationPath: "/tmp/grant.json", sys: again, repoRoot: "/repo" });
  assert.equal(second.status, "refused");
});

test("zero matched or ignored tests never count as passed", async () => {
  const item = getItem("N7");
  const cargo = (name) => (name.includes("mysql_filtered")
    ? { code: 0, stdout: "running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 401 filtered out\n", stderr: "" }
    : { code: 0, stdout: passLine(name), stderr: "" });
  const sys = fakeSys({ env: runEnv(item), files: authFile(item), prompts: ["RUN N7 abcdef"], respond: unattendedResponder({ cargo }).respond });
  const result = await runItem({ item, authorizationPath: "/tmp/grant.json", sys, repoRoot: "/repo" });
  assert.equal(result.status, "failed");
  assert.match(sys.store.get(`${result.runDir}/summary.md`), /\| my-filtered \| .* \| failed \|/);
});

test("a failed setup step stops later steps, reports incomplete work and still cleans up", async () => {
  const item = getItem("N6");
  const { respond, removed } = unattendedResponder();
  const failing = (cmd, args, opts) => (cmd === "docker" && args[0] === "run" && args.includes("dbdock-native-sshd:1")
    ? { code: 125, stdout: "", stderr: "boom" } : respond(cmd, args, opts));
  const sys = withKeyFiles(fakeSys({ env: runEnv(item), files: authFile(item), prompts: ["RUN N6 abcdef"], respond: failing }));
  const result = await runItem({ item, authorizationPath: "/tmp/grant.json", sys, repoRoot: "/repo" });
  assert.equal(result.status, "failed");
  const steps = sys.store.get(`${result.runDir}/steps.jsonl`).trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(steps.find((s) => s.step === "tunnel").status, "not-run");
  assert.ok(!sys.calls.some((c) => c.cmd === "cargo" && !c.args.includes("--no-run")));
  assert.ok(removed.some((n) => n.endsWith("-redis-private")));
  assert.ok(removed.includes(`dbdock-native-${result.runId}`.toLowerCase()), "the network is removed");
  assert.ok(!sys.dirs.has(`${result.runDir}/work`));
});

test("N6 passes the isolated SSH environment to cargo", async () => {
  const item = getItem("N6");
  const sys = withKeyFiles(fakeSys({ env: { ...runEnv(item), SSH_AUTH_SOCK: "/tmp/agent" }, files: authFile(item), prompts: ["RUN N6 abcdef"], respond: unattendedResponder().respond }));
  const result = await runItem({ item, authorizationPath: "/tmp/grant.json", sys, repoRoot: "/repo" });
  assert.equal(result.status, "passed");
  const work = `${result.runDir}/work`;
  const tunnel = sys.calls.find((c) => c.cmd === "cargo" && c.args.includes("it::native_ssh_tunnel"));
  assert.equal(tunnel.env.SSH_AUTH_SOCK, undefined);
  assert.equal(tunnel.env.HOME, `${work}/home`);
  assert.equal(tunnel.env.DBDOCK_IT_KEY, `${work}/ssh/id_ed25519`);
  assert.equal(tunnel.env.DBDOCK_IT_KNOWN_HOSTS, `${work}/ssh/known_hosts_pinned`);
  const modes = sys.calls.filter((c) => c.cmd === "cargo" && c.args.includes("it::native_ssh_rejects_unpinned_host")).map((c) => c.env.DBDOCK_IT_KNOWN_HOSTS.split("_").pop());
  assert.deepEqual(modes, ["mismatch", "empty"]);
  const keygen = sys.calls.filter((c) => c.cmd === "ssh-keygen");
  for (const c of keygen) assert.ok(c.args[c.args.indexOf("-f") + 1].startsWith(`${work}/ssh/`));
  const sshdRun = sys.calls.find((c) => c.cmd === "docker" && c.args[0] === "run" && c.args.includes("dbdock-native-sshd:1"));
  assert.ok(sshdRun.args.includes("TUNNEL_PASSWORD") && !sshdRun.args.some((a) => a.startsWith("TUNNEL_PASSWORD=")));
  const privateRun = sys.calls.find((c) => c.cmd === "docker" && c.args[0] === "run" && c.args.includes("native-redis"));
  assert.ok(!privateRun.args.includes("-p"));
});

test("an interrupt runs cleanup once and exits", async () => {
  const item = getItem("N4");
  const { respond, removed } = unattendedResponder();
  let sys;
  const interrupting = async (cmd, args, opts) => {
    if (cmd === "cargo" && args.includes("it::native_sql_probe")) {
      sys.proc.emit("SIGINT");
      await new Promise((r) => setTimeout(r, 20));
    }
    return respond(cmd, args, opts);
  };
  sys = fakeSys({ env: runEnv(item), files: authFile(item), prompts: ["RUN N4 abcdef"], respond: interrupting });
  const result = await runItem({ item, authorizationPath: "/tmp/grant.json", sys, repoRoot: "/repo" });
  assert.deepEqual(sys.proc.exitCodes, [130]);
  assert.ok(removed.some((n) => n.endsWith("-pg")));
  assert.equal(sys.calls.filter((c) => c.cmd === "docker" && c.args[0] === "rm").length, 4, "each container removed once");
  assert.match(sys.store.get(`${result.runDir}/log.txt`), /interrupted/);
});

test("manual steps need verifiable evidence; skipping is not a pass", async () => {
  const step = getItem("N2").steps.find((s) => s.id === "grid-rows-copy");
  const ctx = (prompts, pbpaste) => ({
    sys: fakeSys({ prompts, respond: (cmd) => (cmd === "pbpaste" ? { code: 0, stdout: pbpaste, stderr: "" } : null) }),
    scope: { screenshots: false },
    expected: expectedOutputs("kabc"),
    challenge: "kabc",
    work: "/run/work",
  });
  const skipped = await _internal.HANDLERS.manual(ctx(["s"]), step.action, step);
  assert.equal(skipped.status, "not-run");
  const wrong = await _internal.HANDLERS.manual(ctx(["", "x"], "something else"), step.action, step);
  assert.equal(wrong.status, "failed");
  const right = await _internal.HANDLERS.manual(ctx([""], expectedOutputs("kabc").clipboard["rows-1-3"]), step.action, step);
  assert.equal(right.status, "passed", right.evidence.join("; "));
});

test("ledger only removes resources it can prove it owns", async () => {
  const calls = [];
  const sys = fakeSys({
    respond: (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "docker" && args[0] === "inspect") return { code: 0, stdout: args.at(-1) === "mine" ? `${NONCE}\n` : "someone-else\n", stderr: "" };
      if (cmd === "docker" && args[0] === "rm") return { code: 0, stdout: "", stderr: "" };
      return null;
    },
    files: { "/run/.dbdock-native-owner": "item=N4\ngrant=x\nrun=R1\n", "/run/work/a": "1", "/elsewhere/b": "2" },
  });
  const ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: "/Users/dbdock-native-qa" });
  ledger.add({ kind: "container", name: "mine" });
  ledger.add({ kind: "container", name: "theirs" });
  ledger.add({ kind: "dir", path: "/run/work" });
  ledger.add({ kind: "dir", path: "/elsewhere" });
  ledger.add({ kind: "app-state", path: "/Users/dbdock-native-qa/Library/Other/app" });
  const first = await ledger.cleanup();
  const second = await ledger.cleanup();
  assert.equal(first, second);
  const status = Object.fromEntries(first.map((c) => [c.name, c.status]));
  assert.equal(status.mine, "removed");
  assert.equal(status.theirs, "kept-unverified");
  assert.equal(status["/run/work"], "removed");
  assert.equal(status["/elsewhere"], "kept-unverified");
  assert.equal(status["/Users/dbdock-native-qa/Library/Other/app"], "kept-unverified");
  assert.ok(sys.store.has("/elsewhere/b"));
  assert.deepEqual(calls.filter((c) => c[1] === "rm").map((c) => c.at(-1)), ["mine"]);

  const foreign = fakeSys({ files: { "/run/.dbdock-native-owner": "run=OTHER\n", "/run/work/a": "1" } });
  const l2 = createLedger({ sys: foreign, runId: "R1", nonce: NONCE, runDir: "/run", home: "/h" });
  l2.add({ kind: "dir", path: "/run/work" });
  assert.equal((await l2.cleanup())[0].status, "kept-unverified");
  assert.ok(foreign.store.has("/run/work/a"));
});

test("interrupt handlers detach after the run", async () => {
  const proc = new EventEmitter();
  proc.exit = () => {};
  const ledger = { cleanup: async () => [] };
  const off = installInterruptHandlers({ proc, ledger });
  assert.equal(proc.listenerCount("SIGINT"), 1);
  off();
  for (const e of ["SIGINT", "SIGTERM", "SIGHUP", "uncaughtException", "unhandledRejection"]) assert.equal(proc.listenerCount(e), 0);
});

test("redaction removes secrets, keys, credentials and user paths", () => {
  const redact = createRedactor({ secrets: ["s3cr3t-value"], home: "/Users/seven", user: "seven" });
  const text = [
    "pw s3cr3t-value here",
    "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----",
    "postgres://postgres:hunter22@127.0.0.1:5432/postgres",
    "MYSQL_PWD=abc123 password: zzz",
    "/Users/seven/.cargo and seven",
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabcdefghijklmnop",
    "peer 203.0.113.9 and 127.0.0.1",
  ].join("\n");
  const out = redact(text);
  for (const leaked of ["s3cr3t-value", "abc\n", "hunter22", "abc123", "zzz", "/Users/seven", "AAAAC3Nza", "203.0.113.9", " seven"]) {
    assert.ok(!out.includes(leaked), leaked);
  }
  assert.ok(out.includes("127.0.0.1"));
  assert.ok(out.includes("~/.cargo"));
});

test("verdicts: missing or skipped steps are never a pass", () => {
  const item = getItem("N7");
  const all = (status) => new Map([...item.steps.map((s) => [s.id, { status, evidence: [] }]), ["cleanup", { status, evidence: [] }]]);
  assert.equal(verdict(item, all("passed")), "passed");
  const missing = all("passed");
  missing.delete("residue");
  assert.equal(verdict(item, missing), "incomplete");
  const skipped = all("passed");
  skipped.set("pg-filtered", { status: "not-run", evidence: [] });
  assert.equal(verdict(item, skipped), "incomplete");
  const failedCleanup = all("passed");
  failedCleanup.set("cleanup", { status: "failed", evidence: [] });
  assert.equal(verdict(item, failedCleanup), "failed");
  const summary = renderSummary({ item, runId: "r", results: skipped, verdict: "incomplete", startedAt: "a", finishedAt: "b" });
  assert.match(summary, /未完成（不算通过）/);
});

test("cargo output must name the test and report exactly one pass", () => {
  const name = "it::native_sql_probe";
  assert.ok(cargoPassed(passLine(name), name));
  assert.ok(!cargoPassed("test result: ok. 0 passed; 0 failed; 0 ignored;", name));
  assert.ok(!cargoPassed(`test ${name} ... ignored\ntest result: ok. 0 passed; 0 failed; 1 ignored;`, name));
  assert.ok(!cargoPassed(`test ${name} ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 0 ignored;`, name));
  assert.ok(!cargoPassed(passLine("it::other"), name));
});

test("synthetic expectations mirror the app's TSV and export formats", () => {
  const rows = syntheticRows();
  assert.equal(rows.length, 1200);
  const out = expectedOutputs("kabc");
  assert.equal(out.clipboard["rows-1-3"], "1\titem-0001\t37\tnote-1\n3\titem-0003\t10\tnote-3");
  assert.equal(out.clipboard["range-2-4"], '"tab\there ""q"""\t74\nitem-0003\t10\nitem-0004\t47');
  assert.equal(tsv([[10, "x", 1, null]]), "10\tx\t1\t");
  assert.deepEqual(out.json["selection-1-3"].rows, rows.slice(0, 3));
  assert.ok(out.filtered.ids.length > 500 && out.filtered.ids.length < 1200);
  assert.ok(out.attest["url-database"][0].endsWith("kabc"));
});

test("the PostgreSQL stand-in declines TLS, asks for a cleartext password and refuses", () => {
  const state = { buffer: Buffer.alloc(0), stage: "startup" };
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
  assert.equal(third.replies.at(-1)[0], "E".charCodeAt(0));
});

async function sourceFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sourceFiles(path)));
    else out.push(path);
  }
  return out;
}

test("static guards: no global input, no user keychain or SSH state, runtime isolated", async () => {
  const files = await sourceFiles(NATIVE);
  for (const file of files) {
    const text = await readFile(file, "utf8");
    for (const banned of ["System Events", "keystroke", "key code", "cliclick", "CGEventPost", "CGEventCreate", "login.keychain", '"default-keychain", "-s"', '"list-keychains", "-s"', "SSH_AUTH_SOCK:", "os.homedir", "--pull=always", "docker pull", "docker build"]) {
      if (banned === "docker build" && file.endsWith("Dockerfile")) continue;
      assert.ok(!text.includes(banned), `${file} contains ${banned}`);
    }
    if (!file.endsWith("items.mjs") && !file.endsWith("sshd_config") && !file.endsWith("entrypoint.sh")) {
      assert.ok(!/~\/\.ssh|\/\.ssh\//.test(text), `${file} references ~/.ssh`);
    }
    if (file.endsWith(".mjs") && !file.endsWith("sys.mjs")) {
      for (const mod of ["node:child_process", "node:net", "node:readline", "node:sqlite"]) {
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
