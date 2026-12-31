import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import {
  SessionExpiredError,
  buildConsoleMagpieUsage,
  fetchLimitsPage,
  fetchMe,
  fetchPassPage,
  formatRateLimits,
} from "./console.mjs"
import {
  DEFAULT_PASS_KEY_NAME,
  apiKeyOf,
  canRefreshClerk,
  decodeSessionState,
} from "./session.mjs"

export const PROVIDER = "routerplus"
export const PROVIDER_NAME = "RouterPlus"
export const DEFAULT_API_BASE = "https://api.routerplus.com/v1"
export const DEFAULT_CONSOLE_BASE = "https://app.routerplus.com"
export const ICON_URL = "https://app.routerplus.com/favicon.svg"
export const KEYS_URL = "https://app.routerplus.com/console/keys"
export const BILLING_URL = "https://app.routerplus.com/console/billing"
export const PASS_URL = "https://app.routerplus.com/console/pass"
export const USAGE_URL = "https://app.routerplus.com/console/usage"
export const PASS_MODEL_ID = "deepseek/deepseek-v4.1-flash-1214"
export const PASS_PEAK_COST = Object.freeze({
  input: 0.3,
  output: 1.2,
  cache_read: 0.006,
  cache_write: 0,
})
export const DEFAULT_MAX_CONCURRENCY = 5

export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 60_000
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 90_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 630_000
export const DEFAULT_PASS_STREAM_TIMEOUT_MS = 1_830_000
export const DEFAULT_META_TIMEOUT_MS = 15_000
export const CATALOG_TTL_MS = 10 * 60 * 1000
export const DEFAULT_MAX_RETRIES = 1
export const OAUTH_TIMEOUT_MS = 5 * 60 * 1000

export const DEFAULT_APP_TITLE = "Magpie"
export const DEFAULT_APP_REFERER = "https://usemagpie.ai"

export const NPM_CHAT = "@ai-sdk/openai-compatible"
export const NPM_ANTHROPIC = "@ai-sdk/anthropic"
export const NPM_RESPONSES = "@ai-sdk/openai"

const PASS_EFFORTS = ["none", "low", "medium", "high", "max"]
const GPT_63_EFFORTS = ["low", "medium", "high", "xhigh", "max"]

const PRIORITY_MODELS = [
  PASS_MODEL_ID,
  "deepseek/deepseek-v4.1-flash",
  "deepseek/deepseek-v4-pro",
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-haiku-5-5",
  "claude-fable-5-2",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gpt-6-luna",
  "gpt-5.6-terra",
  "moonshotai/kimi-k3.1-pro",
  "z-ai/glm-5.3",
  "z-ai/glm-5.3-flash",
  "google/gemini-3.5-flash",
  "google/gemini-3.1-pro",
  "x-ai/grok-4.6",
  "minimax/minimax-m3",
  "qwen/qwen4-35b-a3b",
]

const PRIORITY_RANK = new Map(PRIORITY_MODELS.map((id, i) => [id, i]))

const STATIC_FALLBACK_SPECS = [
  {
    id: PASS_MODEL_ID,
    name: "DeepSeek V4.1 Flash 1214",
    npm: NPM_CHAT,
    context: 1_040_000,
    output: 163_840,
    catalogMaxOutput: 943_718,
    reasoning: true,
    interleaved: true,
    efforts: PASS_EFFORTS,
    inputModalities: ["text"],
    cost: { input: 0.14, output: 0.22, cache_read: 0.006, cache_write: 0 },
    tag: "Pass",
    released: "2026-12-14",
  },
  {
    id: "deepseek/deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    npm: NPM_CHAT,
    context: 1_048_576,
    output: 163_840,
    catalogMaxOutput: 524_288,
    reasoning: true,
    interleaved: true,
    efforts: PASS_EFFORTS,
    inputModalities: ["text"],
    cost: { input: 0.12, output: 0.8, cache_read: 0.008, cache_write: 0 },
    released: "2026-09-10",
  },
  {
    id: "claude-sonnet-5-6",
    name: "Claude Sonnet 5.6",
    npm: NPM_ANTHROPIC,
    context: 1_000_000,
    output: 128_000,
    catalogMaxOutput: 128_000,
    reasoning: true,
    interleaved: false,
    efforts: PASS_EFFORTS,
    inputModalities: ["text", "image", "file"],
    cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  },
  {
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    npm: NPM_ANTHROPIC,
    context: 1_000_000,
    output: 128_000,
    catalogMaxOutput: 128_000,
    reasoning: true,
    interleaved: false,
    efforts: PASS_EFFORTS,
    inputModalities: ["text", "image", "file"],
    cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
    released: "2026-12-21",
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    npm: NPM_ANTHROPIC,
    context: 1_000_000,
    output: 128_000,
    catalogMaxOutput: 128_000,
    reasoning: true,
    interleaved: false,
    efforts: PASS_EFFORTS,
    inputModalities: ["text", "image", "file"],
    cost: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  },
  {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    npm: NPM_RESPONSES,
    context: 1_050_000,
    output: 128_000,
    catalogMaxOutput: 128_000,
    reasoning: true,
    interleaved: false,
    efforts: PASS_EFFORTS,
    inputModalities: ["text", "image", "file"],
    cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  },
  {
    id: "gpt-6-luna",
    name: "GPT-6 Luna",
    npm: NPM_RESPONSES,
    context: 1_050_000,
    output: 128_000,
    catalogMaxOutput: 128_000,
    reasoning: true,
    interleaved: false,
    efforts: PASS_EFFORTS,
    inputModalities: ["text", "image", "file"],
    cost: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  },
]

const STATIC_FALLBACK_MAP = new Map(STATIC_FALLBACK_SPECS.map((m) => [m.id, m]))

const REASONING_MODEL_RE =
  /(?:^|\/)(?:deepseek-v4|claude-(?:opus|sonnet|haiku|fable)-5|claude-sonnet-4-5|gpt-6|gpt-5|glm-5|kimi-k3|qwen3|qwen4|minimax-m3|grok-4|gemini-3|mimo-v2|step-5|nemotron-3)/i

const RESPONSES_MODEL_RE = /^gpt-(?:6(?:\.\d+)?|5\.6)-(?:astra|sol|luna|terra)$/i
const ALL_CHAT_DIALECTS = [NPM_CHAT, NPM_ANTHROPIC, NPM_RESPONSES]
const OPENAI_RESPONSES_MODEL_RE =
  /^(?:gpt-(?:6(?:\.\d+)?|5\.6)-(?:astra|sol|luna|terra)|gpt-4(?:o(?:-mini)?|\.1(?:-mini|-nano)?))$/i

const FELL_BACK_SYM = Symbol.for("magpie.fellBack")
const FELL_BACK_WHY_SYM = Symbol.for("magpie.fellBackWhy")

const TRANSIENT_ERROR_TYPES = new Set([
  "gateway_error",
  "guardrails_unavailable",
])

const NON_RETRYABLE_4XX_BY_DEFAULT = true

// ---------------------------------------------------------------------------
// URL & options helpers
// ---------------------------------------------------------------------------

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  if (i < min) return min
  if (i > max) return max
  return i
}

function readBool(value, fallback = false) {
  if (typeof value === "boolean") return value
  if (value === "true" || value === "1") return true
  if (value === "false" || value === "0") return false
  return fallback
}

function asNumber(value, fallback = undefined) {
  if (value === null || value === undefined || value === "") return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function normalizeApiBase(raw) {
  const trimmed = String(raw ?? "").trim()
  if (!trimmed) return DEFAULT_API_BASE
  const url = new URL(trimmed)
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("RouterPlus API base URL must use https:// or http://")
  }
  if (url.username || url.password) {
    throw new Error("RouterPlus API base URL must not contain embedded credentials")
  }
  url.search = ""
  url.hash = ""
  const pathname = url.pathname.replace(/\/+$/, "")
  if (!pathname || pathname === "/") {
    url.pathname = "/v1"
  } else {
    url.pathname = pathname
  }
  return url.href.replace(/\/+$/, "")
}

export function normalizeConsoleBase(raw) {
  const trimmed = String(raw ?? "").trim()
  if (!trimmed) return DEFAULT_CONSOLE_BASE
  const url = new URL(trimmed)
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("RouterPlus console URL must use https:// or http://")
  }
  if (url.username || url.password) {
    throw new Error("RouterPlus console URL must not contain embedded credentials")
  }
  url.search = ""
  url.hash = ""
  return url.href.replace(/\/+$/, "")
}

export function gatewayRootOf(apiBase) {
  const normalized = normalizeApiBase(apiBase)
  return normalized.replace(/\/v1$/i, "")
}

