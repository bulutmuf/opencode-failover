import type { ProviderConfig } from "./config.ts"
import { displayName, maskKey } from "./providers.ts"
import { writeSharedState, type SharedProviderState, type SharedKeyState, type SharedState } from "./shared.ts"

export type KeyStatus = "active" | "quarantined" | "disabled"

export interface KeyState {
  key: string
  weight: number
  status: KeyStatus
  quarantinedUntil: number
  consecutiveErrors: number
  lastErrorAt: number
  lastErrorMessage: string
  retryAfterMs: number | null
}

export type KeyMetadata = Pick<
  KeyState,
  "status" | "quarantinedUntil" | "consecutiveErrors" | "lastErrorAt" | "lastErrorMessage" | "retryAfterMs"
>

const QUARANTINE_BASE_MS = 60_000
const QUARANTINE_CAP_MS = 300_000

export class KeyPool {
  private pools = new Map<string, KeyState[]>()
  private indexes = new Map<string, number>()
  private readonly onChange?: (state: SharedState) => void

  constructor(onChange?: (state: SharedState) => void) {
    this.onChange = onChange
  }

  snapshot(): SharedState {
    const providers: SharedProviderState[] = []
    for (const [providerID, keys] of this.pools) {
      const sharedKeys: SharedKeyState[] = keys.map((k) => ({
        key: maskKey(k.key),
        status: k.status,
        weight: k.weight,
        quarantinedUntil: k.quarantinedUntil,
        consecutiveErrors: k.consecutiveErrors,
        lastErrorAt: k.lastErrorAt,
        lastErrorMessage: k.lastErrorMessage,
        retryAfterMs: k.retryAfterMs,
      }))
      providers.push({
        id: providerID,
        name: displayName(providerID),
        keys: sharedKeys,
      })
    }
    return {
      version: "1.0.0",
      updatedAt: Date.now(),
      providers,
    }
  }

  private serialize(): void {
    const state = this.snapshot()
    writeSharedState(state.providers)
    if (this.onChange) {
      try {
        this.onChange(state)
      } catch {
        // listener errors must not break pool mutations
      }
    }
  }

  private releaseExpired(pool: KeyState[], now: number): boolean {
    let changed = false
    for (const k of pool) {
      if (k.status === "quarantined" && (k.quarantinedUntil === 0 || now >= k.quarantinedUntil)) {
        k.status = "active"
        k.consecutiveErrors = 0
        if (k.quarantinedUntil === 0) k.quarantinedUntil = now
        changed = true
      }
    }
    return changed
  }

  register(providerID: string, config: ProviderConfig): void {
    const weight = config.weight ?? {}
    const existingByKey = new Map<string, KeyState>(
      (this.pools.get(providerID) ?? []).map((entry) => [entry.key, entry]),
    )
    this.pools.set(
      providerID,
      config.keys.map((key) => {
        const prev = existingByKey.get(key)
        if (prev) {
          return { ...prev, weight: weight[key] ?? 1 }
        }
        return {
          key,
          weight: weight[key] ?? 1,
          status: "active" as KeyStatus,
          quarantinedUntil: 0,
          consecutiveErrors: 0,
          lastErrorAt: 0,
          lastErrorMessage: "",
          retryAfterMs: null,
        }
      }),
    )
    if (!this.indexes.has(providerID)) {
      this.indexes.set(providerID, -1)
    }
    this.serialize()
  }

  unregister(providerID: string): boolean {
    const existed = this.pools.delete(providerID)
    this.indexes.delete(providerID)
    if (existed) this.serialize()
    return existed
  }

  private pool(providerID: string): KeyState[] {
    const pool = this.pools.get(providerID)
    if (!pool) throw new Error(`Provider "${providerID}" not registered`)
    return pool
  }

