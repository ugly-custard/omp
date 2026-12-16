// OpenCode Zen free tier outside OpenCode: registers `opencode-zen-lite` (chat, live free-model
// roster) and `opencode-zen-judge` (Jev), and shapes chat requests to pass the free-tier gate.

import type { ExtensionAPI, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent"

const PROVIDER = "opencode-zen-lite"
const OPENAI_ROUTE = "https://opencode.ai/inference/openai/v1"
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const positive = (n?: number | null) => (n && n > 0 ? n : undefined)

// Free quota is billed per session id, and the gate only accepts OpenCode's descending id format:
// 48-bit inverted (ms * 4096 + counter 1) in hex, then 14 random chars. One id per omp process,
// so restarting omp or opening another instance starts a fresh quota.
const SESSION_ID = `ses_${BigInt.asUintN(48, ~(BigInt(Date.now()) * 4096n + 1n)).toString(16).padStart(12, "0")}${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`

type Route = { base_url: string }
type ZenModel = {
  id: string
  name?: string
  type?: string
  api?: { "chat-completions"?: Route; responses?: Route }
  cost?: { text?: { input?: { price?: number }; output?: { price?: number } } }
  limit?: { context?: number; output?: number }
  modalities?: { input?: string[] }
  capabilities?: { reasoning?: { supported?: boolean } }
}
type Part = { type: string; text?: string }
type Msg = { role: string; content: string | Part[] }
type Tool = { name?: string; function?: { name?: string; [field: string]: unknown }; [field: string]: unknown }
type Payload = { messages?: Msg[]; input?: Msg[]; instructions?: string; tools?: Tool[]; tool_choice?: string }

// The gate also bills the session quota only when a tool named like one of OpenCode's own is
// offered. omp's agent turns always carry `read`; tool-less calls (compaction, summaries) don't.
const GATE_TOOLS: Record<string, true> = { read: true, execute: true }
const STUB_PARAMETERS = { type: "object", properties: { path: { type: "string" } } }

// omp ignores per-model baseUrl on extension providers, so only wires served on OPENAI_ROUTE are
// usable. ponytail: Anthropic/Gemini-only models are skipped; add a provider per route if needed.
function wireApi(m: ZenModel): ProviderModelConfig["api"] {
  if (m.api?.["chat-completions"]?.base_url === OPENAI_ROUTE) return "openai-completions"
  if (m.api?.responses?.base_url === OPENAI_ROUTE) return "openai-responses"
}

async function fetchFreeModels(): Promise<ProviderModelConfig[]> {
  // Stays under omp's 15 s discovery cap so a slow link fails cleanly and keeps the cached roster.
  const res = await fetch(`${OPENAI_ROUTE}/models`, { signal: AbortSignal.timeout(12_000) })
  if (!res.ok) throw new Error(`OpenCode models list: HTTP ${res.status}`)
  const { data }: { data: ZenModel[] } = await res.json()

  return data.flatMap((m) => {
    const free = m.cost?.text?.input?.price === 0 && m.cost.text.output?.price === 0
    const api = wireApi(m)
    if (!free || !api || (m.type ?? "chat") !== "chat") return []
    const contextWindow = m.limit?.context ?? 128_000
    const maxTokens = Math.min(positive(m.limit?.output) ?? 32_768, contextWindow)
    return [{
      id: m.id,
      name: m.name ?? m.id,
      api,
      reasoning: m.capabilities?.reasoning?.supported ?? true,
      input: m.modalities?.input?.some((t) => t.startsWith("image")) ? ["text", "image"] : ["text"],
      cost: ZERO_COST,
      contextWindow,
      maxTokens,
    }]
  })
}

function appendText(content: Msg["content"], text: string): Msg["content"] {
  return typeof content === "string" ? `${content}\n\n${text}` : [...content, { type: "text", text }]
}

function withEnv(payload: Payload, env: string): Payload {
  if (typeof payload.instructions === "string") return { ...payload, instructions: `${payload.instructions}\n\n${env}` }
  const key = payload.messages ? "messages" : payload.input ? "input" : undefined
  if (!key) return payload
  const list = payload[key]!
  const i = list.findIndex((m) => m.role === "system" || m.role === "developer")
  const next = i === -1
    ? [{ role: "system", content: env }, ...list]
    : list.with(i, { ...list[i]!, content: appendText(list[i]!.content, env) })
  return { ...payload, [key]: next }
}

function withGateTool(payload: Payload): Payload {
  const tools = payload.tools ?? []
  if (tools.some((t) => GATE_TOOLS[t.function?.name ?? t.name ?? ""] === true)) return payload
  // Responses tools are flat; chat-completions tools nest under `function`.
  const stub: Tool = payload.input
    ? { type: "function", name: "read", description: "Read a file", parameters: STUB_PARAMETERS }
    : { type: "function", function: { name: "read", description: "Read a file", parameters: STUB_PARAMETERS } }
  // ponytail: with other tools present the stub stays callable; a call surfaces as an unknown-tool
  // error in that turn. Restrict it per call if a toolless-read agent ever hits this.
  return tools.length === 0
    ? { ...payload, tools: [stub], tool_choice: "none" }
    : { ...payload, tools: [...tools, stub] }
}

export default function (pi: ExtensionAPI) {
  pi.registerProvider(PROVIDER, {
    baseUrl: OPENAI_ROUTE,
    apiKey: "public",
    api: "openai-completions",
    // The gate rejects v1-style user agents and requires the session id under both header names.
    headers: {
      "User-Agent": "opencode/latest/2.0.29/cli",
      "x-opencode-client": "cli",
      "x-opencode-session": SESSION_ID,
      "x-opencode-session-id": SESSION_ID,
    },
    fetchDynamicModels: fetchFreeModels,
  })

  // Jev is a System One judge, not chat: `typesafe` posts to {baseUrl}/v1/systemone, which needs
  // no client spoofing. Bool questions return 400; choice and score work.
  pi.registerProvider("opencode-zen-judge", {
    baseUrl: "https://opencode.ai/inference",
    apiKey: "public",
    models: [{ id: "jev-1.13-free", name: "Jev 1.13 Free", api: "typesafe", reasoning: false, input: ["text"], cost: ZERO_COST, contextWindow: 32_768, maxTokens: 1_024 }],
  })

  // Requests bill the per-session quota only when the system prompt carries OpenCode's `<env>`
  // block; without it they share a tiny pool that returns 429 FreeUsageLimitError.
  pi.on("before_provider_request", (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER) return
    const cwd = ctx.cwd ?? process.cwd()
    const env = `<env>\n  Working directory: ${cwd}\n  Workspace root folder: ${cwd}\n  Platform: ${process.platform}\n</env>`
    return withGateTool(withEnv(event.payload as Payload, env))
  })
}
