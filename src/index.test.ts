import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test"
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import type { Plugin } from "@opencode/plugin"
import serverPlugin from "./index.ts"
import { FailoverRpc, type SharedState, type ResetPoolOutput } from "./rpc.ts"
import { KEYCHAIN_JSON_KEY } from "./lib/config.ts"

interface RegisteredTool {
  name: string
  description: string
  input: Record<string, unknown>
  execute: (input: unknown, context?: unknown) => Promise<{ content?: unknown; output?: unknown }>
}

interface RegisteredCommand {
  name: string
  description?: string
  execute: (input: { sessionID: string; prompt: { text: string }; delivery: "steer" | "queue" }) => Promise<void>
}

interface MockV2ServerContext {
  ctx: Plugin.Context
  tools: Map<string, RegisteredTool>
  commands: Map<string, RegisteredCommand>
  sessionHooks: Map<string, (event: any) => Promise<void> | void>
  rpcHandlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>>
  emittedRpcEvents: Array<{ name: string; data: Record<string, unknown> }>
  syntheticCalls: Array<{ sessionID: string; text: string; description?: string; resume?: boolean }>
  connectKeyCalls: Array<Record<string, unknown>>
  disposed: string[]
}

function makeMockServerContext(
  directory: string,
  options: Record<string, unknown> = {},
): MockV2ServerContext {
  const tools = new Map<string, RegisteredTool>()
  const commands = new Map<string, RegisteredCommand>()
  const sessionHooks = new Map<string, (event: any) => Promise<void> | void>()
  const rpcHandlers: Record<string, (input: unknown, context: unknown) => Promise<unknown>> = {}
  const emittedRpcEvents: Array<{ name: string; data: Record<string, unknown> }> = []
  const syntheticCalls: Array<{ sessionID: string; text: string; description?: string; resume?: boolean }> = []
  const connectKeyCalls: Array<Record<string, unknown>> = []
  const disposed: string[] = []
  const activeConnections = new Map<string, { id: string; key: string }>()

  const ctx = {
    app: { version: "2.6.4", channel: "latest" },
    location: {
      directory,
      project: { id: "proj-1", directory, canonical: directory },
    },
    options,
    integration: {
      connection: {
        active: mock(async (integrationID: string) => activeConnections.get(integrationID)),
        resolve: mock(async (conn: { id: string; key: string }) =>
          conn?.key ? { type: "key", key: conn.key } : undefined,
        ),
        status: mock(async () => {}),
      },
      connect: {
        key: mock(async (input: { integrationID: string; key: string; answer?: Record<string, unknown> }) => {
          connectKeyCalls.push(input)
          activeConnections.set(input.integrationID, { id: `conn-${input.integrationID}`, key: input.key })
        }),
        external: mock(async () => {}),
      },
    },
    rpc: {
      register: mock(async (def: unknown, handlers: Record<string, any>) => {
        expect(def).toBe(FailoverRpc)
        Object.assign(rpcHandlers, handlers)
        return {
          events: {
            emit: mock(async (name: string, data: Record<string, unknown>) => {
              emittedRpcEvents.push({ name, data })
            }),
          },
          dispose: async () => {
            disposed.push("rpc")
          },
        }
      }),
    },
    session: {
      hook: mock(async (name: string, cb: (event: any) => Promise<void> | void) => {
        sessionHooks.set(name, cb)
        return {
          dispose: async () => {
            disposed.push(`session.hook:${name}`)
            sessionHooks.delete(name)
          },
        }
      }),
      synthetic: mock(async (input: { sessionID: string; text: string; description?: string; resume?: boolean }) => {
        syntheticCalls.push(input)
        return { id: "syn-1" }
      }),
    },
    tool: {
      transform: mock(async (cb: (editor: { add: (tool: RegisteredTool) => void }) => void) => {
        cb({
          add: (tool) => {
            tools.set(tool.name, tool)
          },
        })
        return {
          dispose: async () => {
            disposed.push("tool.transform")
          },
        }
      }),
    },
    command: {
      transform: mock(async (cb: (editor: { add: (cmd: RegisteredCommand) => void }) => void) => {
        cb({
          add: (cmd) => {
            commands.set(cmd.name, cmd)
          },
        })
        return {
          dispose: async () => {
            disposed.push("command.transform")
          },
        }
      }),
    },
  } as unknown as Plugin.Context

  return {
    ctx,
    tools,
    commands,
    sessionHooks,
    rpcHandlers,
    emittedRpcEvents,
    syntheticCalls,
    connectKeyCalls,
    disposed,
  }
}

function clearFailoverEnv(): void {
  for (const key of Object.keys(Bun.env)) {
    if (
      key.endsWith("_API_KEYS") ||
      key === "OPENCODE_FAILOVER_PROVIDERS" ||
      key === KEYCHAIN_JSON_KEY ||
      key === "OPENCODE_FAILOVER_ENV_FILE"
    ) {
      delete Bun.env[key]
    }
  }
}

