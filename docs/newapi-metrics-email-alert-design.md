# New API 用量 / RPM / TPM 邮件告警设计方案

> 状态：设计稿 v1 · 2026-12-09
> 对象：`api.comum.top` 上的 New API（QuantumNous/new-api）
> 载体：本仓库 `opencode-dashboard`
> 目标：读取「通用日志」顶部的 **用量 / RPM / TPM**，建立基线；当 **RPM 突增且 TPM 同时增大** 时发邮件；可选定时日报。
> 边界：本文只做设计，不改现有代码；实现按 §15 分期落地。

---

## 0. TL;DR

**可行，而且不需要改 new-api。** 截图里的三个数字来自同一个接口：

```http
GET {baseUrl}/api/log/stat?start_timestamp=<unix>&end_timestamp=<unix>
Authorization: Bearer <管理员 PAT>
```

返回：

```json
{ "success": true, "message": "", "data": { "quota": 162676500, "rpm": 28, "tpm": 5441416 } }
```

关键结论：

1. **「用量」是所选时间段的 quota 累计；「RPM / TPM」是最近 60 秒的实时值**，不是时间段平均值。当前 new-api `main` 的 `model.SumUsedQuota` 对 RPM/TPM 查询额外加了 `created_at >= now-60s`，而 `start_timestamp` / `end_timestamp` 只作用于 quota 查询（以目标实例实测为准，见 §2.6）。因此必须**持续采样**，不能事后回填 RPM/TPM 历史。
2. 推荐 **30 秒采样一次、固定请求最近 60 秒窗口**。无论实例是“实时 60 秒”还是“按区间统计”的版本，请求 60 秒窗口得到的都是“每分钟”量级，语义兼容。
3. 告警规则用 **AND**：`RPM ≥ max(floor, 30 分钟中位数 × 2.0)` **且** `TPM ≥ max(floor, 30 分钟中位数 × 1.4)`，连续 2 次采样命中才发信。只 RPM 涨（大量小请求/重试）或只 TPM 涨（单次长上下文）默认不发邮件。
4. 邮件只在**状态迁移**时发：`normal → pending → firing` 发一封；持续高位按 `reminderMinutes` 提醒；恢复后进入冷却，避免抖屏。默认**演练模式**，观察 24 小时后再真正发送。
5. 传输用**零依赖 SMTP 客户端**（465 隐式 TLS / 587 STARTTLS，AUTH LOGIN/PLAIN），适配 QQ / 163 / Gmail 授权码；失败进本地 outbox 重试，不阻塞采样。
6. 预计 **3–4 人日** 完成 v1（采集 + 判定 + 邮件 + 设置页 + 测试）。一期只做**全局规则**；按渠道/用户细分放二期。

---

## 1. 需求与边界

### 1.1 目标

| 编号 | 目标 |
|---|---|
| **G1** | 从 new-api 读取并展示/记录 用量、RPM、TPM，数值与「通用日志」顶部一致 |
| **G2** | RPM 突然增大且 TPM 同时增大时，在 90 秒内发邮件到指定邮箱 |
| **G3** | 不因持续高位、单次抖动、夜间低流量、重启而重复刷屏 |
| **G4** | 阈值、基线窗口、连续次数、冷却、静音、收件人、SMTP 均可在面板配置 |
| **G5** | 所有告警可审计：什么时候、当前值/基线/阈值、是否发信、失败原因 |

### 1.2 非目标

- **不做实时门禁**：日志在请求结束后才落库，长流式请求可能延迟；本方案是事后告警，不能替代渠道限流/配额控制。
- 不做精确账单对账；用量以 new-api 的 `quota` 为准。
- 不追踪单条请求；单请求回溯用 new-api 日志页。
- 不替代现有 `newapi-guard` 的“额度恢复后启用渠道”；两者独立，互不改状态。
- 一期不做自动禁用渠道/封令牌；只发邮件。
- 默认不改现有“无后台轮询”的行为；只有显式启用告警后，才启动采样定时器（且只请求 new-api 统计接口，不请求 OpenCode 额度接口）。

### 1.3 名词

| 名词 | 含义 |
|---|---|
| 采样 sample | 一次 `GET /api/log/stat` 的 60 秒窗口结果：`{at, quota, rpm, tpm}` |
| 基线 baseline | 最近 N 分钟成功采样的中位数，用于判断“突然” |
| 触发阈值 trigger | `max(绝对下限, 基线 × 倍数)` |
| 命中 hit | RPM 和 TPM 同时达到各自触发阈值 |
| 告警 firing | 连续命中达到确认次数后进入的告警状态 |
| 冷却 cooldown | 恢复后一段时间内不再发新告警，防止抖动 |
| 日报 digest | 每天固定时间汇总前一天用量/峰值 RPM/TPM 的邮件 |

---

## 2. 数据源核实

### 2.1 接口与字段

| 用途 | 接口 | 关键参数 | 返回 | 权限 |
|---|---|---|---|---|
| 三个指标 | `GET /api/log/stat` | `start_timestamp`、`end_timestamp`（Unix 秒）；可选 `model_name`、`username`、`token_name`、`channel`、`group` | `data.{quota,rpm,tpm}` | 管理员；scoped PAT 需 `log:read` |
| 额度换算 | `GET /api/status` | 无 | `data.{version,quota_per_unit,display_in_currency,...}` | 公开 |
| 归因（可选） | `GET /api/log/` | `p`、`page_size`、`type=2`、`start_timestamp`、`end_timestamp` | `data.items[]` 日志 | 管理员；`log:read` |
| 渠道名（可选） | `GET /api/channel/` | `p`、`page_size` | `data.items[]` | 已有 guard 已实现 |

> 端点与字段以 QuantumNous/new-api `main`（v1.0.0-rc 系列）为参考；不同版本参数可能略有差异，落地前用 §2.6 的命令在目标实例核对。

### 2.2 返回值示例

```json
{
  "success": true,
  "message": "",
  "data": {
    "quota": 162676500,
    "rpm": 28,
    "tpm": 5441416
  }
}
```

字段可能为 `null` 或缺失（尤其无流量时）；统一 `Number(x) || 0` 后再计算，避免 `NaN` 污染基线和阈值。

### 2.3 口径：RPM/TPM 是最近 60 秒，不是时间段平均

`controller.GetLogsStat` 把查询参数交给 `model.SumUsedQuota`；后者内部：

```go
// 伪代码，按源码要点转写
quotaQuery := LOG_DB.Table("logs").Select("COALESCE(sum(quota),0) quota")
rpmTpmQuery := LOG_DB.Table("logs").
    Select("count(*) rpm, COALESCE(sum(prompt_tokens),0)+COALESCE(sum(completion_tokens),0) tpm")

// start/end 只加到 quotaQuery
if startTimestamp != 0 { quotaQuery = quotaQuery.Where("created_at >= ?", startTimestamp) }
if endTimestamp   != 0 { quotaQuery = quotaQuery.Where("created_at <= ?", endTimestamp) }

// 两个查询都固定 type=2（消费日志）
quotaQuery  = quotaQuery.Where("type = ?", LogTypeConsume)
rpmTpmQuery = rpmTpmQuery.Where("type = ?", LogTypeConsume)

// RPM/TPM 只统计最近 60 秒
rpmTpmQuery = rpmTpmQuery.Where("created_at >= ?", time.Now().Add(-60*time.Second).Unix())
```

因此：

- **用量 quota**：所选 `[start, end]` 内的消费额度累计，支持历史区间查询。
- **RPM**：最近 60 秒内 `type=2` 的消费日志条数（成功结算的请求数；错误/重试日志 `type=5` 不计入）。
- **TPM**：最近 60 秒内 `prompt_tokens + completion_tokens`（不含单独统计的 cache token；cache 命中多时 TPM 会偏低）。
- **`type` 参数实际被忽略**：`SumUsedQuota` 强制 `type=2`；仍建议显式传 `type=2`，便于阅读。
- **时间段对 RPM/TPM 无效**：即使传 16 小时范围，RPM/TPM 仍是“此刻”的 60 秒值。截图中的 28 / 5,441,416 应理解为“截图时刻的每分钟值”，不是 16.7 小时平均。

> 这带来一个重要限制：**RPM/TPM 没有历史 API**。要判断“突增”，只能由本服务按固定间隔采样，自己建时间序列；进程停止期间的 RPM/TPM 无法回填，只能回填 quota。

### 2.4 用量换算

截图 `用量 $325.353`：

```text
325.353 USD × 500,000 quota/USD = 162,676,500 quota
```

与 `data.quota` 量级一致，说明该实例 `quota_per_unit = 500,000`（new-api 默认值）。实现时不要硬编码：

```text
quotaPerUnit = /api/status 的 quota_per_unit，缺省 500000
USD = quota / quotaPerUnit
CNY = USD × usd_exchange_rate（仅当 display 类型为 CNY）
```

`quotaPerUnit <= 0` 或不是有限数时不要做除法：显示原始 `quota`，并标“无法换算”；不要把 `Infinity/NaN` 写进邮件或状态文件。

`/api/status` 常见字段：`version`、`quota_per_unit`、`display_in_currency`、`quota_display_type`、`usd_exchange_rate`、`custom_currency_symbol`、`custom_currency_exchange_rate`。以实际返回为准；取不到时用 500000 并在 UI/邮件标注“估算”。

