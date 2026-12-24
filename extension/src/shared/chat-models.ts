/**
 * The chat models the model form offers, newest first. Any other id still works
 * when it is typed into openContext.llm.model.
 *
 * scripts/check-preset-models.mjs loads this file directly to look every id up
 * once a week, so import nothing here.
 */
export const CHAT_MODELS: Record<string, string[]> = {
  // Models after gpt-5.4 are left out on purpose: see the openai preset in
  // src/agent/presets.ts.
  openai: ["gpt-5.4", "gpt-5.4-mini"],
  anthropic: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-fable-5-2"],
  google: ["gemini-helium", "gemini-4-neon", "gemini-4-carbon", "gemini-3.8-flash", "gemini-3.5-flash-lite"],
};
