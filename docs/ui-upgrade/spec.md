# DBDock UI 大升级设计规范（P0）

- **基线版本**：`main` `1.4.1`（`dfcfafc`）
- **目标版本**：`1.5.0`
- **技术栈**：Tauri 2 + React 19 + Vite + CodeMirror 6 + Lucide React + 原生 CSS
- **输入来源**：Designer 全仓库视觉与组件审计 + Engineer（Lane A）只读审计 + Engineer AGY（Lane B）只读审计 + 8 位 sRGB 对比度实测
- **协作分工**：
  - **Lane A（Engineer / codex）**：设计系统基座（`src/styles.css` `:root` Token 与共享基础控件，**单独首笔小 PR**）+ 外壳与管理页（`App`、`Home`、`ConnectionForm`、`SshHostsDialog`、`SettingsDialog`、`McpSettings`、`Dialogs`、`FeedbackDialog`、`Toast`、`CommandPalette`、`QuickNavigation`、`HealthDialog`、`ImportDialog`、`TransferDialog`、`TableTransfer`、`DebugConsole`、`AboutDialog`、`useAppMenu`、`navigation`）+ `src/i18n.ts` / `src/messages-extra.ts`。
  - **Lane B（Engineer AGY）**：数据工作区（`SqlWorkspace`、`QueryView`、`QueryOutput`、`ExecutionPlanView`、`SqlInput`、`CodeEditor`、`AiSupport`、`DatabaseChat`、`TableView`、`VisualFilter`、`DataGrid`、`RowDetails`、`ObjectInspector`、`SchemaEditor`、`MongoWorkspace`、`RedisWorkspace`）。**Track A 纯交互/性能 PR 在 spec 定稿后即可并行启动；Track B 视觉/主题/共享组件 PR 在 Lane A Token PR 合并后合入。**

---

## 一、设计方向与总体原则

### 1.1 视觉气质：「沉静精密工作台（Calm Precision Workbench）」
DBDock 面向多引擎数据库（MySQL / PostgreSQL / SQLite / Redis / MongoDB / Cloudflare D1）的日常高频研发与运维。本次升级聚焦四个目标：
1. **克制而有层次的纸面与墨色**：将当前亮/暗偏平灰的三档背景升级为微冷中性的四阶表面（Surface 0–3）与三阶边框，消除阴影与悬停滤镜混杂，让数据、代码与状态成为视觉主角。
2. **严格解耦的环境与业务语义**：完整保留 6 套环境语义（`local` / `development` / `testing` / `staging` / `production` / `none`），为首页筛选胶囊降噪，**禁止主键/脏态/警告错借 `--env-staging-*`**；将 `production` 安全警示条统一覆盖 SQL、MongoDB、Redis 全部工作区与高危确认弹窗。
3. **跨引擎体验一致与大数据量流畅**：把 `MongoWorkspace` 与 `RedisWorkspace` 纳入与 `SqlWorkspace` 同源的工作区外壳、统一 CodeMirror 主题与统一表格/抽屉/分割线/空态/加载/错误组件；补齐可编辑大表、大文档集合、千级 Redis Key 的虚拟滚动与键盘可达性。
4. **键盘优先与严格无障碍**：全站达到 WCAG 2.1 AA（正文 ≥ 4.5:1，本规范全部文字实测 **≥ 5.00:1**；关键边界、焦点环与选中指示 ≥ 3.0:1，本规范全部实测 **≥ 3.22:1**）；清除可点击 `<div>`/`<li>`、弹窗快捷键泄漏、单行编辑器 Tab 陷阱与无确认丢数据风险。

### 1.2 保留基线与共享文件边界
- **密度基线**：沿用 `--tool-size: 28px`、`--tool-gap: 4px`、等宽数字 `tabular-nums` 与紧凑数据工具密度，不做消费级留白膨胀。
- **既有优质交互**：保留 `FeedbackDialog` 原生 `<dialog>` `showModal()` 与危险操作默认取消；保留 `Toast` 分级 `aria-live` 与悬停/焦点暂停；保留 `CommandPalette` 的 IME `keyCode === 229` 防护与收藏能力；保留四语言（`en` / `zh-CN` / `zh-TW` / `ja`）与 `prefers-reduced-motion` 减动效兼容。
- **共享文件边界**：Lane A 拥有 `src/styles.css` `:root` Token 段、共享基础控件段与 `src/i18n.ts`/`src/messages-extra.ts`；Lane B 若需新增 Token 或词条，在 Lane A Token PR 阶段对齐，或仅在自身独立区块追加，避免交叉编辑同一代码段。

---

## 二、视觉系统（Visual System & Design Tokens）

### 2.1 色彩 Token 定义（Light / Dark 全量，8 位 sRGB 验证）

> 以下全部 Token 已经过 8 位 sRGB WCAG 对比度脚本校验（亮/暗共 126 组关键配对）：**全部文字配对 ≥ 5.00:1**，**全部非文字焦点环/边框/选中竖条 ≥ 3.22:1**。

#### A. 表面、边框与文字
| 新 Token | 亮色（Light） | 深色（Dark） | 用途说明 |
| --- | --- | --- | --- |
| `--surface-0`（别名 `--bg`） | `#ffffff` | `#141518` | 主画布、编辑器、数据网格、弹窗内容底面 |
| `--surface-1`（别名 `--bg2`） | `#f6f7f9` | `#1b1d21` | 侧栏、顶栏、工具条、状态栏、次级卡片底 |
| `--surface-2`（别名 `--bg3`） | `#eceef2` | `#24272d` | 悬停底面、分段轨道、表头悬停、内嵌代码 |
| `--surface-elevated` | `#ffffff` | `#202228` | 弹窗、菜单、命令面板、补全浮层、Toast 底面 |
| `--border-subtle` | `color-mix(in srgb, var(--line) 65%, var(--bg))` | `color-mix(in srgb, var(--line) 65%, var(--bg))` | 数据网格内格线、弱分割线（从 `.sql-workspace` 提升至 `:root`） |
| `--border-default`（别名 `--line`） | `#dcdfe6` | `#2e313a` | 区域分割线、卡片与输入框默认描边 |
| `--border-strong` | `#838a9c` | `#686e7e` | 关键控件边界、滑块/复选框边界（对底 3.22–3.58:1） |
| `--text-primary`（别名 `--fg`） | `#18191d` | `#eef0f4` | 主正文、标题、网格文本（≥ 15.8:1） |
| `--text-secondary`（别名 `--muted`） | `#5c606c` | `#9ea4b2` | 次要说明、列头、元信息、时间戳（≥ 5.8:1） |
| `--text-null`（别名 `--null`） | `#5a6270` | `#9ba3b4` | 数据库 `NULL` / `DEFAULT` 斜体占位（≥ 5.8:1） |

#### B. 强调色、焦点环与选中态
| 新 Token | 亮色（Light） | 深色（Dark） | 对比度与用途 |
| --- | --- | --- | --- |
| `--accent-light` | `#0062cc` | `#0062cc` | 亮色主强调色（设置页主题缩略图共用） |
| `--accent-dark` | `#a8a2ff` | `#a8a2ff` | 深色主强调色（设置页主题缩略图共用） |
| `--accent` / `--accent-fill` | `var(--accent-light)` | `var(--accent-dark)` | 主按钮底色、链接、激活图标（5.80 / 8.07） |
| `--accent-hover` / `--accent-fill-active` | `#0052ad` | `#bcb7ff` | 主按钮悬停/按下态（替代 `filter: brightness` 与 `black` 混色） |
| `--accent-fg` | `#ffffff` | `#141518` | 实心主按钮/选中胶囊前景（5.80 / 8.07） |
| `--focus-ring` | `#0055b3` | `#beb8ff` | **不透明**键盘焦点环（7.24 / 10.1，彻底修复旧版 45%/65% 半透明环 2.01/2.81 不达标） |
| `--sel` | `#e6f0ff` | `#2a2b40` | 柔和选中底色（须配合 `--sel-indicator` 或边界使用，不再单靠低对比底色） |
| `--sel-indicator` | `var(--accent)` | `var(--accent)` | 列表、命令面板、行详情当前项左侧 `2.5–3px` 竖条（≥ 5.4:1） |

