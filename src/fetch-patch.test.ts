import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import {
  installFetchPatch,
  uninstallFetchPatch,
  registerProvider,
  markSessionHandledRequest,
  type FetchPatchNotice,
} from "./lib/fetch-patch.ts"
import { KeyPool } from "./lib/state.ts"

describe("fetch-patch.ts (scoped fallback)", () => {
  let testDir = ""
  let pool: KeyPool
  let originalFetch: typeof fetch

  beforeEach(() => {
    testDir = mkdtempSync(path.join(os.tmpdir(), "opencode-failover-fetch-"))
    Bun.env.OPENCODE_FAILOVER_TEST_DIR = testDir
    pool = new KeyPool()
    pool.register("nvidia", {
      keys: ["nvapi-key-1", "nvapi-key-2", "nvapi-key-3"],
      header: "Authorization",
      scheme: "Bearer",
    })
    registerProvider("nvidia", { header: "Authorization", scheme: "Bearer" })
    originalFetch = globalThis.fetch
  })

  afterEach(() => {
    uninstallFetchPatch()
    globalThis.fetch = originalFetch
    delete Bun.env.OPENCODE_FAILOVER_TEST_DIR
    if (testDir && existsSync(testDir)) rmSync(testDir, { recursive: true, force: true })
  })

  it("skips Request instances already handled by session hooks via WeakSet deduplication", async () => {
    let callCount = 0
    const authHeaders: string[] = []

    globalThis.fetch = (async (req: Parameters<typeof fetch>[0]) => {
      callCount++
      authHeaders.push(req instanceof Request ? (req.headers.get("authorization") ?? "") : "")
      return new Response("rate limit", { status: 429 })
    }) as typeof fetch

    installFetchPatch(null, pool)

    const sessionReq = new Request("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer nvapi-key-1" },
      body: JSON.stringify({ prompt: "hello" }),
    })
    markSessionHandledRequest(sessionReq)

    const res = await fetch(sessionReq)
    expect(res.status).toBe(429)
    expect(callCount).toBe(1) // no fallback retry
    expect(authHeaders).toEqual(["Bearer nvapi-key-1"]) // header untouched
    expect(pool.status("nvidia").every((k) => k.status === "active")).toBe(true) // pool untouched
  })

  it("rotates and retries on 429 for unhandled Request instances with a body", async () => {
    let callCount = 0
    const keysUsed: string[] = []
    const bodies: string[] = []

    globalThis.fetch = (async (req: Parameters<typeof fetch>[0]) => {
      callCount++
      const r = req as Request
      keysUsed.push(r.headers.get("authorization") ?? "")
      bodies.push(await r.text())
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: "rate limit" }), {
          status: 429,
          headers: { "retry-after": "60" },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    const notices: FetchPatchNotice[] = []
    installFetchPatch(null, pool, { onNotice: (n) => notices.push(n) })

    const req = new Request("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer nvapi-key-1" },
      body: JSON.stringify({ prompt: "hello" }),
    })

    const res = await fetch(req)
    expect(res.status).toBe(200)
    expect(callCount).toBe(2)
    expect(keysUsed).toEqual(["Bearer nvapi-key-1", "Bearer nvapi-key-2"])
    expect(bodies).toEqual(['{"prompt":"hello"}', '{"prompt":"hello"}'])
    expect(pool.status("nvidia")[0]!.status).toBe("quarantined")
    expect(notices.length).toBe(1)
  })

  it("disables key on 401 and immediately fails over to the next key", async () => {
    let callCount = 0
    const keysUsed: string[] = []
    const disabled: string[] = []

    globalThis.fetch = (async (_req: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      callCount++
      keysUsed.push((init?.headers as Headers)?.get("Authorization") ?? "")
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: "invalid api key" }), { status: 401 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    installFetchPatch(null, pool, {
      onKeyDisabled: (_pid, key) => disabled.push(key),
    })

    const res = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer nvapi-key-1" },
    })

    expect(res.status).toBe(200)
    expect(callCount).toBe(2)
    expect(keysUsed).toEqual(["Bearer nvapi-key-1", "Bearer nvapi-key-2"])
    expect(disabled).toEqual(["nvapi-key-1"])
    expect(pool.status("nvidia")[0]!.status).toBe("disabled")
  })

  it("quarantines (does not disable) on 402 payment required and fails over", async () => {
    let callCount = 0

    globalThis.fetch = (async () => {
      callCount++
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: "insufficient credits" }), { status: 402 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch

    installFetchPatch(null, pool)

    const res = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer nvapi-key-1" },
    })

    expect(res.status).toBe(200)
    expect(callCount).toBe(2)
    expect(pool.status("nvidia")[0]!.status).toBe("quarantined")
  })

  it("ignores non-matching requests and 400 errors", async () => {
    let callCount = 0
    globalThis.fetch = (async () => {
      callCount++
      return new Response("bad request", { status: 400 })
    }) as unknown as typeof fetch

    installFetchPatch(null, pool)

    const unmatched = await fetch("https://example.com/data", {
      headers: { Authorization: "Bearer unrelated-token" },
    })
    expect(unmatched.status).toBe(400)

    const badReq = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
      headers: { Authorization: "Bearer nvapi-key-1" },
    })
    expect(badReq.status).toBe(400)
    expect(callCount).toBe(2)
    expect(pool.status("nvidia").every((k) => k.status === "active")).toBe(true)
  })
})
