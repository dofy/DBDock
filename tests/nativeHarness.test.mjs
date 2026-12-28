// Offline checks for scripts/native: guards, ordering, isolation, cleanup, reports and redaction.
// System calls go to in-memory fakes except for the process-group, SIGINT and argv0 fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, getEventListeners } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { main } from "../scripts/native/cli.mjs";
import { main as prepareMain } from "../scripts/native/prepare-docker.mjs";
import {
  APP_STATE_PATHS, AUTH_BOUNDARIES, CLAIMS_DIR, GROUPS, ITEMS, ITEM_IDS, LEGACY_STATE_PATHS, LOCK_FILE, OWNER_CLAIMS_DIR, RUN_MARKER, SESSION_FILE, getItem,
} from "../scripts/native/lib/items.mjs";
import {
  AUTH_FIELDS, DOCKER_CLI_PATHS, DOCKER_SOCKET, GRANT_ENV, ambientRefusals, authorizationRecord, checkAuthorization, confirmPhrase, desktopRefusals, digest,
  dockerCliRefusals, dockerEnvRefusals, dockerRefusals, dockerSocketRefusals, identityRefusals, requiredAcks,
} from "../scripts/native/lib/guard.mjs";
import { createRedactor } from "../scripts/native/lib/redact.mjs";
import { cargoPassed, createReport, renderSummary, verdict } from "../scripts/native/lib/report.mjs";
import { createLedger } from "../scripts/native/lib/resources.mjs";
import { ANONYMOUS_DOCKER_CONFIG, CLEANUP_BUDGET_MS, CLEANUP_CALL_MS, LOOP_GRACE_MS, PHRASE_TIMEOUT_MS, prepareDocker, runItem, _internal } from "../scripts/native/lib/runner.mjs";
import { COLUMNS, challengeWord, csv, expectedOutputs, filterThreshold, sqliteSeedStatements, stagedValues, syntheticRows, syntheticVault, tsv } from "../scripts/native/lib/fixtures.mjs";
import { pgFixtureFeed } from "../scripts/native/lib/pgfixture.mjs";
import { ask } from "../scripts/native/lib/prompt.mjs";
import { createSystem } from "../scripts/native/lib/sys.mjs";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const NATIVE = join(ROOT, "scripts/native");
const NOW = Date.parse("2026-12-24T02:00:00Z");
const TOKEN = "0123456789abcdef0123456789abcdef";
const HEAD = "c".repeat(40);
const DOCKER = "/usr/local/bin/docker";
const MULTICALL = "/Applications/OrbStack.app/Contents/MacOS/docker-tools";
const SOCKET = "/var/run/docker.sock";
const QA = "dbdock-native-qa";
const QA_HOME = `/Users/${QA}`;
const NONCE = "ab".repeat(8);