#### C. 语义色（危险 / 成功 / 警告 / 品牌）
| 新 Token | 亮色（Light） | 深色（Dark） | 对比度与修复说明 |
| --- | --- | --- | --- |
| `--danger` | `#c62828` | `#f06a6a` | 危险图标、错误描边、删除行背景基底 |
| `--danger-text` | `#a61e22` | `#ff9e9e` | **全部危险/错误文字与描边危险按钮**（≥ 6.5:1，修复旧版 4.38/4.06 不达标） |
| `--danger-bg` | `#c62828` | `#c93138` | **实心危险按钮底色**（统一取代硬编码 `#e5484d`） |
| `--danger-fg` | `#ffffff` | `#ffffff` | 实心危险按钮文字（5.42 / 5.32，修复旧版 3.91 不达标） |
| `--ok` | `#21875a` | `#4cc38a` | 成功图标、录制状态绿点、新增行基底 |
| `--ok-text` | `#176644` | `#7de0b0` | 成功文字、执行耗时、健康通过（≥ 6.2:1） |
| `--warn` | `#c97a00` | `#f0a93b` | 警告图标、待提交栏/脏单元格基底（取代硬编码 `#f5a524`） |
| `--warn-text` | `#824c00` | `#ffd080` | 警告文字、待提交计数（≥ 6.4:1） |
| `--brand-coral` | `#ff674d` | `#ff674d` | 关于页与彩蛋纸船品牌珊瑚红（取代 4 处硬编码 `#ff674d`） |

#### D. 数据工作区专用语义 Token（彻底解除对环境色与焦点环的错借）
| 新 Token | 亮色（Light） | 深色（Dark） | 用途与对比度 |
| --- | --- | --- | --- |
| `--grid-header-bg` | `var(--surface-1)` | `var(--surface-1)` | 网格列头与行号列底面 |
| `--grid-border` | `var(--border-subtle)` | `var(--border-subtle)` | 网格单元格分割线 |
| `--grid-row-hover` | `color-mix(in srgb, var(--surface-2) 60%, var(--surface-0))` | `color-mix(in srgb, var(--surface-2) 55%, var(--surface-0))` | 网格行悬停底色 |
| `--grid-row-stripe` | `color-mix(in srgb, var(--surface-1) 55%, var(--surface-0))` | `color-mix(in srgb, var(--surface-1) 50%, var(--surface-0))` | 可选极淡斑马纹 / 骨架偶数行 |
| `--grid-cell-selected-ring` | `var(--focus-ring)` | `var(--focus-ring)` | 网格**聚焦中**选中单元格外框（7.24 / 10.1） |
| `--grid-cell-selected-ring-inactive` | `#7e8699` | `#6e7587` | 网格**失焦后**选中单元格外框（3.65 / 3.96，明确区分焦点归属） |
| `--grid-dirty-bg` | `color-mix(in srgb, var(--warn) 18%, var(--surface-0))` | `color-mix(in srgb, var(--warn) 18%, var(--surface-0))` | 脏单元格底色（取代硬编码 `#f5a524`） |
| `--grid-dirty-border` | `#b56b00` | `#e59a1a` | 脏单元格角标/左条、行详情脏输入框边框（4.14 / 7.80，解除借用 `--env-staging-bg`） |
| `--grid-inserted-bg` | `color-mix(in srgb, var(--ok) 11%, var(--surface-0))` | `color-mix(in srgb, var(--ok) 12%, var(--surface-0))` | 待插入行底色 |
| `--grid-deleted-bg` | `color-mix(in srgb, var(--danger) 10%, var(--surface-0))` | `color-mix(in srgb, var(--danger) 12%, var(--surface-0))` | 待删除行底色 |
| `--pending-bar-bg` | `color-mix(in srgb, var(--warn) 14%, var(--surface-0))` | `color-mix(in srgb, var(--warn) 14%, var(--surface-0))` | 待提交变更栏底色 |
| `--key-primary` | `#8a5000` | `#f4be66` | 主键钥匙图标、行详情撤销按钮（6.07 / 9.97，解除借用 `--env-staging-text`） |
| `--object-view-fg` | `#6e38b5` | `#cba6ff` | 侧栏与检视器视图图标色（6.76 / 8.39，取代硬编码 `#b07cf7`） |
| `--cell-null-bg` | `var(--surface-2)` | `var(--surface-2)` | `NULL` / `DEFAULT` 微胶囊背景 |
| `--cell-bool-fg` | `#0f6e8c` | `#7dd3fc` | 布尔值语义色（5.79 / 10.9） |
| `--num` / `--cell-num-fg` | `#1d4ed8` | `#f4b97f` | 数值列与数字字面量（6.70 / 10.6） |

#### E. 代码编辑器与语法高亮 Token（全站 CodeMirror 共用）
| 新 Token | 亮色（Light） | 深色（Dark） | 对比度与用途 |
| --- | --- | --- | --- |
| `--editor-bg` / `--editor-gutter-bg` | `var(--surface-0)` | `var(--surface-0)` | 统一编辑器底面与行号槽底色（杜绝 One Dark `#282c34`） |
| `--editor-active-line` | `color-mix(in srgb, var(--accent) 6%, transparent)` | `color-mix(in srgb, var(--accent) 7%, transparent)` | 仅 `.cm-focused` 生效的当前行底色 |
| `--editor-statement-tint` | `color-mix(in srgb, var(--accent) 5%, transparent)` | `color-mix(in srgb, var(--accent) 6%, transparent)` | 当前 SQL 语句高亮底色 |
| `--editor-selection` | `color-mix(in srgb, var(--accent) 20%, var(--surface-0))` | `color-mix(in srgb, var(--accent) 24%, var(--surface-0))` | 编辑器文本选区 |
| `--editor-popover-bg` | `var(--surface-elevated)` | `var(--surface-elevated)` | 补全弹窗与搜索面板底色 |
| `--syntax-keyword`（别名 `--sql-keyword`） | `#7e33a0` | `#c4b5fd` | SQL 关键字、JSON 键名（7.87 / 10.1） |
| `--syntax-string`（别名 `--sql-string`） | `#176644` | `#7fd4b3` | 字符串字面量（6.87 / 10.9） |
| `--syntax-number` | `var(--num)` | `var(--num)` | 数字字面量（6.70 / 10.6） |
| `--syntax-function` | `#0055b3` | `#99b8ff` | 内置函数（7.12 / 9.26，解除借用 `--focus-ring`） |
| `--syntax-type` | `#0e6b7a` | `#6fd3e8` | 数据类型名（6.17 / 10.5） |
| `--syntax-comment` | `#636875` | `#8c93a3` | 注释（5.57 / 6.08） |
| `--syntax-operator` | `#0f6e8c` | `#7dd3fc` | 运算符与标点（5.74 / 11.4） |
| `--syntax-null` | `var(--text-null)` | `var(--text-null)` | `NULL` / 布尔字面量（5.8+） |
| `--syntax-invalid` | `var(--danger-text)` | `var(--danger-text)` | 无效语法（≥ 6.5:1） |

#### F. 6 组环境色（完整保留 `local` / `development` / `testing` / `staging` / `production` / `none`）
| 环境 | `--env-*-bg` (L / D) | `--env-*-fg` (L / D) | `--env-*-text` (L / D) | 最低对比度 |
| --- | --- | --- | --- | --- |
| `local` | `#1d7d55` / `#3fb68b` | `#ffffff` / `#0e1f19` | `#176644` / `#7adcb4` | 5.10 / 7.51 |
| `development` | `#2b52c7` / `#5e7ef0` | `#ffffff` / `#0d1326` | `#2344a8` / `#9cb6ff` | 7.10 / 5.45 |
| `testing` | `#7c42c7` / `#b685f7` | `#ffffff` / `#1f0f30` | `#6331a6` / `#d8b8ff` | 6.64 / 6.23 |
| `staging` | `#a85c00` / `#e59a1a` | `#ffffff` / `#241400` | `#824700` / `#ffd080` | 5.00 / 7.57 |
| `production` | `#c42830` / `#c93138` | `#ffffff` / `#ffffff` | `#9e1d24` / `#ffaeb4` | 5.56 / 5.32 |
| `none` | `#5d6470` / `#8a919e` | `#ffffff` / `#141518` | `#515863` / `#b3bac7` | 6.01 / 5.95 |

