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

### Native verification (N1–N7, N4W)

The native items in [§8 of the regression checklist](ui-upgrade/regression-1.5.0.md#八原生验证均未执行须经-owner-单独授权) run only through `scripts/native/cli.mjs`, one item per run, after a separate owner grant.

```bash
pnpm native:plan            # dry run: steps, touch lists, operator phases and cleanup
pnpm native:plan N2 --json  # one item as JSON
node scripts/native/cli.mjs template N4   # authorization template
```

`plan` and `template` only print. A real run needs `node scripts/native/cli.mjs run --item <ID> --authorization <file>`, `DBDOCK_NATIVE_AUTHORIZATION=<ID>:<token>`, an interactive terminal, a clean checkout at the authorized `commit` and the typed confirmation phrase within 120 s. Unknown authorization fields or scope keys are refused. It refuses under CI or any package script. N4 is read-only; synthetic writes run only as N4W, which needs its own grant with the `synthetic-write-target` acknowledgement. The two §8 groups are scheduling advice, not authorization. `approvedVia` is one of `PM`, `chat`, `issue`, `email`, `meeting` or `in-person`, or a `sha256:<64 hex>` digest of the approval reference; reports keep only the channel or the first 12 hex digits.

Token semantics: after the phrase, a re-read of the checked-out commit and a full re-check of the grant, the harness requires `HOME` to be the passwd home of the running uid, and the home, checkout and grant-file directories to be plain, unlinked directories owned by that uid. Nothing is written before that. It then creates three files exclusively: the owner-side `~/.dbdock-native/claims/<sha256 of token>` in the running account's HOME, then `native/.claims/<sha256 of token>` in the checkout, then `<authorization file>.used`. Any of them existing means the token is spent. A token copied into another grant file, or used from another checkout of the same account, therefore starts at most one run. This holds even if the run is later refused by isolation checks. Results stay in the ignored `native/<ID>/<runId>/` directory.

Session binding: the native Rust tests panic unless `DBDOCK_NATIVE_SESSION` matches the run's session file. The harness rewrites that file before each cargo step with the item, the run directory, the one test name allowed to run, a deadline no later than the grant or the step timeout, and the named loopback ports (`pg`, `mysql`, `redis`, `sshd`). Between steps the test name is empty, and the file is deleted first when the run ends. Tests build URLs, ports and paths from that file and the run directory only; the environment supplies passwords, and any path it names must resolve exactly to `<run>/work/...`. The grant's `expiresAt` is re-checked before every step, phase, container, launch and Rust side effect. Once it passes, the remaining steps are recorded as not run and only cleanup continues. A watchdog armed before preflight stops the running probe or step and its child at the deadline; every preflight and step command follows the run's signal and is limited to what is left of the grant, and none starts once it has expired. Operator prompts wait no longer than the grant, and a step that finishes after the deadline is recorded as not run. Steps judged before the deadline keep their result; no command runs once the reports are being written.

Ctrl+C, SIGTERM or SIGHUP stops the step loop and the child process groups. Cleanup starts only after the loop settles (at most 60 s), runs once and refuses resources registered after it starts. If the loop does not settle, or a child ignores SIGKILL, cleanup only invalidates the session and holds every other resource for manual recovery. An interrupted run is never reported as passed: an interrupt while the reports are written rewrites every report before anything is printed. Cleanup does not inherit the interrupt: its Docker and helper calls use the same pinned tools with their own limits (60 s per call, 5 minutes in total), and anything not removed in time is reported as a cleanup error. App state is removed only after the app is verified stopped, and only what this run created: the data directory by its inode and run marker, other paths by owner and creation time, each read back after removal. Remove `~/.dbdock-native-lock` in a test account only after confirming no run is active. Once the run registered seeded app data, a keychain item or a launch, each of these dependents, the work directory and the lock is removed only after a fresh "no DBDock instance" check. If an instance is seen or a check fails, that dependent and every later one are held, even if a later check comes back empty.

Desktop re-checks: every launch re-reads the bundle's canonical `Info.plist` (identifier, executable name, `DBDockLocalSigningIdentity`) and the executable hash, then the app-state paths (parent chain, type and the identity pinned at the last confirmed quit; before the first launch, every expected path must be absent and each of its existing parents a plain, canonical directory owned by the account), then the test keychain (account marker, file identity, search list, expected items and no AI item). Every keychain query and helper call repeats the account and file-identity checks, and the Swift helper refuses a file whose device and inode differ from the pinned ones. The clipboard helper receives the expected change count and compares it after reading stdin, right before clearing; on a mismatch it writes nothing. Unknown file names are only counted in reports.

Authorization boundaries (one grant per item and run; a grant never widens to another item):

- **App package.** The build under test is a prebuilt package that the owner approves separately and verifies. It is copied only into the test account's `~/Applications/<name>.app`, and its executable SHA-256 is recorded in `scope.appSha256`. `pnpm install:local`, or any build on the test machine, is not a provisioning step for native items.
- **N7.** Synthetic tables are written and dropped only in this run's PostgreSQL and MySQL containers, and files stay in `<run>/work`.
- **N4.** Read-only. Setup creates the read-only accounts as admin inside this run's containers; the probes never write.
- **N4W.** Synthetic writes need their own grant with the `synthetic-write-target` acknowledgement. The Redis steps write only keys under a random prefix in this run's container, through the backend functions the edit commands call. Production confirmation uses a session marked production that still points at that container. N4W has no desktop: the edit dialog, drafts, the confirmation dialog and the Recreate button have no real UI write witness and need a separate item and grant.
- **N2.** The system clipboard needs `scope.clipboard=true`. It is overwritten and not restored, and cleanup clears it only while it still holds this run's verified content. Staged grid edits are never committed; the harness opens the synthetic SQLite file read-only to confirm the stored rows did not change.
- **N5.** Docker writes are limited to one key in this run's Redis container. Speech capture needs `scope.voiceOverCapture=true` and stores only a digest; otherwise the operator witnesses.

Owner pre-provisioning is separate from every item. With explicit owner approval for **that action**, run one of the following directly from a reviewed macOS checkout, before any item grant. Never invoke the resolved binary (e.g. OrbStack's `docker-tools`) directly: preparation and the runner both spawn the verified absolute executable with `argv0` set to `docker`, without adding a subcommand or searching `PATH`.

- `node scripts/native/prepare-docker.mjs` prints help only.
- `node scripts/native/prepare-docker.mjs --approved version` checks the client and local daemon once.
- `node scripts/native/prepare-docker.mjs --approved pull postgres:16-alpine` pulls one approved tag. Only the four exact database image tags below are accepted.
- `node scripts/native/prepare-docker.mjs --approved build-sshd` builds the N6 fixture with separate approval.

`--approved` and the confirmation are **not authorization**. Obtain separate owner approval for each action first. Pull and build require an interactive terminal: within 120 seconds type the exact action and target shown, e.g. `pull postgres:16-alpine` or `build dbdock-native-sshd:1`, then press Enter. No TTY, mismatch, timeout, EOF or cancellation stops preparation before any account, filesystem or Docker probe or temporary write. The read-only `version` action does not prompt.

The helper runs no preflight queries and never retries. CI, package scripts and active native grant/session variables are refused. Each action uses the same CLI/socket checks and isolation below with a fresh private temporary directory instead of `<run>/docker`. It reports exit status, config removal and (for `version`) whether client/server versions were seen, without forwarding raw Docker output. Stop on failure, missing confirmation or failed cleanup. No item is authorized by preparation; N4W still needs a separate grant.

- **Docker images.** Runs use `--pull=never`. Pull these over an approved network before any grant: `postgres:16-alpine` (N4, N4W, N7), `mysql:8.4` (N4, N4W, N7), `mongo:7.0` (N4W), and `redis:7.4-alpine` (N4W, N5, N6). A missing image is refused at preflight and never pulled.
- **Docker endpoint and CLI.** Leave `DOCKER_HOST` and `DOCKER_CONTEXT` unset. The run never reads a Docker context. `/var/run/docker.sock` must be a local unix socket, or a link owned by root or the account to one of the default sockets in the account home: Docker Desktop (`.docker/run/docker.sock`), OrbStack (`.orbstack/run/docker.sock`) or Colima (`.colima/default/docker.sock`). Anything else is refused, including a missing socket, a regular file, another owner or an unexpected link target. Only the socket inode is checked, and no file under `~/.docker` is read. The CLI is the first of `/usr/local/bin/docker`, `/opt/homebrew/bin/docker`, `Docker.app/Contents/Resources/bin/docker` or `OrbStack.app/Contents/MacOS/xbin/docker` that exists. It must resolve to a regular executable owned by root or the account, with no group or other write bit. If that first path does not pass, the run refuses rather than trying the next one, and `PATH` is never searched.
- **Docker isolation.** Before the first Docker call, preflight creates `<run>/docker` holding an anonymous `config.json` (`{}`: no `auths`, `credsStore` or `credHelpers`), a private `HOME` and an empty directory that is the whole `PATH`. With no `docker-credential-*` reachable, the CLI cannot discover the macOS keychain helper for an empty config. Every Docker call, cleanup included, runs the canonical CLI path with `--config <run>/docker --host unix://<canonical socket>` and only `PATH`, `HOME` and `DOCKER_CONFIG` plus the container values forwarded with `-e`. Before each call the CLI, socket and config are re-checked by inode, the config's content and the empty `PATH` included. Any change makes the call fail without starting, and cleanup reports it as an error. Cleanup deletes the directory after the last Docker removal; a held cleanup keeps it.
- **`dbdock-native-sshd:1` (N6).** `build-sshd` needs a separate owner approval because it fetches the Alpine base and packages. It accepts exactly `Dockerfile`, `entrypoint.sh` and `sshd_config` under `scripts/native/fixtures/sshd`, as regular single-link files matching the reviewed SHA-256 values fixed in `runner.mjs` (commit `f98feb3f`). Fixture edits require review and updated pins. Only a rechecked private snapshot of those verified bytes goes to the builder, never the checkout directory. The snapshot is removed with the anonymous configuration, including on failure or interruption. Neither the item runner nor its preflight ever pulls or builds.
- **Desktop items (N1, N2, N3 and N5).** Create a standard `dbdock-native*` macOS account with `~/.dbdock-native-test-account` containing the account name. Give it a fresh `~/Library/Keychains/dbdock-native-*.keychain-db` that is both the default keychain and the only keychain in the search list. Copy the separately approved, prebuilt and verified `DBDock.app` into that account's `~/Applications` only, with no symbolic link on the path, and record its executable SHA-256 as `scope.appSha256`. Do not provision it with `pnpm install:local` on the test machine. Make sure the legacy `~/Library/Application Support/net.yahaha.dbdock` directory does not exist, because the app would migrate connections from it. Install Xcode command line tools, which provide `swiftc`; each run compiles its small helpers into `<work>/bin`. For N5, optional speech capture needs the owner to enable AppleScript control in VoiceOver Utility. The first capture then shows a macOS automation prompt.

### AI query scenarios

The AI query scenario suite runs the configured local Ollama model through the normal assistant pipeline and compares executed results against a seeded dataset. SQLite runs in memory. The same cases run on read-only sessions against disposable PostgreSQL or MySQL databases named `dbdock_scenarios`: load [the SQL fixture](../src-tauri/src/ai/grounded/scenarios.sql) first and set `DBDOCK_SCENARIO_PG_PORT` or `DBDOCK_SCENARIO_MY_PORT`. For this larger dataset, the lightweight D1 REST fixture uses in-memory SQLite. Run `python3 tests/fixtures/ai_d1_scenarios.py` and set `DBDOCK_IT_D1_PORT` to its printed loopback port. Set one fixture port at a time.

```bash
DBDOCK_TEST_OLLAMA_MODEL=qwen3.5:9b cargo test --manifest-path src-tauri/Cargo.toml --lib local_ollama_query_scenarios -- --ignored --nocapture
```
