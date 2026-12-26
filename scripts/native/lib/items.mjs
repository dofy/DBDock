// Native verification items (docs/ui-upgrade/regression-1.5.0.md §8).
// Pure data: importing this module never touches the system.

export const REPO = "dofy/DBDock";
export const BUNDLE_ID = "xyz.phpz.app.dbdock";
export const KEYRING_SERVICE = "xyz.phpz.app.dbdock";
export const AI_KEYRING_SERVICE = "xyz.phpz.app.dbdock.ai";
export const VAULT_ACCOUNT = "__dbdock_vault_v2";
export const TEST_ACCOUNT_PREFIX = "dbdock-native";
export const TEST_ACCOUNT_MARKER = ".dbdock-native-test-account";
export const RUN_MARKER = ".dbdock-native-owner";
export const SESSION_FILE = ".dbdock-native-session";
export const LOCK_FILE = ".dbdock-native-lock";
export const CLAIMS_DIR = "native/.claims";
export const SAMPLE_AFTER_MS = 20000;

// Images must already exist locally; runs use --pull=never and never pull or build.
export const IMAGES = {
  pg: "postgres:16-alpine",
  mysql: "mysql:8.4",
  mongo: "mongo:7.0",
  redis: "redis:7.4-alpine",
  sshd: "dbdock-native-sshd:1",
};

// App state that must be absent before a desktop run and is removed afterwards.
export const APP_STATE_PATHS = [
  `Library/Application Support/${BUNDLE_ID}`,
  `Library/WebKit/${BUNDLE_ID}`,
  `Library/Caches/${BUNDLE_ID}`,
  `Library/HTTPStorages/${BUNDLE_ID}`,
  `Library/HTTPStorages/${BUNDLE_ID}.binarycookies`,
  `Library/Saved Application State/${BUNDLE_ID}.savedState`,
  `Library/Preferences/${BUNDLE_ID}.plist`,
];

// The app copies connections from here when its own connections.json is missing (lib.rs
// migrate_legacy_data), so it must be absent before the run and before every launch.
export const LEGACY_STATE_PATHS = ["Library/Application Support/net.yahaha.dbdock"];

// Owner-side claims shared by every checkout of this account: one file per token digest.
export const OWNER_CLAIMS_DIR = ".dbdock-native/claims";

export const GROUPS = {
  unattended: {
    id: "unattended",
    title: "无人值守",
    summary:
      "不启动 App，不触达桌面、窗口、焦点、剪贴板、钥匙串或辅助功能。只在本机回环临时容器与本轮目录内运行 Rust 忽略测试。建议顺序 N7 → N4 → N6；N4W 写入需另行授权，不随组排期。",
    items: ["N4", "N4W", "N6", "N7"],
  },
  "mac-idle": {
    id: "mac-idle",
    title: "需要 Mac 空闲",
    summary:
      "在专用 macOS 测试账户的图形会话中启动 App，占用前台、窗口与焦点，操作者全程在场按提示实操。不能在机主账户运行。建议顺序 N1 → N2 → N3 → N5（N5 另需 Docker）。",
    items: ["N1", "N2", "N3", "N5"],
  },
};

// What each grant covers. Groups are scheduling advice; every run needs its own grant.
export const AUTH_BOUNDARIES = [
  "被测安装包：机主另行批准、预构建并校验摘要（scope.appSha256），只复制到专用测试账户 HOME；不得在测试机上运行 pnpm install:local 或构建来准备",
  "N7：只在本轮新建的合成 PostgreSQL/MySQL 容器中建表写入并删除，文件只落在 <run>/work；不触达用户数据",
  "N4：只读项；准备阶段仅在本轮合成容器内创建只读账户（管理员写入限于该容器），探针不执行写入",
  "N4W：合成写入须单独授权并确认 synthetic-write-target，不能借 N4 授权扩大；Redis 写入只落在本轮容器内本轮随机前缀的键，结束时删除；生产确认只借指向本轮容器、标记为 production 的合成会话",
  "N2：系统剪贴板须在授权中单独设 scope.clipboard=true；开始时覆盖原剪贴板且不恢复；网格暂存从不提交，脚本只读打开本轮合成 SQLite 核对底层数据",
  "N5：Docker 写入仅限本轮合成 Redis 容器中的一个键；VoiceOver 朗读采集须另设 scope.voiceOverCapture=true，否则仅人工见证",
];

const DESKTOP_PRE = [
  "专用 macOS 测试账户（名称以 dbdock-native 开头，HOME 为 /Users/<账户>，HOME 下有 .dbdock-native-test-account 标记）且当前图形控制台属于该账户",
  "该账户默认钥匙串和搜索列表仅为授权声明的全新 dbdock-native-*.keychain-db（无任何条目），由机主在开通账户时设置，脚本不修改",
  "被测 App 是机主另行批准、已预构建并校验过的安装包，只复制到测试账户的 ~/Applications/<name>.app（路径上无符号链接）；可执行文件 SHA-256 写入授权 scope.appSha256。不得在测试机上运行 pnpm install:local 或任何构建来准备它",
  "该 App 为 xyz.phpz.app.dbdock，Info.plist 含 DBDockLocalSigningIdentity（应用内更新停用）；每次启动前重新核对规范路径与摘要",
  "该账户中没有运行中的 DBDock 与 VoiceOver，DBDock 的应用数据、WebKit、缓存、偏好与窗口恢复目录均不存在，旧版数据目录 ~/Library/Application Support/net.yahaha.dbdock 也不存在（否则 App 会迁移其中的连接）",
  "已安装 Xcode 命令行工具（swiftc 编译本轮辅助程序）",
  "Mac 在整个运行期间空闲，操作者在场按提示操作；不使用任何全局输入模拟",
];

const DOCKER_PRE = [
  "未设置 DOCKER_HOST 与 DOCKER_CONTEXT；/var/run/docker.sock 是本机 unix 套接字，或是 root/本账户所有、指向本账户 HOME 下 Docker Desktop（.docker/run）、OrbStack（.orbstack/run）或 Colima 默认（.colima/default）套接字的链接；运行固定其真实路径，以 --host 传给每次调用，不读取任何 Docker 上下文",
  "docker CLI 位于固定可信路径之一（/usr/local/bin、/opt/homebrew/bin、Docker.app 或 OrbStack.app 内），解析后属 root 或本账户且组和其他用户不可写；首个存在的路径不合格即拒绝，不从 PATH 查找、不回退",
  "预检第一次 Docker 调用前，在 <run>/docker 新建私有匿名配置（config.json 无 auths、credsStore、credHelpers）、私有 HOME 与空目录作为唯一 PATH；每次调用（含清理）显式带 --config 与受控环境并复核 CLI、套接字与配置未变，不读取 ~/.docker、钥匙串或凭据助手；该目录在最后一次 Docker 清理后删除",
  "所需镜像已由机主离线预置（运行使用 --pull=never，不联网拉取或构建）",
  "cargo 依赖已在本机缓存（cargo 使用 --locked --offline）",
];

const CLEAN_WORK = "删除 <work>（校验 <run>/.dbdock-native-owner 中的本轮 ID 后）";
const CLEAN_CONTAINERS = "按容器 ID 与 owner 标签核验后 docker rm -f -v，并回读容器与卷均已不存在；查询出错记为失败而非“已不存在”";
const CLEAN_APP = "确认本轮 PID 已退出且账户内无其它 DBDock 实例后，删除运行前不存在、本轮创建的 App 状态（不跟随符号链接）";

const DESKTOP_TOUCHES = {
  files: [
    `测试账户 ~/Library/* 下的 ${BUNDLE_ID} 状态目录与偏好（本轮新建后删除；含 App 启动时创建的 MCP 套接字与锁）`,
    "测试账户 ~/.dbdock-native-lock（账户独占锁，内容与本轮一致才删除）",
    "<work>/bin（swiftc 编译的辅助程序）、<work>/tmp（App 与编译器 TMPDIR）",
  ],
  processes: ["DBDock（本轮 PID，进程组独立）", "swiftc", "<work>/bin/windows <pid>（仅该 PID 的窗口 ID 与前台状态）", "security（只查询属性：默认钥匙串、搜索列表、条目是否存在）", "pgrep -U <uid>"],
};

function cargo(id, test, env, title, expected) {
  return {
    id,
    phase: "test",
    kind: "auto",
    title,
    action: { type: "cargo", test, env },
    input: `cargo test --locked --offline --lib ${test} -- --ignored --exact --test-threads=1（环境白名单：${env.length ? env.join(", ") : "无额外变量"}；另带本轮会话 DBDOCK_NATIVE_SESSION 与 DBDOCK_NATIVE_RUN_DIR；会话文件此时只绑定该测试，截止时间不晚于授权到期与 20 分钟步骤上限）`,
    expected,
    verify: `输出中须有 "test ${test} ... ok" 且 "1 passed; 0 failed"；0 个匹配或被忽略均判失败；失败时完整输出脱敏存入 <run>/evidence/`,
    cleanup: "测试内自建的表、键和临时目录由测试删除；残留由后续核验步骤检查",
  };
}

const CONTAINER_INPUT = {
  pg: "POSTGRES_PASSWORD=<本轮随机>，-p 127.0.0.1::5432，--tmpfs /var/lib/postgresql/data",
  mysql: "MYSQL_ROOT_PASSWORD=<本轮随机>、MYSQL_DATABASE=dbdock_test，-p 127.0.0.1::3306，--tmpfs /var/lib/mysql",
  mongo: "无认证，-p 127.0.0.1::27017，--tmpfs /data/db",
  redis: "redis-server --save '' --appendonly no --list-max-listpack-size 1，-p 127.0.0.1::6379",
  "redis-private": "--network <本轮内部网络> --network-alias native-redis，不发布端口",
  sshd: "TUNNEL_PASSWORD=<本轮随机>、TUNNEL_PUBLIC_KEY=<本轮公钥>，-p 127.0.0.1::22，随后加入本轮内部网络",
};

function container(id, spec, title, expected) {
  return {
    id,
    phase: "setup",
    kind: "auto",
    title,
    action: { type: "container", spec },
    input: `docker run -d --pull=never --label dbdock.native.run=<runId> --label dbdock.native.owner=<nonce>；${CONTAINER_INPUT[spec]}；口令经固定端点的 CLI 环境传入，不出现在进程参数中；发布端口的容器位于 Docker 默认 bridge 网络`,
    expected,
    verify: "按 docker run 返回的容器 ID 核对 owner 标签；docker port 核对只绑定 127.0.0.1（私有容器不得发布端口）；轮询就绪探针，120 秒超时判失败",
    cleanup: CLEAN_CONTAINERS,
  };
}