补充生产环境警示表面 Token：`--env-prod-surface: color-mix(in srgb, var(--env-production-bg) 6%, var(--surface-0))`、`--env-prod-rail: var(--env-production-bg)`。

#### G. Redis 数据类型徽标 Token（修复旧版 2.86–3.28:1 不达标）
| 新 Token | 亮色底（`--badge-redis-fg: #ffffff`） | 深色底（`--badge-redis-fg: #141518`） | 亮 / 暗对比度 |
| --- | --- | --- | --- |
| `--badge-redis-string-bg` | `#2b52c7` | `#8faeff` | 7.10 / 8.51 |
| `--badge-redis-hash-bg` | `#1c7a52` | `#6fd6a7` | 5.30 / 10.6 |
| `--badge-redis-list-bg` | `#9c5700` | `#f4b961` | 5.71 / 10.8 |
| `--badge-redis-set-bg` | `#743dc2` | `#cfa6ff` | 7.36 / 9.21 |
| `--badge-redis-zset-bg` | `#c42830` | `#ff969c` | 5.56 / 9.01 |
| `--badge-redis-stream-bg` | `#0a6f87` | `#6fd3e8` | 5.65 / 10.8 |
| `--badge-redis-other-bg` | `#5a606b` | `#aeb5c2` | 6.37 / 8.95 |

### 2.2 新旧 Token 映射与 CSS 清理清单（Lane A 首笔 Token PR 必做）
1. **平滑兼容映射**：`:root` 保留旧名别名（`--bg: var(--surface-0)`、`--bg2: var(--surface-1)`、`--bg3: var(--surface-2)`、`--line: var(--border-default)`、`--fg: var(--text-primary)`、`--muted: var(--text-secondary)`、`--null: var(--text-null)`、`--sql-keyword: var(--syntax-keyword)`、`--sql-string: var(--syntax-string)`、`--grid-line: var(--border-subtle)`），并把 `--panel-width: clamp(320px, 28vw, 384px)`、`--control-shadow` 从 `.sql-workspace` 提升至 `:root`，避免破坏 `settings.css` / `rowDetails.css` / `debugConsole.css` / `aboutBrand.css` 与 WebKit 回归用例。
2. **硬编码清理**：清除 `#e5484d`（4 处）、`#ff674d`（4 处）、`#f5a524`（2 处）、`#b07cf7`（`.icon.view`）、`#8b919c`（`<select>` 箭头改 CSS mask + `currentColor` 或亮/暗变量）、`black` 混色（`.query-run > .primary:active` 改 `--accent-fill-active`）、`settings.css:29` 硬编码字体栈。
3. **重复规则收口**：合并 `src/styles.css` 中 8 处前后覆盖的重复选择器（`.modal` 152/698、`.modal.small` 515/699、`.modal.wide` 356/700、`.icon-btn` 422/727、`.card-grid` 490/656、`.card` 491/764、`.host-menu` 682/702、`.raw-config` 724/737）及 834–866 行后置覆写块；移除 `button:hover { filter: brightness(...) }`，改用显式表面/强调色 Token。

### 2.3 排版、间距、圆角、阴影、层级与动效标尺
- **字号收束（4 档核心 + 2 档标题）**：`--text-xs: 11px`（徽标/元信息/kbd）、`--text-sm: 12px`（紧凑数据/状态栏/单行 SQL）、`--text-base: 13px`（默认 UI/常规数据/多行代码编辑器，行高 `1.6`）、`--text-md: 14px`（面板主标题/命令面板输入/设置正文）；页面级标题 `--text-lg: 16px`（弹窗）、`--text-xl: 20px`（Home/Settings 主标题）。消除编辑器 `14 / 13 / 12.5 / 12px` 四档割裂与网格 `13px sans ↔ 12px mono` 250 行跳变。
- **空间与工作区条高统一**：`--space-1..6: 4/8/12/16/20/24px`；`--tool-size: 28px`、`--tool-gap: 4px`；上下文栏 / Tab 栏 / 工具栏统一 **`38px`**；底部状态栏 **`28px`**；右侧抽屉头部统一 **`40px`**（消除 `44px` vs `38px` 差异）；数据网格统一固定行高 **`28px`**。
- **圆角收束（5 档）**：`--radius-xs: 4px`、`--radius-sm: 6px`、`--radius-md: 8px`、`--radius-lg: 12px`、`--radius-pill: 999px`（消除 `3/4/5/6/7/8/10/12px` 8 档离散）。
- **阴影与层级**：
  - `--shadow-control`（Light `0 1px 1px rgb(0 0 0 / 0.05)` / Dark `none`）、`--shadow-popover`、`--shadow-modal`（Dark 叠加 `0 0 0 1px var(--border-default)` 内外辨识边）、`--backdrop`（Light `rgb(10 12 18 / 0.38)` / Dark `rgb(0 0 0 / 0.56)`）。
  - `z-index` 严格分层：`--z-sticky: 2` → `--z-inline-pop: 10` → `--z-menu: 20` → `--z-modal: 30` → `--z-palette: 40` → `--z-toast: 50`（`FeedbackDialog` 原生 `<dialog>` 位于浏览器顶层 `top-layer`）。
- **动效与减动效**：`--dur-fast: 120ms`、`--dur-base: 160ms`、`--ease-out: cubic-bezier(0.22, 1, 0.36, 1)`；在 `@media (prefers-reduced-motion: reduce)` 下全局关闭旋转/入场/开关位移动画（含 `.switch span::after`）。

### 2.4 图标规范（Lucide React + DbIcon）
- **Lucide 4 档标准尺寸**（默认 `strokeWidth={1.75}`，`12px` 用 `2`）：
  - `12px`：卡片健康状态、标签关闭 `X`、输入清除 `X`、树折叠箭头、列排序箭头；
  - `14px`：全部按钮、工具栏、菜单、行内操作、弹窗/抽屉关闭 `X`；
  - `16px`：弹窗/抽屉标题前导图标、侧栏开关、命令面板搜索镜、Toast 图标；
  - `20px`：设置侧栏图标、FeedbackDialog 状态图标（替代旧 `21px`）。
- **取消 CSS 强改 SVG 尺寸**：移除 `styles.css:1287–1288` 对工具栏按钮内 SVG 的 `16px` 强制覆盖；清除全部原始 Unicode 字符（`Home.tsx:344` `▸/▾`、`DataGrid.tsx:224` `▼/▲`、`DataGrid.tsx:315` `✕`、`TableView.tsx:548,555` 与 `MongoWorkspace.tsx:250,257` `‹/›`、`MongoWorkspace.tsx:508` `▤`）改为 Lucide 图标。
- **`DbIcon` 3 档标准**：`16px`（顶栏标签、拖拽栈）、`28px`（连接类型选择、健康检查、关于页）、`34px`（首页卡片）。

### 2.5 统一 CodeMirror 6 主题模块（Lane B，依赖 Token PR）
新建 `src/editorTheme.ts` 导出 `createEditorTheme(dark)`，供 `QueryView`、`SqlInput`、`CodeEditor`、`MongoWorkspace` 全部 4 处统一调用，彻底移除字符串 `theme={dark ? "dark" : "light"}`（消除暗色 One Dark `#282c34` 补丁感）：
- 表面/行号/当前行（仅 `.cm-focused` 显影）/光标/选区全部绑定 `--editor-*`；
- 完整覆盖 `.cm-tooltip-autocomplete`（`--editor-popover-bg` + `--border-default` + `--shadow-popover`，选中项用 `--sel` + 左侧 `2.5px solid var(--accent)`）、`.cm-matchingBracket`、`.cm-panels` / `.cm-search`（⌘F 搜索替换栏）；
- 语法高亮覆盖全部 9 组 `--syntax-*` Token；
- `SqlInput` 配置 `tooltips({ parent: document.body })` 防止被外框裁切，且聚焦环走容器 `:focus-within`；
- `QueryView`、`CodeEditor`、`MongoWorkspace`（Shell）在 Vim 开启时统一渲染右下角模式胶囊。