### 2.5 权限

- `/api/log/stat` 挂在 `middleware.AdminAuth()` 下，PAT 必须是**管理员**。
- 新版 scoped PAT 走 `enforceAccessTokenRoute`：未声明的路由会返回 **403 `route_undeclared`**，缺少 scope 会返回 **403 `scope_denied`**。日志统计/导出需要 **`log:read`**（参考 new-api 的 access token scope 目录与日志导出 PR）。
- 旧版 opaque PAT 不受路由 scope 限制；但为了最小权限，仍建议单独创建一个只勾选「日志 → 查看」的 PAT。
- 如果复用现有 `newapi-guard` 的 PAT（它有渠道读取/运维权限），需要给它补上 `log:read`；或者在告警设置里填独立 PAT。
- 现有 guard 的 `saveConfig` 对 PAT 前缀有 `^nap_` 校验；如果 new-api 新版本改用其它前缀，需放宽该校验，或让告警使用独立配置，避免保存失败。

### 2.6 上线前 5 分钟验证

在能访问 new-api 的机器上执行（PAT 不要写进 shell history，建议用环境变量；没有 `jq` 就删掉管道直接看 JSON，或在 Windows 用 `Invoke-RestMethod`）：

```bash
BASE='https://api.comum.top'
PAT='nap_xxx'

# 1) 版本与 quota 换算
curl -s "$BASE/api/status" | jq '{version:.data.version,quota_per_unit:.data.quota_per_unit,display:.data.quota_display_type}'

# 2) 当前 60 秒：应与面板顶部数字同量级
NOW=$(date +%s)
curl -s -H "Authorization: Bearer $PAT" \
  "$BASE/api/log/stat?type=2&start_timestamp=$((NOW-60))&end_timestamp=$NOW" | jq

# 3) 过去的一段窗口：验证 RPM/TPM 是否忽略 start/end
curl -s -H "Authorization: Bearer $PAT" \
  "$BASE/api/log/stat?type=2&start_timestamp=$((NOW-3600))&end_timestamp=$((NOW-600))" | jq

# 4) 日志列表：验证归因字段与权限
curl -s -H "Authorization: Bearer $PAT" \
  "$BASE/api/log/?p=1&page_size=5&type=2" | jq '.data.items[0] | {created_at,channel,channel_name,username,model_name,prompt_tokens,completion_tokens,quota}'
```

判读：

- 第 3 步要在**当天有流量的时段**执行；如果那个窗口本来就没流量，0 不能证明语义。`rpm/tpm` 为 0 说明是“最近 60 秒”语义；非 0 说明实例按区间统计（仍可用 60 秒窗口采样，见 §5.1）。
- 403 且提示 scope：给 PAT 加 `log:read`；403 且提示 route undeclared：实例版本/路由未声明，升级或改用旧版 opaque PAT。
- 404：实例过旧，没有 `/api/log/stat`；一期不支持的实例应在设置页明确提示，而不是静默失败。

---

## 3. 总体架构

```text
                    ┌─────────────────────────────────────────────┐
                    │        new-api (api.comum.top)              │
                    │  GET /api/log/stat   （60s 窗口，quota/rpm/tpm）│
                    │  GET /api/status     （quota_per_unit/version）│
                    │  GET /api/log/       （告警时归因，可选）       │
                    └───────────────▲─────────────────────────────┘
                                    │ HTTPS + Bearer PAT(log:read)
                                    │
┌───────────────────────────────────┴───────────────────────────────────┐
│                    opencode-dashboard (127.0.0.1:8790)                │
│                                                                       │
│  ┌──────────────┐   30s    ┌──────────────┐   state    ┌───────────┐  │
│  │  Sampler      │─────────>│  Detector     │──────────>│  Outbox   │  │
│  │  60s window   │          │  baseline +   │           │  retry    │  │
│  └──────┬───────┘          │  state machine│           └─────┬─────┘  │
│         │                  └──────┬───────┘                 │        │
│         ▼                         ▼                         ▼        │
│  metrics-YYYYMMDD.ndjson    alert-state.json          SMTP 465/587   │
│  （7 天采样，图表/复盘）      （阶段/基线/outbox）       ──────> 邮箱   │
│                                                                       │
│  REST /api/alerts/*  ──>  设置抽屉「流量告警」页签 + 状态卡/曲线        │
└───────────────────────────────────────────────────────────────────────┘
```

### 3.1 组件职责

| 组件 | 职责 | 失败影响 |
|---|---|---|
| `Sampler` | 每 30 秒取一次 60 秒窗口；单飞、超时、退避；写 NDJSON | 无采样 → 不判定，不发误报 |
| `Baseline` | 最近 30 分钟成功采样的中位数；预热/陈旧检测 | 基线不可用 → 只观察，不发信 |
| `Detector` | AND 规则、连续确认、状态机、静音/冷却/频率限制 | 判定错误 → 误报/漏报，需演练调参 |
| `Mailer` | SMTP 连接、MIME、重试、outbox | 发信失败 → 告警仍记录，进 outbox 重试 |
| `Store` | 配置/状态/采样/审计日志，0600 + 原子写 | 状态损坏 → 备份后重建，期间不自动发信 |
| `UI/API` | 配置、测试连接、测试邮件、立即采样、曲线/事件 | 不影响后台采样 |

### 3.2 为什么不用其它方案

| 方案 | 问题 |
|---|---|
| 轮询 `/api/log/` 原始日志自己算 RPM/TPM | 要分页、去重、处理日志延迟，DB 压力大；`/api/log/stat` 已经算好，60 秒窗口很便宜 |
| 用 new-api 内置通知/Webhook | 没有“RPM+TPM 同时突增”的组合规则；只能做额度类通知 |
| Prometheus + Grafana | 单实例场景过重，还要维护 exporter/存储/告警路由 |
| cron + curl + mail | 没有基线、状态机、去重、重试；容易刷屏或漏报 |
| 只在页面打开时算 | 页面关闭就漏采样；告警必须后台运行 |

---

## 4. 采集设计

### 4.1 快慢两条采样线

| 采样线 | 频率 | 请求 | 用途 | 成本 |
|---|---|---|---|---|
| **fast** | 每 30 秒 | `/api/log/stat?start=now-60&end=now` | RPM/TPM 判定、当前值展示 | 每次只扫最近 60 秒，便宜 |
| **slow** | 每 5 分钟 | `/api/log/stat?start=今日 00:00&end=now` | 今日用量、邮件上下文、日报 | 扫当天数据；5 分钟一次可接受 |

**不要**每 30 秒用 24 小时范围查 quota：那会把当天所有日志反复扫 2,880 次/天。quota 展示用 slow 线；告警判定只用 fast 线的 RPM/TPM。邮件里的“今日用量”要标 `截至 HH:MM`（slow 线时间），不要让人以为是秒级实时值。

如果实例日志量很大（>100 万条/天），把 slow 线改为 15 分钟一次，或改用 `/api/data/` 的按日聚合（后续优化）。当前截图约 2 万条/16.5 小时（≈3 万条/天），5 分钟一次毫无压力。

### 4.2 采样模型

```js
{
  t: 1765352530000,       // 采样完成时间（ms）
  windowStart: 1765352470,// Unix 秒，now-60
  windowEnd: 1765352530,  // Unix 秒，now
  quota: 1234567,         // 这 60 秒的消费 quota（仅用于上下文）
  rpm: 67,
  tpm: 8200000,
  latencyMs: 85,
  ok: true
}
```

失败时不要写 `rpm=0` 的样本（会被误判为流量骤降并污染基线）；写 `{ok:false,error}` 到审计日志，采样环不追加。

### 4.3 调度

- 使用递归 `setTimeout`，不要 `setInterval`，避免上一轮没完成时堆积。
- **单飞**：`busy` 标志；上一轮超过间隔则跳过下一轮，而不是并发。
- 超时 10 秒（复用现有 `newapi-guard` 的 `HTTP_TIMEOUT_MS`）。
- 失败退避：`30s → 60s → 120s → 300s` 封顶；成功后回到配置间隔。
- 启动后延迟 3–5 秒再采第一轮，避开服务启动抖动。
- 进程退出（SIGTERM/SIGINT）时 `stop()`：清定时器、flush 状态、发 `QUIT`（如有 SMTP 连接）、释放锁。

### 4.4 存储

| 文件 | 内容 | 保留 |
|---|---|---|
| `newapi-alert.json` | 配置（阈值、邮件、收件人、digest） | 长期，0600 |
| `newapi-alert-state.json` | 当前阶段、基线缓存、outbox、最近事件、计数 | 长期，0600，原子写 |
| `newapi-metrics-YYYYMMDD.ndjson` | 每行一个采样 | 8 天，按日文件 |
| `newapi-alert.log` | 审计事件 NDJSON（sample/decision/email/error） | 10 MB × 5 或 30 天 |

- 目录：`NEWAPI_ALERT_DIR`，默认与 `newapi-guard.json` 同目录（`%USERPROFILE%\.config\opencode`）。
- 原子写：临时文件 + `fsync` + `rename`，0600（Windows 上 `chmod` 尽力而为，实际依赖用户目录 ACL）。
- NDJSON 追加写；崩溃可能留下半行，读取时跳过无法 `JSON.parse` 的行。
- 内存里保留最近 2 小时采样（240 条）；启动时从当天/昨天 NDJSON 尾部恢复，用于基线预热。图表/复盘再从文件读。

