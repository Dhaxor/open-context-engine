import { OpenContextConfig, DEFAULT_MODEL_FOR_PROVIDER, findEmbeddingModel } from "../core/types";
import { SqliteStore, StoreIdentity, readStoreIdentity } from "../core/sqlite-store";
import { localServer, requireLocalEmbeddings, savedInference } from "../core/inference-policy";
import { type ActiveIndex, keywordIndexFor } from "../core/keyword-index";
import { defaultStorePath } from "../core/context";
import { describeRun } from "../core/index-run";
import { localEmbeddingsInstalled, semanticSearchHint, transformersInstall, transformersInstallSize } from "../core/embedder";
import { getLicense, isEntitled } from "../core/license";
import { launch } from "../core/program";
import { execFileSync } from "child_process";
import { loadFileConfig } from "./config-file";
import { CliIo } from "./io";

export function validateConfig(config: OpenContextConfig): void {
  const { provider, apiKey, baseUrl } = config.embedding;
  // On platforms with no sqlite-vec build the engine runs keyword-only and
  // never embeds — demanding an API key there would block the only mode that
  // works. The probe is resolution-only (no dlopen): if the package resolves
  // but fails to load, the engine throws its own clearer error later.
  const embedsAreUsable = SqliteStore.sqliteVecResolvable();
  if (provider === "openai" && !apiKey && embedsAreUsable) {
    throw new Error("OPENAI_API_KEY is required for OpenAI embeddings. Set it as an environment variable or pass --api-key.");
  }
  if (provider === "voyage" && !apiKey && embedsAreUsable) {
    throw new Error("VOYAGE_API_KEY is required for Voyage embeddings. Set it as an environment variable or pass --api-key.");
  }
  if (provider === "ollama" && !baseUrl) {
    throw new Error("OLLAMA_BASE_URL is required for Ollama. Set it as an environment variable or as embedding.baseUrl in the config file.");
  }
  // "local" needs no key and no server, but it does need a package that npm
  // leaves out. Say so here: past this point the index may already be cleared,
  // and every file fails to embed one batch at a time.
  if (provider === "local" && embedsAreUsable && !localEmbeddingsInstalled()) {
    throw new Error(
      `Local embeddings need the package @huggingface/transformers (about ${transformersInstallSize()}), which is not installed. Install it with: ${transformersInstall().command}\n` +
      "Or use keyword search, which needs nothing: --provider none",
    );
  }
}

export interface ResolveOptions {
  /** False when the command will not embed (exporting an existing index), so
   *  no API key is demanded and nothing is said about the search mode. */
  requireCreds?: boolean;
  /**
   * True for the commands whose job is to build the index. They may replace
   * one that no longer matches the settings, and they move a store that is
   * keyword-only for want of anything better up to semantic search.
   *
   * Everything else reads: it uses the index as it was built, or fails and
   * leaves it alone. That is the default, so a new command cannot wipe an
   * index by forgetting to say so.
   */
  mayRebuild?: boolean;
}

/**
 * Which embeddings to use, in this order: what the user chose (flag,
 * environment, config file); what the existing index was built with; local
 * embeddings, when their package is installed; keyword search.
 */
