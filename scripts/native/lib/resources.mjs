// Ledger of resources created by one run. Cleanup only removes what it can prove this run owns.
import { BUNDLE_ID, RUN_MARKER } from "./items.mjs";

export const OWNER_LABEL = "dbdock.native.owner";
export const RUN_LABEL = "dbdock.native.run";

export function createLedger({ sys, runId, nonce, runDir, home, log = () => {} }) {
  const entries = [];
  let cleaned = null;

  async function ownsContainer(name, kind) {
    const args = kind === "network"
      ? ["network", "inspect", "-f", `{{index .Labels "${OWNER_LABEL}"}}`, name]
      : ["inspect", "-f", `{{index .Config.Labels "${OWNER_LABEL}"}}`, name];
    const r = await sys.exec("docker", args);
    if (r.code !== 0) return "absent";
    return r.stdout.trim() === nonce ? "owned" : "foreign";
  }

  async function markerOwned() {
    const text = await sys.fs.readFile(`${runDir}/${RUN_MARKER}`).catch(() => "");
    return String(text).split("\n").includes(`run=${runId}`);
  }

  const removers = {
    async container(e) {
      const owner = await ownsContainer(e.name, "container");
      if (owner !== "owned") return owner === "absent" ? "absent" : "kept-unverified";
      const r = await sys.exec("docker", ["rm", "-f", "-v", e.name]);
      return r.code === 0 ? "removed" : "error";
    },
    async network(e) {
      const owner = await ownsContainer(e.name, "network");
      if (owner !== "owned") return owner === "absent" ? "absent" : "kept-unverified";
      const r = await sys.exec("docker", ["network", "rm", e.name]);
      return r.code === 0 ? "removed" : "error";
    },
    async dir(e) {
      if (!e.path.startsWith(`${runDir}/`)) return "kept-unverified";
      if (!(await sys.fs.exists(e.path))) return "absent";
      if (!(await markerOwned())) return "kept-unverified";
      await sys.fs.rm(e.path, { recursive: true, force: true });
      return "removed";
    },
    async "app-state"(e) {
      // Only paths that were verified absent before this run started, inside the test account.
      if (!e.path.startsWith(`${home}/Library/`) || !e.path.includes(BUNDLE_ID)) return "kept-unverified";
      if (e.path.endsWith(".plist")) await sys.exec("defaults", ["delete", BUNDLE_ID]);
      if (!(await sys.fs.exists(e.path))) return "absent";
      await sys.fs.rm(e.path, { recursive: true, force: true });
      return "removed";
    },
    async process(e) {
      if (!(await sys.isAlive(e.pid))) return "absent";
      if ((await sys.processPath(e.pid)) !== e.exe) return "kept-unverified";
      await sys.kill(e.pid, "SIGTERM");
      for (let i = 0; i < 50 && (await sys.isAlive(e.pid)); i++) await sys.sleep(100);
      if (await sys.isAlive(e.pid)) await sys.kill(e.pid, "SIGKILL");
      return "removed";
    },
    async "keychain-item"(e) {
      const find = await sys.exec("security", ["find-generic-password", "-s", e.service, "-a", e.account, "-l", e.label, e.keychain]);
      if (find.code !== 0) return "absent";
      const r = await sys.exec("security", ["delete-generic-password", "-s", e.service, "-a", e.account, "-l", e.label, e.keychain]);
      return r.code === 0 ? "removed" : "error";
    },
    async clipboard() {
      const r = await sys.exec("pbcopy", [], { input: "" });
      return r.code === 0 ? "removed" : "error";
    },
    async listener(e) {
      await e.close();
      return "removed";
    },
  };

  return {
    entries,
    add(entry) {
      if (!removers[entry.kind]) throw new Error(`unknown resource kind ${entry.kind}`);
      entries.push(entry);
      log(`ledger + ${entry.kind} ${entry.name ?? entry.path ?? entry.pid ?? ""}`);
      return entry;
    },
    /** Idempotent: later calls return the first result. */
    cleanup() {
      cleaned ??= (async () => {
        const out = [];
        for (const e of [...entries].reverse()) {
          let status;
          try {
            status = await removers[e.kind](e);
          } catch (error) {
            status = `error: ${error.message}`;
          }
          out.push({ kind: e.kind, name: e.name ?? e.path ?? String(e.pid ?? e.label ?? ""), status });
          log(`cleanup ${e.kind} ${e.name ?? e.path ?? e.pid ?? ""}: ${status}`);
        }
        return out;
      })();
      return cleaned;
    },
  };
}

/** Runs cleanup once on interruption or crash, then exits. */
export function installInterruptHandlers({ proc, ledger, onCleaned = async () => {} }) {
  let fired = false;
  const handler = (code) => async (reason) => {
    if (fired) return;
    fired = true;
    try {
      await onCleaned(await ledger.cleanup(), reason);
    } finally {
      proc.exit(code);
    }
  };
  const map = { SIGINT: handler(130), SIGTERM: handler(143), SIGHUP: handler(129) };
  for (const [signal, fn] of Object.entries(map)) proc.on(signal, fn);
  const crash = handler(1);
  proc.on("uncaughtException", crash);
  proc.on("unhandledRejection", crash);
  return () => {
    for (const [signal, fn] of Object.entries(map)) proc.off(signal, fn);
    proc.off("uncaughtException", crash);
    proc.off("unhandledRejection", crash);
  };
}