### 4.5 时间、睡眠、重启

- 所有时间存 **epoch ms**；展示用配置时区（默认 `Asia/Shanghai`）。
- 检测到 `now < lastSample.t`（时钟回拨）或 `now - lastSample.t > 5 分钟`（睡眠/断网）→ 清空基线、重新预热，期间不发告警。
- 重启后加载 state：若 `phase=firing` 且条件仍成立，**不立即重发**，等 `reminderMinutes`；若条件不成立，走恢复/冷却。
- 单实例锁：`newapi-alert.lock` 写 `{pid, heartbeatAt}`；启动时若锁存在且 PID 存活则拒绝启动告警模块（不阻止面板本身），避免双进程重复发信。

---

## 5. 突增判定算法

### 5.1 定义

采样窗口固定 60 秒，因此：

- `rpm` 单位 = 请求/分钟。
- `tpm` 单位 = token/分钟。

无论实例是“最近 60 秒”还是“按区间统计”，请求 60 秒窗口都得到每分钟量级；差异只在历史回填能力，不影响当前判定。

### 5.2 基线

取最近 `baselineMinutes=30` 分钟的成功采样，**排除最近 `baselineGuardMinutes=2` 分钟**（避免当前突增污染基线）：

```text
samples = 成功采样 where t ∈ [now-30min, now-2min]
baseRpm = median(samples.rpm)
baseTpm = median(samples.tpm)
ready   = samples.length >= 20        // 30 秒采样约 10 分钟
```

- 用**中位数**而不是平均值：抗单次尖峰。
- 基线不包含当前样本，避免“自己把自己抬高”。
- 样本不足 20 条（启动/断网后）→ `warmup`，只记录、不发信。
- 30 秒采样、60 秒窗口会有重叠；中位数仍稳健，不必去重。
- 一期不做“按星期/时段”的长期基线；如果夜间/白天差异很大，二期再加 `diurnal`（过去 7 天同 30 分钟桶的中位数）。

### 5.3 阈值

```text
rpmTrigger = max(rpmFloor, baseRpm * rpmMultiplier)
tpmTrigger = max(tpmFloor, baseTpm * tpmMultiplier)

hit = (rpm >= rpmTrigger) && (tpm >= tpmTrigger)
```

`baseRpm=0` 或 `baseTpm=0` 时不要做除法/算无限倍数：倍数只用于展示（记为 `—`），阈值直接用 floor；否则夜间第一次有流量就会得到 `Infinity` 并误判。

默认值：

| 参数 | 默认 | 说明 |
|---|---|---|
| `rpmMultiplier` | `2.0` | RPM 至少翻倍才算“突然” |
| `tpmMultiplier` | `1.4` | TPM 也要明显增加，过滤“大量小请求/重试” |
| `rpmFloor` | `20` | 低流量时避免 0→2 就触发 |
| `tpmFloor` | `1,000,000` | 低流量时避免几百 token 就触发 |
| `baselineMinutes` | `30` | 短基线，跟得上突发 |
| `baselineGuardMinutes` | `2` | 排除当前污染 |
| `confirmSamples` | `2` | 连续 2 次命中（约 60–90 秒）才发信 |
| `exitSamples` | `4` | 连续 4 次低于退出阈值（约 2 分钟）才恢复 |
| `cooldownMinutes` | `30` | 恢复后 30 分钟内不再发新告警 |
| `reminderMinutes` | `60` | 持续高位每小时提醒，最多 3 次 |
| `quietHours` | `23:00–08:00` | P2 延迟到结束；P1 可立即发 |

> 截图中的正常值约为 RPM 28 / TPM 5.44M；按默认值，触发线约为 **RPM 56 / TPM 7.62M**。如果 67 RPM + 8.2M TPM，则命中；如果 70 RPM 但 TPM 只有 5.6M，则不命中。

### 5.4 状态机

```text
                 hit
  warmup ──ready──> normal ────────> pending(1)
                       ▲               │  hit
                       │               ▼
                       │            firing ──reminder due──> firing (发提醒)
                       │               │
                       │               │ 连续 exitSamples 次不命中
                       │               ▼
                       └──────────── cooldown(30m) ──到点──> normal
```

| 当前 | 条件 | 下一状态 | 动作 |
|---|---|---|---|
| `warmup` | 基线未就绪（样本 < 20，约 10 分钟） | `warmup` | 只记录 shadow，不发信 |
| `warmup` | 就绪 | `normal` | 清空 pending；若当前命中，下一轮再进 pending |
| `normal` | `hit` | `pending` | `pendingCount=1`，记录事件 |
| `pending` | `hit` | `firing` | 生成 alertId，入 outbox/发信 |
| `pending` | `!hit` | `normal` | 清 pending |
| `firing` | `hit` 且到提醒时间 | `firing` | 入 outbox 提醒（最多 3 次） |
| `firing` | 连续 `exitSamples` 次 `!hit` | `cooldown` | 可选恢复邮件；冻结基线解除 |
| `cooldown` | 到 `cooldownUntil` | `normal` | 清除告警上下文 |
| 任意 | `silenceUntil > now` | 不变 | 记录 shadow，不发信 |
| 任意 | 采样错误 | 不变 | 不判定；连续错误走运维告警 |

**退出阈值（滞回）**：进入 firing 时冻结 `alertBaseRpm/alertBaseTpm`；退出用：

```text
exitRpm = max(rpmFloor, alertBaseRpm * 1.2)
exitTpm = max(tpmFloor, alertBaseTpm * 1.2)
!hitExit = rpm < exitRpm || tpm < exitTpm
```

比触发线低，避免在阈值附近抖动；必须连续 `exitSamples` 次才恢复。

### 5.5 伪代码

```js
function evaluate(sample, baseline, state, cfg, now) {
  if (!baseline.ready || state.phase === 'warmup') {
    return { phase: 'warmup', email: null, reason: 'baseline-not-ready' };
  }

  const alarm = state.phase === 'firing' || state.phase === 'cooldown'
    ? state.alert                       // 冻结基线
    : baseline;

  const rpmTrigger = Math.max(cfg.rpmFloor, alarm.baseRpm * cfg.rpmMultiplier);
  const tpmTrigger = Math.max(cfg.tpmFloor, alarm.baseTpm * cfg.tpmMultiplier);

  const hit = sample.rpm >= rpmTrigger && sample.tpm >= tpmTrigger;

  if (state.phase === 'normal') {
    if (!hit) return { phase: 'normal', email: null };
    if (cfg.confirmSamples <= 1) {
      return { phase: 'firing', email: 'alert', reason: 'rpm+tpm', alarm };
    }
    return { phase: 'pending', pendingCount: 1, email: null, reason: 'hit' };
  }

  if (state.phase === 'pending') {
    if (!hit) return { phase: 'normal', pendingCount: 0, email: null };
    const pendingCount = state.pendingCount + 1;
    if (pendingCount < cfg.confirmSamples) {
      return { phase: 'pending', pendingCount, email: null };
    }
    return { phase: 'firing', email: 'alert', reason: 'rpm+tpm', alarm };
  }

  if (state.phase === 'firing') {
    const exitRpm = Math.max(cfg.rpmFloor, alarm.baseRpm * 1.2);
    const exitTpm = Math.max(cfg.tpmFloor, alarm.baseTpm * 1.2);
    const stillHigh = sample.rpm >= exitRpm || sample.tpm >= exitTpm;

    if (stillHigh) {
      const lastEmailAt = state.alert.lastEmailAt || state.alert.startedAt;
      const due = now - lastEmailAt >= cfg.reminderMinutes * 60e3;
      const canRemind = state.reminders < cfg.maxReminders;
      return { phase: 'firing', exitCount: 0, email: due && canRemind ? 'reminder' : null };
    }
    if (state.exitCount + 1 >= cfg.exitSamples) {
      return { phase: 'cooldown', cooldownUntil: now + cfg.cooldownMinutes * 60e3, email: cfg.notifyRecovery ? 'recovery' : null };
    }
    return { phase: 'firing', exitCount: state.exitCount + 1, email: null };
  }

  if (state.phase === 'cooldown') {
    if (now < state.cooldownUntil) return { phase: 'cooldown', email: null };
    return { phase: 'normal', email: null };
  }

  return { phase: state.phase, email: null };
}
```

> 为简洁，上面省略了 `silenceUntil` 判断：静音时仍照常迁移状态并记 shadow 事件，只把 `email` 置为 `null`；静音结束后如果仍处于 firing，按提醒周期继续，不补发静音期间的邮件。

### 5.6 场景推演（默认阈值）

| 场景 | base RPM | now RPM | base TPM | now TPM | RPM 线 | TPM 线 | 结果 |
|---|---:|---:|---:|---:|---:|---:|---|
| 正常波动 | 28 | 25 | 5.44M | 4.90M | 56 | 7.62M | 不告警 |
| **双突增** | 28 | **67** | 5.44M | **8.20M** | 56 | 7.62M | **告警** |
| 只 RPM 涨（小请求/重试） | 28 | 70 | 5.44M | 5.60M | 56 | 7.62M | 不告警，记 P3 |
| 只 TPM 涨（单次长上下文） | 28 | 30 | 5.44M | 12.0M | 56 | 7.62M | 不告警，记 P3 |
| 夜间低流量 | 1 | 10 | 0.05M | 0.30M | 20 | 1.00M | 不告警（下限） |
| 夜间批量任务 | 2 | 40 | 0.10M | 2.00M | 20 | 1.00M | 告警（真实流量；可静音/维护窗口） |
| 三倍突增 | 28 | 90 | 5.44M | 16.0M | 56 | 7.62M | P1，立即发信 |

