# New API 渠道独占（一渠道一用户）监控与治理方案

> 状态：设计稿 v1 · 2026-12-09
> 对象：`api.comum.top` 上的 New API（QuantumNous/new-api）实例
> 载体：本仓库 `opencode-dashboard`（只做设计，不改现有代码）
> 目标：**任意时刻，一个渠道最多只服务一个用户**；可监控、可审计、可回滚。

---

## 0. TL;DR

New API **没有**“用户 ↔ 渠道”的直接绑定，只有“用户 → 分组 → 渠道”的间接路由（`users.group` 单值，`channels.group` 为 CSV，`abilities` 表把三者展开成路由索引）。因此“一渠道一用户”只能表达成一条**配置不变量**：

> 每个渠道只属于一个分组；这个分组里最多只有一个用户。

建议采用**两层架构**，缺一不可：

| 层 | 作用 | 手段 | 时效 |
|---|---|---|---|
| **预防层（路由层）** | 让第二个用户根本路由不到该渠道 | 一人一分组 + 渠道单分组 + 关闭 Auto/跨组重试/可选分组/特殊分组 | 实时、强一致 |
| **检测层（监控层）** | 发现配置漂移、实际流量越界、归属缺失 | 增量拉取 new-api 日志 + 配置审计 + 告警/自动处置 | 秒级～分钟级，事后 |

> 关键认知：**日志监控是事后审计，不是实时门禁**。日志在请求结束后才落库，长流式请求甚至要等结束；能实时阻断的只有路由层的分组隔离。二者必须配合，不能只做其一。

---

## 1. 背景与目标

### 1.1 现状

截图中的“通用日志”页面（2026-12-09 00:00–16:27，20,298 条，RPM 28，TPM 3.79M）已经能直接看到：同一个渠道（如 `#66 opencode_39`、`#58 opencode_28`）被多个用户（`zlzhkrk11`、`牛大`、`ke`）和多个令牌同时使用。

这带来四个问题：

1. **额度串用**：OpenCode Go 的 5 小时 / 周 / 月窗口是账号级的，A 的流量会消耗 B 的额度。
2. **限流互相踩踏**：同一账号的 RPM/TPM 被多人分摊，高峰期互相 429。
3. **成本无法归因**：日志里渠道与用户是多对多，账单/对账说不清。
4. **合规风险**：账号共享/转售不符合上游服务条款。

### 1.2 目标

- **G1** 任一渠道，在任意时间窗口内，最多只有一个 new-api 用户产生消费日志。
- **G2** 能实时/准实时发现“配置漂移”（渠道被加进多个分组、用户被加进多个分组、旁路开关被打开）。
- **G3** 能发现“流量越界”（非归属用户实际打到了该渠道）。
- **G4** 处置可配置：只告警 / 自动修配置 / 自动隔离渠道 / 封令牌；默认演练。
- **G5** 全量审计、可回滚、迁移可分批。

### 1.3 非目标

- 不做“真人身份”校验：同一用户把 Key 给多人用，网关视角仍是同一个用户，本方案检测不到，也不承诺。
- 不做内容审核、计费、支付。
- 不替代现有 `newapi-guard` 的“额度耗尽自动禁用渠道”逻辑，两者是并行的控制器，需要定义优先级（见 §8.4）。
- 一期不改 new-api 源码；只有 M3“并发互斥”模式才需要 fork（见 §3）。

### 1.4 名词

| 名词 | 含义 |
|---|---|
| 渠道 Channel | new-api 里的上游连接定义（`channels.id`），如 `#66 opencode_39` |
| 用户 User | new-api 的用户账号（`users.id`），不是令牌 |
| 令牌 Token | 用户创建的 API Key（`tokens.id`），一个用户可有多个 |
| 分组 Group | 路由标签。用户一个（单值），渠道多个（CSV），`abilities` 按 (group, model, channel) 展开 |
| 归属 Owner | 本方案为渠道指定的唯一用户 |
| 租约 Lease | “渠道 → 归属用户”的持久化记录，带 fencing 版本号 |
| 违规 Violation | 配置不变量被破坏，或实际流量越过归属 |

---

## 2. 核心结论

1. **用分组做隔离，不要用日志做门禁。** 把“一渠道一用户”翻译成“每组最多一个用户 + 每渠道只属一组”，New API 原生就会把第二个用户挡在路由之外，零延迟、无额外代理。
2. **日志监控只做三件事**：发现配置漂移、发现实际越界、补齐归属（bootstrap）。
3. **一人一分组**：`u_<user_id>`；该用户的渠道 `group` 只填这一个组；该用户 `group` 也只填这一个组。
4. **必须同时关掉四条旁路**：Auto 分组、跨组重试、用户可选分组、特殊可用分组。否则“单组”只是表面功夫。
5. **默认只读**：先跑 7 天只读审计，确认误报率，再逐级打开自动处置。
6. **监控落在本仓库**：复用 `newapi-guard` 已有的 new-api 客户端、PAT、同源校验和 SSE 推送，新增一个“渠道独占”页签与一组 `/api/lease/*` 接口。