---

## 三、共享组件规范（Component Specification）

| 组件 | 规范细则 | 优先级 | 归属 |
| --- | --- | --- | --- |
| **Button** | 6 种变体：`primary`（`--accent-fill`/`--accent-fg`，hover `--accent-hover`）、`secondary`（默认：`--surface-0` + `--border-default`，hover `--surface-2`）、`ghost`（透明，hover `--surface-2`）、`danger`（描边危险：文字与图标用 `--danger-text`，hover 混 10% `--danger`）、`danger-solid`（实心危险：`--danger-bg`/`--danger-fg`，统一取代 `.danger-solid` 与 `.feedback-danger-action` 分叉）、`link`（`--accent`，hover 下划线）。统一高 `28px`（弹窗底栏 `30px`）、不透明 `2px solid var(--focus-ring)`、清除 JSX 内多余双空格。 | P1 | Lane A |
| **Input / Select / Textarea** | 高 `30px`（工具栏内 `28px`），`--surface-0` 底 + `--border-default` 边，hover `--border-strong`，聚焦不透明 `2px solid var(--focus-ring)`。所有表单字段必须绑定 `<label htmlFor>` 与 `id`，校验错误加 `aria-invalid="true"` + 行内 `.field-error`（`role="alert"`）。 | P1 | Lane A |
| **Switch / Checkbox** | `.switch` 统一 `32×18px`（设置页 `36×20px`），滑块白色配 `0.75px` `rgb(0 0 0 / 0.18)` 轻描边确保高亮轨道清晰，遵循 `prefers-reduced-motion`；复选框统一 `accent-color: var(--accent)` 与明确 `aria-label`。 | P1 | Lane A |
| **Segmented Control** | 将现有 3 套实现（`.seg`、`.result-switch`、`.assist-modes`）收口为统一组件 2 种变体：`pill`（面板头/视图切换：`--surface-2` 轨道 + `--surface-0` 激活胶囊 + `--shadow-control`）与 `emphasis`（强筛选/主切换：激活段 `--accent-fill` + `--accent-fg`）；强制带 `role="group"` + `aria-pressed` 或 `role="tablist"` + `aria-selected`。 | P1 | Lane A（样式基座）/ Lane B（工作区迁移） |
| **Workspace Shell & Context Bar** | 抽离公共工作区顶层骨架：顶部 `38px` 上下文栏（侧栏折叠键 + DB 图标 + 连接名 + 库/Schema 面包屑 + `<EnvBadge>` + 保护徽标；`production` 环境带 `--env-prod-surface` 底与 `3px` `--env-prod-rail` 左条）+ 统一 `38px` Tab 栏（溢出左右渐隐 + 全部标签下拉 + 脏圆点 + 运行中指示 + 数字角标）。SQL / MongoDB / Redis 全部复用。 | P1 | Lane A（`App.tsx` 透传）/ Lane B（外壳实现） |
| **Modal / Dialog** | 收口为 2 套骨架：1）**确认与危险操作** 沿用 `<dialog>` `FeedbackDialog`（`showModal()`、`role="alertdialog"`、默认取消）；2）**表单与工具弹窗** 统一 `<Modal>` 组件（`role="dialog" aria-modal="true" aria-labelledby`、统一 `.modal-head` 含标题与 `14px` 关闭 `X`、可滚 `.modal-body`、固定 `.modal-footer`、初始焦点 + Tab 环绕 + IME 229 安全 Esc + 关闭回焦 + 忙态/脏表单防误关）。 | P1 | Lane A（组件与外壳弹窗）/ Lane B（工作区弹窗迁移） |
| **Side Drawer & Splitter** | 统一 `ObjectInspector`、`AiSupport`/`DatabaseChat`、`RowDetails` 抽屉头部高度为 `40px`（图标 + 标题 + 次操作 + 关闭 `X`）、左边框可拖拽调宽并持久化、支持抽屉级 `Esc` 关闭与焦点回退。抽象通用横/纵可拖拽且键盘可达 `<Splitter>`（覆盖 `QueryView`、Mongo Shell、Redis Console、侧栏与抽屉，支持双击复位）。 | P1 | Lane B |
| **Menu / Dropdown** | 统一 `.menu` 与 `.host-menu`：`role="menu"` / `role="menuitem"`、方向键导航、Esc 仅关菜单并回焦触发源、视口 `clamp(8px, ...)` 防越界；移除 `onMouseLeave` 误关闭。（表格/Tab 右键菜单属 P2 可选增强，实现时复用同一菜单规范。） | P1（现有菜单）/ P2（新增右键菜单） | Lane A（基座与首页/SSH）/ Lane B（P2 复用） |
| **Empty / Loading / Error** | **空态**：整页空用 `<ResultEmpty illustrated>`（带主 CTA，`role="status"`），局部/无匹配用紧凑 `<EmptyState>`；**加载态**：统一 `.loading-spinner`（替代 `health-spinner`）、首次表加载用 `.loading-grid` 骨架（含轻量 shimmer 且尊重减动效）、重跑/翻页在内容顶部叠非阻塞细进度条 + 轻降不透明度；**错误态**：全站带 `role="alert"`，简短用 `.status.bad`，复杂/DB 错误用统一 `<InlineErrorCard>`（默认展露核心报错 + 一键复制 + 主恢复动作）。 | P1 | Lane A（基座）/ Lane B（工作区接入） |
| **Toast** | 保留分级 `aria-live` 与悬停/焦点暂停；新增**堆叠上限 3 条**（防矮窗溢出）；复制按钮显示 2s「已复制」状态且复制失败给出错误反馈。 | P2 | Lane A |
| **Environment & Data Badges** | 未选中环境筛选胶囊降噪（中性边框 + 左侧 `7px` 环境圆点），仅选中态实心填充 `--env-*-bg`/`--env-*-fg`；长连接名场景环境徽标 `flex: none` 永不被裁；数据值 `NULL` / `DEFAULT` 使用 `--cell-null-bg` 微胶囊区分，主键与 Redis 类型使用各自独立语义 Token。 | P1 | Lane A（环境）/ Lane B（数据） |
| **Keyboard Hint `<kbd>`** | 统一 `min-width: 20px; height: 20px; padding: 0 5px; font: 600 11px/1 var(--font-mono); border: 1px solid var(--border-default); border-bottom-width: 2px; border-radius: var(--radius-xs); background: var(--surface-1); color: var(--text-secondary)`。 | P1 | Lane A |

---

## 四、操作体验审计与改进方案（按模块，标优先级与归属）

