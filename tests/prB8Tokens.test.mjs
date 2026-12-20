import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const stylesCss = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
const rowDetailsCss = await readFile(new URL("../src/components/rowDetails.css", import.meta.url), "utf8");

function parseRootTokenNames(css) {
  const block = css.split(":root {")[1]?.split("}")[0];
  assert.ok(block, "Missing :root token block in src/styles.css");
  return new Set([...block.matchAll(/--([\w-]+)\s*:/g)].map((m) => `--${m[1]}`));
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function assertBalancedBraces(css, label) {
  let depth = 0;
  for (const ch of stripComments(css)) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    assert.ok(depth >= 0, `${label}: unexpected closing brace`);
  }
  assert.equal(depth, 0, `${label}: unclosed braces (depth=${depth})`);
}

function assertCleanTokenBlock(css, rootTokens, label) {
  const clean = stripComments(css);
  assertBalancedBraces(clean, label);

  const hexMatches = [...clean.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
  assert.deepEqual(hexMatches, [], `${label}: hardcoded hex colors found: ${hexMatches.join(", ")}`);

  const rgbMatches = [...clean.matchAll(/\brgba?\s*\(/gi)].map((m) => m[0]);
  assert.deepEqual(rgbMatches, [], `${label}: hardcoded rgb/rgba colors found: ${rgbMatches.join(", ")}`);

  const envMatches = [...clean.matchAll(/--env-[\w-]+/g)].map((m) => m[0]);
  assert.deepEqual(envMatches, [], `${label}: legacy --env-* borrowing found: ${envMatches.join(", ")}`);

  const rawZ = [...clean.matchAll(/z-index\s*:\s*([^;]+);/g)]
    .map((m) => m[1].trim())
    .filter((v) => !v.includes("var(--z-"));
  assert.deepEqual(rawZ, [], `${label}: raw z-index without --z-* token: ${rawZ.join(", ")}`);

  const undefinedVars = [...new Set([...clean.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))]
    .filter((name) => !rootTokens.has(name));
  assert.deepEqual(undefinedVars, [], `${label}: undefined CSS custom properties: ${undefinedVars.join(", ")}`);
}

test("src/styles.css has balanced braces across the full stylesheet", () => {
  assertBalancedBraces(stylesCss, "src/styles.css");
});

test("rowDetails.css uses only :root semantic tokens with zero hardcoded colors or raw z-index", () => {
  const rootTokens = parseRootTokenNames(stylesCss);
  assertCleanTokenBlock(rowDetailsCss, rootTokens, "src/components/rowDetails.css");
  assert.match(rowDetailsCss, /height:\s*var\(--drawer-header-height\)/);
  assert.match(rowDetailsCss, /color:\s*var\(--key-primary\)/);
  assert.match(rowDetailsCss, /border-color:\s*var\(--grid-dirty-border\)/);
});

test("src/styles.css PR-B1 DataGrid block and PR-B8 block obey strict token hygiene", () => {
  const rootTokens = parseRootTokenNames(stylesCss);

  const prB1Start = stylesCss.indexOf("/* ===== Lane B PR-B1:");
  const prB5Start = stylesCss.indexOf("/* === Lane B PR-B5 === */");
  assert.ok(prB1Start >= 0 && prB5Start > prB1Start, "Could not locate PR-B1 CSS block");
  const prB1Block = stylesCss.slice(prB1Start, prB5Start);
  assertCleanTokenBlock(prB1Block, rootTokens, "PR-B1 CSS block");
  assert.match(prB1Block, /border-radius:\s*0\s*;/, "PR-B1 .cell-input must set border-radius: 0");
  assert.doesNotMatch(prB1Block, /font-size:\s*1[23]px\b/, "PR-B1 must use --text-base / --text-sm instead of literal 13px/12px");

  const prB8Start = stylesCss.indexOf("/* === Lane B PR-B8 === */");
  const prB8End = stylesCss.indexOf("/* === End Lane B PR-B8 === */");
  assert.ok(prB8Start > prB5Start, "Missing /* === Lane B PR-B8 === */ block in src/styles.css");
  assert.ok(prB8End > prB8Start, "Missing /* === End Lane B PR-B8 === */ closing marker in src/styles.css");
  const prB8Block = stylesCss.slice(prB8Start, prB8End);
  assertCleanTokenBlock(prB8Block, rootTokens, "PR-B8 CSS block");
  assert.match(prB8Block, /\.cell-input[\s\S]*?border-radius:\s*0\s*;/);
  assert.match(prB8Block, /--grid-cell-selected-ring-inactive/);
  assert.match(prB8Block, /--grid-cell-selected-ring/);
  assert.match(prB8Block, /--cell-null-bg/);
  assert.match(prB8Block, /--cell-bool-fg/);
  assert.match(prB8Block, /--object-view-fg/);
  assert.match(prB8Block, /\.plan-metric-chip\.is-hot\s+\.plan-time-bar\s*\{[^}]*background:\s*var\(--surface-0\)\s*;/);
  assert.match(prB8Block, /\.plan-time-fill\.is-hot\s*\{[^}]*background:\s*var\(--grid-dirty-border\)\s*;/);
  assert.doesNotMatch(prB8Block, /\.plan-time-fill\.is-hot\s*\{[^}]*background:\s*var\(--warn\)\s*;/);
  assert.match(prB8Block, /\.plan-raw\s*\{[^}]*flex:\s*none\s*;/);
  assert.match(prB8Block, /\.object-path-row\s+\.object-path\s*\{[^}]*white-space:\s*pre\s*;/);
});

function readThemeTokens(theme) {
  const parse = (selector) => {
    const block = stylesCss.split(selector + " {")[1]?.split("}")[0];
    assert.ok(block, "Missing " + selector);
    return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value.trim()]));
  };
  const tokens = parse(":root");
  if (theme === "dark") Object.assign(tokens, parse(':root[data-theme="dark"]'));
  return tokens;
}

