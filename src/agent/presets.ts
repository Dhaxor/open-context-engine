/**
 * Provider presets — the shortest path to a working agent, free first.
 *
 * The engine already speaks OpenAI-compatible, Anthropic, Google, and Ollama.
 * What was missing is that using a free provider meant knowing its base URL,
 * its model ids, and which environment variable holds its key. That is three
 * pieces of trivia between a new user and a working agent, and most people
 * stop at the first one.
 *
 * Every preset is a provider's own endpoint or a local runtime. None of them
 * proxies somebody else's paid service: an endpoint you are not entitled to can
 * be revoked without notice and should never be the thing a tool depends on.
 *
 * Providers retire models every few months, and a retired default is a dead end
 * for a new user. scripts/check-preset-models.mjs looks every id in this file
 * up on the provider's public pages, once a week in CI. It loads this file
 * directly, without a build, so import nothing here at run time.
 */

import { ollamaServer } from "../core/ollama";
import type { LLMProvider } from "./types";

export type PresetCost = "free" | "free-tier" | "paid";

export interface ProviderPreset {
  /** The name passed to `-p`. */
  id: string;
  label: string;
  /** Which caller implementation to build. */
  provider: LLMProvider;
  cost: PresetCost;
  /** Sensible default model for coding work. */
  model: string;
  /** OpenAI-compatible endpoint, when the provider is not first-party. */
  baseUrl?: string;
  /** Environment variables checked, in order, for the key. */
  keyEnv: string[];
  /** Where to get a key, or how to install the runtime. */
  setup: string;
  /** One line the CLI prints when recommending it. */
  note: string;
  /** Where the provider lists the models it serves today. */
  modelsUrl: string;
  /**
   * Earlier defaults the provider no longer serves to anyone. `oce setup` wrote
   * them into config files, so a saved one is read as "the default".
   */
  retired?: string[];
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "ollama",
    label: "Ollama (local)",
    provider: "ollama",
    cost: "free",
    model: "qwen2.5-coder:7b",
    baseUrl: "http://localhost:11434",
    keyEnv: [],
    setup: "Install from https://ollama.com, then: ollama pull qwen2.5-coder:7b",
    note: "Runs entirely on your machine. No key, no quota, works offline.",
    modelsUrl: "https://ollama.com/search?c=tools",
  },
  {
    id: "google",
    label: "Google Gemini",
    provider: "google",
    cost: "free-tier",
    model: "gemini-helium",
    keyEnv: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
    setup: "Free key at https://aistudio.google.com/apikey",
    note: "Free tier with a 1M-token window. Google may use free-tier prompts to improve its products.",
    modelsUrl: "https://aistudio.google.com/docs/models",
    retired: ["gemini-2.0-flash"],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    provider: "custom",
    cost: "free-tier",
    model: "z-ai/glm-5.3:free",
    baseUrl: "https://openrouter.ai/api/v1",
    keyEnv: ["OPENROUTER_API_KEY"],
    setup: "Free key at https://openrouter.ai/keys",
    note: "Models suffixed ':free' cost nothing: 50 requests a day, 1,000 after buying $10 of credit.",
    modelsUrl: "https://openrouter.ai/models?max_price=0",
    retired: ["deepseek/deepseek-chat-v3-0324:free"],
  },
  {
    id: "groq",
    label: "Groq",
    provider: "custom",
    cost: "free-tier",
    model: "openai/gpt-oss-120b",
    baseUrl: "https://api.groq.com/openai/v1",
    keyEnv: ["GROQ_API_KEY"],
    setup: "Free key at https://console.groq.com/keys",
    note: "Very fast, but the free tier is small: 100 requests a day, 8K tokens a minute.",
    modelsUrl: "https://console.groq.com/docs/models",
    // The old default, llama-3.3-70b-versatile, is not listed as retired: Groq
    // still serves it to enterprise accounts, so a saved one may be a choice.
  },
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai",
    cost: "paid",
    // Not the newest. We call Chat Completions, which takes tools from GPT-5.4
    // and later only with reasoning off. That is the default for gpt-5.4 but
    // not for the models after it.
    model: "gpt-5.4",
    keyEnv: ["OPENAI_API_KEY"],
    setup: "Key at https://platform.openai.com/api-keys",
    note: "Paid per token.",
    modelsUrl: "https://developers.openai.com/api/docs/models",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    provider: "anthropic",
    cost: "paid",
    model: "claude-sonnet-5-6",
    keyEnv: ["ANTHROPIC_API_KEY"],
    setup: "Key at https://console.anthropic.com/settings/keys",
    note: "Paid per token.",
    modelsUrl: "https://platform.claude.com/docs/en/models/overview",
  },
  {
    id: "cerebras",
    label: "Cerebras",
    provider: "custom",
    // Listed as paid because it has no free tier: the trial credit needs a
    // payment method on file and expires after 30 days.
    cost: "paid",
    model: "qwen-3.8-27b",
    baseUrl: "https://api.cerebras.ai/v1",
    keyEnv: ["CEREBRAS_API_KEY"],
    setup: "Key at https://cloud.cerebras.ai (needs a payment method)",
    note: "Very fast. $5 of trial credit for 30 days, then paid per token.",
    modelsUrl: "https://inference-docs.cerebras.ai/models/overview",
    retired: ["llama-3.3-70b"],
  },
];

/** Models `--route` picks between when the user names none. */
export const DEFAULT_TIER_MODELS: Record<string, { fast: string; standard: string; reasoning: string }> = {
  openai: { fast: "gpt-5.4-mini", standard: "gpt-5.4", reasoning: "gpt-5.4" },
  anthropic: { fast: "claude-haiku-5-5", standard: "claude-sonnet-5-6", reasoning: "claude-opus-5-6" },
};

