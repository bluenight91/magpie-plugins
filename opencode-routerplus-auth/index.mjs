import {
  exchangeClerkSession,
  refreshConsoleSession,
  startConsoleSignIn,
  submitVerificationCode,
} from "./clerk.mjs"
import {
  SessionExpiredError,
  ensurePassKey,
  fetchMe,
  fetchPassPage,
  matchKeyPayer,
} from "./console.mjs"
import { cookieExpiryMs, createCookieJar, parseCookieString } from "./cookies.mjs"
import {
  DEFAULT_API_BASE,
  ICON_URL,
  KEYS_URL,
  PASS_MODEL_ID,
  PROVIDER,
  PROVIDER_NAME,
  buildConfigModels,
  createCatalogCache,
  createModelMaxOutputStore,
  createRouterPlusFetch,
  loadAccountModels,
  normalizeApiBase,
  readRouterPlusUsage,
  resolveOptions,
  runRouterPlusAction,
  sanitizeSessionId,
  startRouterPlusOAuth,
} from "./lib.mjs"
import {
  DEFAULT_REFRESH_LEAD_MS,
  DEFAULT_SESSION_TTL_MS,
  apiKeyOf,
  canRefreshClerk,
  decodeSessionState,
  encodeSessionState,
  sameRouterPlusAccount,
} from "./session.mjs"

function buildConsoleAuthResult({
  consoleBase,
  email,
  sessionId,
  orgId,
  jar,
  keyInfo,
  expiresAt,
  preservedMetadata,
  fallbackAccountId,
}) {
  const refresh = encodeSessionState({
    consoleBase,
    email,
    sessionId,
    orgId,
    keyId: keyInfo.keyId,
    keyName: keyInfo.name,
    keyPrefix: keyInfo.keyPrefix,
    jar,
  })
  const expires =
    expiresAt || cookieExpiryMs(jar, "tm_s") || Date.now() + DEFAULT_SESSION_TTL_MS

  return {
    type: "success",
    access: keyInfo.key,
    refresh,
    expires,
    accountId: email || fallbackAccountId || keyInfo.keyPrefix || PROVIDER,
    metadata: {
      ...(preservedMetadata && typeof preservedMetadata === "object" ? preservedMetadata : {}),
      ...(email ? { email } : {}),
      ...(keyInfo.keyId ? { keyId: keyInfo.keyId } : {}),
      ...(keyInfo.name ? { keyName: keyInfo.name } : {}),
      ...(keyInfo.keyPrefix ? { keyPrefix: keyInfo.keyPrefix } : {}),
      ...(keyInfo.created !== undefined ? { keyCreated: Boolean(keyInfo.created) } : {}),
      ...(keyInfo.payer ? { payer: keyInfo.payer } : {}),
    },
  }
}

