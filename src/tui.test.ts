import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import type { Plugin } from "@opencode/plugin/tui"
import tuiPlugin from "./lib/tui.tsx"
import { FailoverRpc, type SharedState } from "./rpc.ts"
import { writeSharedState } from "./lib/shared.ts"

interface MockTuiHarness {
  context: Plugin.Context
  layers: Array<() => { mode?: string; commands?: readonly any[] }>
  alerts: Array<{ title: string; message: string }>
  toasts: Array<{ title?: string; message: string; variant?: string; duration?: number; sessionID?: string }>
  switchModelCalls: Array<{ sessionID: string; model: { providerID: string; id: string } }>
  dispatchedCommands: string[]
  rpcResetCalls: number
  emitRpcEvent: (name: string, data: Record<string, unknown>, directory?: string) => void
  unsubscribed: string[]
  setRoute: (route: { type: "home" } | { type: "session"; sessionID: string }) => void
  setSelectReturn: (fn: (opts: any) => any) => void
}

function makeMockTuiContext(opts?: {
  directory?: string
  rpcState?: SharedState | Error | null
  providers?: Array<{ id: string; name: string }>
  models?: Array<{ id: string; providerID: string; name: string; type?: string }>
  currentModel?: { providerID: string; modelID: string }
  withRpc?: boolean
}): MockTuiHarness {
  const directory = opts?.directory ?? "/workspace/app"
  const layers: Array<() => { mode?: string; commands?: readonly any[] }> = []
  const alerts: Array<{ title: string; message: string }> = []
  const toasts: Array<{ title?: string; message: string; variant?: string; duration?: number; sessionID?: string }> =
    []
  const switchModelCalls: Array<{ sessionID: string; model: { providerID: string; id: string } }> = []
  const dispatchedCommands: string[] = []
  const eventHandlers = new Map<string, (event: any) => void>()
  const unsubscribed: string[] = []

  let route: { type: "home" } | { type: "session"; sessionID: string } = {
    type: "session",
    sessionID: "sess-1",
  }
  let selectHandler: (options: any) => any = (options) => options.options[0]?.value
  let rpcResetCalls = 0

  const rpcClient = {
    getPoolState: mock(async () => {
      if (opts?.rpcState instanceof Error) throw opts.rpcState
      return opts?.rpcState ?? { version: "1.0.0", updatedAt: Date.now(), providers: [] }
    }),
    resetPool: mock(async () => {
      rpcResetCalls++
      return { reset: ["NVIDIA NIM: 1 key reset"] }
    }),
    events: {
      on: mock((name: string, handler: (event: any) => void) => {
        eventHandlers.set(name, handler)
        return () => {
          unsubscribed.push(name)
          eventHandlers.delete(name)
        }
      }),
    },
  }

  const context = {
    options: {},
    location: { directory },
    app: { version: "2.3.0", channel: "latest" },
    client: {
      ...(opts?.withRpc === false
        ? {}
        : {
            rpc: mock((def: unknown) => {
              expect(def).toBe(FailoverRpc)
              return rpcClient
            }),
          }),
      session: {
        switchModel: mock(async (input: { sessionID: string; model: { providerID: string; id: string } }) => {
          switchModelCalls.push(input)
        }),
      },
    },
    data: {
      location: {
        default: () => ({ directory }),
        provider: {
          sync: mock(async () => {}),
          list: mock(() => opts?.providers ?? []),
          invalidate: () => {},
        },
        model: {
          sync: mock(async () => {}),
          list: mock(() => opts?.models ?? []),
          invalidate: () => {},
        },
      },
    },
    keymap: {
      layer: mock((factory: () => { mode?: string; commands?: readonly any[] }) => {
        layers.push(factory)
      }),
      dispatch: mock((id: string) => {
        dispatchedCommands.push(id)
      }),
    },
    ui: {
      dialog: {
        alert: mock(async (input: { title: string; message: string }) => {
          alerts.push(input)
        }),
        select: mock(async (input: any) => selectHandler(input)),
        clear: () => {},
      },
      toast: {
        show: mock((input: { title?: string; message: string; variant?: string; duration?: number }) => {
          toasts.push(input)
        }),
      },
      router: {
        current: () => route,
      },
      model: {
        current: () => opts?.currentModel,
        variant: {
          list: () => [],
          set: () => false,
        },
      },
    },
  } as unknown as Plugin.Context

  return {
    context,
    layers,
    alerts,
    toasts,
    switchModelCalls,
    dispatchedCommands,
    get rpcResetCalls() {
      return rpcResetCalls
    },
    emitRpcEvent: (name, data, dir = directory) => {
      eventHandlers.get(name)?.({
        type: `rpc.opencode-failover.${name}`,
        location: { directory: dir },
        data,
      })
    },
    unsubscribed,
    setRoute: (next) => {
      route = next
    },
    setSelectReturn: (fn) => {
      selectHandler = fn
    },
  }
}

