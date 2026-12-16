// TokenRouter free tier outside TokenRouter: registers `tokenrouter` with the live free-model roster.

import type { ExtensionAPI, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent"

const PROVIDER = "tokenrouter"
const ORIGIN = "https://api.tokenrouter.com"
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

type PricingModel = {
  model_name: string
  tags?: string
  quota_type?: number
  model_ratio?: number
  model_price?: number
  supported_endpoint_types?: string[]
}

type PricingCatalog = {
  success?: boolean
  data?: PricingModel[]
  tiered_pricing?: Record<string, unknown>
  candidates_pricing?: Record<string, unknown>
  video_generation_pricing?: Record<string, unknown>
}

type OpenRouterModel = {
  id: string
  name?: string
  context_length?: number
  top_provider?: { context_length?: number; max_completion_tokens?: number | null }
  architecture?: { input_modalities?: string[] }
  supported_parameters?: string[]
}

const positive = (n?: number | null) => (n && n > 0 ? n : undefined)

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { signal: AbortSignal.timeout(12_000) })
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`)
  return (await res.json()) as T
}

// Strip variant suffixes (-free, :free, -1017, …) one at a time until a catalog knows the id.
function baseVariantCandidates(id: string): string[] {
  const candidates: string[] = []
  let current = id
  for (;;) {
    const match = /-(free|\d{4}|\d{8})$/.exec(current) ?? /:free$/.exec(current)
    if (!match) break
    current = current.slice(0, -match[0].length)
    candidates.push(current)
  }
  return candidates
}

async function fetchFreeModels(): Promise<ProviderModelConfig[]> {
  // Pricing feed decides membership; OpenRouter enrichment is best-effort (defaults on failure).
  const [catalog, orPayload] = await Promise.all([
    fetchJson<PricingCatalog>(`${ORIGIN}/api/pricing`),
    fetchJson<{ data?: OpenRouterModel[] }>("https://openrouter.ai/api/v1/models").catch(() => undefined),
  ])
  if (!catalog?.success || !Array.isArray(catalog.data)) {
    throw new Error("TokenRouter pricing catalog returned no model list")
  }

  const orById = new Map<string, OpenRouterModel>()
  for (const model of orPayload?.data ?? []) {
    if (model?.id) orById.set(model.id, model)
  }

  const seen = new Set<string>()
  return catalog.data.flatMap((m): ProviderModelConfig[] => {
    const id = m?.model_name
    if (typeof id !== "string" || seen.has(id)) return []
    seen.add(id)
    if (!/[-:]free$/.test(id)) return []
    // Only the zero-priced token billing scheme.
    if (m.quota_type !== 0 || m.model_ratio !== 0 || m.model_price !== 0) return []
    // Alternate billing schemes can charge despite zero token prices.
    if (Object.hasOwn(catalog.tiered_pricing ?? {}, id)
      || Object.hasOwn(catalog.candidates_pricing ?? {}, id)
      || Object.hasOwn(catalog.video_generation_pricing ?? {}, id)) return []
    const tags = new Set(typeof m.tags === "string"
      ? m.tags.split(/[,，]/).map((t) => t.trim().toLowerCase())
      : [])
    if (!tags.has("text")) return []

    const endpoints = m.supported_endpoint_types
    if (!Array.isArray(endpoints)) return []
    // Completions first: the tested wire for this gateway.
    const api = endpoints.includes("openai") ? "openai-completions"
      : endpoints.includes("openai-response") ? "openai-responses" : undefined
    if (!api) return []

    let enriched = orById.get(id)
    if (!enriched) {
      for (const candidate of baseVariantCandidates(id)) {
        enriched = orById.get(candidate)
        if (enriched) break
      }
    }
    const stripped = enriched !== undefined && enriched.id !== id

    const input = new Set<"text" | "image">(
      (enriched?.architecture?.input_modalities ?? []).filter(
        (t): t is "text" | "image" => t === "text" || t === "image"))
    // Tags under-report modalities; last resort only.
    if (input.size === 0) {
      input.add("text")
      if (tags.has("image")) input.add("image")
    }
    if (!input.has("text")) return []

    const contextWindow = positive(enriched?.top_provider?.context_length)
      ?? positive(enriched?.context_length) ?? 128_000
    // Gateway caps deepseek-1017-free output at 65,536 (verified), below catalog claims.
    const maxTokens = Math.min(positive(enriched?.top_provider?.max_completion_tokens) ?? 32_768, contextWindow)
    const baseName = enriched?.name?.replace(/^[^:]+:\s*/, "")
    const name = !baseName ? id
      : stripped && !baseName.includes("(free)") ? `${baseName} (free)` : baseName

    const params = enriched?.supported_parameters ?? []
    return [{
      id,
      name,
      api,
      reasoning: params.some((p) => p === "reasoning" || p === "reasoning_effort" || p === "include_reasoning" || p === "thinking"),
      input: [...input],
      cost: ZERO_COST,
      contextWindow,
      maxTokens,
    }]
  }).sort((a, b) => a.id.localeCompare(b.id))
}

export default function (pi: ExtensionAPI) {
  pi.registerProvider(PROVIDER, {
    baseUrl: `${ORIGIN}/v1`,
    api: "openai-completions",
    apiKey: "TOKENROUTER_API_KEY",
    authHeader: true,
    fetchDynamicModels: fetchFreeModels,
  })
}
