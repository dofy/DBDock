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

test("src/main.tsx eagerly imports styles.css and lazy-loads all window entry points", () => {
  const main = readFileSync(new URL("../src/main.tsx", import.meta.url), "utf8");
  assert.match(main, /import\s+["']\.\/styles\.css["']/, "src/main.tsx must eagerly import ./styles.css");
  assert.match(main, /\blazy\s*\(\s*\(\)\s*=>\s*import\(["']\.\/App["']\)/, "App must be React.lazy in src/main.tsx");
  assert.match(
    main,
    /\blazy\s*\(\s*\(\)\s*=>\s*import\(["']\.\/components\/SettingsDialog["']\)/,
    "SettingsDialog must be React.lazy in src/main.tsx",
  );
  assert.match(
    main,
    /\blazy\s*\(\s*\(\)\s*=>\s*import\(["']\.\/components\/DebugConsole["']\)/,
    "DebugConsole must be React.lazy in src/main.tsx",
  );
  assert.match(main, /<Suspense\b/, "src/main.tsx must wrap lazy window roots in Suspense");
});

test("src/App.tsx lazy-loads all workspace entry points behind Suspense", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  for (const name of ["SqlWorkspace", "RedisWorkspace", "MongoWorkspace"]) {
    assert.doesNotMatch(
      app,
      new RegExp(`^import\\s+\\{[^}]*\\b${name}\\b[^}]*\\}\\s+from`, "m"),
      `${name} must not be statically imported in src/App.tsx`,
    );
    assert.match(
      app,
      new RegExp(`import\\(["']\\.\\/components\\/${name}["']\\)`),
      `${name} must be dynamically imported in src/App.tsx`,
    );
    assert.match(
      app,
      new RegExp(`const\\s+${name}\\s*=\\s*lazy\\(`),
      `${name} must be wrapped in React.lazy in src/App.tsx`,
    );
  }
  assert.match(app, /<Suspense\b/, "src/App.tsx must wrap lazy workspaces in Suspense");
});

test("Vite production build emits zero warnings, all chunks under 500 kB, and split window/workspace chunks", async () => {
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

  const oversized = jsChunks
    .map((chunk) => ({ fileName: chunk.fileName, bytes: Buffer.byteLength(chunk.code, "utf8") }))
    .filter((entry) => entry.bytes >= CHUNK_LIMIT_BYTES);
  assert.deepEqual(
    oversized,
    [],
    `Found chunks >= 500 kB: ${oversized.map((e) => `${e.fileName} (${(e.bytes / 1000).toFixed(2)} kB)`).join(", ")}`,
  );

  const entryChunk = jsChunks.find((chunk) => chunk.isEntry);
  assert.ok(entryChunk, "Missing entry chunk");
  assert.ok(
    Buffer.byteLength(entryChunk.code, "utf8") < 350_000,
    `Entry chunk unexpectedly large: ${entryChunk.fileName} (${(Buffer.byteLength(entryChunk.code, "utf8") / 1000).toFixed(2)} kB)`,
  );

  const nonEntryNames = jsChunks.filter((chunk) => !chunk.isEntry).map((chunk) => chunk.name);
  for (const expected of ["App", "SettingsDialog", "DebugConsole", "SqlWorkspace", "RedisWorkspace", "MongoWorkspace"]) {
    assert.ok(
      nonEntryNames.includes(expected),
      `Expected split chunk "${expected}", got: ${nonEntryNames.join(", ")}`,
    );
  }

  const entryCss = outputs.find((item) => item.type === "asset" && /^assets\/index-.*\.css$/.test(item.fileName));
  assert.ok(entryCss, "Expected eager global index CSS asset");
  assert.ok(
    String(entryCss.source).includes(":root{"),
    "Expected global :root tokens inside eager index CSS asset",
  );
});
