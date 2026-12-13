// DBDock uses the REST /raw endpoint. Back it with disposable workerd D1
// bindings on loopback, including the deterministic catalog/validation test.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";

const { Miniflare } = await import("miniflare").catch(error => {
  if (error.code === "ERR_MODULE_NOT_FOUND") {
    console.error("Install the D1 fixture first: pnpm --dir tests/d1 install --frozen-lockfile --ignore-scripts");
  }
  throw error;
});

const mode = process.argv[2] ?? "books";
const tests = {
  mock: "ai::grounded::scenarios::local_ollama_d1_mock_users",
  chat: "ai::grounded::chat::tests::local_ollama_d1_chat",
  books: "ai::grounded::scenarios::local_ollama_d1_book_counts",
  catalog: "ai::grounded::tests::d1_uses_catalog_names_and_rejects_missing_fields_without_running_drafts",
};
assert.ok(Object.hasOwn(tests, mode) && process.argv.length <= 3, "Usage: pnpm test:ai:d1 [books|chat|catalog|mock]");
const host = "127.0.0.1";
const others = [
  "Account", "AnalyticsDaily", "Chapter", "ChapterBody", "Entitlement",
  "Order", "Session", "User", "VerificationToken", "d1_migrations",
];
const seeds = mode !== "books"
  ? { grounded: { books: 1, counts: 0 } }
  : {
      grounded: { books: 1, counts: 1 },
      library: { books: 7, counts: 3 },
      missing: { books: 0, counts: 0 },
    };

async function seed(db, name, books) {
  if (mode === "mock") {
    await db.exec(`CREATE TABLE team (id INTEGER PRIMARY KEY);
CREATE TABLE "user" (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, teamId INTEGER REFERENCES team(id));
CREATE TABLE "session" (id TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES "user"(id));
CREATE TABLE account (id TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES "user"(id));
CREATE TABLE oauthClient (id TEXT PRIMARY KEY, userId TEXT REFERENCES "user"(id));
CREATE TABLE oauthAccessToken (id TEXT PRIMARY KEY, sessionId TEXT REFERENCES "session"(id), userId TEXT REFERENCES "user"(id));`);
    return;
  }
  if (mode === "chat" || name !== "grounded") {
    for (const table of others) {
      await db.prepare(`CREATE TABLE "${table}" (id INTEGER PRIMARY KEY)`).run();
      await db.prepare(`INSERT INTO "${table}" VALUES (11), (21)`).run();
    }
  }
  if (books) {
    await db.prepare('CREATE TABLE "Book" (displayTitle TEXT)').run();
    for (let i = 0; i < books; i++) {
      await db.prepare('INSERT INTO "Book" VALUES (?)').bind(i === 0 ? "private row" : "title " + i).run();
    }
  }
}

async function snapshot(db) {
  // Only compare the seeded application tables. D1 owns its internal metadata.
  const names = await db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*' ORDER BY name",
  ).raw();
  const rows = {};
  for (const [name] of names) {
    rows[name] = await db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).raw();
  }
  return rows;
}