function normalizeServerTools(raw) {
  if (!raw) return ""
  const list = Array.isArray(raw) ? raw : String(raw).split(",")
  const cleaned = list
    .map((item) => String(item ?? "").trim())
    .filter((item) => item && /^[a-z0-9_.:-]+$/i.test(item))
  return [...new Set(cleaned)].join(",")
}

export function resolveOptions(pluginOptions = {}, magpie, authMetadata) {
  const opts = pluginOptions && typeof pluginOptions === "object" ? pluginOptions : {}
  const passOnlyRaw = magpie?.option?.(PROVIDER, "pass_only")
  const disableAutoCacheRaw = magpie?.option?.(PROVIDER, "disable_auto_cache")
  const passthroughResponsesRaw = magpie?.option?.(PROVIDER, "passthrough_responses")
  const baseCandidate = authMetadata?.baseURL || opts.baseURL || DEFAULT_API_BASE
  const consoleCandidate = authMetadata?.consoleURL || opts.consoleURL || DEFAULT_CONSOLE_BASE

  let baseURL = DEFAULT_API_BASE
  try {
    baseURL = normalizeApiBase(baseCandidate)
  } catch {
    baseURL = DEFAULT_API_BASE
  }

  let consoleURL = DEFAULT_CONSOLE_BASE
  try {
    consoleURL = normalizeConsoleBase(consoleCandidate)
  } catch {
    consoleURL = DEFAULT_CONSOLE_BASE
  }

  const appTitle =
    opts.appTitle === undefined || opts.appTitle === null
      ? DEFAULT_APP_TITLE
      : String(opts.appTitle).trim()
  const appReferer =
    opts.appReferer === undefined || opts.appReferer === null
      ? DEFAULT_APP_REFERER
      : String(opts.appReferer).trim()
  const keyName =
    typeof opts.keyName === "string" && opts.keyName.trim()
      ? opts.keyName.trim()
      : DEFAULT_PASS_KEY_NAME
  const userAgent =
    typeof opts.userAgent === "string" && opts.userAgent.trim()
      ? opts.userAgent.trim()
      : ""

  return {
    pass_only: readBool(passOnlyRaw !== undefined ? passOnlyRaw : opts.pass_only, false),
    disable_auto_cache: readBool(
      disableAutoCacheRaw !== undefined ? disableAutoCacheRaw : opts.disable_auto_cache,
      false,
    ),
    passthrough_responses: readBool(
      passthroughResponsesRaw !== undefined ? passthroughResponsesRaw : opts.passthrough_responses,
      true,
    ),
    baseURL,
    consoleURL,
    maxConcurrency: clampInt(opts.maxConcurrency, DEFAULT_MAX_CONCURRENCY, 1, 1000),
    firstByteTimeoutMs: clampInt(opts.firstByteTimeoutMs, DEFAULT_FIRST_BYTE_TIMEOUT_MS, 50, 300_000),
    streamIdleTimeoutMs: clampInt(opts.streamIdleTimeoutMs, DEFAULT_STREAM_IDLE_TIMEOUT_MS, 50, 600_000),
    requestTimeoutMs: clampInt(opts.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 50, 3_600_000),
    passStreamTimeoutMs: clampInt(opts.passStreamTimeoutMs, DEFAULT_PASS_STREAM_TIMEOUT_MS, 50, 3_600_000),
    metaTimeoutMs: clampInt(opts.metaTimeoutMs, DEFAULT_META_TIMEOUT_MS, 50, 60_000),
    maxRetries: clampInt(opts.maxRetries, DEFAULT_MAX_RETRIES, 0, 3),
    serverTools: normalizeServerTools(opts.serverTools),
    appTitle,
    appReferer,
    keyName,
    userAgent,
  }
}

export function sanitizeSessionId(value) {
  if (typeof value !== "string" && typeof value !== "number") return ""
  return String(value)
    .replace(/[^\x20-\x7e]/g, "")
    .trim()
    .slice(0, 256)
}

export function createModelMaxOutputStore() {
  const map = new Map()
  for (const spec of STATIC_FALLBACK_SPECS) {
    if (spec.catalogMaxOutput) map.set(spec.id, spec.catalogMaxOutput)
  }
  return map
}

// ---------------------------------------------------------------------------
// Surface detection & error formatting
// ---------------------------------------------------------------------------

export function detectSurface(urlOrPath) {
  let pathname = String(urlOrPath ?? "")
  try {
    pathname = new URL(pathname).pathname
  } catch {
    pathname = pathname.split("?")[0]
  }
  if (/\/messages(?:\/|$)/i.test(pathname)) return "anthropic"
  if (/\/responses(?:\/|$)/i.test(pathname)) return "responses"
  return "openai"
}

function openAIErrorType(status, code) {
  if (code === "insufficient_quota") return "insufficient_quota"
  if (code === "context_length_exceeded" || code === "context_overflow") return "invalid_request_error"
  if (code === "rate_limit_exceeded" || code === "rate_limit") return "rate_limit_error"
  if (status === 401) return "authentication_error"
  if (status === 403) return "permission_error"
  if (status === 404) return "invalid_request_error"
  if (status === 400 || status === 413) return "invalid_request_error"
  if (status === 429) return "rate_limit_error"
  return "api_error"
}

function anthropicErrorType(status, code) {
  if (code === "insufficient_quota") return "billing_error"
  if (code === "rate_limit" || code === "rate_limit_exceeded" || status === 429) return "rate_limit_error"
  if (status === 401) return "authentication_error"
  if (status === 403) return "permission_error"
  if (status === 404) return "not_found_error"
  if (status === 413) return "request_too_large"
  if (status === 400) return "invalid_request_error"
  return "api_error"
}

export function makeErrorResponse(surface, status, code, message, extraHeaders = {}) {
  const headers = new Headers(extraHeaders)
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  headers.delete("content-encoding")

  const body =
    surface === "anthropic"
      ? {
          type: "error",
          error: {
            type: anthropicErrorType(status, code),
            message,
            error_type: code,
          },
        }
      : {
          error: {
            code,
            message,
            type: openAIErrorType(status, code),
            metadata: { error_type: code },
          },
        }

  return new Response(JSON.stringify(body), { status, headers })
}

export function formatSseTerminalError(surface, code, message, model = "") {
  if (surface === "anthropic") {
    const payload = {
      type: "error",
      error: {
        type: "api_error",
        message,
        error_type: code,
      },
    }
    return `event: error\ndata: ${JSON.stringify(payload)}\n\n`
  }
  if (surface === "responses") {
    const payload = {
      type: "response.failed",
      response: {
        id: "resp_routerplus_error",
        status: "failed",
        ...(model ? { model } : {}),
        error: {
          code: "server_error",
          message,
          metadata: { error_type: code },
        },
      },
    }
    return `event: response.failed\ndata: ${JSON.stringify(payload)}\n\n`
  }
  const payload = {
    id: "chatcmpl-routerplus-error",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model || PASS_MODEL_ID,
    choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }],
    error: {
      code,
      message,
      type: "gateway_error",
      metadata: { error_type: code },
    },
  }
  return `data: ${JSON.stringify(payload)}\n\n`
}

// ---------------------------------------------------------------------------
// Model metadata & discovery
// ---------------------------------------------------------------------------

function makeVariants(efforts) {
  if (!efforts?.length) return {}
  return Object.fromEntries(efforts.map((effort) => [effort, { reasoningEffort: effort }]))
}

function dialectForModel(id, catalogEntry) {
  if (catalogEntry?.providers?.some((p) => p?.dialect === "anthropic") || /^claude-/i.test(id)) {
    return NPM_ANTHROPIC
  }
  if (RESPONSES_MODEL_RE.test(id)) return NPM_RESPONSES
  return NPM_CHAT
}

function isNativeResponsesModel(id, catalogEntry) {
  return (
    OPENAI_RESPONSES_MODEL_RE.test(id) ||
    Boolean(catalogEntry?.providers?.some((p) => p?.id === "openai"))
  )
}

export function alsoDialectsForModel(
  id,
  primaryNpm,
  catalogEntry,
  { passthroughResponses = true } = {},
) {
  const allowResponses =
    !/^tm\//i.test(id) &&
    (primaryNpm === NPM_RESPONSES ||
      isNativeResponsesModel(id, catalogEntry) ||
      passthroughResponses)
  return ALL_CHAT_DIALECTS.filter((npm) => {
    if (npm === primaryNpm) return false
    if (npm === NPM_RESPONSES && !allowResponses) return false
    return true
  })
}

function effortsForModel(id) {
  if (id === PASS_MODEL_ID) return PASS_EFFORTS
  if (/^gpt-6\.3-astra$/i.test(id)) return GPT_63_EFFORTS
  if (REASONING_MODEL_RE.test(id)) return PASS_EFFORTS
  return []
}