---

## 3. 方案选型

“最多一个用户使用”有三种语义，落地成本完全不同：

| 语义 | 定义 | 原生分组能否实现 | 需要改 new-api？ | 适用 |
|---|---|---|---|---|
| **M1 永久归属**（推荐） | 渠道长期只属于一个用户，直到人工改派 | ✅ 能，强一致 | 否 | OpenCode Go 账号按人分配、按人计费 |
| **M2 时间片租约** | 渠道同一时刻只租给一个用户，空闲 TTL 后可改派 | ✅ 能，改派=改 `channels.group` | 否 | 渠道少于用户，需要错峰共享 |
| **M3 并发互斥** | 允许多用户轮流用，但同一瞬间只允许一个在途请求 | ❌ 不能 | 是（fork 路由层加锁/队列） | 只关心“别同时打满”，不关心归属 |

**推荐 M1**：与 OpenCode Go 的账号级额度模型一致，迁移最简单，语义最清晰。M2 可作为后续“渠道不够分”时的扩展；M3 不建议（要维护 fork，且流式长请求会让锁的粒度非常难看）。

三种实现路径的对比：

| 路径 | 做法 | 优点 | 缺点 |
|---|---|---|---|
| **A. 原生分组 + 配置审计**（推荐） | 一人一组、渠道单组；定时审计配置 | 零延迟、无代理、流式无感、无额外故障点 | 依赖 new-api 分组语义；改派要动配置；分组倍率需维护 |
| **B. 日志监控 + 自动处置**（必做，与 A 配合） | 轮询 `/api/log/`，算渠道-用户矩阵，告警/隔离 | 能看到“实际发生了什么”；能发现误配与共享 | 事后；日志延迟；API 有性能成本；单条请求挡不住 |
| **C. 反代/分叉**（仅 M3 需要） | 在 new-api 路由层加“渠道锁” | 真正并发互斥 | 要 fork 或写代理；升级成本高；流式/重试/多 Key 都要改 |

**结论：A 做门禁，B 做监控，C 不做。** 如果未来业务上必须 M3，再单独立项评估 fork。

---

## 4. 预防层：分组隔离设计

### 4.1 不变量（Invariants）

记 `C` 为渠道集合，`U` 为用户集合，`G(c)` 为渠道 c 的分组集合，`g(u)` 为用户 u 的分组，`T(u)` 为用户 u 的令牌集合。

| 编号 | 不变量 | 说明 |
|---|---|---|
| **I1** | `∀c ∈ C: |G(c)| = 1` | 渠道只能属于一个分组（禁止 `default,vip` 这种 CSV 多组） |
| **I2** | `∀c ∈ C: |{u ∈ U \| g(u) ∈ G(c)}| ≤ 1` | 一个渠道的分组里最多一个用户 |
| **I3** | `∀u ∈ U, ∀t ∈ T(u): t.group = ∅ ∨ t.group = g(u)` | 令牌只能继承用户分组，不能自选别的组 |
| **I4** | `autoGroup = false ∧ crossGroupRetry = false ∧ 用户可选分组 = ∅ ∧ 特殊可用分组 = ∅` | 关闭所有会“跨组”的旁路 |
| **I5** | `∀c ∈ C: lease[c] 存在 ∧ lease[c].user ∈ {u \| g(u) ∈ G(c)}` | 每个有流量的渠道都有唯一归属，且归属与配置一致 |
| **I6** | 所有写操作带 `fencing` 版本号并写事件日志 | 并发改派可检测、可审计 |

> I2 允许“分组里 0 个用户”（空闲渠道池），但**不允许 2 个及以上**。I2 + I1 合起来就是“一渠道一用户”的充要条件。

### 4.2 为什么这四条旁路必须关

New API 的隔离不是“单组即隔离”，下面四类配置会让第二个用户绕过：

1. **渠道多分组**：`channels.group = "u_1,u_2"`，则用户 1、2 都能路由到它。→ I1。
2. **用户同组**：两个用户都在 `default` 组，而渠道也在 `default`。→ I2。
3. **Auto 分组 / 跨组重试**：令牌分组填 `auto` 时，new-api 会挑任意可用分组；请求失败时也可能换组重试。→ I4。
4. **用户可选分组 / 特殊可用分组**：用户可在建令牌时选择“额外可用”的分组，等于给自己开新入口。→ I4。

这四点在社区 issue 里被明确列为“严格隔离”的缺口（见 §13 参考 2）。

### 4.3 配置步骤（每个用户一次）

以用户 `u`（`user_id = 12`，用户名 `zlzhkrk11`）为例：

