// The only module that touches processes, files and sockets (prompt.mjs owns the
// terminal). cli.mjs imports it dynamically, and only for `run`.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants, openSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { userInfo } from "node:os";
import { ask } from "./prompt.mjs";
import { pgFixtureFeed } from "./pgfixture.mjs";

const within = (promise, ms) => Promise.race([promise.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);

export function createSystem({ stdin = process.stdin, stdout = process.stdout } = {}) {
  // Every child runs in its own process group so a timeout or abort stops its whole subtree.
  const children = new Map();
  const minimalEnv = () => ({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME, LANG: "en_US.UTF-8" });
  const signalGroup = (pid, signal) => {
    try {
      process.kill(-pid, signal);
    } catch {
      // Already gone.
    }
  };
  const stop = async (pid, closed) => {
    signalGroup(pid, "SIGTERM");
    if (await within(closed, 5000)) return;
    signalGroup(pid, "SIGKILL");
    await within(closed, 2000);
  };

  const sys = {
    env: process.env,
    platform: process.platform,
    isTTY: Boolean(stdin.isTTY && stdout.isTTY),
    proc: process,
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes).toString("hex"),
    userInfo: () => userInfo(),
    sleep: (ms, signal) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    }),
    out: (line) => stdout.write(`${line}\n`),
    prompt: (question, { signal, timeoutMs, literal } = {}) => ask({
      input: stdin, output: stdout, question, signal, timeoutMs, literal,
      onInterrupt: (name) => process.kill(process.pid, name),
    }),

    exec(cmd, args, { argv0, env, input, timeoutMs = 120000, signal } = {}) {
      return new Promise((resolve) => {
        if (signal?.aborted) return resolve({ code: 130, stdout: "", stderr: "aborted before start", aborted: true });
        // No time left (the caller capped the limit at the grant's deadline): nothing starts.
        if (!(timeoutMs > 0)) return resolve({ code: 124, stdout: "", stderr: "no time left", timedOut: true });
        const child = spawn(cmd, args, {
          argv0, env: env ?? minimalEnv(), shell: false, detached: true,
          stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        let aborted = false;
        const closed = new Promise((r) => {
          child.once("close", (code) => r(code));
          child.once("error", (error) => {
            stderr += error.message;
            r(null);
          });
        });
        if (child.pid) children.set(child.pid, closed);
        const timer = setTimeout(() => {
          timedOut = true;
          stop(child.pid, closed);
        }, timeoutMs);
        const onAbort = () => {
          aborted = true;
          stop(child.pid, closed);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        if (input !== undefined) {
          child.stdin.on("error", () => {});
          child.stdin.end(input);
        }
        closed.then((code) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          children.delete(child.pid);
          resolve({ code: timedOut ? 124 : aborted ? 130 : code ?? 127, stdout, stderr, timedOut, aborted });
        });
      });
    },

    /** Stops every running child subtree and waits for it; returns PIDs that would not exit. */
    async killAll() {
      await Promise.all([...children].map(([pid, closed]) => stop(pid, closed)));
      return [...children.keys()];
    },

    async spawnApp(exe, { env, logPath, signal }) {
      if (signal?.aborted) return null;
      const fd = openSync(logPath, "a", 0o600);
      const child = spawn(exe, [], { env, shell: false, detached: true, stdio: ["ignore", fd, fd] });
      child.unref();
      return child.pid;
    },

    async isAlive(pid) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return error.code === "EPERM";
      }
    },

    async processPath(pid) {
      const r = await sys.exec("ps", ["-o", "comm=", "-p", String(pid)]);
      return r.code === 0 ? r.stdout.trim() : "";
    },

    async kill(pid, signal) {
      process.kill(pid, signal);
    },

    fs: {
      /** null when the path does not exist; other errors propagate. */
      async lstat(p) {
        try {
          const s = await fsp.lstat(p);
          return {
            symlink: s.isSymbolicLink(), dir: s.isDirectory(), file: s.isFile(), socket: s.isSocket(), mode: s.mode & 0o777,
            uid: s.uid, dev: s.dev, ino: s.ino, birthtimeMs: s.birthtimeMs, nlink: s.nlink, size: s.size, ctimeMs: s.ctimeMs,
          };
        } catch (error) {
          if (error.code === "ENOENT") return null;
          throw error;
        }
      },
      /** Canonical path, or null when it does not exist; other errors propagate. */
      async realpath(p) {
        try {
          return await fsp.realpath(p);
        } catch (error) {
          if (error.code === "ENOENT") return null;
          throw error;
        }
      },
      exists: async (p) => (await sys.fs.lstat(p)) !== null,
      async isExecutable(p) {
        try {
          await fsp.access(p, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      },
      readFile: (p) => fsp.readFile(p, "utf8"),
      openNoFollow: (p) => fsp.open(p, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
      async hashFile(p) {
        return createHash("sha256").update(await fsp.readFile(p)).digest("hex");
      },
      writeFile: (p, data) => fsp.writeFile(p, data, { mode: 0o600 }),
      writeFileExclusive: (p, data) => fsp.writeFile(p, data, { mode: 0o600, flag: "wx" }),
      mkdir: (p, opts) => fsp.mkdir(p, opts),
      mkdirExclusive: (p) => fsp.mkdir(p, { mode: 0o700 }),
      readdir: (p) => fsp.readdir(p),
      rm: (p, opts) => fsp.rm(p, opts),
      chmod: (p, mode) => fsp.chmod(p, mode),
    },

    async sqliteSeed(path, { create, insert, rows }) {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path);
      try {
        db.exec(create);
        const stmt = db.prepare(insert);
        db.exec("BEGIN");
        for (const row of rows) stmt.run(...row);
        db.exec("COMMIT");
        return db.prepare("SELECT COUNT(*) AS n FROM native_items").get().n;
      } finally {
        db.close();
      }
    },

    // Read-only: compares what is stored with what the grid shows, never writes.
    async sqliteRows(path) {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        return db.prepare("SELECT id, label, qty, note FROM native_items ORDER BY id").all().map((r) => [r.id, r.label, r.qty, r.note]);
      } finally {
        db.close();
      }
    },

    readBanner(port, timeoutMs) {
      return new Promise((resolve) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        let data = "";
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          socket.destroy();
          resolve(data.split("\n")[0].trim());
        };
        socket.setTimeout(timeoutMs, done);
        socket.on("data", (d) => {
          data += d;
          if (data.includes("\n")) done();
        });
        socket.on("end", done);
        socket.on("close", done);
        socket.on("error", done);
      });
    },

    fakePostgres: (message) => fakePostgres(message),
    closingListener: () => closingListener(),
  };
  return sys;
}

