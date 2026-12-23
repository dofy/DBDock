// The only module that touches processes, files, sockets and the terminal.
// cli.mjs imports it dynamically, and only for `run`.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { openSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import { pgFixtureFeed } from "./pgfixture.mjs";

export function createSystem() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const minimalEnv = () => ({ PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: process.env.HOME, LANG: "en_US.UTF-8" });
  return {
    env: process.env,
    platform: process.platform,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    proc: process,
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes).toString("hex"),
    userInfo: () => userInfo(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    out: (line) => process.stdout.write(`${line}\n`),
    prompt: (question) => rl.question(question),
    close: () => rl.close(),

    exec(cmd, args, { env, input, timeoutMs = 120000 } = {}) {
      return new Promise((resolve) => {
        const child = spawn(cmd, args, { env: env ?? minimalEnv(), shell: false, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("error", (error) => {
          clearTimeout(timer);
          resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: code ?? 1, stdout, stderr });
        });
        if (input !== undefined) child.stdin.end(input);
      });
    },

    async spawnApp(exe, { env, logPath }) {
      const fd = openSync(logPath, "a", 0o600);
      const child = spawn(exe, [], { env, shell: false, stdio: ["ignore", fd, fd] });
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
      const r = await this.exec("ps", ["-o", "comm=", "-p", String(pid)]);
      return r.stdout.trim();
    },

    async kill(pid, signal) {
      process.kill(pid, signal);
    },

    fs: {
      exists: (p) => fsp.access(p).then(() => true, () => false),
      readFile: (p) => fsp.readFile(p, "utf8"),
      writeFile: (p, data) => fsp.writeFile(p, data, { mode: 0o600 }),
      mkdir: (p, opts) => fsp.mkdir(p, opts),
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

    readBanner(port, timeoutMs) {
      return new Promise((resolve) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        let data = "";
        const done = (value) => {
          socket.destroy();
          resolve(value);
        };
        socket.setTimeout(timeoutMs, () => done(data));
        socket.on("data", (d) => {
          data += d;
          if (data.includes("\n")) done(data.split("\n")[0]);
        });
        socket.on("error", () => done(""));
      });
    },

    fakePostgres: () => fakePostgres(),
  };
}

/** Loopback PostgreSQL stand-in: counts connections and records cleartext passwords, then refuses. */
export function fakePostgres() {
  const stats = { accepts: 0, passwords: [] };
  const sockets = new Set();
  const server = createServer((socket) => {
    stats.accepts++;
    sockets.add(socket);
    socket.setTimeout(10000, () => socket.destroy());
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const state = { buffer: Buffer.alloc(0), stage: "startup" };
    socket.on("data", (chunk) => {
      const { replies, password, end } = pgFixtureFeed(state, chunk);
      if (password !== undefined) stats.passwords.push(password);
      for (const reply of replies) socket.write(reply);
      if (end) socket.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        stats: () => ({ accepts: stats.accepts, passwords: [...stats.passwords] }),
        close: () => new Promise((done) => {
          for (const s of sockets) s.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}