1. **建组**：确定分组名 `u_12`。New API 的分组是字符串，不需要预先“建表”，第一次被引用即存在；同时在「分组倍率」里补 `u_12` 的倍率（沿用原分组倍率，通常 1）。
2. **绑定渠道**：对归属 u 的每个渠道 c，`GET /api/channel/{id}` 取全量 → 改 `group = "u_12"` → `PUT /api/channel/` 合并写回（**不要只发 `{id, group}`，避免覆盖其他字段**）。
3. **改用户分组**：`PUT /api/user/`，`{ id: 12, group: "u_12" }`。
4. **清理令牌分组**：对该用户所有令牌 `PUT /api/token/`，`group = ""`（继承用户组）。若版本不支持管理员改令牌分组，则在用户侧要求“不选组”，并在审计里把非空且不等于用户组的令牌标为 V4。
5. **关闭旁路**：系统设置里关闭 Auto 分组、跨组重试；清空“用户可选分组”“特殊可用分组”；检查渠道没有多分组。
6. **验证**：
   - 用 u 的令牌请求任一模型 → 日志 `channel` 必须 ∈ u 的渠道集合。
   - 用另一个用户 v 的令牌请求同一模型 → 必须**不落**在 u 的渠道；返回“无可用渠道”或落到 v 自己的渠道都算通过。
   - 检查 `abilities`：`SELECT group, model, channel_id FROM abilities WHERE channel_id IN (u 的渠道)`，`group` 只能有 `u_12`。

### 4.4 迁移方案（存量共享渠道怎么切）

存量是“多对多”，必须切。按下面五步走，可分批、可回滚：

**Phase 0 · 盘点（1–2 天）**

- 拉全量渠道：`GET /api/channel/?p=1&page_size=100`（id、name、group、models、status、priority、weight）。
- 拉全量用户：`GET /api/user/?p=1&page_size=100`（id、username、group、role、status）。
- 拉最近 7–30 天消费日志，按 `channel_id` 聚合用户集合、请求数、费用、最近使用时间。
- 产出三张表：
  - **共享矩阵**：每个渠道被哪些用户用过，谁是主用户（请求量/费用最大）。
  - **候选归属**：主用户即候选 owner；无流量的渠道进空闲池。
  - **无渠道用户**：没有任何渠道可分的用户，需要产品决策（扩容 / 排队 / 白名单共享池）。

**Phase 1 · 只读监控（与 Phase 0 并行）**

- 先上“只读审计”：只算不变量、只出报告、只告警，**不改任何配置**。
- 用 7 天数据校准窗口 W、误报率、告警去重。

**Phase 2 · 试点（2–3 天）**

- 选 1 个用户、1–2 个渠道，按 §4.3 改。观察 24 小时：
  - 该用户请求正常；
  - 其他用户不再落到该渠道；
  - 监控 0 条 V2（流量越界）。

**Phase 3 · 全量（1 周）**

- 按“用户批次”改：每批 5–10 人，改完观察 1 小时再下一批。
- 每批前快照：`channel_id → 旧 group CSV`、`user_id → 旧 group`。
- 每批后跑一次配置审计 + 抽样请求。

**Phase 4 · 收口**

- 新用户/新渠道走“分配”流程（见 §7.3），不再手工改。
- 每周自动审计一次，漂移即告警。

**回滚**：任何一批失败，用快照把 `channel.group` 和 `user.group` 写回；令牌分组一并恢复；监控里标记该批次回滚原因。

### 4.5 分组倍率与计费

一人一分组会影响 new-api 的“分组倍率”：原来可能用 `default/vip` 做价格分层，现在每个用户一个组，倍率必须逐个复制。

- 如果价格分层简单（所有人同价），`u_*` 组倍率统一为 1，无影响。
- 如果价格分层复杂，建议**不要**为了隔离牺牲计费模型：把“价格分层”落到别处（模型价格/令牌限额），分组只承担路由隔离。
- 迁移后做一次对账：抽 10 个用户，比较迁移前后的 `quota` 计算是否一致。

---

## 5. 检测层：日志监控设计

### 5.1 数据源

| 数据 | 接口 | 权限 | 用途 |
|---|---|---|---|
| 消费日志 | `GET /api/log/`（管理员） | `log:read` | 渠道-用户矩阵、越界检测 |
| 日志搜索 | `GET /api/log/search?keyword=` | `log:read` | 按请求 ID 回溯（可选） |
| 渠道列表 | `GET /api/channel/?p=&page_size=` | `channel:read` | 配置审计（group/status/models） |
| 用户列表 | `GET /api/user/?p=&page_size=` | `user:read` | 配置审计（group/role/status） |
| 系统选项 | `GET /api/option/` | `option:read` | 审计 Auto/重试/可选分组等开关 |
| 日志统计 | `GET /api/log/stat` | `log:read` | 对账（可选，不做主链路） |

