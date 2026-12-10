# OpenCode Go 用量控制台

本地网页面板：手动刷新查看多个 OpenCode Go API Key 的**远程额度**与**健康状态**，并能在网页里直接添加 Key、给每个账户改一个看得懂的名字。同一页面还支持 **Command Code（commandcode.ai）** 账户的 5 小时 / 周滚动窗口与月度信用余额查询。还可以把额度恢复到 new-api：手动刷新时，已绑定的渠道在三个窗口都恢复后会弹窗确认，确认后才启用；不会自动禁用渠道。每次手动刷新时，启用的 Key 独立调用 OpenCode 的远程额度接口，停用的 Key 不发请求；因此可以一眼定位正常、额度偏低、窗口限流、无效 Key、订阅权限异常或网络故障的账户。界面为浅色简洁风格，账户卡片按屏幕宽度自动铺满（1080p 下一行 6 个）。

## 启动 / 停止

| 操作 | 方式 |
|---|---|
| 启动（前台，关窗口即停） | 双击 `start-dashboard.cmd` |
| 启动（后台，立即返回） | 双击 `start-dashboard-background.cmd` |
| 停止 | 双击 `stop-dashboard.cmd`（或关闭前台窗口） |
| 直接运行 | `$env:HOME=$env:USERPROFILE; node server.js` |

打开浏览器访问 http://127.0.0.1:8790 （启动脚本会自动打开）。
只需用完即关：测完双击 `stop-dashboard.cmd` 即可。端口可用 `set PORT=8800` 更改。

## 部署到 Ubuntu 服务器

面板常驻 Linux 服务器，**以普通用户身份**跑成 systemd 用户服务（无 root），nginx 反代加 Basic Auth。
**推荐用 GitHub Actions 部署**：推送即发布，首次安装也由 CI 完成，全程不需要 sudo。

```bash
# CI 里执行的入口；想手工装就自己跑这一条
git push origin main        # → Actions 自动安装/更新
bash deploy/deploy.sh --local .        # 手工安装或更新
sudo loginctl enable-linger $(id -un)  # 仅此一步需要 root：开机自启
```

服务器上只需要人工做三件事（都一次性）：放 CI 公钥、装 Node ≥ 22、开 linger。

完整步骤见 [`deploy/CI-CD.md`](deploy/CI-CD.md)（CI 部署）和 [`deploy/DEPLOY.md`](deploy/DEPLOY.md)（手工部署、数据目录、排错表）。
用域名访问时，`server.js` 的同源校验默认只放行 `127.0.0.1` / `localhost`，必须通过
`DASHBOARD_ALLOWED_ORIGINS`（逗号分隔的主机名，不含协议和端口）放行，否则「添加 Key」「保存设置」会返回 403。
面板自身没有登录，公网暴露务必套 nginx Basic Auth 或走 SSH 隧道。

## 在网页里添加 Key

点击右上角 **＋ 添加 Key**：

1. **登录并生成 Key** — 点「打开登录 / 生成 Key ↗」跳到 `opencode.ai/auth`，登录你的 Go 订阅账户生成 API Key 并复制。
2. **粘贴 Key 并保存** — 回到弹窗粘贴 Key（可加标签、选角色 primary / overage_fallback），点「保存到账户池」。
3. 保存后 Key 立即写入本机账户文件，但不会自动请求接口；点顶部「刷新」才会查询远程额度。**若要让 OpenCode 真正用新 Key 做轮换，需要重启一次 OpenCode**（面板会提示）。

**隔离保存**：每个账户是账户文件里独立的一条记录（`apiKey` + `label` + `role` + `addedAt`），一次性原子写入、与插件共用同一把锁；前端/页面永远只显示密钥后 4 位，完整 Key 只在保存那一刻由本机服务写入磁盘。相同 Key 会自动拒绝重复添加。弹窗底部的「已保存账户」每行右侧都有「删除」，可随时移除不再使用的 Key。

## 重命名账户

鼠标移到账户卡片上，账户名右侧会出现「重命名」提示；点击名称即可原地改名：

- 回车或点击别处保存，Esc 取消。
- 名称长度为 1–60 字，改完立即写入账户文件的 `label` 字段并同步到卡片与健康表格。
- 清空名称并保存会恢复默认的 `Account N`，不会删除账户、Key 或影响轮换顺序。

## 删除账户

