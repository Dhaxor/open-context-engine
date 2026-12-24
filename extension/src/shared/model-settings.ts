import * as vscode from "vscode";
import { EMBEDDING_MODELS, type EmbeddingConfig } from "../../../src/core/types";

/** Default chat model per LLM provider. */
export function defaultModelFor(provider: string): string {
  if (provider === "anthropic") return "claude-opus-5-6";
  if (provider === "openai") return "gpt-5.4";
  if (provider === "google") return "gemini-helium";
  if (provider === "ollama") return "llama3.1";
  if (provider === "custom") return "";
  return provider;
}

export function llmProviderLabel(provider: string): string {
  return ({ openai: "OpenAI", anthropic: "Anthropic", google: "Google", ollama: "Ollama", custom: "custom endpoint" } as Record<string, string>)[provider] ?? provider;
}

/** Default embedding model per embedding provider. The local default must
 *  download on a fresh machine — jina-embeddings-v2-base-code is gated on
 *  Hugging Face (401 until access is granted), so it is opt-in. */
export const DEFAULT_EMBEDDING_MODEL_BY_PROVIDER: Record<string, string> = {
  openai: "text-embedding-3-small",
  voyage: "voyage-code-3",
  ollama: "nomic-embed-text",
  local: "all-MiniLM-L6-v2",
};

/** A setting's value only if the user set it somewhere — not package.json's default. */
export function explicitSetting<T = string>(cfg: vscode.WorkspaceConfiguration, key: string): T | undefined {
  const i = cfg.inspect<T>(key);
  return i?.workspaceFolderValue ?? i?.workspaceValue ?? i?.globalValue ?? undefined;
}

/**
 * A setting as the user set it, or as the remote machine's own settings do in a
 * WSL, SSH or container window. The rest of the settings that say where the key
 * goes or what may run come with the folder (.vscode/settings.json), which can
 * be someone else's repository. Not scope "machine" in package.json: VS Code
 * then also drops the value from the user's own settings in a WSL, SSH or
 * container window, and the agent would go to the provider's default address
 * instead of the user's proxy without a word.
 */
export function userSetting<T = string>(cfg: vscode.WorkspaceConfiguration, key: string): T | undefined {
  return cfg.inspect<T>(key)?.globalValue ?? undefined;
}

/** What the folder set, if it set anything. */
export function folderSetting<T = string>(cfg: vscode.WorkspaceConfiguration, key: string): T | undefined {
  const i = cfg.inspect<T>(key);
  return i?.workspaceFolderValue ?? i?.workspaceValue ?? undefined;
}

/**
 * The chat model: openContext.llm.model when the user set it, else the
 * provider's default. package.json contributes "gpt-5.4" as the setting's
 * default, so cfg.get() would pair any provider picked in settings.json with
 * an OpenAI model. (The chat's model picker writes provider and model together.)
 */
export function resolveLLMModel(
  cfg: vscode.WorkspaceConfiguration,
  provider: string,
  /** What the model & keys form last saved (ContextService.getLLMSelection). */
  formSelection?: { provider: string; model: string },
): string {
  const set = explicitSetting(cfg, "llm.model");
  if (!set) return defaultModelFor(provider);
  // Still exactly what the form saved for another provider: a leftover from
  // switching llm.provider on its own, not a choice (catches custom IDs such
  // as meta-llama/llama-3-70b that no name pattern can place).
  if (formSelection && set === formSelection.model && formSelection.provider !== provider) {
    return defaultModelFor(provider);
  }
  // A set model that is recognisably another hosted provider's (e.g. gpt-5.4
  // pinned by an earlier save, then llm.provider switched to anthropic) is a
  // leftover, not a choice. `custom` endpoints (OpenRouter and the like) serve
  // every provider's names, so they keep whatever was set.
  const owner = hostedModelOwner(set);
  if (owner && owner !== provider && provider !== "custom") return defaultModelFor(provider);
  return set;
}

/** The hosted provider a model name belongs to, when the name says so. */
function hostedModelOwner(model: string): "openai" | "anthropic" | "google" | undefined {
  // gpt-<digit>, not gpt-: Ollama serves open-weight models named gpt-oss.
  if (/^(gpt-\d|chatgpt-|o\d(-|$))/i.test(model)) return "openai";
  if (/^claude-/i.test(model)) return "anthropic";
  if (/^gemini-/i.test(model)) return "google";
  return undefined;
}

/**
 * The embedding model, by the same rule. A set model the registry knows
 * belongs to another provider is dropped too: it is a leftover from switching
 * only the provider (e.g. voyage-code-3 sent to Ollama). Unknown names are
 * kept — they are custom models for the chosen provider.
 */
export function resolveEmbeddingModel(cfg: vscode.WorkspaceConfiguration, provider: string): string {
  const set = explicitSetting(cfg, "embedding.model");
  const owner = set ? EMBEDDING_MODELS[set]?.provider : undefined;
  if (set && (!owner || owner === provider)) return set;
  return DEFAULT_EMBEDDING_MODEL_BY_PROVIDER[provider] ?? "voyage-code-3";
}

/** The core's config for an embedding provider and model as they are set. */
export function embeddingConfigFor(provider: string, modelKey: string): EmbeddingConfig {
  const info = EMBEDDING_MODELS[modelKey];
  return {
    provider,
    // Registry keys may map to fully-qualified model ids (local ONNX models do).
    model: info?.model ?? modelKey,
    // 0: not known. The core asks a model that runs here for its own.
    dimension: info?.dimension ?? (provider === "openai" ? 1536 : provider === "voyage" ? 1024 : 0),
    batchSize: info?.batchSize ?? (provider === "voyage" ? 32 : 100),
  } as EmbeddingConfig;
}

/** What openContext.embedding.model has to be for the core to use `model`. */
export function embeddingModelSetting(model: string): string {
  return Object.keys(EMBEDDING_MODELS).find(key => EMBEDDING_MODELS[key].model === model) ?? model;
}
