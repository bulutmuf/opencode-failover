import { existsSync, readFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { defaultAuthConfig } from "./providers.ts"

export interface ProviderConfig {
  keys: string[]
  header: string
  scheme: string
  weight?: Record<string, number>
}

const PROVIDERS_ENV_KEY = "OPENCODE_FAILOVER_PROVIDERS"
export const KEYCHAIN_JSON_KEY = "OPENCODE_FAILOVER_KEYS"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function parseProviderConfig(raw: unknown, providerID?: string): ProviderConfig {
  if (!isRecord(raw)) {
    throw new Error("Invalid provider config: expected an object")
  }

  if (!Array.isArray(raw.keys) || raw.keys.length === 0) {
    throw new Error("Invalid provider config: keys must be a non-empty array of strings")
  }
  const keys: string[] = []
  for (const item of raw.keys) {
    if (typeof item !== "string" || item.length === 0) {
      throw new Error("Invalid provider config: every key must be a non-empty string")
    }
    keys.push(item)
  }

  const defaults = providerID ? defaultAuthConfig(providerID) : { header: "Authorization", scheme: "Bearer" }

  if (raw.header !== undefined && typeof raw.header !== "string") {
    throw new Error("Invalid provider config: header must be a string")
  }
  if (raw.scheme !== undefined && typeof raw.scheme !== "string") {
    throw new Error("Invalid provider config: scheme must be a string")
  }

  let weight: Record<string, number> | undefined
  if (raw.weight !== undefined) {
    if (!isRecord(raw.weight)) {
      throw new Error("Invalid provider config: weight must be an object mapping keys to positive numbers")
    }
    weight = {}
    for (const [k, v] of Object.entries(raw.weight)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        throw new Error(`Invalid provider config: weight for "${k}" must be a positive number`)
      }
      weight[k] = v
    }
  }

  return {
    keys,
    header: raw.header ?? defaults.header,
    scheme: raw.scheme ?? defaults.scheme,
    ...(weight ? { weight } : {}),
  }
}

function envMap(): Map<string, string> {
  return new Map(
    Object.entries(Bun.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  )
}

export function parseEnvProviders(): Map<string, ProviderConfig> {
  const raw = Bun.env[PROVIDERS_ENV_KEY]
  if (!raw) return new Map()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return new Map()
  }
  if (!isRecord(parsed)) return new Map()
  const result = new Map<string, ProviderConfig>()
  for (const [id, cfg] of Object.entries(parsed)) {
    const validated = parseProviderConfig(cfg, id)
    result.set(id, validated)
  }
  return result
}

export function parseEnvKeys(id: string): string[] | null {
  const upcase = id.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()
  const raw = Bun.env[`${upcase}_API_KEYS`]
  const envKeys = raw ? raw.split(",").map((k) => k.trim()).filter(Boolean) : []

  const json = readKeychainJson(envMap())
  const fromJson = json.get(id) ?? []

  const combined = [...new Set([...envKeys, ...fromJson])]
  return combined.length > 0 ? combined : null
}

export function parseOptionsProviders(options: unknown): Map<string, ProviderConfig> {
  if (!isRecord(options)) return new Map()
  const providers = options.providers
  if (!isRecord(providers)) return new Map()
  const result = new Map<string, ProviderConfig>()
  for (const [id, cfg] of Object.entries(providers)) {
    try {
      const validated = parseProviderConfig(cfg, id)
      result.set(id, validated)
    } catch {
      continue
    }
  }
  return result
}

export function loadProviderConfig(providerID: string, opts?: unknown): ProviderConfig | null {
  const fromEnv = parseEnvProviders().get(providerID)
  if (fromEnv) return fromEnv

  const envKeys = parseEnvKeys(providerID)
  const fromOpts = parseOptionsProviders(opts).get(providerID)

  if (envKeys) {
    const defaults = defaultAuthConfig(providerID)
    const mergedKeys = fromOpts ? [...new Set([...envKeys, ...fromOpts.keys])] : envKeys
    return parseProviderConfig(
      {
        keys: mergedKeys,
        header: fromOpts?.header ?? defaults.header,
        scheme: fromOpts?.scheme ?? defaults.scheme,
        ...(fromOpts?.weight ? { weight: fromOpts.weight } : {}),
      },
      providerID,
    )
  }

  return fromOpts ?? null
}

export function discoverEnvProviders(): Map<string, ProviderConfig> {
  const result = new Map<string, ProviderConfig>()

  for (const [key, value] of Object.entries(Bun.env)) {
    if (!key.endsWith("_API_KEYS")) continue
    if (key === PROVIDERS_ENV_KEY || key === KEYCHAIN_JSON_KEY) continue
    const providerID = key.slice(0, -"_API_KEYS".length).toLowerCase()
    if (!value) continue
    const keys = value.split(",").map((k) => k.trim()).filter(Boolean)
    if (keys.length === 0) continue
    const defaults = defaultAuthConfig(providerID)
    result.set(providerID, { keys, header: defaults.header, scheme: defaults.scheme })
  }

  const envVars = envMap()
  for (const [id, keys] of readKeychainJson(envVars)) {
    if (keys.length === 0) continue
    const existing = result.get(id)
    if (existing) {
      existing.keys = [...new Set([...existing.keys, ...keys])]
    } else {
      const defaults = defaultAuthConfig(id)
      result.set(id, { keys, header: defaults.header, scheme: defaults.scheme })
    }
  }

  return result
}