### 5.7 严重级别

| 级别 | 条件 | 发送策略 |
|---|---|---|
| **P1 严重** | `rpm ≥ 3×baseRpm` **且** `tpm ≥ 3×baseTpm`，或任一指标超过可选 `ceiling` | 立即发；可绕过静音时段 |
| **P2 警告** | 达到默认 AND 阈值 | 立即发；静音时段排队，结束后汇总发 |
| **P3 提示** | 只有 RPM 或只有 TPM 达到阈值 | 不单独发邮件；进面板事件/日报 |

> `baseRpm=0` 或 `baseTpm=0` 时，“3×”没有意义：按绝对下限/上限判断，默认仍归为 P2，除非超过配置的 `ceiling`。

### 5.8 调参方法

不要凭感觉定 `2.0 / 1.4` 就长期用。建议上线前先跑 3–7 天**影子模式**（只记录、不发信），然后：

1. 对每个采样计算 `ratioRpm = rpm / baseRpm`、`ratioTpm = tpm / baseTpm`（`baseRpm=0` 时跳过 ratio）。
2. 取正常时段 ratio 的 **p99**，作为倍数的起点（通常落在 1.8–3.0）。
3. 取夜间/低流量时段 RPM/TPM 的 p95，作为 `rpmFloor/tpmFloor` 的起点。
4. 回放历史，目标 ≤ 3 封/天；超过就提高倍数或加 `confirmSamples`。
5. 把误报分成“批量任务/定时任务/真实突增”，必要时加维护窗口（二期）。

### 5.9 可选规则（二期）

| 规则 | 条件 | 用途 |
|---|---|---|
| 绝对上限 | `rpm >= rpmCeiling` 或 `tpm >= tpmCeiling` | 捕捉“缓慢涨到很高”而非突然翻倍 |
| 单指标提示 | 只 RPM/只 TPM | 面板/日报可见，不单独发信 |
| 按渠道 | `channel=<id>` 分别采样 | 一个渠道突增但全局被稀释 |
| 按用户 | `username=<name>` 分别采样 | 定位到人；注意用户名可改 |
| 按模型 | `model_name=<name>` | 昂贵模型专项 |
| 日预算 | 今日 quota 超过 $X | 成本兜底，与 RPM/TPM 独立 |

一期只做**全局 AND**，规则少、误报少、实现简单。按渠道/用户会成倍增加 API 调用和配置复杂度，放二期。

---

## 6. 邮件设计

### 6.1 传输方式选型

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| **内置 SMTP 客户端** | 零依赖；支持 465/587；完全可控；不引入供应链 | 要自己处理 TLS/MIME/重试/编码；边界多 | **推荐**（本仓库坚持零依赖） |
| `nodemailer` | 成熟；OAuth2/附件/编码都处理好了 | 多一个依赖；需要升级/审计 | 如果更看重可靠性，可替换 `mailer.js` 实现，接口不变 |
| HTTP 邮件 API（Resend/SendGrid/Mailgun） | 接入简单；送达率好；不受 25 端口限制 | 多一个外部账号；数据出境；国内访问可能不稳 | 作为备选 `transport`，不默认 |
| 本机 `sendmail` | 无需 SMTP 配置 | Windows 没有；依赖 MTA | 不做 |

### 6.2 常见邮箱参数

| 服务 | Host | Port | 加密 | 认证 |
|---|---|---|---|---|
| QQ 邮箱 | `smtp.qq.com` | 465 | 隐式 TLS | **授权码**（不是登录密码） |
| 163 邮箱 | `smtp.163.com` | 465 | 隐式 TLS | **授权码** |
| Gmail | `smtp.gmail.com` | 465 / 587 | TLS / STARTTLS | App Password（需 2FA） |
| Outlook/M365 | `smtp.office365.com` | 587 | STARTTLS | 现代认证/OAuth2；Basic 可能被禁用 |
| 腾讯企业邮 | `smtp.exmail.qq.com` | 465 | 隐式 TLS | 密码/授权码 |

- **不要用 25 端口**：云厂商普遍封禁；465/587 更稳。
- `From` 必须与认证账号一致（QQ/163 尤其严格），否则会被拒。
- 先在网页/手机客户端确认 SMTP 服务已开启，再生成授权码。

### 6.3 零依赖 SMTP 实现要点

`mailer.js` 建议约 300–400 行，核心：

```js
async function sendMail(cfg, msg) {
  const socket = cfg.secure
    ? await tlsConnect(cfg)          // 465
    : await netConnect(cfg);         // 587 先明文
  const client = new SmtpClient(socket, { timeoutMs: 30000 });
  await client.expect(220);          // greeting
  await client.ehlo(cfg.host);
  if (!cfg.secure) {
    await client.starttls(cfg.host); // 升级 TLS
    await client.ehlo(cfg.host);
  }
  await client.auth(cfg.user, cfg.pass);
  await client.mailFrom(cfg.from);
  for (const to of msg.to) await client.rcptTo(to);
  await client.data(buildMime(cfg, msg));
  await client.quit();
}
```

必须处理的细节：

- **响应解析**：SMTP 是多行响应（`250-...` 继续，`250 ...` 结束）；按 `line[3] === ' '` 判断结束。
- **TLS**：465 用 `tls.connect({host, port, servername: host, rejectUnauthorized: true, minVersion: 'TLSv1.2'})`；587 用 `net.connect` → `STARTTLS` → `tls.connect({socket})`；绝不 `rejectUnauthorized:false`（内网自签用 `SMTP_CA_FILE`）。
- **AUTH**：优先 `AUTH PLAIN`（`\0user\0pass` base64），不支持则 `AUTH LOGIN`（两次 base64）；只在 TLS 之后认证。
- **点填充**：DATA 中行首 `.` 写成 `..`；正文统一 CRLF；结束 `\r\n.\r\n`。
- **MIME**：`multipart/alternative`（text/plain + text/html），UTF-8，base64 按 76 字符换行；`Content-Transfer-Encoding: base64`。
- **主题编码**：`=?UTF-8?B?...?=`，按 RFC 2047 折行（每段 ≤75 字符）；避免超长主题。
- **头**：`From`、`To`、`Subject`、`Date`（UTC）、`Message-ID`、`MIME-Version`、`Auto-Submitted: auto-generated`、`X-Alert-ID`。
- **超时**：连接 10s，单命令 15s，整封 30s；失败 `destroy()`。
- **重试分类**：4xx（421/450/451/452）可重试；5xx（535 认证失败、550 收件人不存在）永久失败；`DATA` 后断线属于“不确定”，按至少一次处理。
- **编码**：地址只允许 ASCII；中文显示名用 RFC 2047；不收非 ASCII 地址（避免 SMTPUTF8 兼容问题）。

### 6.4 Outbox 与重试

```json
{
  "id": "alert-1765352530000-abc123",
  "kind": "alert",
  "createdAt": 1765352530000,
  "attempts": 0,
  "nextAttemptAt": 1765352530000,
  "status": "queued",
  "subject": "[P2] NewAPI 流量突增：RPM 67（2.4×）/ TPM 8.2M（1.5×）",
  "text": "...",
  "html": "...",
  "lastError": ""
}
```

- 先入 outbox 再发送；发送成功标 `sent`，失败按 `60s / 5min / 15min` 重试，最多 3 次。
- 启动时把 `sending` 重置为 `queued`（崩溃恢复），可能造成极少数重复；用 `Message-ID`/`X-Alert-ID` 便于排查，SMTP 本身没有去重。
- `dryRun`：不真正发送，标 `suppressed`，UI 显示“本应发送”，用于演练。
- 队列上限 100；超过丢弃最旧 P3，保留 P1/P2；每天最多 `maxEmailsPerDay=20`。
- SMTP 未配置：告警仍记录，outbox 标 `blocked`，UI 提示；不要因为邮件失败而让采样/判定崩掉。

### 6.5 邮件内容

**主题示例**：

```text
[P2] NewAPI 流量突增：RPM 67（2.4×）/ TPM 8.2M（1.5×）
```

多告警合并时：

```text
[P2] NewAPI 流量突增：3 个渠道 / 全局 RPM 67
```

**正文（纯文本）**：

```text
NewAPI 流量突增告警

时间：2026-12-09 15:42:10 +08:00
级别：P2（警告）
规则：全局 RPM + TPM 同时突增（连续 2 次采样）
状态：firing，已持续 2 分钟

指标        当前        基线(30m)     触发线       倍数
RPM         67          28            56           2.4×
TPM         8,200,000   5,441,416     7,617,982    1.5×

今日用量（截至 15:40）：$325.35（quota 162,676,500；quota_per_unit 500,000）
近 1 小时：$12.34
主要渠道：opencode_28 (#58) 42%；opencode_39 (#66) 31%
主要用户：zlzhkrk11 38%；牛大 27%
主要模型：deepseek-v4.1-flash 61%

说明：RPM/TPM 是 new-api 最近 60 秒的实时值，不是所选时间段的平均值。
日志在请求结束后写入，长流式请求可能延迟。

面板：http://127.0.0.1:8790/#alerts
new-api 控制台：https://api.comum.top

告警 ID：alert-1765352530000-abc123
```

