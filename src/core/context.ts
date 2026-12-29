import * as fs from "fs";
import * as path from "path";
import { OpenContextConfig, EmbeddingConfig, SearchConfig, File, Chunk, IndexingResult, SearchResult, FreshnessReport, DEFAULT_EMBEDDING_CONFIG, DEFAULT_SEARCH_CONFIG, EMBEDDING_MODELS } from "./types";
import { EmbeddingProvider, createEmbeddingProvider, testEmbedding, isAuthError } from "./embedder";
import { IndexBusyError, IndexedFile, SqliteStore, isLocked, lockedError, readStoreIdentity } from "./sqlite-store";
import { CodeChunker } from "./chunker";
import { AstChunker } from "./ast-chunker";
import { resolveServerCommand } from "./lsp/servers";
import { FileFilter } from "./file-filter";
import { computeBlobName, isBinaryBuffer, RestrictedFileError, resolveAgentFile } from "./utils";
import { formatSearchOutput } from "./search";
import { HybridRetriever, RetrievalDebugReport, RetrieveOptions } from "./retriever";
import { Reranker, createReranker } from "./reranker";
import { compareFreshness, getGitState } from "./freshness";
import { getFileRecencyScores } from "./git-recency";
import { QueryCache } from "./query-cache";
import { loadGuidelines, Guidelines, getRelevantGuidelines } from "./guidelines";
import { CodeGraph } from "./code-graph";
import { extractEdges } from "./graph-extractor";
import { GraphExpander } from "./graph-expander";
import { loadPolicy, checkEmbeddingPolicy, EffectivePolicy } from "./policy";
import { createLogger, errText } from "./log";

const log = createLogger("context");
import { ChunkWorkerPool, defaultPoolSize } from "./chunk-pool";
import { ARTIFACT_MANIFEST_KEY, IndexArtifactManifest, packArtifact } from "./index-artifact";
import { EmbedCache, contentHash } from "./embed-cache";
import { declarationIn } from "./declarations";
import { isTestPath, joinParts } from "./repo-map";
import { isInTheWay } from "./index-run";
import * as os from "os";

const CONCURRENT_EMBED_BATCHES = 2;
/** How often somebody who waits for the run of another process looks again. */
const RUN_POLL_MS = 300;
/** How long an open that nobody has told to wait does so. */
const OPEN_PATIENCE_MS = 5_000;
/** How long to wait for whoever keeps the database locked. oce itself does so
 *  for moments; another program may never let go. */
const LOCK_PATIENCE_MS = 15_000;

/** Tells whoever reads the results, person or model, what they are missing. */
export function keywordOnlyNote(reason: string): string {
  return `Note: these results match keywords only. Semantic search did not work for this query: ${reason}`;
}

/** How far the index can be trusted to answer "that does not exist". */
export interface IndexHealth {
  /** "empty": nothing is indexed. "incomplete": some files are missing from it.
   *  "indexing": a run is going on, so either can still change. */
  state: "ready" | "indexing" | "incomplete" | "empty";
  /** Files that could not be indexed, by this process or another one, and why
   *  the first of them failed. When the whole run stopped, `reason` is what
   *  stopped it. */
  failedFiles: number;
  reason?: string;
  /** Whether the workspace has been indexed since this index was opened. */
  ran: boolean;
  /** Files done and files to do, while indexing. */
  progress?: { done: number; total: number };
}

const SYMBOL_LSP_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".go", ".rs"]);

export class OpenContext {
  private embeddingConfig!: EmbeddingConfig;
  private searchConfig!: SearchConfig;
  private embedder!: EmbeddingProvider;
  private reranker?: Reranker;
  private store!: SqliteStore;
  private chunker!: AstChunker;
  private fileFilter!: FileFilter;
  private retriever!: HybridRetriever;
  private queryCache!: QueryCache;
  private guidelines: Guidelines | null = null;
  private codeGraph!: CodeGraph;
  private graphExpander!: GraphExpander;
  private workspaceRoot: string = "";
  private storePath: string = "";
  private policy: EffectivePolicy | null = null;
  private chunkPool: ChunkWorkerPool | null = null;
  private embedCache: EmbedCache | null = null;
  private parallelism: number | false | undefined;
  private chunkCfg!: { maxChunkChars: number; chunkSize?: number; chunkOverlap?: number };
  private _indexingMutex: Promise<void> = Promise.resolve();
  /** Files that the run going on now could not index, with the reason. */
  private failedFiles = new Map<string, string>();
  /** The index could not be told about them. */
  private unrecorded = false;
  /** The run going on now, and the files it still has to store. */
  private runProgress: { done: number; total: number } | null = null;
  private pendingFiles = new Set<string>();
  /** Files that are not in the index as they are now, until the run has stored them. */
  private lacking = new Set<string>();
  /** Whether a run over the whole workspace has ended, however it did. */
  private ran = false;
  private onWait: OpenContextConfig["onWait"];

  private constructor() {}

