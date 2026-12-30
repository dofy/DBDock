<p align="center"><img src="src-tauri/icons/128x128.png" alt="DBDock icon" width="120" /></p>

<h1 align="center">DBDock</h1>

<p align="center"><strong>A desktop home for your databases.</strong><br />MySQL · PostgreSQL · SQLite · Redis · MongoDB · Cloudflare D1<br />macOS · Tauri 2 · Rust · React · v1.7.0</p>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a><br />
<a href="https://dbdock.phpz.org/">Website</a> · <a href="https://github.com/dofy/DBDock">GitHub</a> · <a href="https://github.com/dofy/DBDock/releases/download/v1.7.0/DBDock-1.7.0-macos-arm64.dmg">Download DMG (Apple Silicon)</a> · <a href="https://github.com/dofy/DBDock/releases/tag/v1.7.0">Release notes</a> · <a href="https://github.com/dofy/DBDock/issues">Issues</a></p>

<p align="center">
  <img src="https://img.shields.io/badge/Mac-Apple%20Silicon-536b83?style=flat-square" alt="Mac: Apple Silicon" />
  <img src="https://img.shields.io/badge/platform-macOS-354e63?style=flat-square" alt="macOS" />
  <img src="https://img.shields.io/badge/databases-6-5e7d72?style=flat-square" alt="Six supported databases" />
  <img src="https://img.shields.io/badge/tunneling-SSH-9c7452?style=flat-square" alt="SSH tunneling" />
  <img src="https://img.shields.io/badge/editor-Vim%20mode-746b89?style=flat-square" alt="Vim mode" />
</p>

A desktop database client for **MySQL, PostgreSQL, SQLite, Redis, MongoDB and Cloudflare D1**, with SSH tunnelling, connection groups, environment tags and a Vim-capable editor.

> [!WARNING]
> **Upgrade to DBDock 1.6.0 before editing MongoDB documents with `$`-prefixed fields.** Earlier versions could drop sibling fields on save. Version 1.6.0 fixes this issue but cannot restore lost data. MongoDB may still reject writes with top-level `$`-prefixed fields.
>
> Avoid editing documents with numeric field names in a compound `_id`: reordering those fields can change which document matches. A nested `NaN` in a compound `_id` can still prevent saving. The Shell still displays `$numberDouble` and `$numberLong` wrappers.

<p align="center"><img src="docs/images/connections.png" alt="DBDock connection groups and environment tags" width="900" /></p>

<p align="center"><img src="docs/images/new-connection.png" alt="DBDock new connection dialog" width="720" /></p>

> Screenshots show an isolated demo with fictional connections.


## Features

### Connections

- Use the **group tree** to organize connections. Choose a group when editing a connection,
  or drag a folder into another group to move its entire subtree. When deleting a group, choose
  where its connections go. Select multiple cards to move, export or delete them together.
  Dragging a selection shows up to three connection names and the total count.
- **Environment tags** (local / dev / test / staging / production) as badges in the list
  and on session tabs, with filter chips; production connections are outlined in red.
- **Batch health checks** for the current list or selected connections: find missing settings
  and test up to four connections at once. Stop cancels waiting checks while running checks
  finish; the latest result appears on each card. Editing returns to the results; saving clears
  only the edited connection's result. SQLite checks do not create missing files.
- **New connection from URL…** (⇧⌘I) fills an editable draft. Saving creates a new connection and stores the password in Keychain.
- **Import…** (⌘O) detects the format:
  - a DBDock export (`dbdock.connections` JSON, plain or passphrase-encrypted),
  - TablePlus `Connections.plist` (offered directly when TablePlus is installed; groups
    and tags kept; passwords stay in TablePlus),
  - DBeaver `data-sources.json` (folders, types, SSH tunnels),
  - text / `.env` with connection URLs, including pasted batches: `postgres://`, `mysql://`,
    `redis://`, `mongodb+srv://`, `sqlite:///path`, `jdbc:…`. URL passwords go to the
    Keychain; importing the same URL again updates it. URL imports reject `rediss://` because Redis TLS is unsupported.
- **Export…** (⇧⌘E) with or without passwords; with a passphrase the file is encrypted
  (AES-256-GCM, Argon2id key), without one it is plain text and written with mode 0600.

### SSH

- Tunnel through a bastion with **ssh-agent**, a key file or a password. With no key file,
  DBDock tries the agent, then `IdentityFile` from `~/.ssh/config`, then `~/.ssh/id_*`.
