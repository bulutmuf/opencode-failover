import { Plugin } from "@opencode/plugin/tui"
import {
  FailoverRpc,
  type FailoverNoticeEvent,
  type ResetPoolOutput,
  type SharedProviderState,
  type SharedState,
} from "../rpc.ts"
import { displayName } from "./providers.ts"
import { readSharedState } from "./shared.ts"

interface ModelChoice {
  providerID: string
  modelID: string
  label: string
  providerName: string
}

function isSharedState(value: unknown): value is SharedState {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<SharedState>
  return typeof candidate.version === "string" && Array.isArray(candidate.providers)
}

function formatProviderSummary(provider: SharedProviderState): string {
  const active = provider.keys.filter((k) => k.status === "active").length
  const quarantined = provider.keys.filter((k) => k.status === "quarantined").length
  const disabled = provider.keys.filter((k) => k.status === "disabled").length
  const parts = [`${active} active`]
  if (quarantined > 0) parts.push(`${quarantined} quarantined`)
  if (disabled > 0) parts.push(`${disabled} disabled`)
  return parts.join(" · ")
}

export function formatDetailedStatus(providers: readonly SharedProviderState[]): string {
  if (providers.length === 0) {
    return "No providers configured."
  }
  const lines: string[] = []
  for (const p of providers) {
    const title = p.name || displayName(p.id)
    lines.push(`${title} (${formatProviderSummary(p)})`)
    for (const k of p.keys) {
      const weight = k.weight > 1 ? ` [${k.weight}x]` : ""
      if (k.status === "active") {
        lines.push(`  [active]   ${k.key}${weight}`)
      } else if (k.status === "quarantined") {
        const remainingSec = Math.max(1, Math.ceil((k.quarantinedUntil - Date.now()) / 1000))
        lines.push(`  [quar]     ${k.key}${weight} (${remainingSec}s remaining)`)
      } else {
        lines.push(`  [disabled] ${k.key}${weight} — ${k.lastErrorMessage || "auth failed"}`)
      }
    }
    lines.push("")
  }
  return lines.join("\n").trim()
}

