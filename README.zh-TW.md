<p align="center"><img src="src-tauri/icons/128x128.png" alt="DBDock icon" width="120" /></p>

<h1 align="center">DBDock</h1>

<p align="center"><strong>為資料庫打造順手的工作空間。</strong><br />MySQL · PostgreSQL · SQLite · Redis · MongoDB · Cloudflare D1<br />macOS · Tauri 2 · Rust · React · v1.7.0</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · 繁體中文 · <a href="README.ja.md">日本語</a><br />
<a href="https://dbdock.phpz.org/zh-Hant/">官網</a> · <a href="https://github.com/dofy/DBDock">GitHub</a> · <a href="https://github.com/dofy/DBDock/releases/download/v1.7.0/DBDock-1.7.0-macos-arm64.dmg">下載 DMG（Apple Silicon）</a> · <a href="https://github.com/dofy/DBDock/releases/tag/v1.7.0">版本說明</a> · <a href="https://github.com/dofy/DBDock/issues">Issues</a></p>

<p align="center">
  <img src="https://img.shields.io/badge/Mac-Apple%20Silicon-536b83?style=flat-square" alt="Mac: Apple Silicon" />
  <img src="https://img.shields.io/badge/platform-macOS-354e63?style=flat-square" alt="macOS" />
  <img src="https://img.shields.io/badge/databases-6-5e7d72?style=flat-square" alt="Six supported databases" />
  <img src="https://img.shields.io/badge/tunneling-SSH-9c7452?style=flat-square" alt="SSH tunneling" />
  <img src="https://img.shields.io/badge/editor-Vim%20mode-746b89?style=flat-square" alt="Vim mode" />
</p>

DBDock 是桌面資料庫用戶端，支援 **MySQL、PostgreSQL、SQLite、Redis、MongoDB 和 Cloudflare D1**，內建 SSH 通道、連線群組、環境標籤及支援 Vim 的編輯器。

> [!WARNING]
> **若 MongoDB 文件含有名稱以 `$` 開頭的欄位，請先升級至 DBDock 1.6.0 再編輯。** 舊版在儲存時可能遺失同層欄位。1.6.0 已修正此問題，但升級無法復原已遺失的資料。若頂層欄位的名稱以 `$` 開頭，MongoDB 伺服器仍可能拒絕寫入。
>
> 若複合 `_id` 中有以數字命名的欄位，請避免編輯該文件，因為欄位順序改變後可能會比對到其他文件。複合 `_id` 內若有巢狀的 `NaN`，仍可能無法儲存。Shell 仍會顯示 `$numberDouble` 和 `$numberLong` 包裝。

<p align="center"><img src="docs/images/connections.png" alt="DBDock connection groups and environment tags" width="900" /></p>

<p align="center"><img src="docs/images/new-connection.png" alt="DBDock new connection dialog" width="720" /></p>

> 截圖使用隔離的示範資料，所有連線均為虛構。

## 功能

