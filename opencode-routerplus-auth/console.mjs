// RouterPlus web console client (DOM-free HTML parsers and API helpers).
// Public /v1/usage only returns prepaid credit balance and the latest 20 attempts;
// full RouterPlus Pass quota lives on app.routerplus.com behind the `tm_s` session.

import { consoleFetch, isCloudflareChallenge, safeErrorText } from "./clerk.mjs"
import { DEFAULT_CONSOLE_URL, DEFAULT_PASS_KEY_NAME } from "./session.mjs"

export class SessionExpiredError extends Error {
  constructor(message = "RouterPlus console session expired; sign in again.") {
    super(message)
    this.name = "SessionExpiredError"
    this.code = "SESSION_EXPIRED"
  }
}

const MONTHS = {
  january: 0,
  jan: 0,
  february: 1,
  feb: 1,
  march: 2,
  mar: 2,
  april: 3,
  apr: 3,
  may: 4,
  june: 5,
  jun: 5,
  july: 6,
  jul: 6,
  august: 7,
  aug: 7,
  september: 8,
  sep: 8,
  sept: 8,
  october: 9,
  oct: 9,
  november: 10,
  nov: 10,
  december: 11,
  dec: 11,
}

export function decodeEntities(str) {
  return String(str ?? "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
}

export function stripTags(html) {
  return decodeEntities(
    String(html ?? "")
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim()
}

function parseMoney(raw) {
  const cleaned = String(raw ?? "").replace(/[$,\s]/g, "")
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : undefined
}

function fmtUsd(n) {
  return `$${Number(n).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}

function isLoginRedirect(response, body = "") {
  const status = response?.status ?? 0
  if (status === 401) return true
  if (status >= 300 && status < 400) {
    const loc = response?.headers?.get?.("location") || ""
    if (/\/login\b/i.test(loc)) return true
  }
  if (response?.url && /\/login\b/i.test(response.url)) return true
  if (body && /id=["']clerk-entry-form["']|<title>\s*Sign in\b/i.test(body)) return true
  return false
}

async function fetchWithRetry(url, opts) {
  let lastRes
  for (let attempt = 0; attempt < 2; attempt += 1) {
    lastRes = await consoleFetch(url, { ...opts, redirect: "manual" })
    if (lastRes.status !== 502 && lastRes.status !== 503 && lastRes.status !== 504) {
      return lastRes
    }
    if (attempt === 0) {
      await lastRes.body?.cancel?.().catch(() => {})
      await new Promise((r) => setTimeout(r, 400))
    }
  }
  return lastRes
}

async function fetchConsoleText(url, opts) {
  const res = await fetchWithRetry(url, opts)
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers?.get?.("location") || ""
    if (/\/login\b/i.test(loc)) {
      throw new SessionExpiredError()
    }
    throw new Error(`Unexpected redirect from ${url} (${res.status} -> ${loc})`)
  }
  const text = await res.text()
  if (isCloudflareChallenge(res, text)) {
    throw new Error(
      "RouterPlus returned a Cloudflare verification challenge; try again later or re-import cookies.",
    )
  }
  if (isLoginRedirect(res, text)) {
    throw new SessionExpiredError()
  }
  if (!res.ok) {
    throw new Error(`RouterPlus console returned ${res.status} for ${new URL(url).pathname}`)
  }
  return text
}

/**
 * Resolve a date like "January 29" or "Jan 29, 2027" against `now` (handling year rollover).
 */
export function parseRenewalDate(text, now = new Date()) {
  const match =
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:,?\s+(\d{4}))?\b/i.exec(
      String(text ?? ""),
    )
  if (!match) return undefined
  const month = MONTHS[match[1].toLowerCase()]
  const day = Number(match[2])
  if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31) return undefined
  const year = match[3] ? Number(match[3]) : now.getUTCFullYear()
  let dt = new Date(Date.UTC(year, month, day, 0, 0, 0))
  if (!match[3]) {
    const cutoff = now.getTime() - 24 * 60 * 60 * 1000
    if (dt.getTime() < cutoff) {
      dt = new Date(Date.UTC(year + 1, month, day, 0, 0, 0))
    }
  }
  return dt.toISOString()
}

function extractDivBlocks(html, openTagRegex) {
  const blocks = []
  const re = new RegExp(
    openTagRegex.source,
    openTagRegex.flags.includes("g") ? openTagRegex.flags : `${openTagRegex.flags}g`,
  )
  let match
  while ((match = re.exec(html)) !== null) {
    const start = match.index
    let depth = 0
    const tagRe = /<\/?div\b[^>]*>/gi
    tagRe.lastIndex = start
    let tag
    let end = html.length
    while ((tag = tagRe.exec(html)) !== null) {
      if (tag[0].startsWith("</")) {
        depth -= 1
        if (depth === 0) {
          end = tag.index + tag[0].length
          break
        }
      } else if (!tag[0].endsWith("/>")) {
        depth += 1
      }
    }
    blocks.push({ openTag: match[0], html: html.slice(start, end) })
  }
  return blocks
}

export function parseKeysHtml(html) {
  const rows = extractDivBlocks(
    String(html ?? ""),
    /<div\b[^>]*class="[^"]*\bkx-tr\b[^"]*"[^>]*>/i,
  )
  const keys = []
  for (const row of rows) {
    if (row.html.includes('role="columnheader"')) continue
    const nameMatch = /<span\b[^>]*class="[^"]*\bnm\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(row.html)
    if (!nameMatch) continue
    const name = stripTags(nameMatch[1])
    const subMatch = /<div\b[^>]*class="[^"]*\bkx-sub\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(
      row.html,
    )
    const sub = subMatch ? stripTags(subMatch[1]) : ""
    const preMatch =
      /<div\b[^>]*class="[^"]*\bkx-pre\b[^"]*"[^>]*>[\s\S]*?<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(
        row.html,
      )
    const prefix = preMatch ? stripTags(preMatch[1]).replace(/[….]+$/, "") : ""

    const copyBtnMatch = /data-key-copy="([^"]+)"/i.exec(row.html)
    const copyFormMatch =
      /action="\/console\/keys\/copy"[\s\S]*?name="key_id"\s+value="([^"]+)"/i.exec(row.html)
    const capMatch = /data-key="([^"]+)"/i.exec(row.html)
    const keyId = decodeEntities(copyBtnMatch?.[1] || copyFormMatch?.[1] || capMatch?.[1] || "")
    const copyable = Boolean(copyBtnMatch?.[1] || copyFormMatch?.[1])

    const rowDisabled = /\boff\b/.test(/class="([^"]*)"/i.exec(row.openTag)?.[1] || "")
    const pillMatch = /<span\b[^>]*class="[^"]*\bpill\b([^"]*)"[^>]*>([\s\S]*?)<\/span>/i.exec(
      row.html,
    )
    const pillClass = pillMatch?.[1] || ""
    const pillText = pillMatch ? stripTags(pillMatch[2]).toLowerCase() : ""
    const active = !rowDisabled && !/\bdown\b/.test(pillClass) && pillText !== "disabled"

    keys.push({
      name,
      sub,
      prefix,
      keyId,
      active,
      copyable,
      status: active ? pillText || "active" : pillText || "disabled",
    })
  }
  return keys
}

export function parsePassPayersHtml(html) {
  const tableMatch =
    /class="[^"]*\bps-keys\b[^"]*"[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i.exec(String(html ?? ""))
  if (!tableMatch) return []
  const payers = []
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
  let tr
  while ((tr = trRe.exec(tableMatch[1])) !== null) {
    const rowHtml = tr[1]
    const tds = [...rowHtml.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1])
    if (tds.length < 2) continue
    const prefixMatch = /<span\b[^>]*class="[^"]*\bmuted\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(
      tds[0],
    )
    const prefix = prefixMatch ? stripTags(prefixMatch[1]).replace(/[….]+$/, "") : ""
    const name = stripTags(
      tds[0].replace(/<span\b[^>]*class="[^"]*\bmuted\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ""),
    )
    const usesText = stripTags(tds[1]).toLowerCase()
    const keyIdMatch = /name="key_id"\s+value="([^"]+)"/i.exec(rowHtml)
    const targetPayerMatch = /name="payer"\s+value="([^"]+)"/i.exec(rowHtml)
    let payer = "unknown"
    if (usesText.includes("pass")) payer = "pass"
    else if (usesText.includes("credit")) payer = "credit"
    else if (targetPayerMatch?.[1] === "credit") payer = "pass"
    else if (targetPayerMatch?.[1] === "pass") payer = "credit"

    payers.push({
      keyId: keyIdMatch ? decodeEntities(keyIdMatch[1]) : "",
      name,
      prefix,
      payer,
    })
  }
  return payers
}

function parseUsedAmounts(text) {
  const underMatch = /\bunder\s+\$([\d,]+(?:\.\d+)?)\s+of\s+\$([\d,]+(?:\.\d+)?)\s+used\b/i.exec(
    text,
  )
  if (underMatch) {
    return {
      underOneCent: true,
      usedAmount: 0,
      limitAmount: parseMoney(underMatch[2]),
      matchedText: underMatch[0],
    }
  }
  const exactMatch = /\$([\d,]+(?:\.\d+)?)\s+of\s+\$([\d,]+(?:\.\d+)?)\s+used\b/i.exec(text)
  if (exactMatch) {
    return {
      underOneCent: false,
      usedAmount: parseMoney(exactMatch[1]),
      limitAmount: parseMoney(exactMatch[2]),
      matchedText: exactMatch[0],
    }
  }
  return null
}

function inferPassPlanFromLimit(limitAmount) {
  const n = Number(limitAmount)
  if (Number.isFinite(n)) {
    if (n >= 1500) return "Pass Max"
    if (n >= 260) return "Pass Plus"
  }
  return "Pass"
}

/**
 * Parse GET /console/pass HTML using primary CSS selectors with text-semantic fallbacks.
 */
export function parsePassHtml(html, { now = new Date() } = {}) {
  const src = String(html ?? "")
  const orgMatch = /\/console\/pass\/status\?org=([a-f0-9-]+)/i.exec(src)
  const orgId = orgMatch ? orgMatch[1] : ""
  const payers = parsePassPayersHtml(src)

  const usedMatch = /<div\b[^>]*class="[^"]*\bps-used\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(src)
  const plainText = usedMatch ? "" : stripTags(src)
  const usedText = usedMatch ? stripTags(usedMatch[1]) : ""
  const usedParsed = parseUsedAmounts(usedText || plainText)

  if (!usedMatch && !usedParsed) {
    return {
      active: false,
      orgId,
      payers,
      facts: [],
    }
  }

  const resolvedUsedText = usedText || usedParsed?.matchedText || ""
  const barLabelMatch = /class="[^"]*\bps-bar\b[^"]*"[^>]*aria-label="([^"]+)"/i.exec(src)
  const barPctMatch = barLabelMatch ? /(\d+(?:\.\d+)?)\s*%/.exec(barLabelMatch[1]) : null
  const barPercent = barPctMatch ? Number(barPctMatch[1]) : undefined

  const underOneCent = Boolean(usedParsed?.underOneCent)
  const usedAmount = usedParsed?.usedAmount
  let limitAmount = usedParsed?.limitAmount

  const tierBlock = extractDivBlocks(
    src,
    /<div\b[^>]*class=(["'])(?=[^"']*\bps-tier\b)(?=[^"']*\bon\b)[^"']*\1[^>]*>/i,
  )[0]
  const tierHtml = tierBlock ? tierBlock.html : ""
  const tierNameMatch =
    /<span\b[^>]*class="[^"]*\bps-tier-name\b[^"]*"[^>]*>[\s\S]*?<b>([\s\S]*?)<\/b>(?:[\s\S]*?<span>([\s\S]*?)<\/span>)?/i.exec(
      tierHtml,
    )
  const tierPriceMatch = /<span\b[^>]*class="[^"]*\bps-tier-price\b[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(
    tierHtml,
  )
  const tierAllowanceText = tierNameMatch?.[2] ? stripTags(tierNameMatch[2]) : ""
  if (limitAmount === undefined && tierAllowanceText) {
    const m = /\$([\d,]+(?:\.\d+)?)/.exec(tierAllowanceText)
    if (m) limitAmount = parseMoney(m[1])
  }
  const parsedTierName = tierNameMatch ? stripTags(tierNameMatch[1]) : ""
  const plan = parsedTierName || inferPassPlanFromLimit(limitAmount)
  const priceText = tierPriceMatch ? stripTags(tierPriceMatch[1]) : ""

  let usedPercent
  if (usedAmount !== undefined && limitAmount !== undefined && limitAmount > 0) {
    usedPercent = Math.round((usedAmount / limitAmount) * 10000) / 100
  } else if (barPercent !== undefined) {
    usedPercent = barPercent
  }

  const factsBlockMatch = /<div\b[^>]*class="[^"]*\bps-facts\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(
    src,
  )
  const facts = factsBlockMatch
    ? [...factsBlockMatch[1].matchAll(/<span\b[^>]*>([\s\S]*?)<\/span>/gi)]
        .map((m) => stripTags(m[1]))
        .filter(Boolean)
    : []

  let openNowAmount
  let openNowNote
  let renewsText
  let renewsAt
  let renew
  for (const fact of facts) {
    const openMatch = /\$([\d,]+(?:\.\d+)?)\s+is\s+open\s+now/i.exec(fact)
    if (openMatch) {
      openNowAmount = parseMoney(openMatch[1])
      openNowNote = fact
    }
    if (/\brenews\b/i.test(fact)) {
      renewsText = fact
      renewsAt = parseRenewalDate(fact, now)
      renew = "auto"
    } else if (/\b(?:ends|cancels|expires)\b/i.test(fact)) {
      renewsText = fact
      renewsAt = parseRenewalDate(fact, now)
      renew = "off"
    }
  }

  // Semantic fallback when CSS classes change
  const fallbackText = !renewsText || openNowAmount === undefined ? plainText || stripTags(src) : ""
  if (!renewsText && fallbackText) {
    const renewMatch =
      /\b(Renews|Ends|Cancels|Expires)\s+[A-Za-z]+\s+\d{1,2}(?:,?\s+\d{4})?(?:\s+for\s+\$[\d,]+(?:\.\d+)?)?/i.exec(
        fallbackText,
      )
    if (renewMatch) {
      renewsText = renewMatch[0]
      renewsAt = parseRenewalDate(renewMatch[0], now)
      renew = /^renews\b/i.test(renewMatch[1]) ? "auto" : "off"
    }
  }
  if (openNowAmount === undefined && fallbackText) {
    const openMatch = /\$([\d,]+(?:\.\d+)?)\s+is\s+open\s+now/i.exec(fallbackText)
    if (openMatch) {
      openNowAmount = parseMoney(openMatch[1])
      openNowNote = openMatch[0]
    }
  }

  const paygMatch =
    /role="switch"[^>]*aria-checked="(true|false)"[^>]*aria-label="Pay as you go"/i.exec(src) ||
    /aria-label="Pay as you go"[^>]*aria-checked="(true|false)"/i.exec(src)
  const payAsYouGo = paygMatch ? paygMatch[1] === "true" : undefined

  return {
    active: true,
    orgId,
    plan,
    priceText,
    usedText: resolvedUsedText,
    underOneCent,
    usedAmount,
    limitAmount,
    usedPercent,
    barPercent,
    openNowAmount,
    openNowNote,
    renewsText,
    renewsAt,
    renew,
    payAsYouGo,
    facts,
    payers,
  }
}

export async function fetchMe({
  consoleBase = DEFAULT_CONSOLE_URL,
  jar,
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  const res = await fetchWithRetry(`${consoleBase}/api/me`, {
    jar,
    consoleBase,
    fetchImpl,
    method: "GET",
    headers: { accept: "application/json" },
    referer: `${consoleBase}/console/pass`,
    userAgent,
    signal,
  })
  const text = await res.text()
  if (isCloudflareChallenge(res, text)) {
    throw new Error("RouterPlus returned a Cloudflare verification challenge.")
  }
  if (res.status === 401) throw new SessionExpiredError()
  if (!res.ok) throw new Error(`GET /api/me failed (${res.status})`)
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error("GET /api/me returned invalid JSON")
  }
  if (!data?.email) throw new SessionExpiredError("RouterPlus session is not signed in.")
  return data
}

export const PASS_TIER_LIMITS = Object.freeze({
  pass: Object.freeze({ rpm: 60, tpm: 6_000_000, concurrency: 5 }),
  "pass plus": Object.freeze({ rpm: 120, tpm: 12_000_000, concurrency: 10 }),
  "pass max": Object.freeze({ rpm: 300, tpm: 30_000_000, concurrency: 20 }),
})

export function formatRateTokens(n) {
  const val = Number(n)
  if (!Number.isFinite(val) || val <= 0) return ""
  const fmt = (v, unit) => `${Number(v.toFixed(2))}${unit}`
  if (val >= 1_000_000_000) return fmt(val / 1_000_000_000, "B")
  if (val >= 1_000_000) return fmt(val / 1_000_000, "M")
  if (val >= 1_000) return fmt(val / 1_000, "K")
  return String(Math.round(val))
}

export function formatRateLimits({ rpm, tpm, concurrency } = {}) {
  const parts = []
  if (Number.isFinite(Number(rpm)) && Number(rpm) > 0) parts.push(`${Math.round(Number(rpm))} RPM`)
  if (Number.isFinite(Number(tpm)) && Number(tpm) > 0) parts.push(`${formatRateTokens(tpm)} TPM`)
  if (Number.isFinite(Number(concurrency)) && Number(concurrency) > 0) {
    parts.push(`${Math.round(Number(concurrency))}x`)
  }
  return parts.join(" · ")
}

export function parseLimitsHtml(html) {
  const src = String(html ?? "")
  const secMatch = /<section\b[^>]*aria-labelledby=["']lm-pass["'][^>]*>([\s\S]*?)<\/section>/i.exec(src)
  const targetText = stripTags(secMatch ? secMatch[1] : src)
  const m =
    /Requests your pass pays for:\s*([\d,]+)\s+at\s+once,\s*([\d,]+)\s+a\s+minute\s+and\s+([\d.,]+)\s*([KMB]?)\s+tokens\s+a\s+minute/i.exec(
      targetText,
    )
  if (!m) return { passLimits: null }
  const concurrency = Number(m[1].replace(/,/g, ""))
  const rpm = Number(m[2].replace(/,/g, ""))
  const tpmBase = Number(m[3].replace(/,/g, ""))
  const mult = { K: 1_000, M: 1_000_000, B: 1_000_000_000 }[m[4].toUpperCase()] || 1
  const tpm = tpmBase * mult
  if (!(concurrency > 0) && !(rpm > 0) && !(tpm > 0)) {
    return { passLimits: null }
  }
  return {
    passLimits: {
      ...(rpm > 0 ? { rpm } : {}),
      ...(tpm > 0 ? { tpm } : {}),
      ...(concurrency > 0 ? { concurrency } : {}),
    },
  }
}

export function resolvePassLimits(pass, limitsPage) {
  if (!pass?.active) return null
  const live = limitsPage?.passLimits
  if (live && (live.rpm > 0 || live.tpm > 0 || live.concurrency > 0)) {
    return live
  }
  const plan = String(pass.plan ?? "").toLowerCase()
  if (plan.includes("max")) return PASS_TIER_LIMITS["pass max"]
  if (plan.includes("plus")) return PASS_TIER_LIMITS["pass plus"]
  return PASS_TIER_LIMITS[inferPassPlanFromLimit(pass.limitAmount).toLowerCase()]
}

export async function fetchPassPage({
  consoleBase = DEFAULT_CONSOLE_URL,
  jar,
  fetchImpl = fetch,
  userAgent,
  signal,
  now = new Date(),
}) {
  const html = await fetchConsoleText(`${consoleBase}/console/pass`, {
    jar,
    consoleBase,
    fetchImpl,
    userAgent,
    signal,
  })
  return parsePassHtml(html, { now })
}

export async function fetchLimitsPage({
  consoleBase = DEFAULT_CONSOLE_URL,
  jar,
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  const html = await fetchConsoleText(`${consoleBase}/console/limits`, {
    jar,
    consoleBase,
    fetchImpl,
    userAgent,
    signal,
  })
  return parseLimitsHtml(html)
}

export async function fetchKeysList({
  consoleBase = DEFAULT_CONSOLE_URL,
  jar,
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  const html = await fetchConsoleText(`${consoleBase}/console/keys`, {
    jar,
    consoleBase,
    fetchImpl,
    userAgent,
    signal,
  })
  return parseKeysHtml(html)
}

export async function copyExistingKey({
  consoleBase = DEFAULT_CONSOLE_URL,
  jar,
  keyId,
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  const res = await consoleFetch(`${consoleBase}/console/keys/copy`, {
    jar,
    consoleBase,
    fetchImpl,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ key_id: keyId }),
    referer: `${consoleBase}/console/keys`,
    userAgent,
    signal,
  })
  const text = await res.text()
  if (isLoginRedirect(res, text)) throw new SessionExpiredError()
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    return { ok: false, status: res.status, error: "Non-JSON response from /console/keys/copy" }
  }
  if (!res.ok || !data?.key) {
    return {
      ok: false,
      status: res.status,
      error: safeErrorText(data?.error, `Failed to copy key (${res.status})`),
    }
  }
  return { ok: true, keyId: data.key_id || keyId, key: data.key }
}

export async function createVirtualKey({
  consoleBase = DEFAULT_CONSOLE_URL,
  jar,
  name = DEFAULT_PASS_KEY_NAME,
  fetchImpl = fetch,
  userAgent,
  signal,
}) {
  const res = await consoleFetch(`${consoleBase}/console/keys`, {
    jar,
    consoleBase,
    fetchImpl,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ name }),
    referer: `${consoleBase}/console/pass`,
    userAgent,
    signal,
  })
  const text = await res.text()
  if (isLoginRedirect(res, text)) throw new SessionExpiredError()
  if (isCloudflareChallenge(res, text)) {
    throw new Error("RouterPlus returned a Cloudflare verification challenge while creating a key.")
  }
  let data = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`POST /console/keys returned non-JSON response (${res.status})`)
  }
  if (!res.ok || !data?.key) {
    throw new Error(safeErrorText(data?.error, `Failed to create RouterPlus Pass key (${res.status})`))
  }
  return {
    keyId: data.key_id || "",
    name: data.name || name,
    keyPrefix: data.key_prefix || data.key.slice(0, 12),
    key: data.key,
    copyable: Boolean(data.copyable),
  }
}

export async function ensurePassKey({
  consoleBase = DEFAULT_CONSOLE_URL,
  jar,
  keyName = DEFAULT_PASS_KEY_NAME,
  fetchImpl = fetch,
  userAgent,
  signal,
  createIfMissing = true,
  payers,
}) {
  const keys = await fetchKeysList({ consoleBase, jar, fetchImpl, userAgent, signal })
  let payerRows = payers
  if (!payerRows) {
    try {
      const pass = await fetchPassPage({ consoleBase, jar, fetchImpl, userAgent, signal })
      payerRows = pass.payers
    } catch (error) {
      if (error instanceof SessionExpiredError) throw error
      payerRows = []
    }
  }
  const payerById = new Map()
  for (const row of payerRows || []) {
    if (row.keyId) payerById.set(row.keyId, row.payer)
  }

  const target = String(keyName).trim().toLowerCase()
  const candidates = keys
    .map((k, index) => ({
      ...k,
      index,
      payer: payerById.get(k.keyId) || "unknown",
    }))
    .filter((k) => k.active && k.copyable && k.keyId && k.name.trim().toLowerCase() === target)
    .sort((a, b) => {
      const rank = (p) => (p === "pass" ? 0 : p === "unknown" ? 1 : 2)
      const diff = rank(a.payer) - rank(b.payer)
      return diff !== 0 ? diff : b.index - a.index
    })

  for (const candidate of candidates) {
    const copied = await copyExistingKey({
      consoleBase,
      jar,
      keyId: candidate.keyId,
      fetchImpl,
      userAgent,
      signal,
    })
    if (copied.ok && copied.key) {
      return {
        key: copied.key,
        keyId: copied.keyId,
        keyPrefix: candidate.prefix || copied.key.slice(0, 12),
        name: candidate.name,
        payer: candidate.payer,
        created: false,
      }
    }
  }

  if (!createIfMissing) return null

  const created = await createVirtualKey({
    consoleBase,
    jar,
    name: keyName,
    fetchImpl,
    userAgent,
    signal,
  })
  return {
    key: created.key,
    keyId: created.keyId,
    keyPrefix: created.keyPrefix,
    name: created.name,
    payer: "pass",
    copyable: created.copyable,
    created: true,
  }
}

export function matchKeyPayer(apiKey, payers) {
  if (!apiKey || !Array.isArray(payers) || payers.length === 0) return null
  for (const row of payers) {
    if (row?.prefix && row.prefix.length >= 6 && apiKey.startsWith(row.prefix)) {
      return row
    }
  }
  return null
}

function formatPlanName(rawPlan) {
  const plan = String(rawPlan ?? "").trim()
  if (!plan) return "RouterPlus Pass"
  if (/^routerplus\b/i.test(plan)) return plan
  return `RouterPlus ${plan}`
}

export function buildConsoleMagpieUsage({
  pass,
  me,
  apiKey,
  passOnly = false,
  limitsPage,
  creditLimitsWindow,
  limitsWindow,
  keyLimitWindow,
  actions,
} = {}) {
  const windows = []
  const out = { windows }
  const effectiveCreditLimits = creditLimitsWindow ?? limitsWindow ?? null

  if (me?.email) out.user = me.email

  const creditRaw = me?.balance_usd
  const creditBalance = creditRaw !== undefined ? Number(creditRaw) : NaN
  const hasCredit = Number.isFinite(creditBalance)
  if (hasCredit) out.balance = fmtUsd(creditBalance)

  const matchedKey = pass?.active ? matchKeyPayer(apiKey, pass.payers) : null
  const isCreditOnlyKey = matchedKey?.payer === "credit"

  if (pass?.active) {
    const planName = formatPlanName(pass.plan)
    out.plan = planName
    if (pass.renewsAt) out.until = pass.renewsAt
    if (pass.renew) out.renew = pass.renew

    const hasCounts =
      !pass.underOneCent &&
      pass.usedAmount !== undefined &&
      pass.limitAmount !== undefined &&
      pass.limitAmount > 0
    const usedLabel = pass.underOneCent
      ? "Under $0.01"
      : pass.usedAmount !== undefined
        ? fmtUsd(pass.usedAmount)
        : ""
    const limitLabel = pass.limitAmount !== undefined ? fmtUsd(pass.limitAmount) : ""
    let display = ""
    if (usedLabel && limitLabel) display = `${usedLabel} / ${limitLabel}`
    else if (pass.usedText) display = pass.usedText
    if (pass.openNowAmount !== undefined && pass.openNowAmount > 0) {
      display = display
        ? `${display} · ${fmtUsd(pass.openNowAmount)} open now`
        : `${fmtUsd(pass.openNowAmount)} open now`
    }

    const win = {
      name: planName,
      span: 30 * 86_400,
      ...(display ? { display } : {}),
    }
    if (pass.usedPercent !== undefined) win.used = pass.usedPercent
    if (hasCounts) {
      win.amount = pass.usedAmount
      win.limit = pass.limitAmount
      win.unit = "USD"
    }
    if (pass.renewsAt) win.resetsAt = pass.renewsAt
    if (pass.openNowAmount !== undefined && pass.openNowAmount > 0 && pass.limitAmount > 0) {
      win.marker = Math.min(100, Math.round((pass.openNowAmount / pass.limitAmount) * 1000) / 10)
    }
    windows.push(win)

    if (isCreditOnlyKey) {
      windows.push({
        name: "Key billing",
        display: "Set to Credit only — switch to Pass first in Console",
        aside: true,
      })
    }
  } else if (pass && !pass.active) {
    out.plan = "RouterPlus"
    out.error = "No active RouterPlus Pass found on this account"
    out.signIn = "kept"
  }

  if (keyLimitWindow) {
    windows.push(keyLimitWindow)
  }

  const showCreditWindow = hasCredit && (!pass?.active || isCreditOnlyKey || creditBalance > 0)
  if (showCreditWindow) {
    windows.push({
      name: "Credit balance",
      balance: creditBalance,
      balanceText: fmtUsd(creditBalance),
      unit: "USD",
      aside: true,
    })
  }

  if (pass?.active && !isCreditOnlyKey) {
    const passLimits = resolvePassLimits(pass, limitsPage)
    const passLimitsDisplay = formatRateLimits(passLimits)
    if (passLimitsDisplay) {
      windows.push({
        name: "Limits (Pass)",
        aside: true,
        display: passLimitsDisplay,
      })
    }
    if (!passOnly && effectiveCreditLimits) {
      windows.push(effectiveCreditLimits)
    }
  } else if (effectiveCreditLimits) {
    windows.push(effectiveCreditLimits)
  }

  if (Array.isArray(actions) && actions.length > 0) {
    out.actions = actions
  }

  return out
}
