# DBDock 1.5.0 全应用无头回归结果与复测清单

**结论　未通过 [设计规范 §6.2](./spec.md#62-必过验收门禁与测试矩阵)。** 自动化整套复跑通过，仍有可复现的 MongoDB 文档改写、表格键盘导航与英文单数问题。退出保护和控制台空态用例间歇失败。原生验证尚未授权。此记录不代表发布批准。

- 冻结主线 `d42784a590a989fe600800697332095775b98062`，含 #1–#10、#12–#14。取图及下表测试候选为 `6b5cf5a9156c3f5a8dfe2c5891af57f3fd97cc71`，包含 1.5.0 版本字段。此后仅更新本文和 CHANGELOG。最终提交、同树复核及最终整套运行记录见 [草稿 PR #11](https://github.com/dofy/DBDock/pull/11)。
- 可复查指纹为 `58c2b04edbbd3f4d846346a25c57f8d493939e4237465c3ca7a314cd45a7f809`，取 `git ls-tree -r HEAD` 排除 `CHANGELOG.md`、`docs/ui-upgrade/regression-1.5.0.md` 两行后的 SHA-256。测试、产品、依赖和构建配置均计入。
- PR-B2 表格多选、列宽调整、上下文菜单及 Redis 值编辑、新建键延期至 1.6.0，不纳入本次通过项。W7 的键盘行为仍按规范核验。

### 整套运行记录

每轮依次运行 `pnpm build`、`pnpm test`。后者先用 Node 运行单测及真正无窗口的 WebKit，再运行 `cargo test --locked --manifest-path src-tauri/Cargo.toml`。前段失败时原样单独补跑 Rust。另行运行 `node --test tests/tokenContrast.test.mjs tests/i18n.test.mjs tests/locale.test.mjs` 和 `git diff --check`。计数按通过 / 失败 / 跳过或忽略排列，无取消。未启用被忽略的集成测试。

| 轮次 | 构建 | Node | WebKit | Rust | 对比度、四语键及占位符 | 整套结果 |
| --- | --- | --- | --- | --- | --- | --- |
| first | 通过 | 152 / 0 / 0 | 89 / 1 / 0 | 95 / 0 / 34 补跑 | 15 / 0 / 0 | 失败，quit-guard |
| replay | 通过 | 152 / 0 / 0 | 89 / 1 / 0 | 95 / 0 / 34 补跑 | 15 / 0 / 0 | 失败，request-log |
| integrated | 通过 | 152 / 0 / 0 | 89 / 1 / 0 | 95 / 0 / 34 补跑 | 15 / 0 / 0 | 失败，request-log |
| rerun | 通过 | 152 / 0 / 0 | 90 / 0 / 0 | 95 / 0 / 34 | 15 / 0 / 0 | 通过，未改断言 |

### 复现与影响

1. **P4、MONGO2 有损保存。** 在 MongoDB 文档编辑器输入第五节 P4 样例，先格式化，再恢复原文直接点保存。两条路径都将 `9007199254740993` 变为 `9007199254740992`，指数和转义原文发生变化。模拟 `mongo_replace` 实参已失真。WK 用合法、无重复键样例复现，16 组 Chromium 还加入两个同名 d 键，仅余后者。检查 `src/mongoData.ts` 的文档解析与 `MongoWorkspace.tsx` 的格式化、保存路径。表格行详情的保护不覆盖这里。没有访问实际数据库。
2. **W7、T1、B5 键盘断点。** 在第一行名称列修改为 Edited，按 Tab 跳到链接按钮，接着 Shift+Tab 返回 tbody，没有进入相邻编辑器。WK 中上下键改变选中项，Home、End、PageDown、PageUp 未取消默认事件且选中项未动。该问题不依赖多选功能。
3. **L6 单数错误。** 在英文界面只改一项，底栏为 `1 pending changes`，预期 `1 pending change`。翻译键和占位符检查无法发现该错误。
4. **G2、F1、D1、W6 间歇失败。** 首轮 quit-guard 报 `Expected an enabled control`，未定位到具体控件。后两轮 request-log 报 `Idle console did not explain how to start recording`。该场景先等待 `.console-empty`，加载与未记录状态共用该类名，可能提前读取，原因未确证。按标题分别单跑各 3 次均通过，完整复跑通过。未将重跑结果覆盖首跑。
5. **W9 回焦边界。** 折叠侧栏后重试、确认框仍开着时返回元数据，取消再释放 SCAN，以及切到 DB 5、确认框内返回并完成 SCAN、取消后折叠，两条路径都回到工作区，Enter 发送 0 次。反向顺序先取消退出再返回元数据，焦点落到 CLI。此时按 Enter 会向模拟 DB 3 提交一次预填的 `INERT_SAMPLE_ONLY`，不按键为 0。需复核该时序的预期焦点。长集合菜单另测四类名称 × 16 组，检查首尾项滚动、4,800 个尾部字符的可见范围及命中，Esc、选择与 Tab 返回触发点。

### 逐项结果与证据索引

下表的通过只针对“实测”列明确覆盖的分支。表内及表后标明未验证的分支没有计作通过，不能推断验收目标全覆盖。下文一至七节保留复测输入、步骤和目标。第八节的原生项不计入无头测试。

- 路径均相对于独立保留的证据目录，截图不随代码提交。`index.html`、`matrix.tsv` 和 `shots.tsv` 索引 40 组 1,584 张截图。`extra.html`、`extra.tsv` 另列 520 张补充图，包括 32 张帮助与版本图。`issues.html` 为复现图，`screens.sha256`、`extra.sha256` 用于校验。
- 如 `home/bulk` 表示 `output/playwright/home/M02-bulk.png` 等组合，参数和状态取同目录 `M02.json`。按组合查看实际宽高、主题、语言、可见文本、读屏名、焦点、控件边界及探针记录的模拟调用。`ok` 仅表示探针完成，产品是否符合预期按实测值判断。
- `webkit.tsv` 将 90 个实际运行标题、fixture、各轮状态逐一对应。仅列短名时为 `tests/webkit/workspaceLifecycle.html?case=<短名>`。其余文件在 `tests/webkit/` 下，`wk-*.json` 与 `b9/` 为另行执行的无窗口 WK 补测。各轮目录含 `base.log`、`build.log`、`test.log`、`tokens.log`、`diff.log`，独立补跑另见 `cargo.log`。


#### 运行、构建与取图

| ID | 判定 | 实测及范围 | 证据或实际用例 |
| --- | --- | --- | --- |
| G0 | 通过 | macOS 27.4 arm64，Swift 6.4.4，Node 24.22.2，pnpm 12.29.0，Cargo 1.99.1。WKWebView 禁止激活且无窗口、非持久化，Chromium 160.0.8195.19 仅无头。 | first/base.log、RunnerSlow.swift、run.mjs |
| G1 | 通过 | tsc 与 Vite 均成功，帮助产物显示 1.5.0，仍有大于 500 kB 的分块警告。四处项目版本同步，仅 dbdock 根包变更。 | first/build.log、prechecks.log |
| G2 | 失败 | 多次全量运行曾在 WK 退出保护或调试空态中断。分项复跑能通过，稳定性未达标。各轮见上表。 | 各轮 test.log、cargo.log |
| G3 | 通过 | 每主题 95 对文字、17 对非文字，亮色最低 4.748 和 3.174，暗色 5.024 和 3.002。暗色非活动选中环尤其接近 3.0 下限。 | first/tokens.log |
| V1 | 通过 | M 全部 16 组，各 82 图，含重复交互状态。主窗各类视图在对应组件或应用壳内渲染。 | matrix.tsv、shots.tsv |
| V2 | 通过 | S 全部 16 组各 11 图，D 全部 8 组各 12 图。选中且聚焦的主题卡、四页设置、日志详情与跟随均有证据。 | aux、matrix.tsv |
| V3 | 通过 | 实测 PNG、视口、主题、语言对应，根元素无横向溢出，个别主窗纵向多 1 px。检查指定控件边界和代表图。未验证所有像素或切换瞬间的短暂闪回。 | audit.log、各组 JSON 的 bounds 和 overflow |

#### 主窗口与会话

| ID | 判定 | 实测及范围 | 证据或实际用例 |
| --- | --- | --- | --- |
| H1 | 通过 | 首读挂起、拒绝、重试、空列表、空组、搜索无结果可分辨。模拟连接失败后可在原处重试。未验证三个阶段逐个取消后的全部迟到组合。 | home 的 loading 至 filter、connection-scope、reconnect |
| H2 | 通过 | 选 3 项，筛掉一个 PROD，2 项可见。移动、导出范围一致，删除列出三名及隐藏数，取消写入 0。拖动多选另测。 | wk-scope.json、home/bulk、W4 |
| C1 | 通过 | 切换六引擎，检查选中标记、SSH 和端口控件。无效端口聚焦，改值撤销测试成功，取消离开保留草稿。未逐引擎验证所有认证、别名和连接错误的组合。 | engines、home 的 ssh/form/validation、connections.html?case=forms、new-url |
| C2 | 通过 | 非法 Enter 不写，换文件移除旧口令，预览、加密导入、跳过报告和防重入有效，表导出可以取消。未遍历所有冲突策略。 | home/preview、paste、connections.html 的 transfer、table |
| C3 | 通过 | 默认排除凭据。包含时默认加密，空口令、不匹配均被阻止。取消明文确认前后选择器和导出计数保持 2 和 2，明确确认后才有第三次导出。加密元数据不包含凭据。 | home 的 export/encrypt/plaintext、connections.html 的 transfer、export-progress |
| C4 | 通过 | 6 项同时最多启动 4 项，停止后 2 项未测。只重试失败项后调用总数为 5。 | aux 的 health-*、auxiliary.html?case=health |
| Q1 | 通过 | 有活动补全列表，查询切页、光标与执行高亮、Vim、搜索和输入焦点均有覆盖。 | sql 的 sql-edit/complete、switch-tabs、statement-highlight、editorTheme.html、W8 |
| Q2 | 通过 | 旧结果上方显示本次运行计时，849、851 px 均可见，队列取消不再发起请求。错误跳转有有效、越界和过期位置对照。未独立验证 D1 不可取消提示。 | sql、add-sql、query-ownership、prB3Round4.html?case=error-jump |
| Q3 | 通过 | 由同一结果打开图表及执行计划，窄窗原始计划和滚动可读，另有计划解析与图表单测。未验证多结果集与 ANALYZE 取消组合。 | sql 的 sql-result/chart/plan、prB8Polish.html 的 plan 两例、sqlPlan 和 resultChart 单测 |
| T1 | 失败 | 增改删栏分项可见，预览、丢弃保护和编辑安全用例通过。编辑时按 Tab 无法移到相邻单元格。 | details 的 grid-dirty/multiple/delete、dataGridEditSafety.html、W7 |
| T2 | 通过 | 选行后可展开抽屉，值与网格共享，关闭和重连时拦截未保存更改。未重启原生应用验证宽度持久化。 | grid/grid-row、row-details、reconnect-table、close-table、tableViewInteractions.html 的 drawers-and-focus |
| T3 | 通过 | 筛选侧栏后检查器仍显示全目录，可由检查器直接打开数据。305 项目录、空白名称、分页和重读均有实测。 | details 的 inspector-*、prB8Polish.html 的 inspector 两例、table-pagination |
| T4 | 通过 | 结构编辑可预览，未保存提示及仅 NOT NULL 变化的草稿保留，失败重试焦点仍在弹层，重新打开无过期草稿。 | details/schema、tableViewInteractions.html?case=schema-editor、prB8Polish.html?case=schema-retry-and-reopen |
| A1 | 通过 | 生成时有停止入口，后改 SQL 出现冲突而非替换。失败重试与来源快照用例通过，补测未执行 SQL。 | ai 的 ai-wait/conflict、assist-draft-regressions、assist-document-snapshot、assist-review |
| A2 | 通过 | 多轮回复中的围栏代码和列表按文本处理，切页、引用、草稿及滚动跟随有隔离检查，模拟 SQL 执行 0。 | ai 的 ai-chat/evidence、assist-chat-regressions、assist-pin、assist-background |
| MONGO1 | 通过 | PROD 下切换 Shell、表、树、JSON，执行合成只读行，展开与长列表滚动未错位。另测竞态与窄窗。未对每个视口重复索引请求故障。 | nosql 的 mongo-*、nosqlWorkspace.html 的 mongo、mongo-race、virtual-table |
| MONGO2 | 失败 | 草稿保护用例通过，但输入大整数后格式化和直接保存均改写数值，重复键也被合并。 | P4、wk-document*.json、nosql 的 mongo-before/after |
| REDIS1 | 通过 | 2,400 键切树，单键读取挂起、失败、重试后可筛选 hash，过期提示已翻译。string、list 有键徽标。未逐一验证 set、zset、stream、other 的详情及复制。 | nosql 的 redis-flat/loading/error/tree、nosqlWorkspace.html 的 redis、virtual-json-redis |
| REDIS2 | 通过 | 正常 GET 一次，拒绝危险命令没有新增调用，SELECT 后库号一致。反向时序焦点风险单列，未证明所有后端错误下的行为。 | nosql 的 redis-console/confirm/db、P3a、P3b、b9/redis.tsv |
| F1 | 失败 | 会话移焦、菜单、模态、模拟更新场景通过。首轮退出保护未能点击预期控件，后续单跑三次均通过。 | session-tabs、shell-layers、app-update、first/quit-*.log |
| F2 | 通过 | 快捷键打开两面板，取消回原输入，执行后保留目标焦点，搜索与列表键盘导航有实际断言。 | home 的 palette/quick、commandPalette.html、W2 |
| F3 | 通过 | 4 条消息仅保留 3 张卡片，有紧急播报，模拟复制成功及拒绝有不同反馈。未单独计时约 2 秒复原及悬停暂停。 | aux 的 toasts-*、auxiliary.html?case=toast |
| F4 | 通过 | 双入口模拟打开帮助、仓库，含拒绝与重试。四语双主题各 12 节，Redis 筛选后 3 节，Esc 恢复，快捷键 30 行，版本 1.5.0。 | resources、help.test.mjs |

#### 辅助窗口与安全

| ID | 判定 | 实测及范围 | 证据或实际用例 |
| --- | --- | --- | --- |
| S1 | 通过 | S 全部组合四页可达，选中主题标记与 3 px 偏移的焦点环并存，跨视图同步保留主窗内容。 | aux 的 general/editing、settings-layout |
| S2 | 通过 | 测试内联、打开失败、跨视图通知和时序，设置定位到 AI 表单，模型框可聚焦。原生窗口实例另验。 | aux 的 ai-top/ai、auxiliary.html 的 inline、broadcast、storage |
| S3 | 通过 | MCP 加载、错误重试、空、返回、复制失败状态分离，旧响应不覆盖。About 版本正常与兜底有对照。 | aux 的 mcp-*、settings-about、about、auxiliary.html?case=settings、F4 |
| D1 | 失败 | D 全部组合区分加载、关闭、无数据、筛选无结果，能展开慢详情、重试。独立控制台的空态说明在整套 WK 内间歇失败。 | aux 的 debug-*、W6 |
| D2 | 通过 | 上滚后出现恢复按钮，重启跟随可到列表底，展开详情暂停。清空确认默认取消，取消后行数不变。 | aux 的 debug-resume/follow、add-dbg、auxiliary.html?case=debug |
| P1 | 通过 | 历史范围失配时不标错句，运行中依原快照及实时内容更新。另用 PROD UPDATE 改为 SELECT 后重跑，三次检查均取原 UPDATE，取消后仍 1 次执行，确认后 2 次。 | wk-policy*.json、prB3Regressions.html、prB3FocusAndSnapshot.html 的 snapshot、prB3Round3.html 的 live-snapshot、prB3Round4.html 的 same-paste |
| P2 | 通过 | Mac 普通与 Vim 各 12 个 Ctrl 负例含选区、窗口分发、重复、组字 229。执行和计划增量均为 0。⌘ 对照依次执行当前句、全脚本、Vim 当前句各一次。 | wk-keys.json、prB3Round3.html?case=mac-keys |
| P3a | 通过 | 6 环境 × 11 输入，55 次弹窗默认取消，拒绝零调用并保留文本。非生产 5 次 KEYS 有警告，6 次 GET 各执行一次。另验生产脚本和管理命令。未对全部 55 项逐一双击确认。 | wk-guard.json、prB9Shell.html?case=redis-guards-and-focus |
| P3b | 通过 | 16 组 CLI SELECT 2 后均读取元数据、重新 SCAN，界面和模拟库均为 2。切库竞态、迟到回包、未知库锁定另有 WK 断言，不能把元数据读取失败视为已回退原库。 | nosql 的 stats.cli 和 stats.db、nosqlWorkspace.html?case=redis-race、b9/redis.tsv |
| P4 | 失败 | 行详情无损或拒绝处理的单测与交互用例通过。MongoDB 格式化或直接保存均会舍入，未阻止有损载荷。 | wk-document*.json、nosql、tableViewHelpers.test.mjs、tableViewInteractions.html?case=editing-and-json |

#### 四语、边界与 WebKit

| ID | 判定 | 实测及范围 | 证据或实际用例 |
| --- | --- | --- | --- |
| L1 | 通过 | Home 选择控件的本地化读屏名带连接名，选中状态与批量范围对应。 | home 的 full、bulk 和 labels、connection-scope |
| L2 | 通过 | 导入格式提示与粘贴占位符随四语切换，保留协议名和示例。 | paste 的 import、paste 和 labels |
| L3 | 通过 | 首个查询分别显示 Query 1、查询 1、查詢 1、クエリ 1，编号来自模板。多标签在 WK 中另验。 | sql/sql-edit、switch-tabs |
| L4 | 通过 | 非对象输入 [] 的错误、文档计数及 Shell 标题使用词典。日语显示シェル，中英文沿用 Shell。 | wording、nosql 的 mongo-shell、MongoWorkspace.tsx |
| L5 | 通过 | 合成 TTL 为 -2 时键详情显示本地化的过期状态。api.ts 仍有英文 gone 返回值，界面走带翻译的 formatRedisTtl。 | wording/redis-tree、RedisWorkspace.tsx |
| L6 | 失败 | 单项显示 1 pending changes，两项显示 2 pending changes。英文复数后缀虽已移入模板，单数仍错。 | details 的 stats.pending 和 multiple、TableView.tsx |
| L7 | 通过 | 独立截断提示翻译正确，无孤立前导点，正常目录另有对照。未构造每种前置统计同时被截断的情况。 | details 的 inspector-data/end 和 stats.truncated |
| L8 | 通过 | PK 的读屏名依次是 Primary key、主键、主鍵、主キー。 | ai 的 ai-evidence 和 stats.pk |
| B1 | 通过 | 连接、库、表、列均为 160 字符且尾号不同。调用参数命中预期表，布局无根级横滚。长集合菜单另做 64 次 WK，未逐个复制 160 字符的名称。 | add-long250、add-long251、b9/menu.tsv |
| B2 | 通过 | 挂起后失败与恢复覆盖首页、查询、AI、Redis 详情、MCP、日志和提交保护。乱序切换覆盖 Mongo、Redis、设置。未验证全部接口的所有返回排列。 | home、aux、sql、ai、nosql、W5、W9 |
| B3 | 通过 | 40 列下 250 行全挂载，251 和 1,000 行仅挂载可见区及缓冲，行高 28 px。Mongo 1,000 文档、Redis 2,400 键首中尾往返，挂载数均低于 80。 | add-long250、add-long251、grid、nosql、wk-grid.json、dataGridVirtual.html |
| B4 | 通过 | 减动效矩阵采样时活动动画为 0，普通模式 SQL 运行及图表有活动动画。未穷举每个动画的中间帧。 | shots.tsv 对应 JSON 的 motions、add-sql |
| B5 | 失败 | 键盘分段覆盖导航、IME、Vim、弹窗、NoSQL 和辅助视图。到网格 Tab 即离开编辑单元格，无法按预期完成纯键盘连续编辑。 | W1–W9、details 的 grid-Tab、grid-reverse-Tab |
| W1 | 通过 | 菜单只作用于顶层，重复分发、数字快捷键和监听清理断言通过。 | menu-shortcuts、shell-layers |
| W2 | 通过 | 取消回到触发点，执行保留目标焦点。 | palettes-focus |
| W3 | 通过 | 组字 Enter 不保存，确认后仅保存一次。 | group-ime |
| W4 | 通过 | 多选拖放范围、拖影和取消均有断言。 | drag-multiple |
| W5 | 通过 | 设置同步不覆盖主窗编辑，另验双尺寸。 | settings-layout、S1–S3 |
| W6 | 失败 | 首轮通过，随后两轮控制台初始提示断言失败，单项重跑三次均通过。 | request-log、replay/log-*.log、D1 |
| W7 | 失败 | 方向键可移动，Home、End、PageUp、PageDown 均未被处理，Tab 及反向 Tab 无法连续移格。NULL 与空串往返的完整载荷未验证。 | dataGridVirtual.html、dataGridEditSafety.html、prB8Polish.html 的 inspector-and-grid、wk-grid.json、details |
| W8 | 通过 | 补全打开时 Tab 插入候选，关闭时让出焦点。多行可 Esc 后 Tab 或 Ctrl+M 退出，挂起的补全在离开后关闭。 | sqlInputTab.html、editorTheme.html?case=sql-input-pending |
| W9 | 通过 | 生产标记、取消不执行、切库和草稿保护有实际断言。两条模态关闭回焦路径均未提交，反向时序有额外键盘风险，详见下文。 | nosqlWorkspace.html 的 mongo、mongo-race、redis、redis-race、virtual-table、virtual-json-redis、narrow-layout 和 prB9Shell.html 三例、P3a/P3b |

**未验证的分支**　现有模拟数据和断言不能证明所有驱动认证变体、逐阶段迟到取消、全部冲突策略、D1 的不可取消提示、ANALYZE 取消与多结果组合、所有 Redis 值类型以及完整 NULL/空串提交载荷。截图只覆盖取样时刻，不能排除短暂闪回或证明所有动画时长。键盘移格失败使连续操作在 W7 中断。下列为可重复执行的验收目标，缺口仍需补证。

## 一、运行边界与自动化门禁（§6.2.0–1）

- **G0　环境**　记录系统、Node（22.18+）、pnpm、Rust、Swift、浏览器版本和启动参数至 各轮的 `base.log` 和浏览器运行日志。先核对 [开发说明](../development.md)、`package.json`、`tests/webkit/Runner.swift` 与模拟边界。只用完全无头浏览器或禁止激活、无窗口、非持久化的 WKWebView。不得启动原生 App、抢系统焦点、移动系统鼠标或截桌面。发现外部请求、未模拟 IPC、系统剪贴板访问或开窗风险即停止。
- **G1　构建**　从仓库根目录、锁定依赖环境运行 `pnpm build`，记录 `build.log`。`tsc` 与 `vite build` 均退出 0，构建产物帮助页显示 1.5.0，无版本占位符残留。核对四个版本字段和锁文件差异。
- **G2　默认套件**　在 macOS 运行 `pnpm test`，记录 `test.log` 和各组通过、失败、跳过数。Node 单测、无窗口 WebKit、默认 Rust 测试都须实际运行并通过。区分默认忽略的集成测试与漏跑的门禁。非 macOS 跳过 WebKit 不能算通过。
- **G3　8 位 sRGB**　运行 `node --test tests/tokenContrast.test.mjs`，保存 `tokens.log`。分别核对 light、dark 的配对数、最小值与别名，文字 ≥ 4.5:1，关键边界、焦点环、选中指示 ≥ 3.0:1。另按截图核查组件实际使用的颜色与状态。

**已有自动化的定位方法**（拆跑仅用于定位，不能替代 G2）

```sh
pnpm test:ui
cargo test --locked --manifest-path src-tauri/Cargo.toml
node --test tests/i18n.test.mjs tests/locale.test.mjs tests/gridVirtual.test.mjs
node --test tests/sqlHistory.test.mjs tests/sqlStatement.test.mjs tests/tableImport.test.mjs
node --test --test-name-pattern "guards import previews|highlights the exact SQL|routes native menu" tests/webkit/webkit.test.mjs
```

`tests/webkit/webkit.test.mjs` 按英文测试标题过滤。下文已有用例的短名对应 `tests/webkit/workspaceLifecycle.html?case=<短名>`，带 `.html` 的文件在同目录。基线 Runner 的初始视口为 800×500，返回断言结果，不生成下列截图。不得启用 `--ignored`、在线模型、真实数据库或发布、更新、安装脚本。

### 无头补测方法与证据

1. 使用隔离的本地 Vite 测试页和临时浏览器上下文，参照 `workspaceLifecycle.html`、`connections.html`、`auxiliary.html`。加载应用模块前在临时 `dbdock.settings` 指定 `language`、`theme`，关闭自动检查更新。模拟 `window.__TAURI_INTERNALS__` 的 `invoke`、回调及窗口元数据、事件插件、对话框和内存剪贴板。白名单外请求一律拒绝并记错。仅允许本地测试资源，禁止接入用户配置、数据、服务或凭据。
2. 合成连接使用 `.invalid` 主机或仅作为字符串的回环地址，使用合成 ID、临时内存文件、虚构口令和固定模型回复。分别返回成功、空、失败、可手动释放的慢响应和乱序回包。危险操作只断言模拟调用次数与参数，绝不转给真实后端。证据仅存脱敏标记、计数和合成数据，口令、路径等敏感值不落日志或截图。
3. 例行视觉检查使用完全无头的页面截图，例如 Playwright 的 `headless: true`、`deviceScaleFactor: 1` 和指定 `viewport`。设置和调试组件分别隔离渲染，跨视图 WK 场景另用模拟窗口元数据加载 `src/main.tsx`，不打开系统窗口。等待字体与目标状态，校验 `innerWidth/innerHeight`、语言、`data-theme` 后逐态截取视口。慢状态先截再释放。
4. **证据位置**　按文首索引从组合、探针和状态查找原图及对应 JSON。无窗口 WK 断言与 Chromium 取图分开记录。

## 二、视口与双主题截图矩阵（§6.2.2）

每格均已取图。M 为主窗，S 为设置，D 为调试控制台。各视图实测状态以文首索引为准，定向 WK 用例不会按 40 格重复计数。

| 语言 | 主题 | 主窗 1280×800 | 主窗 760×480 | 设置 810×580 | 设置 650×440 | 控制台 620×300 |
| --- | --- | --- | --- | --- | --- | --- |
| `en` | 亮 | M01 | M02 | S01 | S02 | D01 |
| `en` | 暗 | M03 | M04 | S03 | S04 | D02 |
| `zh-CN` | 亮 | M05 | M06 | S05 | S06 | D03 |
| `zh-CN` | 暗 | M07 | M08 | S07 | S08 | D04 |
| `zh-TW` | 亮 | M09 | M10 | S09 | S10 | D05 |
| `zh-TW` | 暗 | M11 | M12 | S11 | S12 | D06 |
| `ja` | 亮 | M13 | M14 | S13 | S14 | D07 |
| `ja` | 暗 | M15 | M16 | S15 | S16 | D08 |

- **V1**　M01–M16 的 Home、ConnectionForm/SSH、SQL、表、AI、MongoDB、Redis、命令面板和快速跳转各状态均有证据。
- **V2**　S01–S16 的四页设置和 D01–D08 的控制台各状态均有证据。
- **V3**　逐张检查长文案、滚动边界、浮层与固定底栏。主操作、焦点、环境和危险提示完整可见或可滚至，无意外整页横滚、重叠、裁切、主题闪回。记录问题元素边界及截图。

## 三、主窗口逐态检查（M01–M16）

### 3.1 Home、连接与批量范围

已有 `connection-scope`、`card-badge`、`reconnect`、`drag-group` 和第七节 W3、W4。补测以下五态和跨筛选范围。

- **H1**　挂起首读、拒绝、重试返回空，再返回含空分组的列表并搜索不存在的名称。依次出现加载、可重试失败、创建或导入引导、空组、可重置的无匹配态。模拟 Keychain、SSH、DB 三阶段连接，取消后回放迟到结果，失败可原位重试，分组和搜索不丢失。
- **H2**　造六种环境和长名称，选中 3 项含 1 个 PROD，再把 PROD 筛掉。核对已选 3、隐藏 1、可见已选 2，分别全选可见、保留或清除隐藏项。移动、拖放、导出、删除的范围与 PROD 数准确，删除确认列出连接名称，取消零写入。卡片徽标不被挤掉，分组树可折叠、回焦。

### 3.2 ConnectionForm、SSH、导入导出与健康检查

已有 `connections.html?case=forms`、`connections.html?case=transfer`、`connections.html?case=export-progress`、`connections.html?case=table`、`auxiliary.html?case=health`。补测各分支的焦点和模拟 IPC 增量。

- **C1**　逐一选择 MySQL、PostgreSQL、SQLite、D1、MongoDB、Redis，按引擎切换认证和 SSH 别名，输入无效端口、未解析 URL，模拟测试成功后改值。标签和错误关联正确，旧成功态失效，测试/保存进度可区分。SSH 读失败可重试，空列表与无匹配分开。编辑连接或主机后切主机、换原文、按 Esc 或点遮罩，取消离开保留草稿，忙时不能重复提交。
- **C2**　粘贴合成 URL，选择普通和加密文件，换文件，模拟错误口令、冲突和部分跳过。预览来源与影响后才可写入，Enter 不能绕过校验，连按只提交一次，跳过项可复查。表导入零映射有禁用原因，PROD 写入取消为零调用，表导出可取消并恢复。
- **C3**　首次导出默认排除密码和 SSH 口令。勾选包含凭据自动开启加密，空白或两次不一致阻止选择路径。取消勾选清空隐藏字段，重开无残值，导出元数据时 `includeSecrets=false` 且不带旧口令。分别验证仅加密元数据与加密含凭据。**显式关闭加密并保留凭据**后确认框默认取消，取消或 Esc 时保存选择器与 `export_connections` 均新增 0 次。另行确认后取消模拟选择器仍零导出，返回模拟路径才显示导出进度并只提交一次。拒绝后可重试。
- **C4**　对超过 4 个连接批量检查，挂起首批并停止，释放为成功和失败。待开始、测试中、停止中、已停止、完成可区分，并发 ≤ 4，排队项不再启动，在途可收尾，未测数准确。仅重试失败不触及成功及未测项。

### 3.3 SQL、结果与执行计划

已有 `statement-highlight`、`queryRunOptions.html`、`query-ownership`、`transaction-pooler`、`switch-tabs`、`workbench`，以及 `tests/sqlPlan.test.mjs` 与 `tests/resultChart.test.mjs`。历史重跑另见 P1–P2。

- **Q1**　打开溢出的查询标签，修改草稿、切页、返回。输入多句含引号分号的 SQL，触发补全、选区、搜索、Vim 和单行 WHERE。标签、脏态与运行态清楚，补全不裁切，焦点和光标所属一致。按 W8 检查 Tab。
- **Q2**　先返回旧结果，再挂起执行和排队请求。另在 850 px 宽度断点两侧（849、851 px）补测，窄窗中仍能看到运行、计时、排队和进度，旧数据与当前状态可区分。取消排队项后释放前项，不执行已取消项。在途取消只针对对应请求，不可取消的 D1 有说明。注入带行号的错误，原始错误可读、可复制，有效位置能定位，过期或越界位置不误跳。
- **Q3**　返回空、截断、含 NULL 的多结果集，切换结果、图表、计划并注入计划错误。行数、截断和导出范围准确，换图表不重发 SQL，多结果页签可达。分别模拟 EXPLAIN 与 ANALYZE，后者取消时零执行，展开节点和错误恢复正常。改变 SQL 后标明旧结果，重跑按 P1 核对。

### 3.4 表、行详情、对象与结构

已有 `dataGridVirtual.html`、`dataGridEditSafety.html`、`row-details`、`table-pagination`、`switch-tabs`、`close-table`、`reconnect-table`。补测 W7、P4 和以下状态。

- **T1**　在含主键、二进制、NULL、空串和 DEFAULT 的表分别增、改、删各 1 行。选中/失焦仍能区分脏态，二进制只读。数据页计数分项正确，切结构页隐藏，切回不丢。预览 SQL、复制、Esc 和取消 Discard 不写入或丢更改，确认放弃才清空。打开上层弹窗按 ⌘S 不穿透。
- **T2**　清空临时偏好后选行，RowDetails 默认收起。展开、调宽、折叠、刷新，偏好生效。编辑长文本和 JSON，网格与抽屉共享待提交值，复制有反馈。先撤销当前字段再 Esc 关抽屉，回焦网格。切页、重连、关标签和退出时未提交值有保护。
- **T3**　侧栏筛到单表，在 ObjectInspector 查看其他表。全目录、NOT NULL、默认值、复制名和打开表数据准确。改每页行数后失焦、翻页、取消筛选，非法输入还原，慢读有进度，失败可恢复。受保护连接说明 WHERE 限制。
- **T4**　SchemaEditor 修改已有列，核对类型、可空与默认值回填。空名、重名阻止预览或提交。有效修改可预览并复制，Esc、遮罩和关闭时取消丢弃保留草稿，保存失败可恢复，未确认无 `sql_apply_schema`。

### 3.5 AI Draft 与 Chat

已有 `assist-chat`、`assist-pin`、`assist-background`、`assist-review`、`assist-document-snapshot`、`draft-shortcuts`、`external-drafts`。只用模拟模型，补测冲突、取消及失败恢复。

- **A1**　未配模型时进入 AI 设置。换成模拟回复后生成 Draft，挂起、Stop、迟到、失败、重试，再切来源标签并编辑原文或选区。进度与 Stop 可见，过期回复不覆盖编辑。冲突保留草稿，可复制或插入新查询，重试不静默换目标，复制失败重试不重新生成。AI 操作不执行 SQL。
- **A2**　Chat 输入含围栏代码、列表和 HTML 字符的多轮回复。代码按文本显示，可复制或新标签打开，不运行 HTML/SQL。上滚时不强拉到底，回底再跟随。切参考表取消后历史仍在，不同标签的未发内容、引用和回复不串用。

### 3.6 MongoDB 与 Redis

补测 W9、P3–P4。两工作区均用合成 PROD 与非生产会话，分别截取首载、空、失败、重试和有数据状态。

- **MONGO1**　切库、选集合，切换文档列表、表格和树。展开深层数组再折叠，检查懒展开、键盘选中与滚动定位。清除筛选、输入错误 JSON、翻页。Shell 执行模拟只读行，检查输出与错误。连接、库、标签和 PROD 标记始终正确。
- **MONGO2**　编辑文档、打开索引，试用非对象、格式化与撤销。分别用遮罩、关闭键、Esc、切库、关标签/会话和退出尝试离开。取消后草稿与脏标保留，保存中禁止重入，失败仍可修正，未确认时无新增、替换或删除 IPC。
- **REDIS1**　用带冒号的多层键和重复 SCAN 页在扁平列表与前缀树间切换。逐类查看 string、hash、list、set、zset、stream、other，检查徽标、只读值、成员筛选、复制、TTL 与已消失键。无改值、改 TTL 或新建键入口。SCAN 失败与右侧详情加载/错误互不覆盖。
- **REDIS2**　打开 Console，输入合成只读命令，模拟成功、错误和清空。切换生产与普通会话，核对库号、底部状态与生产警示，执行 P3 的确认和切库检查。

### 3.7 会话、面板与快捷键

已有 `session-tabs`、`shell-layers`、`commandPalette.html`、`quit-guard`、`app-update` 和 W1–W2。

- **F1**　打开 Home、连接中和多个已连接标签。方向键移焦、Enter 激活、Ctrl+1…9 切会话，当前项滚入视口，独立关闭键含目标名。打开菜单、表单和危险确认，检查初始焦点、Tab 环绕、IME、Esc 逐层回退和默认取消。未保存退出可撤销，提交中不误关。仅模拟更新检查、关闭自动检查与退出保护，绝不调用真实更新器。
- **F2**　以 ⌘⇧P、⌘K 分别开 CommandPalette 和 QuickNavigation。挂起加载、搜索同名异组项、收藏、筛选、移动选中项、Esc 或执行。图标、路径、环境可辨，加载时无假「无匹配」，键盘与悬停可区分。关闭回焦，执行不抢新目标焦点。
- **F4　帮助与外链**　从两个「关于」入口触发帮助与仓库链接。模拟 `open_help`、`open_github` 成功和拒绝，不调用系统浏览器。检查单次派发、错误恢复，在隔离的无头帮助页核对四语章节、搜索、快捷键表和版本。已有 `tests/help.test.mjs` 只验证静态资源与模板。

## 四、辅助窗口（§6.2.2）

已有 `auxiliary.html?case=` 下的 `inline`、`broadcast`、`storage`、`settings`、`toast`、`debug` 和 W5–W6。补测每种尺寸与错误分支。

- **S1　General**　导航前进/后退并切换语言、主题、Vim 和编辑器偏好。失焦时回当前导航，已选主题边框与勾选标和键盘焦点环分离，同时选中并聚焦也可辨。模拟其他视图同步，主窗草稿保留。
- **S2　AI service**　由主窗发起 AI 设置请求，模拟内联、新建未就绪、已就绪复用、先就绪后 IPC 返回及打开失败。分别走 BroadcastChannel 与 storage 路径，目标页和模型框可见、正确聚焦，无重复处理，已有编辑不丢失，失败可恢复。
- **S3　MCP 与 About**　MCP 挂起、返回空数组、失败、重试、迟到及复制失败。状态可区分，旧响应不覆盖新结果。菜单与设置中的 About 分别模拟返回 1.5.0 和读取失败，品牌和本地化版本兜底相同，无虚构版本。
- **D1　DebugConsole**　未记录、已开启无数据、筛选无结果分别截图。注入请求日志、慢详情和缺失详情，用键盘展开/收起，`aria-expanded` 与正文一致，检查错误和重试，查看不会触发原操作。
- **D2　自动跟随**　滚到底部追加日志，上滚或展开详情后追加，再收起并恢复跟随。暂停时阅读位置稳定，恢复后跟随最新记录，清空取消保留内容。
- **F3　Toast（主窗 M01–M16）**　连续发 4 条长消息，最多显示 3 条。检查播报级别、悬停/聚焦暂停、模拟复制成功后约 2 秒复原与失败反馈，矮窗仍可操作。

## 五、合入后的安全复测

以下为复测步骤和验收目标。P1、P2 与 P3a 另用定向 WK 用例检查，P3b 与 P4 还在 M01–M16 实测。

- **P1　Run again 原始快照与执行中高亮**　执行 `SELECT 1; SELECT 2;` 中第一句，保留结果。把第一句改成 `SELECT 9;`，光标移到第二句，连续两轮从旧结果点 Run again，每轮挂起后再释放。核对原始 SQL、范围、执行模式、会话与每次独立的保护检查。只提交原第一句，原位置文本不匹配时显示正在执行历史快照，不高亮当前句或别处的同文。恢复原位置内容再重跑，只高亮原范围，移动光标不改变运行中标记，完成后回到当前预览。另测选区、整段脚本、需确认的模拟请求与取消，取消零执行。
- **P2　macOS 非平台组合键**　在 SQL 编辑器内及快捷键分发层分别按 `Ctrl+Enter`、`Ctrl+Shift+Enter`（`ctrlKey=true`、`metaKey=false`），包括有选区、重复按键与 IME 229。等待队列释放，`sql_execute` 与 `sql_execution_plan` 增量均为 0，无延迟执行。用正常 `⌘Enter` 和 `⌘Shift+Enter` 对照，分别只提交选区或当前句、整个脚本一次。浮层或组字中不得穿透。
- **P3a　Redis CLI 确认**　在 `local`、`development`、`testing`、`staging`、`production`、`none` 六环境分别向模拟输入框填入 `FLUSHALL`、`FLUSHDB`、`SHUTDOWN`、`CONFIG SET`、`CONFIG REWRITE`、`SCRIPT FLUSH`、`DEBUG`、`CLUSTER RESET`、`SWAPDB` 及合成参数，加入前导/连续空格、混合大小写、等价引号。每项均先显示默认取消的 FeedbackDialog，按 Esc 或取消保留原输入，`redis_command` 增量为 0，明确确认才模拟一次，双击不重发。`KEYS *` 仅 PROD 必须确认，其他环境显示行内警告。以 `GET fixture` 对照不误报。
- **P3b　Redis 切库一致性**　在 DB 0 挂起 SCAN 和详情，分别从选择器与 CLI 输入 `SELECT 2`。核对 `redis_select`、`redis_command` 顺序，不允许静默绕过库状态同步。支持切换时只切一次，成功后库号、键数、游标、列表、详情和后续命令均属 DB 2，旧包迟到无效。若 CLI 禁用切库，必须明确提示且零切换。失败或取消留在原库，切库期间不得把待确认的操作发往新库。
- **P4　JSON 无损处理**　在行详情、长文本编辑器和 Mongo 文档输入原文 `{"n":9007199254740993,"v":1.2300e+40,"s":"a\\b\"c\n\u4e2d"}`，另测超大整数、嵌套数组、重复键与非法转义。格式化、展开、复制、撤销、再次打开并检查模拟保存载荷。逐个比对原始数字和字符串转义 token，除字符串外的排版空白可变。禁止用 JS 浮点转换后的对象判等。任何无法无损处理的路径必须明确拒绝，保留原文和草稿，零写入，不能静默舍入、改义或丢键。

## 六、四语言与硬编码清零（§6.2.3）

已有 `tests/i18n.test.mjs`、`tests/locale.test.mjs` 验证部分文案、占位符与语言解析。补测以下八处。每处对照 `src/components/` 下对应组件或 `src/api.ts`、词典和实际 DOM，在四语的全部 M 组合记录可见文本、占位符、读屏名。核对参数、数字与专名不丢失，非英文界面无未翻译的整句或英文拼接。行号以规范基线为准，移动后按语义查找。

| 条目 | 源码位置 | 输入与步骤 | 可观察预期 |
| --- | --- | --- | --- |
| L1 | `Home.tsx:516` | 聚焦连接选择控件并切换选中 | 本地化读屏名包含对应连接名，选中状态准确 |
| L2 | `ImportDialog.tsx:31–36,145` | 打开导入，切格式并清空输入 | 格式说明与粘贴占位符均随语言切换 |
| L3 | `SqlWorkspace.tsx:107,111,376` | 新建第 1、2 个查询，查看页签和列表 | `Query N` 使用本地化模板，编号一致 |
| L4 | `MongoWorkspace.tsx:102,250,524` | 输入非对象、翻页、展开 Shell | 对象校验错、`of {count}` 总数、Shell 标题走词典 |
| L5 | `api.ts:323` | 模拟已选 Redis 键过期并重读 | `gone` 以本地化状态显示，无旧值残留 |
| L6 | `TableView.tsx:488` | 制造 1 项及多项待提交变更 | 总数及分项符合各语种模板，无硬拼英文复数 |
| L7 | `ObjectInspector.tsx:37` | 返回截断结果，有/无前置统计各一次 | 截断提示已翻译，独立出现时无孤立前导点 |
| L8 | `DatabaseChat.tsx:76` | 展开含主键的表结构，检查可访问名称 | `PK` 图标有本地化主键说明，不只读出缩写 |



## 七、边界与 WebKit（§6.2.4）

### 7.1 边界补测

- **B1　长名称**　将连接、库、表、列名分别换成 160 字符中日英混排并保留不同尾号。查看卡片、标签、面板、网格与危险确认。全名可辨，环境与操作不被挤掉，选中、复制与确认都指向正确 ID。
- **B2　慢响应与失败**　对 H1、C1–C4、Q2、T3、A1、MONGO1、REDIS1、S3、D1 分别挂起、拒绝、重试并逆序释放。加载与空态分开，错误落在正确区域，旧状态不覆盖新请求，无重复写或未处理异常。
- **B3　大数据**　分别生成 250、251、1000 行 × 40 列可编辑表，1000 条含深层对象及长字符串的大文档，2001 个以上含多层前缀的 Redis Key。首、中、尾往返快速滚动，记录首末 ID、挂载行数、行高、焦点和编辑值。网格恒为 28 px，跨阈值字体不跳变，大列表 DOM 随视口受限，滚动无错行、空洞或草稿丢失。基线网格用例不能替代三组实量检查。
- **B4　减动效**　普通模式与 `prefers-reduced-motion: reduce` 对照，触发开关、弹窗、加载、骨架和运行图标。检查计算样式与活动动画，减动效时无旋转、入场、位移或闪扫，状态仍可读。
- **B5　纯键盘全链路**　仅用无头页面键盘从 Home 经分组、连接、会话、面板、SQL、表格/抽屉、AI、Mongo、Redis 到设置、调试和退出取消。每步记录 `activeElement`、焦点环、可访问名称及层级，核对 Tab/Shift+Tab、方向键、Enter、Esc、IME 229、Vim，焦点可见可退，危险确认默认取消，快捷键不穿透。

### 7.2 WebKit 场景追踪

W1–W6 按原场景名追踪。W7–W9 是规范中的场景名，实际 fixture 和无窗口补测见逐项结果。

| ID / 规范场景 | 场景与输入 | 可观察预期 |
| --- | --- | --- |
| W1 `menu-shortcuts` | `menu-shortcuts` 模拟菜单消息与 Ctrl/⌘ 数字键，叠加模态后重复 | 只命中当前层一次，组字不触发，卸载后监听清理 |
| W2 `palettes-focus` | `palettes-focus` 从输入框分别打开两面板，Esc 后再开并执行 | 取消回触发源，执行后焦点留给目标 |
| W3 `group-ime` | `group-ime` 重命名时先用 IME Enter 上屏，再单独提交 | 第一次零保存，第二次只保存完整名称一次 |
| W4 `drag-multiple` | `drag-multiple` 合成多选拖放事件，核对拖影、源卡与目标计数，取消 | 范围一致，取消不移动，未选项不受影响 |
| W5 `settings-layout` | `settings-layout` 模拟设置页导航、跨视图切语言、主题与编辑偏好 | 主窗同步、SQL 保留，按 S1–S3 复查两种尺寸 |
| W6 `request-log` | `request-log` 注入成功与失败的合成请求，筛选并展开详情 | 日志与原请求一致，不重发查询，按 D1–D2 补测跟随 |
| W7 `grid-keyboard` | `grid-keyboard` 编辑中正反 Tab、Home/End、PageUp/Down、Esc，跨虚拟窗口，置 NULL 后改空串 | 正确移格和滚入，Esc 可撤销，焦点/失焦及脏态可辨，NULL 与空串载荷不同 |
| W8 `sql-input-tab` | `sql-input-tab` 在单行 WHERE 关闭/打开补全按 Tab，多行用 Esc 后 Tab 或 Ctrl+M 再移焦 | 无补全正常离开，有补全选词，不误插制表符，多行可脱离且内容不变 |
| W9 `nosql-prod-guard` | `nosql-prod-guard` 打开 PROD Mongo/Redis，对照非生产和 SQL，做 P3a–P3b 并取消危险操作 | 上下文、PROD 警示与目标一致，取消零调用，未保存文档不丢失 |



## 八、原生验证均未执行，须经 Owner 单独授权

以下项目均未验证。由 PM 单独申请授权，获批前禁止启动原生 Tauri、操作桌面或访问系统资源。授权后也只可在约定的隔离环境和合成数据范围内验证，禁止对真实数据做破坏性操作。按 `native/<ID>/` 单独记录授权范围、步骤和脱敏结果。

| 项目 | 无头替代及其证据 | 仍需单独授权验证的范围与预期 |
| --- | --- | --- |
| N1 未验证，需授权 · 窗口与焦点 | F1、S1–S3、D1、W5–W6 的模拟事件、iframe 与 DOM 焦点 | 从系统菜单及 AI 入口实际打开设置、调试控制台和帮助窗口、重复打开复用、关窗、重开和退出。核对窗口实例、原生菜单路由、焦点切换/回退与监听释放，无重复或失焦 |
| N2 未验证，需授权 · 系统文件选择器与剪贴板 | C2–C3、T2、F3 模拟选择、取消、失败与复制计数 | 用临时文件验证系统选择器取消不写、选定目标与焦点恢复。系统剪贴板交互另行授权，模拟成功不证明系统权限 |
| N3 未验证，需授权 · 钥匙串 | H1、C1、C3 仅核对模拟阶段、开关和参数 | 独立测试钥匙串中核对授权、拒绝和取消，拒绝不泄漏或继续导出。不得读取用户凭据 |
| N4 未验证，需授权 · 真实连接 | H1、C4、Q2、P3b 等仅核对模拟 IPC 和界面状态 | 仅限另行批准的隔离测试实例和只读探针，核实驱动、取消与断连。无头模拟不能证明真实连接或服务端效果 |
| N5 未验证，需授权 · VoiceOver | B5、L1–L8、W1–W9 检查键盘、DOM 语义与可访问名称 | 实机听读标签、选中态、弹窗顺序、错误与动态播报，核对焦点返回。DOM 断言不能证明系统朗读 |
| N6 未验证，需授权 · SSH | C1 的合成别名、端口校验、配置草稿和失败提示 | 需授权在隔离测试主机核实主机身份提示、隧道建立、取消、超时与回收。未读取本机 SSH 配置或私钥 |
| N7 未验证，需授权 · 真实导入、导出与传输 | C2、C3、Q3 仅验证预览、拒绝、进度、取消和模拟载荷 | 需授权使用隔离临时文件和合成端点，验证实际写入、加密往返、传输中止和残留清理。不得对用户数据执行操作 |
