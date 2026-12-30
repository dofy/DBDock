# DBDock changelog

## 1.7.0

### SQL editor

- Type `se` at the start of a statement to select `SELECT` first. After `UPDATE users`, the same prefix selects `SET`. After `FROM`, it matches tables and views. Lowercase, uppercase and mixed-case prefixes work consistently, and completed keywords use uppercase.
- Press Tab as soon as the menu opens to accept the selected suggestion. Continuing to type updates the selection immediately, so typing `set` and pressing Tab inserts `SET`.
- Choose a query template and move between placeholders with Tab and Shift+Tab. Common functions include argument hints that highlight the current argument. Choosing `COUNT` puts the cursor inside the parentheses.
- The focus border now surrounds the entire editor, including the line numbers.

### 简体中文

- 在语句开头输入 `se`，首选 `SELECT`。在 `UPDATE users` 后输入相同前缀，首选 `SET`。在 `FROM` 后则匹配表名和视图名。输入前缀不区分大小写，补全的关键字统一大写。
- 菜单出现后即可按 Tab 接受选中项。继续输入时，首选项会立即更新，例如输入 `set` 后直接按 Tab 即可补成 `SET`。
- 选择查询模板后，可用 Tab 和 Shift+Tab 在占位符之间切换。常用函数会提示参数并突出显示当前参数。补全 `COUNT` 后，光标会停在括号内。
- 编辑器获得焦点时，四周边框完整显示，覆盖左侧行号区。

## 1.6.1

### Filtered export (MySQL, PostgreSQL, SQLite)

