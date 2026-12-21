import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { build, createLogger } from "vite";

const CHUNK_LIMIT_BYTES = 500_000; // Vite's default 500 kB chunkSizeWarningLimit

test("vite.config.ts preserves Vite default 500 kB chunkSizeWarningLimit and disables CSS code splitting", () => {
  const config = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
  assert.doesNotMatch(
    config,
    /\bchunkSizeWarningLimit\b/,
    "vite.config.ts must not raise or override chunkSizeWarningLimit",
  );
  assert.match(
    config,
    /cssCodeSplit:\s*false/,
    "vite.config.ts must set build.cssCodeSplit: false to prevent async CSS 503 unstyled retries",
  );
});

test("src/main.tsx eagerly imports styles.css, lazy-loads window roots, and only reloads on explicit cold Retry", () => {
  const main = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  assert.match(main, /import\s+["']\.\/styles\.css["']/, "src/main.tsx must eagerly import ./styles.css");
  assert.match(main, /createRetryableLazy\([^;]*import\(["']\.\/App["']\)/, "App must use createRetryableLazy in src/main.tsx");
  assert.match(
    main,
    /createRetryableLazy\([^;]*import\(["']\.\/components\/SettingsDialog["']\)/,
    "SettingsDialog must use createRetryableLazy in src/main.tsx",
  );
  assert.match(
    main,
    /createRetryableLazy\([^;]*import\(["']\.\/components\/DebugConsole["']\)/,
    "DebugConsole must use createRetryableLazy in src/main.tsx",
  );
  assert.match(main, /<LazySlot\b/, "src/main.tsx must render lazy window roots through LazySlot");
  assert.match(
    main,
    /if\s*\(!rootMounted\s*&&\s*!import\.meta\.env\.DEV\)\s*\{\s*window\.location\.reload\(\);/,
    "src/main.tsx may only call window.location.reload() on explicit user Retry when !rootMounted in production",
  );
  assert.doesNotMatch(
    main,
    /onError\s*=\s*\{[^}]*location\.reload/,
    "src/main.tsx must never auto-reload inside onError",
  );
  assert.match(
    main,
    /windowLabel === "settings"\s*\?\s*\(\)\s*=>\s*getCurrentWindow\(\)\.close\(\)\s*:\s*undefined/,
    "Only settings window has core:window:allow-close permission",
  );
  const lazy = readFileSync(new URL("../src/lazy.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(lazy, /location\.reload/, "src/lazy.tsx must never call location.reload (especially in componentDidCatch)");
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(app, /location\.reload/, "src/App.tsx must never call location.reload inside Shell");
});

test("src/App.tsx lazy-loads SettingsDialog and all workspace entry points behind isolated boundaries", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  for (const name of ["SqlWorkspace", "RedisWorkspace", "MongoWorkspace", "SettingsDialog"]) {
    assert.doesNotMatch(
      app,
      new RegExp(`^import\\s+\\{[^}]*\\b${name}\\b[^}]*\\}\\s+from`, "m"),
      `${name} must not be statically imported in src/App.tsx`,
    );
    assert.match(
      app,
      new RegExp(`createRetryableLazy\\([^;]*import\\(["']\\.\\/components\\/${name}["']\\)`),
      `${name} must use createRetryableLazy in src/App.tsx`,
    );
  }
  assert.match(app, /<LazySlot\b/, "src/App.tsx must wrap lazy workspaces and inline settings in LazySlot");
});

test("rowDetails.css and settings.css preserve invalid border, dirty precedence, and About h2 baseline", () => {
  const css = readFileSync(new URL("../src/components/rowDetails.css", import.meta.url), "utf8");
  const invalidIdx = css.indexOf('.row-field textarea[aria-invalid="true"]');
  const dirtyIdx = css.indexOf('.row-field[data-dirty="true"] textarea');
  assert.ok(invalidIdx !== -1, "Missing explicit [aria-invalid=\"true\"] border rule in rowDetails.css");
  assert.ok(dirtyIdx !== -1, "Missing [data-dirty=\"true\"] border rule in rowDetails.css");
  assert.ok(invalidIdx < dirtyIdx, "[aria-invalid=\"true\"] must precede [data-dirty=\"true\"] to preserve dirty precedence");
  assert.match(
    css.slice(invalidIdx, dirtyIdx),
    /border-color:\s*var\(--danger\)/,
    "rowDetails.css invalid rule must use var(--danger)",
  );

  const aboutBrandCss = readFileSync(new URL("../src/components/aboutBrand.css", import.meta.url), "utf8");
  assert.doesNotMatch(
    aboutBrandCss,
    /\.preference-brand\s+h2\b/,
    "aboutBrand.css must not override .modal h2 sizing in AboutDialog",
  );
  const settingsCss = readFileSync(new URL("../src/components/settings.css", import.meta.url), "utf8");
  assert.match(
    settingsCss,
    /\.preferences\s+\.preference-brand\s+h2\b/,
    "settings.css must scope .preference-brand h2 under .preferences",
  );
});

test("Vite production build emits zero warnings, all JS chunks < 500 kB, valid dynamic import graph, and single eager CSS asset", async () => {
  const warnings = [];
  const baseLogger = createLogger("silent");
  const customLogger = {
    ...baseLogger,
    warn(msg) {
      warnings.push(String(msg));
    },
    warnOnce(msg) {
      warnings.push(String(msg));
    },
  };

  const result = await build({
    logLevel: "silent",
    customLogger,
    build: { write: false },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) => item.output);

  assert.deepEqual(warnings, [], `Expected zero Vite build warnings, got:\n${warnings.join("\n")}`);

  const jsChunks = outputs.filter((item) => item.type === "chunk");
  assert.ok(jsChunks.length > 1, "Expected code-split JS chunks");

  const chunkByFile = new Map(jsChunks.map((chunk) => [chunk.fileName, chunk]));
  const chunkByName = new Map(jsChunks.map((chunk) => [chunk.name, chunk]));

  // Every JS chunk strictly below Vite's default 500 kB limit and free of DEV-only test hooks
  for (const chunk of jsChunks) {
    const bytes = Buffer.byteLength(chunk.code, "utf8");
    assert.ok(
      bytes < CHUNK_LIMIT_BYTES,
      `Chunk ${chunk.fileName} is ${(bytes / 1000).toFixed(2)} kB (>= 500 kB limit)`,
    );
    assert.ok(
      !chunk.code.includes("__dbdockLazyHook"),
      `DEV-only __dbdockLazyHook leaked into production chunk ${chunk.fileName}`,
    );
    assert.ok(
      !chunk.code.includes("__dbdockConnectTimeoutMs"),
      `DEV-only __dbdockConnectTimeoutMs leaked into production chunk ${chunk.fileName}`,
    );
  }

  const staticReachable = (startFile) => {
    const seen = new Set();
    const stack = [startFile];
    while (stack.length) {
      const current = stack.pop();
      const chunk = chunkByFile.get(current);
      if (!chunk) continue;
      for (const imp of chunk.imports) {
        if (!seen.has(imp)) {
          seen.add(imp);
          stack.push(imp);
        }
      }
    }
    return seen;
  };

  const entryChunk = jsChunks.find((chunk) => chunk.isEntry);
  assert.ok(entryChunk, "Missing entry chunk");
  assert.ok(
    Buffer.byteLength(entryChunk.code, "utf8") < 350_000,
    `Entry chunk unexpectedly large: ${entryChunk.fileName} (${(Buffer.byteLength(entryChunk.code, "utf8") / 1000).toFixed(2)} kB)`,
  );

  // Verify all 6 lazy entry chunks exist and are real dynamic entries
  const expectedLazy = ["App", "SettingsDialog", "DebugConsole", "SqlWorkspace", "RedisWorkspace", "MongoWorkspace"];
  for (const name of expectedLazy) {
    const chunk = chunkByName.get(name);
    assert.ok(chunk, `Expected split chunk "${name}"`);
    assert.equal(chunk.isDynamicEntry, true, `Chunk "${name}" must be a dynamic entry`);
  }

  // Entry chunk must NOT statically pull any window/workspace chunk, and must dynamically import all 3 windows
  const entryStatic = staticReachable(entryChunk.fileName);
  for (const name of expectedLazy) {
    const file = chunkByName.get(name).fileName;
    assert.ok(!entryStatic.has(file), `Entry chunk statically reaches lazy chunk ${name} (${file})`);
  }
  for (const winName of ["App", "SettingsDialog", "DebugConsole"]) {
    const file = chunkByName.get(winName).fileName;
    assert.ok(entryChunk.dynamicImports.includes(file), `Entry chunk missing dynamicImport for ${winName}`);
  }

  // App chunk must NOT statically pull SettingsDialog or any workspace chunk, and must dynamically import all 4
  const appChunk = chunkByName.get("App");
  const appStatic = staticReachable(appChunk.fileName);
  for (const lazyChild of ["SettingsDialog", "SqlWorkspace", "RedisWorkspace", "MongoWorkspace"]) {
    const file = chunkByName.get(lazyChild).fileName;
    assert.ok(!appStatic.has(file), `App chunk statically reaches lazy chunk ${lazyChild} (${file})`);
    assert.ok(appChunk.dynamicImports.includes(file), `App chunk missing dynamicImport for ${lazyChild}`);
  }

  // Exactly 1 eager CSS asset linked in index.html, zero split async CSS chunks
  const indexHtml = outputs.find((item) => item.type === "asset" && item.fileName === "index.html");
  assert.ok(indexHtml, "Missing emitted index.html asset");
  const cssAssets = outputs.filter((item) => item.type === "asset" && item.fileName.endsWith(".css"));
  assert.equal(
    cssAssets.length,
    1,
    `Expected exactly 1 eager CSS asset (cssCodeSplit: false), got ${cssAssets.map((a) => a.fileName).join(", ")}`,
  );
  const [entryCss] = cssAssets;
  assert.ok(
    String(indexHtml.source).includes(`/${entryCss.fileName}`),
    `index.html must eagerly link /${entryCss.fileName}`,
  );
  const cssText = String(entryCss.source);
  for (const token of [":root{", "--bg:", "--accent:", "--danger:", ".preferences"]) {
    assert.ok(cssText.includes(token), `Eager global CSS missing expected token/selector ${token}`);
  }
  assert.match(
    cssText,
    /\.row-field textarea\[aria-invalid=["']?true["']?\][^}]*border-color:\s*var\(--danger\)/,
    "Eager global CSS missing minified .row-field textarea[aria-invalid=true] danger border rule",
  );
  assert.match(
    cssText,
    /\.preferences \.preference-brand h2\{/,
    "Eager global CSS missing scoped .preferences .preference-brand h2 rule",
  );
});

function extractWaitFor(htmlRelativePath) {
  const src = readFileSync(new URL(htmlRelativePath, import.meta.url), "utf8");
  const start = src.search(/(?:async\s+)?function waitFor\(/);
  assert.ok(start !== -1, `Could not locate waitFor in ${htmlRelativePath}`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf("{", start); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > start, `Could not parse waitFor body in ${htmlRelativePath}`);
  return src.slice(start, end);
}

for (const [label, relPath] of [
  ["auxiliary.html", "./webkit/auxiliary.html"],
  ["workspaceLifecycle.html", "./webkit/workspaceLifecycle.html"],
  ["lazyEntries.html", "./webkit/lazyEntries.html"],
]) {
  test(`waitFor in ${label} rejects late truthy values after deadline and rejects exceptions thrown on 2nd read`, async () => {
    const fnSrc = extractWaitFor(relPath);
    let now = 0;
    const observers = [];
    const timers = [];
    const closedPorts = [];

    class FakeMutationObserver {
      constructor(cb) {
        this.cb = cb;
        this.disconnected = false;
        observers.push(this);
      }
      observe() {}
      disconnect() {
        this.disconnected = true;
      }
    }

    class FakeMessageChannel {
      constructor() {
        this.port1 = {
          onmessage: null,
          close: () => closedPorts.push("port1"),
        };
        this.port2 = {
          postMessage: () => {
            queueMicrotask(() => this.port1.onmessage?.({ data: 0 }));
          },
          close: () => closedPorts.push("port2"),
        };
      }
    }

    const sandbox = {
      performance: { now: () => now },
      document: { documentElement: {} },
      MutationObserver: FakeMutationObserver,
      MessageChannel: FakeMessageChannel,
      setTimeout: (fn) => {
        const id = timers.length + 1;
        timers.push({ id, fn, cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const entry = timers.find((t) => t.id === id);
        if (entry) entry.cleared = true;
      },
      Error,
      Promise,
    };

    const waitFor = vm.runInNewContext(`(${fnSrc})`, sandbox);

    // (a) Late truthy value after deadline MUST reject without calling read() again
    now = 0;
    let readsA = 0;
    const promiseA = waitFor(() => {
      readsA++;
      return readsA >= 2 ? "late-truthy" : null;
    }, "timed-out-deadline");
    assert.equal(readsA, 1);
    now = 10_000; // Past any fixture budget (3500 / 4000 / 6000)
    const activeTimerA = timers.at(-1);
    activeTimerA.fn();
    await assert.rejects(promiseA, /timed-out-deadline/);
    assert.equal(readsA, 1, "waitFor must check deadline before reading after timeout");
    assert.equal(observers.at(-1).disconnected, true, "observer must disconnect on timeout");

    // (b) Exception thrown on 2nd read MUST reject cleanly and clean up resources
    now = 0;
    let readsB = 0;
    const promiseB = waitFor(() => {
      readsB++;
      if (readsB === 2) throw new Error("boom-on-second-read");
      return null;
    }, "should-not-timeout");
    assert.equal(readsB, 1);
    now = 20;
    const activeTimerB = timers.at(-1);
    activeTimerB.fn();
    await assert.rejects(promiseB, /boom-on-second-read/);
    assert.equal(readsB, 2);
    assert.equal(observers.at(-1).disconnected, true, "observer must disconnect on error");
    assert.ok(closedPorts.length >= 4, "MessageChannel ports must be closed on every settlement");
  });
}