- Host keys must already be trusted in `~/.ssh/known_hosts`; unknown, changed, unreadable,
  and certificate host keys are refused. Verify and accept a new host with OpenSSH first.
  The database host is resolved on the SSH server.
- **SSH Hosts** (File menu, ⇧⌘H) manages `~/.ssh/config`: list, add, edit, delete and
  test-login Host blocks, or edit the raw file in the built-in editor. Edits touch only the
  HostName / User / Port / IdentityFile / ProxyJump lines of that block; comments and other
  directives stay as they are, and `config.dbdock-<time>.bak` is written first.
- Connection forms pick hosts from the config, show what an alias resolves to, and offer
  the alias when a typed host / user already matches one.
- ProxyJump is editable but DBDock tunnels do not follow it yet.

### SQL (MySQL, PostgreSQL, SQLite, Cloudflare D1)

- Browse paged table data and sort by column. Combine visual filters with AND or OR, or
  use a SQL WHERE filter on a standard connection. View columns, indexes and foreign keys
  in their own tabs.
- Press ⌘K for saved connections, available databases and schemas, and tables in the sidebar’s
  current schema. Favorites and recent visits stay on this Mac. PostgreSQL and MySQL switches
  open or reuse independent database sessions.
- SQL editor: ⌘T opens a SQL tab and ⌘L focuses an existing SQL editor. ⌘I beautifies the selected SQL or the whole editor with uppercase keywords and dialect-specific identifier quotes.
  ⌘W closes the current tab. When all tabs are closed, press ⌘W again to confirm closing the connection. ⌥⌘W closes the connection directly with confirmation.
  ⌘↵ runs the selection
  or the full statement under the cursor. ⇧⌘↵ runs the whole script. The toolbar saves and loads
  SQL files. Search, preview and load submitted SQL from query history, which stays in memory
  per connection and session database until the app exits. Cancel stops
  a running MySQL or PostgreSQL query except on Supabase transaction poolers. ⌃1–9 select top-level tabs and ⌘1–9 select database tabs. Hold
  the modifier to show their numbers. ⌥⌘←/→ and ⌃⇧Tab / ⌃Tab cycle tabs.
- **Context-aware SQL completion** suggests tables and columns for CTEs,
  subqueries and other schemas, and follows the editor session’s current database or
  search path. After `JOIN … ON`, it suggests conditions from declared foreign keys,
  including composite keys. PostgreSQL and MySQL also suggest declared `ENUM` values.
  At the start of a statement, `se` selects `SELECT` first. After `UPDATE users`, it selects `SET`.
  Press Tab to accept a suggestion. In query templates, Tab and Shift+Tab move between placeholders.
  For common functions, the editor highlights the current argument.
- **Visual execution plans** show the plan for the selection or the statement
  under the cursor. Expand nodes to inspect indexes, conditions and row estimates, or view
  the raw output. **Explain** runs `EXPLAIN` by default, using `EXPLAIN QUERY PLAN` for
  SQLite and D1. On PostgreSQL and MySQL 8.0.21 or later, the separate **Analyze query…**
  action requires confirmation before executing the statement to measure actual rows and timing.
- Grid editing for tables with a primary key: double-click a cell, add / delete rows, set
  NULL, preview the SQL and commit with ⌘S. Updates and deletes check the original row.
  A conflicting change rolls back the entire commit and leaves the edits pending.
- Create tables and edit columns with a SQL preview. The available changes depend on the database engine.
- Import table data from CSV or JSON with a preview, column mapping and atomic append.
  Export a whole table, or export just the rows loaded in the current query result.
- **SQL protection** runs ordinary reads directly on production connections and confirms SQL that
  can modify data or has uncertain effects, as well as grid commits. Choose **Browse only** in connection settings to disable both. Reconnect
  to apply protection changes.
- MySQL sessions send only `SET NAMES` (no sql_mode / time_zone changes), so StarRocks and
  Doris work too.
- **Cloudflare D1** goes through the REST API (Account ID, Database ID, API token with D1
  Edit). D1 rejects `BEGIN`, table-valued pragmas and `sqlite_version()`, so DBDock uses
  `PRAGMA table_info`, hides `_cf_*` tables, and commits grid edits as one atomic request
  with a guard after each UPDATE / DELETE. Queries cannot be cancelled.

The Data view starts at 100 rows per page. Enter an integer from 1 to 1,000 in the footer and press Enter to apply. The footer shows the displayed range and the filtered total when available. After a PostgreSQL or MySQL connection drops, **Reconnect and refresh** reloads the table in place and keeps the open tabs and SQL drafts.

