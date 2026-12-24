import { describe, it, expect, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { OpenContext } from "./context";
import { OpenContextConfig, File } from "./types";
import { EmbeddingProvider } from "./embedder";

/**
 * Keyword-only mode: when sqlite-vec can't load (unsupported platform), the
 * engine must index and search on BM25/FTS5 alone — with ZERO embedding
 * calls. The exploding embedder makes any accidental embed call a test
 * failure, not just wasted work.
 */

const DIM = 4;

function explodingEmbedder(): { embedder: EmbeddingProvider; callCount: () => number } {
  let calls = 0;
  const embedder: EmbeddingProvider = {
    embed: async () => {
      calls++;
      throw new Error("embed() must never be called in keyword-only mode");
    },
    getDimension: () => DIM,
    getModel: () => "mock",
  };
  return { embedder, callCount: () => calls };
}

const FILES: File[] = [
  { path: "src/auth.ts", contents: "export function authenticateUser(token: string) { return verifySession(token); }" },
  { path: "src/chart.ts", contents: "export function renderChart(data: number[]) { return toSvg(data); }" },
  { path: "src/db.ts", contents: "export function openDatabase(file: string) { return connect(file); }" },
];

let dir: string;
afterEach(async () => {
  try { await fs.promises.rm(dir, { recursive: true, force: true }); } catch {}
});

async function makeContext(embedder: EmbeddingProvider, keywordOnly: boolean): Promise<OpenContext> {
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "oce-kw-"));
  const config: OpenContextConfig = {
    workspaceRoot: dir,
    storePath: path.join(dir, ".store"),
    embedding: { provider: "ollama", model: "mock", dimension: DIM, batchSize: 32 },
    embedder,
    // Throwing resolver mirrors the real missing-platform path — the message
    // classifies as sqlite_vec_platform, the only kind that degrades.
    ...(keywordOnly ? { resolveVecPath: (): string => { throw new Error("Could not locate sqlite-vec native extension. (test stub)"); } } : {}),
  };
  return OpenContext.create(config);
}

describe("keyword-only mode (sqlite-vec unavailable)", () => {
  it("indexes and searches with zero embedding calls", async () => {
    const mock = explodingEmbedder();
    const ctx = await makeContext(mock.embedder, true);
    try {
      const result = await ctx.addFiles(FILES);
      expect(result.failed).toBeUndefined();
      expect(result.newlyIndexed).toHaveLength(FILES.length);
      expect(ctx.getChunkCount()).toBeGreaterThan(0);
      expect(mock.callCount()).toBe(0);

      const hits = await ctx.searchRaw("authenticateUser", 5);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0].chunk.path).toBe("src/auth.ts");
      expect(mock.callCount()).toBe(0);
    } finally {
      ctx.close();
    }
  });

  it("reports keyword-only status with a reason", async () => {
    const mock = explodingEmbedder();
    const ctx = await makeContext(mock.embedder, true);
    try {
      const status = ctx.getStatus();
      expect(status.searchMode).toBe("keyword-only");
      expect(status.degradedReason).toBeTruthy();
    } finally {
      ctx.close();
    }
  });

  it("retrieveDebug surfaces empty vector hits without erroring", async () => {
    const mock = explodingEmbedder();
    const ctx = await makeContext(mock.embedder, true);
    try {
      await ctx.addFiles(FILES);
      const report = await ctx.searchDebug("renderChart", 5);
      expect(report.vectorHits).toEqual([]);
      expect(report.bm25Hits.length).toBeGreaterThan(0);
      expect(report.final.length).toBeGreaterThan(0);
      expect(mock.callCount()).toBe(0);
    } finally {
      ctx.close();
    }
  });

  it("a vec-capable context still reports hybrid mode", async () => {
    // Sanity check on the same machinery: with the real vec0 (available on
    // every CI platform), the flag must stay hybrid.
    const working: EmbeddingProvider = {
      embed: async (texts: string[]) => texts.map(() => [0.1, 0.2, 0.3, 0.4]),
      getDimension: () => DIM,
      getModel: () => "mock",
    };
    const ctx = await makeContext(working, false);
    try {
      expect(ctx.getStatus().searchMode).toBe("hybrid");
      expect(ctx.getStatus().degradedReason).toBeUndefined();
    } finally {
      ctx.close();
    }
  });
});