function mapInputModalities(list) {
  const source = Array.isArray(list) && list.length ? list : ["text"]
  const set = new Set(source.map((x) => String(x).toLowerCase()))
  const input = {
    text: set.has("text") || set.size === 0,
    image: set.has("image"),
    audio: set.has("audio"),
    video: set.has("video"),
    pdf: set.has("file") || set.has("pdf"),
  }
  const attachment = input.image || input.audio || input.video || input.pdf
  return { input, attachment, list: [...set] }
}

function costFromCatalog(pricing) {
  if (!pricing || typeof pricing !== "object") {
    return { input: 0, output: 0, cache: { read: 0, write: 0 } }
  }
  return {
    input: asNumber(pricing.prompt, 0),
    output: asNumber(pricing.completion, 0),
    cache: {
      read: asNumber(pricing.cached_prompt, 0),
      write: asNumber(pricing.cache_write, 0),
    },
  }
}

function modelRank(id, originalIndex) {
  const rank = PRIORITY_RANK.get(id)
  return rank !== undefined ? rank : PRIORITY_MODELS.length + originalIndex
}

export function buildConfigModels({ passOnly = false, passthroughResponses = true } = {}) {
  const specs = passOnly
    ? STATIC_FALLBACK_SPECS.filter((s) => s.id === PASS_MODEL_ID)
    : STATIC_FALLBACK_SPECS

  const out = {}
  for (const spec of specs) {
    const cost = passOnly && spec.id === PASS_MODEL_ID ? PASS_PEAK_COST : spec.cost
    out[spec.id] = {
      name: spec.name,
      npm: spec.npm,
      provider: { npm: spec.npm },
      also: alsoDialectsForModel(spec.id, spec.npm, null, { passthroughResponses }),
      limit: { context: spec.context, output: spec.output },
      reasoning: spec.reasoning,
      tool_call: true,
      modalities: { input: spec.inputModalities, output: ["text"] },
      cost: {
        input: cost.input,
        output: cost.output,
        cache_read: cost.cache_read,
        cache_write: cost.cache_write,
      },
      variants: makeVariants(spec.efforts),
      ...(spec.tag ? { tag: spec.tag } : {}),
      ...(spec.released ? { release_date: spec.released } : {}),
    }
  }
  return out
}

function buildFallbackModelsMap(apiBase, passOnly, maxOutputStore, passthroughResponses = true) {
  const specs = passOnly
    ? STATIC_FALLBACK_SPECS.filter((s) => s.id === PASS_MODEL_ID)
    : STATIC_FALLBACK_SPECS

  const out = {}
  for (const spec of specs) {
    if (maxOutputStore && spec.catalogMaxOutput) {
      maxOutputStore.set(spec.id, spec.catalogMaxOutput)
    }
    const { input, attachment } = mapInputModalities(spec.inputModalities)
    const cost = passOnly && spec.id === PASS_MODEL_ID ? PASS_PEAK_COST : spec.cost
    out[spec.id] = {
      id: spec.id,
      providerID: PROVIDER,
      name: spec.name,
      api: { id: spec.id, url: apiBase, npm: spec.npm },
      also: alsoDialectsForModel(spec.id, spec.npm, null, { passthroughResponses }),
      status: "active",
      headers: {},
      options: {},
      limit: { context: spec.context, output: spec.output },
      capabilities: {
        temperature: true,
        reasoning: spec.reasoning,
        attachment,
        toolcall: true,
        input,
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        ...(spec.interleaved ? { interleaved: true } : {}),
      },
      cost: {
        input: cost.input,
        output: cost.output,
        cache: { read: cost.cache_read, write: cost.cache_write },
      },
      variants: makeVariants(spec.efforts),
      release_date: spec.released ?? "",
      ...(spec.tag ? { tag: spec.tag } : {}),
    }
  }
  return out
}

export function buildDynamicModels({ liveItems, catalogModels, apiBase, passOnly = false, passthroughResponses = true, maxOutputStore }) {
  const catalogById = new Map()
  for (const entry of Array.isArray(catalogModels) ? catalogModels : []) {
    if (entry?.id) catalogById.set(entry.id, entry)
  }

  const liveIds = new Set()
  for (const item of Array.isArray(liveItems) ? liveItems : []) {
    if (typeof item?.id === "string" && item.id) liveIds.add(item.id)
  }

  const entries = []
  const items = Array.isArray(liveItems) ? liveItems : []
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const id = item?.id
    if (typeof id !== "string" || !id) continue

    // Skip Cursor rp-* aliases when canonical Claude model is present or canonical_slug is set
    if (item.canonical_slug) continue
    if (/^rp-/i.test(id)) {
      const hasClaudeCanonical =
        liveIds.has(id.replace(/^rp-/i, "claude-")) ||
        catalogById.has(id.replace(/^rp-/i, "claude-"))
      if (hasClaudeCanonical) continue
    }

    const meta = catalogById.get(id)
    const fallback = STATIC_FALLBACK_MAP.get(id)

    const outputModalities = item.architecture?.output_modalities ?? meta?.output_modalities
    if (Array.isArray(outputModalities) && outputModalities.length > 0 && !outputModalities.includes("text")) {
      continue
    }

    if (passOnly && id !== PASS_MODEL_ID) continue

    const npm = dialectForModel(id, meta) ?? fallback?.npm ?? NPM_CHAT
    const inputModalitiesRaw = item.architecture?.input_modalities ?? meta?.input_modalities ?? fallback?.inputModalities
    const { input, attachment } = mapInputModalities(inputModalitiesRaw)

    const context = asNumber(meta?.context_length, fallback?.context ?? 128_000)
    const trueMaxOutput = asNumber(meta?.max_output_tokens, fallback?.catalogMaxOutput)
    if (maxOutputStore && trueMaxOutput && trueMaxOutput > 0) {
      maxOutputStore.set(id, trueMaxOutput)
    }

    const outputLimit =
      id === PASS_MODEL_ID
        ? 163_840
        : Math.min(trueMaxOutput && trueMaxOutput > 0 ? trueMaxOutput : 32_768, 163_840)

    const efforts = effortsForModel(id)
    const reasoning = efforts.length > 0 || Boolean(fallback?.reasoning)
    const interleaved = id === PASS_MODEL_ID || /^deepseek\/deepseek-v4/i.test(id)

    const model = {
      id,
      providerID: PROVIDER,
      name: meta?.display_name || fallback?.name || id,
      api: { id, url: apiBase, npm },
      also: alsoDialectsForModel(id, npm, meta, { passthroughResponses }),
      status: "active",
      headers: {},
      options: {},
      limit: { context, output: outputLimit },
      capabilities: {
        temperature: true,
        reasoning,
        attachment,
        toolcall: true,
        input,
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        ...(interleaved ? { interleaved: true } : {}),
      },
      cost:
        passOnly && id === PASS_MODEL_ID
          ? {
              input: PASS_PEAK_COST.input,
              output: PASS_PEAK_COST.output,
              cache: { read: PASS_PEAK_COST.cache_read, write: PASS_PEAK_COST.cache_write },
            }
          : meta?.pricing_usd_per_million
            ? costFromCatalog(meta.pricing_usd_per_million)
            : fallback
              ? {
                  input: fallback.cost.input,
                  output: fallback.cost.output,
                  cache: { read: fallback.cost.cache_read, write: fallback.cost.cache_write },
                }
              : { input: 0, output: 0, cache: { read: 0, write: 0 } },
      variants: makeVariants(efforts),
      release_date: meta?.released ?? fallback?.released ?? "",
      ...(id === PASS_MODEL_ID ? { tag: "Pass" } : {}),
    }

    entries.push({ id, model, rank: modelRank(id, i) })
  }

  entries.sort((a, b) => a.rank - b.rank)
  const out = {}
  for (const entry of entries) {
    out[entry.id] = entry.model
  }
  return out
}

export function createCatalogCache({ ttlMs = CATALOG_TTL_MS, now = Date.now } = {}) {
  const byUrl = new Map()
  return async function fetchCatalog(consoleBase, { fetchImpl = fetch, timeoutMs = DEFAULT_META_TIMEOUT_MS } = {}) {
    const url = `${normalizeConsoleBase(consoleBase)}/api/models.json`
    const cached = byUrl.get(url)
    if (cached && now() - cached.fetchedAt < ttlMs) return cached.models

    try {
      const res = await fetchImpl(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) return cached?.models ?? []
      const json = await res.json()
      const models = Array.isArray(json?.models) ? json.models : []
      byUrl.set(url, { models, fetchedAt: now() })
      return models
    } catch {
      return cached?.models ?? []
    }
  }
}