> 端点与字段以 QuantumNous/new-api v1.0.0-rc 系列为参考；不同版本参数名可能略有差异，落地前用实际实例核对。日志响应同时兼容 `data.items` 与 `data` 数组两种形态（现有 guard 已做兼容）。

**日志关键字段**（以实际返回为准）：

| 字段 | 含义 | 用途 |
|---|---|---|
| `id` | 日志主键 | 去重、游标 |
| `created_at` | 请求结束时间（Unix 秒） | 时间窗口 |
| `use_time` | 请求耗时（秒） | 反推 `started_at` |
| `type` | 日志类型（2=消费，5=错误） | 只取消费 |
| `user_id` / `username` | 用户 | 归属判定 |
| `token_id` / `token_name` | 令牌 | 令牌越权审计 |
| `channel` / `channel_name` | 渠道 ID / 名称 | 归属判定（**用 ID，不用名称**） |
| `model_name` | 模型 | 诊断 |
| `quota` / `prompt_tokens` / `completion_tokens` | 费用/token | 排序、主用户判定 |
| `request_id` / `upstream_request_id` | 请求 ID | 重试去重（版本支持时） |
| `group` | 日志所属分组 | 诊断 |

### 5.2 采集策略

- **增量 + 重叠窗口**：每 `interval=10s` 拉一次 `start_timestamp = now - 60s`，按 `id` 去重。重叠 60 秒覆盖“日志晚到/分页漏读”。以截图当天 20,298 条 / 16.5 小时 ≈ 0.34 条/秒 计算，10 秒窗口只有约 3–5 条，成本可忽略。
- **分页**：`page_size=100`，按 `p` 翻页直到不足 100 条；单轮最多 10 页（防止异常暴涨打爆）。
- **游标**：记录 `last_log_id` + `last_seen_at`。重启后从 `last_seen_at - overlap` 重放，不依赖“日志一定连续”。
- **全量对账**：每天凌晨跑一次“过去 24 小时全量重算”，与增量结果比对，修正漏读/重复。
- **限流与退避**：单飞（同一时刻只允许一个采集任务）；429/5xx 指数退避；PAT 401 停止采集并告警；连续失败 3 次降级为“只读缓存”。
- **只读优先**：一期只读；写操作（改派/隔离）全部走人工确认或独立开关。

> 备选：直连 new-api 的只读数据库（`logs` 表）做回填/对账。优先级低于 API：耦合 schema、要 DB 凭据。只有日志 API 性能撑不住时才上。

### 5.3 状态模型

监控侧维护“渠道租约”状态。单实例用 JSON 文件（与现有 guard 一致），多实例/要 SQL 查询时用下面 DDL（设计示意，不是本期实现）：

```sql
-- 渠道租约：一个渠道一行
CREATE TABLE channel_lease (
  channel_id    INT          PRIMARY KEY,
  channel_name  VARCHAR(120) NOT NULL DEFAULT '',
  user_id       INT          NOT NULL,
  username      VARCHAR(64)  NOT NULL DEFAULT '',
  group_name    VARCHAR(64)  NOT NULL,              -- 该渠道当前所在分组
  mode          VARCHAR(16)  NOT NULL DEFAULT 'dedicated', -- dedicated | lease
  state         VARCHAR(16)  NOT NULL DEFAULT 'leased',    -- leased | draining | free | quarantined
  fencing       BIGINT       NOT NULL DEFAULT 0,           -- 每次改派 +1
  leased_at     DATETIME(3)  NOT NULL,
  last_seen_at  DATETIME(3)  NULL,
  expires_at    DATETIME(3)  NULL,                  -- M1 为 NULL
  updated_at    DATETIME(3)  NOT NULL,
  KEY idx_user (user_id),
  KEY idx_state (state)
);

-- 事件：只追加，不更新
CREATE TABLE channel_lease_event (
  id           BIGINT AUTO_INCREMENT PRIMARY KEY,
  channel_id   INT          NOT NULL,
  user_id      INT          NOT NULL DEFAULT 0,
  kind         VARCHAR(24)  NOT NULL,   -- violation | assign | release | quarantine | config-drift | rollback
  severity     VARCHAR(8)   NOT NULL DEFAULT 'P2',
  detail       JSON         NULL,
  log_id       BIGINT       NULL,
  request_id   VARCHAR(64)  NULL,
  actor        VARCHAR(64)  NOT NULL DEFAULT 'monitor',
  created_at   DATETIME(3)  NOT NULL,
  KEY idx_channel_time (channel_id, created_at),
  KEY idx_kind_time (kind, created_at)
);

-- 采集游标
CREATE TABLE log_cursor (
  name          VARCHAR(32) PRIMARY KEY,
  last_log_id   BIGINT      NOT NULL DEFAULT 0,
  last_seen_at  DATETIME(3) NOT NULL,
  updated_at    DATETIME(3) NOT NULL
);
```

