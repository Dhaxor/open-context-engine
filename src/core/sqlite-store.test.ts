import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { once } from "events";
import { IndexMismatchError, KeywordFallbackRefusedError, SqliteStore, SqliteStoreOptions, readStoreIdentity } from "./sqlite-store";
import { Chunk } from "./types";

const DIM = 4;

function makeVec(seed: number, dim = DIM): number[] {
  const v = new Array(dim).fill(0).map((_, i) => Math.sin(seed + i * 0.37));
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map(x => x / norm);
}

function makeChunk(id: string, opts: Partial<Chunk> = {}): Chunk {
  return {
    id,
    path: opts.path ?? `src/${id}.ts`,
    startLine: opts.startLine ?? 1,
    endLine: opts.endLine ?? 10,
    contents: opts.contents ?? `function ${id}() { return ${id}; }`,
    vector: opts.vector ?? makeVec(id.charCodeAt(0)),
    symbolName: opts.symbolName,
    symbolKind: opts.symbolKind,
    parentSymbol: opts.parentSymbol,
    language: opts.language,
  };
}

async function freshStore(): Promise<{ store: SqliteStore; dir: string }> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-test-"));
  const store = new SqliteStore(dir, DIM);
  await store.initialize();
  return { store, dir };
}

describe("SqliteStore", () => {
  let store: SqliteStore;
  let dir: string;

  beforeEach(async () => {
    ({ store, dir } = await freshStore());
  });

  afterEach(async () => {
    try { store.close(); } catch {}
    try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch {}
  });

  it("limits caller lookups by distinct source and prioritizes the requested symbol", () => {
    const edge = { sourcePath: "a.ts", targetPath: "lib.ts", kind: "calls" as const, confidence: 1 };
    store.addGraphEdges([
      ...Array.from({ length: 550 }, (_, i) => ({ ...edge, sourceSymbol: "fn" + i })),
      { ...edge, sourcePath: "b.ts", kind: "imports" },
      { ...edge, sourcePath: "z.ts", targetSymbol: "render" },
      { ...edge, sourcePath: "other.ts", targetPath: "other.ts" },
    ]);
    expect(store.getCallerSources("lib.ts")).toEqual(["a.ts", "b.ts", "z.ts"]);
    expect(store.getCallerSources("lib.ts", "render")).toEqual(["z.ts", "a.ts", "b.ts"]);
    store.addGraphEdges(Array.from({ length: 510 }, (_, i) => ({ ...edge, sourcePath: "c" + i + ".ts" })));
    const page = store.getCallerSources("lib.ts", "render");
    expect(page).toHaveLength(500);
    expect(page[0]).toBe("z.ts");
  });

  it("starts empty", () => {
    expect(store.getChunkCount()).toBe(0);
    expect(store.getFileCount()).toBe(0);
    expect(store.getIndexedPaths()).toEqual([]);
  });

  it("adds a chunk and reports counts", () => {
    store.add(makeChunk("a"));
    expect(store.getChunkCount()).toBe(1);
    expect(store.getIndexedPaths()).toEqual(["src/a.ts"]);
  });

  it("addBatch is transactional", () => {
    store.addBatch([makeChunk("a"), makeChunk("b"), makeChunk("c")]);
    expect(store.getChunkCount()).toBe(3);
  });

  it("rejects chunks without a vector", () => {
    const bad: Chunk = { ...makeChunk("a"), vector: undefined };
    expect(() => store.add(bad)).toThrow(/embedding vector/);
  });

  it("rejects chunks with the wrong dimension", () => {
    const bad = makeChunk("a", { vector: [0, 0, 0] });
    expect(() => store.add(bad)).toThrow(/dimension mismatch/);
  });

  it("removeByPath deletes chunks, vectors, and fts rows", () => {
    store.add(makeChunk("a"));
    store.add(makeChunk("b", { path: "src/b.ts" }));
    const removed = store.removeByPath("src/a.ts");
    expect(removed).toBe(1);
    expect(store.getIndexedPaths()).toEqual(["src/b.ts"]);
  });

  it("upsertFile records file hashes", () => {
    store.upsertFile("src/a.ts", "hash-1");
    store.upsertFile("src/a.ts", "hash-2");
    const hashes = store.getFileHashes();
    expect(hashes.get("src/a.ts")).toBe("hash-2");
    expect(store.getFileCount()).toBe(1);
  });

  it("vectorSearch returns nearest chunk first", () => {
    const anchor = makeVec(1);
    store.add(makeChunk("near", { vector: anchor }));
    store.add(makeChunk("far", { vector: makeVec(1000) }));
    const results = store.vectorSearch(anchor, 2);
    expect(results).toHaveLength(2);
    expect(results[0].chunk.id).toBe("near");
  });

  it("vectorSearch respects pathPrefix", () => {
    store.add(makeChunk("a", { path: "src/a.ts" }));
    store.add(makeChunk("b", { path: "tests/b.ts" }));
    const results = store.vectorSearch(makeVec(1), 10, "tests/");
    expect(results.map(r => r.chunk.path)).toEqual(["tests/b.ts"]);
  });

  it("vectorSearch over-fetches so a path-scoped hit isn't lost behind closer out-of-scope chunks", () => {
    const anchor = makeVec(1);
    // Many near, out-of-prefix chunks would fill a small KNN cut and starve the
    // single in-prefix match if filtering happened only after the cut.
    for (let i = 0; i < 40; i++) store.add(makeChunk(`src${i}`, { path: `src/f${i}.ts`, vector: makeVec(1 + i * 0.001) }));
    store.add(makeChunk("target", { path: "tests/target.ts", vector: makeVec(1.05) }));
    const results = store.vectorSearch(anchor, 3, "tests/");
    expect(results.map(r => r.chunk.path)).toContain("tests/target.ts");
  });

  it("clears chunks, files, and graph edges when a re-index is forced", async () => {
    store.add(makeChunk("a"));
    store.upsertFile("src/a.ts", "hash-1");
    store.addGraphEdges([{ sourcePath: "src/a.ts", targetPath: "src/b.ts", kind: "imports", confidence: 1 }]);
    expect(store.getChunkCount()).toBe(1);
    expect(store.getFileCount()).toBe(1);
    expect(store.getGraphEdgeCount()).toBe(1);
    store.close();
    // Reopening with a different embedding dimension forces a clean re-index.
    const s2 = new SqliteStore(dir, DIM + 4);
    await s2.initialize();
    expect(s2.getChunkCount()).toBe(0);
    expect(s2.getFileCount()).toBe(0);
    expect(s2.getGraphEdgeCount()).toBe(0);
    s2.close();
  });

  it("bm25Search finds keyword matches", () => {
    store.add(makeChunk("login", { contents: "function authenticateUser(password: string) {}" }));
    store.add(makeChunk("misc", { contents: "function renderButton() {}" }));
    const results = store.bm25Search("authenticateUser", 5);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].chunk.id).toBe("login");
  });

  it("bm25Search returns [] for gibberish with no tokens", () => {
    store.add(makeChunk("a"));
    expect(store.bm25Search("!!!", 5)).toEqual([]);
  });

  it("getChunksReferencingIdentifier finds whole-word references via FTS", () => {
    store.add(makeChunk("a", { contents: "function authenticate() { return token; }" }));
    store.add(makeChunk("b", { contents: "function renderButton() { return ui; }" }));
    const hits = store.getChunksReferencingIdentifier("authenticate");
    expect(hits.map(c => c.id)).toEqual(["a"]);
  });

  it("getChunksReferencingIdentifier does not match substrings of larger tokens", () => {
    store.add(makeChunk("a", { contents: "function superAuthenticateUser() {}" }));
    store.add(makeChunk("b", { contents: "function authenticate() {}" }));
    const hits = store.getChunksReferencingIdentifier("authenticate");
    expect(hits.map(c => c.id)).toEqual(["b"]);
  });

  it("getChunksReferencingIdentifier is case-sensitive (exact identifier)", () => {
    store.add(makeChunk("a", { contents: "function Authenticate() {}" }));
    const hits = store.getChunksReferencingIdentifier("authenticate");
    expect(hits).toEqual([]);
  });

  it("getChunksReferencingIdentifier respects a path filter", () => {
    store.add(makeChunk("a", { path: "src/a.ts", contents: "call doThing();" }));
    store.add(makeChunk("b", { path: "tests/b.ts", contents: "call doThing();" }));
    const hits = store.getChunksReferencingIdentifier("doThing", "tests/b.ts");
    expect(hits.map(c => c.path)).toEqual(["tests/b.ts"]);
  });

  it("getChunksBySymbol indexes by symbol_name", () => {
    store.add(makeChunk("a", { symbolName: "renderHeader", symbolKind: "function" }));
    store.add(makeChunk("b", { symbolName: "renderFooter", symbolKind: "function" }));
    const hits = store.getChunksBySymbol("renderHeader");
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe("a");
  });

  it("auto-deletes legacy JSON files on first open", async () => {
    const legacyDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "legacy-"));
    await fs.promises.writeFile(path.join(legacyDir, "store.json"), "{}");
    await fs.promises.writeFile(path.join(legacyDir, "vectors.json"), "[]");
    const s = new SqliteStore(legacyDir, DIM);
    await s.initialize();
    expect(fs.existsSync(path.join(legacyDir, "store.json"))).toBe(false);
    expect(fs.existsSync(path.join(legacyDir, "vectors.json"))).toBe(false);
    s.close();
    await fs.promises.rm(legacyDir, { recursive: true, force: true });
  });

  it("round-trips indexed git state", () => {
    expect(store.getIndexedGit()).toBeUndefined();
    store.setIndexedGit({ available: true, branch: "main", commit: "abc123" });
    expect(store.getIndexedGit()).toEqual({ available: true, branch: "main", commit: "abc123" });
    store.setIndexedGit(undefined);
    expect(store.getIndexedGit()).toBeUndefined();
  });

  it("persists across reopen", async () => {
    store.add(makeChunk("a"));
    store.close();
    const s2 = new SqliteStore(dir, DIM);
    await s2.initialize();
    expect(s2.getChunkCount()).toBe(1);
    s2.close();
  });

  describe("bm25 ranking (porter stemming + column weights)", () => {
    it("stems query words to match identifier/path morphology", () => {
      // "chunks" (query) must reach "chunker"/"chunking" (code) — without
      // stemming these are disjoint tokens and the real ast-chunker.ts
      // never surfaced for chunking queries.
      store.add(makeChunk("c1", {
        path: "src/core/ast-chunker.ts",
        symbolName: "AstChunker",
        contents: "class AstChunker { /* chunking code along boundaries */ }",
      }));
      const hits = store.bm25Search("split code into chunks", 5);
      expect(hits.some(h => h.chunk.path === "src/core/ast-chunker.ts")).toBe(true);
    });

    it("ranks a path/symbol match above heavy content repetition", () => {
      // store.ts spams "chunk" in its body (table names); chunker.ts matches
      // on path + symbol. The weighted bm25 must put chunker.ts first.
      store.add(makeChunk("spam", {
        path: "src/core/store.ts",
        symbolName: "Store",
        contents: Array.from({ length: 60 }, () => "insert into chunks (chunk) values (chunk);").join("\n"),
      }));
      store.add(makeChunk("real", {
        path: "src/core/chunker.ts",
        symbolName: "CodeChunker",
        contents: "export class CodeChunker { split(file) { return pieces; } }",
      }));
      const hits = store.bm25Search("chunker", 5);
      expect(hits[0]?.chunk.path).toBe("src/core/chunker.ts");
    });

    it("camel-split symbols are lexically reachable", () => {
      // "StepBudget" is one unicode61 token; the split copy ("Step Budget")
      // lets the stemmed query word "steps" land on the symbol column.
      store.add(makeChunk("sb", {
        path: "src/agent/step-budget.ts",
        symbolName: "StepBudget",
        contents: "export class StepBudget { remaining() { return 1; } }",
      }));
      const hits = store.bm25Search("limiting agent tool steps", 5);
      expect(hits.some(h => h.chunk.symbolName === "StepBudget")).toBe(true);
    });
  });
});