function grant(item, overrides = {}) {
  const scope = { group: item.group };
  if (item.group === "mac-idle") {
    scope.testAccount = QA;
    scope.app = `${QA_HOME}/Applications/DBDock.app`;
    scope.appSha256 = "f".repeat(64);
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

/**
 * `links` maps a path to what it resolves to; `meta` holds uid, inode and birth time per path.
 * The account home and checkout exist up front, owned by the running uid (502).
 */
const newState = () => ({
  store: new Map(), dirs: new Set(["/", "/Users", "/Users/tester", "/repo"]), sockets: new Set([SOCKET]), executables: new Set([DOCKER]),
  symlinks: new Set(), broken: new Set(), links: new Map(), meta: new Map(), hashes: new Map(), inode: 100, uid: 502,
});

/** In-memory system. `exec` answers come from `respond`; unknown commands exit 1. */
function fakeSys({
  env = {}, isTTY = true, platform = "darwin", prompts = [], respond = () => null, files = {}, shared, user, onPrompt,
} = {}) {
  const state = shared ?? newState();
  for (const [path, data] of Object.entries(files)) state.store.set(path, data);
  const { store, dirs } = state;
  const touch = (p, born) => {
    if (!state.meta.has(p)) state.meta.set(p, { ino: ++state.inode, birthtimeMs: born, uid: state.uid });
  };
  const calls = [];
  const writes = [];
  const events = [];
  const proc = new EventEmitter();
  proc.exitCodes = [];
  proc.exit = (code) => proc.exitCodes.push(code);
  let clock = NOW;
  const addDirs = (path) => {
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join("/") || "/";
      if (!dirs.has(dir)) touch(dir, clock);
      dirs.add(dir);
    }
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
    userInfo: () => user ?? { username: "tester", uid: 502, homedir: "/Users/tester" },
    // The loop grace period never elapses here, so cleanup must wait for the loop.
    sleep: (ms) => (ms >= LOOP_GRACE_MS ? new Promise(() => {}) : Promise.resolve()),
    out: () => {},
    prompt: async (question, opts) => {
      calls.push({ cmd: "prompt", args: [question], opts });
      onPrompt?.(sys);
      return prompts.length ? prompts.shift() : "";
    },
    // Like sys.exec: an aborted signal never starts the command, and an abort mid-run yields 130.
    async exec(cmd, args = [], opts = {}) {
      const aborted = { code: 130, stdout: "", stderr: "aborted before start", timedOut: false, aborted: true };
      // `argv` is what was spawned; for the CLI, `args` is the subcommand after the pinned global flags.
      const call = { cmd, args: isCli(cmd) ? dockerSubcommand(args) : args, argv: args, argv0: opts.argv0, env: opts.env, input: opts.input, signal: opts.signal, timeoutMs: opts.timeoutMs };
      if (opts.signal?.aborted) {
        calls.push({ ...call, aborted: true });
        return aborted;
      }
      calls.push(call);
      const r = await respond(cmd, call.args, opts, sys);
      if (opts.signal?.aborted) return { ...aborted, stderr: "" };
      return { timedOut: false, aborted: false, ...(r ?? { code: 1, stdout: "", stderr: `no fake for ${cmd}` }) };
    },
    async killAll() {
      sys.killed++;
      events.push("killAll");
      return [];
    },
    // Like sys.spawnApp: nothing starts once the run's signal is aborted.
    spawnApp: async (exe, opts = {}) => {
      if (opts.signal?.aborted) {
        calls.push({ cmd: "spawnApp", args: [exe], aborted: true });
        return null;
      }
      calls.push({ cmd: "spawnApp", args: [exe], signal: opts.signal });
      sys.alive.add(4242);
      return 4242;
    },
    isAlive: async (pid) => sys.alive.has(pid),
    processPath: async () => "",
    kill: async (pid) => sys.alive.delete(pid),
    fs: {
      async lstat(p) {
        if (state.broken.has(p)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        const kind = store.has(p) || state.executables.has(p) ? "file" : state.sockets.has(p) ? "socket" : dirs.has(p) ? "dir" : null;
        if (!kind) return null;
        touch(p, 0);
        const { ino, birthtimeMs, uid, nlink = 1, ctimeMs = 0 } = state.meta.get(p);
        return {
          file: kind === "file", dir: kind === "dir", socket: kind === "socket", symlink: state.symlinks.has(p),
          nlink, ctimeMs, size: store.get(p)?.length,
          mode: state.modes?.get(p) ?? (kind === "dir" ? 0o700 : 0o600), uid, dev: 1, ino, birthtimeMs,
        };
      },
      async realpath(p) {
        let out = p;
        for (const [from, to] of state.links) if (out === from || out.startsWith(`${from}/`)) out = to + out.slice(from.length);
        return store.has(out) || dirs.has(out) || state.sockets.has(out) || state.executables.has(out) ? out : null;
      },
      exists: async (p) => store.has(p) || dirs.has(p),
      isExecutable: async (p) => state.executables.has(p),
      readFile: async (p) => {
        if (state.broken.has(p)) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        if (!store.has(p)) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
        return store.get(p);
      },
      async openNoFollow(p) {
        const opened = await sys.fs.lstat(p);
        if (!opened || opened.symlink) throw new Error("cannot open");
        const bytes = store.get(p);
        return {
          stat: async () => ({ ...opened, isFile: () => opened.file }),
          read: async (buffer) => {
            events.push(`read ${p}`);
            return { bytesRead: bytes.copy(buffer) };
          },
          close: async () => { events.push(`close ${p}`); },
        };
      },
      hashFile: async (p) => state.hashes.get(p) ?? "f".repeat(64),
      writeFile: async (p, data) => {
        writes.push(p);
        addDirs(parentOf(p));
        touch(p, clock);
        store.set(p, String(data));
      },
      writeFileExclusive: async (p, data) => {
        if (store.has(p) || dirs.has(p)) throw eexist();
        writes.push(p);
        addDirs(parentOf(p));
        touch(p, clock);
        store.set(p, Buffer.isBuffer(data) ? Buffer.from(data) : String(data));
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
        for (const key of [...state.meta.keys()]) if (key === p || key.startsWith(`${p}/`)) state.meta.delete(key);
      },
      chmod: async () => {},
    },
    sqliteSeed: async () => 1200,
    sqliteRows: async () => syntheticRows(),
    readBanner: async () => "SSH-2.0-OpenSSH",
    fakePostgres: async () => ({ port: 1, stats: () => ({ accepts: 0, passwords: [] }), close: async () => {}, setMessage: () => {} }),
    closingListener: async () => ({ port: 2, stats: () => ({ accepts: 0, passwords: [] }), close: async () => {} }),
  };
  return sys;
}

const isCli = (cmd) => typeof cmd === "string" && (cmd.endsWith("/docker") || cmd === MULTICALL);

/** Drops the leading `--config <dir>` and `--host <url>` pairs every pinned call starts with. */
function dockerSubcommand(args) {
  let i = 0;
  while (args[i] === "--config" || args[i] === "--host") i += 2;
  return args.slice(i);
}

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const noSuch = (what) => ({ code: 1, stdout: "", stderr: `Error: No such object: ${what}` });
const listed = (args, names) => {
  const filter = args[args.indexOf("--filter") + 1];
  const match = new RegExp(filter.slice(filter.indexOf("=") + 1));
  return ok(names.filter((name) => match.test(name)).map((name) => `${name}\n`).join(""));
};
const hex64 = (text) => createHash("sha256").update(text).digest("hex");
const passLine = (name) => `test ${name} ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 400 filtered out; finished in 1.2s\n`;

function gitResponder(cmd, args) {
  if (cmd !== "git") return null;
  if (args.includes("rev-parse")) return ok(`${HEAD}\n`);
  if (args.includes("status")) return ok("");
  return null;
}

/** A local Docker daemon with state, plus cargo; every answer depends on what ran before. */
function dockerWorld({ cargo, failRun, inspectError } = {}) {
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
    if (!isCli(cmd)) return null;
    const [sub] = args;
    if (sub === "image") return ok(`sha256:${"1".repeat(64)}\n`);
    if (sub === "ps") {
      if (args.some((a) => a.startsWith("label="))) return ok("");
      const live = [...containers.values()].filter((c) => !c.removed);
      return listed(args, live.map((c) => args.includes("{{.ID}}") ? c.id : c.name));
    }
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
    if (sub === "volume" && args[1] === "ls") return listed(args, [...containers.values()].flatMap((c) => c.removed ? [] : c.volumes));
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
      if (args[1] === "ls") return listed(args, [...networks.keys()].filter((n) => !networks.get(n).removed));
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
  return { respond, removed, containers, networks };
}

/** Pins Docker for a hand-built ctx through the real preflight path; with no image, only the leftover query runs. */
async function withPinnedDocker(ctx) {
  const pin = {
    ...ctx, item: { steps: [] }, home: ctx.home ?? "/Users/tester", uid: ctx.uid ?? 502, runDir: "/run", probe: {}, preflightNotes: [],
    expired: () => false, signal: ctx.signal ?? new AbortController().signal, ledger: { add: (e) => e },
  };
  await _internal.preflightDocker(pin);
  assert.ok(pin.docker, "docker pinned");
  ctx.docker = pin.docker;
  return ctx;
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
  for (const needle of ["dbdock-native-sshd:1", "prepare-docker.mjs --approved build-sshd", "prepare-docker.mjs --approved version", "prepare-docker.mjs --approved pull", "postgres:16-alpine", "mysql:8.4", "mongo:7.0", "redis:7.4-alpine", "separate owner approval", "--pull=never", "synthetic-write-target", LOCK_FILE, CLAIMS_DIR, "swiftc",
    "scope.appSha256", "prebuilt", "~/.dbdock-native/claims", "Session binding", "holds every other resource", "never reported as passed", "net.yahaha.dbdock", "scope.clipboard=true", "scope.voiceOverCapture=true"]) {
    assert.ok(dev.includes(needle), `development.md mentions ${needle}`);
  }
});

test("docs P1: the native section never provisions the test machine with pnpm install:local", async () => {
  const dev = await readFile(join(ROOT, "docs/development.md"), "utf8");
  const native = dev.slice(dev.indexOf("### Native verification"), dev.indexOf("### AI query scenarios"));
  const mentions = native.split("\n").filter((l) => l.includes("install:local"));
  assert.ok(mentions.length >= 1);
  for (const line of mentions) {
    for (const sentence of line.split(/(?<=\.) /).filter((s) => s.includes("install:local"))) {
      assert.match(sentence, /\b(not|Do not)\b/, `install:local is only mentioned as forbidden: ${sentence}`);
    }
  }
  assert.ok(!/Install the locally built/.test(native));
  const pre = getItem("N1").prerequisites.join("\n");
  assert.match(pre, /不得在测试机上运行 pnpm install:local/);
  assert.match(pre, /scope\.appSha256/);
  assert.equal(AUTH_BOUNDARIES.length, 6);
  for (const [i, head] of ["被测安装包", "N7", "N4", "N4W", "N2", "N5"].entries()) assert.ok(AUTH_BOUNDARIES[i].startsWith(head), head);
  const lines = [];
  await main(["plan"], { out: (l) => lines.push(l), loadRuntime: () => assert.fail("no runtime") });
  const text = lines.join("\n");
  for (const boundary of AUTH_BOUNDARIES) assert.ok(text.includes(boundary), "the plan prints every boundary");
  assert.ok(!text.includes("须选第"), "the plan never prints the expected option");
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
  const writers = ["sql_plan::", "it::mongo", "it::native_redis_edit", "it::native_redis_types", "it::redis_edit_skewed_list_real_server"];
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
      const body = all.slice(at, at + 400);
      if (/native|on_disk$|_filtered_export_real_server$/.test(name)) {
        assert.match(body, /\{\s*(use [^;]+;\s*)*let run = (crate::it::)?native_gate\("/, `${name} gates before anything else`);
        const gate = /native_gate\("(N\d\w?)", "([^"]+)"\)/.exec(body);
        assert.equal(gate?.[1], item.id, `${name} gate item`);
        assert.equal(gate?.[2], step.action.test, `${name} is bound to its own test name`);
      }
    }
  }
  const it = sources["it.rs"];
  assert.match(sources["sql_transfer.rs"], /ExportFailure::FilterRejected/);
  assert.match(sources["sql_transfer.rs"], /catch_unwind/);
  assert.doesNotMatch(it, /DBDOCK_NATIVE_GRANT/);
});

test("P0-2 / P1-9 static: native tests take ports, URLs and paths from the session, and classify known_hosts cases", async () => {
  const read = (file) => readFile(join(ROOT, "src-tauri/src", file), "utf8");
  const [it, sqlTransfer, transfer] = await Promise.all([read("it.rs"), read("sql_transfer.rs"), read("transfer.rs")]);
  const native = it.slice(it.indexOf("// Native verification items"));
  // No endpoint, URL, target or path is read from the environment the caller controls.
  for (const text of [native, sqlTransfer, transfer]) {
    for (const banned of ["DBDOCK_NATIVE_PG_PORT", "DBDOCK_NATIVE_MY_PORT", "DBDOCK_NATIVE_REDIS_PORT", "DBDOCK_NATIVE_SSH_PORT", "DBDOCK_NATIVE_SSH_TARGET",
      "DBDOCK_NATIVE_TRANSFER_DIR", "DBDOCK_NATIVE_PINNED_KNOWN_HOSTS", "DBDOCK_NATIVE_DB_USER", "run.url(", "starts_with(&run.dir"]) {
      assert.ok(!text.includes(banned), `native code must not use ${banned}`);
    }
  }
  assert.match(native, /fn native_session\(dir: &std::path::Path, item: &str, key: &str, test: &str\)/);
  assert.match(native, /assert_eq!\(field\("test"\), test/);
  assert.match(native, /session belongs to another run directory/);
  assert.match(native, /session expired/);
  assert.match(native, /run\.path\("HOME", "work\/home"\)/);
  assert.match(native, /needs TMPDIR=<run>\/work\/tmp/);
  assert.match(native, /fn native_session_is_bound_to_item_test_dir_and_deadline\(\)/, "unit test of the gate, not ignored");
  assert.match(native, /fn native_paths_must_resolve_inside_the_run\(\)/);
  const filtered = sqlTransfer.slice(sqlTransfer.indexOf("fn filtered_export_real_server("));
  assert.match(filtered.slice(0, 600), /run\.exact\("work\/tmp"\)/, "filtered export stays in <run>/work/tmp");
  assert.match(transfer, /run\.exact\("work\/transfer"\)/);
  for (const text of [filtered.slice(0, 4000), transfer.slice(transfer.indexOf("encrypted_export_file_roundtrip_on_disk"))]) assert.match(text, /ensure_active\(\)/);
  assert.match(native, /run\.sql_url\(|sql_url\(/);
  assert.match(native, /native_ro/);

  const rejects = native.slice(native.indexOf("fn native_ssh_rejects_unpinned_host"), native.indexOf("fn native_ssh_timeout_and_cancel"));
  assert.match(rejects, /check_known_hosts_path/);
  assert.match(rejects, /Ok\(true\)/);
  assert.match(rejects, /KeyChanged \{ line: 1 \}/);
  assert.match(rejects, /Ok\(false\)/);
  assert.match(rejects, /expected a read error/);
  assert.match(rejects, /Unknown server key/);
  assert.match(rejects, /!chain\.contains\("authentication"\)/);
  assert.match(native, /fn native_known_host\(/);
  assert.match(native, /NATIVE_SSH_TARGET/);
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
  const shared = newState();
  const world = dockerWorld();
  const make = (env = {}) => fakeSys({ shared, env: { ...runEnv(item), ...env }, files: authFile(item), prompts: [phrase(item)], respond: world.respond });
  const [a, b] = await Promise.all([run(item, make()), run(item, make())]);
  assert.deepEqual([a.status, b.status].sort(), ["passed", "refused"]);
  const refused = [a, b].find((r) => r.status === "refused");
  assert.ok(refused.problems.some((p) => p.includes("already used")));
  assert.ok(shared.store.has(`/Users/tester/${OWNER_CLAIMS_DIR}/${digest(TOKEN)}`), "owner-side claim");
  assert.ok(shared.store.has(`/repo/${CLAIMS_DIR}/${digest(TOKEN)}`));
  assert.ok(shared.store.has("/grants/grant.json.used"));

  // Another checkout hits the owner-side claim first.
  shared.dirs.add("/other-checkout");
  const other = await run(item, make(), "/other-checkout");
  assert.equal(other.status, "refused");
  assert.ok(other.problems.some((p) => p.includes("token was already used")));

  // An isolation failure after the claim spends the token too.
  const fresh = newState();
  const first = await run(item, fakeSys({ shared: fresh, env: { ...runEnv(item), DOCKER_HOST: "tcp://10.0.0.5:2376" }, files: authFile(item), prompts: [phrase(item)], respond: world.respond }));
  assert.equal(first.status, "refused");
  const retry = await run(item, fakeSys({ shared: fresh, env: runEnv(item), files: authFile(item), prompts: [phrase(item)], respond: world.respond }));
  assert.equal(retry.status, "refused");
  assert.ok(retry.problems.some((p) => p.includes("already used")));
});

test("P0-2: one token copied into two grant files and run from two checkouts at once starts only one run", async () => {
  const item = getItem("N4");
  const shared = newState();
  for (const dir of ["/checkout-a", "/checkout-b"]) shared.dirs.add(dir);
  const world = dockerWorld();
  const record = JSON.stringify(grant(item));
  const make = (file) => fakeSys({ shared, env: runEnv(item), files: { [file]: record }, prompts: [phrase(item)], respond: world.respond });
  const [a, b] = await Promise.all([
    runItem({ item, authorizationPath: "/grants/a.json", sys: make("/grants/a.json"), repoRoot: "/checkout-a" }),
    runItem({ item, authorizationPath: "/grants/b.json", sys: make("/grants/b.json"), repoRoot: "/checkout-b" }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), ["passed", "refused"]);
  const loser = [a, b].find((r) => r.status === "refused");
  assert.ok(loser.problems.some((p) => p.includes("token was already used")));
  const runs = [...shared.dirs].filter((d) => /^\/checkout-[ab]\/native\/N4\/[^/]+$/.test(d));
  assert.equal(runs.length, 1, "only one run directory exists");

  // A symlinked claims directory is refused rather than followed.
  const linked = newState();
  linked.dirs.add(`/Users/tester/${OWNER_CLAIMS_DIR}`);
  linked.links.set(`/Users/tester/${OWNER_CLAIMS_DIR}`, "/tmp/elsewhere");
  linked.dirs.add("/tmp/elsewhere");
  const sys = fakeSys({ shared: linked, env: runEnv(item), files: authFile(item), prompts: [phrase(item)], respond: world.respond });
  const result = await run(item, sys);
  assert.equal(result.status, "refused");
  assert.ok(result.problems[0].includes("not a plain directory"));
});

test("P0-2: the commit and tree are re-read after the phrase", async () => {
  const item = getItem("N4");
  for (const change of ["moved", "dirty"]) {
    let typed = false;
    const sys = fakeSys({
      env: runEnv(item), files: authFile(item), prompts: [phrase(item)], onPrompt: () => (typed = true),
      respond: (cmd, args) => {
        if (cmd === "git" && typed && change === "moved" && args.includes("rev-parse")) return ok(`${"d".repeat(40)}\n`);
        if (cmd === "git" && typed && change === "dirty" && args.includes("status")) return ok(" M src/app.ts\n");
        return gitResponder(cmd, args);
      },
    });
    const result = await run(item, sys);
    assert.equal(result.status, "refused", change);
    assert.deepEqual(sys.writes, [], `${change}: no claim`);
    assert.equal(sys.calls.filter((c) => c.cmd === "git" && c.args.includes("rev-parse")).length, 2);
  }
});

test("P0-2: a grant that expires during a long step stops every later side effect; only cleanup runs", async () => {
  const item = getItem("N4");
  const { sys, world } = unattended("N4", {
    record: grant(item, { expiresAt: "2026-12-24T03:00:00Z" }),
    world: {
      cargo: (name, args, opts, fake) => {
        if (name === "it::native_sql_probe") fake.setClock(Date.parse("2026-12-24T03:00:01Z"));
        return ok(passLine(name));
      },
    },
  });
  const result = await run(item, sys);
  assert.equal(result.status, "incomplete");
  const steps = stepsOf(sys, result);
  // The test passed, but it finished after the deadline: that result is not recorded as passed.
  assert.equal(steps["sql-probe"].status, "not-run");
  assert.match(steps["sql-probe"].evidence.at(-1), /expired before this step finished; result discarded/);
  for (const id of ["pg-reconnect", "pg-browser-timeout", "home-untouched"]) {
    assert.equal(steps[id].status, "not-run", id);
    assert.match(steps[id].evidence[0], /authorization expired/);
  }
  const cargoRuns = sys.calls.filter((c) => c.cmd === "cargo" && !c.args.includes("--no-run"));
  assert.deepEqual(cargoRuns.map((c) => c.args[c.args.indexOf("--lib") + 1]), ["it::native_sql_probe"]);
  assert.ok([...world.containers.values()].every((c) => c.removed), "cleanup still runs");
  assert.equal(steps.cleanup.status, "passed");

  // Expires right after the claim: preflight refuses before any Docker call.
  const late = unattended("N4");
  const exclusive = late.sys.fs.writeFileExclusive;
  late.sys.fs.writeFileExclusive = async (p, data) => {
    await exclusive(p, data);
    if (p.endsWith(".used")) late.sys.setClock(Date.parse("2026-12-24T12:00:00Z"));
  };
  const r2 = await run(late.item, late.sys);
  assert.equal(r2.status, "refused");
  assert.match(stepsOf(late.sys, r2).preflight.evidence.join(" "), /expired before preflight/);
  assert.ok(!late.sys.calls.some((c) => c.cmd === DOCKER || c.cmd === "cargo"));

  // Each handler re-checks right before its side effect.
  const ctx = { runId: "r", secrets: { db: "x", ssh: "y" }, expired: () => true, ledger: { add: () => assert.fail("nothing is registered") } };
  assert.equal((await _internal.HANDLERS.container(ctx, { spec: "pg" })).status, "not-run");
  assert.equal((await _internal.HANDLERS.cargo(ctx, { test: "x", env: [] })).status, "not-run");
});

// ---------------------------------------------------------------- identity and remote context before sensitive probes

const SENSITIVE = new Set(["security", "pgrep", "plutil", "defaults", "osascript", "pbcopy", "pbpaste", "spawnApp", "swiftc"]);

test("desktop: a wrong identity is refused before any write, the claim, the lock or any keychain, process or app probe", async () => {
  const item = getItem("N1");
  const variants = [
    { user: { username: "seven", uid: 502, homedir: "/Users/seven" }, env: { HOME: "/Users/seven" }, console: "seven", why: /testAccount|test account|account/ },
    { user: { username: QA, uid: 502, homedir: QA_HOME }, env: { HOME: "/Users/seven" }, console: QA, why: /HOME is not the account's home/ },
    { user: { username: QA, uid: 502, homedir: QA_HOME }, env: { HOME: QA_HOME }, console: "seven", why: /console/i },
    { user: { username: QA, uid: 502, homedir: "/var/qa" }, env: { HOME: "/var/qa" }, console: QA, why: /home/i },
    { user: { username: `${QA}2`, uid: 502, homedir: `/Users/${QA}2` }, env: { HOME: `/Users/${QA}2` }, console: `${QA}2`, why: /account|user/i },
  ];
  for (const v of variants) {
    const sys = fakeSys({
      user: v.user, env: { ...runEnv(item), ...v.env }, files: authFile(item), prompts: [phrase(item)],
      respond: (cmd, args) => gitResponder(cmd, args) ?? (cmd === "stat" ? ok(`${v.console}\n`) : null),
    });
    // Every home exists as a plain owned directory, so the refusal comes from identity itself.
    for (const dir of ["/Users/seven", QA_HOME, "/var", "/var/qa", `/Users/${QA}2`]) sys.dirs.add(dir);
    const result = await run(item, sys);
    assert.equal(result.status, "refused", JSON.stringify(v));
    assert.ok(result.problems.some((p) => v.why.test(p)), `${JSON.stringify(v.user)}: ${result.problems.join("; ")}`);
    assert.ok(!sys.calls.some((c) => SENSITIVE.has(c.cmd)), `no sensitive probe for ${JSON.stringify(v)}`);
    assert.deepEqual(sys.writes, [], "nothing is written, not even a claim");
    assert.ok(!sys.store.has(`/repo/${CLAIMS_DIR}/${digest(TOKEN)}`), "the token is not spent");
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
    files: {
      [`${QA_HOME}/.dbdock-native-test-account`]: `${QA}\n`, [`${scope.app}/Contents/MacOS/DBDock`]: "bin", [scope.testKeychain]: "kc", ...files,
    },
  });
  sys.state.executables.add(`${scope.app}/Contents/MacOS/DBDock`);
  const ctx = {
    item, sys, scope, home: QA_HOME, runId: "R1", preflightNotes: [], probe: {}, log: () => {}, expired: () => false, signal: new AbortController().signal,
  };
  ctx.ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/repo/native/N1/R1", home: QA_HOME, ops: {} });
  return ctx;
}

const securityCalls = (ctx) => ctx.sys.calls.filter((c) => c.cmd === "security").map((c) => c.args[0]);

test("desktop: identity, then lock, then probes; only an explicit 'not found' counts as absent", async () => {
  const good = desktopCtx();
  assert.deepEqual(await _internal.preflight(good), []);
  const order = good.sys.calls.map((c) => c.cmd);
  assert.equal(order[0], "stat");
  const lockAt = good.sys.writes.indexOf(`${QA_HOME}/${LOCK_FILE}`);
  assert.ok(lockAt >= 0 && good.sys.calls.findIndex((c) => c.cmd === "security") > 0);
  assert.equal(good.sys.writes[0], `${QA_HOME}/${LOCK_FILE}`, "the lock is the first write");
  assert.deepEqual(securityCalls(good), ["default-keychain", "list-keychains", "dump-keychain", "find-generic-password", "find-generic-password"]);
  const kc = good.scope.testKeychain;
  const lookups = good.sys.calls.filter((c) => c.cmd === "security" && c.args[0] === "find-generic-password");
  assert.deepEqual(lookups.map((c) => c.args), [["find-generic-password", "-s", "xyz.phpz.app.dbdock", kc], ["find-generic-password", "-s", "xyz.phpz.app.dbdock.ai", kc]]);
  assert.deepEqual(good.sys.calls.find((c) => c.args[0] === "dump-keychain").args, ["dump-keychain", kc]);
  assert.ok(lookups.every((c) => !c.args.includes("-w") && !c.args.includes("-g")), "lookups never read secrets");
  assert.ok(good.sys.calls.filter((c) => c.cmd !== "prompt").every((c) => c.signal === good.signal), "every probe is cancellable by the run");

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

test("P0-1: each desktop stage short-circuits; keychain contents are never queried on a bad account or keychain list", async () => {
  const kc = grant(getItem("N1")).scope.testKeychain;
  const app = grant(getItem("N1")).scope.app;
  // Stage 1 fails: no security, plutil or pgrep call at all.
  const stage1 = [
    ["marker missing", (ctx) => ctx.sys.store.delete(`${QA_HOME}/.dbdock-native-test-account`)],
    ["marker names another account", (ctx) => ctx.sys.store.set(`${QA_HOME}/.dbdock-native-test-account`, "seven\n")],
    ["marker is a symlink", (ctx) => ctx.sys.state.symlinks.add(`${QA_HOME}/.dbdock-native-test-account`)],
    ["home resolves elsewhere", (ctx) => ctx.sys.state.links.set(QA_HOME, "/Volumes/other/home")],
    ["keychain resolves elsewhere", (ctx) => ctx.sys.state.links.set(kc, "/Users/seven/Library/Keychains/login.keychain-db")],
    ["keychain missing", (ctx) => ctx.sys.store.delete(kc)],
    ["app resolves elsewhere", (ctx) => ctx.sys.state.links.set(app, "/Applications/DBDock.app")],
  ];
  for (const [label, patch] of stage1) {
    const ctx = desktopCtx();
    patch(ctx);
    if (label === "home resolves elsewhere") ctx.sys.dirs.add("/Volumes/other/home");
    if (label === "app resolves elsewhere") ctx.sys.dirs.add("/Applications/DBDock.app");
    if (label === "keychain resolves elsewhere") ctx.sys.store.set("/Users/seven/Library/Keychains/login.keychain-db", "x");
    const problems = await _internal.preflight(ctx);
    assert.ok(problems.length, label);
    assert.deepEqual(securityCalls(ctx), [], `${label}: no keychain command`);
    assert.ok(!ctx.sys.calls.some((c) => c.cmd === "plutil" || c.cmd === "pgrep"), `${label}: no app probe`);
  }
  // Stage 2 fails: configuration read, but no dump or lookup, even when stdout looks right.
  const stage2 = [
    ["default is another keychain", { security: (a) => (a[0] === "default-keychain" ? ok('"/Users/x/Library/Keychains/login.keychain-db"\n') : null) }],
    ["default read failed", { security: (a) => (a[0] === "default-keychain" ? { code: 1, stdout: `"${kc}"\n`, stderr: "" } : null) }],
    ["list read failed", { security: (a) => (a[0] === "list-keychains" ? { code: 1, stdout: `"${kc}"\n`, stderr: "" } : null) }],
    ["list has two keychains", { security: (a) => (a[0] === "list-keychains" ? ok(`"${kc}"\n"/Library/Keychains/System.keychain"\n`) : null) }],
  ];
  for (const [label, overrides] of stage2) {
    const ctx = desktopCtx(overrides);
    assert.ok((await _internal.preflight(ctx)).length, label);
    assert.deepEqual(securityCalls(ctx), ["default-keychain", "list-keychains"], `${label}: no dump or lookup`);
    assert.ok(!ctx.sys.calls.some((c) => c.cmd === "plutil" || c.cmd === "pgrep"), label);
  }
  // Stage 3 fails: no app probe.
  const stage3 = desktopCtx({ security: (a) => (a[0] === "dump-keychain" ? ok('keychain: "x"\n') : null) });
  assert.ok((await _internal.preflight(stage3)).length);
  assert.ok(!stage3.sys.calls.some((c) => c.cmd === "plutil" || c.cmd === "pgrep"));
  // Stage 4: the approved executable digest and the legacy data directory.
  const drift = desktopCtx();
  drift.sys.state.hashes.set(`${app}/Contents/MacOS/DBDock`, "e".repeat(64));
  assert.ok((await _internal.preflight(drift)).some((p) => p.includes("scope.appSha256")));
  const legacy = desktopCtx({}, { [`${QA_HOME}/${LEGACY_STATE_PATHS[0]}/connections.json`]: "[]" });
  assert.ok((await _internal.preflight(legacy)).some((p) => p.includes("would be migrated")));
  const linkedExe = desktopCtx();
  linkedExe.sys.state.symlinks.add(`${app}/Contents/MacOS/DBDock`);
  assert.ok((await _internal.preflight(linkedExe)).some((p) => p.includes("executable could not be resolved")));
});

test("P0-1: N5 refuses a remote Docker endpoint before any desktop probe", async () => {
  const item = getItem("N5");
  const world = dockerWorld();
  const sys = fakeSys({
    user: { username: QA, uid: 502, homedir: QA_HOME }, env: { ...runEnv(item), HOME: QA_HOME, DOCKER_HOST: "tcp://10.0.0.5:2376" },
    files: authFile(item), prompts: [phrase(item)], respond: (cmd, args, opts, s) => desktopResponder()(cmd, args) ?? world.respond(cmd, args, opts, s),
  });
  const result = await run(item, sys);
  assert.equal(result.status, "refused");
  assert.ok(!sys.calls.some((c) => ["security", "plutil", "pgrep", DOCKER].includes(c.cmd)), "only identity ran");
  assert.ok(!sys.writes.includes(`${QA_HOME}/${LOCK_FILE}`), "the account lock is not even taken");
});

const CONFIG_KEYS = new Set(["PATH", "HOME", "DOCKER_CONFIG"]);
// Container values forwarded with `-e NAME`; nothing else may reach the CLI besides the pinned three.
const FORWARDED = new Set(["POSTGRES_PASSWORD", "MYSQL_ROOT_PASSWORD", "MYSQL_DATABASE", "MYSQL_PWD", "TUNNEL_PASSWORD", "TUNNEL_PUBLIC_KEY"]);
const USER_DOCKER = "/Users/tester/.docker";

/** Records every filesystem access by path, and the private config's removal in the call order. */
function watchFs(sys) {
  const seen = [];
  for (const op of ["lstat", "realpath", "readFile", "openNoFollow", "readdir", "isExecutable", "hashFile", "writeFile", "writeFileExclusive", "mkdir", "mkdirExclusive", "rm"]) {
    const original = sys.fs[op];
    sys.fs[op] = (p, ...rest) => {
      seen.push([op, p]);
      if (op === "rm") sys.calls.push({ cmd: "fs.rm", args: [p] });
      return original(p, ...rest);
    };
  }
  return seen;
}

/** A host that would leak if anything fell back to it: user config with a keychain store, helpers on PATH, polluted env. */
function pollutedHost(sys) {
  sys.store.set(`${USER_DOCKER}/config.json`, JSON.stringify({ auths: { "https://index.docker.io/v1/": {} }, credsStore: "osxkeychain", currentContext: "remote" }));
  sys.store.set(`${USER_DOCKER}/contexts/meta/x/meta.json`, JSON.stringify({ Endpoints: { docker: { Host: "ssh://build@10.0.0.9" } } }));
  for (const dir of ["/usr/local/bin", "/opt/homebrew/bin", "/tmp/evil"]) sys.state.executables.add(`${dir}/docker-credential-osxkeychain`);
  sys.state.executables.add("/tmp/evil/docker");
  sys.dirs.add("/tmp/evil");
}

const POLLUTED_ENV = {
  PATH: "/tmp/evil:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", DOCKER_CONFIG: USER_DOCKER, DOCKER_AUTH_CONFIG: '{"auths":{"x":{"auth":"c2VjcmV0"}}}',
  DOCKER_TLS_VERIFY: "1", DOCKER_CERT_PATH: `${USER_DOCKER}/certs`, DOCKER_TLS: "1", DOCKER_API_VERSION: "1.12", DOCKER_CLI_PLUGIN_EXTRA_DIRS: "/tmp/evil", SSH_AUTH_SOCK: "/tmp/agent",
};

/** Every CLI call: the trusted binary, the exact pinned prefix, and only the private environment. */
function assertPinnedCalls(sys, result, { socket = SOCKET, cli = DOCKER } = {}) {
  const cfg = `${result.runDir}/docker`;
  const calls = sys.calls.filter((c) => isCli(c.cmd) || c.cmd === "docker");
  assert.ok(calls.length > 0);
  for (const c of sys.calls) assert.equal(c.argv0, isCli(c.cmd) ? "docker" : undefined, c.cmd);
  for (const c of calls) {
    const what = c.args.join(" ");
    assert.equal(c.cmd, cli, what);
    assert.deepEqual(c.argv.slice(0, 4), ["--config", cfg, "--host", `unix://${socket}`], what);
    assert.ok(!c.argv.slice(4).some((a) => a === "--config" || a === "--host" || a === "-H" || a === "--context" || a.startsWith("--config=") || a.startsWith("--host=")), what);
    assert.deepEqual({ PATH: c.env.PATH, HOME: c.env.HOME, DOCKER_CONFIG: c.env.DOCKER_CONFIG }, { PATH: `${cfg}/bin`, HOME: `${cfg}/home`, DOCKER_CONFIG: cfg }, what);
    for (const key of Object.keys(c.env)) assert.ok(CONFIG_KEYS.has(key) || FORWARDED.has(key), `${what}: ${key} reached the CLI`);
    assert.ok(!JSON.stringify(c.env).includes(USER_DOCKER) && !JSON.stringify(c.env).includes("/Users/tester\""), `${what}: no user path in the environment`);
  }
  return calls;
}

const fakeVersion = "Client:\n Version: 27\nServer:\n Engine:\n  Version: 28\nprivate";

function multicall(sys, target = MULTICALL) {
  sys.state.symlinks.add(DOCKER);
  sys.state.links.set(DOCKER, target);
  sys.state.executables.add(target);
}

test("docker: a real multicall child rejects the default argv0; only the dispatch name changes", async () => {
  const sys = fakeSys({ env: POLLUTED_ENV, respond: () => ok(fakeVersion) });
  multicall(sys, process.execPath);
  assert.equal(await prepareDocker(sys, ["--approved", "version"]), 0);
  assert.equal(sys.calls.length, 1);
  const { cmd, argv, argv0, env } = sys.calls[0];
  assert.equal(cmd, process.execPath);
  assert.deepEqual(argv, ["--config", env.DOCKER_CONFIG, "--host", `unix://${SOCKET}`, "version"]);
  assert.deepEqual(env, { HOME: `${env.DOCKER_CONFIG}/home`, PATH: `${env.DOCKER_CONFIG}/bin`, DOCKER_CONFIG: env.DOCKER_CONFIG });

  // Node rewrites process.argv[0]; process.argv0 is what the OS actually passed.
  const fixture = `
    console.log(JSON.stringify({ name: process.argv0, exe: process.execPath, args: process.argv.slice(1), env: process.env }));
    if (process.argv0 !== "docker") process.exitCode = 127;
  `;
  const real = createSystem();
  const args = ["-e", fixture, "--", ...argv];
  const old = await real.exec(cmd, args, { env });
  const fixed = await real.exec(cmd, args, { env, argv0 });
  assert.equal(old.code, 127);
  assert.equal(fixed.code, 0);
  const before = JSON.parse(old.stdout);
  assert.deepEqual(JSON.parse(fixed.stdout), { ...before, name: "docker" });
  // CoreFoundation may add this in the Node child on macOS.
  if (process.platform === "darwin") delete before.env.__CF_USER_TEXT_ENCODING;
  assert.deepEqual(before, { name: cmd, exe: cmd, args: argv, env });
});

const SSHD = join(NATIVE, "fixtures/sshd");
const BUILD = ["--approved", "build-sshd"];
const BUILD_PHRASE = "build dbdock-native-sshd:1";

async function sshdFiles() {
  const files = await _internal.readSshdContext(createSystem().fs, SSHD);
  assert.deepEqual(Object.keys(files ?? {}), ["Dockerfile", "entrypoint.sh", "sshd_config"], "reviewed fixture hashes match");
  return Object.fromEntries(Object.entries(files).map(([name, bytes]) => [`${SSHD}/${name}`, bytes]));
}

test("docker: explicit preparation runs just one pinned version, approved image pull or fixed sshd build", async () => {
  const socket = "/Users/tester/.orbstack/run/docker.sock";
  for (const [request, args, confirmation] of [
    [["version"], ["version"]],
    ...["postgres:16-alpine", "mysql:8.4", "mongo:7.0", "redis:7.4-alpine"].map((tag) => [["pull", tag], ["pull", tag], `pull ${tag}`]),
    [["build-sshd"], ["build", "-t", "dbdock-native-sshd:1"], BUILD_PHRASE],
  ]) {
    const lines = [];
    const sys = fakeSys({
      env: POLLUTED_ENV, files: args[0] === "build" ? await sshdFiles() : {}, isTTY: !!confirmation,
      prompts: [confirmation], respond: () => ok(fakeVersion),
    });
    sys.out = (line) => lines.push(line);
    multicall(sys);
    sys.state.symlinks.add(SOCKET);
    sys.state.links.set(SOCKET, socket);
    sys.state.sockets.add(socket);
    pollutedHost(sys);
    const seen = watchFs(sys);
    const code = await prepareMain(["--approved", ...request], { loadRuntime: () => ({ sys, prepareDocker }), out: sys.out });
    assert.equal(code, 0);
    assert.deepEqual(sys.calls.map((c) => c.cmd), [...(confirmation ? ["prompt"] : []), MULTICALL, "fs.rm"]);
    if (confirmation) {
      assert.ok(sys.calls[0].args[0].includes(`"${confirmation}"`));
      assert.equal(sys.calls[0].opts.timeoutMs, 120000);
    }
    const call = sys.calls.at(-2);
    const dir = call.env.DOCKER_CONFIG;
    if (args[0] === "build") args.push(`${dir}/sshd`);
    assert.match(dir, /^\/private\/tmp\/dbdock-docker-[a-f0-9]{32}$/);
    assert.equal(call.argv0, "docker");
    assert.deepEqual(call.argv, ["--config", dir, "--host", `unix://${socket}`, ...args]);
    assert.deepEqual(call.env, { DOCKER_CONFIG: dir, HOME: `${dir}/home`, PATH: `${dir}/bin` });
    assert.ok(call.signal && !call.signal.aborted && call.timeoutMs > 0);
    assert.ok(seen.some(([op, p]) => op === "readFile" && p === `${dir}/config.json`));
    assert.ok(seen.some(([op, p]) => op === "readdir" && p === `${dir}/bin`));
    assert.ok(!seen.some(([, p]) => p.startsWith(USER_DOCKER)));
    assert.ok(!sys.dirs.has(dir) && !sys.store.has(`${dir}/config.json`));
    assert.ok(lines.includes("anonymous config removed=true") && !lines.join(" ").includes("private"));
    if (request[0] === "version") assert.ok(lines.includes("client=true server=true"));
  }
});

test("docker: pull and build require exact, timely TTY confirmation before any probe or write", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [argv, phrase] of [[["--approved", "pull", "postgres:16-alpine"], "pull postgres:16-alpine"], [BUILD, BUILD_PHRASE]]) {
    for (const failure of ["no TTY", "generic", "other target", "space", "timeout", "deadline", "late", "EOF", "partial EOF", "SIGINT", "SIGTERM", "SIGHUP"]) {
      const sys = fakeSys({ isTTY: failure !== "no TTY" });
      const seen = watchFs(sys);
      const { input, output } = fakeTty();
      const prompt = createSystem({ stdin: input, stdout: output }).prompt;
      const originalEvents = input.eventNames();
      let signal;
      sys.prompt = (question, opts) => {
        signal = opts.signal;
        return prompt(question, opts);
      };
      for (const method of ["userInfo", "random"]) sys[method] = () => { seen.push(method); throw new Error(method); };
      const pending = prepareDocker(sys, argv);
      if (failure === "timeout") t.mock.timers.tick(PHRASE_TIMEOUT_MS);
      else if (failure.startsWith("SIG")) sys.proc.emit(failure);
      else if (failure.endsWith("EOF")) input.end(failure === "EOF" ? "" : phrase);
      else if (failure !== "no TTY") {
        if (failure === "deadline" || failure === "late") sys.setClock(NOW + PHRASE_TIMEOUT_MS + (failure === "late" ? 1 : 0));
        const wrong = argv === BUILD ? "build dbdock-native-sshd:2" : "pull mysql:8.4";
        input.write(`${({ generic: "yes", "other target": wrong, space: `${phrase} ` })[failure] ?? phrase}\n`);
      }
      assert.equal(await pending, 3, failure);
      assert.equal(!!signal, failure !== "no TTY", failure);
      if (signal) assert.deepEqual(getEventListeners(signal, "abort"), [], failure);
      assert.deepEqual(input.eventNames(), originalEvents, failure);
      assert.deepEqual(sys.proc.eventNames(), [], failure);
      assert.deepEqual([seen, sys.calls, sys.writes], [[], [], []], failure);
    }
  }
});

test("docker: preparation defaults to help and rejects extra args, other images, ambient overrides and foreign build inputs", async () => {
  for (const argv of [[], ["--help"]]) {
    assert.equal(await prepareMain(argv, { loadRuntime: () => assert.fail("should only print"), out: () => {} }), 0);
  }
  for (const argv of [
    ["version"], ["pull", "mysql:8.4"], ["build-sshd"], ["--approved"], ["--approved", "ps"], ["--approved", "run", "N4W"],
    ["--approved", "version", "--context", "x"], ["--approved", "pull", "postgres:latest"], ["--approved", "pull", "dbdock-native-sshd:1"],
    ["--approved", "pull", "mysql:8.4", "--host", "x"], ["--approved", "build-sshd", "/elsewhere"], ["--approved", "build", "-t", "x", "."],
  ]) {
    const sys = fakeSys();
    assert.equal(await prepareDocker(sys, argv), 2);
    assert.deepEqual([sys.calls, sys.writes], [[], []]);
  }
  for (const env of [{ CI: "1" }, { npm_lifecycle_event: "test" }, { [GRANT_ENV]: "active" }, { DBDOCK_NATIVE_SESSION: "active" }, { DOCKER_HOST: "tcp://remote" }, { DOCKER_CONTEXT: "other" }, { HOME: "/other" }]) {
    const sys = fakeSys({ env });
    assert.equal(await prepareDocker(sys, ["--approved", "version"]), 3);
    assert.deepEqual([sys.calls, sys.writes], [[], []]);
  }
  for (const change of [
    (s) => s.state.links.set(SSHD, "/other"), (s) => s.state.symlinks.add(`${SSHD}/Dockerfile`),
    (s) => s.store.set(`${SSHD}/extra`, "extra"), (s) => s.store.delete(`${SSHD}/entrypoint.sh`),
  ]) {
    const sys = fakeSys({ files: await sshdFiles(), prompts: [BUILD_PHRASE] });
    change(sys);
    assert.equal(await prepareDocker(sys, BUILD), 3);
    assert.deepEqual(sys.calls.map((c) => c.cmd), ["prompt"]);
    assert.deepEqual(sys.writes, []);
  }
});

test("docker: every sshd file is pinned by bytes; hard links and swapped handles are refused before reading", async () => {
  const approved = await sshdFiles();
  for (const path of Object.keys(approved)) {
    for (const fault of ["edited", "hard link", "linked at open", "replaced at open", "not regular", "replaced during read"]) {
      const sys = fakeSys({ files: approved, prompts: [BUILD_PHRASE] });
      const seen = watchFs(sys);
      if (fault === "edited") {
        const changed = Buffer.from(approved[path]);
        changed[0] ^= 1;
        sys.store.set(path, changed);
      }
      if (fault === "hard link") sys.state.meta.set(path, { uid: 502, ino: 800, nlink: 2 });
      const open = sys.fs.openNoFollow;
      sys.fs.openNoFollow = async (p) => {
        const handle = await open(p);
        if (p !== path) return handle;
        const { stat, read } = handle;
        handle.stat = async () => {
          const s = await stat();
          if (fault === "linked at open") s.nlink = 2;
          if (fault === "replaced at open") s.ino++;
          if (fault === "not regular") s.isFile = () => false;
          return s;
        };
        handle.read = async (...args) => {
          if (fault === "replaced during read") sys.state.meta.get(p).ino++;
          return read(...args);
        };
        return handle;
      };
      assert.equal(await prepareDocker(sys, BUILD), 3, fault);
      assert.deepEqual(sys.calls.map((c) => c.cmd), ["prompt"], fault);
      assert.deepEqual(sys.writes, [], fault);
      assert.ok(!seen.some(([op, p]) => op === "readFile" || p === DOCKER || p === SOCKET), fault);
      assert.equal(sys.events.includes(`read ${path}`), ["edited", "replaced during read"].includes(fault), fault);
      assert.equal(sys.events.includes(`close ${path}`), fault !== "hard link", fault);
    }
  }
});

test("docker: build receives only the verified private snapshot even if the checkout changes after verification", async () => {
  const approved = await sshdFiles();
  let context;
  let contents;
  const sys = fakeSys({ files: approved, respond: async (cmd, args, opts, s) => {
    context = args.at(-1);
    contents = Object.fromEntries((await s.fs.readdir(context)).map((name) => [name, s.store.get(`${context}/${name}`)]));
    return ok();
  } });
  const { input, output } = fakeTty();
  sys.prompt = createSystem({ stdin: input, stdout: output }).prompt;
  const mkdir = sys.fs.mkdirExclusive;
  sys.fs.mkdirExclusive = async (p) => {
    if (!sys.writes.length) {
      for (const name of Object.keys(approved)) sys.store.set(name, Buffer.from("replaced"));
      sys.store.set(`${SSHD}/extra`, Buffer.from("unreviewed"));
    }
    return mkdir(p);
  };
  const pending = prepareDocker(sys, BUILD);
  input.write(`${BUILD_PHRASE}\n`);
  assert.equal(await pending, 0);
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(sys.calls.length, 1);
  const [call] = sys.calls;
  assert.equal(context, `${call.env.DOCKER_CONFIG}/sshd`);
  assert.deepEqual(call.args, ["build", "-t", "dbdock-native-sshd:1", context]);
  assert.deepEqual(Object.keys(contents).sort(), ["Dockerfile", "entrypoint.sh", "sshd_config"]);
  for (const [name, bytes] of Object.entries(contents)) {
    assert.deepEqual(bytes, approved[`${SSHD}/${name}`]);
    assert.notDeepEqual(bytes, sys.store.get(`${SSHD}/${name}`));
    assert.equal(sys.events.filter((e) => e === `read ${SSHD}/${name}`).length, 1);
  }
  assert.ok(!sys.dirs.has(context) && !sys.dirs.has(call.env.DOCKER_CONFIG));
  assert.ok(![...sys.store.keys()].some((p) => p.startsWith(`${context}/`)));
});

test("docker: a partial, interrupted or altered sshd snapshot is never built and is safely reclaimed", async () => {
  const files = await sshdFiles();
  for (const fault of ["write error", "interrupt", "directory swap", "extra", "edited", "hard link", "build failure", "build cancelled"]) {
    const sys = fakeSys({ files, prompts: [BUILD_PHRASE], respond: (cmd, args, opts, s) => {
      if (fault === "build cancelled") s.proc.emit("SIGINT");
      return { code: 125, stdout: "", stderr: "private" };
    } });
    const write = sys.fs.writeFileExclusive;
    sys.fs.writeFileExclusive = async (path, bytes) => {
      await write(path, bytes);
      if (!path.endsWith("/sshd/Dockerfile")) return;
      if (fault === "write error") throw new Error("partial write");
      if (fault === "interrupt") sys.proc.emit("SIGTERM");
      if (fault === "directory swap") sys.state.meta.get(`${sys.writes[0]}/sshd`).ino++;
      if (fault === "extra") sys.store.set(`${path}.bak`, "extra");
      if (fault === "edited") sys.store.set(path, Buffer.from("edited"));
      if (fault === "hard link") sys.state.meta.get(path).nlink = 2;
    };
    const code = await prepareDocker(sys, BUILD);
    assert.equal(code, ({ interrupt: 130, "build cancelled": 130, "build failure": 125 })[fault] ?? 1, fault);
    assert.deepEqual(sys.calls.map((c) => c.cmd), fault.startsWith("build ") ? ["prompt", DOCKER] : ["prompt"], fault);
    const [dir] = sys.writes;
    if (fault === "directory swap" || fault === "interrupt") assert.ok(!sys.writes.includes(`${dir}/sshd/entrypoint.sh`), fault);
    assert.equal(sys.events.filter((e) => e === `rm ${dir}`).length, 1, fault);
    assert.ok(![...sys.dirs, ...sys.store.keys()].some((p) => p === dir || p.startsWith(`${dir}/`)), fault);
    assert.deepEqual(sys.proc.eventNames(), [], fault);
  }
});

test("docker: preparation fails closed on drift, interruption, timeout or partial creation and never retries", async () => {
  for (const which of ["cli", "socket", "config", "helper", "partial", "signal", "timeout", "exit", "incomplete", "replacement", "rm"]) {
    const sys = fakeSys({ respond: (cmd, args, opts, s) => {
      if (which === "signal") s.proc.emit("SIGTERM");
      if (which === "timeout") return { code: 124, timedOut: true, stdout: "", stderr: "private" };
      if (which === "incomplete") return ok("Client:\n Version: 27\n");
      if (which === "replacement") s.state.meta.get(opts.env.DOCKER_CONFIG).ino++;
      return which === "exit" ? { code: 127, stdout: "", stderr: "private" } : ok(fakeVersion);
    } });
    multicall(sys);
    if (which === "rm") sys.fs.rm = async () => { throw new Error("busy"); };
    const write = sys.fs.writeFileExclusive;
    sys.fs.writeFileExclusive = async (path, data) => {
      assert.equal(data, "{}\n");
      if (which === "partial") throw new Error("partial");
      await write(path, which === "config" ? "changed" : data);
      if (which === "helper") sys.store.set(`${sys.writes[0]}/bin/helper`, "file");
      if (which === "cli" || which === "socket") sys.state.meta.set(which === "cli" ? MULTICALL : SOCKET, { ino: 888, uid: 502 });
    };
    const code = await prepareDocker(sys, ["--approved", "version"]);
    const expected = { signal: 130, timeout: 124, exit: 127, incomplete: 1, replacement: 1, rm: 1 };
    assert.equal(code, expected[which] ?? (which === "partial" ? 3 : 1), which);
    assert.equal(sys.calls.length, which in expected ? 1 : 0, which);
    assert.equal(sys.dirs.has(sys.writes[0]), which === "replacement" || which === "rm", which);
    assert.equal(sys.proc.listenerCount("SIGTERM"), 0);
  }
});

test("docker: multicall N7, read-only N4 and N6 use the same argv0 for preflight, containers and cleanup", async () => {
  for (const id of ["N7", "N4", "N6"]) {
    const { item, sys } = unattended(id, { env: POLLUTED_ENV });
    multicall(sys);
    const result = await run(item, sys);
    assert.equal(result.status, "passed", id);
    const calls = assertPinnedCalls(sys, result, { cli: MULTICALL });
    for (const sub of ["image", "ps", "run", "exec", "inspect", "port", "rm", "volume"]) assert.ok(calls.some((c) => c.args[0] === sub), `${id}: ${sub}`);
    if (id === "N6") assert.ok(calls.some((c) => c.args[0] === "network" && c.args[1] === "rm"));
    assert.ok(!calls.some((c) => ["version", "pull", "build"].includes(c.args[0])));
  }
});

test("docker: overrides are refused before anything is created; the CLI never comes from PATH", async () => {
  for (const env of [{ DOCKER_HOST: "tcp://10.0.0.5:2376" }, { DOCKER_HOST: `unix://${SOCKET}` }, { DOCKER_CONTEXT: "remote" }]) {
    const { item, sys } = unattended("N4", { env });
    const result = await run(item, sys);
    assert.equal(result.status, "refused");
    assert.ok(!sys.calls.some((c) => c.cmd === DOCKER || c.cmd === "cargo"), JSON.stringify(env));
    assert.ok(!sys.writes.some((w) => w.endsWith("/docker") || w.includes("/docker/")), "no private config before the checks pass");
  }
  // No trusted CLI: refused even with one on PATH.
  const bare = unattended("N4", { env: { PATH: "/tmp/evil:/usr/bin" } });
  bare.sys.state.executables.clear();
  bare.sys.state.executables.add("/tmp/evil/docker");
  bare.sys.dirs.add("/tmp/evil");
  const bareResult = await run(bare.item, bare.sys);
  assert.equal(bareResult.status, "refused");
  assert.match(stepsOf(bare.sys, bareResult).preflight.evidence.join(" "), /no docker CLI at a trusted location.*PATH is not searched/);
  assert.ok(!bare.sys.calls.some((c) => String(c.cmd).endsWith("docker")));

  // The first trusted location that exists decides; a bad one is refused, not skipped.
  const cases = [
    ["group-writable", (s) => (s.state.modes = new Map([[DOCKER, 0o775]])), /writable by group or others/],
    ["foreign owner", (s) => s.state.meta.set(DOCKER, { ino: 9001, birthtimeMs: 0, uid: 777 }), /belongs to another account/],
    ["dangling link", (s) => { s.state.symlinks.add(DOCKER); s.state.links.set(DOCKER, "/nowhere/docker"); }, /does not resolve to a regular file/],
  ];
  for (const [name, patch, message] of cases) {
    const { item, sys } = unattended("N4");
    sys.state.executables.add("/opt/homebrew/bin/docker");
    patch(sys);
    const result = await run(item, sys);
    assert.equal(result.status, "refused", name);
    assert.match(stepsOf(sys, result).preflight.evidence.join(" "), message, name);
    assert.ok(!sys.calls.some((c) => String(c.cmd).endsWith("docker")), `${name}: no fallback to /opt/homebrew/bin/docker`);
    assert.ok(!sys.dirs.has(`${result.runDir}/docker`), `${name}: no private config`);
  }
  // A later trusted location is used when the earlier ones do not exist; it is executed by its canonical path.
  const brew = unattended("N4");
  brew.sys.state.executables.delete(DOCKER);
  brew.sys.state.executables.add("/opt/homebrew/Cellar/docker/27.0/bin/docker");
  brew.sys.state.symlinks.add("/opt/homebrew/bin/docker");
  brew.sys.state.links.set("/opt/homebrew/bin/docker", "/opt/homebrew/Cellar/docker/27.0/bin/docker");
  brew.sys.state.executables.add("/opt/homebrew/bin/docker");
  const brewed = await run(brew.item, brew.sys);
  assert.equal(brewed.status, "passed");
  assertPinnedCalls(brew.sys, brewed, { cli: "/opt/homebrew/Cellar/docker/27.0/bin/docker" });
});

test("docker: the default socket is pinned by its canonical path; missing, foreign, replaced or unexpected endpoints are refused first", async () => {
  const refusedWith = async (patch, message) => {
    const { item, sys } = unattended("N4");
    const seen = watchFs(sys);
    patch(sys);
    const result = await run(item, sys);
    assert.equal(result.status, "refused", String(message));
    assert.match(stepsOf(sys, result).preflight.evidence.join(" "), message);
    assert.ok(!sys.calls.some((c) => c.cmd === DOCKER), `${message}: no docker call`);
    assert.ok(!sys.dirs.has(`${result.runDir}/docker`), `${message}: no private config`);
    assert.ok(!seen.some(([op, p]) => p.startsWith(USER_DOCKER) && p !== `${USER_DOCKER}/run/docker.sock`), `${message}: ~/.docker is not browsed`);
    return sys;
  };
  await refusedWith((s) => s.state.sockets.delete(SOCKET), /does not exist; enable the default Docker socket/);
  await refusedWith((s) => { s.state.sockets.delete(SOCKET); s.store.set(SOCKET, "not a socket"); }, /neither a socket nor a link/);
  await refusedWith((s) => { s.state.symlinks.add(SOCKET); s.state.links.set(SOCKET, "/tmp/evil.sock"); s.state.sockets.add("/tmp/evil.sock"); }, /resolves outside the allowed local daemon sockets/);
  await refusedWith((s) => { s.state.symlinks.add(SOCKET); s.state.links.set(SOCKET, "/Users/other/.docker/run/docker.sock"); s.state.sockets.add("/Users/other/.docker/run/docker.sock"); }, /resolves outside/);
  await refusedWith((s) => { s.state.symlinks.add(SOCKET); s.state.meta.set(SOCKET, { ino: 9002, birthtimeMs: 0, uid: 777 }); }, /neither a socket nor a link owned by root or this account/);
  await refusedWith((s) => { s.state.symlinks.add(SOCKET); s.state.links.set(SOCKET, `${USER_DOCKER}/run/docker.sock`); s.store.set(`${USER_DOCKER}/run/docker.sock`, "file"); }, /does not resolve to a unix socket/);
  await refusedWith((s) => s.state.meta.set(SOCKET, { ino: 9003, birthtimeMs: 0, uid: 777 }), /belongs to another account/);

  // Docker Desktop's link into the account home: only that socket's inode is checked, and calls go to the target.
  const desktop = `${USER_DOCKER}/run/docker.sock`;
  const { item, sys } = unattended("N7");
  const seen = watchFs(sys);
  pollutedHost(sys);
  sys.state.symlinks.add(SOCKET);
  sys.state.meta.set(SOCKET, { ino: 9004, birthtimeMs: 0, uid: 0 });
  sys.state.links.set(SOCKET, desktop);
  sys.state.sockets.add(desktop);
  const result = await run(item, sys);
  assert.equal(result.status, "passed");
  assertPinnedCalls(sys, result, { socket: desktop });
  const userTouches = seen.filter(([, p]) => p.startsWith(USER_DOCKER));
  assert.ok(userTouches.length > 0 && userTouches.every(([op, p]) => p === desktop && (op === "lstat" || op === "realpath")), JSON.stringify(userTouches));
});

test("docker: every call of N7, N4 and N6 uses the private anonymous config, private HOME and empty PATH; nothing falls back to the host", async () => {
  for (const id of ["N7", "N4", "N6", "N4W"]) {
    const configs = [];
    const { item, sys } = unattended(id, {
      env: POLLUTED_ENV,
      respond: (world) => (cmd, args, opts, s) => {
        if (cmd === DOCKER) {
          const cfg = opts.env.DOCKER_CONFIG;
          configs.push({ text: s.store.get(`${cfg}/config.json`), bin: [...s.store.keys(), ...s.dirs].filter((p) => p.startsWith(`${cfg}/bin/`)), home: s.dirs.has(`${cfg}/home`) });
        }
        return world.respond(cmd, args, opts, s);
      },
    });
    const seen = watchFs(sys);
    pollutedHost(sys);
    const result = await run(item, sys);
    assert.equal(result.status, "passed", id);
    const calls = assertPinnedCalls(sys, result);
    assert.equal(configs.length, calls.length);
    for (const c of configs) {
      assert.equal(c.text, "{}\n", `${id}: anonymous config at every call`);
      const parsed = JSON.parse(c.text);
      for (const key of ["auths", "credsStore", "credHelpers", "currentContext"]) assert.equal(parsed[key], undefined, key);
      assert.deepEqual(c.bin, [], `${id}: PATH directory is empty, so no docker-credential-* can be discovered`);
      assert.ok(c.home, `${id}: private HOME exists`);
    }
    assert.equal(calls[0].args[0], "image", `${id}: the first call is an image query, not a context lookup`);
    assert.ok(!calls.some((c) => ["context", "login", "pull", "build", "info", "version"].includes(c.args[0])), id);
    assert.ok(calls.filter((c) => c.args[0] === "run").every((c) => c.args.includes("--pull=never")), `${id}: no implicit pull`);
    assert.ok(!sys.calls.some((c) => /docker-credential|^security$|^\/tmp\/evil/.test(String(c.cmd))), `${id}: no helper, keychain or PATH binary`);
    assert.ok(!seen.some(([, p]) => p.startsWith(USER_DOCKER)), `${id}: ~/.docker is never touched`);
    const pg = calls.find((c) => c.args[0] === "run" && c.args.includes("POSTGRES_PASSWORD"));
    if (pg) assert.equal(pg.env.POSTGRES_PASSWORD, "ab".repeat(12), "container values still reach `-e`");
    // The config is created after the claim and removed after the last docker call.
    const cfg = `${result.runDir}/docker`;
    const created = sys.writes.indexOf(`${cfg}/config.json`);
    assert.ok(created > sys.writes.indexOf(`${result.runDir}/authorization.json`), `${id}: created inside the claimed run`);
    const order = sys.calls.map((c) => (c.cmd === "fs.rm" ? `rm ${c.args[0]}` : c.cmd));
    assert.ok(order.lastIndexOf(`rm ${cfg}`) > order.lastIndexOf(DOCKER), `${id}: removed after the last docker call`);
    assert.ok(!sys.dirs.has(cfg) && !sys.store.has(`${cfg}/config.json`), `${id}: gone after the run`);
    assert.match(stepsOf(sys, result).cleanup.evidence.join("\n"), /docker-config .*\/docker: removed/);
  }
});

test("docker: a preflight refusal, a failed creation or a replaced socket still removes the config after the last docker call", async () => {
  // Missing image: refused clearly, nothing pulled, config removed.
  const missing = unattended("N7", { respond: (world) => (cmd, args, opts, s) => (cmd === DOCKER && args[0] === "image" && args.includes("mysql:8.4") ? noSuch("mysql:8.4") : world.respond(cmd, args, opts, s)) });
  const r1 = await run(missing.item, missing.sys);
  assert.equal(r1.status, "refused");
  assert.match(stepsOf(missing.sys, r1).preflight.evidence.join(" "), /mysql:8\.4 is not present locally; runs use --pull=never and never pull or build/);
  assert.ok(!missing.sys.calls.some((c) => c.cmd === DOCKER && ["run", "pull"].includes(c.args[0])));
  assert.ok(!missing.sys.dirs.has(`${r1.runDir}/docker`));
  assert.equal(stepsOf(missing.sys, r1).cleanup.status, "passed");

  // The config file cannot be written: no docker call, the partial directory is removed.
  const partial = unattended("N4");
  const write = partial.sys.fs.writeFileExclusive;
  partial.sys.fs.writeFileExclusive = async (p, d) => (p.endsWith("/docker/config.json") ? Promise.reject(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })) : write(p, d));
  const r2 = await run(partial.item, partial.sys);
  assert.equal(r2.status, "refused");
  assert.match(stepsOf(partial.sys, r2).preflight.evidence.join(" "), /cannot write the private Docker config: ENOSPC/);
  assert.ok(!partial.sys.calls.some((c) => c.cmd === DOCKER));
  assert.ok(!partial.sys.dirs.has(`${r2.runDir}/docker`), "partial creation is cleaned");

  // The socket is replaced mid-run: no later docker call starts, cleanup reports errors (never "absent"), the config still goes.
  let swapped = -1;
  const swap = unattended("N4", { world: { cargo: (name, args, opts, s) => {
    if (swapped < 0) {
      swapped = s.calls.length;
      s.state.meta.set(SOCKET, { ino: 9100, birthtimeMs: 0, uid: 502 });
    }
    return ok(passLine(name));
  } } });
  const r3 = await run(swap.item, swap.sys);
  assert.notEqual(r3.status, "passed");
  assert.ok(swapped > 0);
  assert.ok(!swap.sys.calls.slice(swapped).some((c) => c.cmd === DOCKER), "no docker call after the socket changed");
  const cleanup = stepsOf(swap.sys, r3).cleanup;
  assert.equal(cleanup.status, "failed");
  assert.ok(cleanup.evidence.filter((e) => e.startsWith("container")).every((e) => /: error/.test(e)), cleanup.evidence.join("; "));
  assert.ok(!swap.sys.dirs.has(`${r3.runDir}/docker`));

  // Config drift (a helper planted on PATH, or credentials added) stops every later call the same way.
  for (const [name, tamper] of [
    ["helper on PATH", (s, cfg) => s.store.set(`${cfg}/bin/docker-credential-osxkeychain`, "#!/bin/sh")],
    ["credsStore added", (s, cfg) => s.store.set(`${cfg}/config.json`, '{"credsStore":"osxkeychain"}')],
  ]) {
    let at = -1;
    const t = unattended("N4", { world: { cargo: (n, args, opts, s) => {
      if (at < 0) {
        at = s.calls.length;
        tamper(s, `${opts.env.DBDOCK_NATIVE_RUN_DIR}/docker`);
      }
      return ok(passLine(n));
    } } });
    const r = await run(t.item, t.sys);
    assert.notEqual(r.status, "passed", name);
    assert.ok(!t.sys.calls.slice(at).some((c) => c.cmd === DOCKER), `${name}: no docker call after the drift`);
  }
});

test("docker: extra variables never override the pinned environment, and nothing runs before the pin", async () => {
  const unpinned = { sys: fakeSys(), signal: new AbortController().signal, expired: () => false };
  assert.equal((await _internal.docker(unpinned, ["ps"])).code, 127);
  assert.deepEqual(unpinned.sys.calls, []);
  const ctx = await withPinnedDocker({ sys: fakeSys({ respond: (cmd) => (cmd === DOCKER ? ok() : null) }), signal: new AbortController().signal, expired: () => false });
  await _internal.docker(ctx, ["exec", "-e", "MYSQL_PWD", "c", "true"], { env: { MYSQL_PWD: "p", DOCKER_HOST: "tcp://10.0.0.5:2376", DOCKER_CONFIG: USER_DOCKER, PATH: "/tmp/evil", HOME: "/Users/tester" } });
  const call = ctx.sys.calls.at(-1);
  assert.deepEqual(call.env, { MYSQL_PWD: "p", PATH: "/run/docker/bin", HOME: "/run/docker/home", DOCKER_CONFIG: "/run/docker" });
  assert.deepEqual(call.argv, ["--config", "/run/docker", "--host", `unix://${SOCKET}`, "exec", "-e", "MYSQL_PWD", "c", "true"]);
});

test("docker isolation refusal tables: env, trusted CLI, socket and images", () => {
  assert.deepEqual(dockerEnvRefusals({ DOCKER_CONFIG: "/x", DOCKER_TLS_VERIFY: "1" }), [], "ignored, never passed on");
  assert.ok(dockerEnvRefusals({ DOCKER_HOST: "unix:///x" }).length);
  const file = { file: true, symlink: false, uid: 502, mode: 0o755 };
  const cli = { path: DOCKER, real: DOCKER, stat: file, executable: true };
  assert.deepEqual(dockerCliRefusals(cli, 502), []);
  assert.deepEqual(dockerCliRefusals({ ...cli, stat: { ...file, uid: 0 } }, 502), []);
  for (const bad of [null, { ...cli, real: null }, { ...cli, stat: { ...file, mode: 0o757 } }, { ...cli, stat: { ...file, uid: 7 } }, { ...cli, executable: false }, { ...cli, stat: { ...file, file: false, dir: true } }]) {
    assert.ok(dockerCliRefusals(bad, 502).length, JSON.stringify(bad));
  }
  const home = "/Users/tester";
  const sock = { socket: true, symlink: false, uid: 0 };
  const link = { socket: false, symlink: true, uid: 0 };
  assert.deepEqual(dockerSocketRefusals({ link: sock, real: SOCKET, target: sock }, { home, uid: 502 }), []);
  assert.deepEqual(dockerSocketRefusals({ link: sock, real: `/private${SOCKET}`, target: sock }, { home, uid: 502 }), []);
  for (const target of [`${home}/.docker/run/docker.sock`, `${home}/.orbstack/run/docker.sock`, `${home}/.colima/default/docker.sock`]) {
    assert.deepEqual(dockerSocketRefusals({ link, real: target, target: { ...sock, uid: 502 } }, { home, uid: 502 }), [], target);
  }
  for (const [name, probe] of [
    ["missing", { link: null }], ["file", { link: { file: true }, real: SOCKET, target: { file: true } }],
    ["foreign link", { link: { ...link, uid: 7 }, real: `${home}/.docker/run/docker.sock`, target: sock }],
    ["other home", { link, real: "/Users/other/.docker/run/docker.sock", target: sock }], ["tmp", { link, real: "/tmp/docker.sock", target: sock }],
    ["dangling", { link, real: null, target: null }], ["not a socket", { link, real: `${home}/.docker/run/docker.sock`, target: { file: true, uid: 502 } }],
    ["foreign socket", { link: sock, real: SOCKET, target: { ...sock, uid: 7 } }], ["colima profile", { link, real: `${home}/.colima/work/docker.sock`, target: sock }],
  ]) assert.ok(dockerSocketRefusals(probe, { home, uid: 502 }).length, name);
  assert.equal(DOCKER_SOCKET, SOCKET);
  assert.deepEqual(DOCKER_CLI_PATHS.slice(0, 2), ["/usr/local/bin/docker", "/opt/homebrew/bin/docker"]);
  const good = { images: { a: "present" }, leftovers: [] };
  assert.deepEqual(dockerRefusals(good, ["a"]), []);
  assert.match(dockerRefusals({ ...good, images: { a: "missing" } }, ["a"])[0], /not present locally.*--pull=never/);
  assert.match(dockerRefusals({ ...good, images: { a: "error" } }, ["a"])[0], /could not be inspected.*nothing is pulled/);
  assert.ok(dockerRefusals({ ...good, leftovers: null }, ["a"]).length);
  assert.ok(dockerRefusals({ ...good, leftovers: ["dbdock-native-old-pg"] }, ["a"]).length);
  assert.equal(ANONYMOUS_DOCKER_CONFIG, "{}\n");
});

test("docker: plan and template only print the isolation rules; nothing is created", async () => {
  const lines = [];
  const loadRuntime = () => {
    throw new Error("runtime must not load for plan");
  };
  for (const args of [["plan", "N7", "N4", "N6"], ["plan", "N4", "--json"], ["template", "N6"]]) assert.equal(await main(args, { out: (l) => lines.push(l), loadRuntime }), 0);
  const text = lines.join("\n");
  for (const needle of ["<run>/docker", "credsStore", "--config", "/var/run/docker.sock", "不从 PATH 查找", "最后一次 Docker 清理后删除"]) assert.ok(text.includes(needle), needle);
});

test("identity and desktop refusal tables", () => {
  const scope = grant(getItem("N1")).scope;
  const id = { username: QA, passwdHome: QA_HOME, envHome: QA_HOME, consoleUser: QA };
  assert.deepEqual(identityRefusals(id, scope), []);
  for (const patch of [{ username: "seven" }, { envHome: "/tmp" }, { consoleUser: "seven" }, { passwdHome: "/var/qa", envHome: "/var/qa" }]) {
    assert.ok(identityRefusals({ ...id, ...patch }, scope).length, JSON.stringify(patch));
  }
  const probe = {
    lockAcquired: true, accountMarker: QA, realHome: QA_HOME, realKeychain: scope.testKeychain, realApp: scope.app,
    defaultKeychainCode: 0, defaultKeychain: scope.testKeychain, searchListCode: 0, searchList: [scope.testKeychain], keychainItemCount: 0,
    services: { "xyz.phpz.app.dbdock": "absent", "xyz.phpz.app.dbdock.ai": "absent" }, appBundleId: "xyz.phpz.app.dbdock",
    appLocalMarker: true, appExecutable: "/x", appHash: scope.appSha256, appRunning: "none", voiceOver: "none", existingState: [], stateErrors: [],
  };
  assert.deepEqual(desktopRefusals(probe, scope), []);
  for (const patch of [
    { lockAcquired: false }, { accountMarker: "" }, { searchList: null }, { keychainItemCount: null },
    { services: { "xyz.phpz.app.dbdock": "absent" } }, { appRunning: "error" }, { voiceOver: "error" }, { existingState: [APP_STATE_PATHS[6]] },
    { realHome: "/Volumes/x" }, { realKeychain: null }, { realApp: "/Applications/DBDock.app" }, { defaultKeychainCode: 1 }, { searchListCode: 1 },
    { appHash: "e".repeat(64) }, { existingState: [LEGACY_STATE_PATHS[0]] },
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
        seen.push({ name, env: opts.env, session, args, at: s.now() });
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
    const escaped = s.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(s.session, new RegExp(`^item=N4\\nkey=[0-9a-f]{64}\\ndir=${result.runDir}\\ntest=${escaped}\\nexpires=\\d+\\nport\\.pg=\\d+\\nport\\.mysql=\\d+\\n$`));
    assert.equal(s.session.split("\n")[1], `key=${s.env.DBDOCK_NATIVE_SESSION.split(":")[1]}`);
    const expires = Number(/expires=(\d+)/.exec(s.session)[1]);
    assert.ok(expires <= Date.parse(grant(item).expiresAt) && expires - s.at <= 20 * 60 * 1000 + 1000, "a per-step deadline");
    for (const key of ["DBDOCK_NATIVE_PG_PORT", "DBDOCK_NATIVE_MY_PORT", "DBDOCK_NATIVE_DB_USER"]) assert.equal(s.env[key], undefined, key);
  }
  const between = sys.store.get(`${result.runDir}/${SESSION_FILE}`);
  assert.equal(between, undefined, "the session file is gone after the run");
  const rewrites = sys.writes.filter((w) => w.endsWith(SESSION_FILE)).length;
  assert.ok(rewrites >= 2 * seen.length, "written before and cleared after each cargo step");
  const probe = seen.find((s) => s.name === "it::native_sql_probe");
  assert.equal(probe.env.DBDOCK_NATIVE_DB_PASSWORD, ro, "only the password comes from the environment; the user is fixed in Rust");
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
  assert.deepEqual(world.removed.map((n) => n.split("-").pop()).sort(), ["mysql", "pg"], "each container is removed exactly once");
  assert.ok([...world.containers.values()].every((c) => c.removed), "nothing is left behind");
  const steps = stepsOf(sys, result);
  assert.equal(steps.cleanup.status, "passed", steps.cleanup.evidence.join("; "));
  assert.equal(steps["pg-reconnect"].status, "not-run");
  assert.match(steps["pg-reconnect"].evidence[0], /interrupted \(SIGINT\)/);
  assert.match(sys.store.get(`${result.runDir}/summary.md`), /中断：SIGINT/);
  for (const e of ["SIGINT", "SIGTERM", "SIGHUP", "uncaughtException", "unhandledRejection", "beforeExit", "exit"]) assert.equal(sys.proc.listenerCount(e), 0, e);
});

/** Interrupts the first real cargo test of `id`; returns the run, the world and the call index of the interrupt. */
async function interruptedRun(id, { respond, sleep } = {}) {
  let at = -1;
  const { item, world, sys } = unattended(id, {
    world: {
      cargo: async (name, args, opts, fake) => {
        if (at < 0) {
          at = fake.calls.length;
          fake.proc.emit("SIGINT");
          await new Promise((r) => setTimeout(r, 5));
          return { code: 130, stdout: "", stderr: "", aborted: true };
        }
        return ok(passLine(name));
      },
    },
    respond,
  });
  if (sleep) sys.sleep = sleep;
  watchFs(sys);
  const result = await run(item, sys);
  return { item, world, sys, result, at, steps: stepsOf(sys, result) };
}

test("an interrupt never cancels cleanup: every Docker item removes its containers and networks once and reads them back", async () => {
  for (const id of ["N4", "N4W", "N6", "N7"]) {
    const { world, sys, result, at, steps } = await interruptedRun(id);
    assert.ok(at >= 0, `${id} reached a cargo step`);
    assert.deepEqual(sys.proc.exitCodes, [130], id);
    assert.ok(world.containers.size > 0, `${id} created containers`);
    for (const c of world.containers.values()) assert.ok(c.removed, `${id}: ${c.name} removed`);
    for (const [name, n] of world.networks) assert.ok(n.removed, `${id}: network ${name} removed`);
    const removals = world.removed.toSorted();
    assert.deepEqual(removals, [...new Set(removals)], `${id}: one removal per resource`);
    assert.equal(removals.length, world.containers.size + world.networks.size, id);
    if (id === "N6") assert.equal(world.networks.size, 1, "N6 has its internal network");
    assert.equal(steps.cleanup.status, "passed", `${id}: ${steps.cleanup.evidence.join("; ")}`);
    assert.ok(steps.cleanup.evidence.every((e) => /: (removed|absent)$/.test(e)), id);

    const after = sys.calls.slice(at);
    assertPinnedCalls(sys, result);
    assert.ok(!after.some((c) => c.cmd === "cargo" || (c.cmd === DOCKER && ["run", "exec", "create"].includes(c.args[0] === "network" ? c.args[1] : c.args[0]))),
      `${id}: no step command runs after the interrupt`);
    const first = sys.calls.find((c) => c.cmd === DOCKER && c.args[0] === "image");
    const pinned = first.env;
    assert.deepEqual(Object.keys(pinned).sort(), ["DOCKER_CONFIG", "HOME", "PATH"]);
    assert.equal(pinned.DOCKER_CONFIG, `${result.runDir}/docker`);
    const order = sys.calls.map((c) => (c.cmd === "fs.rm" ? `rm ${c.args[0]}` : c.cmd));
    assert.ok(order.lastIndexOf(`rm ${result.runDir}/docker`) > order.lastIndexOf(DOCKER), `${id}: config removed after the last cleanup call`);
    const cleanupCalls = after.filter((c) => c.cmd === DOCKER);
    assert.ok(cleanupCalls.length > 0);
    for (const c of cleanupCalls) {
      assert.ok(!c.aborted && c.signal && !c.signal.aborted, `${id}: cleanup ${c.args.join(" ")} is not cancelled`);
      const readBack = c.args[0] === "ps" || c.args[1] === "ls";
      if (readBack) assert.ok(c.timeoutMs > 0 && c.timeoutMs <= 10000);
      else assert.equal(c.timeoutMs, CLEANUP_CALL_MS, "cleanup calls stay time-bounded");
      assert.deepEqual(c.env, pinned, "same CLI, pinned endpoint and environment as the run");
      assert.deepEqual(c.argv.slice(0, 4), first.argv.slice(0, 4), "same --config and --host as the run");
    }
    assert.notEqual(result.status, "passed");
  }
});

test("an interrupted run still reports real cleanup failures and a spent cleanup budget", async () => {
  const stuck = await interruptedRun("N6", {
    respond: (w) => (cmd, args, opts, fake) => {
      if (cmd === DOCKER && args[0] === "rm" && args.at(-1) === [...w.containers.values()].find((c) => c.name.endsWith("-sshd"))?.id) return ok();
      if (cmd === DOCKER && args[0] === "network" && args[1] === "ls") return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
      return w.respond(cmd, args, opts, fake);
    },
  });
  assert.equal(stuck.steps.cleanup.status, "failed");
  const evidence = stuck.steps.cleanup.evidence.join("\n");
  assert.match(evidence, /container dbdock-native-.*-sshd: error: container still listed/);
  assert.match(evidence, /network dbdock-native-.*: error: network query failed/);
  assert.match(stuck.sys.store.get(`${stuck.result.runDir}/log.txt`), /Cannot connect to the Docker daemon/);
  assert.equal(stuck.result.status, "failed");
  assert.equal(stuck.world.removed.filter((n) => n.endsWith("-sshd")).length, 0);

  const spent = await interruptedRun("N4", { sleep: (ms) => (ms === CLEANUP_BUDGET_MS ? Promise.resolve() : ms >= LOOP_GRACE_MS ? new Promise(() => {}) : Promise.resolve()) });
  assert.equal(spent.steps.cleanup.status, "failed");
  assert.ok(spent.steps.cleanup.evidence.some((e) => /container .*: error/.test(e)), "unfinished removals are errors, never 'absent'");
  assert.match(spent.sys.store.get(`${spent.result.runDir}/log.txt`), /cleanup exceeded 300 s/);
  assert.equal(spent.result.status, "failed");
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

test("P1-2: a step that does not stop after SIGINT holds every resource but the session; the run is never passed", async () => {
  let runDir = "";
  const { item, world, sys } = unattended("N4", {
    world: {
      cargo: (name, args, opts, fake) => {
        if (name !== "it::native_sql_probe") return ok(passLine(name));
        runDir = opts.env.DBDOCK_NATIVE_RUN_DIR;
        fake.proc.emit("SIGINT");
        return new Promise(() => {});
      },
    },
  });
  // The loop grace elapses at once; the cleanup budget and the grant deadline (hours away) never do.
  sys.sleep = (ms) => (ms === LOOP_GRACE_MS ? Promise.resolve() : ms >= CLEANUP_BUDGET_MS ? new Promise(() => {}) : Promise.resolve());
  run(item, sys);
  for (let i = 0; i < 200 && !sys.proc.exitCodes.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(sys.proc.exitCodes, [130]);
  assert.ok(!sys.store.has(`${runDir}/${SESSION_FILE}`), "the session is invalidated, so the running test cannot continue");
  assert.deepEqual(world.removed, [], "no container is removed while the step may still use it");
  assert.ok(!sys.calls.some((c) => c.cmd === DOCKER && c.args[0] === "rm"));
  assert.equal(sys.store.get(`${runDir}/docker/config.json`), "{}\n", "the private Docker config is held with the containers");
  const steps = Object.fromEntries(sys.store.get(`${runDir}/steps.jsonl`).trim().split("\n").map((l) => JSON.parse(l)).map((s) => [s.step, s]));
  assert.equal(steps.cleanup.status, "failed");
  assert.ok(steps.cleanup.evidence.filter((e) => e.startsWith("container")).every((e) => /held: the step loop did not stop; manual recovery/.test(e)));
  assert.match(sys.store.get(`${runDir}/log.txt`), /cleanup keeps every resource except the session file/);
  const summary = sys.store.get(`${runDir}/summary.md`);
  assert.match(summary.split("\n")[0], /：失败$/);
  assert.match(summary, /held: the step loop did not stop/);

  // An interrupted run is never "passed", even if every recorded step passed.
  const all = new Map([["preflight", { status: "passed", evidence: ["x"] }], ...item.steps.map((s) => [s.id, { status: "passed", evidence: ["x"] }]), ["cleanup", { status: "passed", evidence: ["x"] }]]);
  assert.equal(verdict(item, all), "passed");
  assert.equal(verdict(item, all, { interrupted: "SIGINT" }), "incomplete");
});

test("P1-2: a process that is not verified stopped holds app state, keychain items and the lock", async () => {
  const sys = fakeSys({ files: { [`${QA_HOME}/${LOCK_FILE}`]: "run=R1\n", [`${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock/x`]: "c" } });
  sys.alive.add(77);
  sys.processPath = async () => "/Applications/Other.app/Contents/MacOS/Other";
  const ops = { keychain: async () => assert.fail("no keychain call"), appCheck: async () => "none", defaults: async () => assert.fail("no defaults call") };
  const ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops });
  ledger.add({ kind: "process", pid: 77, exe: "/x/DBDock" });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock`, uid: 502, after: 0 });
  ledger.add({ kind: "keychain-item", keychain: "k", service: "s", account: "a", label: "l" });
  ledger.add({ kind: "lock", path: `${QA_HOME}/${LOCK_FILE}`, content: "run=R1\n" });
  const out = Object.fromEntries((await ledger.cleanup()).map((c) => [c.kind, c.status]));
  assert.equal(out.process, "kept-unverified");
  for (const kind of ["app-state", "keychain-item", "lock"]) assert.match(out[kind], /^held: .*manual recovery/, kind);
  assert.ok(sys.store.has(`${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock/x`));
  assert.ok(sys.store.has(`${QA_HOME}/${LOCK_FILE}`));
});

test("P1-9: known_hosts files are read back before any test relies on them", async () => {
  const make = (patch) => {
    const sys = fakeSys({ files: { "/w/ssh/other_ed25519.pub": "ssh-ed25519 AAAAOther dbdock-native" } });
    patch?.(sys);
    return withPinnedDocker({
      sys, work: "/w", ports: { sshd: 50022 }, containers: { sshd: "c" }, signal: undefined,
    });
  };
  const host = (key) => (cmd) => (cmd === DOCKER ? ok(`ssh-ed25519 ${key} root@x\n`) : null);
  const good = await make((s) => (s.exec = async (cmd) => host("AAAAHost")(cmd) ?? { code: 1, stdout: "", stderr: "" }));
  assert.equal((await _internal.HANDLERS["known-hosts"](good)).status, "passed");
  assert.equal(good.sys.store.get("/w/ssh/known_hosts_pinned"), "[127.0.0.1]:50022 ssh-ed25519 AAAAHost\n");
  assert.equal(good.sys.store.get("/w/ssh/known_hosts_empty"), "");

  const same = await make((s) => (s.exec = async (cmd) => host("AAAAOther")(cmd)));
  assert.match((await _internal.HANDLERS["known-hosts"](same)).evidence[0], /mismatch key equals the host key/);
  const loose = await make((s) => (s.exec = async (cmd) => host("AAAAHost")(cmd)));
  const lstat = loose.sys.fs.lstat;
  loose.sys.fs.lstat = async (p) => ({ ...(await lstat(p)), mode: 0o644 });
  assert.match((await _internal.HANDLERS["known-hosts"](loose)).evidence[0], /not a plain 0600 file/);
  const tampered = await make((s) => (s.exec = async (cmd) => host("AAAAHost")(cmd)));
  const readFile0 = tampered.sys.fs.readFile;
  tampered.sys.fs.readFile = async (p) => (p.endsWith("known_hosts_pinned") ? "tampered" : readFile0(p));
  assert.match((await _internal.HANDLERS["known-hosts"](tampered)).evidence[0], /did not read back/);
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
    assert.equal(c.env.DBDOCK_NATIVE_PINNED_KNOWN_HOSTS, undefined, "the pinned file is fixed in Rust");
    assert.equal(c.env.DBDOCK_NATIVE_SSH_PORT, undefined, "the port comes from the session");
  }
  const modes = cargo.filter((c) => c.args.includes("it::native_ssh_rejects_unpinned_host")).map((c) => c.env.DBDOCK_IT_KNOWN_HOSTS.split("_").pop());
  assert.deepEqual(modes, ["mismatch", "empty"]);
  const sshdRun = sys.calls.find((c) => c.cmd === DOCKER && c.args[0] === "run" && c.args.includes("dbdock-native-sshd:1"));
  assert.ok(sshdRun.args.includes("TUNNEL_PASSWORD") && !sshdRun.args.some((a) => a.startsWith("TUNNEL_PASSWORD=")));
  const privateRun = sys.calls.find((c) => c.cmd === DOCKER && c.args[0] === "run" && c.args.includes("native-redis"));
  assert.ok(!privateRun.args.includes("-p"));
});

// ---------------------------------------------------------------- cleanup ownership

async function networkCleanup(check, { remove, cancelOnSleep = false, pinDelay = 0, sleepElapsed = (ms) => ms } = {}) {
  let elapsed = 0;
  let cancel;
  const waits = [];
  const reads = [];
  const advance = (ms) => (elapsed += ms);
  const { item, sys, world } = unattended("N6", {
    respond: (w) => (cmd, args, opts, s) => {
      if (cmd === DOCKER && args[0] === "network") {
        const [name] = w.networks.keys();
        if (args[1] === "rm") {
          const result = w.respond(cmd, args, opts, s);
          return remove ? remove(name, advance) : result;
        }
        if (w.networks.get(name)?.removed) {
          reads.push({ args, at: elapsed, limit: opts.timeoutMs, signal: opts.signal });
          return check(name, reads.length, advance);
        }
      }
      return w.respond(cmd, args, opts, s);
    },
  });
  sys.now = () => NOW + elapsed;
  const readdir = sys.fs.readdir;
  sys.fs.readdir = async (path) => {
    if (path.endsWith("/docker/bin") && [...world.networks.values()].some((n) => n.removed)) advance(pinDelay);
    return readdir(path);
  };
  const sleep = sys.sleep;
  sys.sleep = async (ms, signal) => {
    if (ms === CLEANUP_BUDGET_MS) return new Promise((resolve) => (cancel = resolve));
    if (ms >= LOOP_GRACE_MS) return sleep(ms, signal);
    waits.push({ ms, signal });
    advance(sleepElapsed(ms));
    if (cancelOnSleep) {
      cancel();
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    }
  };
  const result = await run(item, sys);
  const [name] = world.networks.keys();
  const cleanup = stepsOf(sys, result).cleanup;
  const log = sys.store.get(`${result.runDir}/log.txt`);
  assert.equal(sys.calls.filter((c) => c.cmd === DOCKER && c.args[0] === "network" && c.args[1] === "rm").length, 1);
  assert.ok(!sys.calls.some((c) => c.cmd === DOCKER && c.aborted));
  assert.equal(cleanup.status, result.status, cleanup.evidence.join("; "));
  return { name, status: result.status, evidence: cleanup.evidence.join("\n"), log, elapsed, waits, reads };
}

test("docker cleanup: immediate absence or disappearance on the second read succeeds without a second rm", async () => {
  const late = await networkCleanup((name, n) => ok(n === 1 ? `${name}\n` : ""));
  assert.equal(late.status, "passed", late.evidence);
  assert.equal(late.reads.length, 2);
  assert.equal(late.waits.length, 1);
  assert.ok(late.elapsed > 0 && late.elapsed <= 1000);
  for (const read of late.reads) {
    assert.deepEqual(read.args, ["network", "ls", "--filter", `name=^${late.name}$`, "--format", "{{.Name}}"]);
    assert.equal(read.signal, late.waits[0].signal);
    assert.equal(read.limit, 10000 - read.at);
  }
  const gone = await networkCleanup(() => ok());
  assert.equal(gone.status, "passed", gone.evidence);
  assert.equal(gone.reads.length, 1);
  assert.deepEqual(gone.waits, []);
});

test("docker cleanup: continuous visibility fails only at the bounded deadline", async () => {
  const stuck = await networkCleanup((name) => ok(`${name}\n`));
  assert.equal(stuck.status, "failed");
  assert.match(stuck.evidence, /error: network still listed/);
  assert.equal(stuck.elapsed, 10000);
  assert.ok(stuck.reads.length > 1);
  assert.ok(stuck.waits.every(({ ms }) => ms > 0 && ms <= 1000));
  assert.ok(stuck.reads.every(({ at, limit }) => limit > 0 && at + limit <= 10000));
  assert.equal(stuck.log.match(/docker cleanup network .* query #/g).length, stuck.reads.length);
});

function assertNetworkFailure(result, reason) {
  const entry = `network ${result.name}: error: network ${reason}`;
  assert.equal(result.status, "failed");
  assert.ok(result.evidence.split("\n").includes(entry), result.evidence);
  assert.ok(result.log.includes(`cleanup ${entry}\n`));
}

test("docker cleanup: a successful read seeing the target at the deadline is not a timeout", async () => {
  const result = await networkCleanup((name, _n, advance) => {
    advance(10000);
    return ok(`${name}\n`);
  });
  assert.equal(result.elapsed, 10000);
  assert.equal(result.reads.length, 1);
  assert.deepEqual(result.waits, []);
  assert.ok(result.log.includes(`network ${result.name} query #1 exit=0\nstdout: ${result.name}\n\nstderr: `));
  assertNetworkFailure(result, "still listed");
});

test("docker cleanup: the deadline preserves command failures, invalid results and actual timeouts", async () => {
  for (const [reply, reason, trace] of [
    [{ code: 7, stdout: "partial", stderr: "daemon offline" }, "query failed", "exit=7\nstdout: partial\nstderr: daemon offline"],
    [{ ...ok(), error: "read failed" }, "query failed", "exit=0 exception: read failed"],
    [{ ...ok(), stderr: "invalid response" }, "query indeterminate", "exit=0\nstdout: \nstderr: invalid response"],
    [ok("other"), "query indeterminate", "exit=0\nstdout: <unexpected name>"],
    [{ ...ok(), timedOut: true }, "query timed out", "exit=0 timedOut"],
    [{ ...ok(), code: 124 }, "query timed out", "exit=124"],
    [ok(), "query timed out", "exit=0\nstdout: \nstderr: "],
  ]) {
    const result = await networkCleanup((_name, _n, advance) => {
      advance(10000);
      return reply;
    });
    assertNetworkFailure(result, reason);
    assert.ok(result.log.includes(`query #1 ${trace}`));
    assert.equal(result.reads.length, 1);
  }
});

test("docker cleanup: the last wait waking 1 ms early cannot start a last-millisecond query", async () => {
  for (const remaining of [500, 125]) {
    const result = await networkCleanup((name, n, advance) => {
      if (n > 1) return { ...ok(), code: 124, timedOut: true };
      advance(10000 - remaining);
      return ok(name);
    }, { sleepElapsed: (ms) => ms - 1 });
    assert.equal(result.elapsed, 9999);
    assert.deepEqual(result.waits.map((w) => w.ms), [remaining]);
    assert.equal(result.reads.length, 1);
    assertNetworkFailure(result, "still listed");
    assert.doesNotMatch(result.log, /network .* query #2/);
  }
});

test("docker cleanup: visibility respects the cleanup budget and cancellation even on the last wait", async () => {
  const exhausted = await networkCleanup((name, _n, advance) => {
    advance(125);
    return ok(name);
  }, { remove: (name, advance) => {
    advance(CLEANUP_BUDGET_MS - 125);
    return ok(name);
  } });
  assertNetworkFailure(exhausted, "cleanup budget exhausted");
  assert.equal(exhausted.reads[0].limit, 125);
  assert.deepEqual(exhausted.waits, []);
  const cancelled = await networkCleanup((name, _n, advance) => {
    advance(9900);
    return ok(name);
  }, { cancelOnSleep: true });
  assertNetworkFailure(cancelled, "query cancelled");
  assert.equal(cancelled.reads.length, 1);
});

test("docker cleanup: a stalled or reversing clock bounds reads without inventing a timeout", async () => {
  for (const delta of [0, -1]) {
    const result = await networkCleanup((name) => ok(name), { sleepElapsed: () => delta });
    assertNetworkFailure(result, "still listed");
    assert.ok(result.reads.length > 1 && result.reads.length <= 21);
    assert.equal(result.log.match(/docker cleanup network .* query #\d+ exit=0/g).length, result.reads.length);
  }
});

test("docker cleanup: successful list logs keep only verbatim target lines and empty lines", async () => {
  const other = ["other-db,other-app/db", "/foreign", "first second", "service:port", "unrelated\r"];
  const result = await networkCleanup((name) => ok([name, "", ...other, ` ${name}`, `${name} `, `${name}\r`, name, ""].join("\n")));
  assertNetworkFailure(result, "query indeterminate");
  const masked = Array(other.length + 3).fill("<unexpected name>");
  const expected = [result.name, "", ...masked, result.name, ""].join("\n");
  assert.ok(result.log.includes(`network ${result.name} query #1 exit=0\nstdout: ${expected}\nstderr: `));
  assert.doesNotMatch(result.log, /other-db|other-app|foreign|first second|service:port|unrelated|\r/);
});

test("docker cleanup: query failure after visibility is not a lingering network", async () => {
  const unreachable = await networkCleanup(() => ({ code: 1, stdout: "", stderr: "daemon unreachable" }));
  assert.match(unreachable.evidence, /error: network query failed/);
  const failed = await networkCleanup((name, n) => n === 1 ? ok(name) : { code: 7, stdout: "partial reply", stderr: "daemon unreachable" });
  assert.equal(failed.status, "failed");
  assert.match(failed.evidence, /error: network query failed/);
  assert.doesNotMatch(failed.evidence, /still listed/);
  assert.equal(failed.reads.length, 2);
  assert.match(failed.log, /query #1 exit=0.*\nstdout: dbdock-native-.*\nstderr: [\s\S]*query #2 exit=7.*\nstdout: partial reply\nstderr: daemon unreachable/);
});

test("docker cleanup: only a clean, empty result proves absence; errors and timeouts stop the reads", async () => {
  for (const [answer, reason] of [
    [noSuch("network"), /query failed/],
    [{ code: 0, stderr: "" }, /indeterminate/],
    [{ ...ok(), stderr: "incomplete result" }, /indeterminate/],
    [ok("\n"), /indeterminate/],
    [ok("unrelated-network\nsecond-network\n"), /indeterminate/],
    [{ code: 124, timedOut: true, stdout: "partial", stderr: "no response" }, /query timed out/],
  ]) {
    const result = await networkCleanup(() => answer);
    assert.equal(result.status, "failed");
    assert.match(result.evidence, reason);
    assert.doesNotMatch(result.log, /unrelated-network|second-network/);
    assert.equal(result.reads.length, 1);
    assert.equal(result.elapsed, 0);
    if (answer.timedOut) assert.match(result.log, /exit=124 timedOut\nstdout: partial\nstderr: no response/);
  }
  const late = await networkCleanup((_name, _n, advance) => {
    advance(10001);
    return ok();
  });
  assertNetworkFailure(late, "query timed out");
  assert.ok(late.log.includes(`network ${late.name} query #1 exit=0\nstdout: \nstderr: `));
});

test("docker cleanup: the cleanup deadline caps both the child and sleep; cancellation stops retries", async () => {
  const capped = await networkCleanup((name) => ok(name), { remove: (name, advance) => {
    advance(CLEANUP_BUDGET_MS - 125);
    return ok(name);
  } });
  assert.equal(capped.reads.length, 1);
  assert.equal(capped.reads[0].limit, 125);
  assert.deepEqual(capped.waits.map((w) => w.ms), [125]);
  assert.match(capped.evidence, /cleanup budget exhausted/);

  const cancelled = await networkCleanup((name) => ok(name), { cancelOnSleep: true });
  assert.equal(cancelled.reads.length, 1);
  assert.ok(cancelled.reads[0].signal.aborted);
  assert.match(cancelled.evidence, /query cancelled/);
});

test("docker cleanup: pin checks consume the read-back deadline before a child can start", async () => {
  const slow = await networkCleanup(() => ok(), { pinDelay: 800 });
  assert.equal(slow.reads[0].limit, 9200);
  const expired = await networkCleanup(() => ok(), { pinDelay: 10000 });
  assert.equal(expired.status, "failed");
  assert.equal(expired.reads.length, 0);
  assert.match(expired.log, /exit=124 timedOut\nstdout: \nstderr: cleanup deadline reached/);
});

test("docker cleanup: redacted log keeps rm and read-back streams, including exceptions and failed rm", async () => {
  const remove = () => ({
    code: 0, stdout: `rm reply ${TOKEN} /Users/tester/private`,
    stderr: "rm warning password=\"secret with spaces\"\n-----BEGIN OPENSSH PRIVATE KEY-----\nkey-body\n-----END OPENSSH PRIVATE KEY-----",
  });
  const success = await networkCleanup((name, n) => ok(n === 1 ? name : ""), { remove });
  assert.equal(success.status, "passed");
  assert.match(success.log, /rm exit=0.*\nstdout: rm reply «redacted» ~\/private\nstderr: rm warning password=«redacted»\n«private key»/);
  assert.match(success.log, /query #1 exit=0.*\nstdout: dbdock-native-[\s\S]*query #2 exit=0.*\nstdout: \nstderr: /);
  const thrown = await networkCleanup(() => {
    throw Object.assign(new Error("read broke token=literal-secret"), { code: "EPIPE", stdout: "partial stdout", stderr: "partial stderr ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 /Users/foreign/key" });
  }, { remove });
  assert.equal(thrown.status, "failed");
  assert.match(thrown.log, /exit=EPIPE exception: read broke token=«redacted»\nstdout: partial stdout\nstderr: partial stderr ssh-ed25519 «key»/);
  const refused = await networkCleanup(() => ok(), { remove: () => ({ code: 9, stdout: "rm out", stderr: "rm denied" }) });
  assert.match(refused.evidence, /docker network rm failed/);
  assert.equal(refused.reads.length, 0);
  assert.match(refused.log, /rm exit=9.*\nstdout: rm out\nstderr: rm denied/);
  for (const { log } of [success, thrown, refused]) {
    for (const secret of [TOKEN, "/Users/", "key-body", "secret with spaces", "literal-secret", "AAAAC3Nza", "DOCKER_CONFIG", "TUNNEL_PASSWORD"]) {
      assert.ok(!log.includes(secret), secret);
    }
  }
});

test("docker cleanup: one rm -v shares its window across exact container and volume reads", async () => {
  const id = "f".repeat(64);
  const calls = [];
  const sys = fakeSys();
  let now = NOW;
  sys.now = () => now;
  sys.sleep = async (ms) => { now += ms; };
  const docker = async (args, { deadline }) => {
    calls.push({ args, deadline });
    if (args[0] === "inspect") return ok(args.some((a) => a.includes(".Mounts")) ? "vol.1" : NONCE);
    if (args[0] === "rm") return ok(id);
    const target = args[0] === "ps" ? id : "vol.1";
    return ok(calls.filter((c) => c.args[0] === args[0]).length === 1 ? target : "");
  };
  const ledger = createLedger({ sys, nonce: NONCE, ops: { docker } });
  ledger.add({ kind: "container", id });
  assert.equal((await ledger.cleanup())[0].status, "removed");
  const ps = ["ps", "-a", "--no-trunc", "--filter", `id=${id}`, "--format", "{{.ID}}"];
  const vol = ["volume", "ls", "--filter", "name=^vol\\.1$", "--format", "{{.Name}}"];
  assert.deepEqual(calls.slice(2).map((c) => c.args), [["rm", "-f", "-v", id], ps, ps, vol, vol]);
  assert.ok(calls.slice(3).every((c) => c.deadline === NOW + 10000));
  assert.ok(now > NOW);
});

test("ledger: the private Docker config goes after every Docker removal, whatever the registration order, and only if it is still ours", async () => {
  const sys = fakeSys({ files: { "/run/.dbdock-native-owner": "run=R1\n", "/run/docker/config.json": "{}\n" } });
  const order = [];
  const docker = async (args) => {
    order.push(`docker ${args[0]}`);
    if (args[0] === "inspect" && args.includes("-f")) return args.some((a) => a.includes(".Mounts")) ? ok("") : ok(`${NONCE}\n`);
    if (args[0] === "inspect") return noSuch(args.at(-1));
    return ok();
  };
  const rm = sys.fs.rm;
  sys.fs.rm = async (p, o) => (order.push(`rm ${p}`), rm(p, o));
  const stat = await sys.fs.lstat("/run/docker");
  const ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: "/Users/tester", ops: { docker } });
  ledger.add({ kind: "docker-config", path: "/run/docker", dev: stat.dev, ino: stat.ino });
  ledger.add({ kind: "container", name: "c1", id: "c1" });
  const out = await ledger.cleanup();
  assert.deepEqual(out.map((o) => `${o.kind}: ${o.status}`), ["container: removed", "docker-config: removed"]);
  assert.ok(order.includes("docker ps") && order.indexOf("rm /run/docker") > order.lastIndexOf("docker ps"));
  assert.ok(!sys.dirs.has("/run/docker"));

  for (const [name, entry, patch] of [
    ["outside the run", { path: "/elsewhere/docker" }, () => {}],
    ["replaced", { path: "/run/docker", dev: 1, ino: -1 }, () => {}],
    ["linked", { path: "/run/docker" }, (s) => s.state.symlinks.add("/run/docker")],
    ["no run marker", { path: "/run/docker" }, (s) => s.store.delete("/run/.dbdock-native-owner")],
  ]) {
    const s2 = fakeSys({ files: { "/run/.dbdock-native-owner": "run=R1\n", "/run/docker/config.json": "{}\n", "/elsewhere/docker/config.json": "{}\n" } });
    const st = await s2.fs.lstat("/run/docker");
    patch(s2);
    const l2 = createLedger({ sys: s2, runId: "R1", nonce: NONCE, runDir: "/run", home: "/Users/tester", ops: {} });
    l2.add({ kind: "docker-config", dev: st.dev, ino: st.ino, ...entry });
    assert.equal((await l2.cleanup())[0].status, "kept-unverified", name);
  }
});

test("ledger: ownership, query errors, read-back of containers and volumes", async () => {
  const state = new Map([["mine", { owner: NONCE, vols: ["v1"] }], ["theirs", { owner: "other", vols: [] }], ["stuck", { owner: NONCE, vols: [], stays: true }], ["leaky", { owner: NONCE, vols: ["v2"], leaks: true }]]);
  const docker = async (args) => {
    const name = args.at(-1);
    if (args[0] === "volume") return listed(args, [...state.values()].flatMap((c) => c.leaks ? c.vols : []));
    if (args[0] === "ps") return listed(args, [...state.keys()].filter((id) => !state.get(id).removed));
    if (name === "flaky") return { code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" };
    const c = state.get(name);
    if (args[0] === "rm") {
      if (!c.stays) c.removed = true;
      return ok();
    }
    if (!c || c.removed) return noSuch(name);
    if (args.some((a) => a.includes(".Mounts"))) return ok(c.vols.join(" "));
    return ok(`${c.owner}\n`);
  };
  const sys = fakeSys({ files: { "/run/.dbdock-native-owner": "item=N4\nrun=R1\n", "/run/work/a": "1", "/elsewhere/b": "2" } });
  let now = NOW;
  sys.now = () => now;
  sys.sleep = async (ms) => { now += ms; };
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
  });
  sys.state.symlinks.add(`${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock`);
  let appState = "running";
  const prefs = { present: true };
  const ops = {
    pasteboard: async (args) => ok(args[1] === "7" ? "cleared" : "changed"),
    keychain: async (args) => (args[0] === "exists" ? ok("absent") : ok({ a: "deleted", b: "absent" }[args[3]] ?? "error:-25308")),
    keychainReady: async () => true,
    appCheck: async () => appState,
    voiceOverCheck: async () => "running",
    defaults: async (args) => {
      sys.calls.push({ cmd: "defaults", args });
      if (args[0] === "delete") prefs.present = false;
      return prefs.present ? ok("{}") : { code: 1, stdout: "", stderr: "Domain xyz.phpz.app.dbdock does not exist" };
    },
  };
  const created = { uid: 502, after: 0 };
  const make = () => createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops });
  let ledger = make();
  ledger.add({ kind: "clipboard", name: "mine", count: 7 });
  ledger.add({ kind: "clipboard", name: "changed", count: 8 });
  for (const account of ["a", "b", "c"]) ledger.add({ kind: "keychain-item", keychain: "k", service: "s", account, label: account });
  ledger.add({ kind: "voiceover", name: "VoiceOver" });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`, ...created });
  ledger.add({ kind: "session", path: "/run/.dbdock-native-session" });
  ledger.add({ kind: "lock", path: "/lock2", content: "run=R1\n" });
  const first = await ledger.cleanup();
  const by = (name) => first.find((c) => c.name === name).status;
  assert.equal(first[0].kind, "session", "the session is invalidated first");
  assert.equal(by("mine"), "removed");
  assert.equal(by("changed"), "kept-unverified", "someone else's clipboard content is left alone");
  const heldByInstance = "held: another DBDock instance is running; manual recovery";
  assert.deepEqual(["a", "b", "c"].map(by), [heldByInstance, heldByInstance, heldByInstance], "keychain items wait for no instance at all");
  assert.equal(by("VoiceOver"), "kept-unverified");
  assert.equal(by(`${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`), heldByInstance, "never while an instance runs");
  assert.ok(sys.store.has(`${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`));
  assert.ok(!sys.calls.some((c) => c.cmd === "defaults"));
  assert.equal(by("/lock2"), heldByInstance);
  assert.equal(first.at(-1).kind, "lock", "the lock is released last");

  appState = "none";
  ledger = make();
  for (const account of ["a", "b", "c"]) ledger.add({ kind: "keychain-item", keychain: "k", service: "s", account, label: account });
  ledger.add({ kind: "lock", path: "/lock2", content: "run=R1\n" });
  const items = Object.fromEntries((await ledger.cleanup()).map((c) => [c.name, c.status]));
  assert.deepEqual(["a", "b", "c"].map((n) => items[n]), ["removed", "absent", "error: keychain helper error:-25308"]);
  assert.equal(items["/lock2"], "kept-unverified", "another run's lock is left alone");

  ledger = make();
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`, ...created });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock`, ...created });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock`, ...created });
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Other/thing`, ...created });
  ledger.add({ kind: "lock", path: `${QA_HOME}/${LOCK_FILE}`, content: "run=R1\n" });
  const second = Object.fromEntries((await ledger.cleanup()).map((c) => [c.name, c.status]));
  assert.equal(second[`${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`], "removed");
  assert.deepEqual(sys.calls.filter((c) => c.cmd === "defaults").map((c) => c.args.join(" ")), ["delete xyz.phpz.app.dbdock", "read xyz.phpz.app.dbdock"], "flushed, then read back");
  assert.equal(second[`${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock`], "removed");
  assert.equal(second[`${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock`], "kept-unverified", "symlinks are not followed");
  assert.equal(second[`${QA_HOME}/Library/Other/thing`], "kept-unverified");
  assert.equal(second[`${QA_HOME}/${LOCK_FILE}`], "removed");

  appState = "error";
  ledger = make();
  ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/WebKit/xyz.phpz.app.dbdock`, ...created });
  assert.match((await ledger.cleanup())[0].status, /^held: the DBDock instance check failed/);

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

test("P0-3: app state is removed only with proof this run created it; someone else's is kept", async () => {
  const dataDir = `${QA_HOME}/${APP_STATE_PATHS[0]}`;
  const cache = `${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock`;
  const setup = () => {
    const sys = fakeSys({ files: { [`${dataDir}/.dbdock-native-owner`]: "run=R1\n", [`${cache}/x`]: "c" } });
    const ops = { appCheck: async () => "none", defaults: async () => ok() };
    return { sys, ledger: createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops }) };
  };
  const statOf = async (sys, p) => sys.fs.lstat(p);

  let { sys, ledger } = setup();
  let s = await statOf(sys, dataDir);
  ledger.add({ kind: "app-state", path: dataDir, marker: true, dev: s.dev, ino: s.ino });
  assert.equal((await ledger.cleanup())[0].status, "removed", "own directory, own inode, own marker");

  ({ sys, ledger } = setup());
  s = await statOf(sys, dataDir);
  ledger.add({ kind: "app-state", path: dataDir, marker: true, dev: s.dev, ino: s.ino + 1 });
  assert.equal((await ledger.cleanup())[0].status, "kept-unverified", "replaced by another directory");
  assert.ok(sys.store.has(`${dataDir}/.dbdock-native-owner`));

  ({ sys, ledger } = setup());
  sys.store.set(`${dataDir}/.dbdock-native-owner`, "run=OTHER\n");
  s = await statOf(sys, dataDir);
  ledger.add({ kind: "app-state", path: dataDir, marker: true, dev: s.dev, ino: s.ino });
  assert.equal((await ledger.cleanup())[0].status, "kept-unverified", "another run's marker");

  for (const [label, entry] of [["created before launch", { uid: 502, after: NOW + 60000 }], ["another owner", { uid: 999, after: 0 }], ["no proof", {}]]) {
    ({ sys, ledger } = setup());
    ledger.add({ kind: "app-state", path: cache, ...entry });
    assert.equal((await ledger.cleanup())[0].status, "kept-unverified", label);
    assert.ok(sys.store.has(`${cache}/x`), label);
  }

  ({ sys, ledger } = setup());
  sys.state.links.set(`${QA_HOME}/Library/Caches`, "/Volumes/shared/Caches");
  sys.dirs.add("/Volumes/shared/Caches");
  ledger.add({ kind: "app-state", path: cache, uid: 502, after: 0 });
  assert.equal((await ledger.cleanup())[0].status, "kept-unverified", "a symlinked parent is not followed");
});

test("P0-3: the app data directory is registered only after this run created it exclusively", async () => {
  const dataDir = `${QA_HOME}/${APP_STATE_PATHS[0]}`;
  const ctx = (files = {}) => {
    const added = [];
    const sys = fakeSys({ files });
    for (const dir of [QA_HOME, `${QA_HOME}/Library`, `${QA_HOME}/Library/Application Support`]) sys.dirs.add(dir);
    return {
      added, sys, home: QA_HOME, uid: 502, runId: "R1", words: { sqlite: "a", pg: "b", redis: "c", down: "d" }, listeners: {}, ports: {},
      ledger: { add: (e) => (added.push(e), e) },
    };
  };
  const good = ctx();
  assert.equal((await _internal.HANDLERS["app-data"](good, { connections: ["sqlite"] })).status, "passed");
  assert.deepEqual(good.added.map((e) => [e.kind, e.marker, typeof e.ino]), [["app-state", true, "number"]]);
  assert.equal(good.sys.store.get(`${dataDir}/.dbdock-native-owner`), "run=R1\n");

  // Another process created it between the absence check and mkdir: nothing is registered or touched.
  const race = ctx();
  const mkdirExclusive = race.sys.fs.mkdirExclusive;
  race.sys.fs.mkdirExclusive = async (p) => {
    if (p === dataDir) {
      race.sys.store.set(`${dataDir}/connections.json`, "theirs");
      race.sys.dirs.add(dataDir);
    }
    return mkdirExclusive(p);
  };
  const r = await _internal.HANDLERS["app-data"](race, { connections: ["sqlite"] });
  assert.equal(r.status, "failed");
  assert.match(r.evidence[0], /nothing registered/);
  assert.deepEqual(race.added, []);
  assert.equal(race.sys.store.get(`${dataDir}/connections.json`), "theirs");

  for (const rel of [APP_STATE_PATHS[0], APP_STATE_PATHS[3], LEGACY_STATE_PATHS[0]]) {
    const pre = ctx({ [`${QA_HOME}/${rel}/x`]: "theirs" });
    assert.equal((await _internal.HANDLERS["app-data"](pre, { connections: ["sqlite"] })).status, "failed", rel);
    assert.deepEqual(pre.added, [], rel);
  }
});

test("P1-1: every removal is read back; errors are never reported as removed or absent", async () => {
  const plist = `${QA_HOME}/Library/Preferences/xyz.phpz.app.dbdock.plist`;
  const base = (ops, files = { [plist]: "p" }) => {
    const sys = fakeSys({ files });
    return { sys, ledger: createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops: { appCheck: async () => "none", ...ops } }) };
  };
  const gone = { code: 1, stdout: "", stderr: "Domain xyz.phpz.app.dbdock does not exist" };
  const cases = [
    ["defaults delete fails", { defaults: async (a) => (a[0] === "delete" ? { code: 1, stdout: "", stderr: "cfprefsd unavailable" } : gone) }, /^error: defaults delete exited 1/],
    ["domain still readable", { defaults: async (a) => (a[0] === "delete" ? ok() : ok("{ x = 1; }")) }, /^error: preference domain still readable/],
    ["read fails differently", { defaults: async (a) => (a[0] === "delete" ? ok() : { code: 1, stdout: "", stderr: "permission denied" }) }, /^error: preference domain still readable/],
  ];
  for (const [label, ops, want] of cases) {
    const { ledger } = base(ops);
    ledger.add({ kind: "app-state", path: plist, uid: 502, after: 0 });
    assert.match((await ledger.cleanup())[0].status, want, label);
  }
  const stuck = base({ defaults: async () => gone });
  stuck.sys.fs.rm = async () => {};
  stuck.ledger.add({ kind: "app-state", path: plist, uid: 502, after: 0 });
  assert.match((await stuck.ledger.cleanup())[0].status, /^error: still present/);

  const kc = (exists) => base({ keychain: async (a) => ok(a[0] === "exists" ? exists : "deleted"), keychainReady: async () => true }, {});
  for (const [exists, want] of [["absent", "removed"], ["present", /^error: read-back present/], ["error:-25293", /^error: read-back error:-25293/]]) {
    const { ledger } = kc(exists);
    ledger.add({ kind: "keychain-item", keychain: "k", service: "s", account: "a", label: "l" });
    const status = (await ledger.cleanup())[0].status;
    if (typeof want === "string") assert.equal(status, want);
    else assert.match(status, want, exists);
  }

  const locks = base({}, { [`${QA_HOME}/${LOCK_FILE}`]: "run=R1\n" });
  locks.sys.state.broken.add(`${QA_HOME}/${LOCK_FILE}`);
  locks.ledger.add({ kind: "lock", path: `${QA_HOME}/${LOCK_FILE}`, content: "run=R1\n" });
  assert.match((await locks.ledger.cleanup())[0].status, /^error: lock unreadable \(EACCES\)/, "EACCES is not absent");
  const missing = base({}, {});
  missing.ledger.add({ kind: "lock", path: `${QA_HOME}/${LOCK_FILE}`, content: "run=R1\n" });
  assert.equal((await missing.ledger.cleanup())[0].status, "absent");
});

// ---------------------------------------------------------------- manual steps

/**
 * The pasteboard helper: `board` is the system pasteboard with its changeCount. `onRead`
 * lets a test change it between the helper's write and read-back, like another app would.
 */
function pasteboardHelper(board) {
  return (args, input) => {
    if (args[0] === "count") return ok(`${board.count}\n`);
    if (args[0] === "write") {
      // Like the Swift helper: the expected count is compared after stdin, right before clearing.
      board.beforeClear?.(board);
      if (args[1] !== undefined && Number(args[1]) !== board.count) return ok("changed\n");
      board.text = input;
      board.count++;
      const before = board.count;
      board.onRead?.(board);
      return ok(board.text === input && board.count === before ? `written ${board.count}\n` : "mismatch\n");
    }
    if (args[0] === "expect") {
      const before = board.count;
      const text = board.text;
      board.onRead?.(board);
      if (board.count !== before) return ok("changed\n");
      return ok(`${text === input ? "match" : "mismatch"} ${board.count}\n`);
    }
    if (args[0] === "clear-if") {
      if (Number(args[1]) !== board.count) return ok("changed\n");
      board.text = "";
      board.count++;
      return ok("cleared\n");
    }
    return { code: 2, stdout: "", stderr: "" };
  };
}

function manualCtx({ prompts = [], respond = () => null, scope = {}, windows, board = { text: "", count: 40 }, files = {}, onPrompt } = {}) {
  const helper = pasteboardHelper(board);
  const sys = fakeSys({
    prompts,
    files,
    onPrompt,
    respond: (cmd, args, opts) => {
      if (cmd === "/work/bin/windows") return windows ? ok(JSON.stringify(windows.shift())) : { code: 1, stdout: "", stderr: "" };
      if (cmd === "/work/bin/pasteboard") return helper(args, opts.input);
      return respond(cmd, args, opts);
    },
  });
  const ctx = {
    sys, scope, work: "/work", home: QA_HOME, appPid: 4242, signal: new AbortController().signal, listeners: {}, listenerMarks: {},
    windowRefs: { main: 10 }, bin: { windows: "/work/bin/windows", pasteboard: "/work/bin/pasteboard", keychain: "/work/bin/keychain" },
    words: { sqlite: "tamiro", pg: "bakelo", redis: "sunori", down: "kivela", key: "dorapu", value: "lomiva", challenge: "zefagu" },
    secrets: { n3: "n3-synthetic" }, expected: expectedOutputs({ nonce: "kabc", filterK: 50 }), uid: 502, user: QA, board, sqliteFile: "/work/data/native.sqlite",
    expired: () => false, grantExpires: NOW + 3600000, ledger: { entries: [], add: (e) => (ctx.ledger.entries.push(e), e) },
  };
  ctx.clipboardEntry = { kind: "clipboard", count: 40 };
  return ctx;
}

test("manual steps: skip, silence and wrong answers never pass; raw answers are never stored", async () => {
  const item = getItem("N2");
  const step = item.steps.find((s) => s.id === "grid-rows-copy");
  const want = expectedOutputs({ nonce: "kabc", filterK: 50 }).clipboard["rows-1-3"];
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: ["s"] }), step.action, step)).status, "not-run");
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: [null] }), step.action, step)).status, "not-run");
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: ["f"] }), step.action, step)).status, "failed");
  assert.equal((await _internal.HANDLERS.manual(manualCtx({ prompts: [""], board: { text: "other", count: 41 } }), step.action, step)).status, "failed");
  const ctx = manualCtx({ prompts: [""], board: { text: want, count: 41 } });
  const right = await _internal.HANDLERS.manual(ctx, step.action, step);
  assert.equal(right.status, "passed", right.evidence.join("; "));
  assert.equal(ctx.clipboardEntry.count, 41, "cleanup will only clear the content this run verified");
  assert.ok(!ctx.sys.calls.some((c) => c.cmd === "pbpaste" || c.cmd === "pbcopy"), "only the changeCount-aware helper touches the pasteboard");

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

