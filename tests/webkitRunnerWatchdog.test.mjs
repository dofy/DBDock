import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const macOS = process.platform === "darwin";

let scratch;
let runner;
let server;
let baseUrl;
const pendingTimers = new Set();
const openResponses = new Set();

function trackResponse(res, cleanup) {
  openResponses.add(res);
  const done = () => {
    openResponses.delete(res);
    cleanup?.();
  };
  res.once("close", done);
  res.once("finish", done);
}

function schedule(fn, ms) {
  const timer = setTimeout(() => {
    pendingTimers.delete(timer);
    fn();
  }, ms);
  timer.unref?.();
  pendingTimers.add(timer);
  return timer;
}

function clearTimer(timer) {
  if (!timer) return;
  clearTimeout(timer);
  pendingTimers.delete(timer);
}

async function runFixture(path, extraArgs = [], timeout = 25_000) {
  try {
    const { stdout, stderr } = await exec(runner, [`${baseUrl}${path}`, ...extraArgs], { timeout });
    return { code: 0, killed: false, signal: null, stdout, stderr };
  } catch (err) {
    return {
      code: err.code ?? 1,
      killed: Boolean(err.killed),
      signal: err.signal ?? null,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

if (macOS) {
  before(async () => {
    scratch = await mkdtemp(join(tmpdir(), "dbdock-webkit-watchdog-"));
    runner = join(scratch, "WebKitTest");
    const source = fileURLToPath(new URL("webkit/Runner.swift", import.meta.url));
    await exec("/usr/bin/swiftc", [source, "-o", runner]);

    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/hang-load") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end('<!doctype html><html><body><script src="/hang.js"></script></body></html>');
        return;
      }
      if (url.pathname === "/hang.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        let timer = null;
        trackResponse(res, () => clearTimer(timer));
        timer = schedule(() => {
          if (!res.destroyed) res.end("/* stalled load cap */");
        }, 10_000);
        return;
      }
      if (url.pathname === "/never-posts") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>loaded</body></html>");
        return;
      }
      if (url.pathname === "/slow-load-fast-done") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end('<!doctype html><html><body><script src="/slow.js"></script></body></html>');
        return;
      }
      if (url.pathname === "/slow.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        let timer = null;
        trackResponse(res, () => clearTimer(timer));
        timer = schedule(() => {
          if (!res.destroyed) {
            res.end(
              'window.addEventListener("load", () => setTimeout(() => window.webkit.messageHandlers.result.postMessage("ok"), 50));',
            );
          }
        }, 900);
        return;
      }
      if (url.pathname === "/fast-done") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          '<!doctype html><html><body><script>window.addEventListener("load", () => window.webkit.messageHandlers.result.postMessage("ok"));</script></body></html>',
        );
        return;
      }
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    for (const timer of pendingTimers) clearTimeout(timer);
    pendingTimers.clear();
    for (const res of openResponses) {
      if (!res.destroyed) res.destroy();
    }
    openResponses.clear();
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
}

test(
  "WebKit runner reports startup/load phase timeout when fixture load exceeds startup budget",
  { skip: !macOS },
  async () => {
    const result = await runFixture("/hang-load", [
      "--startup-timeout-ms",
      "600",
      "--execution-timeout-ms",
      "3000",
    ]);
    assert.equal(result.killed, false, `Runner must self-exit, not be killed: ${result.stderr}`);
    assert.equal(result.code, 1, `Expected timeout exit code 1, got ${result.code}: ${result.stderr}`);
    assert.equal(result.stdout.trim(), "");
    assert.match(result.stderr, /Timed out during WebKit startup\/load phase/);
    assert.match(result.stderr, /limit: 600ms/);
    assert.doesNotMatch(result.stderr, /execution/i);
  },
);

test(
  "WebKit runner reports execution phase timeout when loaded fixture never posts completion",
  { skip: !macOS },
  async () => {
    const result = await runFixture("/never-posts", [
      "--startup-timeout-ms",
      "10000",
      "--execution-timeout-ms",
      "300",
    ]);
    assert.equal(result.killed, false, `Runner must self-exit, not be killed: ${result.stderr}`);
    assert.equal(result.code, 1, `Expected timeout exit code 1, got ${result.code}: ${result.stderr}`);
    assert.equal(result.stdout.trim(), "");
    assert.match(result.stderr, /Timed out during WebKit test execution phase/);
    assert.match(result.stderr, /limit: 300ms/);
    assert.doesNotMatch(result.stderr, /startup\/load/i);
  },
);

test(
  "WebKit runner gives full execution budget after slow load within startup budget",
  { skip: !macOS },
  async () => {
    const startedAt = performance.now();
    const result = await runFixture("/slow-load-fast-done", [
      "--startup-timeout-ms",
      "10000",
      "--execution-timeout-ms",
      "500",
    ]);
    const elapsedMs = performance.now() - startedAt;
    assert.equal(result.killed, false, `Runner must not be killed: ${result.stderr}`);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "ok");
    assert.doesNotMatch(result.stderr, /Timed out|WebKit fixture/);
    assert.ok(elapsedMs >= 800, `Expected slow load (> 500ms execution budget), finished in ${elapsedMs.toFixed(0)}ms`);
  },
);

test(
  "WebKit runner passes normal fast load and fast completion with default budgets",
  { skip: !macOS },
  async () => {
    const result = await runFixture("/fast-done", [], 35_000);
    assert.equal(result.killed, false, `Runner must not be killed: ${result.stderr}`);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), "ok");
    assert.doesNotMatch(result.stderr, /Timed out|WebKit fixture/);
  },
);