describe("SqliteStore read-only opens never destroy the index", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /** A populated store at `dim`, closed and left on disk. */
  async function seeded(dim: number): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-ro-"));
    dirs.push(dir);
    const store = new SqliteStore(dir, dim);
    await store.initialize();
    store.add(makeChunk("a", { vector: makeVec(1, dim) }));
    store.upsertFile("src/a.ts", "hash-a");
    store.close();
    return dir;
  }

  it("keeps the data when the embedding dimension no longer matches", async () => {
    const dir = await seeded(4);
    // This is the `oce status` bug: opening with a different provider's
    // dimension used to delete every chunk as a side effect of reporting.
    const reader = new SqliteStore(dir, 8, { readOnly: true });
    await reader.initialize();

    expect(reader.getChunkCount()).toBe(1);
    expect(reader.getFileCount()).toBe(1);
    expect(reader.getStaleReason()).toContain("embedding dimension changed from 4 to 8");
    reader.close();
  });

  it("leaves the store openable at its original dimension afterwards", async () => {
    const dir = await seeded(4);
    const reader = new SqliteStore(dir, 8, { readOnly: true });
    await reader.initialize();
    reader.close();

    // The read must not have stamped the mismatched dimension into meta —
    // that would make the next real open trust a store it should rebuild.
    const original = new SqliteStore(dir, 4);
    await original.initialize();
    expect(original.getChunkCount()).toBe(1);
    expect(original.getStaleReason()).toBeNull();
    original.close();
  });

  it.each([
    ["dimension", 8, "voyage:a"],
    ["model", 4, "voyage:b"],
  ])("keeps vectors and full-text rows when the %s no longer matches", async (_what, dim, embeddingModel) => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-ro-"));
    dirs.push(dir);
    const store = new SqliteStore(dir, 4, { embeddingModel: "voyage:a" });
    await store.initialize();
    store.add(makeChunk("alpha", { vector: makeVec(1, 4) }));
    store.close();

    const reader = new SqliteStore(dir, dim, { embeddingModel, readOnly: true });
    await reader.initialize();
    expect(reader.getStaleReason()).toContain("embedding");
    reader.close();

    // Counting chunks is not enough: they survived while both search indexes
    // were dropped, which left a store that looked full and matched nothing.
    const original = new SqliteStore(dir, 4, { embeddingModel: "voyage:a" });
    await original.initialize();
    expect(original.vectorSearch(makeVec(1, 4), 5)).toHaveLength(1);
    expect(original.bm25Search("alpha", 5)).toHaveLength(1);
    original.close();
  });

  it.each([
    ["an incremental index would skip every file", ""],
    ["a full index already emptied it", "DELETE FROM chunks; DELETE FROM files;"],
  ])("repairs an index that lost its vectors to an older version (%s)", async (_state, then) => {
    const dir = await seeded(4);
    const damaged = new SqliteStore(dir, 4);
    await damaged.initialize();
    // What a read-only open at another dimension did, up to 0.9.0.
    (damaged as any).db.exec(`DROP TABLE chunks_vec; DROP TABLE chunks_fts; CREATE VIRTUAL TABLE chunks_vec USING vec0(embedding float[8] distance_metric=cosine); ${then}`);
    damaged.close();

    const reader = new SqliteStore(dir, 4, { readOnly: true });
    await reader.initialize();
    expect(reader.getStaleReason()).toContain("lost its vectors");
    reader.close();

    const writer = new SqliteStore(dir, 4);
    await writer.initialize();
    expect(writer.getFileCount()).toBe(0);
    writer.add(makeChunk("alpha", { vector: makeVec(1, 4) }));
    expect(writer.vectorSearch(makeVec(1, 4), 5)).toHaveLength(1);
    expect(writer.bm25Search("alpha", 5)).toHaveLength(1);
    writer.close();
  });

  it("notices when only some chunks still have a vector", async () => {
    const dir = await seeded(4);
    const damaged = new SqliteStore(dir, 4);
    await damaged.initialize();
    // The same damage at an equal dimension, then one file indexed on top.
    (damaged as any).db.exec("DELETE FROM chunks_vec; DELETE FROM chunks_fts;");
    damaged.add(makeChunk("beta", { vector: makeVec(2, 4) }));
    damaged.close();

    const reader = new SqliteStore(dir, 4, { readOnly: true });
    await reader.initialize();
    expect(reader.getStaleReason()).toContain("lost its vectors");
    reader.close();
  });

  it("does not take an index for damaged that another process adds to while it is counted", async () => {
    const dir = await seeded(4);
    const indexing = new SqliteStore(dir, 4);
    await indexing.initialize();
    (indexing as any).db.pragma("busy_timeout = 0");
    const count = SqliteStore.prototype.getChunkCount;
    let added = 0;
    const spy = vi.spyOn(SqliteStore.prototype, "getChunkCount").mockImplementation(function (this: SqliteStore) {
      // The vectors have been counted and the chunks have not.
      if (!added++) expect(() => indexing.addBatch([makeChunk("beta", { vector: makeVec(2, 4) })])).toThrow(/locked/);
      return count.call(this);
    });
    const opened = new SqliteStore(dir, 4);
    await opened.initialize();
    spy.mockRestore();
    expect(added).toBeGreaterThan(0);
    indexing.addBatch([makeChunk("beta", { vector: makeVec(2, 4) })]);
    expect(opened.getChunkCount()).toBe(2);
    expect(opened.vectorSearch(makeVec(2, 4), 5)).toHaveLength(2);
    opened.close();
    indexing.close();
  });

  it("still rebuilds on a normal (writable) open", async () => {
    const dir = await seeded(4);
    const writer = new SqliteStore(dir, 8);
    await writer.initialize();
    // Indexing runs still need the destructive path to reach a consistent state.
    expect(writer.getChunkCount()).toBe(0);
    expect(writer.getStaleReason()).toBeNull();
    writer.close();
  });

  it("reports no stale reason when everything matches", async () => {
    const dir = await seeded(4);
    const reader = new SqliteStore(dir, 4, { readOnly: true });
    await reader.initialize();
    expect(reader.getStaleReason()).toBeNull();
    expect(reader.getChunkCount()).toBe(1);
    reader.close();
  });

  it("opens a fresh store read-only without complaint", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-ro-"));
    dirs.push(dir);
    const reader = new SqliteStore(dir, 4, { readOnly: true });
    await reader.initialize();
    expect(reader.getChunkCount()).toBe(0);
    expect(reader.getStaleReason()).toBeNull();
    reader.close();
  });
});