`127.0.0.1` 链接只在运行面板的机器上有效；如果经常在手机上看邮件，配置 `DASHBOARD_PUBLIC_URL`（或反代地址），否则邮件里省略“面板”这一行，避免点了打不开。

**HTML**：同样的信息，用 inline CSS 的简单表格；不要外部图片/字体；用户名、渠道名必须 HTML 转义。建议宽度 640px，移动端单列。

**为什么命中**：正文要写出 `max(20, 28×2)=56`、`max(1M, 5.44M×1.4)=7.62M`，用户才能判断是阈值太敏感还是真实突增。

### 6.6 收件人、频率与静音

- 收件人 1–5 个（可扩展到 10）；`to` 只接受配置里的地址，测试邮件不能任意填。
- 同一告警只发一次；持续高位按 `reminderMinutes` 提醒，默认最多 3 次。
- 恢复默认不发“已恢复”；可开关。
- 静音：`silenceUntil` 内只记录不发信；UI 有“静音 2 小时”。
- 静音时段：P2 排队到结束，汇总一封；P1 可立即发（可关）。
- 每日封顶 20 封；达到后只保留 P1，其余记录。

### 6.7 日报（可选）

每天 `09:00`（配置时区）发一封：

- 昨日 00:00–24:00 的 `quota` / USD；
- 采样里的 RPM/TPM 峰值、均值、p95；
- 触发次数、最长持续时间、Top 渠道/用户；
- 采样完整率（进程是否一直在线）。

日报和实时告警共用 SMTP/outbox；计入每日封顶。进程在 09:00 不在线时，启动后 6 小时内补发一次，标“补发”；超过 6 小时跳过。

---

## 7. 配置与状态

### 7.1 `newapi-alert.json`

```json
{
  "version": 1,
  "enabled": false,
  "dryRun": true,
  "sampleIntervalMs": 30000,
  "usageRefreshMs": 300000,
  "connection": {
    "mode": "guard",
    "baseUrl": "",
    "pat": ""
  },
  "rule": {
    "scope": "global",
    "rpmMultiplier": 2.0,
    "tpmMultiplier": 1.4,
    "rpmFloor": 20,
    "tpmFloor": 1000000,
    "baselineMinutes": 30,
    "baselineGuardMinutes": 2,
    "confirmSamples": 2,
    "exitSamples": 4,
    "cooldownMinutes": 30,
    "reminderMinutes": 60,
    "maxReminders": 3,
    "quietHours": { "start": "23:00", "end": "08:00", "criticalBypass": true },
    "notifyRecovery": false
  },
  "digest": { "enabled": false, "at": "09:00", "timezone": "Asia/Shanghai" },
  "email": {
    "transport": "smtp",
    "host": "smtp.qq.com",
    "port": 465,
    "secure": true,
    "user": "you@qq.com",
    "from": "you@qq.com",
    "to": ["you@qq.com"],
    "replyTo": "",
    "passwordEnv": "NEWAPI_ALERT_SMTP_PASSWORD"
  },
  "limits": { "maxEmailsPerDay": 20, "maxRecipients": 5 },
  "publicUrl": ""
}
```

说明：

- `connection.mode`：
  - `guard`：复用 `newapi-guard.json` 的 `baseUrl`/`pat`；需要该 PAT 具备 `log:read`。
  - `custom`：使用本文件的 `baseUrl`/`pat`，适合给告警单独最小权限 PAT。
- `pat` 与 SMTP 密码**不要**回显给前端；`GET` 只返回 `patMasked` / `passwordSet`。
- `connection.mode=guard` 时 `baseUrl`/`pat` 字段留空、被忽略；`mode=custom` 时才使用。
- SMTP 密码优先从环境变量读取（`passwordEnv`）；如果 UI 选择保存到文件，使用只写不读的 `email.password` 字段（示例未展示，避免误提交），落盘 0600，仍建议用 env。
- `enabled=false` 时**不启动定时器**，保持现有“无后台轮询”的默认行为。
- `dryRun=true` 时照常采样/判定/记录，只是不真正发 SMTP；UI 明确显示“演练”。

### 7.2 环境变量

| 变量 | 用途 |
|---|---|
| `NEWAPI_ALERT_DIR` | 配置/状态/采样目录，默认同 `newapi-guard.json` |
| `NEWAPI_ALERT_SMTP_PASSWORD` | SMTP 授权码/密码，优先于配置文件 |
| `SMTP_CA_FILE` | 内网 SMTP 自签 CA（PEM） |
| `DASHBOARD_PUBLIC_URL` | 邮件里的面板链接（可选） |
| `NEWAPI_CA_FILE` | new-api 自签 CA（已有） |

systemd 可用 `EnvironmentFile=%h/.config/opencode/newapi-alert.env`（0600），避免把授权码写进 unit 文件。

### 7.3 校验

- `sampleIntervalMs`：15000–300000，默认 30000。
- `rpmMultiplier` / `tpmMultiplier`：1.0–20。
- `rpmFloor`：0–1,000,000；`tpmFloor`：0–1,000,000,000。
- `baselineMinutes`：10–180；`baselineGuardMinutes`：0–10 且小于 baseline。
- `confirmSamples`：1–10；`exitSamples`：1–20。
- `cooldownMinutes`：1–1440；`reminderMinutes`：0–1440；`maxReminders`：0–10。
- 邮箱：`^[^@\s]+@[^@\s]+\.[^@\s]+$`，长度 ≤254，拒绝 CR/LF。
- 端口：1–65535；`secure=true` 时默认 465；`secure=false` 时 587 且必须 STARTTLS。
- `quietHours`：`HH:MM`，允许跨午夜。
- 保存时如果 `enabled=true` 但邮件未配置，允许保存但返回 warning；UI 标红。

### 7.4 `newapi-alert-state.json`

```json
{
  "version": 1,
  "connectionHash": "a1b2c3d4e5f6",
  "phase": "firing",
  "phaseSince": 1765352530000,
  "pendingCount": 0,
  "exitCount": 0,
  "alert": {
    "id": "alert-1765352530000-abc123",
    "startedAt": 1765352530000,
    "baseRpm": 28,
    "baseTpm": 5441416,
    "triggerRpm": 56,
    "triggerTpm": 7617982,
    "peakRpm": 67,
    "peakTpm": 8200000,
    "reminders": 1,
    "lastEmailAt": 1765352530000
  },
  "cooldownUntil": 0,
  "silenceUntil": 0,
  "lastSample": { "t": 1765352530000, "rpm": 67, "tpm": 8200000, "quota": 1234567, "ok": true },
  "baseline": { "ready": true, "rpm": 28, "tpm": 5441416, "samples": 56 },
  "usage": { "day": "2026-12-09", "quota": 162676500, "usd": 325.353, "at": 1765352500000 },
  "outbox": [],
  "events": [],
  "stats": { "day": "2026-12-09", "emails": 1, "errors": 0 }
}
```

- `connectionHash`：`sha256(baseUrl)[0:12]`；baseUrl 变化时清空基线/阶段，重新预热。
- `events` 只留最近 100 条；完整审计在 `newapi-alert.log`。
- 状态写失败不能阻塞采样；记错误，下一轮重试。

---

