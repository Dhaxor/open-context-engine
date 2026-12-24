/**
 * What to say when a provider does not serve the model it was asked for.
 *
 * Models are retired every few months, so a config that worked in spring fails
 * in autumn with a 404 whose text differs per provider. That is a one-minute
 * fix for someone who is told three things: which model, how to pick another,
 * and where the provider lists the current ones.
 */

import { findPreset, presetForEndpoint } from "./presets";
import { LLMProvider } from "./types";

export interface ModelRequest {
  provider: LLMProvider;
  model: string;
  baseUrl?: string;
}

/** The provider answered, and the answer was that it has no such model. */
export class ModelNotFoundError extends Error {
  readonly status?: number;
  constructor(message: string, readonly model: string, cause: unknown) {
    super(message, { cause });
    this.name = "ModelNotFoundError";
    this.status = (cause as any)?.status;
  }
}

/**
 * Not every 404 is a missing model: a wrong base URL is one too, and so is
 * OpenRouter refusing a free model because of the account's privacy settings.
 * So a 404 counts only when the answer names the model. The exception is a free
 * OpenRouter model that was withdrawn: the answer names the paid one instead.
 */
export function isMissingModel(err: unknown, model: string): boolean {
  const e = err as any;
  const code = String(e?.code ?? "");
  if (code === "model_not_found" || code === "model_decommissioned") return true;
  const text = String(e?.message ?? "");
  if (/model_not_found|model_decommissioned/.test(text)) return true;
  const status = e?.status ?? e?.statusCode;
  if (status === 404 && /model is unavailable for free/i.test(text)) return true;
  const name = model.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!new RegExp(`(?<!\\w)${name}(?!\\w)`).test(text)) return false;
  return status === 404 || status === 410
    || (status === 400 && /decommissioned|not a valid model|does not exist|no longer (available|supported)/i.test(text));
}

/**
 * Turn a missing-model failure into its explanation; anything else comes back
 * unchanged. `howToChange` is the surface's own way to pick a model: a flag in
 * the terminal, a setting in VS Code.
 */
export function explainModelError(err: unknown, request: ModelRequest, howToChange?: string): unknown {
  const { provider, model, baseUrl } = request;
  if (!isMissingModel(err, model)) return err;
  const preset = provider === "custom" ? presetForEndpoint(baseUrl) : findPreset(provider);
  const lines = provider === "ollama"
    ? [`Ollama does not have the model "${model}". To download it: ollama pull ${model}`]
    : [`${preset?.label ?? baseUrl ?? provider} does not offer the model "${model}" to your key. It may have been shut down.`];
  if (howToChange) lines.push(howToChange);
  if (preset) lines.push(`Current models: ${preset.modelsUrl}`);
  return new ModelNotFoundError(lines.join("\n"), model, err);
}
