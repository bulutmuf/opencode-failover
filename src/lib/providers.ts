export interface AuthHeaderConfig {
  header: string
  scheme: string
}

export const PROVIDER_DISPLAY: Record<string, string> = {
  opencode: "OpenCode",
  "opencode-zen": "OpenCode Zen",
  nvidia: "NVIDIA NIM",
  openrouter: "OpenRouter",
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  "google-vertex": "Google Vertex AI",
  "google-vertex-ai": "Google Vertex AI",
  groq: "Groq",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  copilot: "GitHub Copilot",
  "github-copilot": "GitHub Copilot",
  together: "Together AI",
  "together-ai": "Together AI",
  fireworks: "Fireworks AI",
  "fireworks-ai": "Fireworks AI",
  perplexity: "Perplexity",
  anyscale: "Anyscale",
  replicate: "Replicate",
  aws: "AWS Bedrock",
  "amazon-bedrock": "AWS Bedrock",
  azure: "Azure OpenAI",
  cloudflare: "Cloudflare Workers AI",
  "cloudflare-workers-ai": "Cloudflare Workers AI",
  "cloudflare-ai-gateway": "Cloudflare AI Gateway",
}

export const PROVIDER_ALIASES: Record<string, string> = {
  cloudflare: "cloudflare-workers-ai",
  cf: "cloudflare-workers-ai",
  workers: "cloudflare-workers-ai",
  "cloudflare workers": "cloudflare-workers-ai",
  vertex: "google-vertex",
  "google vertex": "google-vertex",
  bedrock: "amazon-bedrock",
  amazon: "amazon-bedrock",
  aws: "amazon-bedrock",
  "amazon bedrock": "amazon-bedrock",
  zen: "opencode-zen",
  "opencode zen": "opencode-zen",
  copilot: "github-copilot",
  "github copilot": "github-copilot",
  "cloudflare gateway": "cloudflare-ai-gateway",
  "cf gateway": "cloudflare-ai-gateway",
  together: "together-ai",
  "together ai": "together-ai",
  fireworks: "fireworks-ai",
  "fireworks ai": "fireworks-ai",
  nim: "nvidia",
  "nvidia nim": "nvidia",
}

export function displayName(id: string): string {
  const normalized = id.toLowerCase()
  return PROVIDER_DISPLAY[normalized] ?? (id.length > 0 ? id.charAt(0).toUpperCase() + id.slice(1) : id)
}

export function resolveProvider(input: string): string {
  const normalized = input.trim().toLowerCase()
  return PROVIDER_ALIASES[normalized] ?? normalized
}

export function maskKey(key: string): string {
  if (!key || key.length <= 7) return "<key>"
  return `${key.slice(0, 4)}...${key.slice(-3)}`
}

export function defaultAuthConfig(providerID: string): AuthHeaderConfig {
  const norm = providerID.trim().toLowerCase()
  if (norm === "anthropic") {
    return { header: "x-api-key", scheme: "" }
  }
  if (norm === "google" || norm === "gemini") {
    return { header: "x-goog-api-key", scheme: "" }
  }
  return { header: "Authorization", scheme: "Bearer" }
}
