import { describe, it, expect, beforeAll, afterAll } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import { KeyPool } from "./lib/state.ts"

let testDir = ""

describe("KeyPool", () => {
  beforeAll(() => {
    testDir = mkdtempSync(path.join(os.tmpdir(), "opencode-failover-state-"))
    Bun.env.OPENCODE_FAILOVER_TEST_DIR = testDir
  })

  afterAll(() => {
    delete Bun.env.OPENCODE_FAILOVER_TEST_DIR
    if (testDir && existsSync(testDir)) rmSync(testDir, { recursive: true, force: true })
  })

  it("rotates keys round-robin by weight starting with the first key", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
      weight: { "key-a": 2, "key-b": 1 },
    })

    const picks: string[] = []
    for (let i = 0; i < 6; i++) picks.push(pool.pick("test"))

    expect(picks[0]).toBe("key-a")
    const aCount = picks.filter((k) => k === "key-a").length
    const bCount = picks.filter((k) => k === "key-b").length
    expect(aCount).toBe(4)
    expect(bCount).toBe(2)
  })

  it("quarantines rate-limited key and picks the immediate next key without skipping", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b", "key-c"],
      header: "Authorization",
      scheme: "Bearer",
    })

    const first = pool.pick("test")
    expect(first).toBe("key-a")
    pool.quarantine("test", first, null, "429 rate limit")
    const second = pool.pick("test")
    expect(second).toBe("key-b")
    const third = pool.pick("test")
    expect(third).toBe("key-c")
  })

  it("disables permanently", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })

    pool.disable("test", "key-a", "401 unauthorized")
    const picked = pool.pick("test")
    expect(picked).toBe("key-b")

    for (let i = 0; i < 5; i++) {
      expect(pool.pick("test")).toBe("key-b")
    }
  })

  it("returns last quarantined key when all keys are quarantined", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })

    pool.quarantine("test", "key-a", null, "400 rate limit")
    pool.quarantine("test", "key-b", null, "400 rate limit")
    const picked = pool.pick("test")
    expect(picked).toBeDefined()
    expect(["key-a", "key-b"]).toContain(picked)
  })

  it("does not reactivate disabled keys when all keys are disabled", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })

    pool.disable("test", "key-a", "401")
    pool.disable("test", "key-b", "403")

    expect(() => pool.pick("test")).toThrow('No active keys available for provider "test"')
    expect(pool.status("test").map((k) => k.status)).toEqual(["disabled", "disabled"])
  })

  it("uses quarantined keys before disabled keys when no active keys remain", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b", "key-c"],
      header: "Authorization",
      scheme: "Bearer",
    })

    pool.disable("test", "key-a", "401")
    pool.quarantine("test", "key-b", null, "429")
    pool.quarantine("test", "key-c", null, "429")

    expect(["key-b", "key-c"]).toContain(pool.pick("test"))
    expect(pool.status("test").find((k) => k.key === "key-a")!.status).toBe("disabled")
  })

  it("unquarantees keys after retryAfterMs expires", async () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })

    pool.quarantine("test", "key-a", 500, "429")
    pool.quarantine("test", "key-b", 500, "429")

    await new Promise((r) => setTimeout(r, 600))

    pool.pick("test")
    expect(pool.status("test").filter((k) => k.status === "active").length).toBeGreaterThanOrEqual(1)
  })

  it("uses retryAfterMs as the quarantine duration", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })

    const before = Date.now()
    pool.quarantine("test", "key-a", 2_500, "429 retry-after")
    const until = pool.status("test").find((k) => k.key === "key-a")!.quarantinedUntil

    expect(until - before).toBeGreaterThanOrEqual(2_500)
    expect(until - before).toBeLessThan(5_000)
  })

  it("exponential backoff on repeat quarantine", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })

    pool.quarantine("test", "key-a", null, "429")
    const q1 = pool.status("test").find((k) => k.key === "key-a")!.quarantinedUntil
    pool.quarantine("test", "key-a", null, "429")
    const q2 = pool.status("test").find((k) => k.key === "key-a")!.quarantinedUntil
    expect(q2 - q1).toBeGreaterThan(59_990)
  })

  it("allocates no index drift from disabling", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b", "key-c"],
      header: "Authorization",
      scheme: "Bearer",
    })

    pool.disable("test", "key-b", "401")

    const picks = new Set<string>()
    for (let i = 0; i < 10; i++) picks.add(pool.pick("test"))
    expect(picks.has("key-b")).toBe(false)
  })

  it("resets consecutiveErrors on recordSuccess", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })

    pool.quarantine("test", "key-a", 10, "429")
    pool.recordSuccess("test", "key-a")

    const state = pool.status("test").find((k) => k.key === "key-a")!
    expect(state.status).toBe("active")
    expect(state.consecutiveErrors).toBe(0)
    expect(state.lastErrorMessage).toBe("")
  })

  it("tracks hasProvider, hasAvailableKey, getEarliestQuarantineExpiry, and unregister", () => {
    const pool = new KeyPool()
    expect(pool.hasProvider("test")).toBe(false)
    expect(pool.hasAvailableKey("test")).toBe(false)

    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })
    expect(pool.hasProvider("test")).toBe(true)
    expect(pool.hasAvailableKey("test")).toBe(true)
    expect(pool.getEarliestQuarantineExpiry("test")).toBeNull()

    pool.quarantine("test", "key-a", 10_000, "429")
    expect(pool.hasAvailableKey("test")).toBe(true)

    pool.quarantine("test", "key-b", 3_000, "429")
    expect(pool.hasAvailableKey("test")).toBe(false)
    const earliest = pool.getEarliestQuarantineExpiry("test")
    expect(earliest).not.toBeNull()
    expect(earliest! - Date.now()).toBeLessThanOrEqual(3_500)

    expect(pool.unregister("test")).toBe(true)
    expect(pool.hasProvider("test")).toBe(false)
    expect(pool.unregister("test")).toBe(false)
  })

  it("preserves existing key state when re-registering additional keys", () => {
    const pool = new KeyPool()
    pool.register("test", {
      keys: ["key-a", "key-b"],
      header: "Authorization",
      scheme: "Bearer",
    })
    pool.disable("test", "key-a", "401")

    pool.register("test", {
      keys: ["key-a", "key-b", "key-c"],
      header: "Authorization",
      scheme: "Bearer",
      weight: { "key-c": 3 },
    })

    const statuses = pool.status("test")
    expect(statuses.find((k) => k.key === "key-a")!.status).toBe("disabled")
    expect(statuses.find((k) => k.key === "key-b")!.status).toBe("active")
    expect(statuses.find((k) => k.key === "key-c")!.weight).toBe(3)
  })
})