export default Plugin.define({
  id: "opencode-failover",
  setup(context) {
    const rpc = typeof context.client?.rpc === "function" ? context.client.rpc(FailoverRpc) : null
    let cachedState: SharedState | null = null

    function matchesCurrentLocation(eventLocation?: { readonly directory?: string }): boolean {
      const currentDir = context.location?.directory
      if (!currentDir || !eventLocation?.directory) return true
      return eventLocation.directory === currentDir
    }

    const unsubNotice = rpc
      ? rpc.events.on("notice", (event) => {
          if (!matchesCurrentLocation(event.location)) return
          const data = event.data as Partial<FailoverNoticeEvent>
          if (typeof data.message !== "string" || data.message.length === 0) return
          const variant =
            data.level === "error" || data.level === "warning" || data.level === "info" ? data.level : "info"
          context.ui.toast.show({
            title: "Keychain Failover",
            message: data.message,
            variant,
            duration: variant === "error" ? 7000 : 5000,
            ...(typeof data.sessionID === "string" ? { sessionID: data.sessionID } : {}),
          })
        })
      : null

    const unsubState = rpc
      ? rpc.events.on("stateChanged", (event) => {
          if (!matchesCurrentLocation(event.location)) return
          if (isSharedState(event.data)) {
            cachedState = event.data
          }
        })
      : null

    async function loadPoolState(): Promise<SharedState | null> {
      if (rpc) {
        try {
          const remote = await rpc.getPoolState({})
          if (isSharedState(remote)) {
            cachedState = remote
            return remote
          }
        } catch {
          // fall back to local shared state file
        }
      }
      return readSharedState() ?? cachedState
    }

    async function showKeyDetails(): Promise<void> {
      const state = await loadPoolState()
      await context.ui.dialog.alert({
        title: "Keychain — Key Details",
        message: formatDetailedStatus(state?.providers ?? []),
      })
    }

    async function triggerReset(): Promise<void> {
      if (!rpc) {
        context.ui.toast.show({
          title: "Keychain",
          message: "Server RPC unavailable. Use /keychain-reset or ask the assistant to reset keys.",
          variant: "warning",
          duration: 5000,
        })
        return
      }
      try {
        const result = (await rpc.resetPool({})) as Partial<ResetPoolOutput>
        const reset = Array.isArray(result.reset) ? result.reset : []
        context.ui.toast.show({
          title: "Keychain",
          message: reset.length > 0 ? `Reset: ${reset.join(", ")}` : "All keys are already active.",
          variant: "success",
          duration: 4000,
        })
      } catch (err) {
        context.ui.toast.show({
          title: "Keychain",
          message: `Failed to reset keys: ${err instanceof Error ? err.message : String(err)}`,
          variant: "error",
          duration: 5000,
        })
      }
    }

    async function openDashboard(): Promise<void> {
      const poolState = await loadPoolState()
      const keychainProviders = poolState?.providers ?? []
      if (keychainProviders.length === 0) {
        await context.ui.dialog.alert({
          title: "Keychain",
          message:
            "No providers configured.\n\nAdd keys in chat: 'Add these API keys for nvidia: nvapi-xxx, nvapi-yyy'",
        })
        return
      }

      const byProviderID = new Map<string, SharedProviderState>(
        keychainProviders.map((p) => [p.id.toLowerCase(), p]),
      )

      const location = context.location ?? context.data.location.default()
      await Promise.all([
        context.data.location.provider.sync(location).catch(() => {}),
        context.data.location.model.sync(location).catch(() => {}),
      ])

      const providers = context.data.location.provider.list(location) ?? []
      const models = context.data.location.model.list(location) ?? []

      const providerNames = new Map<string, string>()
      for (const p of providers) {
        providerNames.set(String(p.id).toLowerCase(), p.name || displayName(String(p.id)))
      }

      const options: Array<{
        title: string
        value: ModelChoice
        description: string
        category: string
      }> = []

      for (const model of models) {
        if (model.type && model.type !== "chat") continue
        const providerID = String(model.providerID)
        const kp = byProviderID.get(providerID.toLowerCase())
        if (!kp) continue
        const providerName = providerNames.get(providerID.toLowerCase()) ?? kp.name ?? displayName(providerID)
        const category = `${providerName}  —  ${formatProviderSummary(kp)}`
        const label = model.name || model.id
        options.push({
          title: label,
          value: {
            providerID,
            modelID: model.id,
            label,
            providerName,
          },
          description: providerName,
          category,
        })
      }

      if (options.length === 0) {
        await context.ui.dialog.alert({
          title: "Keychain",
          message: `Providers have keys configured, but no models are currently available.\n\n${formatDetailedStatus(keychainProviders)}`,
        })
        return
      }

      const activeModel = context.ui.model.current()
      const currentChoice = activeModel
        ? options.find(
            (opt) =>
              opt.value.providerID.toLowerCase() === activeModel.providerID.toLowerCase() &&
              opt.value.modelID === activeModel.modelID,
          )?.value
        : undefined

      const selected = await context.ui.dialog.select<ModelChoice>({
        title: "Keychain — Select Model",
        placeholder: "Search models...",
        options,
        ...(currentChoice ? { current: currentChoice } : {}),
        actions: [
          {
            bind: "ctrl+i",
            title: "Key details",
            selection: "none",
            onTrigger: () => {
              void showKeyDetails()
            },
          },
          {
            bind: "ctrl+r",
            title: "Reset keys",
            selection: "none",
            onTrigger: () => {
              void triggerReset()
            },
          },
        ],
      })

      if (!selected) return

      const route = context.ui.router.current()
      if (route.type === "session") {
        try {
          await context.client.session.switchModel({
            sessionID: route.sessionID,
            model: { providerID: selected.providerID, id: selected.modelID },
          })
          context.ui.toast.show({
            title: "Keychain",
            message: `Switched model to ${selected.providerName} / ${selected.label}`,
            variant: "success",
            duration: 3000,
          })
        } catch (err) {
          context.ui.toast.show({
            title: "Keychain",
            message: `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`,
            variant: "error",
            duration: 5000,
          })
        }
        return
      }

      context.ui.toast.show({
        title: "Keychain",
        message: `Open a session to switch to ${selected.providerName} / ${selected.label}.`,
        variant: "info",
        duration: 4000,
      })
      context.keymap.dispatch("model.list")
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "keychain.open",
          title: "Open keychain dashboard",
          description: "Browse keychain providers, inspect key health, and switch models",
          group: "Provider",
          palette: true,
          slash: {
            name: "keychain",
            aliases: ["failover", "opencode-failover"],
          },
          run: openDashboard,
        },
      ],
    }))

    return () => {
      unsubNotice?.()
      unsubState?.()
    }
  },
})
