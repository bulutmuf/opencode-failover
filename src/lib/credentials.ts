import type { Plugin } from "@opencode/plugin"

export type IntegrationClient = Pick<Plugin.Context, "integration">

export interface ResolvedNativeCredential {
  key: string
  metadata?: Record<string, string>
}

export interface ConnectProviderOptions {
  force?: boolean
  answer?: Record<string, string>
  label?: string
}

function extractStringMetadata(raw: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!raw) return undefined
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" && value.length > 0) {
      result[key] = value
    }
  }
  if (result.accountId && !result.account_id) {
    result.account_id = result.accountId
  }
  return Object.keys(result).length > 0 ? result : undefined
}

export async function importActiveCredential(
  ctx: IntegrationClient,
  providerID: string,
): Promise<ResolvedNativeCredential | null> {
  try {
    const connection = await ctx.integration.connection.active(providerID)
    if (!connection) return null
    const value = await ctx.integration.connection.resolve(connection)
    if (!value || value.type !== "key" || !value.key) return null
    const metadata = extractStringMetadata(value.metadata)
    return metadata ? { key: value.key, metadata } : { key: value.key }
  } catch {
    return null
  }
}

export async function ensureProviderConnected(
  ctx: IntegrationClient,
  providerID: string,
  key: string,
  options?: ConnectProviderOptions,
): Promise<boolean> {
  try {
    if (!options?.force) {
      const existing = await ctx.integration.connection.active(providerID)
      if (existing) return false
    }
    const answer = options?.answer && Object.keys(options.answer).length > 0 ? options.answer : undefined
    await ctx.integration.connect.key({
      integrationID: providerID,
      key,
      ...(answer ? { answer } : {}),
      label: options?.label ?? "opencode-failover",
    })
    return true
  } catch {
    return false
  }
}

export async function isKeyActiveNativeCredential(
  ctx: IntegrationClient,
  providerID: string,
  key: string,
): Promise<boolean> {
  const active = await importActiveCredential(ctx, providerID)
  return active?.key === key
}
