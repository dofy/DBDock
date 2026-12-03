import { invoke as nativeInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

let recording = false;

// The native menu owns the recording state. A newly opened window also needs
// the current value if debugging was enabled before its listener was installed.
export async function observeDebugMode() {
  let revision = 0;
  await listen<boolean>("debug-mode-changed", ({ payload }) => {
    revision++;
    recording = payload;
  });
  const before = revision;
  const enabled = await nativeInvoke<boolean>("debug_log_enabled");
  if (revision === before) recording = enabled;
}

export function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  if (!recording) return nativeInvoke<T>(command, args, options);
  const ticket = nativeInvoke<number | null>("debug_log_ipc_begin", { command }).catch(() => null);
  const request = nativeInvoke<T>(command, args, options);
  const finish = async (ok: boolean) => {
    const id = await ticket;
    if (id != null) await nativeInvoke("debug_log_ipc_finish", { id, ok });
  };
  // Logging must neither delay requests nor change their result.
  void request.then(() => finish(true), () => finish(false)).catch(() => {});
  return request;
}
