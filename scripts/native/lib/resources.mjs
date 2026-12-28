// Ledger of resources created by one run. Cleanup removes only what it can prove
// this run owns, reads each removal back, and never treats a failed query as "absent".
import { BUNDLE_ID, RUN_MARKER } from "./items.mjs";

export const OWNER_LABEL = "dbdock.native.owner";
export const RUN_LABEL = "dbdock.native.run";

const NO_SUCH = /No such (object|container|network|volume)/i;
const VERIFY_MS = 10000;
const RETRY_MS = 500;
const CLEAN = new Set(["removed", "absent"]);
export const isClean = (status) => CLEAN.has(status);

// A successful, empty filtered list proves absence without interpreting daemon errors.
function readBackArgs(kind, target) {
  const name = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (kind !== "container") return [kind, "ls", "--filter", `name=^${name}$`, "--format", "{{.Name}}"];
  // An interrupted run can leave just the registered name instead of the full ID.
  const byId = /^[a-f0-9]{64}$/.test(target);
  return ["ps", "-a", "--no-trunc", "--filter", byId ? `id=${target}` : `name=^/?${name}$`, "--format", byId ? "{{.ID}}" : "{{.Names}}"];
}

// Removed only once every registered app process is confirmed gone.
const NEEDS_STOPPED_APP = new Set(["app-state", "keychain-item", "dir", "lock"]);
// Anything the app may read or hold, whether or not it was ever launched: with one of these
// registered, dependents also need "no DBDock instance at all".
const APP_DEPENDENCIES = new Set(["process", "app-state", "keychain-item"]);
const NOT_FOUND_PREF = /does not exist/i;

/**
 * `ops` carries the run's pinned tools: docker(args, call) uses the verified endpoint,
 * keychain(args) and pasteboard(args) are the compiled helpers, defaults(args) runs
 * /usr/bin/defaults in the test account, appCheck() and voiceOverCheck() return
 * "none" | "running" | "error".
 */
