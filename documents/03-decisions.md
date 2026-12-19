# ADR 03 — Locked decisions

## Naming

- Repo / npm package: `opencode-failover`.
- npm-available as of 2026-07-04.
- Chosen for clarity over alternatives `opencode-keyrot`, `opencode-polykey`, `opencode-provider-router`.

## Scope

- Generic across providers (not nvidia-specific).
- Supports any OpenCode-compatible provider that reads an `Authorization` or `x-api-key` header.

## Config

Sources, per provider, first match wins:

1. `OPENCODE_FAILOVER_PROVIDERS` env (JSON map of provider configs).
2. `<ID>_API_KEYS` env and `OPENCODE_FAILOVER_KEYS` env (JSON map of string array keys per provider), merged.
3. `opencode.json` plugin options.

`.env` files (`~/.env`, `~/.config/opencode/.env`, project `.env`, `OPENCODE_FAILOVER_ENV_FILE`) are loaded at startup; already-set shell env vars win. `header` defaults per provider (`Authorization`/`Bearer`, `x-api-key` for Anthropic, `x-goog-api-key` for Google).

## Rotation algorithm

Slot-based weighted round-robin. Each active key is repeated `weight` times in a flat slots array; a monotonic cursor advances over the stable full slot list, skipping inactive entries, and picks the next slot. Default weight is 1.

## Failover triggers

| Signal | Action |
|---|---|
| 429 + rate-limit patterns | quarantine |
| 5xx | quarantine |
| 402 | quarantine (bounded backoff) |
| 403 workspace mismatch | rotate |
| ResourceExhausted / quota | overload (2s quarantine) |
| 401 | disable |
| 403 (other) | disable |

## Alternatives considered

### Request interception: V1 hook vs fetch patch vs V2 session hooks

**Option A: `chat.headers` hook (V1)** — inject Authorization header via OpenCode plugin hook before each chat request.

| Pros | Cons |
|---|---|
| Native plugin API | Doesn't intercept background requests (title generation, autocomplete) |
| Safe | Requires waiting for `session.error` to catch failures, which is slow |

**Option B: `global fetch patch` (V1 line, v2.x)** — monkey-patch `globalThis.fetch` to intercept all outbound HTTP requests.

| Pros | Cons |
|---|---|
| Intercepts 100% of network traffic | Invasive (modifies a global) |
| Reads raw HTTP response immediately | Needs header/token matching to map requests to providers |

**Option C: V2 session hooks (chosen for v3.0.0)** — `http.request`, `http.response`, `retry`, and `experimental.ws.handshake`.

| Pros | Cons |
|---|---|
| Native and scoped; covers `primary`, `compaction`, `title`, `generate` | Requires OpenCode V2 |
| Provider is resolved from the event model, no token reverse-matching | WebSocket hooks are experimental |
| Can override retry policy (fast key switch) | Providers that bypass hooks still need the fallback |

**Decision**: V2 session hooks are primary. The `fetch` patch remains only as a scoped fallback for requests the hooks do not handle (marked through a `WeakSet<Request>` to prevent double handling). The V1 line (2.x) keeps the global fetch patch.

### Disabling vs permanent removal

**Option A: Remove disabled keys from pool** — they vanish from rotation entirely.

| Pros | Cons |
|---|---|
| Cleaner pool state | Cannot inspect removed keys |

**Option B: Mark as disabled (chosen)** — keys stay in pool with `status: "disabled"`, visible via `/keychain` and `keychain-status`.

| Pros | Cons |
|---|---|
| Operator can see disabled keys | Slightly more memory |
| Debugging is easier | Pool grows over time |

**Decision**: Mark as disabled. The visibility benefit outweighs the negligible memory cost.
