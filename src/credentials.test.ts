import { describe, it, expect, mock } from "bun:test"
import {
  importActiveCredential,
  ensureProviderConnected,
  isKeyActiveNativeCredential,
  type IntegrationClient,
} from "./lib/credentials.ts"

function makeIntegrationMock(overrides?: {
  active?: (id: string) => Promise<any>
  resolve?: (conn: any) => Promise<any>
  connectKey?: (input: any) => Promise<void>
}): {
  ctx: IntegrationClient
  activeMock: ReturnType<typeof mock>
  resolveMock: ReturnType<typeof mock>
  connectKeyMock: ReturnType<typeof mock>
} {
  const activeMock = mock(overrides?.active ?? (async () => undefined))
  const resolveMock = mock(overrides?.resolve ?? (async () => undefined))
  const connectKeyMock = mock(overrides?.connectKey ?? (async () => {}))

  const ctx = {
    integration: {
      connection: {
        active: activeMock,
        resolve: resolveMock,
        status: async () => {},
      },
      connect: {
        key: connectKeyMock,
        external: async () => {},
      },
    },
  } as unknown as IntegrationClient

  return { ctx, activeMock, resolveMock, connectKeyMock }
}

describe("credentials.ts (V2 ctx.integration)", () => {
  it("imports active API key credential and normalizes accountId metadata", async () => {
    const { ctx } = makeIntegrationMock({
      active: async () => ({ id: "conn-1", integrationID: "cloudflare-workers-ai" }),
      resolve: async () => ({
        type: "key",
        key: "cf-secret-key",
        metadata: { accountId: "acc-123", ignoredNumber: 42 },
      }),
    })

    const resolved = await importActiveCredential(ctx, "cloudflare-workers-ai")
    expect(resolved).toEqual({
      key: "cf-secret-key",
      metadata: { accountId: "acc-123", account_id: "acc-123" },
    })
  })

  it("returns null for OAuth or missing credentials", async () => {
    const oauthMock = makeIntegrationMock({
      active: async () => ({ id: "conn-oauth" }),
      resolve: async () => ({
        type: "oauth",
        methodID: "oauth",
        refresh: "r",
        access: "a",
        expires: Date.now() + 60_000,
      }),
    })
    expect(await importActiveCredential(oauthMock.ctx, "github")).toBeNull()

    const emptyMock = makeIntegrationMock({ active: async () => undefined })
    expect(await importActiveCredential(emptyMock.ctx, "nvidia")).toBeNull()
  })

  it("connects an unconnected provider with answer metadata and label", async () => {
    const { ctx, connectKeyMock } = makeIntegrationMock({
      active: async () => undefined,
    })

    const connected = await ensureProviderConnected(ctx, "cloudflare-workers-ai", "cf-key-1", {
      answer: { account_id: "acc-999" },
    })

    expect(connected).toBe(true)
    expect(connectKeyMock).toHaveBeenCalledTimes(1)
    expect(connectKeyMock.mock.calls[0]?.[0]).toEqual({
      integrationID: "cloudflare-workers-ai",
      key: "cf-key-1",
      answer: { account_id: "acc-999" },
      label: "opencode-failover",
    })
  })

  it("skips connecting when provider already has an active connection unless force is true", async () => {
    const { ctx, connectKeyMock } = makeIntegrationMock({
      active: async () => ({ id: "existing-conn" }),
    })

    expect(await ensureProviderConnected(ctx, "nvidia", "nvapi-1")).toBe(false)
    expect(connectKeyMock).toHaveBeenCalledTimes(0)

    expect(await ensureProviderConnected(ctx, "nvidia", "nvapi-2", { force: true })).toBe(true)
    expect(connectKeyMock).toHaveBeenCalledTimes(1)
    expect(connectKeyMock.mock.calls[0]?.[0]).toEqual({
      integrationID: "nvidia",
      key: "nvapi-2",
      label: "opencode-failover",
    })
  })

  it("checks whether a key matches the active native credential", async () => {
    const { ctx } = makeIntegrationMock({
      active: async () => ({ id: "conn-1" }),
      resolve: async () => ({ type: "key", key: "nvapi-active" }),
    })

    expect(await isKeyActiveNativeCredential(ctx, "nvidia", "nvapi-active")).toBe(true)
    expect(await isKeyActiveNativeCredential(ctx, "nvidia", "nvapi-other")).toBe(false)
  })

  it("degrades gracefully when integration API throws", async () => {
    const { ctx } = makeIntegrationMock({
      active: async () => {
        throw new Error("integration unavailable")
      },
      connectKey: async () => {
        throw new Error("connect failed")
      },
    })

    expect(await importActiveCredential(ctx, "nvidia")).toBeNull()
    expect(await ensureProviderConnected(ctx, "nvidia", "nvapi-1", { force: true })).toBe(false)
  })
})