  static async create(config: OpenContextConfig): Promise<OpenContext> {
    const ctx = new OpenContext();
    ctx.workspaceRoot = config.workspaceRoot;
    // Policy: load from the standard files unless injected or disabled. The
    // embedding check runs BEFORE the provider is constructed so a policy
    // violation fails fast with a clear message instead of after a long index.
    ctx.policy = config.policy === false ? null : config.policy ?? loadPolicy(config.workspaceRoot);
    ctx.embeddingConfig = { ...DEFAULT_EMBEDDING_CONFIG, ...config.embedding };
    ctx.searchConfig = { ...DEFAULT_SEARCH_CONFIG, ...config.search };
    if (ctx.policy && !config.embedder) {
      const violation = checkEmbeddingPolicy(ctx.policy, ctx.embeddingConfig.provider);
      if (violation) throw new Error(violation);
    }
    const storePath = config.storePath || defaultStorePath(config.workspaceRoot);
    ctx.storePath = storePath;
    ctx.onWait = config.onWait;
    if (!ctx.embeddingConfig.dimension && !config.embedder) {
      // An index this model built knows its vector length, so opening it does
      // not need the model, which may not be running. An empty one only says
      // what somebody expected.
      const built = readStoreIdentity(storePath);
      if (built?.populated && built.dimension && built.provider === ctx.embeddingConfig.provider && built.model === ctx.embeddingConfig.model) ctx.embeddingConfig.dimension = built.dimension;
    }
    ctx.embedder = config.embedder ?? createEmbeddingProvider(ctx.embeddingConfig);
    ctx.reranker = createReranker(config.reranker);
    const maxChunkChars = ctx.getMaxChunkChars();
    const fallback = new CodeChunker(config.chunkSize, config.chunkOverlap, maxChunkChars);
    ctx.chunker = new AstChunker({ maxChunkChars, fallback });
    ctx.parallelism = config.parallelism;
    ctx.chunkCfg = { maxChunkChars, chunkSize: config.chunkSize, chunkOverlap: config.chunkOverlap };
    ctx.embedCache = config.embedCache ? new EmbedCache(typeof config.embedCache === "string" ? config.embedCache : undefined) : null;
    ctx.fileFilter = new FileFilter(config.maxFileSize, ctx.policy?.ignore);
    const embeddingModel = `${ctx.embeddingConfig.provider}:${config.embedder ? config.embedder.getModel() : ctx.embeddingConfig.model}`;
    // Provider "none" IS a keyword-only choice, even from a library caller that
    // did not also set keywordOnly.
    const keywordOnly = config.keywordOnly ?? (config.embedding.provider === "none" ? "explicit" : undefined);
    if (!keywordOnly && !ctx.embedder.getDimension()) {
      await testEmbedding(ctx.embedder).catch(err => {
        throw new Error(`${embeddingModel} embeddings are not working. Reason: ${errText(err)}`, { cause: err });
      });
    }
    const store = () => new SqliteStore(storePath, ctx.embedder.getDimension(), {
      // Provider and model: vectors from different models can't be compared.
      // Taken from the configuration, so an injected embedder standing in for
      // the configured one (the CLI's `status` / `push-index --no-index`)
      // carries the same identity as the real provider — anything else would
      // read as a model change and rebuild the index.
      embeddingModel,
      ...(config.resolveVecPath ? { resolveVecPath: config.resolveVecPath } : {}),
      ...(config.readOnly ? { readOnly: true } : {}),
      ...(keywordOnly ? { keywordOnly } : {}),
      ...(config.onMismatch ? { onMismatch: config.onMismatch } : {}),
    });
    const verifying = config.onMismatch === "verify" || config.onMismatch === "stage";
    const open = async (): Promise<void> => {
      if (verifying && !keywordOnly) await ctx.verifyBeforeRebuild(embeddingModel);
      ctx.store = store();
      await ctx.store.initialize();
    };
    const deadline = verifying || config.onMismatch === "upgrade" ? Infinity : Date.now() + OPEN_PATIENCE_MS;
    await ctx.afterOtherRuns(open, () => Date.now() < deadline);
    ctx.queryCache = new QueryCache(ctx.searchConfig.queryCacheSize ?? 128);
    ctx.retriever = new HybridRetriever(ctx.store, ctx.embedder, ctx.searchConfig, ctx.reranker, ctx.queryCache);
    ctx.codeGraph = new CodeGraph(ctx.store);
    ctx.graphExpander = new GraphExpander(ctx.codeGraph, ctx.store);
    ctx.retriever.setGraphExpander(ctx.graphExpander);
    ctx.guidelines = loadGuidelines(config.workspaceRoot);
    ctx.refreshRecencyScores();
    return ctx;
  }

  /** Opening the store is about to clear an index that still answers searches.
   *  Only go on when the provider that has to fill it again works. */
  private async verifyBeforeRebuild(embeddingModel: string): Promise<void> {
    const existing = readStoreIdentity(this.storePath);
    if (!existing?.populated) return;
    const builtWith = existing.provider ? `${existing.provider}:${existing.model}` : null;
    const sameSpace = existing.hasVectors && (builtWith ?? embeddingModel) === embeddingModel && (existing.dimension ?? this.embedder.getDimension()) === this.embedder.getDimension();
    if (sameSpace) return;
    if (isInTheWay(existing.run)) throw new IndexBusyError(existing.run, builtWith);
    try {
      await testEmbedding(this.embedder);
    } catch (err) {
      throw new Error(`${embeddingModel} embeddings are not working, so the existing ${existing.hasVectors ? `${builtWith ?? "semantic"} index` : "keyword index"} was kept. Reason: ${errText(err)}${existing.hasVectors ? "" : "\nTo go on with keyword search: oce index --provider none"}`, { cause: err });
    }
  }

  private refreshRecencyScores(): void {
    const scores = getFileRecencyScores(this.workspaceRoot);
    this.retriever.setRecencyScores(scores);
  }