单实例 JSON 形态（与 `newapi-guard-state.json` 同目录）：

```json
{
  "version": 1,
  "cursor": { "lastLogId": 0, "lastSeenAt": 0 },
  "channels": {
    "58": {
      "userId": 12, "username": "zlzhkrk11", "group": "u_12",
      "mode": "dedicated", "state": "leased", "fencing": 3,
      "leasedAt": 0, "lastSeenAt": 0, "expiresAt": null
    }
  },
  "seen": { "58": { "12": 0 } }
}
```

事件写 `channel-lease.log`（NDJSON，0600），与 `newapi-guard.log` 同级。

### 5.4 检测算法

```
每轮（增量）：
  1. 拉取 [now-60s, now] 的消费日志，按 id 升序去重
  2. 对每条日志 L：
       c = L.channel_id, u = L.user_id, t = L.created_at
       started = t - L.use_time
       ensureLease(c)                      # 无租约则有流量无主，V3
       if u != lease[c].user:
           if 窗口内 lease[c].user 有请求 or 与 u 的请求区间重叠:
               V2 流量越界（P0/P1）
           else:
               疑似改派/历史残留（P2），交给人工或自动改派
       last_seen[c][u] = max(last_seen[c][u], t)
  3. 配置审计（每 5 分钟）：
       I1 渠道多分组          → V1
       I2 分组多用户          → V1
       I3 令牌非继承组        → V4
       I4 旁路开关            → V1
       I5 租约与配置不一致    → V1
  4. 告警去重：同 (channel, kind) 10 分钟内只发一次
  5. 自动处置（若开启）：按 §5.6 的阶梯执行，先演练
```

**时间窗口**：

- `W = 10 分钟`（可配）。`active(c) = { u | now - last_seen[c][u] ≤ W }`。
- “并发”判定用区间重叠：`[started, t]` 与 owner 的请求区间相交 → P0；仅时间接近 → P1。
- 注意：日志在**请求结束**才写，所以监控看不到 in-flight；`use_time` 只能反推开始时间，不能提前发现。**这就是为什么预防必须靠分组**。

**主用户判定（bootstrap）**：按最近 7 天该渠道的 `quota` 降序、请求数降序取第一；并列时取最近使用者；再并列则人工。

### 5.5 违规分级

| 级别 | 类型 | 例子 | 默认动作 |
|---|---|---|---|
| **P0** | 并发越界 | 两个用户在同一渠道的请求区间重叠 | 告警 + 可选隔离渠道 |
| **P1** | 窗口越界 | 10 分钟内出现第二个用户 | 告警 + 可选修配置 |
| **P2** | 配置漂移 | 渠道被加进第二个分组；用户换了组 | 告警 + 可选自动修 |
| **P3** | 归属缺失 | 有消费日志但无租约 | 告警，人工补归属 |
| **P4** | 令牌越权 | 令牌分组 ≠ 用户分组 | 告警，提示清空令牌分组 |
| **P5** | 状态冲突 | 渠道被 guard 自动禁用但仍有流量 | 告警，排查 guard/路由 |

### 5.6 处置阶梯（默认 L0/L1）

| 级别 | 动作 | 说明 |
|---|---|---|
| **L0** | 只读审计 | 只算、只展示，不改任何东西（默认） |
| **L1** | 告警 | Webhook（Telegram/飞书/企微/通用 JSON）+ 面板红点 + 事件日志 |
| **L2** | 修配置 | 把 `channel.group` 改回归属用户的组；把用户组改回；清空令牌组 |
| **L3** | 隔离渠道 | `POST /api/channel/{id}/status` 禁用（建议 `status=2` 手动禁用，便于区分；或按版本用 3 自动禁用），记录原因 |
| **L4** | 封令牌 | 禁用越界令牌（最后手段，**必须人工确认**） |

约束：

- **永不自动启用**渠道（与现有 guard 的“只启用不自动禁用”策略相反，二者互补：guard 管额度，lease 管归属）。
- L2/L3 必须带 `dryRun` 开关，默认开；每次动作写事件（actor、before、after、fencing）。
- 同一渠道 10 分钟内最多一次自动动作，避免抖动。
- 自动处置失败要重试 3 次并升级告警，不能静默。

### 5.7 告警

- 去重键：`channel_id + kind`，10 分钟窗口。
- 聚合：每 5 分钟一条“本期新增 P0/P1 渠道列表”，避免刷屏。
- 内容：渠道 ID/名称、归属用户、越界用户、时间、日志 ID、建议动作、面板深链。
- 通道：Webhook（JSON POST）为主，Telegram/飞书/企微为可选适配器；失败重试 3 次（1s/5s/30s）。
- 静默：维护窗口可静音，但事件仍要落库。