export function resolveConfig(opts: any, io: CliIo, o: ResolveOptions = {}): ActiveIndex {
  const workspace = opts.workspace || process.cwd();
  // File config: user (~/.open-context/config.json) then workspace
  // (.open-context/config.json). Flags and env vars always win over files.
  const { config: file, baseUrl: fileBaseUrl, model: fileModel, warnings } = loadFileConfig(workspace);
  for (const w of warnings) io.diagnosticsFor(opts).warn(`⚠ config: ${w}`);
  const storePath = opts.storePath ?? file.storePath;
  const recorded = readStoreIdentity(storePath || defaultStorePath(workspace));

  const zero = savedInference();
  const named: string | undefined = (opts.provider || zero?.embedding || process.env.OCE_EMBEDDING_PROVIDER || file.embedding?.provider)?.toLowerCase();
  let modelKey: string | undefined = opts.model || fileModel("embedding", named);
  const chosen: string | undefined = named
    || (modelKey && (recorded?.model === modelKey ? recorded.provider : findEmbeddingModel(modelKey)?.provider ?? "local"));
  const guessed = !named && !(modelKey && findEmbeddingModel(modelKey));

  const kept = chosen || !recorded ? null : recordedChoice(recorded, opts, o);
  if (!chosen && !kept && o.requireCreds !== false && recorded?.populated && recorded.hasVectors && recorded.dimension !== findEmbeddingModel(DEFAULT_MODEL_FOR_PROVIDER.local)?.dimension) {
    // Written before stores recorded their provider. Guessing would either
    // compare vectors of two models or throw paid embeddings away.
    throw new Error(
      `This workspace's index was built by an older version that did not record its embedding provider (its vectors have ${recorded.dimension ?? "an unknown number of"} dimensions). The index was not changed.\n` +
      "Name the provider it was built with: --provider voyage, openai, ollama or local. To replace it with a keyword search index: oce index --provider none",
    );
  }
  const vectorsUsable = SqliteStore.sqliteVecResolvable();
  const provider = (chosen || kept?.provider || (vectorsUsable && !localEmbeddingsInstalled() ? "none" : "local")) as OpenContextConfig["embedding"]["provider"];
  // Reading with only the provider named: any model of it was meant, and the
  // index already has one.
  if (!modelKey && recorded?.provider === provider && (kept || !o.mayRebuild)) modelKey = recorded.model;
  modelKey = modelKey || DEFAULT_MODEL_FOR_PROVIDER[provider] || "all-MiniLM-L6-v2";
  const modelInfo = findEmbeddingModel(modelKey);
  // The registry may map a short key to a fully-qualified model id (e.g.
  // "all-MiniLM-L6-v2" → "Xenova/all-MiniLM-L6-v2"); unknown keys pass through.
  const model = modelInfo?.model ?? modelKey;
  // An index with nothing in it says what somebody expected: oce 0.9.0 wrote
  // down a guess before it had asked the model.
  const recordedDimension = recorded?.populated && recorded.provider === provider && recorded.model === model ? recorded.dimension : undefined;
  // A model the registry does not list: `local` and `ollama` find out by
  // running it. A command that only reads has no vectors to compare with then.
  const canAsk = (provider === "local" || provider === "ollama") && (!!o.mayRebuild || (o.requireCreds !== false && !recorded?.populated));
  const dimension = modelInfo?.dimension ?? recordedDimension ?? (canAsk ? 0 : 1024);
  let apiKey: string | undefined, baseUrl: string | undefined;
  const batchSize = modelInfo?.batchSize ?? 32;
  let refused = false;
  const urlFromFile = (): string | undefined => {
    try {
      return fileBaseUrl("embedding", provider);
    } catch (err: any) {
      if (o.requireCreds !== false) throw err;
      refused = true;
      io.diagnosticsFor(opts).warn(`⚠ config: ${err.message}`);
      return undefined;
    }
  };
  if (zero) {
    if (provider==="ollama") baseUrl=opts.baseUrl||localServer;
    requireLocalEmbeddings(provider,model,baseUrl);
  } else if (provider === "openai") { apiKey = opts.apiKey || process.env.OPENAI_API_KEY; baseUrl = opts.baseUrl || urlFromFile(); }
  else if (provider === "voyage") { apiKey = opts.apiKey || process.env.VOYAGE_API_KEY; baseUrl = opts.baseUrl || urlFromFile(); }
  else if (provider === "ollama") { baseUrl = opts.baseUrl || process.env.OLLAMA_BASE_URL || urlFromFile() || "http://localhost:11434"; }
  else if (guessed) {
    // Neither of these two uses an address, so one that does not say whose it
    // is would be dropped without a word. Only an index that is used as it was
    // built goes on: to read it, or because the user chose keyword search.
    const asBuilt = (kept ?? recorded)?.provider === provider && (!o.mayRebuild || (kept?.keywordOnly === "explicit" && !kept.keywordOnlyAssumed));
    try { fileBaseUrl("embedding"); } catch (err: any) {
      if (o.requireCreds !== false && !asBuilt) throw err;
      io.diagnosticsFor(opts).warn(`⚠ config: ${err.message}`);
    }
  }
  const num = (v: unknown): number | undefined => (v === undefined || v === null || v === "" ? undefined : Number(v));
  const config: OpenContextConfig = {
    workspaceRoot: workspace,
    embedding: { provider, model, apiKey, baseUrl, dimension, batchSize, ...(zero?{offline:true}:{}) },
    storePath,
    onMismatch: o.mayRebuild ? "verify" : "refuse",
    onWait: (run) => io.diagnosticsFor(opts).warn(`Waiting for ${describeRun(run)}, which is indexing this folder.`),
    maxFileSize: num(opts.maxFileSize) ?? file.maxFileSize,
    chunkSize: num(opts.chunkSize) ?? file.chunkSize,
    chunkOverlap: num(opts.chunkOverlap) ?? file.chunkOverlap,
    ...(file.search && (file.search.topK !== undefined || file.search.minScore !== undefined)
      ? { search: { ...(file.search.topK !== undefined ? { topK: file.search.topK } : {}), ...(file.search.minScore !== undefined ? { minScore: file.search.minScore } : {}) } }
      : {}),
    // Cache is on for the CLI (commander's --no-embed-cache sets false).
    embedCache: opts.embedCache !== false && (file.embedCache ?? true),
  };
  // Without the address, embedding would go to the provider's default one.
  if (refused) config.embedder = staticEmbedder(config.embedding);
  const notice = (message: string): void => {
    if (o.requireCreds !== false) io.diagnosticsFor(opts).warn(`ⓘ ${message}`);
  };
  if (provider === "none") {
    // Chosen now, or by whoever built the index; otherwise a fallback, which
    // the store never lets cost anyone an index that has vectors. When the
    // index does not say, "explicit" would be written into it, and push-index
    // would take that as somebody's word.
    const why = chosen ? "explicit" : kept?.keywordOnly ?? "fallback";
    config.keywordOnly = !chosen && kept?.keywordOnlyAssumed ? "fallback" : why;
    if (zero && opts.provider !== "none") {
      config.keywordOnly = "fallback";
      const active = keywordIndexFor(config, recorded);
      if (active.primaryStore) notice("Using a separate keyword index. The original vector index is preserved.");
      return active;
    }
    if (chosen || keywordNoticeShown) return config;
    if (why === "fallback") {
      keywordNoticeShown = true;
      notice(`Using keyword search. ${semanticSearchHint()}`);
    } else if (o.mayRebuild) {
      keywordNoticeShown = true;
      notice("Using keyword search, as this index was built. To add semantic search: oce index --provider local");
    }
    return config;
  }
  if (!vectorsUsable) {
    // Local embeddings need sqlite-vec for vector storage; without it the
    // engine degrades to keyword-only rather than crashing. The store refuses
    // this fallback if it would cost an existing vector index (keywordOnly).
    config.keywordOnly = "fallback";
    if (kept && o.requireCreds !== false) throw cannotServe(kept, "sqlite-vec has no build for this machine");
    if (!keywordNoticeShown) {
      keywordNoticeShown = true;
      notice("sqlite-vec unavailable — running keyword-only search. Local and remote embeddings both need it; see 'oce status' for the diagnosis.");
    }
    return config;
  }
  if (!chosen && !kept && !keywordHintShown) {
    // First run on the built-in default: say what's running and name the one
    // upgrade worth making. Local does the job fine — this is an offer, not a
    // nag (shown once per process, like the keyword notice above).
    keywordHintShown = true;
    notice("Semantic search: local MiniLM (free, on-device). For the best code retrieval, set a Voyage key — 'oce setup --embeddings voyage'. Local works fine without it.");
  }
  if (o.requireCreds !== false) {
    try {
      validateConfig(config);
    } catch (err) {
      // Nobody asked for this provider here; say where it comes from.
      throw kept ? cannotServe(kept, err instanceof Error ? err.message.split("\n")[0] : String(err)) : err;
    }
  }
  return config;
}