export function createLedger({ sys, runId, nonce, runDir, home, log = () => {}, dockerLog = log, ops = {} }) {
  const entries = [];
  const late = [];
  let closing = false;
  let cleaned = null;
  // Sticky for the whole cleanup: once an instance was seen or the check failed, a later
  // "none" never releases the app's dependents.
  let appNotStopped = null;

  async function instanceState() {
    const state = await (ops.appCheck?.() ?? Promise.resolve("error")).catch(() => "error");
    if (state !== "none") appNotStopped ??= state === "running" ? "another DBDock instance is running" : "the DBDock instance check failed";
    return state;
  }

  async function dockerOwner(args, call) {
    const r = await ops.docker(args, call);
    if (r.code !== 0) return NO_SUCH.test(r.stderr) ? "absent" : "error";
    return r.stdout.trim() === nonce ? "owned" : "foreign";
  }

  async function cleanupCommand(args, call, kind, target, attempt) {
    let r;
    try {
      r = (await ops.docker(args, call)) ?? {};
    } catch (error) {
      const { code, stdout, stderr, timedOut, aborted } = error ?? {};
      r = { code, stdout, stderr, timedOut, aborted, error: String(error?.message ?? error) };
    }
    const action = attempt ? `query #${attempt}` : "rm";
    const details = [`exit=${r.code ?? "unknown"}`, r.timedOut && "timedOut", r.aborted && "aborted", r.error != null && `exception: ${r.error}`];
    // Only the requested identity belongs in a successful list response.
    const stdout = attempt && r.code === 0 && typeof r.stdout === "string"
      ? r.stdout.split("\n").map((line) => line === "" || line === target ? line : "<unexpected name>").join("\n")
      : r.stdout;
    dockerLog(`docker cleanup ${kind} ${target} ${action} ${details.filter(Boolean).join(" ")}\nstdout: ${stdout ?? "<unavailable>"}\nstderr: ${r.stderr ?? "<unavailable>"}`);
    return r;
  }

  async function verifyGone(kind, target, { signal, deadline }, until) {
    const args = readBackArgs(kind, target);
    const label = kind === "volume" ? `volume ${target}` : kind;
    const timedOut = `error: ${label} query timed out`;
    const cancelled = `error: ${label} query cancelled`;
    const exhausted = `error: ${label} cleanup budget exhausted`;
    const visible = kind === "volume" ? `error: ${label} remains` : `error: ${label} still listed`;
    // Also bound the number of reads in case the wall clock stalls or moves back.
    const maxReads = Math.ceil(VERIFY_MS / RETRY_MS) + 1;
    for (let attempt = 1; attempt <= maxReads; attempt++) {
      if (signal?.aborted) return cancelled;
      const now = sys.now();
      if (now >= deadline) return exhausted;
      if (now >= until) return attempt === 1 ? timedOut : visible;
      const r = await cleanupCommand(args, { signal, deadline: until }, kind, target, attempt);
      if (signal?.aborted || r.aborted) return cancelled;
      if (r.timedOut || r.code === 124) return timedOut;
      if (r.error != null || r.code !== 0) return `error: ${label} query failed`;
      if (r.stdout === "" && r.stderr === "") return sys.now() < until ? null : timedOut;
      if (r.stderr !== "" || (r.stdout !== target && r.stdout !== `${target}\n`)) return `error: ${label} query indeterminate`;

      const finished = sys.now();
      if (finished >= deadline) return exhausted;
      const remaining = until - finished;
      if (remaining <= 0 || attempt === maxReads) return visible;
      await sys.sleep(Math.min(RETRY_MS, remaining), signal);
      // A slightly early timer must not turn the last wait into another query.
      if (remaining <= RETRY_MS) break;
    }
    if (signal?.aborted) return cancelled;
    return sys.now() >= deadline ? exhausted : visible;
  }

  async function removeDocker(kind, target, call, volumes = []) {
    const args = kind === "container" ? ["rm", "-f", "-v", target] : ["network", "rm", target];
    const r = await cleanupCommand(args, call, kind, target);
    if (r.code !== 0 || r.error != null || r.timedOut || r.aborted) {
      return kind === "network" ? "error: docker network rm failed" : "error: docker rm failed";
    }
    // The container and all volumes removed by the same rm share one window.
    const until = Math.min(call.deadline, sys.now() + VERIFY_MS);
    const failure = await verifyGone(kind, target, call, until);
    if (failure) return failure;
    for (const volume of volumes) {
      const volumeFailure = await verifyGone("volume", volume, call, until);
      if (volumeFailure) return volumeFailure;
    }
    return "removed";
  }

  async function markerOwned() {
    const text = await sys.fs.readFile(`${runDir}/${RUN_MARKER}`).catch(() => "");
    return String(text).split("\n").includes(`run=${runId}`);
  }

  const removers = {
    async container(e, call) {
      const owner = await dockerOwner(["inspect", "-f", `{{index .Config.Labels "${OWNER_LABEL}"}}`, e.id], call);
      if (owner !== "owned") return owner === "foreign" ? "kept-unverified" : owner;
      const mounts = await ops.docker(["inspect", "-f", '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', e.id], call);
      if (mounts.code !== 0) return "error: could not list volumes";
      const volumes = mounts.stdout.trim().split(/\s+/).filter(Boolean);
      return removeDocker("container", e.id, call, volumes);
    },
    async network(e, call) {
      const owner = await dockerOwner(["network", "inspect", "-f", `{{index .Labels "${OWNER_LABEL}"}}`, e.name], call);
      if (owner !== "owned") return owner === "foreign" ? "kept-unverified" : owner;
      return removeDocker("network", e.name, call);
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
    /**
     * Two kinds, both registered only for objects this run obtained: the data directory
     * it created exclusively (`marker`, with its dev/ino), and paths the app creates
     * after a launch that saw them absent (`uid` and `after`, the launch time).
     */
    async "app-state"(e) {
      if (!e.path.startsWith(`${home}/Library/`) || !e.path.includes(BUNDLE_ID)) return "kept-unverified";
      // Drift seen while the run was live is final: the object is no longer provably this run's.
      if (e.drifted) return "kept-unverified";
      const running = await instanceState();
      if (running !== "none") return running === "running" ? "kept-unverified" : "error: instance check failed";
      const stat = await sys.fs.lstat(e.path);
      if (!stat) return "absent";
      if (stat.symlink) return "kept-unverified";
      const parent = e.path.slice(0, e.path.lastIndexOf("/"));
      if ((await sys.fs.realpath(parent)) !== parent) return "kept-unverified";
      if (e.marker) {
        if (stat.dev !== e.dev || stat.ino !== e.ino) return "kept-unverified";
        const text = await sys.fs.readFile(`${e.path}/${RUN_MARKER}`).catch(() => "");
        if (!String(text).split("\n").includes(`run=${runId}`)) return "kept-unverified";
      } else if (e.identity) {
        // Pinned at a confirmed quit: only that same object is removed.
        if (stat.dev !== e.identity.dev || stat.ino !== e.identity.ino) return "kept-unverified";
      } else if (stat.uid !== e.uid || !(stat.birthtimeMs >= e.after)) {
        return "kept-unverified";
      }
      const plist = e.path.endsWith(".plist");
      // cfprefsd caches the domain, so flush it before the file goes, then read both back.
      if (plist) {
        const del = await ops.defaults(["delete", BUNDLE_ID]);
        if (del.code !== 0 && !NOT_FOUND_PREF.test(del.stderr)) return `error: defaults delete exited ${del.code}`;
      }
      await sys.fs.rm(e.path, { recursive: true, force: true });
      if (await sys.fs.lstat(e.path)) return "error: still present";
      if (plist) {
        const read = await ops.defaults(["read", BUNDLE_ID]);
        if (read.code === 0 || !NOT_FOUND_PREF.test(read.stderr)) return "error: preference domain still readable";
      }
      return "removed";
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
      // Account, keychain file identity and search list first; an unconfirmed keychain is left alone.
      if (!ops.keychainReady || !(await ops.keychainReady())) return "kept-unverified";
      const target = [e.keychain, e.service, e.account, e.label];
      const r = await ops.keychain(["delete", ...target]);
      const out = r.stdout.trim();
      if (r.code !== 0 || (out !== "deleted" && out !== "absent")) return `error: keychain helper ${out || r.code}`;
      // The delete status alone is not proof; an attribute-only query must find nothing.
      const back = await ops.keychain(["exists", ...target]);
      if (back.code !== 0 || back.stdout.trim() !== "absent") return `error: read-back ${back.stdout.trim() || back.code}`;
      return out === "deleted" ? "removed" : "absent";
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
    /** The run's private Docker config: only the directory created at preflight, after every Docker removal. */
    async "docker-config"(e) {
      if (e.path !== `${runDir}/docker`) return "kept-unverified";
      const stat = await sys.fs.lstat(e.path);
      if (!stat) return "absent";
      if (stat.symlink || !stat.dir || stat.dev !== e.dev || stat.ino !== e.ino) return "kept-unverified";
      if (!(await markerOwned())) return "kept-unverified";
      await sys.fs.rm(e.path, { recursive: true, force: true });
      return (await sys.fs.lstat(e.path)) ? "error: still present" : "removed";
    },
    async session(e) {
      if (!e.path.startsWith(`${runDir}/`)) return "kept-unverified";
      if (!(await sys.fs.lstat(e.path))) return "absent";
      await sys.fs.rm(e.path, { force: true });
      return (await sys.fs.lstat(e.path)) ? "error: still present" : "removed";
    },
    async lock(e) {
      let text;
      try {
        text = await sys.fs.readFile(e.path);
      } catch (error) {
        return error.code === "ENOENT" ? "absent" : `error: lock unreadable (${error.code ?? error.message})`;
      }
      if (text !== e.content) return "kept-unverified";
      await sys.fs.rm(e.path, { force: true });
      return (await sys.fs.lstat(e.path)) ? "error: still present" : "removed";
    },
  };

  // Session first (no test can start), then processes, then the rest, then the Docker config
  // (no docker call follows it), the lock last.
  const order = (e) => ({ session: 0, process: 1, "docker-config": 2.5, lock: 3 })[e.kind] ?? 2;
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
    /**
     * Idempotent. Runs until nothing new is pending, then reports refused late entries.
     * `hold` (a reason) keeps everything except the session file and in-process listeners:
     * used when the steps may still be running. An app process that is not confirmed
     * stopped likewise holds its dependents, including the account lock.
     */
    cleanup({ hold = null, signal, deadline = Infinity } = {}) {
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
            // With any app dependency registered (a launch, seeded app data or a keychain item),
            // each dependent is removed only after a fresh "no instance at all"; another instance
            // or a failed query keeps it and everything after it, the lock included.
            if (!hold && !appNotStopped && NEEDS_STOPPED_APP.has(e.kind) && entries.some((x) => APP_DEPENDENCIES.has(x.kind))) await instanceState();
            try {
              if (hold && e.kind !== "session" && e.kind !== "listener") status = `held: ${hold}; manual recovery`;
              else if (appNotStopped && NEEDS_STOPPED_APP.has(e.kind)) status = `held: ${appNotStopped}; manual recovery`;
              else status = await removers[e.kind](e, { signal, deadline });
            } catch (error) {
              status = `error: ${error.message}`;
            }
            if (e.kind === "process" && !CLEAN.has(status)) appNotStopped ??= `app pid ${e.pid} not confirmed stopped`;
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