test("P1-6: reuse is proved by page and size witnesses in separate sampled phases, not by counts alone", async () => {
  const N1 = getItem("N1");
  const reuse = N1.steps.find((s) => s.id === "settings-reuse");
  assert.equal(reuse.action.phases.length, 2, "each ⌘, is sampled on its own");
  for (const phase of reuse.action.phases) {
    assert.ok(phase.sample.live.some((l) => l.type === "window-set"));
    assert.equal(phase.questions[0].options[phase.questions[0].expect - 1], "About（关于）", "a recreated window would show the default page");
  }
  const same = { windows: 2, ids: [20, 10], frontmost: true };
  const run2 = (prompts, windows) => {
    const ctx = manualCtx({ prompts, windows });
    ctx.windowRefs = { main: 10, settings: 20 };
    return _internal.HANDLERS.manual(ctx, reuse.action, reuse);
  };
  assert.equal((await run2(["", "3", "", "3"], [same, same])).status, "passed");
  assert.equal((await run2(["", "3", "", "1"], [same, same])).status, "failed", "the second reopen landed on General: recreated");
  assert.equal((await run2(["", "3", "", "3"], [same, { windows: 2, ids: [30, 10], frontmost: true }])).status, "failed", "second phase, new window");
  assert.equal((await run2(["", "3", "", "3"], [same])).status, "failed", "a missing sample never passes");

  for (const id of ["debug-console", "help-window"]) {
    const step = N1.steps.find((s) => s.id === id);
    assert.equal(step.action.phases.length, 3, id);
    const [, reopen] = step.action.phases;
    assert.equal(reopen.questions[0].options[reopen.questions[0].expect - 1], "保持缩小后的尺寸", `${id}: size witness`);
    const ref = step.action.phases[0].sample.live.find((l) => l.type === "new-window").record;
    const win = { windows: 2, ids: [40, 10], frontmost: true };
    const ctx = manualCtx({ prompts: ["", "", "1", ""], windows: [win, win, { windows: 1, ids: [10], frontmost: true }] });
    assert.equal((await _internal.HANDLERS.manual(ctx, step.action, step)).status, "passed", id);
    assert.equal(ctx.windowRefs[ref], 40);
    const grown = manualCtx({ prompts: ["", "", "2"], windows: [win, win] });
    assert.equal((await _internal.HANDLERS.manual(grown, step.action, step)).status, "failed", `${id}: default size means recreated`);
  }

  const ai = N1.steps.find((s) => s.id === "ai-entry");
  const [leave, entry] = ai.action.phases;
  assert.ok(leave.instructions.join("").includes("切到 General"));
  assert.equal(leave.questions[0].expect, 1, "the settings window starts on General");
  assert.equal(entry.questions[0].expect, 2, "the AI entry must switch it to AI service");
  const aiCtx = (answers) => manualCtx({
    prompts: ["", answers[0], "", answers[1], ""],
    windows: [{ windows: 2, ids: [50, 10], frontmost: true }, { windows: 2, ids: [50, 10], frontmost: true }, { windows: 1, ids: [10], frontmost: true }],
  });
  assert.equal((await _internal.HANDLERS.manual(aiCtx(["1", "2"]), ai.action, ai)).status, "passed");
  assert.equal((await _internal.HANDLERS.manual(aiCtx(["2", "2"]), ai.action, ai)).status, "failed", "already on AI service proves nothing");

  const picker = getItem("N2").steps.find((s) => s.id === "picker-cancel-focus");
  const [witness, cancel] = picker.action.phases;
  assert.ok(!witness.sample, "the panel witness is a question while the panel is open");
  assert.equal(witness.questions[0].expect, 1);
  assert.ok(cancel.sample.live.some((l) => l.type === "front-window"));
  assert.ok(cancel.checks.some((c) => c.type === "clipboard" && c.expected === "rows-1-2-3"));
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

test("P1-7: every N3 dialog phase re-labels the vault item, checks a silent baseline and issues a fresh challenge", async () => {
  const n3 = getItem("N3");
  for (const id of ["deny", "cancel", "allow-once", "export-deny"]) {
    const phases = n3.steps.find((s) => s.id === id).action.phases;
    assert.equal(phases.length, 1, id);
    assert.deepEqual(phases[0].before, [{ type: "keychain-relabel" }], `${id}: a new label per phase`);
    assert.ok([phases[0].token, ...(phases[0].tokens ?? [])].some((t) => t?.accept === "dialog"), `${id}: dialog witness`);
    assert.equal(phases[0].listener, true, id);
  }
  const order = n3.steps.map((s) => s.id);
  assert.ok(order.indexOf("export-absent") > order.indexOf("quit"), "the export directory is re-checked after the app quits");
  assert.deepEqual(n3.steps.find((s) => s.id === "export-absent").action, { type: "dir-empty", name: "files" });

  const stats = { accepts: 0, passwords: [] };
  const helperCalls = [];
  let exists = "absent";
  let message = "";
  const keychain = (cmd, args) => {
    if (cmd === "security") return desktopResponder()(cmd, args);
    if (cmd !== "/work/bin/keychain") return null;
    helperCalls.push(args);
    return ok({ delete: "deleted", exists, add: "added", verify: "match" }[args[0]]);
  };
  const ctx = manualCtx({ respond: keychain });
  const testKeychain = `${QA_HOME}/Library/Keychains/dbdock-native-test.keychain-db`;
  const accountFiles = { [`${QA_HOME}/.dbdock-native-test-account`]: `${QA}\n`, [testKeychain]: "kc" };
  ctx.scope = { testKeychain, testAccount: QA };
  ctx.vault = "{}";
  ctx.keychainLabel = "DBDock native R1";
  const entry = ctx.ledger.add({ kind: "keychain-item", keychain: testKeychain, service: "xyz.phpz.app.dbdock", account: "__dbdock_vault_v2", label: ctx.keychainLabel });
  ctx.listeners.pg = { stats: () => ({ accepts: stats.accepts, passwords: [...stats.passwords] }), setMessage: (m) => (message = m) };
  ctx.listenerMarks.pg = { accepts: 0, passwords: 0 };
  const step = (id) => n3.steps.find((s) => s.id === id);
  let counter = 0;
  const dialog = () => ctx.words.dialog;
  const challenge = () => ctx.words.challenge;
  // Answers may be functions, read when asked: the words are drawn during the phase.
  const phase = async (id, answers, { connect, files = {} } = {}) => {
    ctx.sys = manualCtx({ respond: keychain, files: { ...accountFiles, ...files } }).sys;
    const kc = await ctx.sys.fs.lstat(testKeychain);
    ctx.keychainFile = { dev: kc.dev, ino: kc.ino };
    ctx.sys.random = (bytes) => String(++counter).padStart(bytes * 2, "0");
    ctx.sys.dirs.add("/work/files");
    let first = true;
    ctx.sys.prompt = async (q) => {
      ctx.sys.calls.push({ cmd: "prompt", args: [q] });
      if (first && connect) {
        stats.accepts++;
        stats.passwords.push(...connect);
      }
      first = false;
      const a = answers.shift();
      return typeof a === "function" ? a() : a ?? "";
    };
    return _internal.HANDLERS.manual(ctx, step(id).action, step(id));
  };

  const deny = await phase("deny", ["", dialog, "1"]);
  assert.equal(deny.status, "passed", deny.evidence.join("; "));
  assert.deepEqual(helperCalls.map((a) => a[0]), ["delete", "exists", "add", "verify"]);
  assert.equal(helperCalls[0].at(-1), "DBDock native R1");
  const denyWord = ctx.words.dialog;
  assert.equal(helperCalls[2].at(-1), `DBDock native ${denyWord}`, "re-added under the phase word");
  assert.equal(entry.label, `DBDock native ${denyWord}`, "cleanup follows the new label");

  const reused = await phase("cancel", ["", denyWord, "1"]);
  assert.equal(reused.status, "failed", "the previous phase's dialog word is not this phase's witness");
  assert.notEqual(ctx.words.dialog, denyWord);

  // A connection that lands between phases fails the next phase before any instruction.
  stats.accepts++;
  const late = await phase("cancel", ["", dialog, "1"]);
  assert.equal(late.status, "failed");
  assert.match(late.evidence.join(" "), /late connection/);
  assert.ok(!ctx.sys.calls.some((c) => c.cmd === "prompt"), "the operator is not asked to act on a dirty baseline");
  ctx.listenerMarks.pg = { accepts: stats.accepts, passwords: stats.passwords.length };

  exists = "present";
  const stale = await phase("deny", ["", dialog, "1"]);
  assert.equal(stale.status, "failed", "the old item could not be replaced");
  assert.ok(!ctx.sys.calls.some((c) => c.cmd === "prompt"));
  exists = "absent";

  const mixed = await phase("allow-once", ["", dialog, challenge], { connect: ["wrong", "n3-synthetic"] });
  assert.equal(mixed.status, "failed", "every password in the phase must match");
  assert.equal(message, `native fixture refuses ${ctx.words.challenge}`, "the listener answers with this phase's challenge");
  const previous = ctx.words.challenge;
  const stale2 = await phase("allow-once", ["", dialog, previous], { connect: ["n3-synthetic"] });
  assert.equal(stale2.status, "failed", "the previous phase's challenge does not count");
  assert.notEqual(ctx.words.challenge, previous);
  const clean = await phase("allow-once", ["", dialog, challenge], { connect: ["n3-synthetic"] });
  assert.equal(clean.status, "passed", clean.evidence.join("; "));
  assert.ok(!clean.evidence.join(" ").includes("n3-synthetic"));

  assert.equal((await phase("export-deny", ["", dialog, "1"])).status, "passed");
  const leaked = await phase("export-deny", ["", dialog, "1"], { files: { "/work/files/export.json": "{}" } });
  assert.equal(leaked.status, "failed", "any file after a denied export fails");
});

test("P0-5: clipboard writes register only after the helper's own read-back; races leave other content alone", async () => {
  const fresh = (board) => {
    const ctx = manualCtx({ board });
    delete ctx.clipboardEntry;
    return ctx;
  };
  // Another app writes between the helper's write and its read-back.
  const raced = fresh({ text: "theirs", count: 40, onRead: (b) => ((b.text = "other app"), b.count++, (b.onRead = null)) });
  const r1 = await _internal.HANDLERS["clipboard-set"](raced, { value: "sentinel" });
  assert.equal(r1.status, "failed");
  assert.match(r1.evidence[0], /did not verify .*stopped/);
  assert.deepEqual(raced.ledger.entries, [], "nothing registered, so cleanup never clears it");

  const good = fresh({ text: "theirs", count: 40 });
  assert.equal((await _internal.HANDLERS["clipboard-set"](good, { value: "sentinel" })).status, "passed");
  assert.deepEqual(good.ledger.entries.map((e) => [e.kind, e.count]), [["clipboard", 41]]);
  assert.equal(good.board.text, good.expected.clipboard.sentinel);

  // Someone else changed it after our write: the second write does not happen.
  good.board.text = "user copied something";
  good.board.count = 45;
  const r2 = await _internal.HANDLERS["clipboard-set"](good, { value: "filter" });
  assert.equal(r2.status, "failed");
  assert.match(r2.evidence[0], /changed outside this run/);
  assert.equal(good.board.text, "user copied something");
  const writes = good.sys.calls.filter((c) => c.cmd === "/work/bin/pasteboard" && c.args[0] === "write");
  assert.deepEqual(writes.at(-1).args, ["write", "41"], "the last verified count travels with the write itself");
  assert.ok(!good.sys.calls.some((c) => c.cmd === "/work/bin/pasteboard" && c.args[0] === "count"), "no separate count-then-write");
  assert.equal(good.clipboardEntry.count, 41, "ownership mark unchanged");

  // The check races with another writer: "changed" fails and does not move the mark.
  const step = getItem("N2").steps.find((s) => s.id === "grid-rows-copy");
  const want = good.expected.clipboard["rows-1-3"];
  const racing = manualCtx({ prompts: [""], board: { text: want, count: 41, onRead: (b) => ((b.text = "x"), b.count++) } });
  const r3 = await _internal.HANDLERS.manual(racing, step.action, step);
  assert.equal(r3.status, "failed");
  assert.match(r3.evidence.join(" "), /changed while it was read/);
  assert.equal(racing.clipboardEntry.count, 40);

  // Cleanup clears only while the count is still ours.
  for (const [count, want2] of [[41, "removed"], [42, "kept-unverified"]]) {
    const board = { text: "ours", count };
    const helper = pasteboardHelper(board);
    const ledger = createLedger({ sys: fakeSys(), runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops: { pasteboard: async (a) => helper(a) } });
    ledger.add({ kind: "clipboard", name: "pasteboard", count: 41 });
    assert.equal((await ledger.cleanup())[0].status, want2);
    assert.equal(board.text, count === 41 ? "" : "ours");
  }
  const noWrite = manualCtx({ prompts: [""] });
  delete noWrite.clipboardEntry;
  assert.match((await _internal.CHECKS.clipboard(noWrite, { expected: "rows-1-3" })).note, /has not written/);
});

test("P1-8: VoiceOver evidence must be fresh; Redis stays unchanged; error and dialog steps start clean", async () => {
  const step = getItem("N5").steps.find((s) => s.id === "vo-grid-selection");
  const captured = (phrase, last) => {
    const ctx = manualCtx({
      prompts: ["", "3"], scope: { voiceOverCapture: true }, windows: [{ windows: 1, ids: [10], frontmost: true }],
      respond: (cmd) => (cmd === "osascript" ? ok(phrase) : null),
    });
    ctx.lastPhraseDigest = last;
    return ctx;
  };
  const first = captured("3 rows selected");
  assert.equal((await _internal.HANDLERS.manual(first, step.action, step)).status, "passed");
  const repeat = await _internal.HANDLERS.manual(captured("3 rows selected", first.lastPhraseDigest), step.action, step);
  assert.equal(repeat.status, "failed", "the same phrase as the previous capture is stale");
  assert.match(repeat.evidence.join(" "), /repeats the previous capture/);

  const ttl = getItem("N5").steps.find((s) => s.id === "vo-redis-ttl");
  assert.equal(ttl.action.phases.length, 3);
  assert.ok(ttl.action.phases.every((p) => p.checks.some((c) => c.type === "redis-unchanged")), "every phase re-reads the key");
  assert.equal(ttl.action.phases[0].token.accept, "word:value", "the operator proves the synthetic key was opened");
  assert.match(ttl.action.phases[0].instructions[0], /Esc 清除选择.*Connect/);
  const redis = (value, expireAt) => (cmd, args) => {
    if (cmd !== DOCKER) return null;
    if (args.includes("GET")) return ok(`"${value}"\n`);
    if (args.includes("PEXPIRETIME")) return ok(`(integer) ${expireAt}\n`);
    return null;
  };
  const rctx = async (respond) => {
    const ctx = await withPinnedDocker(manualCtx({ respond }));
    Object.assign(ctx, { containers: { redis: "r" }, redisBaseline: { value: '"synthetic value lomiva"', expireAt: 1766550000000 } });
    return ctx;
  };
  assert.equal((await _internal.CHECKS["redis-unchanged"](await rctx(redis("synthetic value lomiva", 1766550000000)))).pass, true);
  assert.equal((await _internal.CHECKS["redis-unchanged"](await rctx(redis("synthetic value lomiva", 1766559999999)))).pass, false, "TTL rewritten");
  assert.equal((await _internal.CHECKS["redis-unchanged"](await rctx(redis("edited", 1766550000000)))).pass, false, "value edited");
  assert.equal((await _internal.CHECKS["redis-unchanged"](await rctx(() => ({ code: 1, stdout: "", stderr: "boom" })))).pass, false, "unreadable is not unchanged");
  const redisArgs = [];
  await _internal.CHECKS["redis-unchanged"](await rctx((cmd, args) => (redisArgs.push(args), redis("v", 1)(cmd, args))));
  const redisCalls = redisArgs.filter((a) => a.includes("redis-cli"));
  assert.ok(redisCalls.length && redisCalls.every((a) => a.includes("--no-raw")));

  const voError = getItem("N5").steps.find((s) => s.id === "vo-error");
  assert.match(voError.action.phases[0].instructions.join(""), /Esc 清除所有已选连接/);
  assert.match(voError.action.phases[0].instructions.join(""), /Connect（连接）按钮/);
  assert.match(getItem("N5").steps.find((s) => s.id === "vo-dialog-order").action.phases[0].instructions.join(""), /按 Esc 清除已有选择/);
});

test("P1-8: VoiceOver left on gets one bounded reminder before cleanup, only when this run registered it", async () => {
  const call = { signal: new AbortController().signal, timeoutMs: CLEANUP_CALL_MS };
  const make = (running) => {
    const out = [];
    const ctx = manualCtx({ respond: (cmd) => (cmd === "pgrep" ? (running ? ok("9\n") : { code: 1, stdout: "", stderr: "" }) : null) });
    ctx.sys.out = (l) => out.push(l);
    return { ctx, out };
  };
  const none = make(true);
  await _internal.askVoiceOverOff(none.ctx, call);
  assert.deepEqual(none.ctx.sys.calls, [], "no entry, no probe");

  const on = make(true);
  on.ctx.ledger.add({ kind: "voiceover", name: "VoiceOver" });
  await _internal.askVoiceOverOff(on.ctx, call);
  const prompts = on.ctx.sys.calls.filter((c) => c.cmd === "prompt");
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].opts.timeoutMs > 0 && prompts[0].opts.timeoutMs <= 120000, "bounded");
  assert.ok(on.out.some((l) => l.includes("⌘F5")));
  assert.equal(on.ctx.sys.calls.find((c) => c.cmd === "pgrep").signal, call.signal, "uses the cleanup signal, not the step signal");

  const off = make(false);
  off.ctx.ledger.add({ kind: "voiceover", name: "VoiceOver" });
  await _internal.askVoiceOverOff(off.ctx, call);
  assert.ok(!off.ctx.sys.calls.some((c) => c.cmd === "prompt"));
});

