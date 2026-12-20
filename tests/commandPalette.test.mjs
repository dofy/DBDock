import test from "node:test";
import assert from "node:assert/strict";
import { filterCommands } from "../src/commandPalette.ts";

const commands = [
  { id: "new", label: "新建连接", category: "连接", keywords: "create connection", shortcut: "⌘N", run() {} },
  { id: "theme", label: "主题: 深色", category: "设置", keywords: "appearance theme dark", run() {} },
];

test("command search accepts localized text, aliases and multiple terms", () => {
  assert.deepEqual(filterCommands(commands, "  ").map(c => c.id), ["new", "theme"]);
  assert.deepEqual(filterCommands(commands, "连接").map(c => c.id), ["new"]);
  assert.deepEqual(filterCommands(commands, "THEME dark").map(c => c.id), ["theme"]);
  assert.deepEqual(filterCommands(commands, "⌘n").map(c => c.id), ["new"]);
  assert.deepEqual(filterCommands(commands, "missing"), []);
});

test("command search distinguishes same-named objects by their displayed path", () => {
  const tables = ["public", "archive"].map((schema) => ({
    id: schema, label: "customers", category: "Table", path: `Orders / store / ${schema}`, run() {},
  }));
  assert.deepEqual(filterCommands(tables, "customers").map((table) => table.id), ["public", "archive"]);
  assert.deepEqual(filterCommands(tables, "archive customers").map((table) => table.id), ["archive"]);
});

test("connection commands match the engine, environment and group together", () => {
  const items = ["local", "production"].map(env => ({
    id: env, label: "Orders", category: "Connection", kind: "postgres", env, path: "Retail / store", run() {},
  }));
  assert.deepEqual(filterCommands(items, "retail postgres prod").map(item => item.id), ["production"]);
});
