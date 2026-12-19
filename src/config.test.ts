import { describe, it, expect, beforeEach, afterEach } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import os from "node:os"
import {
  discoverEnvProviders,
  providerIDs,
  parseProviderConfig,
  parseEnvKeys,
  loadProviderConfig,
  loadAllEnv,
  KEYCHAIN_JSON_KEY,
} from "./lib/config.ts"

const savedEnv = new Map<string, string | undefined>()

function clearTestEnv() {
  for (const k of Object.keys(Bun.env)) {
    if (
      k.endsWith("_API_KEYS") ||
      k === "OPENCODE_FAILOVER_PROVIDERS" ||
      k === KEYCHAIN_JSON_KEY ||
      k === "OPENCODE_FAILOVER_ENV_FILE"
    ) {
      delete Bun.env[k]
    }
  }
}

describe("discoverEnvProviders", () => {
  beforeEach(() => {
    clearTestEnv()
  })

  afterEach(() => {
    clearTestEnv()
  })

  it("discovers providers from <ID>_API_KEYS env vars", () => {
    Bun.env["NVIDIA_API_KEYS"] = "key1,key2"
    const result = discoverEnvProviders()
    expect(result.size).toBe(1)
    expect(result.get("nvidia")?.keys).toEqual(["key1", "key2"])
  })

  it("discovers multiple providers", () => {
    Bun.env["NVIDIA_API_KEYS"] = "k1"
    Bun.env["OPENROUTER_API_KEYS"] = "k2"
    const result = discoverEnvProviders()
    expect(result.size).toBe(2)
    expect(result.get("nvidia")?.keys).toEqual(["k1"])
    expect(result.get("openrouter")?.keys).toEqual(["k2"])
  })

  it("ignores empty keys", () => {
    Bun.env["NVIDIA_API_KEYS"] = ""
    const result = discoverEnvProviders()
    expect(result.size).toBe(0)
  })

  it("ignores OPENCODE_FAILOVER_PROVIDERS key", () => {
    Bun.env["OPENCODE_FAILOVER_PROVIDERS"] = "something"
    const result = discoverEnvProviders()
    expect(result.size).toBe(0)
  })

  it("defaults to Bearer Authorization scheme for standard providers", () => {
    Bun.env["NVIDIA_API_KEYS"] = "key1"
    const result = discoverEnvProviders()
    const config = result.get("nvidia")
    expect(config?.header).toBe("Authorization")
    expect(config?.scheme).toBe("Bearer")
  })

  it("uses provider-specific default headers for anthropic and google", () => {
    Bun.env["ANTHROPIC_API_KEYS"] = "sk-ant-1"
    Bun.env["GOOGLE_API_KEYS"] = "AIza-1"
    const result = discoverEnvProviders()
    expect(result.get("anthropic")).toEqual({ keys: ["sk-ant-1"], header: "x-api-key", scheme: "" })
    expect(result.get("google")).toEqual({ keys: ["AIza-1"], header: "x-goog-api-key", scheme: "" })
  })

  it("trims whitespace from keys", () => {
    Bun.env["NVIDIA_API_KEYS"] = " key1 , key2 "
    const result = discoverEnvProviders()
    expect(result.get("nvidia")?.keys).toEqual(["key1", "key2"])
  })

  it("merges explicit <ID>_API_KEYS with OPENCODE_FAILOVER_KEYS without shadowing", () => {
    Bun.env["NVIDIA_API_KEYS"] = "env-k1,shared-k"
    Bun.env[KEYCHAIN_JSON_KEY] = JSON.stringify({ nvidia: ["shared-k", "json-k2"] })

    expect(parseEnvKeys("nvidia")).toEqual(["env-k1", "shared-k", "json-k2"])
    expect(discoverEnvProviders().get("nvidia")?.keys).toEqual(["env-k1", "shared-k", "json-k2"])
  })
})

