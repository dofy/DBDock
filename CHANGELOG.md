# DBDock changelog

## 1.5.0 (Unreleased)

### Connections and query safety

- [#7](https://github.com/dofy/DBDock/pull/7) **Connection exports exclude passwords and SSH passphrases by default.** Including credentials enables encryption. Blank or mismatched passphrases block encrypted export. Disabling encryption clears both fields. Exporting credentials in plain text requires separate confirmation before the save dialog. Bulk actions show hidden and production connections, and imports have a preview.
- [#4](https://github.com/dofy/DBDock/pull/4) **Run again** uses the SQL and execution mode of the original result and repeats the applicable write checks. If the original range no longer matches, DBDock indicates that a previous snapshot is running and avoids highlighting unrelated SQL. Query tabs show activity, and errors can link to the affected statement.
- [#8](https://github.com/dofy/DBDock/pull/8) The Redis CLI asks for confirmation before destructive commands such as `FLUSHDB` in every environment. `KEYS *` prompts in production and shows a warning elsewhere. DBDock refreshes database metadata after `SELECT` and guards against stale key details during switches. Redis gains a prefix tree and MongoDB gains a collapsible document tree, virtual scrolling and unsaved draft prompts.
- [#9](https://github.com/dofy/DBDock/pull/9) Review pending changes by type and confirm before discarding them. Row Details remembers its open state. Its JSON formatter preserves number tokens and string escapes and refuses duplicate keys or invalid input without replacing the original. Schema edits retain drafts across operations.

**Known limitation.** The Row Details guarantee does not extend to the MongoDB document editor. Formatting or saving there can round large integers and discard duplicate keys.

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

### 简体中文

#### 连接与查询安全

- [#7](https://github.com/dofy/DBDock/pull/7) **导出连接默认排除密码和 SSH 私钥口令。** 勾选包含凭据后默认启用加密，口令为空或两次输入不一致时无法加密导出。关闭加密会清空两次输入。明文导出凭据须在选择保存位置前单独确认。批量操作会显示隐藏项和生产连接数量，导入前可预览。
- [#4](https://github.com/dofy/DBDock/pull/4) **重新运行**沿用原结果的 SQL 快照和执行模式，重新检查写入保护。若原位置的文本已改变，执行时会提示正在运行历史快照，避免高亮无关语句。查询标签显示运行状态，部分报错可跳转到对应位置。
- [#8](https://github.com/dofy/DBDock/pull/8) Redis CLI 在所有环境执行 `FLUSHDB` 等破坏性命令前都需确认。`KEYS *` 在生产环境弹窗确认，其他环境显示警告。`SELECT` 后重新读取库信息，切库时防止旧键详情覆盖新结果。Redis 新增前缀树，MongoDB 支持文档树、虚拟滚动和未保存草稿提醒。
- [#9](https://github.com/dofy/DBDock/pull/9) 待提交变更分项显示，放弃前需确认。行详情记住开合偏好，格式化 JSON 时保留数字原文和字符串转义，遇到重复键或无效输入会拒绝改写。切换结构编辑操作时保留草稿。

**已知限制**　MongoDB 文档编辑器仍可能在格式化或保存时舍入大整数、丢弃重复键。上述无损格式化保护仅适用于表格行详情。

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

## 1.6.0 plans / 1.6.0 计划

- PR-B2 grid multi-selection, column resizing and context menus, plus Redis value editing and key creation, are deferred to 1.6.0.
- PR-B2 表格多选、列宽调整和上下文菜单，以及 Redis 值编辑和新建键，均延期至 1.6.0。
