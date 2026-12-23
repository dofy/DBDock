// Executes one authorized item. Every system call goes through the injected `sys`.
import { isDeepStrictEqual } from "node:util";
import {
  APP_STATE_PATHS, BUNDLE_ID, IMAGES, KEYRING_SERVICE, RUN_MARKER, TEST_ACCOUNT_MARKER, TEST_ACCOUNT_PREFIX, VAULT_ACCOUNT,
} from "./items.mjs";
import {
  GRANT_ENV, ambientRefusals, checkAuthorization, confirmPhrase, desktopRefusals, digest, dockerRefusals,
} from "./guard.mjs";
import { imageFor } from "./plan.mjs";
import { cargoPassed, createReport, renderSummary, verdict } from "./report.mjs";
import { createRedactor } from "./redact.mjs";
import { OWNER_LABEL, RUN_LABEL, createLedger, installInterruptHandlers } from "./resources.mjs";
import { expectedOutputs, sqliteSeedStatements, syntheticConnections, syntheticVault } from "./fixtures.mjs";

const SSH_TARGET = "native-redis";

export async function runItem({ item, authorizationPath, sys, repoRoot }) {
  const say = (line) => sys.out(line);
  const refuse = (problems) => {
    say(`Refused ${item.id}; nothing was started:`);
    for (const p of problems) say(`  - ${p}`);
    return { status: "refused", problems };
  };

  const ambient = ambientRefusals({ env: sys.env, isTTY: sys.isTTY, platform: sys.platform });
  if (ambient.length) return refuse(ambient);
  if (!authorizationPath) return refuse(["--authorization <file> is required"]);
  let record;
  try {
    record = JSON.parse(await sys.fs.readFile(authorizationPath));
  } catch (error) {
    return refuse([`cannot read the authorization file: ${error.message}`]);
  }
  const consumed = await consumedDigests(sys, `${repoRoot}/native/${item.id}`);
  const auth = checkAuthorization(record, { item, now: sys.now(), envGrant: sys.env[GRANT_ENV], consumed });
  if (!auth.ok) return refuse(auth.problems);
  const phrase = confirmPhrase(item.id, record.token);
  const typed = await sys.prompt(`Owner-authorized ${item.id} (${item.title}). Type "${phrase}" to start: `);
  if (typed.trim() !== phrase) return refuse(["confirmation phrase did not match"]);

  const scope = record.scope;
  const home = sys.env.HOME;
  const probe = {};
  const isolation = [];
  if (item.needs.desktop) {
    Object.assign(probe, await probeDesktop(sys, scope, home));
    isolation.push(...desktopRefusals(probe, scope));
  }
  if (item.needs.docker) {
    const images = [...new Set(item.steps.filter((s) => s.action.type === "container").map((s) => imageFor(s.action.spec)))];
    Object.assign(probe, await probeDocker(sys, images));
    isolation.push(...dockerRefusals(probe, images));
  }
  if (isolation.length) return refuse([...isolation, "需独立测试环境：按 §8 与 plan 中的前置条件准备后，向机主重新申请授权"]);

  const runId = `${new Date(sys.now()).toISOString().replace(/[-:]/g, "").replace(/\..+/, "")}-${sys.random(3)}`;
  const nonce = sys.random(8);
  const challenge = `k${sys.random(3)}`;
  const runDir = `${repoRoot}/native/${item.id}/${runId}`;
  const work = `${runDir}/work`;
  const secrets = { db: sys.random(12), ssh: sys.random(12), n3: `n3-${sys.random(8)}` };
  const user = sys.userInfo().username;
  const redact = createRedactor({
    secrets: [record.token, ...Object.values(secrets)],
    home,
    user: user.startsWith(TEST_ACCOUNT_PREFIX) ? "" : user,
  });
  const report = createReport({ item, runId, redact });
  const log = (line) => {
    report.log(line);
    say(redact(line));
  };

  if (await sys.fs.exists(runDir)) return refuse([`run directory ${runDir} already exists`]);
  await sys.fs.mkdir(`${work}`, { recursive: true, mode: 0o700 });
  await sys.fs.writeFile(`${runDir}/${RUN_MARKER}`, `item=${item.id}\ngrant=${auth.tokenDigest}\nrun=${runId}\n`);
  await sys.fs.writeFile(`${runDir}/authorization.json`, JSON.stringify({ ...record, token: undefined, tokenDigest: auth.tokenDigest, runId }, null, 2));

  const ledger = createLedger({ sys, runId, nonce, runDir, home, log });
  ledger.add({ kind: "dir", path: work });
  const ctx = {
    item, sys, scope, home, runId, nonce, challenge, runDir, work, secrets, log, report, ledger, repoRoot, probe,
    grant: `${item.id}:${auth.tokenDigest}`,
    expected: expectedOutputs(challenge),
    ports: {},
    containers: {},
  };
  const startedAt = new Date(sys.now()).toISOString();
  const finish = async (cleanup) => {
    const clean = cleanup.every((c) => c.status === "removed" || c.status === "absent");
    report.record("cleanup", clean ? "passed" : "failed", cleanup.map((c) => `${c.kind} ${c.name}: ${c.status}`));
    const v = verdict(item, report.results);
    const summary = renderSummary({ item, runId, results: report.results, verdict: v, startedAt, finishedAt: new Date(sys.now()).toISOString(), cleanup });
    const steps = [...report.results].map(([step, r]) => JSON.stringify({ step, ...r })).join("\n");
    await sys.fs.writeFile(`${runDir}/steps.jsonl`, `${steps}\n`);
    await sys.fs.writeFile(`${runDir}/log.txt`, `${report.lines.join("\n")}\n`);
    await sys.fs.writeFile(`${runDir}/summary.md`, summary);
    say(`${item.id}: ${v}. Report: native/${item.id}/${runId}/summary.md`);
    return v;
  };
  const uninstall = installInterruptHandlers({
    proc: sys.proc,
    ledger,
    onCleaned: async (cleanup, reason) => {
      log(`interrupted: ${reason?.message ?? reason ?? "signal"}`);
      await finish(cleanup);
    },
  });

  let aborted = false;
  try {
    for (const step of item.steps) {
      if (aborted) {
        report.record(step.id, "not-run", ["an earlier setup step failed"]);
        continue;
      }
      log(`== [${step.id}] ${step.title}`);
      let result;
      try {
        result = await HANDLERS[step.action.type](ctx, step.action, step);
      } catch (error) {
        result = { status: "failed", evidence: [`error: ${error.message}`] };
      }
      report.record(step.id, result.status, result.evidence ?? []);
      log(`   -> ${result.status}${result.evidence?.length ? `: ${result.evidence.join("; ")}` : ""}`);
      if (result.status !== "passed" && step.phase === "setup") aborted = true;
    }
  } finally {
    uninstall();
  }
  const v = await finish(await ledger.cleanup());
  return { status: v, runId, runDir };
}

