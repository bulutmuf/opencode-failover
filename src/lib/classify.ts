export enum ErrorAction {
  Rotate = "rotate",
  Disable = "disable",
  Ignore = "ignore",
  Overload = "overload",
}

export interface ClassifierResult {
  action: ErrorAction
  retryAfterMs: number | null
  reason: string
}

interface RawErrorShape {
  statusCode?: number
  status?: number
  responseHeaders?: Record<string, string | null | undefined> | Headers
  headers?: Record<string, string | null | undefined> | Headers
  responseBody?: string
  body?: string
  response?: { body?: string }
  message?: string
  type?: string
  name?: string
  _tag?: string
  retryAfterMs?: number
  isRetryable?: boolean
  data?: unknown
}

function unwrapError(raw: unknown): RawErrorShape {
  if (!raw || typeof raw !== "object") return {}
  const record = raw as RawErrorShape
  if (record.data && typeof record.data === "object") {
    return record.data as RawErrorShape
  }
  return record
}

function normalizeHeaders(
  input: Record<string, string | null | undefined> | Headers | undefined,
): Record<string, string> {
  const result: Record<string, string> = {}
  if (!input) return result
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      result[key.toLowerCase()] = value
    })
    return result
  }
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") {
      result[key.toLowerCase()] = value
    }
  }
  return result
}

export function classify(raw: unknown): ClassifierResult {
  const error = unwrapError(raw)
  const status = Number(error.statusCode ?? error.status ?? 0)
  const headers = normalizeHeaders(error.responseHeaders ?? error.headers)
  const body = String(error.responseBody ?? error.body ?? error.response?.body ?? "")
  const message = String(error.message ?? "")
  const errorType = String(error.type ?? error.name ?? error._tag ?? "")
  const fullMessage = [message, errorType].filter(Boolean).join(" ")

  let retryAfterMs: number | null =
    typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0
      ? Math.ceil(error.retryAfterMs)
      : null

  if (retryAfterMs === null) {
    retryAfterMs = parseRetryAfter(headers)
  }
  if (retryAfterMs === null) {
    retryAfterMs = parseBodyRetryAfter(fullMessage) ?? parseBodyRetryAfter(body)
  }

  const overloadMatch = detectOverloadPattern(body, fullMessage)
  if (overloadMatch !== null) {
    return {
      action: ErrorAction.Overload,
      retryAfterMs: retryAfterMs ?? 2000,
      reason: `Server overload — pattern: ${overloadMatch}`,
    }
  }

  if (status === 429) {
    return { action: ErrorAction.Rotate, retryAfterMs, reason: "Rate limited — HTTP 429" }
  }

  if (status === 402) {
    return { action: ErrorAction.Rotate, retryAfterMs, reason: "Payment required — HTTP 402" }
  }

  if (status === 403) {
    const combined = `${body.toLowerCase()} ${fullMessage.toLowerCase()}`
    if (combined.includes("workspace access denied")) {
      return {
        action: ErrorAction.Rotate,
        retryAfterMs: retryAfterMs ?? 60_000,
        reason: "Workspace access mismatch — HTTP 403",
      }
    }
    if (combined.includes("freetier") || combined.includes("free tier") || combined.includes("free_tier")) {
      return {
        action: ErrorAction.Rotate,
        retryAfterMs: retryAfterMs ?? 60_000,
        reason: "Free tier restriction — HTTP 403",
      }
    }
    const ratePattern = detectPattern(body, fullMessage)
    if (ratePattern !== null) {
      return { action: ErrorAction.Rotate, retryAfterMs, reason: `Rate limit — pattern: ${ratePattern}` }
    }
    return { action: ErrorAction.Disable, retryAfterMs: null, reason: "Forbidden — HTTP 403" }
  }

  if (status === 401) {
    return { action: ErrorAction.Disable, retryAfterMs: null, reason: "Authentication failed — HTTP 401" }
  }

  if (status >= 500 && status < 600) {
    return { action: ErrorAction.Rotate, retryAfterMs, reason: `Server error — HTTP ${status}` }
  }

  const ratePattern = detectPattern(body, fullMessage)
  if (ratePattern !== null) {
    return { action: ErrorAction.Rotate, retryAfterMs, reason: `Rate limit — pattern: ${ratePattern}` }
  }

  return { action: ErrorAction.Ignore, retryAfterMs: null, reason: "Non-retryable error" }
}

