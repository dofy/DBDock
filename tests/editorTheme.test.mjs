import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  createEditorTheme,
  createEditorThemeCompartment,
  darkEditorTheme,
  editorHighlightStyle,
  lightEditorTheme,
} from "../src/editorTheme.ts";

const stylesCss = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const editorThemeSrc = readFileSync(new URL("../src/editorTheme.ts", import.meta.url), "utf8");
const codeEditorSrc = readFileSync(new URL("../src/components/CodeEditor.tsx", import.meta.url), "utf8");
const sqlInputSrc = readFileSync(new URL("../src/components/SqlInput.tsx", import.meta.url), "utf8");
const queryViewSrc = readFileSync(new URL("../src/components/QueryView.tsx", import.meta.url), "utf8");

function rootTokens(css) {
  const block = css.split(":root {")[1]?.split("}")[0];
  assert.ok(block, "Missing :root block in src/styles.css");
  return new Set([...block.matchAll(/--([\w-]+)\s*:/g)].map(([, name]) => `--${name}`));
}

test("editorTheme.ts has zero hardcoded hex colors and only references PR-A0 :root tokens", () => {
  const hexMatches = [...editorThemeSrc.matchAll(/#[0-9a-f]{3,8}\b/gi)].map((m) => m[0]);
  assert.deepEqual(hexMatches, [], `Unexpected hardcoded hex color(s) in src/editorTheme.ts: ${hexMatches.join(", ")}`);

  const defined = rootTokens(stylesCss);
  const referenced = [...new Set([...editorThemeSrc.matchAll(/var\((--[\w-]+)\)/g)].map(([, name]) => name))];
  assert.ok(referenced.length > 0, "Expected src/editorTheme.ts to reference PR-A0 CSS tokens");
  const missing = referenced.filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `Undefined CSS custom properties referenced in src/editorTheme.ts: ${missing.join(", ")}`);

  const requiredTokens = [
    "--editor-bg",
    "--editor-gutter-bg",
    "--editor-active-line",
    "--editor-statement-tint",
    "--editor-selection",
    "--editor-popover-bg",
    "--syntax-keyword",
    "--syntax-string",
    "--syntax-number",
    "--syntax-function",
    "--syntax-type",
    "--syntax-comment",
    "--syntax-operator",
    "--syntax-null",
    "--syntax-invalid",
    "--focus-ring",
    "--sel",
    "--sel-indicator",
    "--shadow-popover",
    "--z-menu",
  ];
  for (const token of requiredTokens) {
    assert.ok(referenced.includes(token), `Expected src/editorTheme.ts to consume ${token}`);
  }
});

test("PR-B7 CSS section in src/styles.css has zero hardcoded hex colors and only uses :root tokens", () => {
  const marker = "/* === Lane B PR-B7 === */";
  const idx = stylesCss.indexOf(marker);
  assert.ok(idx >= 0, "Missing PR-B7 CSS section in src/styles.css");
  const section = stylesCss.slice(idx);

  const hexMatches = [...section.matchAll(/#[0-9a-f]{3,8}\b/gi)].map((m) => m[0]);
  assert.deepEqual(hexMatches, [], `Unexpected hardcoded hex color(s) in PR-B7 CSS block: ${hexMatches.join(", ")}`);

  const defined = rootTokens(stylesCss);
  const referenced = [...new Set([...section.matchAll(/var\((--[\w-]+)\)/g)].map(([, name]) => name))];
  const missing = referenced.filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `Undefined CSS custom properties in PR-B7 CSS block: ${missing.join(", ")}`);
});

test("CodeEditor, SqlInput, and QueryView consume shared createEditorTheme without oneDark or string themes", () => {
  for (const [name, src] of [
    ["CodeEditor.tsx", codeEditorSrc],
    ["SqlInput.tsx", sqlInputSrc],
    ["QueryView.tsx", queryViewSrc],
  ]) {
    assert.ok(src.includes('from "../editorTheme"'), `${name} should import from ../editorTheme`);
    assert.ok(src.includes("createEditorTheme("), `${name} should call createEditorTheme(...)`);
    assert.ok(!src.includes("oneDark"), `${name} should not reference oneDark`);
    assert.ok(!src.includes("@codemirror/theme-one-dark"), `${name} should not import @codemirror/theme-one-dark`);
    assert.ok(!/theme=\{\s*\w+\s*\?\s*["']dark["']\s*:\s*["']light["']\s*\}/.test(src), `${name} should not pass string dark/light theme`);
  }
  assert.ok(!queryViewSrc.includes("HighlightStyle.define"), "QueryView.tsx should not duplicate HighlightStyle.define");
  assert.ok(sqlInputSrc.includes("tooltips({ parent: document.body })"), "SqlInput.tsx should mount tooltips on document.body");
});

test("createEditorTheme exports stable light/dark extensions and Compartment updates darkTheme facet", () => {
  assert.equal(createEditorTheme(false), lightEditorTheme);
  assert.equal(createEditorTheme(true), darkEditorTheme);
  assert.notEqual(lightEditorTheme, darkEditorTheme);

  const lightState = EditorState.create({ doc: "SELECT 1;", extensions: [createEditorTheme(false)] });
  const darkState = EditorState.create({ doc: "SELECT 1;", extensions: [createEditorTheme(true)] });
  assert.equal(lightState.facet(EditorView.darkTheme), false);
  assert.equal(darkState.facet(EditorView.darkTheme), true);

  const theme = createEditorThemeCompartment(false);
  let state = EditorState.create({ doc: "SELECT 1;", extensions: [theme.extension] });
  assert.equal(state.facet(EditorView.darkTheme), false);
  state = state.update({ effects: theme.reconfigure(true) }).state;
  assert.equal(state.facet(EditorView.darkTheme), true);
  state = state.update({ effects: theme.reconfigure(false) }).state;
  assert.equal(state.facet(EditorView.darkTheme), false);

  const rules = editorHighlightStyle.module?.getRules() ?? "";
  for (const token of [
    "--syntax-keyword",
    "--syntax-string",
    "--syntax-number",
    "--syntax-function",
    "--syntax-type",
    "--syntax-comment",
    "--syntax-operator",
    "--syntax-null",
    "--syntax-invalid",
  ]) {
    assert.ok(rules.includes(`var(${token})`), `HighlightStyle CSS rules missing var(${token})`);
  }
});