describe("an index whose files an older version cut, which left code out", () => {
  const source = "export function first() { return 1; }\nexport const secondThing = () => {\n  return 2;\n};\n";
  const asOld = (ctx: OpenContext) => (ctx.getStore() as any).db.exec("DELETE FROM chunks WHERE symbol_name = 'secondThing'; DELETE FROM meta WHERE key = 'chunk_version'");
  const names = (ctx: OpenContext) => ["first", "secondThing"].filter(n => ctx.findSymbolDefinitions(n).length);

  it("is read again once by an incremental run when that embeds nothing", async () => {
    const ctx = await makeContext(explodingEmbedder().embedder, true);
    try {
      fs.writeFileSync(path.join(dir, "a.ts"), source);
      expect((await ctx.incrementalIndex()).newlyIndexed).toEqual(["a.ts"]);
      expect((await ctx.incrementalIndex()).newlyIndexed).toEqual([]);
      asOld(ctx);
      expect(names(ctx)).toEqual(["first"]);
      expect((await ctx.incrementalIndex()).newlyIndexed).toEqual(["a.ts"]);
      expect(names(ctx)).toEqual(["first", "secondThing"]);
      expect((await ctx.incrementalIndex()).newlyIndexed).toEqual([]);
    } finally { ctx.close(); }
  });

  it("waits for a full run when every file would be embedded again", async () => {
    let embedded = 0;
    const ctx = await makeContext({ embed: async texts => { embedded += texts.length; return texts.map(() => [1, 0, 0, 0]); }, getDimension: () => DIM, getModel: () => "mock" }, false);
    try {
      fs.writeFileSync(path.join(dir, "a.ts"), source);
      await ctx.incrementalIndex();
      asOld(ctx);
      embedded = 0;
      expect((await ctx.incrementalIndex()).newlyIndexed).toEqual([]);
      expect([embedded, names(ctx), ctx.getStore().areChunksCurrent()]).toEqual([0, ["first"], false]);
      await ctx.indexWorkspace();
      expect([names(ctx), ctx.getStore().areChunksCurrent()]).toEqual([["first", "secondThing"], true]);
    } finally { ctx.close(); }
  });

  it.each([["with", false], ["without", true]])("is read again for the files that a server of 0.9.0 has stored since, %s embeddings", async (_, keywordOnly) => {
    const embedded: string[] = [];
    const ctx = await makeContext({ embed: async texts => { embedded.push(...texts); return texts.map(() => [1, 0, 0, 0]); }, getDimension: () => DIM, getModel: () => "mock" }, keywordOnly);
    try {
      fs.writeFileSync(path.join(dir, "a.ts"), source);
      fs.writeFileSync(path.join(dir, "b.ts"), "export function other() { return 3; }\n");
      await ctx.incrementalIndex();
      // 0.9.0 writes the id of a chunk as its hash. It has no edge for many a file.
      (ctx.getStore() as any).db.exec("DELETE FROM chunks WHERE symbol_name = 'secondThing'; UPDATE chunks SET hash = id WHERE path = 'a.ts'; DELETE FROM graph_edges WHERE source_path = 'a.ts'");
      expect(names(ctx)).toEqual(["first"]);
      embedded.length = 0;
      expect((await ctx.incrementalIndex()).newlyIndexed).toEqual(["a.ts"]);
      expect(names(ctx)).toEqual(["first", "secondThing"]);
      expect(embedded.some(t => t.includes("other"))).toBe(false);
      expect((await ctx.incrementalIndex()).newlyIndexed).toEqual([]);
    } finally { ctx.close(); }
  });
});