---

## 6. 系统架构

```
                    ┌────────────────────────────────────────────┐
                    │              new-api (api.comum.top)       │
                    │  users.group ─┐                            │
                    │  channels.group ─┼─> abilities ─> 路由      │
                    │  logs           │                          │
                    └───────▲─────────┼──────────────────────────┘
                            │ 只读     │ 写（改派/隔离）
┌───────────────────────────┴──────────┴───────────────────────────┐
│                     opencode-dashboard (127.0.0.1)                │
│                                                                  │
│  ┌──────────────┐   ┌──────────────┐   ┌────────────────────┐   │
│  │ 采集器        │──>│ 租约状态机    │──>│ 处置器（L0–L4）     │   │
│  │ 10s 增量      │   │ 归属/窗口/违规 │   │ dryRun 默认         │   │
│  └──────┬───────┘   └──────┬───────┘   └─────────┬──────────┘   │
│         │                  │                     │              │
│         ▼                  ▼                     ▼              │
│  ┌──────────────┐   ┌──────────────┐   ┌────────────────────┐   │
│  │ 日志游标      │   │ 事件 NDJSON   │   │ 告警 Webhook        │   │
│  └──────────────┘   └──────────────┘   └────────────────────┘   │
│                                                                  │
│  /api/lease/*  ──> 前端“渠道独占”页签（表格 + 时间线 + 配置）      │
└──────────────────────────────────────────────────────────────────┘
```

### 6.1 与现有模块的关系

| 模块 | 职责 | 与本方案的关系 |
|---|---|---|
| `newapi-guard.js` | 额度耗尽 → 禁用渠道；恢复 → 启用 | **复用**其 new-api 客户端、PAT、超时/错误处理；**新增**独立租约模块，不混进 guard 状态机 |
| `server.js` | HTTP 路由、SSE、同源校验、登录 | 新增 `/api/lease/*` 路由；写接口复用 `sameOrigin` |
| `public/app.js` | 前端 | 新增“渠道独占”页签；复用 toast/SSE/表格组件 |
| 账户池（OpenCode Key） | 操作员的 OpenCode 账号 | 与本方案无关（本方案管 new-api 终端用户） |

### 6.2 接口契约（设计）

```
GET  /api/lease/status                  # 配置、连接状态、游标、统计
GET  /api/lease/channels?state=&owner=&q=
                                        # 渠道租约列表（含最近使用、窗口内用户、违规数）
GET  /api/lease/events?channel=&kind=&limit=
                                        # 事件时间线（分页）
POST /api/lease/scan                    # 立即跑一轮增量 + 审计（手动）
POST /api/lease/assign                  # { channelId, userId, mode, dryRun }
POST /api/lease/release                 # { channelId, dryRun }
POST /api/lease/remediate               # { channelId, action: alert|fix-config|quarantine|revoke-token, dryRun }
POST /api/lease/config                  # { enabled, intervalMs, windowMs, dryRun, autoFix, autoQuarantine, webhook }
GET  /api/lease/stream                  # SSE：扫描进度/新违规
```

约定：

- 所有写接口只接受同源请求（复用 `sameOrigin`），并校验 `dryRun` 默认值。
- `assign` 前先做“目标渠道是否空闲 / 是否同一 owner / 当前是否有在途流量（用最近 `use_time` 估算）”检查。
- 响应统一 `{ ok, data, error }`，错误带可读原因（沿用现有 guard 的中文错误风格）。
- 所有写操作返回 `fencing`，前端展示版本号，便于排查并发改派。

### 6.3 前端页面

新增侧边栏「渠道独占」，包含：

1. **概览卡**：渠道总数 / 已归属 / 空闲 / 24h 违规 / 隔离中 / 采集延迟。
2. **渠道表**：渠道 ID、名称、归属用户、分组、状态、最近使用、窗口内用户数、24h 违规、操作（改派/释放/隔离/查看时间线）。
3. **违规时间线**：按渠道展开，展示 P0–P5 事件、原始日志 ID、处置结果。
4. **配置抽屉**：采集间隔、窗口 W、模式（M1/M2）、自动处置开关、Webhook、演练开关。
5. **迁移视图**：共享矩阵（渠道 × 用户），一键生成“候选归属”，导出 CSV。

---

## 7. 一致性与边界

### 7.1 并发与多实例

- **单实例**（当前）：进程内单飞 + 文件锁（复用 `withLock` 思路），天然串行。
- **多实例**：租约表加行锁（`SELECT ... FOR UPDATE`）或条件更新（`UPDATE ... WHERE fencing = ?`）；采集游标按实例分片（不同时间窗口），或选主后单写。
- **改派竞态**：`assign` 用 `fencing` 乐观锁；旧版本写回失败即拒绝，避免“两个 owner 同时写”。

### 7.2 时钟与时间