/** What the index on disk says to use when the user has not said anything, or
 *  null when it has no say. */
function recordedChoice(recorded: StoreIdentity, opts: any, o: ResolveOptions): StoreIdentity | null {
  if (recorded.keywordOnly) {
    // Keyword search chosen by the user stays. As a fallback it is only kept
    // by commands that read: an index run looks again for something better.
    return recorded.keywordOnly === "explicit" || !o.mayRebuild ? { ...recorded, provider: "none", model: "none" } : null;
  }
  if (!recorded.provider) return null;
  // The mode is stamped when a store is opened, so a first index that failed
  // leaves a semantic store with nothing in it. An index run starts afresh
  // then. A command that reads may not replace it, so it goes along, if it can.
  const usable = (): boolean => {
    switch (recorded.provider) {
      case "local": return localEmbeddingsInstalled();
      case "voyage": return !!(opts.apiKey || process.env.VOYAGE_API_KEY);
      case "openai": return !!(opts.apiKey || process.env.OPENAI_API_KEY);
      default: return true;
    }
  };
  return recorded.populated || recorded.run || (!o.mayRebuild && (o.requireCreds === false || usable())) ? recorded : null;
}

/** The index needs a provider that does not work here. */
function cannotServe(recorded: StoreIdentity, why: string): Error {
  return new Error(
    `This workspace's index ${recorded.run ? `is being built by ${describeRun(recorded.run)}` : "was built"} with ${recorded.provider}:${recorded.model} embeddings, which cannot be used right now. ${why}\n` +
    "The index was not changed. To replace it with a keyword search index: oce index --provider none",
  );
}

