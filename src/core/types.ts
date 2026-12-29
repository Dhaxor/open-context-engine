export interface File { path: string; contents: string; }

export type SymbolKind = "function" | "method" | "class" | "interface" | "type" | "enum" | "struct" | "module" | "namespace" | "variable" | "field" | "chunk";

export interface Chunk {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  contents: string;
  vector?: number[];
  symbolName?: string;
  symbolKind?: SymbolKind;
  parentSymbol?: string;
  language?: string;
}

export interface ChunkMetadata {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  hash: string;
  symbolName?: string;
  symbolKind?: SymbolKind;
  parentSymbol?: string;
  language?: string;
}

export interface SearchResult {
  chunk: Chunk;
  score: number;
  vectorScore?: number;
  bm25Score?: number;
  rerankScore?: number;
}

export interface IndexingResult {
  newlyIndexed: string[];
  alreadyIndexed: string[];
  removed: string[];
  duration: number;
  /** Files whose embedding failed this run. Their hashes are NOT recorded, so
   *  the next incremental index retries exactly these. Absent/empty = clean run. */
  failed?: string[];
  /** First failure message, for surfacing to the user. */
  failedReason?: string;
}
export interface OpenContextState { version: 1; files: FileIndexEntry[]; storePath: string; workspaceRoot: string; lastSynced: string; embeddingProvider: string; embeddingModel: string; embeddingDimension: number; }
export interface FileIndexEntry { path: string; hash: string; chunkIds: string[]; lastModified: number; }
export interface GitState { available: boolean; branch?: string; commit?: string; gitDir?: string; }
export interface IndexMetadata { lastIndexedAt?: number; git?: GitState; }
export interface FreshnessReport {
  state: "fresh" | "stale";
  stale: boolean;
  checkedAt: number;
  lastIndexedAt?: number;
  added: string[];
  changed: string[];
  removed: string[];
  hiddenPathCount: number;
  reasons: string[];
  git: { indexed?: GitState; current: GitState; changed: boolean };
}
/** `none` = keyword-only (BM25) search, no embeddings at all. */
export interface EmbeddingConfig { offline?: boolean; provider: "openai" | "voyage" | "ollama" | "local" | "none"; model: string; apiKey?: string; baseUrl?: string;
  /** Length of the model's vectors. 0 when unknown: `local` and `ollama` then
   *  take it from the first vector the model returns. */
  dimension: number; batchSize: number; }
export interface RerankerConfig { provider: "voyage" | "cohere" | "local" | "none"; model?: string; apiKey?: string; baseUrl?: string; }
export interface SearchConfig {
  topK: number;
  maxOutputLength: number;
  minScore: number;
  candidateK?: number;
  bm25Weight?: number;
  vectorWeight?: number;
  /** Tilt the configured weights per query shape (definition → BM25, intent →
   *  semantic). Default true; false restores plain equal-weight RRF. */
  adaptiveFusion?: boolean;
  rerank?: boolean;
  expandSymbols?: boolean;
  recencyWeight?: number;
  queryCacheSize?: number;
}
export interface OpenContextConfig {
  workspaceRoot: string;
  embedding: EmbeddingConfig;
  /** Bring-your-own embedding provider. When set, `embedding` is only used for
   *  bookkeeping (provider/model names in status); all embed calls go here.
   *  Type-only import — no runtime cycle with embedder.ts. */
  embedder?: import("./embedder").EmbeddingProvider;
  reranker?: RerankerConfig;
  search?: Partial<SearchConfig>;
  storePath?: string;
  maxFileSize?: number;
  chunkSize?: number;
  chunkOverlap?: number;
  /** Advanced/test seam: override how the sqlite-vec extension path is
   *  resolved. Pointing at a nonexistent path forces keyword-only mode. */
  resolveVecPath?: () => string;
  /** Never rebuild or clear the index on open — for commands that only report
   *  (`status`, `audit`, `policy`). See SqliteStoreOptions.readOnly. */
  readOnly?: boolean;
  /** Keyword-only search, chosen (`explicit`) or because nothing better is
   *  configured (`fallback`). See SqliteStoreOptions.keywordOnly. */
  keywordOnly?: "explicit" | "fallback";
  /**
   * What to do when the index on disk was built for another configuration
   * (provider, model, keyword-only or not) or can no longer be read.
   *
   *   "rebuild"  (default) clear it on open. The next index run fills it again.
   *   "verify"   the same, after the embedding provider has answered once: a
   *              wrong key or a failed model download would otherwise trade a
   *              working index for an empty one. For the CLI's index runs.
   *   "refuse"   throw IndexMismatchError and change nothing, also when the
   *              index has nothing in it: another process may be about to fill
   *              it. For commands that read an index someone else built.
   *   "stage"    verify the provider, then signal a populated mismatch to buildIndex.
   *   "upgrade"  like refuse, but an index without vectors is rebuilt with them.
   *
   * An index that another process is building at the moment is not rebuilt.
   * "verify" and "upgrade" wait until that is done and look again; "rebuild"
   * throws IndexBusyError after a few seconds.
   */
  onMismatch?: "rebuild" | "verify" | "refuse" | "upgrade" | "stage";
  /** Called once when an open or an index run has to wait for the run of
   *  another process on the same index. Type-only import, as above. */
  onWait?: (run: import("./index-run").IndexRun) => void;
  /** Policy controls. Default (undefined): load from the standard policy files
   *  (user + workspace + org lock — see core/policy.ts). Pass an
   *  EffectivePolicy to inject one, or `false` to skip policy loading entirely.
   *  Type-only import — no runtime cycle with policy.ts. */
  policy?: import("./policy").EffectivePolicy | false;
  /** Worker threads for parse/chunk during indexing. `false` disables;
   *  a number pins the worker count; undefined = auto (workers when the
   *  compiled worker script exists and the machine has ≥4 cores). */
  parallelism?: number | false;
  /** Persistent embedding cache keyed by (model, dim, content-hash).
   *  `true` = ~/.open-context/embed-cache.db (OCE_EMBED_CACHE overrides), a
   *  string relocates it. Default: OFF for library embedders (deterministic
   *  provider traffic); the CLI and extension turn it on. */
  embedCache?: boolean | string;
}
/** Local MiniLM is the product default: hybrid search on the first index
 *  with no key, no server, nothing sent anywhere. Voyage-code-3 remains the
 *  recommended upgrade (see the setup hint in cli/config.ts). */