describe("SqliteStore embedding model identity", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  async function tmp(): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-model-"));
    dirs.push(dir);
    return dir;
  }
  async function openWith(dir: string, embeddingModel?: string, extra: object = {}): Promise<SqliteStore> {
    const store = new SqliteStore(dir, DIM, { ...(embeddingModel ? { embeddingModel } : {}), ...extra });
    await store.initialize();
    return store;
  }

  it("rebuilds when the model changes at the same dimension", async () => {
    const dir = await tmp();
    const first = await openWith(dir, "ollama:nomic-embed-text");
    first.add(makeChunk("a"));
    first.close();

    // Same dimension, different vector space: keeping the old vectors would
    // rank the new model's queries against them at random.
    const switched = await openWith(dir, "ollama:embeddinggemma");
    expect(switched.getChunkCount()).toBe(0);
    switched.close();
  });

  it("keeps the index when the model is unchanged", async () => {
    const dir = await tmp();
    const first = await openWith(dir, "voyage:voyage-code-3");
    first.add(makeChunk("a"));
    first.close();
    const again = await openWith(dir, "voyage:voyage-code-3");
    expect(again.getChunkCount()).toBe(1);
    again.close();
  });

  it("adopts the current model for a store stamped before model identity existed", async () => {
    const dir = await tmp();
    const legacy = await openWith(dir); // no model recorded
    legacy.add(makeChunk("a"));
    legacy.close();
    const upgraded = await openWith(dir, "voyage:voyage-code-3");
    expect(upgraded.getChunkCount()).toBe(1);
    upgraded.close();
    // ...and from then on a change is detected.
    const switched = await openWith(dir, "openai:some-other-1024-model");
    expect(switched.getChunkCount()).toBe(0);
    switched.close();
  });

  it("reports a model change instead of rebuilding when opened read-only", async () => {
    const dir = await tmp();
    const first = await openWith(dir, "ollama:nomic-embed-text");
    first.add(makeChunk("a"));
    first.close();
    const reader = await openWith(dir, "ollama:embeddinggemma", { readOnly: true });
    expect(reader.getChunkCount()).toBe(1);
    expect(reader.getStaleReason()).toContain("embedding model changed");
    reader.close();
  });
});

