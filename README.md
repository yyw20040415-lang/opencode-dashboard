# OpenCode Go 用量控制台

本地网页面板：实时查看多个 OpenCode Go API Key 的**远程额度**与**健康状态**，并能在网页里直接添加 Key。每个 Key 都独立调用 OpenCode 的远程额度接口，因此可以一眼定位正常、额度偏低、窗口限流、无效 Key、订阅权限异常或网络故障的账户。

## 启动 / 停止

| 操作 | 方式 |
|---|---|
| 启动（前台，关窗口即停） | 双击 `start-dashboard.cmd` |
| 启动（后台，立即返回） | 双击 `start-dashboard-background.cmd` |
| 停止 | 双击 `stop-dashboard.cmd`（或关闭前台窗口） |
| 直接运行 | `$env:HOME=$env:USERPROFILE; node server.js` |

打开浏览器访问 http://127.0.0.1:8790 （启动脚本会自动打开）。
只需用完即关：测完双击 `stop-dashboard.cmd` 即可。端口可用 `set PORT=8800` 更改。

## 在网页里添加 Key

点击右上角 **＋ 添加 Key**：

1. **登录并生成 Key** — 点「打开登录 / 生成 Key ↗」跳到 `opencode.ai/auth`，登录你的 Go 订阅账户生成 API Key 并复制。
2. **粘贴 Key 并保存** — 回到弹窗粘贴 Key（可加标签、选角色 primary / overage_fallback），点「保存到账户池」。
3. 保存后 Key 立即写入本机账户文件，面板会立刻发起一次远程健康检查；**若要让 OpenCode 真正用新 Key 做轮换，需要重启一次 OpenCode**（面板会提示）。

**隔离保存**：每个账户是账户文件里独立的一条记录（`apiKey` + `label` + `role` + `addedAt`），一次性原子写入、与插件共用同一把锁；前端/页面永远只显示密钥后 4 位，完整 Key 只在保存那一刻由本机服务写入磁盘。相同 Key 会自动拒绝重复添加。

## 数据来源

| 区块 | 来源 | 说明 |
|---|---|---|
| 账户额度与健康状态 | `GET https://opencode.ai/zen/go/v1/usage`（每个 Key 独立远程查询） | 5 小时 / 本周 / 本月剩余百分比、重置时间、HTTP 状态、延迟、Key 健康分类和故障原因 |

## 文件

- `server.js` — 零依赖 Node 服务（读 Key、远程查额度与健康状态、提供添加 Key 接口）
- `public/` — 前端（`index.html` / `styles.css` / `app.js`）
- `start-dashboard.cmd` / `start-dashboard-background.cmd` / `stop-dashboard.cmd` — 启停
- `*.ps1` — 启停脚本实现

## 前置条件（已在本机配好）

1. 已安装 `oc-go-multi-auth` 插件并已在 `opencode.jsonc` / `tui.json` 注册。
2. 账户文件位于 `%USERPROFILE%\.config\opencode\opencode-go-accounts.json`。
   > 插件用 `HOME` 定位该文件；Windows 默认无 `HOME`，会误写到 `C:\root\...`。本机已设置 `HOME=%USERPROFILE%`，各启动脚本也会兜底设置，确保插件 / CLI / 面板读写同一文件。
3. 需要 Node.js ≥ 22；本机为 Node 26。

## 接口

- `GET  /api/health` 运行状态与路径
- `GET  /api/usage` 或 `GET /api/monitor` 各 Key 的远程额度、健康状态、延迟与聚合
- `GET  /api/accounts` 账户列表（密钥仅后 4 位）
- `POST /api/accounts` 添加账户 `{ apiKey, label?, role? }`（仅接受同源请求，防跨站写入）

## 隐私与安全

- 服务仅监听 `127.0.0.1`，不对外暴露；接口不带 CORS 通配，且写接口校验同源，其他网站无法读取或写入本地面板。
- API Key 只在本机由本服务直接发往 `opencode.ai` 查询额度，只落盘到本机账户文件（权限 0600），前端仅显示后 4 位。
- 面板不读取 OpenCode 本机数据库；每次刷新都由本机服务直接向 OpenCode 远程额度接口查询各 Key。