describe("parseProviderConfig", () => {
  it("validates valid config and applies defaults", () => {
    const cfg = parseProviderConfig({ keys: ["k1", "k2"], weight: { k1: 2, k2: 1 } })
    expect(cfg).toEqual({
      keys: ["k1", "k2"],
      header: "Authorization",
      scheme: "Bearer",
      weight: { k1: 2, k2: 1 },
    })
  })

  it("respects explicit header and scheme overrides", () => {
    const cfg = parseProviderConfig({ keys: ["k1"], header: "X-Custom", scheme: "Token" }, "anthropic")
    expect(cfg.header).toBe("X-Custom")
    expect(cfg.scheme).toBe("Token")
  })

  it.each([
    { name: "null", input: null },
    { name: "empty keys", input: { keys: [] } },
    { name: "blank key string", input: { keys: [""] } },
    { name: "non-string header", input: { keys: ["k1"], header: 123 } },
    { name: "non-string scheme", input: { keys: ["k1"], scheme: false } },
    { name: "zero weight", input: { keys: ["k1"], weight: { k1: 0 } } },
    { name: "negative weight", input: { keys: ["k1"], weight: { k1: -1 } } },
    { name: "non-object weight", input: { keys: ["k1"], weight: [1] } },
  ])("rejects invalid config: $name", ({ input }) => {
    expect(() => parseProviderConfig(input)).toThrow()
  })
})

describe("loadProviderConfig & loadAllEnv", () => {
  let tempDir = ""

  beforeEach(() => {
    clearTestEnv()
    tempDir = mkdtempSync(path.join(os.tmpdir(), "opencode-failover-cfg-"))
    savedEnv.set("OPENCODE_CONFIG_DIR", Bun.env.OPENCODE_CONFIG_DIR)
    Bun.env.OPENCODE_CONFIG_DIR = path.join(tempDir, "config")
  })

  afterEach(() => {
    clearTestEnv()
    const orig = savedEnv.get("OPENCODE_CONFIG_DIR")
    if (orig === undefined) delete Bun.env.OPENCODE_CONFIG_DIR
    else Bun.env.OPENCODE_CONFIG_DIR = orig
    if (tempDir && existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true })
  })

  it("merges env keys with options weights and header overrides", () => {
    Bun.env["NVIDIA_API_KEYS"] = "env-k1"
    const opts = {
      providers: {
        nvidia: {
          keys: ["opt-k2"],
          header: "X-Nvidia-Key",
          scheme: "",
          weight: { "env-k1": 3, "opt-k2": 1 },
        },
      },
    }
    const cfg = loadProviderConfig("nvidia", opts)
    expect(cfg).toEqual({
      keys: ["env-k1", "opt-k2"],
      header: "X-Nvidia-Key",
      scheme: "",
      weight: { "env-k1": 3, "opt-k2": 1 },
    })
  })

  it("loads project .env without clobbering pre-existing shell env vars", () => {
    const projectDir = path.join(tempDir, "project")
    const customEnv = path.join(tempDir, "custom.env")
    Bun.env["NVIDIA_API_KEYS"] = "shell-key"
    writeFileSync(customEnv, 'NVIDIA_API_KEYS="file-key"\nOPENROUTER_API_KEYS="or-k1,or-k2"\n')
    Bun.env.OPENCODE_FAILOVER_ENV_FILE = customEnv

    loadAllEnv(projectDir)

    expect(Bun.env["NVIDIA_API_KEYS"]).toBe("shell-key")
    expect(Bun.env["OPENROUTER_API_KEYS"]).toBe("or-k1,or-k2")
  })
})

describe("providerIDs includes discovered env providers", () => {
  beforeEach(() => {
    clearTestEnv()
  })

  afterEach(() => {
    clearTestEnv()
  })

  it("includes discovered providers in the list", () => {
    Bun.env["NVIDIA_API_KEYS"] = "k1"
    const ids = providerIDs()
    expect(ids).toContain("nvidia")
  })
})