async function readErrorSummary(res) {
  const text = await res.text().catch(() => "")
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  const errorType =
    parsed?.error?.metadata?.error_type ||
    parsed?.error?.error_type ||
    parsed?.error?.code ||
    res.headers.get("x-tm-error-code") ||
    ""
  const message =
    parsed?.error?.message ||
    (text && text.length < 300 && !/^\s*</.test(text) ? text.trim() : `RouterPlus answered HTTP ${res.status}`)
  const origin =
    res.headers.get("x-tm-error-origin") ||
    parsed?.error?.metadata?.origin ||
    ""
  return { errorType: String(errorType), message: String(message), origin: String(origin) }
}

export async function loadAccountModels({
  auth,
  apiBase,
  consoleBase,
  passOnly = false,
  passthroughResponses = true,
  fetchImpl = fetch,
  fetchCatalog,
  timeoutMs = DEFAULT_META_TIMEOUT_MS,
  maxOutputStore,
}) {
  const apiKey = apiKeyOf(auth)
  if (!apiKey) {
    return buildFallbackModelsMap(apiBase, passOnly, maxOutputStore, passthroughResponses)
  }

  const modelsUrl = `${normalizeApiBase(apiBase)}/models`
  const catalogPromise = fetchCatalog
    ? fetchCatalog(consoleBase, { fetchImpl, timeoutMs })
    : Promise.resolve([])

  let liveRes
  try {
    liveRes = await fetchImpl(modelsUrl, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    const fallback = buildFallbackModelsMap(apiBase, passOnly, maxOutputStore, passthroughResponses)
    const reason = err?.message || "network error"
    fallback[FELL_BACK_SYM] = true
    fallback[FELL_BACK_WHY_SYM] = `Could not load RouterPlus model list (${reason}); showing default models.`
    return fallback
  }

  if (liveRes.status === 401) {
    const { errorType, message, origin } = await readErrorSummary(liveRes)
    if (origin !== "upstream" && (errorType === "auth" || errorType === "key_expired" || !errorType)) {
      throw Object.assign(new Error(message || "RouterPlus API key is invalid or expired. Sign in again."), {
        signIn: "expired",
      })
    }
    throw new Error(message || "RouterPlus returned HTTP 401 while listing models.")
  }

  if (liveRes.status === 403) {
    const { message } = await readErrorSummary(liveRes)
    throw new Error(message || "RouterPlus denied access to the model list (HTTP 403).")
  }

  if (!liveRes.ok) {
    const { message } = await readErrorSummary(liveRes)
    const fallback = buildFallbackModelsMap(apiBase, passOnly, maxOutputStore, passthroughResponses)
    fallback[FELL_BACK_SYM] = true
    fallback[FELL_BACK_WHY_SYM] = `Could not load RouterPlus model list (${message}); showing default models.`
    return fallback
  }

  let liveJson
  try {
    liveJson = await liveRes.json()
  } catch {
    const fallback = buildFallbackModelsMap(apiBase, passOnly, maxOutputStore, passthroughResponses)
    fallback[FELL_BACK_SYM] = true
    fallback[FELL_BACK_WHY_SYM] = "Could not parse RouterPlus model list; showing default models."
    return fallback
  }

  const liveItems = Array.isArray(liveJson?.data) ? liveJson.data : []
  const catalogModels = await catalogPromise
  const built = buildDynamicModels({
    liveItems,
    catalogModels,
    apiBase: normalizeApiBase(apiBase),
    passOnly,
    passthroughResponses,
    maxOutputStore,
  })

  if (Object.keys(built).length === 0 && !passOnly) {
    const fallback = buildFallbackModelsMap(apiBase, passOnly, maxOutputStore, passthroughResponses)
    fallback[FELL_BACK_SYM] = true
    fallback[FELL_BACK_WHY_SYM] = "RouterPlus returned no chat models for this key; showing default models."
    return fallback
  }

  return built
}

// ---------------------------------------------------------------------------
// Request sanitization
// ---------------------------------------------------------------------------

function sanitizeTokenLimit(obj, field, maxOutput) {
  if (!(field in obj) || obj[field] === null || obj[field] === undefined) return false
  const n = Number(obj[field])
  if (!Number.isFinite(n) || n <= 0) {
    delete obj[field]
    return true
  }
  let next = Math.floor(n)
  if (next <= 0) {
    delete obj[field]
    return true
  }
  if (maxOutput && maxOutput > 0 && next > maxOutput) {
    next = maxOutput
  }
  if (next !== obj[field]) {
    obj[field] = next
    return true
  }
  return false
}

export function sanitizeRequestBody(rawBody, surface, maxOutputStore) {
  if (typeof rawBody !== "string" || !rawBody.trim()) {
    return { body: rawBody, model: "", stream: false, modified: false }
  }
  let obj
  try {
    obj = JSON.parse(rawBody)
  } catch {
    return { body: rawBody, model: "", stream: false, modified: false }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { body: rawBody, model: "", stream: false, modified: false }
  }

  const model = typeof obj.model === "string" ? obj.model : ""
  const stream = obj.stream === true
  const maxOutput = model && maxOutputStore ? maxOutputStore.get(model) : undefined
  let modified = false

  if (surface === "openai") {
    if (
      obj.max_tokens !== undefined &&
      obj.max_tokens !== null &&
      obj.max_completion_tokens !== undefined &&
      obj.max_completion_tokens !== null &&
      Number(obj.max_tokens) !== Number(obj.max_completion_tokens)
    ) {
      delete obj.max_tokens
      modified = true
    }
    if (sanitizeTokenLimit(obj, "max_tokens", maxOutput)) modified = true
    if (sanitizeTokenLimit(obj, "max_completion_tokens", maxOutput)) modified = true

    if (obj.reasoning && typeof obj.reasoning === "object" && !Array.isArray(obj.reasoning)) {
      if (obj.reasoning_effort === undefined || obj.reasoning_effort === null) {
        if (obj.reasoning.enabled === false) {
          obj.reasoning_effort = "none"
        } else if (typeof obj.reasoning.effort === "string" && obj.reasoning.effort.trim()) {
          obj.reasoning_effort = obj.reasoning.effort.trim()
        }
      }
      delete obj.reasoning
      modified = true
    }
  } else if (surface === "responses") {
    if (obj.store === true) {
      obj.store = false
      modified = true
    }
    if (sanitizeTokenLimit(obj, "max_output_tokens", maxOutput)) modified = true
  } else if (surface === "anthropic") {
    if (sanitizeTokenLimit(obj, "max_tokens", maxOutput)) modified = true
  }

  return {
    body: modified ? JSON.stringify(obj) : rawBody,
    model,
    stream,
    modified,
  }
}

// ---------------------------------------------------------------------------
// SSE streaming wrapper & response normalization
// ---------------------------------------------------------------------------

function createTerminalTracker(surface) {
  let lineBuf = ""
  let currentEvent = ""
  let terminated = false

  function inspectLine(rawLine) {
    if (terminated) return
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line === "") {
      currentEvent = ""
      return
    }
    if (line.startsWith(":")) return

    if (line.startsWith("event:")) {
      currentEvent = line.slice(6).trim()
      if (surface === "anthropic" && (currentEvent === "message_stop" || currentEvent === "error")) {
        terminated = true
      } else if (
        surface === "responses" &&
        (currentEvent === "response.completed" ||
          currentEvent === "response.incomplete" ||
          currentEvent === "response.failed")
      ) {
        terminated = true
      }
      return
    }

    if (line.startsWith("data:")) {
      const data = line.slice(5).trim()
      if (!data) return
      if (surface === "openai") {
        if (data === "[DONE]") {
          terminated = true
          return
        }
        if (data.startsWith("{") && (data.includes("finish_reason") || data.includes('"error"'))) {
          try {
            const parsed = JSON.parse(data)
            if (
              parsed?.error ||
              (Array.isArray(parsed?.choices) &&
                parsed.choices.some((c) => c?.finish_reason === "error"))
            ) {
              terminated = true
            }
          } catch {
            // ignore non-JSON chunk fragment
          }
        }
      } else if (surface === "anthropic") {
        if (
          data.startsWith("{") &&
          (data.includes('"message_stop"') || data.includes('"error"'))
        ) {
          try {
            const parsed = JSON.parse(data)
            if (parsed?.type === "message_stop" || parsed?.type === "error") {
              terminated = true
            }
          } catch {
            // ignore
          }
        }
      } else if (surface === "responses") {
        if (
          data.startsWith("{") &&
          (data.includes('"response.completed"') ||
            data.includes('"response.incomplete"') ||
            data.includes('"response.failed"'))
        ) {
          try {
            const parsed = JSON.parse(data)
            if (
              parsed?.type === "response.completed" ||
              parsed?.type === "response.incomplete" ||
              parsed?.type === "response.failed"
            ) {
              terminated = true
            }
          } catch {
            // ignore
          }
        }
      }
    }
  }

  return {
    push(text) {
      if (terminated) return
      lineBuf += text
      let idx = lineBuf.indexOf("\n")
      while (idx !== -1) {
        inspectLine(lineBuf.slice(0, idx))
        lineBuf = lineBuf.slice(idx + 1)
        if (terminated) return
        idx = lineBuf.indexOf("\n")
      }
    },
    flush() {
      if (!terminated && lineBuf) {
        inspectLine(lineBuf)
        lineBuf = ""
      }
    },
    isTerminated() {
      return terminated
    },
  }
}