function resolveRgb(tokens, name) {
  const value = tokens[name];
  assert.ok(value, "Missing --" + name);
  if (/^#[\da-f]{6}$/i.test(value)) return value.slice(1).match(/../g).map((hex) => parseInt(hex, 16));
  const alias = value.match(/^var\(--([\w-]+)\)$/);
  if (alias) return resolveRgb(tokens, alias[1]);
  const mix = value.match(/^color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, var\(--([\w-]+)\)\)$/);
  assert.ok(mix, "Unsupported --" + name + ": " + value);
  const [, first, weight, second] = mix;
  const other = resolveRgb(tokens, second);
  return resolveRgb(tokens, first).map((v, i) => Math.round((v * Number(weight) + other[i] * (100 - Number(weight))) / 100));
}

function contrastRatio(aChannels, bChannels) {
  const lum = (channels) => {
    const [r, g, b] = channels.map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const l1 = lum(aChannels);
  const l2 = lum(bChannels);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("ExecutionPlanView hot and normal timing bar contrast meets WCAG 2.1 AA in 8-bit sRGB", () => {
  for (const theme of ["light", "dark"]) {
    const tokens = readThemeTokens(theme);
    const hotBarRatio = contrastRatio(resolveRgb(tokens, "grid-dirty-border"), resolveRgb(tokens, "surface-0"));
    assert.ok(hotBarRatio >= 3.0, `${theme}: .plan-time-fill.is-hot on .plan-time-bar (--grid-dirty-border on --surface-0) = ${hotBarRatio.toFixed(3)} < 3.0`);
    const coolBarRatio = contrastRatio(resolveRgb(tokens, "accent"), resolveRgb(tokens, "surface-2"));
    assert.ok(coolBarRatio >= 3.0, `${theme}: .plan-time-fill on .plan-time-bar (--accent on --surface-2) = ${coolBarRatio.toFixed(3)} < 3.0`);
    const hotTextRatio = contrastRatio(resolveRgb(tokens, "warn-text"), resolveRgb(tokens, "pending-bar-bg"));
    assert.ok(hotTextRatio >= 4.5, `${theme}: .plan-metric-chip.is-hot (--warn-text on --pending-bar-bg) = ${hotTextRatio.toFixed(3)} < 4.5`);
  }
});
