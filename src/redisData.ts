import { fmtTtl, type KeyInfo, type KeyValue } from "./api";
import { computeVirtualWindow, computeVisibleRange, type VirtualWindow, type VisibleRange } from "./virtualWindow";

export { computeVirtualWindow, computeVisibleRange, type VirtualWindow, type VisibleRange };

export const REDIS_KEY_ROW_HEIGHT = 28;
export const REDIS_MEMBER_ROW_HEIGHT = 28;
export const DEFAULT_REDIS_DELIMITER = ":";
export const MAX_REDIS_TREE_DEPTH = 64;

/**
 * Split a Redis CLI command line into tokens, respecting single/double quotes
 * and ignoring leading/trailing/repeated whitespace.
 */
export function tokenizeRedisCommand(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      current += ch;
      escaped = false;
      inToken = true;
      continue;
    }
    if (quote) {
      if (ch === "\\" && quote === '"') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
    } else if (ch === "\\") {
      escaped = true;
      inToken = true;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) tokens.push(current);
  return tokens;
}

export interface RedisCommandMeta {
  tokens: string[];
  name: string;
  isSelect: boolean;
  isFlush: boolean;
  isSwapDb: boolean;
  requiresDbRefresh: boolean;
}

/**
 * Inspect parsed Redis CLI command semantics identically to Rust `shell_words::split`
 * so quoted or mixed-case commands like `"SELECT" 3` or `'flushdb'` are recognized.
 */
export function parseRedisCommandMeta(line: string): RedisCommandMeta {
  const tokens = tokenizeRedisCommand(line);
  const name = tokens[0]?.toUpperCase() ?? "";
  const isSelect = name === "SELECT";
  const isFlush = name === "FLUSHALL" || name === "FLUSHDB";
  const isSwapDb = name === "SWAPDB";
  return {
    tokens,
    name,
    isSelect,
    isFlush,
    isSwapDb,
    requiresDbRefresh: isSelect || isFlush || isSwapDb,
  };
}

export type RedisCommandAction = "allow" | "warn" | "confirm";
export type RedisCommandReason = "destructive" | "full-scan" | "server-script" | "admin-mutation";

export interface RedisCommandGuard {
  action: RedisCommandAction;
  reason?: RedisCommandReason;
  command?: string;
}

const ALWAYS_CONFIRM_SINGLE = new Set([
  "FLUSHALL",
  "FLUSHDB",
  "SHUTDOWN",
  "DEBUG",
  "SWAPDB",
]);

const ALWAYS_CONFIRM_TWO_WORD: ReadonlyArray<readonly [string, string]> = [
  ["CONFIG", "SET"],
  ["CONFIG", "REWRITE"],
  ["SCRIPT", "FLUSH"],
  ["CLUSTER", "RESET"],
];

const PROD_CONFIRM_SCRIPT = new Set([
  "EVAL",
  "EVALSHA",
  "FCALL",
]);

const PROD_CONFIRM_ADMIN_TWO_WORD: ReadonlyArray<readonly [string, string]> = [
  ["ACL", "DELUSER"],
  ["MODULE", "UNLOAD"],
];

/**
 * Classify a Redis CLI command strictly per docs/ui-upgrade/spec.md §5 and PR-B9:
 * - Destructive commands require confirmation in ALL environments:
 *   FLUSHALL, FLUSHDB, SHUTDOWN, CONFIG SET, CONFIG REWRITE,
 *   SCRIPT FLUSH, DEBUG, CLUSTER RESET, SWAPDB.
 * - Full-scan commands (KEYS with wildcard pattern such as `KEYS *`, and SMEMBERS),
 *   server-side script commands (EVAL, EVALSHA, FCALL), and administrative mutations
 *   (ACL DELUSER, MODULE UNLOAD) require confirmation ONLY in `production`, and show
 *   a gentle non-blocking inline hint in non-production environments.
 * - Matching is case-insensitive and ignores leading/repeated whitespace & shell quoting.
 */