The SQL editor uses a single connection for `USE`, `SET` and transactions. MySQL and
PostgreSQL table browsing uses up to two separate connections, shows committed data, and
does not share the editor session settings or temporary tables.

### Redis

SCAN-based key browser with pattern, typed previews (string / hash / list / set / zset /
stream), TTL, delete, db switch, command console with history.

### MongoDB

Host + port or a `mongodb://` / `mongodb+srv://` URI, options such as
`authSource=admin&tls=true`; over SSH the connection uses `directConnection=true`.
Collections open as tabs with filter / sort / projection in relaxed syntax
(`{ age: { $gt: 18 } }`, `ObjectId("…")`, `ISODate("…")`), table or JSON view, paging,
document edit / insert / delete by `_id`, and indexes. The Shell tab runs
`db.coll.find(...).sort(...).limit(...)`, `aggregate`, `countDocuments`, `distinct`,
`insertOne/Many`, `updateOne/Many`, `replaceOne`, `deleteOne/Many`, `db.runCommand({...})`,
`show dbs|collections` and `use <db>`.

### Editor and app

- **Command palette** (⇧⌘P): search actions to create connections and groups, open a query, connect to a saved connection, or change theme, language and Vim mode. Use ↑/↓ and Enter to choose.
- **Settings** (⌘,): choose a light or dark theme and English, Simplified Chinese, Traditional Chinese, or Japanese. Both follow the system by default. Configure Vim mode and find version, copyright, Help and GitHub.
- **Vim mode** for the SQL editor, Mongo shell, document editor and SSH
  config editor; one Esc also closes an open completion; `:w` saves (runs in the SQL editor
  and shell).
- Native menu for the common actions (File / View / Help), toasts for results, monospaced UI.
- **Help** (⌘?, Help menu, Settings): a bundled, offline page (`public/help.html`) in its
  own window, with search and the selected language; **About DBDock** is an in-app panel with version, GitHub and help.

### SQL workspace

Use the arrow beside a table or view to see its columns without loading rows. Object details next to AI assist shows fields, outgoing foreign keys and indexes. Its picker follows the loaded sidebar list. Filter or load more to find other objects.

In **Data**, click a row number or cell to inspect the whole row on the right. Use **Row details** to reopen it or switch from AI assist or Object details. Edits in the panel and grid share the same pending changes. Check **Preview SQL** before committing with ⌘S.

Press ⇧⌘A to open AI assist. Pin it to keep it open across query and table tabs in this connection. Table tabs use the current table as a reference and put SQL in a new query. Even without a pin, you can switch tabs while AI works and return to the original tab for the reply or review. Closing the assistant or its tab cancels the request. The last draft can show the tables supplied for context. SQL validated means the database resolved that statement at generation time. Review its meaning and any edits before running it.

If Book has a category column, run `SELECT category, COUNT(*) AS n FROM Book GROUP BY category`. Choose Chart and select a label and numeric column. Switching views uses the current result and plots up to the first 100 rows in order. Shares appear for complete nonnegative series with no missing values and a positive sum. Export still uses the table data.

## MCP and AI assist

In the connection editor, choose **MCP access** for each SQL connection you want to share. Existing and imported connections start with access off. Keep DBDock running and select the installed Codex or Claude Code agent in **Settings → MCP** and copy its registration command, or choose JSON for other clients. For an installation in `/Applications`, register it with Codex using this command.

```sh
codex mcp add dbdock -- /Applications/DBDock.app/Contents/MacOS/dbdock --mcp
```

The six tools are `list_connections`, `list_objects`, `describe_table`, `query_sql`, `explain_sql`, and `open_sql_draft`. Query results default to 100 rows (maximum 1,000) with a 256 KiB tool payload limit. SQLite, PostgreSQL and MySQL support parameterized reads. D1 supports metadata, estimated plans and drafts. Browse-only connections allow metadata and drafts.

Press ⌘, to open the settings window alongside your database workspace. In **Settings → AI service**, choose Ollama, OpenAI, DeepSeek, Gemini, Qwen, OpenRouter, Claude or Custom. Fetch models or enter a model ID. Save an optional API key in Keychain. **Test model** sends a small generation request to the configured provider.

In the SQL editor, press ⇧⌘A to open AI assist. Press ⌘↵ to insert SQL in the current query. When the cursor is inside a statement or at its end, the new SQL starts on the following line. Each insertion includes a short SQL comment describing its purpose. Select SQL first to ask for a correction, optimization or explanation. ⌘↵ replaces the selection in one undoable step. Press ⇧⌘↵ to open the generated SQL in a new query and keep the original query and selection. Explanations and validation errors appear in the assistant. For fragments, the model also receives the surrounding statement.