  private async recordGitState(): Promise<void> {
    try { this.store.setIndexedGit(await getGitState(this.workspaceRoot)); }
    catch (err) { log.debug("failed to record git state", { error: errText(err) }); }
  }

  getGuidelines(): Guidelines | null {
    return this.guidelines;
  }

  /** The effective policy loaded for this workspace (null when disabled via config). */
  getPolicy(): EffectivePolicy | null {
    return this.policy;
  }

  getGuidelinesText(context?: { paths?: string[]; query?: string }): string {
    return getRelevantGuidelines(this.guidelines, context);
  }

  private async acquireLock(): Promise<() => void> {
    let release: () => void = () => {};
    const prev = this._indexingMutex;
    let resolve: () => void;
    const next = new Promise<void>(r => { resolve = r; });
    this._indexingMutex = next;
    await prev;
    release = () => { resolve(); };
    return release;
  }

  /** Do `op`, and as long as it says that another process has a run going on in
   *  the index, or is writing to it, do it again. That ends: a run is over when
   *  its process is gone or has not been heard of for a while, and a lock is
   *  only waited for so long. `mayWait` is asked every time. */
  private async afterOtherRuns<T>(op: () => T | Promise<T>, mayWait: () => boolean = () => true): Promise<T> {
    for (let told = false, lockedSince = 0; ; ) {
      try {
        return await op();
      } catch (err) {
        if (isLocked(err)) {
          lockedSince ||= Date.now();
          if (!mayWait() || Date.now() - lockedSince > LOCK_PATIENCE_MS) throw lockedError(err, this.storePath);
        } else {
          if (!(err instanceof IndexBusyError) || !mayWait()) throw err;
          if (!told) this.onWait?.(err.run);
          told = true;
          lockedSince = 0;
        }
      }
      await new Promise(resolve => setTimeout(resolve, RUN_POLL_MS));
    }
  }

  /**
   * withLock for a run that indexes files, keeping getIndexHealth current.
   * `scope` says whether it covers the workspace or only the files given. Of the
   * former there is one at a time, also across processes: two would embed every
   * file twice. A file that was saved does not wait for anybody else's run.
   */
  private async indexRun(scope: "workspace" | "files", onProgress: ProgressCb | undefined, op: (onProgress: ProgressCb) => Promise<IndexingResult>): Promise<IndexingResult> {
    const whole = scope === "workspace";
    let started = false; // what is done by then is not done again
    // Not inside the lock: while another process runs, saved files go in.
    return this.afterOtherRuns(() => this.withLock(async () => {
      if (whole) {
        this.store.assertInPlace();
        this.store.startRun();
      }
      started = true;
      this.unrecorded = false;
      this.failedFiles.clear();
      this.runProgress = { done: 0, total: 0 };
      try {
        const result = await op((status, done, total) => {
          if (whole) this.store.assertInPlace();
          if (status === "indexing") this.runProgress = { done, total };
          onProgress?.(status, done, total);
        });
        if (whole) this.store.assertInPlace();
        this.recordFailures(() => (whole ? this.store.setFailures(this.failedFiles) : this.store.updateFailures(this.failedFiles, [...result.newlyIndexed, ...result.alreadyIndexed])));
        return result;
      } catch (err) {
        for (const p of this.pendingFiles) this.failedFiles.set(p, errText(err));
        this.unrecorded = !this.recordFailures(() => (whole ? this.store.setFailures(this.failedFiles, errText(err)) : this.store.updateFailures(this.failedFiles, [])));
        throw err;
      } finally {
        if (whole) {
          this.ran = true;
          this.recordFailures(() => this.store.endRun());
        }
        this.runProgress = null;
        this.pendingFiles.clear();
        this.lacking.clear();
      }
    }), () => { if (!started) onProgress?.("waiting", 0, 0); return !started; });
  }

  /** What a run leaves in the index about itself must not decide how it ends:
   *  the index can be closed or replaced under it. */
  private recordFailures(record: () => void): boolean {
    try { record(); return true; }
    catch (err) { log.debug("could not record how the run ended", { error: errText(err) }); return false; }
  }

  /** Whether the index covers the workspace, and why not when it does not. */
  getIndexHealth(): IndexHealth {
    const failures = this.store.getFailures() ?? (this.unrecorded ? { count: this.failedFiles.size, reason: [...this.failedFiles.values()][0] } : null);
    const other = this.store.otherRun();
    return {
      state: this.runProgress || (other && !other.opening) ? "indexing"
        : !this.store.getChunkCount() ? "empty"
          : failures ? "incomplete" : "ready",
      failedFiles: failures?.count ?? 0,
      ...(failures ? { reason: failures.reason } : {}),
      ran: this.ran,
      ...(this.runProgress ? { progress: this.runProgress } : {}),
    };
  }

  private async withLock<T>(op: () => Promise<T>): Promise<T> {
    const release = await this.acquireLock();
    try {
      return await op();
    } finally {
      release();
    }
  }

