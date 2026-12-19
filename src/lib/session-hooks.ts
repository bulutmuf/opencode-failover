import type { Plugin } from "@opencode/plugin"
import type { KeyPool } from "./state.ts"
import { classify, ErrorAction } from "./classify.ts"
import { defaultAuthConfig, maskKey, type AuthHeaderConfig } from "./providers.ts"
import { getOriginalFetch, markSessionHandledRequest } from "./fetch-patch.ts"

export type SessionHookClient = Pick<Plugin.Context, "session">

export type FailoverNoticeLevel = "info" | "warning" | "error"

export interface FailoverNotice {
  level: FailoverNoticeLevel
  providerID: string
  message: string
  sessionID?: string
}

export interface SessionHooksOptions {
  pool: KeyPool
  providerMeta?: ReadonlyMap<string, AuthHeaderConfig>
  onNotice?: (notice: FailoverNotice) => void
  onKeyDisabled?: (
    providerID: string,
    disabledKey: string,
    nextActiveKey: string | null,
  ) => Promise<void> | void
  resolveOpencodeOrgId?: (key: string) => Promise<string | null>
}

export interface SessionHooksHandle {
  dispose: () => Promise<void>
}

interface AttemptRecord {
  providerID: string
  key: string
  handled: boolean
  action?: ErrorAction
}

const FAST_RETRY_DELAY_MS = 50
const MAX_WAIT_FOR_QUARANTINE_MS = 10_000
const ORG_LOOKUP_TIMEOUT_MS = 3_000
const MAX_SESSION_ATTEMPTS = 512

const opencodeOrgCache = new Map<string, string>()

export function clearOpencodeOrgCache(): void {
  opencodeOrgCache.clear()
}