/** The notices are printed once per process, not once per resolve. */
let keywordNoticeShown = false;
let keywordHintShown = false;

/** The flags every store-touching command shares. */
export function withStoreOptions(cmd: import("commander").Command): import("commander").Command {
  return cmd
    .option("--store-path <path>", "Custom store directory (default: .open-context/)")
    .option("--chunk-size <lines>", "Lines per chunk for non-AST files (default 80)")
    .option("--chunk-overlap <lines>", "Overlap between chunks (default 15)")
    .option("--max-file-size <bytes>", "Skip files larger than this (default 1 MiB)");
}

/** Embedder stand-in for commands that must open a store but never embed. */
export function staticEmbedder(embedding: OpenContextConfig["embedding"]): NonNullable<OpenContextConfig["embedder"]> {
  return {
    embed: async () => { throw new Error("This command does not embed; re-run without --no-index / --no-reconcile to index."); },
    getDimension: () => embedding.dimension,
    getModel: () => embedding.model,
  };
}

/** Gate a CLI command on the team-index entitlement with a clear upsell. */
export function requireTeamIndex(io: CliIo, command: string): void {
  const license = getLicense();
  if (!isEntitled(license, "team-index")) {
    io.fatal(`'oce ${command}' is a Team feature. Activate a license with 'oce activate <key>' (status: 'oce license').`);
  }
}

/** Best-effort local identity for SSO-lite activation checks. */
export function resolveActivationEmail(): string | null {
  if (process.env.OCE_ACTIVATION_EMAIL) return process.env.OCE_ACTIVATION_EMAIL;
  try {
    const git = launch("git", ["config", "user.email"]);
    const email = execFileSync(git.file, git.args, { ...git.options, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return email || null;
  } catch { return null; }
}
