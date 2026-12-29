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

export const RouterPlusPlugin = async (input = {}, options) => {
  const magpie = input?.magpie
  const fetchCatalog = createCatalogCache()
  const maxOutputStore = createModelMaxOutputStore()
  const getOpts = (authMetadata) => resolveOptions(options, magpie, authMetadata)
  const initialOpts = getOpts()

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: initialOpts.baseURL,
        keysUrl: KEYS_URL,
        models: buildConfigModels({ passOnly: initialOpts.pass_only }),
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
              signal,
            })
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

      async loader(getAuth) {
        const auth = await getAuth()
        if (auth?.type !== "api" || !auth?.key) return {}
        const opts = getOpts(auth.metadata)
        return {
          baseURL: opts.baseURL,
          apiKey: auth.key,
          fetch: createRouterPlusFetch({
            apiKey: auth.key,
            getOptions: () => getOpts(auth.metadata),
            maxOutputStore,
          }),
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
          timeoutMs: opts.metaTimeoutMs,
        })
      },

      async action(getAuth, _provider, { id } = {}) {
        const auth = await getAuth()
        const opts = getOpts(auth?.metadata)
        return runRouterPlusAction(id, opts.consoleURL)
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
          fetchCatalog,
          timeoutMs: opts.metaTimeoutMs,
          maxOutputStore,
        })
      },
    },
  }
}
