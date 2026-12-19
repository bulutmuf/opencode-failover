import type { KeyPool } from "./state.ts"
import { classify, ErrorAction } from "./classify.ts"
import { maskKey, type AuthHeaderConfig } from "./providers.ts"

/**
 * Scoped globalThis.fetch fallback for OpenCode V2.
 *
 * Removal gate: delete this module once live E2E verification against OpenCode V2 confirms that
 * `ctx.session.hook("http.request" | "http.response" | "retry")` fires for all `aisdk:*`
 * providers in addition to native `@opencode/ai/providers/*` drivers.
 *
 * Requests already intercepted by `session-hooks.ts` are marked via `markSessionHandledRequest`
 * and skipped immediately to prevent double key rotation or double quarantining.
 */

const MAX_RETRIES = 3
const AUTH_HEADERS = ["authorization", "x-api-key", "api-key", "x-goog-api-key"]

const sessionHandledRequests = new WeakSet<Request>()
const providers = new Map<string, AuthHeaderConfig>()

let _original: typeof fetch | null = null
let _pool: KeyPool | null = null
let _input: unknown = null
let _installed = false
let _options: FetchPatchOptions | null = null

type FetchArgs = Parameters<typeof fetch>

export interface FetchPatchNotice {
  level: "info" | "warning" | "error"
  providerID: string
  message: string
}

export interface FetchPatchOptions {
  onNotice?: (notice: FetchPatchNotice) => void
  onKeyDisabled?: (providerID: string, disabledKey: string, nextActiveKey: string | null) => void
}

export function markSessionHandledRequest(request: Request): void {
  sessionHandledRequests.add(request)
}

export function isSessionHandledRequest(request: Request): boolean {
  return sessionHandledRequests.has(request)
}

export function getOriginalFetch(): typeof fetch | null {
  return _original
}

function notify(providerID: string, message: string, level: "info" | "warning" | "error"): void {
  if (_options?.onNotice) {
    try {
      _options.onNotice({ level, providerID, message })
    } catch {
      // ignore notifier failures
    }
    return
  }
  try {
    const legacy = _input as {
      client?: { tui?: { showToast?: (args: { body: { message: string; variant: string; duration: number } }) => void } }
    } | null
    legacy?.client?.tui?.showToast?.({ body: { message, variant: level, duration: 6000 } })
  } catch {
    // ignore legacy toast errors
  }
}

function readHeaders(req?: FetchArgs[0], init?: FetchArgs[1]): Record<string, string> {
  const result: Record<string, string> = {}
  if (req instanceof Request) {
    req.headers.forEach((v, k) => {
      result[k.toLowerCase()] = v
    })
  }
  if (!init?.headers) return result
  if (init.headers instanceof Headers) {
    init.headers.forEach((v, k) => {
      result[k.toLowerCase()] = v
    })
  } else if (Array.isArray(init.headers)) {
    for (const [k, v] of init.headers) {
      if (k !== undefined) result[k.toLowerCase()] = String(v)
    }
  } else {
    for (const [k, v] of Object.entries(init.headers)) {
      result[k.toLowerCase()] = String(v)
    }
  }
  return result
}

function findAuthValue(hdrs: Record<string, string>): string {
  for (const name of AUTH_HEADERS) {
    if (hdrs[name]) return hdrs[name]
  }
  for (const meta of providers.values()) {
    const lower = meta.header.toLowerCase()
    if (hdrs[lower]) return hdrs[lower]
  }
  return ""
}

function matchPoolKey(authValue: string): { providerID: string; key: string; meta: AuthHeaderConfig } | null {
  if (!_pool || !authValue) return null
  for (const [providerID, meta] of providers) {
    if (!_pool.hasProvider(providerID)) continue
    const keys = _pool.status(providerID)
    for (const k of keys) {
      if (authValue === k.key || authValue.endsWith(" " + k.key) || authValue.endsWith("=" + k.key)) {
        return { providerID, key: k.key, meta }
      }
      if (k.key.length > 10 && authValue.includes(k.key)) {
        return { providerID, key: k.key, meta }
      }
    }
  }
  return null
}

function setAuthHeader(headers: Headers, meta: AuthHeaderConfig, key: string): void {
  const value = meta.scheme ? `${meta.scheme} ${key}` : key
  if (headers.has(meta.header)) {
    headers.set(meta.header, value)
    return
  }
  for (const name of AUTH_HEADERS) {
    if (headers.has(name)) {
      headers.set(name, value)
      return
    }
  }
  headers.set(meta.header, value)
}

