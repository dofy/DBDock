// Ledger of resources created by one run. Cleanup removes only what it can prove
// this run owns, reads each removal back, and never treats a failed query as "absent".
import { BUNDLE_ID, RUN_MARKER } from "./items.mjs";

export const OWNER_LABEL = "dbdock.native.owner";
export const RUN_LABEL = "dbdock.native.run";

const NO_SUCH = /No such (object|container|network|volume)/i;
const CLEAN = new Set(["removed", "absent"]);
export const isClean = (status) => CLEAN.has(status);

/**
 * `ops` carries the run's pinned tools: docker(args) uses the verified endpoint,
 * keychain(args) and pasteboard(args) are the compiled helpers, appCheck() and
 * voiceOverCheck() return "none" | "running" | "error".
 */
export function createLedger({ sys, runId, nonce, runDir, home, log = () => {}, ops = {} }) {
  const entries = [];
  const late = [];
  let closing = false;
  let cleaned = null;

  async function dockerOwner(args) {
    const r = await ops.docker(args);
    if (r.code !== 0) return NO_SUCH.test(r.stderr) ? "absent" : "error";
    return r.stdout.trim() === nonce ? "owned" : "foreign";
  }

  async function dockerGone(args) {
    const r = await ops.docker(args);
    return r.code !== 0 && NO_SUCH.test(r.stderr);
  }

  async function markerOwned() {
    const text = await sys.fs.readFile(`${runDir}/${RUN_MARKER}`).catch(() => "");
    return String(text).split("\n").includes(`run=${runId}`);
  }

  const removers = {
    async container(e) {
      const owner = await dockerOwner(["inspect", "-f", `{{index .Config.Labels "${OWNER_LABEL}"}}`, e.id]);
      if (owner !== "owned") return owner === "foreign" ? "kept-unverified" : owner;
      const mounts = await ops.docker(["inspect", "-f", '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', e.id]);
      if (mounts.code !== 0) return "error: could not list volumes";
      const volumes = mounts.stdout.trim().split(/\s+/).filter(Boolean);
      if ((await ops.docker(["rm", "-f", "-v", e.id])).code !== 0) return "error: docker rm failed";
      if (!(await dockerGone(["inspect", e.id]))) return "error: container still listed";
      for (const v of volumes) if (!(await dockerGone(["volume", "inspect", v]))) return `error: volume ${v} remains`;
      return "removed";
    },
    async network(e) {
      const owner = await dockerOwner(["network", "inspect", "-f", `{{index .Labels "${OWNER_LABEL}"}}`, e.name]);
      if (owner !== "owned") return owner === "foreign" ? "kept-unverified" : owner;
      if ((await ops.docker(["network", "rm", e.name])).code !== 0) return "error: docker network rm failed";
      return (await dockerGone(["network", "inspect", e.name])) ? "removed" : "error: network still listed";
    },
    async dir(e) {
      if (!e.path.startsWith(`${runDir}/`)) return "kept-unverified";
      const stat = await sys.fs.lstat(e.path);
      if (!stat) return "absent";
      if (stat.symlink || !stat.dir) return "kept-unverified";
      if (!(await markerOwned())) return "kept-unverified";
      await sys.fs.rm(e.path, { recursive: true, force: true });
      return (await sys.fs.lstat(e.path)) ? "error: still present" : "removed";
    },
    async "app-state"(e) {
      // Registered only after the probe saw the path absent while this run held the account lock.
      if (!e.path.startsWith(`${home}/Library/`) || !e.path.includes(BUNDLE_ID)) return "kept-unverified";
      const running = await ops.appCheck();
      if (running !== "none") return running === "running" ? "kept-unverified" : "error: instance check failed";
      const stat = await sys.fs.lstat(e.path);
      if (!stat) return "absent";
      if (stat.symlink) return "kept-unverified";
      // cfprefsd caches the domain, so flush it before the file goes; the read-back decides.
      if (e.path.endsWith(".plist")) await sys.exec("defaults", ["delete", BUNDLE_ID]);
      await sys.fs.rm(e.path, { recursive: true, force: true });
      return (await sys.fs.lstat(e.path)) ? "error: still present" : "removed";
    },
    async process(e) {
      if (!(await sys.isAlive(e.pid))) return "absent";
      if ((await sys.processPath(e.pid)) !== e.exe) return "kept-unverified";
      await sys.kill(e.pid, "SIGTERM");
      for (let i = 0; i < 50 && (await sys.isAlive(e.pid)); i++) await sys.sleep(100);
      if (await sys.isAlive(e.pid)) await sys.kill(e.pid, "SIGKILL");
      for (let i = 0; i < 20 && (await sys.isAlive(e.pid)); i++) await sys.sleep(100);
      return (await sys.isAlive(e.pid)) ? "error: process did not exit" : "removed";
    },
    async "keychain-item"(e) {
      const r = await ops.keychain(["delete", e.keychain, e.service, e.account, e.label]);
      const out = r.stdout.trim();
      if (r.code === 0 && out === "deleted") return "removed";
      if (r.code === 0 && out === "absent") return "absent";
      return `error: keychain helper ${out || r.code}`;
    },
    async clipboard(e) {
      // Cleared only while the pasteboard still holds what this run last verified.
      const r = await ops.pasteboard(["clear-if", String(e.count)]);
      const out = r.stdout.trim();
      if (r.code === 0 && out === "cleared") return "removed";
      if (r.code === 0 && out === "changed") return "kept-unverified";
      return `error: pasteboard helper ${out || r.code}`;
    },
    async voiceover() {
      const state = await ops.voiceOverCheck();
      return state === "none" ? "absent" : state === "running" ? "kept-unverified" : "error: VoiceOver check failed";
    },
    async listener(e) {
      await e.close();
      return "removed";
    },
    async session(e) {
      if (!e.path.startsWith(`${runDir}/`)) return "kept-unverified";
      if (!(await sys.fs.lstat(e.path))) return "absent";
      await sys.fs.rm(e.path, { force: true });
      return (await sys.fs.lstat(e.path)) ? "error: still present" : "removed";
    },
    async lock(e) {
      const text = await sys.fs.readFile(e.path).catch(() => null);
      if (text === null) return "absent";
      if (text !== e.content) return "kept-unverified";
      await sys.fs.rm(e.path, { force: true });
      return "removed";
    },
  };

  const order = (e) => (e.kind === "session" ? 0 : e.kind === "lock" ? 2 : 1);
  const label = (e) => e.name ?? e.path ?? e.id ?? (e.pid ? String(e.pid) : e.label ?? e.kind);

  return {
    entries,
    get closing() {
      return closing;
    },
    add(entry) {
      if (!removers[entry.kind]) throw new Error(`unknown resource kind ${entry.kind}`);
      if (closing) {
        late.push(entry);
        throw new Error(`cleanup already started; refused to register ${entry.kind}`);
      }
      entries.push(entry);
      log(`ledger + ${entry.kind} ${label(entry)}`);
      return entry;
    },
    /** Idempotent. Runs until nothing new is pending, then reports refused late entries. */
    cleanup() {
      cleaned ??= (async () => {
        closing = true;
        const out = [];
        const done = new Set();
        for (;;) {
          const pending = [...entries].reverse().filter((e) => !done.has(e)).sort((a, b) => order(a) - order(b));
          if (!pending.length) break;
          for (const e of pending) {
            done.add(e);
            let status;
            try {
              status = await removers[e.kind](e);
            } catch (error) {
              status = `error: ${error.message}`;
            }
            out.push({ kind: e.kind, name: label(e), status });
            log(`cleanup ${e.kind} ${label(e)}: ${status}`);
          }
        }
        for (const e of late) out.push({ kind: e.kind, name: label(e), status: "refused-after-close" });
        return out;
      })();
      return cleaned;
    },
  };
}
