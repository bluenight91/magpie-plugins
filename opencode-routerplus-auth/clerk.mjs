// Clerk Frontend API sign-in and session exchange for RouterPlus web console.
// Supports password + MFA/Client Trust, passwordless email OTP, and silent
// renewal of the 7-day HttpOnly `tm_s` cookie via the Clerk client cookie.

import { applyResponseCookies, cookieExpiryMs, cookieHeader, cookieValue, createCookieJar } from "./cookies.mjs"
import { DEFAULT_CONSOLE_URL, DEFAULT_SESSION_TTL_MS } from "./session.mjs"

export const CLERK_API_VERSION = "2026-11-18"
export const CLERK_JS_VERSION = "6.46.3"
export const DEFAULT_CONSOLE_TIMEOUT_MS = 15_000

export class ClerkAuthError extends Error {
  constructor(message, { code = "CLERK_ERROR", status = 0 } = {}) {
    super(message)
    this.name = "ClerkAuthError"
    this.code = code
    this.status = status
  }
}

export function safeErrorText(value, fallback = "Request failed") {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text ? text.slice(0, 240) : fallback
}

export function withTimeoutSignal(signal, timeoutMs = DEFAULT_CONSOLE_TIMEOUT_MS) {
  if (!timeoutMs || timeoutMs <= 0) return signal
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, timeout])
  return signal
}

export function isCloudflareChallenge(response, body = "") {
  if (response?.headers?.get?.("cf-mitigated")?.toLowerCase() === "challenge") return true
  const status = response?.status ?? 0
  if (status !== 403 && status !== 503) return false
  return /cf-challenge|challenge-platform|just a moment|turnstile/i.test(body)
}

export async function consoleFetch(
  url,
  {
    jar,
    consoleBase = DEFAULT_CONSOLE_URL,
    fetchImpl = fetch,
    method = "GET",
    headers = {},
    body,
    redirect = "follow",
    referer,
    origin,
    userAgent,
    keepalive,
    signal,
    timeoutMs = DEFAULT_CONSOLE_TIMEOUT_MS,
  } = {},
) {
  const reqHeaders = new Headers(headers)
  if (jar) {
    const cookie = cookieHeader(jar)
    if (cookie) reqHeaders.set("cookie", cookie)
  }
  if (origin !== false && !reqHeaders.has("origin") && method !== "GET" && method !== "HEAD") {
    reqHeaders.set("origin", origin || consoleBase)
  }
  if (referer && !reqHeaders.has("referer")) {
    reqHeaders.set("referer", referer)
  }
  if (userAgent && !reqHeaders.has("user-agent")) {
    reqHeaders.set("user-agent", userAgent)
  }

  const init = {
    method,
    headers: reqHeaders,
    body,
    redirect,
    signal: withTimeoutSignal(signal, timeoutMs),
  }
  if (keepalive !== undefined) init.keepalive = keepalive
  const response = await fetchImpl(url, init)
  if (jar) applyResponseCookies(jar, response)
  return response
}

export function clerkUrl(consoleBase, path) {
  const base = String(consoleBase || DEFAULT_CONSOLE_URL).replace(/\/+$/, "")
  const sep = path.includes("?") ? "&" : "?"
  return `${base}/__clerk/v1${path}${sep}__clerk_api_version=${encodeURIComponent(CLERK_API_VERSION)}&_clerk_js_version=${encodeURIComponent(CLERK_JS_VERSION)}`
}

function extractClerkError(data, fallback) {
  const first = data?.errors?.[0]
  if (first) {
    return safeErrorText(first.long_message || first.message || first.code, fallback)
  }
  return safeErrorText(data?.message || data?.error, fallback)
}

function clerkHeaders(extra = {}) {
  return {
    accept: "application/json",
    "accept-language": "en-US,en;q=0.9",
    connection: "close",
    ...extra,
  }
}

