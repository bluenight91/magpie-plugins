# RouterPlus（支持 RouterPlus Pass）

把 RouterPlus 网关接入 Magpie 作为模型供应商，优先支持 **[RouterPlus Pass](https://app.routerplus.com/pass)**（`deepseek/deepseek-v4.1-flash-1214`），支持通过控制台 Web 会话精确同步 Pass 月度额度，同时支持通过同一密钥调用 RouterPlus 目录中的其他对话模型（Anthropic `/v1/messages`、OpenAI Responses `/v1/responses`、Chat Completions `/v1/chat/completions`）。

**[English → README.en.md](README.en.md)** ｜ 来源与合规说明见 [NOTICE.md](NOTICE.md)

## 基本信息

- Provider ID：`routerplus`
- 首选模型：`routerplus/deepseek/deepseek-v4.1-flash-1214`（始终排在第一位，避免被 Magpie 默认前 24 个模型截断）
- 默认网关：`https://api.routerplus.com/v1`
- 控制台：`https://app.routerplus.com`
- 默认并发上限：`5`（对应基础版 RouterPlus Pass；RouterPlus Pass Plus 为 10，RouterPlus Pass Max 为 20，可在 Magpie 供应商设置或插件选项中调整）
- 无 npm 运行时依赖，仅使用 Bun / Node / Web 标准 API

## RouterPlus Pass 特性与用量说明

- **置顶与超长流式**：将 `deepseek/deepseek-v4.1-flash-1214` 置顶并标记 `Pass` 标签，上下文窗口 `1,040,000`，默认输出上限 `163,840`（目录最大输出 `943,718`），流式总超时 `1,830s`。
- **计价口径**：
  - `pass_only: true` 时，`deepseek/deepseek-v4.1-flash-1214` 的静态模型价格切换为 **RouterPlus Pass 峰值牌价**（`$0.30` 输入 / `$0.006` 缓存读取 / `$1.20` 输出，每百万 tokens），与控制台 Pass 扣减口径保持一致。
  - `pass_only: false` 时，保持与 `/api/models.json` 目录价一致。
- **默认不附加 `x-tm-tools`**：避免触发付费 server tools 而绕过 Pass 额度。
- **使用 Pass 的密钥要求**：在 RouterPlus 控制台创建的密钥不能开启 **Use credit only**，且不能绑定 routing policy；付费 server tools 和 batch 请求始终走预付余额。
- **准确额度同步**：
  - 公开网关 `GET /v1/usage` 仅返回预付余额与最近 20 条请求，不含 Pass 累计已用金额与套餐上限。
  - 绑定控制台会话（邮箱或浏览器 Cookie 登录）后，插件直接读取 `/api/me`、`/console/pass` 与 `/console/limits`，精确展示 `$已用 / $总额`、百分比、续费时间与自动续费状态、首日 24h 20% 可用上限标记（`marker`），以及独立于 Credit 限流的 `Limits (Pass)`（如 `60 RPM · 6M TPM · 5x`）；`pass_only: true` 仅展示 `Limits (Pass)`，`pass_only: false` 同时展示 `Limits (Pass)` 与 `Limits (Credit)`（来自 `/v1/limits`）。若当前密钥在控制台被设为 `Credit only`，卡片会提示并仅显示 `Limits (Credit)`。
  - 仍使用纯 API key 登录的账号完全兼容：插件已移除此前 `RouterPlus Pass (recent)` 的 `amount`/`unit` 字段，以纯文本展示最近 20 条请求活动，避免出现虚假的 `剩余 100%` 满格进度条；同时修复 `GET /v1/limits` 数组解析，并将其明确标注为 `Limits (Credit / Gateway)`（未购预付余额时为 `20 RPM` 试用限流，非 Pass 限流）。
  - 预付余额窗口始终保持 `aside: true`，余额为 `$0` 时不会影响 Pass 账号路由；在 Pass 激活且使用可用密钥时，`$0` 预付余额窗口默认从卡片省略以保持单行双列紧凑（顶层 `balance` 字段仍保留给 CLI / JSON，余额 `> $0`、Pass 未激活或 `Credit only` 时照常显示）。

## 主要功能

- **五种登录方式**：
  1. `RouterPlus API key`：直接粘贴 `tm_vk_…` 密钥（纯 API key 模式，不托管控制台 Cookie）。
  2. `Sign in with RouterPlus (Browser)`：通过本地回环回调执行 OAuth 2.0 PKCE（`S256`）浏览器授权获取密钥。
  3. `RouterPlus Console (Email & Password / Email Code · Pass quota)`：通过 Clerk 登录控制台读取精确 Pass 额度；支持邮箱 + 密码（含新设备邮箱验证码 / TOTP）或留空密码走无密码邮箱验证码（取决于账号 Clerk 配置）。
  4. `RouterPlus Console (Browser Session Cookie · Pass quota)`：粘贴 `app.routerplus.com` 的 `Cookie` 请求头（或单独粘贴 `tm_s`；携带 `__Host-rp_clerk_client` 可自动续期），适合 Google/GitHub 第三方登录、Cloudflare 质询或共享代理 IP `429` 场景。
  5. `RouterPlus API key (Custom region / gateway URL)`：适合独立区域网关（例如 `https://api-in.routerplus.com/v1`）。
- **已有账号原地升级**：通过 Magpie **重新登录**（或 `magpie plugin login routerplus --account "<账号名>"`）绑定控制台会话时，会保留原账号的 `tm_vk_…` 密钥与自定义 `baseURL`/`consoleURL` 元数据，并通过 `auth.same` 原地替换记录，不产生重复密钥或重复账号。
- **静默续期与安全降级**：利用 Magpie `auth.refresh`（`refreshLead: 12h`）与 `client.auth.lock` 静默刷新 7 天 `tm_s` Cookie；会话过期且无法续期时自动降级到 `/v1/usage` 并返回 `signIn: "kept"`，不中断推理。
- **动态模型发现与多协议透传**：并行拉取 `GET /v1/models` 与 `GET /api/models.json`（缓存 10 分钟），过滤 `rp-*` 别名及非对话模型，按原生 dialect 映射主协议（`@ai-sdk/anthropic`、`@ai-sdk/openai`、`@ai-sdk/openai-compatible`），并通过 Magpie `model.also` 声明其余可用协议（`tm/*` Optimize 端点除外，非 OpenAI 模型的 `/v1/responses` 由 `passthrough_responses` 开关控制）。
- **请求规范化与三层超时**：清理冲突输出上限参数、映射 `reasoning` 对象、`/v1/responses` 强制 `store: false`、剥离内部 `x-magpie-*` 头；首包 `60s`、SSE 空闲 `90s`、普通请求 `630s` / Pass 流式 `1,830s`，客户端 `AbortSignal` 立即透传。
- **错误规范化、安全重试与零缓冲 SSE 保护**：仅在未提交输出的瞬时故障下重试 1 次；上游透传 `401` 重映射为 `502`（`X-Magpie-Sign-In: kept`）；Cloudflare HTML/纯文本 `502`/`504` 规范化为 JSON 错误；SSE 断流/超时输出原生终止错误帧且不追加 `[DONE]`。
- **卡片快捷操作**（收紧为单排 3 个按钮）：绑定控制台会话时显示 `Pass 控制台`（`/console/pass`）、`用量`（`/console/usage`）、`同步 Key`（`sync-key`）；纯 API key 模式下显示 `Pass 控制台`、`用量`、`API 密钥`（`/console/keys`）。`open-keys` 与 `open-billing` 仍保留在 `action` 中兼容 `magpie quota action` CLI 调用。

## 凭据安全边界

- 所有 API key 与控制台 Cookie 仅交由 Magpie `plugin-auth.json`（`0600`）管理，插件不额外落盘或记录日志。
- 控制台 Cookie（`tm_s` / `__Host-rp_clerk_client`）具备账单与密钥页访问权限，高于纯推理 API key；如不需要在卡片中显示 Pass 月度进度条，可继续使用纯 API key 登录方式。

## 安装与使用

```sh
# 从 GitHub 仓库安装（推荐）
magpie plugin add github:bluenight91/magpie-plugins

# 或从本地目录安装
magpie plugin add ./opencode-routerplus-auth

# 登录
magpie plugin login routerplus

# 可选：为已有账号原地绑定控制台会话（保留原密钥与选项）
magpie plugin login routerplus --account "API key …9496"

# 可选：仅启用 RouterPlus Pass 模型（使用峰值牌价并防止误扣预付余额）
magpie plugin options magpie-plugins '{"pass_only": true}'

# 测试与查看额度
magpie provider test routerplus deepseek/deepseek-v4.1-flash-1214
magpie quota
```

### 可选高级插件选项（`plugins.json`）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `pass_only` | `false` | 仅暴露并允许调用 `deepseek/deepseek-v4.1-flash-1214`（并启用 Pass 峰值牌价） |
| `disable_auto_cache` | `false` | 发送 `x-tm-auto-cache: off` |
| `passthrough_responses` | `true` | 非 OpenAI 模型通过 `model.also` 透传 `/v1/responses` 至 RouterPlus（Preview）；关闭后改由 Magpie 本地转译为 Chat/Messages |
| `baseURL` | `https://api.routerplus.com/v1` | 自定义网关地址 |
| `consoleURL` | `https://app.routerplus.com` | 自定义控制台地址 |
| `keyName` | `RouterPlus Pass` | 控制台首次登录自动查找或创建密钥的名称 |
| `userAgent` | `""` | 可选的控制台请求自定义 User-Agent |
| `maxConcurrency` | `5` | 单账号并发请求上限（1–1000） |
| `firstByteTimeoutMs` | `60000` | 首包响应头超时（毫秒） |
| `streamIdleTimeoutMs` | `90000` | 流式空闲超时（毫秒） |
| `requestTimeoutMs` | `630000` | 普通请求总超时（毫秒） |
| `passStreamTimeoutMs` | `1830000` | RouterPlus Pass 流式总超时（毫秒） |
| `maxRetries` | `1` | 瞬时故障安全重试次数（0–3） |
| `serverTools` | `""` | 仅在非 `pass_only` 模式下附加的 `x-tm-tools`（默认留空以免绕过 Pass） |

## 测试

```sh
bun test
```

## 许可证

MIT，见 [LICENSE](LICENSE)。
