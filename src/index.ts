import { Plugin } from "@opencode/plugin"
import {
  loadAllEnv,
  loadProviderConfig,
  validateProviderConfig,
  providerIDs,
  envFilePath,
  readEnvFile,
  writeEnvKey,
  removeEnvKey,
  KEYCHAIN_JSON_KEY,
  readKeychainJson,
  writeKeychainJson,
  migrateLegacyKeys,
  type ProviderConfig,
} from "./lib/config.ts"
import { KeyPool } from "./lib/state.ts"
import {
  displayName,
  resolveProvider,
  maskKey,
  defaultAuthConfig,
  type AuthHeaderConfig,
} from "./lib/providers.ts"
import { ensureProviderConnected, isKeyActiveNativeCredential } from "./lib/credentials.ts"
import { installSessionHooks, clearOpencodeOrgCache, type FailoverNotice } from "./lib/session-hooks.ts"
import {
  installFetchPatch,
  uninstallFetchPatch,
  registerProvider,
  unregisterProvider,
} from "./lib/fetch-patch.ts"
import { FailoverRpc, type ResetPoolInput, type ResetPoolOutput, type SharedState } from "./rpc.ts"

const DEBUG = Boolean(Bun.env.OPENCODE_FAILOVER_DEBUG)

function trace(msg: string, detail?: Record<string, unknown>): void {
  if (!DEBUG) return
  const time = new Date().toISOString().slice(11, 23)
  const suffix = detail ? ` | ${JSON.stringify(detail)}` : ""
  console.error(`[opencode-failover ${time}] ${msg}${suffix}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function providerEnvVarName(providerID: string): string {
  return `${providerID.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_API_KEYS`
}

export function formatPoolStatus(pool: KeyPool): string {
  const ids = pool.allProviderIDs()
  if (ids.length === 0) {
    return "opencode-failover: No providers configured. Add keys: 'Add these API keys for <provider>: <key1>, <key2>'"
  }

  const lines: string[] = []
  for (const providerID of ids) {
    const keys = pool.status(providerID)
    lines.push(`## ${displayName(providerID)} (${keys.length} key${keys.length === 1 ? "" : "s"})`)
    for (const k of keys) {
      const masked = maskKey(k.key)
      const weight = k.weight > 1 ? ` — weight: ${k.weight}x` : ""
      if (k.status === "active") {
        lines.push(`  [active]   ${masked}${weight}`)
      } else if (k.status === "quarantined") {
        const until = k.quarantinedUntil ? new Date(k.quarantinedUntil).toISOString() : "now"
        const remainingSec = Math.max(
          1,
          k.retryAfterMs ? Math.ceil(k.retryAfterMs / 1000) : Math.ceil((k.quarantinedUntil - Date.now()) / 1000),
        )
        lines.push(
          `  [QUAR]     ${masked}${weight} — until: ${until} (${remainingSec}s backoff, error #${k.consecutiveErrors}: ${k.lastErrorMessage})`,
        )
      } else {
        lines.push(`  [DISABLED] ${masked}${weight} — reason: ${k.lastErrorMessage}`)
      }
    }
    const active = keys.filter((k) => k.status === "active").length
    const quarantined = keys.filter((k) => k.status === "quarantined").length
    const disabled = keys.filter((k) => k.status === "disabled").length
    lines.push(`  ### Summary: ${active} active, ${quarantined} quarantined, ${disabled} disabled`)
    lines.push("")
  }
  return lines.join("\n")
}

function resetPoolProviders(pool: KeyPool, providerID?: string): string[] {
  const targets = providerID ? (pool.hasProvider(providerID) ? [providerID] : []) : pool.allProviderIDs()
  const reset: string[] = []
  for (const id of targets) {
    const before = pool.status(id).filter((k) => k.status !== "active").length
    pool.resetAll(id)
    reset.push(`${displayName(id)}: ${before} key${before === 1 ? "" : "s"} reset`)
  }
  return reset
}

export default Plugin.define({
  id: "opencode-failover",
  async setup(ctx) {
    const directory = ctx.location.directory
    const options = ctx.options
    const envPath = envFilePath(directory)

    loadAllEnv(directory)
    try {
      await migrateLegacyKeys(envPath)
    } catch (err) {
      trace("migrateLegacyKeys failed", { error: String(err) })
    }

    const providerMeta = new Map<string, AuthHeaderConfig>()
    let emitStateChanged: ((state: SharedState) => void) | null = null
    let emitNoticeEvent: ((notice: FailoverNotice) => void) | null = null

    const pool = new KeyPool((state) => {
      emitStateChanged?.(state)
    })

    function registerInRuntime(providerID: string, config: ProviderConfig): void {
      pool.register(providerID, config)
      const meta: AuthHeaderConfig = { header: config.header, scheme: config.scheme }
      providerMeta.set(providerID, meta)
      registerProvider(providerID, meta)
    }

    function syncDiscoveredProviders(): void {
      loadAllEnv(directory)
      for (const providerID of providerIDs(options)) {
        if (!pool.hasProvider(providerID)) {
          const config = loadProviderConfig(providerID, options)
          if (config) {
            registerInRuntime(providerID, config)
            trace(`discovered provider ${providerID}`, { keyCount: config.keys.length })
          }
        }
      }
    }

    for (const providerID of providerIDs(options)) {
      const config = validateProviderConfig(providerID, options)
      registerInRuntime(providerID, config)
      trace(`registered provider ${providerID}`, { keyCount: config.keys.length })
    }

    for (const providerID of pool.allProviderIDs()) {
      const firstActive = pool.status(providerID).find((k) => k.status === "active")
      if (firstActive) {
        await ensureProviderConnected(ctx, providerID, firstActive.key)
      }
    }

    let rpcRegistration: { dispose: () => Promise<void> } | null = null
    if (ctx.rpc?.register) {
      try {
        const reg = await ctx.rpc.register(FailoverRpc, {
          getPoolState: async () => {
            syncDiscoveredProviders()
            return pool.snapshot()
          },
          resetPool: async (rawInput) => {
            const input = (isRecord(rawInput) ? rawInput : {}) as ResetPoolInput
            const target =
              typeof input.providerID === "string" && input.providerID.trim().length > 0
                ? resolveProvider(input.providerID)
                : undefined
            const reset = resetPoolProviders(pool, target)
            if (reset.length > 0) {
              emitNotice({
                level: "info",
                providerID: target ?? "all",
                message: `Reset keys: ${reset.join(", ")}`,
              })
            }
            const output: ResetPoolOutput = { reset }
            return output
          },
        })
        rpcRegistration = reg
        emitStateChanged = (state) => {
          void reg.events.emit("stateChanged", state as unknown as Record<string, unknown>).catch(() => {})
        }
        emitNoticeEvent = (notice) => {
          void reg.events
            .emit("notice", {
              level: notice.level,
              providerID: notice.providerID,
              message: notice.message,
              ...(notice.sessionID ? { sessionID: notice.sessionID } : {}),
            })
            .catch(() => {})
        }
      } catch (err) {
        trace("rpc registration failed", { error: String(err) })
      }
    }

    function emitNotice(notice: FailoverNotice): void {
      trace(notice.message, { level: notice.level, providerID: notice.providerID })
      emitNoticeEvent?.(notice)
    }

    async function handleKeyDisabled(
      providerID: string,
      disabledKey: string,
      nextActiveKey: string | null,
    ): Promise<void> {
      if (!nextActiveKey) return
      if (await isKeyActiveNativeCredential(ctx, providerID, disabledKey)) {
        await ensureProviderConnected(ctx, providerID, nextActiveKey, { force: true })
      }
    }

    const sessionHooks = await installSessionHooks(ctx, {
      pool,
      providerMeta,
      onNotice: emitNotice,
      onKeyDisabled: handleKeyDisabled,
    })

    installFetchPatch(null, pool, {
      onNotice: emitNotice,
      onKeyDisabled: (providerID, disabledKey, nextActiveKey) => {
        void handleKeyDisabled(providerID, disabledKey, nextActiveKey)
      },
    })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "keychain-status",
        description:
          "opencode-failover: Show live status of all API keys — active, quarantined, disabled, weights, retry timers.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: async () => {
          syncDiscoveredProviders()
          return { content: formatPoolStatus(pool) }
        },
      })

      editor.add({
        name: "keychain-setup",
        description:
          "opencode-failover: Save API keys for a provider. For Cloudflare Workers AI, include account_id param. Extract provider, keys, and optional account_id from the message.",
        input: {
          type: "object",
          properties: {
            provider: {
              type: "string",
              description: "Provider name, e.g. nvidia, openrouter, cloudflare",
            },
            keys: {
              type: "string",
              description: "Comma-separated API keys, e.g. nvapi-xxx,nvapi-yyy",
            },
            account_id: {
              type: "string",
              description: "Cloudflare Workers AI account ID (required for cloudflare/cloudflare-workers-ai)",
            },
          },
          required: ["provider", "keys"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          const input = isRecord(rawInput) ? rawInput : {}
          const providerRaw = typeof input.provider === "string" ? input.provider : ""
          const keysRaw = typeof input.keys === "string" ? input.keys : ""
          const accountId =
            typeof input.account_id === "string" && input.account_id.trim().length > 0
              ? input.account_id.trim()
              : undefined

          if (!providerRaw.trim()) {
            return { content: "opencode-failover: Provider name is required." }
          }

          const resolved = resolveProvider(providerRaw)
          const newKeys = keysRaw
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean)
          if (newKeys.length === 0) {
            return { content: "opencode-failover: No valid keys provided." }
          }

          if (resolved === "cloudflare-workers-ai" && !accountId) {
            return {
              content:
                "opencode-failover: Cloudflare Workers AI requires account_id. Provide account_id parameter with your Cloudflare Account ID.",
            }
          }

          const envVars = readEnvFile(envPath)
          const json = readKeychainJson(envVars)
          const existingJson = json.get(resolved) ?? []
          const existingPool = pool.hasProvider(resolved) ? pool.status(resolved).map((k) => k.key) : []
          const merged = [...new Set([...existingJson, ...existingPool, ...newKeys])]
          json.set(resolved, merged)
          await writeKeychainJson(envPath, json)

          const envKey = providerEnvVarName(resolved)
          await writeEnvKey(envPath, envKey, merged.join(","))
          Bun.env[envKey] = merged.join(",")
          Bun.env[KEYCHAIN_JSON_KEY] = JSON.stringify(Object.fromEntries(json))

          const existingMeta = providerMeta.get(resolved) ?? defaultAuthConfig(resolved)
          const existingConfig = loadProviderConfig(resolved, options)
          registerInRuntime(resolved, {
            keys: merged,
            header: existingConfig?.header ?? existingMeta.header,
            scheme: existingConfig?.scheme ?? existingMeta.scheme,
            ...(existingConfig?.weight ? { weight: existingConfig.weight } : {}),
          })

          await ensureProviderConnected(ctx, resolved, merged[0]!, {
            force: Boolean(accountId),
            ...(accountId ? { answer: { account_id: accountId } } : {}),
          })

          emitNotice({
            level: "info",
            providerID: resolved,
            message: `Saved ${newKeys.length} key(s) for ${displayName(resolved)} (${merged.length} total).`,
          })

          return {
            content: `opencode-failover: Successfully saved ${newKeys.length} key(s) for ${resolved} (${merged.length} total active in pool).`,
          }
        },
      })

      editor.add({
        name: "keychain-remove",
        description:
          "opencode-failover: Remove API keys. Without 'key' arg: removes ALL. With 'key': removes specific key(s).",
        input: {
          type: "object",
          properties: {
            provider: {
              type: "string",
              description: "Provider name",
            },
            key: {
              type: "string",
              description: "Optional: key(s) to remove, comma-separated",
            },
          },
          required: ["provider"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          const input = isRecord(rawInput) ? rawInput : {}
          const providerRaw = typeof input.provider === "string" ? input.provider : ""
          const keyRaw = typeof input.key === "string" ? input.key : undefined

          if (!providerRaw.trim()) {
            return { content: "opencode-failover: Provider name is required." }
          }

          const resolved = resolveProvider(providerRaw)
          const envVars = readEnvFile(envPath)
          const json = readKeychainJson(envVars)
          const envKey = providerEnvVarName(resolved)
          const existingEnvKeys = (envVars.get(envKey) ?? "")
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean)
          const existingPoolKeys = pool.hasProvider(resolved) ? pool.status(resolved).map((k) => k.key) : []
          const existingKeys = [...new Set([...(json.get(resolved) ?? []), ...existingEnvKeys, ...existingPoolKeys])]

          if (existingKeys.length === 0) {
            return { content: `No keys found for ${displayName(resolved)}.` }
          }

          const existingMeta = providerMeta.get(resolved) ?? defaultAuthConfig(resolved)
          const existingWeight = loadProviderConfig(resolved, options)?.weight

          if (keyRaw) {
            const toRemove = keyRaw
              .split(",")
              .map((k) => k.trim())
              .filter(Boolean)
            const remaining = existingKeys.filter((k) => !toRemove.includes(k))
            if (remaining.length === existingKeys.length) {
              return { content: "Specified key(s) not found." }
            }

            if (remaining.length === 0) {
              json.delete(resolved)
              await writeKeychainJson(envPath, json)
              await removeEnvKey(envPath, envKey)
              delete Bun.env[envKey]
              Bun.env[KEYCHAIN_JSON_KEY] = json.size > 0 ? JSON.stringify(Object.fromEntries(json)) : ""
              pool.unregister(resolved)
              providerMeta.delete(resolved)
              unregisterProvider(resolved)
            } else {
              json.set(resolved, remaining)
              await writeKeychainJson(envPath, json)
              await writeEnvKey(envPath, envKey, remaining.join(","))
              Bun.env[envKey] = remaining.join(",")
              Bun.env[KEYCHAIN_JSON_KEY] = JSON.stringify(Object.fromEntries(json))
              registerInRuntime(resolved, {
                keys: remaining,
                header: existingMeta.header,
                scheme: existingMeta.scheme,
                ...(existingWeight ? { weight: existingWeight } : {}),
              })
              await ensureProviderConnected(ctx, resolved, remaining[0]!, { force: true })
            }

            const removedCount = existingKeys.length - remaining.length
            emitNotice({
              level: "info",
              providerID: resolved,
              message: `Removed ${removedCount} key(s) from ${displayName(resolved)}.`,
            })
            return { content: `Removed ${removedCount} key(s) from ${displayName(resolved)}.` }
          }

          json.delete(resolved)
          await writeKeychainJson(envPath, json)
          await removeEnvKey(envPath, envKey)
          delete Bun.env[envKey]
          Bun.env[KEYCHAIN_JSON_KEY] = json.size > 0 ? JSON.stringify(Object.fromEntries(json)) : ""
          pool.unregister(resolved)
          providerMeta.delete(resolved)
          unregisterProvider(resolved)

          emitNotice({
            level: "info",
            providerID: resolved,
            message: `Removed all keys from ${displayName(resolved)}.`,
          })
          return { content: `Removed all keys from ${displayName(resolved)}.` }
        },
      })

      editor.add({
        name: "keychain-reset",
        description: "opencode-failover: Reset all quarantined and disabled keys back to active. No arguments.",
        input: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: async () => {
          const reset = resetPoolProviders(pool)
          const summary = reset.length > 0 ? `Reset: ${reset.join(", ")}` : "All keys already active."
          if (reset.length > 0) {
            emitNotice({ level: "info", providerID: "all", message: summary })
          }
          return { content: summary }
        },
      })
    })

    await ctx.command.transform((editor) => {
      editor.add({
        name: "keychain-status",
        description: "Show API key failover status, weights, and quarantine timers",
        execute: async ({ sessionID }) => {
          syncDiscoveredProviders()
          await ctx.session.synthetic({
            sessionID,
            description: "Keychain status",
            text: `## Keychain Status\n\n${formatPoolStatus(pool)}`,
            resume: false,
          })
        },
      })

      editor.add({
        name: "keychain-reset",
        description: "Reset quarantined and disabled failover API keys back to active",
        execute: async ({ sessionID, prompt }) => {
          const arg = prompt.text.trim()
          const target = arg.length > 0 ? resolveProvider(arg) : undefined
          const reset = resetPoolProviders(pool, target)
          const text =
            reset.length > 0
              ? `Reset failover keys: ${reset.join(", ")}`
              : target
                ? `No configured failover provider found for "${target}".`
                : "No failover providers configured."
          await ctx.session.synthetic({
            sessionID,
            description: "Keychain reset",
            text,
            resume: false,
          })
        },
      })
    })

    trace("plugin setup DONE", { providers: pool.allProviderIDs() })

    return async () => {
      emitStateChanged = null
      emitNoticeEvent = null
      uninstallFetchPatch()
      await sessionHooks.dispose()
      clearOpencodeOrgCache()
      if (rpcRegistration) {
        try {
          await rpcRegistration.dispose()
        } catch {
          // ignore disposal errors
        }
        rpcRegistration = null
      }
    }
  },
})