describe("SqliteStore keyword-only by choice", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  async function tmp(): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-kw-"));
    dirs.push(dir);
    return dir;
  }

  it("runs keyword-only without loading sqlite-vec", async () => {
    const store = new SqliteStore(await tmp(), DIM, { keywordOnly: "fallback" });
    await store.initialize();
    expect(store.isVectorAvailable()).toBe(false);
    expect(store.getVectorDiagnosis()?.kind).toBe("keyword_only");
    store.close();
  });

  it("indexes and finds by keyword in that mode", async () => {
    const store = new SqliteStore(await tmp(), DIM, { keywordOnly: "fallback" });
    await store.initialize();
    store.add(makeChunk("parser", { contents: "function parseConfigFile() { return tokens; }", vector: undefined }));
    const hits = store.bm25Search("parseConfigFile", 5);
    expect(hits.map(h => h.chunk.id)).toEqual(["parser"]);
    store.close();
  });

  it("refuses a fallback that would wipe an existing vector index", async () => {
    const dir = await tmp();
    const vectors = new SqliteStore(dir, DIM);
    await vectors.initialize();
    vectors.add(makeChunk("a"));
    vectors.close();

    // "I opened a shell without my API key" is not a request to throw away
    // embeddings that cost money to build.
    const fallback = new SqliteStore(dir, DIM, { keywordOnly: "fallback" });
    await expect(fallback.initialize()).rejects.toThrow(KeywordFallbackRefusedError);

    const intact = new SqliteStore(dir, DIM);
    await intact.initialize();
    expect(intact.getChunkCount()).toBe(1);
    intact.close();
  });

  it("explains how to recover in the refusal", async () => {
    const dir = await tmp();
    const vectors = new SqliteStore(dir, DIM);
    await vectors.initialize();
    vectors.add(makeChunk("a"));
    vectors.close();
    const fallback = new SqliteStore(dir, DIM, { keywordOnly: "fallback" });
    await expect(fallback.initialize()).rejects.toThrow(/oce setup/);
  });

  it("rebuilds a vector-stamped store with no chunks — there are no embeddings to lose", async () => {
    const dir = await tmp();
    // The mode is stamped on open, so a first index that failed for want of a
    // key leaves a vector-stamped but empty store behind.
    const failedFirstRun = new SqliteStore(dir, DIM);
    await failedFirstRun.initialize();
    failedFirstRun.close();

    const fallback = new SqliteStore(dir, DIM, { keywordOnly: "fallback" });
    await fallback.initialize();
    expect(fallback.isVectorAvailable()).toBe(false);
    fallback.add(makeChunk("parser", { contents: "function parseConfigFile() {}", vector: undefined }));
    expect(fallback.bm25Search("parseConfigFile", 5).map(h => h.chunk.id)).toEqual(["parser"]);
    fallback.close();
  });

  it("lets an explicit choice transition a vector index like any mode change", async () => {
    const dir = await tmp();
    const vectors = new SqliteStore(dir, DIM);
    await vectors.initialize();
    vectors.add(makeChunk("a"));
    vectors.close();

    // The user asked for keyword-only; that is a deliberate rebuild.
    const explicit = new SqliteStore(dir, DIM, { keywordOnly: "explicit" });
    await explicit.initialize();
    expect(explicit.isVectorAvailable()).toBe(false);
    expect(explicit.getChunkCount()).toBe(0);
    explicit.close();
  });

  it("reopens a keyword-only index as keyword-only without complaint", async () => {
    const dir = await tmp();
    const first = new SqliteStore(dir, DIM, { keywordOnly: "fallback" });
    await first.initialize();
    first.add(makeChunk("a", { vector: undefined }));
    first.close();

    const again = new SqliteStore(dir, DIM, { keywordOnly: "fallback" });
    await again.initialize();
    expect(again.getChunkCount()).toBe(1);
    again.close();
  });

  it("reports rather than refuses when opened read-only", async () => {
    const dir = await tmp();
    const vectors = new SqliteStore(dir, DIM);
    await vectors.initialize();
    vectors.add(makeChunk("a"));
    vectors.close();

    // `oce status` must describe the mismatch, not throw on it.
    const reader = new SqliteStore(dir, DIM, { keywordOnly: "fallback", readOnly: true });
    await reader.initialize();
    expect(reader.getChunkCount()).toBe(1);
    expect(reader.getStaleReason()).toContain("different search mode");
    reader.close();
  });
});