// Work directories come before the build so cargo never sees a missing HOME or TMPDIR.
const BUILD = {
  id: "build",
  phase: "setup",
  kind: "auto",
  title: "预编译测试二进制",
  action: { type: "build-tests" },
  input: "cargo test --locked --offline --manifest-path src-tauri/Cargo.toml --lib --no-run（HOME=<work>/home，TMPDIR=<work>/tmp）",
  expected: "退出码 0；不执行任何测试",
  verify: "退出码与 Finished 行",
  cleanup: "编译产物留在 src-tauri/target，属于常规构建缓存",
};

function workDir(id, name, purpose) {
  return {
    id,
    phase: "setup",
    kind: "auto",
    title: `创建本轮空目录 <work>/${name}`,
    action: { type: "work-dir", name },
    input: `mkdir <work>/${name}（${purpose}）`,
    expected: "目录新建且为空",
    verify: "创建前不存在，创建后为空",
    cleanup: CLEAN_WORK,
  };
}

function helpers(names) {
  return {
    id: "helpers",
    phase: "setup",
    kind: "auto",
    title: "编译本轮辅助程序",
    action: { type: "helpers", names },
    input: `swiftc -O -module-cache-path <work>/tmp/swift scripts/native/helpers/<name>.swift -o <work>/bin/<name>（${names.join("、")}）`,
    expected: "全部编译成功",
    verify: "退出码 0 且产物可执行",
    cleanup: CLEAN_WORK,
  };
}

const SQLITE = {
  id: "sqlite",
  phase: "setup",
  kind: "auto",
  title: "生成合成 SQLite 数据库",
  action: { type: "sqlite-seed" },
  input: "node:sqlite 在 <work>/data/native.sqlite 写 native_items(id,label,qty,note) 1200 行合成数据；id=2 的 label 含制表符与双引号",
  expected: "行数 1200",
  verify: "回读 COUNT(*)",
  cleanup: CLEAN_WORK,
};

function desktopSetup(connections) {
  return [
    {
      id: "app-data",
      phase: "setup",
      kind: "auto",
      title: "写入合成连接到全新的应用数据目录",
      action: { type: "app-data", connections },
      input: `确认各 App 状态路径仍不存在后登记清理；在测试账户 ~/Library/Application Support/${BUNDLE_ID}/ 独占创建 connections.json（仅合成连接：${connections.join("、")}）和 .dbdock-native-owner`,
      expected: "目录此前不存在，本轮新建",
      verify: "写入后回读 JSON 与本轮 ID",
      cleanup: CLEAN_APP,
    },
    {
      id: "launch",
      phase: "setup",
      kind: "auto",
      title: "启动授权声明的 DBDock.app",
      action: { type: "launch-app", record: "main" },
      input: "确认账户内无 DBDock 实例，并复核 App 规范路径与 scope.appSha256、账户标记、connections.json 与合成种子一致、旧版数据目录不存在、默认钥匙串与搜索列表、合成 vault 条目后，直接执行 <app>/Contents/MacOS/<CFBundleExecutable>，记录 PID；环境仅保留 PATH、HOME、USER、LANG、TMPDIR",
      expected: "20 秒内出现恰好 1 个属于该 PID 的窗口，记为主窗口 ID",
      verify: "<work>/bin/windows 只返回该 PID 的 0 层窗口 ID（按前后顺序）与是否前台，不读取标题或内容",
      cleanup: CLEAN_APP,
    },
  ];
}

const QUIT = {
  id: "quit",
  phase: "verify",
  kind: "manual",
  title: "退出 App 并确认进程与窗口释放",
  action: {
    type: "manual",
    phases: [{ instructions: ["切到 DBDock，按 ⌘Q 退出。若出现退出确认，选择确认退出。"], checks: [{ type: "exited", withinMs: 15000 }] }],
  },
  input: "操作者按 ⌘Q",
  expected: "进程 15 秒内退出，账户内无 DBDock 实例",
  verify: "轮询本轮 PID 已不存在，pgrep 明确返回无匹配",
  cleanup: CLEAN_APP,
};

const TIMED = `按 Enter 后有 ${SAMPLE_AFTER_MS / 1000} 秒：切到 DBDock 完成下列操作，保持 DBDock 在前台，听到提示音前不要切回终端。`;
const sample = (...live) => ({ afterMs: SAMPLE_AFTER_MS, live });
// N3: the vault item is re-added under a fresh label before each dialog phase.
const DIALOG_TOKEN = { q: "钥匙串弹窗中条目名称末尾的词", accept: "dialog" };
const N3_OUTCOMES = ["凭据或钥匙串读取失败", "连接被服务器拒绝（含一个随机词）", "仍在连接或没有提示", "其它"];

const COMMON_LIMITS = [
  "仅在授权声明的环境内运行；每次运行只覆盖一个 N 项，授权令牌一次性使用且与提交 SHA 绑定",
  "人工步骤依赖操作者执行；窗口、前台、剪贴板、文件与监听器由脚本定时采样或回读，朗读与界面文字以本轮随机词和严格枚举核对，仍属人工见证",
];