export const DEFAULT_EMBEDDING_CONFIG: EmbeddingConfig = { provider: "local", model: "all-MiniLM-L6-v2", dimension: 384, batchSize: 16 };
export const DEFAULT_SEARCH_CONFIG: SearchConfig = { topK: 15, maxOutputLength: 80000, minScore: 0.0, candidateK: 60, bm25Weight: 1.0, vectorWeight: 1.0, rerank: true, expandSymbols: true };
export const DEFAULT_CHUNK_CONFIG = { chunkSize: 80, chunkOverlap: 15 };
export const MAX_FILE_SIZE = 1_048_576;
export const MAX_CHUNK_CHARS = 80000;
export const EMBEDDING_MODELS: Record<string, { provider: string; model: string; dimension: number; maxTokens: number; batchSize: number }> = {
  "voyage-code-3": { provider: "voyage", model: "voyage-code-3", dimension: 1024, maxTokens: 32000, batchSize: 32 },
  "text-embedding-3-large": { provider: "openai", model: "text-embedding-3-large", dimension: 3072, maxTokens: 8192, batchSize: 100 },
  "text-embedding-3-small": { provider: "openai", model: "text-embedding-3-small", dimension: 1536, maxTokens: 8192, batchSize: 100 },
  "nomic-embed-text": { provider: "ollama", model: "nomic-embed-text", dimension: 768, maxTokens: 8192, batchSize: 1 },
  // In-process ONNX models (zero API key, zero server — see LocalEmbeddingProvider).
  "all-MiniLM-L6-v2": { provider: "local", model: "Xenova/all-MiniLM-L6-v2", dimension: 384, maxTokens: 512, batchSize: 16 },
  // Better on code (8k-token window), but gated on Hugging Face: downloads 401
  // until the user is granted access (huggingface.co/Xenova/jina-embeddings-v2-base-code).
  // Opt-in for that reason — the default must work on a fresh machine.
  "jina-embeddings-v2-base-code": { provider: "local", model: "Xenova/jina-embeddings-v2-base-code", dimension: 768, maxTokens: 8192, batchSize: 8 },
};
/** A model of the list, by its short name or by the full id a store records. */
export function findEmbeddingModel(name: string): (typeof EMBEDDING_MODELS)[string] | undefined {
  return Object.hasOwn(EMBEDDING_MODELS, name) ? EMBEDDING_MODELS[name] : Object.values(EMBEDDING_MODELS).find(m => m.model === name);
}
/** Default model per provider when the CLI/extension is given only a provider name. */
export const DEFAULT_MODEL_FOR_PROVIDER: Record<EmbeddingConfig["provider"], string> = {
  voyage: "voyage-code-3",
  openai: "text-embedding-3-small",
  ollama: "nomic-embed-text",
  local: "all-MiniLM-L6-v2",
  none: "none",
};
