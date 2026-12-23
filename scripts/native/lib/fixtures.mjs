// Synthetic data and the exact outputs the app must produce from it.

export const COLUMNS = ["id", "label", "qty", "note"];
export const ROW_COUNT = 1200;
export const FILTER_SQL = "qty >= 50";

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

export const filterMatches = (row) => row[2] >= 50;

// Mirrors src/gridSelection.ts serializeSelectionToTsv.
function tsvCell(value) {
  const raw = value === null || value === undefined ? "" : String(value);
  return /[\t\r\n"]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

export function tsv(rows, from = 0, to = COLUMNS.length - 1) {
  return rows.map((row) => row.slice(from, to + 1).map(tsvCell).join("\t")).join("\n");
}

export function expectedOutputs(nonce) {
  const rows = syntheticRows();
  const byId = (...ids) => ids.map((id) => rows[id - 1]);
  return {
    clipboard: {
      sentinel: `dbdock-native-sentinel-${nonce}`,
      url: `postgres://native@127.0.0.1:9/native_${nonce}`,
      "rows-1-3": tsv(byId(1, 3)),
      "rows-1-2-3": tsv(byId(1, 2, 3)),
      "range-2-4": tsv(byId(2, 3, 4), 1, 2),
    },
    json: {
      "selection-1-3": { columns: COLUMNS, rows: byId(1, 2, 3) },
    },
    filtered: {
      columns: COLUMNS,
      ids: rows.filter(filterMatches).map((row) => row[0]),
    },
    attest: {
      "url-database": [`native_${nonce}`],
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

export function syntheticConnections({ runId, nonce, sqliteFile, listenerPort, redisPort }) {
  const base = { color: "", env: "", group: "", options: "", user: "", database: "", file: "", host: "", port: 0 };
  const all = {
    sqlite: { ...base, id: `native-sqlite-${runId}`, name: `Native SQLite ${nonce}`, kind: "sqlite", file: sqliteFile },
    "pg-listener": {
      ...base,
      id: `native-pg-${runId}`,
      name: `Native N3 ${nonce}`,
      kind: "postgres",
      host: "127.0.0.1",
      port: listenerPort,
      user: "native",
      database: "native",
    },
    redis: { ...base, id: `native-redis-${runId}`, name: `Native Redis ${nonce}`, kind: "redis", host: "127.0.0.1", port: redisPort },
  };
  return all;
}

// Matches src-tauri/src/store.rs Vault { version: 1, secrets }.
export function syntheticVault(connectionId, password) {
  return JSON.stringify({ version: 1, secrets: { [connectionId]: { password, ssh_password: null, ssh_passphrase: null } } });
}