- [#36](https://github.com/dofy/DBDock/pull/36), [#38](https://github.com/dofy/DBDock/pull/38) Stream all rows matching the applied raw SQL `WHERE` clause or visual filter and sort to CSV or JSON, beyond the loaded page. Exports report progress, support cancellation (without publishing a partial file and while preserving any existing destination file), reject invalid filters instead of falling back to a full-table export, and protect uncommitted transactions.
- **Not included in 1.6.1:** D1 and MongoDB are not included in filtered export in 1.6.1.

### Redis editing and key creation

- [#35](https://github.com/dofy/DBDock/pull/35), [#37](https://github.com/dofy/DBDock/pull/37), [#39](https://github.com/dofy/DBDock/pull/39), [#40](https://github.com/dofy/DBDock/pull/40) All Redis edits run through typed backend commands over a dedicated connection pinned to the target DB and key. Optimistic conflict detection uses `WATCH`+`MULTI`/`EXEC`, keeping your draft and offering reload or overwrite instead of silently overwriting concurrent changes. Production write confirmation is enforced in Rust with a per-write nonce. Writes are blocked while switching DBs or when the active DB is unknown. Requires Redis `6.0.9+` (older servers stay read-only; ACL, `READONLY`, `MOVED`, and `ASK` errors are surfaced verbatim without retries).
- String editing preserves CRLF line endings and offers lossless JSON formatting that retains integers beyond `2^53` and duplicate keys. The independent TTL modal supports **Set expiration** and **No expiration (PERSIST)** with quick presets.
- Atomic 5-type **+ New key** creates keys with `NX` and an optional initial TTL. Deleted keys offer lossless, binary-safe **Recreate key** (does not restore the prior TTL).
- Zero-`DEL`, TTL-preserving editing for `Hash`, `Set`, `ZSet`, and `List` uses bounded incremental scanning (`HSCAN`/`SSCAN`/`ZSCAN`/`LRANGE`), guards expiring keys on Redis `<6.0.15` / `<6.2.5`, and returns an explicit partial-write error message if an `EXEC` array reports a server error.
- **Read-only types:** `stream` and module types (such as `ReJSON-RL`) remain read-only for value editing; independent TTL editing is still allowed.

### QA polish and precision fixes

- [#42](https://github.com/dofy/DBDock/pull/42) Unified the frontend and backend ZSet score 64-byte raw length cap and ECMA-262 shortest-decimal canonical byte budgeting, so equivalent scores such as `1e-7`/`0.0000001` and `1`/`1.0000000000000000` agree across the UI and backend.
- [#42](https://github.com/dofy/DBDock/pull/42) `MEMORY USAGE` sampled estimates only shrink the scan batch size (`256 → 64 → 16`) and never hard-refuse editing as `TooLarge` (verified on Redis `7.4.12` with a skewed list using `list-max-listpack-size 1` and on Redis `8.12.2`).
- [#42](https://github.com/dofy/DBDock/pull/42) Widened the ZSet Score input to `160px` so values like `1.0000000000000007` display in full at `760×480` and `1280×800`.

### Test infrastructure and documentation

- [#41](https://github.com/dofy/DBDock/pull/41) Split the `tests/webkit/Runner.swift` watchdog into bounded startup/load (`20s`) and strict execution (`12s`) phases with monotonic deadlines and phase-distinguished timeout diagnostics.
- [#34](https://github.com/dofy/DBDock/pull/34) Updated README downloads and MongoDB guidance for 1.6.0.

### 简体中文

#### 筛选全量导出（MySQL、PostgreSQL、SQLite）

- [#36](https://github.com/dofy/DBDock/pull/36)、[#38](https://github.com/dofy/DBDock/pull/38) 支持将符合当前已应用原始 SQL `WHERE` 条件或可视化筛选与排序的全部行流式导出为 CSV 或 JSON，不再局限于已加载页面。导出支持进度反馈和取消（不发布半成品文件，保留目标位置原有文件），无效筛选会被拒绝而不会回退为全表导出，并对未提交事务提供保护。
- **1.6.1 未包含：** D1 和 MongoDB 暂不支持筛选全量导出。

#### Redis 编辑与新建键

- [#35](https://github.com/dofy/DBDock/pull/35)、[#37](https://github.com/dofy/DBDock/pull/37)、[#39](https://github.com/dofy/DBDock/pull/39)、[#40](https://github.com/dofy/DBDock/pull/40) 所有 Redis 编辑均通过强类型后端命令执行，使用固定绑定目标 DB 与键的专用连接。采用 `WATCH`+`MULTI`/`EXEC` 乐观并发冲突检测：发生冲突时保留草稿并提供重载或覆盖选项，不静默覆盖他人修改。生产环境写入确认由 Rust 端强制校验（每次写入独立 nonce）。切库过程中或目标 DB 未知时阻止写入。要求 Redis `6.0.9+`（更低版本保持只读；ACL、`READONLY`、`MOVED`、`ASK` 等服务端错误原样透出且不重试）。
- String 编辑保留 CRLF 换行，并提供无损 JSON 格式化（保留大于 `2^53` 的整数与重复键）。独立 TTL 弹窗支持 **Set expiration** 与 **No expiration (PERSIST)** 及快捷预设。
- 原子 5 类型 **+ New key**（`NX` + 可选初始 TTL）。键被删除后支持无损、二进制安全的 **Recreate key**（不会恢复原 TTL）。
- `Hash`、`Set`、`ZSet` 和 `List` 采用零 `DEL`、保留 TTL 的编辑方式，结合有界增量扫描（`HSCAN`/`SSCAN`/`ZSCAN`/`LRANGE`），在 Redis `<6.0.15` / `<6.2.5` 上对带过期时间的键启用保护，并在 `EXEC` 返回数组包含服务端错误时给出明确的部分写入错误提示。
- **只读类型：** `stream` 及模块类型（如 `ReJSON-RL`）的值编辑仍保持只读，但允许独立修改 TTL。

#### QA 细节与精度修复

- [#42](https://github.com/dofy/DBDock/pull/42) 统一前后端 ZSet score 的 64 字节原始长度上限和 ECMA-262 最短十进制规范化字节预算，使 `1e-7`/`0.0000001`、`1`/`1.0000000000000000` 等等价分值在界面与后端行为一致。
- [#42](https://github.com/dofy/DBDock/pull/42) `MEMORY USAGE` 采样估算仅用于缩小扫描批次大小（`256 → 64 → 16`），不再以 `TooLarge` 硬拒绝编辑（已在 `list-max-listpack-size 1` 的 Redis `7.4.12` 偏斜列表及 Redis `8.12.2` 上验证）。
- [#42](https://github.com/dofy/DBDock/pull/42) 将 ZSet Score 输入框加宽至 `160px`，确保 `1.0000000000000007` 在 `760×480` 与 `1280×800` 下均可完整显示。

#### 测试基础设施与文档

- [#41](https://github.com/dofy/DBDock/pull/41) 将 `tests/webkit/Runner.swift` 看门狗拆分为有界的启动/加载阶段（`20s`）和严格执行阶段（`12s`），使用单调时钟截止时间并提供区分阶段的超时诊断。
- [#34](https://github.com/dofy/DBDock/pull/34) 更新了 README 中 1.6.0 的下载说明与 MongoDB 使用提示。

## 1.6.0

### MongoDB, Redis and SSH

- [#21](https://github.com/dofy/DBDock/pull/21) **Upgrade before editing MongoDB documents with `$`-prefixed fields.** In `{"x":{"$date":0,"s":1}}`, DBDock now keeps `s` when reading and saving the document instead of treating `x` as a date. Shell results also retain sibling fields. Complete Extended JSON wrappers still represent typed values. The fix cannot recover lost data, and MongoDB may still reject writes with top-level `$` fields.
- [#32](https://github.com/dofy/DBDock/pull/32) The MongoDB editor shows it is busy before sending a save or delete request. After you confirm a Redis command such as `FLUSHDB`, DBDock blocks database switches and key deletion before sending the command. A pending confirmation cannot send a command after the workspace closes.
- [#23](https://github.com/dofy/DBDock/pull/23) When an import replaces a connection with the same ID and switches or disables SSH authentication, DBDock clears obsolete SSH passwords or key passphrases for that connection only. Upgrading does not scan other connections or erase recovery copies.

**Still open:** Avoid editing MongoDB documents with numeric field names in a compound `_id`: reordering the fields can change which document matches. A nested NaN in a compound `_id` can still block a save. The Shell still displays `$numberDouble` and `$numberLong` wrappers.

### Data grid

- [#22](https://github.com/dofy/DBDock/pull/22) Shift-click or use Shift+Arrow to extend a range. Click a row number to select a row, or Cmd-click to toggle nonadjacent rows. Cmd+C copies multiple cells as tab-separated text, quoting embedded tabs, line breaks and quotes.
- [#30](https://github.com/dofy/DBDock/pull/30) Drag a column edge or use Option+Left/Right to resize it. Table views remember widths per connection and table. Right-click or press Shift+F10 for copy formats and available actions such as filtering by value or reverting an edit.
- [#31](https://github.com/dofy/DBDock/pull/31) **Export selection** saves selected cells or rows from a table or SQL result grid as CSV or JSON. It takes a snapshot of loaded data, including staged edits and new rows but excluding rows marked for deletion. It does not fetch additional pages.
- [#24](https://github.com/dofy/DBDock/pull/24) The selected cell has a clearer outline in dark mode when the grid loses focus.

### Workspace and updates

- [#25](https://github.com/dofy/DBDock/pull/25) Reopen the AI assistant immediately after inserting a SQL draft. The grid scrolls the cell into view before selecting its text for editing. WebKit regression checks now cover cancelled page jumps, health check retries, MongoDB index focus and Vim cursor placement.
- [#27](https://github.com/dofy/DBDock/pull/27) The main window, settings, debug console and SQL, Redis and MongoDB workspaces load their code on demand. If a workspace fails to load, you can retry or disconnect without closing other sessions.
- [#28](https://github.com/dofy/DBDock/pull/28) Builds marked by `pnpm install:local` disable in-app updates to protect the local development signature. **For an older local installation, pull the new source and run `pnpm install:local` once to add the marker.** Use the same command for future local updates. Release builds retain in-app updates.
- [#26](https://github.com/dofy/DBDock/pull/26) Pull requests and pushes to `main` now trigger a macOS build and Node, windowless WebKit and locked Rust tests.

### Planned for 1.6.1, not included in 1.6.0

- Export all results matching the current filter, beyond the loaded selection.
- Edit Redis values and create keys in the workspace.

### 简体中文

#### MongoDB、Redis 与 SSH

- [#21](https://github.com/dofy/DBDock/pull/21) **编辑包含 `$` 前缀字段的 MongoDB 文档前，请先升级。** 例如，读取并保存 `{"x":{"$date":0,"s":1}}` 时，不再把 `x` 误当作日期而丢掉 `s`。Shell 查询结果也保留同级字段。完整的 Extended JSON 包装仍按对应类型解析。升级不能恢复已丢失的数据，MongoDB 服务端仍可能拒绝写入含顶层 `$` 字段的文档。
- [#32](https://github.com/dofy/DBDock/pull/32) MongoDB 在发出保存或删除请求前就将文档标为忙碌。确认 `FLUSHDB` 等 Redis 命令后，先锁定切库和删键操作，再发送命令。关闭工作区后，尚未完成的确认不会再触发命令。
- [#23](https://github.com/dofy/DBDock/pull/23) 导入覆盖同一 ID 的连接并切换 SSH 认证方式或关闭 SSH 时，只清理该连接已停用的 SSH 密码或私钥口令。升级不会批量扫描其他连接，也不会删除历史恢复副本。

**仍需注意：** 请避免编辑复合 `_id` 含数字形字段名的 MongoDB 文档，字段重排可能改变匹配目标。复合 `_id` 中嵌套的 NaN 仍可能导致保存被拒。Shell 仍显示 `$numberDouble` 和 `$numberLong` 包装。

#### 数据网格

- [#22](https://github.com/dofy/DBDock/pull/22) 按住 Shift 点击或配合方向键扩展选区。点击行号选中整行，按住 Cmd 点击可逐行选中或取消选中不连续的行。用 Cmd+C 复制多格时，列间以制表符分隔，单元格内的制表符、换行和引号会被转义。
- [#30](https://github.com/dofy/DBDock/pull/30) 拖动列边界或按 Option+左右方向键调整列宽，表视图按连接和表记住列宽。右键或按 Shift+F10 打开菜单，选择复制格式，或在可用时按值筛选、还原编辑。
- [#31](https://github.com/dofy/DBDock/pull/31) **导出选区**可将表数据或 SQL 查询结果中选定的单元格或行保存为 CSV 或 JSON。导出只使用已加载数据的快照，包含暂存的修改和新增行，跳过标记为删除的行，不会额外翻页取数。
- [#24](https://github.com/dofy/DBDock/pull/24) 深色模式下，焦点离开网格后，选中单元格的边框更清晰。

#### 工作区与更新

- [#25](https://github.com/dofy/DBDock/pull/25) 插入 SQL 草稿后可以立即重新打开 AI 助手。网格进入编辑时先将单元格滚动到可见范围，再选中文字。加强了取消跳页、健康检查重试、MongoDB 索引焦点和 Vim 光标位置的 WebKit 回归检查。
- [#27](https://github.com/dofy/DBDock/pull/27) 主窗口、设置、调试控制台及 SQL、Redis、MongoDB 工作区按需加载。某个工作区加载失败时可重试或断开连接，无需关闭其他会话。
- [#28](https://github.com/dofy/DBDock/pull/28) 新版 `pnpm install:local` 为本地开发版添加标记，停用应用内更新以保留本地签名。**旧本地安装需拉取新版源码，运行一次 `pnpm install:local` 重新构建，保护才会生效。** 以后仍用同一命令更新本地版。正式包继续支持应用内更新。
- [#26](https://github.com/dofy/DBDock/pull/26) 提交拉取请求或向 `main` 推送时，CI 会在 macOS 上构建并运行 Node、无窗口 WebKit 和锁定依赖的 Rust 测试。

#### 1.6.1 计划，不属于 1.6.0

- 导出当前筛选的全部结果，范围不限于已加载的选区。
- Redis 值编辑与新建键。

## 1.5.1

> [!WARNING]
> **Avoid editing MongoDB documents with field names starting with `$` in DBDock 1.5.1.** Saving these documents can still drop sibling fields. A fix has not yet been released.
>
> **Update:** Before editing these documents, upgrade to [DBDock 1.6.0](https://github.com/dofy/DBDock/releases/tag/v1.6.0), which fixes the loss of sibling fields on save.

### Data grid

- Fixed `Shift+Click` and mouse dragging across cells or row numbers (`#`) in `DataGrid` triggering native WebKit cross-cell text selection highlights. Grid focus stays on the active single cell while preserving text selection in cell details, Row Details, inline cell editors, and the SQL editor, as well as `Cmd+C` / `Ctrl+C` cell copying.

### 简体中文

> [!WARNING]
> **请避免在 DBDock 1.5.1 中编辑包含 `$` 前缀字段的 MongoDB 文档。** 保存这类文档仍可能丢失同级字段，修复尚未发布。
>
> **后续更新：** [DBDock 1.6.0](https://github.com/dofy/DBDock/releases/tag/v1.6.0) 已修复保存这类文档时可能丢失同级字段的问题，请先升级再编辑。

#### 数据网格

- 修复在数据网格（`DataGrid`）中对单元格或行号列（`#`）执行 `Shift+Click` 或跨格拖拽时，WebKit 触发原生跨行跨列文字选中高亮的问题。网格保持单格焦点选区，同时完整保留单元格详情、行详情（RowDetails）、行内编辑器与 SQL 编辑器的文字选中能力，以及 `Cmd+C` / `Ctrl+C` 单元格复制。

## 1.5.0

> [!WARNING]
> **Avoid editing MongoDB documents with field names starting with `$` in DBDock 1.5.0.** Opening and saving them again can drop sibling fields. For example, `{"x":{"$date":0,"s":1}}` may be read as a single date at `x`, losing `s`. This is a pre-existing issue and a high priority for 1.6.0.
>
> **Update:** Before editing these documents, upgrade to [DBDock 1.6.0](https://github.com/dofy/DBDock/releases/tag/v1.6.0), which fixes the loss of sibling fields on save.

### SSH credentials

- [#17](https://github.com/dofy/DBDock/pull/17) Switching SSH authentication methods could leave an inactive password or private key passphrase in Keychain. This affects at least v1.4.1. The earliest affected version is unknown. No disclosure has been confirmed. New submissions and reads now use only the current method.
- Upgrading does not remove historical values. Re-save each affected connection with its SSH settings to clear inactive credentials for that connection. There is no startup scan or bulk cleanup. Ordinary saves with SSH disabled throughout do not clear old entries. Historical recovery copies are also left untouched.
- [#18](https://github.com/dofy/DBDock/pull/18) The form now distinguishes an unchanged credential that can be reused from a new SSH password or an optional passphrase for an encrypted key.

### Connections and query safety

- [#7](https://github.com/dofy/DBDock/pull/7) **Connection exports exclude passwords and SSH passphrases by default.** Including credentials enables encryption. Blank or mismatched passphrases block encrypted export. Disabling encryption clears both fields. Exporting credentials in plain text requires separate confirmation before the save dialog. Bulk actions show hidden and production connections, and imports have a preview.
- [#4](https://github.com/dofy/DBDock/pull/4) **Run again** uses the SQL and execution mode of the original result and repeats the applicable write checks. If the original range no longer matches, DBDock indicates that a previous snapshot is running and avoids highlighting unrelated SQL. Query tabs show activity, and errors can link to the affected statement.
- [#8](https://github.com/dofy/DBDock/pull/8) The Redis CLI asks for confirmation before destructive commands such as `FLUSHDB` in every environment. `KEYS *` prompts in production and shows a warning elsewhere. DBDock refreshes database metadata after `SELECT` and guards against stale key details during switches. Redis gains a prefix tree and MongoDB gains a collapsible document tree, virtual scrolling and unsaved draft prompts.
- [#9](https://github.com/dofy/DBDock/pull/9) Review pending changes by type and confirm before discarding them. Row Details remembers its open state. Its JSON formatter preserves number tokens and string escapes and refuses duplicate keys or invalid input without replacing the original. Schema edits retain drafts across operations.
- [#15](https://github.com/dofy/DBDock/pull/15) The MongoDB editor preserves large integers, including those in nested objects and arrays, when you format a document, save it directly, or save it after formatting. Inserts and replacements send JSON text to the backend without first converting numbers to JavaScript floating point. Duplicate keys and invalid escapes are rejected before writing.
- [#16](https://github.com/dofy/DBDock/pull/16) Move across cells and rows with Tab and Shift+Tab, to row ends with Home and End, or by page with Page Up and Page Down. Separate actions set NULL and empty strings. Long column names fit above the status bar. Counts respect singular and plural forms across the four languages. Redis clears missing keys and disables copying stale values. Late database updates no longer return focus to an unsent CLI draft after cancellation. Quit and console tests now wait for the relevant UI state.
- [#19](https://github.com/dofy/DBDock/pull/19) MongoDB distinguishes loading, empty collections and failed requests. Index requests show progress, prevent repeated submissions and offer inline retry.

### Workspace and settings

- [#2](https://github.com/dofy/DBDock/pull/2) Light and dark themes share control styles and colors, with automated contrast checks for text, focus rings and selection indicators.
- [#3](https://github.com/dofy/DBDock/pull/3) Editable grids render a window of rows above 250 rows. Row height stays at 28 px, and scrolling and editing avoid unnecessary redraws.
- [#5](https://github.com/dofy/DBDock/pull/5) Navigate session tabs, dialogs and palettes by keyboard. Shortcuts respect the topmost menu or dialog and input method composition.
- [#6](https://github.com/dofy/DBDock/pull/6) Stop SQL drafting and keep generated SQL when the editor changes. Chat supports fenced code, copying or opening SQL in another tab, and asks before switching references would clear the conversation.
- [#10](https://github.com/dofy/DBDock/pull/10) Open AI settings directly, retry failed health checks or MCP loading, and pause and resume automatic scrolling in the debug console. Both About views share a fallback when the version is unavailable.
- [#12](https://github.com/dofy/DBDock/pull/12) SQL and code editors share a CodeMirror theme for syntax, selections, completion menus and search. Pending suggestions close when focus leaves the SQL input.
- [#13](https://github.com/dofy/DBDock/pull/13) The object inspector uses the full catalog even when the sidebar is filtered. It can open table data directly. Grids, query plans and filters use the shared workspace styles.
- [#14](https://github.com/dofy/DBDock/pull/14) MongoDB and Redis show the connection, database and production warning in a shared layout with keyboard-adjustable splitters. Production also requires confirmation for Redis script and administration commands including `EVAL`, `EVALSHA`, `FCALL`, `ACL DELUSER` and `MODULE UNLOAD`.

### Documentation

- [#1](https://github.com/dofy/DBDock/pull/1) Documented the UI design, safety decisions and headless regression requirements for 1.5.

### Five known issues tracked for 1.6.0

1. **MongoDB field loss.** Follow the warning above for field names beginning with `$`.
2. Importing a connection over the same ID while switching SSH authentication methods can leave an inactive per-field Keychain copy until the next edit and save involving SSH. DBDock filters it out when connecting.
3. **Avoid editing MongoDB documents whose compound `_id` contains numeric field names.** Reading `{"b":1,"2":2,"1":3}` may reorder its keys to `1,2,b`, changing the filter. A match count other than one reports `document not found`. Tests show a change in BSON bytes and check the count guard. A single match does not establish that it is the intended document.
4. MongoDB may incorrectly reject a save when NaN is nested inside a compound `_id`. This limitation does not apply to a top-level scalar NaN.
5. MongoDB Shell shows the raw `$numberDouble` and `$numberLong` Extended JSON wrappers. Table and tree views simplify these values and the editor keeps their original representation. This is a display limitation.

### 简体中文

> [!WARNING]
> **请避免在 DBDock 1.5.0 中编辑含有以 `$` 开头的字段名的 MongoDB 文档。** 打开后再次保存可能丢失同级字段。例如，读取 `{"x":{"$date":0,"s":1}}` 时，`x` 可能被当作单个日期，导致 `s` 丢失。这是既有问题，列为 1.6.0 高优先级修复项。
>
> **后续更新：** [DBDock 1.6.0](https://github.com/dofy/DBDock/releases/tag/v1.6.0) 已修复保存这类文档时可能丢失同级字段的问题，请先升级再编辑。

#### SSH 凭据

- [#17](https://github.com/dofy/DBDock/pull/17) 切换 SSH 认证方式后，已停用方式的密码或私钥口令可能留在钥匙串中。已知至少影响 v1.4.1，尚未确认更早的起始版本，也未证实有凭据泄露。现在提交和读取凭据时只使用当前认证方式对应的字段。
- 升级不会自动删除历史值。请逐一重新保存受影响连接的 SSH 设置，清理仅针对当前连接停用的凭据。启动时不扫描，也不批量清理。若 SSH 一直关闭，普通保存不会清理历史值。历史恢复副本也不会被清理。
- [#18](https://github.com/dofy/DBDock/pull/18) 连接表单会区分可沿用的原凭据和需要重新输入的 SSH 密码。私钥口令提示说明仅在密钥文件加密时填写。

#### 连接与查询安全

- [#7](https://github.com/dofy/DBDock/pull/7) **导出连接默认排除密码和 SSH 私钥口令。** 勾选包含凭据后默认启用加密，口令为空或两次输入不一致时无法加密导出。关闭加密会清空两次输入。明文导出凭据须在选择保存位置前单独确认。批量操作会显示隐藏项和生产连接数量，导入前可预览。
- [#4](https://github.com/dofy/DBDock/pull/4) **重新运行**沿用原结果的 SQL 快照和执行模式，重新检查写入保护。若原位置的文本已改变，执行时会提示正在运行历史快照，避免高亮无关语句。查询标签显示运行状态，部分报错可跳转到对应位置。
- [#8](https://github.com/dofy/DBDock/pull/8) Redis CLI 在所有环境执行 `FLUSHDB` 等破坏性命令前都需确认。`KEYS *` 在生产环境弹窗确认，其他环境显示警告。`SELECT` 后重新读取库信息，切库时防止旧键详情覆盖新结果。Redis 新增前缀树，MongoDB 支持文档树、虚拟滚动和未保存草稿提醒。
- [#9](https://github.com/dofy/DBDock/pull/9) 待提交变更分项显示，放弃前需确认。行详情记住开合偏好，格式化 JSON 时保留数字原文和字符串转义，遇到重复键或无效输入会拒绝改写。切换结构编辑操作时保留草稿。
- [#15](https://github.com/dofy/DBDock/pull/15) MongoDB 编辑器在格式化、直接保存和格式化后保存时均保留大整数的精度，包括嵌套对象和数组中的大整数。新增和替换文档时直接传递 JSON 文本，避免先转成 JavaScript 浮点数。重复键和非法转义会在写入前被拦截。
- [#16](https://github.com/dofy/DBDock/pull/16) 网格支持 Tab 和 Shift+Tab 跨格、跨行，Home 和 End 到达行首行尾，Page Up 和 Page Down 按页移动。可分别设为 NULL 或空字符串。长列名不再挤压状态栏，四种语言的计数按单复数选用文案。Redis 键消失后清空旧值并禁用复制，取消操作后迟到的库信息不会把焦点带回未提交的 CLI 草稿。退出和控制台测试改为等待对应界面状态。
- [#19](https://github.com/dofy/DBDock/pull/19) MongoDB 集合列表区分加载、空态和失败。读取索引时显示进度并阻止重复提交，失败后可在原处重试。

#### 工作区与设置

- [#2](https://github.com/dofy/DBDock/pull/2) 亮暗主题共用颜色和控件样式，自动检查文字、焦点环和选中标记的对比度。
- [#3](https://github.com/dofy/DBDock/pull/3) 可编辑表超过 250 行后按可见范围渲染，行高保持 28 px，减少滚动和编辑时的重绘。
- [#5](https://github.com/dofy/DBDock/pull/5) 会话标签、弹窗和面板支持键盘导航，快捷键优先处理顶层菜单、弹窗与输入法组字。
- [#6](https://github.com/dofy/DBDock/pull/6) 可停止生成 SQL，编辑器内容变化时保留生成的草稿。聊天支持围栏代码块，可复制或在新标签打开 SQL，切换引用会清空对话时先确认。
- [#10](https://github.com/dofy/DBDock/pull/10) 可直达 AI 设置、重试失败的健康检查或 MCP 加载、暂停和恢复调试控制台自动跟随。两个「关于」入口共用版本不可用提示。
- [#12](https://github.com/dofy/DBDock/pull/12) SQL 与代码编辑器共用 CodeMirror 语法、选区、补全和搜索主题。单行 SQL 输入框失焦后取消待显示的补全。
- [#13](https://github.com/dofy/DBDock/pull/13) 对象检视器可选择侧栏筛选范围之外的表并直接打开表数据。网格、执行计划与筛选器统一使用工作区样式。
- [#14](https://github.com/dofy/DBDock/pull/14) MongoDB 与 Redis 共用连接、库和生产警示栏，支持键盘调整分隔条。生产环境执行 Redis 的 `EVAL`、`EVALSHA`、`FCALL`、`ACL DELUSER`、`MODULE UNLOAD` 也要确认。

#### 文档

- [#1](https://github.com/dofy/DBDock/pull/1) 记录 1.5 的界面设计、安全边界和无头回归要求。

#### 五项已知问题，均由 1.6.0 跟踪

1. **MongoDB 同级字段丢失。** 含有以 `$` 开头的字段名的文档请遵循上方警示。
2. 导入时若覆盖同一 ID 的连接并切换 SSH 认证方式，已停用凭据的逐字段钥匙串副本可能留到下次编辑并保存该连接的 SSH 设置。连接时会过滤这些值。
3. **请避免编辑 MongoDB 复合 `_id` 含数字形字段名的文档。** 读取 `{"b":1,"2":2,"1":3}` 后键顺序可能变为 `1,2,b`，查询过滤器也会改变。匹配数量不为 1 时会报 `document not found`。单测仅证实 BSON 字节变化和匹配数量检查，即使恰好匹配一条，也无法据此确定是原文档。
4. MongoDB 复合 `_id` 内嵌套的 NaN 可能导致保存被误拒。顶层标量 NaN 不受这一限制。
5. MongoDB Shell 结果仍显示 `$numberDouble` 和 `$numberLong` 的原始 Extended JSON 包装，表格和树视图简化显示，编辑器保留原文。此项仅影响显示。