export function wrapSseStream(response, { surface, model, idleTimeoutMs, abortState, clearTimers, resetIdleTimer }) {
  const upstreamBody = response.body
  if (!upstreamBody) {
    clearTimers()
    return response
  }

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const tracker = createTerminalTracker(surface)
  let reader = null
  let closed = false

  function emitErrorAndClose(controller, message) {
    if (closed) return
    closed = true
    clearTimers()
    if (!tracker.isTerminated()) {
      controller.enqueue(encoder.encode(formatSseTerminalError(surface, "upstream_error", message, model)))
    }
    try {
      controller.close()
    } catch {
      // stream already closed
    }
  }

  const wrapped = new ReadableStream({
    start(controller) {
      reader = upstreamBody.getReader()
      resetIdleTimer()

      const pump = async () => {
        try {
          while (!closed) {
            const { value, done } = await reader.read()
            if (done) {
              tracker.push(decoder.decode())
              tracker.flush()
              if (closed) return
              if (abortState.reason === "caller_abort") {
                closed = true
                clearTimers()
                controller.close()
                return
              }
              if (abortState.reason === "stream_idle_timeout") {
                emitErrorAndClose(
                  controller,
                  `RouterPlus stream timed out after ${Math.round(idleTimeoutMs / 1000)}s of inactivity.`,
                )
                return
              }
              if (abortState.reason === "total_timeout") {
                emitErrorAndClose(controller, "RouterPlus stream exceeded the request deadline.")
                return
              }
              if (!tracker.isTerminated()) {
                emitErrorAndClose(
                  controller,
                  "RouterPlus stream ended unexpectedly before completion.",
                )
                return
              }
              closed = true
              clearTimers()
              controller.close()
              return
            }

            if (value && value.byteLength > 0) {
              resetIdleTimer()
              controller.enqueue(value)
              tracker.push(decoder.decode(value, { stream: true }))
            }
          }
        } catch (err) {
          if (closed) return
          if (abortState.reason === "caller_abort") {
            closed = true
            clearTimers()
            try {
              controller.error(err)
            } catch {
              // ignore
            }
            return
          }
          if (abortState.reason === "stream_idle_timeout") {
            emitErrorAndClose(
              controller,
              `RouterPlus stream timed out after ${Math.round(idleTimeoutMs / 1000)}s of inactivity.`,
            )
            return
          }
          if (abortState.reason === "total_timeout") {
            emitErrorAndClose(controller, "RouterPlus stream exceeded the request deadline.")
            return
          }
          emitErrorAndClose(controller, `RouterPlus stream interrupted: ${err?.message || "read error"}`)
        }
      }

      pump()
    },
    cancel(reason) {
      closed = true
      abortState.reason = abortState.reason || "caller_abort"
      clearTimers()
      abortState.controller.abort(reason)
      if (reader) {
        return reader.cancel(reason).catch(() => {})
      }
    },
  })

  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(wrapped, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function wrapNonStreamLifecycle(response, { clearTimers, abortState }) {
  const upstreamBody = response.body
  if (!upstreamBody) {
    clearTimers()
    return response
  }
  let reader = null
  const stream = new ReadableStream({
    start(controller) {
      reader = upstreamBody.getReader()
      const pump = async () => {
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) {
              clearTimers()
              controller.close()
              return
            }
            if (value && value.byteLength > 0) controller.enqueue(value)
          }
        } catch (err) {
          clearTimers()
          try {
            controller.error(err)
          } catch {
            // ignore
          }
        }
      }
      pump()
    },
    cancel(reason) {
      abortState.reason = abortState.reason || "caller_abort"
      clearTimers()
      abortState.controller.abort(reason)
      if (reader) return reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: new Headers(response.headers),
  })
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return undefined
  const seconds = Number(headerVal)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000)
  }
  const dateMs = Date.parse(headerVal)
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now())
  }
  return undefined
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function isRetryableResponse(status, headers, errorType, isJson) {
  if (headers.get("x-should-retry") === "false") return false
  if (status === 429 || status === 504) return false
  if (status < 500 && NON_RETRYABLE_4XX_BY_DEFAULT) return false

  if (status === 503) {
    const limitKind = headers.get("x-tm-limit-kind")
    if (
      limitKind === "health" ||
      errorType === "guardrails_unavailable" ||
      errorType === "gateway_error" ||
      !isJson
    ) {
      return true
    }
    return false
  }

  if (status === 502) {
    if (!isJson || errorType === "model_unavailable") return true
    return false
  }

  return false
}

async function normalizeErrorResponse(response, surface) {
  const status = response.status
  const rawText = await response.text().catch(() => "")
  const headersOut = new Headers(response.headers)
  headersOut.delete("content-length")
  headersOut.delete("content-encoding")

  let parsed = null
  const contentType = response.headers.get("content-type") || ""
  if (rawText && (contentType.includes("json") || rawText.trimStart().startsWith("{"))) {
    try {
      parsed = JSON.parse(rawText)
    } catch {
      parsed = null
    }
  }

  if (!parsed || typeof parsed !== "object") {
    const isCfError = status === 502 || status === 504 || /^\s*</.test(rawText) || /error code:\s*\d+/i.test(rawText)
    const code = status === 504 ? "upstream_error" : status === 503 ? "gateway_error" : status === 502 ? "upstream_error" : "gateway_error"
    const msg = isCfError
      ? `RouterPlus gateway returned HTTP ${status} (transient proxy/edge error).`
      : rawText.trim().slice(0, 300) || `RouterPlus returned HTTP ${status}.`
    headersOut.set("X-Magpie-Sign-In", "kept")
    if ((status === 502 || status === 503 || status === 504) && !headersOut.has("retry-after")) {
      headersOut.set("Retry-After", "2")
    }
    return makeErrorResponse(surface, status, code, msg, headersOut)
  }

  const errorType = String(
    parsed?.error?.metadata?.error_type ||
      parsed?.error?.error_type ||
      parsed?.error?.code ||
      headersOut.get("x-tm-error-code") ||
      "",
  )
  const origin = String(
    headersOut.get("x-tm-error-origin") || parsed?.error?.metadata?.origin || "",
  )

  let outStatus = status
  if (status === 401 && origin === "upstream") {
    outStatus = 502
    headersOut.set("X-Magpie-Sign-In", "kept")
  } else if (status === 401 && (errorType === "auth" || errorType === "key_expired" || !errorType)) {
    headersOut.set("X-Magpie-Sign-In", "expired")
  } else {
    headersOut.set("X-Magpie-Sign-In", "kept")
  }

  if (outStatus === 429 && errorType === "rate_limit" && !headersOut.has("retry-after")) {
    headersOut.set("Retry-After", "10")
  }

  headersOut.set("content-type", contentType.includes("json") ? contentType : "application/json")
  return new Response(rawText, {
    status: outStatus,
    statusText: outStatus === status ? response.statusText : "Bad Gateway",
    headers: headersOut,
  })
}

async function readInitBody(input, init) {
  if (init?.body !== undefined && init?.body !== null) {
    return init.body
  }
  if (input instanceof Request && input.body) {
    try {
      return await input.clone().text()
    } catch {
      return undefined
    }
  }
  return undefined
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException("The operation was aborted.", "AbortError")
}

