# RouterPlus（支持 RouterPlus Pass）

把 RouterPlus 网关接入 Magpie 作为模型供应商，优先支持 **[RouterPlus Pass](https://app.routerplus.com/pass)**（`deepseek/deepseek-v4.1-flash-1214`），同时支持通过同一密钥调用 RouterPlus 目录中的其他对话模型（Anthropic `/v1/messages`、OpenAI Responses `/v1/responses`、Chat Completions `/v1/chat/completions`）。

**[English → README.en.md](README.en.md)** ｜ 来源与合规说明见 [NOTICE.md](NOTICE.md)

## 基本信息

- Provider ID：`routerplus`
- 首选模型：`routerplus/deepseek/deepseek-v4.1-flash-1214`（始终排在第一位，避免被 Magpie 默认前 24 个模型截断）
- 默认网关：`https://api.routerplus.com/v1`
- 控制台：`https://app.routerplus.com`
- 默认并发上限：`5`（对应基础版 RouterPlus Pass；RouterPlus Pass Plus 为 10，RouterPlus Pass Max 为 20，可在 Magpie 供应商设置或插件选项中调整）
- 无 npm 运行时依赖，仅使用 Bun / Node / Web 标准 API

## RouterPlus Pass 特性与注意事项

RouterPlus Pass 是针对 `deepseek/deepseek-v4.1-flash-1214` 的月度用量包：

- 插件将 `deepseek/deepseek-v4.1-flash-1214` 置顶并标记 `Pass` 标签，上下文窗口设为 `1,040,000`，声明默认输出上限 `163,840`（避免客户端默认预留过大的输出额度；实际目录最大输出 `943,718`）。
- 为 Pass 流式输出预留 `1,830s` 总超时（文档规定 1,800s 流式截止时间 + 30s 余量）。
- **默认不附加 `x-tm-tools`**：避免触发付费 server tools 而绕过 Pass 额度。
- **使用 Pass 的密钥要求**：在 RouterPlus 控制台创建的密钥不能开启 **Use credit only**，且不能绑定 routing policy；付费 server tools 和 batch 请求始终走预付余额，不走 Pass。
- **额度显示说明**：RouterPlus 公开 API 暂未返回 Pass 月度剩余金额；插件会从 `/v1/usage` 识别近期 `cost_usd === 0` 的 `deepseek/deepseek-v4.1-flash-1214` 请求并展示近期 Pass 活动，同时将预付余额窗口标记为 `aside: true`——这样即使预付余额为 `$0`，Magpie 路由也不会误判账号额度耗尽。完整 Pass 额度可通过用量卡片操作按钮前往控制台查看。

## 主要功能

- **三种登录方式**：
  1. `RouterPlus API key`：直接粘贴 `tm_vk_…` 密钥（推荐，兼容所有区域与环境）。
  2. `Sign in with RouterPlus (Browser)`：通过本地回环回调执行 OAuth 2.0 PKCE（`S256`）浏览器授权获取密钥。
  3. `RouterPlus API key (Custom region / gateway URL)`：适合印度等独立区域网关（例如 `https://api-in.routerplus.com/v1`）。
- **动态模型发现与协议分发**：并行拉取 `GET /v1/models` 与 `GET /api/models.json`（缓存 10 分钟），过滤 `rp-*` 别名及图像/视频/决策模型，自动映射 `@ai-sdk/anthropic`（Claude）、`@ai-sdk/openai`（GPT-6 / GPT-5.6 Responses）和 `@ai-sdk/openai-compatible`（DeepSeek 及其他对话模型），并保留每把密钥真实支持的 `input_modalities`。
- **请求规范化**：自动清理 `max_tokens` 与 `max_completion_tokens` 冲突、移除非法/非正数或超限输出上限、将 `reasoning` 对象转换为 `reasoning_effort`、在 `/v1/responses` 上强制 `store: false`，并剥离内部 `x-magpie-*` 头。
- **三层超时与取消透传**：
  - 首包响应头超时：`60s`（覆盖 RouterPlus 单上游 20s TTFB + 自动故障切换）
  - 流式空闲超时：`90s`（RouterPlus 每 15s 发送 `: processing` 或 `event: ping` 保活帧，每个分片都会重置计时）
  - 总请求超时：普通请求 `630s`，RouterPlus Pass 流式请求 `1,830s`
  - 客户端 `AbortSignal` 立即透传至上游以停止生成与计费。
- **错误规范化与安全重试**：
  - 仅在未提交输出的瞬时故障（网络抖动、503 `health`/`guardrails_unavailable`/`gateway_error`、502 `model_unavailable` 或 Cloudflare 非 JSON 502）下安全重试 1 次。
  - `429`（`rate_limit` / `insufficient_quota`）、`4xx`、`504`、`x-should-retry: false` 不重试，保留 `Retry-After` 交给 Magpie 故障切换。
  - 上游透传 `401`（`x-tm-error-origin: upstream`）自动重映射为 `502` 并附带 `X-Magpie-Sign-In: kept`，避免误将你的 RouterPlus 账号标记为登录失效。
  - 将 Cloudflare 返回的 HTML/纯文本 `502`/`504` 页面规范化为对应接口原生 JSON 错误。
- **零缓冲 SSE 流式保护**：透传分片不缓冲，实时跟踪终止事件（`[DONE]`、`finish_reason: "error"`、`message_stop`、`error`、`response.completed`/`incomplete`/`failed`）；若发生空闲超时、总超时或未正常终止的断流，会发送一条原生终止错误帧（绝不在错误后追加 `[DONE]`）。
- **声明式选项与卡片操作**：
  - `pass_only`（**仅 RouterPlus Pass 模型**）：仅暴露 `deepseek/deepseek-v4.1-flash-1214`，并在本地以 `403` 拦截其他模型请求，防止误扣预付余额。
  - `disable_auto_cache`（**禁用 Claude 自动缓存**）：发送 `x-tm-auto-cache: off`。
  - 卡片快捷按钮：账单与 Pass、用量与日志、API 密钥。

## 安装

### 从 GitHub 仓库安装（推荐）

```sh
magpie plugin add github:bluenight91/magpie-plugins
```

### 从本地目录安装

```sh
magpie plugin add ./opencode-routerplus-auth
```

## 登录与配置

```sh
# 登录（选择 API key、浏览器 OAuth 或自定义区域网关）
magpie plugin login routerplus

# 可选：仅启用 RouterPlus Pass 模型，防止误扣预付余额
# 从 GitHub 仓库安装时使用 magpie-plugins；本地独立目录安装时使用 opencode-routerplus-auth
magpie plugin options magpie-plugins '{"pass_only": true}'

# 测试 RouterPlus Pass 模型
magpie provider test routerplus deepseek/deepseek-v4.1-flash-1214

# 查看用量与限额
magpie quota
```

若使用 RouterPlus Pass Plus（10 并发）或 RouterPlus Pass Max（20 并发），可在 Magpie 供应商编辑页将并发上限调高，或通过插件高级选项设置 `maxConcurrency`。

### 可选高级插件选项（`plugins.json`）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `pass_only` | `false` | 仅暴露并允许调用 `deepseek/deepseek-v4.1-flash-1214` |
| `disable_auto_cache` | `false` | 发送 `x-tm-auto-cache: off` |
| `baseURL` | `https://api.routerplus.com/v1` | 自定义网关地址 |
| `consoleURL` | `https://app.routerplus.com` | 自定义控制台地址 |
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