async function consumedDigests(sys, itemDir) {
  const runs = await sys.fs.readdir(itemDir).catch(() => []);
  const out = [];
  for (const run of runs) {
    const text = await sys.fs.readFile(`${itemDir}/${run}/authorization.json`).catch(() => null);
    try {
      if (text) out.push(JSON.parse(text).tokenDigest);
    } catch {
      // An unreadable record cannot prove a token is unused; the digest check still covers the rest.
    }
  }
  return out;
}

const unquote = (line) => line.trim().replace(/^"|"$/g, "");

async function probeDesktop(sys, scope, home) {
  const x = (cmd, args) => sys.exec(cmd, args);
  const plist = `${scope.app}/Contents/Info.plist`;
  const read = async (key) => {
    const r = await x("plutil", ["-extract", key, "raw", "-o", "-", plist]);
    return r.code === 0 ? r.stdout.trim() : "";
  };
  const executableName = await read("CFBundleExecutable");
  const appExecutable = executableName && (await sys.fs.exists(`${scope.app}/Contents/MacOS/${executableName}`))
    ? `${scope.app}/Contents/MacOS/${executableName}` : "";
  const uid = String(sys.userInfo().uid);
  const running = executableName ? await x("pgrep", ["-u", uid, "-x", executableName]) : { stdout: "" };
  const existingState = [];
  for (const rel of APP_STATE_PATHS) if (await sys.fs.exists(`${home}/${rel}`)) existingState.push(rel);
  const item = await x("security", ["find-generic-password", "-s", KEYRING_SERVICE, "-a", VAULT_ACCOUNT, scope.testKeychain]);
  return {
    username: sys.userInfo().username,
    home,
    accountMarker: (await sys.fs.readFile(`${home}/${TEST_ACCOUNT_MARKER}`).catch(() => "")).trim(),
    defaultKeychain: unquote((await x("security", ["default-keychain", "-d", "user"])).stdout),
    searchList: (await x("security", ["list-keychains", "-d", "user"])).stdout.split("\n").map(unquote).filter(Boolean),
    appBundleId: await read("CFBundleIdentifier"),
    appLocalMarker: Boolean(await read("DBDockLocalSigningIdentity")),
    appExecutable,
    runningAppPids: running.stdout.split("\n").filter(Boolean),
    existingState,
    existingKeychainItem: item.code === 0,
  };
}

