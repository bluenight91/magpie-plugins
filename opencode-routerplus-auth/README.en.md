# RouterPlus (with RouterPlus Pass support)

Connect the RouterPlus gateway to Magpie as a model provider with first-class **[RouterPlus Pass](https://app.routerplus.com/pass)** (`deepseek/deepseek-v4.1-flash-1214`) support, accurate Pass monthly quota tracking via web console session, and dynamic access to other chat models over `/v1/messages`, `/v1/responses`, and `/v1/chat/completions`.

**[中文 → README.md](README.md)** | Sources & compliance: [NOTICE.md](NOTICE.md)

## Overview

- Provider ID: `routerplus`
- Default primary model: `routerplus/deepseek/deepseek-v4.1-flash-1214` (always sorted first so it stays inside Magpie's default top-24 list)
- Default gateway: `https://api.routerplus.com/v1`
- Console: `https://app.routerplus.com`
- Default concurrency limit: `5` (matches base RouterPlus Pass; RouterPlus Pass Plus allows 10, RouterPlus Pass Max allows 20)
- Zero npm runtime dependencies (built-in Bun / Node / Web APIs only)

## RouterPlus Pass notes & quota accuracy

- `deepseek/deepseek-v4.1-flash-1214` is pinned first with tag `Pass`, `1,040,000` context window, `163,840` declared output limit (catalog max is `943,718`), and `1,830s` streaming deadline.
- **Pricing**: when `pass_only: true`, static model pricing switches to **RouterPlus Pass peak list price** (`$0.30` input, `$0.006` cached input, `$1.20` output per 1M tokens) to match Pass metering. Otherwise pricing follows `/api/models.json`.
- No `x-tm-tools` header is attached by default, so requests remain eligible for Pass coverage.
- Keys marked **Use credit only** or attached to a routing policy bypass the Pass; paid server tools and batch requests always bill credit.
- **Why web console session is needed for exact quota & limits**: public `GET /v1/usage` only returns prepaid credit balance and the latest 20 attempts, and `GET /v1/limits` reports Gateway/Credit limits (e.g. `20 RPM` trial rate before buying credits), which are separate from Pass limits (`60 RPM · 6M TPM · 5x` on Pass). Signing in with a console session reads `/api/me`, `/console/pass`, and `/console/limits` directly for exact `$used / $limit`, percentage, renewal date/status, first-24h unlock marker, `Limits (Pass)` (`pass_only: true` shows `Limits (Pass)` only; `pass_only: false` shows both `Limits (Pass)` and `Limits (Credit)`), and `Credit only` key warnings.
- **Full backward compatibility**: existing API-key-only accounts keep working without any config change. The misleading fake 100% progress bar on `RouterPlus Pass (recent)` is removed (text-only display), and `/v1/limits` array parsing is fixed and labeled `Limits (Credit / Gateway)` so it is never confused with Pass limits. Prepaid credit stays `aside: true` so `$0` credit never disables a Pass account; on active Pass cards with a Pass-eligible key, a `$0` `Credit balance` window is omitted to keep the card compact (top-level `balance` is still kept for CLI / JSON, and the window reappears when balance > `$0`, Pass is inactive, or the key is `Credit only`).

## Features

- **Five sign-in methods**:
  1. `RouterPlus API key` (`tm_vk_…`, no console cookie stored)
  2. `Sign in with RouterPlus (Browser)` (OAuth 2.0 PKCE `S256` with local loopback callback)
  3. `RouterPlus Console (Email & Password / Email Code · Pass quota)` (Clerk sign-in with email OTP/TOTP second factor, or leave password blank for passwordless email code when enabled on the account)
  4. `RouterPlus Console (Browser Session Cookie · Pass quota)` (paste `Cookie` header from `app.routerplus.com` or raw `tm_s`; include `__Host-rp_clerk_client` for silent renewal; ideal for SSO logins, Cloudflare challenges, or shared proxy IP `429` limits)
  5. `RouterPlus API key (Custom region / gateway URL)` (e.g. `https://api-in.routerplus.com/v1`)
- **In-place account upgrade**: re-signing in on an existing API-key account preserves its `tm_vk_…` key and custom `baseURL`/`consoleURL` metadata without creating duplicate keys or duplicate rows (`auth.same`).
- **Silent refresh & graceful fallback**: renews the 7-day `tm_s` cookie via `auth.refresh` (`refreshLead: 12h`) and `client.auth.lock`; falls back to `/v1/usage` with `signIn: "kept"` if the console session expires so inference keeps running.
- **Dynamic model discovery, multi-protocol passthrough, request hygiene, three-tier timeouts, safe retries, zero-buffering SSE guard**: merges `GET /v1/models` with `GET /api/models.json`, maps primary Anthropic/Responses/Chat dialects automatically, declares alternate surfaces via Magpie's `model.also` so clients relay natively without unnecessary translation (`tm/*` Optimize endpoints exclude `/v1/responses`, and non-OpenAI Responses passthrough is controlled by `passthrough_responses`), strips `x-magpie-*` headers, remaps upstream `401` to `502`, and emits native terminal error frames on interrupted streams.
- **Card actions** (compact single row of 3 buttons): `Pass Console` (`/console/pass`), `Usage` (`/console/usage`), and `Sync Key` (`sync-key`) for console sessions, or `API Keys` (`/console/keys`) for API-key-only accounts. `open-keys` and `open-billing` remain supported for `magpie quota action` CLI calls.

## Security boundary

- API keys and optional console cookies are stored only by Magpie inside `plugin-auth.json` (`0600`). The plugin writes no credential files and logs no secrets.
- Console cookies (`tm_s` / `__Host-rp_clerk_client`) carry broader permissions than inference-only API keys (billing & key pages). Use API-key-only sign-in if you prefer not to store a console session.

## Install & Usage

```sh
# Install from GitHub
magpie plugin add github:bluenight91/magpie-plugins

# Or from a local directory
magpie plugin add ./opencode-routerplus-auth

# Sign in
magpie plugin login routerplus

# Upgrade an existing account in place (preserves key and options)
magpie plugin login routerplus --account "API key …9496"

# Optional: restrict to RouterPlus Pass model (uses peak list price)
magpie plugin options magpie-plugins '{"pass_only": true}'

# Test and inspect usage
magpie provider test routerplus deepseek/deepseek-v4.1-flash-1214
magpie quota
```

## Advanced Options

| Option | Default | Description |
| --- | --- | --- |
| `pass_only` | `false` | Expose and allow only `deepseek/deepseek-v4.1-flash-1214` (with Pass peak list pricing) |
| `disable_auto_cache` | `false` | Send `x-tm-auto-cache: off` |
| `passthrough_responses` | `true` | Relay `/v1/responses` directly to RouterPlus for non-OpenAI models via `model.also` (RouterPlus Preview); turn off to translate in Magpie instead |
| `baseURL` | `https://api.routerplus.com/v1` | Custom gateway base URL |
| `consoleURL` | `https://app.routerplus.com` | Custom console base URL |
| `keyName` | `RouterPlus Pass` | Virtual key name reused/created on fresh console sign-in |
| `userAgent` | `""` | Optional User-Agent header for console requests |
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