  async indexWorkspace(onProgress?: ProgressCb): Promise<IndexingResult> {
    return this.indexRun("workspace", onProgress, async (onProgress) => {
      const start = Date.now();
      this.failedFiles.clear();
      const files = await this.fileFilter.collectFiles(this.workspaceRoot, (n) => onProgress?.("collecting", n, 0));
      this.forgetOthers(new Set(files.map(f => f.path)));
      this.store.expectFiles(files.map(f => f.path));
      if (!this.store.getChunkCount()) { // now, so that a run after one that is stopped does only the rest
        this.store.setGraphCurrent();
        this.store.setChunksCurrent();
      }
      const stored = this.store.areChunksCurrent() ? this.store.getFileHashes() : new Map<string, string>();
      await this.setLacking(files.filter(f => stored.get(f.path) !== computeBlobName(f.path, f.contents)));
      const { failed, failedReason } = await this.embedAndStoreFiles(files, onProgress);
      if (!failed.length) { // a file that failed may keep what an older version read
        this.store.setGraphCurrent();
        this.store.setChunksCurrent();
      }
      this.queryCache.invalidate();
      this.refreshRecencyScores();
      await this.recordGitState();
      const failedSet = new Set(failed);
      return {
        newlyIndexed: files.map(f => f.path).filter(p => !failedSet.has(p)),
        alreadyIndexed: [], removed: [], duration: Date.now() - start,
        ...(failed.length ? { failed, failedReason } : {}),
      };
    });
  }

  async incrementalIndex(onProgress?: ProgressCb): Promise<IndexingResult> {
    return this.indexRun("workspace", onProgress, async (onProgress) => {
      const start = Date.now();
      this.failedFiles.clear(); // no hash was recorded for them, so all are tried again
      const files = await this.fileFilter.collectFiles(this.workspaceRoot, (n) => onProgress?.("collecting", n, 0));
      if (!this.store.getChunkCount()) this.store.setChunksCurrent();
      // An index that an older version made lacks some code. Without vectors it
      // costs nothing to read every file again. Embedding everything again takes
      // time or money, so that waits for a full run.
      const again = !this.store.areChunksCurrent() && !this.store.isVectorAvailable();
      this.store.forgetOlderFiles();
      const known = again ? new Map<string, string>() : this.store.getFileHashes();
      const toIndex: File[] = [];
      const unchanged: File[] = [];
      for (const file of files) {
        (known.get(file.path) === computeBlobName(file.path, file.contents) ? unchanged : toIndex).push(file);
      }
      const alreadyIndexed = unchanged.map(f => f.path);
      const removed = this.forgetOthers(new Set(files.map(f => f.path)));
      this.store.expectFiles(files.map(f => f.path));
      await this.setLacking(toIndex);
      if (!this.store.isGraphCurrent()) await this.readGraphAgain(unchanged, onProgress);
      const { failed, failedReason } = await this.embedAndStoreFiles(toIndex, onProgress);
      if (again) this.store.setChunksCurrent();
      if (toIndex.length || removed.length) {
        this.queryCache.invalidate();
        this.refreshRecencyScores();
      }
      await this.recordGitState();
      const failedSet = new Set(failed);
      return {
        newlyIndexed: toIndex.map(f => f.path).filter(p => !failedSet.has(p)),
        alreadyIndexed, removed, duration: Date.now() - start,
        ...(failed.length ? { failed, failedReason } : {}),
      };
    });
  }

  /** `again`: some of them can be in the index already, because the last try
   *  ended before it had stored them all. */
  async addFiles(all: File[], again = false): Promise<IndexingResult> {
    return this.indexRun("files", undefined, async () => {
      const start = Date.now();
      const stored = again ? this.store.getFileHashes() : null;
      const files = stored ? all.filter(f => stored.get(f.path) !== computeBlobName(f.path, f.contents)) : all;
      const { failed, failedReason } = await this.embedAndStoreFiles(files);
      const failedSet = new Set(failed);
      return {
        newlyIndexed: files.map(f => f.path).filter(p => !failedSet.has(p)),
        alreadyIndexed: all.filter(f => !files.includes(f)).map(f => f.path), removed: [], duration: Date.now() - start,
        ...(failed.length ? { failed, failedReason } : {}),
      };
    });
  }

  async removeFromIndex(paths: string[]): Promise<void> {
    return this.withLock(() => this.afterOtherRuns(() => {
      for (const p of paths) this.store.removeByPath(p);
      this.store.updateFailures(new Map(), paths);
      if (this.failedFiles.size) {
        for (const p of paths) this.failedFiles.delete(p);
        this.unrecorded &&= this.failedFiles.size > 0;
      }
      this.store.resolveGraphTargets();
    }));
  }

  /** Drops the files that are gone. A file whose embedding failed has chunks but
   *  no hash, and an empty one has a hash but no chunks, so both are looked at. */
  private forgetOthers(current: Set<string>): string[] {
    const gone = [...new Set([...this.store.getFileHashes().keys(), ...this.store.getIndexedPaths()])].filter(p => !current.has(p));
    for (const p of gone) this.store.removeByPath(p);
    return gone;
  }

  /** Brings the graph of an index made by an older version up to date: the
   *  files are parsed again, but nothing is embedded. */
  private async readGraphAgain(files: File[], onProgress?: ProgressCb): Promise<void> {
    this.store.forgetGraphVersion();
    const pool = this.poolFor(files);
    for (let i = 0; i < files.length; i += FILE_BATCH) {
      onProgress?.("linking", i, files.length);
      const batch = files.slice(i, i + FILE_BATCH);
      const read = await this.chunkFileBatch(batch, pool);
      for (const file of batch) this.store.removeGraphEdgesByPath(file.path);
      this.store.addGraphEdges(read.flatMap(r => r.edges));
    }
    this.store.setGraphCurrent();
  }

  private async setLacking(files: File[]): Promise<void> {
    this.lacking = new Set(files.map(f => f.path));
    await this.afterOtherRuns(() => this.store.setLacking(this.lacking.size > 0));
  }