### 4.1 全局外壳、顶栏会话与焦点系统（Lane A）
| ID | 痛点摘要（含源码线索） | 改进方案 | 优先级 | 归属 |
| --- | --- | --- | --- | --- |
| A-01 | 顶栏连接中/已连接会话为可点击 `<div>`（`App.tsx:127-154`），不可键盘聚焦；已连接关闭键无 `aria-label` 与 `title`。 | 改为 `role="tablist"` + 真实 `<button role="tab">`，单 Tab 停靠点 + 左右方向键切换 + Enter 激活 + 自动滚入视口；关闭键独立可聚焦并带目标连接名 `aria-label`；保留 `Ctrl+1..9` 快捷键。 | P1 | Lane A |
| A-02 | 全局快捷键穿透模态框（`useAppMenu.ts:33-49,76-92` 仅拦 `.palette-backdrop` 不拦 `.modal-backdrop`、`dialog[open]`）；Home `⌘F` 仍可抢焦、搜索 Esc 连带清选区、菜单 Esc 不收起。 | 建立统一「最上层优先」按键分发：存在 `dialog[open]` / `.palette-backdrop` / `.modal-backdrop` / `.menu` 时拦截底层切页与 `⌘F`；Esc 严格按层收起（菜单 → 浮层 → 搜索/选区），全站保护 IME `isComposing \|\| keyCode === 229` 与 `.cm-editor` Vim 模式。 | P1 | Lane A |
| A-03 | 普通 `.modal-backdrop` 缺初始焦点、Tab 限域与关闭回焦（`Dialogs.tsx:29-56`、`ConnectionForm.tsx:70-74,158`）；忙态关闭边界不清晰：`HealthDialog` 关闭仅停止排队中的检查、运行中检查仍会完成，`TransferDialog` 关闭不会取消后端写入。 | 全面迁入统一 `<Modal>` 外壳（初始聚焦、Tab 限域、回焦触发源）；忙态时禁用静默关闭或明确提示关闭是否取消后台任务。 | P1 | Lane A |

### 4.2 连接管理：Home、批量范围、加载重试与分组树（Lane A）
| ID | 痛点摘要（含源码线索） | 改进方案 | 优先级 | 归属 |
| --- | --- | --- | --- | --- |
| A-04 | 首页筛选后隐藏已选项仍计入 `picked.size`（`Home.tsx:147-152,260-265,413-431`），拿总选数比可见数导致误判全选且缺少可见全选入口。 | 全选状态按「已选 ∩ 可见」计算；批量条明确显示「已选 N 项（含 M 项隐藏）」，区分「选中当前可见」与「保留/清除隐藏项」；移动、拖放、导出、删除前均明确提示实际范围及所含 `PROD` 数量，保留删除前列出连接名的确认框。 | P1 | Lane A |
| A-05 | 初始化、首次读取失败与真 0 连接共用空列表（`useConnectionProfiles.ts:9-26`、`Home.tsx:537-548`）；连接中卸载 `Home`（`App.tsx:162`），失败退回丢分组与搜索。 | 拆分为五态：加载骨架、首读失败（内联错误+重试）、首次 0 连接（创建/导入引导）、分组为空、筛选无匹配（重置筛选）。连接中保留 `Home` 状态不丢失，失败回原卡片可直接编辑/重试；保留 Keychain / SSH / DB 三段进度与取消。 | P1 | Lane A |
| A-06 | 分组树 `<li>` 与卡片 `<div>` 不可键盘导航（`Home.tsx:305-365,555-575`），未选分组「更多」按钮隐藏；环境筛边框过艳且拖放提示在顶部与左下角重复出现。 | 分组树单 Tab 停靠点 + 上下移动 + 左右折叠（`aria-expanded`）+ Enter 激活，聚焦行时「更多」键可达且菜单可键盘操作并回焦；卡片聚焦可见清晰边界并修复 tooltip 误导；环境筛选降噪；左下角 `side-hint` 显示时隐藏顶部重复 `drag-instruction`。 | P1 | Lane A |
| A-07 | 批量条存在 3 个重复清空按钮；`Home.tsx:516` 读屏名硬编码英文。 | 批量条收口为统计 + 核心动作 + 单一「取消选择」按钮；迁入四语 `i18n.ts`。 | P2 | Lane A |

### 4.3 连接编辑、SSH 宿主机、导入/导出与健康检查（Lane A）
| ID | 痛点摘要（含源码线索） | 改进方案 | 优先级 | 归属 |
| --- | --- | --- | --- | --- |
| A-08 | `TransferDialog.tsx:16-36,63-72` 默认含凭据且两口令留空可静默明文导出；先填口令再取消勾选时，隐藏字段仍拦截校验或暗中加密。 | 解耦「包含凭据」与「文件加密」，隐藏字段值彻底清零/不参与校验与加密；明确提示导出范围与 PROD 数量；默认不勾选含凭据、勾选后默认开启加密、明文含凭据导出须独立二次确认（方案 A，已由 Owner 确认定稿，见第五节）。 | P1 | Lane A |
| A-09 | `ConnectionForm.tsx:95-97,131-149,253-271,322-365,409-415` 字段缺 `<label htmlFor>`、类型/认证缺 `aria-pressed`、测试与保存共用 `busy` 且改值后旧测试结论残留、URL 框留字静默禁保存、SSH 别名失败当空列表。 | 补全全部标签关联与 `aria-pressed`；拆分测试/保存进度；配置改动即时作废旧测试结果；URL 框未解析时给行内说明；SSH 别名读取失败显示行内失败与重试；SSH 菜单改点击外部/Esc 关闭（移除 `onMouseLeave`）。 | P1 | Lane A |
| A-10 | `SshHostsDialog.tsx:48-86,149-165,182-225` 列表 `<li>` 不可键盘导航；切换主机/切原文/关闭静默丢弃未保存草稿；失败/无主机/无匹配未区分。 | 列表改为键盘可达并补全字段 `htmlFor` 与密钥选择 `aria-label`；增加未保存离开确认；明确拆分读取失败（重试）、无主机（新建引导）与筛选无结果。 | P1 | Lane A |
| A-11 | `ImportDialog.tsx:51-77,99-109` 未加密文件选中即写、加密文件缺换文件、Enter 绕过校验、格式说明与占位符硬编码英文；`TableTransfer.tsx:99-144` 已有取消导出按钮（`TableTransfer.tsx:84,143`），但缺 Esc 关闭与统一弹窗底栏关闭按钮、零映射无禁用解释、混用两套错误态、未用 `<EnvBadge>`。 | `ImportDialog` 增设导入前预览（来源/预计范围/冲突影响）与防重复提交，支持换文件与部分成功/跳过详情复查，补全四语；`TableTransfer` 迁入 `<Modal>`、保留 PROD 与写入确认及既有取消导出按钮、零映射行内解释禁用、统一可聚焦 `.status.bad` 与 `<EnvBadge>`。 | P1 | Lane A |
| A-12 | `HealthDialog.tsx:36-61,85-107` 未开始/结束仍显示正在检查，停止后未运行项重置为未测，无仅重试失败，行按钮缺连接名读屏标签。 | 明确五态（待开始/测试中/停止中/已停止/已完成），展示未跑数量，支持「仅重试失败」，保留并发上限与运行中收尾，改用 `useId()` 与带连接名的 `aria-label`。 | P2 | Lane A |

### 4.4 命令面板、快速跳转、设置、关于与调试控制台（Lane A）
| ID | 痛点摘要（含源码线索） | 改进方案 | 优先级 | 归属 |
| --- | --- | --- | --- | --- |
| A-13 | `appPaletteCommands.ts:57-59` 缺环境与路径；`CommandPalette.tsx:35-83` 悬停与键盘选中同底色、焦点移到收藏/筛选后方向键失效、加载中同报无匹配。（注：主命令面板与快速跳转已具备 Esc 关闭回焦且执行命令前不抢回焦点行为，见 `useAppPalettes.ts:26-33` 与 `tests/webkit/workspaceLifecycle.html:971-987`，属须保留基线。） | 两入口均展示 DB 图标、分组/库路径与永不被裁的 `<EnvBadge>`；键盘选中项增加左侧 `2.5px` `--sel-indicator` 竖条，悬停仅用 `--surface-2`；对话框层统一接管方向键列表导航；加载中屏蔽无匹配态；**保留**既有 Esc 回焦、命令执行不抢焦、IME、收藏与 `navigation.ts` 去重序。 | P1 | Lane A |
| A-14 | `SettingsDialog.tsx:44-79,87-109` 历史切页焦点丢失、主题选中框与焦点框重叠；`McpSettings.tsx:20-55` 缺首载与失败重试（空数组风险）；`AboutDialog.tsx:16` 失败写死 `1.0.0` 而设置页留空。 | 切页焦点丢失时回退到当前导航项；主题卡选中用 `2px` `--accent` + 右上角勾选标，焦点用 `outline-offset: 3px` `--focus-ring` 分离辨识；`McpSettings` 补首载/空态/失败重试与空数组防御；统一版本兜底为「版本暂不可用」（四语）。 | P2 | Lane A |
| A-15 | `Toast.tsx:22-38,68-85` 复制失败无提示、长消息堆叠超矮窗；`DebugConsole.tsx:21-30,73-85,99-146` 首载/详情留白、三类空态未分、缺恢复跟随。 | Toast 设堆叠上限 3 条并补复制成功复原与失败提示；DebugConsole 补首载与详情 spinner、拆「未记录/无数据/筛选无结果」、上滚后显示「恢复自动跟随」（保留展开暂停），以 `<button aria-expanded>` 承载行展开。 | P2 | Lane A |

