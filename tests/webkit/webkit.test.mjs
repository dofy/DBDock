import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "vite";

const exec = promisify(execFile);
const macOS = process.platform === "darwin";
// Match Runner.swift two-phase budgets (20s startup/load + 12s execution) plus bounded teardown margin.
const WEBKIT_STARTUP_TIMEOUT_MS = 20_000;
const WEBKIT_EXECUTION_TIMEOUT_MS = 12_000;
const WEBKIT_PROCESS_TIMEOUT_MARGIN_MS = 10_000;
const WEBKIT_PROCESS_TIMEOUT_MS =
  WEBKIT_STARTUP_TIMEOUT_MS + WEBKIT_EXECUTION_TIMEOUT_MS + WEBKIT_PROCESS_TIMEOUT_MARGIN_MS;
let scratch, runner, server;

// Share compilation and static assets only. Each case gets a new process,
// WKWebView and nonpersistent data store, including when filtered by name.
if (macOS) {
  before(async () => {
    scratch = await mkdtemp(join(tmpdir(), "dbdock-webkit-"));
    runner = join(scratch, "WebKitTest");
    const source = fileURLToPath(new URL("Runner.swift", import.meta.url));
    await exec("/usr/bin/swiftc", [source, "-o", runner]);
    server = await createServer({
      logLevel: "silent",
      // Discover fixture-only imports before the first page loads. HMR is off,
      // so a dependency re-optimization cannot reload a stalled first case.
      cacheDir: "node_modules/.vite-webkit",
      optimizeDeps: { entries: ["tests/webkit/*.html"] },
      server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
    });
    await server.listen();
  });

  after(async () => {
    await server?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
}

for (const [fixture, name, opts] of [
  ["auxiliary.html?case=inline", "routes AI settings to the inline dialog without losing edits"],
  ["auxiliary.html?case=broadcast", "routes AI settings before a new window is ready and on reuse"],
  ["auxiliary.html?case=storage", "routes AI settings over storage when the window is ready before IPC resolves"],
  ["auxiliary.html?case=settings", "recovers MCP loading and copying and shares the unavailable version"],
  ["auxiliary.html?case=health", "drains active health checks and retries only failed connections"],
  ["auxiliary.html?case=toast", "bounds the toast stack and recovers from copy errors"],
  ["auxiliary.html?case=debug", "pauses debug follow during disclosure and recovers from missing details"],
  ["connection-scope", "guards hidden connections, group focus and failed retries"],
  ["connections.html?case=transfer", "guards import previews and credential export decisions"],
  ["connections.html?case=export-progress", "shows connection export progress only after the save picker returns a path"],
  ["connections.html?case=forms", "guards connection and SSH drafts and invalid fields"],
  ["connections.html?case=ssh-auth", "drops inactive SSH drafts before testing and saving"],
  ["connections.html?case=ssh-prompts&auth=password", "prompts for an optional SSH passphrase after password authentication"],
  ["connections.html?case=ssh-prompts&auth=key", "prompts for an SSH password after key authentication"],
  ["connections.html?case=table", "guards table mappings, production writes and export cancellation"],
  ["tableExport.html?case=scopes", "table export gates matching rows on applied filters and reuses counts including zero"],
  ["tableExport.html?case=raw", "table export preserves drafts, isolates progress and waits for publication", { width: 760, height: 480 }],
  ["tableExport.html?case=visual", "table export freezes visual filters before save and handles structured errors"],
  ["tableExport.html?case=stale", "table export ignores stale pickers and completions after unmount"],
  ["tableExport.html?case=registration", "table export allocates no channel on failed, cancelled or abandoned registration"],
  ["tableExport.html?case=channels", "table export releases only its own progress callback on failed send or ordered end"],
  ["tableExport.html?case=liveCount", "table export updates a pending picker from the original count including zero and failure"],
  ["tableExport.html?case=countOwner", "table export isolates the frozen target and count from replacement and stale requests"],
  ["card-badge", "keeps the environment badge on one line in narrow connection cards"],
  ["queryRunOptions.html", "run options support mouse and keyboard ANALYZE confirmation"],
  ["statement-highlight", "highlights the exact SQL execution range alongside the active line"],
  ["vimInput.html", "keeps native text input out of Vim command modes"],
  ["vim-insert-cursor", "keeps the SQL cursor in place across empty Vim insert sessions"],
  ["commandPalette.html", "command palette lets the input method commit text before running a command"],
  ["reconnect", "reconnect ignores a late result from the cancelled connection"],
  ["reconnect-table", "reconnects a failed table read in place and preserves the SQL draft"],
  ["table-pagination", "validates custom page sizes and displays the filtered row total"],
  ["row-details", "row details share staged grid edits, respect read-only fields and confirm writes"],
  ["close-table", "closing a table tab cancels only its own reads"],
  ["switch-tabs", "switching workspace tabs preserves SQL drafts, results and pending edits"],
  ["no-import-replay", "a failed imported connection does not reopen the import dialog"],
  ["new-url", "a single URL fills a new connection and saves only on confirmation"],
  ["menu-shortcuts", "routes native menu events and shortcuts and cleans up listeners"],
  ["shell-layers", "keeps menu, modal, IME and Home focus in the top shell layer"],
  ["session-tabs", "keeps session tabs keyboard accessible and scrolls Ctrl+9 into view"],
  ["palettes-focus", "restores palette focus on dismissal and executes commands after closing"],
  ["save-reload", "refreshes connections and groups and clears health after saving"],
  ["edit-group", "changes a saved connection to a nested group and back to Ungrouped"],
  ["drag-group", "moves folders with their children, rejects invalid drops and keeps connection dragging"],
  ["drag-multiple", "matches the drag image, source cards and drop count to the connections being moved"],
  ["group-tip", "dismisses the localized group drag tip across reloads"],
  ["group-ime", "keeps the IME confirmation Enter out of group rename"],
  ["quit-guard", "confirms quitting with open work and blocks it during commits"],
  ["app-update", "can disable automatic checks and still manually check, install and restart"],
  ["app-update-local", "protects local signatures and explains manual updates in all four languages"],
  ["external-drafts", "applies AI assistance to the current query and keeps MCP drafts separate"],
  ["assist-chat", "grounds follow-up chat in the original tab without modifying or executing SQL"],
  ["assist-closed-loop", "supports AI draft stop, conflict draft preservation, chat markdown code blocks, smart scroll and reference confirmation"],
  ["assist-draft-regressions", "isolates draft copy retry, binds retry snapshot, preserves conflict draft, fits 760x480 glossary and uses PR-A3 settings event"],
  ["assist-chat-regressions", "isolates chat copy retry, parses spaced fences and loose lists, wraps 63-char names and preserves scroll anchor across truncation"],
  ["assist-pin", "keeps pinned AI assist open across query tabs without sharing prompts"],
  ["assist-background", "retains background AI replies on their source query and cancels on close"],
  ["assist-review", "defers background AI review and isolates concurrent replies"],
  ["assist-document-snapshot", "inserts an AI draft into an unchanged empty Query after editor updates"],
  ["request-log", "filters the independent debug console and inspects AI prompts and completed IPC outcomes"],
  ["draft-shortcuts", "formats SQL with Cmd+I and inserts AI output in the current or a new Query with keyboard shortcuts"],
  ["settings-layout", "settings navigation preserves SQL and syncs themes, language and editor preferences across windows"],
  ["query-ownership", "queues queries, protects busy tabs and restores SQL without stale results"],
  ["transaction-pooler", "shows Supabase session guidance and respects query cancellation capability"],
  ["sql-preferences", "keeps draft storage opt-in and reviews matching glossary terms"],
  ["catalog-pages", "pages and searches the catalog independently from AI references"],
  ["toolbar-geometry", "aligns workspace toolbar actions in both themes and all languages"],
  ["workbench", "shares object metadata, pins AI validation and charts returned rows without executing SQL again"],
  ["dataGridVirtual.html", "virtualizes editable grids with memoized rows, rAF scroll throttling and unified 28px height"],
  ["dataGridEditSafety.html", "preserves drafts and focus across inserted-row deletion, row insertion jumps and same-frame external focus"],
  ["sqlInputTab.html", "SqlInput releases Tab when completion is closed and CodeEditor escapes focus and cleans up Vim writeHandler"],
  ["queryWorkspacePrB3.html", "SqlWorkspace tabs, QueryView progress/timer/narrow status, and native SQL/plan error cards work reliably"],
  ["prB3Regressions.html", "PR-B3 review regressions: safe Run again, atomic batch close, zero dirty render loop, focus/Vim/M6/topLayer"],
  ["prB3FocusAndSnapshot.html?case=snapshot", "PR-B3 snapshot highlight: immutable origin range, no misleading cursor highlight on stale Run again"],
  ["prB3FocusAndSnapshot.html?case=focus", "PR-B3 focus intent & return: one-shot editor focus after Home/new/cycle/close and stable menu/rename focus return"],
  ["prB3Round3.html?case=mac-keys", "PR-B3 Round 3: Mac Mod-Enter guard rejects Ctrl+Enter in normal and Vim editors"],
  ["prB3Round3.html?case=live-snapshot", "PR-B3 Round 3: live snapshot highlight and status sync while queued, edited, restored, and dequeued"],
  ["prB3Round3.html?case=session-and-strict", "PR-B3 Round 3: session return focus, inactive tab close recovery, mixed/batch cycle, and StrictMode focus"],
  ["prB3Round4.html?case=top-focus", "PR-B3 Round 4 (M1): preserves valid SessionTabs focus on table return and middle-click close while recovering BODY"],
  ["prB3Round4.html?case=same-paste", "PR-B3 Round 4 (M2): preserves exact [10,40) highlight across identical prefix/full/batch overwrites and liveRestoreError"],
  ["prB3Round4.html?case=error-jump", "PR-B3 Round 4 (M3): isolates PG echo SQL comments, handles trailing backslash identifiers, and hides MySQL 1054 jump"],
  ["tableViewInteractions.html?case=editing-and-json", "guards TableView Cmd+S/page-jump, lossless JSON formatting, duplicate keys and guarded expanded Close"],
  ["tableViewInteractions.html?case=schema-editor", "protects prototype-named columns, retains multi-draft Alter edits and syncs baselines across slow or failed structure refreshes"],
  ["tableViewInteractions.html?case=drawers-and-focus", "syncs drawer reset ARIA/keyboard resize and restores ObjectInspector Esc focus from BODY without hitting hidden workspaces"],
  ["nosqlWorkspace.html?case=mongo", "virtualizes MongoDB docs, lazily expands JSON tree and protects dirty DocEditor"],
  ["nosqlWorkspace.html?case=mongo-race", "protects MongoDB drafts across concurrent delete, save, late shell switchDb and tall JSON cards"],
  ["nosqlWorkspace.html?case=redis", "virtualizes Redis keys with prefix tree, isolates key errors, guards IME and CLI commands"],
  ["nosqlWorkspace.html?case=redis-race", "prevents stale Redis confirmations, lockups and dbUnknown leaks across database switches"],
  ["nosqlWorkspace.html?case=virtual-table", "keeps Mongo table End, sticky header visibility and table/tree tabIndex=0 accurate"],
  ["nosqlWorkspace.html?case=virtual-json-redis", "keeps tall JSON first bottom scroll and JSON/Redis visible tabIndex=0 accurate without focus steal"],
  ["nosqlWorkspace.html?case=narrow-layout", "keeps MongoDB toolbar actions and Redis key names within 760x480 across EN, JA, ZH-CN and ZH-TW"],
  ["editorTheme.html?case=core", "PR-B7 core: semantic syntax, composite selection contrast, popovers, Vim badge alignment, and PR-B3 regressions"],
  ["editorTheme.html?case=sql-suggestions", "SQL suggestions chain keywords, fields, snippets and function argument hints"],
  ["editorTheme.html?case=sql-ranking-start", "SQL ranking selects and accepts statement starters with Tab regardless of case"],
  ...["mysql", "sqlite", "d1"].map(dialect => [
    "editorTheme.html?case=sql-ranking-dialect&dialect=" + dialect, "SQL ranking uses the default Tab choice in " + dialect,
  ]),
  ["editorTheme.html?case=sql-ranking-context", "SQL ranking distinguishes INSERT, INTO, UPDATE and SET on Tab"],
  ["editorTheme.html?case=sql-ranking-clauses", "SQL ranking distinguishes clauses, functions and table names on Tab"],
  ["editorTheme.html?case=sql-input-pending", "PR-B7 P1: SqlInput cancels pending/active completion on blur, tab switch, modal, and unmount while preserving click/Tab"],
  ["editorTheme.html?case=narrow-search", "PR-B7 P2: compact scrollable search panel preserves visible SQL and hit-tested buttons at 760x480 440px width across 25/29/38/62% splits"],
  ["prB8Polish.html?case=inspector-and-grid", "wires SqlWorkspace ObjectInspector unfiltered catalog, onOpenTable, triggerRef Esc return, and flush 28px DataGrid inline editing"],
  ["prB8Polish.html?case=inspector-whitespace-and-catalog", "preserves exact whitespace table names by option index, cross-schema view kind, and 305-item needAll catalog expansion"],
  ["prB8Polish.html?case=schema-retry-and-reopen", "keeps SchemaEditor keyboard Retry focus inside modal, blocks stale drafts on reopen, and verifies Rename/Drop confirmed flags"],
  ["prB8Polish.html?case=plan-filter-and-ai-settings", "verifies ExecutionPlanView and VisualFilter zero overflow in light/dark 760x480 and dual-entry Open AI settings focus"],
  ["prB8Polish.html?case=plan-raw-narrow-splitter", "keeps ExecutionPlanView Raw output readable (>= 3 lines + horizontal scroll) at 760x480 with splitter at 75% across locales"],
  ["prB9Shell.html?case=shell-and-splitters", "renders Mongo/Redis context bar, PROD rail, Mongo tab overflow menu, Redis min-console clamping and splitters"],
  ["prB9Shell.html?case=redis-guards-and-focus", "confirms all 5 Redis production script/admin commands with data-production styling and non-past-tense risk notices"],
  ["prB9Shell.html?case=redis-focus-recovery", "recovers Redis focus cleanly across collapsed/expanded sidebar retries, fast/slow scans and live language changes"],
  ["mongoLossless.html", "preserves lossless MongoDB JSON formatting, undo/redo, IPC payloads and rejects duplicates or overflow"],
  ["prB9Shell.html?case=redis-gone-key", "clears stale Redis details, localizes gone state and disables copy actions while preserving transient errors"],
  ["dataGridKeyboard.html", "supports DataGrid editing Tab/Shift+Tab, Home/End/PageUp/PageDown navigation, IME guard and NULL vs empty string round-trip"],
  ["dataGridLayoutAndMatrix.html?viewport=1280x800", "keeps DataGrid cell-detail inside 1280x800 bounds and verifies 1000x40 8-path keyboard matrix with 100% hit-testing", { width: 1280, height: 800 }],
  ["dataGridLayoutAndMatrix.html?viewport=760x480", "keeps DataGrid cell-detail inside 760x480 bounds and verifies 1000x40 8-path keyboard matrix with 100% hit-testing", { width: 760, height: 480 }],
  ["dataGridShiftSelect.html", "blocks DataGrid Shift-Click and drag native WebKit selection while preserving copy and editable/detail selection", { width: 1280, height: 800 }],
  ["dataGridMultiSelect.html", "supports DataGrid range selection, Shift+Arrow virtual scrolling, Cmd+Click multi-row selection, WHERE focus transfer and RFC 4180 TSV copy", { width: 1280, height: 800 }],
  ["dataGridResizeAndMenu.html?viewport=1280x800", "supports DataGrid column resizing (drag, keyboard, persistence) and keyboard-reachable context menu actions", { width: 1280, height: 800 }],
  ["dataGridResizeAndMenu.html?viewport=760x480", "clamps DataGrid context menu inside 760x480 narrow viewport", { width: 760, height: 480 }],
  ["dataGridExportSelection.html?viewport=1280x800", "supports DataGrid selection export (CSV/JSON) in TableView and QueryView with race/unmount/memo safety", { width: 1280, height: 800 }],
  ["dataGridExportSelection.html?viewport=760x480", "collapses footer Export selection button to icon-only and flips dropdown upward inside 760x480", { width: 760, height: 480 }],
  ["mongoLoadingBusy.html?viewport=1280x800", "separates MongoDB collections loading/error/empty states, guards Indexes busy/focus/long-error at 1280x800", { width: 1280, height: 800 }],
  ["mongoLoadingBusy.html?viewport=760x480", "separates MongoDB collections loading/error/empty states, guards Indexes busy/focus/long-error at 760x480", { width: 760, height: 480 }],
  ["lazyEntries.html?case=windows", "lazy-loads main, settings, and debug-console window entries with eager global styles and error recovery"],
  ["lazyEntries.html?case=workspaces", "lazy-loads and switches SQL, Redis, and Mongo workspaces plus inline settings without unmounting active sessions"],
  ["lazyEntries.html?case=isolation-and-parallel", "isolates lazy chunk errors with retry/disconnect and coordinates parallel connect and cold-start MCP drafts"],
  ["lazyEntries.html?case=row-details-invalid-json", "preserves RowDetails unedited invalid-JSON danger border and dirty border precedence after lazy SqlWorkspace CSS"],
  ["redisStringAndTtlEdit.html?viewport=1280x800", "supports Redis string editing, independent TTL, conflicts, production confirmation and geometry at 1280x800", { width: 1280, height: 800 }],
  ["redisStringAndTtlEdit.html?viewport=760x480", "supports Redis string editing, independent TTL, narrow layout and geometry at 760x480", { width: 760, height: 480 }],
  ["redisCreateKey.html?viewport=1280x800", "supports Redis Create Key (5 types NX + TTL), Recreate key, and B2 P2 focus restore at 1280x800", { width: 1280, height: 800 }],
  ["redisCreateKey.html?viewport=760x480", "supports Redis Create Key (5 types NX + TTL), Recreate key, and narrow geometry at 760x480", { width: 760, height: 480 }],
  ["redisCollectionEdit.html?viewport=1280x800", "supports Redis hash/set/zset/list editing, multiline/CRLF safety, conflicts, Recreate and B3 P2-2 dbsize symmetry at 1280x800", { width: 1280, height: 800 }],
  ["redisCollectionEdit.html?viewport=760x480", "supports Redis hash/set/zset/list editing, narrow geometry and B3 P2-2 dbsize symmetry at 760x480", { width: 760, height: 480 }],
]) {
  test("WebKit " + name, { skip: !macOS }, async () => {
    const path = fixture.includes(".html") ? fixture : "workspaceLifecycle.html?case=" + fixture;
    const { port } = server.httpServer.address();
    const args = [`http://127.0.0.1:${port}/tests/webkit/${path}`];
    if (opts?.width) args.push("--width", String(opts.width));
    if (opts?.height) args.push("--height", String(opts.height));
    const { stdout } = await exec(runner, args, { timeout: WEBKIT_PROCESS_TIMEOUT_MS });
    assert.equal(stdout.trim(), "ok");
  });
}
