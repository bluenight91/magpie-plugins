# NOTICE

## 1. 插件归属

| 项目 | 值 |
| --- | --- |
| 仓库 | `https://github.com/bluenight91/magpie-plugins` |
| 包目录 | `opencode-routerplus-auth` |
| Magpie provider ID | `routerplus` |
| 默认模型 | `routerplus/deepseek/deepseek-v4.1-flash-1214` |
| 安装方式 | `magpie plugin add github:bluenight91/magpie-plugins` 或本地目录 |

本包为独立社区插件，不表示已发布到 npm，也不隶属于 RouterPlus 或 Magpie 官方。

## 2. 接口与规格来源

插件行为依据以下公开文档实现：

- RouterPlus Overview：<https://app.routerplus.com/docs/overview>
- RouterPlus Authentication：<https://app.routerplus.com/docs/authentication>
- RouterPlus OAuth PKCE：<https://app.routerplus.com/docs/oauth>
- RouterPlus Models API：<https://app.routerplus.com/docs/api-models>
- RouterPlus Public Catalog：<https://app.routerplus.com/api/models.json>
- RouterPlus Chat Completions：<https://app.routerplus.com/docs/api-chat-completions>
- RouterPlus Responses：<https://app.routerplus.com/docs/api-responses>
- RouterPlus Messages：<https://app.routerplus.com/docs/api-messages>
- RouterPlus Streaming：<https://app.routerplus.com/docs/streaming>
- RouterPlus Errors：<https://app.routerplus.com/docs/errors>
- RouterPlus Wire Compatibility：<https://app.routerplus.com/docs/compat>
- RouterPlus Usage & Generation：<https://app.routerplus.com/docs/api-usage>
- RouterPlus Management API（`GET /v1/key`）：<https://app.routerplus.com/docs/api-management>
- RouterPlus Pricing & Pass：<https://app.routerplus.com/docs/pricing>
- RouterPlus Pass：<https://app.routerplus.com/pass>
- Magpie 插件文档：<https://usemagpie.ai/docs/zh/plugins>

RouterPlus Pass 说明：

- RouterPlus Pass 覆盖模型为 `deepseek/deepseek-v4.1-flash-1214`（1,040,000 上下文；默认输出上限 163,840；流式总超时 1,800 秒）。
- 公开网关 `GET /v1/usage` 仅返回预付余额与最近 20 条请求，不包含 Pass 累计已用金额与套餐上限；插件在绑定控制台 Web 会话（`tm_s` Cookie）时直接读取 `/api/me` 与 `/console/pass` 获取精确 Pass 用量。未绑定会话的纯 API key 模式仅以纯文本展示近期 Pass 活动，不渲染进度百分比。
- `pass_only: true` 时，`deepseek/deepseek-v4.1-flash-1214` 使用 RouterPlus Pass 峰值牌价（`$0.30 / $0.006 / $1.20` per 1M tokens），与 `/pass` FAQ 口径一致。
- 预付余额窗口标记为 `aside: true`，确保余额为 `$0` 时不会影响 Pass 账号路由。

## 3. 图标与商标

插件引用 RouterPlus 官方站点图标：

<https://app.routerplus.com/favicon.svg>

图标仅用于标识所连接的服务。RouterPlus 及其标志的权利归其权利人所有；本包的 MIT 许可证不授予这些图标、商标或相关服务的权利。Magpie 界面加载图标时可能访问上述地址。

## 4. 密钥与隐私边界

- 插件不内置任何 API key 或 OAuth 凭据。
- API key（`tm_vk_…`）及可选的控制台会话 Cookie（`tm_s`、`__Host-rp_clerk_client`）交由 Magpie 的 `plugin-auth.json` 管理，插件不额外落盘。
- 控制台 Cookie 权限高于纯推理 API key；不愿托管控制台会话时可继续使用纯 API key 登录方式。
- 插件不添加自定义遥测或请求内容日志；内部 `x-magpie-*` 头会在发出请求前剥离。
- 对话及工具内容经由 Magpie 发往 RouterPlus，受 Magpie 与 RouterPlus 隐私政策约束。

## 5. 许可证适用范围

[LICENSE](LICENSE) 中的 MIT 许可证仅适用于本包原创的插件代码与文档，不适用于 RouterPlus 服务、DeepSeek 模型权重、Magpie、OpenCode 或上述第三方图标。
