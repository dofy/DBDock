<p align="center"><img src="src-tauri/icons/128x128.png" alt="DBDock icon" width="120" /></p>

<h1 align="center">DBDock</h1>

<p align="center"><strong>给数据库找个顺手的家。</strong><br />MySQL · PostgreSQL · SQLite · Redis · MongoDB · Cloudflare D1<br />macOS · Tauri 2 · Rust · React · v1.7.0</p>

<p align="center"><a href="README.md">English</a> · 简体中文 · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ja.md">日本語</a><br />
<a href="https://dbdock.phpz.org/zh-Hans/">官网</a> · <a href="https://github.com/dofy/DBDock">GitHub</a> · <a href="https://github.com/dofy/DBDock/releases/download/v1.7.0/DBDock-1.7.0-macos-arm64.dmg">下载 DMG（Apple Silicon）</a> · <a href="https://github.com/dofy/DBDock/releases/tag/v1.7.0">更新说明</a> · <a href="https://github.com/dofy/DBDock/issues">Issues</a></p>

<p align="center">
  <img src="https://img.shields.io/badge/Mac-Apple%20Silicon-536b83?style=flat-square" alt="Mac: Apple Silicon" />
  <img src="https://img.shields.io/badge/platform-macOS-354e63?style=flat-square" alt="macOS" />
  <img src="https://img.shields.io/badge/databases-6-5e7d72?style=flat-square" alt="Six supported databases" />
  <img src="https://img.shields.io/badge/tunneling-SSH-9c7452?style=flat-square" alt="SSH tunneling" />
  <img src="https://img.shields.io/badge/editor-Vim%20mode-746b89?style=flat-square" alt="Vim mode" />
</p>

DBDock 是一款桌面数据库客户端，支持 **MySQL、PostgreSQL、SQLite、Redis、MongoDB 和 Cloudflare D1**，内置 SSH 隧道、连接分组、环境标签和支持 Vim 的编辑器。

> [!WARNING]
> **编辑含 `$` 前缀字段的 MongoDB 文档前，请先升级到 DBDock 1.6.0。** 旧版在保存时可能丢失同级字段。1.6.0 已修复此问题，但升级无法恢复已丢失的数据。如果顶层字段名以 `$` 开头，MongoDB 服务端仍可能拒绝写入。
>
> 如果复合 `_id` 中有以数字命名的字段，请避免编辑该文档：字段顺序改变后，可能会匹配到其他文档。复合 `_id` 中嵌套的 `NaN` 仍可能导致保存失败。Shell 仍会显示 `$numberDouble` 和 `$numberLong` 包装。

<p align="center"><img src="docs/images/connections.png" alt="DBDock connection groups and environment tags" width="900" /></p>

<p align="center"><img src="docs/images/new-connection.png" alt="DBDock new connection dialog" width="720" /></p>

> 截图使用隔离的演示数据，所有连接均为虚构。

## 功能

