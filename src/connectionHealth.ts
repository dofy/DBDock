import type { ConnectionConfig } from "./api";

export type ConnectionCheckResult = { status: "waiting" | "running" | "ok" | "error"; error?: string };

/** Count only results belonging to the currently displayed connections. */
export function summarizeHealth(ids: readonly string[], results: Readonly<Record<string, ConnectionCheckResult>>) {
  const visible = ids.map((id) => results[id]).filter((result): result is ConnectionCheckResult => !!result);
  const connected = visible.filter((result) => result.status === "ok").length;
  const failed = visible.filter((result) => result.status === "error").length;
  return { tested: connected + failed, connected, failed };
}

/** Only flag settings that cannot be used; blank host/port use app defaults. */
export function configurationIssues(c: ConnectionConfig): string[] {
  return configurationFields(c).map(issue => issue.message);
}

export function configurationFields(c: ConnectionConfig) {
  const issues: { field: string; message: string }[] = [];
  if (c.kind === "sqlite" && !c.file.trim()) issues.push({ field: "file", message: "SQLite file is required" });
  if (c.kind === "d1") {
    if (!c.cfAccountId.trim()) issues.push({ field: "account", message: "Cloudflare account ID is required" });
    if (!c.database.trim()) issues.push({ field: "database", message: "Cloudflare database ID is required" });
  }
  if (c.kind === "redis" && (!Number.isInteger(c.redisDb) || c.redisDb < 0)) issues.push({ field: "redisDb", message: "Redis database index must be a non-negative integer" });
  const network = c.kind !== "sqlite" && c.kind !== "d1";
  const mongoUri = c.kind === "mongodb" && /^mongodb(?:\+srv)?:\/\//i.test(c.host.trim());
  if (network && !mongoUri && (!Number.isInteger(c.port) || c.port < 0 || c.port > 65535)) issues.push({ field: "port", message: "Database port must be between 1 and 65535, or empty for default" });
  if (network && c.ssh.enabled) {
    if (!c.ssh.host.trim()) issues.push({ field: "sshHost", message: "SSH host is required" });
    if (!Number.isInteger(c.ssh.port) || c.ssh.port < 0 || c.ssh.port > 65535) issues.push({ field: "sshPort", message: "SSH port must be between 1 and 65535, or empty for default" });
    if (mongoUri) issues.push({ field: "host", message: "With SSH, enter the MongoDB host and port separately" });
  }
  return issues;
}
