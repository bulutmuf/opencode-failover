# opencode-failover

[OpenCode](https://opencode.ai) plugin for automatic API-key failover and rotation across multiple provider keys.

<p>
  <a href="https://www.npmjs.com/package/opencode-failover"><img src="https://img.shields.io/npm/v/opencode-failover?style=flat-square&color=blue" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/opencode-failover"><img src="https://img.shields.io/npm/dm/opencode-failover?style=flat-square&color=blue" alt="npm downloads"></a>
  <img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License">
  <a href="https://github.com/bulutmuf/opencode-failover/stargazers"><img src="https://img.shields.io/github/stars/bulutmuf/opencode-failover?style=flat-square" alt="Stars"></a>
  <img src="https://img.shields.io/badge/TypeScript-5.9-blue?style=flat-square&logo=typescript" alt="TypeScript">
  <img src="https://img.shields.io/badge/Bun-1.0+-FBF0DF?style=flat-square&logo=bun" alt="Bun">
  <img src="https://img.shields.io/badge/OpenCode-2.0+-FF6B35?style=flat-square" alt="OpenCode">
  <a href="https://github.com/bulutmuf/opencode-failover/issues"><img src="https://img.shields.io/github/issues/bulutmuf/opencode-failover?style=flat-square" alt="Issues"></a>
  <img src="https://img.shields.io/badge/Test-90-orange?style=flat-square" alt="Tests">
</p>

<p align="center">
<a href="https://github.com/bulutmuf/opencode-failover/raw/main/assets/demo.mp4">
  <img src="https://github.com/bulutmuf/opencode-failover/raw/main/assets/demo.png" alt="opencode-failover demo (click to play)" width="800">
</a>
</p>

**opencode-failover** is a [OpenCode](https://opencode.ai) plugin that automatically rotates API keys across multiple provider credentials. When a key hits a rate limit, the plugin quarantines it and switches to the next available key -- zero downtime, zero manual intervention.

- Multiple keys per provider with weighted round-robin distribution
- Automatic quarantine on [rate-limit (429)](#error-classification) with [exponential backoff](#quarantine-schedule)
- Key rotation on quota, billing and workspace errors, permanent disable only on auth/permission failures ([401, non-workspace 403](#error-classification))
- Works with [NVIDIA NIM](https://build.nvidia.com), [OpenRouter](https://openrouter.ai), [Anthropic](https://console.anthropic.com), [OpenAI](https://platform.openai.com), and any OpenCode-compatible provider
- Built on the native OpenCode V2 plugin API and session hooks

> **OpenCode V1 users:** the V1-compatible line is `opencode-failover@^2.0.7`. Version 3.x targets OpenCode V2 only.

## Quick Start

```bash
opencode plugin add opencode-failover
```

Set your API keys. Ask the LLM in the TUI (natural language):

> Add these NVIDIA API keys for failover rotation: nvapi-xxx, nvapi-yyy, nvapi-zzz

The plugin saves keys to `.env` and activates automatically.

Or create `.env` manually:

```bash
NVIDIA_API_KEYS="nvapi-xxx,nvapi-yyy,nvapi-zzz"
```

Restart OpenCode. The plugin activates automatically and begins rotating keys.

## Quick Prompt (copy & paste)

Open the opencode TUI and send this to the LLM:

```
Add these NVIDIA API keys for failover rotation: nvapi-key1, nvapi-key2, nvapi-key3
```

The plugin saves them to `.env`. Works immediately in the current session.

To check key status later, ask:

```
Show me the keychain status
```

To remove keys:

```
Remove all NVIDIA API keys from the keychain
```

Or remove a specific key:

```
Remove nvapi-key1 from NVIDIA
```

Most LLM providers enforce per-key rate limits. When you hit the limit, requests fail and you are stuck waiting.

opencode-failover solves this by:

- **Rotating** to the next available key on rate-limit (429)
- **Quarantining** exhausted keys with exponential backoff (60s to 300s)
- **Disabling** permanently on auth failure (401/403)
- **Recovering** quarantined keys automatically when their timer expires

One provider, multiple keys, zero downtime.

## Features

- Weighted round-robin key rotation
- Exponential backoff quarantine (60s, 120s, 240s, 300s cap)
- `retry-after` header respect (milliseconds, seconds, HTTP-date formats)
- Permanent disable on auth errors (401/403) and billing errors (402)
- Temporary quarantine on server errors (5xx)
- Rate-limit pattern detection ([Anthropic](https://docs.anthropic.com), [OpenAI](https://platform.openai.com/docs), and generic patterns)
- [`keychain-status`](#tools-llm-natural-language) tool for real-time key monitoring
- [/keychain slash command](#tui-dashboard) for live key status in the TUI
- Debug logging via `OPENCODE_FAILOVER_DEBUG=1`
- Works with any [OpenCode](https://opencode.ai)-compatible provider

## Installation

### Option 1: OpenCode CLI (recommended)

```bash
opencode plugin add opencode-failover
```

This installs the package and updates your [`opencode.json`](https://opencode.ai/docs/config) automatically.

### Option 2: npm

```bash
npm install opencode-failover
```

Then add to your `opencode.json(c)`:

```json
{
  "plugins": ["opencode-failover"]
}
```

### Option 3: Local development

```bash
git clone https://github.com/bulutmuf/opencode-failover.git
cd opencode-failover
bun install
```

Then configure OpenCode to load it from the source directory. V2 local plugin paths must be directories, so point at the repository root. Add to your `opencode.json(c)`:

```json
{
  "plugins": ["/path/to/opencode-failover"]
}
```

## Configuration

### Environment variables

**Single provider** (comma-separated keys):

```bash
export NVIDIA_API_KEYS="nvapi-key1,nvapi-key2,nvapi-key3"
```

**Multiple providers** (JSON):

```bash
export OPENCODE_FAILOVER_PROVIDERS='{
  "nvidia": {
    "keys": ["nvapi-key1", "nvapi-key2", "nvapi-key3"],
    "scheme": "Bearer"
  },
  "openrouter": {
    "keys": ["sk-or-key1", "sk-or-key2"],
    "header": "Authorization"
  }
}'
```

### opencode.json options

```json
{
  "plugins": [
    {
      "package": "opencode-failover",
      "options": {
        "providers": {
          "nvidia": {
            "keys": ["nvapi-key1", "nvapi-key2", "nvapi-key3"],
            "scheme": "Bearer"
          },
          "openrouter": {
            "keys": ["sk-or-key1", "sk-or-key2"],
            "header": "Authorization"
          }
        }
      }
    }
  ]
}
```

### Config options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `keys` | `string[]` | required | API keys for this provider |
| `header` | `string` | `"Authorization"` | HTTP header to inject |
| `scheme` | `string` | `"Bearer"` | Header value prefix |
| `weight` | `Record<string, number>` | `{}` | Per-key rotation weights |

### Precedence

For each provider, the first match wins:

1. `OPENCODE_FAILOVER_PROVIDERS` env (full JSON provider config)
2. `<PROVIDER>_API_KEYS` env and `OPENCODE_FAILOVER_KEYS` env, merged (header/scheme/weight from `opencode.json` options when present)
3. `opencode.json` plugin options only

`.env` files are loaded at startup from `~/.env`, `~/.config/opencode/.env`, the project `.env`, and `OPENCODE_FAILOVER_ENV_FILE` (in that order, later files override earlier ones). Already-set shell environment variables always win over `.env` values.

## How It Works

```
Request    -->  OpenCode V2 session hook (http.request)
             -->  Matches the provider from the request model
             -->  Picks next key (weighted round-robin)
             -->  Sets the provider auth header (Authorization / x-api-key / x-goog-api-key)
             -->  OpenCode makes LLM call
             -->  Success? Record success, done.
             -->  Error?   http.response / retry hook classifies:
                    429 / quota      -->  Quarantine key (retry-after or exponential backoff)
                    401              -->  Disable key permanently
                    402              -->  Quarantine key (bounded backoff, recovers when credits return)
                    403 workspace    -->  Rotate key
                    5xx              -->  Quarantine key temporarily
             -->  retry hook forces a fast retry with the next key when one is available
             -->  Quarantined keys auto-release when timer expires
```

A `fetch` patch remains installed as a scoped fallback for providers that bypass the session hooks. It skips any request already handled by the native hooks.

### Error classification

| Error | Action | Behavior |
|-------|--------|----------|
| [429](https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/429) | Quarantine | Exponential backoff: 60s, 120s, 240s, 300s cap |
| [401](https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/401) | Disable | Permanent, requires manual re-enable |
| [402](https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/402) | Quarantine | Bounded backoff, recovers automatically when credits return |
| [403](https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/403) workspace mismatch | Rotate | Key belongs to another workspace, rotate |
| [403](https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/403) other | Disable | Key lacks permissions |
| [5xx](https://developer.mozilla.org/en-US/docs/Web/HTTP/Status#server_error_responses) | Quarantine | Temporary, same backoff as 429 |
| Rate-limit pattern | Quarantine | Detected in body/message text (`FreeUsageLimitError`, `QuotaExceeded`, ...) |
| Overload pattern | Quarantine | 2s backoff (ResourceExhausted) |
| Other | Ignore | No action taken |

### Quarantine schedule

| Consecutive errors | Quarantine duration |
|-------------------|-------------------|
| 1 | 60 seconds |
| 2 | 120 seconds |
| 3 | 240 seconds |
| 4+ | 300 seconds (cap) |

If the provider returns a `retry-after` header, that value overrides the schedule.

## Tools (LLM natural language)

These are tools the LLM can call. Say them in natural language:

| Tool | What to say | Description |
|------|-------------|-------------|
| `keychain-setup` | "Add these API keys for nvidia: key1, key2" | Save API keys for a provider to `.env` (appends to existing) |
| `keychain-remove` | "Remove all nvidia API keys" or "Remove key1 from nvidia" | Remove all or specific API keys for a provider from `.env` |
| `keychain-status` | "Show me the keychain status" | Show all configured keys, their status, weights, and retry timers |
| `keychain-reset` | "Reset the keychain" | Reset all quarantined keys back to active state immediately |

Example output:

```
## nvidia
  [active]   nvap...abc -- weight: 2x
  [QUAR]     nvap...def -- until: 2026-07-04T12:35:00.000Z (60s backoff, error #1: Rate limited)
  [DISABLED] nvap...ghi -- reason: Auth failed (401)
  ### Summary: 1 active, 1 quarantined, 1 disabled
```

## TUI Dashboard

Type `/keychain` in the prompt (or `/failover`, `/opencode-failover`) to open the keychain dashboard.

The dashboard displays live key counts and allows you to instantly search and select models from all your configured providers, switching the current session with `session.switchModel`.

Footer actions inside the model picker:

- `ctrl+i` - key details (masked keys, quarantine timers, error reasons)
- `ctrl+r` - reset quarantined and disabled keys

The dashboard is read-only for key management - use LLM tools (`keychain-setup`/`keychain-remove`) for that.

Live pool state and failover notices reach the TUI through the plugin RPC contract (`./rpc`). If RPC is unavailable, the TUI falls back to the masked `~/.config/opencode/failover-state.json`.

The server part also registers `/keychain-status` and `/keychain-reset` commands, which print their output as a synthetic message without starting an LLM turn.

## Supported Providers

Works with any provider that uses API key authentication:

| Provider | Env var | Default scheme | Aliases |
|----------|---------|----------------|---------|
| [NVIDIA NIM](https://build.nvidia.com) | `NVIDIA_API_KEYS` | Bearer | `nim` |
| [OpenRouter](https://openrouter.ai) | `OPENROUTER_API_KEYS` | Bearer | |
| [Anthropic](https://console.anthropic.com) | `ANTHROPIC_API_KEYS` | `x-api-key` | |
| [OpenAI](https://platform.openai.com) | `OPENAI_API_KEYS` | Bearer | |
| [Google](https://ai.google.dev) | `GOOGLE_API_KEYS` | `x-goog-api-key` | |
| Cloudflare Workers AI | `CLOUDFLARE_WORKERS_AI_API_KEYS` | Bearer | `cf`, `cloudflare` |
| Any custom | `<PROVIDER>_API_KEYS` | Bearer | |

> **Note**: For Cloudflare Workers AI, you must provide your Account ID as well: `Add this cloudflare key: xxx with account_id: yyy`.

The provider ID must match the `providerID` used in your [OpenCode model configuration](https://opencode.ai/docs/config).

## Development

```bash
git clone https://github.com/bulutmuf/opencode-failover.git
cd opencode-failover
bun install
bun test
```

### Debug mode

```bash
OPENCODE_FAILOVER_DEBUG=1 opencode
```

Logs key injection, quarantine decisions, and provider pool initialization.

### Project structure

```
src/
  index.ts            V2 server entrypoint: Plugin.define, tools, commands, RPC
  rpc.ts              Typed ./rpc contract: pool state, reset, notice/stateChanged events
  lib/
    config.ts         Env + options parser
    state.ts          KeyPool: rotation, quarantine, backoff
    classify.ts       Error classifier: status/body -> action
    credentials.ts    V2 integration/credential bootstrap
    session-hooks.ts  Native V2 http.request / http.response / retry hooks
    fetch-patch.ts    Scoped fetch fallback (skips hook-handled requests)
    providers.ts      Provider names, aliases, auth header defaults
    shared.ts         Masked state file (~/.config/opencode/failover-state.json)
    tui.tsx           TUI dashboard: /keychain slash command
  index.test.ts       Server entrypoint, tools, commands, RPC
  tui.test.ts         TUI keymap, dialogs, model switch, RPC fallback
  state.test.ts       Key pool rotation, quarantine, weights
  classify.test.ts    Error classification table
  config.test.ts      Env and options parsing
  credentials.test.ts V2 credential import/connect
  fetch-patch.test.ts Scoped fallback interception
  session-hooks.test.ts Native hook failover behavior
documents/
  00-architecture.md
  01-error-patterns.md
  02-quarantine-strategy.md
  03-decisions.md
  04-provider-guides.md
  05-troubleshooting.md
  06-security.md
  07-changelog.md
  08-contributing.md
  09-faq.md
```

## Architecture

See [`documents/`](documents/) for detailed Architecture Decision Records:

| Document | Description |
|----------|-------------|
| [Architecture Overview](documents/00-architecture.md) | Hook surface, module layout, OpenCode integration |
| [Error Classification](documents/01-error-patterns.md) | Decision table, pattern matching, retry-after parsing |
| [Quarantine Strategy](documents/02-quarantine-strategy.md) | Exponential backoff, cap, recovery semantics |
| [Design Decisions](documents/03-decisions.md) | Naming, scope, config precedence, distribution |
| [Provider Guides](documents/04-provider-guides.md) | Per-provider setup (NVIDIA, OpenRouter, Anthropic, OpenAI, custom) |
| [Troubleshooting](documents/05-troubleshooting.md) | Common issues, debug mode, key status inspection |
| [Security](documents/06-security.md) | Key masking, env safety, production risks |
| [Changelog](documents/07-changelog.md) | Full version history |
| [Contributing](documents/08-contributing.md) | Dev setup, commit format, test rules, PR flow |
| [FAQ](documents/09-faq.md) | Provider compatibility, edge cases, debugging |

## Contributing

Contributions are welcome. Please open an [issue](https://github.com/bulutmuf/opencode-failover/issues) or submit a [pull request](https://github.com/bulutmuf/opencode-failover/pulls).

## License

This project is licensed under the [MIT License](LICENSE).

Copyright (c) 2026 [bulutmuf](https://github.com/bulutmuf)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

---

<p align="center">
  Built for <a href="https://opencode.ai">OpenCode</a>
</p>
