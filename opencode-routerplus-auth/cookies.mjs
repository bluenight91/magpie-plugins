// Minimal dependency-free cookie jar for Node 20+ and Bun fetch.

export function createCookieJar(initial) {
  const jar = new Map()
  if (initial instanceof Map) {
    for (const [k, v] of initial) {
      if (k && typeof v?.value === "string" && v.value !== "") {
        jar.set(k, { ...v })
      }
    }
  } else if (Array.isArray(initial)) {
    for (const entry of initial) {
      if (entry?.name && typeof entry.value === "string" && entry.value !== "") {
        const item = { name: entry.name, value: entry.value }
        if (Number.isFinite(entry.expiresAt) && entry.expiresAt > 0) {
          item.expiresAt = entry.expiresAt
        }
        jar.set(entry.name, item)
      }
    }
  }
  return jar
}

/**
 * Split a combined Set-Cookie header string on commas that separate cookies,
 * preserving commas inside Expires=Wed, 29 Dec 2026 ... GMT.
 */
export function splitSetCookieHeader(raw) {
  if (!raw || typeof raw !== "string") return []
  const parts = []
  let start = 0
  let inExpires = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === ";" || ch === "\n") {
      inExpires = false
    } else if (!inExpires && (ch === "e" || ch === "E") && /^expires\s*=/i.test(raw.slice(i, i + 10))) {
      inExpires = true
    } else if (ch === "," && !inExpires) {
      const candidate = raw.slice(start, i).trim()
      if (candidate) parts.push(candidate)
      start = i + 1
    } else if (ch === "," && inExpires) {
      const after = raw.slice(i + 1)
      if (/^\s*\d/.test(after)) {
        inExpires = false
      } else {
        const candidate = raw.slice(start, i).trim()
        if (candidate) parts.push(candidate)
        start = i + 1
        inExpires = false
      }
    }
  }
  const tail = raw.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

export function readSetCookies(response) {
  if (!response?.headers) return []
  if (typeof response.headers.getSetCookie === "function") {
    const list = response.headers.getSetCookie()
    if (Array.isArray(list) && list.length > 0) {
      return list.flatMap((item) => splitSetCookieHeader(item))
    }
  }
  const single = response.headers.get?.("set-cookie")
  return single ? splitSetCookieHeader(single) : []
}

export function parseSetCookie(header, nowMs = Date.now()) {
  if (!header || typeof header !== "string") return null
  const segments = header.split(";")
  const first = segments.shift()?.trim()
  if (!first) return null
  const eq = first.indexOf("=")
  if (eq <= 0) return null
  const name = first.slice(0, eq).trim()
  const value = first.slice(eq + 1).trim()
  let maxAge
  let expiresAt
  for (const rawAttr of segments) {
    const attr = rawAttr.trim()
    if (!attr) continue
    const aEq = attr.indexOf("=")
    const key = (aEq >= 0 ? attr.slice(0, aEq) : attr).trim().toLowerCase()
    const val = aEq >= 0 ? attr.slice(aEq + 1).trim() : ""
    if (key === "max-age") {
      const n = Number(val)
      if (Number.isFinite(n)) maxAge = n
    } else if (key === "expires") {
      const t = Date.parse(val)
      if (Number.isFinite(t)) expiresAt = t
    }
  }
  if (maxAge !== undefined) {
    if (maxAge <= 0) return { name, value: "", deleted: true }
    expiresAt = nowMs + maxAge * 1000
  } else if (expiresAt !== undefined && expiresAt <= nowMs) {
    return { name, value: "", deleted: true }
  }
  if (value === "") return { name, value: "", deleted: true }
  return { name, value, expiresAt, deleted: false }
}

export function applyResponseCookies(jar, response, nowMs = Date.now()) {
  const headers = readSetCookies(response)
  for (const header of headers) {
    const parsed = parseSetCookie(header, nowMs)
    if (!parsed) continue
    if (parsed.deleted) {
      jar.delete(parsed.name)
    } else {
      const entry = { name: parsed.name, value: parsed.value }
      if (parsed.expiresAt) entry.expiresAt = parsed.expiresAt
      jar.set(parsed.name, entry)
    }
  }
  return jar
}

/**
 * Parse a pasted Cookie header string (with or without leading "Cookie:")
 * or a raw tm_s token value (when no "=" is present).
 */
export function parseCookieString(raw) {
  const jar = createCookieJar()
  const text = String(raw ?? "").trim().replace(/^cookie:\s*/i, "")
  if (!text) return jar
  if (!text.includes("=")) {
    jar.set("tm_s", { name: "tm_s", value: text })
    return jar
  }
  for (const pair of text.split(";")) {
    const trimmed = pair.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf("=")
    if (eq <= 0) continue
    const name = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (name && value) jar.set(name, { name, value })
  }
  return jar
}

export function cookieHeader(jar, nowMs = Date.now()) {
  const parts = []
  for (const entry of jar.values()) {
    if (!entry?.name || !entry.value) continue
    if (entry.expiresAt && entry.expiresAt <= nowMs) continue
    parts.push(`${entry.name}=${entry.value}`)
  }
  return parts.join("; ")
}

export function cookieValue(jar, name, nowMs = Date.now()) {
  const entry = jar?.get?.(name)
  if (!entry?.value) return ""
  if (entry.expiresAt && entry.expiresAt <= nowMs) return ""
  return entry.value
}

export function cookieExpiryMs(jar, name) {
  const entry = jar?.get?.(name)
  return Number.isFinite(entry?.expiresAt) && entry.expiresAt > 0 ? entry.expiresAt : 0
}

export function snapshotJar(jar, nowMs = Date.now()) {
  const out = []
  for (const entry of jar.values()) {
    if (!entry?.name || !entry.value) continue
    if (entry.expiresAt && entry.expiresAt <= nowMs) continue
    const item = { name: entry.name, value: entry.value }
    if (Number.isFinite(entry.expiresAt) && entry.expiresAt > 0) item.expiresAt = entry.expiresAt
    out.push(item)
  }
  return out
}

export function cloneJar(jar) {
  return createCookieJar(snapshotJar(jar))
}