describe("SqliteStore keyword-only mode (sqlite-vec unavailable)", () => {
  // Mirrors the real resolver's missing-platform throw — the message must
  // classify as sqlite_vec_platform for the store to degrade (an unknown
  // load failure on a binary that EXISTS stays fatal by design).
  const brokenVec = {
    resolveVecPath: (): string => {
      throw new Error("Could not locate sqlite-vec native extension. (test stub)");
    },
  };
  const dirs: string[] = [];

  afterEach(async () => {
    for (const d of dirs.splice(0)) {
      try { await fs.promises.rm(d, { recursive: true, force: true }); } catch {}
    }
  });

  async function keywordOnlyStore(dir?: string): Promise<{ store: SqliteStore; dir: string }> {
    const d = dir ?? (await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-kw-")));
    if (!dir) dirs.push(d);
    const store = new SqliteStore(d, DIM, brokenVec);
    await store.initialize();
    return { store, dir: d };
  }

  function vectorlessChunk(id: string, opts: Partial<Chunk> = {}): Chunk {
    const c = makeChunk(id, opts);
    delete (c as any).vector;
    return c;
  }

  it("initializes without vec0 and reports keyword-only", async () => {
    const { store } = await keywordOnlyStore();
    expect(store.isVectorAvailable()).toBe(false);
    expect(store.getVectorDiagnosis()).toBeDefined();
    store.close();
  });

  it("an unrecognized vec0 load failure stays fatal — no destructive degrade", async () => {
    // The resolver succeeds but the binary fails to load with a message the
    // classifier doesn't recognize as permanent (here: file doesn't exist).
    // Degrading would wipe a possibly fully-embedded index over a transient
    // blip, so this must throw instead.
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-kw-"));
    dirs.push(dir);
    const store = new SqliteStore(dir, DIM, { resolveVecPath: () => path.join(dir, "missing-vec0.so") });
    await expect(store.initialize()).rejects.toThrow();
  });

  it("accepts vector-less chunks and serves BM25 search; vectorSearch is empty", async () => {
    const { store } = await keywordOnlyStore();
    store.add(vectorlessChunk("alpha", { contents: "export function authenticateUser() { return session; }" }));
    store.add(vectorlessChunk("beta", { contents: "export function renderChart() { return svg; }" }));
    expect(store.getChunkCount()).toBe(2);
    const hits = store.bm25Search("authenticateUser", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].chunk.path).toBe("src/alpha.ts");
    expect(store.vectorSearch(makeVec(1), 5)).toEqual([]);
    store.close();
  });

  it("removeByPath works without vec statements", async () => {
    const { store } = await keywordOnlyStore();
    store.add(vectorlessChunk("gamma"));
    expect(store.removeByPath("src/gamma.ts")).toBe(1);
    expect(store.getChunkCount()).toBe(0);
    expect(store.bm25Search("gamma", 5)).toEqual([]);
    store.close();
  });

  it("persists across keyword-only reopens without wiping", async () => {
    const { store, dir } = await keywordOnlyStore();
    store.add(vectorlessChunk("delta"));
    store.close();
    const { store: reopened } = await keywordOnlyStore(dir);
    expect(reopened.isVectorAvailable()).toBe(false);
    expect(reopened.getChunkCount()).toBe(1);
    expect(reopened.bm25Search("delta", 5).length).toBeGreaterThan(0);
    reopened.close();
  });

  it("recreates the store when a keyword-only DB is reopened with vectors available", async () => {
    const { store, dir } = await keywordOnlyStore();
    store.add(vectorlessChunk("epsilon"));
    // A real hash row is the poison the rebuild must purge — without it the
    // getFileHashes assertion below would pass vacuously.
    store.upsertFile("src/epsilon.ts", "hash-kw");
    store.close();
    // Real vec0 loads in CI — the persisted fts-only state must force a clean
    // rebuild, otherwise hash-matched files would never get embeddings.
    const vecStore = new SqliteStore(dir, DIM);
    await vecStore.initialize();
    expect(vecStore.isVectorAvailable()).toBe(true);
    expect(vecStore.getChunkCount()).toBe(0);
    expect(vecStore.getFileHashes().size).toBe(0);
    vecStore.close();
  });

  it("recreates the store when a vector DB is reopened keyword-only", async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-kw-"));
    dirs.push(dir);
    const vecStore = new SqliteStore(dir, DIM);
    await vecStore.initialize();
    vecStore.add(makeChunk("zeta"));
    vecStore.upsertFile("src/zeta.ts", "hash1");
    vecStore.close();
    const { store } = await keywordOnlyStore(dir);
    expect(store.isVectorAvailable()).toBe(false);
    expect(store.getChunkCount()).toBe(0);
    expect(store.getFileHashes().size).toBe(0);
    store.add(vectorlessChunk("eta"));
    expect(store.bm25Search("eta", 5).length).toBeGreaterThan(0);
    store.close();
  });
});

