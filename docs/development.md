# Local development

Run the commands from the repository root unless indicated otherwise.

## Build and install

```bash
pnpm install
pnpm install:local   # scripts/install-local.sh → /Applications/DBDock.app
```

Like Cruft / LinguaDock / WordClip: bundle id `xyz.phpz.app.dbdock`, signed with the
self-signed certificate **DBDock Local Development** (created on first run). The stable
certificate is what keeps Keychain grants across rebuilds; it is backed up with the other
identities in `~/Library/Mobile Documents/com~apple~CloudDocs/codesign-backup/`, and must
be restored there before the next run on a new machine. The script also touches the bundle
and re-registers it so the Dock picks up icon changes.

The installer marks the built app's `Info.plist` before signing. In-app updates are
disabled for these builds to preserve the local signature. To update, pull the latest
source and run `pnpm install:local` again. Older builds without the marker need one
local rebuild to gain this protection.

App icon: `branding/dbdock-icon.svg` (regenerate with `pnpm tauri icon branding/dbdock-icon.svg`).

## Develop

```bash
pnpm tauri dev
```

## Tests

Use Node 22.18+ and run `pnpm install` at the repository root first.

| Command | Coverage |
| --- | --- |
| `pnpm test` | Frontend, macOS WebKit and default Rust tests. No database server or model required. |
| `pnpm test:ui` | Frontend and WebKit only. WebKit cases share a Vite server and compile the Swift runner once. Each case starts a separate process with a fresh, nonpersistent data store. |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml` | Default Rust tests only. |
| `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib -- --ignored --list` | List opt-in tests without running them. |

WebKit tests require macOS and the Swift compiler. Other platforms skip those cases.
The runner uses a windowless WKWebView and prohibits foreground activation.
Keyboard tests target the web view directly. Hidden pages use timers for frame
callbacks because WebKit pauses animation frames without a visible window.
To run just the pinned assistant case, use `node --test --test-name-pattern "pinned AI assist" tests/webkit/webkit.test.mjs`.

### Local D1 and Ollama

Install the pinned Miniflare test dependency once, separately from the app.
Use a local Ollama server at `127.0.0.1:11434` with `qwen3.5:9b` installed.
Set `DBDOCK_TEST_OLLAMA_MODEL` to select another installed local model.

```bash
pnpm --dir tests/d1 install --frozen-lockfile --ignore-scripts
pnpm test:ai:d1
```

The runner starts disposable D1 bindings in Miniflare and exposes DBDock's
`/raw` endpoint on a random loopback port. It needs no Cloudflare credentials.
It asks **有多少本书** without a selected table or glossary hints and prints
the model replies, drafts, timings and results.

- A single `Book` table must yield 1.
- A catalog of 11 tables including `Book`, `Chapter` and `Order` must yield 7 on three consecutive runs.
- With only the other ten tables, the assistant must report a missing match and produce no SQL.

The test checks the read-only validation and exact name in
`SELECT COUNT(*) FROM "Book";` before executing it. The runner checks the D1
requests and compares every seeded row before and after the run.
A missing model or failed request fails the test.

Run `pnpm test:ai:d1 mock` with Ollama to draft five synthetic users. The
source D1 binding accepts only schema reads and query plans. The runner
checks that it stayed unchanged, then runs the planned INSERT on a separate
temporary binding and verifies five users and no related records.

Use `pnpm test:ai:d1 chat` to test a four-turn conversation against a
local D1 database with 11 tables. The model must identify `Book.displayTitle`,
resolve a follow-up about its type to `TEXT`, direct a row count question to
SQL drafting and answer a table count from the catalog. The fixture accepts
metadata reads only and verifies that the seeded rows stay unchanged.

Use `pnpm test:ai:d1 catalog` for the separate deterministic test. It supplies
fixed model replies to exercise invalid fields, invalid tables, multiple
statements and write validation without executing the drafts.

### Other opt-in tests

Live tests against throwaway Docker servers (`dbdock-test-{mysql,pg,redis,ssh,mongo}`)
and Cloudflare D1 are ignored by default. Run only against disposable databases.

```bash
cd src-tauri
DBDOCK_IT=1 cargo test it::smoke -- --ignored --nocapture
DBDOCK_IT=1 cargo test it::mongo -- --ignored --nocapture
DBDOCK_IT=1 cargo test it::edit -- --ignored --nocapture
```

The `it::d1` test uses explicitly configured scratch databases. A loopback REST fixture can be used in test builds by setting `DBDOCK_D1_ACCOUNT=dbdock-local-fixture` and `DBDOCK_IT_D1_PORT` to its port.
`rediss://` imports are rejected until Redis TLS is supported.

The PostgreSQL browser timeout test requires `DBDOCK_TEST_POSTGRES_URL` and
`--ignored`. The read-only `ssh_config_edit::tests::real_config_roundtrip` test
uses `$HOME/.ssh/config` and requires an editable host. It is also opt-in.

For isolated SSH fixtures, set `DBDOCK_IT_KNOWN_HOSTS` to the pinned test host key file and `DBDOCK_IT_KEY` to the test identity. Set `DBDOCK_IT_SQLITE` to the disposable SQLite file.

### Native verification (N1–N7)

The native items in [§8 of the regression checklist](ui-upgrade/regression-1.5.0.md#八原生验证均未执行须经-owner-单独授权) run only through `scripts/native/cli.mjs`, one item per run, after a separate owner grant.

```bash
pnpm native:plan            # dry run: steps, touch lists and cleanup for N1–N7
pnpm native:plan N2 --json  # one item as JSON
node scripts/native/cli.mjs template N4   # authorization template
```

`plan` and `template` only print. A real run needs `node scripts/native/cli.mjs run --item <ID> --authorization <file>`, `DBDOCK_NATIVE_AUTHORIZATION=<ID>:<token>`, an interactive terminal and a typed confirmation phrase. It refuses under CI or any package script, and each token works once. N4, N6 and N7 run `#[ignore]` Rust tests against loopback-only temporary containers and need no desktop. N1, N2, N3 and N5 need an idle Mac and a dedicated `dbdock-native*` macOS account whose only keychain is the declared test keychain. Results stay in the ignored `native/<ID>/<runId>/` directory. The native Rust tests panic unless the harness started them for that item.

### AI query scenarios

The AI query scenario suite runs the configured local Ollama model through the normal assistant pipeline and compares executed results against a seeded dataset. SQLite runs in memory. The same cases run on read-only sessions against disposable PostgreSQL or MySQL databases named `dbdock_scenarios`: load [the SQL fixture](../src-tauri/src/ai/grounded/scenarios.sql) first and set `DBDOCK_SCENARIO_PG_PORT` or `DBDOCK_SCENARIO_MY_PORT`. For this larger dataset, the lightweight D1 REST fixture uses in-memory SQLite. Run `python3 tests/fixtures/ai_d1_scenarios.py` and set `DBDOCK_IT_D1_PORT` to its printed loopback port. Set one fixture port at a time.

```bash
DBDOCK_TEST_OLLAMA_MODEL=qwen3.5:9b cargo test --manifest-path src-tauri/Cargo.toml --lib local_ollama_query_scenarios -- --ignored --nocapture
```