function parseRetryAfter(headers: Record<string, string>): number | null {
  const retryAfterMs = headers["retry-after-ms"]
  if (retryAfterMs) {
    const parsed = Number.parseFloat(retryAfterMs)
    if (!Number.isNaN(parsed) && parsed > 0) return Math.ceil(parsed)
  }
  const retryAfter = headers["retry-after"]
  if (retryAfter) {
    const parsed = Number.parseFloat(retryAfter)
    if (!Number.isNaN(parsed) && parsed > 0) return Math.ceil(parsed * 1000)
    const dateParsed = Date.parse(retryAfter)
    if (!Number.isNaN(dateParsed)) {
      const ms = dateParsed - Date.now()
      if (ms > 0) return Math.ceil(ms)
    }
  }
  return null
}

function parseBodyRetryAfter(text: string): number | null {
  const match = text.match(
    /\bin\s+(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?\s*(?:(\d+)\s*s(?:ec(?:onds?)?)?)?\b/i,
  )
  if (!match) return null
  const h = parseInt(match[1] || "0", 10)
  const m = parseInt(match[2] || "0", 10)
  const s = parseInt(match[3] || "0", 10)
  if (h === 0 && m === 0 && s === 0) return null
  return (h * 3600 + m * 60 + s) * 1000
}

function detectOverloadPattern(body: string, message: string): string | null {
  const lower = `${body.toLowerCase()} ${message.toLowerCase()}`
  const patterns = [
    "resourcexhausted",
    "resource exhausted",
    "resource_exhausted",
    "res_exhausted",
    "res exhausted",
    "exhausted",
    "worker local total request limit",
    "server is overloaded",
    "overloaded",
    "service unavailable",
    "capacity",
    "quota",
  ]
  for (const p of patterns) {
    if (lower.includes(p)) return `"${p}"`
  }
  return null
}

function detectPattern(body: string, message: string): string | null {
  const lower = `${body.toLowerCase()} ${message.toLowerCase()}`
  const patterns = [
    "rate increased too quickly",
    "rate limit",
    "rate_limit",
    "ratelimit",
    "too many requests",
    "too_many_requests",
    "freeusagelimiterror",
    "free usage limit",
    "free_usage_limit",
    "usage limit",
    "credit balance",
    "insufficient_quota",
    "insufficient quota",
    "unavailable",
  ]
  for (const p of patterns) {
    if (lower.includes(p)) return `"${p}"`
  }

  try {
    const json = JSON.parse(body) as {
      type?: unknown
      code?: unknown
      error?: { type?: unknown; code?: unknown }
    }
    const errType = String(json?.error?.type ?? json?.type ?? "")
    const errTypeLower = errType.toLowerCase()
    if (
      errTypeLower.includes("freeusagelimit") ||
      errTypeLower.includes("rate_limit") ||
      errTypeLower.includes("too_many_requests")
    ) {
      return `"${errType}" (json.error.type)`
    }
    if (json?.type === "error" && json?.error?.type === "too_many_requests") {
      return `"too_many_requests" (json.type)`
    }
    const code = typeof json?.code === "string" ? json.code : ""
    if (code.includes("unavailable")) return `"${code}" (json.code)`
    if (
      json?.type === "error" &&
      typeof json?.error?.code === "string" &&
      json.error.code.includes("rate_limit")
    ) {
      return `"${json.error.code}" (json.error.code)`
    }
  } catch {
    // non-JSON response body
  }

  return null
}
