import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import * as rootMod from "../index.mjs"
import * as routerPlusMod from "./index.mjs"
import {
  exchangeClerkSession,
  refreshConsoleSession,
  startConsoleSignIn,
  submitVerificationCode,
} from "./clerk.mjs"
import {
  buildConsoleMagpieUsage,
  ensurePassKey,
  parseKeysHtml,
  parseLimitsHtml,
  parsePassHtml,
  parsePassPayersHtml,
  parseRenewalDate,
  resolvePassLimits,
} from "./console.mjs"
import {
  applyResponseCookies,
  cookieHeader,
  cookieValue,
  createCookieJar,
  parseCookieString,
  parseSetCookie,
  splitSetCookieHeader,
} from "./cookies.mjs"
import {
  PASS_MODEL_ID,
  PASS_PEAK_COST,
  PROVIDER,
  alsoDialectsForModel,
  buildConfigModels,
  buildDynamicModels,
  createModelMaxOutputStore,
  createRouterPlusFetch,
  extractEffectiveLimits,
  loadAccountModels,
  normalizeApiBase,
  readRouterPlusUsage,
  runRouterPlusAction,
  sanitizeRequestBody,
  sanitizeSessionId,
  startRouterPlusOAuth,
} from "./lib.mjs"
import {
  apiKeyOf,
  canRefreshClerk,
  decodeSessionState,
  encodeSessionState,
  sameRouterPlusAccount,
} from "./session.mjs"

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.()
            server.close(() => done())
          }),
      })
    })
  })
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

describe("module exports", () => {
  test("opencode-routerplus-auth/index.mjs exports ONLY RouterPlusPlugin", () => {
    expect(Object.keys(routerPlusMod)).toEqual(["RouterPlusPlugin"])
    expect(typeof routerPlusMod.RouterPlusPlugin).toBe("function")
  })

  test("root index.mjs exports ONLY RouterPlusPlugin", () => {
    expect(Object.keys(rootMod)).toEqual(["RouterPlusPlugin"])
    expect(typeof rootMod.RouterPlusPlugin).toBe("function")
  })

  test("plugin instantiates cleanly from both entries", async () => {
    const rp = await routerPlusMod.RouterPlusPlugin({})
    expect(rp.auth.provider).toBe(PROVIDER)
    expect(rp.auth.methods.length).toBe(5)
    expect(rp.auth.options.map((o) => o.key)).toEqual([
      "pass_only",
      "disable_auto_cache",
      "passthrough_responses",
    ])
    expect(rp.auth.options[0].label).toBe("RouterPlus Pass only")
    expect(rp.auth.options[2].default).toBe(true)
    expect(typeof rp.auth.refresh).toBe("function")
    expect(typeof rp.auth.same).toBe("function")

    const rpRoot = await rootMod.RouterPlusPlugin({})
    expect(rpRoot.auth.provider).toBe(PROVIDER)
  })
})

describe("URL & config helpers", () => {
  test("normalizeApiBase appends /v1 and rejects credentials", () => {
    expect(normalizeApiBase("https://api-in.routerplus.com")).toBe("https://api-in.routerplus.com/v1")
    expect(normalizeApiBase("https://api.routerplus.com/v1/")).toBe("https://api.routerplus.com/v1")
    expect(() => normalizeApiBase("https://user:pass@api.routerplus.com/v1")).toThrow()
    expect(() => normalizeApiBase("ftp://api.routerplus.com")).toThrow()
  })

  test("sanitizeSessionId strips non-printable ASCII and trims to 256", () => {
    expect(sanitizeSessionId("  abc\n\x00def\t ")).toBe("abcdef")
    expect(sanitizeSessionId("x".repeat(300)).length).toBe(256)
  })

  test("config hook declares routerplus with RouterPlus Pass #1 and respects ??=", async () => {
    const plugin = await routerPlusMod.RouterPlusPlugin({})
    const cfg = {}
    await plugin.config(cfg)
    const modelIds = Object.keys(cfg.provider[PROVIDER].models)
    expect(modelIds[0]).toBe(PASS_MODEL_ID)
    expect(cfg.provider[PROVIDER].models[PASS_MODEL_ID].tag).toBe("Pass")
    expect(cfg.provider[PROVIDER].models[PASS_MODEL_ID].provider).toEqual({
      npm: "@ai-sdk/openai-compatible",
    })
    expect(cfg.provider[PROVIDER].models[PASS_MODEL_ID].also).toEqual([
      "@ai-sdk/anthropic",
      "@ai-sdk/openai",
    ])
    expect(cfg.provider[PROVIDER].models["claude-sonnet-5-6"].provider).toEqual({
      npm: "@ai-sdk/anthropic",
    })
    expect(cfg.provider[PROVIDER].models["claude-sonnet-5-6"].also).toEqual([
      "@ai-sdk/openai-compatible",
      "@ai-sdk/openai",
    ])

    const presetCfg = { provider: { [PROVIDER]: { name: "Custom Name" } } }
    await plugin.config(presetCfg)
    expect(presetCfg.provider[PROVIDER].name).toBe("Custom Name")
  })

  test("chat.headers attaches sanitized x-session-id only for routerplus", async () => {
    const plugin = await routerPlusMod.RouterPlusPlugin({})
    const out = { headers: {} }
    await plugin["chat.headers"](
      { model: { providerID: PROVIDER }, sessionID: "sess-1\n23" },
      out,
    )
    expect(out.headers["x-session-id"]).toBe("sess-123")

    const other = { headers: {} }
    await plugin["chat.headers"](
      { model: { providerID: "other" }, sessionID: "sess-999" },
      other,
    )
    expect(other.headers["x-session-id"]).toBeUndefined()
  })
})