AI first classifies your request, distinguishing table counts from row counts and SQL edits from explanations. A schema-wide table count includes all matching objects even when you select a reference table. DBDock shares relevant schema metadata and you can limit it to one table. You can also ask for empty tables, exact row counts per matching table, the largest tables including ties, or a table’s column definitions. For analytical queries, AI can use declared foreign keys between the tables it inspects. When a status or business metric has a specific meaning, include its stored value or definition in the request. Run the query when ready.

To inspect a draft, choose **Debug → Debug Mode**, then generate it again. The separate console lists requests in time order and filters by category and status. Reopen it with **Debug → Open Debug Console**. Open the AI request to see the model, final system and user prompts, request JSON, and model reply. The log stays in memory and clears when you turn debugging off or quit DBDock.

In SQL draft, try `mock 5 users`. DBDock checks the target table and its foreign keys, then drafts one `INSERT` with five rows. It does not read existing records or create related rows. For a required foreign key, provide an existing value such as `teamId=8` or `teamId='demo'`. Check unique values and parent IDs before running the draft.

### Database chat

Press ⇧⌘A, switch from SQL draft to Chat and send a question with ⌘↵. Try “What tables and views are here?”, “Which fields does Book have?” and then “Which one is its primary key?”. Expand Schema context under an answer to check the actual field names, types, declared foreign keys and index names. Stop cancels the current request and keeps your question.

Chat sends the question, recent conversation and schema metadata to the configured AI provider. Auto-select shares the current schema’s object names and inspects up to four objects per turn. For schemas with more than 500 objects, select a reference table or view. Chat never sends editor contents or data rows automatically and cannot run SQL. To count records, use “Use question in SQL draft” when the draft prompt is empty, review the prompt and generate the SQL yourself.

The last 24 exchanges stay in memory per tab. Up to six recent exchanges within 16 KiB accompany a follow-up. Closing the panel preserves them. Clear chat, closing the tab or changing the schema, reference, service endpoint or model resets the chat. Debug Mode can record the requests and replies.

### Checking drafts and results

Open AI assist (⇧⌘A) and expand Business glossary. Enter one mapping per line, such as `Books = Book` or `Paid = orders.status = paid`. Save the glossary. Mappings belong to the current connection, database and schema. Only matching entries accompany new requests to your AI provider. Keep secrets out of this local text. Remove a mapping by deleting the line and saving.

Use exact table names and simple text equality values without quotes. The app checks referenced objects against the catalog. For a conflict, change the reference table or clarify the question. Copy as SQL comment copies the explanation without executable SQL. Enable Review SQL to check joins, grouping and result limits before insertion. Catalog checks cannot guarantee the business meaning of a query.

Editor tabs share one transaction session. A queued query can be removed without interrupting the active one. MySQL and PostgreSQL support cancelling a running query, except on Supabase transaction poolers. Use port 5432 on the Supabase pooler for session mode and query cancellation. Click the result time to inspect the submitted SQL. Editing the text marks the previous result. Reopen closed query restores up to ten recent tabs during this session. Restore SQL drafts on reconnect is off by default and saves open SQL text locally without results.

Search all table names with space-separated terms, or load more entries. The grid displays at most 5,000 rows per result. Simple unrestricted reads can use a 5,001-row probe. Export result saves the displayed rows. For eligible truncated single reads on MySQL, PostgreSQL and SQLite, Export all rows reruns the original query after confirmation and streams CSV or JSON. Data and session settings can change. Cancel before completion to discard the temporary output. D1 and multi-statement scripts do not offer this option.

## Data

| What | Where |
|---|---|
| Connections, groups | `~/Library/Application Support/xyz.phpz.app.dbdock/` (`connections.json`, `groups.json`) |
| Passwords, tokens, SSH passphrases | macOS Keychain, service `xyz.phpz.app.dbdock`, in the shared credential vault |
| AI service API key | macOS Keychain, service `xyz.phpz.app.dbdock.ai` |
| Settings (theme, language, Vim mode and AI profile) | the app's web storage |

Keychain access depends on the app’s signature. Switching between installed and development builds can trigger a new access prompt. Use the installed app day to day.

The release DMG requires an Apple Silicon Mac running macOS 11 or later. The app uses ad hoc signing and is distributed without Apple notarization.

## License

MIT, see [LICENSE](LICENSE). Database logos are from [Simple Icons](https://simpleicons.org) (CC0); the names are trademarks of their owners.