## 8. 接口设计

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/api/alerts/status` | 配置（脱敏）、当前值、基线、阈值、阶段、outbox、最近事件、邮件状态 |
| `POST` | `/api/alerts/config` | 保存配置（部分字段） |
| `POST` | `/api/alerts/test-connection` | 调 `/api/status` + `/api/log/stat`，返回版本、quota_per_unit、样本、语义 |
| `POST` | `/api/alerts/test-email` | 用当前 SMTP 配置发测试邮件（限流 1 次/分钟） |
| `POST` | `/api/alerts/check` | 立即采样 + 判定；默认不真发，返回决策 |
| `POST` | `/api/alerts/silence` | 静音 N 分钟 |
| `GET` | `/api/alerts/series?hours=24` | 图表采样（降采样到 ≤240 点） |
| `GET` | `/api/alerts/events?limit=50` | 最近事件 |
| `POST` | `/api/alerts/outbox/:id/retry` | 手动重发失败邮件（可选） |

所有写接口沿用现有 `sameOrigin(req)` 校验；在启用登录时由会话保护。**上游 new-api 的 401 不能原样返回 401**（前端会误判控制台会话过期），要映射为 400，并带 `code`/`hint`，和现有 `handleGuard` 一致。

### 8.1 `GET /api/alerts/status` 示例

```json
{
  "ok": true,
  "enabled": true,
  "dryRun": false,
  "connection": {
    "mode": "guard",
    "baseUrl": "https://api.comum.top",
    "patMasked": "nap_****abcd",
    "version": "v1.0.0-rc.40",
    "quotaPerUnit": 500000,
    "semantics": "last60s"
  },
  "now": { "at": 1765352530000, "rpm": 67, "tpm": 8200000, "quota60s": 1234567 },
  "baseline": { "ready": true, "rpm": 28, "tpm": 5441416, "samples": 56, "minutes": 30 },
  "thresholds": { "rpm": 56, "tpm": 7617982, "rpmRatio": 2.39, "tpmRatio": 1.51 },
  "usage": {
    "today": { "quota": 162676500, "usd": 325.353 },
    "lastHour": { "quota": 6170000, "usd": 12.34 }
  },
  "state": {
    "phase": "firing",
    "since": 1765352530000,
    "reminders": 1,
    "lastEmailAt": 1765352530000,
    "nextEmailAt": 1765356130000,
    "silenceUntil": 0
  },
  "email": {
    "configured": true,
    "host": "smtp.qq.com",
    "port": 465,
    "secure": true,
    "from": "you@qq.com",
    "to": ["you@qq.com"],
    "lastTestAt": 1765352000000,
    "lastError": ""
  },
  "recent": [
    { "at": 1765352530000, "type": "alert", "level": "P2", "rpm": 67, "tpm": 8200000, "email": "sent" }
  ]
}
```

### 8.2 错误码

| 场景 | HTTP | `code` | UI 提示 |
|---|---:|---|---|
| PAT 401 | 400 | `PAT_INVALID` | PAT 无效/过期，重新创建 |
| 缺 scope/路由未声明 | 400 | `LOG_SCOPE` | 给 PAT 勾选「日志 → 查看」（`log:read`） |
| 404 | 400 | `STAT_UNSUPPORTED` | 实例版本过旧，缺少 `/api/log/stat` |
| 网络失败 | 400 | `NETWORK` | DNS/代理/防火墙；沿用 guard 的中文错误 |
| SMTP 535 | 400 | `SMTP_AUTH` | 授权码错误/未开 SMTP |
| SMTP 550 | 400 | `SMTP_RECIPIENT` | 收件人不存在/被拒 |
| 采样过频 | 429 | `RATE_LIMIT` | 稍后再试 |

---

## 9. 前端设计

### 9.1 设置抽屉改造

现有「设置」是单页“渠道恢复”。建议改成两个页签，复用现有 `drawer` / `dsec` / `fld` / `switch` / `btn` 样式：

```text
设置
├─ 渠道恢复        （现有内容不动）
└─ 流量告警        （新增）
   ├─ 状态卡：当前 RPM/TPM、基线、倍数、阶段、上次邮件
   ├─ 连接：复用渠道恢复 / 独立 PAT；[测试读取]
   ├─ 规则：启用、演练、RPM 倍数/下限、TPM 倍数/下限、连续次数、冷却、提醒、静音时段
   ├─ 邮件：SMTP host/port/加密/账号/授权码/From/To；[发送测试邮件]
   ├─ 日报：启用、时间
   └─ 最近事件表：时间/级别/当前值/基线/邮件状态
```

顶部工具栏增加一个小圆点 `#alertDot`：

- 灰：未启用；
- 绿：normal；
- 黄：pending/warmup；
- 红：firing 或连续采样错误。

### 9.2 状态卡

```text
┌────────────────────────────────────────────────────────────┐
│ 流量告警   ● firing 12:34                 [立即采样] [静音] │
│ RPM  67  ▲ 2.4×     基线 28      触发 56                   │
│ TPM  8.2M ▲ 1.5×    基线 5.44M   触发 7.62M                │
│ 今日用量 $325.35    近 1 小时 $12.34    上次邮件 15:42      │
│ [24h RPM/TPM 曲线，虚线为触发线]                            │
└────────────────────────────────────────────────────────────┘
```

曲线用内联 SVG/canvas，无第三方库；两条线（RPM 蓝、TPM 橙），双 Y 轴或归一化；阈值虚线；悬停显示时间/值。数据来自 `/api/alerts/series?hours=24`。

### 9.3 文案要点

- “RPM/TPM 是 new-api **最近 60 秒**的实时值，不是时间范围平均值。”
- “启用后每 30 秒请求一次 new-api 统计接口；这是面板**唯一**的后台轮询，不请求 OpenCode 额度接口。”
- “先保持演练模式 24 小时，确认误报率后再打开真实发送。”
- “QQ/163 请填**授权码**，不是登录密码；授权码只保存在本机，页面不回显。”
- “PAT 需要 `log:read`；复用渠道恢复的 PAT 时请确认已勾选日志权限。”
- “日志在请求结束后才写入，长流式请求可能延迟；告警是事后通知，不是实时门禁。”

### 9.4 交互

- 打开抽屉时 `GET /api/alerts/status`；抽屉打开期间每 15 秒刷新一次（仅状态卡/事件，不动表单）。
- 保存配置：`POST /api/alerts/config`，成功后 toast；失败显示字段错误。
- “测试读取”：显示版本、`quota_per_unit`、当前样本、`semantics`；失败给出 403/404 的具体指引。
- “发送测试邮件”：按钮进入 loading，成功显示 SMTP 延迟；失败显示 `code` + 原因；1 分钟内禁用。
- “立即采样”：调用 `/api/alerts/check`，默认 `send:false`；弹窗展示“命中/未命中/是否会发信”，避免误发。
- 所有表单控件加 `<label>`/`aria`；状态不能只靠颜色，配文字。

---

## 10. 代码改造清单

### 10.1 文件

| 文件 | 改动 | 说明 |
|---|---|---|
| `newapi-guard.js` | 导出 `requestJson`、`GuardError`、`normalizeBaseUrl`；可选增加 `request(method,path,body)` | 不改变现有行为；让告警复用 TLS/CA/错误处理 |
| `newapi-alert.js` | 新增（约 600 行） | 采样、基线、状态机、outbox、调度、配置 |
| `mailer.js` | 新增（约 350 行） | 零依赖 SMTP + MIME |
| `server.js` | 实例化 alerter、挂 `/api/alerts/*`、启动/停止、health、启动日志 | 约 100 行改动 |
| `public/index.html` | 设置抽屉加页签和告警面板 | 复用现有 class |
| `public/app.js` | 加载/保存/测试/曲线/事件/静音 | 约 300 行 |
| `public/styles.css` | tabs、状态卡、曲线、级别徽章 | 约 100 行 |
| `package.json` | 可选 `"test": "node --test"` | 不新增依赖 |
| `README.md` | 新增“流量告警”章节；更新数据来源/刷新方式/接口/隐私 | 文档 |
| `test/*.test.js` | 新增单测/集成测试 | 零依赖 `node:test` |

### 10.2 模块接口

```js
// newapi-alert.js
function createAlerter({
  dir,                 // 配置/状态目录
  getConnection,       // () => ({baseUrl, pat})，来自 guard 或 custom
  request,             // (conn, method, path, body) => Promise<json>，可注入 mock
  getStatus,           // () => Promise<json>，/api/status
  mailer,              // { send, verify, publicConfig }
  now,                 // () => Date.now()，测试注入
  logger,              // { info, warn, error }，默认写 newapi-alert.log
}) {
  return {
    start, stop,
    getStatus,         // 给 /api/alerts/status
    saveConfig,        // 校验 + 原子写 + 重启定时器
    sampleNow,         // 手动采样/判定
    testConnection,    // /api/status + /api/log/stat
    testEmail,         // 发测试邮件
    silence,           // 静音 N 分钟
    getSeries, getEvents,
  };
}
```

```js
// mailer.js
function createMailer(config) {
  return {
    verify(),                    // 连接 + AUTH + QUIT，不发信
    send({ subject, text, html, to, headers }), // 返回 {messageId, latencyMs}
    publicConfig(),              // 脱敏
  };
}
```

- `request` 默认用 `newapi-guard.js` 导出的 `requestJson({baseUrl, pat}, ...)`；这样 TLS/CA/超时/错误文案完全一致。
- `getConnection` 在 `mode=guard` 时读 guard 的私有配置。为了不暴露 PAT，给 guard 增加：
  ```js
  function connection() { return { baseUrl: config.baseUrl, pat: config.pat }; }
  ```
  只在服务端内部使用，不通过 API 返回。
- `getStatus` 走 `/api/status`，缓存 1 小时；失败时用默认 `quota_per_unit=500000` 并标 warning。

### 10.3 `server.js` 接入

```js
const { createAlerter } = require('./newapi-alert');
const { createMailer } = require('./mailer');

const alert = createAlerter({
  dir: process.env.NEWAPI_ALERT_DIR || path.dirname(ACCOUNTS_FILE),
  getConnection: () => guard.connection ? guard.connection() : null,
  request: ...,
  getStatus: ...,
  mailer: createMailer(...), // 配置变化时重建
});

// 路由
if (p === '/api/alerts/status') return sendJson(res, 200, alert.getStatus());
if (p.startsWith('/api/alerts/')) return await handleAlerts(req, res, p, url, alert);

// 启动
server.listen(PORT, HOST, () => {
  // ...
  alert.start();
  console.log('  alerts       : ' + (alert.getStatus().enabled ? '已启用' : '未启用（默认不后台轮询）'));
});
process.on('SIGTERM', () => { alert.stop(); server.close(() => process.exit(0)); });
```

- `handleAlerts` 仿照 `handleGuard`：`requireSameOrigin`、`readJsonBody`、错误映射。
- `/api/health` 增加 `alerts: { enabled, phase, lastSampleAt, lastError }`，不返回密码/PAT。
- 现有 `/api/guard/*` 完全不改；告警和渠道恢复互不影响。