describe("SqliteStore onMismatch: refuse", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  async function tmp(): Promise<string> {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-refuse-"));
    dirs.push(dir);
    return dir;
  }
  async function open(dir: string, dim: number, opts: SqliteStoreOptions): Promise<SqliteStore> {
    const store = new SqliteStore(dir, dim, opts);
    await store.initialize();
    return store;
  }
  const SEMANTIC: SqliteStoreOptions = { embeddingModel: "ollama:nomic-embed-text" };
  const KEYWORD: SqliteStoreOptions = { keywordOnly: "explicit" };

  it.each([
    ["another dimension", SEMANTIC, 8, SEMANTIC, /built for ollama:nomic-embed-text/],
    ["another model", SEMANTIC, 4, { embeddingModel: "ollama:mxbai" }, /oce index --provider ollama --model mxbai/],
    ["keyword search asked of a semantic index", SEMANTIC, 4, KEYWORD, /oce index --provider none/],
    ["semantic search asked of a keyword index", KEYWORD, 4, SEMANTIC, /built for keyword search only/],
  ])("leaves the index alone: %s", async (_what, built, dim, wanted, message) => {
    const dir = await tmp();
    const store = await open(dir, 4, built);
    store.add(makeChunk("alpha", { vector: built.keywordOnly ? undefined : makeVec(1, 4) }));
    store.upsertFile("src/alpha.ts", "hash");
    store.close();

    const refusal = open(dir, dim, { ...wanted, onMismatch: "refuse" });
    await expect(refusal).rejects.toThrow(IndexMismatchError);
    await expect(refusal).rejects.toThrow(message);
    await expect(refusal).rejects.toThrow(/not changed/);

    const intact = await open(dir, 4, built);
    expect(intact.getFileHashes().get("src/alpha.ts")).toBe("hash");
    expect(intact.bm25Search("alpha", 5)).toHaveLength(1);
    if (!built.keywordOnly) expect(intact.vectorSearch(makeVec(1, 4), 5)).toHaveLength(1);
    intact.close();
  });

  it.each([
    ["an older index format", "UPDATE meta SET value = '2' WHERE key = 'schema_version'", /index format v2/],
    ["lost vectors", "DELETE FROM chunks_vec", /lost its embeddings/],
  ])("leaves the index alone: %s", async (_what, damage, message) => {
    const dir = await tmp();
    const store = await open(dir, 4, SEMANTIC);
    store.add(makeChunk("alpha", { vector: makeVec(1, 4) }));
    (store as any).db.exec(damage);
    store.close();
    await expect(open(dir, 4, { ...SEMANTIC, onMismatch: "refuse" })).rejects.toThrow(message);
    expect(readStoreIdentity(dir)).toMatchObject({ populated: true, provider: "ollama" });

    // An index run still repairs it.
    const rebuilt = await open(dir, 4, { ...SEMANTIC, onMismatch: "verify" });
    expect(rebuilt.getChunkCount()).toBe(0);
    rebuilt.close();
  });

  it("opens a matching index, and leaves one for something else alone when it is empty too", async () => {
    const dir = await tmp();
    // What `oce index` has just begun to build looks like this, for one.
    (await open(dir, 4, SEMANTIC)).close();
    for (const [wanted, dim] of [[{ keywordOnly: "fallback" }, 4], [{ embeddingModel: "ollama:mxbai" }, 4], [SEMANTIC, 8]] as const) {
      const refusal = open(dir, dim, { ...wanted, onMismatch: "refuse" });
      await expect(refusal).rejects.toThrow(IndexMismatchError);
      await expect(refusal).rejects.toThrow(/nothing in it yet[^]*set up for ollama:nomic-embed-text[^]*To build it: oce index/);
      expect(readStoreIdentity(dir)).toEqual({ populated: false, hasVectors: true, provider: "ollama", model: "nomic-embed-text", dimension: 4 });
    }
    const matching = await open(dir, 4, { ...SEMANTIC, onMismatch: "refuse" });
    matching.add(makeChunk("alpha"));
    matching.close();
    const again = await open(dir, 4, { ...SEMANTIC, onMismatch: "refuse" });
    expect(again.getChunkCount()).toBe(1);
    again.close();
  });

  it("does not say what a new index is before there is something in it", async () => {
    const dir = await tmp();
    // The vector length can be a guess.
    const reader = await open(dir, 1024, { ...SEMANTIC, onMismatch: "refuse" });
    expect(readStoreIdentity(dir)).toBeNull();
    const builder = await open(dir, 4, { ...SEMANTIC, onMismatch: "verify" });
    expect(readStoreIdentity(dir)?.dimension).toBe(4);
    expect(reader.wasReplaced()).toBe(true);
    expect(() => reader.add(makeChunk("alpha", { vector: makeVec(1, 1024) }))).toThrow(/rebuilt by another process/);
    builder.close();
    reader.close();

    const other = await tmp();
    const first = await open(other, 4, { ...SEMANTIC, onMismatch: "refuse" });
    const second = await open(other, 4, { ...SEMANTIC, onMismatch: "refuse" });
    first.add(makeChunk("alpha"));
    expect(readStoreIdentity(other)).toMatchObject({ populated: true, dimension: 4 });
    second.add(makeChunk("beta")); // the same kind, so nobody has taken it away
    expect(second.wasReplaced()).toBe(false);
    expect(first.getChunkCount()).toBe(2);
    first.close(); second.close();
  });

  it.each(["verify", "refuse"] as const)("keeps a semantic index when sqlite-vec stops loading (%s)", async (onMismatch) => {
    const dir = await tmp();
    const store = await open(dir, 4, SEMANTIC);
    store.add(makeChunk("alpha", { vector: makeVec(1, 4) }));
    store.close();
    const noVec = { resolveVecPath: (): string => { throw new Error("Could not locate sqlite-vec native extension. (test stub)"); } };
    const refusal = open(dir, 4, { ...SEMANTIC, ...noVec, onMismatch });
    await expect(refusal).rejects.toThrow(KeywordFallbackRefusedError);
    await expect(refusal).rejects.toThrow(/ollama:nomic-embed-text[^]*sqlite-vec cannot be loaded/);
    expect(readStoreIdentity(dir)?.hasVectors).toBe(true);
  });
});

describe("readStoreIdentity", () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-id-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  async function build(opts: SqliteStoreOptions, chunk = true): Promise<void> {
    const store = new SqliteStore(dir, DIM, opts);
    await store.initialize();
    if (chunk) store.add(makeChunk("a", opts.keywordOnly ? { vector: undefined } : {}));
    store.close();
  }

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("says so when the folder cannot be written", async () => {
    await build({});
    const files = () => fs.readdirSync(dir).map(f => path.join(dir, f));
    try {
      for (const f of files()) fs.chmodSync(f, 0o444);
      fs.chmodSync(dir, 0o555);
      await expect(new SqliteStore(dir, DIM).initialize()).rejects.toThrow(/^Cannot open the index in .*\. oce has to write to this folder/);
    } finally {
      fs.chmodSync(dir, 0o755);
      for (const f of files()) fs.chmodSync(f, 0o644);
    }
  });

  it("returns null without a store, and for a file that is not one", () => {
    expect(readStoreIdentity(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, "context.db"), "not a database");
    expect(readStoreIdentity(dir)).toBeNull();
    expect(readStoreIdentity(path.join(dir, "missing"))).toBeNull();
    expect(fs.existsSync(path.join(dir, "missing"))).toBe(false);
  });

  it("reports what the vectors were built with", async () => {
    await build({ embeddingModel: "ollama:qwen3-embedding:0.6b" });
    expect(readStoreIdentity(dir)).toEqual({ populated: true, hasVectors: true, provider: "ollama", model: "qwen3-embedding:0.6b", dimension: DIM });
  });

  it("tells a keyword-only choice from a fallback, and a fallback never hides a choice", async () => {
    await build({ keywordOnly: "fallback" });
    expect(readStoreIdentity(dir)).toEqual({ populated: true, hasVectors: false, keywordOnly: "fallback" });
    await build({ keywordOnly: "explicit" }, false);
    expect(readStoreIdentity(dir)?.keywordOnly).toBe("explicit");
    await build({ keywordOnly: "fallback" }, false);
    expect(readStoreIdentity(dir)?.keywordOnly).toBe("explicit");
  });

  it("does not let a command that only reads turn a fallback into a choice", async () => {
    await build({ keywordOnly: "fallback" });
    await build({ keywordOnly: "explicit", onMismatch: "refuse" }, false);
    expect(readStoreIdentity(dir)?.keywordOnly).toBe("fallback");
  });

  it("treats a keyword-only store from before the reason was recorded as a choice", async () => {
    await build({ keywordOnly: "fallback" });
    const store = new SqliteStore(dir, DIM, { keywordOnly: "fallback" });
    await store.initialize();
    (store as any).db.exec("DELETE FROM meta WHERE key = 'keyword_only'");
    store.close();
    expect(readStoreIdentity(dir)?.keywordOnly).toBe("explicit");
    await build({ keywordOnly: "fallback" }, false); // opening it does not decide the matter
    expect(readStoreIdentity(dir)?.keywordOnly).toBe("explicit");
  });

  it("does not write to the store", async () => {
    await build({ embeddingModel: "voyage:voyage-code-3" });
    const before = fs.readFileSync(path.join(dir, "context.db"));
    readStoreIdentity(dir);
    expect(fs.readFileSync(path.join(dir, "context.db")).equals(before)).toBe(true);
  });
});