export function classifyRedisCommand(line: string, env?: string): RedisCommandGuard {
  const tokens = tokenizeRedisCommand(line);
  if (!tokens.length) return { action: "allow" };

  const cmd = tokens[0].toUpperCase();
  const sub = tokens[1]?.toUpperCase();

  if (ALWAYS_CONFIRM_SINGLE.has(cmd)) {
    return { action: "confirm", reason: "destructive", command: cmd };
  }

  if (sub) {
    for (const [first, second] of ALWAYS_CONFIRM_TWO_WORD) {
      if (cmd === first && sub === second) {
        return { action: "confirm", reason: "destructive", command: `${first} ${second}` };
      }
    }
  }

  const isProd = env === "production";

  if (cmd === "KEYS") {
    const pattern = tokens[1] ?? "";
    if (pattern.includes("*") || pattern.includes("?") || pattern.includes("[")) {
      return {
        action: isProd ? "confirm" : "warn",
        reason: "full-scan",
        command: `KEYS ${pattern}`,
      };
    }
  }

  if (cmd === "SMEMBERS") {
    return {
      action: isProd ? "confirm" : "warn",
      reason: "full-scan",
      command: "SMEMBERS",
    };
  }

  if (PROD_CONFIRM_SCRIPT.has(cmd)) {
    return {
      action: isProd ? "confirm" : "warn",
      reason: "server-script",
      command: cmd,
    };
  }

  if (sub) {
    for (const [first, second] of PROD_CONFIRM_ADMIN_TWO_WORD) {
      if (cmd === first && sub === second) {
        return {
          action: isProd ? "confirm" : "warn",
          reason: "admin-mutation",
          command: `${first} ${second}`,
        };
      }
    }
  }

  return { action: "allow" };
}