---

### 4.5 SQL 工作区：Tab、编辑器、执行反馈、结果与 AI（Lane B）
| ID | 痛点摘要（含源码线索） | 改进方案 | 优先级 | 归属 | 实施轨道 |
| --- | --- | --- | --- | --- | --- |
| B-01 | `SqlWorkspace.tsx:107,614-649,664-678` Tab 栏隐藏滚动条无溢出提示；`dirtyTabs` 为 Ref 导致标签无脏圆点与后台运行指示；`Query N` 未国际化，缺重命名/中键关/右键菜单。 | 同步轻量 Tab 状态 Map 渲染脏圆点与运行中指示；为 `.sql-tab-strip` 增加左右溢出渐隐 + 全部已开标签下拉；支持双击重命名、中键关闭与右键菜单；`Query {n}` 接入 `tf()`。 | P1 | Lane B | Track A |
| B-02 | `QueryView.tsx:167-196,434-439,476-478` 重跑慢查询时旧结果原样停留无进度反馈、无实时读秒；`<= 850px` 时 `Running…`/`Queued` 被 `display: none` 藏掉；D1 不可取消仅灰置无解释。 | 重跑时在结果区顶部叠非阻塞线性进度条 + 实时读秒与队列位置 + 旧数据轻降不透明度；窄屏绝不隐藏运行/排队态；不支持取消的引擎显式说明原因。 | P1 | Lane B | Track A + B |
| B-03 | `CodeEditor.tsx:133`、`SqlInput.tsx:42`、`MongoWorkspace.tsx:411` 硬编码 `oneDark`/`light`；`QueryView.tsx:28-40` 缺补全弹窗/选区/搜索栏 Token 与语法分层；4 处编辑器字号不一。 | 落地统一 `createEditorTheme(dark)`（2.5 节），覆盖全部 4 处 CodeMirror 实例及补全/选区/搜索栏/VIM 徽标，统一多行 `13px` / 单行 `12px`。 | P1 | Lane B | Track B |
| B-04 | `SqlInput.tsx:36-45` 与多行编辑器沿用 CM 默认 `indentWithTab={true}`，造成单行 WHERE 框按 Tab 插入制表符而非移焦的焦点陷阱；`CodeEditor` 缺 `aria-label` 与全局 `writeHandler` 清理。 | `SqlInput` 显式设 `indentWithTab={false}`（补全弹窗打开时仍可用 Tab 选词）；多行编辑器支持 `Esc` 后单次 `Tab` 或 `Ctrl+M` 脱离焦点；`CodeEditor` 补 `ariaLabel` 并在 unmount 清理 `writeHandler`。 | P1 | Lane B | Track A |
| B-05 | `QueryOutput.tsx:52-84`、`QueryView.tsx:539-589` 截断上限 `5000` 硬编码且「导出全部」藏在底栏；「SQL 已修改」警示位过弱；多结果集与执行计划三层顶栏叠高 `~115px`；原生 SQL 报错默认折叠且缺行号跳转；执行计划报错样式割裂。 | 将截断提示与「导出全部」聚合到 `.result-heading`；「SQL 已修改」提升为结果区顶部轻提示条（附一键重跑）；合并结果/计划/图表顶栏省出 ≥ 36px 高度并在多结果集 Tab 标注行数；原生 DB 错误默认展开完整信息并支持解析行号一键跳转；抽象统一 `<InlineErrorCard>` 覆盖查询与执行计划报错；修复 `QueryOutput` 渲染期 `setState` 与运行下拉向上裁切。 | P1 | Lane B | Track A + B |
| B-06 | `AiSupport.tsx:199,249-253,266-313,389-397`、`DatabaseChat.tsx:85-88,148-151,196-212` SQL Draft 缺 Stop 取消键与阶段进度；文档微改直接丢弃已生成草稿；Chat 不渲染围栏代码块、强制抢滚动条、切参考表无确认清空历史；两模式骨架底色跳变、未配模型不可点击。 | SQL Draft 补 Stop 按钮、spinner/阶段提示与错误重试；文档变更冲突时**保留草稿**并提供「插入新查询 / 复制 SQL」；Chat 补安全围栏代码块（带复制/新标签打开）与基础列表、仅吸底时自动滚动、切参考表前确认；统一两模式三段式骨架底色，未配模型提供直达 AI 设置按钮。 | P1 | Lane B | Track A + B |
| B-07 | `sqlHistory.ts:1-14`、`QueryView.tsx:149-151,258-286`、`ExecutionPlanView.tsx` 历史仅内存纯 SQL 缺时间/耗时/新标签打开；多语句模糊位置无前置提示；执行计划缺耗时占比条、全部展开/折叠与复制原始计划；侧栏/抽屉不可调宽、草稿 `<Save>` 图标易与保存文件混淆。 | 历史补充时间/耗时/状态与「新标签打开 / 复制」；模糊语句态在工具栏前置提示；执行计划补占比条、全部展/合与复制原始计划；侧栏/抽屉支持拖拽调宽，草稿持久化改用 `History`/`HardDrive` 图标。 | P2 | Lane B | Track A + B |

