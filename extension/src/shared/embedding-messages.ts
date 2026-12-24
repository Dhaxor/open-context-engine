/**
 * What to tell the user when semantic search is off or its provider fails.
 * Text only: the status bar, the notices, the settings page and Index Health
 * all say the same thing from here.
 */

/** Why the chosen embedding provider can't be used, so search runs on keywords. */
export type KeywordReason =
  | { kind: "no-key"; provider: "voyage" | "openai" }
  /** `local` without @huggingface/transformers, which no VSIX contains. */
  | { kind: "local-missing" }
  /** The package is there, but it or its model did not load. */
  | { kind: "local-failed"; error: string };

/** A semantic index this window can't use and left alone (see openIndex). */
export interface KeptIndex {
  /** "provider:model", unless the index is too old to say. */
  builtWith?: string;
}

const PROVIDER_LABELS: Record<string, string> = { voyage: "Voyage", openai: "OpenAI", ollama: "Ollama" };

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

const LOCAL_MISSING = "local embeddings need the @huggingface/transformers package, which this extension does not include";

function why(reason: KeywordReason): string {
  switch (reason.kind) {
    case "no-key": return `no ${providerLabel(reason.provider)} API key is set`;
    case "local-missing": return LOCAL_MISSING;
    case "local-failed": return `local embeddings could not start: ${reason.error}`;
  }
}

const sentence = (text: string): string => text.replace(/[.\s]*$/, ".");
const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const semanticIndex = (kept: KeptIndex): string => `semantic index${kept.builtWith ? ` built with ${kept.builtWith}` : ""}`;

/** The state, for tooltips and the settings page. */
export function describeKeywordSearch(reason: KeywordReason, kept?: KeptIndex): string {
  return sentence(`Keyword-only (BM25) search: ${why(reason)}`)
    + (kept ? ` The ${semanticIndex(kept)} is kept, and a keyword index is used next to it.` : "");
}

/** The state plus every way out of it, for Index Health and the Output channel. */
export function explainKeywordSearch(reason: KeywordReason, kept?: KeptIndex): string {
  const next = reason.kind === "no-key"
    ? "For semantic search, set one (Open Context: Set Embedding API Key) or choose another embedding provider."
    : "For semantic search on this machine, set openContext.embedding.provider to ollama."
      + (reason.kind === "local-missing" ? " Or run `npm install @huggingface/transformers` in your home folder and reload the window." : "");
  return `${describeKeywordSearch(reason, kept)} ${next}`;
}

export interface KeywordNotice {
  message: string;
  action: "Set API Key" | "Choose Provider";
}

/** The one-time notice: what happened, and the one thing to do about it. */
export function keywordNotice(reason: KeywordReason, kept?: KeptIndex): KeywordNotice {
  if (reason.kind !== "no-key") {
    return {
      message: `Open Context: search is using keywords. ${sentence(capitalized(why(reason)))} For free semantic search on your machine, choose Ollama.`
        + (kept ? ` The ${semanticIndex(kept)} is kept.` : ""),
      action: "Choose Provider",
    };
  }
  const label = providerLabel(reason.provider);
  if (kept) {
    // An index from the `oce` CLI or an earlier key. It is only usable with the
    // provider that built it, which may not be the one selected here.
    const builder = kept.builtWith?.split(":")[0];
    const sameProvider = !builder || builder === reason.provider;
    return {
      message: `Open Context: this folder already has a ${semanticIndex(kept)}. It is kept, and search is using a separate keyword index. `
        + (sameProvider ? `To use the semantic one, set the ${label} API key.` : `To use the semantic one, choose ${builder} as the embedding provider.`),
      action: sameProvider ? "Set API Key" : "Choose Provider",
    };
  }
  const other = reason.provider === "openai" ? "Voyage" : "OpenAI";
  return {
    message: `Open Context: search is using keywords. For semantic search, set ${reason.provider === "openai" ? "an" : "a"} ${label} API key, or choose another embedding provider: ${other}, or Ollama for free local embeddings.`,
    action: "Set API Key",
  };
}

/** An embedding failure in terms of what to do. Ollama is the one provider that
 *  fails for lack of setup rather than a key; the rest keep their own message. */
export function explainEmbeddingError(message: string, provider: string, model: string): string {
  if (provider !== "ollama") return message;
  if (/\b404\b.*not found/i.test(message)) return `Ollama does not have the model ${model}. Run "ollama pull ${model}", then try again.`;
  if (/fetch failed|ECONNREFUSED|timeout|timed out/i.test(message)) return `Ollama is not answering. Start it, run "ollama pull ${model}" if you have not yet, then try again.`;
  return message;
}
