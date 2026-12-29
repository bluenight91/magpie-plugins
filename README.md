# magpie-plugins

我的 Magpie / OpenCode provider 插件仓库。仓库根目录的 `package.json` 和 `index.mjs` 是远程安装入口，当前提供 RouterPlus（支持 RouterPlus Pass）供应商插件。

## 插件

### [RouterPlus（支持 RouterPlus Pass）](opencode-routerplus-auth/README.md)

- Provider：`routerplus`
- 首选模型：`routerplus/deepseek/deepseek-v4.1-flash-1214`（[RouterPlus Pass](https://app.routerplus.com/pass)，始终置顶）
- 支持动态模型发现与多协议路由（`/v1/chat/completions`、`/v1/messages`、`/v1/responses`）
- 三种登录方式：API key、浏览器 OAuth 2.0 PKCE、自定义区域网关 URL
- 完整流式保活/空闲超时/断流保护、错误规范化与安全重试
- 支持 `pass_only`（仅 RouterPlus Pass 模型）和 `disable_auto_cache` 选项
- API：`https://api.routerplus.com/v1`
- 无 npm 运行时依赖

详细说明：

- 中文：[opencode-routerplus-auth/README.md](opencode-routerplus-auth/README.md)
- English：[opencode-routerplus-auth/README.en.md](opencode-routerplus-auth/README.en.md)
- 来源与合规：[opencode-routerplus-auth/NOTICE.md](opencode-routerplus-auth/NOTICE.md)
- 许可证：[opencode-routerplus-auth/LICENSE](opencode-routerplus-auth/LICENSE)

## 安装

```sh
magpie plugin add github:bluenight91/magpie-plugins
```

安装后登录 RouterPlus（支持 API key、浏览器 OAuth 或自定义区域 URL）：

```sh
magpie plugin login routerplus
```

可选：开启仅 RouterPlus Pass 模式，避免误扣预付余额：

```sh
magpie plugin options magpie-plugins '{"pass_only": true}'
```

测试模型：

```sh
magpie provider test routerplus deepseek/deepseek-v4.1-flash-1214
```

## 更新

这个包来自 Git 仓库。推送新提交后，在 Magpie 里运行：

```sh
magpie plugin update
```

或在插件页选择更新。

## 目录

```text
index.mjs                   Magpie 远程安装入口
package.json                Magpie 远程安装清单
opencode-routerplus-auth/   RouterPlus 插件（支持 RouterPlus Pass）与文档
```

## 许可证

插件使用 MIT 许可证，见 [opencode-routerplus-auth/LICENSE](opencode-routerplus-auth/LICENSE)。官方图标及第三方服务的权利边界见 [opencode-routerplus-auth/NOTICE.md](opencode-routerplus-auth/NOTICE.md)。