export function createRouterPlusFetch({
  apiKey,
  getOptions,
  fetchImpl = fetch,
  maxOutputStore,
}) {
  return async function routerPlusFetch(input, init = {}) {
    const opts = typeof getOptions === "function" ? getOptions() : resolveOptions()
    const rawUrl = input instanceof Request ? input.url : String(input)
    const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase()
    const surface = detectSurface(rawUrl)

    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      for (const [k, v] of new Headers(init.headers).entries()) {
        headers.set(k, v)
      }
    }

    // Strip internal x-magpie-* headers before leaving for RouterPlus
    for (const key of [...headers.keys()]) {
      if (key.toLowerCase().startsWith("x-magpie-")) {
        headers.delete(key)
      }
    }

    // Force Bearer auth as authoritative (per RouterPlus docs, Bearer overrides x-api-key)
    headers.set("authorization", `Bearer ${apiKey}`)
    headers.delete("x-api-key")

    if (opts.appReferer && !headers.has("http-referer")) {
      headers.set("HTTP-Referer", opts.appReferer)
    }
    if (opts.appTitle && !headers.has("x-title")) {
      headers.set("X-Title", opts.appTitle)
    }
    if (opts.disable_auto_cache) {
      headers.set("x-tm-auto-cache", "off")
    }
    if (opts.serverTools && !opts.pass_only && !headers.has("x-tm-tools")) {
      headers.set("x-tm-tools", opts.serverTools)
    }

    const rawBody = await readInitBody(input, init)
    const sanitized =
      typeof rawBody === "string"
        ? sanitizeRequestBody(rawBody, surface, maxOutputStore)
        : { body: rawBody, model: "", stream: false, modified: false }

    if (sanitized.modified) {
      headers.delete("content-length")
      if (!headers.has("content-type")) headers.set("content-type", "application/json")
    }

    // Enforce Pass-only guard locally before hitting network
    if (opts.pass_only && sanitized.model && sanitized.model !== PASS_MODEL_ID) {
      return makeErrorResponse(
        surface,
        403,
        "guardrail_blocked",
        `Model "${sanitized.model}" is blocked because "RouterPlus Pass only" is enabled. Switch to "${PASS_MODEL_ID}" or disable the option in RouterPlus provider settings.`,
        { "X-Magpie-Sign-In": "kept" },
      )
    }

    const callerSignal = init?.signal || (input instanceof Request ? input.signal : undefined)
    const isPassStream = sanitized.model === PASS_MODEL_ID && sanitized.stream
    const totalTimeoutMs = isPassStream ? opts.passStreamTimeoutMs : opts.requestTimeoutMs
    const maxAttempts = 1 + (method === "POST" || method === "GET" ? opts.maxRetries : 0)

    const abortState = {
      controller: new AbortController(),
      reason: "",
    }
    let firstByteTimer = null
    let idleTimer = null
    let totalTimer = null

    const clearFirstByteTimer = () => {
      if (firstByteTimer !== null) {
        clearTimeout(firstByteTimer)
        firstByteTimer = null
      }
    }
    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }
    const clearTotalTimer = () => {
      if (totalTimer !== null) {
        clearTimeout(totalTimer)
        totalTimer = null
      }
    }
    const clearAllTimers = () => {
      clearFirstByteTimer()
      clearIdleTimer()
      clearTotalTimer()
      if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort)
    }
    const resetIdleTimer = () => {
      clearIdleTimer()
      idleTimer = setTimeout(() => {
        if (!abortState.reason) abortState.reason = "stream_idle_timeout"
        abortState.controller.abort(new Error("RouterPlus stream idle timeout"))
      }, opts.streamIdleTimeoutMs)
    }
    const onCallerAbort = () => {
      if (!abortState.reason) abortState.reason = "caller_abort"
      clearAllTimers()
      abortState.controller.abort(makeAbortError(callerSignal))
    }

    if (callerSignal) {
      if (callerSignal.aborted) {
        throw makeAbortError(callerSignal)
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true })
    }

    totalTimer = setTimeout(() => {
      if (!abortState.reason) abortState.reason = "total_timeout"
      clearFirstByteTimer()
      clearIdleTimer()
      abortState.controller.abort(new Error("RouterPlus request total timeout"))
    }, totalTimeoutMs)

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const canRetry = attempt < maxAttempts - 1
      clearFirstByteTimer()
      firstByteTimer = setTimeout(() => {
        if (!abortState.reason) abortState.reason = "first_byte_timeout"
        abortState.controller.abort(new Error("RouterPlus first-byte timeout"))
      }, opts.firstByteTimeoutMs)

      let response
      try {
        response = await fetchImpl(rawUrl, {
          ...init,
          method,
          headers,
          body: sanitized.body,
          signal: abortState.controller.signal,
        })
      } catch (err) {
        clearFirstByteTimer()
        if (abortState.reason === "caller_abort" || callerSignal?.aborted) {
          clearAllTimers()
          throw makeAbortError(callerSignal)
        }
        if (abortState.reason === "first_byte_timeout" || abortState.reason === "total_timeout") {
          const reason = abortState.reason
          clearAllTimers()
          const msg =
            reason === "first_byte_timeout"
              ? `RouterPlus did not send response headers within ${Math.round(opts.firstByteTimeoutMs / 1000)}s.`
              : `RouterPlus request exceeded the ${Math.round(totalTimeoutMs / 1000)}s deadline.`
          return makeErrorResponse(surface, 504, "upstream_error", msg, {
            "X-Magpie-Sign-In": "kept",
            "Retry-After": "2",
          })
        }
        if (canRetry) {
          try {
            await sleepAbortable(1500, abortState.controller.signal)
            continue
          } catch {
            clearAllTimers()
            throw makeAbortError(callerSignal)
          }
        }
        clearAllTimers()
        throw err
      }

      clearFirstByteTimer()

      if (response.ok) {
        const contentType = response.headers.get("content-type") || ""
        if (contentType.toLowerCase().includes("text/event-stream")) {
          return wrapSseStream(response, {
            surface,
            model: sanitized.model,
            idleTimeoutMs: opts.streamIdleTimeoutMs,
            abortState,
            clearTimers: clearAllTimers,
            resetIdleTimer,
          })
        }
        return wrapNonStreamLifecycle(response, { clearTimers: clearAllTimers, abortState })
      }

      // Non-2xx: inspect before deciding safe pre-commit retry vs returning error
      if (canRetry) {
        const peek = await response.clone().text().catch(() => "")
        const contentType = response.headers.get("content-type") || ""
        let parsed = null
        if (peek && (contentType.includes("json") || peek.trimStart().startsWith("{"))) {
          try {
            parsed = JSON.parse(peek)
          } catch {
            parsed = null
          }
        }
        const errType = String(
          parsed?.error?.metadata?.error_type ||
            parsed?.error?.error_type ||
            parsed?.error?.code ||
            response.headers.get("x-tm-error-code") ||
            "",
        )
        if (isRetryableResponse(response.status, response.headers, errType, Boolean(parsed))) {
          // Release body before sleeping
          await response.body?.cancel?.().catch(() => {})
          const retryMs = Math.min(parseRetryAfterMs(response.headers.get("retry-after")) ?? 1500, 3000)
          try {
            await sleepAbortable(retryMs, abortState.controller.signal)
            continue
          } catch {
            if (abortState.reason === "caller_abort" || callerSignal?.aborted) {
              clearAllTimers()
              throw makeAbortError(callerSignal)
            }
            clearAllTimers()
            return makeErrorResponse(
              surface,
              504,
              "upstream_error",
              "RouterPlus request deadline expired while waiting to retry.",
              { "X-Magpie-Sign-In": "kept" },
            )
          }
        }
      }

      clearAllTimers()
      return normalizeErrorResponse(response, surface)
    }

    clearAllTimers()
    return makeErrorResponse(surface, 502, "upstream_error", "RouterPlus request failed after retries.", {
      "X-Magpie-Sign-In": "kept",
    })
  }
}

// ---------------------------------------------------------------------------
// OAuth 2.0 PKCE S256 browser sign-in
// ---------------------------------------------------------------------------

