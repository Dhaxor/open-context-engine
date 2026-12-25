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
  | { kind: "local-failed"; error: string }
  | { kind: "ollama-off"; model: string }
  /** Ollama runs, but the model was never pulled. */
  | { kind: "ollama-no-model"; model: string }
  | { kind: "ollama-failed"; model: string; error: string }
  /** Nothing is missing, but a window that indexes only when asked has found a
   *  keyword index. */
  | { kind: "not-built" }
  /** Nothing is missing, but the index of this folder is for other settings,
   *  and the user has not asked to replace it. Mostly `oce index` built it.
   *  `building`: another process is at work on it now. */
  | { kind: "rebuilt"; building?: boolean };

/** A semantic index this window can't use and left alone (see openIndex). */
export interface KeptIndex {
  /** "provider:model", unless the index is too old to say. */
  builtWith?: string;
  /** The embedding settings that open it as it is. Any others clear it.
   *  Absent when this extension has none that do. */
  opensWith?: { provider: string; model: string };
  /** Which of those differ from the settings now. */
  change?: { provider?: string; model?: string };
}

const PROVIDER_LABELS: Record<string, string> = { voyage: "Voyage", openai: "OpenAI", ollama: "Ollama" };

export function providerLabel(provider: string): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

export function takesEmbeddingKey(provider: string): boolean {
  return provider === "voyage" || provider === "openai";
}

export function noEmbeddingKeyNeeded(provider: string): string {
  return `The embedding provider ${provider} needs no API key, so nothing was saved. To use one, set openContext.embedding.provider to voyage or openai first.`;
}

const LOCAL_MISSING = "local embeddings need the @huggingface/transformers package, which this extension does not include";
const INSTALL_LOCAL = "run `npm install @huggingface/transformers` in your home folder and reload the window";

function why(reason: KeywordReason): string {
  switch (reason.kind) {
    case "no-key": return `no ${providerLabel(reason.provider)} API key is set`;
    case "local-missing": return LOCAL_MISSING;
    case "local-failed": return `local embeddings could not start: ${reason.error}`;
    case "ollama-off": return "Ollama is not answering";
    case "ollama-no-model": return `Ollama does not have the model ${reason.model}`;
    case "ollama-failed": return `Ollama could not embed a test text: ${reason.error}`;
    case "not-built": return "the semantic index of this folder is not built yet";
    case "rebuilt": return reason.building ? "another process, such as oce index, is building the index of this folder"
      : "the index of this folder was built with other settings, for example by oce index";
  }
}

/** What makes Ollama usable, when the user can do it. */
function ollamaFix(reason: KeywordReason): string | undefined {
  if (reason.kind === "ollama-off") return `start Ollama, run "ollama pull ${reason.model}" if you have not yet, then run "Open Context: Index Workspace"`;
  if (reason.kind === "ollama-no-model") return `run "ollama pull ${reason.model}", then "Open Context: Index Workspace"`;
  return undefined;
}

const sentence = (text: string): string => text.replace(/[.\s]*$/, ".");
const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const withArticle = (label: string): string => `${/^[AEIO]/.test(label) ? "an" : "a"} ${label}`;

/** The state, for tooltips and the settings page. */
export function describeKeywordSearch(reason: KeywordReason, kept?: KeptIndex): string {
  return sentence(`Keyword-only (BM25) search: ${why(reason)}`)
    + (kept ? ` This folder also has a ${semanticIndex(kept)}, which is not used.` : "");
}

/** The state plus every way out of it, for Index Health and the Output channel. */
export function explainKeywordSearch(reason: KeywordReason, kept?: KeptIndex): string {
  return `${describeKeywordSearch(reason, kept)} ${kept ? useKeptIndex(reason, kept) : nextStep(reason)}`;
}

function nextStep(reason: KeywordReason): string {
  if (reason.kind === "no-key") return "For semantic search, set one (Open Context: Set Embedding API Key) or choose another embedding provider.";
  if (reason.kind === "ollama-failed") {
    return `For semantic search, ${reason.model === "nomic-embed-text" ? "solve that in Ollama" : "set openContext.embedding.model to nomic-embed-text"} or choose another embedding provider.`;
  }
  if (reason.kind === "not-built" || reason.kind === "rebuilt") {
    return `For semantic search, run "Open Context: Index Workspace"${reason.kind === "rebuilt" && reason.building ? " when that has finished" : ""}.`;
  }
  const fix = ollamaFix(reason);
  if (fix) return `For semantic search, ${fix}.`;
  return "For semantic search on this machine, set openContext.embedding.provider to ollama."
    + (reason.kind === "local-missing" ? ` Or ${INSTALL_LOCAL}.` : "");
}