test("P0-4: every launch re-checks the approved build, canonical paths, seeded data and the keychain boundary", async () => {
  const scope = grant(getItem("N1")).scope;
  const exe = `${scope.app}/Contents/MacOS/DBDock`;
  const dataDir = `${QA_HOME}/${APP_STATE_PATHS[0]}`;
  const seed = [{ id: "c1", kind: "sqlite" }];
  const launchCtx = async (patch, overrides) => {
    const sys = fakeSys({
      user: { username: QA, uid: 502, homedir: QA_HOME },
      files: {
        [`${QA_HOME}/.dbdock-native-test-account`]: `${QA}\n`, [exe]: "bin", [`${scope.app}/Contents/Info.plist`]: "plist", [scope.testKeychain]: "kc",
        [`${dataDir}/.dbdock-native-owner`]: "run=R1\n", [`${dataDir}/connections.json`]: JSON.stringify(seed),
      },
      respond: (cmd, args) => {
        if (cmd === "/work/bin/windows") return ok(JSON.stringify({ windows: 1, ids: [10], frontmost: true }));
        return desktopResponder(overrides)(cmd, args);
      },
    });
    sys.state.executables.add(exe);
    const ctx = {
      sys, scope, home: QA_HOME, runId: "R1", uid: 502, user: QA, appName: "DBDock", appExecutable: exe, connections: seed, work: "/work",
      bin: { windows: "/work/bin/windows" }, signal: new AbortController().signal, expired: () => false, windowRefs: {},
    };
    ctx.ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops: {} });
    // As after app-data and preflight: the data directory and the keychain file are pinned.
    const dir = await sys.fs.lstat(dataDir);
    ctx.ledger.add({ kind: "app-state", path: dataDir, marker: true, dev: dir.dev, ino: dir.ino });
    const kc = await sys.fs.lstat(scope.testKeychain);
    ctx.keychainFile = { dev: kc.dev, ino: kc.ino };
    await patch?.(ctx);
    return ctx;
  };
  const launch = (ctx) => _internal.HANDLERS["launch-app"](ctx, {});
  const good = await launchCtx();
  const ok1 = await launch(good);
  assert.equal(ok1.status, "passed", ok1.evidence.join("; "));
  const created = good.ledger.entries.filter((e) => e.kind === "app-state" && !e.marker);
  assert.ok(created.length > 0 && created.every((e) => e.uid === 502 && typeof e.after === "number"), "paths the app creates carry owner and launch time");

  const refusals = [
    ["hash drift", (ctx) => ctx.sys.state.hashes.set(exe, "e".repeat(64)), /scope\.appSha256/],
    ["app replaced by a symlink", (ctx) => { ctx.sys.state.links.set(scope.app, "/tmp/Evil.app"); ctx.sys.dirs.add("/tmp/Evil.app"); }, /scope\.app now resolves elsewhere/],
    ["executable became a symlink", (ctx) => ctx.sys.state.symlinks.add(exe), /executable changed/],
    ["legacy data appeared", (ctx) => ctx.sys.fs.writeFile(`${QA_HOME}/${LEGACY_STATE_PATHS[0]}/connections.json`, "[]"), /legacy app data/],
    ["connections changed", (ctx) => ctx.sys.store.set(`${dataDir}/connections.json`, JSON.stringify([{ id: "c1", kind: "postgres", host: "db.example.com" }])), /differs from the synthetic seed/],
    ["marker from another run", (ctx) => ctx.sys.store.set(`${dataDir}/.dbdock-native-owner`, "run=OTHER\n"), /marker/],
    ["account marker changed", (ctx) => ctx.sys.store.set(`${QA_HOME}/.dbdock-native-test-account`, "seven\n"), /test account marker/],
    ["grant expired", (ctx) => (ctx.expired = () => true), /authorization expired/],
  ];
  for (const [label, patch, want] of refusals) {
    const ctx = await launchCtx(patch);
    const r = await launch(ctx);
    assert.equal(r.status, "failed", label);
    assert.match(r.evidence.join(" "), want, label);
    assert.ok(!ctx.sys.calls.some((c) => c.cmd === "spawnApp"), `${label}: never launched`);
  }
  const listDrift = await launchCtx(null, { security: (a) => (a[0] === "list-keychains" ? ok(`"${scope.testKeychain}"\n"/Users/${QA}/Library/Keychains/login.keychain-db"\n`) : null) });
  assert.equal((await launch(listDrift)).status, "failed");
  assert.ok(!listDrift.sys.calls.some((c) => c.cmd === "spawnApp"));
  const vault = await launchCtx((ctx) => Object.assign(ctx, { vault: "{}", keychainLabel: "L", bin: { ...ctx.bin, keychain: "/work/bin/keychain" } }),
    { security: (a) => (a[0] === "dump-keychain" ? ok('keychain: "x"\n') : null) });
  vault.sys.exec = ((exec) => (cmd, args, opts) => (cmd === "/work/bin/keychain" ? Promise.resolve(ok("mismatch")) : exec(cmd, args, opts)))(vault.sys.exec);
  assert.match((await launch(vault)).evidence.join(" "), /vault item did not verify/);

  assert.equal(checkAuthorization(grant(getItem("N1"), { scope: { ...scope, appSha256: undefined } }), { item: getItem("N1"), now: NOW, envGrant: `N1:${TOKEN}`, head: HEAD }).ok, false, "appSha256 is required");
  for (const app of [`/Applications/DBDock.app`, `${QA_HOME}/Applications/../Desktop/DBDock.app`, `${QA_HOME}/Applications/sub/DBDock.app`]) {
    assert.equal(checkAuthorization(grant(getItem("N1"), { scope: { ...scope, app } }), { item: getItem("N1"), now: NOW, envGrant: `N1:${TOKEN}`, head: HEAD }).ok, false, app);
  }
});

