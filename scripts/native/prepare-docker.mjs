// Standalone owner provisioning only. No item, grant or automatic follow-up.
import { IMAGES } from "./lib/items.mjs";

const usage = `After separate owner approval, choose exactly one:
  node scripts/native/prepare-docker.mjs --approved version
  node scripts/native/prepare-docker.mjs --approved pull <${[IMAGES.pg, IMAGES.mysql, IMAGES.mongo, IMAGES.redis].join("|")}>
  node scripts/native/prepare-docker.mjs --approved build-sshd`;

export async function main(argv, { out = console.log, loadRuntime = defaultRuntime } = {}) {
  if (!argv.length || (argv.length === 1 && argv[0] === "--help")) {
    out(usage);
    return 0;
  }
  const { prepareDocker, sys } = await loadRuntime();
  const code = await prepareDocker(sys, argv).catch(() => 1);
  if (code === 2) out(usage);
  out(`Preparation exit=${code}`);
  return code;
}

async function defaultRuntime() {
  const { prepareDocker } = await import("./lib/runner.mjs");
  const { createSystem } = await import("./lib/sys.mjs");
  return { prepareDocker, sys: createSystem() };
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