打开 **＋ 添加 Key**，在「已保存账户」列表里点目标行右侧的「删除」，确认后该 Key 会从账户文件移除；也可以在「设置 → 账户 ↔ 渠道绑定」里点对应账户行的「删除」，效果相同。

- 删除前会二次确认，并校验账户顺序（列表过期时会提示刷新重试），避免删错账户。
- 剩余账户按新顺序重新编号，`rotationIndex` 会同步调整，不会跳号或越界。
- 若该账户已绑定 new-api 渠道，绑定会一并解除，避免留下孤立绑定；渠道当前状态不变（已禁用的渠道需要手动启用）。
- 删除不可撤销，但可以重新添加同一个 Key。若要让 OpenCode 停止使用被删的 Key 参与轮换，删除后重启一次 OpenCode。

## 渠道恢复（恢复后启用 new-api 渠道）

在控制台右上角 **设置** 里完成，不需要改 new-api：

1. 填写 new-api 的 **HTTPS 地址**（支持 nginx 反代和子路径）。
2. 粘贴一个管理员 PAT（在 new-api 面板创建，勾选 **读取渠道 + 运维渠道**），点「保存并测试」。
3. 在「账户 ↔ 渠道绑定」里给每个 Key 选一个渠道；也可以点「按 Key 自动匹配」（会把完整 Key 作为查询参数发给 new-api，可能被 nginx 访问日志记录，确认后再用）。绑定错乱或想重新开始时，点「一键解绑」可清空全部绑定；解绑只影响自动恢复，不会改变渠道当前状态。
4. 先保持 **演练模式**，在「最近动作」里确认判断正确，再关闭演练、打开「启用恢复」。

### 规则

| 项目 | 规则 |
|---|---|
| 恢复 | 三个窗口剩余都 > 2% 时列出候选，弹窗确认后才启用；不再等待连续轮数或冷却 |
| 启用 | 只启用已绑定且当前处于禁用状态的渠道，并且必须由你确认 |
| 不禁用 | 额度耗尽、429、网络错误都不会自动禁用渠道 |
| 手动禁用 | 卡片上的「禁用」会保持禁用、不参与自动恢复；点「启用」解除 |
| 检查方式 | 手动：顶部「刷新」会顺带检查一次（启用前弹窗确认），也可点「立即检查恢复」（同样先确认）；页面和后台都不会定时请求接口 |
| 绑定 | 一 Key 一渠道；绑定表即白名单；用 `sha256(apiKey)` 前 16 位做指纹 |
| 地址变更 | 更换 new-api 地址会清空绑定，需要重新绑定 |

- 渠道是否禁用可以在 new-api 面板或卡片上手动决定；卡片上手动禁用的渠道不会被自动恢复，new-api 面板手动禁用的渠道目前仍会出现在恢复候选里，需要你确认。
- 只操作绑定表里的渠道；未绑定的账户/渠道完全不碰。
- 每次启用会在 new-api 审计里显示为 `manual operation`，控制台自己的 `newapi-guard.log` 记录真实原因。
- PAT 只保存在本机服务端（`%USERPROFILE%\.config\opencode\newapi-guard.json`，0600），页面只显示掩码；控制台仍只监听 127.0.0.1。自签/内网 CA 可通过 `NEWAPI_CA_FILE` 指定 PEM。
- 状态文件丢失时不会自动恢复任何渠道（fail closed），手动检查仍会给出候选并要求确认。

## Command Code 额度

在「＋ 添加 Key」弹窗顶部把提供方切到 **Command Code**，粘贴在 commandcode.ai 生成的 API Key 即可。Key 保存在独立文件
`%USERPROFILE%\.config\opencode\commandcode-accounts.json`，与 OpenCode 的账户池互不影响；页面只显示后 4 位。

- 卡片：5 小时窗口、周窗口各一根「剩余比例」进度条（`windowLimits.fiveHour` / `.weekly` 的 `used` / `cap`），大数字是剩余百分比，
  下面小字是已用比例（与官方页面同口径：官方显示 63%，小字就是 63%）；悬浮提示里另有"已用 x / y 点"。
- 月度一行以「点」显示信用余额（`monthlyCredits + purchasedCredits + freeCredits`），下方小字为已用比例；进度条按剩余比例填充。
- **单位换算**：接口的 `used` / `cap` / `monthlyCredits` 是"点"，不是美元。GOAT 的 5 小时 14 点 / 每周 35 点 / 每月 70 点，
  正好对应套餐页的 $20 / $50 / $100 用量（1 点 ≈ $1.43）；换到 $70 档模型（Qwen 3.8 27B、Tencent Hy3）时 70 点 = $70。
  所以面板只显示"点"，不和套餐页的美元混用；官方用量页的 18% 也是按 12.9 点 / 70 点算出来的。