- **命令面板**（⇧⌘P）：搜索并执行新建连接、分组、查询、连接数据库和切换主题、语言或 Vim 模式等操作；使用上下方向键和回车选择。
- **连接管理**：卡片视图和嵌套分组；点击卡片可选中或取消选中，支持多选。编辑连接时可以更改分组。拖动分组可连同子分组和连接一起移动。多选拖动时，预览会显示总数和前 3 个连接名称。使用环境标签区分本地、开发、测试、预发布和生产环境。
- **批量健康检查**：检查当前列表或所选连接的必填项，并最多同时测试 4 个连接。停止会取消等待中的检查，已开始的检查会继续完成；卡片显示上次结果。编辑后返回检查结果，保存时仅清除该连接的旧结果。SQLite 文件不存在时不会自动创建。
- **从 URL 新增连接**（⇧⌘I）：将单条 URL 填入表单，保存后创建连接。
- **导入与导出**：支持 DBDock、TablePlus、DBeaver 和连接 URL。密码保存在 macOS 钥匙串；可使用 AES-256-GCM 和 Argon2id 加密导出。未加口令的导出为明文，请妥善保管。`rediss://` 暂不支持，导入时会被拒绝。
- **SSH**：支持 ssh-agent、密钥文件或密码；数据库地址从 SSH 服务器解析。主机密钥必须已在 `~/.ssh/known_hosts` 中验证，请先使用 OpenSSH 确认新主机。SSH Hosts 管理器编辑配置前会创建备份；目前隧道不支持 ProxyJump。
- 按 ⌘K 搜索连接、当前会话的数据库和架构，以及当前架构的表。收藏和最近访问保存在本机。MySQL 和 PostgreSQL 切库会打开或复用独立会话。
- **SQL**：浏览分页数据，按列排序，并用 AND 或 OR 组合可视化筛选条件。普通连接也可手写 WHERE。数据表提供结构、索引和外键标签页。

  具有主键的表可编辑、新增和删除行。更新或删除会核对原始行，发生冲突时回滚整批并保留待提交修改。查询结果可导出为 CSV 或 JSON，范围为当前已加载的结果。

  生产 SQL 连接可直接执行常规只读查询。写入、加锁或无法确定影响的 SQL，以及表格提交，仍需确认。可在连接设置选择「仅浏览」来禁用这两项操作，修改后重新连接。

  数据页默认每页 100 行。在底部输入 1–1,000 的整数并按 Enter 应用。底部显示当前范围和筛选后的总数（如可统计）。PostgreSQL 或 MySQL 断线后，点击「重新连接并刷新」可在原标签页重载表格，并保留已打开的标签页和 SQL 草稿。

  MySQL 和 PostgreSQL 支持取消查询（Supabase 事务池除外），表格浏览使用独立连接，仅显示已提交的数据。

  可在应用中建表、调整列，并在执行前预览 SQL。表数据支持 CSV 和 JSON 导入导出，导入前可预览并映射列，导出可保存整张表。

  ⌘T 新建 SQL 标签页，⌘L 聚焦已有的 SQL 编辑器，⌘I 美化选区或整个编辑器，关键字大写并按数据库方言为标识符补引号。⌘W 关闭当前子标签，全部关闭后再按可确认关闭连接。⌥⌘W 确认后直接关闭连接。
  ⌘↵ 执行选区或光标所在的完整语句，⇧⌘↵ 执行全部脚本。工具栏可保存和载入 SQL 文件，也可搜索、预览和载入查询历史。查询历史按连接及会话的数据库保存在内存中，退出后清除。⌃1–9 切换顶部标签，⌘1–9 切换数据库标签，按住对应按键可显示数字。

  **上下文 SQL 补全**支持 CTE、子查询和跨 schema 的表名与字段名，并跟随编辑器会话的当前数据库或搜索路径。在 `JOIN … ON` 后提示已声明的外键连接条件，支持复合外键。PostgreSQL 和 MySQL 也会提示已声明的 `ENUM` 值。
  在语句开头输入 `se`，首选 `SELECT`。在 `UPDATE users` 后输入 `se`，首选 `SET`。按 Tab 接受补全，在查询模板中用 Tab 和 Shift+Tab 切换占位符。输入常用函数时，编辑器会突出显示当前参数。

  **可视化执行计划**可查看选区或光标所在语句的执行计划。展开节点可检查索引、条件和预估行数，也可查看原始输出。「执行计划」默认运行 `EXPLAIN`，SQLite 和 D1 使用 `EXPLAIN QUERY PLAN`。PostgreSQL 和 MySQL 8.0.21 或更新版本提供独立的「分析查询…」，确认后实际执行语句并显示实际行数和耗时。
- **Redis**：通过 SCAN 浏览键、查看类型与 TTL、切换数据库、删除键和运行命令。
- **MongoDB**：浏览集合和索引，过滤、排序、分页，编辑文档，并使用内置 Shell。SSH 隧道使用直连模式。
- **界面**：浅色与深色主题以及英文、简体中文、繁体中文、日语；主题和语言默认跟随系统，可在设置中更改。支持 Vim 模式、原生菜单和离线帮助。