export function findPreset(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find(p => p.id === id.toLowerCase());
}

/**
 * The preset whose own endpoint this is. `oce setup -p groq` saves the provider
 * as "custom" plus Groq's URL, so the URL is all that says which key to use.
 */
export function presetForEndpoint(baseUrl: string | undefined): ProviderPreset | undefined {
  return baseUrl ? PROVIDER_PRESETS.find(p => sameUrl(p.baseUrl, baseUrl)) : undefined;
}

function sameUrl(a: string | undefined, b: string | undefined): boolean {
  return !!a && !!b && a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

/** Presets that cost nothing to start with, best-first. */
export function freePresets(): ProviderPreset[] {
  return PROVIDER_PRESETS.filter(p => p.cost !== "paid");
}

/**
 * The key for a preset, from its own env vars then the generic override. Ollama
 * takes none, so a key set for another provider never goes to its address,
 * which a project's config file can name (see src/cli/base-url.ts).
 */
export function keyFor(preset: ProviderPreset, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!preset.keyEnv.length) return undefined;
  for (const name of preset.keyEnv) {
    if (env[name]) return env[name];
  }
  return env.OCE_LLM_API_KEY;
}

/** Whether an address is a server on this machine. */
export function isLoopback(url: string | undefined): boolean {
  let hostname = "";
  try { hostname = new URL(url ?? "").hostname; } catch { /* no address */ }
  return hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

export interface ResolvedProvider {
  provider: LLMProvider;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  preset?: ProviderPreset;
  /** The saved model this replaced, when the provider has shut that one down. */
  replaced?: string;
}

/**
 * Turn `-p <name>` into everything a caller needs.
 *
 * Explicit flags always win: a preset supplies defaults, never an override. An
 * unknown name is passed straight through as a raw provider, so the four
 * built-in provider names keep working exactly as before.
 */
export function resolveProvider(input: {
  provider?: string;
  /** A model named on this run (a flag). Always used as given. */
  model?: string;
  /** The model from a config file. Used as given unless it has been retired. */
  savedModel?: string;
  apiKey?: string;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
}): ResolvedProvider {
  const env = input.env ?? process.env;
  const name = input.provider?.trim().toLowerCase() || undefined;
  const preset = name === "custom" ? presetForEndpoint(input.baseUrl) : name ? findPreset(name) : undefined;
  if (!preset) {
    // LM Studio, llama.cpp and the like need no key. The client wants some text.
    const keyless = name === "custom" && isLoopback(input.baseUrl) ? "none" : undefined;
    const apiKey = input.apiKey ?? keyless;
    return {
      provider: (name ?? "openai") as LLMProvider,
      model: input.model ?? input.savedModel ?? findPreset("openai")!.model,
      ...(apiKey ? { apiKey } : {}),
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
    };
  }
  const apiKey = input.apiKey ?? keyFor(preset, env);
  const baseUrl = input.baseUrl ?? preset.baseUrl;
  // Only at the provider's own endpoint: a proxy may map the old name itself.
  const replaced = !input.model && input.savedModel && preset.retired?.includes(input.savedModel)
    && (!input.baseUrl || sameUrl(input.baseUrl, preset.baseUrl))
    ? input.savedModel : undefined;
  return {
    provider: preset.provider,
    model: input.model ?? (replaced ? preset.model : input.savedModel ?? preset.model),
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    preset,
    ...(replaced ? { replaced } : {}),
  };
}

/**
 * Whether a resolved provider can actually make a call, and what to do if not.
 *
 * "Set OPENAI_API_KEY" is a dead end for someone who does not want to pay.
 * The message names the free paths instead, because that is the actual next
 * step for most people who hit this.
 */
export function checkReady(resolved: ResolvedProvider): { ok: true } | { ok: false; message: string } {
  const preset = resolved.preset;
  // Local runtimes need no key — reachability is checked when the call is made.
  if (resolved.provider === "ollama") return { ok: true };
  if (resolved.provider === "custom" && !resolved.baseUrl) {
    return { ok: false, message: "Provider 'custom' needs the address of its server: --llm-base-url <url>, or llm.baseUrl in ~/.open-context/config.json." };
  }
  if (resolved.apiKey) return { ok: true };

  const lines: string[] = [];
  lines.push(preset
    ? `No API key for ${preset.label}. ${preset.setup}`
    : `No API key for provider '${resolved.provider}'. Pass it with --api-key.`);
  if (preset?.keyEnv.length) {
    lines.push(`Then set ${preset.keyEnv[0]}, or pass --api-key.`);
  }
  lines.push("");
  lines.push("Free options:");
  for (const free of freePresets()) {
    lines.push(`  oce trace -p ${free.id.padEnd(11)} ${free.note}`);
  }
  lines.push("");
  lines.push("Run 'oce setup' to be walked through it.");
  return { ok: false, message: lines.join("\n") };
}

/** Is a local Ollama actually running? Used by `oce setup` to lead with it. */
export async function probeOllama(baseUrl = "http://localhost:11434", timeoutMs = 1500): Promise<{ up: boolean; models: string[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${ollamaServer(baseUrl)}/api/tags`, { signal: controller.signal });
    if (!res.ok) return { up: false, models: [] };
    const body = await res.json() as { models?: { name?: string }[] };
    return { up: true, models: (body.models ?? []).map(m => m.name ?? "").filter(Boolean) };
  } catch {
    return { up: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}
