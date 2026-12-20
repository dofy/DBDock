# DBDock changelog

## 1.5.0 (Unreleased)

### Connections and security

- Connection exports exclude passwords and SSH passphrases by default. Including them turns on file encryption. Empty or mismatched passphrases block encrypted export. Turning encryption off clears both fields. Exporting credentials in plain text requires a separate confirmation before the save dialog opens. [#7](https://github.com/dofy/DBDock/pull/7)
- Review hidden selections and production connections before bulk actions. Preview imports before saving and get a warning before discarding connection or SSH edits. [#7](https://github.com/dofy/DBDock/pull/7)

### Workspace and settings

- Light and dark themes share colors and control styles, with automated contrast checks for text, focus rings and selection indicators. [#2](https://github.com/dofy/DBDock/pull/2)
- Editable grids render a window of rows above 250 rows. Row height stays at 28 px, and scrolling and editing avoid unnecessary redraws. [#3](https://github.com/dofy/DBDock/pull/3)
- Navigate session tabs, dialogs and palettes by keyboard. Shortcuts respect the topmost menu or dialog and input method composition. [#5](https://github.com/dofy/DBDock/pull/5)
- Open AI settings directly, retry failed health checks or MCP loading, and pause and resume automatic scrolling in the debug console. Both About views share a fallback if the version is unavailable. [#10](https://github.com/dofy/DBDock/pull/10)

### Documentation

- Documented the UI design, safety decisions and headless regression requirements for 1.5. [#1](https://github.com/dofy/DBDock/pull/1)

### 简体中文

- **连接与安全**　导出连接时默认排除密码和 SSH 私钥口令。勾选包含凭据后默认加密，口令为空或两次输入不一致时无法加密导出。关闭加密会清空两次输入，明文导出凭据须在选择保存位置前单独确认。批量操作前可核对隐藏项和生产连接，导入前可预览，放弃连接或 SSH 草稿前会提示。[#7](https://github.com/dofy/DBDock/pull/7)
- **主题和表格**　亮暗主题共用颜色和控件样式，自动检查文字、焦点环和选中标记的对比度。可编辑表超过 250 行后按可见范围渲染，行高保持 28 px，减少滚动和编辑时的重绘。[#2](https://github.com/dofy/DBDock/pull/2) [#3](https://github.com/dofy/DBDock/pull/3)
- **键盘与辅助窗口**　会话标签、弹窗和面板支持键盘导航，快捷键优先处理顶层菜单、弹窗与输入法组字。可直达 AI 设置、重试失败的健康检查或 MCP 加载、暂停和恢复调试控制台的自动跟随。两个「关于」入口共用版本不可用提示。[#5](https://github.com/dofy/DBDock/pull/5) [#10](https://github.com/dofy/DBDock/pull/10)
- **文档**　记录 1.5 的界面设计、安全边界和无头回归要求。[#1](https://github.com/dofy/DBDock/pull/1)