### SQL 工作区

点表名或视图名旁的箭头查看字段和类型，无需加载数据行。点「AI 辅助」旁的「对象详情」查看字段、当前表的外键和索引。下拉列表与左侧已加载的列表一致，找不到时可筛选或加载更多。

在「数据」页点击行号或单元格，右侧会列出整行字段。面板关闭或正在显示 AI 辅助、对象详情时，点工具栏的「行详情」即可切换。右侧编辑和网格共用待提交修改，可以先「预览 SQL」，再按 ⌘S 提交。

按 ⇧⌘A 打开 AI 辅助。点图钉后，在当前连接中切换查询或数据表标签、插入 SQL 时，面板都会保持打开。在数据表标签中，AI 默认参考当前表，生成的 SQL 会放到新查询里。即使没有固定，切换标签也不会中断生成，回到原标签即可查看结果或审阅 SQL。关闭 AI 辅助或原标签会取消请求。上次生成的草稿可显示参考表和校验结果。「SQL 校验通过」表示数据库在生成时能解析该语句，不保证业务含义或后续编辑正确。确认后再手动运行。

如果 Book 表有 category 字段，运行 `SELECT category, COUNT(*) AS n FROM Book GROUP BY category`，点「图表」选择标签列和数值列。切换视图只使用已有结果，按结果顺序最多展示前 100 行。数据完整、没有空值和负数且总和大于零时显示占比。导出仍使用原表格数据。

## MCP 和 AI 辅助

编辑要共享的 SQL 连接，设置 **MCP 访问**。已有连接和导入的连接默认关闭。保持 DBDock 运行，在 **设置 → MCP** 选择本机安装的 Codex 或 Claude Code 并复制注册命令；其他客户端可选择 JSON。安装在 `/Applications` 时，可用以下命令接入 Codex。

```sh
codex mcp add dbdock -- /Applications/DBDock.app/Contents/MacOS/dbdock --mcp
```

六个工具覆盖连接、对象列表、表结构、参数化只读查询、预估执行计划和 SQL 草稿。查询默认返回 100 行，上限 1,000 行，工具结果上限 256 KiB。D1 支持结构、计划和草稿。“仅浏览”连接支持结构和草稿。

按 ⌘, 打开独立设置窗口，可与数据库工作区并排使用。在 **设置 → AI 服务** 选择 Ollama、OpenAI、DeepSeek、Gemini、Qwen、OpenRouter、Claude 或自定义服务。可以获取模型或手填模型 ID，密钥保存在钥匙串。点击“测试模型”会向服务发送一次生成请求。

在 SQL 编辑器按 ⇧⌘A 打开 AI 辅助，按 ⌘↵ 将 SQL 插入当前查询。光标在语句中间或末尾时，生成的完整 SQL 会插在该语句的下一行。每次插入都会在 SQL 前加一行简短的说明注释。也可以先选中 SQL，再要求纠错、优化或解释。⌘↵ 替换选区，可一次撤销。⇧⌘↵ 将生成的 SQL 插入新查询，保留原查询和选区。解释和校验错误显示在辅助面板。选中片段时，模型也会收到该片段所在语句的上下文。

AI 先判断你要统计表、统计行、生成 SQL，还是编辑或解释选区。统计整个 schema 时会包含其中所有符合条件的对象。DBDock 按需发送相关表结构，也可以指定一张表。还可以找空表、按表名筛选并统计每张表的实际行数、按行数排名（含并列），或查看表的字段定义。跨表分析会参考所选表之间声明的外键。查询涉及业务状态或指标时，可以在问题里给出实际存储值或计算口径。检查结果后可手动执行。

要排查 AI 草稿，请选择 **调试 → 调试模式**，再生成一次草稿。独立控制台按时间逐条显示请求，可按类别和状态筛选。关闭窗口后可通过 **调试 → 打开调试控制台** 重新查看。展开 AI 请求可以查看模型、最终发送的系统和用户提示词、请求 JSON 和模型回复。日志保存在内存中，关闭调试模式或退出 DBDock 时清空。