function semanticIndex(kept: KeptIndex): string {
  if (kept.builtWith) return `semantic index built with ${kept.builtWith}`;
  return `semantic index that does not say which model built it${kept.opensWith ? ` (its size fits ${kept.opensWith.model})` : ""}`;
}

/**
 * How to search the kept index. A step for the provider or the model leaves it
 * as it is, whichever comes first (see ContextService.isOthersIndex). Saving a
 * key builds an index with the settings of that moment, so that step is last.
 */
function useKeptIndex(reason: KeywordReason, kept: KeptIndex): string {
  const { opensWith, change = {} } = kept;
  const otherKey = reason.kind === "no-key" && opensWith?.provider !== reason.provider;
  const selected = otherKey ? `set ${withArticle(providerLabel(reason.provider))} API key`
    : reason.kind === "rebuilt" ? 'run "Open Context: Index Workspace"' : ollamaFix(reason);
  const replace = selected ? `Or ${selected}: that builds a new index in its place.` : "Semantic search with any other model builds a new index in its place.";
  if (!opensWith) return `This extension has no settings that can search it; the oce command line may. ${replace}`;
  const steps: string[] = [];
  if (change.model) steps.push(`set openContext.embedding.model to ${change.model}`);
  if (change.provider) steps.push(`choose ${change.provider} as the embedding provider`);
  const { provider } = opensWith;
  if (takesEmbeddingKey(provider)) {
    if (change.provider) steps.push(`set ${withArticle(providerLabel(provider))} API key if there is none yet`);
    else if (reason.kind === "no-key") steps.push(`set the ${providerLabel(provider)} API key`);
  } else if (provider === "local" && (change.provider || reason.kind === "local-missing")) {
    steps.push(INSTALL_LOCAL);
  }
  const how = steps.length ? `To search it, ${steps.join(", then ")}.` : "It is used again once local embeddings start.";
  return `${how} ${replace}`;
}

export interface KeywordNotice {
  message: string;
  action: "Set API Key" | "Choose Provider" | "Index Workspace";
}

/** The one-time notice: what happened, and the one thing to do about it. */
export function keywordNotice(reason: KeywordReason, kept?: KeptIndex): KeywordNotice {
  const start = `Open Context: search is using keywords.`;
  if (kept) {
    return {
      message: `${start} ${sentence(capitalized(why(reason)))} This folder also has a ${semanticIndex(kept)}. ${useKeptIndex(reason, kept)}`,
      // Saving a key reopens the index, so offer that only when nothing else has to change first.
      action: reason.kind === "rebuilt" ? "Index Workspace" : reason.kind === "no-key" && kept.opensWith && !kept.change ? "Set API Key" : "Choose Provider",
    };
  }
  if (reason.kind === "no-key") {
    const other = reason.provider === "openai" ? "Voyage" : "OpenAI";
    return {
      message: `${start} For semantic search, set ${withArticle(providerLabel(reason.provider))} API key, or choose another embedding provider: ${other}, or Ollama for free local embeddings.`,
      action: "Set API Key",
    };
  }
  const local = reason.kind === "local-missing" || reason.kind === "local-failed";
  return {
    message: `${start} ${sentence(capitalized(why(reason)))} ${local ? "For free semantic search on your machine, choose Ollama." : nextStep(reason)}`,
    action: ollamaFix(reason) || reason.kind === "not-built" || reason.kind === "rebuilt" ? "Index Workspace" : "Choose Provider",
  };
}

/** An embedding failure in terms of what to do. Ollama is the one provider that
 *  fails for lack of setup rather than a key; the rest keep their own message. */
export function explainEmbeddingError(message: string, provider: string, model: string): string {
  if (provider !== "ollama") return message;
  if (/\b404\b.*not found|does not have the model/i.test(message)) return `Ollama does not have the model ${model}. Run "ollama pull ${model}", then try again.`;
  if (/fetch failed|not running|ECONNREFUSED|timeout|timed out/i.test(message)) return `Ollama is not answering. Start it, run "ollama pull ${model}" if you have not yet, then try again.`;
  return message;
}