const mf = new Miniflare({
  host, port: 0, modules: true, d1Databases: mode === "mock" ? ["grounded", "scratch"] : Object.keys(seeds), d1Persist: false,
  script: 'export default { fetch() { return new Response(null, { status: 404 }) } }',
});
const fixtures = new Map();
const allowed = mode === "mock"
  ? /^(SELECT [^;]* FROM sqlite_master\b|PRAGMA (table_info|foreign_key_list)\(|EXPLAIN QUERY PLAN )/i
  : mode === "chat"
  ? /^(SELECT [^;]* FROM sqlite_master\b|PRAGMA (table_info|foreign_key_list|index_list|index_info)\()/i
  : /^\s*(SELECT|PRAGMA table_info|EXPLAIN QUERY PLAN)\b/i;
const server = createServer(async (req, res) => {
  const fixture = fixtures.get(req.url);
  if (!fixture || req.method !== "POST") return res.writeHead(404).end();
  res.setHeader("Content-Type", "application/json");
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { sql, params = [] } = JSON.parse(body);
    fixture.calls.push(sql);
    if (!allowed.test(sql)) throw new Error("Unexpected SQL in a read-only test");
    const [columns = [], ...rows] = await fixture.db.prepare(sql).bind(...params).raw({ columnNames: true });
    res.end(JSON.stringify({ success: true, result: [{ results: { columns, rows } }] }));
  } catch (error) {
    res.end(JSON.stringify({ success: false, errors: [{ message: String(error) }] }));
  }
});

try {
  for (const [name, { books }] of Object.entries(seeds)) {
    const db = await mf.getD1Database(name);
    await seed(db, name, books);
    fixtures.set(`/accounts/dbdock-local-fixture/d1/database/${name}/raw`, {
      name, db, before: await snapshot(db), calls: [],
    });
  }
  server.listen(0, host);
  await once(server, "listening");
  const child = spawn("cargo", [
    "test", "--manifest-path", "src-tauri/Cargo.toml", "--locked", "--lib",
    "--", "--exact", tests[mode], "--ignored", "--nocapture",
  ], {
    cwd: new URL("../../", import.meta.url), stdio: "inherit",
    env: {
      ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost",
      DBDOCK_IT_D1_PORT: String(server.address().port),
      DBDOCK_TEST_OLLAMA_MODEL: process.env.DBDOCK_TEST_OLLAMA_MODEL || "qwen3.5:9b",
    },
  });
  const [code] = await once(child, "exit");
  for (const { name, db, before, calls } of fixtures.values()) {
    assert.deepEqual(await snapshot(db), before, name + " data changed");
    assert.ok(calls.every(sql => allowed.test(sql)), `Unexpected write in ${name}`);
    console.log(`${name} · ${calls.length} REST requests · data unchanged`);
  }
  assert.equal(code, 0, tests[mode]);
  // Cargo also exits successfully when a filter matches zero tests.
  for (const { name, calls } of fixtures.values()) {
    assert.ok(calls.some(sql => sql.includes("sqlite_master")), "No catalog lookup in " + name);
    // Only the test may execute the validated count. Drafting must stop at EXPLAIN.
    const counts = calls.filter(sql => /^\s*SELECT\s+COUNT\s*\(/i.test(sql));
    assert.equal(counts.length, seeds[name].counts, `Unexpected count executions in ${name}`);
    if (mode === "mock") {
      assert.ok(calls.some(sql => /^PRAGMA foreign_key_list/i.test(sql)), "Missing foreign-key lookup");
      const plan = calls.findLast(sql => /^EXPLAIN QUERY PLAN /i.test(sql));
      assert.match(plan, /^EXPLAIN QUERY PLAN INSERT INTO ["\x60]user["\x60]/i);
      // Only this test executes the compiled draft, in a separate empty binding.
      const scratch = await mf.getD1Database("scratch");
      await seed(scratch);
      await scratch.prepare(plan.slice("EXPLAIN QUERY PLAN ".length)).run();
      const rows = await snapshot(scratch);
      assert.equal(rows.user.length, 5);
      assert.ok(rows.user.every(row => row[6] === null));
      assert.ok(Object.entries(rows).every(([name, data]) => name === "user" || !data.length));
      console.log("scratch · 5 mock users · no related rows");
    } else if (mode === "chat") {
      assert.ok(calls.filter(sql => /^PRAGMA table_info/i.test(sql)).length >= 2, "Missing fresh chat metadata");
    } else if (name === "missing") {
      assert.ok(calls.every(sql => sql.includes("sqlite_master")), "Unexpected draft on a missing table");
    } else {
      const plans = calls.filter(sql => /^EXPLAIN QUERY PLAN/i.test(sql));
      assert.ok(plans.length >= Math.max(1, counts.length), `Missing D1 validation in ${name}`);
    }
  }
} finally {
  server.close();
  await mf.dispose();
}