async function probeDocker(sys, images) {
  const env = dockerEnv(sys.env);
  const context = await sys.exec("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { env });
  const present = {};
  for (const image of images) present[image] = (await sys.exec("docker", ["image", "inspect", image], { env })).code === 0;
  const leftovers = await sys.exec("docker", ["ps", "-a", "--filter", `label=${RUN_LABEL}`, "--format", "{{.Names}}"], { env });
  return {
    dockerHostEnv: sys.env.DOCKER_HOST ?? "",
    contextEndpoint: context.code === 0 ? context.stdout.trim() : "",
    images: present,
    leftovers: leftovers.stdout.split("\n").filter(Boolean),
  };
}

function dockerEnv(env) {
  const out = { PATH: env.PATH, HOME: env.HOME };
  for (const key of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"]) if (env[key]) out[key] = env[key];
  return out;
}

function toolEnv(ctx, extra = {}) {
  return { PATH: ctx.sys.env.PATH, HOME: ctx.home, USER: ctx.sys.userInfo().username, LANG: "en_US.UTF-8", ...extra };
}

const docker = (ctx, args, opts = {}) => ctx.sys.exec("docker", args, { env: { ...dockerEnv(ctx.sys.env), ...opts.env }, timeoutMs: opts.timeoutMs });
const ok = (...evidence) => ({ status: "passed", evidence });
const fail = (...evidence) => ({ status: "failed", evidence });

async function poll(fn, { timeoutMs, intervalMs = 1000, sys }) {
  const deadline = sys.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (sys.now() >= deadline) return null;
    await sys.sleep(intervalMs);
  }
}

function containerSpec(ctx, spec) {
  const base = `dbdock-native-${ctx.runId}`.toLowerCase();
  const redisCmd = ["redis-server", "--save", "", "--appendonly", "no"];
  const specs = {
    pg: {
      image: IMAGES.pg, port: 5432, tmpfs: "/var/lib/postgresql/data", env: { POSTGRES_PASSWORD: ctx.secrets.db }, cmd: [],
      ready: (name) => docker(ctx, ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).then((r) => r.code === 0),
    },
    mysql: {
      image: IMAGES.mysql, port: 3306, tmpfs: "/var/lib/mysql",
      env: { MYSQL_ROOT_PASSWORD: ctx.secrets.db, MYSQL_DATABASE: "dbdock_test" }, cmd: [],
      // The init phase runs without networking, so a TCP query proves the final server is up.
      ready: (name) => docker(ctx, ["exec", "-e", "MYSQL_PWD", name, "mysql", "-h127.0.0.1", "-uroot", "-e", "SELECT 1", "dbdock_test"], { env: { MYSQL_PWD: ctx.secrets.db } }).then((r) => r.code === 0),
    },
    mongo: {
      image: IMAGES.mongo, port: 27017, tmpfs: "/data/db", env: {}, cmd: [],
      ready: (name) => docker(ctx, ["exec", name, "mongosh", "--quiet", "--eval", "db.runCommand({ping:1}).ok"]).then((r) => r.stdout.trim() === "1"),
    },
    redis: {
      image: IMAGES.redis, port: 6379, env: {}, cmd: [...redisCmd, "--list-max-listpack-size", "1"],
      ready: (name) => docker(ctx, ["exec", name, "redis-cli", "ping"]).then((r) => r.stdout.trim() === "PONG"),
    },
    "redis-private": {
      image: IMAGES.redis, port: 6379, env: {}, cmd: redisCmd, network: true, alias: SSH_TARGET, publish: false,
      ready: (name) => docker(ctx, ["exec", name, "redis-cli", "ping"]).then((r) => r.stdout.trim() === "PONG"),
    },
    sshd: {
      image: IMAGES.sshd, port: 22, env: { TUNNEL_PASSWORD: ctx.secrets.ssh, TUNNEL_PUBLIC_KEY: ctx.sshPublicKey ?? "" }, cmd: [], joinNetwork: true,
      ready: async (name) => {
        const key = await docker(ctx, ["exec", name, "test", "-s", "/etc/ssh/ssh_host_ed25519_key.pub"]);
        if (key.code !== 0 || !ctx.ports.sshd) return false;
        return (await ctx.sys.readBanner(ctx.ports.sshd, 2000)).startsWith("SSH-2.0-");
      },
    },
  };
  return { name: `${base}-${spec}`, publish: true, ...specs[spec] };
}

const HANDLERS = {
  async "build-tests"(ctx) {
    const r = await ctx.sys.exec("cargo", ["test", "--locked", "--offline", "--manifest-path", `${ctx.repoRoot}/src-tauri/Cargo.toml`, "--lib", "--no-run"], {
      env: cargoEnv(ctx, {}), timeoutMs: 30 * 60 * 1000,
    });
    ctx.log(r.stderr.split("\n").slice(-5).join("\n"));
    return r.code === 0 ? ok("test binary built") : fail(`cargo exited ${r.code}`);
  },

  async "work-dir"(ctx, { name }) {
    const path = `${ctx.work}/${name}`;
    if (await ctx.sys.fs.exists(path)) return fail(`${name} already exists`);
    await ctx.sys.fs.mkdir(path, { recursive: true, mode: 0o700 });
    const entries = await ctx.sys.fs.readdir(path);
    return entries.length === 0 ? ok(`<work>/${name} created empty`) : fail(`<work>/${name} is not empty`);
  },

  async container(ctx, { spec }) {
    const s = containerSpec(ctx, spec);
    if (s.network && !ctx.network) return fail("the run network does not exist");
    ctx.ledger.add({ kind: "container", name: s.name });
    const args = ["run", "-d", "--pull=never", "--name", s.name, "--label", `${RUN_LABEL}=${ctx.runId}`, "--label", `${OWNER_LABEL}=${ctx.nonce}`];
    if (s.publish) args.push("-p", `127.0.0.1::${s.port}`);
    if (s.network) args.push("--network", ctx.network, "--network-alias", s.alias);
    if (s.tmpfs) args.push("--tmpfs", s.tmpfs);
    // Values stay in the CLI environment so they never appear in process arguments.
    for (const key of Object.keys(s.env)) args.push("-e", key);
    args.push(s.image, ...s.cmd);
    const run = await docker(ctx, args, { env: s.env, timeoutMs: 120000 });
    if (run.code !== 0) return fail(`docker run exited ${run.code}`, run.stderr.trim().split("\n").pop() ?? "");
    const labels = await docker(ctx, ["inspect", "-f", `{{index .Config.Labels "${OWNER_LABEL}"}}`, s.name]);
    if (labels.stdout.trim() !== ctx.nonce) return fail("owner label mismatch after start");
    const bindings = (await docker(ctx, ["port", s.name])).stdout.split("\n").filter(Boolean);
    if (s.publish) {
      const mine = bindings.filter((b) => b.startsWith(`${s.port}/tcp`));
      const hosts = mine.map((b) => b.split("->")[1]?.trim() ?? "");
      if (!hosts.length || hosts.some((h) => !h.startsWith("127.0.0.1:"))) return fail(`port bindings are not loopback-only: ${bindings.join(", ")}`);
      ctx.ports[spec] = Number(hosts[0].split(":")[1]);
    } else if (bindings.length) {
      return fail(`a private container published ports: ${bindings.join(", ")}`);
    }
    if (s.joinNetwork) {
      const join = await docker(ctx, ["network", "connect", ctx.network, s.name]);
      if (join.code !== 0) return fail("could not attach to the run network");
    }
    ctx.containers[spec] = s.name;
    const ready = await poll(() => s.ready(s.name), { timeoutMs: 120000, sys: ctx.sys });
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

  async "ssh-keygen"(ctx) {
    const dir = `${ctx.work}/ssh`;
    await ctx.sys.fs.mkdir(dir, { recursive: true, mode: 0o700 });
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
    if (pinned[0] !== "ssh-ed25519" || other[0] !== "ssh-ed25519") return fail("unexpected host key format");
    const entry = (key) => `[127.0.0.1]:${ctx.ports.sshd} ${key.join(" ")}\n`;
    await ctx.sys.fs.writeFile(`${ctx.work}/ssh/known_hosts_pinned`, entry(pinned));
    await ctx.sys.fs.writeFile(`${ctx.work}/ssh/known_hosts_mismatch`, entry(other));
    await ctx.sys.fs.writeFile(`${ctx.work}/ssh/known_hosts_empty`, "");
    return ok("pinned, mismatched and empty known_hosts written");
  },

  async cargo(ctx, { test, env }) {
    const extra = {};
    for (const key of env) Object.assign(extra, cargoVars(ctx, key));
    const r = await ctx.sys.exec("cargo", [
      "test", "--locked", "--offline", "--manifest-path", `${ctx.repoRoot}/src-tauri/Cargo.toml`, "--lib", test,
      "--", "--ignored", "--exact", "--nocapture", "--test-threads=1",
    ], { env: cargoEnv(ctx, extra), timeoutMs: 20 * 60 * 1000 });
    const output = `${r.stdout}\n${r.stderr}`;
    ctx.log(output.split("\n").filter((l) => /^test |test result|panicked|assert/.test(l)).join("\n"));
    const summary = output.split("\n").find((l) => l.startsWith("test result:")) ?? "no test result line";
    return r.code === 0 && cargoPassed(output, test) ? ok(summary) : fail(`exit ${r.code}`, summary);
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
    await ctx.sys.fs.mkdir(dir, { recursive: true, mode: 0o700 });
    ctx.sqliteFile = `${dir}/native.sqlite`;
    const count = await ctx.sys.sqliteSeed(ctx.sqliteFile, sqliteSeedStatements());
    return count === 1200 ? ok("native_items has 1200 rows") : fail(`unexpected row count ${count}`);
  },

  async "app-data"(ctx, { connections }) {
    const dir = `${ctx.home}/${APP_STATE_PATHS[0]}`;
    for (const rel of APP_STATE_PATHS) {
      if (await ctx.sys.fs.exists(`${ctx.home}/${rel}`)) return fail(`app state appeared before launch: ~/${rel}`);
      ctx.ledger.add({ kind: "app-state", path: `${ctx.home}/${rel}` });
    }
    const all = syntheticConnections({
      runId: ctx.runId, nonce: ctx.challenge, sqliteFile: ctx.sqliteFile ?? "", listenerPort: ctx.listener?.port ?? 0, redisPort: ctx.ports.redis ?? 0,
    });
    const list = connections.map((key) => all[key]);
    if (list.some((c) => (c.kind === "postgres" || c.kind === "redis") && !c.port)) return fail("a synthetic endpoint is missing");
    ctx.connections = list;
    await ctx.sys.fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await ctx.sys.fs.writeFile(`${dir}/connections.json`, JSON.stringify(list, null, 2));
    await ctx.sys.fs.writeFile(`${dir}/${RUN_MARKER}`, `run=${ctx.runId}\n`);
    const back = JSON.parse(await ctx.sys.fs.readFile(`${dir}/connections.json`));
    return isDeepStrictEqual(back, list) ? ok(`${list.length} synthetic connection(s)`) : fail("connections.json did not read back");
  },

  async "launch-app"(ctx, { expectWindows = 1 } = {}) {
    const exe = ctx.probe.appExecutable;
    const pid = await ctx.sys.spawnApp(exe, { env: toolEnv(ctx, { TMPDIR: `${ctx.work}/` }), logPath: `${ctx.work}/app.log` });
    ctx.ledger.add({ kind: "process", pid, exe });
    ctx.appPid = pid;
    const seen = await poll(async () => {
      const w = await windows(ctx);
      return w && w.windows === expectWindows ? w : null;
    }, { timeoutMs: 20000, sys: ctx.sys });
    if (!seen) return fail(`expected ${expectWindows} window(s) for pid ${pid}`);
    // A second sample guards against windows restored late.
    await ctx.sys.sleep(2000);
    const again = await windows(ctx);
    return again?.windows === expectWindows ? ok(`pid ${pid}`, `windows=${again.windows}`) : fail(`windows changed to ${again?.windows}`);
  },

  async "clipboard-set"(ctx, { value }) {
    return setClipboard(ctx, ctx.expected.clipboard[value]);
  },

  async "pg-listener"(ctx) {
    const listener = await ctx.sys.fakePostgres();
    ctx.ledger.add({ kind: "listener", name: `127.0.0.1:${listener.port}`, close: listener.close });
    ctx.listener = listener;
    return listener.stats().accepts === 0 ? ok(`127.0.0.1:${listener.port}`) : fail("listener saw an unexpected connection");
  },

  async "keychain-seed"(ctx) {
    const connectionId = `native-pg-${ctx.runId}`;
    ctx.vault = syntheticVault(connectionId, ctx.secrets.n3);
    ctx.keychainLabel = `DBDock native ${ctx.runId}`;
    const kc = ctx.scope.testKeychain;
    ctx.ledger.add({ kind: "keychain-item", keychain: kc, service: KEYRING_SERVICE, account: VAULT_ACCOUNT, label: ctx.keychainLabel });
    const add = await ctx.sys.exec("security", [
      "add-generic-password", "-s", KEYRING_SERVICE, "-a", VAULT_ACCOUNT, "-l", ctx.keychainLabel, "-T", "/usr/bin/security", "-w", ctx.vault, kc,
    ], { env: toolEnv(ctx) });
    if (add.code !== 0) return fail(`security add-generic-password exited ${add.code}`);
    const find = await ctx.sys.exec("security", ["find-generic-password", "-s", KEYRING_SERVICE, "-a", VAULT_ACCOUNT, "-l", ctx.keychainLabel, kc], { env: toolEnv(ctx) });
    return find.code === 0 ? ok("synthetic vault item in the test keychain") : fail("item not found after add");
  },

  async "keychain-check"(ctx) {
    const kc = ctx.scope.testKeychain;
    const read = await ctx.sys.exec("security", ["find-generic-password", "-w", "-s", KEYRING_SERVICE, "-a", VAULT_ACCOUNT, "-l", ctx.keychainLabel, kc], { env: toolEnv(ctx) });
    const same = read.code === 0 && read.stdout.trim() === ctx.vault;
    const def = unquote((await ctx.sys.exec("security", ["default-keychain", "-d", "user"], { env: toolEnv(ctx) })).stdout);
    if (!same) return fail("the test keychain item changed or is missing");
    if (def !== kc) return fail("the default keychain changed during the run");
    return ok("item unchanged", "default keychain unchanged");
  },

  async "redis-seed"(ctx) {
    const key = `native:vo:${ctx.challenge}`;
    const set = await docker(ctx, ["exec", ctx.containers.redis, "redis-cli", "SET", key, `synthetic value ${ctx.challenge}`, "PX", "3600000"]);
    const ttl = await docker(ctx, ["exec", ctx.containers.redis, "redis-cli", "PTTL", key]);
    return set.stdout.trim() === "OK" && Number(ttl.stdout.trim()) > 0 ? ok(`${key} with TTL`) : fail("redis seed failed");
  },

  async manual(ctx, action, step) {
    const { sys } = ctx;
    for (const before of action.before ?? []) {
      const r = await HANDLERS[before.type](ctx, before);
      if (r.status !== "passed") return r;
    }
    const evidence = [];
    const phases = [[action.instructions, action.checks]];
    if (action.after) phases.push([action.after, action.afterChecks ?? []]);
    for (const [instructions, checks] of phases) {
      let attempt = 0;
      for (;;) {
        attempt++;
        sys.out("");
        sys.out(`  ${step.id} — ${step.title}`);
        instructions.forEach((line, i) => sys.out(`    ${i + 1}. ${line}`));
        if (action.show === "files-dir") sys.out(`    目录: ${ctx.work}/files`);
        if (action.show === "redis-key") sys.out(`    键: native:vo:${ctx.challenge}`);
        const answer = (await sys.prompt("  完成后按 Enter；输入 s 标记未执行，f 标记失败: ")).trim().toLowerCase();
        if (answer === "s") return { status: "not-run", evidence: [...evidence, "operator did not perform the step"] };
        if (answer === "f") return fail(...evidence, "operator reported failure");
        const results = [];
        for (const check of checks) results.push(await CHECKS[check.type](ctx, check));
        const shot = await screenshot(ctx, `${step.id}-${attempt}`);
        if (shot) results.push({ pass: true, note: shot });
        evidence.push(...results.map((r) => `${r.pass ? "ok" : "NOT OK"} ${r.note}`));
        if (results.every((r) => r.pass)) break;
        if (attempt >= 3) return fail(...evidence);
        const retry = (await sys.prompt("  核验未通过。输入 r 重试，其他键判失败: ")).trim().toLowerCase();
        if (retry !== "r") return fail(...evidence);
      }
    }
    return ok(...evidence);
  },
};

function cargoVars(ctx, key) {
  const { ports, secrets, work } = ctx;
  const pgUrl = `postgres://postgres:${secrets.db}@127.0.0.1:${ports.pg}/postgres`;
  const myUrl = `mysql://root:${secrets.db}@127.0.0.1:${ports.mysql}/dbdock_test`;
  const [name, mode] = key.split(":");
  const vars = {
    "pg-url": { DBDOCK_TEST_POSTGRES_URL: pgUrl },
    "my-url": { DBDOCK_TEST_MYSQL_URL: myUrl },
    "pg-port": { DBDOCK_NATIVE_PG_PORT: String(ports.pg) },
    "my-port": { DBDOCK_NATIVE_MY_PORT: String(ports.mysql) },
    "db-password": { DBDOCK_NATIVE_DB_PASSWORD: secrets.db },
    "mongo-port": { DBDOCK_IT: "1", DBDOCK_IT_MONGO_PORT: String(ports.mongo) },
    "redis-port": { DBDOCK_NATIVE_REDIS_PORT: String(ports.redis) },
    "redis-addr": { DBDOCK_TEST_REDIS_ADDR: `127.0.0.1:${ports.redis}` },
    ssh: {
      DBDOCK_IT_KEY: `${work}/ssh/id_ed25519`,
      DBDOCK_NATIVE_SSH_PORT: String(ports.sshd),
      DBDOCK_NATIVE_SSH_TARGET: SSH_TARGET,
      DBDOCK_NATIVE_SSH_PASSWORD: secrets.ssh,
    },
    "known-hosts": { DBDOCK_IT_KNOWN_HOSTS: `${work}/ssh/known_hosts_${mode}` },
    "transfer-dir": { DBDOCK_NATIVE_TRANSFER_DIR: `${work}/transfer` },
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
    DBDOCK_NATIVE_GRANT: ctx.grant,
    DBDOCK_NATIVE_RUN_DIR: ctx.runDir,
    ...extra,
  };
  if (env.RUSTUP_TOOLCHAIN) out.RUSTUP_TOOLCHAIN = env.RUSTUP_TOOLCHAIN;
  return out;
}

async function windows(ctx) {
  if (!ctx.windowsHelper) {
    const out = `${ctx.work}/bin/windows`;
    await ctx.sys.fs.mkdir(`${ctx.work}/bin`, { recursive: true });
    const build = await ctx.sys.exec("swiftc", ["-O", `${ctx.repoRoot}/scripts/native/helpers/windows.swift`, "-o", out], { env: toolEnv(ctx, { TMPDIR: `${ctx.work}/` }), timeoutMs: 300000 });
    if (build.code !== 0) throw new Error("could not build the window helper");
    ctx.windowsHelper = out;
  }
  const r = await ctx.sys.exec(ctx.windowsHelper, [String(ctx.appPid)], { env: toolEnv(ctx) });
  return r.code === 0 ? JSON.parse(r.stdout) : null;
}

async function setClipboard(ctx, text) {
  if (!ctx.clipboardTracked) {
    ctx.ledger.add({ kind: "clipboard", name: "pasteboard" });
    ctx.clipboardTracked = true;
  }
  await ctx.sys.exec("pbcopy", [], { input: text, env: toolEnv(ctx) });
  const back = await ctx.sys.exec("pbpaste", [], { env: toolEnv(ctx) });
  return back.stdout === text ? ok("clipboard set") : fail("clipboard did not read back");
}

async function screenshot(ctx, name) {
  if (ctx.scope.screenshots !== true || !ctx.appPid) return null;
  const w = await windows(ctx);
  if (!w?.ids?.length) return null;
  await ctx.sys.fs.mkdir(`${ctx.runDir}/shots`, { recursive: true });
  // -l captures only the app's own window, never the rest of the desktop.
  const r = await ctx.sys.exec("screencapture", ["-x", "-o", "-l", String(w.ids[0]), `${ctx.runDir}/shots/${name}.png`], { env: toolEnv(ctx) });
  return r.code === 0 ? `screenshot shots/${name}.png` : null;
}

function accepted(ctx, accept) {
  if (Array.isArray(accept)) return accept;
  if (accept === "nonce") return [ctx.challenge];
  if (accept === "keychain-name") {
    const base = ctx.scope.testKeychain.split("/").pop();
    return [base, base.replace(/\.keychain-db$/, "")];
  }
  return ctx.expected.attest[accept] ?? [];
}

const matches = (text, options) => options.some((o) => String(text).toLowerCase().includes(String(o).toLowerCase()));

const CHECKS = {
  async windows(ctx, { count }) {
    const w = await poll(async () => {
      const r = await windows(ctx);
      return r && r.windows === count ? r : null;
    }, { timeoutMs: 10000, sys: ctx.sys });
    return { pass: Boolean(w), note: w ? `windows=${count}` : `windows!=${count}` };
  },
  async frontmost(ctx) {
    const w = await windows(ctx);
    return { pass: w?.frontmost === true, note: `frontmost=${w?.frontmost}` };
  },
  async attest(ctx, { question, accept }) {
    const answer = (await ctx.sys.prompt(`  ${question}: `)).trim();
    return { pass: answer.length > 0 && matches(answer, accepted(ctx, accept)), note: `attested "${answer}"` };
  },
  async clipboard(ctx, { expected }) {
    const want = ctx.expected.clipboard[expected];
    const got = (await ctx.sys.exec("pbpaste", [], { env: toolEnv(ctx) })).stdout;
    return { pass: got === want, note: got === want ? `clipboard = ${expected} (${want.length} chars)` : `clipboard != ${expected} (got ${got.length} chars)` };
  },
  async files(ctx, { names }) {
    const got = (await ctx.sys.fs.readdir(`${ctx.work}/files`)).sort();
    const want = [...names].sort();
    return { pass: isDeepStrictEqual(got, want), note: `files=[${got.join(", ")}]` };
  },
  async "file-json"(ctx, { file, expected }) {
    const text = await ctx.sys.fs.readFile(`${ctx.work}/files/${file}`).catch(() => null);
    let value = null;
    try { value = text === null ? null : JSON.parse(text); } catch { value = null; }
    const pass = isDeepStrictEqual(value, ctx.expected.json[expected]);
    return { pass, note: `${file} ${pass ? "matches" : "differs from"} ${expected}` };
  },
  async "filtered-export"(ctx, { file }) {
    const text = await ctx.sys.fs.readFile(`${ctx.work}/files/${file}`).catch(() => null);
    let value = null;
    try { value = text === null ? null : JSON.parse(text); } catch { value = null; }
    const want = ctx.expected.filtered;
    const ids = (value?.rows ?? []).map((row) => row[0]).sort((a, b) => a - b);
    const pass = isDeepStrictEqual(value?.columns, want.columns) && isDeepStrictEqual(ids, want.ids);
    return { pass, note: `${file}: ${ids.length}/${want.ids.length} rows${pass ? "" : " (mismatch)"}` };
  },
  async "connections-unchanged"(ctx) {
    const text = await ctx.sys.fs.readFile(`${ctx.home}/${APP_STATE_PATHS[0]}/connections.json`).catch(() => "null");
    const pass = isDeepStrictEqual(JSON.parse(text), ctx.connections);
    return { pass, note: pass ? "connections.json unchanged" : "connections.json changed" };
  },
  async listener(ctx, { accepts, password }) {
    const s = ctx.listener.stats();
    let pass = accepts === 0 ? s.accepts === 0 : s.accepts >= 1;
    if (password) pass = pass && s.passwords.includes(ctx.secrets.n3);
    return { pass, note: `listener accepts=${s.accepts}${password ? `, password ${s.passwords.includes(ctx.secrets.n3) ? "matches" : "missing"}` : ""}` };
  },
  async exited(ctx, { withinMs }) {
    const gone = await poll(async () => !(await ctx.sys.isAlive(ctx.appPid)), { timeoutMs: withinMs, intervalMs: 250, sys: ctx.sys });
    return { pass: Boolean(gone), note: gone ? `pid ${ctx.appPid} exited` : `pid ${ctx.appPid} still running` };
  },
  async voiceover(ctx, { tokens, question }) {
    let text;
    if (ctx.scope.voiceOverCapture === true) {
      const r = await ctx.sys.exec("osascript", ["-e", 'tell application "VoiceOver" to content of last phrase'], { env: toolEnv(ctx) });
      text = r.code === 0 ? r.stdout.trim() : "";
    } else {
      text = (await ctx.sys.prompt(`  ${question}（逐字转写）: `)).trim();
    }
    const groups = tokens.map((t) => (t === "nonce" ? [ctx.challenge] : Array.isArray(t) ? t : [t]));
    const pass = text.length > 0 && groups.every((g) => matches(text, g));
    return { pass, note: `${ctx.scope.voiceOverCapture ? "captured" : "transcribed"} "${text}"` };
  },
  async "voiceover-running"(ctx) {
    const r = await ctx.sys.exec("pgrep", ["-u", String(ctx.sys.userInfo().uid), "-x", "VoiceOver"], { env: toolEnv(ctx) });
    return { pass: r.code === 0, note: r.code === 0 ? "VoiceOver running" : "VoiceOver not running" };
  },
  async "voiceover-stopped"(ctx) {
    const r = await ctx.sys.exec("pgrep", ["-u", String(ctx.sys.userInfo().uid), "-x", "VoiceOver"], { env: toolEnv(ctx) });
    return { pass: r.code !== 0, note: r.code !== 0 ? "VoiceOver stopped" : "VoiceOver still running" };
  },
};

export const _internal = { HANDLERS, CHECKS, cargoEnv, cargoVars, containerSpec, digest, BUNDLE_ID };