### 10.4 测试

用 `node:test`（Node ≥22 自带），不引入依赖：

- `test/alert-detect.test.js`：状态机、基线、阈值、冷却、静音、重启。
- `test/mailer.test.js`：本地假 SMTP 服务器，验证 EHLO/STARTTLS/AUTH/DATA/点填充/中文主题。
- `test/alert-api.test.js`：mock new-api HTTP，压缩时间（`now` 注入），验证 30 秒采样→告警→outbox→发信、401/403/500、配额 0。
- `test/quote.test.js`：USD/CNY/TOKENS 换算、quota_per_unit 缺省。

---

## 11. 兼容性与版本

| 现象 | 原因 | 处理 |
|---|---|---|
| 404 `/api/log/stat` | 实例过旧，无统计接口 | 设置页提示“请升级 new-api”；一期不回退到原始日志 |
| 403 `scope_denied` | PAT 缺 `log:read` | 重新创建/编辑 PAT，勾选日志查看 |
| 403 `route_undeclared` | scoped PAT 的路由未声明 | 升级实例，或使用旧版 opaque PAT |
| 200 但无 `rpm/tpm` | 版本字段不兼容 | 显示“该实例不支持 RPM/TPM”，停用规则 |
| `quota=0` 但 rpm/tpm>0 | new-api 已知 GORM 扫描 bug（#7108） | 邮件显示“用量统计异常”，不影响 RPM/TPM 告警；提示升级 |
| `quota_per_unit` 缺失 | 旧版 `/api/status` | 用 500000 估算并标注 |
| RPM/TPM 忽略时间范围 | 当前 main 的“最近 60 秒”语义 | 固定 60 秒窗口采样；不要依赖历史回填 |

**语义探测**（可选，UI 显示）：

```text
past = stat(start=now-3600, end=now-600)
if past.rpm == 0 && past.tpm == 0 -> semantics = "last60s"
else -> semantics = "range"
```

探测要选**已知有流量**的过去时段；如果过去一小时本来就没请求，0 只能说明“没流量”，不能证明语义。无论哪种，当前判定都用 `start=now-60,end=now`，所以规则不受影响；探测只用于文案和排查。

---

## 12. 可靠性与运维

### 12.1 失败矩阵

| 故障 | 行为 |
|---|---|
| new-api 超时/5xx | 不判定；指数退避；连续 3 次失败或持续 10 分钟无成功采样，发一封“运维告警”，之后每小时最多一次 |
| PAT 401/403 | 停止判定；UI 红；发一次运维告警（带 403 的 scope 提示） |
| `/api/status` 失败 | 用缓存/默认 quota_per_unit；不阻塞采样 |
| SMTP 4xx | outbox 重试 3 次（1m/5m/15m） |
| SMTP 5xx | 永久失败；UI 显示原因；不重试 |
| 状态文件损坏 | 备份 `.corrupt.<ts>`；重建空状态；预热 10 分钟；期间不发信 |
| 进程重启 | 加载状态；firing 不立即重发；错过日报 6 小时内补发 |
| 时钟回拨/睡眠 | 清基线、预热；不告警 |
| 磁盘满 | 停止写采样，保留状态；UI/日志报错；不崩溃 |
| 双进程 | 锁文件阻止第二个告警实例 |

### 12.2 日志与健康

`newapi-alert.log`（NDJSON）示例：

```json
{"at":1765352530000,"type":"sample","rpm":67,"tpm":8200000,"quota":1234567,"baseRpm":28,"baseTpm":5441416,"latencyMs":85}
{"at":1765352530000,"type":"decision","phase":"firing","hit":true,"reason":"rpm+tpm","rpmTrigger":56,"tpmTrigger":7617982}
{"at":1765352531000,"type":"email","id":"alert-...","status":"sent","attempt":1,"latencyMs":420}
{"at":1765352600000,"type":"error","scope":"sample","message":"ETIMEDOUT"}
```

- 不记录 PAT/SMTP 密码/完整邮件正文；收件人只记数量或掩码。
- `/api/health` 增加 `alerts` 字段；`/healthz` 仍只返回 `{ok:true}`。
- 运维看 `journalctl --user -u opencode-dashboard -f`；文件日志用于审计。

### 12.3 systemd / 部署

现有用户级 systemd 服务已经常驻，告警模块随 `server.js` 启动即可，不需要新服务。建议：

```ini
# ~/.config/systemd/user/opencode-dashboard.service.d/alert.conf
[Service]
EnvironmentFile=%h/.config/opencode/newapi-alert.env
```

`newapi-alert.env`（0600）：

```bash
NEWAPI_ALERT_SMTP_PASSWORD=你的授权码
# DASHBOARD_PUBLIC_URL=https://dash.example.com
```

- 服务器出站需允许 SMTP host:465/587；很多云厂商封 25，不要用 25。
- 若服务器完全不能出 SMTP，改用 HTTP 邮件 API（`transport=resend`）或在本机跑一个小中继；不要在面板里关闭 TLS 校验。
- 时间同步：确保 NTP/chrony 正常；时区用 `Asia/Shanghai`。

### 12.4 运行手册

| 现象 | 排查 |
|---|---|
| 收不到测试邮件 | dryRun？SMTP host/port？授权码？From 是否等于账号？垃圾箱？ |
| 告警不触发 | 采样是否在跑（status.lastSampleAt）？基线是否 ready？是否静音/冷却/封顶？阈值是否太高？ |
| 告警太多 | 提高倍数/连续次数；加静音时段；检查批量任务；先回演练 |
| 重复邮件 | 是否双进程？重启是否在 firing？查看 outbox/alertId；SMTP 无去重，接受极少数重复 |
| DB 压力大 | 确认 fast 线只查 60 秒；slow 线改 15 分钟；不要每 30 秒查 24 小时 |
| 403 | PAT 加 `log:read`；确认管理员角色；看 `route_undeclared` |

---

## 13. 安全与隐私

- **密钥**：PAT、SMTP 授权码只落本机 0600；优先 env；API 只返回掩码；日志不打印。
- **收件人/主题头注入**：拒绝 CR/LF；地址正则校验；主题只包含数字、固定文案和已过滤的渠道名，渠道名做 RFC 2047 编码前先去掉控制字符。
- **HTML 注入**：渠道名、用户名、模型名来自 new-api，必须 `escapeHtml` 后再拼邮件 HTML。
- **SSRF**：new-api baseUrl 沿用现有 `normalizeBaseUrl`（只允许 https，http 仅 loopback）；SMTP host 是管理员配置，属于预期能力。
- **CSRF**：所有写接口 `sameOrigin`；启用登录时走会话；不要新增 CORS 通配。
- **速率限制**：测试邮件 1 次/分钟；`check` 1 次/5 秒；配置保存 10 次/分钟；防止被当成邮件炸弹。
- **隐私**：邮件包含用户名、渠道名、消费金额；如不希望外发，开启“最小化模式”（只发聚合，不含用户名/渠道名）。默认包含，因为排障需要。
- **审计**：每次告警记录 alertId、触发值、基线、阈值、邮件状态；保留 30 天。
- **权限**：告警 PAT 最小权限 `log:read`；不要复用有写渠道权限的 PAT 给告警（除非图省事且接受风险）。
- **公开部署**：面板默认只监听 127.0.0.1；公网必须启用内置登录/反代认证，否则 SMTP 配置会暴露给能访问面板的人。

---

## 14. 测试计划

### 14.1 用例

| # | 输入 | 期望 |
|---|---|---|
| 1 | 30 条基线 28/5.44M，然后 2 条 67/8.2M | 1 封 P2 邮件，90 秒内 |
| 2 | 单条 100/12M，下一条恢复 | 不发邮件（confirm=2） |
| 3 | 70/5.6M 持续 10 分钟 | 不发邮件；P3 事件 |
| 4 | 30/12M 持续 10 分钟 | 不发邮件；P3 事件 |
| 5 | 67/8.2M 持续 2 小时 | 1 封 + 2 封提醒（60/120 分钟），不超过 maxReminders |
| 6 | 恢复 4 条后 10 分钟再突增 | 冷却内不发；30 分钟后才可再发 |
| 7 | firing 中重启 | 不立即重发；下一提醒周期再发 |
| 8 | 静音 2 小时 | 只记录，不发；结束后若仍高位按提醒 |
| 9 | 夜间 P2 | 排队到 08:00 汇总；P1 立即 |
| 10 | 401/403 | 不刷告警；UI 红；运维邮件最多 1 封/小时 |
| 11 | SMTP 450 | outbox 重试；最终成功或失败可见 |
| 12 | SMTP 535 | 永久失败；UI 显示授权码错误 |
| 13 | `quota=0` | 邮件显示“用量异常”，RPM/TPM 告警正常 |
| 14 | 渠道名含 `<script>` | 邮件 HTML 转义，不执行 |
| 15 | 基线 <20 条（不足 10 分钟） | warmup，不发信 |
| 16 | 关闭 enabled | 定时器停止，new-api 请求数为 0 |
| 17 | 24 小时无流量 | 不发邮件（除非日报配置为“无流量也发”） |
| 18 | 时区跨日 | 日报统计昨日 00:00–24:00 正确 |

