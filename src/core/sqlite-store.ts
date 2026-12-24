import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";
import type { Database as BetterSqlite3Database, Statement } from "better-sqlite3";
import { Chunk, SearchResult, OpenContextState, SymbolKind, GitState } from "./types";
import { moduleResolver, type GraphEdge, type EdgeKind } from "./code-graph";
import { ensureStoreDir } from "./store-dir";
import { classifyNativeBindingError, type NativeBindingDiagnosis } from "./native-binding-error";

/**
 * Error thrown when the native SQLite binding fails to load or initialize.
 * Carries the structured diagnosis so callers (extension host, CLI) can show
 * the right user-facing message without re-parsing the raw error.
 */
export class NativeBindingError extends Error {
  readonly diagnosis: NativeBindingDiagnosis;
  constructor(diagnosis: NativeBindingDiagnosis) {
    super(diagnosis.title + " — " + diagnosis.message);
    this.name = "NativeBindingError";
    this.diagnosis = diagnosis;
  }
}

function nativeBindingError(err: unknown): NativeBindingError {
  if (err instanceof NativeBindingError) return err;
  return new NativeBindingError(classifyNativeBindingError(err));
}

/**
 * Dynamically import better-sqlite3 and surface any load failure (NMV
 * mismatch, missing module, glibc skew, etc.) as a structured NativeBindingError
 * instead of the raw require message that's been silently swallowed at startup.
 *
 * The return type is loose because better-sqlite3 uses CJS `export =` interop —
 * at runtime esModuleInterop hands us `mod.default`, but the declared types
 * treat the whole module as the constructor function. Callers immediately
 * `new Database(...)` so the looseness is contained.
 */
export async function loadBetterSqlite3(): Promise<typeof import("better-sqlite3")> {
  try {
    const mod = await import("better-sqlite3");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return ((mod as any).default ?? mod) as typeof import("better-sqlite3");
  } catch (err) {
    throw nativeBindingError(err);
  }
}

const requireFromHere = createRequire(__filename);

function sqliteVecExtensionPath(): string {
  const { platform, arch } = process;
  const os = platform === "win32" ? "windows" : platform;
  const pkg = `sqlite-vec-${os}-${arch}`;
  const suffix = platform === "win32" ? "dll" : platform === "darwin" ? "dylib" : "so";
  try {
    return requireFromHere.resolve(`${pkg}/vec0.${suffix}`);
  } catch (err) {
    throw new Error(
      `Could not locate sqlite-vec native extension. Install ${pkg}, or use a platform supported by sqlite-vec. (${(err as Error).message})`,
    );
  }
}

export interface SqliteStoreOptions {
  /** Override how the sqlite-vec extension path is resolved. Primarily a test
   *  seam (createRequire.resolve defeats module mocking); pointing this at a
   *  nonexistent path forces keyword-only mode. */
  resolveVecPath?: () => string;
  /**
   * Never destroy index data on open.
   *
   * Opening a store whose embedding dimension, schema version, or search mode
   * no longer matches the runtime normally clears it, because for an indexing
   * run that is the only way to reach a consistent state. For a command that
   * merely REPORTS — `status`, `audit`, `policy` — it is data loss triggered by
   * a read: run `oce status` without naming the provider the index was built
   * with and the index is gone.
   *
   * With this set, such a store opens as-is and `getStaleReason()` explains
   * what a subsequent `oce index` would have to rebuild.
   */
  readOnly?: boolean;
  /**
   * Run keyword-only (BM25) without loading sqlite-vec at all.
   *
   *   "explicit"  the user chose it (`--embedding-provider none`). A store
   *               built with vectors transitions like any other mode change.
   *   "fallback"  nothing better is configured — no embedding provider, no key.
   *               This must never destroy an existing VECTOR index to get
   *               there: re-embedding costs real money, and "I opened a shell
   *               without my API key" is not a request to throw it away. The
   *               open refuses with KeywordFallbackRefusedError instead.
   *
   * A keyword-only store records which of the two it was, so a later run can
   * tell a store that should move up to semantic search from one that should
   * not (see readStoreIdentity).
   */
  keywordOnly?: "explicit" | "fallback";
  /** See OpenContextConfig.onMismatch. */
  onMismatch?: "rebuild" | "verify" | "refuse";
  /**
   * Which embedding model builds the vectors, e.g. "ollama:nomic-embed-text".
   * Vectors from two models live in different spaces even at the same
   * dimension, so a change rebuilds the index exactly as a dimension change
   * does. Stores stamped before this existed adopt the current model.
   */
  embeddingModel?: string;
}

/** A keyword-only fallback would have wiped a vector index; refused instead. */
export class KeywordFallbackRefusedError extends Error {
  /** `builtWith` is the recorded "provider:model", when the store has one.
   *  `why` says what forced the fallback, when it was not a missing provider. */
  constructor(builtWith?: string | null, why?: string) {
    super(
      `This workspace's index was built with ${builtWith ?? "semantic"} embeddings, but ` +
      `${why ?? "no embedding provider is configured now"}. The index was not changed.\n` +
      (why ? "" : "Name the provider it was built with (--provider, and its API key if it needs one), or run 'oce setup'.\n") +
      "To deliberately switch to keyword-only search instead: oce index --provider none",
    );
    this.name = "KeywordFallbackRefusedError";
  }
}

/** The index does not match the configuration, and the open was told to leave
 *  it alone (onMismatch: "refuse") rather than rebuild it. */
export class IndexMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IndexMismatchError";
  }
}

/** What a store on disk was built with. */
export interface StoreIdentity {
  /** Whether anything is indexed in it. */
  populated: boolean;
  hasVectors: boolean;
  /** Why a store without vectors has none. A store written before the reason
   *  was recorded reads as "explicit": it may have been chosen, and only
   *  "fallback" is rebuilt without being asked. */
  keywordOnly?: "explicit" | "fallback";
  /** Absent when the store predates model identity. */
  provider?: string;
  model?: string;
  dimension?: number;
}

/**
 * Read what a store was built with, without changing it, so the caller can open
 * it with a matching configuration. Null when there is no store, or none that
 * can be read; the real open then reports why.
 */