async function readClerkJson(response, label) {
  const text = await response.text()
  if (isCloudflareChallenge(response, text)) {
    throw new ClerkAuthError(
      'RouterPlus returned a Cloudflare verification challenge. Use the "Browser Session Cookie" sign-in method instead.',
      { code: "CLOUDFLARE_CHALLENGE", status: response.status },
    )
  }
  let data = null
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new ClerkAuthError(
      `${label} returned non-JSON response (${response.status}).`,
      { code: "INVALID_RESPONSE", status: response.status },
    )
  }
  if (!response.ok) {
    const code = data?.errors?.[0]?.code || "CLERK_HTTP_ERROR"
    const baseMsg = extractClerkError(data, response.statusText || "Unknown error")
    if (response.status === 429) {
      const retryAfter = response.headers?.get?.("retry-after")?.trim() || ""
      const cfRay = response.headers?.get?.("cf-ray")?.trim() || ""
      const meta = [
        retryAfter ? `retry-after=${retryAfter}` : "",
        cfRay ? `cf-ray=${cfRay}` : "",
      ]
        .filter(Boolean)
        .join(", ")
      throw new ClerkAuthError(
        `${label} failed (429${meta ? `, ${meta}` : ""}): ${baseMsg} Shared proxy IPs often trigger sign-in rate limits — wait a moment, switch node, or use "Browser Session Cookie".`,
        { code, status: 429 },
      )
    }
    throw new ClerkAuthError(`${label} failed (${response.status}): ${baseMsg}`, {
      code,
      status: response.status,
    })
  }
  return data
}

function pickFactor(factors, preferred = ["email_code", "totp", "backup_code"]) {
  if (!Array.isArray(factors) || factors.length === 0) return null
  for (const strategy of preferred) {
    const match = factors.find((f) => f?.strategy === strategy)
    if (match) return match
  }
  return factors[0]
}

function buildForm(fields) {
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null && v !== "") params.set(k, String(v))
  }
  return params.toString()
}

async function prepareCodeChallenge({
  consoleBase,
  stage,
  siaId,
  factor,
  jar,
  fetchImpl,
  signal,
  userAgent,
}) {
  const strategy = factor?.strategy || "email_code"
  if (strategy === "email_code") {
    const endpoint = stage === "first_factor" ? "prepare_first_factor" : "prepare_second_factor"
    const res = await consoleFetch(
      clerkUrl(consoleBase, `/client/sign_ins/${encodeURIComponent(siaId)}/${endpoint}`),
      {
        jar,
        consoleBase,
        fetchImpl,
        method: "POST",
        headers: clerkHeaders({ "content-type": "application/x-www-form-urlencoded" }),
        body: buildForm({
          strategy: "email_code",
          ...(factor?.email_address_id ? { email_address_id: factor.email_address_id } : {}),
        }),
        referer: `${consoleBase}/login`,
        userAgent,
        keepalive: false,
        signal,
      },
    )
    const data = await readClerkJson(res, "Clerk verification code request")
    const safeIdentifier =
      data?.response?.first_factor_verification?.safe_identifier ||
      data?.response?.second_factor_verification?.safe_identifier ||
      factor?.safe_identifier ||
      ""
    return { strategy, safeIdentifier }
  }
  return { strategy, safeIdentifier: factor?.safe_identifier || "" }
}

function sessionIdFromClerkPayload(data) {
  return (
    data?.response?.created_session_id ||
    data?.client?.last_active_session_id ||
    data?.client?.sessions?.find((s) => s?.status === "active")?.id ||
    ""
  )
}

function jwtFromClerkPayload(data, sessionId) {
  const sessions = data?.client?.sessions
  if (Array.isArray(sessions)) {
    const match =
      (sessionId && sessions.find((s) => s?.id === sessionId)) ||
      sessions.find((s) => s?.status === "active")
    if (match?.last_active_token?.jwt) return match.last_active_token.jwt
  }
  return data?.response?.last_active_token?.jwt || data?.jwt || ""
}

async function handleSignInPayload({
  consoleBase,
  data,
  email,
  passwordless = false,
  jar,
  fetchImpl,
  signal,
  userAgent,
}) {
  const signIn = data?.response
  const status = signIn?.status
  const siaId = signIn?.id || ""

  if (status === "complete") {
    const sessionId = sessionIdFromClerkPayload(data)
    return {
      state: "complete",
      sessionId,
      clerkJwt: jwtFromClerkPayload(data, sessionId),
      email,
      jar,
    }
  }

  if (status === "needs_second_factor" || status === "needs_client_trust") {
    const factor = pickFactor(signIn?.supported_second_factors, ["email_code", "totp", "backup_code"])
    if (!factor) {
      throw new ClerkAuthError(
        "RouterPlus requested a second verification factor, but no supported method was returned.",
      )
    }
    const { strategy, safeIdentifier } = await prepareCodeChallenge({
      consoleBase,
      stage: "second_factor",
      siaId,
      factor,
      jar,
      fetchImpl,
      signal,
      userAgent,
    })
    return {
      state: "needs_code",
      stage: "second_factor",
      strategy,
      siaId,
      safeIdentifier: safeIdentifier || email,
      email,
      jar,
    }
  }

  if (status === "needs_first_factor") {
    const factor = pickFactor(signIn?.supported_first_factors, ["email_code"])
    if (!factor || factor.strategy !== "email_code") {
      throw new ClerkAuthError(
        passwordless
          ? 'Passwordless email code is not enabled for this account. Enter your password or use the "Browser Session Cookie" sign-in method.'
          : "RouterPlus could not complete password sign-in and did not offer email code verification.",
        { code: "EMAIL_CODE_UNAVAILABLE" },
      )
    }
    const { strategy, safeIdentifier } = await prepareCodeChallenge({
      consoleBase,
      stage: "first_factor",
      siaId,
      factor,
      jar,
      fetchImpl,
      signal,
      userAgent,
    })
    return {
      state: "needs_code",
      stage: "first_factor",
      strategy,
      siaId,
      safeIdentifier: safeIdentifier || email,
      email,
      jar,
    }
  }

  throw new ClerkAuthError(`Unexpected Clerk sign-in state: ${status || "unknown"}`)
}