export function readKeychainJson(envVars: Map<string, string>): Map<string, string[]> {
  const result = new Map<string, string[]>()
  const raw = envVars.get(KEYCHAIN_JSON_KEY)
  if (!raw) return result
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) return result
    for (const [id, keys] of Object.entries(parsed)) {
      if (Array.isArray(keys)) {
        result.set(
          id,
          keys.filter((k): k is string => typeof k === "string" && k.length > 0),
        )
      }
    }
  } catch {
    // ignore malformed JSON
  }
  return result
}

export function discoverJsonProviders(envVars: Map<string, string>): Map<string, ProviderConfig> {
  const result = new Map<string, ProviderConfig>()
  for (const [id, keys] of readKeychainJson(envVars)) {
    if (keys.length === 0) continue
    const defaults = defaultAuthConfig(id)
    result.set(id, { keys, header: defaults.header, scheme: defaults.scheme })
  }
  return result
}

export async function writeKeychainJson(filePath: string, providers: Map<string, string[]>): Promise<void> {
  const obj: Record<string, string[]> = {}
  for (const [id, keys] of providers) {
    if (keys.length > 0) obj[id] = keys
  }
  await writeEnvKey(filePath, KEYCHAIN_JSON_KEY, JSON.stringify(obj))
}

export async function migrateLegacyKeys(filePath: string): Promise<Map<string, string[]>> {
  const envVars = readEnvFile(filePath)
  const json = readKeychainJson(envVars)
  const legacy = new Map<string, string[]>()
  for (const [key, value] of envVars) {
    if (!key.endsWith("_API_KEYS")) continue
    if (key === PROVIDERS_ENV_KEY || key === KEYCHAIN_JSON_KEY) continue
    const id = key.slice(0, -"_API_KEYS".length).toLowerCase()
    const keys = value.split(",").map((k) => k.trim()).filter(Boolean)
    if (keys.length > 0 && !json.has(id)) legacy.set(id, keys)
  }
  if (legacy.size > 0) {
    await writeKeychainJson(filePath, new Map([...json, ...legacy]))
  }
  return new Map([...json, ...legacy])
}

export function providerIDs(opts?: unknown): string[] {
  const fromEnv = Array.from(parseEnvProviders().keys())
  const fromOpts = Array.from(parseOptionsProviders(opts).keys())
  const fromDiscovered = Array.from(discoverEnvProviders().keys())
  return [...new Set([...fromEnv, ...fromOpts, ...fromDiscovered])]
}

export function validateProviderConfig(providerID: string, opts?: unknown): ProviderConfig {
  const config = loadProviderConfig(providerID, opts)
  if (!config) throw new Error(`No keys configured for provider "${providerID}"`)
  return config
}

export function envFilePath(directory: string): string {
  const custom = Bun.env.OPENCODE_FAILOVER_ENV_FILE
  if (custom) return path.isAbsolute(custom) ? custom : path.resolve(directory, custom)
  return path.join(directory, ".env")
}

export function loadAllEnv(directory?: string): void {
  const home = os.homedir()
  const configDir = Bun.env.OPENCODE_CONFIG_DIR || path.join(home, ".config", "opencode")
  const custom = Bun.env.OPENCODE_FAILOVER_ENV_FILE
  const candidates: string[] = [path.join(home, ".env"), path.join(configDir, ".env")]
  if (directory) {
    candidates.push(path.join(directory, ".env"))
  }
  if (custom) {
    candidates.push(path.isAbsolute(custom) ? custom : path.resolve(directory ?? process.cwd(), custom))
  }

  const merged = new Map<string, string>()
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    for (const [k, v] of readEnvFile(candidate)) {
      merged.set(k, v)
    }
  }

  for (const [k, v] of merged) {
    if (Bun.env[k] === undefined || Bun.env[k] === "") {
      Bun.env[k] = v
    }
  }
}

export function readEnvFile(filePath: string): Map<string, string> {
  const result = new Map<string, string>()
  if (!existsSync(filePath)) return result
  const content = readFileSync(filePath, "utf-8")
  for (const line of content.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const eq = trimmed.indexOf("=")
    if (eq === -1) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "")
    if (key) result.set(key, value)
  }
  return result
}

export async function writeEnvKey(filePath: string, key: string, value: string): Promise<void> {
  const lines: string[] = []
  let replaced = false
  if (existsSync(filePath)) {
    const content = readFileSync(filePath, "utf-8")
    for (const line of content.split("\n")) {
      const trimmed = line.trim()
      if (trimmed.startsWith(`${key}=`)) {
        lines.push(`${key}=${value}`)
        replaced = true
      } else {
        lines.push(line)
      }
    }
  }
  if (!replaced) lines.push(`${key}=${value}`)
  await writeFile(filePath, lines.join("\n") + "\n", "utf-8")
}

export async function removeEnvKey(filePath: string, key: string): Promise<boolean> {
  if (!existsSync(filePath)) return false
  const content = readFileSync(filePath, "utf-8")
  const lines = content.split("\n")
  const filtered = lines.filter((line) => !line.trim().startsWith(`${key}=`))
  if (filtered.length === lines.length) return false
  await writeFile(filePath, filtered.join("\n"), "utf-8")
  return true
}