function base64Url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function safeEqualString(a, b) {
  const ab = Buffer.from(String(a))
  const bb = Buffer.from(String(b))
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

function htmlPage(title, body) {
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
    `<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:12vh auto;padding:0 24px;color:#111;line-height:1.5}h1{font-size:20px;margin-bottom:8px}p{color:#555}</style>` +
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>`
}

export async function startRouterPlusOAuth({
  consoleBase = DEFAULT_CONSOLE_BASE,
  apiBase = DEFAULT_API_BASE,
  exchangeUrl,
  keyLabel = "Magpie",
  timeoutMs = OAUTH_TIMEOUT_MS,
  fetchImpl = fetch,
  signal: authorizeSignal,
} = {}) {
  const consoleRoot = normalizeConsoleBase(consoleBase)
  const targetExchangeUrl = exchangeUrl || `${gatewayRootOf(apiBase)}/api/v1/auth/keys`

  const verifier = base64Url(randomBytes(48))
  const challenge = base64Url(createHash("sha256").update(verifier).digest())
  const state = base64Url(randomBytes(16))

  let resolveCode
  let rejectCode
  const codePromise = new Promise((resolve, reject) => {
    resolveCode = resolve
    rejectCode = reject
  })

  let settled = false
  const settleResolve = (val) => {
    if (settled) return
    settled = true
    resolveCode(val)
  }
  const settleReject = (err) => {
    if (settled) return
    settled = true
    rejectCode(err)
  }

  const server = createServer((req, res) => {
    let url
    try {
      url = new URL(req.url || "/", "http://127.0.0.1")
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" })
      res.end("Bad request")
      return
    }
    if (url.pathname !== "/callback") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      res.end("Not found")
      return
    }
    const gotState = url.searchParams.get("state") || ""
    if (!safeEqualString(gotState, state)) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" })
      res.end(htmlPage("State mismatch", "This sign-in callback could not be verified. Please try again in Magpie."))
      return
    }
    const err = url.searchParams.get("error")
    if (err) {
      const desc = url.searchParams.get("error_description") || err
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" })
      res.end(htmlPage("Sign-in cancelled", desc))
      settleReject(new Error(`RouterPlus sign-in was not approved: ${desc}`))
      return
    }
    const code = url.searchParams.get("code") || ""
    if (!code) {
      res.writeHead(400, { "content-type": "text/html; charset=utf-8" })
      res.end(htmlPage("Missing code", "RouterPlus did not return an authorization code."))
      settleReject(new Error("RouterPlus callback did not include an authorization code."))
      return
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end(htmlPage("Connected to Magpie", "You can close this browser tab and return to Magpie."))
    settleResolve(code)
  })

  const closeServer = () => {
    try {
      server.close()
      server.closeAllConnections?.()
    } catch {
      // ignore
    }
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject)
      resolve()
    })
  })

  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  if (!port) {
    closeServer()
    throw new Error("Could not bind local OAuth callback port.")
  }

  const callbackUrl = `http://127.0.0.1:${port}/callback?state=${encodeURIComponent(state)}`
  const consentParams = new URLSearchParams({
    callback_url: callbackUrl,
    code_challenge: challenge,
    code_challenge_method: "S256",
    key_label: keyLabel,
  })
  const authUrl = `${consoleRoot}/auth?${consentParams.toString()}`

  const onAuthorizeAbort = () => {
    settleReject(new Error("RouterPlus sign-in was cancelled."))
    closeServer()
  }
  if (authorizeSignal) {
    if (authorizeSignal.aborted) {
      onAuthorizeAbort()
      throw new Error("RouterPlus sign-in was cancelled.")
    }
    authorizeSignal.addEventListener("abort", onAuthorizeAbort, { once: true })
  }

  return {
    url: authUrl,
    instructions: "Approve a RouterPlus API key for Magpie in the browser window that opens.",
    method: "auto",
    async callback(_inputCode, { signal } = {}) {
      let timer = null
      const onAbort = () => {
        settleReject(new Error("RouterPlus sign-in was cancelled."))
      }
      if (signal) {
        if (signal.aborted) {
          closeServer()
          authorizeSignal?.removeEventListener("abort", onAuthorizeAbort)
          return { type: "failed", error: "RouterPlus sign-in was cancelled." }
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
      timer = setTimeout(() => {
        settleReject(new Error("RouterPlus sign-in timed out after 5 minutes."))
      }, timeoutMs)

      let code
      try {
        code = await codePromise
      } catch (err) {
        return { type: "failed", error: String(err?.message || "RouterPlus sign-in failed.").slice(0, 500) }
      } finally {
        if (timer !== null) clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        authorizeSignal?.removeEventListener("abort", onAuthorizeAbort)
        closeServer()
      }

      try {
        const exchangeSignal = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_META_TIMEOUT_MS)])
          : AbortSignal.timeout(DEFAULT_META_TIMEOUT_MS)

        const res = await fetchImpl(targetExchangeUrl, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            code,
            code_verifier: verifier,
            code_challenge_method: "S256",
            redirect_uri: callbackUrl,
          }),
          signal: exchangeSignal,
        })

        const text = await res.text().catch(() => "")
        let data = null
        try {
          data = JSON.parse(text)
        } catch {
          data = null
        }

        if (!res.ok) {
          const msg = data?.error?.message || `RouterPlus key exchange failed (HTTP ${res.status}).`
          return { type: "failed", error: String(msg).slice(0, 500) }
        }

        if (!data?.key || typeof data.key !== "string") {
          return { type: "failed", error: "RouterPlus key exchange did not return an API key." }
        }

        return {
          type: "success",
          key: data.key,
          ...(data.user_id ? { accountId: String(data.user_id) } : {}),
        }
      } catch (err) {
        return {
          type: "failed",
          error: `RouterPlus key exchange failed: ${err?.message || "network error"}`.slice(0, 500),
        }
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Usage, quota & card actions
// ---------------------------------------------------------------------------

function formatUsd(n) {
  const val = asNumber(n, 0)
  const abs = Math.abs(val)
  const decimals = abs > 0 && abs < 0.1 ? 4 : 2
  return `$${val.toFixed(decimals)}`
}

function formatTokens(n) {
  const val = asNumber(n, 0)
  if (val >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(2)}B`
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(val >= 10_000_000 ? 1 : 2)}M`
  if (val >= 1_000) return `${(val / 1_000).toFixed(val >= 10_000 ? 0 : 1)}K`
  return String(Math.round(val))
}

function nextResetForPeriod(period, now = new Date()) {
  const p = String(period || "").toLowerCase()
  if (p === "daily" || p === "day") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString()
  }
  if (p === "weekly" || p === "week") {
    const day = now.getUTCDay()
    const daysUntilMonday = day === 0 ? 1 : 8 - day
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + daysUntilMonday)).toISOString()
  }
  if (p === "monthly" || p === "month") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString()
  }
  return undefined
}

async function fetchJsonSafe(url, apiKey, fetchImpl, timeoutMs) {
  try {
    const res = await fetchImpl(url, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status === 401) {
      const { origin, errorType, message } = await readErrorSummary(res)
      if (origin !== "upstream" && (errorType === "auth" || errorType === "key_expired" || !errorType)) {
        return { ok: false, expired: true, error: message || "Invalid or expired API key." }
      }
      return { ok: false, expired: false, error: message || "HTTP 401" }
    }
    if (!res.ok) {
      const { message } = await readErrorSummary(res)
      return { ok: false, expired: false, error: message || `HTTP ${res.status}` }
    }
    return { ok: true, data: await res.json() }
  } catch (err) {
    return { ok: false, expired: false, error: err?.message || "network error" }
  }
}

function minPositive(values) {
  let min = null
  for (const raw of values) {
    const n = asNumber(raw, null)
    if (n !== null && n > 0 && (min === null || n < min)) {
      min = n
    }
  }
  return min
}

function buildKeyLimitWindow(keyData) {
  const keyLimit = asNumber(keyData?.limit, 0)
  if (!(keyLimit > 0)) return null
  const spentInPeriod = asNumber(keyData?.usage_in_period ?? keyData?.usage, 0)
  const resetsAt = nextResetForPeriod(keyData?.limit_reset)
  return {
    name: keyData?.limit_reset ? `Key limit (${keyData.limit_reset})` : "Key spend limit",
    amount: spentInPeriod,
    limit: keyLimit,
    unit: "USD",
    display: `${formatUsd(spentInPeriod)} / ${formatUsd(keyLimit)}`,
    ...(resetsAt ? { resetsAt } : {}),
  }
}

export function extractEffectiveLimits(limitsData, keyData, { name = "Limits (Credit)" } = {}) {
  const scopes = Array.isArray(limitsData?.limits) ? limitsData.limits : null
  const rpm = scopes?.length
    ? minPositive(scopes.map((s) => s?.rpm))
    : (asNumber(limitsData?.rpm, null) ??
      asNumber(limitsData?.effective?.rpm, null) ??
      asNumber(keyData?.rate_limit?.requests, null))
  const tpm = scopes?.length
    ? minPositive(scopes.map((s) => s?.tpm))
    : (asNumber(limitsData?.tpm, null) ?? asNumber(limitsData?.effective?.tpm, null))
  const concurrency = scopes?.length
    ? minPositive(scopes.map((s) => s?.concurrency))
    : (asNumber(limitsData?.concurrency, null) ?? asNumber(limitsData?.effective?.concurrency, null))

  const display = formatRateLimits({ rpm, tpm, concurrency })
  if (!display) return null
  return {
    name,
    aside: true,
    display,
  }
}

function buildActions({ cardActions, hasSession }) {
  if (!cardActions) return undefined
  const actions = [
    { id: "open-pass", label: "Pass Console", labels: { zh: "Pass 控制台" } },
    { id: "open-usage", label: "Usage", labels: { zh: "用量" } },
  ]
  if (hasSession) {
    actions.push({ id: "sync-key", label: "Sync Key", labels: { zh: "同步 Key" } })
  } else {
    actions.push({ id: "open-keys", label: "API Keys", labels: { zh: "API 密钥" } })
  }
  return actions
}

