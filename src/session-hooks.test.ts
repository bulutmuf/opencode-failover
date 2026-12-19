import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { KeyPool } from "./lib/state.ts"
import {
  installSessionHooks,
  clearOpencodeOrgCache,
  type SessionHookClient,
  type FailoverNotice,
} from "./lib/session-hooks.ts"
import { isSessionHandledRequest } from "./lib/fetch-patch.ts"
import type { AuthHeaderConfig } from "./lib/providers.ts"

type HookCallback = (event: any) => Promise<void> | void
type RetryDecision = { retry: false } | { retry: true; delay: number }

function makeMockSessionClient(): {
  ctx: SessionHookClient
  hooks: Map<string, HookCallback>
  disposed: string[]
} {
  const hooks = new Map<string, HookCallback>()
  const disposed: string[] = []

  const ctx = {
    session: {
      hook: mock(async (name: string, callback: HookCallback) => {
        hooks.set(name, callback)
        return {
          dispose: async () => {
            disposed.push(name)
            hooks.delete(name)
          },
        }
      }),
    },
  } as unknown as SessionHookClient

  return { ctx, hooks, disposed }
}

describe("session-hooks.ts (V2 native session hooks)", () => {
  let testDir = ""
  let pool: KeyPool

  beforeEach(() => {
    testDir = mkdtempSync(path.join(os.tmpdir(), "opencode-failover-hooks-"))
    Bun.env.OPENCODE_FAILOVER_TEST_DIR = testDir
    clearOpencodeOrgCache()
    pool = new KeyPool()
  })

  afterEach(() => {
    delete Bun.env.OPENCODE_FAILOVER_TEST_DIR
    if (testDir && existsSync(testDir)) rmSync(testDir, { recursive: true, force: true })
  })

  it("registers http.request, http.response, retry, and experimental.ws.handshake and disposes cleanly", async () => {
    const { ctx, hooks, disposed } = makeMockSessionClient()
    const handle = await installSessionHooks(ctx, { pool })

    expect(hooks.has("http.request")).toBe(true)
    expect(hooks.has("http.response")).toBe(true)
    expect(hooks.has("retry")).toBe(true)
    expect(hooks.has("experimental.ws.handshake")).toBe(true)

    await handle.dispose()
    expect(disposed).toEqual(["http.request", "http.response", "retry", "experimental.ws.handshake"])
    expect(hooks.size).toBe(0)
  })

  it("rotates keys weighted round-robin without skipping and marks Requests as session-handled", async () => {
    pool.register("nvidia", {
      keys: ["nvapi-key-1", "nvapi-key-2"],
      header: "Authorization",
      scheme: "Bearer",
      weight: { "nvapi-key-1": 2, "nvapi-key-2": 1 },
    })

    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, { pool })

    const used: string[] = []
    for (let i = 0; i < 6; i++) {
      const req = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
      await hooks.get("http.request")!({
        sessionID: "sess-1",
        agent: "build",
        kind: "primary",
        model: { providerID: "nvidia", id: "llama-3" },
        request: req,
      })
      expect(isSessionHandledRequest(req)).toBe(true)
      used.push(req.headers.get("authorization") ?? "")
    }

    expect(used).toEqual([
      "Bearer nvapi-key-1",
      "Bearer nvapi-key-1",
      "Bearer nvapi-key-2",
      "Bearer nvapi-key-1",
      "Bearer nvapi-key-1",
      "Bearer nvapi-key-2",
    ])
  })

  it("applies provider-specific and custom headers plus opencode org IDs", async () => {
    pool.register("anthropic", { keys: ["sk-ant-1"], header: "x-api-key", scheme: "" })
    pool.register("custom", { keys: ["tok-1"], header: "X-Custom-Auth", scheme: "Token" })
    pool.register("opencode", { keys: ["oc-key-1"], header: "Authorization", scheme: "Bearer" })

    const providerMeta = new Map<string, AuthHeaderConfig>([
      ["anthropic", { header: "x-api-key", scheme: "" }],
      ["custom", { header: "X-Custom-Auth", scheme: "Token" }],
    ])

    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, {
      pool,
      providerMeta,
      resolveOpencodeOrgId: async (key) => (key === "oc-key-1" ? "org_abc" : null),
    })

    const antReq = new Request("https://api.anthropic.com/v1/messages", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "anthropic", id: "claude" },
      request: antReq,
    })
    expect(antReq.headers.get("x-api-key")).toBe("sk-ant-1")

    const customReq = new Request("https://llm.internal/v1/chat", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "custom", id: "m1" },
      request: customReq,
    })
    expect(customReq.headers.get("x-custom-auth")).toBe("Token tok-1")

    const ocReq = new Request("https://opencode.ai/api/v2/chat", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "opencode", id: "zen" },
      request: ocReq,
    })
    expect(ocReq.headers.get("authorization")).toBe("Bearer oc-key-1")
    expect(ocReq.headers.get("x-opencode-org-id")).toBe("org_abc")
    expect(ocReq.headers.get("x-org-id")).toBe("org_abc")
  })

  it("quarantines on 429, forces fast retry without double-quarantine, and injects next key on retry", async () => {
    pool.register("nvidia", {
      keys: ["nvapi-11111111", "nvapi-22222222"],
      header: "Authorization",
      scheme: "Bearer",
    })
    const notices: FailoverNotice[] = []
    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, { pool, onNotice: (n) => notices.push(n) })

    const req1 = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req1,
    })
    expect(req1.headers.get("authorization")).toBe("Bearer nvapi-11111111")

    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req1,
      response: new Response(JSON.stringify({ error: "rate limit" }), {
        status: 429,
        headers: { "Retry-After": "30" },
      }),
    })

    const retryEvent = {
      sessionID: "s1",
      agent: "build",
      model: { providerID: "nvidia", id: "llama" },
      error: { type: "provider.rate-limit", message: "429", status: 429 },
      attempt: 2,
      decision: { retry: true, delay: 30_000 },
    }
    await hooks.get("retry")!(retryEvent)

    expect(retryEvent.decision).toEqual({ retry: true, delay: 50 })
    const statuses = pool.status("nvidia")
    expect(statuses[0]!.status).toBe("quarantined")
    expect(statuses[0]!.consecutiveErrors).toBe(1) // no double-quarantine from retry hook
    expect(statuses[1]!.status).toBe("active")

    const req2 = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req2,
    })
    expect(req2.headers.get("authorization")).toBe("Bearer nvapi-22222222")
    expect(notices.some((n) => n.level === "warning")).toBe(true)
  })

  it("disables key on 401, calls onKeyDisabled, and overrides terminal retry decision to retryable", async () => {
    pool.register("openrouter", {
      keys: ["sk-or-bad11111", "sk-or-good2222"],
      header: "Authorization",
      scheme: "Bearer",
    })
    const disabledCalls: Array<{ providerID: string; disabledKey: string; nextKey: string | null }> = []
    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, {
      pool,
      onKeyDisabled: (providerID, disabledKey, nextKey) => {
        disabledCalls.push({ providerID, disabledKey, nextKey })
      },
    })

    const req1 = new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "openrouter", id: "m1" },
      request: req1,
    })

    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "openrouter", id: "m1" },
      request: req1,
      response: new Response("Unauthorized", { status: 401 }),
    })

    expect(disabledCalls).toEqual([
      { providerID: "openrouter", disabledKey: "sk-or-bad11111", nextKey: "sk-or-good2222" },
    ])

    const retryEvent: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
      error: { type: string; message: string; status: number }
      attempt: number
      decision: RetryDecision
    } = {
      sessionID: "s1",
      agent: "build",
      model: { providerID: "openrouter", id: "m1" },
      error: { type: "provider.auth", message: "Unauthorized", status: 401 },
      attempt: 2,
      decision: { retry: false },
    }
    await hooks.get("retry")!(retryEvent)
    expect(retryEvent.decision).toEqual({ retry: true, delay: 50 })
    expect(pool.status("openrouter")[0]!.status).toBe("disabled")
  })

  it("quarantines (does not disable) on HTTP 402 payment required and retries", async () => {
    pool.register("openrouter", {
      keys: ["sk-or-empty111", "sk-or-funded22"],
      header: "Authorization",
      scheme: "Bearer",
    })
    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, { pool })

    const req1 = new Request("https://openrouter.ai/api/v1/chat/completions", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "openrouter", id: "m1" },
      request: req1,
    })

    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "openrouter", id: "m1" },
      request: req1,
      response: new Response(JSON.stringify({ error: "Insufficient credits" }), { status: 402 }),
    })

    const retryEvent: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
      error: { type: string; message: string; status: number }
      attempt: number
      decision: RetryDecision
    } = {
      sessionID: "s1",
      agent: "build",
      model: { providerID: "openrouter", id: "m1" },
      error: { type: "provider.billing", message: "Payment required", status: 402 },
      attempt: 2,
      decision: { retry: false },
    }
    await hooks.get("retry")!(retryEvent)

    expect(pool.status("openrouter")[0]!.status).toBe("quarantined")
    expect(retryEvent.decision).toEqual({ retry: true, delay: 50 })
  })

  it("handles mid-stream errors arriving only in retry hook after HTTP 200", async () => {
    pool.register("opencode", {
      keys: ["oc-key-111111", "oc-key-222222"],
      header: "Authorization",
      scheme: "Bearer",
    })
    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, { pool, resolveOpencodeOrgId: async () => null })

    const req1 = new Request("https://opencode.ai/api/v2/chat", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "opencode", id: "zen" },
      request: req1,
    })

    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "opencode", id: "zen" },
      request: req1,
      response: new Response("data: ok\n", { status: 200 }),
    })

    const retryEvent: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
      error: { type: string; message: string }
      attempt: number
      decision: RetryDecision
    } = {
      sessionID: "s1",
      agent: "build",
      model: { providerID: "opencode", id: "zen" },
      error: { type: "FreeUsageLimitError", message: "Free usage limit reached" },
      attempt: 2,
      decision: { retry: false },
    }
    await hooks.get("retry")!(retryEvent)

    expect(pool.status("opencode")[0]!.status).toBe("quarantined")
    expect(retryEvent.decision).toEqual({ retry: true, delay: 50 })
  })

  it("does not quarantine keys or override retry on non-retryable 400 errors", async () => {
    pool.register("nvidia", {
      keys: ["nvapi-11111111", "nvapi-22222222"],
      header: "Authorization",
      scheme: "Bearer",
    })
    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, { pool })

    const req1 = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req1,
    })

    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req1,
      response: new Response(JSON.stringify({ error: "invalid schema" }), { status: 400 }),
    })

    const retryEvent = {
      sessionID: "s1",
      agent: "build",
      model: { providerID: "nvidia", id: "llama" },
      error: { type: "provider.invalid-request", message: "invalid schema", status: 400 },
      attempt: 2,
      decision: { retry: false },
    }
    await hooks.get("retry")!(retryEvent)

    expect(pool.status("nvidia").every((k) => k.status === "active")).toBe(true)
    expect(retryEvent.decision).toEqual({ retry: false })
  })

  it("vetoes retry when all keys are exhausted without mutating readonly error, and waits for short quarantine", async () => {
    pool.register("nvidia", {
      keys: ["nvapi-only1111"],
      header: "Authorization",
      scheme: "Bearer",
    })
    const notices: FailoverNotice[] = []
    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, { pool, onNotice: (n) => notices.push(n) })

    // Long quarantine -> veto retry
    const req1 = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req1,
    })
    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req1,
      response: new Response("rate limit", { status: 429, headers: { "retry-after": "120" } }),
    })

    const frozenError = Object.freeze({ type: "provider.rate-limit", message: "429", status: 429 })
    const retryLong: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
      error: typeof frozenError
      attempt: number
      decision: RetryDecision
    } = {
      sessionID: "s1",
      agent: "build",
      model: { providerID: "nvidia", id: "llama" },
      error: frozenError,
      attempt: 2,
      decision: { retry: true, delay: 5000 },
    }
    await hooks.get("retry")!(retryLong)
    expect(retryLong.decision).toEqual({ retry: false })
    expect(retryLong.error).toBe(frozenError)
    expect(notices.some((n) => n.message.includes("Cannot retry"))).toBe(true)

    // Short quarantine (2s) -> wait and retry
    pool.resetAll("nvidia")
    const req2 = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req2,
    })
    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req2,
      response: new Response("Server is overloaded", { status: 503 }),
    })

    const retryShort: {
      sessionID: string
      agent: string
      model: { providerID: string; id: string }
      error: { type: string; message: string; status: number }
      attempt: number
      decision: RetryDecision
    } = {
      sessionID: "s1",
      agent: "build",
      model: { providerID: "nvidia", id: "llama" },
      error: { type: "provider.overload", message: "Server is overloaded", status: 503 },
      attempt: 2,
      decision: { retry: false },
    }
    await hooks.get("retry")!(retryShort)
    expect(retryShort.decision.retry).toBe(true)
    if (retryShort.decision.retry) {
      expect(retryShort.decision.delay).toBeGreaterThanOrEqual(200)
      expect(retryShort.decision.delay).toBeLessThanOrEqual(3000)
    }
  })

  it("isolates concurrent primary and title requests in the same session", async () => {
    pool.register("nvidia", {
      keys: ["nvapi-key-1", "nvapi-key-2", "nvapi-key-3"],
      header: "Authorization",
      scheme: "Bearer",
    })
    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, { pool })

    const primaryReq = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
    const titleReq = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })

    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: primaryReq,
    })
    await hooks.get("http.request")!({
      sessionID: "s1",
      agent: "title",
      kind: "title",
      model: { providerID: "nvidia", id: "llama" },
      request: titleReq,
    })

    expect(primaryReq.headers.get("authorization")).toBe("Bearer nvapi-key-1")
    expect(titleReq.headers.get("authorization")).toBe("Bearer nvapi-key-2")

    // Only primary request fails with 429; title request succeeds
    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: primaryReq,
      response: new Response("rate limit", { status: 429 }),
    })
    await hooks.get("http.response")!({
      sessionID: "s1",
      agent: "title",
      kind: "title",
      model: { providerID: "nvidia", id: "llama" },
      request: titleReq,
      response: new Response("ok", { status: 200 }),
    })

    const statuses = pool.status("nvidia")
    expect(statuses.find((k) => k.key === "nvapi-key-1")!.status).toBe("quarantined")
    expect(statuses.find((k) => k.key === "nvapi-key-2")!.status).toBe("active")
    expect(statuses.find((k) => k.key === "nvapi-key-3")!.status).toBe("active")
  })

  it("injects rotated auth headers into experimental.ws.handshake replacing case variants", async () => {
    pool.register("openai", {
      keys: ["sk-ws-1", "sk-ws-2"],
      header: "Authorization",
      scheme: "Bearer",
    })
    const { ctx, hooks } = makeMockSessionClient()
    await installSessionHooks(ctx, { pool })

    const wsEvent = {
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "openai", id: "gpt-5" },
      url: "wss://api.openai.com/v1/responses",
      headers: { authorization: "Bearer stale-key" } as Record<string, string>,
    }

    await hooks.get("experimental.ws.handshake")!(wsEvent)
    expect(wsEvent.headers["Authorization"]).toBe("Bearer sk-ws-1")
    expect(wsEvent.headers["authorization"]).toBeUndefined()
  })
})