describe("model discovery", () => {
  const sampleCatalog = [
    {
      id: PASS_MODEL_ID,
      display_name: "DeepSeek V4.1 Flash 1214",
      output_modalities: ["text"],
      context_length: 1040000,
      max_output_tokens: 943718,
      pricing_usd_per_million: { prompt: "0.14", cached_prompt: "0.006", completion: "0.22" },
      providers: [{ dialect: "openai" }],
      released: "2026-12-14",
    },
    {
      id: "claude-sonnet-5-6",
      display_name: "Claude Sonnet 5.6",
      output_modalities: ["text"],
      context_length: 1000000,
      max_output_tokens: 128000,
      providers: [{ dialect: "anthropic" }],
    },
    {
      id: "gpt-6.2-sol",
      display_name: "GPT-6.2 Sol",
      output_modalities: ["text"],
      context_length: 1050000,
      max_output_tokens: 128000,
      providers: [{ dialect: "openai" }],
    },
    {
      id: "gpt-image-2",
      display_name: "GPT Image 2",
      output_modalities: ["image"],
    },
  ]

  const sampleLive = [
    { id: "misc/other-model", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
    { id: "gpt-image-2", architecture: { input_modalities: ["text"], output_modalities: ["image"] } },
    { id: "claude-sonnet-5-6", architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] } },
    { id: "rp-sonnet-5-6", canonical_slug: "claude-sonnet-5-6", architecture: { output_modalities: ["text"] } },
    { id: "gpt-6.2-sol", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } },
    { id: PASS_MODEL_ID, architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
  ]

  test("merges catalog, skips rp-* aliases & non-chat models, maps dialects, sorts Pass #1", () => {
    const store = createModelMaxOutputStore()
    const models = buildDynamicModels({
      liveItems: sampleLive,
      catalogModels: sampleCatalog,
      apiBase: "https://api.routerplus.com/v1",
      maxOutputStore: store,
    })

    const ids = Object.keys(models)
    expect(ids[0]).toBe(PASS_MODEL_ID)
    expect(ids).not.toContain("rp-sonnet-5-6")
    expect(ids).not.toContain("gpt-image-2")
    expect(models[PASS_MODEL_ID].api.npm).toBe("@ai-sdk/openai-compatible")
    expect(models[PASS_MODEL_ID].also).toEqual(["@ai-sdk/anthropic", "@ai-sdk/openai"])
    expect(models[PASS_MODEL_ID].tag).toBe("Pass")
    expect(models[PASS_MODEL_ID].limit).toEqual({ context: 1040000, output: 163840 })
    expect(store.get(PASS_MODEL_ID)).toBe(943718)
    expect(models["claude-sonnet-5-6"].api.npm).toBe("@ai-sdk/anthropic")
    expect(models["claude-sonnet-5-6"].also).toEqual([
      "@ai-sdk/openai-compatible",
      "@ai-sdk/openai",
    ])
    expect(models["claude-sonnet-5-6"].capabilities.input.pdf).toBe(true)
    expect(models["claude-sonnet-5-6"].capabilities.input.image).toBe(true)
    expect(models["gpt-6.2-sol"].api.npm).toBe("@ai-sdk/openai")
    expect(models["gpt-6.2-sol"].also).toEqual([
      "@ai-sdk/openai-compatible",
      "@ai-sdk/anthropic",
    ])
  })

  test("declares multi-protocol also dialects and respects passthrough_responses toggle", async () => {
    expect(
      alsoDialectsForModel("tm/eval-v1", "@ai-sdk/openai-compatible", null, {
        passthroughResponses: true,
      }),
    ).toEqual(["@ai-sdk/anthropic"])

    const cfgOff = buildConfigModels({ passthroughResponses: false })
    expect(cfgOff[PASS_MODEL_ID].also).toEqual(["@ai-sdk/anthropic"])
    expect(cfgOff["claude-sonnet-5-6"].also).toEqual(["@ai-sdk/openai-compatible"])
    expect(cfgOff["gpt-6.2-sol"].npm).toBe("@ai-sdk/openai")
    expect(cfgOff["gpt-6.2-sol"].also).toEqual([
      "@ai-sdk/openai-compatible",
      "@ai-sdk/anthropic",
    ])

    const dynamicOff = buildDynamicModels({
      liveItems: [
        ...sampleLive,
        { id: "tm/eval-v1", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
        { id: "gpt-4o-mini", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
      ],
      catalogModels: [
        ...sampleCatalog,
        { id: "gpt-4o-mini", output_modalities: ["text"], providers: [{ id: "openai", dialect: "openai" }] },
      ],
      apiBase: "https://api.routerplus.com/v1",
      passthroughResponses: false,
    })
    expect(dynamicOff[PASS_MODEL_ID].also).toEqual(["@ai-sdk/anthropic"])
    expect(dynamicOff["claude-sonnet-5-6"].also).toEqual(["@ai-sdk/openai-compatible"])
    expect(dynamicOff["tm/eval-v1"].also).toEqual(["@ai-sdk/anthropic"])
    expect(dynamicOff["gpt-6.2-sol"].api.npm).toBe("@ai-sdk/openai")
    expect(dynamicOff["gpt-6.2-sol"].also).toEqual([
      "@ai-sdk/openai-compatible",
      "@ai-sdk/anthropic",
    ])
    expect(dynamicOff["gpt-4o-mini"].also).toEqual([
      "@ai-sdk/anthropic",
      "@ai-sdk/openai",
    ])

    const dynamicOn = buildDynamicModels({
      liveItems: [
        { id: "tm/eval-v1", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
      ],
      catalogModels: [],
      apiBase: "https://api.routerplus.com/v1",
      passthroughResponses: true,
    })
    expect(dynamicOn["tm/eval-v1"].also).toEqual(["@ai-sdk/anthropic"])

    const mockFetchImpl = async (url) => {
      if (String(url).endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: sampleLive }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ models: sampleCatalog }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }

    const pluginDefault = await routerPlusMod.RouterPlusPlugin({}, { fetch: mockFetchImpl })
    const defaultLive = await pluginDefault.provider.models(
      {},
      { auth: { type: "api", key: "tm_vk_ok" } },
    )
    expect(defaultLive[PASS_MODEL_ID].also).toEqual(["@ai-sdk/anthropic", "@ai-sdk/openai"])

    const pluginOff = await routerPlusMod.RouterPlusPlugin(
      {
        magpie: {
          option: (_p, k) => (k === "passthrough_responses" ? false : undefined),
        },
      },
      { fetch: mockFetchImpl },
    )
    const offFallback = await pluginOff.provider.models({}, { auth: null })
    expect(offFallback[PASS_MODEL_ID].also).toEqual(["@ai-sdk/anthropic"])
    expect(offFallback["claude-sonnet-5-6"].also).toEqual(["@ai-sdk/openai-compatible"])

    const offLive = await pluginOff.provider.models(
      {},
      { auth: { type: "api", key: "tm_vk_ok" } },
    )
    expect(offLive[PASS_MODEL_ID].also).toEqual(["@ai-sdk/anthropic"])
    expect(offLive["claude-sonnet-5-6"].also).toEqual(["@ai-sdk/openai-compatible"])
  })

  test("pass_only restricts dynamic and static models strictly to Pass model and uses peak list pricing", () => {
    const cfgPassOnly = buildConfigModels({ passOnly: true })
    expect(Object.keys(cfgPassOnly)).toEqual([PASS_MODEL_ID])
    expect(cfgPassOnly[PASS_MODEL_ID].cost).toEqual(PASS_PEAK_COST)

    const cfgAll = buildConfigModels({ passOnly: false })
    expect(cfgAll[PASS_MODEL_ID].cost.input).toBe(0.14)
    expect(cfgAll[PASS_MODEL_ID].cost.output).toBe(0.22)

    const modelsPassOnly = buildDynamicModels({
      liveItems: sampleLive,
      catalogModels: sampleCatalog,
      apiBase: "https://api.routerplus.com/v1",
      passOnly: true,
    })
    expect(Object.keys(modelsPassOnly)).toEqual([PASS_MODEL_ID])
    expect(modelsPassOnly[PASS_MODEL_ID].cost).toEqual({
      input: 0.3,
      output: 1.2,
      cache: { read: 0.006, write: 0 },
    })

    const modelsAll = buildDynamicModels({
      liveItems: sampleLive,
      catalogModels: sampleCatalog,
      apiBase: "https://api.routerplus.com/v1",
      passOnly: false,
    })
    expect(modelsAll[PASS_MODEL_ID].cost).toEqual({
      input: 0.14,
      output: 0.22,
      cache: { read: 0.006, write: 0 },
    })
  })

  test("loadAccountModels marks signIn expired on 401 auth and fellBack on network failure", async () => {
    const mock401 = async () =>
      new Response(JSON.stringify({ error: { code: "auth", message: "bad key", metadata: { error_type: "auth" } } }), {
        status: 401,
        headers: { "content-type": "application/json", "x-tm-error-code": "auth" },
      })

    let caught = null
    try {
      await loadAccountModels({
        auth: { type: "api", key: "tm_vk_bad" },
        apiBase: "https://api.routerplus.com/v1",
        consoleBase: "https://app.routerplus.com",
        fetchImpl: mock401,
      })
    } catch (err) {
      caught = err
    }
    expect(caught?.signIn).toBe("expired")

    const fallback = await loadAccountModels({
      auth: { type: "api", key: "tm_vk_ok" },
      apiBase: "https://api.routerplus.com/v1",
      consoleBase: "https://app.routerplus.com",
      fetchImpl: async () => {
        throw new Error("ECONNRESET")
      },
    })
    expect(fallback[Symbol.for("magpie.fellBack")]).toBe(true)
    expect(fallback[Symbol.for("magpie.fellBackWhy")]).toContain("ECONNRESET")
    expect(Object.keys(fallback)[0]).toBe(PASS_MODEL_ID)
  })
})

describe("request sanitization", () => {
  test("resolves conflicting max_tokens/max_completion_tokens, clamps, converts reasoning", () => {
    const store = createModelMaxOutputStore()
    const res = sanitizeRequestBody(
      JSON.stringify({
        model: PASS_MODEL_ID,
        max_tokens: 100,
        max_completion_tokens: 9999999,
        reasoning: { enabled: false },
      }),
      "openai",
      store,
    )
    const parsed = JSON.parse(res.body)
    expect(res.modified).toBe(true)
    expect(parsed.max_tokens).toBeUndefined()
    expect(parsed.max_completion_tokens).toBe(943718)
    expect(parsed.reasoning).toBeUndefined()
    expect(parsed.reasoning_effort).toBe("none")
  })

  test("removes non-positive token limits and floors floats", () => {
    const res = sanitizeRequestBody(
      JSON.stringify({ model: "claude-sonnet-5-6", max_tokens: 0 }),
      "anthropic",
    )
    expect(JSON.parse(res.body).max_tokens).toBeUndefined()

    const resp = sanitizeRequestBody(
      JSON.stringify({ model: "gpt-6.2-sol", store: true, max_output_tokens: 100.9 }),
      "responses",
    )
    const parsedResp = JSON.parse(resp.body)
    expect(parsedResp.store).toBe(false)
    expect(parsedResp.max_output_tokens).toBe(100)
  })
})

describe("loader fetch: headers, guardrails, errors, retries, SSE", () => {
  test("sends Bearer auth, strips x-magpie-*, enforces pass_only locally, sets auto-cache off", async () => {
    const seen = []
    const srv = await startMockServer(async (req, res) => {
      seen.push({ url: req.url, headers: req.headers, body: await readBody(req) })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ id: "ok" }))
    })
    try {
      const rpFetch = createRouterPlusFetch({
        apiKey: "tm_vk_secret",
        getOptions: () => ({
          pass_only: true,
          disable_auto_cache: true,
          firstByteTimeoutMs: 2000,
          streamIdleTimeoutMs: 2000,
          requestTimeoutMs: 5000,
          passStreamTimeoutMs: 5000,
          maxRetries: 0,
          serverTools: "parallel:search",
          appTitle: "Magpie",
          appReferer: "https://usemagpie.ai",
        }),
      })

      // Non-pass model blocked locally without hitting network
      const blockedOai = await rpFetch(`${srv.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5-6", messages: [] }),
      })
      expect(blockedOai.status).toBe(403)
      expect(blockedOai.headers.get("X-Magpie-Sign-In")).toBe("kept")
      expect((await blockedOai.json()).error.message).toContain("RouterPlus Pass only")
      expect(seen.length).toBe(0)

      const blockedAnth = await rpFetch(`${srv.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-5-6", messages: [] }),
      })
      expect(blockedAnth.status).toBe(403)
      expect((await blockedAnth.json()).type).toBe("error")
      expect(seen.length).toBe(0)

      // Pass model succeeds, strips x-magpie-*, omits x-tm-tools, disables auto cache
      const okRes = await rpFetch(`${srv.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": "stale-key",
          "x-magpie-caller-agent": "claude",
          "x-session-id": "sess-abc",
        },
        body: JSON.stringify({ model: PASS_MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
      })
      expect(okRes.status).toBe(200)
      expect(await okRes.json()).toEqual({ id: "ok" })
      expect(seen[0].headers.authorization).toBe("Bearer tm_vk_secret")
      expect(seen[0].headers["x-api-key"]).toBeUndefined()
      expect(seen[0].headers["x-magpie-caller-agent"]).toBeUndefined()
      expect(seen[0].headers["x-session-id"]).toBe("sess-abc")
      expect(seen[0].headers["x-tm-auto-cache"]).toBe("off")
      expect(seen[0].headers["x-tm-tools"]).toBeUndefined()
    } finally {
      await srv.close()
    }
  })

  test("normalizes errors, remaps upstream 401 to 502, wraps Cloudflare HTML, retries 503 health once", async () => {
    let healthCalls = 0
    const srv = await startMockServer((req, res) => {
      if (req.url === "/auth401") {
        res.writeHead(401, { "content-type": "application/json", "x-tm-error-code": "auth" })
        res.end(JSON.stringify({ error: { code: "auth", message: "bad key", metadata: { error_type: "auth" } } }))
      } else if (req.url === "/upstream401") {
        res.writeHead(401, {
          "content-type": "application/json",
          "x-tm-error-code": "auth",
          "x-tm-error-origin": "upstream",
        })
        res.end(JSON.stringify({ error: { code: "auth", message: "provider rejected", metadata: { error_type: "auth", origin: "upstream" } } }))
      } else if (req.url === "/quota429") {
        res.writeHead(429, { "content-type": "application/json", "x-tm-error-code": "insufficient_quota" })
        res.end(JSON.stringify({ error: { code: "insufficient_quota", type: "insufficient_quota", message: "empty", metadata: { error_type: "insufficient_quota" } } }))
      } else if (req.url === "/cf502") {
        res.writeHead(502, { "content-type": "text/html" })
        res.end("<html><body>error code: 502</body></html>")
      } else if (req.url === "/health503") {
        healthCalls++
        if (healthCalls === 1) {
          res.writeHead(503, {
            "content-type": "application/json",
            "x-tm-error-code": "gateway_error",
            "x-tm-limit-kind": "health",
            "retry-after": "0",
          })
          res.end(JSON.stringify({ error: { code: "gateway_error", message: "cooling down" } }))
        } else {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ ok: true }))
        }
      }
    })
    try {
      const rpFetch = createRouterPlusFetch({
        apiKey: "tm_vk_test",
        getOptions: () => ({
          pass_only: false,
          disable_auto_cache: false,
          firstByteTimeoutMs: 2000,
          streamIdleTimeoutMs: 2000,
          requestTimeoutMs: 5000,
          passStreamTimeoutMs: 5000,
          maxRetries: 1,
          serverTools: "",
          appTitle: "Magpie",
          appReferer: "https://usemagpie.ai",
        }),
      })

      const r1 = await rpFetch(`${srv.url}/auth401`)
      expect(r1.status).toBe(401)
      expect(r1.headers.get("X-Magpie-Sign-In")).toBe("expired")

      const r2 = await rpFetch(`${srv.url}/upstream401`)
      expect(r2.status).toBe(502)
      expect(r2.headers.get("X-Magpie-Sign-In")).toBe("kept")

      const r3 = await rpFetch(`${srv.url}/quota429`)
      expect(r3.status).toBe(429)
      expect(r3.headers.get("X-Magpie-Sign-In")).toBe("kept")

      const r4 = await rpFetch(`${srv.url}/cf502`)
      expect(r4.status).toBe(502)
      expect(r4.headers.get("X-Magpie-Sign-In")).toBe("kept")
      expect((await r4.json()).error.metadata.error_type).toBe("upstream_error")

      // Wait: cf502 was retried once? Verify r4 returned normalized JSON (retry succeeded on 2nd 502)
      const r5 = await rpFetch(`${srv.url}/health503`)
      expect(r5.status).toBe(200)
      expect(healthCalls).toBe(2)
      expect(await r5.json()).toEqual({ ok: true })
    } finally {
      await srv.close()
    }
  })

  test("handles SSE keep-alives, mid-stream errors, premature EOF, idle timeout, first-byte timeout, and abort", async () => {
    const srv = await startMockServer((req, res) => {
      if (req.url === "/v1/chat/completions?case=ok") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        setTimeout(() => res.write(": processing\n\n"), 60)
        setTimeout(() => res.write(": processing\n\n"), 120)
        setTimeout(() => {
          res.write(`data: {"id":"1","choices":[{"index":0,"delta":{"reasoning_content":"hmm"},"finish_reason":null}]}\n\n`)
          res.write(`data: {"id":"1","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2,"cost":0}}\n\n`)
          res.write("data: [DONE]\n\n")
          res.end()
        }, 180)
      } else if (req.url === "/v1/chat/completions?case=mid_error") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(`data: {"id":"1","choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}],"error":{"code":"upstream_error","message":"boom","metadata":{"error_type":"upstream_error"}}}\n\n`)
        res.end()
      } else if (req.url === "/v1/chat/completions?case=eof") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(`data: {"id":"1","choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n`)
        res.end()
      } else if (req.url === "/v1/messages?case=eof") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write("event: ping\ndata: {\"type\":\"ping\"}\n\n")
        res.end()
      } else if (req.url === "/v1/responses?case=eof") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write("event: response.created\ndata: {\"type\":\"response.created\"}\n\n")
        res.end()
      } else if (req.url === "/v1/chat/completions?case=idle") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(`data: {"id":"1","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n`)
        // intentionally keep open and silent
      } else if (req.url === "/v1/chat/completions?case=slow_headers") {
        // intentionally never send headers
      }
    })
    try {
      const rpFetch = createRouterPlusFetch({
        apiKey: "tm_vk_test",
        getOptions: () => ({
          pass_only: false,
          disable_auto_cache: false,
          firstByteTimeoutMs: 120,
          streamIdleTimeoutMs: 100,
          requestTimeoutMs: 2000,
          passStreamTimeoutMs: 2000,
          maxRetries: 0,
          serverTools: "",
          appTitle: "Magpie",
          appReferer: "https://usemagpie.ai",
        }),
      })

      // Keep-alives reset the 100ms idle timer across a 180ms stream
      const ok = await rpFetch(`${srv.url}/v1/chat/completions?case=ok`, {
        method: "POST",
        body: JSON.stringify({ model: PASS_MODEL_ID, stream: true }),
      })
      const okText = await ok.text()
      expect(okText).toContain(": processing")
      expect(okText).toContain("reasoning_content")
      expect(okText).toContain("data: [DONE]")

      // Mid-stream error preserved without appending [DONE]
      const midErr = await rpFetch(`${srv.url}/v1/chat/completions?case=mid_error`, {
        method: "POST",
        body: JSON.stringify({ model: PASS_MODEL_ID, stream: true }),
      })
      const midText = await midErr.text()
      expect(midText).toContain('"finish_reason":"error"')
      expect(midText).not.toContain("[DONE]")

      // Premature EOF emits terminal error frame on all 3 surfaces
      const eofOai = await (await rpFetch(`${srv.url}/v1/chat/completions?case=eof`)).text()
      expect(eofOai).toContain('"finish_reason":"error"')
      expect(eofOai).not.toContain("[DONE]")

      const eofAnth = await (await rpFetch(`${srv.url}/v1/messages?case=eof`)).text()
      expect(eofAnth).toContain("event: error")

      const eofResp = await (await rpFetch(`${srv.url}/v1/responses?case=eof`)).text()
      expect(eofResp).toContain("event: response.failed")

      // Idle timeout emits error frame without [DONE]
      const idleText = await (await rpFetch(`${srv.url}/v1/chat/completions?case=idle`)).text()
      expect(idleText).toContain('"finish_reason":"error"')
      expect(idleText).toContain("inactivity")
      expect(idleText).not.toContain("[DONE]")

      // First-byte timeout returns 504 JSON with X-Magpie-Sign-In: kept
      const ttfb = await rpFetch(`${srv.url}/v1/chat/completions?case=slow_headers`)
      expect(ttfb.status).toBe(504)
      expect(ttfb.headers.get("X-Magpie-Sign-In")).toBe("kept")

      // Caller AbortSignal rejects immediately
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 30)
      await expect(
        rpFetch(`${srv.url}/v1/chat/completions?case=slow_headers`, { signal: ac.signal }),
      ).rejects.toThrow()
    } finally {
      await srv.close()
    }
  })
})

