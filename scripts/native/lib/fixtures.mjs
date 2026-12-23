// Synthetic data and the exact outputs the app must produce from it.
import { createHash } from "node:crypto";

export const COLUMNS = ["id", "label", "qty", "note"];
export const ROW_COUNT = 1200;
export const FILTER_RANGE = [40, 55];

export function syntheticRows(count = ROW_COUNT) {
  const rows = [];
  for (let id = 1; id <= count; id++) {
    const label = id === 2 ? 'tab\there "q"' : `item-${String(id).padStart(4, "0")}`;
    const qty = (id * 37) % 101;
    const note = id % 10 === 0 ? null : `note-${id}`;
    rows.push([id, label, qty, note]);
  }
  return rows;
}

/** Pronounceable so VoiceOver reads it as one word; drawn fresh per run. */
export function challengeWord(hex) {
  const consonants = "bdfgklmnprstvz";
  const vowels = "aeiou";
  let word = "";
  for (let i = 0; i < 3; i++) {
    const a = parseInt(hex.slice(i * 4, i * 4 + 2), 16);
    const b = parseInt(hex.slice(i * 4 + 2, i * 4 + 4), 16);
    word += consonants[a % consonants.length] + vowels[b % vowels.length];
  }
  return word;
}

export const filterThreshold = (hex) => FILTER_RANGE[0] + (parseInt(hex.slice(0, 4), 16) % (FILTER_RANGE[1] - FILTER_RANGE[0] + 1));
export const filterSql = (k) => `qty >= ${k}`;

// Mirrors src/gridSelection.ts serializeSelectionToTsv.
function tsvCell(value) {
  const raw = value === null || value === undefined ? "" : String(value);
  return /[\t\r\n"]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

export function tsv(rows, from = 0, to = COLUMNS.length - 1) {
  return rows.map((row) => row.slice(from, to + 1).map(tsvCell).join("\t")).join("\n");
}

// Mirrors src/sqlResultExport.ts serializeResult(…, "csv"), which export selection writes.
function csvCell(cell) {
  if (cell === null) return "";
  let value = String(cell);
  if (typeof cell === "string" && /^(?:[\t\r\n]|\s*[=+@-])/.test(cell)) value = "'" + value;
  return '"' + value.replace(/"/g, '""') + '"';
}

export function csv(columns, rows) {
  return [columns, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/** Values the N2 operator stages; the edit carries a per-run word so no earlier output can match. */
export function stagedValues(nonce) {
  const word = challengeWord(createHash("sha256").update(`staged:${nonce}`).digest("hex"));
  return { edit: `edited,"${word}"`, insert: "=new" };
}

export function expectedOutputs({ nonce, filterK }) {
  const rows = syntheticRows();
  const byId = (...ids) => ids.map((id) => rows[id - 1]);
  const staged = stagedValues(nonce);
  const editedRow1 = [rows[0][0], staged.edit, rows[0][2], rows[0][3]];
  // Untouched cells of a staged new row are DEFAULT and export as null.
  const insertedRow = [null, staged.insert, null, null];
  return {
    staged,
    clipboard: {
      sentinel: `dbdock-native-sentinel-${nonce}`,
      filter: filterSql(filterK),
      "rows-1-3": tsv(byId(1, 3)),
      "rows-1-2-3": tsv(byId(1, 2, 3)),
      "range-2-4": tsv(byId(2, 3, 4), 1, 2),
      "staged-rows-1-3": tsv([editedRow1, rows[2]]),
    },
    json: {
      "selection-1-3": { columns: COLUMNS, rows: byId(1, 2, 3) },
    },
    csv: {
      // label..note of ids 2–10: tab and quotes in id 2, NULL note in id 10, id column excluded.
      "range-2-10": csv(COLUMNS.slice(1), byId(2, 3, 4, 5, 6, 7, 8, 9, 10).map((row) => row.slice(1))),
      // CHANGELOG #31: staged edits and new rows are exported, rows marked for deletion (id 2) are not.
      "staged-rows": csv(COLUMNS, [editedRow1, rows[2], insertedRow]),
    },
    // Full rows, not just ids, so a wrong column or value mapping fails.
    filtered: { columns: COLUMNS, rows: rows.filter((row) => row[2] >= filterK) },
    seed: {
      "selection.csv": `dbdock-native-seed-${nonce}\n`,
    },
  };
}

export function sqliteSeedStatements(rows = syntheticRows()) {
  return {
    create: "CREATE TABLE native_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL, qty INTEGER NOT NULL, note TEXT)",
    insert: "INSERT INTO native_items (id, label, qty, note) VALUES (?, ?, ?, ?)",
    rows,
  };
}

export function syntheticConnections({ runId, words, sqliteFile, listenerPort, redisPort, downPort }) {
  const base = { color: "", env: "", group: "", options: "", user: "", database: "", file: "", host: "", port: 0 };
  return {
    sqlite: { ...base, id: `native-sqlite-${runId}`, name: `Native SQLite ${words.sqlite}`, kind: "sqlite", file: sqliteFile },
    "pg-listener": {
      ...base,
      id: `native-pg-${runId}`,
      name: `Native N3 ${words.pg}`,
      kind: "postgres",
      host: "127.0.0.1",
      port: listenerPort,
      user: "native",
      database: "native",
    },
    redis: { ...base, id: `native-redis-${runId}`, name: `Native Redis ${words.redis}`, kind: "redis", host: "127.0.0.1", port: redisPort },
    down: { ...base, id: `native-down-${runId}`, name: `Native Down ${words.down}`, kind: "redis", host: "127.0.0.1", port: downPort },
  };
}

/**
 * Matches src-tauri/src/store.rs Vault { version: 1, secrets }. Every listed
 * connection gets an entry so the app never falls back to legacy per-field
 * lookups or rewrites the vault.
 */
export function syntheticVault(entries) {
  const secrets = {};
  for (const [id, password] of Object.entries(entries)) secrets[id] = { password, ssh_password: null, ssh_passphrase: null };
  return JSON.stringify({ version: 1, secrets });
}