- 月度额度池不写死：用 `GET /alpha/usage/summary` 的「本期已花」加上 `credits.monthlyCredits`「剩余」反推
  （例如已花 12.9 点 + 剩余 57.0 点 ≈ 70 点）。只有 summary 拿不到时才退回套餐表并标注"按套餐名估算"。
- 套餐与账期来自 `/alpha/billing/subscriptions`。GOAT 套餐页的"$100 适用于 DeepSeek V4.1 Flash"是**用量价值**，
  和接口的"点"不是同一单位，不要直接拿数字对比。
- 团队账号如果订阅接口没返回 `planId`，会自动用 `/alpha/whoami` 取 `orgId` 再查一次订阅。
- 与 OpenCode 区块一致：只有点顶部「刷新」或单卡 ↻ 才请求远程；整轮刷新用 SSE 逐个返回结果，停用的 Key 不发请求。
- 健康状态：某个窗口 `exceeded` → 窗口限流（`windowLimits.limited` 在额度正常时也是 `true`，不能作为"已被拦截"的依据）；月度余额为 0 →
  额度耗尽；最低窗口剩余 < 10% → 额度临界，< 20% → 额度偏低。
- 这几个 `/alpha` 端点是 Command Code 官方 CLI 自用的内部只读接口，没有公开文档、字段可能变化；解析层按「缺字段即降级」处理，
  单个窗口缺失不会影响其它窗口。

> Go 套餐本身不含 Provider API 访问权，但额度查询只取决于 Key 是否有效；Key 无效时卡片会显示 401 并给出说明。

## 数据来源

| 区块 | 来源 | 说明 |
|---|---|---|
| 账户额度与健康状态 | `GET https://opencode.ai/zen/go/v1/usage`（每个 Key 独立远程查询） | 5 小时 / 本周 / 本月剩余百分比、重置时间、HTTP 状态、延迟、Key 健康分类和故障原因 |
| Command Code 额度 | `GET https://api.commandcode.ai/alpha/billing/credits` + `/alpha/billing/subscriptions` + `/alpha/usage/summary`（必要时 `/alpha/whoami`） | 5 小时 / 周滚动窗口、月度信用余额、本期已花、套餐与账期 |

## 刷新方式

**手动模式**：页面打开时只读取服务端上一次快照，不会自动刷新，也不会在后台定时巡检；只有点击顶部「刷新」、单卡右上角 ↻，或设置里的「立即检查恢复」才会请求接口。

- 顶部「刷新」：强制实时查询所有启用的 Key；已停用的 Key 由服务端直接跳过，不发请求。控制台使用 SSE（`/api/monitor/stream?fresh=1`）逐个返回账户结果，每个账户一完成就立即更新对应卡片和表格行；整轮完成后会顺带做一轮恢复检查：先列出额度已恢复的绑定渠道，弹窗确认后才启用。Command Code 区块同样在点「刷新」时并行刷新（`/api/cc/monitor/stream?fresh=1`）。
- 单卡 ↻：只实时查询该账户，更新后写回共享快照；停用账户不显示该按钮。
- 账户状态：卡片上的「账户启用 / 账户停用」按钮可直接切换；停用后不再请求该 Key，也不参与渠道恢复。
- 设置里的「立即检查恢复」：按当前额度快照列出已恢复的渠道，确认后启用；不会禁用任何渠道。
- 更新面板代码后需要重启一次服务端：新页面会检查服务端是否支持「先判断、确认后启用」，不支持时跳过恢复检查并提示重启，避免旧服务端未经确认就自动启用渠道。
- 页面不会自动重试；检查失败后点「刷新」重试。首次打开若还没有快照，卡片显示「尚未查询」。

## 文件

- `server.js` — 零依赖 Node 服务（读 Key、远程查额度与健康状态、提供添加 / 重命名 / 删除 Key 与渠道恢复接口）
- `commandcode.js` — Command Code 额度客户端与独立账户池（`/alpha` 接口解析、健康分类、账户文件读写）
- `auth.js` — 登录支持（scrypt 密码哈希、HMAC 会话、登录节流；`node auth.js hash/secret` 生成配置值）
- `newapi-guard.js` — 渠道恢复模块（new-api 客户端、绑定、手动恢复状态机、持久化）
- `public/` — 前端（`index.html` / `login.html` / `styles.css` / `app.js`）
- `start-dashboard.cmd` / `start-dashboard-background.cmd` / `stop-dashboard.cmd` — 启停
- `*.ps1` — 启停脚本实现

