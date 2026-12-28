// One readline per question: the terminal never stays in raw mode between
// prompts, and Ctrl+C typed into a prompt still becomes a real SIGINT.
import { createInterface } from "node:readline";

/** Resolves with the typed line, or null on timeout, abort, EOF or Ctrl+C. */
export function ask({ input, output, question, signal, timeoutMs, onInterrupt, literal = false }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    // A literal confirmation uses the cooked TTY, without readline's persistent keypress decoder.
    const rl = createInterface({ input, output, terminal: !literal && Boolean(input.isTTY && output.isTTY) });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      rl.close();
      resolve(value);
    };
    const onAbort = () => finish(null);
    if (signal?.aborted) return finish(null);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs) timer = setTimeout(() => finish(null), timeoutMs);
    rl.on("SIGINT", () => {
      finish(null);
      onInterrupt?.("SIGINT");
    });
    rl.on("close", () => finish(null));
    rl.question(question, (answer) => finish(literal && input.readableEnded ? null : answer));
  });
}