- **命令面板**（⇧⌘P）：搜尋並執行新增連線、群組、查詢、連線資料庫，以及切換主題、語言或 Vim 模式等操作；使用上下方向鍵和 Enter 選擇。
- **連線管理**：卡片檢視與巢狀群組；點擊卡片可選取或取消選取，並支援多選。編輯連線時可變更群組。拖曳群組會一併移動子群組與連線。多選拖曳時，預覽會顯示總數與前 3 個連線名稱。使用環境標籤區分本機、開發、測試、預發布及正式環境。
- **批次健康檢查**：檢查目前清單或所選連線的必填項目，最多同時測試 4 個連線。停止會取消等待中的檢查，已開始的檢查會繼續完成；卡片顯示上次結果。編輯後返回檢查結果，儲存時只清除該連線的舊結果。SQLite 檔案不存在時不會自動建立。
- **從 URL 新增連線**（⇧⌘I）：將單條 URL 填入表單，儲存後建立連線。
- **匯入與匯出**：支援 DBDock、TablePlus、DBeaver 和連線 URL。密碼儲存於 macOS 鑰匙圈；匯出可使用 AES-256-GCM 和 Argon2id 加密。未設定密語的匯出為明文，請妥善保管。`rediss://` 尚未支援，匯入時會被拒絕。
- **SSH**：支援 ssh-agent、金鑰檔案或密碼；資料庫位址由 SSH 伺服器解析。主機金鑰必須已在 `~/.ssh/known_hosts` 中驗證，請先透過 OpenSSH 確認新主機。SSH Hosts 管理器編輯設定前會建立備份；通道目前不支援 ProxyJump。
- 按 ⌘K 搜尋連線、目前工作階段的資料庫和結構描述，以及目前結構描述的資料表。收藏和最近存取儲存在本機。切換 MySQL 和 PostgreSQL 資料庫會開啟或重用獨立的工作階段。
- **SQL**：瀏覽分頁資料、依欄位排序，並用 AND 或 OR 組合視覺化篩選條件。一般連線也可手寫 WHERE。資料表提供結構、索引和外鍵分頁。

  有主鍵的資料表可編輯、新增和刪除列。更新或刪除會核對原始列，發生衝突時回復整批並保留待提交變更。查詢結果可匯出為 CSV 或 JSON，範圍為目前已載入的結果。

  正式 SQL 連線可直接執行一般唯讀查詢。寫入、鎖定或影響不明的 SQL，以及資料表提交，仍需確認。可在連線設定選擇「僅瀏覽」停用這兩項操作，變更後請重新連線。

  資料分頁預設每頁 100 列。在底部輸入 1–1,000 的整數並按 Enter 套用。底部顯示目前範圍與篩選後的總數（如可統計）。PostgreSQL 或 MySQL 斷線後，按「重新連線並重新整理」可在原分頁重新載入資料表，並保留已開啟的分頁和 SQL 草稿。

  MySQL 與 PostgreSQL 支援取消查詢（Supabase 交易集區除外），資料表瀏覽使用獨立連線，僅顯示已提交的資料。

  可在應用程式中建立資料表、調整欄位，執行前可預覽 SQL。資料表支援 CSV 和 JSON 匯入匯出，匯入前可預覽並對應欄位，也可匯出整張資料表。

  ⌘T 新增 SQL 分頁，⌘L 聚焦現有的 SQL 編輯器，⌘I 美化選取內容或整個編輯器，將關鍵字大寫並依資料庫方言為識別字補引號。⌘W 關閉目前的子分頁，全部關閉後再按可確認關閉連線。⌥⌘W 確認後直接關閉連線。
  ⌘↵ 執行選取內容或游標所在的完整陳述式，⇧⌘↵ 執行全部腳本。工具列可儲存和載入 SQL 檔案，也可搜尋、預覽及載入查詢記錄。查詢記錄依連線及工作階段的資料庫保存在記憶體中，結束後清除。⌃1–9 切換頂部分頁，⌘1–9 切換資料庫分頁，按住對應按鍵可顯示數字。

  **依上下文補全 SQL**支援 CTE、子查詢與跨結構描述的資料表名稱和欄位名稱，並依編輯器工作階段的目前資料庫或搜尋路徑提供建議。在 `JOIN … ON` 後會提示已宣告的外鍵聯結條件，支援複合外鍵。PostgreSQL 和 MySQL 也會提示已宣告的 `ENUM` 值。
  在陳述式開頭輸入 `se`，會優先選取 `SELECT`。在 `UPDATE users` 後輸入 `se`，則會優先選取 `SET`。按 Tab 接受補全，在查詢範本中用 Tab 和 Shift+Tab 切換預留位置。輸入常用函式時，編輯器會醒目顯示目前的參數。

  **視覺化執行計畫**可查看選取內容或游標所在陳述式的執行計畫。展開節點可檢查索引、條件和預估列數，也可查看原始輸出。「執行計畫」預設執行 `EXPLAIN`，SQLite 和 D1 使用 `EXPLAIN QUERY PLAN`。PostgreSQL 和 MySQL 8.0.21 或更新版本提供獨立的「分析查詢…」，確認後會實際執行陳述式並顯示實際列數和耗時。
- **Redis**：透過 SCAN 瀏覽鍵、檢視類型與 TTL、切換資料庫、刪除鍵及執行命令。
- **MongoDB**：瀏覽集合與索引，篩選、排序、分頁、編輯文件，並使用內建 Shell。SSH 通道使用直接連線模式。
- **介面**：淺色與深色主題，以及英文、簡體中文、繁體中文、日文；主題與語言預設跟隨系統，可在設定中更改。支援 Vim 模式、原生選單和離線說明。

### SQL 工作區