## 前置条件（已在本机配好）

1. 已安装 `oc-go-multi-auth` 插件并已在 `opencode.jsonc` / `tui.json` 注册。
2. 账户文件位于 `%USERPROFILE%\.config\opencode\opencode-go-accounts.json`。
   > 插件用 `HOME` 定位该文件；Windows 默认无 `HOME`，会误写到 `C:\root\...`。本机已设置 `HOME=%USERPROFILE%`，各启动脚本也会兜底设置，确保插件 / CLI / 面板读写同一文件。
3. 需要 Node.js ≥ 22；本机为 Node 26。

## 接口

- `GET  /api/health` 运行状态与路径
- `GET  /healthz` 存活探测（启用登录时也公开，只返回 `{ok:true}`）
- `POST /api/login` 登录 `{ username, password }`，成功写入会话 Cookie
- `POST /api/logout` 退出登录，清除会话 Cookie
- `GET  /api/session` 当前会话 `{ ok, user, exp }`（未登录为 401）
- `GET  /api/usage` 或 `GET /api/monitor` 各 Key 的远程额度、健康状态、延迟与聚合
- `GET  /api/monitor/cache` 只读上一次快照，不请求 OC / new-api；停用账户直接标记为停用，未查询过的账户标记为待刷新
- `GET  /api/monitor/stream` 同一份数据的 SSE 流：默认优先返回共享快照；加 `?fresh=1` 强制实时查询启用的 Key 并逐个推送结果，最后发聚合
- `GET  /api/monitor/account?index=N` 实时查询一个账户的额度与健康状态，并更新共享快照（卡片右上角刷新；停用账户不发请求）
- `GET  /api/cc/monitor/cache` Command Code 额度快照（只读，不请求远程）
- `GET  /api/cc/monitor/stream` Command Code SSE 流；`?fresh=1` 强制实时查询启用的 Key
- `GET  /api/cc/monitor/account?index=N` 实时查询一个 Command Code 账户
- `GET  /api/cc/accounts` Command Code 账户列表（密钥仅后 4 位）
- `POST /api/cc/accounts` 添加 Command Code 账户 `{ apiKey, label? }`
- `PATCH /api/cc/accounts` 重命名或切换启用状态 `{ index, label?, enabled?, keyHint? }`
- `DELETE /api/cc/accounts` 删除 Command Code 账户 `{ index, keyHint? }`
- `GET  /api/accounts` 账户列表（密钥仅后 4 位）
- `POST /api/accounts` 添加账户 `{ apiKey, label?, role? }`
- `PATCH /api/accounts` 重命名账户或切换账户启用状态 `{ index, label?, enabled?, keyHint? }`（`label` 为空则恢复默认名；`enabled:false` 后不再请求该 Key）
- `DELETE /api/accounts` 删除账户 `{ index, keyHint? }`，同时解除其渠道绑定
- `GET  /api/guard/status` 恢复配置、连接状态、绑定与最近动作（PAT 只返回掩码）
- `POST /api/guard/config` 保存地址 / PAT / 开关 / 恢复阈值 / 绑定（PAT 只写不读）
- `POST /api/guard/test` 测试 new-api 连接与读取权限
- `GET  /api/guard/channels` 代理 new-api 渠道列表
- `POST /api/guard/automatch` 按 Key 搜索未绑定账户，返回建议（不自动写入）
- `POST /api/guard/bind` / `POST /api/guard/unbind` 绑定 / 解绑
- `POST /api/guard/unbind-all` 解除全部渠道绑定（不改变渠道状态）
- `POST /api/guard/check` 执行一轮恢复检查（手动；优先复用刚刷新的额度快照，超过 30 秒会重新查询；未绑定渠道时直接跳过）。不传 `confirm` 时只判断并返回 `candidates`，不修改任何渠道；页面弹窗确认后带 `{ confirm: [指纹...] }` 再提交才启用。刷新和「立即检查恢复」都走这两步，不会出现未经确认的自动启用
- `POST /api/guard/action` 手动启用 / 禁用绑定渠道（`enable` / `disable`）
- `POST` / `PATCH` / `DELETE` / 恢复写接口均只接受同源请求，防止其他网站写入本地面板