在「SQL 草稿」输入 `mock 5 条用户数据，注意表结构，注意外键关联`。DBDock 会检查目标表和外键，起草一条包含 5 行的 `INSERT`，不会读取已有记录或创建关联表数据。必填外键需要指定已有值，例如 `teamId=8` 或 `teamId='demo'`。执行前请核对唯一值和外键是否有效。

### 数据库对话

按 ⇧⌘A，在「SQL 草稿」旁切换到「对话」，按 ⌘↵ 发送。可以先问「当前有哪些表和视图？」，再问「Book 表有哪些字段？」「其中哪个是主键？」。展开回答下方的「参考表」可核对真实字段名、类型、已声明的外键和索引名。「停止」会取消当前请求并保留问题。

对话会将问题、近期对话和表结构发给配置的 AI 服务。「自动选择」会发送当前架构的对象名称，每轮最多查看 4 个对象的详细结构。对象超过 500 个时请选择一张参考表或视图。对话不会自动发送编辑器内容或数据行，也不会执行 SQL。要查询实际记录数，可在草稿输入框为空时点击「用这个问题起草 SQL」，核对问题后手动生成和执行。

每个标签在内存中保留最近 24 轮对话。追问时最多携带最近 6 轮，总计不超过 16 KiB。关闭侧栏后可重新打开继续对话。清空对话、关闭标签、更换架构、参考表、服务地址或模型会重置对话。开启调试模式时，调试日志可能包含请求和回复。

### 核对草稿与查询结果

按 ⇧⌘A 打开 AI 辅助，展开「业务词典」，每行填写一条映射，例如 `图书 = Book` 或 `已支付 = orders.status = paid`。点击「保存词典」。词条按连接、数据库和架构分开保存。只有新提问命中的词条才会随请求发送给 AI 服务。词典是本地明文，请勿填写密钥。删除对应行再保存即可移除词条。

表名使用实际拼写，等值条件使用不带引号的简单文本值。程序会按当前结构检查表和列。遇到冲突时可改选参考表或补充问题，也可将错误说明复制为 SQL 注释。勾选「插入前核对 SQL」可检查关联、分组与返回数量。表和字段存在仍需结合业务含义核对结果。

同一连接下的查询标签共享事务会话。取消排队任务不会中断当前查询。PostgreSQL 和 MySQL 支持取消正在执行的查询，Supabase 事务池连接除外。如需取消查询，请使用 Supabase 连接池的 5432 端口进入会话模式。点击结果时间可查看提交的 SQL。修改编辑器后会标出上次结果。用「重新打开已关闭的查询」可依次恢复本次会话最近关闭的 10 份草稿。「重连时恢复 SQL 草稿」默认关闭，开启后只在本机保存打开的 SQL 文本，不保存结果。

侧栏可用空格分隔多个词搜索全部表名，也可加载更多。每个查询结果最多预览 5,000 行，适用的无限制单条查询会读取最多 5,001 行以判断是否截断。「导出结果」保存当前预览。MySQL、PostgreSQL 和 SQLite 中符合条件且已截断的单条只读查询可点「导出全部行」，确认后重新执行原 SQL，流式写入 CSV 或 JSON。数据和会话状态可能改变，完成前取消会丢弃临时输出。D1 和多语句脚本不提供此选项。

## 数据位置

连接和分组存放在 `~/Library/Application Support/xyz.phpz.app.dbdock/`。数据库密码、连接令牌和 SSH 口令保存在 macOS 钥匙串的 `xyz.phpz.app.dbdock` 服务中，AI 服务的 API 密钥保存在 `xyz.phpz.app.dbdock.ai` 服务中。界面设置和 AI 模型配置存放在应用的 Web 存储中。钥匙串权限与应用签名绑定，日常使用建议运行已安装的应用。

## 许可

MIT，详见 [LICENSE](LICENSE)。数据库图标来自 [Simple Icons](https://simpleicons.org)（CC0）；相关名称属于各自所有者。