- 一律用 new-api 的 `created_at`（Unix 秒），本地只做展示（Asia/Shanghai）。
- 窗口计算用服务端时间；本机与 new-api 的时钟偏差在 10 秒内可接受，超过则告警。
- `started_at = created_at - use_time` 仅用于“区间重叠”估算，不用于精确排序。

### 7.3 日志的坑

| 坑 | 影响 | 处理 |
|---|---|---|
| 日志在请求结束才写 | 看不到 in-flight，长流式请求延迟大 | 预防靠分组；监控用结束后日志 |
| 分页/晚到 | 漏读 | 60 秒重叠 + 按 id 去重 + 每日全量对账 |
| 重试产生多行 | 同一请求多次记录 | 有 `request_id` 则去重；没有则按“同用户同渠道同秒”合并 |
| 日志被清理 | 游标断层 | 游标按时间兜底；对账时容忍缺失 |
| 多 Key 渠道 | 一个渠道多个上游 Key | 仍按 `channel_id` 算一个渠道 |
| 渠道标签聚合 | 标签下多个渠道 | 按物理 `channel_id`，不按标签 |
| 管理员/root 使用 | 误报 | 排除 `role ∈ {root, admin}`，或给 ops 单独组（见下） |
| 渠道被 guard 禁用 | 无流量但仍有归属 | 保留租约；不因禁用而释放；恢复后 owner 不变 |

**管理员/root 的处理**：root 的流量会落到其 `group` 对应的渠道，若 root 在 `default` 且 `default` 有渠道，就会和 owner 冲突。建议：

- root 单独 `ops` 组，`ops` 组**不挂任何渠道**；运维测试用 new-api 的“渠道测试”功能（不经路由），或临时把自己切到 owner 组并留审计。
- 监控排除 root/admin 的 V2 告警，但仍记录事件。

### 7.4 归属切换（M2 租约）

若采用 M2：

- 租约到期前 `W` 分钟开始“排空”：若 owner 仍有请求，顺延。
- 改派 = `PUT /api/channel/` 改 `group`；在途请求不受影响（new-api 已持有渠道引用），新请求按新组路由。
- 改派后 `fencing++`，旧 owner 的迟到日志（`created_at < 改派时间`）不算越界，按“历史残留”处理。
- 同一渠道改派间隔 ≥ `W`，避免抖动。

### 7.5 失败模式

| 失败 | 表现 | 处理 |
|---|---|---|
| new-api 不可达 | 采集失败、配置审计失败 | 指数退避；保留上次快照；面板显示“数据延迟” |
| PAT 过期 | 401 | 停止采集、告警、保留只读缓存 |
| 日志 API 变慢 | 单轮超时 | 缩短窗口、降低频率、跳过本轮并告警 |
| 写配置失败 | 改派/隔离未生效 | 重试 3 次；失败升级 P0；不重试“部分成功” |
| 面板重启 | 状态丢失 | 事件 NDJSON 可重放；租约 JSON 原子写；启动时对账 |
| 并发改派 | 两个 owner | fencing 检测，后写者失败 |

---

## 8. 安全与合规

- PAT 最小权限：`log:read` + `channel:read` + `channel:operate` + `user:read` + `option:read`（按版本命名）；不要用 root 长令牌。
- 只监听 `127.0.0.1`；写接口同源校验；登录保护复用现有 `auth.js`。
- 不落盘任何上游 Key；事件里只出现用户 ID/用户名、渠道 ID/名称，不出现密钥。
- 事件日志 append-only（0600）；面板删除需二次确认 + 审计。
- 自动处置默认关闭；打开需在配置里显式确认，并记录操作者。
- 合规边界：本方案只能保证“new-api 账号维度”的独占；同一账号多人共用 Key 无法检测，需在用户协议里另行约束。

---

## 9. 可观测性与 SLO

| 指标 | 定义 | 目标 |
|---|---|---|
| 检测延迟 | 日志 `created_at` → 违规事件落库 | p95 ≤ 30s |
| 配置漂移 | 违反 I1–I4 的渠道数 | 0 |
| 误报率 | 人工复核为误报 / 总告警 | < 1% |
| 处置成功率 | 自动动作成功 / 尝试 | > 99% |
| 采集可用性 | 成功轮次 / 总轮次 | > 99.5% |
| 归属覆盖率 | 有租约渠道 / 有流量渠道 | 100% |

面板指标：`lease_channels_total{state}`、`lease_violations_total{severity}`、`lease_scan_duration_ms`、`lease_scan_lag_ms`、`lease_remediation_total{action,result}`。

---

## 10. 上线计划与验收