test("P1-10: reports alias the account, app and keychain; redaction covers every value shape", async () => {
  const item = getItem("N2");
  const record = grant(item);
  const rec = authorizationRecord(record, item);
  const text = JSON.stringify(rec);
  for (const raw of [QA, QA_HOME, record.scope.app, record.scope.testKeychain, TOKEN]) assert.ok(!text.includes(raw), raw);
  assert.match(rec.scope.testAccount, /^<test-account> sha256:[0-9a-f]{12}$/);
  assert.match(rec.scope.app, /^<test-app> sha256:[0-9a-f]{12}$/);
  assert.equal(rec.scope.clipboard, true);

  const redact = createRedactor({
    secrets: ["p\"w\\1"], home: QA_HOME, user: QA,
    aliases: [[record.scope.app, "<test-app>"], [record.scope.testKeychain, "<test-keychain>"]],
  });
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  for (const value of [10n, undefined, null, cyclic, Symbol("s"), { nested: ["p\"w\\1"] }]) assert.equal(typeof redact(value), "string");
  assert.ok(!redact(JSON.stringify({ password: "p\"w\\1" })).includes("w\\\\1"), "JSON-escaped secrets are removed");
  assert.ok(!redact({ nested: ["p\"w\\1"] }).includes("w\\"));
  const line = redact(`${record.scope.app}/Contents started by ${QA} in /Users/${QA}/Library`);
  assert.ok(!line.includes(QA), line);
  assert.ok(line.includes("<test-app>"));

  // A full run writes no raw account, app or keychain path into its report files.
  const n4 = unattended("N4");
  const result = await run(n4.item, n4.sys);
  for (const file of ["summary.md", "steps.jsonl", "log.txt", "authorization.json"]) {
    const body = n4.sys.store.get(`${result.runDir}/${file}`);
    assert.ok(!body.includes(TOKEN), `${file} token`);
    assert.ok(!body.includes("/Users/tester"), `${file} home`);
  }
});

