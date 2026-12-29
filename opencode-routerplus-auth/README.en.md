# RouterPlus (with RouterPlus Pass support)

Connect the RouterPlus gateway to Magpie as a model provider with first-class **[RouterPlus Pass](https://app.routerplus.com/pass)** (`deepseek/deepseek-v4.1-flash-1214`) support, while also supporting other chat models in the RouterPlus catalog over `/v1/messages`, `/v1/responses`, and `/v1/chat/completions`.

**[中文 → README.md](README.md)** | Sources & compliance: [NOTICE.md](NOTICE.md)

## Overview

- Provider ID: `routerplus`
- Default primary model: `routerplus/deepseek/deepseek-v4.1-flash-1214` (always sorted first so it stays inside Magpie's default top-24 list)
- Default gateway: `https://api.routerplus.com/v1`
- Console: `https://app.routerplus.com`
- Default concurrency limit: `5` (matches base RouterPlus Pass; RouterPlus Pass Plus allows 10, RouterPlus Pass Max allows 20)
- Zero npm runtime dependencies (built-in Bun / Node / Web APIs only)

## RouterPlus Pass notes

- `deepseek/deepseek-v4.1-flash-1214` is pinned first with tag `Pass`, `1,040,000` context window, and `163,840` declared output limit (catalog max is `943,718`).
- Streaming requests to the Pass model receive an `1,830s` total deadline (matching RouterPlus's documented 1,800s stream limit plus 30s grace).
- No `x-tm-tools` header is attached by default, so requests remain eligible for Pass coverage.
- Keys marked **Use credit only** or attached to a routing policy bypass the Pass; paid server tools and batch requests always bill credit.
- Public RouterPlus APIs do not currently expose remaining Pass allowance. The plugin detects recent Pass-covered attempts (`cost_usd === 0` in `/v1/usage`) and marks the prepaid credit window `aside: true`, ensuring a `$0` credit balance never causes Magpie's router to treat a Pass account as exhausted. Use the card action buttons to view full Pass usage in the Console.

## Features

- **Three sign-in methods**:
  1. `RouterPlus API key` (`tm_vk_…`)
  2. `Sign in with RouterPlus (Browser)` (OAuth 2.0 PKCE `S256` with local loopback callback)
  3. `RouterPlus API key (Custom region / gateway URL)` (e.g. `https://api-in.routerplus.com/v1`)
- **Dynamic model discovery**: merges `GET /v1/models` with `GET /api/models.json` (10-minute cache), skips `rp-*` Cursor aliases and non-chat models, maps Anthropic/Responses/Chat dialects automatically, and keeps per-key `input_modalities`.
- **Request hygiene**: resolves conflicting `max_tokens`/`max_completion_tokens`, removes invalid/non-positive token limits and clamps above catalog max, maps `reasoning` objects to `reasoning_effort`, enforces `store: false` on `/v1/responses`, and strips internal `x-magpie-*` headers.
- **Three-tier timeouts & cancellation**: `60s` first-byte timeout, `90s` SSE idle timeout (reset by every chunk including 15s keep-alives), `630s` total timeout (`1,830s` for Pass streams), and immediate caller `AbortSignal` propagation.
- **Error normalization & safe pre-commit retries**: retries once only on safe pre-commit transient failures (network error, `503` `health`/`guardrails_unavailable`/`gateway_error`, `502` `model_unavailable`, or Cloudflare non-JSON `502`); remaps upstream relayed `401` (`x-tm-error-origin: upstream`) to `502` with `X-Magpie-Sign-In: kept`; normalizes Cloudflare HTML/text `502`/`504` responses into surface-native JSON errors.
- **Zero-buffering SSE guard**: forwards chunks immediately while tracking stream terminators; emits a single surface-native error event (never followed by `[DONE]`) on idle timeout, deadline expiration, read failure, or premature EOF.
- **Declarative options & card actions**: `pass_only` (filters models and blocks non-Pass calls locally with `403`), `disable_auto_cache` (`x-tm-auto-cache: off`), and Console shortcuts for Billing & Pass, Usage & Logs, and API Keys.

## Install & Usage

```sh
# Install from GitHub
magpie plugin add github:bluenight91/magpie-plugins

# Or from a local directory
magpie plugin add ./opencode-routerplus-auth

# Sign in
magpie plugin login routerplus

# Optional: restrict to RouterPlus Pass model only
# Use magpie-plugins when installed from GitHub, or opencode-routerplus-auth for standalone local install
magpie plugin options magpie-plugins '{"pass_only": true}'

# Test the Pass model
magpie provider test routerplus deepseek/deepseek-v4.1-flash-1214

# Inspect usage and limits
magpie quota
```

## Advanced Options

| Option | Default | Description |
| --- | --- | --- |
| `pass_only` | `false` | Expose and allow only `deepseek/deepseek-v4.1-flash-1214` |
| `disable_auto_cache` | `false` | Send `x-tm-auto-cache: off` |
| `baseURL` | `https://api.routerplus.com/v1` | Custom gateway base URL |
| `consoleURL` | `https://app.routerplus.com` | Custom console base URL |
| `maxConcurrency` | `5` | Concurrent requests per account (1–1000) |
| `firstByteTimeoutMs` | `60000` | First-byte header timeout (ms) |
| `streamIdleTimeoutMs` | `90000` | SSE idle timeout (ms) |
| `requestTimeoutMs` | `630000` | Total timeout for standard requests (ms) |
| `passStreamTimeoutMs` | `1830000` | Total timeout for Pass streaming requests (ms) |
| `maxRetries` | `1` | Safe pre-commit transient retry count (0–3) |
| `serverTools` | `""` | Optional `x-tm-tools` header (ignored when `pass_only` is enabled) |

## Tests

```sh
bun test
```

## License

MIT — see [LICENSE](LICENSE).
