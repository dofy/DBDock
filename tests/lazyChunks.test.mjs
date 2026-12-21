import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build, createLogger } from "vite";

const CHUNK_LIMIT_BYTES = 500_000; // Vite's default 500 kB chunkSizeWarningLimit

test("vite.config.ts preserves Vite default 500 kB chunkSizeWarningLimit", () => {
  const config = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
  assert.doesNotMatch(
    config,
    /\bchunkSizeWarningLimit\b/,
    "vite.config.ts must not raise or override chunkSizeWarningLimit",
  );
});

test("src/main.tsx eagerly imports styles.css and lazy-loads all window entry points inside error boundaries", () => {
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
  assert.doesNotMatch(main, /location\.reload/, "src/main.tsx must never auto-reload windows on error");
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

test("rowDetails.css preserves invalid border color and dirty border precedence after global styles.css", () => {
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
});

test("Vite production build emits zero warnings, all chunks < 500 kB, valid dynamic import graph, and eager global CSS", async () => {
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
      `DEV-only test hook leaked into production chunk ${chunk.fileName}`,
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

  // index.html must eagerly link the global index CSS asset containing core semantic tokens
  const indexHtml = outputs.find((item) => item.type === "asset" && item.fileName === "index.html");
  assert.ok(indexHtml, "Missing emitted index.html asset");
  const entryCss = outputs.find((item) => item.type === "asset" && /^assets\/index-.*\.css$/.test(item.fileName));
  assert.ok(entryCss, "Expected eager global index CSS asset");
  assert.ok(
    String(indexHtml.source).includes(`/${entryCss.fileName}`),
    `index.html must eagerly link /${entryCss.fileName}`,
  );
  const cssText = String(entryCss.source);
  for (const token of [":root{", "--bg:", "--accent:", "--danger:"]) {
    assert.ok(cssText.includes(token), `Eager global CSS missing expected token ${token}`);
  }
});