describe("src/lib/tui.tsx (V2 TUI plugin)", () => {
  let stateDir = ""

  beforeEach(() => {
    stateDir = mkdtempSync(path.join(os.tmpdir(), "opencode-failover-tui-"))
    Bun.env.OPENCODE_FAILOVER_TEST_DIR = stateDir
  })

  afterEach(() => {
    delete Bun.env.OPENCODE_FAILOVER_TEST_DIR
    if (stateDir && existsSync(stateDir)) rmSync(stateDir, { recursive: true, force: true })
  })

  it("registers global /keychain slash command (with /failover alias) and cleans up RPC subscriptions", async () => {
    expect(tuiPlugin.id).toBe("opencode-failover")
    const harness = makeMockTuiContext()
    const cleanup = await tuiPlugin.setup(harness.context)

    expect(harness.layers.length).toBe(1)
    const layer = harness.layers[0]!()
    expect(layer.mode).toBe("global")
    expect(layer.commands?.length).toBe(1)
    expect(layer.commands?.[0]).toMatchObject({
      id: "keychain.open",
      palette: true,
      slash: {
        name: "keychain",
        aliases: ["failover", "opencode-failover"],
      },
    })

    // Live RPC notice event triggers TUI toast for matching workspace only
    harness.emitRpcEvent("notice", {
      level: "warning",
      providerID: "nvidia",
      message: "[nvidia] key nvap...111 quarantined.",
    })
    harness.emitRpcEvent(
      "notice",
      {
        level: "error",
        providerID: "nvidia",
        message: "ignored other workspace",
      },
      "/other/workspace",
    )
    expect(harness.toasts.length).toBe(1)
    expect(harness.toasts[0]).toMatchObject({
      variant: "warning",
      message: "[nvidia] key nvap...111 quarantined.",
    })

    expect(typeof cleanup).toBe("function")
    await cleanup!()
    expect(harness.unsubscribed.sort()).toEqual(["notice", "stateChanged"])
  })

  it("reads pool state via RPC, lists V2 chat models, supports footer actions, and switches model via client.session.switchModel", async () => {
    const rpcState: SharedState = {
      version: "1.0.0",
      updatedAt: Date.now(),
      providers: [
        {
          id: "nvidia",
          name: "NVIDIA NIM",
          keys: [
            {
              key: "nvap...111",
              status: "active",
              weight: 1,
              quarantinedUntil: 0,
              consecutiveErrors: 0,
              lastErrorAt: 0,
              lastErrorMessage: "",
              retryAfterMs: null,
            },
            {
              key: "nvap...222",
              status: "quarantined",
              weight: 1,
              quarantinedUntil: Date.now() + 30_000,
              consecutiveErrors: 1,
              lastErrorAt: Date.now(),
              lastErrorMessage: "HTTP 429",
              retryAfterMs: 30_000,
            },
          ],
        },
      ],
    }

    const harness = makeMockTuiContext({
      rpcState,
      providers: [{ id: "nvidia", name: "NVIDIA NIM" }],
      models: [
        { id: "llama-3.1-70b", providerID: "nvidia", name: "Llama 3.1 70B" },
        { id: "embed-v1", providerID: "nvidia", name: "Embed v1", type: "embedding" },
        { id: "gpt-5", providerID: "openai", name: "GPT-5" },
      ],
      currentModel: { providerID: "nvidia", modelID: "llama-3.1-70b" },
    })

    let capturedSelectOptions: any = null
    harness.setSelectReturn((selectOpts) => {
      capturedSelectOptions = selectOpts
      return selectOpts.options[0]?.value
    })

    await tuiPlugin.setup(harness.context)
    const openDashboard = harness.layers[0]!().commands![0].run
    await openDashboard()

    // Only chat models from configured keychain providers are offered
    expect(capturedSelectOptions.options.length).toBe(1)
    expect(capturedSelectOptions.options[0]).toMatchObject({
      title: "Llama 3.1 70B",
      category: "NVIDIA NIM  —  1 active · 1 quarantined",
    })
    expect(capturedSelectOptions.current).toEqual(capturedSelectOptions.options[0].value)

    // Footer actions include Key details and Reset keys
    expect(capturedSelectOptions.actions.map((a: any) => a.title)).toEqual(["Key details", "Reset keys"])
    capturedSelectOptions.actions[1].onTrigger()
    await new Promise((r) => setTimeout(r, 10))
    expect(harness.rpcResetCalls).toBe(1)

    // Switched model cleanly via client.session.switchModel (no stdin keystroke injection)
    expect(harness.switchModelCalls).toEqual([
      {
        sessionID: "sess-1",
        model: { providerID: "nvidia", id: "llama-3.1-70b" },
      },
    ])
  })

  it("falls back to failover-state.json when RPC fails and handles home route gracefully", async () => {
    writeSharedState([
      {
        id: "openrouter",
        name: "OpenRouter",
        keys: [
          {
            key: "sk-o...abc",
            status: "active",
            weight: 1,
            quarantinedUntil: 0,
            consecutiveErrors: 0,
            lastErrorAt: 0,
            lastErrorMessage: "",
            retryAfterMs: null,
          },
        ],
      },
    ])

    const harness = makeMockTuiContext({
      rpcState: new Error("rpc unavailable"),
      providers: [{ id: "openrouter", name: "OpenRouter" }],
      models: [{ id: "claude-sonnet", providerID: "openrouter", name: "Claude Sonnet" }],
    })
    harness.setRoute({ type: "home" })

    await tuiPlugin.setup(harness.context)
    const openDashboard = harness.layers[0]!().commands![0].run
    await openDashboard()

    expect(harness.switchModelCalls.length).toBe(0)
    expect(harness.dispatchedCommands).toEqual(["model.list"])
    expect(harness.toasts.some((t) => t.message.includes("Open a session"))).toBe(true)
  })

  it("shows empty-state alert when no providers are configured", async () => {
    const harness = makeMockTuiContext({
      rpcState: { version: "1.0.0", updatedAt: Date.now(), providers: [] },
    })

    await tuiPlugin.setup(harness.context)
    const openDashboard = harness.layers[0]!().commands![0].run
    await openDashboard()

    expect(harness.alerts.length).toBe(1)
    expect(harness.alerts[0]!.message).toContain("No providers configured")
  })
})