describe("an index that another process rebuilds while it is open", () => {
  let dir: string;
  const open = async (opts: SqliteStoreOptions): Promise<SqliteStore> => {
    const store = new SqliteStore(dir, DIM, opts);
    await store.initialize();
    return store;
  };
  beforeEach(async () => { dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-other-")); });
  afterEach(async () => { vi.restoreAllMocks(); await fs.promises.rm(dir, { recursive: true, force: true }); });

  it("is noticed, and only then", async () => {
    const mine = await open({ keywordOnly: "fallback" });
    mine.addBatch([makeChunk("a")]);
    const reader = await open({ keywordOnly: "fallback" });
    expect(mine.wasReplaced()).toBe(false);
    reader.close();
    const other = await open({ embeddingModel: "ollama:mock" });
    expect(mine.wasReplaced()).toBe(true);
    expect(other.wasReplaced()).toBe(false);
    mine.close(); other.close();
  });

  // Windows does not delete an open file. Elsewhere a folder nobody may change
  // has the same effect, except for root.
  it.skipIf(process.getuid?.() === 0)("gets no rows of the old kind when the file is shared, as on Windows", async () => {
    const mine = await open({ keywordOnly: "fallback" });
    mine.addBatch([makeChunk("a")]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fs.chmodSync(dir, 0o555);
    const other = await open({ embeddingModel: "ollama:mock" });
    fs.chmodSync(dir, 0o755);
    expect(mine.wasReplaced()).toBe(true);
    expect(() => mine.addBatch([makeChunk("b")])).toThrow(/rebuilt by another process/);
    expect(() => mine.upsertFile("src/b.ts", "h")).toThrow(/rebuilt by another process/);
    expect(other.getChunkCount()).toBe(0);
    expect(other.getFileHashes().size).toBe(0);
    // A file that is saved is taken out before its new contents go in.
    other.addBatch([makeChunk("a")]);
    other.upsertFile("src/a.ts", "new");
    expect(() => mine.removeByPath("src/a.ts")).toThrow(/rebuilt by another process/);
    expect(other.getChunkCount()).toBe(1);
    expect(other.getFileHashes()).toEqual(new Map([["src/a.ts", "new"]]));
    // The same number of dimensions, so sqlite-vec would not notice.
    fs.chmodSync(dir, 0o555);
    const third = await open({ embeddingModel: "ollama:third" });
    fs.chmodSync(dir, 0o755);
    expect(() => other.vectorSearch(makeVec(1), 5)).toThrow(/rebuilt by another process.*Try again/);
    third.close();
    mine.close(); other.close();
  });

  // On Windows the new one is built in the same file: see the test above.
  it.skipIf(process.platform === "win32")("keeps its answers when the new index has another model, until that one is finished", async () => {
    const mine = await open({ embeddingModel: "ollama:one" });
    mine.addBatch([makeChunk("a")]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const other = await open({ embeddingModel: "ollama:two", onMismatch: "verify" });
    expect(mine.wasReplaced()).toBe(true);
    expect(mine.isReplacementUnfinished()).toBe(true);
    other.startRun();
    other.addBatch([makeChunk("b")]);
    expect(mine.isReplacementUnfinished()).toBe(true);
    expect(mine.vectorSearch(makeVec(1), 5).map(r => r.chunk.id)).toEqual(["a"]);
    other.endRun();
    expect(mine.isReplacementUnfinished()).toBe(false);
    mine.close(); other.close();
  });
});

describe("two processes that write to one index", () => {
  let dir: string;
  let open: SqliteStore[];
  beforeEach(async () => { open = []; dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sqlite-store-two-")); });
  afterEach(async () => { for (const s of open) s.close(); await fs.promises.rm(dir, { recursive: true, force: true }); });
  async function connect(): Promise<SqliteStore> {
    const store = new SqliteStore(dir, DIM, { embeddingModel: "ollama:mock" });
    await store.initialize();
    open.push(store);
    return store;
  }

  it("take turns, instead of failing while the other one writes", async () => {
    const store = await connect();
    store.addBatch([makeChunk("a")]);
    // better-sqlite3 waits without letting anything else run, so the lock has to be held elsewhere.
    const holder = spawn(process.execPath, ["-e", `
      const db = new (require("better-sqlite3"))(process.argv[1]);
      const hold = () => { db.exec("BEGIN IMMEDIATE"); console.log("locked"); setTimeout(() => { db.exec("COMMIT"); process.stdin.once("data", hold); }, 400); };
      hold();
    `, path.join(dir, "context.db")], { stdio: ["pipe", "pipe", "inherit"], cwd: path.resolve(__dirname, "../..") });
    try {
      const whileLocked = async (write: () => unknown) => {
        await once(holder.stdout, "data");
        const start = Date.now();
        write();
        expect(Date.now() - start).toBeGreaterThan(100);
        holder.stdin.write("again");
      };
      await whileLocked(() => store.addBatch([makeChunk("b")]));
      await whileLocked(() => store.replaceFiles([{ path: "src/c.ts", hash: "h", chunks: [makeChunk("c")], edges: [] }]));
      await whileLocked(() => store.removeByPath("src/a.ts"));
      expect([...store.getIndexedPaths()].sort()).toEqual(["src/b.ts", "src/c.ts"]);
    } finally {
      holder.kill();
    }
  });

  it("store a chunk once, and a file as one of them has read it", async () => {
    const one = await connect(), two = await connect();
    one.addBatch([makeChunk("alpha")]);
    two.addBatch([makeChunk("alpha")]);
    expect(one.getChunkCount()).toBe(1);
    expect(one.bm25Search("alpha", 5)).toHaveLength(1);
    expect(one.vectorSearch(makeVec(1), 5)).toHaveLength(1);

    const version = (v: string) => ({ path: "src/f.ts", hash: v, chunks: [1, 2, 3].map(n => makeChunk(`${v}${n}`, { path: "src/f.ts", startLine: n * 10 })), edges: [] });
    one.replaceFiles([version("old")]);
    two.replaceFiles([version("new")]);
    expect(one.getChunksByPath("src/f.ts").map(c => c.id).sort()).toEqual(["new1", "new2", "new3"]);
    expect(one.getFileHashes().get("src/f.ts")).toBe("new");
  });

  describe("point imports at files", () => {
    const file = (name: string, ...imports: string[]) => ({
      path: `src/${name}`, hash: imports.join() || "h", chunks: [],
      edges: imports.map(i => ({ sourcePath: `src/${name}`, sourceSymbol: i, targetPath: `src/${i}`, targetSymbol: i, kind: "imports" as const, confidence: 1 })),
    });
    const links = (s: SqliteStore) => (s as any).db.prepare("SELECT source_path AS f, import_path AS i, target_path AS t FROM graph_edges ORDER BY 1, 2").all().map((r: any) => `${r.f}: ${r.i} -> ${r.t}`);
    /** Runs before every transaction of this store, when it has worked out what to write. */
    const beforeWrites = (s: any, meanwhile: (n: number) => void) => {
      const write = s.write;
      let n = 0;
      s.write = (change: () => unknown) => { meanwhile(++n); return write.call(s, change); };
    };

    it("in parts, so that others can write in between", async () => {
      const one = await connect(), two = await connect();
      (two as any).db.pragma("busy_timeout = 0"); // fail instead of waiting
      one.replaceFiles([file("a.ts", ...Array.from({ length: 5000 }, (_, i) => `f${i}`)), ...Array.from({ length: 5000 }, (_, i) => file(`f${i}.ts`))]);
      let turns = 0;
      beforeWrites(one, n => { two.setMetaValue("x", String(n)); turns = n; });
      one.resolveGraphTargets();
      expect(turns).toBe(3);
      expect(links(one).every((l: string) => l.endsWith(".ts"))).toBe(true);
    });

    // What the other one does between working out the links and storing them, and whether it has done its own.
    const cases: [string, (two: SqliteStore) => void, boolean, string[]][] = [
      ["adds files that fit better", s => { s.replaceFiles([file("b.ts"), file("c.ts")]); s.resolveGraphTargets(); }, true, ["src/a.ts: src/b -> src/b.ts", "src/a.ts: src/c -> src/c.ts"]],
      ["adds them and is killed", s => s.replaceFiles([file("b.ts"), file("c.ts")]), false, ["src/a.ts: src/b -> src/b.ts", "src/a.ts: src/c -> src/c.ts"]],
      ["removes the file", s => { s.removeByPath("src/c.js"); s.resolveGraphTargets(); }, true, ["src/a.ts: src/b -> src/b", "src/a.ts: src/c -> src/c"]],
      ["removes the file and puts it back", s => { s.removeByPath("src/c.js"); s.resolveGraphTargets(); s.replaceFiles([file("c.js")]); }, false, ["src/a.ts: src/b -> src/b", "src/a.ts: src/c -> src/c.js"]],
      ["stores the importer again", s => s.replaceFiles([file("a.ts", "c", "d")]), false, ["src/a.ts: src/c -> src/c.js", "src/a.ts: src/d -> src/d"]],
    ];
    it.each(cases)("right when another process %s meanwhile", async (_, meanwhile, finished, expected) => {
      const one = await connect(), two = await connect();
      one.replaceFiles([file("a.ts", "b", "c"), file("c.js")]);
      beforeWrites(one, n => { if (n === 1) meanwhile(two); });
      one.resolveGraphTargets();
      if (!finished) (await connect()).resolveGraphTargets(); // whoever comes next
      expect(links(one)).toEqual(expected);
    });

    it("after a process that was stopped before it did so", async () => {
      const server = await connect(), stopped = await connect();
      server.replaceFiles([file("a.ts", "b"), file("b.ts")]);
      server.resolveGraphTargets();
      stopped.replaceFiles([file("a.ts", "b"), file("b.ts", "a")]);
      stopped.close();
      server.replaceFiles([file("b.ts", "a")]);
      server.resolveGraphTargets();
      expect(links(server)).toEqual(["src/a.ts: src/b -> src/b.ts", "src/b.ts: src/a -> src/a.ts"]);
    });

    it("at once, when it is known which files there will be", async () => {
      const store = await connect();
      store.expectFiles(["src/b.ts", "src/a.ts"]);
      store.replaceFiles([file("a.ts", "b", "c")]);
      expect(links(store)).toEqual(["src/a.ts: src/b -> src/b.ts", "src/a.ts: src/c -> src/c"]);
      store.resolveGraphTargets(); // b.ts could not be indexed
      expect(links(store)).toEqual(["src/a.ts: src/b -> src/b", "src/a.ts: src/c -> src/c"]);
    });

    it("and keep the links of an older version until the new ones are read", async () => {
      const store = await connect();
      store.replaceFiles([file("a.ts", "b"), file("b.ts", "a")]);
      (store as any).db.exec("UPDATE graph_edges SET import_path = NULL WHERE source_path = 'src/a.ts'");
      store.forgetGraphVersion();
      expect(store.getGraphEdgeCount()).toBe(2); // dropping them at once locks a big index for seconds
      expect(store.isGraphCurrent()).toBe(false);
      store.setGraphCurrent();
      expect(store.getGraphEdgeCount()).toBe(1);
      expect(store.isGraphCurrent()).toBe(true);
    });

    it("without writing when there is nothing new", async () => {
      const one = await connect(), two = await connect();
      one.replaceFiles([file("a.ts", "b"), file("b.ts")]);
      one.resolveGraphTargets();
      const version = (one as any).db.pragma("data_version", { simple: true });
      two.resolveGraphTargets();
      expect((one as any).db.pragma("data_version", { simple: true })).toBe(version);
    });
  });
});
