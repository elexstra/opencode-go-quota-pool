# opencode-go-quota-pool

[![verify](https://github.com/elexstra/opencode-go-quota-pool/actions/workflows/verify.yml/badge.svg)](https://github.com/elexstra/opencode-go-quota-pool/actions/workflows/verify.yml)

OpenCode Go 双订阅轮转池 + 用量条，合并为一个 DeepSeek Harness（DSH）插件。

两个 API Key 分槽存放，**只在额度真的打满（API 返回「reached limit」）时**切到另一把；
输入框下方的用量条始终显示**当前生效槽位所属账号**的滚动 5 小时 / 每周 / 每月用量。

## 痛点

OpenCode Go 的订阅额度是滚动 5 小时 + 每周 + 每月三个窗口。只有一把 key 时，窗口一满就得手动换 key、
换模型或者干等；有两把 key 时，又常常在 429 限流、网络抖动上误切，或者切完不知道当前用的到底是哪个账号、
还剩多少额度。想把「两把 key 自动接力」和「当前账号的用量」放在一个地方，现成插件要么只管显示、
要么池化逻辑不区分「额度打满」和「暂时限流」。

这个插件把两件事合在一个 DSH 包里：轮转只在额度真打满时发生，用量条跟着生效槽位走，
另外直接从本机会话日志算出近 30 天的分模型 token 构成，不需要浏览器 cookie 或控制台登录。

## 功能

- **两槽轮转**：槽 A / 槽 B 各存一个稳定凭据引用，生效引用由插件改写，切槽后下一个请求立即用新 key。
- **只认 reached limit**：限流（429 RPM）、网络抖动、认证错误都不切——只有上游消息里出现 `reached limit` 才换槽，
  避免把可恢复的抖动当成额度耗尽。
- **用量条联动**：web 客户端在输入框下方画四根条（滚动 / 每周 / 每月 / 近 30 天分模型）。前三条来自当前槽位账号的
  用量接口，切槽后换账号显示；第四条读的是本机 DSH 自己的会话日志
  （`<DSH_HOME>/sessions/**/session.*.jsonl.zstd` 里 `assistant/message` 的 usage），不跟槽位走。
- **热迁移**：首次启动把生效引用里的现有 key 迁进槽 A；回切时原槽不动，随时切得回来。
- **本机管理面**：`GET /plugins/opencode-go-pool/status` 看状态与当前用量，
  `POST /switch`、`POST /set` 手动切换与写入 key；管理路由只回「配置与否」，不回显 key 或 cookie。
- **不自行重试**：只切凭据，重试交给 llm-retry（同一 step 内重新 `prepareCall`、重新 resolve 凭据）。

## 与同类项目的区别

2026-12-08 检索到的同生态项目：

- [hrz6976/cpa-plugin-opencode-go-pool](https://github.com/hrz6976/cpa-plugin-opencode-go-pool)：CLIProxyAPI 的多账号池插件。
- [whitelonng/dsh-opencode-go-pool](https://github.com/whitelonng/dsh-opencode-go-pool)、
  [TianYa-DAO/dsh-opencode-go-pool](https://github.com/TianYa-DAO/dsh-opencode-go-pool)：DSH 的多 key 池 + 套餐卡片。
- [slkiser/opencode-quota](https://github.com/slkiser/opencode-quota)、
  [dong5945/opencode-quota-plugin](https://github.com/dong5945/opencode-quota-plugin)：OpenCode 侧的用量显示。

本插件的取舍是：固定两槽、只在「reached limit」时轮转（不把 429 当额度耗尽）、用量条与生效槽位联动、
近 30 天分模型用量从本机会话日志离线统计。没有做多 key 池、主动预切换或模型选择器，需要这些的话上面几个项目更合适。

## 安装

### 方式一：DSH 插件命令

按 DSH 文档的插件用法（`dsh plugin` 会把参数转给 pnpm）：

```bash
dsh plugin --profile <profile> add github:elexstra/opencode-go-quota-pool
# 或固定到某个 Release tag：
dsh plugin --profile <profile> add github:elexstra/opencode-go-quota-pool#v0.2.0
```

> 未实测：本机只确认了 `dsh plugin --profile <profile> --help` 会把参数转发给 pnpm，
> 上述安装命令没有在本仓库上实际执行过。

### 方式二：本地 link

1. 把本仓库放进 DSH 的插件目录（或发布为 npm 包）。
2. 在 profile 的 `package.json` 加依赖与 bundle 条目：

```json
{
  "dependencies": {
    "opencode-go-quota-pool": "link:../opencode-go-quota-pool"
  },
  "dsh": {
    "profile": {
      "bundles": ["opencode-go-quota-pool"]
    }
  }
}
```

3. 在 profile 的 `cordis.patch.yml` 里配上（或直接改本包的 `cordis.patch.yml`）：

```yaml
- insert:
    - id: opencode-go-quota-pool
      name: opencode-go-quota-pool
      config:
        activeRef: OPENCODE_GO_API_KEY
        slotRefs: { a: OPENCODE_GO_POOL_A, b: OPENCODE_GO_POOL_B }
        cooldownMs: 300000
```

4. 重启宿主，让清单里的新条目装载。

## 配置

| 键 | 默认 | 说明 |
|---|---|---|
| `activeRef` | `OPENCODE_GO_API_KEY` | 当前生效的凭据引用；opencode-go 的三条路由都应读它 |
| `providerPrefix` | `opencode-go` | 只处理 provider 名以此开头的请求 |
| `slotRefs.a` / `.b` | `OPENCODE_GO_POOL_A` / `_B` | 两个订阅槽的稳定凭据引用 |
| `cooldownMs` | `300000` | 失败槽冷却；防 llm-retry 的重试在两把 key 间横跳 |
| `quotaDir` | `~/.config/opencode-go-quota-pool` | 控制台用量凭据目录，每槽一个 `<slot>.json` |
| `rotateOnMessage` | 空（用 `reached[^.]{0,40}limit\|limit[^.]{0,40}reached`，并排除 rate limit） | 自定义「该轮转」的失败消息正则 |
| `quotaCacheTtl` | `60000` | 用量抓取缓存毫秒 |

### 用量凭据

用量来自 OpenCode 账号，不是 API key。每个槽可以放一份控制台凭据：

```json
{
  "workspaceId": "<org 或 workspace id>",
  "authCookie": "<auth=... 或裸值>",
  "sessionCookie": "__Host-console_session=..."
}
```

放到 `~/.config/opencode-go-quota-pool/a.json`（槽 A）与 `b.json`（槽 B）；
或用环境变量 `OPENCODE_GO_QUOTA_A_FILE` / `OPENCODE_GO_QUOTA_B_FILE` 指向别的路径，
或统一用 `OPENCODE_GO_WORKSPACE_ID` + `OPENCODE_GO_AUTH_COOKIE`（仅单账号）。

### API Key

走 DSH 的凭据服务（`.credentials.yaml` 的 refs 层），不要写进本仓库：

```bash
# 写入槽 B 的 key（本机回环）
curl -X POST http://127.0.0.1:<webServer 端口>/plugins/opencode-go-pool/set \
  -H 'content-type: application/json' -d '{"slot":"b","key":"<key>"}'
```

## 使用

- 用量条：web 客户端启动后自动挂在输入框下方，每 60 秒轮询 `/api/quota/opencode-go`。
- 状态：`GET http://127.0.0.1:<webServer 端口>/plugins/opencode-go-pool/status`
- 手动切槽：`POST /plugins/opencode-go-pool/switch`，body `{"slot":"b"}`
- 写 key：`POST /plugins/opencode-go-pool/set`，body `{"slot":"b","key":"..."}`

`status` 的返回形状（字段来自代码，数值为示意）：

```json
{
  "active": "a",
  "slots": {
    "a": { "ref": "OPENCODE_GO_POOL_A", "configured": true, "migratedAt": "2026-12-08T03:00:00.000Z" },
    "b": { "ref": "OPENCODE_GO_POOL_B", "configured": true }
  },
  "usage": {
    "ok": true,
    "slot": "a",
    "source": "zen-usage-key",
    "windows": [
      { "key": "rolling", "remainingPercent": 75, "resetInSeconds": 3600, "resetText": "1h 0m", "resetsAt": "2026-12-08T04:00:00.000Z" }
    ],
    "usageMonth": { "ok": true, "totalTokens": "1234567", "models": [{ "model": "claude-sonnet-4", "sharePercent": 62.5 }] }
  },
  "updatedAt": "2026-12-08T02:59:00.000Z"
}
```

轮转状态写在 `<DSH_HOME>/opencode-go-pool.json`，近 30 天用量缓存写在
`<DSH_HOME>/plugins/quota-bars/usage-30d.json`。

## 轮转判据

只有一种情况会换槽：`llm/stream` 的失败 `finish` 里，`failure.message` 匹配
`reached[^.]{0,40}limit|limit[^.]{0,40}reached`（可用 `rotateOnMessage` 覆盖）。

- 限流、超时、认证失败、余额不足（`QUOTA` 但不含 reached limit 字样）都不切。
- 失败槽进入 `cooldownMs` 冷却，防止同一 step 的 20 次重试在两把 key 之间来回切。
- 两把 key 都打满时，错误原样透传，不掩盖故障。

## 兼容性

- Node.js ≥ 23.8（第四条用量条要解 zstd 帧）。
- DSH 侧只需要三项能力：`llm/stream` 的 waterfall 钩子、`credentials` 服务、`webServer` 服务；不锁定版本号。
- `next()` 的一次性守卫：waterfall 的 `next()` 在第二次调用时抛 `next() called multiple times`；
  pi-ai 在失败前先 yield `usage`（重试会撞 `usage more than once`）。
  所以插件**只切凭据、不重试**，重试交给 llm-retry。
- 用量通道 1：`GET https://opencode.ai/zen/go/v1/usage`（Bearer key）。
  通道 2（回退）：`GET https://opencode.ai/console/api/go/status`（Cookie + `x-org-id`），
  响应 `access.meters.{fiveHour,week,month}` 的 `usedMicroCents` / `limitMicroCents`。
  两条通道都按代码与公开文档实现；本机没有账号凭据，**线上响应未验证**。

## 安全

- API key 只经 DSH 凭据服务读写，落在 `.credentials.yaml`；本仓库不存任何 key。
- 控制台 cookie 只存在于本机配置目录（`~/.config/opencode-go-quota-pool/`），只进进程内请求头，
  不经命令行（Windows 同用户进程可读 `Win32_Process.CommandLine`）。
- 管理路由只返回「配置与否」，不回显 cookie 或 key。
- `.gitignore` 已排除凭据文件与日志。

## 目录结构

```
lib/index.js     宿主半：轮转池 + 用量抓取 + 路由
lib/client.js    web 客户端半：输入框下方的用量条
locale/          条形的中英文案
cordis.patch.yml bundle 插入配置
verify.mjs       本地回归（不连网）
```

## 开发

```bash
npm test   # 轮转判据、冷却、迁移、直通、用量解析、管理路由的本地回归
```

## 赞助

目前还没有开通收款渠道，如实说明原因：

- **GitHub Sponsors 在中国大陆不支持**（香港、澳门等地区可用）。本账号没有公开地区信息，
  具体能否开户未核；需要银行账户与税务居住地都在支持地区。
- 爱发电支持微信 / 支付宝，是中国大陆更现实的替代，但开通需要实名与收款账号，只能由账号持有人完成。
- 渠道开通后会更新本节；在那之前，最好的支持是 star、issue，以及把它转给用 OpenCode Go 的朋友。

## English

An OpenCode Go dual-subscription pool plus usage bars, as one DeepSeek Harness (DSH) plugin.
Two API keys live in two slots; the plugin rotates only when the provider says the usage limit was
reached (`reached limit`), not on 429 rate limits, network errors or auth failures. The usage bars
follow whichever slot is currently in effect, and a fourth bar breaks down the last 30 days of
per-model token usage straight from local DSH session logs (no browser cookies needed).

```bash
dsh plugin --profile <profile> add github:elexstra/opencode-go-quota-pool
```

Configure `activeRef`, `slotRefs.a` / `slotRefs.b`, `cooldownMs`, `quotaDir`, `rotateOnMessage`
and `quotaCacheTtl` in `cordis.patch.yml` (see the table above). Management routes:
`GET /plugins/opencode-go-pool/status`, `POST .../switch`, `POST .../set`,
`GET /api/quota/opencode-go`. Requires Node.js ≥ 23.8 and a DSH version with the
`llm/stream` waterfall, credentials and webServer services.

## License

MIT