  private async storeFiles(files: IndexedFile[]): Promise<void> {
    await this.afterOtherRuns(() => this.store.replaceFiles(files));
    for (const f of files) { this.pendingFiles.delete(f.path); this.lacking.delete(f.path); }
    if (!this.lacking.size) await this.afterOtherRuns(() => this.store.setLacking(false));
  }

  /**
   * Chunk, embed, and store files in bounded windows.
   *
   * Resilient by design: an embedding failure costs only the files of its own
   * window that were not embedded yet. They are reported in `failed`, their
   * hashes are NOT recorded (so the next incremental index retries exactly
   * them), and the run continues.
   * Two deliberate exceptions:
   *  - Auth errors (401/403) abort immediately: every batch would fail the
   *    same way, and the user needs a clear "fix your API key" signal, not a
   *    10-minute crawl through hundreds of doomed batches.
   *  - After MAX_CONSECUTIVE_WINDOW_FAILURES in a row the provider is treated
   *    as down: remaining files are marked failed without further calls.
   *
   * A file is stored as soon as all of it is embedded, and its previous chunks
   * stay until then, so a run that is stopped, or a provider that is down, does
   * not empty the index.
   */
  private async embedAndStoreFiles(files: File[], onProgress?: ProgressCb): Promise<{ failed: string[]; failedReason?: string }> {
    const MAX_CONSECUTIVE_WINDOW_FAILURES = 3;
    let filesDone = 0;
    const failed: string[] = [];
    let failedReason: string | undefined;
    let consecutiveFailures = 0;
    const pool = this.poolFor(files);
    this.pendingFiles = new Set(files.map(f => f.path));
    onProgress?.("indexing", 0, files.length);
    for (let fb = 0; fb < files.length; fb += FILE_BATCH) {
      const fileBatch = files.slice(fb, fb + FILE_BATCH);
      const contents = new Map(fileBatch.map(f => [f.path, f.contents]));
      let waiting: IndexedFile[] = (await this.chunkFileBatch(fileBatch, pool)).map(f => ({ ...f, hash: computeBlobName(f.path, contents.get(f.path)!) }));
      const storeFinished = async (): Promise<void> => {
        const finished = waiting.filter(f => f.chunks.every(c => c.vector));
        waiting = waiting.filter(f => !finished.includes(f));
        await this.storeFiles(finished);
      };
      const chunks = waiting.flatMap(f => f.chunks);
      // Keyword-only mode (sqlite-vec unavailable): no embedding round-trips
      // at all — write chunk + FTS rows directly. Store writes propagate:
      // they're local DB trouble, not retryable provider blips, so the
      // failed[]/circuit-breaker machinery below doesn't apply.
      if (!this.store.isVectorAvailable()) {
        await this.storeFiles(waiting);
        filesDone += fileBatch.length;
        onProgress?.("indexing", filesDone, files.length);
        continue;
      }
      // The try covers ONLY the embed calls. Store writes indicate local DB
      // trouble, not a skippable provider blip — letting them propagate keeps
      // "failed = will be retried" honest.
      let embedErr: any = null;
      const batches = this.embedChunks(chunks);
      for (;;) {
        try {
          if ((await batches.next()).done) break;
        } catch (err) {
          embedErr = err;
          break;
        }
        await storeFinished();
      }
      if (!embedErr) await storeFinished(); // files without chunks
      if (embedErr) {
        if (isAuthError(embedErr)) {
          await this.afterOtherRuns(() => this.store.resolveGraphTargets()); // for the files that were read or stored until now
          throw new Error(`Embedding provider rejected the API key (${embedErr?.message ?? embedErr}). Fix the key and re-run the index.`);
        }
        failed.push(...waiting.map(f => f.path));
        failedReason = failedReason ?? (embedErr?.message ?? String(embedErr));
        consecutiveFailures++;
        if (consecutiveFailures >= MAX_CONSECUTIVE_WINDOW_FAILURES) {
          // Provider looks down — don't hammer it for the rest of the repo.
          for (const f of files.slice(fb + FILE_BATCH)) failed.push(f.path);
          failedReason = `Embedding provider unavailable (${consecutiveFailures} consecutive batch failures). Last error: ${failedReason}`;
          // Close out the progress stream so UIs don't freeze mid-count;
          // the result accounts for every file either way.
          onProgress?.("indexing", files.length, files.length);
          break;
        }
      } else if (chunks.length) {
        // Only a window that actually contacted the provider proves it's
        // healthy — a zero-chunk window must not reset the circuit breaker.
        consecutiveFailures = 0;
      }
      filesDone += fileBatch.length;
      onProgress?.("indexing", filesDone, files.length);
    }
    for (const p of failed) this.failedFiles.set(p, failedReason ?? "embedding failed");
    await this.afterOtherRuns(() => this.store.resolveGraphTargets());
    return { failed, failedReason };
  }

  /** The worker pool, when a run is big enough to gain from it. Each worker
   *  loads its own WASM grammars, which dominates small runs (measured 0.88x on
   *  a 186-file repo). An explicit numeric `parallelism` always uses the pool. */
  private poolFor(files: File[]): ChunkWorkerPool | null {
    const AUTO_POOL_MIN_FILES = 500;
    const usePool = this.parallelism !== false
      && (typeof this.parallelism === "number" ? this.parallelism > 0
          : files.length >= AUTO_POOL_MIN_FILES && os.cpus().length >= 4);
    return usePool ? this.ensureChunkPool() : null;
  }