function listen(server, stats, sockets) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        stats: () => ({ accepts: stats.accepts, passwords: [...(stats.passwords ?? [])] }),
        close: () => new Promise((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

/**
 * Loopback PostgreSQL stand-in: counts connections, keeps received passwords in memory, then refuses.
 * Each connection keeps the message current when it was accepted, so a late connection from an
 * earlier phase cannot show a later phase's challenge.
 */
export async function fakePostgres(message) {
  const stats = { accepts: 0, passwords: [] };
  const sockets = new Set();
  let current = message;
  const server = createServer((socket) => {
    stats.accepts++;
    sockets.add(socket);
    socket.setTimeout(10000, () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const state = { buffer: Buffer.alloc(0), stage: "startup", message: current };
    socket.on("data", (chunk) => {
      const { replies, password, end } = pgFixtureFeed(state, chunk);
      if (password !== undefined) stats.passwords.push(password);
      for (const reply of replies) socket.write(reply);
      if (end) socket.end();
    });
  });
  const listener = await listen(server, stats, sockets);
  return { ...listener, setMessage: (next) => (current = next) };
}

/** Loopback endpoint that accepts and immediately closes, for a synthetic connection error. */
export function closingListener() {
  const stats = { accepts: 0 };
  const sockets = new Set();
  const server = createServer((socket) => {
    stats.accepts++;
    socket.on("error", () => {});
    socket.destroy();
  });
  return listen(server, stats, sockets);
}
