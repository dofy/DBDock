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

App icon: `branding/dbdock-icon.svg` (regenerate with `pnpm tauri icon branding/dbdock-icon.svg`).

## Develop

```bash
pnpm tauri dev
```

Tests (`src-tauri`): `cargo test` runs the unit tests. Live tests against throwaway Docker
servers (`dbdock-test-{mysql,pg,redis,ssh,mongo}`) and Cloudflare D1 are ignored by
default in `src-tauri/src/lib.rs`, module `it`. Run only against disposable databases:

```bash
cd src-tauri
DBDOCK_IT=1 cargo test it::smoke -- --ignored --nocapture
DBDOCK_IT=1 cargo test it::mongo -- --ignored --nocapture
DBDOCK_IT=1 cargo test it::edit -- --ignored --nocapture
```

The `it::d1` test uses explicitly configured scratch databases. A loopback REST fixture can be used in test builds by setting `DBDOCK_D1_ACCOUNT=dbdock-local-fixture` and `DBDOCK_IT_D1_PORT` to its port.
`rediss://` imports are rejected until Redis TLS is supported.

Run frontend and macOS WebKit tests with `node --test tests/*.test.mjs tests/webkit/webkit.test.mjs` (Node 22.18+). For isolated SSH fixtures, set `DBDOCK_IT_KNOWN_HOSTS` to the pinned test host key file and `DBDOCK_IT_KEY` to the test identity. Set `DBDOCK_IT_SQLITE` to the disposable SQLite file.

### AI query scenarios (in development)

These tests require a checkout containing `src-tauri/src/ai/grounded/scenarios.sql`. The AI query scenario suite runs the configured local Ollama model through the normal assistant pipeline and compares executed results against a seeded dataset. SQLite runs in memory. The same cases run on read-only sessions against disposable PostgreSQL or MySQL databases named `dbdock_scenarios`: load that SQL fixture first and set `DBDOCK_SCENARIO_PG_PORT` or `DBDOCK_SCENARIO_MY_PORT`. For the D1 REST adapter, run `python3 tests/fixtures/ai_d1_scenarios.py` and set `DBDOCK_IT_D1_PORT` to its printed loopback port. Set one fixture port at a time.

```bash
DBDOCK_TEST_OLLAMA_MODEL=qwen3.5:9b cargo test --manifest-path src-tauri/Cargo.toml --lib local_ollama_query_scenarios -- --ignored --nocapture
```