## 隐私与安全

- 服务仅监听 `127.0.0.1`，不对外暴露；接口不带 CORS 通配，且写接口校验同源，其他网站无法读取或写入本地面板。
- API Key 只在本机由本服务直接发往 `opencode.ai` 查询额度，只落盘到本机账户文件（权限 0600），前端仅显示后 4 位。
- Command Code Key 同样只在本机发往 `api.commandcode.ai`，只落盘到本机 `commandcode-accounts.json`（0600），前端仅显示后 4 位。
- 面板不读取 OpenCode 本机数据库；每次刷新都由本机服务直接向 OpenCode 远程额度接口查询各 Key。
- 渠道恢复使用管理员 PAT 调用 new-api 的渠道读取 / 状态接口，只保存本机、只显示掩码；new-api 地址非 localhost 时必须 HTTPS。

## 登录保护（部署到公网时启用）

面板内置登录页（`public/login.html`），不依赖 nginx Basic Auth。配置了两个环境变量即自动启用：

| 变量 | 必填 | 说明 |
|---|---|---|
| `DASHBOARD_USER` | 是 | 登录账号 |
| `DASHBOARD_PASSWORD_HASH` | 是 | 密码的 scrypt 哈希，**不要填明文** |
| `DASHBOARD_SESSION_HOURS` | 否 | 会话有效期（小时），默认 12，范围 1 分钟–168 小时 |
| `DASHBOARD_SESSION_SECRET` | 否 | 会话签名密钥；不填则由账号 + 哈希派生 |

生成配置值：

```bash
node auth.js hash '你的密码'    # -> DASHBOARD_PASSWORD_HASH
node auth.js secret            # -> DASHBOARD_SESSION_SECRET（openssl rand -hex 32 亦可）
```

行为：

- 未登录访问页面 → `302 /login?next=<原路径>`；访问 `/api/*` → `401 {"error":"unauthorized"}`；`/healthz` 公开，只回 `{"ok":true}`。
- 会话是 HMAC-SHA256 签名的 Cookie（`HttpOnly` + `SameSite=Strict`，HTTPS 下加 `Secure`），无服务端存储；重启不掉线。
- 登录失败按 IP 计数：10 分钟内连续 5 次即锁定 10 分钟，返回 `429` + `Retry-After`；用户名错误与密码错误提示一致，避免枚举。
- 「退出」按钮调用 `POST /api/logout` 清 Cookie。改密码或更换 `DASHBOARD_SESSION_SECRET` 会让所有会话立即失效。
- **未配置账号且 `HOST` 不是回环地址时，服务拒绝启动**，防止面板裸奔；本机 `127.0.0.1` 下仍可直接使用。
- 部署时建议在 nginx 侧删掉 `auth_basic` 两行，保留 TLS / HSTS 和 `limit_req`；`auth_basic` 会盖过应用内登录页。

## 常见问题

### 打开设置就刷新页面 / 跳到 /login

这是 new-api 的 PAT 失效（new-api 返回 401 `invalid access token`）触发的：旧前端把所有 401 都当成控制台会话过期，于是跳 `/login`；未启用登录时 `/login` 又会 302 回首页，看起来就是“一点设置整页刷新”。

现已修复：只有控制台自身返回的 `{ "error": "unauthorized", "login": "/login" }` 才跳登录页，new-api 的 401 直接在设置里显示错误。PAT 失效时在设置里重新创建并保存一个 PAT（勾选「读取渠道 + 运维渠道」）即可，下次点「立即检查恢复」时会重试。

### 域名解析失败

地址正确也可能出现：这是本机 DNS 无法解析 new-api 域名（`ENOTFOUND` / `EAI_AGAIN`），不是地址格式或 PAT 错误。下次手动点「立即检查恢复」时会重试；成功后会清空错误并自动更新连接状态，不需要重新保存地址。

排查：

- 在控制台所在机器执行 `Resolve-DnsName api.comum.top`、`curl -I https://api.comum.top`；
- 检查 VPN / 代理 / 系统 DNS；浏览器可能用 DoH，Node 用系统 DNS，结果可能不同；
- 不要因为该错误改地址：修改 baseUrl 会清空绑定和恢复状态。

同一错误在「最近动作」里最多每 10 分钟记一条（去重）；实际检查按你点击「立即检查恢复」/「刷新」的节奏执行。