describe("OAuth PKCE flow", () => {
  test("exchanges code with valid S256 challenge and state verification", async () => {
    let exchangePayload = null
    const mockExchange = await startMockServer(async (req, res) => {
      exchangePayload = JSON.parse(await readBody(req))
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ key: "tm_vk_oauth_123", user_id: "daniel@example.com" }))
    })
    try {
      const flow = await startRouterPlusOAuth({
        consoleBase: "https://app.routerplus.com",
        exchangeUrl: `${mockExchange.url}/api/v1/auth/keys`,
      })
      const authUrl = new URL(flow.url)
      expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256")
      const challenge = authUrl.searchParams.get("code_challenge")
      const callbackUrl = new URL(authUrl.searchParams.get("callback_url"))
      expect(callbackUrl.hostname).toBe("127.0.0.1")

      // Start waiting on callback
      const resultPromise = flow.callback()

      // Wrong state rejected
      const badState = new URL(callbackUrl.href)
      badState.searchParams.set("state", "wrong")
      badState.searchParams.set("code", "bad_code")
      const badRes = await fetch("http://127.0.0.1:" + badState.port + badState.pathname + badState.search)
      expect(badRes.status).toBe(400)

      // Valid state resolves code & triggers exchange
      const good = new URL(callbackUrl.href)
      good.searchParams.set("code", "good_code_123")
      const goodRes = await fetch("http://127.0.0.1:" + good.port + good.pathname + good.search)
      expect(goodRes.status).toBe(200)

      const result = await resultPromise
      expect(result).toEqual({
        type: "success",
        key: "tm_vk_oauth_123",
        accountId: "daniel@example.com",
      })
      expect(exchangePayload.code).toBe("good_code_123")
      const expectedChallenge = createHash("sha256")
        .update(exchangePayload.code_verifier)
        .digest("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "")
      expect(expectedChallenge).toBe(challenge)
    } finally {
      await mockExchange.close()
    }
  })

  test("abort signal cancels waiting OAuth callback cleanly", async () => {
    const flow = await startRouterPlusOAuth({
      consoleBase: "https://app.routerplus.com",
      exchangeUrl: "http://127.0.0.1:9/api/v1/auth/keys",
    })
    const ac = new AbortController()
    const p = flow.callback(undefined, { signal: ac.signal })
    setTimeout(() => ac.abort(), 20)
    const res = await p
    expect(res.type).toBe("failed")
  })
})

