// Console session state serialization and account identity helpers.

import { cookieValue, createCookieJar, snapshotJar } from "./cookies.mjs"

export const DEFAULT_CONSOLE_URL = "https://app.routerplus.com"
export const DEFAULT_REFRESH_LEAD_MS = 12 * 60 * 60 * 1000
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_PASS_KEY_NAME = "RouterPlus Pass"

const STATE_PREFIX = "rp1:"

export function encodeSessionState({
  consoleBase = DEFAULT_CONSOLE_URL,
  email = "",
  sessionId = "",
  orgId = "",
  keyId = "",
  keyName = "",
  keyPrefix = "",
  jar,
} = {}) {
  const payload = {
    v: 1,
    consoleBase: String(consoleBase || DEFAULT_CONSOLE_URL).replace(/\/+$/, ""),
    ...(email ? { email } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(orgId ? { orgId } : {}),
    ...(keyId ? { keyId } : {}),
    ...(keyName ? { keyName } : {}),
    ...(keyPrefix ? { keyPrefix } : {}),
    cookies: jar ? snapshotJar(jar) : [],
  }
  return STATE_PREFIX + JSON.stringify(payload)
}

export function decodeSessionState(raw) {
  if (typeof raw !== "string" || !raw.startsWith(STATE_PREFIX)) return null
  try {
    const parsed = JSON.parse(raw.slice(STATE_PREFIX.length))
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1) return null
    return {
      v: 1,
      consoleBase:
        typeof parsed.consoleBase === "string" && parsed.consoleBase
          ? parsed.consoleBase.replace(/\/+$/, "")
          : DEFAULT_CONSOLE_URL,
      email: typeof parsed.email === "string" ? parsed.email : "",
      sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : "",
      orgId: typeof parsed.orgId === "string" ? parsed.orgId : "",
      keyId: typeof parsed.keyId === "string" ? parsed.keyId : "",
      keyName: typeof parsed.keyName === "string" ? parsed.keyName : "",
      keyPrefix: typeof parsed.keyPrefix === "string" ? parsed.keyPrefix : "",
      jar: createCookieJar(Array.isArray(parsed.cookies) ? parsed.cookies : []),
    }
  } catch {
    return null
  }
}

export function apiKeyOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  if (typeof auth.key === "string" && auth.key) return auth.key
  if (typeof auth.access === "string" && auth.access) return auth.access
  return ""
}

export function hasConsoleSession(auth, nowMs = Date.now()) {
  const state = decodeSessionState(auth?.refresh)
  if (!state) return false
  return Boolean(
    cookieValue(state.jar, "tm_s", nowMs) ||
      cookieValue(state.jar, "__Host-rp_clerk_client", nowMs) ||
      cookieValue(state.jar, "__client", nowMs),
  )
}

export function canRefreshClerk(state, nowMs = Date.now()) {
  if (!state?.jar) return false
  return Boolean(
    cookieValue(state.jar, "__Host-rp_clerk_client", nowMs) ||
      cookieValue(state.jar, "__client", nowMs),
  )
}

/**
 * Magpie `auth.same(a, b)` hook so upgrading a legacy `{ type: "api", key }`
 * record into a web-session `{ type: "oauth", access: sameKey, refresh }`
 * replaces the account row in place instead of creating a duplicate.
 */
export function sameRouterPlusAccount(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return undefined
  const keyA = apiKeyOf(a)
  const keyB = apiKeyOf(b)
  if (keyA && keyB && keyA === keyB) return true

  const stateA = decodeSessionState(a.refresh)
  const stateB = decodeSessionState(b.refresh)
  if (stateA && stateB) {
    const emailA = stateA.email.trim().toLowerCase()
    const emailB = stateB.email.trim().toLowerCase()
    if (emailA && emailB && emailA === emailB && stateA.consoleBase === stateB.consoleBase) {
      if (stateA.keyId && stateB.keyId && stateA.keyId === stateB.keyId) return true
      if (!keyA || !keyB) return true
    }
  }
  return undefined
}