| 阶段 | 时长 | 交付 | 退出条件 |
|---|---|---|---|
| P0 盘点 | 1–2 天 | 共享矩阵、候选归属、无渠道用户清单 | 数据可复核 |
| P1 只读监控 | 3–5 天 | 采集器 + 租约状态 + 面板 + 告警（只读） | 7 天误报率 < 1% |
| P2 试点 | 2–3 天 | 1 用户 1–2 渠道迁移 | 24h 0 条 V2 |
| P3 全量 | 1 周 | 分批迁移 + 快照/回滚 | 100% 渠道单组单用户 |
| P4 自动处置 | 1 周 | L2/L3 灰度（先 dryRun） | 处置成功率 > 99%，无重大误伤 |
| P5 稳态 | 每周 | 自动审计 + 周报 | 漂移即告警 |

**验收用例**：

1. 用户 A 的令牌请求模型 M → 日志渠道 ∈ A 的渠道；用户 B 的令牌请求 M → 不落 A 的渠道。
2. 手工把渠道加进第二个分组 → 5 分钟内出 V1 告警；L2 开启时自动修回。
3. 手工用 B 的令牌打 A 的渠道（模拟越权）→ 出 P0/P1，事件含日志 ID。
4. 停掉 new-api → 面板显示数据延迟，恢复后自动续采，不丢不重。
5. 改派过程中并发写 → 后写者 fencing 失败，状态一致。
6. 回滚演练：用快照恢复一批渠道，审计有记录。

---

## 11. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 分组迁移导致用户无可用渠道 | 业务中断 | 先扩容/分配再切；单用户灰度；快照回滚 |
| 分组倍率丢失 | 计费错误 | 迁移前导出 `GroupRatio`；迁移后抽样对账 |
| 日志 API 压力 | 网关变慢 | 窄窗口 + 10s 低频 + 单飞 + 只读；必要时直连只读库 |
| 日志延迟/丢失 | 漏报 | 60s 重叠 + 每日全量对账 + 游标兜底 |
| 账号维度 ≠ 真人 | 无法防共享 | 明确边界；协议约束；可选 IP/UA 异常检测（不可靠，不做承诺） |
| 管理员/root 误报 | 告警噪音 | 排除角色；ops 组不挂渠道；用渠道测试 |
| 长流式请求 | 监控滞后 | 预防靠分组；监控只做事后 |
| 自动处置误伤 | 用户中断 | 默认 dryRun；L3 需二次确认；10 分钟去抖；事件可回滚 |
| new-api 版本差异 | 接口不兼容 | 落地前用实际版本核对；适配层隔离字段差异 |
| 多实例并发 | 状态不一致 | fencing + 行锁/条件更新；单写者 |

---

## 12. 需要拍板的决策

1. **“用户”的口径**：new-api 账号（推荐），还是令牌，还是“真人”？后者无法在网关层保证。
2. **独占语义**：M1 永久归属（推荐）/ M2 时间片租约 / M3 并发互斥（需 fork）。
3. **第二个用户的请求**：直接拒绝（返回“无可用渠道”）/ 自动分配空闲渠道 / 排队等待？这决定容量模型。
4. **是否允许改 new-api 分组配置**：可以（推荐，A 方案成立）/ 只能只读（则只能告警，不能预防）。
5. **新用户无渠道时**：拒绝服务 / 排队 / 扩容（加 OpenCode 账号）？需要产品决策。
6. **是否接受“日志监控是事后”**：若必须单请求级阻断，只能上 M3 fork。
7. **告警通道**：Telegram / 飞书 / 企微 / 邮件 / 通用 Webhook？
8. **存量共享渠道的切割顺序**：按用户批次，还是按渠道批次？谁先谁后？

> 默认假设：账号口径、M1、拒绝第二个用户、允许改配置、接受事后监控、通用 Webhook、按用户批次。若与你的预期不符，告诉我，我按你的选择调整方案。

---

## 13. 参考资料

1. New API 日志接口文档（搜索个人日志等）：<https://docs.newapi.pro/zh/docs/api/management/logs/log-self-search-get>
2. New API Issue #6977《增加严格用户分组隔离模式与有效渠道访问矩阵》——明确列出“用户可选分组 / 特殊可用分组 / Auto / 跨组重试 / 渠道多分组”会突破隔离：<https://github.com/QuantumNous/new-api/issues/6977>
3. New API 渠道管理文档（分组是“可以使用该渠道的用户分组”）：<https://docs.newapi.pro/zh/docs/guide/feature-guide/admin/channel>
4. DeepWiki：Log Query & Analytics（日志字段与端点）：<https://deepwiki.com/QuantumNous/new-api/8.3-api-tokens-and-authorization>
5. DeepWiki：Consumption Logging（Log 模型字段）：<https://deepwiki.com/QuantumNous/new-api/8.1-token-counting-system>
6. 分组概念与特殊可用分组实践讨论：<https://locdd.com/t/topic/99677/8>
7. abilities 倒排索引与路由原理：<https://juejin.cn/post/7702754383985344521>