export const ITEMS = [
  {
    id: "N1",
    title: "窗口与焦点",
    section8:
      "从系统菜单及 AI 入口实际打开设置、调试控制台和帮助窗口、重复打开复用、关窗、重开和退出。核对窗口实例、原生菜单路由、焦点切换/回退与监听释放，无重复或失焦。1.6.0：设置与调试控制台按需加载后的首开与复用（#27）。分组：需要 Mac 空闲",
    group: "mac-idle",
    needs: { docker: false, desktop: true },
    prerequisites: DESKTOP_PRE,
    touches: {
      windows: ["DBDock 主窗口", "设置（label settings）", "调试控制台（debug-console）", "帮助（help）"],
      focus: ["DBDock 成为前台 App；菜单、⌘,、⌘W、⌘⇧P、⌘⇧A、⌘T、⌘Q 由操作者按键"],
      keychain: [
        `设置的 AI service 页检查 ${AI_KEYRING_SERVICE} 是否有密钥（只读；探针已确认搜索列表中不存在，不弹窗）`,
        "SQLite 会话不读取钥匙串",
      ],
      clipboard: [],
      files: ["<work>/data/native.sqlite（合成 1200 行）", "操作者在 AI service 页清空 Model（写入测试账户 WebKit 本地存储，随 App 状态删除）", ...DESKTOP_TOUCHES.files],
      network: [],
      processes: DESKTOP_TOUCHES.processes,
      accessibility: [],
      permissions: [],
    },
    steps: [
      workDir("tmp", "tmp", "App 与编译器 TMPDIR"),
      helpers(["windows"]),
      SQLITE,
      ...desktopSetup(["sqlite"]),
      {
        id: "settings-menu",
        phase: "test",
        kind: "manual",
        title: "从系统菜单打开设置",
        action: {
          type: "manual",
          phases: [{
            instructions: [TIMED, "点击 DBDock 主窗口，菜单栏 DBDock › Settings…（设置…），停留在设置窗口。"],
            sample: sample({ type: "new-window", base: ["main"], record: "settings" }, { type: "front-window", ref: "settings" }, { type: "frontmost" }),
          }],
        },
        input: "菜单 DBDock › Settings…",
        expected: "恰好新增 1 个窗口并位于最前，DBDock 为前台",
        verify: "定时采样：窗口 ID 集合 = 主窗口 + 1 个新 ID；最前窗口为新 ID；frontmost=true",
        cleanup: CLEAN_APP,
      },
      {
        id: "settings-reuse",
        phase: "test",
        kind: "manual",
        title: "重复打开设置复用同一窗口",
        action: {
          type: "manual",
          phases: [
            {
              instructions: [TIMED, "在设置窗口切到 About（关于）页。", "点击主窗口，按 ⌘, 一次。"],
              sample: sample({ type: "window-set", refs: ["main", "settings"] }, { type: "front-window", ref: "settings" }, { type: "frontmost" }),
              questions: [{ q: "设置窗口当前选中的导航页", options: ["General（通用）", "AI service（AI 服务）", "About（关于）", "其它或不确定"], expect: 3 }],
            },
            {
              instructions: [TIMED, "再点击主窗口，按 ⌘, 一次。"],
              sample: sample({ type: "window-set", refs: ["main", "settings"] }, { type: "front-window", ref: "settings" }, { type: "frontmost" }),
              questions: [{ q: "设置窗口当前选中的导航页", options: ["General（通用）", "AI service（AI 服务）", "About（关于）", "其它或不确定"], expect: 3 }],
            },
          ],
        },
        input: "切到 About → 点主窗口 ⌘, → 点主窗口 ⌘,",
        expected: "两次再开都回到同一设置窗口 ID 并位于最前，且仍停在 About 页（新建的窗口会回到默认页）",
        verify: "每次再开分别定时采样窗口 ID 集合与最前窗口 ID；导航页为严格枚举",
        cleanup: CLEAN_APP,
      },
      {
        id: "settings-close-focus",
        phase: "test",
        kind: "manual",
        title: "关闭设置后焦点回到主窗口，菜单快捷键只路由一次",
        action: {
          type: "manual",
          phases: [{
            instructions: [
              TIMED,
              "在设置窗口按 ⌘W 关闭。",
              "不要点击，直接按 ⌘⇧P 打开命令面板，记住合成连接名称末尾的词，然后按 Esc 关闭面板。",
            ],
            sample: sample({ type: "window-set", refs: ["main"] }, { type: "front-window", ref: "main" }, { type: "frontmost" }),
            token: { q: "命令面板中合成连接名称末尾的词", accept: "word:sqlite" },
          }],
        },
        input: "⌘W，⌘⇧P，Esc",
        expected: "只剩主窗口且位于最前；命令面板只在主窗口获得系统焦点时打开（menu.rs 路由条件），列出本轮合成连接",
        verify: "定时采样窗口 ID 与前台；输入的词与本轮随机词完全一致（只记录是否一致）",
        cleanup: CLEAN_APP,
      },
      {
        id: "debug-console",
        phase: "test",
        kind: "manual",
        title: "调试控制台打开、复用与关闭",
        action: {
          type: "manual",
          phases: [
            {
              instructions: [TIMED, "菜单 Debug › Open Debug Console（打开调试控制台）。", "拖动右下角把调试控制台明显缩小（约一半）。"],
              sample: sample({ type: "new-window", base: ["main"], record: "debug" }, { type: "front-window", ref: "debug" }, { type: "frontmost" }),
            },
            {
              instructions: [TIMED, "点击主窗口，再选择菜单 Debug › Open Debug Console 一次。"],
              sample: sample({ type: "window-set", refs: ["main", "debug"] }, { type: "front-window", ref: "debug" }, { type: "frontmost" }),
              questions: [{ q: "再开后的调试控制台尺寸", options: ["保持缩小后的尺寸", "恢复为默认大尺寸", "其它或不确定"], expect: 1 }],
            },
            {
              instructions: [TIMED, "在调试控制台按 ⌘W 关闭。"],
              sample: sample({ type: "window-set", refs: ["main"] }, { type: "front-window", ref: "main" }, { type: "frontmost" }),
            },
          ],
        },
        input: "菜单 Debug › Open Debug Console → 缩小 → 点主窗口再开 → ⌘W",
        expected: "首开新增 1 个窗口；再开回到同一 ID 且保持缩小后的尺寸（新建窗口为默认尺寸）；关闭后只剩主窗口且焦点回到主窗口",
        verify: "首开、再开、关闭各自定时采样窗口 ID 集合与最前窗口；尺寸为严格枚举",
        cleanup: CLEAN_APP,
      },
      {
        id: "help-window",
        phase: "test",
        kind: "manual",
        title: "帮助窗口打开、复用与关闭",
        action: {
          type: "manual",
          phases: [
            {
              instructions: [TIMED, "菜单 Help › DBDock Help（⌘?）。", "拖动右下角把帮助窗口明显缩小（约一半）。"],
              sample: sample({ type: "new-window", base: ["main"], record: "help" }, { type: "front-window", ref: "help" }, { type: "frontmost" }),
            },
            {
              instructions: [TIMED, "点击主窗口，再按一次 ⌘?。"],
              sample: sample({ type: "window-set", refs: ["main", "help"] }, { type: "front-window", ref: "help" }, { type: "frontmost" }),
              questions: [{ q: "再开后的帮助窗口尺寸", options: ["保持缩小后的尺寸", "恢复为默认大尺寸", "其它或不确定"], expect: 1 }],
            },
            {
              instructions: [TIMED, "在帮助窗口按 ⌘W 关闭。"],
              sample: sample({ type: "window-set", refs: ["main"] }, { type: "front-window", ref: "main" }, { type: "frontmost" }),
            },
          ],
        },
        input: "⌘? → 缩小 → 点主窗口 ⌘? → ⌘W",
        expected: "首开新增 1 个窗口；再开回到同一 ID 且保持缩小后的尺寸；关闭后焦点回到主窗口；不调用系统浏览器（前台始终为 DBDock）",
        verify: "首开、再开、关闭各自定时采样窗口 ID 集合、最前窗口与前台；尺寸为严格枚举",
        cleanup: CLEAN_APP,
      },
      {
        id: "ai-entry",
        phase: "test",
        kind: "manual",
        title: "从 AI 入口打开设置并定位 AI 页",
        action: {
          type: "manual",
          phases: [
            {
              instructions: [
                TIMED,
                "按 ⌘, 打开设置，切到 AI service（AI 服务）页，清空 Model 输入框（不要填写 API Key 或测试连接）。",
                "然后切到 General（通用）页，保持设置窗口打开。",
              ],
              sample: sample({ type: "new-window", base: ["main"], record: "settings2" }, { type: "frontmost" }),
              questions: [{ q: "设置窗口当前选中的导航页", options: ["General（通用）", "AI service（AI 服务）", "About（关于）", "其它或不确定"], expect: 1 }],
            },
            {
              instructions: [
                TIMED,
                "点击主窗口，双击合成 SQLite 连接打开会话。",
                "按 ⌘⇧A 打开 AI Assist，在“请在设置 → AI 服务中选择模型”提示中点击 Open AI settings（打开 AI 设置）。",
              ],
              sample: sample({ type: "window-set", refs: ["main", "settings2"] }, { type: "front-window", ref: "settings2" }, { type: "frontmost" }),
              questions: [{ q: "设置窗口当前选中的导航页", options: ["General（通用）", "AI service（AI 服务）", "About（关于）", "其它或不确定"], expect: 2 }],
            },
            {
              instructions: [TIMED, "在设置窗口按 ⌘W 关闭。"],
              sample: sample({ type: "window-set", refs: ["main"] }, { type: "front-window", ref: "main" }),
            },
          ],
        },
        input: "设置中清空 Model → 切回 General → ⌘⇧A → Open AI settings → ⌘W",
        expected: "设置从 General 页出发，AI 入口复用同一设置窗口 ID 并切到 AI service 页（普通回焦会停在 General）；关闭后只剩主窗口",
        verify: "定时采样窗口 ID；导航页为严格枚举选项",
        cleanup: CLEAN_APP,
      },
      {
        id: "listener-release",
        phase: "test",
        kind: "manual",
        title: "多次开关辅助窗口后菜单动作只执行一次",
        action: {
          type: "manual",
          phases: [{
            instructions: [TIMED, "在 SQLite 会话中按 ⌘, 再 ⌘W，重复三次。", "点击主窗口后按一次 ⌘T。"],
            sample: sample({ type: "window-set", refs: ["main"] }, { type: "front-window", ref: "main" }, { type: "frontmost" }),
            questions: [{ q: "⌘T 后新出现的查询标签名称", options: ["Query 2（查询 2）", "Query 3（查询 3）", "Query 4 或更大", "没有新标签", "其它"], expect: 1 }],
          }],
        },
        input: "⌘,/⌘W ×3，⌘T ×1",
        expected: "只新增 1 个标签（Query 2），无重复处理；只剩主窗口",
        verify: "严格枚举选项；定时采样窗口 ID",
        cleanup: CLEAN_APP,
      },
      QUIT,
      {
        id: "relaunch",
        phase: "verify",
        kind: "auto",
        title: "重开后只有主窗口",
        action: { type: "launch-app", record: "main" },
        input: "确认上一个 PID 已退出、账户内无 DBDock 实例，并重做启动前全部复核（任一漂移即拒绝启动）后再次启动同一 App",
        expected: "20 秒内恰好 1 个窗口，未恢复辅助窗口",
        verify: "windows 辅助程序窗口 ID 数量",
        cleanup: CLEAN_APP,
      },
      { ...QUIT, id: "quit-again" },
    ],
    limitations: [
      ...COMMON_LIMITS,
      "DOM 级焦点不读取辅助功能树，以窗口 ID、最前窗口、前台采样和菜单路由条件间接证明",
      "AI 入口需先清空默认 Model，属于对测试账户内 App 设置的写入；不覆盖已配置模型时的入口",
    ],
  },
  {
    id: "N2",
    title: "系统文件选择器与剪贴板",
    section8:
      "用临时文件验证系统选择器取消不写、选定目标与焦点恢复。系统剪贴板交互另行授权，模拟成功不证明系统权限。1.6.0：网格多行与矩形选区复制（#22）、右键导出选区（#30、#31），含选区 CSV 写出成功，以及暂存新增、修改、删除在复制与导出中的表现与还原、放弃后的恢复（底层数据只读核对）；1.6.1：SQLite 筛选全量导出越过已加载页（#36、#38）。分组：需要 Mac 空闲",
    group: "mac-idle",
    needs: { docker: false, desktop: true },
    prerequisites: [...DESKTOP_PRE, "授权 scope.clipboard 为 true（系统剪贴板单独授权）；运行开始时写入哨兵即覆盖原剪贴板内容，不恢复"],
    touches: {
      windows: ["DBDock 主窗口", "系统保存面板（openAndSavePanelService 进程）"],
      focus: ["DBDock 与系统保存面板之间切换"],
      keychain: ["SQLite 会话不读取钥匙串"],
      clipboard: [
        "<work>/bin/pasteboard write 写入本轮哨兵与筛选条件，并在同一进程内回读；写入失败即停止",
        "<work>/bin/pasteboard expect 以“changeCount、内容、changeCount”一次比对 App 复制结果，不输出内容；前后计数不同判失败",
        "第二次写入前复核 changeCount 仍为本轮最后核验值，否则保留他人内容并停止；结束时同样只在计数未变时清空",
        "暂存步骤中 App 写入的复制结果同样只经 pasteboard expect 比对；脚本不另写剪贴板",
      ],
      files: [
        "<work>/data/native.sqlite（暂存步骤中由脚本只读打开，核对底层数据未被写入；App 只暂存、不提交）",
        "<work>/files/（保存面板唯一目标；预置 selection.csv 哨兵文件；App 依次写入 selection.json、range.csv、staged.csv、filtered.json）",
        ...DESKTOP_TOUCHES.files,
      ],
      network: [],
      processes: [...DESKTOP_TOUCHES.processes, "<work>/bin/pasteboard"],
      accessibility: [],
      permissions: [],
    },
    steps: [
      workDir("tmp", "tmp", "App 与编译器 TMPDIR"),
      workDir("files", "files", "保存面板的唯一目标目录"),
      helpers(["windows", "pasteboard"]),
      SQLITE,
      {
        id: "file-seed",
        phase: "setup",
        kind: "auto",
        title: "预置同名哨兵文件",
        action: { type: "file-seed", name: "selection.csv" },
        input: "独占创建 <work>/files/selection.csv，内容为本轮哨兵行",
        expected: "文件新建",
        verify: "回读内容",
        cleanup: CLEAN_WORK,
      },
      {
        id: "clipboard-sentinel",
        phase: "setup",
        kind: "auto",
        title: "写入剪贴板哨兵",
        action: { type: "clipboard-set", value: "sentinel" },
        input: "<work>/bin/pasteboard write（stdin：dbdock-native-sentinel-<nonce>；覆盖原剪贴板）",
        expected: "辅助程序回读一致且计数稳定后登记 changeCount",
        verify: "辅助程序返回 written <count>；否则停止且不登记",
        cleanup: "仅当 changeCount 未被他人改变时清空",
      },
      ...desktopSetup(["sqlite"]),
      {
        id: "grid-rows-copy",
        phase: "test",
        kind: "manual",
        title: "网格不连续整行多选复制到系统剪贴板",
        action: {
          type: "manual",
          phases: [{
            instructions: ["双击合成 SQLite 连接，打开表 native_items 的数据页（默认按 id 升序）。", "点击 id=1 的行号，按住 ⌘ 点击 id=3 的行号。", "按 ⌘C。"],
            checks: [{ type: "clipboard", expected: "rows-1-3" }],
          }],
        },
        input: "行号点击 + ⌘ 点击 + ⌘C",
        expected: "剪贴板为 id 1 与 3 两行四列的 TSV（行间 \\n，列间 \\t）",
        verify: "pasteboard expect 与按合成数据生成的期望文本逐字节一致且计数稳定；一致后更新登记的 changeCount",
        cleanup: "结束时按 changeCount 条件清空",
      },
      {
        id: "grid-range-copy",
        phase: "test",
        kind: "manual",
        title: "矩形选区复制并转义制表符与引号",
        action: {
          type: "manual",
          phases: [{
            instructions: ["单击 id=2 行的 label 单元格，按住 Shift 单击 id=4 行的 qty 单元格。", "按 ⌘C。"],
            checks: [{ type: "clipboard", expected: "range-2-4" }],
          }],
        },
        input: "Shift 扩展选区 + ⌘C",
        expected: "剪贴板为 3×2 TSV，id=2 的 label 按 RFC 4180 加引号并转义双引号",
        verify: "pasteboard expect 与期望逐字节一致且计数稳定",
        cleanup: "结束时按 changeCount 条件清空",
      },
      {
        id: "export-selection",
        phase: "test",
        kind: "manual",
        title: "导出选区经系统保存面板写入选定目标",
        action: {
          type: "manual",
          phases: [{
            instructions: [
              "点击 id=1 的行号，按住 Shift 点击 id=3 的行号。",
              "在选区上右键 › Export selection as JSON…（导出选区为 JSON…）。",
              "在保存面板按 ⌘⇧G，输入下面的目录并回车，文件名填 selection.json，保存。",
            ],
            show: "files-dir",
            checks: [
              { type: "files", names: ["selection.csv", "selection.json"] },
              { type: "file-json", file: "selection.json", expected: "selection-1-3" },
              { type: "file-unchanged", file: "selection.csv" },
            ],
          }],
        },
        input: "右键菜单 Export selection as JSON… → 保存面板 → <work>/files/selection.json",
        expected: "新增且仅新增 selection.json，内容为 {columns, rows:[id 1..3]} 全部四列；哨兵文件不变",
        verify: "目录列表、JSON 深比较与哨兵逐字节比较",
        cleanup: CLEAN_WORK,
      },
      {
        id: "picker-cancel-focus",
        phase: "test",
        kind: "manual",
        title: "取消保存面板不写同名文件且焦点回到网格",
        action: {
          type: "manual",
          phases: [
            {
              instructions: [
                "保持上一步选区，右键 › Export selection as CSV…（导出选区为 CSV…）。",
                "在保存面板按 ⌘⇧G 进入下面的目录，文件名填 selection.csv，先不要保存或取消，保持面板打开并回到终端。",
              ],
              show: "files-dir",
              questions: [{ q: "保存面板当前目录中列出的文件", options: ["selection.csv 与 selection.json", "只有 selection.csv", "为空", "面板没有打开或其它"], expect: 1 }],
            },
            {
              instructions: [
                TIMED,
                "切回保存面板，按 Esc 取消（不要保存或替换）。",
                "不要点击任何位置，直接按 ⌘C。",
              ],
              sample: sample({ type: "frontmost" }, { type: "front-window", ref: "main" }, { type: "window-set", refs: ["main"] }),
              questions: [{ q: "按 Esc 后保存面板", options: ["关闭且未出现替换确认", "出现了替换确认", "仍然打开", "其它"], expect: 1 }],
              checks: [
                { type: "files", names: ["selection.csv", "selection.json"] },
                { type: "file-unchanged", file: "selection.csv" },
                { type: "clipboard", expected: "rows-1-2-3" },
              ],
            },
          ],
        },
        input: "保存面板定位目标目录（先见证）→ Esc → ⌘C",
        expected: "面板确实打开并位于 <work>/files（列出两个文件）；取消后目录与同名哨兵文件不变；⌘C 复制出 id 1–3 三行，证明焦点与选区回到网格；采样时前台为主窗口",
        verify: "面板目标与取消分别为严格枚举；定时采样前台与最前窗口；目录列表、哨兵比较与 pasteboard expect 比较",
        cleanup: CLEAN_WORK,
      },
      {
        id: "export-selection-csv",
        phase: "test",
        kind: "manual",
        title: "矩形选区导出为 CSV 并经保存面板写出成功",
        action: {
          type: "manual",
          phases: [
            {
              instructions: [
                "单击 id=2 行的 label 单元格，按住 Shift 单击 id=10 行的 note 单元格。",
                "在选区内右键 › Export selection as CSV…（导出选区为 CSV…）。",
                "在保存面板按 ⌘⇧G 进入下面的目录，文件名填 range.csv，先不要保存，保持面板打开并回到终端。",
              ],
              show: "files-dir",
              questions: [{ q: "保存面板当前目录中列出的文件", options: ["selection.csv 与 selection.json", "只有 selection.csv", "已有 range.csv", "面板没有打开或其它"], expect: 1 }],
              checks: [{ type: "files", names: ["selection.csv", "selection.json"] }],
            },
            {
              instructions: ["切回保存面板，确认文件名为 range.csv 后点击“存储”（Save）。", "等待成功提示后回到终端。"],
              checks: [
                { type: "files", names: ["range.csv", "selection.csv", "selection.json"] },
                { type: "file-csv", file: "range.csv", expected: "range-2-10" },
                { type: "file-unchanged", file: "selection.csv" },
              ],
            },
          ],
        },
        input: "id=2 label → Shift id=10 note → 右键 Export selection as CSV… → 保存面板（先见证目录与目标不存在）→ 存储为 <work>/files/range.csv",
        expected: "面板打开时 range.csv 尚不存在；保存后新增且仅新增 range.csv，内容为 label、qty、note 三列表头加 id 2–10 共 9 行（不含 id 列与区外行），全部字段加引号、内部引号加倍、id=2 的制表符原样保留、id=10 的 NULL 为空字段、CRLF 行尾；哨兵 selection.csv 不变",
        verify: "第一阶段目录列表证明目标不存在（排除陈旧文件）；第二阶段目录列表、CSV 与按合成数据经产品同一序列化规则生成的期望逐字节比较（只记录行数与长度），哨兵逐字节比较；缺文件、范围错误、只复制到剪贴板或内容不符均判失败",
        cleanup: CLEAN_WORK,
      },
      {
        id: "grid-staged",
        phase: "test",
        kind: "manual",
        title: "网格暂存新增、修改、删除：显示、复制、导出与放弃后恢复",
        action: {
          type: "manual",
          phases: [
            {
              instructions: [
                "在 native_items 数据页双击 id=1 行的 label 单元格，按 ⌘A 后输入下面的“修改值”，按 Enter。",
                "双击 id=3 行的 qty 单元格，按 ⌘A 后输入 999，按 Enter；再在该单元格右键 › Revert cell（还原单元格）。",
                "单击 id=2 的行号选中该行，在该行右键 › Delete row（删除行），该行显示为待删除。",
                "点击工具栏 Add a row（添加行，“+ 行”），双击本页末尾新行的 label 单元格，输入下面的“新增值”，按 Enter。",
                "不要提交：不要按 ⌘S，也不要点 Commit（提交）。完成后回到终端。",
              ],
              show: "staged-values",
              questions: [{ q: "待提交栏的计数（新增 / 修改 / 删除）", options: ["+1 / 1 / -1", "+1 / 2 / -1", "没有待提交栏或计数全为 0", "其它"], expect: 1 }],
              checks: [{ type: "files", names: ["range.csv", "selection.csv", "selection.json"] }, { type: "sqlite-unchanged" }],
            },
            {
              instructions: ["单击 id=1 的行号，按住 ⌘ 单击 id=3 的行号。", "按 ⌘C。"],
              checks: [{ type: "clipboard", expected: "staged-rows-1-3" }],
            },
            {
              instructions: [
                "单击 id=1 的行号，按住 Shift 单击 id=3 的行号（含待删除的 id=2）。",
                "滚动到本页末尾，按住 ⌘ 单击新增行的行号。",
                "在新增行上右键 › Export selection as CSV…（导出选区为 CSV…）。",
                "在保存面板按 ⌘⇧G 进入下面的目录，文件名填 staged.csv，保存。",
              ],
              show: "files-dir",
              checks: [
                { type: "files", names: ["range.csv", "selection.csv", "selection.json", "staged.csv"] },
                { type: "file-csv", file: "staged.csv", expected: "staged-rows" },
                { type: "file-unchanged", file: "selection.csv" },
                { type: "sqlite-unchanged" },
              ],
            },
            {
              instructions: [
                "点击待提交栏的 Discard（放弃），在确认框中选择 Discard（放弃）。",
                "单击 id=1 的行号，按住 Shift 单击 id=3 的行号，按 ⌘C。",
              ],
              questions: [
                { q: "放弃后的待提交栏", options: ["已消失", "仍显示计数", "其它"], expect: 1 },
                { q: "本页末尾的新增行", options: ["已消失", "仍在", "不确定"], expect: 1 },
              ],
              checks: [{ type: "clipboard", expected: "rows-1-2-3" }, { type: "sqlite-unchanged" }],
            },
          ],
        },
        input: "暂存：改 id=1 label（含逗号、引号与本轮随机词）、改 id=3 qty 后还原、删除 id=2、新增一行 label 为 =new → ⌘C id 1、3 → 导出 id 1–3 与新增行为 staged.csv → 放弃 → ⌘C id 1–3",
        expected: "暂存期间待提交计数为 +1 / 1 / -1（还原的 id=3 不计入），底层 1200 行始终等于种子；复制 id 1、3 得到 id=1 的暂存值与 id=3 的原值；按 CHANGELOG #31 契约，导出包含暂存修改与新增行（未填单元格为 DEFAULT，导出为空字段，=new 加单引号防公式）而不含待删除的 id=2；放弃后待提交栏与新增行消失，复制 id 1–3 回到原值",
        verify: "严格枚举；每个阶段读取 SQLite（只读）与种子逐行逐列比较；pasteboard expect 逐字节比较且计数稳定；第一阶段目录列表证明 staged.csv 不存在，第三阶段 CSV 逐字节比较与哨兵比较。已删除行的复制语义无产品契约，不作断言",
        cleanup: "放弃暂存后底层数据未变；文件随 <work> 删除；剪贴板按 changeCount 条件清空",
      },
      {
        id: "filtered-export",
        phase: "test",
        kind: "manual",
        title: "SQL 筛选全量导出越过已加载页",
        action: {
          type: "manual",
          before: [{ type: "clipboard-set", value: "filter" }],
          phases: [{
            instructions: [
              "剪贴板中已放入本轮随机筛选条件。单击 native_items 数据页的 WHERE 筛选框，按 ⌘V 粘贴，按 Enter 应用。",
              "点击工具栏 Export table data（导出表数据），Export scope 选 All matching rows（全部匹配行），格式 JSON，导出。",
              "在保存面板按 ⌘⇧G 进入下面的目录，文件名 filtered.json，保存。",
            ],
            show: "files-dir",
            checks: [
              { type: "files", names: ["filtered.json", "range.csv", "selection.csv", "selection.json", "staged.csv"] },
              { type: "filtered-export", file: "filtered.json" },
            ],
          }],
        },
        input: "WHERE <本轮随机 qty 阈值> → Export table data › All matching rows › JSON",
        expected: "filtered.json 的列与每一行（四列全部值）等于合成数据中满足本轮阈值的行，行数多于单页",
        verify: "JSON 解析后逐行逐列比较",
        cleanup: CLEAN_WORK,
      },
      QUIT,
    ],
    limitations: [
      ...COMMON_LIMITS,
      "连接 URL 粘贴在连接表单中完成，而连接表单挂载即读取 ~/.ssh/config，未纳入本项",
      "筛选导出的中途取消由 N7 在真实服务器上覆盖，本项不在 UI 中手动中断",
      "原剪贴板内容在开始时被覆盖且不恢复",
      "暂存只在 SQLite 合成表上见证且从不提交；提交、冲突与回滚不在本项。已标记删除行的复制结果无产品契约，未断言；选区 JSON 导出的暂存表现未单独覆盖",
    ],
  },
  {
    id: "N3",
    title: "专用测试钥匙串",
    section8:
      "独立测试钥匙串中核对授权、拒绝和取消，拒绝不泄漏或继续导出。不得读取用户凭据。1.6.x 无新增钥匙串场景；#23 导入替换时清理 SSH 凭据不在本项。分组：需要 Mac 空闲",
    group: "mac-idle",
    needs: { docker: false, desktop: true },
    prerequisites: [...DESKTOP_PRE, "操作者知道测试钥匙串的合成口令（不交给脚本）"],
    touches: {
      windows: ["DBDock 主窗口", "系统钥匙串授权弹窗（SecurityAgent）", "系统保存面板"],
      focus: ["钥匙串弹窗获得焦点，由操作者点击"],
      keychain: [
        "<work>/bin/keychain 经 stdin 向声明的测试钥匙串文件写入本轮合成 vault 条目（ACL 只信任该辅助程序，DBDock 访问必弹窗）",
        "同一辅助程序按服务、账户、标签回读比较与删除；口令从不出现在进程参数或日志中",
        "每个弹窗阶段开始前删除并以新随机标签重建同一合成条目，弹窗中的条目名即本阶段挑战词",
        "从不调用 default-keychain -s、list-keychains -s，也不访问登录钥匙串",
      ],
      clipboard: [],
      files: ["<work>/files/（导出目标，拒绝后应为空）", ...DESKTOP_TOUCHES.files],
      network: ["本轮 127.0.0.1 随机端口上的假 PostgreSQL 监听器：按阶段记录连接数与收到的明文口令；每阶段开始前核对静默基线，允许阶段的错误信息含新随机词"],
      processes: [...DESKTOP_TOUCHES.processes, "<work>/bin/keychain"],
      accessibility: [],
      permissions: [],
    },
    steps: [
      workDir("tmp", "tmp", "App 与编译器 TMPDIR"),
      workDir("files", "files", "导出目标"),
      helpers(["windows", "keychain"]),
      {
        id: "listener",
        phase: "setup",
        kind: "auto",
        title: "启动回环假 PostgreSQL 监听器",
        action: { type: "pg-listener" },
        input: "net.createServer 绑定 127.0.0.1:0；应答 SSLRequest 'N'，请求明文口令后返回含本轮随机词的错误并断开",
        expected: "获得随机端口，连接计数为 0",
        verify: "监听地址为 127.0.0.1",
        cleanup: "结束时关闭监听器",
      },
      {
        id: "keychain-seed",
        phase: "setup",
        kind: "auto",
        title: "向声明的测试钥匙串写入合成 vault 条目",
        action: { type: "keychain-seed", vault: "n3", trustApp: false },
        input: `<work>/bin/keychain add <testKeychain> ${KEYRING_SERVICE} ${VAULT_ACCOUNT} "DBDock native <runId>"（vault 经 stdin）`,
        expected: "条目只存在于测试钥匙串文件；vault 中仅有本轮合成连接的合成口令",
        verify: "辅助程序 verify 回读一致",
        cleanup: "辅助程序按服务、账户、标签删除并回读",
      },
      ...desktopSetup(["pg-listener"]),
      {
        id: "deny",
        phase: "test",
        kind: "manual",
        title: "拒绝钥匙串访问后不继续连接",
        action: {
          type: "manual",
          phases: [{
            listener: true,
            before: [{ type: "keychain-relabel" }],
            instructions: ["在 Home 双击合成连接（名称以 Native N3 开头）。", "钥匙串弹窗出现后，记下弹窗中条目名称末尾的词，点击“拒绝”（Deny）。", "等界面显示结果后回到终端。"],
            token: DIALOG_TOKEN,
            questions: [{ q: "拒绝后界面显示", options: N3_OUTCOMES, expect: 1 }],
            checks: [{ type: "listener", accepts: 0 }],
          }],
        },
        input: "重建条目（新标签）→ 双击连接 → 钥匙串弹窗 → 拒绝",
        expected: "弹窗显示本阶段新标签；本阶段前后监听器均无连接（开始前 5 秒静默基线、结束后 5 秒稳定窗口）；界面显示凭据错误",
        verify: "本阶段挑战词完全一致；静默基线与阶段增量为 0；严格枚举；任一证据缺失即不通过",
        cleanup: "条目随本轮删除并回读",
      },
      {
        id: "cancel",
        phase: "test",
        kind: "manual",
        title: "取消钥匙串弹窗后不继续连接",
        action: {
          type: "manual",
          phases: [{
            listener: true,
            before: [{ type: "keychain-relabel" }],
            instructions: ["再次双击合成连接。", "钥匙串弹窗出现后，记下弹窗中条目名称末尾的词，然后按 Esc（或取消）。", "等界面显示结果后回到终端。"],
            token: DIALOG_TOKEN,
            questions: [{ q: "取消后界面显示", options: N3_OUTCOMES, expect: 1 }],
            checks: [{ type: "listener", accepts: 0 }],
          }],
        },
        input: "重建条目（新标签）→ 双击连接 → Esc",
        expected: "弹窗显示本阶段新标签；本阶段监听器新增连接 0；界面显示凭据错误",
        verify: "本阶段挑战词；静默基线与阶段增量；严格枚举",
        cleanup: "条目随本轮删除并回读",
      },
      {
        id: "allow-once",
        phase: "test",
        kind: "manual",
        title: "单次允许后使用测试钥匙串中的合成口令",
        action: {
          type: "manual",
          phases: [{
            listener: true,
            before: [{ type: "keychain-relabel" }],
            instructions: [
              "再次双击合成连接。",
              "在钥匙串弹窗中记下条目名称末尾的词，输入测试钥匙串口令，点击“允许”（Allow），不要选“始终允许”。",
              "等待界面显示连接失败（假服务器会拒绝），记下错误信息末尾的词。",
            ],
            tokens: [DIALOG_TOKEN, { q: "错误信息末尾的词", accept: "challenge" }],
            checks: [{ type: "listener", accepts: ">=1", password: true }],
          }],
        },
        input: "重建条目（新标签）→ 双击连接 → 允许",
        expected: "弹窗显示本阶段新标签；本阶段监听器收到连接，收到的每个明文口令都等于本轮合成口令；界面显示本阶段新换的随机词",
        verify: "挑战词与随机词分别完全一致；阶段增量 ≥1 且口令逐一比对（口令不写入日志）",
        cleanup: "条目随本轮删除并回读",
      },
      {
        id: "export-deny",
        phase: "test",
        kind: "manual",
        title: "导出含凭据时拒绝钥匙串不产生文件",
        action: {
          type: "manual",
          phases: [{
            listener: true,
            before: [{ type: "keychain-relabel" }],
            instructions: [
              "菜单 File › Export…（⌘⇧E），勾选包含凭据（加密自动开启），输入两次任意合成口令。",
              "选择导出，在保存面板按 ⌘⇧G 进入下面的目录，文件名 export.json，保存。",
              "钥匙串弹窗出现后，记下条目名称末尾的词，点击“拒绝”，等界面显示结果。",
            ],
            show: "files-dir",
            token: DIALOG_TOKEN,
            questions: [{ q: "拒绝后界面显示", options: ["导出失败或凭据读取失败", "导出成功", "没有提示", "其它"], expect: 1 }],
            checks: [{ type: "files", names: [] }, { type: "listener", accepts: 0 }],
          }],
        },
        input: "重建条目（新标签）→ 导出含凭据 → 保存面板 → 钥匙串拒绝",
        expected: "导出确实走到钥匙串授权（弹窗显示本阶段新标签）；<work>/files 为空，无临时文件；界面显示失败；无连接",
        verify: "本阶段挑战词；目录列表为空；严格枚举；阶段连接增量 0",
        cleanup: CLEAN_WORK,
      },
      QUIT,
      {
        id: "export-absent",
        phase: "verify",
        kind: "auto",
        title: "退出后导出目录仍为空",
        action: { type: "dir-empty", name: "files" },
        input: "App 退出后列出 <work>/files",
        expected: "为空（拒绝后没有迟到写入的文件或临时文件）",
        verify: "readdir 结果为空",
        cleanup: CLEAN_WORK,
      },
      {
        id: "keychain-unchanged",
        phase: "verify",
        kind: "auto",
        title: "测试钥匙串条目未被拒绝路径改写",
        action: { type: "keychain-check", vault: "n3", items: 1 },
        input: "<work>/bin/keychain verify（期望值经 stdin）；security default-keychain -d user；security dump-keychain <testKeychain>（只列属性，计数）",
        expected: "内容与写入的合成 vault 一致；默认钥匙串仍为声明文件；测试钥匙串仍只有 1 个条目",
        verify: "辅助程序返回 match；默认钥匙串回读；条目计数",
        cleanup: "辅助程序删除条目并回读",
      },
    ],
    limitations: [...COMMON_LIMITS, "“始终允许”会改写条目 ACL，本项不覆盖"],
  },
  {
    id: "N4",
    title: "真实协议本地连接（只读）",
    section8:
      "仅限另行批准的隔离测试实例和只读探针，核实驱动、取消与断连。无头模拟不能证明真实连接或服务端效果。只读账户探针；1.6.x 的 MongoDB 与 Redis 写入场景（#21、#35、#37、#39、#40、#42）移至 N4W。分组：无人值守",
    group: "unattended",
    needs: { docker: true, desktop: false },
    prerequisites: DOCKER_PRE,
    touches: {
      windows: [],
      focus: [],
      keychain: [],
      clipboard: [],
      files: ["<work>/home、<work>/tmp（测试进程的 HOME 与 TMPDIR）", "src-tauri/target（编译产物）"],
      network: ["仅 127.0.0.1 上本轮容器的随机端口与测试内回环代理"],
      processes: ["docker CLI（可信路径、固定本机 socket、本轮匿名配置 <run>/docker）", "cargo / 测试二进制"],
      accessibility: [],
      permissions: [],
    },
    steps: [
      workDir("home", "home", "测试进程 HOME，保持为空"),
      workDir("tmp", "tmp", "测试进程 TMPDIR"),
      BUILD,
      container("pg", "pg", "启动 PostgreSQL 临时容器", "pg_isready 通过"),
      container("mysql", "mysql", "启动 MySQL 临时容器（库 dbdock_test）", "经 TCP 执行 SELECT 1 成功"),
      {
        id: "pg-readonly",
        phase: "setup",
        kind: "auto",
        title: "创建 PostgreSQL 只读账户",
        action: { type: "pg-readonly" },
        input: "docker exec -i <pg> psql -v ON_ERROR_STOP=1（SQL 经 stdin）：CREATE ROLE native_ro LOGIN …；ALTER ROLE native_ro SET default_transaction_read_only = on；撤销 PUBLIC 的 public 模式 CREATE 与库 TEMP",
        expected: "角色无超级用户、建库、建角色、复制、绕过 RLS 权限，无建表与临时表权限",
        verify: "管理员查询 pg_roles 与 has_*_privilege 全部为否（只做权限自省，不尝试写入）",
        cleanup: CLEAN_CONTAINERS,
      },
      {
        id: "my-readonly",
        phase: "setup",
        kind: "auto",
        title: "创建 MySQL 只读账户",
        action: { type: "my-readonly" },
        input: "docker exec -i <mysql> mysql -uroot（SQL 经 stdin）：CREATE USER 'native_ro'@'%' …；GRANT SELECT ON dbdock_test.*",
        expected: "授权只有 USAGE 与 dbdock_test.* 的 SELECT",
        verify: "SHOW GRANTS 逐行核对",
        cleanup: CLEAN_CONTAINERS,
      },
      cargo("sql-probe", "it::native_sql_probe", ["db-ro"],
        "PostgreSQL/MySQL 只读探针、取消与断连", "以只读账户连接；PG 会话 transaction_read_only=on，MySQL 授权仅 SELECT；30 秒 SLEEP 在 15 秒内被取消且会话仍可用；切断回环代理后报错而非挂起；恢复后可重连"),
      cargo("pg-reconnect", "sessions::connection_cancel_tests::postgres_reconnect_recovers_a_broken_link_under_the_same_session_id", ["pg-ro-url"],
        "PostgreSQL 断链后同一会话重连（只读账户）", "旧链路不可用，重连失败保留旧会话，成功后替换"),
      cargo("pg-browser-timeout", "sql::tests::postgres_browser_is_independent_and_recovers_after_timeout", ["pg-ro-url"],
        "PostgreSQL 浏览连接超时恢复（只读账户）", "浏览连接与编辑连接独立，超时后恢复"),
      {
        id: "home-untouched",
        phase: "verify",
        kind: "auto",
        title: "测试 HOME 未被写入",
        action: { type: "dir-empty", name: "home" },
        input: "列出 <work>/home",
        expected: "为空（无 .ssh、无应用数据）",
        verify: "readdir 结果为空",
        cleanup: CLEAN_WORK,
      },
    ],
    limitations: [
      ...COMMON_LIMITS,
      "MongoDB 与 Redis 驱动只在 N4W 的合成写入场景中覆盖，本项不连接",
      "MySQL 断连恢复仅验证报错与新会话；同会话自动重连只在 PostgreSQL 上有现成用例",
    ],
  },
  {
    id: "N4W",
    title: "真实协议合成写入",
    section8:
      "仅在本轮新建的合成容器内验证写入路径，须单独授权并确认 synthetic-write-target，不得借 N4 授权扩大。1.6.0：MongoDB $ 前缀字段读写（#21）；1.6.1：Redis 编辑 CRLF、TTL、冲突与 PERSIST（#35、#37、#39、#40）及偏斜列表（#42），String/Hash/Set/ZSet/List 五型经产品后端编辑路径的值与 TTL 编辑、新建、删除后重建与生产确认（N4W 无桌面，编辑弹窗、草稿、确认框与 Recreate 按钮无真实 UI 写入见证，需另立项授权）；EXPLAIN 与 ANALYZE 区分。分组：无人值守（单独授权）",
    group: "unattended",
    needs: { docker: true, desktop: false },
    prerequisites: [...DOCKER_PRE, "授权 acknowledgements 含 synthetic-write-target"],
    touches: {
      windows: [],
      focus: [],
      keychain: [],
      clipboard: [],
      files: ["<work>/home、<work>/tmp", "src-tauri/target"],
      network: ["仅 127.0.0.1 上本轮容器的随机端口"],
      processes: ["docker CLI（可信路径、固定本机 socket、本轮匿名配置 <run>/docker）", "cargo / 测试二进制"],
      accessibility: [],
      permissions: [],
    },
    steps: [
      workDir("home", "home", "测试进程 HOME，保持为空"),
      workDir("tmp", "tmp", "测试进程 TMPDIR"),
      BUILD,
      container("pg", "pg", "启动 PostgreSQL 临时容器", "pg_isready 通过"),
      container("mysql", "mysql", "启动 MySQL 临时容器（库 dbdock_test）", "经 TCP 执行 SELECT 1 成功"),
      container("mongo", "mongo", "启动 MongoDB 临时容器（无认证，仅回环）", "mongosh ping 返回 1"),
      container("redis", "redis", "启动 Redis 临时容器（list-max-listpack-size 1）", "redis-cli PING 返回 PONG"),
      cargo("pg-plan", "sql_plan::tests::postgres_plan_modes_keep_estimation_and_execution_distinct", ["pg-url"],
        "PostgreSQL EXPLAIN 与 ANALYZE 区分", "估算不执行，ANALYZE 才执行"),
      cargo("my-plan", "sql_plan::tests::mysql_plan_modes_keep_estimation_and_execution_distinct", ["my-url"],
        "MySQL EXPLAIN 与 ANALYZE 区分", "估算不执行，ANALYZE 才执行"),
      cargo("mongo-driver", "it::mongo", ["mongo-port"], "MongoDB 驱动读写与 $ 前缀字段", "随机库中插入、替换、Shell 读取均无损，结束时删除该库"),
      cargo("redis-edit", "it::native_redis_edit", [],
        "Redis 编辑：CRLF 保真、TTL 保留、并发冲突与 PERSIST", "编辑后 TTL 仍在；过期 token 返回 Conflict 且保留远端值；PERSIST 后 PTTL=-1；删除测试键"),
      {
        ...cargo("redis-types", "it::native_redis_types", [],
          "Redis 五型编辑、新建、删除后重建与生产确认（产品后端编辑路径）",
          "update 请求由 api.redisUpdate 的 IPC JSON 完整反序列化；create 只有 value 按 api.redisCreateKey 的形状经 serde，db、key、keyId、ttlMs 与确认值等顶层参数直接构造。经 redis_create_key / redis_update / redis_delete / redis_write_intent 背后的同一函数在本轮 Redis 中写本轮随机前缀键：String 含 CRLF 的值编辑保留绝对过期时间，TTL 设置与移除不改值；Hash 字段、Set 成员、ZSet 成员与分数、List 元素的整体替换后完整值与期望逐项相等（含未改动元素与 CRLF），类型与 PEXPIRETIME 不变；并发改动返回 Conflict 且保留远端值；删除后保存返回 NotFound 且不重建，Recreate 写回草稿且不恢复 TTL，再次新建返回 AlreadyExists；同一回环容器上 env 标记为 production 的合成会话（仅启用产品确认逻辑，不读生产配置、不改连接目标）：create 与 update 缺确认、确认的操作、键名或 db 不符时均返回 ConfirmationRequired 且键仍不存在或值与过期不变，正确的一次性确认写入成功，已用确认再用被拒且不写入；无关键值与过期时间不变"),
        cleanup: "正常结束时测试显式 DEL 全部本轮前缀键并逐个回读为 none；失败或中断时不逐键清理，随本轮 Redis 容器删除回收（容器删除由账本回读核验）",
      },
      cargo("redis-skewed", "it::redis_edit_skewed_list_real_server", ["redis-addr"],
        "Redis 偏斜列表编辑", "900 项列表可编辑，PEXPIRETIME 不变，结束时删除测试键"),
      {
        id: "home-untouched",
        phase: "verify",
        kind: "auto",
        title: "测试 HOME 未被写入",
        action: { type: "dir-empty", name: "home" },
        input: "列出 <work>/home",
        expected: "为空",
        verify: "readdir 结果为空",
        cleanup: CLEAN_WORK,
      },
    ],
    limitations: [
      ...COMMON_LIMITS,
      "it::redis_edit_b1/b3/b4 需要 PATH 中的 redis-server，不在容器方案内，未纳入；其中五型编辑、新建与删除后重建、生产确认的主路径由 it::native_redis_types 在本轮容器中覆盖",
      "N4W 无桌面：Redis 五型只验证后端编辑函数（update 完整反序列化 IPC JSON，create 仅 value 经 serde）与底层实库回读，未经 Tauri 命令外壳与 WebView；编辑弹窗、草稿、确认框与 Recreate 按钮的真实 UI 写入未见证，需另立项并单独授权",
      "ACL 拒绝、二进制键与超限值只在需要 redis-server 的 b1/b3/b4 用例中覆盖",
    ],
  },
  {
    id: "N5",
    title: "VoiceOver",
    section8:
      "实机听读标签、选中态、弹窗顺序、错误与动态播报，核对焦点返回。DOM 断言不能证明系统朗读。1.6.0：网格多选数量播报（#22）；1.6.1：Redis TTL 弹窗朗读与焦点返回（#35）。分组：需要 Mac 空闲（另需 Docker）",
    group: "mac-idle",
    needs: { docker: true, desktop: true },
    prerequisites: [
      ...DESKTOP_PRE,
      ...DOCKER_PRE,
      "操作者自行用 ⌘F5 开关 VoiceOver；脚本不修改 VoiceOver 设置",
      "可选：机主在测试账户的 VoiceOver 实用工具中允许 AppleScript 控制，并在授权中设 scope.voiceOverCapture=true；脚本只在 DBDock 位于前台时读取最后一句朗读做关键字比对，只保留摘要用于判断是否为新句，不保存原文",
      "任一步失败或中断时，回收前脚本仍会提示操作者关闭 VoiceOver 并复核；仍在运行则记为未回收",
    ],
    touches: {
      windows: ["DBDock 主窗口", "VoiceOver 字幕面板"],
      focus: ["VoiceOver 光标与键盘焦点由操作者移动"],
      keychain: [
        "<work>/bin/keychain 向测试钥匙串预置不含任何口令的合成 vault（ACL 信任该 App 与辅助程序），避免 App 回退读取旧版条目或新建 vault",
        "打开 Redis 连接时 App 读取该条目；结束时辅助程序删除并回读",
      ],
      clipboard: [],
      files: ["<work>/data/native.sqlite", ...DESKTOP_TOUCHES.files],
      network: ["127.0.0.1 上本轮 Redis 容器的随机端口", "本轮 127.0.0.1 随机端口上的立即断开监听器（合成连接错误）"],
      processes: [...DESKTOP_TOUCHES.processes, "docker CLI（可信路径、固定本机 socket、本轮匿名配置 <run>/docker）", "<work>/bin/keychain", "可选 osascript 读取 VoiceOver 最后一句"],
      accessibility: ["VoiceOver（操作者开启与关闭；结束时仍在运行判失败）"],
      permissions: ["scope.voiceOverCapture=true 时，首次 osascript 控制 VoiceOver 会触发自动化（TCC）授权弹窗，由操作者决定；拒绝则该项仅人工见证"],
    },
    steps: [
      workDir("tmp", "tmp", "App 与编译器 TMPDIR"),
      helpers(["windows", "keychain"]),
      SQLITE,
      container("redis", "redis", "启动 Redis 临时容器", "redis-cli PING 返回 PONG"),
      {
        id: "redis-seed",
        phase: "setup",
        kind: "auto",
        title: "写入合成 Redis 键",
        action: { type: "redis-seed" },
        input: "redis-cli SET native:vo:<随机词> \"synthetic value <另一随机词>\" PX 3600000",
        expected: "键存在且有绝对过期时间",
        verify: "记录 GET 与 PEXPIRETIME 作为基线，供 TTL 弹窗前后比对",
        cleanup: CLEAN_CONTAINERS,
      },
      {
        id: "down-listener",
        phase: "setup",
        kind: "auto",
        title: "启动立即断开的回环监听器",
        action: { type: "closing-listener" },
        input: "net.createServer 绑定 127.0.0.1:0，接受后立即断开",
        expected: "获得随机端口",
        verify: "监听地址为 127.0.0.1",
        cleanup: "结束时关闭监听器",
      },
      {
        id: "keychain-seed",
        phase: "setup",
        kind: "auto",
        title: "预置不含口令的合成 vault",
        action: { type: "keychain-seed", vault: "n5", trustApp: true },
        input: `<work>/bin/keychain add <testKeychain> ${KEYRING_SERVICE} ${VAULT_ACCOUNT} "DBDock native <runId>" <app>（vault 经 stdin，各连接 password 为 null）`,
        expected: "条目只在测试钥匙串；App 读取时无弹窗、不迁移、不改写",
        verify: "辅助程序 verify 回读一致",
        cleanup: "辅助程序删除并回读",
      },
      ...desktopSetup(["sqlite", "redis", "down"]),
      {
        id: "vo-on",
        phase: "test",
        kind: "manual",
        title: "开启 VoiceOver",
        action: {
          type: "manual",
          before: [{ type: "register-voiceover" }],
          phases: [{ instructions: ["切到 DBDock 主窗口，按 ⌘F5 开启 VoiceOver，然后回到终端。"], checks: [{ type: "voiceover-state", running: true }] }],
        },
        input: "⌘F5（操作者）",
        expected: "当前用户的 VoiceOver 进程运行",
        verify: "pgrep -U <uid> -x VoiceOver 退出码 0（出错判失败）",
        cleanup: "由 vo-off 关闭；结束时仍在运行则记为失败",
      },
      {
        id: "vo-home-label",
        phase: "test",
        kind: "manual",
        title: "连接选择控件的朗读名与选中态",
        action: {
          type: "manual",
          phases: [{
            instructions: [TIMED, "用 VO 方向键移到 Native SQLite 连接卡片的选择控件。", "按 VO-空格 选中，听朗读。"],
            sample: sample({ type: "frontmost" }, { type: "voiceover", tokens: ["word:sqlite"] }),
            token: { q: "朗读的连接名末尾的词", accept: "word:sqlite" },
            questions: [{ q: "VO-空格后是否读出了选中状态（selected / 已选择）", options: ["读出了选中状态", "没有读出", "不确定"], expect: 1 }],
          }],
        },
        input: "VO 导航 + VO-空格",
        expected: "朗读包含连接名（含本轮随机词）和选中状态",
        verify: "随机词完全一致；严格枚举；已授权时采样朗读含随机词",
        cleanup: "无新增资源",
      },
      {
        id: "vo-grid-selection",
        phase: "test",
        kind: "manual",
        title: "网格多选的选中数量播报",
        action: {
          type: "manual",
          phases: [{
            instructions: [TIMED, "打开 Native SQLite 的 native_items 数据页，点击 id=1 的行号，按住 Shift 点击 id=3 的行号。", "听 VoiceOver 对选区的播报。"],
            sample: sample({ type: "frontmost" }, { type: "voiceover", tokens: ["3"] }),
            questions: [{ q: "选区播报中的数量", options: ["1", "2", "3", "没有播报数量", "其它"], expect: 3 }],
          }],
        },
        input: "Shift 扩展为 3 行",
        expected: "播报包含选中数量 3",
        verify: "严格枚举；已授权时采样朗读含 3",
        cleanup: "无新增资源",
      },
      {
        id: "vo-dialog-order",
        phase: "test",
        kind: "manual",
        title: "危险确认弹窗的朗读顺序与焦点返回",
        action: {
          type: "manual",
          phases: [
            {
              instructions: [TIMED, "回到 Home，按 Esc 清除已有选择，再选中 Native Redis 连接卡片，触发删除（不要确认）。", "听弹窗朗读。"],
              sample: sample({ type: "frontmost" }, { type: "voiceover", tokens: ["word:redis"] }),
              token: { q: "弹窗朗读中连接名末尾的词", accept: "word:redis" },
              questions: [{ q: "弹窗打开时焦点所在按钮", options: ["Cancel（取消）", "Delete（删除）", "其它或不确定"], expect: 1 }],
            },
            {
              instructions: [TIMED, "按 Esc 关闭弹窗，听焦点返回后的朗读。"],
              sample: sample({ type: "frontmost" }, { type: "voiceover", tokens: ["word:redis"] }),
              questions: [{ q: "关闭后朗读的是", options: ["触发删除的 Native Redis 卡片或其删除按钮", "窗口标题或其它位置", "没有朗读", "不确定"], expect: 1 }],
              checks: [{ type: "connections-unchanged" }],
            },
          ],
        },
        input: "删除 → Esc",
        expected: "朗读含连接名；默认焦点在取消；关闭后焦点回到触发控件；connections.json 不变",
        verify: "随机词完全一致；严格枚举；connections.json 与写入时一致",
        cleanup: "无新增资源",
      },
      {
        id: "vo-error",
        phase: "test",
        kind: "manual",
        title: "连接错误的自动播报",
        action: {
          type: "manual",
          phases: [{
            listener: "down",
            instructions: [
              TIMED,
              "在 Home 按 Esc 清除所有已选连接（上一步的选择会保留，且有选择时双击不会连接）。",
              "用 VO 移到 Native Down 卡片的 Connect（连接）按钮，按 VO-空格；之后不要移动 VO 光标，听自动播报。",
            ],
            sample: sample({ type: "frontmost" }),
            questions: [{ q: "未移动光标时 VoiceOver 是否自动播报了连接失败", options: ["是，自动播报了错误", "否", "不确定"], expect: 1 }],
            checks: [{ type: "listener", accepts: ">=1" }],
          }],
        },
        input: "Esc 清除选择 → Native Down 的 Connect 按钮（指向立即断开监听器）",
        expected: "App 确实发起连接（监听器增量 ≥1）且错误被自动播报",
        verify: "阶段连接增量；严格枚举",
        cleanup: "无新增资源",
      },
      {
        id: "vo-redis-ttl",
        phase: "test",
        kind: "manual",
        title: "Redis TTL 弹窗的朗读与焦点返回",
        action: {
          type: "manual",
          phases: [
            {
              instructions: ["在 Home 按 Esc 清除选择，点击 Native Redis 卡片的 Connect（连接）按钮，打开下面的键，记下值末尾的词。"],
              show: "redis-key",
              token: { q: "该键的值末尾的词", accept: "word:value" },
              checks: [{ type: "redis-unchanged" }],
            },
            {
              instructions: [TIMED, "打开该键的 TTL 编辑弹窗，听标题朗读。"],
              sample: sample({ type: "frontmost" }, { type: "voiceover", tokens: ["TTL"] }),
              questions: [{ q: "弹窗打开时首先读出", options: ["弹窗标题（TTL 或过期时间）", "主窗口其它内容", "没有朗读", "不确定"], expect: 1 }],
              checks: [{ type: "redis-unchanged" }],
            },
            {
              instructions: [TIMED, "按 Esc 关闭 TTL 弹窗（不要保存），听焦点返回后的朗读。"],
              sample: sample({ type: "frontmost" }, { type: "voiceover", tokens: ["TTL"] }),
              questions: [
                { q: "按 Esc 后", options: ["弹窗关闭，回到键详情", "弹窗仍在", "整个键详情也关闭了", "不确定"], expect: 1 },
                { q: "关闭后焦点回到", options: ["打开 TTL 弹窗的按钮", "键列表", "其它位置", "不确定"], expect: 1 },
              ],
              checks: [{ type: "redis-unchanged" }],
            },
          ],
        },
        input: "Connect → 打开键（见证值）→ TTL 弹窗打开 → Esc",
        expected: "确实打开了本轮合成键（值的随机词一致）；打开先读标题；Esc 只关闭弹窗；关闭后焦点回到触发按钮；三个阶段后 GET 与 PEXPIRETIME 均与写入时一致",
        verify: "随机词完全一致；严格枚举；每阶段 redis-cli GET/PEXPIRETIME 与基线比较；已授权时采样朗读须为新句且含 TTL",
        cleanup: "未保存，Redis 键不变",
      },
      {
        id: "vo-off",
        phase: "test",
        kind: "manual",
        title: "关闭 VoiceOver",
        action: { type: "manual", phases: [{ instructions: ["按 ⌘F5 关闭 VoiceOver，然后回到终端。"], checks: [{ type: "voiceover-state", running: false }] }] },
        input: "⌘F5（操作者）",
        expected: "VoiceOver 进程退出",
        verify: "pgrep -U <uid> -x VoiceOver 明确返回无匹配",
        cleanup: "无",
      },
      QUIT,
    ],
    limitations: [
      ...COMMON_LIMITS,
      "朗读措辞随系统语言变化，只核对随机词、数量和关键字；未授权采集时全部为人工见证",
      "复制成功的动态播报需要写系统剪贴板，本项不覆盖（剪贴板只在 N2 授权）",
    ],
  },
  {
    id: "N6",
    title: "隔离 SSH",
    section8:
      "需授权在隔离测试主机核实主机身份提示、隧道建立、取消、超时与回收。未读取本机 SSH 配置或私钥。1.6.x 无新增 SSH 场景。分组：无人值守（sshd 镜像须单独批准后预构建）",
    group: "unattended",
    needs: { docker: true, desktop: false },
    prerequisites: [
      ...DOCKER_PRE,
      `本机已有 ${IMAGES.sshd}，由机主单独批准后用 scripts/native/fixtures/sshd/Dockerfile 预先构建（脚本不构建）`,
    ],
    touches: {
      windows: [],
      focus: [],
      keychain: [],
      clipboard: [],
      files: ["<work>/ssh/（本轮生成的测试密钥与 known_hosts，结束删除）", "<work>/home（空 HOME）", "src-tauri/target"],
      network: ["127.0.0.1 上 sshd 容器随机端口", "--internal 网络内的 Redis（不发布端口）", "测试内静默回环监听器"],
      processes: ["docker CLI（可信路径、固定本机 socket、本轮匿名配置 <run>/docker）", "ssh-keygen -f <work>/ssh/...（不读 ~/.ssh）", "cargo / 测试二进制（无 SSH_AUTH_SOCK）"],
      accessibility: [],
      permissions: [],
    },
    steps: [
      workDir("home", "home", "测试进程 HOME，无 .ssh"),
      workDir("tmp", "tmp", "测试进程 TMPDIR"),
      BUILD,
      {
        id: "ssh-material",
        phase: "setup",
        kind: "auto",
        title: "生成本轮 SSH 测试材料",
        action: { type: "ssh-keygen" },
        input: "ssh-keygen -q -t ed25519 -N '' -C dbdock-native -f <work>/ssh/id_ed25519；另生成 other_ed25519 仅用于错配 known_hosts",
        expected: "两对密钥只在 <work>/ssh，权限 600",
        verify: "文件存在且权限 600",
        cleanup: CLEAN_WORK,
      },
      {
        id: "network",
        phase: "setup",
        kind: "auto",
        title: "创建本轮内部网络",
        action: { type: "network" },
        input: "docker network create --internal --label dbdock.native.owner=<nonce> dbdock-native-<runId>",
        expected: "网络新建，容器无法访问外网",
        verify: "docker network inspect 标签与 Internal=true",
        cleanup: "按 owner 标签核验后删除并回读",
      },
      container("redis", "redis-private", "在内部网络启动 Redis（别名 native-redis，不发布端口）", "redis-cli PING 返回 PONG"),
      container("sshd", "sshd", "启动 sshd 容器（端口仅 127.0.0.1，随机口令，仅允许转发到 native-redis:6379）", "读到 SSH-2.0 标识"),
      {
        id: "known-hosts",
        phase: "setup",
        kind: "auto",
        title: "固定主机密钥并生成错配与空 known_hosts",
        action: { type: "known-hosts" },
        input: "docker exec <sshd> cat /etc/ssh/ssh_host_ed25519_key.pub → <work>/ssh/known_hosts_pinned；known_hosts_mismatch 用 other_ed25519.pub；known_hosts_empty 为空文件",
        expected: "pinned 与 mismatch 各含一条 [127.0.0.1]:<port> ssh-ed25519 条目且密钥不同，empty 为空",
        verify: "写后逐个回读：普通文件、权限 600、内容逐字节等于写入值",
        cleanup: CLEAN_WORK,
      },
      cargo("tunnel", "it::native_ssh_tunnel", ["ssh", "known-hosts:pinned"],
        "密钥与口令隧道建立、错误口令与隧道回收", "两种认证均经隧道连上 Redis；错误口令报认证失败；丢弃隧道后本地端口 5 秒内关闭"),
      cargo("unpinned-mismatch", "it::native_ssh_rejects_unpinned_host", ["ssh", "known-hosts:mismatch"],
        "主机密钥与固定值不符时拒绝", "先核对 pinned 与 mismatch 文件的内容与权限，再分别断言：mismatch 为 KeyChanged、以目录代替文件为读取错误；两者经生产路径均被拒绝（错误链含 Unknown server key 且不含认证错误），拒绝前后固定 known_hosts 均可握手"),
      cargo("unpinned-empty", "it::native_ssh_rejects_unpinned_host", ["ssh", "known-hosts:empty"],
        "未登记主机时拒绝", "先核对 empty 为 0 字节 600 文件并断言确实无记录（Ok(false)），读取错误另行断言；经生产路径均被拒绝"),
      cargo("timeout-cancel", "it::native_ssh_timeout_and_cancel", ["ssh", "known-hosts:pinned"],
        "握手超时与取消回收", "静默对端 14–30 秒内报超时；取消后套接字 5 秒内关闭"),
      {
        id: "home-untouched",
        phase: "verify",
        kind: "auto",
        title: "测试 HOME 未被写入",
        action: { type: "dir-empty", name: "home" },
        input: "列出 <work>/home",
        expected: "为空（未学习主机密钥、未生成 .ssh）",
        verify: "readdir 结果为空",
        cleanup: CLEAN_WORK,
      },
    ],
    limitations: [
      ...COMMON_LIMITS,
      "只验证后端隧道；App 内的 SSH 表单与错误提示展示属于桌面项，未纳入本项",
      "DBDOCK_IT_KNOWN_HOSTS 仅在测试构建生效，正式构建始终读取用户 known_hosts，本项不覆盖该路径",
    ],
  },
  {
    id: "N7",
    title: "真实导入、导出与传输",
    section8:
      "需授权使用隔离临时文件和合成端点，验证实际写入、加密往返、传输中止和残留清理。不得对用户数据执行操作。1.6.1：PostgreSQL 与 MySQL 筛选全量导出的 0 行与 5001 行完整性、中止不发布半成品、无效筛选拒绝（#36、#38）；SQLite 筛选导出见 N2。分组：无人值守",
    group: "unattended",
    needs: { docker: true, desktop: false },
    prerequisites: DOCKER_PRE,
    touches: {
      windows: [],
      focus: [],
      keychain: [],
      clipboard: [],
      files: ["<work>/transfer（加密连接文件往返）", "<work>/tmp（导出临时目录）", "<work>/home", "src-tauri/target"],
      network: ["仅 127.0.0.1 上本轮 PostgreSQL 与 MySQL 容器"],
      processes: ["docker CLI（可信路径、固定本机 socket、本轮匿名配置 <run>/docker）", "cargo / 测试二进制"],
      accessibility: [],
      permissions: [],
    },
    steps: [
      workDir("home", "home", "测试进程 HOME"),
      workDir("tmp", "tmp", "测试进程 TMPDIR，导出文件只落在此处"),
      workDir("transfer", "transfer", "加密连接文件往返目录"),
      BUILD,
      container("pg", "pg", "启动 PostgreSQL 临时容器", "pg_isready 通过"),
      container("mysql", "mysql", "启动 MySQL 临时容器（库 dbdock_test）", "经 TCP 执行 SELECT 1 成功"),
      cargo("encrypted-file", "transfer::tests::encrypted_export_file_roundtrip_on_disk", [],
        "加密连接文件落盘往返", "文件权限 600、无临时残留、不含合成口令明文；正确口令解密一致，错误或缺失口令拒绝"),
      cargo("pg-filtered", "sql_transfer::tests::postgres_filtered_export_real_server", ["admin-pw"],
        "PostgreSQL 筛选全量导出、中止与拒绝", "0 行与 5001 行的 CSV/JSON 完整；首个进度后中止不改目标、不留残片；无效筛选以 FilterRejected 拒绝；失败时仍删除测试表"),
      cargo("my-filtered", "sql_transfer::tests::mysql_filtered_export_real_server", ["admin-pw"],
        "MySQL 筛选全量导出、中止与拒绝", "同上"),
      cargo("pg-transfer", "sql_transfer::tests::postgres_schema_import_and_export", ["pg-url", "tmpdir"],
        "PostgreSQL 表导入与整表导出", "导入行、失败回滚、导出 JSON 与缺表错误不覆盖旧文件"),
      cargo("my-transfer", "sql_transfer::tests::mysql_schema_import_and_export", ["my-url", "tmpdir"],
        "MySQL 表导入与整表导出", "同上"),
      {
        id: "residue",
        phase: "verify",
        kind: "auto",
        title: "导出与传输无残留",
        action: { type: "residue", dirs: ["tmp", "transfer", "home"] },
        input: "列出 <work>/tmp、<work>/transfer、<work>/home",
        expected: "无 dbdock-transfer-*、*.tmp 或其它文件",
        verify: "readdir 结果为空",
        cleanup: CLEAN_WORK,
      },
    ],
    limitations: [
      ...COMMON_LIMITS,
      "连接文件往返直接调用加密与写盘函数，不经 Store 和钥匙串；钥匙串读取见 N3",
      "系统保存面板写入见 N2；本项不启动 App",
    ],
  },
];

export const ITEM_IDS = ITEMS.map((item) => item.id);

export function getItem(id) {
  return ITEMS.find((item) => item.id === String(id).toUpperCase());
}