  pick(providerID: string): string {
    const pool = this.pool(providerID)
    const now = Date.now()
    const released = this.releaseExpired(pool, now)

    const available = pool.filter((k) => k.status !== "disabled")
    const active = available.filter((k) => k.status === "active")
    let forcedRelease = false

    if (active.length === 0) {
      const quarantined = available.filter((k) => k.status === "quarantined")
      if (quarantined.length === 0) throw new Error(`No active keys available for provider "${providerID}"`)
      const earliest = quarantined.reduce((best, curr) =>
        curr.quarantinedUntil < best.quarantinedUntil ? curr : best,
      )
      earliest.status = "active"
      earliest.consecutiveErrors = 0
      active.push(earliest)
      forcedRelease = true
    }

    if (released || forcedRelease) {
      this.serialize()
    }

    const fullSlots: KeyState[] = []
    for (const k of pool) {
      for (let w = 0; w < k.weight; w++) fullSlots.push(k)
    }

    const total = fullSlots.length
    let idx = this.indexes.get(providerID) ?? -1
    for (let step = 0; step < total; step++) {
      idx = (idx + 1) % total
      const candidate = fullSlots[idx]!
      if (candidate.status === "active") {
        this.indexes.set(providerID, idx)
        return candidate.key
      }
    }

    throw new Error(`No active keys available for provider "${providerID}"`)
  }

  quarantine(providerID: string, key: string, retryAfterMs: number | null, reason: string): void {
    const entry = this.pool(providerID).find((k) => k.key === key)
    if (!entry) return

    entry.status = "quarantined"
    entry.consecutiveErrors++
    const factor = Math.min(entry.consecutiveErrors - 1, 4)
    const fallbackMs = Math.min(QUARANTINE_BASE_MS * Math.pow(2, factor), QUARANTINE_CAP_MS)
    const quarantineMs = retryAfterMs && retryAfterMs > 0 ? retryAfterMs : fallbackMs
    const now = Date.now()
    entry.quarantinedUntil = now + quarantineMs
    entry.lastErrorAt = now
    entry.lastErrorMessage = reason
    entry.retryAfterMs = retryAfterMs
    this.serialize()
  }

  disable(providerID: string, key: string, reason: string): void {
    const entry = this.pool(providerID).find((k) => k.key === key)
    if (!entry) return
    entry.status = "disabled"
    entry.lastErrorAt = Date.now()
    entry.lastErrorMessage = reason
    this.serialize()
  }

  recordSuccess(providerID: string, key: string): void {
    const pool = this.pools.get(providerID)
    if (!pool) return
    const entry = pool.find((k) => k.key === key)
    if (!entry) return
    if (entry.consecutiveErrors === 0 && entry.lastErrorMessage === "" && entry.status === "active") {
      return
    }
    entry.consecutiveErrors = 0
    entry.lastErrorMessage = ""
    if (entry.status === "quarantined") {
      entry.status = "active"
      entry.quarantinedUntil = 0
      entry.retryAfterMs = null
    }
    this.serialize()
  }

  status(providerID: string): KeyState[] {
    return this.pool(providerID).map((entry) => ({ ...entry }))
  }

  resetAll(providerID: string): void {
    const pool = this.pools.get(providerID)
    if (!pool) return
    for (const k of pool) {
      k.status = "active"
      k.consecutiveErrors = 0
      k.quarantinedUntil = 0
      k.retryAfterMs = null
      k.lastErrorMessage = ""
    }
    this.serialize()
  }

  allProviderIDs(): string[] {
    return Array.from(this.pools.keys())
  }

  hasProvider(providerID: string): boolean {
    return this.pools.has(providerID)
  }

  hasAvailableKey(providerID: string): boolean {
    const pool = this.pools.get(providerID)
    if (!pool || pool.length === 0) return false
    const released = this.releaseExpired(pool, Date.now())
    if (released) this.serialize()
    return pool.some((k) => k.status === "active")
  }

  getEarliestQuarantineExpiry(providerID: string): number | null {
    const pool = this.pools.get(providerID)
    if (!pool || pool.length === 0) return null
    const quarantined = pool.filter((k) => k.status === "quarantined" && k.quarantinedUntil > 0)
    if (quarantined.length === 0) return null
    return Math.min(...quarantined.map((k) => k.quarantinedUntil))
  }
}