### 4.6 表浏览、DataGrid、RowDetails、ObjectInspector 与 SchemaEditor（Lane B）
| ID | 痛点摘要（含源码线索） | 改进方案 | 优先级 | 归属 | 实施轨道 |
| --- | --- | --- | --- | --- | --- |
| B-08 | `DataGrid.tsx:114,208,261-294`、`TableView.tsx:200-224` **可编辑表完全禁用虚拟滚动**（1000×40 表瞬间挂 40,000+ 节点），点击单元格/输入筛选触发全表 O(R×C) 重渲染；>250 行虚拟滚动行高 `28px→24px`、字体 `13px sans→12px mono` 视觉突变。 | 解除 `!editing` 对虚拟滚动的禁用；稳定化 `editing` 回调并拆分 `React.memo` 行组件；`onScroll` 用 `rAF` 合帧；全量统一固定 `28px` 行高与一致字体规则，彻底消除 250 行跳变。 | P1 | Lane B | Track A |
| B-09 | `DataGrid.tsx:62-100,229-260` 缺 `Tab`/`Shift+Tab`（编辑态按 Tab 直接失焦跳出）、`Home`/`End`/`PageUp`/`PageDown`、`Esc`；失焦后选中框与聚焦态无视觉区分；`td.sel !important` 掩盖 `.dirty` 脏态；复制缺反馈。 | 补全核心表格键盘无障碍模型（`Tab`/`Shift+Tab` 含编辑态连续切格、`Home`/`End`/`PageUp`/`PageDown`、`Esc`）；用 `--grid-cell-selected-ring` 与 `--grid-cell-selected-ring-inactive` 区分焦点归属；`.dirty` 叠加角标/左条使选中时仍清晰可见；复制操作给出轻量反馈。 | P1 | Lane B | Track A + B |
| B-09b | `DataGrid` 缺少 Shift/行号多选、列头拖拽调宽与网格右键上下文菜单（属新增功能增强，非本次视觉与无障碍必选目标）。 | 视 1.5.0 排期余量增量实现 Shift/行号多选、列头拖拽调宽与右键菜单（多格式复制/置 NULL/单格还原/删除/按值筛选）；**标为 P2，不阻塞 1.5.0 发布**。 | P2 | Lane B | Track A（可选） |
| B-10 | `DataGrid.tsx:66-73,267-293`、`TableView.tsx:32` 网格中无法将 `NULL` 改为 `""` 或将值清空为 `NULL`；长文本/JSON 塞在单行 textarea 且 200 字静默截断；表头缺主键/类型标示，二进制列静默禁编。 | 区分 `NULL` / `DEFAULT` 微胶囊、布尔值语义色、二进制只读锁标；表头展示主键钥匙与弱化类型；`CellEditor` 补显式「置 NULL / 置空串」与大文本/JSON 弹层编辑入口（复用 `CodeEditor`）。 | P1 | Lane B | Track A + B |
| B-11 | `TableView.tsx:485-497,616-638` 批量 `Discard` 无二次确认直接清盘；待提交横幅仅显示总数且硬拼英文复数，切结构视图仍残留；Pending SQL 弹窗缺 Esc 与复制反馈。 | `Discard` 增加二次确认（含条数摘要）；待提交条拆分为 `+增 · 改 · -删` 四语模板，仅在数据视图显示；Pending SQL 弹窗迁入 `<Modal>` 并补复制反馈。 | P1 | Lane B | Track A + B |
| B-12 | `RowDetails.tsx:33-92`、`TableView.tsx:67` 默认展开切掉 44% 网格宽度且不可调宽、不记忆折叠偏好；缺抽屉级 Esc 关闭、回焦与复制反馈；缺 JSON 格式化；`rowDetails.css:65,86` 错借 `--env-staging-*`。 | **默认收起并持久化展开偏好**（已定稿，见第五节）+ 支持左缘拖拽调宽；补抽屉级 Esc 关闭、回焦 `DataGrid`、JSON 格式化/展开编辑与复制反馈；字段头精简为左（名+类型）右（操作）两段；迁移至 `--key-primary` / `--grid-dirty-border` 专用 Token 与统一 `40px` 抽屉头。 | P1 | Lane B | Track A + B |
| B-13 | `SchemaEditor.tsx:63-184` 点击遮罩静默丢弃未保存表单、缺 Esc 与焦点限域；Alter 模式未回填现有列类型/可空/默认值导致盲改；缺前端重名/空值校验；列编辑行动态换行抖动。 | 迁入 `<Modal>` 并加脏表单关闭确认；传入完整列元数据自动回填当前值；补前端即时校验、自定义类型输入（combobox）与稳定网格排版；预览步补复制 SQL。 | P1 | Lane B | Track A |
| B-14 | `TableView.tsx:557-576`、`VisualFilter.tsx`、`ObjectInspector.tsx:33-135` 每页条数输入框忽略 `onBlur`、翻页缺顶部进度条与页码跳转；`ObjectInspector` 下拉受侧栏搜索污染且缺 `NOT NULL`/默认值/打开表/复制名，截断提示带孤立前导点。 | `table-page-size` 补 `onBlur` 同步或还原，增加页码/首页与翻页顶部细进度条；受保护连接隐藏 WHERE 时给原因提示；`VisualFilter` 补 Esc 与外部同步；`ObjectInspector` 下拉接收全量表目录并补 `NOT NULL`/默认值、复制名与「打开表数据」、修正孤立前导点。 | P2 | Lane B | Track A + B |

### 4.7 MongoDB 与 Redis 工作区统一升级（Lane B）
| ID | 痛点摘要（含源码线索） | 改进方案 | 优先级 | 归属 | 实施轨道 |
| --- | --- | --- | --- | --- | --- |
| B-15 | `App.tsx:180-182`、`MongoWorkspace.tsx:464-553`、`RedisWorkspace.tsx:218-319` 均未透传 `connectionName`/`env`/`showTabNumbers`/`dirtyTabs`，**完全缺失顶部环境上下文栏与 PROD 红色警示**；停留在旧 `.workspace`、固定 240px 侧栏、裸搜索框与不可键盘聚焦的 `<li>`/`<div>`。 | `App.tsx` 透传完整会话属性；Mongo 与 Redis 全面接入统一工作区外壳（上下文条 + PROD 红边警示 + 可折叠侧栏 + 统一 `.catalog-search` + 统一可键盘访问的 Tab 栏与列表 `<button>` + 统一空态/加载/错误态）。 | P1 | Lane B（`App.tsx` 配合 Lane A） | Track B |
| B-16 | `MongoWorkspace.tsx:42-135,141-306` 1000 条大文档无虚拟滚动且表格模式同步 `JSON.stringify` 卡顿；缺可折叠 JSON 树；`DocTable`/`DocList` 不可键盘导航；`DocEditor` 无 `role="dialog"`、点击遮罩静默丢编辑、缺 JSON 格式化；缺加载态与多处未国际化英文。 | 集合表格复用统一虚拟滚动与键盘模型；新增按需懒展开 JSON Tree 视图（默认展开 1–2 层）；`DocEditor` / `Indexes` 迁入 `<Modal>` 补未保存确认、`dirtyTabs` 保护与 JSON 格式化；补加载进度条与四语修复（`of {count}`、`Shell`、对象校验错）。 | P1 | Lane B | Track A + B |
| B-17 | `RedisWorkspace.tsx:114-207,241-280` 千级 Key 无虚拟滚动且无 `:` 前缀树；点击 Key 无加载态，右栏操作报错错显在左侧栏顶部；CLI 高危命令无保护；类型徽标硬编码 8 组色值且对比不足。 | Key 列表接入虚拟滚动 + 可切换「扁平 / `:` 前缀树」视图 + 键盘导航；解耦左侧 SCAN 错误与右侧 Key 详情加载/错误态；CLI 按第五节定稿规则保护高危命令（全环境强制确认破坏性命令、PROD 确认 `KEYS *` 其余环境行内警告，大小写不敏感且忽略前导空格）；接入 `--badge-redis-*` 达标 Token。 | P1 | Lane B | Track A + B |
| B-18 | `MongoWorkspace.tsx:201-218,405-445`、`RedisWorkspace.tsx:33-94,260-315` Mongo Shell 与 Redis Console 均不可拖拽调高；Mongo 筛选无清除/校验；Redis 无底部状态栏、无复制 Key/Value、无成员筛选、Console 无清空、`gone` 未国际化。 | Mongo Shell 与 Redis Console 均接入统一可拖拽 `<Splitter>`（支持折叠/清空）；Mongo 筛选框补清除与 JSON 语法提示；Redis 补底部状态栏、复制 Key/Value、复合类型成员过滤与 `gone` 国际化（1.5.0 保持 Redis 值为只读，在线编辑与新建 Key 归入 1.6.0，见第五节）。 | P2 | Lane B | Track A + B |

---

## 五、边界决策定稿（已定稿，Owner 可覆写）

以下 5 项产品与安全边界均已定稿为 1.5.0 执行基线（其中 A-08 已由 Owner 亲自确认，其余 4 项由 PM 裁定且 Owner 随时可覆写）：

1. **连接导出默认凭据策略（对应 A-08）— 已定稿（Owner 确认方案 A）**：
   - 导出连接默认**不勾选**「包含凭据」；
   - 当用户勾选「包含凭据」时，默认开启口令加密；
   - 隐藏口令字段在取消勾选时彻底清零，绝不参与校验或暗中加密；
   - 若用户主动清空口令选择明文导出凭据，必须弹出显式二次确认框。
2. **`RowDetails` 抽屉默认开合（对应 B-12）— 已定稿**：
   - 默认**收起**，并持久化用户的展开/收起偏好，避免点选任意单元格即切掉 44% 表格宽度。
3. **两套 About 入口收敛（对应 A-14）— 已定稿**：
   - 保留菜单栏「关于 DBDock」入口，与 `Settings > About` 共用同一 `AboutBrand` 主体组件与统一的「版本暂不可用」兜底文案（移除硬编码 `1.0.0`）。