export function readStoreIdentity(storeDir: string): StoreIdentity | null {
  const dbPath = path.join(storeDir, "context.db");
  if (!fs.existsSync(dbPath)) return null;
  let db: BetterSqlite3Database | undefined;
  try {
    const mod = requireFromHere("better-sqlite3");
    db = new (mod.default ?? mod)(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 }) as BetterSqlite3Database;
    const meta = new Map((db.prepare("SELECT key, value FROM meta").all() as { key: string; value: string }[]).map(r => [r.key, r.value]));
    // Stores from before vector_state existed always had vectors.
    const state = meta.get("vector_state") ?? (meta.has("schema_version") ? "vec" : null);
    if (state === null) return null;
    const populated = db.prepare("SELECT 1 FROM chunks LIMIT 1").get() !== undefined;
    if (state !== "vec") {
      return { populated, hasVectors: false, keywordOnly: meta.get(KEYWORD_ONLY_KEY) === "fallback" ? "fallback" : "explicit" };
    }
    // "provider:model"; an Ollama model has colons of its own.
    const [, provider, model] = /^([^:]+):(.+)$/.exec(meta.get("embedding_model") ?? "") ?? [];
    const dimension = Number(meta.get("embedding_dimension")) || undefined;
    return { populated, hasVectors: true, ...(provider ? { provider, model } : {}), ...(dimension ? { dimension } : {}) };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export interface HybridSearchOptions {
  topK: number;
  candidateK: number;
  bm25Weight: number;
  vectorWeight: number;
  rrfK?: number;
  pathPrefix?: string;
}

interface ChunkRow {
  rowid: number;
  id: string;
  path: string;
  start_line: number;
  end_line: number;
  hash: string;
  symbol_name: string | null;
  symbol_kind: string | null;
  parent_symbol: string | null;
  language: string | null;
  contents: string;
}

// v3: FTS5 switched to porter stemming + camel-split symbol text, and BM25
// gained column weights. Bumping forces the index rebuild both need.
const SCHEMA_VERSION = "3";

/** Meta key holding why a keyword-only store has no vectors. */
const KEYWORD_ONLY_KEY = "keyword_only";

/** Raise it when edge extraction finds more: every file is then read again, without embedding anything. */
const GRAPH_VERSION = "1";

/** Raise it when files are cut into chunks in another way. */
const CHUNK_VERSION = "1";

/** BM25 column weights for (path, symbol, content).
 *
 * Content is the noisiest channel: "chunks" appears hundreds of times in
 * sqlite-store.ts (table names) and drowned out ast-chunker.ts for queries
 * about chunking — a real eval miss. A file whose PATH or SYMBOLS match the
 * query is a far stronger signal than one whose body repeats the word. */
const BM25_WEIGHTS = "5.0, 6.0, 1.0";

export class SqliteStore {
  private db!: BetterSqlite3Database;
  private storeDir: string;
  private dbPath: string;
  private expectedDim: number;
  private opts: SqliteStoreOptions;
  private _vectorAvailable = true;
  private _vectorDiagnosis?: NativeBindingDiagnosis;
  /** Set when a read-only open declined to rebuild a mismatched store. */
  private staleReason: string | null = null;
  /** The files that edges were last pointed at, and the files whose edges came after that. */
  private resolver: { files: Set<string>; resolve: ReturnType<typeof moduleResolver> } | null = null;
  private unresolved = new Set<string>();
  /** The file and the kind of index this store opened: see wasReplaced(). */
  private opened = { file: 0n, builtAs: "" };
  private insertChunkStmt!: Statement<any[]>;
  private insertVecStmt?: Statement<any[]>;
  private insertFtsStmt!: Statement<any[]>;
  private deleteByPathStmt!: Statement<any[]>;
  private deleteVecStmt?: Statement<any[]>;
  private deleteFtsStmt!: Statement<any[]>;
  private deleteFileStmt!: Statement<any[]>;
  private upsertFileStmt!: Statement<any[]>;

  constructor(storeDir: string, expectedDim: number, opts: SqliteStoreOptions = {}) {
    this.storeDir = storeDir;
    this.expectedDim = expectedDim;
    this.opts = opts;
    this.dbPath = path.join(storeDir, "context.db");
  }

  async initialize(): Promise<void> {
    ensureStoreDir(this.storeDir);
    const Database = await loadBetterSqlite3();
    this.maybeMigrateLegacy();
    this.openDatabase(Database);
    // The index is a rebuildable cache. When its persisted mode (vector vs
    // keyword-only) doesn't match this runtime, recreating the file is the
    // cleanest path: SQLite can't even DROP a vec0 virtual table while the
    // module is unloaded, and file hashes from a keyword-only run would make
    // incremental indexing skip embedding forever once vectors come back.
    if (this.vectorStateChanged()) {
      const mode = this._vectorAvailable ? "vector" : "keyword-only";
      const populated = this.hasIndexedChunks();
      // A fallback to keyword-only must not cost someone their embeddings. A
      // vector-stamped store with no chunks has none to lose: the stamp lands
      // on open, so a first index that failed without a key leaves exactly
      // that behind, and refusing it would lock the user out of keyword search.
      // A sqlite-vec that will not load is a fallback too, just not one the
      // configuration knew about; callers that set onMismatch are protected.
      const fellBack = !this._vectorAvailable && (this.opts.keywordOnly === "fallback"
        || (!this.opts.keywordOnly && (this.opts.onMismatch ?? "rebuild") !== "rebuild"));
      if (fellBack && populated && !this.opts.readOnly) {
        const builtWith = this.getMeta("embedding_model");
        this.db.close();
        const vecMissing = !this.opts.keywordOnly || !SqliteStore.sqliteVecResolvable();
        throw new KeywordFallbackRefusedError(builtWith, vecMissing ? "sqlite-vec cannot be loaded on this machine" : undefined);
      }
      if (populated) this.refuseMismatch();
      if (this.opts.readOnly) {
        // A reporting command must never destroy what it was asked to describe.
        this.staleReason = `index was built in a different search mode than this runtime supports (now: ${mode})`;
        this.ensureSchema();
        this.prepareStatements();
        return;
      }
      if (populated) {
        console.warn(this.opts.onMismatch === "verify"
          ? `Rebuilding the index, which was built for ${this._vectorAvailable ? "keyword search only" : "semantic search"}.`
          : `Index was built in a different search mode than this runtime supports (now: ${mode}). Recreating the store — a re-index is required.`);
      }
      this.db.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        try { fs.unlinkSync(this.dbPath + suffix); } catch {}
      }
      // The unlink can fail — Windows denies deletion while any sibling
      // process (extension host + CLI share the default store path) has the
      // DB open; AV/backup handles do the same. Verify before trusting it:
      // ensureSchema() stamps the NEW vector_state below, and stamping it
      // over a non-wiped DB would cement stale hashes next to an empty (or
      // orphaned) vector table with no signal that anything is wrong.
      const survived = fs.existsSync(this.dbPath);
      this.openDatabase(Database);
      if (survived) {
        console.warn("Could not delete the index database (held open by another process?). Falling back to an in-place wipe.");
        // Logical wipe: clear every derived row so the mode-change invariant
        // holds — file hashes never outlive a transition. chunks_vec can only
        // be dropped when the vec module is loaded; in the vec->keyword
        // direction it stays behind untouched (keyword mode never reads it)
        // and the next vector-mode open drops it here or via recreation.
        try { this.db.exec("DROP TABLE IF EXISTS chunks_fts"); } catch {}
        if (this._vectorAvailable) {
          try { this.db.exec("DROP TABLE IF EXISTS chunks_vec"); } catch {}
        }
        for (const table of ["chunks", "files", "graph_edges"]) {
          try { this.db.exec(`DELETE FROM ${table}`); } catch {}
        }
      }
    }
    this.ensureSchema();
    this.prepareStatements();
    this.opened = { file: this.fileId(), builtAs: this.builtAs() };
  }

  private fileId(): bigint {
    try { return fs.statSync(this.dbPath, { bigint: true }).ino; } catch { return 0n; }
  }

  private builtAs(): string {
    return JSON.stringify(["vector_state", "embedding_model", "embedding_dimension"].map(key => this.getMeta(key)));
  }

  /**
   * Whether another process has rebuilt the index for a different kind of
   * search, or installed another one, since this store opened it. On Windows
   * that happens inside the open file; elsewhere a new file takes its place.
   */
  wasReplaced(): boolean {
    const file = this.fileId();
    return (file !== 0n && this.opened.file !== 0n && file !== this.opened.file) || this.builtAs() !== this.opened.builtAs;
  }

  /** Rows of the old kind would look indexed to every later run: a chunk
   *  without a vector next to its file's hash is never repaired. */
  private assertNotRebuilt(): void {
    if (this.opened.builtAs && this.builtAs() !== this.opened.builtAs) {
      throw new Error("The index was rebuilt by another process, such as oce index. Nothing was written. Restart this one to use the new index.");
    }
  }

  private openDatabase(Database: typeof import("better-sqlite3")): void {
    try {
      this.db = new Database(this.dbPath);
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("synchronous = NORMAL");
      this.db.pragma("foreign_keys = ON");
      // The CLI and the extension can hold the same store open; WAL allows
      // concurrent readers but writers need a grace period instead of an
      // instant SQLITE_BUSY throw.
      this.db.pragma("busy_timeout = 5000");
    } catch (err) {
      // better-sqlite3 itself failed — nothing can work. Stay fatal.
      throw nativeBindingError(err);
    }
    if (this.opts.keywordOnly) {
      // Chosen, not failed: skip sqlite-vec entirely so no embedding is ever
      // attempted. Indexing and retrieval already handle this mode.
      this._vectorAvailable = false;
      this._vectorDiagnosis = {
        kind: "keyword_only",
        title: this.opts.keywordOnly === "explicit"
          ? "Keyword-only search (chosen: embedding provider \"none\")"
          : "Keyword-only search (no embedding provider configured)",
        message: "Retrieval runs on BM25 keyword ranking. Run 'oce setup' to enable semantic search — free options are available.",
        recognized: true,
        raw: "",
      };
      return;
    }
    let vecPath: string | null = null;
    let vecErr: unknown = null;
    try {
      vecPath = (this.opts.resolveVecPath ?? sqliteVecExtensionPath)();
    } catch (err) {
      vecErr = err; // no sqlite-vec build for this platform — permanent
    }
    if (vecPath != null) {
      try {
        this.db.loadExtension(vecPath);
        this._vectorAvailable = true;
        this._vectorDiagnosis = undefined;
        return;
      } catch (err) {
        vecErr = err;
      }
    }
    // Only the vec0 extension failed; FTS5 + BM25 still work. Degrade to
    // keyword-only ONLY for failures that are permanent properties of this
    // machine (no platform build, wrong arch, libc mismatch). Degrading is
    // destructive — the mode transition wipes the index — so an unrecognized
    // dlopen blip on a binary that DOES exist must not nuke a fully-embedded
    // store: keep the old fatal behavior for that case instead.
    const diagnosis = classifyNativeBindingError(vecErr);
    const permanentKinds = ["sqlite_vec_platform", "wrong_arch", "glibc_too_old", "musl_libc", "missing_module"];
    if (vecPath != null && !permanentKinds.includes(diagnosis.kind)) {
      throw new NativeBindingError(diagnosis);
    }
    this._vectorAvailable = false;
    this._vectorDiagnosis = diagnosis;
  }

  /** Cheap static probe: can a sqlite-vec build be resolved for this platform?
   *  Resolution only — no dlopen, no DB. Lets CLIs decide whether an embedding
   *  API key will ever be used before constructing an engine. */
  static sqliteVecResolvable(): boolean {
    try { sqliteVecExtensionPath(); return true; } catch { return false; }
  }

  /** Under onMismatch "refuse": close the store and explain, instead of going on
   *  to the rebuild. `damage` is a reason no configuration could use the index. */
  private refuseMismatch(damage?: string): void {
    if (this.opts.onMismatch !== "refuse" || this.opts.readOnly) return;
    const recorded = this.getMeta("embedding_model");
    const builtWith = this.getMeta("vector_state") === "fts-only" ? null : recorded ?? `${this.getMeta("embedding_dimension")}-dimension`;
    this.db.close();
    if (damage) throw new IndexMismatchError(`This workspace's index cannot be used: ${damage}. It was not changed.\nRebuild it with: oce index`);
    const wanted = this._vectorAvailable ? this.opts.embeddingModel ?? `${this.expectedDim}-dimension` : null;
    const describe = (id: string | null) => (id ? `${id} embeddings` : "keyword search only");
    const [, provider, model] = /^([^:]+):(.+)$/.exec(wanted ?? "none:none") ?? [];
    throw new IndexMismatchError(
      `This workspace's index was built for ${describe(builtWith)}, but the current settings ask for ${describe(wanted)}. The index was not changed.\n` +
      (builtWith && !recorded ? "To search it as it is, name the provider it was built with (--provider).\n" : "To search it as it is, leave out the provider and model settings.\n") +
      `To rebuild it: oce index${provider ? ` --provider ${provider}${provider === "none" ? "" : ` --model ${model}`}` : ""}`,
    );
  }

  /** Record why this store has no vectors, or drop the record once it has. A
   *  fallback never overwrites what is already recorded: an index the user
   *  chose to keep keyword-only stays theirs when something else opens it. */
  private stampKeywordOnly(populated: boolean): void {
    if (this._vectorAvailable) {
      this.db.prepare("DELETE FROM meta WHERE key = ?").run(KEYWORD_ONLY_KEY);
    } else if (this.opts.keywordOnly === "explicit") {
      this.setMeta(KEYWORD_ONLY_KEY, "explicit");
    } else if (!populated && this.getMeta(KEYWORD_ONLY_KEY) === null) {
      this.setMeta(KEYWORD_ONLY_KEY, "fallback");
    }
  }

  /** Whether the store holds any indexed chunk. `chunks` is a plain table, so
   *  this works whether or not sqlite-vec is loaded. */
  private hasIndexedChunks(): boolean {
    try {
      return this.db.prepare("SELECT 1 FROM chunks LIMIT 1").get() !== undefined;
    } catch {
      return false; // no chunks table yet — nothing indexed
    }
  }

  /**
   * Whether a vector index has fewer vectors than chunks, or a vector table of
   * the wrong size under metadata that matches. add() writes chunk and vector
   * together, so this is damage: up to 0.9.0, a read-only open with another
   * provider dropped the vectors and recreated the table for that provider.
   * Nothing repairs it later. An incremental index finds every file up to
   * date, and a full one cannot insert into the table. Counting matters: files
   * edited after the damage did get vectors, so the table is not always empty.
   */
  private hasLostVectors(): boolean {
    if (!this._vectorAvailable || this.getMeta("vector_state") === "fts-only") return false;
    const table = this.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'chunks_vec'").get() as { sql: string } | undefined;
    const dim = table && /float\[(\d+)\]/i.exec(table.sql)?.[1];
    if (dim && Number(dim) !== this.expectedDim) return true;
    if (!this.hasIndexedChunks()) return false;
    return !table || this.countVectors() < this.getChunkCount();
  }

  private countVectors(): number {
    const count = (from: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get() as { n: number }).n;
    // vec0 keeps its row ids in a plain table. Counting that takes well under a
    // millisecond on 60,000 vectors, where the virtual table takes over 100.
    try { return count("chunks_vec_rowids"); } catch { return count("chunks_vec"); }
  }

  /** True when the persisted index was built in a different vector/keyword
   *  mode than this runtime provides. Pre-feature DBs have no vector_state
   *  key — they were necessarily vector-built, so default them to "vec". */
  private vectorStateChanged(): boolean {
    let stored: string | null;
    try {
      const row = this.db.prepare("SELECT value FROM meta WHERE key = 'vector_state'").get() as { value: string } | undefined;
      stored = row?.value ?? null;
      if (stored == null) {
        const schema = this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
        stored = schema ? "vec" : null;
      }
    } catch {
      return false; // no meta table — fresh database, nothing to transition
    }
    if (stored == null) return false;
    return stored !== (this._vectorAvailable ? "vec" : "fts-only");
  }

  /**
   * Why this store would need rebuilding, or null when it matches the runtime.
   * Only ever set under `readOnly` — otherwise the mismatch was repaired on open.
   */
  getStaleReason(): string | null { return this.staleReason; }

  private maybeMigrateLegacy(): void {
    const legacyFiles = ["store.json", "vectors.json", "state.json"];
    if (fs.existsSync(this.dbPath)) return;
    for (const name of legacyFiles) {
      const p = path.join(this.storeDir, name);
      try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
    }
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY,
        hash TEXT NOT NULL,
        last_indexed INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        path TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        hash TEXT NOT NULL,
        symbol_name TEXT,
        symbol_kind TEXT,
        parent_symbol TEXT,
        language TEXT,
        contents TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chunks_path ON chunks(path);
      CREATE INDEX IF NOT EXISTS idx_chunks_symbol ON chunks(symbol_name) WHERE symbol_name IS NOT NULL;
    `);
    const storedDim = this.getMeta("embedding_dimension");
    const storedSchema = this.getMeta("schema_version");
    // The embedding dimension is meaningless without vectors — comparing it
    // in keyword-only mode would force spurious wipes on provider changes.
    const dimChanged = this._vectorAvailable && storedDim != null && Number(storedDim) !== this.expectedDim;
    const schemaChanged = storedSchema != null && storedSchema !== SCHEMA_VERSION;
    // Same dimension, different model: comparing the new model's query vectors
    // with the old model's document vectors ranks at random, silently.
    const storedModel = this.getMeta("embedding_model");
    const model = this.opts.embeddingModel;
    const modelChanged = this._vectorAvailable && storedModel != null && model != null && storedModel !== model;
    const vectorsLost = this.hasLostVectors();
    const needsReindex = dimChanged || schemaChanged || modelChanged || vectorsLost;
    const populated = this.hasIndexedChunks();
    if (needsReindex && populated) {
      this.refuseMismatch(
        schemaChanged ? `it was written by a different version of oce (index format v${storedSchema}, this version reads v${SCHEMA_VERSION})`
          : vectorsLost && !dimChanged && !modelChanged ? "it has lost its embeddings"
            : undefined,
      );
    }
    if (needsReindex && !this.opts.readOnly) {
      // The vector/FTS layout or embedding space changed — drop the derived
      // indexes so they can be recreated with the new definition. chunks_vec
      // only when vec0 is loaded: SQLite cannot DROP a virtual table whose
      // module isn't registered (and keyword-only DBs never created one).
      // Never on a read-only open: chunk rows and file hashes would outlive
      // the vectors, so the index would match nothing and an incremental run
      // would find every file up to date.
      if (this._vectorAvailable) this.db.exec("DROP TABLE IF EXISTS chunks_vec");
      this.db.exec("DROP TABLE IF EXISTS chunks_fts");
    }
    if (this._vectorAvailable) {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(embedding float[${this.expectedDim}] distance_metric=cosine)`);
    }
    // Porter stemming folds "chunk/chunks/chunker/chunking" into one stem so
    // natural-language queries match code identifiers and paths lexically.
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(path, symbol, content, tokenize='porter unicode61 remove_diacritics 0')`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS graph_edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_path TEXT NOT NULL,
        source_symbol TEXT,
        target_path TEXT NOT NULL,
        target_symbol TEXT,
        kind TEXT NOT NULL,
        confidence REAL DEFAULT 1.0
      );
      CREATE INDEX IF NOT EXISTS idx_edges_source ON graph_edges(source_path, source_symbol);
      CREATE INDEX IF NOT EXISTS idx_edges_target ON graph_edges(target_path, target_symbol);
      CREATE INDEX IF NOT EXISTS idx_edges_kind ON graph_edges(kind);
    `);
    if (needsReindex) {
      // Source rows would otherwise survive with no matching vectors (and file
      // hashes would make an incremental index skip them), leaving a store that
      // returns nothing. Clear them so the next index run repopulates cleanly.
      const reason = dimChanged
        ? `embedding dimension changed from ${Number(storedDim)} to ${this.expectedDim}`
        : modelChanged
          ? `embedding model changed from ${storedModel} to ${model}`
          : schemaChanged
            ? `store schema upgraded from v${storedSchema} to v${SCHEMA_VERSION}`
            : "index has lost its vectors";
      if (this.opts.readOnly) {
        // Report the mismatch and leave the data alone. Stamping the new meta
        // here would be worse than the wipe: it would claim the store matches
        // a runtime it does not, and the next indexing run would trust it.
        this.staleReason = reason;
        return;
      }
      if (populated) console.warn(`${capitalize(reason)}. ${this.opts.onMismatch === "verify" ? "Rebuilding the index." : "Clearing existing index — a re-index is required."}`);
      this.db.exec("DELETE FROM chunks; DELETE FROM files; DELETE FROM graph_edges;");
    }
    if (this.opts.readOnly) return;
    // An index this open may only read keeps the record of how it was built.
    if (this.opts.onMismatch === "refuse" && populated) return;
    this.stampKeywordOnly(populated);
    this.setMeta("schema_version", SCHEMA_VERSION);
    this.setMeta("vector_state", this._vectorAvailable ? "vec" : "fts-only");
    if (this._vectorAvailable) this.setMeta("embedding_dimension", String(this.expectedDim));
    if (this._vectorAvailable && model != null) this.setMeta("embedding_model", model);
  }

  private prepareStatements(): void {
    this.insertChunkStmt = this.db.prepare(`
      INSERT INTO chunks (id, path, start_line, end_line, hash, symbol_name, symbol_kind, parent_symbol, language, contents)
      VALUES (@id, @path, @start_line, @end_line, @hash, @symbol_name, @symbol_kind, @parent_symbol, @language, @contents)
    `);
    if (this._vectorAvailable) {
      // better-sqlite3 compiles at prepare time — these would throw with
      // chunks_vec absent, so they only exist in vector mode.
      this.insertVecStmt = this.db.prepare("INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)");
      this.deleteVecStmt = this.db.prepare("DELETE FROM chunks_vec WHERE rowid = ?");
    }
    this.insertFtsStmt = this.db.prepare("INSERT INTO chunks_fts (rowid, path, symbol, content) VALUES (?, ?, ?, ?)");
    this.deleteByPathStmt = this.db.prepare("SELECT rowid FROM chunks WHERE path = ?");
    this.deleteFtsStmt = this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?");
    this.deleteFileStmt = this.db.prepare("DELETE FROM files WHERE path = ?");
    this.upsertFileStmt = this.db.prepare(`
      INSERT INTO files (path, hash, last_indexed) VALUES (?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, last_indexed = excluded.last_indexed
    `);
  }

  private getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Public meta access for index-artifact manifests (namespaced keys only). */
  getMetaValue(key: string): string | null { return this.getMeta(key); }
  setMetaValue(key: string, value: string): void { this.setMeta(key, value); }

  getDbPath(): string { return this.dbPath; }

  /** Snapshot the live database (WAL-safe) into destFile via SQLite's online
   *  backup API — the file is a complete, consistent, openable database. */
  async backupTo(destFile: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(destFile), { recursive: true });
    await this.db.backup(destFile);
  }

  getExpectedDimension(): number { return this.expectedDim; }

  /** False when the sqlite-vec extension failed to load and the store is
   *  running keyword-only (BM25/FTS5) search. */
  isVectorAvailable(): boolean { return this._vectorAvailable; }

  /** Whether this store is keyword-only because no embedding provider was
   *  available, rather than by choice or because sqlite-vec did not load. */
  isKeywordFallback(): boolean {
    return this._vectorDiagnosis?.kind === "keyword_only" && this.opts.keywordOnly === "fallback";
  }

  /** Why vector search is unavailable, when isVectorAvailable() is false. */
  getVectorDiagnosis(): NativeBindingDiagnosis | undefined { return this._vectorDiagnosis; }

  /** Record the git branch/commit the index was last built against. */
  setIndexedGit(state: GitState | undefined): void {
    this.setMeta("git_branch", state?.branch ?? "");
    this.setMeta("git_commit", state?.commit ?? "");
  }

  /** The git state stored at the last index, or undefined if none was recorded. */
  getIndexedGit(): GitState | undefined {
    const branch = this.getMeta("git_branch");
    const commit = this.getMeta("git_commit");
    if (!branch && !commit) return undefined;
    return { available: true, branch: branch || undefined, commit: commit || undefined };
  }

  add(chunk: Chunk): void {
    if (this._vectorAvailable) {
      if (!chunk.vector) throw new Error("Cannot add chunk without an embedding vector");
      if (chunk.vector.length !== this.expectedDim) {
        throw new Error(`Vector dimension mismatch: got ${chunk.vector.length}, store expects ${this.expectedDim}`);
      }
    }
    const info = this.insertChunkStmt.run({
      id: chunk.id,
      path: chunk.path,
      start_line: chunk.startLine,
      end_line: chunk.endLine,
      hash: chunk.id,
      symbol_name: chunk.symbolName ?? null,
      symbol_kind: chunk.symbolKind ?? null,
      parent_symbol: chunk.parentSymbol ?? null,
      language: chunk.language ?? null,
      contents: chunk.contents,
    });
    const rowid = BigInt(info.lastInsertRowid as number);
    if (this._vectorAvailable) this.insertVecStmt!.run(rowid, vectorToBlob(chunk.vector!));
    // Index symbols both verbatim and camel/snake-split: unicode61 keeps
    // "chunkFile" as one token, so without the split a query for "chunking"
    // could never lexically reach the chunkFile symbol.
    const symbolText = [chunk.symbolName, chunk.parentSymbol]
      .filter(Boolean)
      .flatMap(s => [s!, splitIdentifierWords(s!)])
      .filter(Boolean)
      .join(" ");
    this.insertFtsStmt.run(rowid, chunk.path, symbolText, chunk.contents);
  }

  addBatch(chunks: Chunk[]): void {
    const tx = this.db.transaction((items: Chunk[]) => {
      this.assertNotRebuilt();
      for (const c of items) this.add(c);
    });
    tx(chunks);
  }

  removeByPath(filePath: string): number {
    this.removeGraphEdgesByPath(filePath);
    this.deleteFileStmt.run(filePath); // also for a file without chunks, such as an empty one
    const rows = this.deleteByPathStmt.all(filePath) as { rowid: number }[];
    if (!rows.length) return 0;
    const tx = this.db.transaction((items: { rowid: number }[]) => {
      for (const r of items) {
        if (this._vectorAvailable) this.deleteVecStmt!.run(BigInt(r.rowid));
        this.deleteFtsStmt.run(BigInt(r.rowid));
      }
      this.db.prepare("DELETE FROM chunks WHERE path = ?").run(filePath);
    });
    tx(rows);
    return rows.length;
  }

  upsertFile(filePath: string, hash: string): void {
    this.assertNotRebuilt();
    this.upsertFileStmt.run(filePath, hash, Date.now());
  }

  getFileHashes(): Map<string, string> {
    const rows = this.db.prepare("SELECT path, hash FROM files").all() as { path: string; hash: string }[];
    const out = new Map<string, string>();
    for (const r of rows) out.set(r.path, r.hash);
    return out;
  }

  getIndexedPaths(): string[] {
    return (this.db.prepare("SELECT DISTINCT path FROM chunks ORDER BY path").all() as { path: string }[]).map(r => r.path);
  }

  getChunkCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number };
    return row.n;
  }

  getFileCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number };
    return row.n;
  }

  getChunkCountsByPath(): Map<string, number> {
    const rows = this.db.prepare("SELECT path, COUNT(*) AS n FROM chunks GROUP BY path").all() as { path: string; n: number }[];
    const out = new Map<string, number>();
    for (const r of rows) out.set(r.path, r.n);
    return out;
  }

  getLastIndexedAt(): number | undefined {
    const row = this.db.prepare("SELECT MAX(last_indexed) AS ts FROM files").get() as { ts: number | null };
    return row.ts ?? undefined;
  }

  vectorSearch(queryVec: number[], topK: number, pathPrefix?: string): SearchResult[] {
    if (!this._vectorAvailable) return [];
    if (queryVec.length !== this.expectedDim) {
      throw new Error(`Query dim ${queryVec.length} != store dim ${this.expectedDim}`);
    }
    let rows: { rowid: number; distance: number }[];
    if (pathPrefix) {
      // sqlite-vec applies the KNN cut before the path filter, so asking for
      // exactly topK neighbors would yield far fewer after filtering. Over-fetch
      // neighbors (bounded by total chunk count) and keep the top matches in-path.
      const knnK = Math.min(this.getChunkCount() || topK, Math.max(topK * 10, 200));
      rows = this.db.prepare(
        `SELECT v.rowid, v.distance FROM chunks_vec v JOIN chunks c ON c.rowid = v.rowid
         WHERE v.embedding MATCH ? AND k = ? AND c.path LIKE ? ESCAPE '\\' ORDER BY v.distance LIMIT ?`,
      ).all(vectorToBlob(queryVec), knnK, likePrefix(pathPrefix), topK) as { rowid: number; distance: number }[];
    } else {
      rows = this.db.prepare(
        "SELECT rowid, distance FROM chunks_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance",
      ).all(vectorToBlob(queryVec), topK) as { rowid: number; distance: number }[];
    }
    const chunks = this.getChunksByRowIds(rows.map(r => r.rowid));
    return rows.map(r => ({ chunk: chunks.get(r.rowid)!, score: 1 / (1 + r.distance), vectorScore: r.distance }))
      .filter(r => r.chunk);
  }

  bm25Search(query: string, topK: number, pathPrefix?: string): SearchResult[] {
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) return [];
    const sql = pathPrefix
      ? `SELECT f.rowid, bm25(chunks_fts, ${BM25_WEIGHTS}) AS score FROM chunks_fts f JOIN chunks c ON c.rowid = f.rowid
         WHERE chunks_fts MATCH ? AND c.path LIKE ? ESCAPE '\\' ORDER BY score LIMIT ?`
      : `SELECT rowid, bm25(chunks_fts, ${BM25_WEIGHTS}) AS score FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY score LIMIT ?`;
    let rows: { rowid: number; score: number }[];
    try {
      rows = pathPrefix
        ? (this.db.prepare(sql).all(ftsQuery, likePrefix(pathPrefix), topK) as any)
        : (this.db.prepare(sql).all(ftsQuery, topK) as any);
    } catch {
      return [];
    }
    const chunks = this.getChunksByRowIds(rows.map(r => r.rowid));
    return rows.map(r => ({ chunk: chunks.get(r.rowid)!, score: -r.score, bm25Score: r.score }))
      .filter(r => r.chunk);
  }

  // Hydrate many chunks in one round-trip instead of one query per rowid.
  private getChunksByRowIds(rowids: number[]): Map<number, Chunk> {
    const out = new Map<number, Chunk>();
    if (!rowids.length) return out;
    const CHUNK = 900; // stay under SQLite's bound-parameter limit
    for (let i = 0; i < rowids.length; i += CHUNK) {
      const slice = rowids.slice(i, i + CHUNK);
      const rows = this.db.prepare(`SELECT * FROM chunks WHERE rowid IN (${slice.map(() => "?").join(",")})`).all(...slice) as ChunkRow[];
      for (const r of rows) out.set(r.rowid, rowToChunk(r));
    }
    return out;
  }

  getChunkById(id: string): Chunk | null {
    const r = this.db.prepare("SELECT * FROM chunks WHERE id = ?").get(id) as ChunkRow | undefined;
    return r ? rowToChunk(r) : null;
  }

  getChunksBySymbol(symbolName: string, limit = 5, pathName?: string): Chunk[] {
    const rows = (pathName
      ? this.db.prepare("SELECT * FROM chunks WHERE symbol_name = ? AND path = ? LIMIT ?").all(symbolName, pathName, limit)
      : this.db.prepare("SELECT * FROM chunks WHERE symbol_name = ? LIMIT ?").all(symbolName, limit)) as ChunkRow[];
    return rows.map(rowToChunk);
  }

  getChunksByPath(pathName: string, limit = 5): Chunk[] {
    const rows = this.db.prepare("SELECT * FROM chunks WHERE path = ? ORDER BY start_line LIMIT ?").all(pathName, limit) as ChunkRow[];
    return rows.map(rowToChunk);
  }

  getChunksReferencingIdentifier(identifier: string, pathFilter?: string, limit = 8): Chunk[] {
    // Use the FTS index instead of a full-table `contents LIKE '%x%'` scan. The
    // identifier is tokenized the same way the content was (unicode61), so an
    // exact-phrase match finds the same whole-word occurrences the regex below
    // already required; the regex is kept to enforce exact case + word bounds.
    const words = identifier.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
    if (!words.length) return [];
    const match = `"${words.join(" ")}"`;
    const sql = pathFilter
      ? `SELECT c.* FROM chunks_fts f JOIN chunks c ON c.rowid = f.rowid WHERE chunks_fts MATCH ? AND c.path = ? LIMIT ?`
      : `SELECT c.* FROM chunks_fts f JOIN chunks c ON c.rowid = f.rowid WHERE chunks_fts MATCH ? LIMIT ?`;
    let rows: ChunkRow[];
    try {
      rows = (pathFilter
        ? this.db.prepare(sql).all(match, pathFilter, limit * 4)
        : this.db.prepare(sql).all(match, limit * 4)) as ChunkRow[];
    } catch {
      return [];
    }
    const re = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(identifier)}([^A-Za-z0-9_]|$)`);
    return rows.map(rowToChunk).filter(c => re.test(c.contents)).slice(0, limit);
  }

  getChunksByParentSymbol(parentSymbol: string, pathFilter?: string, limit = 5): Chunk[] {
    const rows = pathFilter
      ? this.db.prepare("SELECT * FROM chunks WHERE parent_symbol = ? AND path = ? ORDER BY start_line LIMIT ?").all(parentSymbol, pathFilter, limit) as ChunkRow[]
      : this.db.prepare("SELECT * FROM chunks WHERE parent_symbol = ? ORDER BY path, start_line LIMIT ?").all(parentSymbol, limit) as ChunkRow[];
    return rows.map(rowToChunk);
  }

  getChunksNear(pathName: string, startLine: number, endLine: number, limit = 4): Chunk[] {
    const rows = this.db.prepare(`
      SELECT * FROM chunks
      WHERE path = ? AND NOT (start_line = ? AND end_line = ?)
      ORDER BY CASE WHEN end_line < ? THEN ? - end_line ELSE start_line - ? END ASC
      LIMIT ?
    `).all(pathName, startLine, endLine, startLine, startLine, endLine, limit) as ChunkRow[];
    return rows.map(rowToChunk);
  }

  getState(wr: string, prov: string, mod: string): OpenContextState {
    const files = (this.db.prepare("SELECT path, hash, last_indexed FROM files").all() as { path: string; hash: string; last_indexed: number }[]).map(r => ({
      path: r.path,
      hash: r.hash,
      chunkIds: [] as string[],
      lastModified: r.last_indexed,
    }));
    return {
      version: 1,
      files,
      storePath: this.storeDir,
      workspaceRoot: wr,
      lastSynced: new Date().toISOString(),
      embeddingProvider: prov,
      embeddingModel: mod,
      embeddingDimension: this.expectedDim,
    };
  }

  addGraphEdges(edges: GraphEdge[]): void {
    this.db.transaction(() => {
      this.addImportColumns();
      const stmt = this.db.prepare(`
        INSERT INTO graph_edges (source_path, source_symbol, target_path, target_symbol, kind, confidence, import_path, import_symbol)
        VALUES (@source, @sourceSymbol, @target, @targetSymbol, @kind, @confidence, @target, @targetSymbol)
      `);
      for (const e of edges) {
        stmt.run({
          source: e.sourcePath, sourceSymbol: e.sourceSymbol ?? null, target: e.targetPath, targetSymbol: e.targetSymbol ?? null,
          kind: e.kind, confidence: e.confidence,
        });
        this.unresolved.add(e.sourcePath);
      }
    }).immediate();
  }

  /** What an edge said before resolveGraphTargets. 0.9.0 has no such columns, and leaves them empty. */
  private addImportColumns(): void {
    for (const column of this.missingImportColumns()) this.db.exec(`ALTER TABLE graph_edges ADD COLUMN ${column} TEXT`);
  }

  private missingImportColumns(): string[] {
    const has = new Set((this.db.pragma("table_info(graph_edges)") as { name: string }[]).map(c => c.name));
    return ["import_path", "import_symbol"].filter(column => !has.has(column));
  }

  /**
   * Whether every edge was read by this version. A file is not read again until
   * it changes, so an index made by an older one lacks what that one did not
   * see. 0.9.0 also drops the edges to a file that it reads again.
   */
  isGraphCurrent(): boolean {
    return this.getMeta("graph_version") === GRAPH_VERSION && !this.missingImportColumns().length
      && !this.db.prepare("SELECT 1 FROM graph_edges WHERE import_path IS NULL LIMIT 1").get();
  }

  /** Before the files are read again for their edges. */
  dropOldGraph(): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM meta WHERE key = 'graph_version'").run();
      this.addImportColumns();
      this.db.prepare("DELETE FROM graph_edges WHERE import_path IS NULL").run();
    }).immediate();
  }

  setGraphCurrent(): void { this.setMeta("graph_version", GRAPH_VERSION); }

  /** Whether every file was cut by this version. 0.9.0 left some code out. */
  areChunksCurrent(): boolean { return this.getMeta("chunk_version") === CHUNK_VERSION; }
  setChunksCurrent(): void { this.setMeta("chunk_version", CHUNK_VERSION); }

  /** Drops what a file says about others. What others say about it stays: they
   *  are not read again when only this file changes. */
  removeGraphEdgesByPath(filePath: string): void {
    this.db.prepare("DELETE FROM graph_edges WHERE source_path = ?").run(filePath);
  }

  /**
   * Points import edges at the files they mean. Extraction sees one file at a
   * time, so it can only record `./b` as "src/b", which no lookup by path finds.
   * That name is kept: when files come, go or are renamed, the edge has to
   * follow, and the file that has the import is not read again for it. While
   * the files are the same ones, only new edges are looked at.
   */
  resolveGraphTargets(): void {
    const files = new Set([...this.getFileHashes().keys(), ...this.getIndexedPaths()]);
    const known = this.resolver;
    const sameFiles = known !== null && known.files.size === files.size && [...files].every(f => known.files.has(f));
    const resolver = sameFiles ? known : { files, resolve: moduleResolver(files) };
    type Edge = { id: number; source: string; target: string; symbol: string | null; name: string; member: string | null };
    this.db.transaction(() => {
      this.addImportColumns();
      const select = `
        SELECT id, source_path AS source, target_path AS target, target_symbol AS symbol, import_path AS name, import_symbol AS member
        FROM graph_edges WHERE import_path != source_path`;
      const moved: { id: number; file: string; symbol: string | null }[] = [];
      const look = (edges: Iterable<Edge>) => {
        for (const e of edges) {
          // Python: `from pkg import b` is the module pkg/b.py, if there is one.
          const module = e.member && e.source.endsWith(".py") ? resolver.resolve(`${e.name.replace(/\/$/, "")}/${e.member}`, e.source) : undefined;
          const file = module ?? resolver.resolve(e.name, e.source) ?? e.name.replace(/^\.\/(?=.)|(?<=.)\/$/g, "");
          const symbol = module ? null : e.member;
          if (file !== e.target || symbol !== e.symbol) moved.push({ id: e.id, file, symbol });
        }
      };
      if (sameFiles) {
        const ofFile = this.db.prepare(`${select} AND source_path = ?`);
        for (const source of this.unresolved) look(ofFile.iterate(source) as Iterable<Edge>);
      } else {
        look(this.db.prepare(select).iterate() as Iterable<Edge>);
      }
      const move = this.db.prepare("UPDATE graph_edges SET target_path = @file, target_symbol = @symbol WHERE id = @id");
      for (const edge of moved) move.run(edge);
    }).immediate();
    this.resolver = resolver;
    this.unresolved.clear();
  }

  // "+kind": there are few kinds, so SQLite must not use their index to find one file's edges.
  getGraphEdgesFrom(path: string, symbol?: string, kinds?: EdgeKind[]): GraphEdge[] {
    let sql = "SELECT * FROM graph_edges WHERE source_path = ?";
    const params: any[] = [path];
    if (symbol) { sql += " AND source_symbol = ?"; params.push(symbol); }
    if (kinds?.length) { sql += ` AND +kind IN (${kinds.map(() => "?").join(",")})`; params.push(...kinds); }
    sql += " LIMIT 500";
    return (this.db.prepare(sql).all(...params) as any[]).map(rowToEdge);
  }

  getGraphEdgesTo(path: string | undefined, symbol?: string, kinds?: EdgeKind[]): GraphEdge[] {
    let sql = "SELECT * FROM graph_edges WHERE 1=1";
    const params: any[] = [];
    if (path) { sql += " AND target_path = ?"; params.push(path); }
    if (symbol) { sql += " AND target_symbol = ?"; params.push(symbol); }
    if (kinds?.length) { sql += ` AND ${path ? "+" : ""}kind IN (${kinds.map(() => "?").join(",")})`; params.push(...kinds); }
    sql += " LIMIT 500";
    return (this.db.prepare(sql).all(...params) as any[]).map(rowToEdge);
  }

  getGraphEdgeCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM graph_edges").get() as { n: number };
    return row.n;
  }

  close(): void {
    try { this.db?.close(); } catch {}
  }
}

function rowToChunk(r: ChunkRow): Chunk {
  return {
    id: r.id,
    path: r.path,
    startLine: r.start_line,
    endLine: r.end_line,
    contents: r.contents,
    symbolName: r.symbol_name ?? undefined,
    symbolKind: (r.symbol_kind as SymbolKind | null) ?? undefined,
    parentSymbol: r.parent_symbol ?? undefined,
    language: r.language ?? undefined,
  };
}

/** "chunkFile" → "chunk File"; "step_budget" → "step budget". Returns "" when
 *  the identifier has no internal word boundaries. */
function splitIdentifierWords(id: string): string {
  const parts = id
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-]+/g, " ")
    .trim();
  return parts.includes(" ") ? parts : "";
}

function sanitizeFtsQuery(q: string): string {
  const tokens = q.toLowerCase().match(/[a-z0-9_]{2,}/g);
  if (!tokens || !tokens.length) return "";
  const unique = [...new Set(tokens)].slice(0, 16);
  return unique.map(t => `"${t}"`).join(" OR ");
}

/** LIKE takes "_" and "%" in a folder's name for wildcards. */
function likePrefix(pathPrefix: string): string { return pathPrefix.replace(/[\\%_]/g, "\\$&") + "%"; }

/** What `likePrefix` matches, for a path that did not come from a query. */
export function underPrefix(filePath: string, pathPrefix: string): boolean {
  return filePath.toLowerCase().startsWith(pathPrefix.toLowerCase());
}

function escapeRegExp(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function rowToEdge(r: any): GraphEdge {
  return {
    sourcePath: r.source_path,
    sourceSymbol: r.source_symbol ?? undefined,
    targetPath: r.target_path,
    targetSymbol: r.target_symbol ?? undefined,
    kind: r.kind,
    confidence: r.confidence,
  };
}

/** Sentence-case a reason that is also used mid-sentence elsewhere. */
function capitalize(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

export function vectorToBlob(vec: number[]): Buffer {
  const buf = Buffer.alloc(vec.length * 4);
  for (let i = 0; i < vec.length; i++) buf.writeFloatLE(vec[i], i * 4);
  return buf;
}