/** Fast deterministic key merge + deduplication + sort (avoids slow localeCompare on 2000+ keys). */
export function mergeRedisKeys(existing: KeyInfo[], incoming: KeyInfo[], reset: boolean): KeyInfo[] {
  const map = new Map<string, KeyInfo>();
  if (!reset) {
    for (const item of existing) map.set(item.id, item);
  }
  for (const item of incoming) map.set(item.id, item);
  return [...map.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface RedisTreeFolder {
  kind: "folder";
  path: string;
  name: string;
  depth: number;
  keyCount: number;
  folders: RedisTreeFolder[];
  keys: KeyInfo[];
}

export type RedisFlatRow =
  | { kind: "folder"; id: string; path: string; parentPath: string | null; name: string; depth: number; keyCount: number; expanded: boolean }
  | { kind: "key"; id: string; parentPath: string | null; key: KeyInfo; label: string; depth: number };

interface MutableFolder {
  path: string;
  name: string;
  depth: number;
  keyCount: number;
  folderMap: Map<string, MutableFolder>;
  keys: KeyInfo[];
}

/**
 * Build a hierarchical prefix tree iteratively from flat Redis keys using
 * `delimiter` (default ":"), bounded to `MAX_REDIS_TREE_DEPTH` so keys with
 * thousands of delimiters never overflow the call stack.
 */
export function buildRedisPrefixTree(
  keys: KeyInfo[],
  delimiter = DEFAULT_REDIS_DELIMITER,
  maxDepth = MAX_REDIS_TREE_DEPTH,
): RedisTreeFolder {
  const root: MutableFolder = {
    path: "",
    name: "",
    depth: -1,
    keyCount: 0,
    folderMap: new Map(),
    keys: [],
  };

  for (const item of keys) {
    root.keyCount++;
    if (!delimiter || !item.key.includes(delimiter)) {
      root.keys.push(item);
      continue;
    }

    const parts = item.key.split(delimiter);
    let node = root;
    let prefix = "";
    const limit = Math.min(parts.length - 1, maxDepth);
    for (let i = 0; i < limit; i++) {
      const seg = parts[i];
      if (!seg) break;
      prefix = prefix ? `${prefix}${delimiter}${seg}` : seg;
      let child = node.folderMap.get(seg);
      if (!child) {
        child = {
          path: prefix,
          name: seg,
          depth: node.depth + 1,
          keyCount: 0,
          folderMap: new Map(),
          keys: [],
        };
        node.folderMap.set(seg, child);
      }
      child.keyCount++;
      node = child;
    }
    node.keys.push(item);
  }

  // Iterative post-order finalization (no recursion).
  const outRoot: RedisTreeFolder = {
    kind: "folder",
    path: root.path,
    name: root.name,
    depth: root.depth,
    keyCount: root.keyCount,
    folders: [],
    keys: [...root.keys].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
  const stack: Array<{ src: MutableFolder; dst: RedisTreeFolder }> = [{ src: root, dst: outRoot }];
  while (stack.length > 0) {
    const { src, dst } = stack.pop()!;
    const sortedChildren = [...src.folderMap.values()].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const childSrc of sortedChildren) {
      const childDst: RedisTreeFolder = {
        kind: "folder",
        path: childSrc.path,
        name: childSrc.name,
        depth: childSrc.depth,
        keyCount: childSrc.keyCount,
        folders: [],
        keys: [...childSrc.keys].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
      };
      dst.folders.push(childDst);
      stack.push({ src: childSrc, dst: childDst });
    }
  }

  return outRoot;
}

/** Flatten visible rows of a Redis prefix tree iteratively based on `expandedPaths`. */
export function flattenRedisTree(
  root: RedisTreeFolder,
  expandedPaths: ReadonlySet<string>,
  delimiter = DEFAULT_REDIS_DELIMITER,
): RedisFlatRow[] {
  const rows: RedisFlatRow[] = [];
  type Frame =
    | { kind: "folder-body"; folder: RedisTreeFolder; parentPath: string | null }
    | { kind: "folder-entry"; folder: RedisTreeFolder; parentPath: string | null }
    | { kind: "leaf-keys"; folder: RedisTreeFolder; parentPath: string | null };

  const stack: Frame[] = [{ kind: "folder-body", folder: root, parentPath: null }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === "folder-entry") {
      const sub = frame.folder;
      const expanded = expandedPaths.has(sub.path);
      rows.push({
        kind: "folder",
        id: `folder:${sub.path}`,
        path: sub.path,
        parentPath: frame.parentPath,
        name: sub.name,
        depth: sub.depth,
        keyCount: sub.keyCount,
        expanded,
      });
      if (expanded) {
        stack.push({ kind: "folder-body", folder: sub, parentPath: sub.path });
      }
    } else if (frame.kind === "leaf-keys") {
      const { folder, parentPath } = frame;
      const keyPrefix = folder.path ? `${folder.path}${delimiter}` : "";
      for (const item of folder.keys) {
        const suffix = keyPrefix && item.key.startsWith(keyPrefix) ? item.key.slice(keyPrefix.length) : item.key;
        rows.push({
          kind: "key",
          id: item.id,
          parentPath,
          key: item,
          label: suffix || item.key,
          depth: folder.depth + 1,
        });
      }
    } else {
      const { folder, parentPath } = frame;
      if (folder.keys.length > 0) {
        stack.push({ kind: "leaf-keys", folder, parentPath });
      }
      for (let i = folder.folders.length - 1; i >= 0; i--) {
        stack.push({ kind: "folder-entry", folder: folder.folders[i], parentPath });
      }
    }
  }

  return rows;
}

/** Collect all folder paths iteratively in a prefix tree (for expand-all). */
export function collectRedisFolderPaths(root: RedisTreeFolder): string[] {
  const paths: string[] = [];
  const stack: RedisTreeFolder[] = [...root.folders].reverse();
  while (stack.length > 0) {
    const folder = stack.pop()!;
    paths.push(folder.path);
    for (let i = folder.folders.length - 1; i >= 0; i--) {
      stack.push(folder.folders[i]);
    }
  }
  return paths;
}

/** Flatten keys into flat virtualized list rows (same shape as tree rows). */
export function flattenRedisFlat(keys: KeyInfo[]): RedisFlatRow[] {
  return keys.map((item) => ({
    kind: "key",
    id: item.id,
    parentPath: null,
    key: item,
    label: item.key,
    depth: 0,
  }));
}

/** Format Redis TTL while localizing expired keys (`-2`) without altering api.ts `fmtTtl`. */
export function formatRedisTtl(ttl: number, expiredLabel: string): string {
  if (ttl === -2) return expiredLabel;
  return fmtTtl(ttl);
}

const REDIS_KEY_MISSING_RE = /^(?:(?:Error:\s*)?key [\s\S]* does not exist|(?:ERR\s+)?no such key)$/i;

/** Detect backend errors indicating a Redis key expired or was deleted. */
export function isRedisKeyMissingError(error: unknown): boolean {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : String(error ?? "");
  const raw = text.replace(/^\s+|\s+$/g, "");
  return REDIS_KEY_MISSING_RE.test(raw);
}

/** Serialize a Redis key's value cleanly for clipboard copy. */
export function formatKeyValueForCopy(kv: KeyValue): string {
  if (kv.type === "string") return typeof kv.value === "string" ? kv.value : String(kv.value ?? "");
  return JSON.stringify(kv.value, null, 2);
}

/** Convert a compound Redis value into table rows and optionally filter by query. */
export function extractCompoundRows(kv: KeyValue): string[][] | null {
  const v = kv.value as never;
  switch (kv.type) {
    case "hash":
      return v as [string, string][];
    case "zset":
      return (v as [string, number][]).map(([m, s]) => [m, String(s)]);
    case "list":
    case "set":
      return (v as string[]).map((x, i) => [String(i), x]);
    case "stream":
      return (v as [string, string[]][]).map(([id, fields]) => [
        id,
        fields
          .reduce<string[]>(
            (acc, x, i) => (i % 2 ? [...acc.slice(0, -1), `${acc[acc.length - 1]}=${x}`] : [...acc, x]),
            [],
          )
          .join("  "),
      ]);
    default:
      return null;
  }
}

export function filterCompoundRows(rows: string[][], query: string): string[][] {
  const needle = query.trim().toLowerCase();
  if (!needle) return rows;
  return rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(needle)));
}