按資料表或檢視表名稱旁的箭頭查看欄位與型別，無須載入資料列。按「AI 輔助」旁的「物件詳情」查看欄位、目前資料表的外鍵與索引。選單與左側已載入的清單一致，找不到時可篩選或載入更多。

在「資料」頁按一下列號或儲存格，右側會顯示整列欄位。面板關閉或正在顯示 AI 輔助、物件詳情時，按工具列的「資料列詳情」即可切換。右側面板和表格共用待提交的變更，可先「預覽 SQL」，再按 ⌘S 提交。

按 ⇧⌘A 開啟 AI 輔助。按圖釘後，在目前連線中切換查詢或資料表分頁、插入 SQL 時，面板都會保持開啟。在資料表分頁中，AI 預設參考目前資料表，產生的 SQL 會放到新查詢。即使未固定，切換分頁也不會中斷產生程序，回到原分頁即可查看結果或審閱 SQL。關閉 AI 輔助或原分頁會取消請求。上次產生的草稿可顯示參考資料表與驗證結果。「SQL 驗證通過」表示資料庫在產生時能解析該陳述式，無法保證業務邏輯或後續編輯正確。確認後再手動執行。

如果 Book 資料表有 category 欄位，執行 `SELECT category, COUNT(*) AS n FROM Book GROUP BY category`，按「圖表」選擇標籤欄與數值欄。切換檢視只使用目前結果，依結果順序最多顯示前 100 列。資料完整、沒有空值和負數且總和大於零時顯示佔比。匯出仍使用原表格資料。

## MCP 與 AI 輔助

編輯要分享的 SQL 連線，設定 **MCP 存取**。現有和匯入的連線預設關閉。保持 DBDock 執行，在 **設定 → MCP** 選擇本機已安裝的 Codex 或 Claude Code 並複製註冊指令；其他用戶端可選擇 JSON。安裝在 `/Applications` 時，可用以下指令連接 Codex。

```sh
codex mcp add dbdock -- /Applications/DBDock.app/Contents/MacOS/dbdock --mcp
```

六項工具涵蓋連線、物件清單、資料表結構、參數化唯讀查詢、預估執行計畫和 SQL 草稿。查詢預設回傳 100 列，上限 1,000 列，工具結果上限 256 KiB。D1 支援結構、計畫與草稿。「僅瀏覽」連線支援結構與草稿。

按 ⌘, 開啟獨立設定視窗，可與資料庫工作區並排使用。在 **設定 → AI 服務** 選擇 Ollama、OpenAI、DeepSeek、Gemini、Qwen、OpenRouter、Claude 或自訂服務。可取得模型或手動輸入模型 ID，金鑰儲存在鑰匙圈。「測試模型」會向服務發送一次生成請求。

在 SQL 編輯器按 ⇧⌘A 開啟 AI 輔助，按 ⌘↵ 將 SQL 插入目前的查詢。游標在陳述式中間或結尾時，產生的完整 SQL 會插在該陳述式的下一行。每次插入都會在 SQL 前加上一行簡短的說明註解。也可以先選取 SQL，再要求修正、最佳化或解釋。⌘↵ 取代選取內容，可一次還原。⇧⌘↵ 將產生的 SQL 插入新查詢，保留原查詢與選取範圍。解釋與驗證錯誤會顯示在輔助面板。選取片段時，模型也會收到該陳述式的前後文。

AI 會先判斷你要統計資料表、統計資料列、產生 SQL，還是編輯或解釋選取內容。統計整個 schema 時會包含其中所有符合條件的物件。DBDock 視需要傳送相關資料表結構，也可以指定一張資料表。也能找空資料表、依名稱篩選並統計每張表的實際列數、依列數排名（含並列），或查看欄位定義。跨表分析會參考所選資料表之間宣告的外鍵。查詢業務狀態或指標時，可在提問中附上實際儲存值或計算方式。檢查後可手動執行。

要檢查 AI 草稿，請選擇 **偵錯 → 偵錯模式**，再產生一次草稿。獨立主控台依時間逐筆顯示請求，可依類別與狀態篩選。關閉視窗後可透過 **偵錯 → 開啟偵錯主控台** 再次查看。展開 AI 請求可查看模型、實際送出的系統與使用者提示詞、請求 JSON 和模型回覆。日誌保存在記憶體中，關閉偵錯模式或結束 DBDock 時會清空。

