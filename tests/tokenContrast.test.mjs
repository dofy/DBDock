import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

function properties(selector) {
  const block = css.split(selector + " {")[1]?.split("}")[0];
  assert.ok(block, "Missing " + selector);
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value]));
}

// Resolve the token grammar, rounding mixed channels to displayable 8-bit sRGB
// before linearizing. Unknown values must fail, not silently become black.
function rgb(tokens, name) {
  const value = tokens[name];
  assert.ok(value, "Missing --" + name);
  if (/^#[\da-f]{6}$/i.test(value)) return value.slice(1).match(/../g).map(hex => parseInt(hex, 16));
  const alias = value.match(/^var\(--([\w-]+)\)$/);
  if (alias) return rgb(tokens, alias[1]);
  const mix = value.match(/^color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, var\(--([\w-]+)\)\)$/);
  assert.ok(mix, "Unsupported --" + name + ": " + value);
  const [, first, weight, second] = mix;
  const other = rgb(tokens, second);
  return rgb(tokens, first).map((v, i) => Math.round((v * weight + other[i] * (100 - weight)) / 100));
}

function luminance(channels) {
  const [r, g, b] = channels.map(value => {
    const c = value / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

for (const theme of ["light", "dark"]) {
  test(theme + " theme has readable text and visible control boundaries in 8-bit sRGB", t => {
    const tokens = properties(":root");
    if (theme === "dark") Object.assign(tokens, properties(':root[data-theme="dark"]'));
    const checks = [];
    function check(fg, bg, minimum = 4.5) {
      const a = luminance(rgb(tokens, fg)), b = luminance(rgb(tokens, bg));
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= minimum, `--${fg} on --${bg}: ${ratio} < ${minimum}`);
      checks.push({ fg, bg, ratio, minimum });
    }

    for (const bg of ["surface-0", "surface-1", "surface-2", "surface-elevated", "sel"]) {
      for (const fg of ["text-primary", "text-secondary", "text-null", "accent", "danger-text", "ok-text", "warn-text"]) check(fg, bg);
      check("focus-ring", bg, 3);
      check("sel-indicator", bg, 3);
    }
    for (const fill of ["accent-fill", "accent-hover", "accent-fill-active"]) check("accent-fg", fill);
    check("danger-fg", "danger-bg");
    for (const bg of ["surface-0", "surface-1", "surface-elevated"]) check("border-strong", bg, 3);
    for (const env of ["local", "development", "testing", "staging", "production", "none"]) {
      check(`env-${env}-fg`, `env-${env}-bg`);
      check(`env-${env}-text`, "surface-0");
    }
    check("env-production-text", "env-prod-surface");
    check("env-prod-rail", "env-prod-surface", 3);
    for (const type of ["string", "hash", "list", "set", "zset", "stream", "other"]) {
      check("badge-redis-fg", `badge-redis-${type}-bg`);
    }
    for (const kind of ["keyword", "string", "number", "function", "type", "comment", "operator", "null", "invalid"]) {
      check("syntax-" + kind, "editor-bg");
    }
    for (const bg of ["surface-0", "grid-row-hover", "grid-row-stripe", "grid-dirty-bg", "grid-inserted-bg", "grid-deleted-bg"]) {
      check("text-primary", bg);
      check("text-null", bg);
      check("cell-num-fg", bg);
      check("cell-bool-fg", bg);
    }
    check("grid-cell-selected-ring", "sel", 3);
    check("grid-cell-selected-ring-inactive", "sel", 3);
    check("grid-dirty-border", "grid-dirty-bg", 3);
    check("key-primary", "grid-header-bg");
    check("object-view-fg", "surface-1");
    check("warn-text", "pending-bar-bg");
    for (const [legacy, current] of Object.entries({
      bg: "surface-0", bg2: "surface-1", bg3: "surface-2", line: "border-default",
      fg: "text-primary", muted: "text-secondary", null: "text-null", "grid-line": "border-subtle",
      "sql-keyword": "syntax-keyword", "sql-string": "syntax-string",
    })) assert.deepEqual(rgb(tokens, legacy), rgb(tokens, current), "Alias --" + legacy);

    for (const threshold of [4.5, 3]) {
      const pairs = checks.filter(c => c.minimum === threshold).sort((a, b) => a.ratio - b.ratio);
      const { fg, bg, ratio } = pairs[0];
      t.diagnostic(`${pairs.length} pairs ≥ ${threshold}:1, minimum ${ratio.toFixed(3)}:1 (--${fg} on --${bg})`);
    }
  });
}

test("dark --grid-cell-selected-ring-inactive meets >= 3.5:1 contrast headroom in 8-bit sRGB and stays dimmer than --focus-ring", t => {
  const tokens = Object.assign(properties(":root"), properties(':root[data-theme="dark"]'));
  assert.match(
    tokens["grid-cell-selected-ring-inactive"],
    /^#[\da-f]{6}$/i,
    "dark --grid-cell-selected-ring-inactive must be a direct 6-digit hex literal (no color-mix rounding drift)",
  );

  const ringLum = luminance(rgb(tokens, "grid-cell-selected-ring-inactive"));
  const focusLum = luminance(rgb(tokens, "focus-ring"));
  assert.ok(
    ringLum < focusLum,
    `dark --grid-cell-selected-ring-inactive luminance (${ringLum.toFixed(4)}) must be strictly lower than --focus-ring (${focusLum.toFixed(4)})`,
  );

  const summary = [];
  for (const bg of ["sel", "surface-0", "surface-2"]) {
    const bgLum = luminance(rgb(tokens, bg));
    const ratio = (Math.max(ringLum, bgLum) + 0.05) / (Math.min(ringLum, bgLum) + 0.05);
    assert.ok(
      ratio >= 3.5,
      `dark --grid-cell-selected-ring-inactive on --${bg}: ${ratio.toFixed(3)}:1 < 3.5:1`,
    );
    summary.push(`--${bg} ${ratio.toFixed(3)}:1`);
  }
  t.diagnostic(
    `dark --grid-cell-selected-ring-inactive (${tokens["grid-cell-selected-ring-inactive"]}, L=${ringLum.toFixed(4)} < --focus-ring L=${focusLum.toFixed(4)}): ${summary.join(", ")}`,
  );
});
