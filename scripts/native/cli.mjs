#!/usr/bin/env node
// Native verification harness for DBDock (N1–N7, N4W). Without `run`, it only prints.
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { authorizationTemplate, planJson, renderPlan, selectItems } from "./lib/plan.mjs";
import { ITEM_IDS, getItem } from "./lib/items.mjs";

const USAGE = `Usage:
  node scripts/native/cli.mjs plan [ID …] [--json]      Print the dry-run plan (default: all items)
  node scripts/native/cli.mjs template <ID>             Print an authorization template
  node scripts/native/cli.mjs run --item <ID> --authorization <file>
                                                        Run one owner-authorized item

Items: ${ITEM_IDS.join(", ")}. plan and template never start processes, read user state or write files.`;

export async function main(argv, { out = (line) => process.stdout.write(`${line}\n`), loadRuntime } = {}) {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    out(USAGE);
    return 0;
  }
  if (command === "plan") {
    const json = rest.includes("--json");
    let items;
    try {
      items = selectItems(rest.filter((a) => a !== "--json"));
    } catch (error) {
      out(error.message);
      return 2;
    }
    out(json ? JSON.stringify(planJson(items), null, 2) : renderPlan(items));
    return 0;
  }
  if (command === "template") {
    const item = getItem(rest[0] ?? "");
    if (!item) {
      out(`template needs one item ID (${ITEM_IDS.join(", ")})`);
      return 2;
    }
    out(JSON.stringify(authorizationTemplate(item), null, 2));
    return 0;
  }
  if (command === "run") {
    const args = parseFlags(rest);
    const item = getItem(args.item ?? "");
    if (!item || args.extra.length) {
      out(`run needs exactly one --item <${ITEM_IDS.join("|")}> and --authorization <file>`);
      return 2;
    }
    const { runItem, sys } = await (loadRuntime ?? defaultRuntime)();
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
    const result = await runItem({ item, authorizationPath: resolve(args.authorization), sys, repoRoot });
    return result.status === "passed" ? 0 : result.status === "refused" ? 3 : 1;
  }
  out(USAGE);
  return 2;
}

function parseFlags(args) {
  const out = { extra: [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--item") out.item = args[++i];
    else if (args[i] === "--authorization") out.authorization = args[++i];
    else out.extra.push(args[i]);
  }
  return out;
}

async function defaultRuntime() {
  const [{ runItem }, { createSystem }] = await Promise.all([import("./lib/runner.mjs"), import("./lib/sys.mjs")]);
  return { runItem, sys: createSystem() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