export async function fetchOpencodeOrgId(key: string): Promise<string | null> {
  if (!key) return null
  const cached = opencodeOrgCache.get(key)
  if (cached) return cached

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ORG_LOOKUP_TIMEOUT_MS)
  try {
    const rawFetch = getOriginalFetch() ?? globalThis.fetch
    const res = await rawFetch("https://opencode.ai/console/api/v2/config", {
      headers: { authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
    if (!res.ok) return null
    const json = (await res.json()) as {
      providers?: { opencode?: { headers?: Record<string, unknown> } }
    }
    const org = json?.providers?.opencode?.headers?.["x-opencode-org-id"]
    if (typeof org === "string" && org.length > 0) {
      opencodeOrgCache.set(key, org)
      return org
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function attemptMapKey(sessionID: string, agent: string, providerID: string): string {
  return `${sessionID}:${agent}:${providerID}`
}

function resolveAuthMeta(
  providerID: string,
  providerMeta?: ReadonlyMap<string, AuthHeaderConfig>,
): AuthHeaderConfig {
  return providerMeta?.get(providerID) ?? defaultAuthConfig(providerID)
}

function formatHeaderValue(meta: AuthHeaderConfig, key: string): string {
  return meta.scheme ? `${meta.scheme} ${key}` : key
}

function setRecordHeaderCaseInsensitive(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase()
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower && existing !== name) {
      delete headers[existing]
    }
  }
  headers[name] = value
}

export async function installSessionHooks(
  ctx: SessionHookClient,
  options: SessionHooksOptions,
): Promise<SessionHooksHandle> {
  const { pool, providerMeta, onNotice, onKeyDisabled } = options
  const resolveOrgId = options.resolveOpencodeOrgId ?? fetchOpencodeOrgId

  const requestAttempts = new WeakMap<Request, AttemptRecord>()
  const sessionAttempts = new Map<string, AttemptRecord>()
  const registrations: Array<{ dispose: () => Promise<void> }> = []

  function recordSessionAttempt(
    sessionID: string,
    agent: string,
    providerID: string,
    attempt: AttemptRecord,
  ): void {
    const key = attemptMapKey(sessionID, agent, providerID)
    if (sessionAttempts.has(key)) {
      sessionAttempts.delete(key)
    } else if (sessionAttempts.size >= MAX_SESSION_ATTEMPTS) {
      const oldest = sessionAttempts.keys().next().value
      if (oldest !== undefined) sessionAttempts.delete(oldest)
    }
    sessionAttempts.set(key, attempt)
  }

  function emitNotice(notice: FailoverNotice): void {
    if (!onNotice) return
    try {
      onNotice(notice)
    } catch {
      // never break request lifecycle due to notifier errors
    }
  }

  async function applyDisable(
    providerID: string,
    failedKey: string,
    reason: string,
    sessionID: string,
  ): Promise<void> {
    pool.disable(providerID, failedKey, reason)
    const activeAfter = pool.status(providerID).find((k) => k.status === "active")
    if (onKeyDisabled) {
      try {
        await onKeyDisabled(providerID, failedKey, activeAfter?.key ?? null)
      } catch {
        // best-effort credential sync
      }
    }
    const masked = maskKey(failedKey)
    if (activeAfter) {
      emitNotice({
        level: "error",
        providerID,
        sessionID,
        message: `[${providerID}] key ${masked} disabled (${reason}). Failing over on next attempt.`,
      })
    } else {
      emitNotice({
        level: "error",
        providerID,
        sessionID,
        message: `[${providerID}] key ${masked} disabled (${reason}). No active keys remain.`,
      })
    }
  }

  function applyQuarantine(
    providerID: string,
    failedKey: string,
    retryAfterMs: number | null,
    reason: string,
    sessionID: string,
  ): void {
    pool.quarantine(providerID, failedKey, retryAfterMs, reason)
    const masked = maskKey(failedKey)
    if (pool.hasAvailableKey(providerID)) {
      emitNotice({
        level: "warning",
        providerID,
        sessionID,
        message: `[${providerID}] key ${masked} quarantined (${reason}). Rotating on next attempt.`,
      })
    } else {
      emitNotice({
        level: "error",
        providerID,
        sessionID,
        message: `[${providerID}] key ${masked} quarantined (${reason}). All keys currently exhausted.`,
      })
    }
  }

  registrations.push(
    await ctx.session.hook("http.request", async (event) => {
      const providerID = String(event.model.providerID)
      if (!pool.hasProvider(providerID)) return

      let key: string
      try {
        key = pool.pick(providerID)
      } catch {
        return
      }

      const meta = resolveAuthMeta(providerID, providerMeta)
      event.request.headers.set(meta.header, formatHeaderValue(meta, key))

      if (providerID.toLowerCase() === "opencode") {
        const orgId = await resolveOrgId(key)
        if (orgId) {
          event.request.headers.set("x-opencode-org-id", orgId)
          event.request.headers.set("x-org-id", orgId)
        }
      }

      const attempt: AttemptRecord = { providerID, key, handled: false }
      requestAttempts.set(event.request, attempt)
      recordSessionAttempt(String(event.sessionID), String(event.agent), providerID, attempt)
      markSessionHandledRequest(event.request)
    }),
  )

  registrations.push(
    await ctx.session.hook("http.response", async (event) => {
      const providerID = String(event.model.providerID)
      if (!pool.hasProvider(providerID)) return

      const sessionID = String(event.sessionID)
      const agent = String(event.agent)
      const attempt =
        requestAttempts.get(event.request) ?? sessionAttempts.get(attemptMapKey(sessionID, agent, providerID))
      const status = event.response.status

      if (status >= 200 && status < 300) {
        if (attempt) {
          pool.recordSuccess(providerID, attempt.key)
        }
        return
      }

      if (status < 400) return

      let body = ""
      try {
        body = await event.response.clone().text()
      } catch {
        // response body unreadable
      }

      const result = classify({
        statusCode: status,
        responseHeaders: event.response.headers,
        responseBody: body,
        message: body.slice(0, 300),
      })

      if (attempt) {
        attempt.handled = true
        attempt.action = result.action
        recordSessionAttempt(sessionID, agent, providerID, attempt)
      }

      if (result.action === ErrorAction.Ignore || !attempt) return

      if (result.action === ErrorAction.Disable) {
        await applyDisable(providerID, attempt.key, result.reason, sessionID)
        return
      }

      applyQuarantine(providerID, attempt.key, result.retryAfterMs, result.reason, sessionID)
    }),
  )

  registrations.push(
    await ctx.session.hook("retry", async (event) => {
      const providerID = String(event.model.providerID)
      if (!pool.hasProvider(providerID)) return

      const sessionID = String(event.sessionID)
      const agent = String(event.agent)
      const attempt = sessionAttempts.get(attemptMapKey(sessionID, agent, providerID))
      const classification = classify(event.error)

      if (attempt && !attempt.handled) {
        attempt.handled = true
        attempt.action = classification.action
        if (classification.action === ErrorAction.Disable) {
          await applyDisable(providerID, attempt.key, classification.reason, sessionID)
        } else if (classification.action === ErrorAction.Rotate || classification.action === ErrorAction.Overload) {
          applyQuarantine(providerID, attempt.key, classification.retryAfterMs, classification.reason, sessionID)
        }
      }

      const effectiveAction = attempt?.action ?? classification.action
      if (effectiveAction === ErrorAction.Ignore) {
        return
      }

      if (pool.hasAvailableKey(providerID)) {
        event.decision = { retry: true, delay: FAST_RETRY_DELAY_MS }
        return
      }

      const earliest = pool.getEarliestQuarantineExpiry(providerID)
      const now = Date.now()
      if (earliest !== null && earliest > now && earliest - now <= MAX_WAIT_FOR_QUARANTINE_MS) {
        event.decision = { retry: true, delay: Math.max(200, earliest - now + 200) }
        return
      }

      event.decision = { retry: false }
      const totalKeys = pool.status(providerID).length
      emitNotice({
        level: "error",
        providerID,
        sessionID,
        message: `[${providerID}] Cannot retry — all ${totalKeys} key(s) are exhausted or disabled.`,
      })
    }),
  )

  try {
    registrations.push(
      await ctx.session.hook("experimental.ws.handshake", async (event) => {
        const providerID = String(event.model.providerID)
        if (!pool.hasProvider(providerID)) return

        let key: string
        try {
          key = pool.pick(providerID)
        } catch {
          return
        }

        const meta = resolveAuthMeta(providerID, providerMeta)
        setRecordHeaderCaseInsensitive(event.headers, meta.header, formatHeaderValue(meta, key))

        if (providerID.toLowerCase() === "opencode") {
          const orgId = await resolveOrgId(key)
          if (orgId) {
            setRecordHeaderCaseInsensitive(event.headers, "x-opencode-org-id", orgId)
            setRecordHeaderCaseInsensitive(event.headers, "x-org-id", orgId)
          }
        }

        recordSessionAttempt(String(event.sessionID), String(event.agent), providerID, {
          providerID,
          key,
          handled: false,
        })
      }),
    )
  } catch {
    // experimental.ws.handshake may be absent on hosts that do not expose WS hooks
  }

  return {
    async dispose() {
      sessionAttempts.clear()
      await Promise.all(
        registrations.map(async (reg) => {
          try {
            await reg.dispose()
          } catch {
            // ignore disposal errors
          }
        }),
      )
      registrations.length = 0
    },
  }
}