test("P1-10: failure evidence copies only known files and counts the rest", async () => {
  const item = getItem("N2");
  const logs = [];
  const sys = fakeSys({
    files: {
      "/run/work/app.log": "x", "/run/work/files/filtered.json": "{}", "/run/work/files/id_rsa": "KEY", "/run/work/files/notes.txt": "n",
    },
  });
  sys.state.symlinks.add("/run/work/files/filtered.json");
  await _internal.preserveEvidence({ item, sys, work: "/run/work", runDir: "/run", log: (l) => logs.push(l), report: createReport({ item, runId: "r", redact: (x) => x }) });
  assert.ok(!sys.store.has("/run/evidence/files/id_rsa") && !sys.store.has("/run/evidence/files/notes.txt"));
  assert.ok(!sys.store.has("/run/evidence/files/filtered.json"), "symbolic links are not followed");
  assert.ok(logs.some((l) => /2 other file\(s\)/.test(l)));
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

// The signal goes to a dedicated child process, so a late SIGINT can never reach the test runner.
const SIGINT_CHILD = `
import { PassThrough } from "node:stream";
import { createSystem } from ${JSON.stringify(new URL("../scripts/native/lib/sys.mjs", import.meta.url).href)};
const input = new PassThrough();
input.isTTY = true;
input.setRawMode = () => input;
const output = new PassThrough();
output.isTTY = true;
output.columns = 80;
output.resume();
const sys = createSystem({ stdin: input, stdout: output });
const deadline = setTimeout(() => { console.log("no-signal"); process.exit(3); }, 5000);
process.once("SIGINT", () => {
  clearTimeout(deadline);
  console.log("received SIGINT");
  process.exit(0);
});
const answer = sys.prompt("Confirm: ");
input.write("\\x03");
console.log("answer " + JSON.stringify(await answer));
`;

test("createSystem prompt turns Ctrl+C into a real SIGINT for the run's handlers", async () => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", SIGINT_CHILD], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  let timer;
  const outcome = await Promise.race([closed, new Promise((resolve) => (timer = setTimeout(() => resolve(null), 10000)))]);
  clearTimeout(timer);
  if (!outcome) {
    child.kill("SIGKILL");
    await closed;
    assert.fail(`the child did not finish within 10 s: ${stdout}${stderr}`);
  }
  assert.deepEqual(outcome, { code: 0, signal: null }, stderr);
  assert.deepEqual(stdout.trim().split("\n"), ["answer null", "received SIGINT"]);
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

// ---------------------------------------------------------------- QA round 3 counterexamples

/** A desktop context as after preflight and app-data: data directory and keychain file pinned, helpers built. */
async function launchFixture(patch, overrides, { keychainOut = "absent" } = {}) {
  const scope = grant(getItem("N1")).scope;
  const exe = `${scope.app}/Contents/MacOS/DBDock`;
  const dataDir = `${QA_HOME}/${APP_STATE_PATHS[0]}`;
  const seed = [{ id: "c1", kind: "sqlite" }];
  const helperCalls = [];
  const sys = fakeSys({
    user: { username: QA, uid: 502, homedir: QA_HOME },
    files: {
      [`${QA_HOME}/.dbdock-native-test-account`]: `${QA}\n`, [exe]: "bin", [`${scope.app}/Contents/Info.plist`]: "plist", [scope.testKeychain]: "kc",
      [`${dataDir}/.dbdock-native-owner`]: "run=R1\n", [`${dataDir}/connections.json`]: JSON.stringify(seed),
    },
    respond: (cmd, args, opts) => {
      if (cmd === "/work/bin/windows") return ok(JSON.stringify({ windows: 1, ids: [10], frontmost: true }));
      if (cmd === "/work/bin/keychain") {
        helperCalls.push({ args, env: opts.env });
        return ok({ delete: "deleted", exists: keychainOut, add: "added", verify: "match" }[args[0]]);
      }
      return desktopResponder(overrides ?? {})(cmd, args);
    },
  });
  sys.state.executables.add(exe);
  for (const dir of [`${QA_HOME}/Library/Caches`, `${QA_HOME}/Library/WebKit`, `${QA_HOME}/Library/HTTPStorages`, `${QA_HOME}/Library/Preferences`, `${QA_HOME}/Library/Saved Application State`]) sys.dirs.add(dir);
  const ctx = {
    sys, scope, home: QA_HOME, runId: "R1", uid: 502, user: QA, appName: "DBDock", appExecutable: exe, connections: seed, work: "/work",
    bin: { windows: "/work/bin/windows", keychain: "/work/bin/keychain" }, signal: new AbortController().signal, expired: () => false, windowRefs: {},
    words: { sqlite: "tamiro", pg: "bakelo", redis: "sunori", down: "kivela" }, secrets: { n3: "n3-synthetic" }, helperCalls,
  };
  ctx.ledger = createLedger({
    sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME,
    ops: { appCheck: async () => "none", defaults: async () => ok(), keychainReady: async () => true, keychain: async () => ok("absent") },
  });
  const dir = await sys.fs.lstat(dataDir);
  ctx.ledger.add({ kind: "app-state", path: dataDir, marker: true, dev: dir.dev, ino: dir.ino });
  const kc = await sys.fs.lstat(scope.testKeychain);
  ctx.keychainFile = { dev: kc.dev, ino: kc.ino };
  await patch?.(ctx);
  return ctx;
}

const launchApp = (ctx) => _internal.HANDLERS["launch-app"](ctx, {});
const spawned = (ctx) => ctx.sys.calls.filter((c) => c.cmd === "spawnApp" && !c.aborted).length;

test("P0-2 claims: HOME, the home chain and every claim directory are checked against the OS account before any write, for every item", async () => {
  const item = getItem("N4");
  const base = (patch, sysOpts = {}) => {
    const { sys } = unattended("N4", { sys: sysOpts });
    patch?.(sys);
    return sys;
  };
  const cases = [
    ["HOME names another writable directory", base((s) => s.dirs.add("/tmp/other-home"), { env: { ...runEnv(item), HOME: "/tmp/other-home" } }), /HOME is not the account's home/],
    ["the home is a symbolic link", base((s) => { s.state.links.set("/Users/tester", "/Volumes/t"); s.dirs.add("/Volumes/t"); s.state.symlinks.add("/Users/tester"); }), /account home/],
    ["the home belongs to another uid", base((s) => s.state.meta.set("/Users/tester", { ino: 9, birthtimeMs: 0, uid: 999 })), /account home/],
    ["the checkout is reached through a link", base((s) => { s.state.links.set("/repo", "/Volumes/repo"); s.dirs.add("/Volumes/repo"); }), /checkout/],
    ["the grant file's directory is a link", base((s) => { s.state.links.set("/grants", "/private/grants"); s.dirs.add("/private/grants"); }), /authorization file's directory/],
  ];
  for (const [label, sys, want] of cases) {
    const result = await run(item, sys);
    assert.equal(result.status, "refused", label);
    assert.ok(result.problems.some((p) => want.test(p)), `${label}: ${result.problems.join("; ")}`);
    assert.deepEqual(sys.writes, [], `${label}: nothing is written, not even a claim`);
  }

  // An existing but linked ~/.dbdock-native is refused; nothing lands in its target.
  const linked = base((s) => {
    s.dirs.add("/Users/tester/.dbdock-native");
    s.state.symlinks.add("/Users/tester/.dbdock-native");
    s.state.links.set("/Users/tester/.dbdock-native", "/tmp/elsewhere");
    s.dirs.add("/tmp/elsewhere");
  });
  const r1 = await run(item, linked);
  assert.equal(r1.status, "refused");
  assert.ok(!linked.writes.some((w) => w.startsWith("/tmp/elsewhere") || w.startsWith("/Users/tester/.dbdock-native/")), linked.writes.join(", "));

  // The repo's native/ is a link: the owner-side claim stands, nothing is written through the link.
  const repoLink = base((s) => {
    s.dirs.add("/repo/native");
    s.state.symlinks.add("/repo/native");
    s.state.links.set("/repo/native", "/tmp/native-elsewhere");
    s.dirs.add("/tmp/native-elsewhere");
  });
  const r2 = await run(item, repoLink);
  assert.equal(r2.status, "refused");
  assert.match(r2.problems[0], /claims directory is not a plain directory/);
  assert.ok(!repoLink.writes.some((w) => w.startsWith("/repo/native/") || w.startsWith("/tmp/native-elsewhere")));

  // A passing run never uses a recursive mkdir outside its own run directory.
  const { sys } = unattended("N4");
  const mkdirs = [];
  const mkdir = sys.fs.mkdir;
  sys.fs.mkdir = async (p, opts) => {
    mkdirs.push(p);
    return mkdir(p, opts);
  };
  const ok1 = await run(item, sys);
  assert.equal(ok1.status, "passed");
  assert.ok(mkdirs.every((p) => p.startsWith(`${ok1.runDir}/`)), mkdirs.join(", "));
  assert.ok(sys.store.has(`/Users/tester/${OWNER_CLAIMS_DIR}/${digest(TOKEN)}`));
});

test("P0-2 claims: the grant is re-checked after the second git read; expiry there writes nothing", async () => {
  const item = getItem("N4");
  let reads = 0;
  const sys = fakeSys({
    env: runEnv(item), files: authFile(item, grant(item, { expiresAt: "2026-12-24T02:30:00Z" })), prompts: [phrase(item)],
    respond: (cmd, args, opts, s) => {
      if (cmd === "git" && args.includes("rev-parse") && ++reads === 2) s.setClock(Date.parse("2026-12-24T02:30:00Z"));
      return gitResponder(cmd, args);
    },
  });
  const result = await run(item, sys);
  assert.equal(result.status, "refused");
  assert.ok(result.problems.some((p) => p.includes("expired")));
  assert.equal(reads, 2);
  assert.deepEqual(sys.writes, []);
});

test("P0-2 time: the deadline aborts the running step and its child; nothing later starts; cleanup runs", async () => {
  const item = getItem("N4");
  let fire = null;
  let childSignal = null;
  const { sys, world } = unattended("N4", {
    record: grant(item, { expiresAt: "2026-12-24T03:00:00Z" }),
    world: {
      cargo: async (name, args, opts, fake) => {
        if (name !== "it::native_sql_probe") return ok(passLine(name));
        childSignal = opts.signal;
        fake.setClock(Date.parse("2026-12-24T03:00:01Z"));
        fire();
        if (!opts.signal.aborted) await new Promise((r) => opts.signal.addEventListener("abort", r, { once: true }));
        return { code: 130, stdout: "", stderr: "", aborted: true };
      },
    },
  });
  const sleep = sys.sleep;
  // Only the deadline timer is longer than the cleanup budget; it fires when the test says so.
  sys.sleep = (ms, signal) => (ms > CLEANUP_BUDGET_MS ? new Promise((r) => (fire = r)) : sleep(ms, signal));
  const result = await run(item, sys);
  assert.ok(childSignal?.aborted, "the running child was stopped at the deadline");
  assert.equal(result.status, "incomplete");
  assert.deepEqual(sys.proc.exitCodes, [], "an expiry is not an interrupt");
  const steps = stepsOf(sys, result);
  assert.equal(steps["sql-probe"].status, "not-run");
  for (const id of ["pg-reconnect", "pg-browser-timeout", "home-untouched"]) assert.match(steps[id].evidence[0], /authorization expired/, id);
  assert.equal(sys.calls.filter((c) => c.cmd === "cargo" && !c.args.includes("--no-run")).length, 1);
  assert.ok([...world.containers.values()].every((c) => c.removed));
  assert.equal(steps.cleanup.status, "passed");
});

test("P0-2 time: cargo, prompts and the session never outlive the grant", async () => {
  const item = getItem("N4");
  const seen = [];
  const { sys } = unattended("N4", {
    record: grant(item, { expiresAt: "2026-12-24T02:12:00Z" }),
    world: { cargo: (name, args, opts, s) => (seen.push({ timeoutMs: opts.timeoutMs, at: s.now() }), ok(passLine(name))) },
  });
  const result = await run(item, sys);
  assert.equal(result.status, "passed");
  const deadline = Date.parse("2026-12-24T02:12:00Z");
  for (const s of seen) assert.ok(s.timeoutMs > 0 && s.timeoutMs <= deadline - s.at + 2000, `cargo limit ${s.timeoutMs} within the grant`);

  const step = getItem("N2").steps.find((s) => s.id === "grid-rows-copy");
  const ctx = manualCtx({ prompts: [""] });
  ctx.remaining = () => 30000;
  await _internal.HANDLERS.manual(ctx, step.action, step);
  assert.equal(ctx.sys.calls.find((c) => c.cmd === "prompt").opts.timeoutMs, 30000, "the input wait ends at the deadline");
  const expired = manualCtx({ prompts: [""] });
  expired.expired = () => true;
  assert.equal((await _internal.HANDLERS.manual(expired, step.action, step)).status, "not-run");
  assert.ok(!expired.sys.calls.some((c) => c.cmd === "prompt"), "no prompt after the deadline");
});

test("P0-2 time: an input wait that crosses the deadline captures, reads and judges nothing", async () => {
  const crossing = (step, extra = {}) => {
    const ctx = manualCtx({ prompts: ["", "3"], windows: [{ windows: 1, ids: [10], frontmost: true }], respond: (cmd) => (cmd === "osascript" ? ok("3 rows") : cmd === "pgrep" ? { code: 1, stdout: "", stderr: "" } : null), ...extra });
    let late = false;
    ctx.expired = () => late;
    const prompt = ctx.sys.prompt;
    ctx.sys.prompt = async (q, opts) => {
      const a = await prompt(q, opts);
      late = true;
      return a;
    };
    return ctx;
  };
  const vo = getItem("N5").steps.find((s) => s.id === "vo-grid-selection");
  const c1 = crossing(vo, { scope: { voiceOverCapture: true } });
  const r1 = await _internal.HANDLERS.manual(c1, vo.action, vo);
  assert.equal(r1.status, "not-run");
  assert.ok(!c1.sys.calls.some((c) => c.cmd === "osascript" || c.cmd === "/work/bin/windows"), "no VoiceOver capture or window sample");

  const copy = getItem("N2").steps.find((s) => s.id === "grid-rows-copy");
  const c2 = crossing(copy);
  assert.equal((await _internal.HANDLERS.manual(c2, copy.action, copy)).status, "not-run");
  assert.ok(!c2.sys.calls.some((c) => c.cmd === "/work/bin/pasteboard"), "the clipboard is not read");

  const quit = getItem("N1").steps.find((s) => s.id === "quit-again");
  const c3 = crossing(quit);
  c3.ledger.add({ kind: "app-state", path: `${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock`, uid: 502, after: 0 });
  assert.equal((await _internal.HANDLERS.manual(c3, quit.action, quit)).status, "not-run");
  assert.ok(!c3.sys.calls.some((c) => c.cmd === "pgrep"), "the final quit is not judged after the deadline");

  // The same checks refuse on their own once expired.
  const ctx = manualCtx({ scope: { voiceOverCapture: true }, respond: (cmd) => (cmd === "osascript" ? ok("x") : null) });
  ctx.expired = () => true;
  assert.equal((await _internal.LIVE.voiceover(ctx, { tokens: ["x"] }, { frontmost: true })).pass, false);
  assert.equal((await _internal.CHECKS.clipboard(ctx, { expected: "rows-1-3" })).pass, false);
  assert.equal((await _internal.HANDLERS["clipboard-set"](ctx, { value: "filter" })).status, "not-run");
  assert.ok(!ctx.sys.calls.some((c) => c.cmd === "osascript" || c.cmd === "/work/bin/pasteboard"));
});

test("P0-2 time / P1-2: a deadline or interrupt that lands during the launch checks means no launch", async () => {
  const hashLate = await launchFixture((ctx) => {
    const hash = ctx.sys.fs.hashFile;
    let late = false;
    ctx.expired = () => late;
    ctx.sys.fs.hashFile = async (p) => {
      late = true;
      return hash(p);
    };
  });
  const r1 = await launchApp(hashLate);
  assert.notEqual(r1.status, "passed");
  assert.equal(spawned(hashLate), 0, "expired while the executable was hashed");

  // SIGINT arrives while the last app-state path is checked.
  const controller = new AbortController();
  const interrupted = await launchFixture((ctx) => {
    ctx.signal = controller.signal;
    const lstat = ctx.sys.fs.lstat;
    ctx.sys.fs.lstat = async (p) => {
      if (p.endsWith(APP_STATE_PATHS.at(-1))) controller.abort();
      return lstat(p);
    };
  });
  const r2 = await launchApp(interrupted);
  assert.equal(r2.status, "not-run");
  assert.equal(spawned(interrupted), 0);
  assert.ok(!interrupted.ledger.entries.some((e) => e.kind === "process"));

  // The deadline passes while the app-state paths are registered, after every other check.
  const atRegistration = await launchFixture((ctx) => {
    let late = false;
    ctx.expired = () => late;
    const add = ctx.ledger.add;
    ctx.ledger.add = (e) => {
      if (e.kind === "app-state" && !e.marker) late = true;
      return add(e);
    };
  });
  const r3 = await launchApp(atRegistration);
  assert.equal(r3.status, "not-run");
  assert.match(r3.evidence.join(" "), /expired before the launch/);
  assert.equal(atRegistration.sys.calls.filter((c) => c.cmd === "spawnApp").length, 0, "spawnApp is not even called");
});

test("P0-3: state writes and every relaunch check the parent chain, type and identity; drift is kept", async () => {
  const dataDir = `${QA_HOME}/${APP_STATE_PATHS[0]}`;
  const appDataCtx = () => {
    const added = [];
    const sys = fakeSys();
    for (const dir of [QA_HOME, `${QA_HOME}/Library`, `${QA_HOME}/Library/Application Support`]) sys.dirs.add(dir);
    return {
      added, sys, home: QA_HOME, uid: 502, runId: "R1", words: { sqlite: "a" }, listeners: {}, ports: {},
      ledger: { add: (e) => (added.push(e), e) },
    };
  };
  // Application Support points elsewhere: nothing is created there.
  const linked = appDataCtx();
  linked.sys.state.links.set(`${QA_HOME}/Library/Application Support`, "/Volumes/x/AS");
  linked.sys.dirs.add("/Volumes/x/AS");
  const r1 = await _internal.HANDLERS["app-data"](linked, { connections: ["sqlite"] });
  assert.equal(r1.status, "failed");
  assert.deepEqual(linked.sys.writes, [], "no directory or seed outside the account");
  assert.deepEqual(linked.added, []);

  // The directory is swapped after registration and before the first file: nothing is written, the entry is kept.
  const swapped = appDataCtx();
  swapped.ledger.add = (e) => {
    swapped.added.push(e);
    swapped.sys.fs.rm(dataDir);
    swapped.sys.dirs.add(dataDir);
    return e;
  };
  const r2 = await _internal.HANDLERS["app-data"](swapped, { connections: ["sqlite"] });
  assert.equal(r2.status, "failed");
  assert.equal(swapped.added[0].drifted, true);
  assert.ok(!swapped.sys.store.has(`${dataDir}/.dbdock-native-owner`) && !swapped.sys.store.has(`${dataDir}/connections.json`));

  // First launch, app creates its cache, quit is confirmed: the cache is pinned by identity.
  const cache = `${QA_HOME}/Library/Caches/xyz.phpz.app.dbdock`;
  const quitAndPin = async (ctx) => {
    await ctx.sys.fs.mkdir(cache);
    ctx.sys.alive.delete(ctx.appPid);
    return _internal.CHECKS.exited(ctx, { withinMs: 1000 });
  };
  const good = await launchFixture();
  assert.equal((await launchApp(good)).status, "passed");
  assert.equal((await quitAndPin(good)).pass, true);
  const entry = good.ledger.entries.find((e) => e.path === cache);
  assert.ok(entry.identity && !entry.drifted, "pinned at the first confirmed quit");
  assert.equal((await launchApp(good)).status, "passed", "unchanged state relaunches");

  // Replaced between the quit and the relaunch: refused, drifted, kept by cleanup.
  const replaced = await launchFixture();
  await launchApp(replaced);
  await quitAndPin(replaced);
  await replaced.sys.fs.rm(cache);
  await replaced.sys.fs.mkdir(cache);
  const r3 = await launchApp(replaced);
  assert.equal(r3.status, "failed");
  assert.match(r3.evidence.join(" "), /replaced since it was recorded/);
  assert.equal(spawned(replaced), 1, "no second launch");
  const out = await replaced.ledger.cleanup();
  assert.equal(out.find((c) => c.name === cache).status, "kept-unverified");
  assert.ok(replaced.sys.dirs.has(cache));

  // An unpinned path appears while the app is stopped; a pinned parent becomes a link.
  const appeared = await launchFixture();
  await launchApp(appeared);
  await quitAndPin(appeared);
  await appeared.sys.fs.mkdir(`${QA_HOME}/Library/HTTPStorages/xyz.phpz.app.dbdock`);
  assert.match((await launchApp(appeared)).evidence.join(" "), /appeared while the app was stopped/);
  const parent = await launchFixture();
  await launchApp(parent);
  await quitAndPin(parent);
  parent.sys.state.symlinks.add(`${QA_HOME}/Library/Caches`);
  assert.match((await launchApp(parent)).evidence.join(" "), /parent is no longer a plain directory/);
  assert.equal(spawned(parent), 1);

  // The data directory itself is swapped between launches.
  const dirSwap = await launchFixture();
  await launchApp(dirSwap);
  dirSwap.sys.alive.delete(dirSwap.appPid);
  const files = [...dirSwap.sys.store].filter(([p]) => p.startsWith(`${dataDir}/`));
  await dirSwap.sys.fs.rm(dataDir);
  for (const [p, text] of files) await dirSwap.sys.fs.writeFile(p, text);
  assert.match((await launchApp(dirSwap)).evidence.join(" "), /replaced since it was recorded/);

  // Drift seen during the run is final: cleanup keeps the entry even if it now looks like ours again.
  const back = await launchFixture();
  back.ledger.entries.find((e) => e.marker).drifted = true;
  const kept = await back.ledger.cleanup();
  assert.equal(kept.find((c) => c.name === dataDir).status, "kept-unverified");
  assert.ok(back.sys.store.has(`${dataDir}/connections.json`));
});

test("P0-4: every launch re-reads the canonical Info.plist, executable name and path and local marker", async () => {
  const plist = `${grant(getItem("N1")).scope.app}/Contents/Info.plist`;
  const cases = [
    ["executable renamed", { plutil: (a) => (a[1] === "CFBundleExecutable" ? ok("Other\n") : null) }, /CFBundleExecutable changed/],
    ["bundle id changed", { plutil: (a) => (a[1] === "CFBundleIdentifier" ? ok("com.example.other\n") : null) }, /bundle identifier/],
    ["local marker removed", { plutil: (a) => (a[1] === "DBDockLocalSigningIdentity" ? { code: 1, stdout: "", stderr: "" } : null) }, /DBDockLocalSigningIdentity/],
  ];
  for (const [label, overrides, want] of cases) {
    const ctx = await launchFixture(null, overrides);
    const r = await launchApp(ctx);
    assert.equal(r.status, "failed", label);
    assert.match(r.evidence.join(" "), want, label);
    assert.equal(spawned(ctx), 0, label);
    assert.ok(!ctx.sys.calls.some((c) => c.cmd === "security"), `${label}: the keychain is not queried after a bundle failure`);
  }
  const linkedPlist = await launchFixture((ctx) => ctx.sys.state.symlinks.add(plist));
  assert.match((await launchApp(linkedPlist)).evidence.join(" "), /Info\.plist is not a regular file/);
  assert.ok(!linkedPlist.sys.calls.some((c) => c.cmd === "plutil"), "a linked plist is not even read");
  const good = await launchFixture();
  assert.equal((await launchApp(good)).status, "passed");
  const plutil = good.sys.calls.filter((c) => c.cmd === "plutil").map((c) => [c.args[1], c.args.at(-1)]);
  assert.deepEqual(plutil, [["CFBundleIdentifier", plist], ["CFBundleExecutable", plist], ["DBDockLocalSigningIdentity", plist]]);
});

test("P0-4: keychain identity, list and contents are re-verified before every access; a failure stops before any query", async () => {
  const scope = grant(getItem("N1")).scope;
  const content = (ctx) => ctx.sys.calls.filter((c) => c.cmd === "security" && ["dump-keychain", "find-generic-password"].includes(c.args[0])).length;
  const cases = [
    ["account marker changed", (ctx) => ctx.sys.store.set(`${QA_HOME}/.dbdock-native-test-account`, "seven\n"), null, /test account marker/, true],
    ["keychain file replaced", async (ctx) => { await ctx.sys.fs.rm(scope.testKeychain); await ctx.sys.fs.writeFile(scope.testKeychain, "other"); }, null, /keychain file was replaced/, true],
    ["search list unreadable", null, { security: (a) => (a[0] === "list-keychains" ? { code: 1, stdout: "", stderr: "" } : null) }, /search list/, false],
    ["AI item appeared before launch", null, { security: (a) => (a[0] === "find-generic-password" && a[2] === "xyz.phpz.app.dbdock.ai" ? ok() : null) }, /AI key lookup/, false],
    ["unexpected item count", null, { security: (a) => (a[0] === "dump-keychain" ? ok('keychain: "x"\nkeychain: "y"\n') : null) }, /holds 2 item/, false],
  ];
  for (const [label, patch, overrides, want, noSecurity] of cases) {
    const ctx = await launchFixture(patch, overrides);
    const r = await launchApp(ctx);
    assert.equal(r.status, "failed", label);
    assert.match(r.evidence.join(" "), want, label);
    assert.equal(spawned(ctx), 0, label);
    assert.deepEqual(ctx.helperCalls, [], `${label}: no helper call`);
    if (noSecurity) assert.ok(!ctx.sys.calls.some((c) => c.cmd === "security"), `${label}: no keychain command at all`);
    else if (label === "search list unreadable") assert.equal(content(ctx), 0, `${label}: no content query`);
  }

  // Relabel, seed and final check stop before the helper when the file was replaced.
  const relabel = await launchFixture(async (ctx) => {
    Object.assign(ctx, { vault: "{}", keychainLabel: "L" });
    ctx.ledger.add({ kind: "keychain-item", keychain: scope.testKeychain, service: "xyz.phpz.app.dbdock", account: "__dbdock_vault_v2", label: "L" });
    await ctx.sys.fs.rm(scope.testKeychain);
    await ctx.sys.fs.writeFile(scope.testKeychain, "other");
  });
  assert.equal((await _internal.HANDLERS["keychain-relabel"](relabel)).status, "failed");
  assert.equal((await _internal.HANDLERS["keychain-seed"](relabel, { vault: "n3", trustApp: false })).status, "failed");
  assert.equal((await _internal.HANDLERS["keychain-check"](relabel, { items: 1 })).status, "failed");
  assert.deepEqual(relabel.helperCalls, []);
  assert.equal(content(relabel), 0);

  // The helper itself receives the pinned identity.
  const pinned = await launchFixture((ctx) => Object.assign(ctx, { vault: "{}", keychainLabel: "L" }), { security: (a) => (a[0] === "dump-keychain" ? ok('keychain: "x"\n') : null) });
  assert.equal((await launchApp(pinned)).status, "passed");
  assert.deepEqual(pinned.helperCalls.map((c) => [c.args[0], c.env.DBDOCK_KEYCHAIN_DEV, c.env.DBDOCK_KEYCHAIN_INO]), [["verify", String(pinned.keychainFile.dev), String(pinned.keychainFile.ino)]]);

  // Cleanup keeps an item in a keychain it cannot confirm.
  const calls = [];
  const ledger = createLedger({ sys: fakeSys(), runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME, ops: { appCheck: async () => "none", keychainReady: async () => false, keychain: async (a) => (calls.push(a), ok("deleted")) } });
  ledger.add({ kind: "keychain-item", keychain: "k", service: "s", account: "a", label: "l" });
  assert.equal((await ledger.cleanup())[0].status, "kept-unverified");
  assert.deepEqual(calls, []);

  const swift = await readFile(join(NATIVE, "helpers/keychain.swift"), "utf8");
  assert.ok(swift.indexOf("lstat(path, &st)") > 0 && swift.indexOf("lstat(path, &st)") < swift.indexOf("SecKeychainOpen(path"), "the helper checks the pinned file right before opening it");
  assert.match(swift, /guard lstat\(path, &st\) == 0, \(st\.st_mode & S_IFMT\) == S_IFREG, Int64\(st\.st_dev\) == dev, UInt64\(st\.st_ino\) == ino else \{\s*print\("unverified"\)\s*exit\(0\)/);
});

test("P0-5: the expected count travels with the write and is compared after stdin, right before clearing", async () => {
  const ctx = manualCtx({ board: { text: "ours", count: 40 } });
  // Another app writes after the harness decided to write and before the helper clears.
  ctx.board.beforeClear = (b) => {
    b.text = "user copied this";
    b.count++;
    b.beforeClear = null;
  };
  const r = await _internal.HANDLERS["clipboard-set"](ctx, { value: "filter" });
  assert.equal(r.status, "failed");
  assert.match(r.evidence[0], /changed outside this run/);
  assert.equal(ctx.board.text, "user copied this", "the other app's content survives");
  assert.equal(ctx.clipboardEntry.count, 40, "ownership does not move");
  const calls = ctx.sys.calls.filter((c) => c.cmd === "/work/bin/pasteboard");
  assert.deepEqual(calls.map((c) => c.args), [["write", "40"]], "one call, carrying the count");

  const swift = await readFile(join(NATIVE, "helpers/pasteboard.swift"), "utf8");
  const write = swift.slice(swift.indexOf('case "write"'), swift.indexOf('case "expect"'));
  const [read, compare, clear] = ["stdinText()", "board.changeCount != expected", "board.clearContents()"].map((s) => write.indexOf(s));
  assert.ok(read > 0 && read < compare && compare < clear, "stdin, then the comparison, then the clear");
  assert.match(write.slice(compare - 20, clear), /if let expected, board\.changeCount != expected \{\s*print\("changed"\)\s*exit\(0\)\s*\}/);
});

test("P1-2: ssh-keygen follows the run's signal; another instance or a failed query keeps dependents and the lock", async () => {
  const ctrl = new AbortController();
  const sys = fakeSys({
    respond: (cmd, args, opts, s) => {
      if (cmd !== "ssh-keygen") return null;
      s.store.set(`${args.at(-1)}.pub`, "ssh-ed25519 AAAA x");
      return ok();
    },
  });
  sys.dirs.add("/work");
  const ctx = { sys, work: "/work", home: QA_HOME, user: QA, signal: ctrl.signal, expired: () => false };
  assert.equal((await _internal.HANDLERS["ssh-keygen"](ctx)).status, "passed");
  const keygens = sys.calls.filter((c) => c.cmd === "ssh-keygen");
  assert.equal(keygens.length, 2);
  assert.ok(keygens.every((c) => c.signal === ctrl.signal && c.timeoutMs > 0), "both calls are cancellable and bounded");
  ctrl.abort();
  const sys2 = fakeSys();
  sys2.dirs.add("/work");
  assert.equal((await _internal.HANDLERS["ssh-keygen"]({ ...ctx, sys: sys2 })).status, "failed");
  assert.ok(sys2.calls.every((c) => c.aborted), "nothing starts after the interrupt");

  for (const state of ["running", "error"]) {
    const removed = [];
    const ls = fakeSys({ files: { [`${QA_HOME}/${LOCK_FILE}`]: "run=R1\n", "/run/work/x": "w", "/run/.dbdock-native-owner": "run=R1\n" } });
    const ledger = createLedger({
      sys: ls, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME,
      ops: { appCheck: async () => state, keychainReady: async () => true, keychain: async (a) => (removed.push(a), ok("deleted")) },
    });
    ledger.add({ kind: "lock", path: `${QA_HOME}/${LOCK_FILE}`, content: "run=R1\n" });
    ledger.add({ kind: "dir", path: "/run/work" });
    ledger.add({ kind: "keychain-item", keychain: "k", service: "s", account: "a", label: "l" });
    ledger.add({ kind: "process", pid: 4242, exe: "/x/DBDock" });
    const out = Object.fromEntries((await ledger.cleanup()).map((c) => [c.kind, c.status]));
    assert.equal(out.process, "absent", "our own pid is gone");
    for (const kind of ["lock", "dir", "keychain-item"]) assert.match(out[kind], /^held: /, `${state}: ${kind}`);
    assert.deepEqual(removed, [], state);
    assert.ok(ls.store.has(`${QA_HOME}/${LOCK_FILE}`) && ls.store.has("/run/work/x"));
  }
});

test("P1-2: an interrupt while the reports are written leaves no 'passed' in any file or on the terminal", async () => {
  const { item, sys } = unattended("N4");
  const printed = [];
  sys.out = (line) => printed.push(line);
  const writeFile = sys.fs.writeFile;
  let fired = false;
  sys.fs.writeFile = async (p, data) => {
    await writeFile(p, data);
    if (!fired && p.endsWith("/log.txt")) {
      fired = true;
      sys.proc.emit("SIGINT");
    }
  };
  const result = await run(item, sys);
  await new Promise((r) => setImmediate(r));
  assert.ok(fired);
  assert.notEqual(result.status, "passed");
  assert.deepEqual(sys.proc.exitCodes, [130]);
  const summary = sys.store.get(`${result.runDir}/summary.md`);
  assert.doesNotMatch(summary.split("\n")[0], /通过$/);
  assert.match(summary, /中断：SIGINT/);
  assert.match(sys.store.get(`${result.runDir}/log.txt`), /interrupted by SIGINT/);
  const verdicts = printed.filter((l) => l.startsWith("N4: "));
  assert.deepEqual(verdicts.map((l) => l.split(".")[0]), ["N4: incomplete"], "printed once, after the rewrite");

  // An expiry during the writes changes nothing already judged and starts nothing new.
  const late = unattended("N4", { record: grant(item, { expiresAt: "2026-12-24T03:00:00Z" }) });
  const lateWrite = late.sys.fs.writeFile;
  let atReports = -1;
  late.sys.fs.writeFile = async (p, data) => {
    if (p.endsWith("/steps.jsonl") && atReports < 0) {
      atReports = late.sys.calls.length;
      late.sys.setClock(Date.parse("2026-12-24T03:00:01Z"));
    }
    return lateWrite(p, data);
  };
  const r2 = await run(late.item, late.sys);
  assert.equal(r2.status, "passed", "every step finished inside the grant; cleanup and reports are exempt");
  assert.equal(late.sys.calls.length, atReports, "no command runs after the reports start");
});

test("P1-10: unknown file names are only counted; approvedVia is an enum or a digest; reports carry no raw field", async () => {
  const ctx = manualCtx();
  ctx.sys.dirs.add("/work/files");
  for (const name of ["selection.csv", "leak-Users-seven-secret.txt", "客户名单.xlsx"]) ctx.sys.store.set(`/work/files/${name}`, "x");
  const files = await _internal.CHECKS.files(ctx, { names: ["selection.csv"] });
  assert.equal(files.pass, false);
  assert.equal(files.note, "files: 1/1 expected present, 2 other");
  ctx.sys.dirs.add("/work/tmp");
  ctx.sys.store.set("/work/tmp/dbdock-export-Users-seven", "x");
  const residue = await _internal.HANDLERS.residue(ctx, { dirs: ["files", "tmp"] });
  assert.equal(residue.status, "failed");
  assert.ok(!residue.evidence.join(" ").match(/leak|客户|Users-seven|selection/), residue.evidence.join(" "));
  assert.match(residue.evidence[0], /<work>\/files 3 entries, <work>\/tmp 1 entries/);

  const item = getItem("N4");
  const check = (approvedVia) => checkAuthorization(grant(item, { approvedVia }), { item, now: NOW, envGrant: `N4:${TOKEN}`, head: HEAD });
  for (const bad of [QA, "seven", TOKEN, "ticket 42 approved by seven", "PM ", "sha256:abc", `sha256:${"A".repeat(64)}`]) assert.equal(check(bad).ok, false, bad);
  for (const good of ["PM", "chat", "issue", `sha256:${"a".repeat(64)}`]) assert.equal(check(good).ok, true, good);
  const rec = authorizationRecord(grant(item, { approvedVia: `sha256:${"ab".repeat(32)}` }), item);
  assert.equal(rec.approvedVia, `sha256:${"ab".repeat(6)}`);
  const raw = authorizationRecord({ ...grant(item), approvedVia: "seven", grantedBy: "seven", repo: "x/y", commit: "zz", notBefore: "Users seven", acknowledgements: ["free text"] }, item);
  assert.deepEqual([raw.approvedVia, raw.grantedBy, raw.repo, raw.commit, raw.notBefore, raw.acknowledgements], ["invalid", "invalid", "invalid", "invalid", null, []]);

  const { sys } = unattended("N4", { record: grant(item, { approvedVia: `sha256:${"cd".repeat(32)}` }) });
  const result = await run(item, sys);
  const written = sys.store.get(`${result.runDir}/authorization.json`);
  assert.ok(written.includes(`sha256:${"cd".repeat(6)}`) && !written.includes("cd".repeat(32)));
  assert.ok(!written.includes("/Users/tester") && !written.includes(TOKEN));
});

test("P0-2 / P1-10 static: Rust checks the session before each write and connection and never prints passwords", async () => {
  const read = (file) => readFile(join(ROOT, "src-tauri/src", file), "utf8");
  const [it, sqlTransfer, transfer] = await Promise.all([read("it.rs"), read("sql_transfer.rs"), read("transfer.rs")]);
  // Each sensitive line has its own session check at most 6 lines above, with no other sensitive line in between.
  const sensitive = /open_session\(|crate::ssh::open\(|get_multiplexed_async_connection\(|std::fs::create_dir\(|write_private\(|CREATE TABLE|INSERT INTO/;
  const checkedLines = (body, label) => {
    const lines = body.split("\n");
    let seen = 0;
    lines.forEach((line, i) => {
      if (!sensitive.test(line)) return;
      seen++;
      const window = lines.slice(Math.max(0, i - 6), i);
      const at = window.findLastIndex((l) => l.includes("run.ensure_active();"));
      assert.ok(at >= 0 && !window.slice(at + 1).some((l) => sensitive.test(l)), `${label}: no session check right before: ${line.trim()}`);
    });
    return seen;
  };
  const filtered = sqlTransfer.slice(sqlTransfer.indexOf("async fn filtered_export_real_server("), sqlTransfer.indexOf("async fn filtered_export_checks("));
  assert.ok(checkedLines(filtered.slice(0, filtered.indexOf("std::fs::create_dir(&dir)") + 30), "sql_transfer") >= 1, "checked before the directory is created");
  const checks = sqlTransfer.slice(sqlTransfer.indexOf("async fn filtered_export_checks("), sqlTransfer.indexOf("fn postgres_filtered_export_real_server"));
  const loop = checks.slice(checks.indexOf("for chunk in"), checks.indexOf("INSERT INTO"));
  assert.match(loop, /run\.ensure_active\(\);/, "every INSERT batch re-checks");
  const firstCheck = checks.indexOf("run.ensure_active()");
  assert.ok(firstCheck >= 0 && firstCheck < checks.indexOf("CREATE TABLE"));

  const native = it.slice(it.indexOf("async fn native_sql_probe()"));
  assert.ok(checkedLines(native, "it") >= 10);
  const onDisk = transfer.slice(transfer.indexOf("fn encrypted_export_file_roundtrip_on_disk"));
  assert.ok(checkedLines(onDisk.slice(0, onDisk.indexOf("write_private(") + 20), "transfer") === 1);

  // A failing password comparison must not format either side.
  for (const [name, body] of [["transfer", onDisk], ["it", native]]) {
    for (const m of body.matchAll(/assert(_eq|_ne)?!\(([^;]*)\);/gs)) {
      const text = m[0];
      if (!/password|secret/.test(text)) continue;
      assert.ok(!m[1], `${name}: assert_eq!/assert_ne! on a password prints both sides: ${text.slice(0, 80)}`);
      assert.ok(!/"[^"]*\{[^}]*(password|secret)[^}]*\}[^"]*"/.test(text), `${name}: message formats a password: ${text.slice(0, 80)}`);
    }
  }
});

// ---------------------------------------------------------------- QA round 4 counterexamples

/** Resolves on abort, or after a short real wait when nothing aborts (so a regression fails instead of hanging). */
const untilAborted = (signal) => (signal?.aborted ? Promise.resolve() : Promise.race([
  new Promise((r) => signal?.addEventListener("abort", r, { once: true })),
  new Promise((r) => setTimeout(r, 200)),
]));

/** A full run whose `blocking` query hangs until the deadline passes; only the watchdog can end it. */
async function blockedAcrossDeadline(sys, item, isBlocking) {
  let fire = null;
  let blocked = null;
  const exec = sys.exec;
  sys.exec = async (cmd, args = [], opts = {}) => {
    if (!blocked && isBlocking(cmd, args)) {
      blocked = { cmd, args, signal: opts.signal, timeoutMs: opts.timeoutMs };
      sys.setClock(Date.parse(grant(item).expiresAt) + 1000);
      fire?.();
      await untilAborted(opts.signal);
    }
    return exec(cmd, args, opts);
  };
  const sleep = sys.sleep;
  // Only the deadline timer is longer than the cleanup budget; it fires when the query blocks.
  sys.sleep = (ms, signal) => (ms > CLEANUP_BUDGET_MS ? new Promise((r) => (fire = r)) : sleep(ms, signal));
  const result = await run(item, sys);
  return { result, blocked };
}

test("P0-2 preflight: a security query blocked across the deadline is cancelled; no later probe starts; cleanup and reports finish, not green", async () => {
  const item = getItem("N1");
  const scope = grant(item).scope;
  const sys = fakeSys({
    user: { username: QA, uid: 502, homedir: QA_HOME }, env: { ...runEnv(item), HOME: QA_HOME }, prompts: [phrase(item)], respond: desktopResponder(),
    files: { ...authFile(item), [`${QA_HOME}/.dbdock-native-test-account`]: `${QA}\n`, [`${scope.app}/Contents/MacOS/DBDock`]: "bin", [scope.testKeychain]: "kc" },
  });
  sys.state.executables.add(`${scope.app}/Contents/MacOS/DBDock`);
  const { result, blocked } = await blockedAcrossDeadline(sys, item, (cmd, args) => cmd === "security" && args[0] === "list-keychains");
  assert.ok(blocked, "the query ran");
  assert.ok(blocked.signal?.aborted, "the blocked security query was cancelled at the deadline");
  assert.ok(blocked.timeoutMs > 0 && blocked.timeoutMs <= Date.parse(grant(item).expiresAt) - NOW, "capped by the grant");
  assert.equal(result.status, "refused");
  const after = sys.calls.slice(sys.calls.findIndex((c) => c.cmd === "security" && c.args[0] === "list-keychains") + 1);
  assert.ok(!after.some((c) => ["security", "plutil", "pgrep", "spawnApp"].includes(c.cmd)), after.map((c) => `${c.cmd} ${c.args[0]}`).join(", "));
  const steps = stepsOf(sys, result);
  assert.equal(steps.preflight.status, "failed");
  assert.match(steps.preflight.evidence.join(" "), /expired/);
  assert.equal(steps.cleanup.status, "passed", "cleanup ran on its own signal");
  assert.ok(!sys.store.has(`${QA_HOME}/${LOCK_FILE}`), "the account lock was released");
  assert.ok(sys.store.has(`${result.runDir}/summary.md`) && sys.store.has(`${result.runDir}/log.txt`));
  assert.deepEqual(sys.proc.exitCodes, [], "an expiry is not an interrupt");
});

test("P0-2 preflight: the first Docker query blocked across the deadline is cancelled; no later image or container query follows", async () => {
  const { item, sys } = unattended("N4");
  const { result, blocked } = await blockedAcrossDeadline(sys, item, (cmd, args) => cmd === DOCKER && dockerSubcommand(args)[0] === "image");
  assert.ok(blocked.signal?.aborted, "the image query follows the run's signal");
  assert.ok(blocked.timeoutMs > 0 && blocked.timeoutMs <= 120000);
  assert.equal(result.status, "refused");
  assert.deepEqual(sys.calls.filter((c) => c.cmd === DOCKER).map((c) => c.args[0]), ["image"], "only the blocked query; no ps or run after it");
  assert.ok(!sys.dirs.has(`${result.runDir}/docker`), "the private config is removed");
  assert.ok(!sys.calls.some((c) => c.cmd === "cargo" && !c.args.includes("--no-run")));
  const steps = stepsOf(sys, result);
  assert.equal(steps.preflight.status, "failed");
  assert.match(steps.preflight.evidence.join(" "), /expired/);
  assert.equal(steps.cleanup.status, "passed");
  assert.ok(sys.store.has(`${result.runDir}/summary.md`));
});

test("P0-2 preflight: every probe shares the run's signal and is capped by what is left of the grant; nothing starts at zero", async () => {
  const desk = desktopCtx();
  desk.remaining = () => 5000;
  assert.deepEqual(await _internal.preflight(desk), []);
  const probes = desk.sys.calls.filter((c) => c.cmd !== "prompt");
  assert.ok(probes.length > 5);
  for (const c of probes) {
    assert.equal(c.signal, desk.signal, `${c.cmd} ${c.args[0]}: the run's signal`);
    assert.ok(c.timeoutMs > 0 && c.timeoutMs <= 5000, `${c.cmd} ${c.args[0]}: ${c.timeoutMs}`);
  }

  const { sys } = unattended("N4");
  const ctx = {
    item: getItem("N4"), sys, scope: {}, probe: {}, preflightNotes: [], signal: new AbortController().signal, expired: () => false, remaining: () => 4000,
    home: "/Users/tester", uid: 502, runDir: "/run",
  };
  ctx.ledger = createLedger({ sys, runId: "R1", nonce: NONCE, runDir: "/run", home: "/Users/tester", ops: {} });
  assert.deepEqual(await _internal.preflight(ctx), []);
  const docker = sys.calls.filter((c) => c.cmd === DOCKER);
  assert.deepEqual(docker.map((c) => c.args[0]), ["image", "image", "ps"]);
  for (const c of docker) assert.ok(c.signal === ctx.signal && c.timeoutMs > 0 && c.timeoutMs <= 4000, `${c.args[0]}: ${c.timeoutMs}`);

  // No time left: neither the private config nor any query is created.
  const { sys: late } = unattended("N4");
  const none = { ...ctx, sys: late, probe: {}, preflightNotes: [], remaining: () => 0 };
  none.ledger = createLedger({ sys: late, runId: "R1", nonce: NONCE, runDir: "/run", home: "/Users/tester", ops: {} });
  assert.match((await _internal.preflight(none)).join(" "), /expired/);
  assert.deepEqual(late.calls.filter((c) => c.cmd === DOCKER), []);
  assert.ok(!late.dirs.has("/run/docker"));

  // The real exec refuses a zero limit before spawning anything: a missing binary would
  // otherwise report its spawn error.
  const real = createSystem({ stdin: new PassThrough(), stdout: new PassThrough() });
  const r = await real.exec("/nonexistent/dbdock-native-probe", [], { timeoutMs: 0 });
  assert.equal(r.code, 124);
  assert.equal(r.stderr, "no time left", "spawn was never attempted");
});

test("P0-3 first launch: every expected state path's existing parents are checked before registration; a linked Caches or WebKit means no launch", async () => {
  const cases = [
    ["Library/Caches links outside", "Library/Caches", (ctx) => {
      ctx.sys.state.symlinks.add(`${QA_HOME}/Library/Caches`);
      ctx.sys.state.links.set(`${QA_HOME}/Library/Caches`, "/Volumes/ext/Caches");
    }],
    ["Library/WebKit resolves outside", "Library/WebKit", (ctx) => ctx.sys.state.links.set(`${QA_HOME}/Library/WebKit`, "/Volumes/ext/WebKit")],
    ["Library/WebKit belongs to another uid", "Library/WebKit", (ctx) => ctx.sys.state.meta.set(`${QA_HOME}/Library/WebKit`, { ino: 9001, birthtimeMs: 0, uid: 999 })],
    ["Library/Caches cannot be read", "Library/Caches", (ctx) => ctx.sys.state.broken.add(`${QA_HOME}/Library/Caches`)],
  ];
  for (const [label, parent, patch] of cases) {
    const ctx = await launchFixture((c) => {
      for (const dir of ["/Volumes", "/Volumes/ext", "/Volumes/ext/Caches", "/Volumes/ext/WebKit"]) c.sys.dirs.add(dir);
      patch(c);
    });
    const outside = [...ctx.sys.dirs, ...ctx.sys.store.keys()].filter((p) => p.startsWith("/Volumes/")).sort();
    const r = await launchApp(ctx);
    assert.equal(r.status, "failed", label);
    assert.match(r.evidence.join(" "), new RegExp(`~/${parent}/xyz\\.phpz\\.app\\.dbdock.*a parent is not a plain directory`), label);
    assert.equal(ctx.sys.calls.filter((c) => c.cmd === "spawnApp").length, 0, `${label}: zero spawn`);
    assert.ok(!ctx.ledger.entries.some((e) => e.kind === "app-state" && !e.marker), `${label}: nothing registered`);
    assert.ok(!ctx.sys.calls.some((c) => c.cmd === "security"), `${label}: the keychain stage never ran`);
    assert.deepEqual([...ctx.sys.dirs, ...ctx.sys.store.keys()].filter((p) => p.startsWith("/Volumes/")).sort(), outside, `${label}: the outside target is untouched`);
    assert.ok(!ctx.sys.writes.some((w) => w.startsWith("/Volumes/")));
  }

  // Parents that do not exist yet are fine (the app creates them); existing ones are still checked.
  const fresh = await launchFixture((c) => {
    c.sys.dirs.delete(`${QA_HOME}/Library/HTTPStorages`);
    c.sys.dirs.delete(`${QA_HOME}/Library/Saved Application State`);
  });
  assert.equal((await launchApp(fresh)).status, "passed");
  assert.equal(fresh.ledger.entries.filter((e) => e.kind === "app-state" && !e.marker).length, APP_STATE_PATHS.length - 1);
  fresh.sys.alive.delete(fresh.appPid);
  assert.equal((await launchApp(fresh)).status, "passed", "a relaunch accepts parents the app never created");
});

test("P0-2 preflight: the deadline timer starts before preflight and is cancelled on every exit path", async () => {
  const watched = (sys) => {
    const seen = { signal: null, beforePreflight: null };
    const sleep = sys.sleep;
    sys.sleep = (ms, signal) => {
      if (ms <= CLEANUP_BUDGET_MS) return sleep(ms, signal);
      seen.signal = signal;
      seen.beforePreflight = !sys.calls.some((c) => c.cmd === DOCKER);
      return new Promise(() => {});
    };
    return seen;
  };
  const passing = unattended("N4");
  const w1 = watched(passing.sys);
  assert.equal((await run(passing.item, passing.sys)).status, "passed");
  assert.ok(w1.beforePreflight && w1.signal.aborted, "armed before preflight, cancelled after a pass");

  const refused = unattended("N4", { env: { DOCKER_HOST: "tcp://10.0.0.5:2376" } });
  const w2 = watched(refused.sys);
  assert.equal((await run(refused.item, refused.sys)).status, "refused");
  assert.ok(w2.beforePreflight && w2.signal.aborted, "cancelled after a refused preflight");

  const thrown = unattended("N4", { respond: (world) => (cmd, args, opts, s) => {
    if (cmd === DOCKER && args[0] === "image") throw new Error("boom");
    return world.respond(cmd, args, opts, s);
  } });
  const w3 = watched(thrown.sys);
  assert.notEqual((await run(thrown.item, thrown.sys)).status, "passed");
  assert.ok(w3.signal.aborted, "cancelled when preflight throws");
});

/** An N3/N5-shaped ledger: lock, work dir, seeded app data and a keychain item, optionally a launched process. */
async function dependentsLedger(answers, { pid = false } = {}) {
  const dataDir = `${QA_HOME}/${APP_STATE_PATHS[0]}`;
  const sys = fakeSys({
    files: {
      [`/run/${RUN_MARKER}`]: "run=R1\n", "/run/work/x": "w", [`${dataDir}/${RUN_MARKER}`]: "run=R1\n", [`${dataDir}/connections.json`]: "[]",
      [`${QA_HOME}/${LOCK_FILE}`]: "run=R1\n",
    },
  });
  const checks = [];
  const keychain = [];
  const ledger = createLedger({
    sys, runId: "R1", nonce: NONCE, runDir: "/run", home: QA_HOME,
    ops: {
      appCheck: async () => {
        const a = answers[Math.min(checks.length, answers.length - 1)];
        checks.push(a);
        if (a === "throw") throw new Error("pgrep failed");
        return a;
      },
      keychainReady: async () => true,
      keychain: async (args) => (keychain.push(args[0]), ok(args[0] === "exists" ? "absent" : "deleted")),
    },
  });
  ledger.add({ kind: "lock", path: `${QA_HOME}/${LOCK_FILE}`, content: "run=R1\n" });
  ledger.add({ kind: "dir", path: "/run/work" });
  const dir = await sys.fs.lstat(dataDir);
  ledger.add({ kind: "app-state", path: dataDir, marker: true, dev: dir.dev, ino: dir.ino });
  ledger.add({ kind: "keychain-item", keychain: "k", service: "s", account: "a", label: "l" });
  if (pid) {
    sys.alive.add(4242);
    sys.processPath = async () => "/x/DBDock";
    ledger.add({ kind: "process", pid: 4242, exe: "/x/DBDock" });
  }
  const statuses = Object.fromEntries((await ledger.cleanup()).map((c) => [c.kind, c.status]));
  return { sys, statuses, checks, keychain, dataDir };
}

test("P1-2 cleanup: app dependencies without a PID (N3/N5 seeded, launch blocked) still need no instance at all", async () => {
  const control = await dependentsLedger(["none"]);
  assert.deepEqual(control.statuses, { "keychain-item": "removed", "app-state": "removed", dir: "removed", lock: "removed" }, "no instance: normal cleanup");

  for (const [answer, reason] of [["running", /another DBDock instance is running/], ["error", /instance check failed/], ["throw", /instance check failed/]]) {
    const { sys, statuses, keychain, dataDir } = await dependentsLedger([answer]);
    for (const kind of ["keychain-item", "app-state", "dir", "lock"]) {
      assert.match(statuses[kind], /^held: /, `${answer}: ${kind} is held`);
      assert.match(statuses[kind], reason, `${answer}: ${kind}`);
    }
    assert.deepEqual(keychain, [], `${answer}: no keychain call`);
    assert.ok(sys.store.has(`${dataDir}/connections.json`) && sys.store.has("/run/work/x") && sys.store.has(`${QA_HOME}/${LOCK_FILE}`), `${answer}: data, work and lock stay`);
  }
});

test("P1-2 cleanup: with a PID, a later instance or query failure keeps every later dependent; a later 'none' never releases them", async () => {
  const control = await dependentsLedger(["none"], { pid: true });
  assert.equal(control.statuses.process, "removed");
  assert.deepEqual([control.statuses["keychain-item"], control.statuses["app-state"], control.statuses.dir, control.statuses.lock], ["removed", "removed", "removed", "removed"]);

  for (const [answer, reason] of [["running", /another DBDock instance is running/], ["error", /instance check failed/]]) {
    // First check empty, then the state changes, then empty again.
    const { sys, statuses, dataDir } = await dependentsLedger(["none", answer, "none"], { pid: true });
    assert.equal(statuses.process, "removed");
    assert.equal(statuses["keychain-item"], "removed", `${answer}: removed while the first check was empty`);
    assert.match(statuses["app-state"], reason, answer);
    for (const kind of ["dir", "lock"]) assert.match(statuses[kind], reason, `${answer}: ${kind} stays held after a later empty answer`);
    assert.ok(sys.store.has(`${dataDir}/connections.json`) && sys.store.has("/run/work/x") && sys.store.has(`${QA_HOME}/${LOCK_FILE}`), answer);
  }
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

// ---------------------------------------------------------------- L2: selection CSV, grid staging, Redis five types

const FILES_DIR = "/work/files";
const seedFiles = (exp, extra = {}) => ({ [`${FILES_DIR}/selection.csv`]: exp.seed["selection.csv"], [`${FILES_DIR}/selection.json`]: "{}", ...extra });

/** Runs an N2 manual step; `acts[n]` is what the operator does in the app before answering the n-th prompt. */
async function operate(stepId, { prompts, acts = {}, files, board, sqliteRows }) {
  const step = getItem("N2").steps.find((s) => s.id === stepId);
  let n = 0;
  const ctx = manualCtx({ prompts: [...prompts], files, board, onPrompt: (sys) => acts[++n]?.(sys) });
  if (sqliteRows) ctx.sys.sqliteRows = sqliteRows;
  return { ...(await _internal.HANDLERS.manual(ctx, step.action, step)), ctx };
}

test("L2 N2: selection CSV passes only for a fresh file holding exactly the selected cells", async () => {
  const exp = expectedOutputs({ nonce: "kabc", filterK: 50 });
  const rows = syntheticRows();
  const want = exp.csv["range-2-10"];
  const save = (text) => ({ 3: (sys) => sys.store.set(`${FILES_DIR}/range.csv`, text) });
  const attempt = (o = {}) => operate("export-selection-csv", { prompts: o.prompts ?? ["", "1", ""], acts: o.acts ?? save(want), files: o.files ?? seedFiles(exp), board: o.board });

  const good = await attempt();
  assert.equal(good.status, "passed", good.evidence.join("; "));
  const notes = good.evidence.join("\n");
  assert.match(notes, /range\.csv matches range-2-10 \(10\/10 CRLF lines/);
  assert.ok(!notes.includes("item-0003") && !notes.includes("note-4"), "evidence keeps counts, not cell values");

  const cells = (ids, from, to) => ids.map((id) => rows[id - 1].slice(from, to + 1));
  const span = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  const wrong = {
    "one row short": csv(COLUMNS.slice(1), cells(span(2, 9), 1, 3)),
    "one row outside the selection": csv(COLUMNS.slice(1), cells(span(2, 11), 1, 3)),
    "id column outside the selection": csv(COLUMNS, cells(span(2, 10), 0, 3)),
    "note column missing": csv(COLUMNS.slice(1, 3), cells(span(2, 10), 1, 2)),
    "rows out of order": csv(COLUMNS.slice(1), cells([3, 2, ...span(4, 10)], 1, 3)),
    "header missing": want.split("\r\n").slice(1).join("\r\n"),
    "LF line endings": want.replaceAll("\r\n", "\n"),
    "trailing line ending missing": want.slice(0, -2),
    "quotes not doubled": want.replace('""q""', '"q"'),
    "NULL written as text": want.replace(/,\r\n$/, ',"NULL"\r\n'),
    "clipboard TSV saved instead": tsv(rows.slice(1, 10), 1, 3),
    "JSON instead of CSV": JSON.stringify({ columns: COLUMNS.slice(1), rows: cells(span(2, 10), 1, 3) }),
    "empty file": "",
  };
  for (const [label, text] of Object.entries(wrong)) {
    assert.notEqual(text, want, label);
    assert.equal((await attempt({ acts: save(text) })).status, "failed", label);
  }

  const stale = await attempt({ files: seedFiles(exp, { [`${FILES_DIR}/range.csv`]: want }), acts: {} });
  assert.equal(stale.status, "failed", "a range.csv from before the panel opened is refused");
  const staleDuring = await attempt({ files: seedFiles(exp, { [`${FILES_DIR}/range.csv`]: want }) });
  assert.equal(staleDuring.status, "failed", "even when the save rewrites the same bytes");
  const board = { text: "", count: 40 };
  const clipboardOnly = await attempt({ board, acts: { 3: () => { board.text = tsv(rows.slice(1, 10), 1, 3); board.count++; } } });
  assert.equal(clipboardOnly.status, "failed", "copying instead of saving writes no file");
  const elsewhere = await attempt({ acts: { 3: (sys) => sys.store.set(`${FILES_DIR}/range 2.csv`, want) } });
  assert.equal(elsewhere.status, "failed", "a file under another name does not count");
  const clobbered = await attempt({ acts: { 3: (sys) => { sys.store.set(`${FILES_DIR}/range.csv`, want); sys.store.set(`${FILES_DIR}/selection.csv`, want); } } });
  assert.equal(clobbered.status, "failed", "the sentinel must stay");
  assert.equal((await attempt({ prompts: ["", "3", ""] })).status, "failed", "the panel already listed range.csv");
  assert.equal((await attempt({ prompts: ["", "1", "s"] })).status, "not-run");
  assert.equal((await attempt({ prompts: ["", "1", "f"] })).status, "failed");
});

test("L2 N2: staged rows show in copy and export, never reach the database, and are gone after discard", async () => {
  const exp = expectedOutputs({ nonce: "kabc", filterK: 50 });
  const rows = syntheticRows();
  const edited = [1, exp.staged.edit, rows[0][2], rows[0][3]];
  const inserted = [null, exp.staged.insert, null, null];
  const before = seedFiles(exp, { [`${FILES_DIR}/range.csv`]: exp.csv["range-2-10"] });
  const staged = (o = {}) => {
    const board = { text: "", count: 40 };
    const copy = (text) => () => { board.text = text; board.count++; };
    const acts = {
      3: copy(o.stagedCopy ?? exp.clipboard["staged-rows-1-3"]),
      4: (sys) => o.exported !== null && sys.store.set(`${FILES_DIR}/staged.csv`, o.exported ?? exp.csv["staged-rows"]),
      5: o.afterDiscard === null ? () => {} : copy(o.afterDiscard ?? exp.clipboard["rows-1-2-3"]),
    };
    return operate("grid-staged", { prompts: o.prompts ?? ["", "1", "", "", "", "1", "1"], acts, files: o.files ?? before, board, sqliteRows: o.sqliteRows });
  };

  const good = await staged();
  assert.equal(good.status, "passed", good.evidence.join("; "));
  const notes = good.evidence.join("\n");
  assert.equal(notes.match(/stored native_items equal the seed/g)?.length, 3, "stored rows are read after staging, after export and after discard");
  assert.match(notes, /staged\.csv matches staged-rows \(4\/4 CRLF lines/);
  assert.ok(!notes.includes(exp.staged.edit) && !notes.includes("item-0003"), "evidence never carries cell values");
  assert.equal(good.ctx.clipboardEntry.count, 42, "cleanup clears only the content this run verified last");

  let reads = 0;
  const commitAtDiscard = async () => (++reads < 3 ? syntheticRows() : syntheticRows().map((r) => (r[0] === 1 ? edited : r)));
  const cases = {
    "deleted id=2 exported": { exported: csv(COLUMNS, [edited, rows[1], rows[2], inserted]) },
    "inserted row missing": { exported: csv(COLUMNS, [edited, rows[2]]) },
    "staged edit not exported": { exported: csv(COLUMNS, [rows[0], rows[2], inserted]) },
    "reverted qty exported": { exported: csv(COLUMNS, [edited, [3, rows[2][1], 999, rows[2][3]], inserted]) },
    "formula not neutralized": { exported: exp.csv["staged-rows"].replace(`"'=new"`, '"=new"') },
    "DEFAULT written as text": { exported: csv(COLUMNS, [edited, rows[2], ["DEFAULT", exp.staged.insert, "DEFAULT", "DEFAULT"]]) },
    "LF line endings": { exported: exp.csv["staged-rows"].replaceAll("\r\n", "\n") },
    "nothing exported": { exported: null },
    "copy shows stored values": { stagedCopy: tsv([rows[0], rows[2]]) },
    "copy of the wrong rows": { stagedCopy: tsv([edited, rows[1], rows[2]]) },
    "clipboard still staged after discard": { afterDiscard: null },
    "discard kept the edit": { afterDiscard: tsv([edited, rows[1], rows[2]]) },
    "revert did not take": { prompts: ["", "2", "", "", "", "1", "1"] },
    "nothing staged": { prompts: ["", "3", "", "", "", "1", "1"] },
    "pending bar still shown": { prompts: ["", "1", "", "", "", "2", "1"] },
    "inserted row still shown": { prompts: ["", "1", "", "", "", "1", "2"] },
    "staged.csv left from earlier": { files: { ...before, [`${FILES_DIR}/staged.csv`]: exp.csv["staged-rows"] } },
    "range.csv from the previous step missing": { files: seedFiles(exp) },
    "edit committed": { sqliteRows: async () => syntheticRows().map((r) => (r[0] === 1 ? edited : r)) },
    "deletion committed": { sqliteRows: async () => syntheticRows().filter((r) => r[0] !== 2) },
    "insert committed": { sqliteRows: async () => [...syntheticRows(), [1201, exp.staged.insert, 0, null]] },
    "committed at discard": { sqliteRows: commitAtDiscard },
    "database unreadable": { sqliteRows: async () => { throw new Error("SQLITE_BUSY"); } },
    "types changed": { sqliteRows: async () => syntheticRows().map((r) => [r[0], r[1], String(r[2]), r[3]]) },
  };
  for (const [label, o] of Object.entries(cases)) assert.equal((await staged(o)).status, "failed", label);
  assert.equal(reads, 3, "the late commit was only visible to the discard phase");
  assert.equal((await staged({ prompts: ["s"] })).status, "not-run");
  assert.equal((await staged({ prompts: ["", "1", "s"] })).status, "not-run");
});

test("L2 checks: file-csv and sqlite-unchanged refuse missing, empty and unknown evidence", async () => {
  const exp = expectedOutputs({ nonce: "kabc", filterK: 50 });
  const C = _internal.CHECKS;
  const ctx = manualCtx({ files: { [`${FILES_DIR}/a.csv`]: exp.csv["range-2-10"], [`${FILES_DIR}/empty.csv`]: "" } });
  assert.equal((await C["file-csv"](ctx, { file: "a.csv", expected: "range-2-10" })).pass, true);
  assert.equal((await C["file-csv"](ctx, { file: "a.csv", expected: "staged-rows" })).pass, false);
  assert.equal((await C["file-csv"](ctx, { file: "a.csv", expected: "unknown" })).pass, false, "an unknown expectation never passes");
  assert.equal((await C["file-csv"](ctx, { file: "missing.csv", expected: "range-2-10" })).pass, false);
  assert.equal((await C["file-csv"](ctx, { file: "empty.csv", expected: "range-2-10" })).pass, false);
  const blank = { ...ctx, expected: { ...ctx.expected, csv: { "range-2-10": "" } } };
  assert.equal((await C["file-csv"](blank, { file: "empty.csv", expected: "range-2-10" })).pass, false, "an empty expectation never matches an empty file");

  assert.equal((await C["sqlite-unchanged"](ctx)).pass, true);
  assert.equal((await C["sqlite-unchanged"]({ ...ctx, sqliteFile: undefined })).pass, false);
  for (const rows of [[], null, syntheticRows().slice(1), syntheticRows().reverse()]) {
    ctx.sys.sqliteRows = async () => rows;
    assert.equal((await C["sqlite-unchanged"](ctx)).pass, false);
  }
  const sys = await readFile(join(ROOT, "scripts/native/lib/sys.mjs"), "utf8");
  const reader = sys.slice(sys.indexOf("async sqliteRows("), sys.indexOf("readBanner("));
  assert.match(reader, /new DatabaseSync\(path, \{ readOnly: true \}\)/, "the comparison opens the database read-only");
  assert.deepEqual([...reader.matchAll(/prepare\("([A-Z]+)/g)].map((m) => m[1]), ["SELECT"]);
  assert.doesNotMatch(reader, /\.exec\(/);
});

test("L2 structure: N2 order, fresh files, no commit; N4W five types; group A, N4 and N5 untouched; plan only prints", async () => {
  const N2 = getItem("N2");
  const ids = N2.steps.map((s) => s.id);
  const at = (id) => ids.indexOf(id);
  assert.ok(at("picker-cancel-focus") >= 0 && at("picker-cancel-focus") < at("export-selection-csv"));
  assert.ok(at("export-selection-csv") < at("grid-staged") && at("grid-staged") < at("filtered-export"));
  const phases = (id) => N2.steps.find((s) => s.id === id).action.phases;
  const filesOf = (phase) => phase.checks?.find((c) => c.type === "files")?.names;
  assert.ok(!filesOf(phases("export-selection-csv")[0]).includes("range.csv") && filesOf(phases("export-selection-csv")[1]).includes("range.csv"));
  assert.ok(!filesOf(phases("grid-staged")[0]).includes("staged.csv") && filesOf(phases("grid-staged")[2]).includes("staged.csv"));
  const listed = N2.steps.flatMap((s) => (s.action.phases ?? []).map(filesOf).filter(Boolean));
  for (let i = 1; i < listed.length; i++) assert.ok(listed[i - 1].every((n) => listed[i].includes(n)), `files list ${i} keeps every earlier file`);

  const exp = expectedOutputs({ nonce: "kabc", filterK: 50 });
  const table = { clipboard: exp.clipboard, "file-csv": exp.csv, "file-json": exp.json };
  for (const step of N2.steps) {
    for (const check of (step.action.phases ?? []).flatMap((p) => p.checks ?? [])) {
      if (table[check.type]) assert.equal(typeof table[check.type][check.expected], check.type === "file-json" ? "object" : "string", `${step.id}: ${check.expected}`);
    }
  }
  const staged = phases("grid-staged");
  for (const i of [0, 2, 3]) assert.ok(staged[i].checks.some((c) => c.type === "sqlite-unchanged"), `grid-staged phase ${i + 1} reads the stored rows`);
  for (const line of staged.flatMap((p) => p.instructions)) {
    if (/⌘S|Commit|提交/.test(line) && !line.includes("待提交栏")) assert.ok(line.includes("不要"), line);
  }
  assert.equal(staged[0].show, "staged-values");

  const tests = (id) => getItem(id).steps.filter((s) => s.action.type === "cargo").map((s) => s.action.test);
  assert.ok(tests("N4W").indexOf("it::native_redis_types") >= 0);
  assert.ok(tests("N4W").indexOf("it::native_redis_types") < tests("N4W").indexOf("it::redis_edit_skewed_list_real_server"));
  for (const id of ["N4", "N5", "N6", "N7"]) {
    const text = JSON.stringify(getItem(id).steps);
    for (const needle of ["native_redis_types", "sqlite-unchanged", "file-csv", "staged"]) assert.ok(!text.includes(needle), `${id} does not gain ${needle}`);
  }
  for (const id of ["N4", "N6", "N7"]) assert.ok(!getItem(id).steps.some((s) => s.kind === "manual"), `${id} stays unattended`);
  assert.ok(getItem("N4W").limitations.some((l) => l.includes("Redis 五型") && l.includes("WebView") && l.includes("未见证")), "N4W says it has no UI witness");

  const lines = [];
  const loadRuntime = () => {
    throw new Error("runtime must not load for plan");
  };
  assert.equal(await main(["plan", "N2"], { out: (l) => lines.push(l), loadRuntime }), 0);
  assert.equal(await main(["plan", "N4W"], { out: (l) => lines.push(l), loadRuntime }), 0);
  const text = lines.join("\n");
  for (const needle of ["export-selection-csv", "grid-staged", "it::native_redis_types", "native.sqlite"]) assert.ok(text.includes(needle), needle);
  assert.ok(!text.includes("修改值:") && !text.includes("新增值:") && !text.includes("edited,"), "the plan never prints the staged values");
  assert.ok(text.includes("枚举：待提交栏的计数（新增 / 修改 / 删除）（4 个选项）") && !text.includes("没有待提交栏或计数全为 0"), "questions print as counts, not options");
});

test("L2 static: native_redis_types edits five types through redis_edit; raw writes are only setup, the race and cleanup", async () => {
  const it = await readFile(join(ROOT, "src-tauri/src/it.rs"), "utf8");
  const start = it.indexOf("async fn native_redis_types()");
  assert.ok(start > 0);
  const body = it.slice(start, it.indexOf("\n}\n", start));
  for (const call of ["redis_edit::snapshot(", "redis_edit::update(", "redis_edit::create_key(", "r.delete(&id(key))"]) assert.ok(body.includes(call), call);
  for (const op of ["string_set", "ttl_set", "ttl_persist", "hash_set", "set_add", "zset_add", "list_set"]) assert.ok(body.includes(`"kind": "${op}"`), op);
  for (const kind of ["string", "hash", "set", "zset", "list"]) assert.ok(body.includes(`"kind": "${kind}"`), kind);
  for (const needle of ["RedisEditError::Conflict", "RedisEditError::NotFound", "RedisEditError::AlreadyExists", "supports_pexpiretime", "\\r\\n", "bystander_expiry"]) {
    assert.ok(body.includes(needle), needle);
  }
  assert.equal(body.match(/native_create\([^;]*?Some\(id\(key\)\.as_str\(\)\), draft, None\)/g)?.length, 1, "Recreate passes the key id and no TTL");
  const raw = [...body.matchAll(/redis::cmd\("([A-Z]+)"\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(raw)].sort(), ["DEL", "HSET", "PTTL", "SET"]);
  assert.equal(raw.filter((c) => c === "SET").length, 1, "only the bystander is written directly");
  assert.equal(raw.filter((c) => c === "HSET").length, 1, "only the concurrent writer of the conflict case");
  assert.ok(body.lastIndexOf("redis::cmd(\"DEL\")") > body.lastIndexOf("redis_edit::"), "DEL is cleanup after every product call");
  for (const name of ["native_value", "native_expire_at"]) {
    const from = it.indexOf(`async fn ${name}(`);
    const helper = it.slice(from, it.indexOf("\n}\n", from));
    for (const m of helper.matchAll(/redis::cmd\("([A-Z]+)"\)/g)) assert.ok(["TYPE", "GET", "HGETALL", "SMEMBERS", "ZRANGE", "LRANGE", "PEXPIRETIME"].includes(m[1]), `${name} only reads: ${m[1]}`);
  }
  assert.match(it.slice(it.indexOf("fn native_confirmed_update("), it.indexOf("fn native_create(")), /"keyId": key_id, "token": token, "op": op, "confirmNonce": confirm/);
});

test("L2 static: native_redis_types checks production confirmation on a marked session of the same container and never prints a nonce", async () => {
  const it = await readFile(join(ROOT, "src-tauri/src/it.rs"), "utf8");
  const start = it.indexOf("async fn native_redis_types()");
  const body = it.slice(start, it.indexOf("\n}\n", start));
  const at = body.indexOf('prod_cfg.env = "production"');
  assert.ok(at > 0, "a production-marked session exists");
  const prod = body.slice(at);
  assert.match(body, /let mut prod_cfg = cfg\(Kind::Redis, "127\.0\.0\.1", port, "", ""\);\s*prod_cfg\.env = "production"\.into\(\);\s*run\.ensure_active\(\);\s*let \(prod_sess, _, _\) = open_session\(&prod_cfg, Secrets::default\(\)\)/,
    "same loopback port from the session, only the marker changes");
  assert.ok(prod.includes("pr.is_production() && !r.is_production()"));
  assert.doesNotMatch(body, /std::env|connections\.json|load_connections|keyring/, "no production config is read");

  for (const verb of ["create", "update"]) {
    for (const what of ["without confirmation", "confirmed for another operation", "confirmed for another key", "confirmed for another db", "with a used confirmation"]) {
      assert.ok(prod.includes(`"${verb} ${what}"`), `${verb} ${what}`);
    }
  }
  assert.equal(prod.match(/native_refused\(/g)?.length, 4, "two refusal loops and two reuse checks");
  assert.equal(prod.match(/intent\(1, /g)?.length, 2, "a db-mismatched confirmation for each path");
  for (const kind of ["CreateKey", "StringSet", "TtlSet"]) assert.ok(prod.includes(`RedisWriteOpKind::${kind}`), kind);
  assert.equal(prod.match(/"requires confirmation"/g)?.length, 2);
  assert.equal(prod.match(/"does not match"/g)?.length, 6);
  assert.equal(prod.match(/"already used"/g)?.length, 2);
  for (const readback of ['"{label}: nothing is created"', '"{label}: the value is unchanged"', '"{label}: the expiry is unchanged"', '"a used confirmation creates nothing"', '"a used confirmation writes nothing"']) {
    assert.ok(prod.includes(readback), readback);
  }
  assert.ok(prod.indexOf("r.delete(&id(&pc))") < prod.indexOf('"create with a used confirmation"'), "reuse meets an absent key, so AlreadyExists cannot stand in for the refusal");
  assert.equal(prod.match(/&snap\.token/g)?.length, 2, "refusals and the success share one snapshot token");
  const reuse = prod.indexOf('"update with a used confirmation"');
  assert.ok(prod.slice(reuse, reuse + 300).includes("&fresh.token"), "reuse sends a fresh token, so it cannot be a conflict");
  assert.match(prod, /for key in \[&bystander, &s, &h, &st, &z, &l, &pc, &pu\]/, "both production keys are cleaned up");

  const helper = it.slice(it.indexOf("fn native_refused<T>("), it.indexOf("fn native_prod_create("));
  assert.match(helper, /ConfirmationRequired \{ message \}\) => \{\s*assert!\(message\.contains\(why\)/);
  assert.match(helper, /Ok\(_\) => panic!/);
  const native = it.slice(it.indexOf("fn native_update("), it.indexOf("\n}\n", start));
  assert.doesNotMatch(native, /println!|eprintln!|dbg!/);
  for (const m of native.matchAll(/"[^"\n]*\{([a-z_]*)[^}]*\}[^"\n]*"/g)) assert.ok(!/nonce|confirm/.test(m[1]), `a message formats a confirmation: ${m[0]}`);
});

test("L2 N4W text: production confirmation is no longer waived; no desktop witness; cleanup on success and on failure", () => {
  const N4W = getItem("N4W");
  const step = N4W.steps.find((s) => s.id === "redis-types");
  assert.ok(!N4W.limitations.some((l) => l.includes("生产确认") && l.includes("b1/b3/b4") && !l.includes("native_redis_types")), "no waiver for production confirmation");
  assert.ok(N4W.limitations.some((l) => l.includes("ACL") && l.includes("b1/b3/b4")));
  assert.match(step.title, /生产确认/);
  for (const needle of ["ConfirmationRequired", "一次性确认", "已用确认", "update 请求由 api.redisUpdate 的 IPC JSON 完整反序列化", "create 只有 value", "顶层参数直接构造", "不改连接目标"]) {
    assert.ok(step.expected.includes(needle), needle);
  }
  assert.match(step.cleanup, /正常结束时测试显式 DEL/);
  assert.match(step.cleanup, /失败或中断时.*随本轮 Redis 容器删除回收/);
  assert.match(N4W.section8, /N4W 无桌面，编辑弹窗、草稿、确认框与 Recreate 按钮无真实 UI 写入见证，需另立项授权/);
  assert.ok(N4W.limitations.some((l) => l.startsWith("N4W 无桌面") && l.includes("create 仅 value 经 serde")));
  assert.equal(N4W.needs.desktop, false);
  assert.deepEqual(N4W.touches.windows, []);
});
