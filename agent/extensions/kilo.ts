// Kilo Gateway free tier outside Kilo: registers `kilo-free` with the live free-model roster.

import type { ExtensionAPI, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent"

const PROVIDER = "kilo-free"
const BASE_URL = "https://api.kilo.ai/api/openrouter/v1"
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const HEADERS = {
  "User-Agent": "opencode-kilo-provider",
  "X-KILOCODE-EDITORNAME": "Kilo CLI",
  "HTTP-Referer": "https://kilo.ai/",
  "X-Title": "Kilo Gateway",
}

type KiloModel = {
  id: string
  name?: string
  isFree?: boolean
  mayTrainOnYourPrompts?: boolean
  context_length?: number
  architecture?: { input_modalities?: string[]; output_modalities?: string[] }
  top_provider?: { context_length?: number; max_completion_tokens?: number | null }
  supported_parameters?: string[]
}

const positive = (n?: number | null) => (n && n > 0 ? n : undefined)

async function fetchFreeModels(): Promise<ProviderModelConfig[]> {
  // Stays under omp's 15 s discovery cap so a slow link fails cleanly and keeps the cached roster.
  const res = await fetch(`${BASE_URL}/models`, { headers: HEADERS, signal: AbortSignal.timeout(12_000) })
  if (!res.ok) throw new Error(`Kilo model catalog: HTTP ${res.status}`)
  const { data }: { data: KiloModel[] } = await res.json()

  return data.flatMap((m): ProviderModelConfig[] => {
    if (!m.isFree || !m.architecture?.input_modalities?.includes("text") || !m.architecture.output_modalities?.includes("text")) return []
    const contextWindow = m.top_provider?.context_length ?? m.context_length ?? 128_000
    const maxTokens = Math.min(positive(m.top_provider?.max_completion_tokens) ?? 32_768, contextWindow)
    // Free models are paid for with your prompts unless the catalog says otherwise; flag in the
    // picker instead of hiding them. Missing field counts as training.
    const trains = m.mayTrainOnYourPrompts !== false
    return [{
      id: m.id,
      name: `${m.name ?? m.id}${trains ? " [trains on prompts]" : ""}`,
      api: "openai-completions",
      reasoning: m.supported_parameters?.some((p) => p === "reasoning" || p === "reasoning_effort" || p === "include_reasoning") ?? false,
      input: m.architecture.input_modalities.includes("image") ? ["text", "image"] : ["text"],
      cost: ZERO_COST,
      contextWindow,
      maxTokens,
    }]
  }).sort((a, b) => a.id.localeCompare(b.id))
}

export default function (pi: ExtensionAPI) {
  pi.registerProvider(PROVIDER, {
    baseUrl: BASE_URL,
    apiKey: "anonymous",
    api: "openai-completions",
    headers: HEADERS,
    fetchDynamicModels: fetchFreeModels,
  })
}