async function finalizeConsoleSignIn({
  consoleBase,
  keyName,
  jar,
  sessionId = "",
  clerkJwt = "",
  email = "",
  fetchImpl = fetch,
  userAgent = "",
  signal,
  skipExchange = false,
  existingAccount,
}) {
  let activeSessionId = sessionId
  let expiresAt = 0

  if (!skipExchange) {
    const exchanged = await exchangeClerkSession({
      consoleBase,
      sessionId,
      clerkJwt,
      jar,
      fetchImpl,
      userAgent,
      signal,
    })
    activeSessionId = exchanged.sessionId
    expiresAt = exchanged.expiresAt
  } else {
    expiresAt = cookieExpiryMs(jar, "tm_s") || Date.now() + DEFAULT_SESSION_TTL_MS
  }

  const me = await fetchMe({ consoleBase, jar, fetchImpl, userAgent, signal })
  const resolvedEmail = me.email || email

  let pass = null
  try {
    pass = await fetchPassPage({ consoleBase, jar, fetchImpl, userAgent, signal })
  } catch (error) {
    if (error instanceof SessionExpiredError) throw error
  }

  // Preserve an existing account's API key & custom gateway metadata on in-place upgrade.
  const existingKey = apiKeyOf(existingAccount)
  let keyInfo
  if (existingKey) {
    const matched = matchKeyPayer(existingKey, pass?.payers)
    keyInfo = {
      key: existingKey,
      keyId: matched?.keyId || existingAccount?.metadata?.keyId || "",
      name: matched?.name || existingAccount?.metadata?.keyName || "",
      keyPrefix: matched?.prefix || existingAccount?.metadata?.keyPrefix || existingKey.slice(0, 12),
      payer: matched?.payer || existingAccount?.metadata?.payer || "",
      created: false,
    }
  } else {
    keyInfo = await ensurePassKey({
      consoleBase,
      jar,
      keyName,
      fetchImpl,
      userAgent,
      signal,
      createIfMissing: true,
      payers: pass?.payers,
    })
  }

  return buildConsoleAuthResult({
    consoleBase,
    email: resolvedEmail,
    sessionId: activeSessionId,
    orgId: pass?.orgId || "",
    jar,
    keyInfo,
    expiresAt,
    preservedMetadata: existingAccount?.metadata,
    fallbackAccountId: existingAccount?.accountId,
  })
}

function makeCodeChallengeResult(
  challenge,
  { consoleBase, keyName, fetchImpl, userAgent, existingAccount, log },
) {
  const target = challenge.safeIdentifier || challenge.email || "your email"
  const instructions =
    challenge.strategy === "totp"
      ? "Enter the 6-digit code from your authenticator app:"
      : challenge.strategy === "backup_code"
        ? "Enter a backup verification code for RouterPlus:"
        : `Verification code sent to ${target}. Enter the 6-digit code from your email:`

  return {
    url: "",
    instructions,
    method: "code",
    async callback(code, { signal } = {}) {
      try {
        const next = await submitVerificationCode({
          consoleBase,
          challenge,
          code,
          jar: challenge.jar,
          fetchImpl,
          userAgent,
          signal,
        })
        if (next.state === "needs_code") {
          return {
            type: "failed",
            error: `RouterPlus requested an additional ${next.strategy} verification step that could not be completed in one prompt. Try the "Browser Session Cookie" sign-in method.`,
          }
        }
        const result = await finalizeConsoleSignIn({
          consoleBase,
          keyName,
          jar: next.jar,
          sessionId: next.sessionId,
          clerkJwt: next.clerkJwt,
          email: next.email,
          fetchImpl,
          userAgent,
          signal,
          existingAccount,
        })
        log?.("info", `signed in to RouterPlus console (key ${result.metadata?.keyCreated ? "created" : "reused"})`)
        return result
      } catch (error) {
        if (signal?.aborted) throw error
        const msg = error?.message ?? String(error)
        log?.("warn", `console verification failed: ${msg}`)
        return { type: "failed", error: msg.slice(0, 500) }
      }
    },
  }
}