在「SQL 草稿」輸入 `mock 5 筆使用者資料，注意資料表結構和外鍵關聯`。DBDock 會檢查目標資料表與外鍵，產生一條含 5 筆資料的 `INSERT` 草稿，不會讀取現有紀錄或建立關聯資料表的資料。請為必填外鍵指定現有值，例如 `teamId=8` 或 `teamId='demo'`。執行前請核對唯一值與外鍵。

### 資料庫對話

按 ⇧⌘A，在「SQL 草稿」旁切換到「對話」，按 ⌘↵ 傳送。可以先問「目前有哪些資料表和檢視表？」，再問「Book 資料表有哪些欄位？」「其中哪一個是主鍵？」。展開回答下方的「參考資料表」可核對實際欄位名稱、型別、已宣告的外鍵和索引名稱。「停止」會取消目前的請求並保留問題。

對話會將問題、近期對話和資料表結構傳送給設定的 AI 服務。自動選取會傳送目前結構描述的物件名稱，每輪最多查看 4 個物件的詳細結構。物件超過 500 個時請選擇一個參考資料表或檢視表。對話不會自動傳送編輯器內容或資料列，也不會執行 SQL。要查詢實際資料筆數，可在草稿輸入框空白時按「用此問題起草 SQL」，確認問題後手動產生並執行。

每個分頁在記憶體中保留最近 24 輪對話。追問時最多傳送最近 6 輪，總計不超過 16 KiB。關閉側欄後可以重新開啟繼續對話。清空對話、關閉分頁、更換結構描述、參考資料表、服務網址或模型會重設對話。開啟偵錯模式時，偵錯記錄可能包含請求和回覆。

### 核對草稿與查詢結果

按 ⇧⌘A 開啟 AI 輔助，展開「業務詞典」，每行輸入一條對應，例如 `圖書 = Book` 或 `已付款 = orders.status = paid`。按「儲存詞典」。詞條依連線、資料庫和結構描述分開儲存。只有新提問符合的詞條才會送至 AI 服務。詞典為本機明文，請勿輸入密鑰。刪除對應行再儲存即可移除詞條。

請使用實際資料表名稱，等值條件使用不加引號的簡單文字。程式會依目前的結構核對資料表與欄位。遇到衝突時可改選參考資料表或補充提問，亦可將錯誤說明複製為 SQL 註解。勾選「插入前核對 SQL」可檢查關聯、分組與回傳數量。請另行核對業務含義。

同一連線的查詢分頁共用交易工作階段。取消排隊任務不會中斷目前查詢。PostgreSQL 和 MySQL 支援取消執行中的查詢，Supabase 交易集區連線除外。如需取消查詢，請使用 Supabase 連線集區的 5432 連接埠進入工作階段模式。按結果時間可查看已提交的 SQL。編輯後會標出上次結果。「重新開啟已關閉的查詢」可復原最近關閉的 10 份草稿。「重新連線時復原 SQL 草稿」預設關閉，開啟後僅在本機儲存開啟的 SQL 文字，不儲存結果。

側欄可用空格分隔多個詞搜尋所有資料表。每個結果最多預覽 5,000 列，適用的無限制查詢會讀取最多 5,001 列。「匯出結果」儲存目前預覽。MySQL、PostgreSQL 和 SQLite 中符合條件且已截斷的單一唯讀查詢可按「匯出全部列」，確認後重新執行原 SQL，串流寫入 CSV 或 JSON。資料和工作階段可能改變，完成前取消會捨棄暫存輸出。D1 和多語句指令碼不提供此選項。

## 資料位置

連線與群組儲存在 `~/Library/Application Support/xyz.phpz.app.dbdock/`。資料庫密碼、連線權杖與 SSH 密語存放在 macOS 鑰匙圈的 `xyz.phpz.app.dbdock` 服務中，AI 服務的 API 金鑰存放在 `xyz.phpz.app.dbdock.ai` 服務中。介面設定與 AI 模型設定儲存在應用程式的 Web 儲存空間。鑰匙圈權限與應用程式簽章綁定，日常建議使用已安裝的應用程式。

## 授權

MIT，詳見 [LICENSE](LICENSE)。資料庫圖示來自 [Simple Icons](https://simpleicons.org)（CC0）；相關名稱屬於各自所有者。
