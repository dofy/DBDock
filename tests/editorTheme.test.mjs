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

const NAMED_COLORS = new Set([
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "black",
  "blanchedalmond", "blue", "blueviolet", "brown", "burlywood", "cadetblue", "chartreuse",
  "chocolate", "coral", "cornflowerblue", "cornsilk", "crimson", "cyan", "darkblue", "darkcyan",
  "darkgoldenrod", "darkgray", "darkgreen", "darkgrey", "darkkhaki", "darkmagenta",
  "darkolivegreen", "darkorange", "darkorchid", "darkred", "darksalmon", "darkseagreen",
  "darkslateblue", "darkslategray", "darkslategrey", "darkturquoise", "darkviolet", "deeppink",
  "deepskyblue", "dimgray", "dimgrey", "dodgerblue", "firebrick", "floralwhite", "forestgreen",
  "fuchsia", "gainsboro", "ghostwhite", "gold", "goldenrod", "gray", "green", "greenyellow",
  "grey", "honeydew", "hotpink", "indianred", "indigo", "ivory", "khaki", "lavender",
  "lavenderblush", "lawngreen", "lemonchiffon", "lightblue", "lightcoral", "lightcyan",
  "lightgoldenrodyellow", "lightgray", "lightgreen", "lightgrey", "lightpink", "lightsalmon",
  "lightseagreen", "lightskyblue", "lightslategray", "lightslategrey", "lightsteelblue",
  "lightyellow", "lime", "limegreen", "linen", "magenta", "maroon", "mediumaquamarine",
  "mediumblue", "mediumorchid", "mediumpurple", "mediumseagreen", "mediumslateblue",
  "mediumspringgreen", "mediumturquoise", "mediumvioletred", "midnightblue", "mintcream",
  "mistyrose", "moccasin", "navajowhite", "navy", "oldlace", "olive", "olivedrab", "orange",
  "orangered", "orchid", "palegoldenrod", "palegreen", "paleturquoise", "palevioletred",
  "papayawhip", "peachpuff", "peru", "pink", "plum", "powderblue", "purple", "rebeccapurple",
  "red", "rosybrown", "royalblue", "saddlebrown", "salmon", "sandybrown", "seagreen",
  "seashell", "sienna", "silver", "skyblue", "slateblue", "slategray", "slategrey", "snow",
  "springgreen", "steelblue", "tan", "teal", "thistle", "tomato", "turquoise", "violet",
  "wheat", "white", "whitesmoke", "yellow", "yellowgreen",
]);

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function findHardcodedColors(source) {
  const cleaned = stripComments(source);
  const findings = [];
  for (const m of cleaned.matchAll(/#[0-9a-f]{3,8}\b/gi)) {
    findings.push(m[0]);
  }
  for (const m of cleaned.matchAll(/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/gi)) {
    // Allow `color-mix(` which only combines CSS variables.
    const idx = m.index ?? 0;
    if (cleaned.slice(idx, idx + 10).toLowerCase() === "color-mix(") continue;
    findings.push(m[0]);
  }
  const colorPropRe = /\b(?:color|background|backgroundColor|background-color|border(?:Top|Right|Bottom|Left)?Color|border(?:-(?:top|right|bottom|left))?-color|outlineColor|outline-color|caretColor|caret-color|accentColor|accent-color|fill|stroke)\s*:\s*["']?([^;"',\n}]+)/gi;
  for (const m of cleaned.matchAll(colorPropRe)) {
    const rhs = m[1];
    for (const token of rhs.matchAll(/\b([a-z]+)\b/gi)) {
      const word = token[1].toLowerCase();
      if (NAMED_COLORS.has(word)) findings.push(`${m[0].trim()} (${word})`);
    }
  }
  return findings;
}

function extractPrB7CssSection(css) {
  const startMarker = "/* === Lane B PR-B7 === */";
  const endMarker = "/* === End Lane B PR-B7 === */";
  const startIdx = css.indexOf(startMarker);
  const endIdx = css.indexOf(endMarker);
  assert.ok(startIdx >= 0, "Missing PR-B7 start marker in src/styles.css");
  assert.ok(endIdx > startIdx, "Missing PR-B7 end marker after start marker in src/styles.css");
  return css.slice(startIdx, endIdx + endMarker.length);
}

test("hardcoded color checker catches hex, rgb/hsl functions, and named colors (negative controls)", () => {
  assert.ok(findHardcodedColors('color: "#fff"').length > 0, "Should catch 3-digit hex");
  assert.ok(findHardcodedColors('backgroundColor: "#282c34"').length > 0, "Should catch 6-digit hex");
  assert.ok(findHardcodedColors("background: rgb(20, 21, 24);").length > 0, "Should catch rgb()");
  assert.ok(findHardcodedColors("color: rgba(0, 0, 0, 0.5);").length > 0, "Should catch rgba()");
  assert.ok(findHardcodedColors("color: hsl(210, 50%, 40%);").length > 0, "Should catch hsl()");
  assert.ok(findHardcodedColors('color: "white"').length > 0, "Should catch named color white");
  assert.ok(findHardcodedColors("background-color: black;").length > 0, "Should catch named color black");
  assert.deepEqual(
    findHardcodedColors('backgroundColor: "color-mix(in srgb, var(--accent) 18%, var(--editor-bg))", color: "transparent"'),
    [],
    "Should allow token-backed color-mix and transparent",
  );
});

test("editorTheme.ts has zero hardcoded colors and only references PR-A0 :root tokens", () => {
  assert.deepEqual(findHardcodedColors(editorThemeSrc), [], "Unexpected hardcoded color(s) in src/editorTheme.ts");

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

test("PR-B7 CSS section in src/styles.css is bounded, has zero hardcoded colors, and scopes Vim styles to editorTheme.ts", () => {
  const section = extractPrB7CssSection(stylesCss);
  assert.deepEqual(findHardcodedColors(section), [], "Unexpected hardcoded color(s) in PR-B7 CSS block");

  const defined = rootTokens(stylesCss);
  const referenced = [...new Set([...section.matchAll(/var\((--[\w-]+)\)/g)].map(([, name]) => name))];
  const missing = referenced.filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `Undefined CSS custom properties in PR-B7 CSS block: ${missing.join(", ")}`);

  assert.ok(!section.includes(".cm-fat-cursor"), "Global .cm-fat-cursor should live in src/editorTheme.ts, not styles.css");
  assert.ok(!section.includes(".cm-vim-panel"), "Global .cm-vim-panel should live in src/editorTheme.ts, not styles.css");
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
  assert.ok(!queryViewSrc.includes("vim-badge static"), "QueryView.tsx should place .vim-badge inside the editor, not static in toolbar");
  assert.ok(sqlInputSrc.includes("tooltips({ parent: document.body })"), "SqlInput.tsx should mount tooltips on document.body");
  assert.ok(sqlInputSrc.includes("closeCompletion"), "SqlInput.tsx should cancel pending/active completions on blur/hide");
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
