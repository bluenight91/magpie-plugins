import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { createServer } from "node:http"
import * as rootMod from "../index.mjs"
import * as routerPlusMod from "./index.mjs"
import {
  PASS_MODEL_ID,
  PROVIDER,
  buildConfigModels,
  buildDynamicModels,
  createModelMaxOutputStore,
  createRouterPlusFetch,
  loadAccountModels,
  normalizeApiBase,
  readRouterPlusUsage,
  runRouterPlusAction,
  sanitizeRequestBody,
  sanitizeSessionId,
  startRouterPlusOAuth,
} from "./lib.mjs"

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

  test("root index.mjs exports ONLY FireworksNexusPlugin and RouterPlusPlugin", () => {
    expect(Object.keys(rootMod).sort()).toEqual(["FireworksNexusPlugin", "RouterPlusPlugin"])
    expect(typeof rootMod.FireworksNexusPlugin).toBe("function")
    expect(typeof rootMod.RouterPlusPlugin).toBe("function")
  })

  test("both plugins instantiate cleanly", async () => {
    const rp = await routerPlusMod.RouterPlusPlugin({})
    expect(rp.auth.provider).toBe(PROVIDER)
    expect(rp.auth.methods.length).toBe(3)
    expect(rp.auth.options.map((o) => o.key)).toEqual(["pass_only", "disable_auto_cache"])

    const fw = await rootMod.FireworksNexusPlugin({})
    expect(fw.auth.provider).toBe("fireworks-nexus")
    expect(fw.auth.icon).toBe("https://nexus.fireworks.ai/images/fireworks-logos/icon.svg")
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

  test("config hook declares routerplus with DeepSeek Pass #1 and respects ??=", async () => {
    const plugin = await routerPlusMod.RouterPlusPlugin({})
    const cfg = {}
    await plugin.config(cfg)
    const modelIds = Object.keys(cfg.provider[PROVIDER].models)
    expect(modelIds[0]).toBe(PASS_MODEL_ID)
    expect(cfg.provider[PROVIDER].models[PASS_MODEL_ID].tag).toBe("Pass")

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
    expect(models[PASS_MODEL_ID].tag).toBe("Pass")
    expect(models[PASS_MODEL_ID].limit).toEqual({ context: 1040000, output: 163840 })
    expect(store.get(PASS_MODEL_ID)).toBe(943718)
    expect(models["claude-sonnet-5-6"].api.npm).toBe("@ai-sdk/anthropic")
    expect(models["claude-sonnet-5-6"].capabilities.input.pdf).toBe(true)
    expect(models["claude-sonnet-5-6"].capabilities.input.image).toBe(true)
    expect(models["gpt-6.2-sol"].api.npm).toBe("@ai-sdk/openai")
  })

  test("pass_only restricts dynamic and static models strictly to Pass model", () => {
    expect(Object.keys(buildConfigModels({ passOnly: true }))).toEqual([PASS_MODEL_ID])
    const models = buildDynamicModels({
      liveItems: sampleLive,
      catalogModels: sampleCatalog,
      apiBase: "https://api.routerplus.com/v1",
      passOnly: true,
    })
    expect(Object.keys(models)).toEqual([PASS_MODEL_ID])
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

      // Start waiting on callback
      const resultPromise = flow.callback()

      // Wrong state rejected
      const badState = new URL(callbackUrl.href)
      badState.searchParams.set("state", "wrong")
      badState.searchParams.set("code", "bad_code")
      const badRes = await fetch(badState.href)
      expect(badRes.status).toBe(400)

      // Valid state resolves code & triggers exchange
      const good = new URL(callbackUrl.href)
      good.searchParams.set("code", "good_code_123")
      const goodRes = await fetch(good.href)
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

    expect(usage.plan).toBe("RouterPlus · DeepSeek Pass")
    expect(usage.user).toBe("magpie-key")
    expect(usage.balance).toBe("$0.00")

    const creditWin = usage.windows.find((w) => w.name === "Credit balance")
    expect(creditWin.aside).toBe(true)
    expect(creditWin.balance).toBeUndefined()

    const passWin = usage.windows.find((w) => w.name === "DeepSeek Pass (recent)")
    expect(passWin.aside).toBe(true)
    expect(passWin.display).toContain("1 reqs")
    expect(passWin.display).toContain("$0.42")

    const limitWin = usage.windows.find((w) => w.name.includes("monthly"))
    expect(limitWin.amount).toBe(3.5)
    expect(limitWin.limit).toBe(25)
    expect(limitWin.resetsAt).toBeTruthy()

    expect(usage.actions.map((a) => a.id)).toEqual(["open-billing", "open-usage", "open-keys"])
    expect(runRouterPlusAction("open-billing")).toEqual({ url: "https://app.routerplus.com/console/billing" })
    expect(runRouterPlusAction("open-usage")).toEqual({ url: "https://app.routerplus.com/console/usage" })
    expect(runRouterPlusAction("open-keys")).toEqual({ url: "https://app.routerplus.com/console/keys" })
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