describe("usage & card actions", () => {
  test("keeps $0 credit balance aside:true, detects Pass activity, formats key limit & actions", async () => {
    const mockFetch = async (url) => {
      if (url.endsWith("/usage")) {
        return new Response(
          JSON.stringify({
            balance_usd: 0,
            spent_usd: 1.25,
            recent_attempts: [
              {
                model: PASS_MODEL_ID,
                cost_usd: 0,
                inference_cost_usd: 0.42,
                input_tokens: 10000,
                output_tokens: 2000,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.endsWith("/key")) {
        return new Response(
          JSON.stringify({
            data: {
              label: "magpie-key",
              limit: 25,
              usage_in_period: 3.5,
              limit_reset: "monthly",
              rate_limit: { requests: 60 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response(
        JSON.stringify({ rpm: 60, tpm: 6_000_000, concurrency: 5 }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }

    const usage = await readRouterPlusUsage({
      auth: { type: "api", key: "tm_vk_ok" },
      apiBase: "https://api.routerplus.com/v1",
      cardActions: true,
      fetchImpl: mockFetch,
    })

    expect(usage.plan).toBe("RouterPlus Pass")
    expect(usage.user).toBe("magpie-key")
    expect(usage.balance).toBe("$0.00")

    const creditWin = usage.windows.find((w) => w.name === "Credit balance")
    expect(creditWin.aside).toBe(true)
    expect(creditWin.balance).toBeUndefined()

    const passWin = usage.windows.find((w) => w.name === "RouterPlus Pass (recent)")
    expect(passWin.aside).toBe(true)
    expect(passWin.amount).toBeUndefined()
    expect(passWin.unit).toBeUndefined()
    expect(passWin.display).toContain("1 reqs")
    expect(passWin.display).toContain("$0.42")

    const limitWin = usage.windows.find((w) => w.name.includes("monthly"))
    expect(limitWin.amount).toBe(3.5)
    expect(limitWin.limit).toBe(25)
    expect(limitWin.resetsAt).toBeTruthy()

    expect(usage.actions.map((a) => a.id)).toEqual(["open-pass", "open-usage", "open-keys"])
    expect(usage.actions.find((a) => a.id === "open-usage")).toMatchObject({
      label: "Usage",
      labels: { zh: "用量" },
    })
    expect(runRouterPlusAction("open-pass")).toEqual({ url: "https://app.routerplus.com/console/pass" })
    expect(runRouterPlusAction("open-billing")).toEqual({ url: "https://app.routerplus.com/console/billing" })
    expect(runRouterPlusAction("open-usage")).toEqual({ url: "https://app.routerplus.com/console/usage" })
    expect(runRouterPlusAction("open-keys")).toEqual({ url: "https://app.routerplus.com/console/keys" })
  })

  test("extractEffectiveLimits reads real /v1/limits array shape and legacy flat shape", () => {
    const fromArray = extractEffectiveLimits(
      {
        limits: [
          { scope: "platform", rpm: 15000, tpm: 1_000_000_000, concurrency: 2048 },
          { scope: "org", rpm: 20, tpm: 1_000_000, concurrency: 8 },
          { scope: "key", rpm: 20, tpm: 1_000_000, concurrency: 8 },
          { scope: "workspace", rpm: 300, tpm: 1_000_000, concurrency: 8 },
        ],
      },
      { rate_limit: { requests: 300 } },
    )
    expect(fromArray).toEqual({
      name: "Limits (Credit)",
      aside: true,
      display: "20 RPM · 1M TPM · 8x",
    })

    const fromFlat = extractEffectiveLimits(
      { rpm: 60, tpm: 6_000_000, concurrency: 5 },
      null,
      { name: "Limits (Credit / Gateway)" },
    )
    expect(fromFlat).toEqual({
      name: "Limits (Credit / Gateway)",
      aside: true,
      display: "60 RPM · 6M TPM · 5x",
    })
  })

  test("returns signIn expired on 401 auth", async () => {
    const usage = await readRouterPlusUsage({
      auth: { type: "api", key: "tm_vk_expired" },
      apiBase: "https://api.routerplus.com/v1",
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { code: "key_expired", message: "expired" } }), {
          status: 401,
          headers: { "content-type": "application/json", "x-tm-error-code": "key_expired" },
        }),
    })
    expect(usage.signIn).toBe("expired")
  })
})

describe("cookie jar & session state", () => {
  test("splits combined Set-Cookie with Expires commas and handles deletions", () => {
    const combined =
      "tm_s=abc123; Expires=Wed, 06 Jan 2027 02:00:00 GMT; HttpOnly, __Host-rp_clerk_client=xyz; Max-Age=3600; Path=/"
    const parts = splitSetCookieHeader(combined)
    expect(parts.length).toBe(2)

    const now = Date.parse("2026-12-30T02:00:00.000Z")
    const parsed = parseSetCookie(parts[0], now)
    expect(parsed.name).toBe("tm_s")
    expect(parsed.value).toBe("abc123")
    expect(parsed.deleted).toBe(false)
    expect(parsed.expiresAt).toBe(Date.parse("2027-01-06T02:00:00.000Z"))

    const deleted = parseSetCookie("tm_s=; Max-Age=0", now)
    expect(deleted.deleted).toBe(true)

    const jar = createCookieJar()
    applyResponseCookies(jar, new Response("", { headers: { "set-cookie": combined } }), now)
    expect(cookieValue(jar, "tm_s", now)).toBe("abc123")
    expect(cookieHeader(jar, now)).toContain("__Host-rp_clerk_client=xyz")
  })

  test("parseCookieString supports full Cookie header and bare tm_s value", () => {
    const jar1 = parseCookieString("Cookie: tm_s=tok1; __Host-rp_clerk_client=clk1")
    expect(cookieValue(jar1, "tm_s")).toBe("tok1")
    expect(cookieValue(jar1, "__Host-rp_clerk_client")).toBe("clk1")

    const jar2 = parseCookieString("bare_tm_s_value")
    expect(cookieValue(jar2, "tm_s")).toBe("bare_tm_s_value")
  })

  test("encode/decode session state and sameRouterPlusAccount upgrade matching", () => {
    const jar = parseCookieString("tm_s=s1; __Host-rp_clerk_client=c1")
    const encoded = encodeSessionState({
      consoleBase: "https://app.routerplus.com/",
      email: "user@example.com",
      sessionId: "sess_1",
      keyId: "kid_1",
      keyName: "RouterPlus Pass",
      keyPrefix: "tm_vk_123456",
      jar,
    })
    const decoded = decodeSessionState(encoded)
    expect(decoded.consoleBase).toBe("https://app.routerplus.com")
    expect(decoded.email).toBe("user@example.com")
    expect(canRefreshClerk(decoded)).toBe(true)
    expect(decodeSessionState("legacy-refresh")).toBeNull()

    const legacy = { type: "api", key: "tm_vk_same_key_12345678" }
    const upgraded = { type: "oauth", access: "tm_vk_same_key_12345678", refresh: encoded }
    const other = { type: "api", key: "tm_vk_other_key_99999999" }
    expect(apiKeyOf(legacy)).toBe("tm_vk_same_key_12345678")
    expect(apiKeyOf(upgraded)).toBe("tm_vk_same_key_12345678")
    expect(sameRouterPlusAccount(legacy, upgraded)).toBe(true)
    expect(sameRouterPlusAccount(legacy, other)).toBeUndefined()
  })
})

describe("Clerk console sign-in & refresh", () => {
  test("supports password + client trust email_code second factor", async () => {
    const calls = []
    const mockFetch = async (url, init) => {
      calls.push({ url, body: init?.body || "" })
      if (url.includes("/client/sign_ins?")) {
        return new Response(
          JSON.stringify({
            response: {
              id: "sia_1",
              status: "needs_client_trust",
              supported_second_factors: [
                { strategy: "email_code", safe_identifier: "u***@example.com" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/prepare_second_factor")) {
        return new Response(
          JSON.stringify({
            response: { second_factor_verification: { safe_identifier: "u***@example.com" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/attempt_second_factor")) {
        return new Response(
          JSON.stringify({
            response: { id: "sia_1", status: "complete", created_session_id: "sess_ok" },
            client: {
              sessions: [{ id: "sess_ok", status: "active", last_active_token: { jwt: "jwt_1" } }],
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "set-cookie": "__Host-rp_clerk_client=clerk_c; Max-Age=86400; Path=/",
            },
          },
        )
      }
      if (url.endsWith("/auth/clerk/session")) {
        return new Response("", {
          status: 302,
          headers: {
            location: "/console/pass",
            "set-cookie": "tm_s=session_tok; Max-Age=604800; HttpOnly; Path=/",
          },
        })
      }
      return new Response("not found", { status: 404 })
    }

    const step = await startConsoleSignIn({
      consoleBase: "https://app.routerplus.com",
      email: "user@example.com",
      password: "pw",
      fetchImpl: mockFetch,
    })
    expect(step.state).toBe("needs_code")
    expect(step.stage).toBe("second_factor")
    expect(step.strategy).toBe("email_code")

    const completed = await submitVerificationCode({
      consoleBase: "https://app.routerplus.com",
      challenge: step,
      code: "123 456",
      jar: step.jar,
      fetchImpl: mockFetch,
    })
    expect(completed.state).toBe("complete")
    expect(completed.sessionId).toBe("sess_ok")

    const exchanged = await exchangeClerkSession({
      consoleBase: "https://app.routerplus.com",
      sessionId: completed.sessionId,
      clerkJwt: completed.clerkJwt,
      jar: completed.jar,
      fetchImpl: mockFetch,
    })
    expect(cookieValue(exchanged.jar, "tm_s")).toBe("session_tok")
    expect(calls.some((c) => c.body.includes("code=123456"))).toBe(true)
  })

  test("supports passwordless email OTP (first_factor) and handles missing email_code factor", async () => {
    const otpFetch = async (url, init) => {
      if (url.includes("/client/sign_ins?")) {
        expect(init.body).toBe("identifier=sso%40example.com")
        return new Response(
          JSON.stringify({
            response: {
              id: "sia_otp",
              status: "needs_first_factor",
              supported_first_factors: [
                { strategy: "email_code", email_address_id: "ea_1", safe_identifier: "s***@example.com" },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/prepare_first_factor")) {
        return new Response(
          JSON.stringify({ response: { first_factor_verification: { safe_identifier: "s***@example.com" } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/attempt_first_factor")) {
        return new Response(
          JSON.stringify({
            response: { status: "complete", created_session_id: "sess_otp" },
            client: {
              sessions: [{ id: "sess_otp", status: "active", last_active_token: { jwt: "jwt_otp" } }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 404 })
    }

    const step = await startConsoleSignIn({
      consoleBase: "https://app.routerplus.com",
      email: "sso@example.com",
      password: "",
      fetchImpl: otpFetch,
    })
    expect(step.state).toBe("needs_code")
    expect(step.stage).toBe("first_factor")

    const done = await submitVerificationCode({
      consoleBase: "https://app.routerplus.com",
      challenge: step,
      code: "654-321",
      jar: step.jar,
      fetchImpl: otpFetch,
    })
    expect(done.state).toBe("complete")
    expect(done.clerkJwt).toBe("jwt_otp")

    await expect(
      startConsoleSignIn({
        consoleBase: "https://app.routerplus.com",
        email: "nopass@example.com",
        password: "",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              response: { id: "sia_no", status: "needs_first_factor", supported_first_factors: [{ strategy: "password" }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      }),
    ).rejects.toThrow("Browser Session Cookie")
  })

  test("surfaces clear guidance on 429 and Cloudflare challenge and refreshes tm_s", async () => {
    await expect(
      startConsoleSignIn({
        consoleBase: "https://app.routerplus.com",
        email: "u@example.com",
        password: "pw",
        fetchImpl: async () =>
          new Response(JSON.stringify({ errors: [{ message: "Too many requests" }] }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "60" },
          }),
      }),
    ).rejects.toThrow("Browser Session Cookie")

    await expect(
      startConsoleSignIn({
        consoleBase: "https://app.routerplus.com",
        email: "u@example.com",
        password: "pw",
        fetchImpl: async () =>
          new Response("<html>Just a moment... cf-challenge</html>", {
            status: 403,
            headers: { "cf-mitigated": "challenge" },
          }),
      }),
    ).rejects.toThrow("Cloudflare")

    const jar = parseCookieString("__Host-rp_clerk_client=cc1")
    const refreshed = await refreshConsoleSession({
      consoleBase: "https://app.routerplus.com",
      jar,
      fetchImpl: async (url) => {
        if (url.includes("/__clerk/v1/client?")) {
          return new Response(
            JSON.stringify({ response: { sessions: [{ id: "sid_9", status: "active" }] } }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        if (url.includes("/tokens?")) {
          return new Response(JSON.stringify({ jwt: "fresh_jwt" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        if (url.endsWith("/auth/clerk/session")) {
          return new Response("", {
            status: 302,
            headers: { location: "/console/pass", "set-cookie": "tm_s=new_tm_s; Max-Age=604800" },
          })
        }
        return new Response("", { status: 404 })
      },
    })
    expect(cookieValue(refreshed.jar, "tm_s")).toBe("new_tm_s")
    expect(refreshed.sessionId).toBe("sid_9")
  })
})

describe("console HTML parsers & key sync", () => {
  const samplePassHtml = `
    <div data-url="/console/pass/status?org=11111111-2222-3333-4444-555555555555"></div>
    <div class="ps-used"><strong>$0.82</strong> of $125 used</div>
    <div class="ps-bar" aria-label="0.66% used"></div>
    <div class="ps-facts">
      <span>Renews January 29 for $5</span>
      <span>$25 is open now</span>
    </div>
    <button role="switch" aria-checked="true" aria-label="Pay as you go"></button>
    <div class="ps-tier on">
      <span class="ps-tier-name"><b>Pass</b><span>$125 of usage</span></span>
      <span class="ps-tier-price">$5 a month</span>
    </div>
    <table class="ps-keys"><tbody>
      <tr>
        <td>Credit Key <span class="muted">tm_vk_cred1234…</span></td>
        <td>Credit only</td>
        <td><input name="key_id" value="k_cred"><input name="payer" value="pass"></td>
      </tr>
      <tr>
        <td>RouterPlus Pass <span class="muted">tm_vk_pass9999…</span></td>
        <td>Pass first</td>
        <td><input name="key_id" value="k_pass"><input name="payer" value="credit"></td>
      </tr>
    </tbody></table>
  `

  test("parses active Pass page, year rollover, under-$0.01, marker, inactive, and semantic fallback", () => {
    const now = new Date("2026-12-30T02:00:00.000Z")
    expect(parseRenewalDate("Renews January 29 for $5", now)).toBe("2027-01-29T00:00:00.000Z")

    const parsed = parsePassHtml(samplePassHtml, { now })
    expect(parsed.active).toBe(true)
    expect(parsed.orgId).toBe("11111111-2222-3333-4444-555555555555")
    expect(parsed.usedAmount).toBe(0.82)
    expect(parsed.limitAmount).toBe(125)
    expect(parsed.usedPercent).toBe(0.66)
    expect(parsed.renewsAt).toBe("2027-01-29T00:00:00.000Z")
    expect(parsed.renew).toBe("auto")
    expect(parsed.openNowAmount).toBe(25)
    expect(parsed.payAsYouGo).toBe(true)

    const under = parsePassHtml('<div class="ps-used">under $0.01 of $125 used</div>', { now })
    expect(under.active).toBe(true)
    expect(under.underOneCent).toBe(true)
    expect(under.usedAmount).toBe(0)
    expect(under.limitAmount).toBe(125)

    const renamedClasses = parsePassHtml(
      "<main><h1>Subscription</h1><p>$12.50 of $260 used</p><p>Ends February 15</p></main>",
      { now },
    )
    expect(renamedClasses.active).toBe(true)
    expect(renamedClasses.plan).toBe("Pass Plus")
    expect(renamedClasses.usedAmount).toBe(12.5)
    expect(renamedClasses.limitAmount).toBe(260)
    expect(renamedClasses.renew).toBe("off")
    expect(renamedClasses.renewsAt).toBe("2027-02-15T00:00:00.000Z")

    const maxFallback = parsePassHtml("<main><p>$120.00 of $1,500 used</p></main>", { now })
    expect(maxFallback.active).toBe(true)
    expect(maxFallback.plan).toBe("Pass Max")
    expect(maxFallback.usedAmount).toBe(120)
    expect(maxFallback.limitAmount).toBe(1500)

    const reorderedTier = parsePassHtml(
      '<div class="ps-used">$10.00 of $1,500 used</div><div class="on featured ps-tier"><div><span class="ps-tier-name"><b>Pass Max</b><span>$1,500 of usage</span></span></div></div>',
      { now },
    )
    expect(reorderedTier.active).toBe(true)
    expect(reorderedTier.plan).toBe("Pass Max")
    expect(reorderedTier.limitAmount).toBe(1500)

    const inactive = parsePassHtml("<main><p>No active plan</p></main>", { now })
    expect(inactive.active).toBe(false)
  })

  test("parses keys table and ensurePassKey prefers Pass-first key or creates when missing", async () => {
    const keysHtml = `
      <div class="kx-tr"><div role="columnheader">Name</div></div>
      <div class="kx-tr">
        <span class="nm">RouterPlus Pass</span>
        <div class="kx-sub">Old credit</div>
        <div class="kx-pre"><span>tm_vk_cred1234…</span></div>
        <span class="pill">Active</span>
        <button data-key-copy="k_cred">Copy</button>
      </div>
      <div class="kx-tr">
        <span class="nm">RouterPlus Pass</span>
        <div class="kx-sub">Pass key</div>
        <div class="kx-pre"><span>tm_vk_pass9999…</span></div>
        <span class="pill">Active</span>
        <button data-key-copy="k_pass">Copy</button>
      </div>
      <div class="kx-tr off">
        <span class="nm">RouterPlus Pass</span>
        <div class="kx-pre"><span>tm_vk_dead0000…</span></div>
        <span class="pill down">Disabled</span>
        <button data-key-copy="k_dead">Copy</button>
      </div>
    `
    const parsedKeys = parseKeysHtml(keysHtml)
    expect(parsedKeys.length).toBe(3)
    expect(parsedKeys[2].active).toBe(false)

    const payers = parsePassPayersHtml(samplePassHtml)
    const reused = await ensurePassKey({
      consoleBase: "https://app.routerplus.com",
      jar: parseCookieString("tm_s=ok"),
      payers,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/console/keys") && (!init?.method || init.method === "GET")) {
          return new Response(keysHtml, { status: 200 })
        }
        if (url.endsWith("/console/keys/copy")) {
          expect(JSON.parse(init.body)).toEqual({ key_id: "k_pass" })
          return new Response(JSON.stringify({ key_id: "k_pass", key: "tm_vk_pass9999_full" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }
        return new Response("", { status: 404 })
      },
    })
    expect(reused.created).toBe(false)
    expect(reused.key).toBe("tm_vk_pass9999_full")
    expect(reused.payer).toBe("pass")

    const created = await ensurePassKey({
      consoleBase: "https://app.routerplus.com",
      jar: parseCookieString("tm_s=ok"),
      payers: [],
      fetchImpl: async (url, init) => {
        if (url.endsWith("/console/keys") && (!init?.method || init.method === "GET")) {
          return new Response("<div>empty</div>", { status: 200 })
        }
        if (url.endsWith("/console/keys") && init?.method === "POST") {
          return new Response(
            JSON.stringify({ key_id: "k_new", name: "RouterPlus Pass", key_prefix: "tm_vk_new111", key: "tm_vk_new111_full", copyable: true }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }
        return new Response("", { status: 404 })
      },
    })
    expect(created.created).toBe(true)
    expect(created.keyId).toBe("k_new")
  })

  test("parseLimitsHtml and resolvePassLimits parse live Pass limits and tier fallbacks", () => {
    const htmlPass = `<section class="lm-sec" aria-labelledby="lm-pass"><h2 id="lm-pass">RouterPlus Pass</h2><p>Requests your pass pays for: 5 at once, 60 a minute and 6M tokens a minute. Requests that use credit do not count toward these limits.</p></section>`
    expect(parseLimitsHtml(htmlPass)).toEqual({
      passLimits: { rpm: 60, tpm: 6_000_000, concurrency: 5 },
    })

    const htmlPlus = `<section aria-labelledby="lm-pass"><p>Requests your pass pays for: 10 at once, 120 a minute and 12M tokens a minute.</p></section>`
    expect(parseLimitsHtml(htmlPlus)).toEqual({
      passLimits: { rpm: 120, tpm: 12_000_000, concurrency: 10 },
    })

    const htmlMax = `<section aria-labelledby="lm-pass"><p>Requests your pass pays for: 20 at once, 300 a minute and 30M tokens a minute.</p></section>`
    expect(parseLimitsHtml(htmlMax)).toEqual({
      passLimits: { rpm: 300, tpm: 30_000_000, concurrency: 20 },
    })

    expect(parseLimitsHtml("<main><p>No pass section</p></main>")).toEqual({ passLimits: null })

    expect(resolvePassLimits({ active: true, plan: "Pass" }, null)).toEqual({
      rpm: 60,
      tpm: 6_000_000,
      concurrency: 5,
    })
    expect(resolvePassLimits({ active: true, plan: "Pass Plus" }, null)).toEqual({
      rpm: 120,
      tpm: 12_000_000,
      concurrency: 10,
    })
    expect(resolvePassLimits({ active: true, plan: "Pass", limitAmount: 1500 }, null)).toEqual({
      rpm: 300,
      tpm: 30_000_000,
      concurrency: 20,
    })
    expect(resolvePassLimits({ active: false }, null)).toBeNull()
  })

  test("buildConsoleMagpieUsage separates Pass and Credit limits across all 4 modes", () => {
    const pass = parsePassHtml(samplePassHtml, { now: new Date("2026-12-30T02:00:00.000Z") })
    const creditLimitsWindow = {
      name: "Limits (Credit)",
      aside: true,
      display: "20 RPM · 1M TPM · 8x",
    }
    const limitsPage = { passLimits: { rpm: 60, tpm: 6_000_000, concurrency: 5 } }

    // 1) Active Pass + Pass-first key + passOnly:true -> ONLY Limits (Pass)
    const uPassOnly = buildConsoleMagpieUsage({
      pass,
      me: { email: "daniel@example.com", balance_usd: 0 },
      apiKey: "tm_vk_pass9999_secret",
      passOnly: true,
      limitsPage,
      creditLimitsWindow,
    })
    expect(uPassOnly.plan).toBe("RouterPlus Pass")
    expect(uPassOnly.user).toBe("daniel@example.com")
    expect(uPassOnly.balance).toBe("$0.00")
    expect(uPassOnly.until).toBe("2027-01-29T00:00:00.000Z")
    expect(uPassOnly.renew).toBe("auto")
    const mainWin = uPassOnly.windows[0]
    expect(mainWin.aside).toBeUndefined()
    expect(mainWin.used).toBe(0.66)
    expect(mainWin.amount).toBe(0.82)
    expect(mainWin.limit).toBe(125)
    expect(mainWin.unit).toBe("USD")
    expect(mainWin.marker).toBe(20)
    expect(mainWin.display).toBe("$0.82 / $125.00 · $25.00 open now")
    expect(uPassOnly.windows.map((w) => w.name)).toEqual(["RouterPlus Pass", "Limits (Pass)"])
    expect(uPassOnly.windows.find((w) => w.name === "Limits (Pass)")?.display).toBe(
      "60 RPM · 6M TPM · 5x",
    )
    expect(uPassOnly.windows.find((w) => w.name === "Limits (Credit)")).toBeUndefined()
    expect(uPassOnly.windows.find((w) => w.name === "Key billing")).toBeUndefined()
    expect(uPassOnly.windows.find((w) => w.name === "Credit balance")).toBeUndefined()

    // 2) Active Pass + Pass-first key + passOnly:false + positive balance -> Credit balance shown, BOTH limits
    const uBoth = buildConsoleMagpieUsage({
      pass,
      me: { email: "daniel@example.com", balance_usd: 10 },
      apiKey: "tm_vk_pass9999_secret",
      passOnly: false,
      limitsPage,
      creditLimitsWindow,
    })
    const creditWinPos = uBoth.windows.find((w) => w.name === "Credit balance")
    expect(creditWinPos.aside).toBe(true)
    expect(creditWinPos.balance).toBe(10)
    expect(uBoth.windows.find((w) => w.name === "Limits (Pass)")?.display).toBe(
      "60 RPM · 6M TPM · 5x",
    )
    expect(uBoth.windows.find((w) => w.name === "Limits (Credit)")?.display).toBe(
      "20 RPM · 1M TPM · 8x",
    )

    // 3) Active Pass + Credit-only key -> Key billing warning + Credit balance ($0 shown) + Limits (Credit), NO Limits (Pass)
    const uCreditKey = buildConsoleMagpieUsage({
      pass,
      me: { email: "daniel@example.com", balance_usd: 0 },
      apiKey: "tm_vk_cred1234_secret",
      passOnly: true,
      limitsPage,
      creditLimitsWindow,
    })
    expect(uCreditKey.windows.find((w) => w.name === "Key billing")?.aside).toBe(true)
    const creditWinKey = uCreditKey.windows.find((w) => w.name === "Credit balance")
    expect(creditWinKey.aside).toBe(true)
    expect(creditWinKey.balance).toBe(0)
    expect(uCreditKey.windows.find((w) => w.name === "Limits (Pass)")).toBeUndefined()
    expect(uCreditKey.windows.find((w) => w.name === "Limits (Credit)")?.display).toBe(
      "20 RPM · 1M TPM · 8x",
    )

    // 4) Inactive Pass -> Credit balance shown (both positive and $0) + Limits (Credit) only
    const uInactive = buildConsoleMagpieUsage({
      pass: { active: false, payers: [] },
      me: { email: "daniel@example.com", balance_usd: 5 },
      apiKey: "tm_vk_any",
      passOnly: false,
      limitsPage,
      creditLimitsWindow,
    })
    expect(uInactive.windows.find((w) => w.name === "Credit balance")?.balance).toBe(5)
    expect(uInactive.windows.find((w) => w.name === "Limits (Pass)")).toBeUndefined()
    expect(uInactive.windows.find((w) => w.name === "Limits (Credit)")?.display).toBe(
      "20 RPM · 1M TPM · 8x",
    )

    const uInactiveZero = buildConsoleMagpieUsage({
      pass: { active: false, payers: [] },
      me: { email: "daniel@example.com", balance_usd: 0 },
      apiKey: "tm_vk_any",
      passOnly: false,
      limitsPage,
      creditLimitsWindow,
    })
    expect(uInactiveZero.windows.find((w) => w.name === "Credit balance")?.balance).toBe(0)

    // 5) Pass Plus & Pass Max compact display + tier limit fallback when /console/limits is absent
    const uPlus = buildConsoleMagpieUsage({
      pass: { active: true, plan: "Pass Plus", usedAmount: 26, limitAmount: 260, usedPercent: 10 },
      me: { email: "daniel@example.com", balance_usd: 0 },
      apiKey: "tm_vk_pass9999_secret",
      passOnly: true,
      limitsPage: null,
      creditLimitsWindow,
    })
    expect(uPlus.plan).toBe("RouterPlus Pass Plus")
    expect(uPlus.windows).toHaveLength(2)
    expect(uPlus.windows[0].name).toBe("RouterPlus Pass Plus")
    expect(uPlus.windows[0].limit).toBe(260)
    expect(uPlus.windows[1].name).toBe("Limits (Pass)")
    expect(uPlus.windows[1].display).toBe("120 RPM · 12M TPM · 10x")

    const uMax = buildConsoleMagpieUsage({
      pass: { active: true, plan: "Pass Max", usedAmount: 150, limitAmount: 1500, usedPercent: 10 },
      me: { email: "daniel@example.com", balance_usd: 0 },
      apiKey: "tm_vk_pass9999_secret",
      passOnly: true,
      limitsPage: null,
      creditLimitsWindow,
    })
    expect(uMax.plan).toBe("RouterPlus Pass Max")
    expect(uMax.windows).toHaveLength(2)
    expect(uMax.windows[0].name).toBe("RouterPlus Pass Max")
    expect(uMax.windows[0].limit).toBe(1500)
    expect(uMax.windows[1].name).toBe("Limits (Pass)")
    expect(uMax.windows[1].display).toBe("300 RPM · 30M TPM · 20x")
  })
})

describe("plugin end-to-end compatibility & refresh", () => {
  test("in-place Cookie upgrade preserves existing API key and custom baseURL without creating a new key", async () => {
    let createKeyCalls = 0
    const plugin = await routerPlusMod.RouterPlusPlugin(
      { magpie: { cardActions: true } },
      {
        fetch: async (url, init) => {
          if (url.endsWith("/api/me")) {
            return new Response(JSON.stringify({ email: "owner@example.com", balance_usd: 0 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          if (url.endsWith("/console/pass")) {
            return new Response(
              '<div class="ps-used">$0.82 of $125 used</div><div class="ps-facts"><span>Renews January 29 for $5</span></div>',
              { status: 200 },
            )
          }
          if (url.endsWith("/console/keys") && init?.method === "POST") {
            createKeyCalls += 1
          }
          return new Response("", { status: 404 })
        },
      },
    )

    const existing = {
      type: "api",
      key: "tm_vk_existing_keep_me",
      metadata: { baseURL: "https://api-in.routerplus.com/v1" },
    }
    const cookieMethod = plugin.auth.methods.find((m) => m.label.includes("Browser Session Cookie"))
    const started = await cookieMethod.authorize(
      { cookie: "tm_s=s_valid; __Host-rp_clerk_client=cc_valid" },
      { account: existing },
    )
    const upgraded = await started.callback()
    expect(upgraded.type).toBe("success")
    expect(upgraded.access).toBe("tm_vk_existing_keep_me")
    expect(upgraded.metadata.baseURL).toBe("https://api-in.routerplus.com/v1")
    expect(createKeyCalls).toBe(0)
    expect(plugin.auth.same(existing, { type: "oauth", access: upgraded.access, refresh: upgraded.refresh })).toBe(true)

    const loaded = await plugin.auth.loader(async () => ({
      type: "oauth",
      access: upgraded.access,
      refresh: upgraded.refresh,
      metadata: upgraded.metadata,
    }))
    expect(loaded.baseURL).toBe("https://api-in.routerplus.com/v1")
    expect(loaded.apiKey).toBe("tm_vk_existing_keep_me")
  })

  test("usage silently refreshes expired tm_s under auth.lock, falls back with signIn:kept, and sync-key persists", async () => {
    let savedAuth = null
    let lockCalls = 0
    let passAttempts = 0
    let failRefresh = false
    let failLimitsPage = false

    const initialAuth = {
      type: "oauth",
      access: "tm_vk_old_123456",
      refresh: encodeSessionState({
        consoleBase: "https://app.routerplus.com",
        email: "owner@example.com",
        sessionId: "sid_1",
        jar: parseCookieString("tm_s=stale; __Host-rp_clerk_client=cc_1"),
      }),
      expires: Date.now() - 1000,
    }

    const plugin = await routerPlusMod.RouterPlusPlugin(
      {
        magpie: { cardActions: true },
        client: {
          auth: {
            lock: async (_opts, fn) => {
              lockCalls += 1
              return fn(savedAuth ?? initialAuth)
            },
            set: async ({ body }) => {
              savedAuth = body
            },
          },
        },
      },
      {
        fetch: async (url, init) => {
          const cookie = new Headers(init?.headers).get("cookie") || ""
          if (url.includes("/__clerk/v1/client?")) {
            if (failRefresh) return new Response(JSON.stringify({ errors: [{ message: "revoked" }] }), { status: 401 })
            return new Response(
              JSON.stringify({ response: { sessions: [{ id: "sid_1", status: "active" }] } }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          if (url.includes("/tokens?")) {
            return new Response(JSON.stringify({ jwt: "jwt_new" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          if (url.endsWith("/auth/clerk/session")) {
            return new Response("", {
              status: 302,
              headers: { location: "/console/pass", "set-cookie": "tm_s=fresh_cookie; Max-Age=604800" },
            })
          }
          if (url.endsWith("/api/me")) {
            if (cookie.includes("stale")) return new Response("", { status: 401 })
            return new Response(JSON.stringify({ email: "owner@example.com", balance_usd: 0 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          if (url.endsWith("/console/pass")) {
            passAttempts += 1
            if (cookie.includes("stale")) return new Response("", { status: 302, headers: { location: "/login" } })
            return new Response('<div class="ps-used">$1.20 of $125 used</div>', { status: 200 })
          }
          if (url.endsWith("/console/limits")) {
            if (cookie.includes("stale")) return new Response("", { status: 302, headers: { location: "/login" } })
            if (failLimitsPage) return new Response("server error", { status: 500 })
            return new Response(
              '<section aria-labelledby="lm-pass"><p>Requests your pass pays for: 10 at once, 120 a minute and 12M tokens a minute.</p></section>',
              { status: 200 },
            )
          }
          if (url.endsWith("/console/keys") && (!init?.method || init.method === "GET")) {
            return new Response(
              '<div class="kx-tr"><span class="nm">RouterPlus Pass</span><div class="kx-pre"><span>tm_vk_sync…</span></div><span class="pill">Active</span><button data-key-copy="k_sync">Copy</button></div>',
              { status: 200 },
            )
          }
          if (url.endsWith("/console/keys/copy")) {
            return new Response(JSON.stringify({ key_id: "k_sync", key: "tm_vk_synced_key" }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          if (url.endsWith("/usage")) {
            return new Response(
              JSON.stringify({
                balance_usd: 0,
                spent_usd: 0,
                recent_attempts: [
                  { model: PASS_MODEL_ID, cost_usd: 0, inference_cost_usd: 0.05, input_tokens: 100, output_tokens: 50 },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          if (url.endsWith("/key")) {
            return new Response(JSON.stringify({ data: { label: "Magpie" } }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          if (url.includes("/limits")) {
            return new Response(JSON.stringify({ limits: [{ scope: "org", rpm: 20, tpm: 1_000_000, concurrency: 8 }] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          return new Response("", { status: 404 })
        },
      },
    )

    // 1) Silent refresh succeeds and renders live /console/limits Pass limits
    const usage = await plugin.auth.usage(async () => initialAuth)
    expect(lockCalls).toBe(1)
    expect(passAttempts).toBe(2)
    expect(usage.windows[0].amount).toBe(1.2)
    expect(usage.windows.find((w) => w.name === "Limits (Pass)")?.display).toBe(
      "120 RPM · 12M TPM · 10x",
    )
    expect(usage.windows.find((w) => w.name === "Limits (Credit)")?.display).toBe(
      "20 RPM · 1M TPM · 8x",
    )
    expect(usage.actions.map((a) => a.id)).toEqual(["open-pass", "open-usage", "sync-key"])
    expect(usage.actions.map((a) => a.labels.zh)).toEqual(["Pass 控制台", "用量", "同步 Key"])
    expect(cookieValue(decodeSessionState(savedAuth.refresh).jar, "tm_s")).toBe("fresh_cookie")

    // 1b) Transient /console/limits 500 falls back cleanly to tier defaults without breaking Pass quota
    failLimitsPage = true
    const usageLimitsDown = await plugin.auth.usage(async () => savedAuth)
    expect(usageLimitsDown.windows[0].amount).toBe(1.2)
    expect(usageLimitsDown.windows.find((w) => w.name === "Limits (Pass)")?.display).toBe(
      "60 RPM · 6M TPM · 5x",
    )

    // 2) sync-key action updates stored API key
    const syncRes = await plugin.auth.action(async () => savedAuth, {}, { id: "sync-key" })
    expect(syncRes.messages.zh).toContain("已同步")
    expect(savedAuth.access).toBe("tm_vk_synced_key")

    // 3) When refresh fails, graceful API fallback with signIn: "kept"
    failRefresh = true
    const degraded = await plugin.auth.usage(async () => initialAuth)
    expect(degraded.signIn).toBe("kept")
    expect(degraded.error).toContain("session expired")
    expect(degraded.windows.find((w) => w.name === "RouterPlus Pass (recent)").amount).toBeUndefined()
    expect(degraded.windows.find((w) => w.name === "Limits (Credit / Gateway)").display).toBe(
      "20 RPM · 1M TPM · 8x",
    )
  })
})