  /** Lazily spawn the worker pool (first big run pays the startup, later
   *  runs reuse it). Returns null when workers are unavailable or fail. */
  private ensureChunkPool(): ChunkWorkerPool | null {
    if (this.chunkPool) return this.chunkPool;
    if (!ChunkWorkerPool.isAvailable()) return null;
    try {
      this.chunkPool = new ChunkWorkerPool({
        ...this.chunkCfg,
        size: typeof this.parallelism === "number" ? this.parallelism : defaultPoolSize(),
      });
    } catch {
      this.chunkPool = null; // worker spawn failure must never block indexing
    }
    return this.chunkPool;
  }

  /** CPU-bound half of indexing (parse + chunk + graph extraction) for one
   *  window of files. Fans out across the worker pool when one exists; a pool
   *  failure quietly retries inline — results are identical either way. */
  private async chunkFileBatch(fileBatch: File[], pool: ChunkWorkerPool | null): Promise<{ path: string; chunks: Chunk[]; edges: import("./code-graph").GraphEdge[] }[]> {
    if (pool) {
      try {
        return await pool.run(fileBatch);
      } catch {
        // Fall through to inline — e.g. a worker died mid-batch.
      }
    }
    const out: { path: string; chunks: Chunk[]; edges: import("./code-graph").GraphEdge[] }[] = [];
    for (const file of fileBatch) {
      // Parse once per file; chunker + graph extractor share the tree, then
      // we dispose IN THIS ITERATION so we never hold FILE_BATCH live trees.
      // Trees live in WASM linear memory at 2-10x source size.
      const parsed = await this.chunker.parseFile(file);
      try {
        const fileChunks = await this.chunker.chunkFile(file, { parsed });
        const language = parsed?.language ?? AstChunker.languageFor(file.path);
        let edges: import("./code-graph").GraphEdge[] = [];
        if (language) {
          try { edges = extractEdges(file, language, parsed?.tree ?? null).edges; }
          catch (err) { log.debug("graph extraction failed", { path: file.path, error: errText(err) }); }
        }
        out.push({ path: file.path, chunks: fileChunks, edges });
      } finally {
        parsed?.dispose();
      }
    }
    return out;
  }