export async function startConsoleSignIn({
  consoleBase = DEFAULT_CONSOLE_URL,
  email,
  password = "",
  jar = createCookieJar(),
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  const normalizedPassword = typeof password === "string" ? password : ""
  const passwordless = normalizedPassword.length === 0
  const body = passwordless
    ? buildForm({ identifier: email })
    : buildForm({ identifier: email, password: normalizedPassword, strategy: "password" })

  const res = await consoleFetch(clerkUrl(consoleBase, "/client/sign_ins"), {
    jar,
    consoleBase,
    fetchImpl,
    method: "POST",
    headers: clerkHeaders({ "content-type": "application/x-www-form-urlencoded" }),
    body,
    referer: `${consoleBase}/login`,
    userAgent,
    keepalive: false,
    signal,
  })
  const data = await readClerkJson(res, "Clerk sign-in")
  return handleSignInPayload({
    consoleBase,
    data,
    email,
    passwordless,
    jar,
    fetchImpl,
    signal,
    userAgent,
  })
}

export async function submitVerificationCode({
  consoleBase = DEFAULT_CONSOLE_URL,
  challenge,
  code,
  jar = challenge?.jar || createCookieJar(),
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  const cleaned = String(code ?? "").replace(/[\s-]+/g, "").trim()
  if (!cleaned) {
    throw new ClerkAuthError("Verification code is empty.", { code: "EMPTY_CODE" })
  }
  const endpoint =
    challenge.stage === "first_factor" ? "attempt_first_factor" : "attempt_second_factor"
  const res = await consoleFetch(
    clerkUrl(consoleBase, `/client/sign_ins/${encodeURIComponent(challenge.siaId)}/${endpoint}`),
    {
      jar,
      consoleBase,
      fetchImpl,
      method: "POST",
      headers: clerkHeaders({ "content-type": "application/x-www-form-urlencoded" }),
      body: buildForm({
        strategy: challenge.strategy || "email_code",
        code: cleaned,
      }),
      referer: `${consoleBase}/login`,
      userAgent,
      keepalive: false,
      signal,
    },
  )
  const data = await readClerkJson(res, "Clerk verification")
  return handleSignInPayload({
    consoleBase,
    data,
    email: challenge.email || "",
    jar,
    fetchImpl,
    signal,
    userAgent,
  })
}

async function clerkFetchRetry(url, opts) {
  let res
  for (let attempt = 0; attempt < 2; attempt += 1) {
    res = await consoleFetch(url, { ...opts, keepalive: false })
    if (res.status !== 502 && res.status !== 503 && res.status !== 504) return res
    if (attempt === 0) {
      await res.body?.cancel?.().catch(() => {})
      await new Promise((r) => setTimeout(r, 400))
    }
  }
  return res
}

async function fetchClerkClient({ consoleBase, jar, fetchImpl, userAgent, signal }) {
  const res = await clerkFetchRetry(clerkUrl(consoleBase, "/client"), {
    jar,
    consoleBase,
    fetchImpl,
    method: "GET",
    headers: clerkHeaders(),
    referer: `${consoleBase}/console/pass`,
    userAgent,
    signal,
  })
  return readClerkJson(res, "Clerk client lookup")
}

async function mintClerkJwt({ consoleBase, sessionId, jar, fetchImpl, userAgent, signal }) {
  const res = await clerkFetchRetry(
    clerkUrl(consoleBase, `/client/sessions/${encodeURIComponent(sessionId)}/tokens`),
    {
      jar,
      consoleBase,
      fetchImpl,
      method: "POST",
      headers: clerkHeaders({ "content-type": "application/x-www-form-urlencoded" }),
      body: "",
      referer: `${consoleBase}/auth/clerk/complete?next=%2Fconsole%2Fpass`,
      userAgent,
      signal,
    },
  )
  const data = await readClerkJson(res, "Clerk session token mint")
  const jwt = data?.jwt || data?.response?.jwt || ""
  if (!jwt) {
    throw new ClerkAuthError("Clerk returned no session JWT.", { code: "NO_JWT" })
  }
  return jwt
}

/**
 * Exchange an active Clerk session JWT for RouterPlus's 7-day HttpOnly `tm_s` cookie.
 */
export async function exchangeClerkSession({
  consoleBase = DEFAULT_CONSOLE_URL,
  sessionId = "",
  clerkJwt = "",
  jar,
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  let sid = sessionId
  let jwt = clerkJwt

  if (!sid || !jwt) {
    const clientData = await fetchClerkClient({ consoleBase, jar, fetchImpl, userAgent, signal })
    const sessions = clientData?.response?.sessions || clientData?.client?.sessions || []
    const active =
      (sid && sessions.find((s) => s?.id === sid)) ||
      sessions.find((s) => s?.status === "active")
    if (!active) {
      throw new ClerkAuthError("RouterPlus Clerk session is no longer active; sign in again.", {
        code: "SESSION_EXPIRED",
      })
    }
    sid = active.id
    if (!jwt) {
      jwt = active.last_active_token?.jwt || ""
    }
  }

  if (!jwt) {
    jwt = await mintClerkJwt({ consoleBase, sessionId: sid, jar, fetchImpl, userAgent, signal })
  }

  const postSession = (token) =>
    consoleFetch(`${consoleBase}/auth/clerk/session`, {
      jar,
      consoleBase,
      fetchImpl,
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      },
      body: buildForm({
        token,
        next: "/console/pass",
      }),
      redirect: "manual",
      referer: `${consoleBase}/auth/clerk/complete?next=%2Fconsole%2Fpass`,
      userAgent,
      signal,
    })

  let res = await postSession(jwt)
  if (!cookieValue(jar, "tm_s") && (res.status === 401 || res.status === 400 || res.status === 302)) {
    const location = res.headers?.get?.("location") || ""
    if (!location.includes("/console")) {
      const freshJwt = await mintClerkJwt({
        consoleBase,
        sessionId: sid,
        jar,
        fetchImpl,
        userAgent,
        signal,
      })
      res = await postSession(freshJwt)
    }
  }

  if (!cookieValue(jar, "tm_s")) {
    const location = res.headers?.get?.("location") || ""
    const body = res.status >= 400 ? await res.text().catch(() => "") : ""
    if (isCloudflareChallenge(res, body)) {
      throw new ClerkAuthError(
        'RouterPlus session exchange hit a Cloudflare challenge. Use the "Browser Session Cookie" sign-in method instead.',
        { code: "CLOUDFLARE_CHALLENGE", status: res.status },
      )
    }
    throw new ClerkAuthError(
      `RouterPlus session exchange did not issue a console cookie (status=${res.status}${location ? `, location=${location}` : ""}).`,
      { code: "SESSION_EXCHANGE_FAILED", status: res.status },
    )
  }

  return {
    jar,
    sessionId: sid,
    expiresAt: cookieExpiryMs(jar, "tm_s") || Date.now() + DEFAULT_SESSION_TTL_MS,
  }
}

/**
 * Refresh the 7-day `tm_s` cookie using the long-lived Clerk client cookie.
 */
export async function refreshConsoleSession({
  consoleBase = DEFAULT_CONSOLE_URL,
  jar,
  sessionId = "",
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  const clientData = await fetchClerkClient({ consoleBase, jar, fetchImpl, userAgent, signal })
  const sessions = clientData?.response?.sessions || clientData?.client?.sessions || []
  const active =
    (sessionId && sessions.find((s) => s?.id === sessionId && s?.status === "active")) ||
    sessions.find((s) => s?.status === "active")
  if (!active) {
    throw new ClerkAuthError("RouterPlus Clerk session expired; sign in again.", {
      code: "SESSION_EXPIRED",
    })
  }
  const jwt = await mintClerkJwt({
    consoleBase,
    sessionId: active.id,
    jar,
    fetchImpl,
    userAgent,
    signal,
  })
  return exchangeClerkSession({
    consoleBase,
    sessionId: active.id,
    clerkJwt: jwt,
    jar,
    fetchImpl,
    userAgent,
    signal,
  })
}