describe("src/index.ts (V2 server plugin)", () => {
  let tempDir = ""
  let stateDir = ""
  let prevConfigDir: string | undefined
  let cleanupFn: (() => Promise<void> | void) | void

  beforeEach(() => {
    clearFailoverEnv()
    tempDir = mkdtempSync(path.join(os.tmpdir(), "opencode-failover-server-"))
    stateDir = mkdtempSync(path.join(os.tmpdir(), "opencode-failover-state-"))
    prevConfigDir = Bun.env.OPENCODE_CONFIG_DIR
    Bun.env.OPENCODE_CONFIG_DIR = stateDir
    Bun.env.OPENCODE_FAILOVER_TEST_DIR = stateDir
    cleanupFn = undefined
  })

  afterEach(async () => {
    if (typeof cleanupFn === "function") {
      await cleanupFn()
      cleanupFn = undefined
    }
    clearFailoverEnv()
    delete Bun.env.OPENCODE_FAILOVER_TEST_DIR
    if (prevConfigDir === undefined) delete Bun.env.OPENCODE_CONFIG_DIR
    else Bun.env.OPENCODE_CONFIG_DIR = prevConfigDir
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true })
    if (stateDir && existsSync(stateDir)) rmSync(stateDir, { recursive: true, force: true })
  })

  it("exports a V2 Plugin.define object with id 'opencode-failover' and registers hooks, tools, commands, RPC without mutating tui.json", async () => {
    expect(serverPlugin.id).toBe("opencode-failover")
    expect(typeof serverPlugin.setup).toBe("function")

    Bun.env["NVIDIA_API_KEYS"] = "nvapi-11111111,nvapi-22222222"
    const mockCtx = makeMockServerContext(tempDir)
    cleanupFn = await serverPlugin.setup(mockCtx.ctx)

    // Session hooks registered
    expect(mockCtx.sessionHooks.has("http.request")).toBe(true)
    expect(mockCtx.sessionHooks.has("http.response")).toBe(true)
    expect(mockCtx.sessionHooks.has("retry")).toBe(true)

    // All 4 tools registered with JSON Schema inputs
    expect([...mockCtx.tools.keys()].sort()).toEqual([
      "keychain-remove",
      "keychain-reset",
      "keychain-setup",
      "keychain-status",
    ])
    for (const tool of mockCtx.tools.values()) {
      expect(tool.input.type).toBe("object")
    }

    // Non-colliding server commands registered (NOT /keychain or /failover)
    expect(mockCtx.commands.has("keychain-status")).toBe(true)
    expect(mockCtx.commands.has("keychain-reset")).toBe(true)
    expect(mockCtx.commands.has("keychain")).toBe(false)
    expect(mockCtx.commands.has("failover")).toBe(false)

    // Native integration bootstrapped once for nvidia
    expect(mockCtx.connectKeyCalls.length).toBe(1)
    expect(mockCtx.connectKeyCalls[0]).toMatchObject({
      integrationID: "nvidia",
      key: "nvapi-11111111",
    })

    // No tui.json auto-registration mutation
    expect(existsSync(path.join(stateDir, "tui.json"))).toBe(false)

    // Cleanup disposes session hooks and RPC cleanly
    expect(typeof cleanupFn).toBe("function")
    await cleanupFn!()
    cleanupFn = undefined
    expect(mockCtx.disposed).toContain("rpc")
    expect(mockCtx.disposed).toContain("session.hook:http.request")
  })

  it("returns { content } without 'output' property from all tools and syncs live KeyPool across setup, status, reset, and remove", async () => {
    const mockCtx = makeMockServerContext(tempDir)
    cleanupFn = await serverPlugin.setup(mockCtx.ctx)

    const statusTool = mockCtx.tools.get("keychain-status")!
    const setupTool = mockCtx.tools.get("keychain-setup")!
    const removeTool = mockCtx.tools.get("keychain-remove")!
    const resetTool = mockCtx.tools.get("keychain-reset")!

    // Initially empty
    const emptyStatus = await statusTool.execute({})
    expect("output" in emptyStatus).toBe(false)
    expect(typeof emptyStatus.content).toBe("string")
    expect(String(emptyStatus.content)).toContain("No providers configured")

    // Setup adds keys and immediately updates live KeyPool + .env + integration
    const setupRes = await setupTool.execute({
      provider: "nim",
      keys: "nvapi-aaaa1111, nvapi-bbbb2222",
    })
    expect("output" in setupRes).toBe(false)
    expect(String(setupRes.content)).toContain("Successfully saved 2 key(s) for nvidia")
    expect(existsSync(path.join(tempDir, ".env"))).toBe(true)
    expect(readFileSync(path.join(tempDir, ".env"), "utf-8")).toContain("NVIDIA_API_KEYS=nvapi-aaaa1111,nvapi-bbbb2222")

    // Live status reflects newly added keys immediately (no restart)
    const liveStatus = await statusTool.execute({})
    expect(String(liveStatus.content)).toContain("NVIDIA NIM (2 keys)")
    expect(String(liveStatus.content)).toContain("2 active, 0 quarantined, 0 disabled")

    // Cloudflare requires account_id and passes answer: { account_id }
    const cfMissing = await setupTool.execute({ provider: "cf", keys: "cf-key-1111" })
    expect(String(cfMissing.content)).toContain("requires account_id")

    const cfOk = await setupTool.execute({
      provider: "cf",
      keys: "cf-key-1111",
      account_id: "acct-777",
    })
    expect(String(cfOk.content)).toContain("cloudflare-workers-ai")
    expect(mockCtx.connectKeyCalls.at(-1)).toMatchObject({
      integrationID: "cloudflare-workers-ai",
      key: "cf-key-1111",
      answer: { account_id: "acct-777" },
    })

    // Simulate 429 quarantine via session hook, then reset via tool
    const req = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
    await mockCtx.sessionHooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req,
    })
    await mockCtx.sessionHooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req,
      response: new Response("rate limit", { status: 429, headers: { "retry-after": "60" } }),
    })

    const resetRes = await resetTool.execute({})
    expect("output" in resetRes).toBe(false)
    expect(String(resetRes.content)).toContain("NVIDIA NIM: 1 key reset")

    // Partial remove updates live pool
    const removeOne = await removeTool.execute({ provider: "nvidia", key: "nvapi-aaaa1111" })
    expect("output" in removeOne).toBe(false)
    expect(String(removeOne.content)).toContain("Removed 1 key(s)")
    expect(String((await statusTool.execute({})).content)).toContain("NVIDIA NIM (1 key)")

    // Full remove unregisters provider from live pool
    const removeAll = await removeTool.execute({ provider: "nvidia" })
    expect("output" in removeAll).toBe(false)
    expect(String(removeAll.content)).toContain("Removed all keys")
    expect(String((await statusTool.execute({})).content)).not.toContain("NVIDIA NIM")
  })

  it("handles server commands via ctx.session.synthetic with resume: false (no LLM turn)", async () => {
    Bun.env["NVIDIA_API_KEYS"] = "nvapi-11111111,nvapi-22222222"
    const mockCtx = makeMockServerContext(tempDir)
    cleanupFn = await serverPlugin.setup(mockCtx.ctx)

    await mockCtx.commands.get("keychain-status")!.execute({
      sessionID: "sess-42",
      prompt: { text: "" },
      delivery: "steer",
    })
    expect(mockCtx.syntheticCalls.length).toBe(1)
    expect(mockCtx.syntheticCalls[0]).toMatchObject({
      sessionID: "sess-42",
      resume: false,
    })
    expect(mockCtx.syntheticCalls[0]!.text).toContain("NVIDIA NIM (2 keys)")

    await mockCtx.commands.get("keychain-reset")!.execute({
      sessionID: "sess-42",
      prompt: { text: "nvidia" },
      delivery: "steer",
    })
    expect(mockCtx.syntheticCalls.length).toBe(2)
    expect(mockCtx.syntheticCalls[1]!.resume).toBe(false)
    expect(mockCtx.syntheticCalls[1]!.text).toContain("NVIDIA NIM")
  })

  it("serves getPoolState and resetPool via RPC and emits notice/stateChanged events", async () => {
    Bun.env["NVIDIA_API_KEYS"] = "nvapi-11111111,nvapi-22222222"
    const mockCtx = makeMockServerContext(tempDir)
    cleanupFn = await serverPlugin.setup(mockCtx.ctx)

    const state = (await mockCtx.rpcHandlers.getPoolState!({}, {})) as SharedState
    expect(state.providers.length).toBe(1)
    expect(state.providers[0]!.id).toBe("nvidia")
    expect(state.providers[0]!.keys[0]!.key).toBe("nvap...111") // masked

    // Trigger 401 on key-1 to verify notice + stateChanged RPC events + native credential failover
    const req = new Request("https://integrate.api.nvidia.com/v1/chat/completions", { method: "POST" })
    await mockCtx.sessionHooks.get("http.request")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req,
    })
    await mockCtx.sessionHooks.get("http.response")!({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "nvidia", id: "llama" },
      request: req,
      response: new Response("Unauthorized", { status: 401 }),
    })

    expect(mockCtx.emittedRpcEvents.some((e) => e.name === "notice")).toBe(true)
    expect(mockCtx.emittedRpcEvents.some((e) => e.name === "stateChanged")).toBe(true)
    // Native credential rotated from disabled key-1 to active key-2
    expect(mockCtx.connectKeyCalls.at(-1)).toMatchObject({
      integrationID: "nvidia",
      key: "nvapi-22222222",
    })

    const resetOut = (await mockCtx.rpcHandlers.resetPool!({ providerID: "nvidia" }, {})) as ResetPoolOutput
    expect(resetOut.reset).toEqual(["NVIDIA NIM: 1 key reset"])
  })
})