  /** Gives every chunk its vector, a few batches at a time: after each of them
   *  the caller can store what is finished. */
  private async *embedChunks(chunks: Chunk[]): AsyncGenerator<void, void> {
    if (!chunks.length) return;
    const batchSize = Math.max(8, this.embeddingConfig.batchSize ?? 32);
    const expectedDim = this.embedder.getDimension();
    const model = this.embedder.getModel();
    // Cache pass: identical content embedded before (any repo, any branch on
    // this machine — or shipped inside a team index) never hits the provider
    // again. Failures inside the cache silently degrade to a full embed.
    let toEmbed = chunks;
    if (this.embedCache) {
      const hashes = chunks.map(c => contentHash(c.contents));
      const cached = await this.embedCache.get(model, expectedDim, hashes);
      if (cached.size) {
        toEmbed = [];
        for (let i = 0; i < chunks.length; i++) {
          const v = cached.get(hashes[i]);
          if (v) chunks[i].vector = v;
          else toEmbed.push(chunks[i]);
        }
        yield;
      }
    }
    for (let offset = 0; offset < toEmbed.length; offset += batchSize * CONCURRENT_EMBED_BATCHES) {
      const groups: Chunk[][] = [];
      for (let k = 0; k < CONCURRENT_EMBED_BATCHES; k++) {
        const s = offset + k * batchSize;
        if (s >= toEmbed.length) break;
        groups.push(toEmbed.slice(s, Math.min(s + batchSize, toEmbed.length)));
      }
      const results = await Promise.all(groups.map(g => this.embedder.embed(g.map(c => c.contents), "document")));
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi], vs = results[gi];
        if (vs.length !== g.length) throw new Error(`Embedding count mismatch`);
        for (let i = 0; i < g.length; i++) {
          if (vs[i].length !== expectedDim) throw new Error(`Embedding dim mismatch: ${vs[i].length} != ${expectedDim}`);
          g[i].vector = vs[i];
        }
        void this.embedCache?.put(model, expectedDim, g.map((c, i) => ({ hash: contentHash(c.contents), vector: vs[i] })));
      }
      yield;
    }
  }

  async search(query: string, maxOutputLength?: number, retrieveOptions?: RetrieveOptions): Promise<string> {
    const { results, keywordOnlyReason } = await this.retriever.retrieveWithReason(query, retrieveOptions);
    return this.formatResults(results, keywordOnlyReason, maxOutputLength);
  }

  private formatResults(results: SearchResult[], keywordOnlyReason: string | undefined, maxOutputLength?: number): string {
    const output = formatSearchOutput(results, {
      ...this.searchConfig,
      ...(maxOutputLength != null ? { maxOutputLength } : {}),
    });
    return keywordOnlyReason ? `${keywordOnlyNote(keywordOnlyReason)}\n\n${output}` : output;
  }

  async searchRaw(query: string, topK?: number, retrieveOptions?: RetrieveOptions): Promise<SearchResult[]> {
    return this.retriever.retrieve(query, { ...retrieveOptions, topK });
  }

  async searchDebug(query: string, topK?: number, retrieveOptions?: RetrieveOptions): Promise<RetrievalDebugReport> {
    return this.retriever.retrieveDebug(query, { ...retrieveOptions, topK });
  }

  /**
   * `search()` plus the ranking report that produced it, in one pass.
   *
   * The harness needs both: the model gets `output` (byte-identical to what
   * `search()` returns — the agent's behavior must not change because a UI is
   * watching), and the UI gets `report` to render the ranked evidence with its
   * real scores. Formatting goes through the same formatSearchOutput call, so
   * the two can never drift.
   */
  async searchTraced(
    query: string,
    maxOutputLength?: number,
    retrieveOptions?: RetrieveOptions,
  ): Promise<{ output: string; report: RetrievalDebugReport }> {
    const report = await this.retriever.retrieveDebug(query, retrieveOptions ?? {});
    return { output: this.formatResults(report.finalResults, report.keywordOnlyReason, maxOutputLength), report };
  }

  async listFiles(directory?: string, pattern?: string): Promise<string[]> {
    let paths = this.store.getIndexedPaths();
    if (directory) paths = paths.filter(p => p.startsWith(directory));
    if (pattern) {
      const { minimatch } = await import("minimatch");
      paths = paths.filter(p => minimatch(p, pattern));
    }
    return paths.sort();
  }

  async readFile(filePath: string, startLine?: number, endLine?: number, strict = false): Promise<string | null> {
    const blocked = (cause: string) => {
      const message = `Cannot read '${filePath}': ${cause}.`;
      if (strict) throw Error(message);
      return message;
    };
    let fullPath: string;
    try {
      fullPath = resolveAgentFile(this.workspaceRoot, filePath);
    } catch (err) {
      return blocked(err instanceof RestrictedFileError ? "credential-like files are blocked" : "path is outside the workspace");
    }
    const buf = await fs.promises.readFile(fullPath).catch(() => null);
    if (!buf) return null;
    if (isBinaryBuffer(buf)) return blocked("binary file (this model does not support image or binary input)");
    const full = buf.toString("utf8");
    if (startLine == null && endLine == null) return full;
    return full.split("\n").slice((startLine ?? 1) - 1, endLine).join("\n");
  }

  getChunkCount(): number { return this.store.getChunkCount(); }

  /** Every indexed path, synchronously. `listFiles` is the filtered, async
   *  form; autocomplete needs an answer per keystroke without awaiting. */
  getIndexedPaths(): string[] { return this.store.getIndexedPaths(); }

  /** Definition lookup: the chunks with exactly this name, and the declarations
   *  of it among constants and the fields of classes. `Cart::add` is the `add`
   *  of `Cart`. */
  findSymbolDefinitions(symbol: string, limit = 5): Chunk[] {
    // Only the innermost owner matters. Scan back once rather than retrying
    // a match from every position in a long, unqualified identifier.
    const colon = symbol.lastIndexOf(":");
    let scope = "", name = symbol;
    if (colon >= 2 && symbol[colon - 1] === ":" && colon + 1 < symbol.length) {
      let start = colon - 1;
      while (start > 0 && /\w/.test(symbol[start - 1])) start--;
      scope = symbol.slice(start, colon - 1);
      if (scope) name = symbol.slice(colon + 1);
    }
    const inScope = (c: Chunk) => !scope || c.parentSymbol === scope || !!c.parentSymbol?.endsWith(`::${scope}`);
    const named = this.store.getChunksBySymbol(name, scope ? 2000 : 100).filter(inScope);
    const found = joinParts(scope ? [...this.store.getChunksBySymbol(symbol, 100), ...named] : named);
    for (const c of this.store.getChunksReferencingIdentifier(name, undefined, 2000, true)) {
      const d = declarationIn(c, name);
      if (d && inScope(d) && !found.some(f => f.path === d.path && f.startLine <= d.startLine && f.endLine >= d.startLine)) found.push(d);
    }
    return found.sort((a, b) => Number(isTestPath(a.path)) - Number(isTestPath(b.path))).slice(0, limit);
  }

  /** Chunks whose contents mention the identifier (FTS-accelerated, exact
   *  word-boundary match) — reference lookup. */
  findSymbolReferences(symbol: string, pathFilter?: string, limit = 8): Chunk[] {
    return this.store.getChunksReferencingIdentifier(symbol, pathFilter, limit);
  }

  getWorkspaceRoot(): string { return this.workspaceRoot; }

  /** Resolved on-disk path of the SQLite index store. Session memory lives
   *  alongside it (memories.json / memories.md in the same directory). */
  getStorePath(): string { return this.storePath; }

  /** The embedding provider backing the index. Session memory borrows it for
   *  hybrid recall — policy compliance was already settled at creation. */
  getEmbedder(): EmbeddingProvider { return this.embedder; }

  /** Store access for capability modules (LSP symbol lookup) that need the
   *  anchor data but not the retrieval pipeline. Not for mutation. */
  getStore(): SqliteStore { return this.store; }
  recentFileScore(path: string): number { return this.retriever.recentFileScore(path); }

  getIndexedFiles(): { path: string; chunkCount: number; lastModified: number }[] {
    const state = this.store.getState(this.workspaceRoot, this.embeddingConfig.provider, this.embedder.getModel());
    const counts = this.store.getChunkCountsByPath();
    return state.files.map(f => ({ path: f.path, chunkCount: counts.get(f.path) ?? 0, lastModified: f.lastModified }));
  }

  getStatus(): { indexedFiles: number; totalChunks: number; provider: string; model: string; lastSynced: string; searchMode: "hybrid" | "keyword-only"; symbolTool?: "lsp" | "ast"; symbolToolName?: string; degradedReason?: string; degradedKind?: string; staleReason?: string } {
    const vectorAvailable = this.store.isVectorAvailable();
    const staleReason = this.store.getStaleReason();
    const diagnosis = vectorAvailable ? undefined : this.store.getVectorDiagnosis();
    // What grade of symbol lookup this workspace can serve: a language server
    // if one is installed for the dominant source extension, else the AST
    // index. Informational only — the symbol tools degrade automatically.
    let symbolTool: "lsp" | "ast" = "ast";
    let symbolToolName: string | undefined;
    try {
      const counts = new Map<string, number>();
      for (const p of this.store.getIndexedPaths()) {
        const dot = p.lastIndexOf(".");
        const ext = dot >= 0 ? p.slice(dot).toLowerCase() : "";
        counts.set(ext, (counts.get(ext) ?? 0) + 1);
      }
      let best = "", bestN = 0;
      for (const [ext, n] of counts) if (n > bestN && SYMBOL_LSP_EXTENSIONS.has(ext)) { best = ext; bestN = n; }
      const spec = best ? resolveServerCommand(best) : null;
      if (spec) { symbolTool = "lsp"; symbolToolName = spec.command; }
    } catch { /* informational only */ }
    return {
      indexedFiles: this.store.getFileCount(),
      totalChunks: this.store.getChunkCount(),
      provider: this.embeddingConfig.provider,
      model: this.embedder.getModel(),
      lastSynced: new Date().toISOString(),
      searchMode: vectorAvailable ? "hybrid" : "keyword-only",
      ...(symbolTool ? { symbolTool } : {}),
      ...(symbolToolName ? { symbolToolName } : {}),
      // `kind` separates a CHOICE (keyword_only) from a failure (sqlite-vec
      // could not load) — the two need very different messages.
      ...(diagnosis ? { degradedReason: diagnosis.title, degradedKind: diagnosis.kind } : {}),
      // Only ever set on a read-only open: the store does not match this
      // runtime and an indexing run would rebuild it.
      ...(staleReason ? { staleReason } : {}),
    };
  }

  async checkFreshness(): Promise<FreshnessReport> {
    const files = await this.fileFilter.collectFiles(this.workspaceRoot);
    return compareFreshness(
      files,
      this.store.getFileHashes(),
      { lastIndexedAt: this.store.getLastIndexedAt(), git: this.store.getIndexedGit() },
      await getGitState(this.workspaceRoot),
    );
  }

  /**
   * Export the current index as a shareable artifact (gzipped snapshot of the
   * store with a manifest). Teammates install it with `oce pull-index` and
   * reconcile their local diff with a normal incremental index — the file-hash
   * table travels inside the artifact, so only changed files re-embed.
   *
   * An index without vectors is stamped provider "none", whatever is
   * configured: a machine without sqlite-vec builds one under any provider, and
   * under that provider's name it would replace a teammate's semantic index
   * only to be discarded on their next open.
   */
  async exportIndex(destFile: string): Promise<IndexArtifactManifest> {
    return this.withLock(async () => {
      const { provider, model } = this.embeddingConfig;
      const staleReason = this.store.getStaleReason();
      if (staleReason) {
        throw new Error(
          `The index cannot be used with the configured embeddings (${provider}:${model}), so it was not exported: ${staleReason}. ` +
          "Name the provider and model it was built with, or re-index first.",
        );
      }
      const keywordOnly = !this.store.isVectorAvailable();
      let git: IndexArtifactManifest["git"];
      try {
        const g = await getGitState(this.workspaceRoot);
        if (g.available) git = { branch: g.branch, commit: g.commit };
      } catch {}
      const manifest: IndexArtifactManifest = {
        formatVersion: 1,
        createdAt: new Date().toISOString(),
        embeddingProvider: keywordOnly ? "none" : provider,
        embeddingModel: keywordOnly ? "none" : model,
        dimension: this.embedder.getDimension(),
        chunkCount: this.getChunkCount(),
        fileCount: this.store.getIndexedPaths().length,
        ...(git ? { git } : {}),
      };
      this.store.setMetaValue(ARTIFACT_MANIFEST_KEY, JSON.stringify(manifest));
      const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oce-export-"));
      try {
        const snapshot = path.join(tmp, "context.db");
        await this.store.backupTo(snapshot);
        await packArtifact(snapshot, destFile);
      } finally {
        await fs.promises.rm(tmp, { recursive: true, force: true });
      }
      return manifest;
    });
  }

  close(): void {
    try { this.chunker?.dispose(); } catch {}
    // Workers are unref'd so this never blocks exit; terminate is async
    // cleanup we intentionally do not await in a sync close.
    try { void this.chunkPool?.destroy(); } catch {}
    this.chunkPool = null;
    try { this.embedCache?.close(); } catch {}
    this.embedCache = null;
    this.store?.close();
  }

  private getMaxChunkChars(): number {
    const modelInfo = EMBEDDING_MODELS[this.embeddingConfig.model];
    const maxTokens = modelInfo?.maxTokens ?? 8192;
    return Math.floor(maxTokens * 2.5);
  }
}

/** Files are read in windows of this many, so that the chunks and vectors of a
 *  whole repository are never in memory at once. */
const FILE_BATCH = 48;

export type ProgressCb = (status: string, current: number, total: number) => void;

export function defaultStorePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".open-context");
}