function applyAuth(
  req: FetchArgs[0],
  init: FetchArgs[1] | undefined,
  meta: AuthHeaderConfig,
  key: string,
): [FetchArgs[0], FetchArgs[1] | undefined] {
  if (req instanceof Request) {
    const source = req.clone()
    const hdrs = new Headers()
    source.headers.forEach((v, k) => hdrs.set(k, v))
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => hdrs.set(k, v))
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) {
          if (k !== undefined) hdrs.set(k, String(v))
        }
      } else {
        for (const [k, v] of Object.entries(init.headers)) {
          hdrs.set(k, String(v))
        }
      }
    }
    setAuthHeader(hdrs, meta, key)
    return [new Request(source as unknown as Request, { ...init, headers: hdrs }), undefined]
  }

  const hdrs = new Headers()
  if (init?.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => hdrs.set(k, v))
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) {
        if (k !== undefined) hdrs.set(k, String(v))
      }
    } else {
      for (const [k, v] of Object.entries(init.headers)) {
        hdrs.set(k, String(v))
      }
    }
  }
  setAuthHeader(hdrs, meta, key)
  return [req, { ...init, headers: hdrs }]
}

export function registerProvider(providerID: string, meta: AuthHeaderConfig): void {
  providers.set(providerID, meta)
}

export function unregisterProvider(providerID: string): void {
  providers.delete(providerID)
}

export function installFetchPatch(input: unknown, pool: KeyPool, options?: FetchPatchOptions): void {
  if (_installed) return
  _installed = true
  _pool = pool
  _input = input
  _options = options ?? null
  _original = globalThis.fetch.bind(globalThis)

  globalThis.fetch = (async (req: FetchArgs[0], init?: FetchArgs[1]) => {
    if (!_original || !_pool) return _original!(req, init)

    if (req instanceof Request && isSessionHandledRequest(req)) {
      return _original(req, init)
    }

    const hdrs = readHeaders(req, init)
    const authValue = findAuthValue(hdrs)
    const match = matchPoolKey(authValue)
    if (!match) return _original(req, init)

    const { providerID, meta } = match
    let key: string
    try {
      key = _pool.pick(providerID)
    } catch {
      return _original(req, init)
    }

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const [finalReq, finalInit] = applyAuth(req, init, meta, key)
      const res = await _original(finalReq, finalInit)

      if (res.ok) {
        _pool.recordSuccess(providerID, key)
        return res
      }

      let body = ""
      try {
        body = await res.clone().text()
      } catch {
        // response body unreadable
      }

      const result = classify({
        statusCode: res.status,
        responseHeaders: res.headers,
        responseBody: body,
        message: body.slice(0, 300),
      })

      if (result.action === ErrorAction.Ignore) return res

      const masked = maskKey(key)

      if (result.action === ErrorAction.Disable) {
        _pool.disable(providerID, key, result.reason)
        const activeAfter = _pool.status(providerID).find((k) => k.status === "active")
        try {
          _options?.onKeyDisabled?.(providerID, key, activeAfter?.key ?? null)
        } catch {
          // ignore callback errors
        }
        notify(providerID, `opencode-failover: [${providerID}] key ${masked} disabled — ${result.reason}`, "error")
        if (attempt >= MAX_RETRIES - 1 || !_pool.hasAvailableKey(providerID)) return res
        key = _pool.pick(providerID)
        continue
      }

      if (result.action === ErrorAction.Overload || result.action === ErrorAction.Rotate) {
        _pool.quarantine(providerID, key, result.retryAfterMs, result.reason)
        if (attempt >= MAX_RETRIES - 1 || !_pool.hasAvailableKey(providerID)) {
          notify(providerID, `opencode-failover: [${providerID}] key ${masked} quarantined — ${result.reason}`, "warning")
          return res
        }
        const next = _pool.pick(providerID)
        notify(
          providerID,
          `opencode-failover: [${providerID}] key ${masked} quarantined (${result.reason}). Switching to ${maskKey(next)}.`,
          "warning",
        )
        key = next
        continue
      }
    }

    throw new Error("opencode-failover: retry loop exhausted")
  }) as typeof fetch
}

export function uninstallFetchPatch(): void {
  if (_original) {
    globalThis.fetch = _original
    _original = null
  }
  _installed = false
  _pool = null
  _input = null
  _options = null
  providers.clear()
}