### 14.2 验收标准

1. `/api/alerts/status` 的当前值与同一分钟 new-api 面板一致（允许 1 个采样周期误差）。
2. 双突增合成序列在 90 秒内产生 1 封邮件；单指标/单次尖峰不产生。
3. 持续高位不按采样频率刷屏；提醒/冷却/封顶符合配置。
4. 重启、静音、演练、SMTP 失败都不会丢告警或崩溃。
5. 邮件在 QQ/Gmail 网页和手机端可读；纯文本可读；无密钥。
6. 用量换算与面板误差 ≤0.5%，或明确标注“估算/异常”。
7. 关闭告警后无后台请求（用 mock 计数验证）。
8. 403/404 错误文案能直接指导用户修复。
9. 采样文件 8 天自动清理；磁盘不会无限增长。
10. 代码不新增运行时依赖（除非明确选择 nodemailer/HTTP API）。

---

## 15. 实施计划

| 阶段 | 内容 | 产出 | 估时 |
|---|---|---|---|
| **P0 验证/采集** | 用 curl 核对接口；实现 sampler、baseline、state、`/api/alerts/status`、shadow 事件；UI 只读状态 | 能在面板看到实时 RPM/TPM/基线，事件只记录不发信 | 1 天 |
| **P1 邮件/演练** | `mailer.js`、测试连接/测试邮件、outbox、dryRun、日报 | 能收到测试邮件；演练告警可在 UI 看到“本应发送” | 1 天 |
| **P2 真实告警** | 打开真实发送；静音/冷却/提醒；README；上线观察 | 双突增真实发信；误报可调 | 0.5–1 天 |
| **P3 增强（可选）** | 按渠道/用户规则、绝对上限、Webhook、恢复邮件、维护窗口 | 更细粒度 | 1–2 天 |

**上线节奏**：

1. 第 1 天：只读影子模式，观察 24 小时；确认 RPM/TPM 与面板一致、无采样空洞。
2. 第 2 天：配置 SMTP，发测试邮件；保持 dryRun，观察 24 小时误报。
3. 第 3 天：打开真实发送；先只发给自己；一周后按需加收件人。
4. 每周复盘：告警次数、误报原因、阈值调整；目标 ≤3 封/天。

---

## 16. 风险与备选

| 风险 | 可能性 | 影响 | 缓解 |
|---|---|---|---|
| RPM/TPM 语义随版本变化 | 中 | 阈值失真 | 固定 60 秒窗口；启动探测；锁版本；文档标注 |
| PAT 权限/路由不匹配 | 中 | 采不到数 | 测试连接给出 403 指引；独立 `log:read` PAT |
| SMTP 被封/授权码错 | 中 | 收不到邮件 | 465/587；测试邮件；HTTP API 备选；outbox 可见 |
| 误报（批量任务） | 高 | 告警疲劳 | 先演练；倍数/下限；静音时段；维护窗口 |
| 告警风暴 | 低 | 邮箱被刷 | 状态机 + 冷却 + 提醒上限 + 每日封顶 + 合并 |
| 面板不常开 | 高（本机） | 漏采样 | 部署到 Ubuntu 常驻；健康检查；启动补采样 |
| DB 压力 | 低 | 影响 new-api | fast 只查 60 秒；slow 5–15 分钟；单飞/退避 |
| 零依赖 SMTP 边界 bug | 中 | 发信失败 | 假 SMTP 单测；真实邮箱测试；可替换 nodemailer |
| 邮件被判垃圾 | 中 | 漏看 | 用服务商 SMTP；From 一致；SPF/DKIM；纯文本+HTML；少链接 |
| 敏感信息外发 | 低 | 隐私 | 最小化模式；收件人白名单；不包含 Key |

**备选**：

- 如果不想维护 SMTP：`mailer.js` 同接口实现 `transport=resend`，用 HTTP API；配置多一个 API Key。
- 如果实例版本没有 `/api/log/stat`：回退到 `/api/log/` 原始日志，按 60 秒窗口 `count`/`sum(tokens)`；代价是分页、延迟、DB 压力，放二期。
- 如果只要“每天一封报表”而不需要实时告警：去掉状态机，只保留 slow 采样 + 日报，1 天可完成。

---

## 17. 需要确认的决策

| # | 问题 | 默认建议 |
|---|---|---|
| 1 | 用哪个邮箱收信/发信？QQ、163、Gmail、企业邮？ | QQ 邮箱 + 授权码；`smtp.qq.com:465` |
| 2 | 复用渠道恢复的 PAT，还是单独建 `log:read` PAT？ | 单独建，最小权限；若复用，先确认有 `log:read` |
| 3 | 默认阈值 `RPM 2.0× / TPM 1.4×`、下限 `20 / 1M` 是否接受？ | 先按默认跑 3–7 天影子，再按 p99 调 |
| 4 | 一期只要全局，还是也要按渠道/用户？ | 一期全局；二期按渠道 |
| 5 | 日报要吗？几点？ | 要，09:00；不要可关 |
| 6 | 面板跑在本机还是 Ubuntu 服务器？ | 服务器 24/7；本机只能开机时告警 |

确认后即可按 P0/P1 开始实现；不改 new-api，也不影响现有 `newapi-guard` 的渠道恢复逻辑。

---

## 附录 A：邮件正文 HTML 结构（简化）

```html
<div style="max-width:640px;margin:0 auto;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#1f2937">
  <div style="padding:16px 20px;background:#fff7ed;border-left:4px solid #f59e0b">
    <div style="font-size:12px;color:#b45309;letter-spacing:.08em">NEWAPI TRAFFIC ALERT · P2</div>
    <h2 style="margin:6px 0 0;font-size:20px">RPM 与 TPM 同时突增</h2>
    <div style="font-size:13px;color:#6b7280;margin-top:4px">2026-12-09 15:42:10 +08:00 · 已持续 2 分钟</div>
  </div>
  <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
    <tr style="background:#f9fafb;color:#6b7280;text-align:left">
      <th style="padding:8px 10px">指标</th><th style="padding:8px 10px">当前</th>
      <th style="padding:8px 10px">基线(30m)</th><th style="padding:8px 10px">触发线</th>
      <th style="padding:8px 10px">倍数</th>
    </tr>
    <tr><td style="padding:8px 10px">RPM</td><td style="padding:8px 10px"><b>67</b></td><td style="padding:8px 10px">28</td><td style="padding:8px 10px">56</td><td style="padding:8px 10px">2.4×</td></tr>
    <tr><td style="padding:8px 10px">TPM</td><td style="padding:8px 10px"><b>8,200,000</b></td><td style="padding:8px 10px">5,441,416</td><td style="padding:8px 10px">7,617,982</td><td style="padding:8px 10px">1.5×</td></tr>
  </table>
  <p style="font-size:14px;line-height:1.6">今日用量 <b>$325.35</b>（quota 162,676,500）· 近 1 小时 $12.34</p>
  <p style="font-size:14px;line-height:1.6">主要渠道：opencode_28 (#58) 42%；opencode_39 (#66) 31%<br>主要用户：zlzhkrk11 38%；牛大 27%</p>
  <p style="font-size:12px;color:#6b7280;line-height:1.6">RPM/TPM 为 new-api 最近 60 秒实时值，不是时间段平均值。日志在请求结束后写入，长流式请求可能延迟。</p>
  <p style="font-size:12px;color:#6b7280">告警 ID：alert-1765352530000-abc123</p>
</div>
```

## 附录 B：参考

- [new-api controller/log.go](https://github.com/QuantumNous/new-api/blob/main/controller/log.go)：`GetLogsStat` 返回 `data.{quota,rpm,tpm}`。
- [new-api model/log.go](https://github.com/QuantumNous/new-api/blob/main/model/log.go)：`SumUsedQuota` 的 60 秒 RPM/TPM 查询、`type=2`、quota 区间过滤。
- [new-api router/api-router.go](https://github.com/QuantumNous/new-api/blob/main/router/api-router.go)：`/api/log/stat` 挂在 `AdminAuth`。
- [new-api service/access_token_scope.go](https://github.com/QuantumNous/new-api/blob/main/service/access_token_scope.go)：`log:read` scope。
- [new-api PR #7774](https://github.com/QuantumNous/new-api/pull/7774)：日志导出接口与 PAT `log:read` 的说明。
- [new-api PR #7108](https://github.com/QuantumNous/new-api/pull/7108)：`/api/log/stat` quota 为 0 的已知问题。
- [New API 文档](https://docs.newapi.ai/)：面板与访问令牌。
- [RFC 3834](https://www.rfc-editor.org/rfc/rfc3834)：`Auto-Submitted`，避免自动回复。
- [QQ 邮箱 SMTP 帮助](https://service.mail.qq.com/detail/0/75)：授权码与 `smtp.qq.com`。
- [Nodemailer](https://nodemailer.com/)：如果不想自己维护 SMTP，可替换 `mailer.js`。

---

> 结论：这个需求可以在现有面板里以**独立模块**实现，不影响渠道恢复；关键不是“调接口”，而是**接受 RPM/TPM 是 60 秒实时值**，用持续采样 + 中位数基线 + AND 规则 + 状态机，才能做到“突增时发一封有用的邮件，而不是每 30 秒刷一封”。