4. **Redis 值在线编辑与新建 Key 范围（对应 B-17/B-18）— 已定稿（移出 1.5.0）**：
   - 1.5.0 保持 Redis 值检视为**只读**，聚焦视觉升级、虚拟滚动、前缀树、PROD 警示与 CLI 高危命令保护；
   - String/Hash/List/Set/ZSet 在线编辑、修改 TTL 与新建 Key 统一归入 **1.6.0**。
5. **Redis CLI 高危命令保护（对应 B-17）— 已定稿**：
   - **全环境强制二次确认（`FeedbackDialog`）**：`FLUSHALL`、`FLUSHDB`、`SHUTDOWN`、`CONFIG SET`、`CONFIG REWRITE`、`SCRIPT FLUSH`、`DEBUG`、`CLUSTER RESET`、`SWAPDB`；
   - **分级保护**：`KEYS *`（以及大 Key 全量扫描命令如 `SMEMBERS`，可选增强）仅在 `production` 环境弹出二次确认，在其余环境给出行内警告提示；
   - **命令匹配规则**：大小写不敏感，且必须忽略命令前导空格。

---

## 六、P1 实施拆分与验收矩阵

### 6.1 推荐小 PR 拆分与依赖序

#### Lane A（Engineer / codex）
1. **PR-A0（阻塞后续视觉 PR）**：`src/styles.css` 新 Token + 兼容别名 + 8 处重复选择器与硬编码色值清理 + 基础控件样式（Button/Input/Switch/Seg/Kbd/Empty/Loading/Error/Modal 样式）+ 8 位 sRGB Token 对比度自动化单测。
2. **PR-A1（外壳、焦点与面板）**：顶栏 `tablist`、`useAppMenu` 最上层优先快捷键栈、统一 `<Modal>` 与菜单组件、`CommandPalette` / `QuickNavigation`、`App.tsx` 向 Mongo/Redis 透传会话属性。
3. **PR-A2（连接生态）**：`Home` 视觉降噪 + 五态加载/重试 + 隐藏选区修复 + 分组树键盘可达、`ConnectionForm`、`SshHostsDialog`、`ImportDialog`、`TransferDialog`、`TableTransfer`。
4. **PR-A3（辅助窗口与 i18n 收口）**：`SettingsDialog`、`McpSettings`、`HealthDialog`、`Toast`、`DebugConsole`、`AboutDialog` 及全站四语词条补全。

#### Lane B（Engineer AGY）
- **Track A（P0 spec 定稿即可并行，不阻塞于 PR-A0）**：
  - **PR-B1**：`DataGrid` 解除编辑态禁用虚拟滚动 + `React.memo` 行隔离 + `rAF` 节流 + 统一 28px 行高（B-08）。
  - **PR-B2（P1 键盘无障碍与 NULL 编辑；多选/列宽/右键菜单降级为 P2 可选）**：P1 交付 `DataGrid` 键盘导航（`Tab`/`Shift+Tab` 含编辑态连续切格、`Home`/`End`/`PageUp`/`PageDown`、`Esc`）与 `NULL`/空串显式编辑闭环（B-09, B-10 交互部）；多行多格选择、列头拖拽调宽与网格右键菜单属于新增功能（B-09b，标为 **P2**），可拆出独立可选 PR，**不阻塞 1.5.0 发布**。
  - **PR-B3**：`SqlWorkspace` Tab 状态与溢出下拉 + `SqlInput`/多行编辑器焦点修复 + `QueryView` 执行进度/读秒/报错展开与行号跳转（B-01, B-02, B-04, B-05 交互部）。
  - **PR-B4**：`TableView` `Discard` 确认/分项计数/分页失焦 + `RowDetails` 偏好/调宽/Esc/JSON 入口 + `SchemaEditor` 脏保护/元数据回填 + `ObjectInspector` 完整元数据（B-11, B-12, B-13, B-14 交互部）。
  - **PR-B5**：`AiSupport` Stop 取消与冲突草稿保留 + `DatabaseChat` 安全代码块/智能吸底/切换确认（B-06 交互部）。
  - **PR-B6**：`MongoWorkspace` 虚拟滚动/JSON 懒树/`DocEditor` 保护 + `RedisWorkspace` Key 虚拟滚动/前缀树/右栏错态解耦/CLI 高危命令确认（B-16, B-17 交互部）。
- **Track B（依赖 PR-A0 Token 基座合并后合入）**：
  - **PR-B7**：统一 `src/editorTheme.ts` 覆盖全部 4 处 CodeMirror 实例及补全/选区/搜索栏/VIM 徽标（B-03）。
  - **PR-B8**：Lane B Token 全面替换（`#f5a524`、Redis 徽标、`.icon.view`、解除 `--env-staging-*` 错借）+ 数据胶囊/失焦选框视觉落地（B-09, B-10, B-12, B-17 视觉部）。
  - **PR-B9**：Mongo/Redis 接入统一工作区外壳（上下文栏 + PROD 警示 + Tab 栏）+ 3 套分段控件收口 + 抽屉头 `40px` 与统一 `<Splitter>` + 遗留硬编码英文清零（B-06, B-15, B-16, B-18 视觉部）。

### 6.2 必过验收门禁与测试矩阵
0. **运行环境铁律（Owner 强制红线）**：
   - **严禁运行任何会启动原生桌面窗口、抢占键盘/窗口焦点或移动鼠标指针的测试与脚本**；
   - 所有 UI 回归测试（含 WebKit 套件）与亮/暗双主题视觉截图**必须完全在无头（headless）环境执行**（基于浏览器构建或无头 WebKit）；
   - 任何需要启动原生 Tauri 窗口的验证或实机截图，均须先经 PM 向 Owner 单独申请授权，未获授权一律不得启动原生 App 或窗口。
1. **自动化门禁（每个 PR 必过）**：
   - `pnpm build`（`tsc && vite build`）通过；
   - `pnpm test`（Node 单测 + `tests/webkit/webkit.test.mjs` + `cargo test`）全绿；
   - 8 位 sRGB Token 对比度测试全绿（文字 ≥ 4.5:1，非文字关键边界/焦点/选中指示 ≥ 3.0:1）。
2. **视口与双主题视觉截图矩阵（亮色 + 深色各一套）**：
   - 主窗口：**`1280×800`**（标准）与 **`760×480`**（窄矮窗）：Home（空/加载/失败/筛选/批量/PROD）、ConnectionForm/SSH、SQL（编辑/补全/运行中/报错/结果+图表+计划）、Table（编辑脏态/RowDetails/ObjectInspector/SchemaEditor）、AI（Draft/Chat）、Mongo（文档/树/Shell/PROD）、Redis（前缀树/值/Console/PROD）、CommandPalette & QuickNavigation；
   - 设置窗口：**`810×580`** 与 **`650×440`**（四页全覆盖，含主题卡选中+聚焦态、MCP 加载/重试）；
   - 调试控制台：**`620×300`**（展开详情、空态、暂停/恢复跟随）。
3. **四语言与硬编码清零清单（`en` / `zh-CN` / `zh-TW` / `ja`）**：
   - 必须清零本次审计暴露的全部未国际化/硬编码英文：`Home.tsx:516`（选择读屏名）、`ImportDialog.tsx:31-36,145`（格式说明与粘贴占位符）、`SqlWorkspace.tsx:107,111,376`（`Query N`）、`MongoWorkspace.tsx:102,250,524`（对象校验错、`of {count}`、`Shell`）、`api.ts:323`（Redis `gone`）、`TableView.tsx:488`（英文复数拼接）、`ObjectInspector.tsx:37`（带孤立前导点截断文案）、`DatabaseChat.tsx:76`（`PK` 读屏名）。
4. **边界与 WebKit 回归**：
   - 覆盖超长连接名/库名/表名/列名、慢响应与失败注入、1000 行可编辑表/大文档集合/2000+ Redis Key 滚动、`prefers-reduced-motion: reduce`、纯键盘全链路走查；
   - 沿用并扩展 WebKit 套件场景：`menu-shortcuts`、`palettes-focus`、`group-ime`、`drag-multiple`、`settings-layout`、`request-log` 及新增 `grid-keyboard`、`sql-input-tab`、`nosql-prod-guard`。
