# Architecture Overview

`opencode-failover` rotates API keys to provide continuous LLM availability during rate limits. It is an OpenCode V2 plugin with a server part, a TUI part, and a typed RPC contract between them.

## High-Level Flow

```
┌──────────────┐   V2 session hooks   ┌─────────────────────────┐
│   OpenCode   │◀── (http.request) ───│        Plugin           │
│   (server)   │── (http.response) ──▶│  (session-hooks.ts)     │
│              │◀── (retry) ──────────│  - Pool lookup          │
└──────┬───────┘                      │  - Header inject        │
       │                              │  - Error classifier     │
     HTTP                             │  - Retry policy         │
   Request                            └─────────────────────────┘
       ▼
┌──────────────┐
│ LLM Provider │
└──────────────┘
```

## Native Session Hooks

OpenCode V2 exposes session hooks that run for every request a session issues: `primary` (the agent loop), `compaction`, `title`, and `generate`. `opencode-failover` registers:

- `http.request` - resolves the provider from the request model, picks the next key from the pool (weighted round-robin), and sets the provider auth header (`Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, or a user-configured header/scheme).
- `http.response` - correlates the response with the attempted key, records success on 2xx, and classifies failures to quarantine or disable the key.
- `retry` - overrides OpenCode's retry decision: when another key is available it forces a fast retry (50 ms); when the pool is exhausted it waits for the earliest quarantine expiry (bounded) or vetoes the retry.
- `experimental.ws.handshake` - rotates auth headers for providers that stream over WebSocket.

Attempt correlation uses a `WeakMap<Request, AttemptRecord>` plus a per-session fallback, so concurrent `primary` + `title` + subagent requests do not quarantine the wrong key.

## Scoped Fetch Fallback

Some providers may bypass the native session hooks. `lib/fetch-patch.ts` remains installed as a fallback for those requests only: every request handled by the native hooks is marked in a `WeakSet<Request>`, and the fallback skips it. This prevents double rotation or double quarantining.

The fallback exists until native hook coverage is verified for every supported provider package. Its removal gate is documented in the module.

## Credentials

Instead of editing OpenCode internals (`auth.json`, `opencode.db`), the plugin uses the V2 integration APIs:

- `ctx.integration.connection.active(providerID)` / `resolve(connection)` to read the active native credential.
- `ctx.integration.connect.key({ integrationID, key })` to connect a provider with a key (including form metadata such as Cloudflare `account_id`).

Multi-key pools remain sourced from `.env` / environment variables / plugin options, so existing users do not need to reconfigure keys.

## Server <-> TUI State

The server part registers `FailoverRpc` (`src/rpc.ts`, exported as `opencode-failover/rpc`):

- Methods: `getPoolState`, `resetPool`.
- Events: `notice`, `stateChanged`.

The TUI part calls the RPC through `context.client.rpc(FailoverRpc)`. If RPC is unavailable, it falls back to the masked `~/.config/opencode/failover-state.json` written by `lib/shared.ts`.

## Module Layout

- **`index.ts`**
  V2 server entrypoint (`Plugin.define`). Loads env, builds the `KeyPool`, registers native hooks + scoped fallback, the RPC contract, the four tools, and the server commands. Returns a cleanup function.
- **`rpc.ts`**
  Typed RPC contract shared by the server and TUI parts.
- **`lib/session-hooks.ts`**
  Native V2 request/response/retry/WebSocket hooks.
- **`lib/fetch-patch.ts`**
  Scoped `fetch` fallback for requests not handled by native hooks.
- **`lib/credentials.ts`**
  V2 integration-based credential import and provider connection.
- **`lib/config.ts`**
  Environment variables parser. Scans for `<PROVIDER>_API_KEYS`, `OPENCODE_FAILOVER_KEYS`, `OPENCODE_FAILOVER_PROVIDERS`, and plugin options; loads `.env` files at startup.
- **`lib/state.ts` (KeyPool)**
  The brain. Holds keys, weights, and quarantine timers. Exposes `pick()`, `quarantine()`, `disable()`, `recordSuccess()`, `resetAll()`, and `status()`.
- **`lib/classify.ts`**
  Pure functions parsing HTTP status codes, response bodies, and V2 session error shapes into normalized `ErrorAction`s.
- **`lib/providers.ts`**
  Provider display names, aliases, key masking, and default auth header/scheme per provider.
- **`lib/shared.ts`**
  Atomic, `0600`, masked state file writer/reader.
- **`lib/tui.tsx`**
  TUI part (`@opencode/plugin/tui`): `/keychain` dashboard with model selection, key details, and pool reset.

## Storage and Persistence

The `KeyPool` is in-memory, ensuring speed and zero disk I/O on the hot path.

- A masked summary of keys (with weights and timers) is written to `~/.config/opencode/failover-state.json` (`0600`) for the TUI fallback and debugging.
- Actual API keys supplied via the `keychain-setup` tool are written to the project `.env` (or `OPENCODE_FAILOVER_ENV_FILE`) as `<PROVIDER>_API_KEYS` and `OPENCODE_FAILOVER_KEYS`.