export const RouterPlusPlugin = async (input = {}, options) => {
  const magpie = input?.magpie
  const httpFetch = options?.fetch ?? fetch
  const fetchCatalog = createCatalogCache()
  const maxOutputStore = createModelMaxOutputStore()
  const getOpts = (authMetadata) => resolveOptions(options, magpie, authMetadata)
  const initialOpts = getOpts()

  const log = (level, message) => {
    try {
      input?.client?.app?.log?.({
        body: { service: PROVIDER, level, message },
      })
    } catch {
      // Logging must never break auth or inference.
    }
  }

  async function saveAuthBody(body) {
    const set = input?.client?.auth?.set
    if (typeof set !== "function") return false
    try {
      await set({ path: { id: PROVIDER }, body })
      return true
    } catch {
      return false
    }
  }

  async function withAuthLock(fn, fallbackAuth) {
    const lock = input?.client?.auth?.lock
    if (typeof lock !== "function") {
      return fn(fallbackAuth, false)
    }
    let ran = false
    try {
      const result = await lock({ path: { id: PROVIDER } }, async (stored) => {
        ran = true
        return fn(stored ?? fallbackAuth, true)
      })
      if (!ran) return fn(fallbackAuth, false)
      return result
    } catch {
      if (!ran) return fn(fallbackAuth, false)
      return undefined
    }
  }

  async function tryRefreshConsole(auth, state, signal) {
    if (!canRefreshClerk(state)) return null
    const opts = getOpts(auth?.metadata)
    const refreshed = await refreshConsoleSession({
      consoleBase: state.consoleBase || opts.consoleURL,
      jar: state.jar,
      sessionId: state.sessionId,
      fetchImpl: httpFetch,
      userAgent: opts.userAgent,
      signal,
    })
    const nextRefresh = encodeSessionState({
      consoleBase: state.consoleBase || opts.consoleURL,
      email: state.email,
      sessionId: refreshed.sessionId,
      orgId: state.orgId,
      keyId: state.keyId,
      keyName: state.keyName,
      keyPrefix: state.keyPrefix,
      jar: refreshed.jar,
    })
    const nextAuth = {
      ...auth,
      refresh: nextRefresh,
      expires: refreshed.expiresAt,
    }
    await saveAuthBody(nextAuth)
    return {
      jar: refreshed.jar,
      sessionId: refreshed.sessionId,
      expiresAt: refreshed.expiresAt,
      auth: nextAuth,
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: initialOpts.baseURL,
        keysUrl: KEYS_URL,
        models: buildConfigModels({
          passOnly: initialOpts.pass_only,
          passthroughResponses: initialOpts.passthrough_responses,
        }),
      }
    },

    "chat.headers": async (hookInput, output) => {
      if (hookInput?.model?.providerID !== PROVIDER) return
      const sessionId = sanitizeSessionId(hookInput?.sessionID)
      if (sessionId && output?.headers) {
        output.headers["x-session-id"] = sessionId
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON_URL,
      keysUrl: KEYS_URL,
      maxConcurrency: initialOpts.maxConcurrency,
      refreshLead: DEFAULT_REFRESH_LEAD_MS,
      same: sameRouterPlusAccount,
      options: [
        {
          key: "pass_only",
          label: "RouterPlus Pass only",
          description: `Expose only ${PASS_MODEL_ID} and block requests to other models locally so prepaid credit is not spent on them.`,
          labels: {
            zh: "仅 RouterPlus Pass 模型",
            "zh-TW": "僅 RouterPlus Pass 模型",
          },
          descriptions: {
            zh: `仅列出 ${PASS_MODEL_ID}，并在本地拦截发往其他模型的请求，避免误扣预付余额。`,
            "zh-TW": `僅列出 ${PASS_MODEL_ID}，並在本機攔截發往其他模型的請求，避免誤扣預付餘額。`,
          },
          default: false,
          filtersModels: true,
        },
        {
          key: "disable_auto_cache",
          label: "Disable Claude automatic caching",
          description: "Send x-tm-auto-cache: off to opt out of RouterPlus automatic prompt caching on Claude routes.",
          labels: {
            zh: "禁用 Claude 自动缓存",
            "zh-TW": "停用 Claude 自動快取",
          },
          descriptions: {
            zh: "发送 x-tm-auto-cache: off，关闭 RouterPlus 在 Claude 路由上自动添加的提示词缓存。",
            "zh-TW": "發送 x-tm-auto-cache: off，關閉 RouterPlus 在 Claude 路由上自動新增的提示詞快取。",
          },
          default: false,
        },
        {
          key: "passthrough_responses",
          label: "Passthrough Responses API",
          description:
            "Relay /v1/responses directly to RouterPlus for non-OpenAI models (RouterPlus Preview) instead of translating to Chat/Messages in Magpie.",
          labels: {
            zh: "非 OpenAI 模型透传 Responses API",
            "zh-TW": "非 OpenAI 模型透傳 Responses API",
          },
          descriptions: {
            zh: "将非 OpenAI 模型（如 DeepSeek、Claude）的 /v1/responses 请求原样透传给 RouterPlus（Preview），关闭后改由 Magpie 本地转译为 Chat/Messages。",
            "zh-TW": "將非 OpenAI 模型（如 DeepSeek、Claude）的 /v1/responses 請求原樣透傳給 RouterPlus（Preview），關閉後改由 Magpie 本機轉譯為 Chat/Messages。",
          },
          default: true,
        },
      ],
      methods: [
        {
          type: "api",
          label: "RouterPlus API key",
          placeholder: "tm_vk_…",
        },
        {
          type: "oauth",
          label: "Sign in with RouterPlus (Browser)",
          async authorize(_inputs, { signal } = {}) {
            const opts = getOpts()
            return startRouterPlusOAuth({
              consoleBase: opts.consoleURL,
              apiBase: opts.baseURL,
              fetchImpl: httpFetch,
              signal,
            })
          },
        },
        {
          type: "oauth",
          label: "RouterPlus Console (Email & Password / Email Code · Pass quota)",
          prompts: [
            {
              type: "text",
              key: "email",
              message: "RouterPlus email address",
              placeholder: "you@example.com",
              validate: (v) =>
                /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v ?? "").trim())
                  ? undefined
                  : "Enter a valid email address",
            },
            {
              type: "password",
              key: "password",
              message: "RouterPlus password (optional — leave blank for email code)",
              placeholder: "Leave blank to sign in with email code",
            },
          ],
          async authorize(inputs, { signal, account } = {}) {
            const email = String(inputs?.email ?? "").trim()
            const password = typeof inputs?.password === "string" ? inputs.password : ""
            if (!email) {
              return { type: "failed", error: "Email address is required." }
            }
            const opts = getOpts(account?.metadata)
            try {
              const step = await startConsoleSignIn({
                consoleBase: opts.consoleURL,
                email,
                password,
                jar: createCookieJar(),
                fetchImpl: httpFetch,
                userAgent: opts.userAgent,
                signal,
              })
              if (step.state === "needs_code") {
                return makeCodeChallengeResult(step, {
                  consoleBase: opts.consoleURL,
                  keyName: opts.keyName,
                  fetchImpl: httpFetch,
                  userAgent: opts.userAgent,
                  existingAccount: account,
                  log,
                })
              }
              const result = await finalizeConsoleSignIn({
                consoleBase: opts.consoleURL,
                keyName: opts.keyName,
                jar: step.jar,
                sessionId: step.sessionId,
                clerkJwt: step.clerkJwt,
                email: step.email,
                fetchImpl: httpFetch,
                userAgent: opts.userAgent,
                signal,
                existingAccount: account,
              })
              log("info", `signed in to RouterPlus console (key ${result.metadata?.keyCreated ? "created" : "reused"})`)
              return {
                url: "",
                instructions: "Completing RouterPlus console sign-in…",
                method: "auto",
                async callback() {
                  return result
                },
              }
            } catch (error) {
              if (signal?.aborted) throw error
              const msg = error?.message ?? String(error)
              log("warn", `console sign-in failed: ${msg}`)
              return { type: "failed", error: msg.slice(0, 500) }
            }
          },
        },
        {
          type: "oauth",
          label: "RouterPlus Console (Browser Session Cookie · Pass quota)",
          prompts: [
            {
              type: "password",
              key: "cookie",
              message: "Paste Cookie header from app.routerplus.com (or tm_s value)",
              placeholder: "tm_s=...; __Host-rp_clerk_client=...",
              validate: (v) =>
                String(v ?? "").trim().length > 0 ? undefined : "Paste a cookie value",
            },
          ],
          async authorize(inputs, { signal, account } = {}) {
            const raw = String(inputs?.cookie ?? "").trim()
            if (!raw) return { type: "failed", error: "Cookie is required." }
            const jar = parseCookieString(raw)
            const opts = getOpts(account?.metadata)
            try {
              const result = await finalizeConsoleSignIn({
                consoleBase: opts.consoleURL,
                keyName: opts.keyName,
                jar,
                fetchImpl: httpFetch,
                userAgent: opts.userAgent,
                signal,
                skipExchange: true,
                existingAccount: account,
              })
              log("info", `cookie sign-in completed (key ${result.metadata?.keyCreated ? "created" : "reused"})`)
              return {
                url: "",
                instructions: "Validating RouterPlus session and syncing Pass quota…",
                method: "auto",
                async callback() {
                  return result
                },
              }
            } catch (error) {
              if (signal?.aborted) throw error
              const msg = error?.message ?? String(error)
              log("warn", `cookie sign-in failed: ${msg}`)
              return { type: "failed", error: msg.slice(0, 500) }
            }
          },
        },
        {
          type: "api",
          label: "RouterPlus API key (Custom region / gateway URL)",
          prompts: [
            {
              type: "password",
              key: "token",
              message: "RouterPlus API key",
              placeholder: "tm_vk_…",
              validate: (v) => (String(v ?? "").trim() ? undefined : "API key is required"),
            },
            {
              type: "text",
              key: "baseURL",
              message: "Gateway API base URL",
              placeholder: DEFAULT_API_BASE,
              validate: (v) => {
                const raw = String(v ?? "").trim()
                if (!raw) return undefined
                try {
                  normalizeApiBase(raw)
                  return undefined
                } catch (err) {
                  return err?.message || "Invalid URL"
                }
              },
            },
          ],
          async authorize(inputs) {
            const token = String(inputs?.token ?? "").trim()
            if (!token) return { type: "failed", error: "RouterPlus API key is required." }
            let baseURL = DEFAULT_API_BASE
            try {
              baseURL = normalizeApiBase(inputs?.baseURL || DEFAULT_API_BASE)
            } catch (err) {
              return { type: "failed", error: err?.message || "Invalid gateway base URL." }
            }
            return {
              type: "success",
              key: token,
              metadata: { baseURL },
            }
          },
        },
      ],

      async refresh(auth) {
        const state = decodeSessionState(auth?.refresh)
        if (!state || !canRefreshClerk(state)) return undefined
        const opts = getOpts(auth?.metadata)
        const refreshed = await refreshConsoleSession({
          consoleBase: state.consoleBase || opts.consoleURL,
          jar: state.jar,
          sessionId: state.sessionId,
          fetchImpl: httpFetch,
          userAgent: opts.userAgent,
        })
        return {
          refresh: encodeSessionState({
            consoleBase: state.consoleBase || opts.consoleURL,
            email: state.email,
            sessionId: refreshed.sessionId,
            orgId: state.orgId,
            keyId: state.keyId,
            keyName: state.keyName,
            keyPrefix: state.keyPrefix,
            jar: refreshed.jar,
          }),
          expires: refreshed.expiresAt,
        }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        const initialKey = apiKeyOf(auth)
        if (!initialKey) return {}
        const opts = getOpts(auth?.metadata)
        const baseFetch = createRouterPlusFetch({
          apiKey: initialKey,
          getOptions: () => getOpts(auth?.metadata),
          fetchImpl: httpFetch,
          maxOutputStore,
        })
        return {
          baseURL: opts.baseURL,
          apiKey: initialKey,
          fetch: async (target, init) => {
            const liveAuth = await getAuth().catch(() => null)
            const liveKey = apiKeyOf(liveAuth)
            if (liveKey && liveKey !== initialKey) {
              const liveFetch = createRouterPlusFetch({
                apiKey: liveKey,
                getOptions: () => getOpts(liveAuth?.metadata ?? auth?.metadata),
                fetchImpl: httpFetch,
                maxOutputStore,
              })
              return liveFetch(target, init)
            }
            return baseFetch(target, init)
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        const opts = getOpts(auth?.metadata)
        return readRouterPlusUsage({
          auth,
          apiBase: opts.baseURL,
          consoleBase: opts.consoleURL,
          passOnly: opts.pass_only,
          cardActions: Boolean(magpie?.cardActions),
          fetchImpl: httpFetch,
          timeoutMs: opts.metaTimeoutMs,
          userAgent: opts.userAgent,
          refreshSession: async (state) =>
            withAuthLock(async (stored) => {
              const liveState = decodeSessionState(stored?.refresh) ?? state
              return tryRefreshConsole(stored ?? auth, liveState)
            }, auth),
        })
      },

      async action(getAuth, _provider, { id, signal } = {}) {
        const auth = await getAuth()
        const opts = getOpts(auth?.metadata)
        if (id !== "sync-key") {
          return runRouterPlusAction(id, opts.consoleURL)
        }

        const state = decodeSessionState(auth?.refresh)
        if (!state) {
          throw new Error(
            "Syncing a Pass key requires a web console sign-in (Email or Browser Session Cookie).",
          )
        }

        const base = state.consoleBase || opts.consoleURL
        const runSync = async (jar) => {
          let pass = null
          try {
            pass = await fetchPassPage({
              consoleBase: base,
              jar,
              fetchImpl: httpFetch,
              userAgent: opts.userAgent,
              signal,
            })
          } catch (error) {
            if (error instanceof SessionExpiredError) throw error
          }
          const keyInfo = await ensurePassKey({
            consoleBase: base,
            jar,
            keyName: opts.keyName,
            fetchImpl: httpFetch,
            userAgent: opts.userAgent,
            signal,
            createIfMissing: true,
            payers: pass?.payers,
          })
          return { keyInfo, orgId: pass?.orgId || state.orgId }
        }

        let jar = state.jar
        let synced
        try {
          synced = await runSync(jar)
        } catch (error) {
          if (error instanceof SessionExpiredError && canRefreshClerk(state)) {
            const refreshed = await withAuthLock(async (stored) => {
              const liveState = decodeSessionState(stored?.refresh) ?? state
              return tryRefreshConsole(stored ?? auth, liveState, signal)
            }, auth)
            if (!refreshed?.jar) throw error
            jar = refreshed.jar
            synced = await runSync(jar)
          } else {
            throw error
          }
        }

        const { keyInfo, orgId } = synced
        const nextRefresh = encodeSessionState({
          consoleBase: base,
          email: state.email,
          sessionId: state.sessionId,
          orgId,
          keyId: keyInfo.keyId,
          keyName: keyInfo.name,
          keyPrefix: keyInfo.keyPrefix,
          jar,
        })
        await saveAuthBody({
          ...auth,
          access: keyInfo.key,
          refresh: nextRefresh,
          metadata: {
            ...(auth?.metadata ?? {}),
            keyId: keyInfo.keyId,
            keyName: keyInfo.name,
            keyPrefix: keyInfo.keyPrefix,
            keyCreated: Boolean(keyInfo.created),
            ...(keyInfo.payer ? { payer: keyInfo.payer } : {}),
          },
        })

        const verbEn = keyInfo.created ? "Created" : "Synced"
        const verbZh = keyInfo.created ? "已创建" : "已同步"
        return {
          message: `${verbEn} ${keyInfo.name} (${keyInfo.keyPrefix}…)`,
          messages: {
            zh: `${verbZh} ${keyInfo.name}（${keyInfo.keyPrefix}…）`,
            en: `${verbEn} ${keyInfo.name} (${keyInfo.keyPrefix}…)`,
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(_provider, { auth } = {}) {
        const opts = getOpts(auth?.metadata)
        return loadAccountModels({
          auth,
          apiBase: opts.baseURL,
          consoleBase: opts.consoleURL,
          passOnly: opts.pass_only,
          passthroughResponses: opts.passthrough_responses,
          fetchCatalog,
          fetchImpl: httpFetch,
          timeoutMs: opts.metaTimeoutMs,
          maxOutputStore,
        })
      },
    },
  }
}