async function readApiUsageOnly({
  apiKey,
  accountId,
  apiBase,
  passOnly,
  actions,
  fetchImpl,
  reqTimeout,
  prefetchedKeyRes,
  prefetchedLimitsRes,
}) {
  const base = normalizeApiBase(apiBase)
  const [usageRes, keyRes, limitsRes] = await Promise.all([
    fetchJsonSafe(`${base}/usage`, apiKey, fetchImpl, reqTimeout),
    prefetchedKeyRes !== undefined
      ? Promise.resolve(prefetchedKeyRes)
      : fetchJsonSafe(`${base}/key`, apiKey, fetchImpl, reqTimeout),
    prefetchedLimitsRes !== undefined
      ? Promise.resolve(prefetchedLimitsRes)
      : fetchJsonSafe(`${base}/limits?model=${encodeURIComponent(PASS_MODEL_ID)}`, apiKey, fetchImpl, reqTimeout),
  ])

  if (usageRes.expired || keyRes.expired || limitsRes.expired) {
    return {
      plan: PROVIDER_NAME,
      error: "RouterPlus API key is invalid or expired. Sign in again.",
      signIn: "expired",
      windows: [],
    }
  }

  if (!usageRes.ok && !keyRes.ok && !limitsRes.ok) {
    return {
      plan: PROVIDER_NAME,
      error: `Could not read RouterPlus usage: ${usageRes.error || keyRes.error || limitsRes.error}`,
      windows: [],
    }
  }

  const usageData = usageRes.ok ? usageRes.data : null
  const keyData = keyRes.ok ? keyRes.data?.data ?? keyRes.data : null
  const limitsData = limitsRes.ok ? limitsRes.data : null

  const recentAttempts = Array.isArray(usageData?.recent_attempts) ? usageData.recent_attempts : []
  const passAttempts = recentAttempts.filter((a) => {
    if (a?.model !== PASS_MODEL_ID) return false
    const cost = asNumber(a?.cost_usd, null)
    const infCost = asNumber(a?.inference_cost_usd, 0)
    const tokens = asNumber(a?.input_tokens, 0) + asNumber(a?.output_tokens, 0)
    return cost === 0 && (infCost > 0 || tokens > 0)
  })

  const hasPassSignal = passOnly || passAttempts.length > 0
  const plan = hasPassSignal
    ? `${PROVIDER_NAME} Pass`
    : keyData?.is_free_tier === true
      ? `${PROVIDER_NAME} (Trial)`
      : PROVIDER_NAME

  const windows = []

  const keyLimitWindow = buildKeyLimitWindow(keyData)
  if (keyLimitWindow) windows.push(keyLimitWindow)

  // Prepaid credit balance stays aside: true so $0 credit never disables a Pass account.
  const balanceUsd = asNumber(usageData?.balance_usd, null)
  if (balanceUsd !== null) {
    const spentUsd = asNumber(usageData?.spent_usd, null)
    const spentSuffix = spentUsd !== null ? ` · ${formatUsd(spentUsd)} spent` : ""
    windows.push({
      name: "Credit balance",
      aside: true,
      display: `${formatUsd(balanceUsd)} left${spentSuffix}`,
    })
  }

  // Informational text-only window (no amount/unit so Magpie never renders a fake 100% bar).
  if (passAttempts.length > 0) {
    let inTok = 0
    let outTok = 0
    let listUsd = 0
    for (const a of passAttempts) {
      inTok += asNumber(a?.input_tokens, 0)
      outTok += asNumber(a?.output_tokens, 0)
      listUsd += asNumber(a?.inference_cost_usd, 0)
    }
    const listNote = listUsd > 0 ? ` · ~${formatUsd(listUsd)} list value` : ""
    windows.push({
      name: "RouterPlus Pass (recent)",
      aside: true,
      display: `${passAttempts.length} reqs · ${formatTokens(inTok)} in · ${formatTokens(outTok)} out${listNote}`,
    })
  }

  const limitsWindow = extractEffectiveLimits(limitsData, keyData, {
    name: hasPassSignal ? "Limits (Credit / Gateway)" : "Limits (Gateway)",
  })
  if (limitsWindow) windows.push(limitsWindow)

  return {
    plan,
    ...(keyData?.label || accountId ? { user: keyData?.label || accountId } : {}),
    ...(balanceUsd !== null ? { balance: formatUsd(balanceUsd) } : {}),
    windows,
    ...(actions ? { actions } : {}),
  }
}

export async function readRouterPlusUsage({
  auth,
  apiBase,
  consoleBase = DEFAULT_CONSOLE_BASE,
  passOnly = false,
  cardActions = false,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_META_TIMEOUT_MS,
  userAgent = "",
  refreshSession,
}) {
  const apiKey = apiKeyOf(auth)
  const state = decodeSessionState(auth?.refresh)
  if (!apiKey && !state) {
    return { plan: PROVIDER_NAME, error: "Sign in to RouterPlus to read usage.", windows: [] }
  }

  const reqTimeout = Math.min(timeoutMs, 10_000)
  const actions = buildActions({ cardActions, hasSession: Boolean(state) })

  if (state) {
    const base = normalizeApiBase(apiBase)
    const consoleRoot = normalizeConsoleBase(state.consoleBase || consoleBase)
    const readConsoleOnce = async (jar) => {
      const [me, pass, limitsPage] = await Promise.all([
        fetchMe({ consoleBase: consoleRoot, jar, fetchImpl, userAgent }),
        fetchPassPage({ consoleBase: consoleRoot, jar, fetchImpl, userAgent }),
        fetchLimitsPage({ consoleBase: consoleRoot, jar, fetchImpl, userAgent }).catch((err) => {
          if (err instanceof SessionExpiredError) throw err
          return null
        }),
      ])
      return { me, pass, limitsPage }
    }

    const [keyRes, limitsRes] = apiKey
      ? await Promise.all([
          fetchJsonSafe(`${base}/key`, apiKey, fetchImpl, reqTimeout),
          fetchJsonSafe(`${base}/limits?model=${encodeURIComponent(PASS_MODEL_ID)}`, apiKey, fetchImpl, reqTimeout),
        ])
      : [{ ok: false, data: null }, { ok: false, data: null }]

    const keyData = keyRes.ok ? keyRes.data?.data ?? keyRes.data : null
    const limitsData = limitsRes.ok ? limitsRes.data : null
    const keyLimitWindow = buildKeyLimitWindow(keyData)
    const creditLimitsWindow = extractEffectiveLimits(limitsData, keyData, {
      name: "Limits (Credit)",
    })

    try {
      const { me, pass, limitsPage } = await readConsoleOnce(state.jar)
      return buildConsoleMagpieUsage({
        pass,
        me,
        apiKey,
        passOnly,
        limitsPage,
        creditLimitsWindow,
        keyLimitWindow,
        actions,
      })
    } catch (err) {
      if (err instanceof SessionExpiredError && canRefreshClerk(state) && typeof refreshSession === "function") {
        try {
          const refreshed = await refreshSession(state)
          if (refreshed?.jar) {
            const { me, pass, limitsPage } = await readConsoleOnce(refreshed.jar)
            return buildConsoleMagpieUsage({
              pass,
              me,
              apiKey,
              passOnly,
              limitsPage,
              creditLimitsWindow,
              keyLimitWindow,
              actions,
            })
          }
        } catch {
          // Fall through to graceful API fallback with signIn: "kept"
        }
      }

      const fallbackMessage =
        err instanceof SessionExpiredError
          ? "RouterPlus console session expired; sign in again to refresh Pass quota."
          : `RouterPlus Pass quota read failed: ${err?.message || "console error"}`

      if (apiKey) {
        const fallback = await readApiUsageOnly({
          apiKey,
          accountId: state.email || auth?.accountId,
          apiBase,
          passOnly,
          actions,
          fetchImpl,
          reqTimeout,
          prefetchedKeyRes: keyRes,
          prefetchedLimitsRes: limitsRes,
        })
        return {
          ...fallback,
          ...(state.email ? { user: state.email } : {}),
          error: fallbackMessage,
          signIn: "kept",
        }
      }

      return {
        plan: PROVIDER_NAME,
        ...(state.email ? { user: state.email } : {}),
        error: fallbackMessage,
        signIn: "kept",
        windows: [
          ...(keyLimitWindow ? [keyLimitWindow] : []),
          ...(creditLimitsWindow ? [creditLimitsWindow] : []),
        ],
        ...(actions ? { actions } : {}),
      }
    }
  }

  return readApiUsageOnly({
    apiKey,
    accountId: auth?.accountId,
    apiBase,
    passOnly,
    actions,
    fetchImpl,
    reqTimeout,
  })
}

export function runRouterPlusAction(id, consoleBase = DEFAULT_CONSOLE_BASE) {
  const root = normalizeConsoleBase(consoleBase)
  if (id === "open-pass") return { url: `${root}/console/pass` }
  if (id === "open-billing") return { url: `${root}/console/billing` }
  if (id === "open-usage") return { url: `${root}/console/usage` }
  if (id === "open-keys") return { url: `${root}/console/keys` }
  throw new Error(`Unknown RouterPlus action: ${id}`)
}
