import * as fs from "fs";
import * as path from "path";
import { createHash, randomUUID } from "crypto";
import { createRequire } from "module";
import type { Database as BetterSqlite3Database, Statement } from "better-sqlite3";
import { Chunk, SearchResult, OpenContextState, SymbolKind, GitState } from "./types";
import { moduleResolver, type GraphEdge, type EdgeKind } from "./code-graph";
import { ensureStoreDir } from "./store-dir";
import { classifyNativeBindingError, type NativeBindingDiagnosis } from "./native-binding-error";
import { IndexRun, RUN_KEY, RUN_REFRESH_MS, describeRun, forgetRun, isInTheWay, liveRun, noteRun } from "./index-run";
import { createLogger, errText } from "./log";

const log = createLogger("store");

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

/** The package that holds sqlite-vec for this machine. */
function sqliteVecPackage(): string {
  return `sqlite-vec-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
}

function sqliteVecExtensionPath(): string {
  const { platform } = process;
  const pkg = sqliteVecPackage();
  const suffix = platform === "win32" ? "dll" : platform === "darwin" ? "dylib" : "so";
  try {
    const resolved = requireFromHere.resolve(`${pkg}/vec0.${suffix}`);
    // SQLite's native loader needs an OS path, outside Electron's virtual ASAR.
    const archive = path.join(__dirname, "..", "..");
    return process.versions.electron && path.basename(archive) === "app.asar" &&
      resolved.startsWith(archive + path.sep)
      ? archive + ".unpacked" + resolved.slice(archive.length)
      : resolved;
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
  onMismatch?: "rebuild" | "verify" | "refuse" | "upgrade" | "stage";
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
   *  `why` says what forced the fallback, when it was not a missing provider.
   *  `run` is the process that is still building it. */
  constructor(builtWith?: string | null, why?: string, run?: IndexRun | null) {
    super(
      `This workspace's index ${run ? "is being" : "was"} built with ${builtWith ?? "semantic"} embeddings${run ? ` by ${describeRun(run)}` : ""}, but ` +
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

/** Another process is at work on the index, and what was asked for has to wait
 *  until it is done. */
export class IndexBusyError extends Error {
  /** `builtWith` is the recorded "provider:model", when there is one. */
  constructor(readonly run: IndexRun, builtWith?: string | null) {
    super(`This workspace's index is being built${builtWith ? ` with ${builtWith} embeddings` : ""} by ${describeRun(run)} right now. It was not changed. Try again when that has finished.`);
    this.name = "IndexBusyError";
  }
}

/** Whether another program was writing to the index for longer than SQLite waits. */
export function isLocked(err: unknown): boolean { return codeOf(err).startsWith("SQLITE_BUSY"); }

/** The error to stop with when it does not come to an end. */
export function lockedError(err: unknown, storeDir: string): Error {
  return Object.assign(new Error(`Another program is writing to the index in ${storeDir} and does not finish. Close it, or try again later.`, { cause: err }), { code: codeOf(err) });
}

function codeOf(err: unknown): string { return String((err as { code?: unknown } | null)?.code ?? ""); }

/** What a store on disk was built with. */
export interface StoreIdentity {
  /** Whether anything is indexed in it. */
  populated: boolean;
  hasVectors: boolean;
  /** Why a store without vectors has none. A store written before the reason
   *  was recorded reads as "explicit": it may have been chosen, and only
   *  "fallback" is rebuilt without being asked. */
  keywordOnly?: "explicit" | "fallback";
  /** That reason is a guess: the store does not say. */
  keywordOnlyAssumed?: true;
  /** Absent when the store predates model identity. */
  provider?: string;
  model?: string;
  dimension?: number;
  /** The run that is building it, or is about to. */
  run?: IndexRun;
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
    const run = liveRun(meta.get(RUN_KEY));
    if (state !== "vec") {
      const why = meta.get(KEYWORD_ONLY_KEY);
      return { populated, hasVectors: false, keywordOnly: why === "fallback" ? why : "explicit", ...(why ? {} : { keywordOnlyAssumed: true as const }), ...(run ? { run } : {}) };
    }
    // "provider:model"; an Ollama model has colons of its own.
    const [, provider, model] = /^([^:]+):(.+)$/.exec(meta.get("embedding_model") ?? "") ?? [];
    const dimension = Number(meta.get("embedding_dimension")) || undefined;
    return { populated, hasVectors: true, ...(provider ? { provider, model } : {}), ...(dimension ? { dimension } : {}), ...(run ? { run } : {}) };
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

/** Meta keys for the files that are missing from the index: how many and why,
 *  which is read for every answer, and which ones, which can be a long list. */
const FAILED_KEY = "failed_files";
const FAILED_PATHS_KEY = "failed_paths";

/** Another process may want to write as well, and waits five seconds at most. */
const CHUNKS_PER_TRANSACTION = 500;

/** Raise it when edge extraction finds more: every file is then read again, without embedding anything. */
const GRAPH_VERSION = "2";

/** Raise it when files are cut into chunks in another way. */
const CHUNK_VERSION = "1";

/** Meta key: the files that import edges point at, and the last edge that does. */
const LINKS_KEY = "graph_links";
/** Raise it when moduleResolver finds other files for the same imports. */
const LINKS_VERSION = "1";
/** Like CHUNKS_PER_TRANSACTION. */
const EDGES_PER_TRANSACTION = 2000;

/** Why an index is stale that has fewer vectors than chunks. */
export const LOST_VECTORS = "index has lost its vectors";

/** BM25 column weights for (path, symbol, content).
 *
 * Content is the noisiest channel: "chunks" appears hundreds of times in
 * sqlite-store.ts (table names) and drowned out ast-chunker.ts for queries
 * about chunking — a real eval miss. A file whose PATH or SYMBOLS match the
 * query is a far stronger signal than one whose body repeats the word. */
const BM25_WEIGHTS = "5.0, 6.0, 1.0";

/** What the index has for a file: all of it, or it is not stored. */
export interface IndexedFile {
  path: string;
  hash: string;
  chunks: Chunk[];
  edges: GraphEdge[];
}

/** Files that are missing from the index, or not up to date in it. */
export interface IndexFailures {
  count: number;
  /** Why the first of them failed, or what stopped the run. */
  reason: string;
  /** The last run over the whole workspace did not get to its end. */
  stopped?: boolean;
}

/** What is in the file, and what of it does not fit this runtime. */
interface Found {
  /** Whether it says what kind of index it is. */
  stamped: boolean;
  kind: string;
  populated: boolean;
  /** Built with vectors where this runtime has none, or the other way round. */
  modeChanged: boolean;
  /** Any other reason to build it again. */
  reason: string | null;
  /** Set when no configuration could use it. */
  damage?: string;
  /** Another process at work on it. */
  run: IndexRun | null;
}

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
  /** What finds the file of an import, and among which files. */
  private resolver: ReturnType<typeof linkResolver> | null = null;
  /** The file and the kind of index this store opened: see wasReplaced(). */
  private opened: { file: bigint | null; kind: string; stamped: boolean } = { file: null, kind: "", stamped: false };
  /** The name of this store's runs in the index, and the one going on now. */
  private readonly runId = randomUUID();
  private noted = false;
  private run: { since: number; before: Map<string, number>; timer: ReturnType<typeof setInterval>; lacks: boolean } | null = null;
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
    try {
      const { readOnly, onMismatch } = this.opts;
      if (readOnly || onMismatch === "refuse") this.openAsItIs();
      else this.openToBuild(Database);
      this.prepareStatements();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  /** For a command that reads. It says nothing about the index that is not
   *  there yet either: what it was asked for may be a guess, such as the vector
   *  length of a model that oce does not list. addBatch() makes up for it. */
  private openAsItIs(): void {
    let found = this.db.transaction(() => this.inspect())();
    this.assertFits(found);
    if (this.opts.readOnly && (found.modeChanged || found.reason)) {
      this.staleReason = found.reason ?? `index was built in a different search mode than this runtime supports (now: ${this._vectorAvailable ? "vector" : "keyword-only"})`;
    }
    if (this.opts.readOnly || found.stamped) {
      this.createTables();
    } else {
      this.db.transaction(() => {
        found = this.inspect();
        this.assertFits(found);
        // The table of another reader that had nothing to put in it.
        if (found.reason) this.db.exec("DROP TABLE IF EXISTS chunks_vec");
        this.createTables();
      }).immediate();
    }
    this.opened = { file: this.fileId(), kind: found.kind, stamped: found.stamped };
  }

  /**
   * For a command that builds the index. The index is a rebuildable cache, and
   * one that does not match is replaced with a new file. SQLite can't even DROP
   * a vec0 virtual table while the module is unloaded. And a process that has
   * the old file open, such as an MCP server, keeps its answers until the new
   * index is finished.
   */
  private openToBuild(Database: typeof import("better-sqlite3")): void {
    if (this.db.transaction(() => this.setUp()).immediate()) {
      this.db.close();
      for (const suffix of ["", "-wal", "-shm"]) {
        // The database is still there, or another process has made a new one in
        // this moment: the log beside it is in use.
        if (suffix && fs.existsSync(this.dbPath)) break;
        try { fs.unlinkSync(this.dbPath + suffix); } catch {}
      }
      this.openDatabase(Database);
      // The unlink can fail — Windows denies deletion while any sibling
      // process (extension host + CLI share the default store path) has the
      // DB open; AV/backup handles do the same. Then it is wiped in place.
      this.db.transaction(() => this.setUp(true)).immediate();
    }
    this.opened = { file: this.fileId(), kind: this.kind(), stamped: true };
  }

  /** Make the index in the file one of ours, all in one transaction: another
   *  process sees either what was there or an index of the new kind with a note
   *  that it is being built. True when the file has to be replaced first. */
  private setUp(inPlace = false): boolean {
    const found = this.inspect();
    this.assertFits(found);
    const verify = this.opts.onMismatch !== undefined && this.opts.onMismatch !== "rebuild";
    const wipe = found.modeChanged || found.reason !== null;
    if (wipe && !inPlace && (found.modeChanged || found.populated)) {
      if (found.populated && found.modeChanged) {
        console.warn(verify
          ? `Rebuilding the index, which was built for ${this._vectorAvailable ? "keyword search only" : "semantic search"}.`
          : `Index was built in a different search mode than this runtime supports (now: ${this._vectorAvailable ? "vector" : "keyword-only"}). Recreating the store — a re-index is required.`);
      } else if (found.populated) {
        console.warn(`${capitalize(found.reason!)}. ${verify ? "Rebuilding the index." : "Clearing existing index — a re-index is required."}`);
      }
      this.note(true); // so that only one process replaces it
      return true;
    }
    if (wipe && inPlace) log.debug("could not delete the index database (held open by another process?); wiping it in place");
    this.createTables(wipe);
    this.stamp(found.populated && !wipe);
    // The run that fills it comes in a moment, unless it is going on already.
    if ((!found.populated || wipe) && !isInTheWay(found.run)) this.note(true);
    return false;
  }

  private inspect(): Found {
    const has = (table: string) => this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table) !== undefined;
    if (!has("meta")) return { stamped: false, kind: UNSTAMPED, populated: false, modeChanged: false, reason: null, run: null };
    const schema = this.getMeta("schema_version");
    // Pre-feature DBs have no vector_state key — they were necessarily
    // vector-built, so default them to "vec".
    const state = this.getMeta("vector_state") ?? (schema ? "vec" : null);
    const modeChanged = state !== null && state !== (this._vectorAvailable ? "vec" : "fts-only");
    const found = { stamped: state !== null, kind: this.kind(), populated: this.hasIndexedChunks(), modeChanged, run: this.otherRun() };
    const schemaChanged = schema !== null && schema !== SCHEMA_VERSION;
    // The embedding dimension is meaningless without vectors — comparing it
    // in keyword-only mode would force spurious wipes on provider changes.
    const vectors = this._vectorAvailable && state !== "fts-only";
    const dimension = vectors ? this.getMeta("embedding_dimension") : null;
    if (dimension !== null && Number(dimension) !== this.expectedDim) {
      return { ...found, reason: `embedding dimension changed from ${Number(dimension)} to ${this.expectedDim}`, ...(schemaChanged ? { damage: otherVersion(schema) } : {}) };
    }
    // Same dimension, different model: comparing the new model's query vectors
    // with the old model's document vectors ranks at random, silently.
    const model = vectors ? this.getMeta("embedding_model") : null;
    if (model !== null && this.opts.embeddingModel != null && model !== this.opts.embeddingModel) {
      return { ...found, reason: `embedding model changed from ${model} to ${this.opts.embeddingModel}`, ...(schemaChanged ? { damage: otherVersion(schema) } : {}) };
    }
    if (schemaChanged) return { ...found, reason: `store schema upgraded from v${schema} to v${SCHEMA_VERSION}`, damage: otherVersion(schema) };
    if (vectors && this.hasLostVectors()) return { ...found, reason: LOST_VECTORS, damage: "it has lost its embeddings" };
    return { ...found, reason: null };
  }

  /** Throws when what was found does not fit, and is not this open's to replace. */
  private assertFits(found: Found): void {
    const { readOnly, keywordOnly, onMismatch = "rebuild" } = this.opts;
    if (readOnly) return; // A reporting command must never destroy what it was asked to describe.
    const busy = isInTheWay(found.run);
    // Another process has begun to fill it, and it does not say yet with what.
    if (!found.stamped && busy && (found.reason || onMismatch !== "refuse")) throw new IndexBusyError(found.run!);
    if (!found.stamped || !(found.modeChanged || found.reason)) return;
    const builtWith = this.getMeta("vector_state") === "fts-only" ? null : this.getMeta("embedding_model") ?? `${this.getMeta("embedding_dimension")}-dimension`;
    // A fallback to keyword-only must not cost someone their embeddings. A
    // vector-stamped store with no chunks has none to lose: the stamp lands
    // on open, so a first index that failed without a key leaves exactly
    // that behind, and refusing it would lock the user out of keyword search.
    // Unless somebody is just now filling it.
    // A sqlite-vec that will not load is a fallback too, just not one the
    // configuration knew about; callers that set onMismatch are protected.
    const fellBack = found.modeChanged && !this._vectorAvailable && (keywordOnly === "fallback" || (!keywordOnly && onMismatch !== "rebuild"));
    if (fellBack && (found.populated || busy)) {
      const vecMissing = !keywordOnly || !SqliteStore.sqliteVecResolvable();
      throw new KeywordFallbackRefusedError(this.getMeta("embedding_model"), vecMissing ? "sqlite-vec cannot be loaded on this machine" : undefined, found.run);
    }
    if (onMismatch === "refuse" || (onMismatch === "upgrade" && builtWith !== null)) throw this.mismatch(found, builtWith);
    if (busy) throw new IndexBusyError(found.run!, builtWith);
    if (onMismatch === "stage" && found.populated) throw this.mismatch(found, builtWith);
  }

  /** null when there is no file. */
  private fileId(): bigint | null {
    try { return fs.statSync(this.dbPath, { bigint: true }).ino; } catch { return null; }
  }

  /** What kind of index is in the file. */
  private kind(): string {
    const state = this.getMeta("vector_state");
    // Wiped in place, a keyword index still has what its vectors were built with.
    return state === "fts-only" ? state : JSON.stringify([state, this.getMeta("embedding_model"), this.getMeta("embedding_dimension")]);
  }

  private kindChanged(): boolean {
    const kind = this.kind();
    if (kind === this.opened.kind) return false;
    if (this.opened.stamped) return true;
    // It was nothing yet. Now another process has made it what we would have.
    const ours = this._vectorAvailable ? JSON.stringify(["vec", this.opts.embeddingModel ?? null, String(this.expectedDim)]) : "fts-only";
    if (kind !== ours) return true;
    this.opened = { ...this.opened, kind, stamped: true };
    return false;
  }

  /**
   * Whether another process has rebuilt the index for a different kind of
   * search, or installed another one, since this store opened it. On Windows
   * that happens inside the open file; elsewhere a new file takes its place.
   */
  wasReplaced(): boolean {
    const file = this.fileId();
    return (!!file && !!this.opened.file && file !== this.opened.file) || this.kindChanged();
  }

  /** After wasReplaced(): whether the other index is still being built while
   *  this one, whose file is open but no longer in the folder, has answers. */
  isReplacementUnfinished(): boolean {
    if (this.kindChanged()) return false; // in this very file, so ours is gone
    const next = readStoreIdentity(this.storeDir);
    if (next) return next.run !== undefined;
    // Not even set up: somebody creates it in this moment, or left it like that.
    try { return Date.now() - fs.statSync(this.dbPath).mtimeMs < 10_000; } catch { return true; }
  }

  /** For a run, which would go on in a file that nobody will ever open again. */
  assertInPlace(): void {
    const file = this.fileId();
    // Some network drives number a file anew now and then, so ask the file itself.
    if (file !== null && (file === this.opened.file || runIn(this.dbPath)?.id === this.runId)) return;
    throw new Error("Another process has deleted or replaced the index in the meantime. Index again.");
  }

  /** Rows of the old kind would look indexed to every later run: a chunk
   *  without a vector next to its file's hash is never repaired. And vectors
   *  of two models do not compare. */
  private assertNotRebuilt(what = "Nothing was written. Restart this one"): void {
    if (this.kindChanged()) {
      throw new Error(`The index was rebuilt by another process, such as oce index. ${what} to use the new index.`);
    }
  }

  /** Every change to an open index. Immediate: a transaction that begins by
   *  reading fails at once when another process writes, instead of waiting. */
  private write<T>(change: () => T): T {
    const opened = this.opened;
    try {
      return this.db.transaction(() => { this.assertNotRebuilt(); return change(); }).immediate();
    } catch (err) {
      this.opened = opened;
      throw err;
    }
  }

  isOwnRun(run: IndexRun): boolean { return run.id === this.runId; }

  /** The run of another process on this index, if there is one. */
  otherRun(): IndexRun | null {
    const run = liveRun(this.getMeta(RUN_KEY));
    return run && run.id !== this.runId ? run : null;
  }

  /** Whether the last run over the whole workspace was killed before it had
   *  stored everything: its note is still there. */
  private wasCutOff(): boolean {
    const note = this.getMeta(RUN_KEY);
    const run = parseMeta(note) as Partial<IndexRun> | null;
    return !!run?.lacks && run.id !== this.runId && !liveRun(note);
  }

  private note(opening: boolean): void {
    this.setMeta(RUN_KEY, noteRun(this.runId, opening, this.run?.lacks));
    this.noted = true;
  }

  /** Whether the index lacks something that our run has not stored yet. A run
   *  that ends early while it does not leaves the index as good as it was. */
  setLacking(lacks: boolean): void {
    const run = this.run;
    if (!run || run.lacks === lacks) return;
    run.lacks = lacks;
    try { this.write(() => this.note(false)); }
    catch (err) { run.lacks = !lacks; throw err; } // the caller tries again
  }

  /** Begin a run over the whole workspace. Throws IndexBusyError while another
   *  one is going on. Until endRun(), files that other processes store are
   *  taken to be newer than what the run has read. */
  startRun(): void {
    const claim = () => {
      const other = this.otherRun();
      if (other && !other.opening) throw new IndexBusyError(other);
    };
    claim(); // who waits for a run asks often, and need not lock the index for it
    const since = Date.now();
    const before = this.write(() => {
      claim();
      if (!this.getMeta(FAILED_KEY) && this.wasCutOff()) this.putFailures([], CUT_OFF, true); // our note takes the place of that one
      this.note(false);
      return new Map((this.db.prepare("SELECT path, last_indexed FROM files").all() as { path: string; last_indexed: number }[]).map(r => [r.path, r.last_indexed]));
    });
    const timer = setInterval(() => {
      // Also when the note is gone: pull-index has put another index in place.
      try { this.write(() => { if (!this.otherRun()) this.note(false); }); }
      catch (err) { log.debug("could not note that the run goes on", { error: errText(err) }); }
    }, RUN_REFRESH_MS);
    timer.unref();
    this.run = { since, before, timer, lacks: false };
  }

  endRun(): void {
    if (this.run) clearInterval(this.run.timer);
    this.run = null;
    if (!this.noted) return;
    this.noted = false;
    forgetRun(this.runId);
    this.db.transaction(() => {
      if ((parseMeta(this.getMeta(RUN_KEY)) as IndexRun | null)?.id !== this.runId) return;
      this.db.prepare("DELETE FROM meta WHERE key = ?").run(RUN_KEY);
      this.db.prepare("DELETE FROM files WHERE hash = ?").run(REMOVED);
    }).immediate();
  }

  /** Whether another process has stored or removed this file since our run
   *  began. It has seen the file later than the run, which read it at its start.
   *  The time alone does not say so: an index that oce pull-index installed has
   *  the times of the machine it was built on. */
  private isNewer(filePath: string): boolean {
    if (!this.run) return false;
    const row = this.db.prepare("SELECT last_indexed FROM files WHERE path = ?").get(filePath) as { last_indexed: number } | undefined;
    return row !== undefined && row.last_indexed >= this.run.since && row.last_indexed !== this.run.before.get(filePath);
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
      if (isLocked(err)) throw err;
      if (/^SQLITE_(CANTOPEN|READONLY)/.test(codeOf(err))) {
        throw new Error(`Cannot open the index in ${this.storeDir}. oce has to write to this folder and the files in it, also for a search. Reason: ${errText(err)}`, { cause: err });
      }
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

  /** What to say when the index is left alone. */
  private mismatch(found: Found, builtWith: string | null): IndexMismatchError {
    if (found.damage) return new IndexMismatchError(`This workspace's index cannot be used: ${found.damage}. It was not changed.\nRebuild it with: oce index`);
    const wanted = this._vectorAvailable ? this.opts.embeddingModel ?? `${this.expectedDim}-dimension` : null;
    const describe = (id: string | null, dimension: string | number | null) => (id ? `${id} embeddings${builtWith === wanted ? ` with ${dimension} numbers each` : ""}` : "keyword search only");
    const built = describe(builtWith, this.getMeta("embedding_dimension")), asked = describe(wanted, this.expectedDim);
    const [, provider, model] = /^([^:]+):(.+)$/.exec(wanted ?? "none:none") ?? [];
    const rebuild = `oce index${provider ? ` --provider ${provider}${provider === "none" ? "" : ` --model ${model}`}` : ""}`;
    if (found.run) {
      return new IndexMismatchError(
        `This workspace's index is being built for ${built} by ${describeRun(found.run)} right now, but the current settings ask for ${asked}. The index was not changed.\n` +
        "To search it, leave out the provider and model settings, or name the ones it is built with.",
      );
    }
    if (!found.populated) {
      return new IndexMismatchError(
        `This workspace's index has nothing in it yet. It was set up for ${built}, but the current settings ask for ${asked}. The index was not changed.\n` +
        // For want of a provider, not by choice: an index run looks for the best it can do.
        `To build it: ${this.opts.keywordOnly === "fallback" ? "oce index" : rebuild}`,
      );
    }
    return new IndexMismatchError(
      `This workspace's index was built for ${built}, but the current settings ask for ${asked}. The index was not changed.\n` +
      (builtWith && !this.getMeta("embedding_model") ? "To search it as it is, name the provider it was built with (--provider).\n" : "To search it as it is, leave out the provider and model settings.\n") +
      `To rebuild it: ${rebuild}`,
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

  /** Why this machine cannot store vectors, or null when it can. Tried on a
   *  database in memory, so that no index is opened, created or cleared. */
  static whyNoVectors(): string | null {
    if (!SqliteStore.sqliteVecResolvable()) return `the package ${sqliteVecPackage()} is not installed, or there is none for this platform`;
    let db: BetterSqlite3Database;
    try {
      const mod = requireFromHere("better-sqlite3");
      db = new (mod.default ?? mod)(":memory:") as BetterSqlite3Database;
    } catch (err) {
      throw nativeBindingError(err);
    }
    try {
      db.loadExtension(sqliteVecExtensionPath());
      return null;
    } catch (err) {
      return `it does not load: ${errText(err).split("\n")[0]}`;
    } finally {
      db.close();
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

  /** `wipe`: the vector/FTS layout or embedding space changed, so nothing
   *  derived from the files may stay. */
  private createTables(wipe = false): void {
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
    if (wipe) {
      // chunks_vec only when vec0 is loaded: SQLite cannot DROP a virtual table
      // whose module isn't registered. It stays behind then; keyword mode never
      // reads it and the next vector-mode open drops it.
      if (this._vectorAvailable) this.db.exec("DROP TABLE IF EXISTS chunks_vec");
      this.db.exec("DROP TABLE IF EXISTS chunks_fts");
      // Source rows would otherwise survive with no matching vectors (and file
      // hashes would make an incremental index skip them), leaving a store that
      // returns nothing.
      this.db.exec("DELETE FROM chunks; DELETE FROM files; DELETE FROM graph_edges;");
      this.putFailures([]);
    }
    if (this._vectorAvailable) {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(embedding float[${this.expectedDim}] distance_metric=cosine)`);
    }
    // Porter stemming folds "chunk/chunks/chunker/chunking" into one stem so
    // natural-language queries match code identifiers and paths lexically.
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(path, symbol, content, tokenize='porter unicode61 remove_diacritics 0')`);
  }

  /** Say in the index what kind it is. */
  private stamp(populated: boolean): void {
    this.stampKeywordOnly(populated);
    this.setMeta("schema_version", SCHEMA_VERSION);
    this.setMeta("vector_state", this._vectorAvailable ? "vec" : "fts-only");
    if (this._vectorAvailable) this.setMeta("embedding_dimension", String(this.expectedDim));
    if (this._vectorAvailable && this.opts.embeddingModel != null) this.setMeta("embedding_model", this.opts.embeddingModel);
  }

  private prepareStatements(): void {
    this.insertChunkStmt = this.db.prepare(`
      INSERT INTO chunks (id, path, start_line, end_line, hash, symbol_name, symbol_kind, parent_symbol, language, contents)
      VALUES (@id, @path, @start_line, @end_line, @hash, @symbol_name, @symbol_kind, @parent_symbol, @language, @contents)
      ON CONFLICT(id) DO NOTHING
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
  async backupTo(destFile: string, guard?: () => void): Promise<void> {
    await fs.promises.mkdir(path.dirname(destFile), { recursive: true });
    await this.db.backup(destFile, guard ? { progress: () => { guard(); return 256; } } : undefined);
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
    this.write(() => {
      this.setMeta("git_branch", state?.branch ?? "");
      this.setMeta("git_commit", state?.commit ?? "");
    });
  }

  /** What is missing from the index, whichever process tried to put it in. */
  getFailures(): IndexFailures | null {
    return parseMeta(this.getMeta(FAILED_KEY)) as IndexFailures | null ?? (this.wasCutOff() ? { count: 0, reason: CUT_OFF, stopped: true } : null);
  }

  /** After a run over the whole workspace. `stopped`: why it did not finish. */
  setFailures(failed: Map<string, string>, stopped?: string): void {
    if (!failed.size && stopped === undefined && !this.getFailures()) return;
    this.write(() => this.putFailures([...failed.keys()], stopped ?? failed.values().next().value, stopped !== undefined));
  }

  /** After a run over some files: those that failed, and those that are fine now. */
  updateFailures(failed: Map<string, string>, fine: string[]): void {
    if (!failed.size && !this.getFailures()) return;
    this.write(() => {
      const before = this.getFailures();
      const paths = new Set((parseMeta(this.getMeta(FAILED_PATHS_KEY)) as string[] | null) ?? []);
      for (const p of fine) paths.delete(p);
      for (const p of failed.keys()) paths.add(p);
      this.putFailures([...paths], before?.reason ?? failed.values().next().value, before?.stopped);
    });
  }

  private putFailures(paths: string[], reason = "unknown", stopped = false): void {
    if (paths.length || stopped) {
      this.setMeta(FAILED_KEY, JSON.stringify({ count: paths.length, reason, ...(stopped ? { stopped } : {}) } satisfies IndexFailures));
      this.setMeta(FAILED_PATHS_KEY, JSON.stringify(paths));
    } else {
      this.db.prepare("DELETE FROM meta WHERE key IN (?, ?)").run(FAILED_KEY, FAILED_PATHS_KEY);
    }
  }

  /** The git state stored at the last index, or undefined if none was recorded. */
  getIndexedGit(): GitState | undefined {
    const branch = this.getMeta("git_branch");
    const commit = this.getMeta("git_commit");
    if (!branch && !commit) return undefined;
    return { available: true, branch: branch || undefined, commit: commit || undefined };
  }

  add(chunk: Chunk): void { this.addBatch([chunk]); }

  addBatch(chunks: Chunk[]): void {
    this.write(() => { for (const c of chunks) this.insert(c); });
  }

  private insert(chunk: Chunk): void {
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
      hash: CHUNK_VERSION, // 0.9.0 has the id here: see forgetOlderFiles()
      symbol_name: chunk.symbolName ?? null,
      symbol_kind: chunk.symbolKind ?? null,
      parent_symbol: chunk.parentSymbol ?? null,
      language: chunk.language ?? null,
      contents: chunk.contents,
    });
    // The id is made of the path, the lines and the text, so whoever stored a
    // row with this one has stored this very chunk.
    if (!info.changes) return;
    if (!this.opened.stamped) {
      this.stamp(false);
      this.opened = { ...this.opened, kind: this.kind(), stamped: true };
    }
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

  /**
   * Put these files in place of what the index has for them. Each goes in as a
   * whole, so two processes that store the same file leave it as one of them
   * read it, never half and half.
   */
  replaceFiles(files: IndexedFile[]): void {
    for (let i = 0; i < files.length; ) {
      this.write(() => {
        const edges: GraphEdge[] = [];
        for (let chunks = 0; i < files.length && chunks < CHUNKS_PER_TRANSACTION; i++) {
          const file = files[i];
          if (this.isNewer(file.path)) continue;
          this.remove(file.path);
          for (const c of file.chunks) this.insert(c);
          this.upsertFileStmt.run(file.path, file.hash, Date.now());
          chunks += file.chunks.length;
          edges.push(...file.edges);
        }
        this.insertEdges(edges);
      });
    }
  }

  removeByPath(filePath: string): number {
    return this.write(() => {
      if (this.isNewer(filePath)) return 0;
      const removed = this.remove(filePath);
      // A run in another process may have read the file while it was still there.
      const run = this.otherRun();
      if (run && !run.opening) this.upsertFileStmt.run(filePath, REMOVED, Date.now());
      return removed;
    });
  }

  private remove(filePath: string): number {
    this.db.prepare("DELETE FROM graph_edges WHERE source_path = ?").run(filePath);
    this.deleteFileStmt.run(filePath); // also for a file without chunks, such as an empty one
    const rows = this.deleteByPathStmt.all(filePath) as { rowid: number }[];
    for (const r of rows) {
      if (this._vectorAvailable) this.deleteVecStmt!.run(BigInt(r.rowid));
      this.deleteFtsStmt.run(BigInt(r.rowid));
    }
    if (rows.length) this.db.prepare("DELETE FROM chunks WHERE path = ?").run(filePath);
    return rows.length;
  }

  upsertFile(filePath: string, hash: string): void {
    this.write(() => this.upsertFileStmt.run(filePath, hash, Date.now()));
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
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM files WHERE hash <> ?").get(REMOVED) as { n: number };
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
    this.assertNotRebuilt("Try again, or restart this one,");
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

  /** What has this name, methods and other members last. */
  getChunksBySymbol(symbolName: string, limit = 5, pathName?: string): Chunk[] {
    const order = "ORDER BY parent_symbol IS NOT NULL, parent_symbol = symbol_name, rowid LIMIT ?"; // a constructor after its class
    const rows = (pathName
      ? this.db.prepare(`SELECT * FROM chunks WHERE symbol_name = ? AND path = ? ${order}`).all(symbolName, pathName, limit)
      : this.db.prepare(`SELECT * FROM chunks WHERE symbol_name = ? ${order}`).all(symbolName, limit)) as ChunkRow[];
    return rows.map(rowToChunk);
  }

  getChunksByPath(pathName: string, limit = 5): Chunk[] {
    const rows = this.db.prepare("SELECT * FROM chunks WHERE path = ? ORDER BY start_line LIMIT ?").all(pathName, limit) as ChunkRow[];
    return rows.map(rowToChunk);
  }

  /** `outsideFunctions`: only chunks that are neither a function nor a method. */
  getChunksReferencingIdentifier(identifier: string, pathFilter?: string, limit = 8, outsideFunctions = false): Chunk[] {
    // Use the FTS index instead of a full-table `contents LIKE '%x%'` scan. The
    // identifier is tokenized the same way the content was (unicode61), so an
    // exact-phrase match finds the same whole-word occurrences the regex below
    // already required; the regex is kept to enforce exact case + word bounds.
    const words = identifier.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
    if (!words.length) return [];
    const match = `"${words.join(" ")}"`;
    const sql = `SELECT c.* FROM chunks_fts f JOIN chunks c ON c.rowid = f.rowid WHERE chunks_fts MATCH ?
      ${pathFilter ? "AND c.path = ?" : ""} ${outsideFunctions ? "AND COALESCE(c.symbol_kind, '') NOT IN ('function', 'method')" : ""} LIMIT ?`;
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
    const files = (this.db.prepare("SELECT path, hash, last_indexed FROM files WHERE hash <> ?").all(REMOVED) as { path: string; hash: string; last_indexed: number }[]).map(r => ({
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
    this.write(() => this.insertEdges(edges));
  }

  private insertEdges(edges: GraphEdge[]): void {
    if (!edges.length) return;
    this.addImportColumns();
    const stmt = this.db.prepare(`
      INSERT INTO graph_edges (source_path, source_symbol, target_path, target_symbol, kind, confidence, import_path, import_symbol, import_within)
      VALUES (@source, @sourceSymbol, @file, @symbol, @kind, @confidence, @name, @member, @within)
    `);
    for (const e of edges) {
      const name = e.targetPath, member = e.targetSymbol ?? null;
      const target = this.resolver && name !== e.sourcePath ? linkTarget(name, member, e.sourcePath, this.resolver.resolve) : { file: name, symbol: member };
      stmt.run({
        source: e.sourcePath, sourceSymbol: e.sourceSymbol ?? null, ...target, kind: e.kind, confidence: e.confidence,
        name, member, within: e.within?.join("-") ?? null,
      });
    }
  }

  /** What an edge said before resolveGraphTargets, and GraphEdge.within. 0.9.0 has no such columns, and leaves them empty. */
  private addImportColumns(): void {
    for (const column of this.missingImportColumns()) this.db.exec(`ALTER TABLE graph_edges ADD COLUMN ${column} TEXT`);
  }

  private missingImportColumns(): string[] {
    const has = new Set((this.db.pragma("table_info(graph_edges)") as { name: string }[]).map(c => c.name));
    return ["import_path", "import_symbol", "import_within"].filter(column => !has.has(column));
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
  forgetGraphVersion(): void {
    this.write(() => this.db.prepare("DELETE FROM meta WHERE key = 'graph_version'").run());
  }

  /** After that. Hardly any old edge is left then: dropping them all at once takes seconds in a big index. */
  setGraphCurrent(): void {
    this.write(() => {
      this.addImportColumns();
      this.db.prepare("DELETE FROM graph_edges WHERE import_path IS NULL").run();
      this.setMeta("graph_version", GRAPH_VERSION);
    });
  }

  /** Whether every file was cut by this version. 0.9.0 left some code out. */
  areChunksCurrent(): boolean { return this.getMeta("chunk_version") === CHUNK_VERSION; }
  setChunksCurrent(): void { this.setMeta("chunk_version", CHUNK_VERSION); }

  /** A server of 0.9.0 that still runs stores the files that are saved in its
   *  own way, also in an index of this version. Without a hash they are read again. */
  forgetOlderFiles(): void {
    if (!this.areChunksCurrent()) return;
    this.write(() => this.db.prepare("DELETE FROM files WHERE path IN (SELECT path FROM chunks WHERE hash = id)").run());
  }

  /** Drops what a file says about others. What others say about it stays: they
   *  are not read again when only this file changes. */
  removeGraphEdgesByPath(filePath: string): void {
    this.write(() => this.db.prepare("DELETE FROM graph_edges WHERE source_path = ?").run(filePath));
  }

  /** What the index will have at the end of a run. Edges that are stored in it
   *  point at the right files at once, and are not written a second time. */
  expectFiles(paths: string[]): void { this.resolver = linkResolver(paths.sort()); }

  /**
   * Points import edges at the files they mean. Extraction sees one file at a
   * time, so it can only record `./b` as "src/b", which no lookup by path finds.
   * That name is kept: when files come, go or are renamed, the edge has to
   * follow, and the file that has the import is not read again for it.
   *
   * The index says for which files this was done, and up to which edge. New
   * edges have higher ids, so whoever comes next, in any process, goes on from
   * there. Many edges take seconds: where they point is worked out while others
   * can write, and stored in small parts.
   */
  resolveGraphTargets(): void {
    type Edge = { id: number; source: string; target: string; symbol: string | null; name: string; member: string | null };
    if (this.missingImportColumns().length) this.write(() => this.addImportColumns());
    const next = this.db.prepare(`
      SELECT id, source_path AS source, target_path AS target, target_symbol AS symbol, import_path AS name, import_symbol AS member
      FROM graph_edges WHERE id > ? AND import_path != source_path ORDER BY id LIMIT ${EDGES_PER_TRANSACTION}`);
    const move = this.db.prepare("UPDATE graph_edges SET target_path = @file, target_symbol = @symbol WHERE id = @id");
    /** Changes when another connection has written. */
    const version = () => this.db.pragma("data_version", { simple: true }) as number;
    let seen: number | undefined, files = "", upTo = 0;
    let moved: ({ id: number } & ReturnType<typeof linkTarget>)[] = [];
    /** Works out the next part. False when none is left, or not for these files. */
    const look = (): boolean => {
      const now = version();
      if (now !== seen) {
        const paths = (this.db.prepare("SELECT path FROM files WHERE hash != ? UNION SELECT path FROM chunks").all(REMOVED) as { path: string }[]).map(r => r.path);
        // Whoever has changed them comes here as well, and that is for every edge.
        if (seen !== undefined && filesKey(paths) !== files) return false;
        [seen, files] = [now, filesKey(paths)];
        if (this.resolver?.files !== files) this.resolver = linkResolver(paths);
        const done = parseMeta(this.getMeta(LINKS_KEY)) as { files: string; upTo: number } | null;
        upTo = done?.files === files ? done.upTo : 0;
      }
      const edges = next.all(upTo) as Edge[];
      moved = [];
      for (const e of edges) {
        const target = linkTarget(e.name, e.member, e.source, this.resolver!.resolve);
        if (target.file !== e.target || target.symbol !== e.symbol) moved.push({ id: e.id, ...target });
      }
      upTo = edges.at(-1)?.id ?? upTo;
      return edges.length > 0;
    };
    while (look()) {
      const stored = this.write(() => {
        if (version() !== seen && !look()) return false;
        for (const edge of moved) move.run(edge);
        this.setMeta(LINKS_KEY, JSON.stringify({ files, upTo }));
        return true;
      });
      if (!stored) return;
    }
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

  /** Bound candidate files, so many calls in one module cannot hide other callers.
   * A matching symbol earns priority but every candidate still needs AST validation. */
  getCallerSources(file: string, symbol?: string): string[] {
    return this.db.prepare(`
      SELECT source_path FROM graph_edges
      WHERE target_path = ? AND +kind IN ('imports', 'calls')
      GROUP BY source_path
      ORDER BY MAX(CASE WHEN target_symbol = ? THEN
        CASE WHEN kind = 'calls' THEN 2 ELSE 1 END
        ELSE 0 END) DESC, source_path
      LIMIT 500
    `).pluck().all(file, symbol ?? null) as string[];
  }

  /** A bounded, read-only view for the architecture explorer. */
  graphSample(limit: number): GraphEdge[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5001) throw Error("Invalid graph sample size.");
    const rows = this.db.prepare("SELECT * FROM graph_edges WHERE source_path <> target_path LIMIT ?").all(limit);
    return rows.map(rowToEdge);
  }

  getGraphEdgeCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM graph_edges").get() as { n: number };
    return row.n;
  }

  close(): void {
    try { if (this.run?.lacks) this.setFailures(new Map(), CUT_OFF); } catch {}
    try { this.endRun(); } catch {} // the database can be closed or locked; the note goes stale by itself
    try { this.db?.close(); } catch {}
  }
}

/** The kind of an index that nothing has been said about. */
const UNSTAMPED = JSON.stringify([null, null, null]);

/** The hash of a file that was deleted while another process had a run going
 *  on: it keeps that run from putting the file back, and goes when it ends. */
const REMOVED = "";

/** Why files are missing after a run that could not say so itself. */
const CUT_OFF = "the last index run was stopped before its end. The next one does the rest";

/** For a copy of an index, which nobody goes on with. What the run had not stored yet is missing there. */
export function endRunIn(db: BetterSqlite3Database): void {
  const { value } = db.prepare("SELECT value FROM meta WHERE key = ?").get(RUN_KEY) as { value: string } | undefined ?? {};
  if ((parseMeta(value ?? null) as Partial<IndexRun> | null)?.lacks) {
    db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)").run(FAILED_KEY, JSON.stringify({ count: 0, reason: CUT_OFF, stopped: true } satisfies IndexFailures));
  }
  db.prepare("DELETE FROM meta WHERE key = ?").run(RUN_KEY);
}

/** Says which files these are. */
function filesKey(sortedPaths: string[]): string {
  return createHash("sha256").update([LINKS_VERSION, ...sortedPaths].join("\n")).digest("hex");
}

function linkResolver(sortedPaths: string[]): { files: string; resolve: ReturnType<typeof moduleResolver> } {
  return { files: filesKey(sortedPaths), resolve: moduleResolver(sortedPaths) };
}

/** Where an import points: at a file and a name in it, or at what it says when that is no file here. */
function linkTarget(name: string, member: string | null, source: string, resolve: ReturnType<typeof moduleResolver>): { file: string; symbol: string | null } {
  // Python: `from pkg import b` is the module pkg/b.py, if there is one.
  const module = member && source.endsWith(".py") ? resolve(`${name.replace(/\/$/, "")}/${member}`, source) : undefined;
  return { file: module ?? resolve(name, source) ?? name.replace(/^\.\/(?=.)|(?<=.)\/$/g, ""), symbol: module ? null : member };
}

function otherVersion(schema: string): string {
  return `it was written by a different version of oce (index format v${schema}, this version reads v${SCHEMA_VERSION})`;
}

function parseMeta(value: string | null): unknown {
  try { return JSON.parse(value ?? "null"); } catch { return null; }
}

/** The run noted in a database that is not open here. */
function runIn(dbPath: string): IndexRun | null {
  let db: BetterSqlite3Database | undefined;
  try {
    const mod = requireFromHere("better-sqlite3");
    db = new (mod.default ?? mod)(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 }) as BetterSqlite3Database;
    return liveRun((db.prepare("SELECT value FROM meta WHERE key = ?").get(RUN_KEY) as { value: string } | undefined)?.value);
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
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
    ...(r.import_within ? { within: r.import_within.split("-").map(Number) } : {}),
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
